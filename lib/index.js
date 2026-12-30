"use strict";
/**
 * blaze-install CLI (v2).
 *
 * Command dispatch and user-facing behaviour live here; resolution,
 * registry/.npmrc handling, the lockfile format and tree installation
 * live in the core modules:
 *   ./npmrc               loadNpmrc / registryFor / authHeadersFor
 *   ./registry            fetchPackageMeta
 *   ./resolveDependencies resolveDependencies / isGithubOrTarballSpec
 *   ./lockfile            build/write/read/verify/import/resolutionFrom
 *   ./installTree         installTree({packages}, options)
 *
 * Core modules are required lazily so commands that need no registry
 * (run, list, clean, help, version, status, pack, publish) work even in a
 * partial checkout, and so `--json` output is never polluted by module
 * load side effects.
 */
const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const os = require("os");
const { spawn, spawnSync } = require("child_process");
const semver = require("semver");
const chalk = require("chalk");
const { version: BLAZE_VERSION } = require("../package.json");
const GLOBAL_LINKS_DIR = path.join(os.homedir(), ".blaze-links");
const CACHE_DIR = path.join(os.homedir(), ".blaze_cache");
const STORE_DIR = path.join(os.homedir(), ".blaze_store");
const EXEC_DIR = path.join(os.homedir(), ".blaze_exec");
class UsageError extends Error {
}
// ---------------------------------------------------------------------------
// Core module access (lazy)
// ---------------------------------------------------------------------------
function core(name) {
    try {
        return require(name);
    }
    catch (err) {
        if (err.code === "MODULE_NOT_FOUND" && err.message.includes(name)) {
            throw new Error(`blaze core module ${name} is missing from this install. Reinstall blaze-install or run the build (npm run build).`);
        }
        throw err;
    }
}
// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------
const BOOL_FLAGS = {
    "--save-dev": "saveDev",
    "--save": "save",
    "--save-exact": "saveExact",
    "--global": "global",
    "--production": "production",
    "--frozen-lockfile": "frozenLockfile",
    "--ci": "ci",
    "--ignore-scripts": "ignoreScripts",
    "--offline": "offline",
    "--auto-install-peers": "autoInstallPeers",
    "--json": "json",
    "--quiet": "quiet",
    "--verbose": "verbose",
    "--debug": "verbose",
    "--dry-run": "dryRun",
    "--apply": "apply",
    "--fix": "fix",
    "--cache": "cache",
    "--store": "store",
    "--all": "all",
    "--git": "git",
    "--no-lockfile": "noLockfile",
    "--audit-fix": "auditFix",
    "--symlink": "symlink",
    "--no-symlink": "noSymlink",
    "--interactive": "interactive",
    "--recursive": "recursive",
    "--if-present": "ifPresent",
    "--strict": "strict",
    "--yes": "yes",
    "--help": "help",
};
const VALUE_FLAGS = {
    "--workspace": "workspace",
    "--link-strategy": "linkStrategy",
    "--concurrency": "concurrency",
    "--timeout": "timeout",
    "--omit": "omit",
    "--package": "package",
    "--prefix": "prefix",
    "--filter": "filter",
    "--otp": "otp",
    "--tag": "tag",
    "--access": "access",
    "--registry": "registry",
    "--pack-destination": "packDestination",
};
const SHORT_BOOL = {
    S: "save",
    D: "saveDev",
    E: "saveExact",
    g: "global",
    q: "quiet",
    h: "help",
    y: "yes",
    r: "recursive",
};
/**
 * Parse argv (after the command) into positionals + flags.
 * `--` ends flag parsing; everything after it is positional/passthrough.
 */
function parseFlags(args) {
    const flags = { package: [], filter: [] };
    const positionals = [];
    let passthrough = [];
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === "--") {
            passthrough = args.slice(i + 1);
            break;
        }
        if (arg.startsWith("--")) {
            const eq = arg.indexOf("=");
            const name = eq === -1 ? arg : arg.slice(0, eq);
            const inlineValue = eq === -1 ? undefined : arg.slice(eq + 1);
            if (BOOL_FLAGS[name]) {
                flags[BOOL_FLAGS[name]] = true;
            }
            else if (VALUE_FLAGS[name]) {
                const key = VALUE_FLAGS[name];
                const value = inlineValue !== undefined ? inlineValue : args[++i];
                if (value === undefined) {
                    throw new UsageError(`Flag ${name} requires a value.`);
                }
                if (key === "package" || key === "filter")
                    flags[key].push(value);
                else
                    flags[key] = value;
            }
            else {
                throw new UsageError(`Unknown flag: ${name}`);
            }
            continue;
        }
        if (/^-[A-Za-z]+$/.test(arg) && arg.length > 1) {
            // Short-flag bundle, e.g. -DE, -gE. -p takes a value and ends it.
            const letters = arg.slice(1).split("");
            let consumedNext = false;
            for (let j = 0; j < letters.length; j++) {
                const letter = letters[j];
                if (letter === "p") {
                    const rest = letters.slice(j + 1).join("");
                    if (rest)
                        flags.package.push(rest);
                    else if (args[i + 1] !== undefined) {
                        flags.package.push(args[i + 1]);
                        consumedNext = true;
                    }
                    else
                        throw new UsageError("Flag -p requires a package name.");
                    break;
                }
                if (!SHORT_BOOL[letter]) {
                    throw new UsageError(`Unknown flag: -${letter}`);
                }
                flags[SHORT_BOOL[letter]] = true;
            }
            if (consumedNext)
                i++;
            continue;
        }
        positionals.push(arg);
    }
    return { flags, positionals, passthrough };
}
function positiveInt(value, flagName) {
    if (value === undefined || value === null)
        return undefined;
    const n = Number(value);
    if (!Number.isInteger(n) || n <= 0) {
        throw new UsageError(`${flagName} must be a positive integer, got "${value}".`);
    }
    return n;
}
// ---------------------------------------------------------------------------
// Config: ~/.blaze/config.json, then ./.blazerc (JSON). CLI flags win.
// Supported keys: concurrency, timeout, registry, linkStrategy.
// ---------------------------------------------------------------------------
function readJsonFile(file) {
    try {
        return JSON.parse(fs.readFileSync(file, "utf8"));
    }
    catch (err) {
        if (err.code !== "ENOENT") {
            console.warn(`Warning: could not parse ${file}: ${err.message}`);
        }
        return null;
    }
}
function loadBlazeConfig(cwd) {
    const user = readJsonFile(path.join(os.homedir(), ".blaze", "config.json")) || {};
    const project = readJsonFile(path.join(cwd, ".blazerc")) ||
        readJsonFile(path.join(cwd, ".blazerc.json")) ||
        {};
    return { ...user, ...project };
}
// ---------------------------------------------------------------------------
// package.json / workspace helpers
// ---------------------------------------------------------------------------
function readPkg(cwd) {
    const pkgPath = path.join(cwd, "package.json");
    let raw;
    try {
        raw = fs.readFileSync(pkgPath, "utf8");
    }
    catch (err) {
        if (err.code === "ENOENT") {
            throw new Error(`No package.json found in ${cwd}. Run \`blaze init\` to create one.`);
        }
        throw err;
    }
    try {
        return JSON.parse(raw);
    }
    catch (err) {
        throw new Error(`package.json in ${cwd} is not valid JSON: ${err.message}`);
    }
}
function readPkgIfExists(dir) {
    try {
        return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    }
    catch {
        return null;
    }
}
function writePkg(dir, pkg) {
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(pkg, null, 2) + "\n", "utf8");
}
/** Workspace glob patterns from either `workspaces: [...]` or `{packages:[...]}`. */
function workspacePatterns(pkg) {
    if (!pkg || !pkg.workspaces)
        return [];
    if (Array.isArray(pkg.workspaces))
        return pkg.workspaces;
    if (Array.isArray(pkg.workspaces.packages))
        return pkg.workspaces.packages;
    return [];
}
/** Resolve workspace patterns to [{name, dir, pkg}] with a package.json. */
function collectWorkspaces(cwd, pkg) {
    const patterns = workspacePatterns(pkg);
    if (patterns.length === 0)
        return [];
    const glob = require("glob");
    const dirs = new Set();
    for (const pattern of patterns) {
        const matches = glob.sync(pattern, { cwd, absolute: true });
        for (const match of matches) {
            if (path.resolve(match) !== path.resolve(cwd))
                dirs.add(path.resolve(match));
        }
        // A literal (non-glob) pattern that glob missed because the dir has
        // no files globbed yet still counts if it holds a package.json.
        const literal = path.resolve(cwd, pattern);
        if (fs.existsSync(path.join(literal, "package.json")))
            dirs.add(literal);
    }
    const workspaces = [];
    for (const dir of [...dirs].sort()) {
        const wsPkg = readPkgIfExists(dir);
        if (wsPkg && wsPkg.name)
            workspaces.push({ name: wsPkg.name, dir, pkg: wsPkg });
    }
    return workspaces;
}
/**
 * Select workspace packages by --filter patterns. A pattern matches:
 * exact name ("pkg-a", "@scope/pkg-a"), name glob ("pkg-*", "@scope/*"),
 * or path relative to root ("packages/pkg-a", "./packages/pkg-a",
 * "packages/*"). Unknown patterns are an error, never a silent no-op.
 */
function workspaceMatches(ws, pattern, cwd) {
    const pat = String(pattern).replace(/\\/g, "/");
    const rel = path.relative(cwd, ws.dir).replace(/\\/g, "/");
    const globToRegExp = (g) => new RegExp("^" + g.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$");
    if (pat === ws.name || pat === rel || pat === `./${rel}`)
        return true;
    if (pat.includes("*")) {
        const re = globToRegExp(pat.replace(/^\.\//, ""));
        return re.test(ws.name) || re.test(rel);
    }
    // Bare directory basename, e.g. --filter pkg-a for packages/pkg-a.
    return path.basename(ws.dir) === pat;
}
function selectWorkspaces(workspaces, patterns, cwd) {
    if (!patterns || patterns.length === 0)
        return workspaces;
    const selected = [];
    for (const pattern of patterns) {
        const matches = workspaces.filter((ws) => workspaceMatches(ws, pattern, cwd));
        if (matches.length === 0) {
            throw new UsageError(`No workspace package matches --filter "${pattern}". Available: ` +
                (workspaces.map((w) => w.name).join(", ") || "(none — is \"workspaces\" set in package.json?)"));
        }
        for (const ws of matches)
            if (!selected.includes(ws))
                selected.push(ws);
    }
    return selected;
}
/**
 * Merge root + workspace dependencies for one resolution pass.
 * Workspace packages themselves are linked, never fetched, so deps that
 * name a workspace (or use the workspace: protocol) are excluded.
 */
function mergedDeps(rootPkg, workspaces, ctx) {
    const wsNames = new Set(workspaces.map((w) => w.name));
    const deps = {};
    const devDeps = {};
    const seen = new Map(); // name -> spec, for conflict warnings
    const addAll = (target, source) => {
        for (const [name, spec] of Object.entries(source || {})) {
            if (wsNames.has(name))
                continue;
            if (typeof spec === "string" && spec.startsWith("workspace:"))
                continue;
            if (seen.has(name) && seen.get(name) !== spec && ctx) {
                ctx.warn(`Workspace dependency conflict: ${name} requested as both "${seen.get(name)}" and "${spec}"; using "${spec}".`);
            }
            seen.set(name, spec);
            target[name] = spec;
            // A name cannot be both prod and dev in one resolution; prod wins.
            if (target === deps)
                delete devDeps[name];
        }
    };
    // Always resolve devDependencies too, even under --omit=dev: the
    // lockfile must describe the full tree, and only the installer
    // filters dev packages out of node_modules. (Resolving without dev
    // wrote a lock with no dev entries that later full installs trusted.)
    addAll(deps, rootPkg.dependencies);
    addAll(devDeps, rootPkg.devDependencies);
    for (const ws of workspaces) {
        addAll(deps, ws.pkg.dependencies);
        addAll(devDeps, ws.pkg.devDependencies);
    }
    return { deps, devDeps };
}
// ---------------------------------------------------------------------------
// Package spec parsing: name[@range], @scope/name[@range], npm: aliases,
// github:/user/repo, tarball URLs, file:/link: paths, name@<spec> forms.
// ---------------------------------------------------------------------------
function isNonRegistrySpec(spec) {
    if (typeof spec !== "string")
        return false;
    if (/^(file|link|workspace|github|git\+|npm):/.test(spec))
        return true;
    if (/^https?:\/\/.+\.(tgz|tar\.gz)(\?.*)?$/.test(spec))
        return true;
    try {
        return !!core("./resolveDependencies").isGithubOrTarballSpec(spec);
    }
    catch {
        return /^[^/@]+\/[^/@#]+(#.+)?$/.test(spec);
    }
}
function deriveNameFromSpec(spec, cwd) {
    if (/^(file|link):/.test(spec)) {
        const target = path.resolve(cwd, spec.replace(/^(file|link):/, ""));
        const pkg = readPkgIfExists(target);
        if (pkg && pkg.name)
            return pkg.name;
        throw new UsageError(`Cannot determine the package name for "${spec}". Use the name@spec form, e.g. blaze install my-pkg@${spec}`);
    }
    const gh = spec.match(/^(?:github:)?([^/]+)\/([^/#]+?)(?:\.git)?(?:#.*)?$/);
    if (gh && (spec.startsWith("github:") || !spec.startsWith("@")))
        return gh[2];
    const tarball = spec.match(/\/([^/]+?)(?:-\d[^-/]*)?\.(?:tgz|tar\.gz)(?:\?.*)?$/);
    if (tarball)
        return tarball[1];
    throw new UsageError(`Cannot determine the package name for "${spec}". Use the name@spec form.`);
}
/**
 * Parse one install argument.
 * @returns {{name:string, spec:string, range:(string|undefined), kind:string}}
 *   kind: "registry" (spec is a range/tag or "latest") or "spec"
 *   (spec is saved to package.json as-is).
 */
function parseSpec(arg, cwd = process.cwd()) {
    if (!arg || typeof arg !== "string")
        throw new UsageError("Empty package spec.");
    // Bare non-registry forms: github:user/repo, user/repo, https://…tgz,
    // file:./x, link:../x, npm:real@range (installs under the real name).
    if (/^(github:|file:|link:|workspace:)/.test(arg) || /^https?:\/\/.+\.(tgz|tar\.gz)/.test(arg)) {
        return { name: deriveNameFromSpec(arg, cwd), spec: arg, range: undefined, kind: "spec" };
    }
    if (arg.startsWith("npm:")) {
        const inner = parseSpec(arg.slice(4), cwd);
        return { name: inner.name, spec: arg, range: undefined, kind: "spec" };
    }
    if (/^[^/@]+\/[^/@#]+(#.+)?$/.test(arg) && !arg.startsWith("@")) {
        // user/repo shorthand for a GitHub spec.
        return { name: deriveNameFromSpec(arg, cwd), spec: arg, range: undefined, kind: "spec" };
    }
    // name@range / @scope/name@range / name@<non-registry spec>
    let name = arg;
    let range;
    if (arg.startsWith("@")) {
        const slash = arg.indexOf("/");
        const at = slash === -1 ? -1 : arg.indexOf("@", slash);
        if (at > 0) {
            name = arg.slice(0, at);
            range = arg.slice(at + 1);
        }
    }
    else {
        const at = arg.indexOf("@");
        if (at > 0) {
            name = arg.slice(0, at);
            range = arg.slice(at + 1);
        }
    }
    if (!name)
        throw new UsageError(`Invalid package spec: "${arg}"`);
    if (range && isNonRegistrySpec(range)) {
        return { name, spec: range, range: undefined, kind: "spec" };
    }
    return { name, spec: range || "latest", range, kind: "registry" };
}
/** Back-compat shape used by older code/tests. */
function parsePackageArg(arg) {
    const parsed = parseSpec(arg);
    return { name: parsed.name, range: parsed.range };
}
function isPlausiblePackageSpec(arg) {
    if (!arg || arg.startsWith("-"))
        return false;
    if (/^(github:|file:|link:|npm:)/.test(arg))
        return true;
    if (/^https?:\/\/.+\.(tgz|tar\.gz)/.test(arg))
        return true;
    return /^(@[a-z0-9][a-z0-9-._~]*\/)?[a-z0-9][a-z0-9-._~]*(@.+)?$/i.test(arg) ||
        /^[^/@]+\/[^/@#]+(#.+)?$/.test(arg);
}
// ---------------------------------------------------------------------------
// Execution context
// ---------------------------------------------------------------------------
function makeContext(flags, cwd) {
    const blazeConfig = loadBlazeConfig(cwd);
    const concurrency = positiveInt(flags.concurrency !== undefined
        ? flags.concurrency
        : blazeConfig.concurrency !== undefined
            ? blazeConfig.concurrency
            : process.env.BLAZE_CONCURRENCY, "--concurrency");
    const timeout = positiveInt(flags.timeout !== undefined
        ? flags.timeout
        : blazeConfig.timeout !== undefined
            ? blazeConfig.timeout
            : process.env.BLAZE_TIMEOUT, "--timeout");
    // Expose for core modules that read their tuning from the environment.
    if (concurrency !== undefined)
        process.env.BLAZE_CONCURRENCY = String(concurrency);
    if (timeout !== undefined)
        process.env.BLAZE_TIMEOUT = String(timeout);
    let linkStrategy = flags.linkStrategy || blazeConfig.linkStrategy || blazeConfig["link-strategy"];
    if (flags.symlink)
        linkStrategy = "symlink";
    if (flags.noSymlink)
        linkStrategy = "copy";
    const omitDev = !!flags.production ||
        flags.omit === "dev" ||
        (typeof flags.omit === "string" && flags.omit.split(",").includes("dev"));
    const ctx = {
        cwd,
        flags,
        blazeConfig,
        concurrency,
        timeout,
        linkStrategy,
        omitDev,
        json: !!flags.json,
        quiet: !!flags.quiet,
        ci: !!flags.ci || !!process.env.CI,
        _npmrc: undefined,
        log(...args) {
            if (!this.quiet && !this.json)
                console.log(...args);
        },
        warn(...args) {
            // Warnings (peer/optional deps especially) are printed by default.
            // They go to stderr so --json stdout stays pure JSON.
            console.warn(...args);
        },
        /** .npmrc config, with .blazerc registry as a default underneath it. */
        config() {
            if (this._npmrc === undefined) {
                let config = {};
                try {
                    config = core("./npmrc").loadNpmrc(this.cwd) || {};
                }
                catch {
                    config = {};
                }
                if (!config.registry && blazeConfig.registry) {
                    config = { ...config, registry: blazeConfig.registry };
                }
                this._npmrc = config;
            }
            return this._npmrc;
        },
    };
    return ctx;
}
function printResolutionWarnings(ctx, resolution) {
    if (!resolution)
        return;
    const show = (list, label) => {
        for (const entry of list || []) {
            const text = typeof entry === "string" ? entry : entry.message || JSON.stringify(entry);
            ctx.warn(chalk.yellow(`⚠ ${label}: ${text}`));
        }
    };
    show(resolution.peerWarnings, "Peer dependency");
    show(resolution.optionalWarnings, "Optional dependency");
}
function normalizeResolution(resolution) {
    if (!resolution)
        throw new Error("Resolver returned no resolution.");
    if (resolution.packages)
        return resolution;
    // A bare packages map (path -> entry) is also acceptable.
    if (typeof resolution === "object")
        return { packages: resolution };
    throw new Error("Resolver returned an unrecognised resolution shape.");
}
async function doResolve(ctx, deps, devDeps, rootPkg) {
    if (Object.keys(deps).length === 0 && Object.keys(devDeps).length === 0) {
        return {
            packages: {
                "": {
                    name: rootPkg ? rootPkg.name : undefined,
                    version: rootPkg ? rootPkg.version : undefined,
                    dependencies: {},
                    devDependencies: {},
                },
            },
            peerWarnings: [],
            optionalWarnings: [],
        };
    }
    const { resolveDependencies } = core("./resolveDependencies");
    const resolution = normalizeResolution(await resolveDependencies(deps, {
        devDeps,
        offline: !!ctx.flags.offline,
        cwd: ctx.cwd,
        config: ctx.config(),
        // Full resolution for a complete lockfile; installTree applies
        // omitDev when materialising node_modules.
        omitDev: false,
        autoInstallPeers: !!ctx.flags.autoInstallPeers,
        overrides: rootPkg ? rootPkg.overrides : undefined,
        rootPkg: rootPkg || undefined,
        rootName: rootPkg ? rootPkg.name : undefined,
        rootVersion: rootPkg ? rootPkg.version : undefined,
        concurrency: ctx.concurrency,
        timeout: ctx.timeout,
    }));
    printResolutionWarnings(ctx, resolution);
    return resolution;
}
async function doInstall(ctx, resolution, options = {}) {
    const targetDir = options.targetDir || ctx.cwd;
    const { installTree } = core("./installTree");
    const result = (await installTree({ packages: resolution.packages }, {
        cwd: targetDir,
        omitDev: ctx.omitDev,
        ignoreScripts: !!ctx.flags.ignoreScripts,
        offline: !!ctx.flags.offline,
        config: ctx.config(),
        linkStrategy: ctx.linkStrategy,
        concurrency: ctx.concurrency,
        timeout: ctx.timeout,
    })) || {};
    for (const warning of result.warnings || []) {
        ctx.warn(chalk.yellow(`⚠ ${typeof warning === "string" ? warning : warning.message || JSON.stringify(warning)}`));
    }
    if (options.writeLock && !ctx.flags.noLockfile) {
        const lockfile = core("./lockfile");
        const lock = lockfile.buildLockfile(resolution, options.rootPkg);
        await lockfile.writeLockfileFile(lock, targetDir);
    }
    if (options.workspaces && options.workspaces.length > 0 && targetDir === ctx.cwd) {
        const { linkWorkspaces } = require("./workspaceLink");
        const { linked } = await linkWorkspaces(ctx.cwd, options.workspaces.map((w) => w.dir), {
            verbose: !!ctx.flags.verbose,
        });
        if (linked.length > 0) {
            ctx.log(chalk.green(`🔗 Linked ${linked.length} workspace package(s): ${linked.join(", ")}`));
        }
    }
    const installedCount = typeof result.installed === "number"
        ? result.installed
        : Array.isArray(result.installed)
            ? result.installed.length
            : Object.keys(resolution.packages).filter((k) => k !== "").length;
    return { result, installedCount };
}
/** Resolve from package.json (+ workspaces), install, write the v2 lock. */
async function resolveAndInstall(ctx, rootPkg, workspaces, message) {
    if (message)
        ctx.log(message);
    const { deps, devDeps } = mergedDeps(rootPkg, workspaces, ctx);
    const resolution = await doResolve(ctx, deps, devDeps, rootPkg);
    const { installedCount } = await doInstall(ctx, resolution, {
        writeLock: true,
        rootPkg,
        workspaces,
    });
    ctx.log(chalk.green(`✔ Installed ${installedCount} package(s).`));
    return resolution;
}
async function installFromLock(ctx, lock, rootPkg, workspaces) {
    const lockfile = core("./lockfile");
    const resolution = normalizeResolution(lockfile.resolutionFromLockfile(lock));
    printResolutionWarnings(ctx, resolution);
    const { installedCount } = await doInstall(ctx, resolution, { workspaces });
    ctx.log(chalk.green(`✔ Installed ${installedCount} package(s) from blaze-lock.json.`));
    return resolution;
}
// ---------------------------------------------------------------------------
// install
// ---------------------------------------------------------------------------
function globalPrefix(ctx) {
    return (ctx.flags.prefix ||
        process.env.BLAZE_GLOBAL_PREFIX ||
        path.join(os.homedir(), ".blaze_global"));
}
/** Create/refresh bin shims in <prefix>/bin for globally installed packages. */
async function refreshGlobalShims(prefix, names) {
    const libDir = path.join(prefix, "lib");
    const binDir = path.join(prefix, "bin");
    await fsp.mkdir(binDir, { recursive: true });
    const { createShim, binEntries } = require("./binShims");
    const created = [];
    for (const name of names) {
        const pkgDir = path.join(libDir, "node_modules", name);
        const manifest = readPkgIfExists(pkgDir);
        if (!manifest)
            continue;
        for (const [binName, relPath] of binEntries(manifest)) {
            if (await createShim(binDir, binName, pkgDir, relPath))
                created.push(binName);
        }
    }
    return created;
}
async function removeGlobalShims(prefix, name) {
    const pkgDir = path.join(prefix, "lib", "node_modules", name);
    const manifest = readPkgIfExists(pkgDir);
    if (!manifest)
        return;
    const { binEntries } = require("./binShims");
    for (const [binName] of binEntries(manifest)) {
        for (const suffix of ["", ".cmd", ".ps1"]) {
            await fsp.rm(path.join(prefix, "bin", binName + suffix), { force: true }).catch(() => { });
        }
    }
}
async function installGlobal(ctx, specs) {
    const prefix = globalPrefix(ctx);
    const libDir = path.join(prefix, "lib");
    await fsp.mkdir(libDir, { recursive: true });
    const manifest = readPkgIfExists(libDir) || {
        name: "blaze-global",
        private: true,
        dependencies: {},
    };
    manifest.dependencies = manifest.dependencies || {};
    if (specs.length === 0 && Object.keys(manifest.dependencies).length === 0) {
        throw new UsageError("Usage: blaze install -g <package...> (nothing is installed globally yet)");
    }
    const parsed = specs.map((s) => parseSpec(s, ctx.cwd));
    for (const p of parsed)
        manifest.dependencies[p.name] = p.spec;
    const resolution = await doResolve(ctx, { ...manifest.dependencies }, {}, manifest);
    // Save ^resolved (or exact with -E); non-registry specs stay as-is.
    for (const p of parsed) {
        if (p.kind !== "registry")
            continue;
        const entry = resolution.packages[`node_modules/${p.name}`];
        if (entry && entry.version) {
            manifest.dependencies[p.name] = ctx.flags.saveExact
                ? entry.version
                : `^${entry.version}`;
        }
    }
    writePkg(libDir, manifest);
    const { installedCount } = await doInstall(ctx, resolution, { targetDir: libDir });
    const shims = await refreshGlobalShims(prefix, Object.keys(manifest.dependencies));
    ctx.log(chalk.green(`✔ Installed ${installedCount} package(s) globally in ${prefix}` +
        (shims.length ? ` (bin: ${shims.join(", ")} in ${path.join(prefix, "bin")})` : "")));
}
/** Pick the package.json an add should edit (root, --workspace, or prompt). */
async function pickTargetPackage(ctx, rootPkg, workspaces) {
    if (!ctx.flags.workspace && ctx.flags.filter && ctx.flags.filter.length > 0) {
        const selected = selectWorkspaces(workspaces, ctx.flags.filter, ctx.cwd);
        if (selected.length !== 1) {
            throw new UsageError(`--filter matched ${selected.length} workspace packages; adding a dependency needs exactly one.`);
        }
        return { dir: selected[0].dir, pkg: selected[0].pkg };
    }
    if (ctx.flags.workspace) {
        const wanted = ctx.flags.workspace;
        const found = workspaces.find((w) => w.name === wanted ||
            path.relative(ctx.cwd, w.dir) === wanted ||
            w.dir === path.resolve(ctx.cwd, wanted));
        if (!found) {
            throw new UsageError(`Workspace "${wanted}" not found. Available: ${workspaces.map((w) => w.name).join(", ") || "(none)"}`);
        }
        return { dir: found.dir, pkg: found.pkg };
    }
    if (workspaces.length > 0 && process.stdout.isTTY && !ctx.ci && !ctx.json) {
        const inquirer = (await import("inquirer")).default;
        const { chosen } = await inquirer.prompt([
            {
                type: "list",
                name: "chosen",
                message: "Which workspace should this dependency be added to?",
                choices: [
                    { name: "[root]", value: ctx.cwd },
                    ...workspaces.map((w) => ({ name: w.name, value: w.dir })),
                ],
            },
        ]);
        if (chosen !== ctx.cwd) {
            const ws = workspaces.find((w) => w.dir === chosen);
            return { dir: ws.dir, pkg: ws.pkg };
        }
    }
    // Non-interactive (CI / non-TTY): root package.json, never prompt.
    return { dir: ctx.cwd, pkg: rootPkg };
}
async function installAdd(ctx, specs, rootPkg, workspaces) {
    const parsed = specs.map((s) => parseSpec(s, ctx.cwd));
    const target = await pickTargetPackage(ctx, rootPkg, workspaces);
    const section = ctx.flags.saveDev ? "devDependencies" : "dependencies";
    const other = ctx.flags.saveDev ? "dependencies" : "devDependencies";
    target.pkg[section] = target.pkg[section] || {};
    for (const p of parsed) {
        target.pkg[section][p.name] = p.spec;
        // Moving a package between sections only when the flag was explicit.
        if ((ctx.flags.saveDev || ctx.flags.save) && target.pkg[other]) {
            delete target.pkg[other][p.name];
        }
    }
    const { deps, devDeps } = mergedDeps(rootPkg, workspaces, ctx);
    const resolution = await doResolve(ctx, deps, devDeps, rootPkg);
    for (const p of parsed) {
        if (p.kind === "registry") {
            const entry = resolution.packages[`node_modules/${p.name}`];
            if (entry && entry.version) {
                target.pkg[section][p.name] = ctx.flags.saveExact
                    ? entry.version
                    : `^${entry.version}`;
            }
        }
        ctx.log(`Added ${p.name}@${target.pkg[section][p.name]} to ${section}.`);
    }
    writePkg(target.dir, target.pkg);
    const { installedCount } = await doInstall(ctx, resolution, {
        writeLock: true,
        rootPkg,
        workspaces,
    });
    ctx.log(chalk.green(`✔ Installed ${installedCount} package(s).`));
}
async function installBare(ctx, rootPkg, workspaces) {
    const frozen = !!ctx.flags.frozenLockfile || !!ctx.flags.ci;
    const lockfile = core("./lockfile");
    const lock = ctx.flags.noLockfile ? null : await lockfile.readLockfileFile(ctx.cwd);
    if (frozen) {
        if (!lock) {
            throw new Error("blaze install --ci/--frozen-lockfile requires an existing blaze-lock.json, but none was found. Run `blaze install` first and commit the lockfile.");
        }
        if (lock.legacy) {
            throw new Error("blaze-lock.json is a legacy v1 lockfile and cannot be used with --ci/--frozen-lockfile. Run `blaze install` to upgrade it to v2.");
        }
        const { ok, problems } = lockfile.verifyLockfileSync(lock, rootPkg);
        if (!ok) {
            throw new Error("blaze-lock.json is out of sync with package.json:\n" +
                (problems || []).map((p) => `  - ${p}`).join("\n") +
                "\nRun `blaze install` to update the lockfile.");
        }
        if (ctx.flags.ci) {
            await fsp.rm(path.join(ctx.cwd, "node_modules"), {
                recursive: true,
                force: true,
            });
        }
        return installFromLock(ctx, lock, rootPkg, workspaces);
    }
    if (lock && lock.legacy) {
        ctx.log(chalk.yellow("blaze-lock.json is a legacy v1 lockfile; re-resolving and writing a v2 lockfile."));
        return resolveAndInstall(ctx, rootPkg, workspaces);
    }
    if (lock) {
        const { ok, problems } = lockfile.verifyLockfileSync(lock, rootPkg);
        if (ok)
            return installFromLock(ctx, lock, rootPkg, workspaces);
        ctx.log(chalk.yellow("blaze-lock.json is out of sync with package.json; re-resolving and rewriting it." +
            (problems && problems.length
                ? "\n" + problems.map((p) => `  - ${p}`).join("\n")
                : "")));
        return resolveAndInstall(ctx, rootPkg, workspaces);
    }
    if (!ctx.flags.noLockfile) {
        // First run in an npm project: import package-lock.json if present.
        let imported = null;
        try {
            imported = await lockfile.importPackageLock(ctx.cwd);
        }
        catch {
            imported = null;
        }
        if (imported && imported.lock)
            imported = imported.lock;
        if (imported && imported.packages) {
            const { ok, problems } = lockfile.verifyLockfileSync(imported, rootPkg);
            if (ok) {
                ctx.log("Imported package-lock.json into blaze-lock.json.");
                await lockfile.writeLockfileFile(imported, ctx.cwd);
                return installFromLock(ctx, imported, rootPkg, workspaces);
            }
            ctx.log(chalk.yellow("package-lock.json is out of sync with package.json; re-resolving instead of importing." +
                (problems && problems.length
                    ? "\n" + problems.map((p) => `  - ${p}`).join("\n")
                    : "")));
        }
    }
    return resolveAndInstall(ctx, rootPkg, workspaces);
}
async function cmdInstall(ctx, specs) {
    if (ctx.flags.auditFix && ctx.flags.noLockfile) {
        throw new UsageError("--audit-fix cannot be used with --no-lockfile (audit needs a lockfile).");
    }
    if (ctx.flags.global) {
        await installGlobal(ctx, specs);
        return;
    }
    const rootPkg = readPkg(ctx.cwd);
    const allWorkspaces = collectWorkspaces(ctx.cwd, rootPkg);
    const filters = ctx.flags.filter || [];
    if (filters.length > 0 && specs.length === 0) {
        // Filtered bare install: root + selected workspaces only.
        const selected = selectWorkspaces(allWorkspaces, filters, ctx.cwd);
        ctx.log(`Installing root + workspace(s): ${selected.map((w) => w.name).join(", ")}`);
        await resolveAndInstall(ctx, rootPkg, selected);
    }
    else {
        if (ctx.flags.recursive && allWorkspaces.length > 0) {
            ctx.log(`Recursive install: root + ${allWorkspaces.length} workspace package(s).`);
        }
        if (specs.length > 0)
            await installAdd(ctx, specs, rootPkg, allWorkspaces);
        else
            await installBare(ctx, rootPkg, allWorkspaces);
    }
    if (ctx.flags.auditFix)
        await cmdAudit(ctx, ["fix"]);
}
// ---------------------------------------------------------------------------
// uninstall / update
// ---------------------------------------------------------------------------
async function cmdUninstall(ctx, names) {
    if (names.length === 0)
        throw new UsageError("Usage: blaze uninstall <package...>");
    const parsedNames = names.map((n) => parseSpec(n, ctx.cwd).name);
    if (ctx.flags.global) {
        const prefix = globalPrefix(ctx);
        const libDir = path.join(prefix, "lib");
        const manifest = readPkgIfExists(libDir);
        if (!manifest || !manifest.dependencies) {
            ctx.warn("Nothing is installed globally.");
            return;
        }
        for (const name of parsedNames) {
            if (manifest.dependencies[name]) {
                await removeGlobalShims(prefix, name);
                delete manifest.dependencies[name];
                ctx.log(`Uninstalled ${name} (global).`);
            }
            else {
                ctx.warn(`${name} is not installed globally; skipping.`);
            }
        }
        writePkg(libDir, manifest);
        const resolution = await doResolve(ctx, { ...manifest.dependencies }, {}, manifest);
        await doInstall(ctx, resolution, { targetDir: libDir });
        return;
    }
    const rootPkg = readPkg(ctx.cwd);
    const workspaces = collectWorkspaces(ctx.cwd, rootPkg);
    const target = ctx.flags.workspace
        ? await pickTargetPackage(ctx, rootPkg, workspaces)
        : { dir: ctx.cwd, pkg: rootPkg };
    let removed = 0;
    for (const name of parsedNames) {
        let found = false;
        for (const section of ["dependencies", "devDependencies"]) {
            if (target.pkg[section] && target.pkg[section][name] !== undefined) {
                delete target.pkg[section][name];
                found = true;
            }
        }
        if (found) {
            removed++;
            ctx.log(`Removed ${name} from package.json.`);
            await fsp
                .rm(path.join(ctx.cwd, "node_modules", name), { recursive: true, force: true })
                .catch(() => { });
        }
        else {
            ctx.warn(`${name} was not found in dependencies; skipping.`);
        }
    }
    if (removed === 0)
        return;
    writePkg(target.dir, target.pkg);
    await resolveAndInstall(ctx, rootPkg, workspaces);
}
async function cmdUpdate(ctx, names) {
    const rootPkg = readPkg(ctx.cwd);
    const workspaces = collectWorkspaces(ctx.cwd, rootPkg);
    if (names.length > 0) {
        const { fetchPackageMeta } = core("./registry");
        let changed = 0;
        for (const arg of names) {
            const { name, range } = parseSpec(arg, ctx.cwd);
            const section = rootPkg.dependencies && rootPkg.dependencies[name] !== undefined
                ? "dependencies"
                : rootPkg.devDependencies && rootPkg.devDependencies[name] !== undefined
                    ? "devDependencies"
                    : null;
            if (!section) {
                ctx.warn(`${name} is not in package.json; skipping.`);
                continue;
            }
            const current = rootPkg[section][name];
            if (isNonRegistrySpec(current)) {
                ctx.warn(`${name} uses a non-registry spec (${current}); skipping.`);
                continue;
            }
            let next;
            if (range) {
                next = range;
            }
            else {
                const meta = await fetchPackageMeta(name, {
                    offline: !!ctx.flags.offline,
                    cwd: ctx.cwd,
                    config: ctx.config(),
                });
                const latest = meta["dist-tags"] && meta["dist-tags"].latest;
                if (!latest)
                    throw new Error(`No latest version found for ${name}.`);
                next = ctx.flags.saveExact ? latest : `^${latest}`;
            }
            rootPkg[section][name] = next;
            changed++;
            ctx.log(`Updated ${name} to ${next} in ${section}.`);
        }
        if (changed === 0) {
            process.exitCode = 1;
            return;
        }
        writePkg(ctx.cwd, rootPkg);
    }
    // Bare update re-resolves within existing ranges; named update has
    // already widened the named ranges above. Either way the tree and
    // lockfile are refreshed by a real install.
    await resolveAndInstall(ctx, rootPkg, workspaces);
}
// ---------------------------------------------------------------------------
// run / exec
// ---------------------------------------------------------------------------
function scriptEnv(ctx, extra = {}) {
    const binDir = path.join(ctx.cwd, "node_modules", ".bin");
    return {
        ...process.env,
        PATH: binDir + path.delimiter + (process.env.PATH || ""),
        INIT_CWD: ctx.cwd,
        ...extra,
    };
}
/** Spawn a shell command, inherit stdio, resolve with its exit code. */
function runShell(ctx, command, args, env, cwd = ctx.cwd) {
    return new Promise((resolve) => {
        const isWin = process.platform === "win32";
        const child = isWin
            ? spawn("cmd.exe", ["/d", "/s", "/c", command], {
                cwd,
                env,
                stdio: "inherit",
            })
            : spawn("/bin/sh", ["-c", command], { cwd, env, stdio: "inherit" });
        child.on("error", (err) => {
            console.error(`Failed to run "${command}": ${err.message}`);
            resolve(1);
        });
        child.on("close", (code, signal) => {
            if (signal) {
                // Mirror the child's death so callers see the same signal.
                process.kill(process.pid, signal);
                resolve(1);
            }
            else
                resolve(code === null ? 1 : code);
        });
    });
}
function shellQuote(arg) {
    if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg))
        return arg;
    return `'${String(arg).replace(/'/g, `'\\''`)}'`;
}
async function runScriptIn(ctx, dir, pkg, scriptName, forward, label) {
    const scripts = pkg.scripts || {};
    const env = scriptEnv(ctx, {
        npm_package_name: pkg.name || "",
        npm_package_version: pkg.version || "",
    });
    // Workspace scripts see their own node_modules/.bin first, root second.
    const localBin = path.join(dir, "node_modules", ".bin");
    if (dir !== ctx.cwd)
        env.PATH = localBin + path.delimiter + env.PATH;
    for (const phase of [`pre${scriptName}`, scriptName, `post${scriptName}`]) {
        if (!scripts[phase])
            continue;
        const args = phase === scriptName ? forward : [];
        const command = scripts[phase] + (args.length ? " " + args.map(shellQuote).join(" ") : "");
        ctx.log(chalk.gray(`> ${label ? label + " " : ""}${phase}: ${command}`));
        const code = await runShell(ctx, command, args, {
            ...env,
            npm_lifecycle_event: phase,
        }, dir);
        if (code !== 0)
            return code;
    }
    return 0;
}
async function cmdRun(ctx, rawArgs, globalOpts = {}) {
    // Leading workspace flags: --filter <pat> (repeatable), -r/--recursive,
    // --if-present. Everything from the script name on is the script's.
    const filters = [...(globalOpts.filter || [])];
    let recursive = !!globalOpts.recursive;
    let ifPresent = !!globalOpts.ifPresent;
    let i = 0;
    for (; i < rawArgs.length; i++) {
        const arg = rawArgs[i];
        if (arg === "--filter") {
            if (rawArgs[i + 1] === undefined)
                throw new UsageError("--filter requires a value.");
            filters.push(rawArgs[++i]);
        }
        else if (arg.startsWith("--filter="))
            filters.push(arg.slice(9));
        else if (arg === "-r" || arg === "--recursive")
            recursive = true;
        else if (arg === "--if-present")
            ifPresent = true;
        else
            break;
    }
    const args = rawArgs.slice(i);
    const pkg = readPkg(ctx.cwd);
    const scriptName = args[0];
    let forward = args.slice(1);
    if (forward[0] === "--")
        forward = forward.slice(1);
    if (recursive || filters.length > 0) {
        const workspaces = collectWorkspaces(ctx.cwd, pkg);
        const selected = selectWorkspaces(workspaces, filters, ctx.cwd);
        if (!scriptName) {
            for (const ws of selected) {
                ctx.log(`${ws.name} scripts:`);
                const names = Object.keys(ws.pkg.scripts || {});
                if (names.length === 0)
                    ctx.log("  (none)");
                for (const n of names)
                    ctx.log(`  ${n}: ${ws.pkg.scripts[n]}`);
            }
            return;
        }
        const runnable = selected.filter((ws) => (ws.pkg.scripts || {})[scriptName]);
        const missing = selected.filter((ws) => !(ws.pkg.scripts || {})[scriptName]);
        if (missing.length > 0 && !ifPresent && filters.length > 0) {
            console.error(`No script named "${scriptName}" in: ${missing.map((w) => w.name).join(", ")}. ` +
                "Use --if-present to skip packages without it.");
            process.exitCode = 1;
            return;
        }
        if (runnable.length === 0) {
            if (ifPresent) {
                ctx.log(`No workspace package defines "${scriptName}"; skipping (--if-present).`);
                return;
            }
            console.error(`No workspace package defines a script named "${scriptName}".`);
            process.exitCode = 1;
            return;
        }
        // Run every selected package; report all failures, exit with the
        // first non-zero code so CI sees the failure.
        let firstFailure = 0;
        for (const ws of runnable) {
            const code = await runScriptIn(ctx, ws.dir, ws.pkg, scriptName, forward, ws.name);
            if (code !== 0 && firstFailure === 0)
                firstFailure = code;
        }
        if (firstFailure !== 0)
            process.exitCode = firstFailure;
        return;
    }
    const scripts = pkg.scripts || {};
    if (!scriptName) {
        ctx.log("Available scripts:");
        const names = Object.keys(scripts);
        if (names.length === 0)
            ctx.log("  (none defined in package.json)");
        for (const name of names)
            ctx.log(`  ${name}: ${scripts[name]}`);
        return;
    }
    if (!scripts[scriptName]) {
        if (ifPresent)
            return;
        console.error(`No script named "${scriptName}" in package.json.`);
        const names = Object.keys(scripts);
        if (names.length) {
            console.error("Available scripts:");
            for (const name of names)
                console.error(`  ${name}: ${scripts[name]}`);
        }
        process.exitCode = 1;
        return;
    }
    const code = await runScriptIn(ctx, ctx.cwd, pkg, scriptName, forward, "");
    if (code !== 0)
        process.exitCode = code;
}
/** Run an installed package bin file, inheriting stdio. */
function runBinFile(ctx, binPath, args, extraPathDir) {
    return new Promise((resolve) => {
        const env = scriptEnv(ctx);
        if (extraPathDir)
            env.PATH = extraPathDir + path.delimiter + env.PATH;
        let command = binPath;
        let commandArgs = args;
        const isJs = /\.(cjs|mjs|js)$/.test(binPath);
        let shebang = "";
        try {
            shebang = fs.readFileSync(binPath, "utf8").slice(0, 128);
        }
        catch {
            // Unreadable bin file; fall back to the extension check.
        }
        if (isJs || /^#!.*\bnode\b/.test(shebang) || process.platform === "win32") {
            command = process.execPath;
            commandArgs = [binPath, ...args];
        }
        const child = spawn(command, commandArgs, {
            cwd: ctx.cwd,
            env,
            stdio: "inherit",
        });
        child.on("error", (err) => {
            console.error(`Failed to execute ${binPath}: ${err.message}`);
            resolve(1);
        });
        child.on("close", (code, signal) => {
            if (signal) {
                process.kill(process.pid, signal);
                resolve(1);
            }
            else
                resolve(code === null ? 1 : code);
        });
    });
}
function binMapFor(pkgDir) {
    const manifest = readPkgIfExists(pkgDir);
    if (!manifest || !manifest.bin)
        return {};
    if (typeof manifest.bin === "string") {
        const unscoped = (manifest.name || path.basename(pkgDir)).split("/").pop();
        return { [unscoped]: manifest.bin };
    }
    return manifest.bin;
}
async function cmdExec(ctx, rawArgs) {
    // Leading flags: -p/--package <spec> (repeatable), --offline,
    // --ignore-scripts, -q/--quiet. First positional is the command;
    // everything after it is forwarded verbatim.
    const packageSpecs = [];
    let i = 0;
    for (; i < rawArgs.length; i++) {
        const arg = rawArgs[i];
        if (arg === "-p" || arg === "--package") {
            if (rawArgs[i + 1] === undefined)
                throw new UsageError(`${arg} requires a package name.`);
            packageSpecs.push(rawArgs[++i]);
        }
        else if (arg.startsWith("--package=")) {
            packageSpecs.push(arg.slice("--package=".length));
        }
        else if (arg === "--offline")
            ctx.flags.offline = true;
        else if (arg === "--ignore-scripts")
            ctx.flags.ignoreScripts = true;
        else if (arg === "-q" || arg === "--quiet")
            ctx.quiet = true;
        else
            break;
    }
    const commandArg = rawArgs[i];
    if (!commandArg) {
        throw new UsageError("Usage: blaze exec [-p <package>] <command> [args...]");
    }
    let forward = rawArgs.slice(i + 1);
    if (forward[0] === "--")
        forward = forward.slice(1);
    // Local bin first (npm exec behaviour) when no package was named and
    // the command carries no version spec.
    if (packageSpecs.length === 0 && !commandArg.includes("@")) {
        const localBin = path.join(ctx.cwd, "node_modules", ".bin", commandArg);
        if (fs.existsSync(localBin)) {
            process.exitCode = await runBinFile(ctx, localBin, forward);
            return;
        }
    }
    const specs = packageSpecs.length > 0 ? packageSpecs : [commandArg];
    const parsed = specs.map((s) => parseSpec(s, ctx.cwd));
    const deps = {};
    for (const p of parsed)
        deps[p.name] = p.spec;
    const resolution = await doResolve(ctx, deps, {}, { name: "blaze-exec", version: "0.0.0" });
    const primary = parsed[0];
    const primaryEntry = resolution.packages[`node_modules/${primary.name}`];
    const version = primaryEntry && primaryEntry.version ? primaryEntry.version : "latest";
    const execHome = path.join(EXEC_DIR, `${primary.name}@${version}`);
    const installedMarker = path.join(execHome, "node_modules", primary.name, "package.json");
    if (!fs.existsSync(installedMarker)) {
        await fsp.mkdir(execHome, { recursive: true });
        writePkg(execHome, {
            name: "blaze-exec",
            private: true,
            dependencies: deps,
        });
        await doInstall(ctx, resolution, { targetDir: execHome });
    }
    // Find the bin: exact command name in any installed package, else the
    // primary package's only bin, else a bin named like the package.
    const wantedBin = packageSpecs.length > 0 ? commandArg : null;
    let chosen = null;
    const available = [];
    for (const p of parsed) {
        const pkgDir = path.join(execHome, "node_modules", p.name);
        for (const [binName, rel] of Object.entries(binMapFor(pkgDir))) {
            available.push(binName);
            if (wantedBin && binName === wantedBin) {
                chosen = path.join(pkgDir, rel);
            }
        }
    }
    if (!chosen) {
        const pkgDir = path.join(execHome, "node_modules", primary.name);
        const bins = binMapFor(pkgDir);
        const unscoped = primary.name.split("/").pop();
        const rel = bins[unscoped] || (Object.keys(bins).length === 1 ? Object.values(bins)[0] : undefined);
        if (rel)
            chosen = path.join(pkgDir, rel);
    }
    if (!chosen) {
        throw new Error(`${primary.name}@${version} provides no runnable bin${wantedBin ? ` named "${wantedBin}"` : ""}` +
            (available.length ? `. Available: ${available.join(", ")}` : "."));
    }
    process.exitCode = await runBinFile(ctx, chosen, forward, path.join(execHome, "node_modules", ".bin"));
}
// ---------------------------------------------------------------------------
// outdated
// ---------------------------------------------------------------------------
function lockedTopLevelVersions(lock) {
    const versions = {};
    if (!lock)
        return versions;
    if (lock.legacy) {
        for (const [name, info] of Object.entries(lock.raw || {})) {
            if (info && info.version)
                versions[name] = info.version;
        }
        return versions;
    }
    for (const [key, entry] of Object.entries(lock.packages || {})) {
        const match = key.match(/^node_modules\/((?:@[^/]+\/)?[^/]+)$/);
        if (match && entry && entry.version)
            versions[match[1]] = entry.version;
    }
    return versions;
}
async function cmdOutdated(ctx) {
    const pkg = readPkg(ctx.cwd);
    const lockfile = core("./lockfile");
    let lock = null;
    try {
        lock = await lockfile.readLockfileFile(ctx.cwd);
    }
    catch {
        lock = null;
    }
    const locked = lockedTopLevelVersions(lock);
    const { fetchPackageMeta } = core("./registry");
    const declared = [
        ...Object.entries(pkg.dependencies || {}).map(([name, range]) => ({ name, range, type: "dependencies" })),
        ...Object.entries(pkg.devDependencies || {}).map(([name, range]) => ({ name, range, type: "devDependencies" })),
    ].filter(({ range }) => !isNonRegistrySpec(range));
    const rows = await Promise.all(declared.map(async ({ name, range, type }) => {
        const installedManifest = readPkgIfExists(path.join(ctx.cwd, "node_modules", name));
        const current = locked[name] || (installedManifest && installedManifest.version) || null;
        let wanted = null;
        let latest = null;
        let error = null;
        try {
            const meta = await fetchPackageMeta(name, {
                offline: !!ctx.flags.offline,
                cwd: ctx.cwd,
                config: ctx.config(),
            });
            latest = meta["dist-tags"] ? meta["dist-tags"].latest : null;
            const versions = Object.keys(meta.versions || {});
            wanted =
                range === "latest" || range === "*"
                    ? latest
                    : semver.maxSatisfying(versions, range) || latest;
        }
        catch (err) {
            error = err.message;
        }
        return { name, current, wanted, latest, type, error };
    }));
    const outdated = rows.filter((r) => r.error ||
        (r.current && r.wanted && r.current !== r.wanted) ||
        (r.wanted && r.latest && r.wanted !== r.latest));
    if (ctx.json) {
        const out = {};
        for (const r of outdated) {
            out[r.name] = {
                current: r.current,
                wanted: r.wanted,
                latest: r.latest,
                type: r.type,
                ...(r.error ? { error: r.error } : {}),
            };
        }
        console.log(JSON.stringify(out, null, 2));
        return; // outdated always exits 0
    }
    if (outdated.length === 0) {
        ctx.log("All dependencies are up to date.");
        return;
    }
    const widths = {
        name: Math.max(7, ...outdated.map((r) => r.name.length)),
        current: Math.max(7, ...outdated.map((r) => String(r.current || "-").length)),
        wanted: Math.max(6, ...outdated.map((r) => String(r.wanted || "-").length)),
        latest: Math.max(6, ...outdated.map((r) => String(r.latest || "-").length)),
    };
    const pad = (s, w) => String(s).padEnd(w);
    console.log(`${pad("Package", widths.name)}  ${pad("Current", widths.current)}  ${pad("Wanted", widths.wanted)}  ${pad("Latest", widths.latest)}  Type`);
    for (const r of outdated) {
        console.log(`${pad(r.name, widths.name)}  ${pad(r.current || "-", widths.current)}  ${pad(r.wanted || "-", widths.wanted)}  ${pad(r.latest || "-", widths.latest)}  ${r.type}${r.error ? `  (error: ${r.error})` : ""}`);
    }
}
// ---------------------------------------------------------------------------
// audit
// ---------------------------------------------------------------------------
/** BFS dependency paths from the root through lockfile packages. */
function dependencyPaths(lock, rootPkg) {
    const packages = (lock && lock.packages) || {};
    const paths = new Map(); // lock key -> [names from root]
    const queue = [];
    const rootDeps = {
        ...(rootPkg.dependencies || {}),
        ...(rootPkg.devDependencies || {}),
    };
    for (const name of Object.keys(rootDeps)) {
        const key = `node_modules/${name}`;
        if (packages[key] && !paths.has(key)) {
            paths.set(key, [name]);
            queue.push(key);
        }
    }
    const resolveKey = (fromKey, depName) => {
        let base = fromKey;
        for (;;) {
            const candidate = base ? `${base}/node_modules/${depName}` : `node_modules/${depName}`;
            if (packages[candidate])
                return candidate;
            if (!base)
                return null;
            const stripped = base.replace(/\/node_modules\/(?:@[^/]+\/)?[^/]+$/, "");
            if (stripped === base)
                return null;
            base = stripped;
        }
    };
    while (queue.length > 0) {
        const key = queue.shift();
        const entry = packages[key] || {};
        for (const depName of Object.keys(entry.dependencies || {})) {
            const depKey = resolveKey(key, depName);
            if (depKey && !paths.has(depKey)) {
                paths.set(depKey, [...paths.get(key), depName]);
                queue.push(depKey);
            }
        }
    }
    return paths;
}
async function patchedVersionFor(ctx, name, advisory, installedVersion) {
    const declared = advisory.patched_versions || advisory.patchedVersions;
    if (typeof declared === "string") {
        const match = declared.match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/);
        if (match)
            return match[0];
    }
    // The bulk endpoint does not always include patched_versions; derive
    // the lowest published version that is no longer vulnerable.
    try {
        const { fetchPackageMeta } = core("./registry");
        const meta = await fetchPackageMeta(name, {
            offline: !!ctx.flags.offline,
            cwd: ctx.cwd,
            config: ctx.config(),
        });
        const candidates = Object.keys(meta.versions || {})
            .filter((v) => semver.valid(v) && !semver.prerelease(v))
            .filter((v) => !semver.satisfies(v, advisory.vulnerable_versions, {
            includePrerelease: true,
        }) && (!installedVersion || semver.gt(v, installedVersion)))
            .sort(semver.compare);
        return candidates[0] || null;
    }
    catch {
        return null;
    }
}
async function collectAuditFindings(ctx) {
    const rootPkg = readPkg(ctx.cwd);
    const lockfile = core("./lockfile");
    const lock = await lockfile.readLockfileFile(ctx.cwd);
    if (!lock) {
        throw new Error("No blaze-lock.json found. Run `blaze install` first, then `blaze audit`.");
    }
    // {name: [versions]} for the bulk advisory endpoint, plus the lock
    // keys each installed copy lives at (for dependency paths).
    const byName = new Map(); // name -> Map(version -> [keys])
    const addCopy = (name, version, key) => {
        if (!name || !version || !semver.valid(version))
            return;
        if (!byName.has(name))
            byName.set(name, new Map());
        const versions = byName.get(name);
        if (!versions.has(version))
            versions.set(version, []);
        if (key)
            versions.get(version).push(key);
    };
    if (lock.legacy) {
        for (const [name, info] of Object.entries(lock.raw || {})) {
            addCopy(name, info && info.version, null);
        }
    }
    else {
        for (const [key, entry] of Object.entries(lock.packages || {})) {
            if (key === "" || !entry)
                continue;
            const name = entry.name || (key.match(/node_modules\/((?:@[^/]+\/)?[^/]+)$/) || [])[1];
            addCopy(name, entry.version, key);
        }
    }
    const payload = {};
    for (const [name, versions] of byName)
        payload[name] = [...versions.keys()];
    const npmrc = core("./npmrc");
    const registry = npmrc.registryFor(ctx.config(), rootPkg.name);
    const url = `${registry.replace(/\/$/, "")}/-/npm/v1/security/advisories/bulk`;
    const axios = require("axios");
    require("./proxyConfig");
    const { describeHttpError } = core("./network");
    let data;
    const authHeaders = npmrc.authHeadersFor(ctx.config(), url);
    try {
        const res = await axios.post(url, payload, {
            headers: { "Content-Type": "application/json", ...authHeaders },
            timeout: ctx.timeout || undefined,
        });
        data = res.data || {};
    }
    catch (err) {
        const status = err.response && err.response.status;
        if ((status === 401 || status === 403) && Object.keys(authHeaders).length > 0) {
            // A stale token in ~/.npmrc must not break auditing against a
            // registry whose advisory endpoint is public; retry once without
            // credentials before giving up.
            try {
                const res = await axios.post(url, payload, {
                    headers: { "Content-Type": "application/json" },
                    timeout: ctx.timeout || undefined,
                });
                data = res.data || {};
            }
            catch (retryErr) {
                throw new Error(`Audit request to ${url} failed: ${describeHttpError(retryErr)} ` +
                    `(also failed with the .npmrc auth token: ${describeHttpError(err)}; ` +
                    `check the auth token in your .npmrc)`);
            }
        }
        else {
            throw new Error(`Audit request to ${url} failed: ${describeHttpError(err)}`);
        }
    }
    const paths = dependencyPaths(lock, rootPkg);
    const directNames = new Set([
        ...Object.keys(rootPkg.dependencies || {}),
        ...Object.keys(rootPkg.devDependencies || {}),
    ]);
    const findings = [];
    for (const [name, advisories] of Object.entries(data)) {
        for (const advisory of advisories || []) {
            const installed = byName.get(name);
            if (!installed)
                continue;
            for (const [version, keys] of installed) {
                if (advisory.vulnerable_versions &&
                    !semver.satisfies(version, advisory.vulnerable_versions, {
                        includePrerelease: true,
                    })) {
                    continue;
                }
                const patched = await patchedVersionFor(ctx, name, advisory, version);
                const keyPaths = keys
                    .map((k) => paths.get(k))
                    .filter(Boolean)
                    .map((p) => [rootPkg.name || "(root)", ...p].join(" > "));
                findings.push({
                    name,
                    version,
                    severity: advisory.severity || "unknown",
                    title: advisory.title || "",
                    url: advisory.url || null,
                    vulnerable: advisory.vulnerable_versions || null,
                    patched,
                    direct: directNames.has(name),
                    paths: keyPaths.length ? keyPaths : [`${rootPkg.name || "(root)"} > ${name}`],
                });
            }
        }
    }
    const severityRank = { critical: 0, high: 1, moderate: 2, low: 3, info: 4 };
    findings.sort((a, b) => (severityRank[a.severity] ?? 5) - (severityRank[b.severity] ?? 5) ||
        a.name.localeCompare(b.name));
    return { rootPkg, findings };
}
function auditSummary(findings) {
    const bySeverity = {};
    for (const f of findings)
        bySeverity[f.severity] = (bySeverity[f.severity] || 0) + 1;
    return { total: findings.length, bySeverity };
}
async function cmdAudit(ctx, positionals) {
    const fix = positionals[0] === "fix";
    if (positionals.length > 0 && !fix) {
        throw new UsageError("Usage: blaze audit [fix] [--json]");
    }
    const { rootPkg, findings } = await collectAuditFindings(ctx);
    let fixed = [];
    let remaining = findings;
    if (fix && findings.length > 0) {
        const bumps = new Map(); // name -> patched version (direct deps only)
        for (const f of findings) {
            if (f.direct && f.patched)
                bumps.set(f.name, f.patched);
        }
        if (bumps.size > 0) {
            for (const [name, patched] of bumps) {
                for (const section of ["dependencies", "devDependencies"]) {
                    if (rootPkg[section] && rootPkg[section][name] !== undefined) {
                        if (isNonRegistrySpec(rootPkg[section][name]))
                            continue;
                        rootPkg[section][name] = `^${patched}`;
                        fixed.push({ name, to: `^${patched}` });
                    }
                }
            }
            if (fixed.length > 0) {
                writePkg(ctx.cwd, rootPkg);
                const workspaces = collectWorkspaces(ctx.cwd, rootPkg);
                // Fix through blaze itself — never shell out to npm install.
                const quietCtx = ctx.json ? { ...ctx, log: () => { } } : ctx;
                await resolveAndInstall(quietCtx, rootPkg, workspaces);
                remaining = findings.filter((f) => !bumps.has(f.name));
            }
        }
    }
    if (ctx.json) {
        console.log(JSON.stringify({
            advisories: findings,
            summary: auditSummary(findings),
            ...(fix ? { fixed, remaining: auditSummary(remaining) } : {}),
        }, null, 2));
    }
    else if (findings.length === 0) {
        ctx.log(chalk.green("No known vulnerabilities found."));
    }
    else {
        for (const f of findings) {
            console.log(chalk.red.bold(`\n${f.name}@${f.version}`) +
                `  ${chalk.yellow(f.severity)}  ${f.title}`);
            if (f.vulnerable)
                console.log(`  Vulnerable: ${f.vulnerable}`);
            console.log(`  Patched: ${f.patched ? `>=${f.patched}` : "no patched version known"}`);
            if (f.url)
                console.log(`  ${f.url}`);
            for (const p of f.paths)
                console.log(chalk.gray(`  Path: ${p}`));
            if (!f.direct) {
                console.log(chalk.gray("  (transitive dependency — `blaze audit fix` cannot bump it directly)"));
            }
        }
        const summary = auditSummary(findings);
        console.log(`\nFound ${summary.total} vulnerabilit${summary.total === 1 ? "y" : "ies"}: ` +
            Object.entries(summary.bySeverity)
                .map(([sev, n]) => `${n} ${sev}`)
                .join(", "));
        if (fix) {
            if (fixed.length) {
                console.log(chalk.green(`Fixed by updating: ${fixed.map((f) => `${f.name} to ${f.to}`).join(", ")}`));
            }
            if (remaining.length) {
                console.log(chalk.yellow(`${remaining.length} finding(s) remain (transitive or unpatched); update the direct dependency that pulls them in.`));
            }
        }
        else {
            console.log("Run `blaze audit fix` to update direct dependencies to patched versions.");
        }
    }
    // Like npm audit: non-zero when vulnerabilities are (still) present.
    if (fix ? remaining.length > 0 : findings.length > 0)
        process.exitCode = 1;
}
// ---------------------------------------------------------------------------
// publish / fix / doctor / clean / list / info / graph / link / version /
// status / init / prefetch / clean-github-specs
// ---------------------------------------------------------------------------
/**
 * Resolve the package directory for pack/publish: an explicit path
 * positional, a single --workspace/--filter workspace, or cwd.
 */
function packTargetDir(ctx, positionals) {
    if (positionals.length > 1) {
        throw new UsageError("Expected at most one package directory.");
    }
    if (positionals[0]) {
        const dir = path.resolve(ctx.cwd, positionals[0]);
        if (!fs.existsSync(path.join(dir, "package.json"))) {
            throw new UsageError(`No package.json in ${dir}. Pass a package directory, e.g. blaze publish ./packages/foo`);
        }
        return dir;
    }
    const filters = [
        ...(ctx.flags.workspace ? [ctx.flags.workspace] : []),
        ...(ctx.flags.filter || []),
    ];
    if (filters.length) {
        const pkg = readPkg(ctx.cwd);
        const selected = selectWorkspaces(collectWorkspaces(ctx.cwd, pkg), filters, ctx.cwd);
        if (selected.length !== 1) {
            throw new UsageError(`pack/publish needs exactly one workspace, matched ${selected.length}: ` +
                selected.map((w) => w.name).join(", "));
        }
        return selected[0].dir;
    }
    return ctx.cwd;
}
function printTarballSummary(ctx, pkg, tarball, excludedSecrets) {
    for (const secret of excludedSecrets || []) {
        ctx.warn(chalk.yellow(`⚠ Excluded secret-looking file from tarball: ${secret}`));
    }
    if (ctx.json)
        return;
    ctx.log(chalk.bold(`\n${pkg.name}@${pkg.version} tarball contents:`));
    for (const file of tarball.files) {
        ctx.log(`  ${String(file.size).padStart(8)}  ${file.path}`);
    }
    ctx.log(`\n${tarball.files.length} files, ${tarball.size} bytes packed, ` +
        `${tarball.unpackedSize} bytes unpacked`);
    ctx.log(`integrity: ${tarball.integrity}`);
    ctx.log(`shasum:    ${tarball.shasum}`);
}
async function cmdPack(ctx, positionals) {
    const dir = packTargetDir(ctx, positionals);
    const { packPackage } = core("./publish");
    const { pkg, excludedSecrets, tarball } = await packPackage(dir, {
        phase: "pack",
        ignoreScripts: !!ctx.flags.ignoreScripts,
        log: (...args) => ctx.log(...args),
    });
    printTarballSummary(ctx, pkg, tarball, excludedSecrets);
    let written = null;
    if (!ctx.flags.dryRun) {
        const destDir = ctx.flags.packDestination
            ? path.resolve(ctx.cwd, ctx.flags.packDestination)
            : ctx.cwd;
        await fsp.mkdir(destDir, { recursive: true });
        written = path.join(destDir, tarball.filename);
        await fsp.writeFile(written, tarball.buffer);
        ctx.log(chalk.green(`\nWrote ${written}`));
    }
    else {
        ctx.log("\n[dry-run] No tarball written.");
    }
    if (ctx.json) {
        console.log(JSON.stringify({
            name: pkg.name,
            version: pkg.version,
            filename: tarball.filename,
            written,
            dryRun: !!ctx.flags.dryRun,
            files: tarball.files,
            size: tarball.size,
            unpackedSize: tarball.unpackedSize,
            integrity: tarball.integrity,
            shasum: tarball.shasum,
            excludedSecrets,
        }, null, 2));
    }
}
async function cmdPublish(ctx, positionals) {
    const dir = packTargetDir(ctx, positionals);
    const { publishPackage } = core("./publish");
    const result = await publishPackage(dir, {
        registry: ctx.flags.registry,
        tag: ctx.flags.tag,
        access: ctx.flags.access,
        otp: ctx.flags.otp,
        dryRun: !!ctx.flags.dryRun,
        strict: !!ctx.flags.strict,
        ignoreScripts: !!ctx.flags.ignoreScripts,
        config: ctx.config(),
        log: (...args) => ctx.log(...args),
        warn: (...args) => ctx.warn(chalk.yellow(...args)),
    });
    if (ctx.json)
        console.log(JSON.stringify(result, null, 2));
}
async function cmdFix(ctx) {
    const pkg = readPkg(ctx.cwd);
    const { runDoctor, findUnusedDependencies } = require("./diagnostics");
    const unused = findUnusedDependencies(ctx.cwd, pkg);
    const doctor = await runDoctor(!!ctx.flags.apply, false, { cwd: ctx.cwd });
    if (ctx.json) {
        console.log(JSON.stringify({ apply: !!ctx.flags.apply, unusedDependencies: unused, doctor }, null, 2));
    }
    else {
        if (unused.length) {
            console.log(`\nPossibly unused dependencies: ${unused.join(", ")}`);
        }
        else {
            console.log("\nNo unused dependencies detected.");
        }
    }
    if (!ctx.flags.apply) {
        if (!ctx.json) {
            console.log("\nReport only — nothing was changed. Re-run with `blaze fix --apply` to remove broken symlinks and unused dependencies.");
        }
        return;
    }
    if (unused.length) {
        await cmdUninstall(ctx, unused);
    }
    if (!ctx.json)
        console.log("Fixes applied. Review the changes before committing.");
}
async function cmdDoctor(ctx) {
    const { runDoctor } = require("./diagnostics");
    const result = await runDoctor(!!ctx.flags.fix, ctx.json, { cwd: ctx.cwd });
    if (!result.ok)
        process.exitCode = 1;
}
async function cmdClean(ctx) {
    const targets = [
        path.join(ctx.cwd, "node_modules"),
        path.join(ctx.cwd, ".cache"),
    ];
    if (ctx.flags.cache || ctx.flags.all)
        targets.push(CACHE_DIR);
    if (ctx.flags.store || ctx.flags.all)
        targets.push(STORE_DIR);
    let removed = 0;
    for (const target of targets) {
        if (!fs.existsSync(target))
            continue;
        await fsp.rm(target, { recursive: true, force: true });
        removed++;
        ctx.log(`Removed ${target}`);
    }
    if (removed === 0)
        ctx.log("Nothing to clean.");
}
function installedPackageNames(nodeModulesDir) {
    try {
        return require("./diagnostics").listInstalled(nodeModulesDir);
    }
    catch {
        return [];
    }
}
function cmdList(ctx) {
    if (ctx.flags.global) {
        const prefix = globalPrefix(ctx);
        const manifest = readPkgIfExists(path.join(prefix, "lib"));
        const deps = (manifest && manifest.dependencies) || {};
        if (ctx.json) {
            console.log(JSON.stringify({ prefix, dependencies: deps }, null, 2));
            return;
        }
        console.log(`Global packages in ${prefix}:`);
        const names = Object.keys(deps);
        if (names.length === 0)
            console.log("  (none)");
        for (const name of names)
            console.log(`  ${name}@${deps[name]}`);
        return;
    }
    const pkg = readPkg(ctx.cwd);
    const describe = (section) => {
        const out = {};
        for (const [name, range] of Object.entries(pkg[section] || {})) {
            const manifest = readPkgIfExists(path.join(ctx.cwd, "node_modules", name));
            out[name] = { range, installed: manifest ? manifest.version : null };
        }
        return out;
    };
    const dependencies = describe("dependencies");
    const devDependencies = describe("devDependencies");
    const declared = {
        ...(pkg.dependencies || {}),
        ...(pkg.devDependencies || {}),
        ...(pkg.optionalDependencies || {}),
    };
    const diag = require("./diagnostics");
    const { transitive, orphaned } = diag.classifyInstalled(ctx.cwd, {
        ...declared,
        ...diag.workspaceDependencies(ctx.cwd, pkg),
    });
    const orphans = orphaned.map((i) => i.name);
    if (ctx.json) {
        console.log(JSON.stringify({ dependencies, devDependencies, transitive: transitive.length, orphans }, null, 2));
        return;
    }
    const printSection = (title, entries) => {
        console.log(chalk.bold(`\n${title}:`));
        const names = Object.keys(entries);
        if (names.length === 0)
            console.log(chalk.gray("  (none)"));
        for (const name of names) {
            const { range, installed } = entries[name];
            console.log(installed
                ? chalk.green(`  ${name}@${installed}`) + chalk.gray(` (${range})`)
                : chalk.red(`  ${name}@${range} (missing in node_modules)`));
        }
    };
    printSection("Dependencies", dependencies);
    printSection("devDependencies", devDependencies);
    if (transitive.length) {
        console.log(chalk.gray(`\n${transitive.length} transitive package(s) in node_modules (normal).`));
    }
    if (orphans.length) {
        console.log(chalk.yellow(`\nOrphaned in node_modules (not reachable from package.json):\n  ${orphans.slice(0, 10).join("\n  ")}${orphans.length > 10 ? `\n  … (+${orphans.length - 10} more)` : ""}`));
    }
}
async function cmdInfo(ctx, positionals) {
    if (!positionals[0])
        throw new UsageError("Usage: blaze info <package>[@version]");
    const { name, range } = parseSpec(positionals[0], ctx.cwd);
    const { fetchPackageMeta } = core("./registry");
    const meta = await fetchPackageMeta(name, {
        offline: !!ctx.flags.offline,
        cwd: ctx.cwd,
        config: ctx.config(),
    });
    const distTags = meta["dist-tags"] || {};
    let version = distTags.latest;
    if (range) {
        version =
            distTags[range] ||
                semver.maxSatisfying(Object.keys(meta.versions || {}), range) ||
                (meta.versions && meta.versions[range] ? range : null);
        if (!version)
            throw new Error(`No version of ${name} matches "${range}".`);
    }
    const info = (meta.versions || {})[version] || {};
    if (ctx.json) {
        console.log(JSON.stringify({
            name,
            version,
            description: info.description || meta.description || null,
            homepage: info.homepage || meta.homepage || null,
            license: info.license || null,
            distTags,
            dependencies: info.dependencies || {},
            maintainers: (meta.maintainers || []).map((m) => m.name || m),
        }, null, 2));
        return;
    }
    console.log(chalk.bold(`\n${name}@${version}`));
    const description = info.description || meta.description;
    if (description)
        console.log(description);
    if (info.homepage || meta.homepage)
        console.log(`Homepage: ${info.homepage || meta.homepage}`);
    const repo = info.repository && (info.repository.url || info.repository);
    if (repo)
        console.log(`Repository: ${String(repo).replace(/^git\+/, "")}`);
    if (info.license)
        console.log(`License: ${typeof info.license === "string" ? info.license : info.license.type || ""}`);
    console.log(`Dist-tags: ${Object.entries(distTags).map(([t, v]) => `${t}: ${v}`).join(", ")}`);
    const deps = Object.keys(info.dependencies || {});
    if (deps.length)
        console.log(`Dependencies: ${deps.join(", ")}`);
    console.log();
}
async function cmdGraph(ctx) {
    const pkg = readPkg(ctx.cwd);
    const workspaces = collectWorkspaces(ctx.cwd, pkg);
    let packages = null;
    try {
        const lockfile = core("./lockfile");
        const lock = await lockfile.readLockfileFile(ctx.cwd);
        if (lock && !lock.legacy && lock.packages)
            packages = lock.packages;
    }
    catch {
        // No usable lockfile; resolve from package.json below.
    }
    if (!packages) {
        const { deps, devDeps } = mergedDeps(pkg, workspaces, ctx);
        const resolution = await doResolve(ctx, deps, devDeps, pkg);
        packages = resolution.packages;
    }
    const ids = new Map();
    let counter = 0;
    const lines = ["graph TD;"];
    const nodeId = (key, label) => {
        if (!ids.has(key)) {
            const id = `n${counter++}`;
            ids.set(key, id);
            lines.push(`  ${id}["${label}"];`);
        }
        return ids.get(key);
    };
    const rootLabel = `${pkg.name || "root"}@${pkg.version || "0.0.0"}`;
    nodeId("", rootLabel); // register the root node even with no edges
    const labelFor = (key) => {
        const entry = packages[key] || {};
        const name = entry.name || (key.match(/node_modules\/((?:@[^/]+\/)?[^/]+)$/) || [])[1] || key;
        return `${name}@${entry.version || "?"}`;
    };
    const resolveKey = (fromKey, depName) => {
        let base = fromKey;
        for (;;) {
            const candidate = base ? `${base}/node_modules/${depName}` : `node_modules/${depName}`;
            if (packages[candidate])
                return candidate;
            if (!base)
                return null;
            const stripped = base.replace(/\/node_modules\/(?:@[^/]+\/)?[^/]+$/, "");
            if (stripped === base)
                return null;
            base = stripped;
        }
    };
    const edges = new Set();
    const addEdges = (fromKey, depNames) => {
        for (const depName of depNames) {
            const depKey = resolveKey(fromKey, depName);
            if (!depKey)
                continue;
            const edge = `${nodeId(fromKey, fromKey === "" ? rootLabel : labelFor(fromKey))} --> ${nodeId(depKey, labelFor(depKey))}`;
            if (!edges.has(edge)) {
                edges.add(edge);
                lines.push(`  ${edge};`);
            }
        }
    };
    addEdges("", [
        ...Object.keys(pkg.dependencies || {}),
        ...Object.keys(pkg.devDependencies || {}),
    ]);
    for (const [key, entry] of Object.entries(packages)) {
        if (key === "" || !entry)
            continue;
        addEdges(key, Object.keys(entry.dependencies || {}));
    }
    console.log(lines.join("\n"));
}
async function cmdLink(ctx, positionals) {
    if (positionals[0]) {
        const name = parseSpec(positionals[0], ctx.cwd).name;
        const linkPath = path.join(GLOBAL_LINKS_DIR, name);
        if (!fs.existsSync(linkPath)) {
            throw new Error(`No global link for ${name}. Run \`blaze link\` inside the ${name} package first.`);
        }
        const dest = path.join(ctx.cwd, "node_modules", name);
        await fsp.mkdir(path.dirname(dest), { recursive: true });
        await fsp.rm(dest, { recursive: true, force: true });
        try {
            await fsp.symlink(linkPath, dest, process.platform === "win32" ? "junction" : "dir");
            ctx.log(`Linked ${name} into node_modules.`);
        }
        catch (err) {
            if (err.code === "EPERM" || err.code === "EEXIST") {
                await fsp.cp(linkPath, dest, { recursive: true });
                ctx.log(`Copied ${name} into node_modules (symlink not permitted).`);
            }
            else
                throw err;
        }
        return;
    }
    const pkg = readPkg(ctx.cwd);
    if (!pkg.name)
        throw new Error("package.json has no name to link.");
    await fsp.mkdir(GLOBAL_LINKS_DIR, { recursive: true });
    const linkPath = path.join(GLOBAL_LINKS_DIR, pkg.name);
    await fsp.mkdir(path.dirname(linkPath), { recursive: true });
    await fsp.rm(linkPath, { recursive: true, force: true });
    try {
        await fsp.symlink(ctx.cwd, linkPath, process.platform === "win32" ? "junction" : "dir");
        ctx.log(`Linked ${pkg.name} globally at ${linkPath}`);
    }
    catch (err) {
        if (err.code === "EPERM" || err.code === "EEXIST") {
            await fsp.cp(ctx.cwd, linkPath, { recursive: true });
            ctx.log(`Copied ${pkg.name} globally at ${linkPath} (symlink not permitted).`);
        }
        else
            throw err;
    }
}
async function cmdUnlink(ctx, positionals) {
    if (positionals[0]) {
        const name = parseSpec(positionals[0], ctx.cwd).name;
        const dest = path.join(ctx.cwd, "node_modules", name);
        await fsp.rm(dest, { recursive: true, force: true });
        ctx.log(`Unlinked ${name} from node_modules. Run \`blaze install\` to restore it.`);
        return;
    }
    const pkg = readPkg(ctx.cwd);
    const linkPath = path.join(GLOBAL_LINKS_DIR, pkg.name || "");
    await fsp.rm(linkPath, { recursive: true, force: true });
    ctx.log(`Unlinked ${pkg.name} from global links.`);
}
async function cmdVersion(ctx, positionals) {
    const arg = positionals[0];
    if (!arg) {
        console.log(`blaze-install version ${BLAZE_VERSION}`);
        return;
    }
    const pkg = readPkg(ctx.cwd);
    let next;
    if (["major", "minor", "patch", "premajor", "preminor", "prepatch", "prerelease"].includes(arg)) {
        if (!semver.valid(pkg.version)) {
            throw new Error(`Current version "${pkg.version}" is not valid semver.`);
        }
        next = semver.inc(pkg.version, arg);
    }
    else if (semver.valid(arg)) {
        next = semver.valid(arg);
    }
    else {
        throw new UsageError(`"${arg}" is not a valid semver version or bump (major|minor|patch|premajor|preminor|prepatch|prerelease).`);
    }
    const runHook = async (name) => {
        if (ctx.flags.ignoreScripts || !pkg.scripts || !pkg.scripts[name])
            return;
        const code = await runShell(ctx, pkg.scripts[name], [], scriptEnv(ctx));
        if (code !== 0)
            throw new Error(`Script "${name}" failed with exit code ${code}.`);
    };
    await runHook("preversion");
    pkg.version = next;
    writePkg(ctx.cwd, pkg);
    await runHook("postversion");
    ctx.log(`Version bumped to ${next}.`);
    if (ctx.flags.git) {
        for (const gitArgs of [
            ["add", "package.json"],
            ["commit", "-m", `chore: bump version to ${next}`],
            ["tag", `v${next}`],
        ]) {
            const res = spawnSync("git", gitArgs, { cwd: ctx.cwd, stdio: "inherit" });
            if (res.status !== 0) {
                throw new Error(`git ${gitArgs[0]} failed; version in package.json is ${next}, but no further git steps were taken.`);
            }
        }
        ctx.log(`Committed and tagged v${next}.`);
    }
}
function dirStats(dir) {
    let bytes = 0;
    let files = 0;
    if (!fs.existsSync(dir))
        return { exists: false, bytes: 0, files: 0 };
    const stack = [dir];
    while (stack.length) {
        const current = stack.pop();
        let entries;
        try {
            entries = fs.readdirSync(current, { withFileTypes: true });
        }
        catch {
            continue;
        }
        for (const entry of entries) {
            const p = path.join(current, entry.name);
            if (entry.isDirectory())
                stack.push(p);
            else if (entry.isFile()) {
                files++;
                try {
                    bytes += fs.statSync(p).size;
                }
                catch {
                    // File vanished mid-scan; skip it in the size total.
                }
            }
        }
    }
    return { exists: true, bytes, files };
}
function formatBytes(bytes) {
    if (bytes < 1024)
        return `${bytes} B`;
    const units = ["KB", "MB", "GB", "TB"];
    let value = bytes / 1024;
    let unit = units[0];
    for (let i = 1; i < units.length && value >= 1024; i++) {
        value /= 1024;
        unit = units[i];
    }
    return `${value.toFixed(1)} ${unit}`;
}
async function cmdStatus(ctx) {
    const cache = dirStats(CACHE_DIR);
    const store = dirStats(STORE_DIR);
    const execCache = dirStats(EXEC_DIR);
    let metadataFiles = 0;
    try {
        metadataFiles = fs
            .readdirSync(CACHE_DIR)
            .filter((f) => f.startsWith("metadata-") && f.endsWith(".json")).length;
    }
    catch {
        // No cache dir yet; metadata count stays 0.
    }
    const storePackages = installedPackageNames(STORE_DIR).length;
    const prefix = globalPrefix(ctx);
    const globalManifest = readPkgIfExists(path.join(prefix, "lib"));
    const globalPackages = Object.keys((globalManifest && globalManifest.dependencies) || {});
    let lockState = "none";
    try {
        const lock = await core("./lockfile").readLockfileFile(ctx.cwd);
        if (lock && lock.legacy)
            lockState = "legacy-v1";
        else if (lock)
            lockState = "v2";
    }
    catch {
        // Unreadable lockfile; status reports "none".
    }
    const status = {
        version: BLAZE_VERSION,
        node: process.versions.node,
        cwd: ctx.cwd,
        lockfile: lockState,
        cache: { path: CACHE_DIR, ...cache, metadataFiles },
        store: { path: STORE_DIR, ...store, packages: storePackages },
        execCache: { path: EXEC_DIR, ...execCache },
        global: { prefix, packages: globalPackages },
        config: {
            concurrency: ctx.concurrency ?? null,
            timeout: ctx.timeout ?? null,
            linkStrategy: ctx.linkStrategy ?? null,
            registry: ctx.config().registry || null,
        },
    };
    if (ctx.json) {
        console.log(JSON.stringify(status, null, 2));
        return;
    }
    console.log(`blaze-install v${BLAZE_VERSION} (node ${process.versions.node})`);
    console.log(`Project: ${ctx.cwd} (lockfile: ${lockState})`);
    console.log(`Cache: ${CACHE_DIR} — ${formatBytes(cache.bytes)}, ${cache.files} file(s), ${metadataFiles} metadata entr${metadataFiles === 1 ? "y" : "ies"}`);
    console.log(`Store: ${STORE_DIR} — ${formatBytes(store.bytes)}, ${storePackages} package(s)`);
    console.log(`Exec cache: ${EXEC_DIR} — ${formatBytes(execCache.bytes)}`);
    console.log(`Global: ${prefix} — ${globalPackages.length ? globalPackages.join(", ") : "no global packages"}`);
}
async function cmdPrefetch(ctx) {
    const pkg = readPkg(ctx.cwd);
    const workspaces = collectWorkspaces(ctx.cwd, pkg);
    const { deps, devDeps } = mergedDeps(pkg, workspaces, ctx);
    if (Object.keys(deps).length === 0 && Object.keys(devDeps).length === 0) {
        ctx.log("No dependencies to prefetch.");
        return;
    }
    const { prefetchAll } = require("./prefetch");
    await prefetchAll(deps, {
        devDeps,
        cwd: ctx.cwd,
        config: ctx.config(),
        quiet: ctx.quiet || ctx.json,
        concurrency: ctx.concurrency,
        timeout: ctx.timeout,
    });
}
async function cmdCleanGithubSpecs(ctx) {
    const glob = require("glob");
    const files = glob.sync("**/package.json", {
        cwd: ctx.cwd,
        ignore: ["**/node_modules/**"],
    });
    let found = 0;
    for (const file of files) {
        const abs = path.join(ctx.cwd, file);
        const pkg = readPkgIfExists(path.dirname(abs));
        if (!pkg)
            continue;
        let changed = false;
        for (const section of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
            for (const [name, spec] of Object.entries(pkg[section] || {})) {
                // Inspect the spec VALUE (v1 inspected keys, which are names,
                // so it mostly no-opped and could corrupt a manifest).
                if (typeof spec === "string" && /^(github:|git\+|https?:\/\/)/.test(spec)) {
                    found++;
                    console.log(`${file}: ${section}.${name} = ${spec}`);
                    if (ctx.flags.apply) {
                        delete pkg[section][name];
                        changed = true;
                    }
                }
            }
            if (pkg[section] && Object.keys(pkg[section]).length === 0)
                delete pkg[section];
        }
        if (changed)
            writePkg(path.dirname(abs), pkg);
    }
    if (found === 0)
        ctx.log("No GitHub/tarball specs found in any package.json.");
    else if (!ctx.flags.apply) {
        ctx.log(`Found ${found} non-registry spec(s). Report only — re-run with --apply to remove them.`);
    }
    else {
        ctx.log(`Removed ${found} non-registry spec(s). Run \`blaze install\` to refresh the lockfile.`);
    }
}
// ---------------------------------------------------------------------------
// Help / interactive / dispatch
// ---------------------------------------------------------------------------
function printHelp() {
    console.log(`blaze-install v${BLAZE_VERSION} — a fast package manager for Node.js

Usage:
  blaze <command> [options]
  blaze <package>[@range]        Shorthand for: blaze install <package>

Commands:
  init                           Create a new package.json
  install [pkg...]               Install dependencies, or add packages
                                 (aliases: i, add; no command = install)
  uninstall <pkg...>             Remove packages (aliases: rm, remove)
  update [pkg...]                Update within ranges, or named packages
                                 to ^latest (alias: upgrade, up)
  exec [-p pkg] <cmd> [args]     Run a package bin without installing it
                                 into the project (alias: dlx)
  run <script> [-- args]         Run a package.json script (pre/post hooks)
  --filter <pat> run <script>    Run in matching workspace package(s)
  -r, --recursive run <script>   Run in every workspace package
                                 (--if-present skips missing scripts)
  outdated [--json]              Show current / wanted / latest versions
  audit [fix] [--json]           Security audit; fix bumps direct deps
  list [--json] [-g]             List dependencies (alias: ls)
  info <pkg>[@version] [--json]  Show registry info for a package
  graph                          Print a Mermaid dependency graph
  link [pkg] / unlink [pkg]      Link this package globally, or link a
                                 globally linked package into node_modules
  watch [--dry-run]              Watch source files and install missing
                                 imports as they appear
  prefetch                       Cache dependencies/tarballs for --offline
  doctor [--fix] [--json]        Check project health
  fix [--apply]                  Report unused deps / issues; --apply fixes
  clean [--cache] [--store]      Remove node_modules (+ local cache);
                                 --cache also clears ~/.blaze_cache,
                                 --store also clears ~/.blaze_store
  status [--json]                Cache/store locations, sizes and counts
  version [x.y.z|patch|minor|major] [--git]
                                 Print blaze version, or bump package.json
                                 (git commit/tag only with --git)
  pack [dir] [--dry-run] [--json] [--pack-destination <dir>]
                                 Create the publish tarball (npm file rules)
  publish [dir] [--tag <tag>] [--access public|restricted]
          [--registry <url>] [--otp <code>] [--dry-run] [--strict]
                                 Publish to the registry (.npmrc auth)
  help, --help                   Show this help
  --version, -v                  Print blaze version
  --interactive                  Interactive menu (TTY only)

Install options:
  -S, --save                     Save to dependencies (default)
  -D, --save-dev                 Save to devDependencies
  -E, --save-exact               Save the exact resolved version
  -g, --global                   Install globally (~/.blaze_global,
                                 or $BLAZE_GLOBAL_PREFIX)
  --omit=dev, --production       Skip devDependencies
  --frozen-lockfile              Install exactly from blaze-lock.json;
                                 fail if it is missing or out of sync
  --ci                           Frozen install + clean node_modules first
  --ignore-scripts               Do not run lifecycle scripts
  --offline                      Use only the local cache
  --auto-install-peers           Install missing peer dependencies
  --link-strategy <strategy>     How packages are linked from the store
  --concurrency <n>              Parallel downloads/resolution (default 16)
  --timeout <ms>                 Network timeout in milliseconds
  --workspace <name>             Add to a named workspace package
  --no-lockfile                  Do not read or write blaze-lock.json
  --audit-fix                    Run audit fix after installing
  --json                         Machine-readable output where supported
  --quiet, -q                    Suppress non-essential output

Config:
  Defaults for concurrency, timeout, registry and linkStrategy can be
  set in ~/.blaze/config.json and overridden per project in .blazerc
  (JSON). CLI flags override both. Registry/auth also honour .npmrc,
  including per-scope registries.

Examples:
  blaze install
  blaze install react react-dom
  blaze install -D typescript @types/node
  blaze lodash
  blaze install -g typescript
  blaze exec cowsay "hello"
  blaze run build -- --watch
  blaze --filter pkg-a run build
  blaze -r run test
  blaze audit fix
  blaze watch --dry-run`);
}
async function cmdInteractive() {
    if (!process.stdout.isTTY || !process.stdin.isTTY) {
        throw new UsageError("--interactive requires a TTY.");
    }
    const inquirer = (await import("inquirer")).default;
    const { action } = await inquirer.prompt([
        {
            type: "list",
            name: "action",
            message: "What would you like to do?",
            choices: [
                { name: "Install packages", value: "install" },
                { name: "Uninstall a package", value: "uninstall" },
                { name: "Update packages", value: "update" },
                { name: "Audit dependencies", value: "audit" },
                { name: "List installed packages", value: "list" },
                { name: "Show outdated dependencies", value: "outdated" },
                { name: "Show info about a package", value: "info" },
                { name: "Generate dependency graph", value: "graph" },
                { name: "Clean node_modules", value: "clean" },
                { name: "Exit", value: "exit" },
            ],
        },
    ]);
    if (action === "exit")
        return;
    let pkgName = "";
    if (["install", "uninstall", "update", "info"].includes(action)) {
        const answer = await inquirer.prompt([
            { type: "input", name: "pkg", message: "Package name(s), space-separated:" },
        ]);
        pkgName = answer.pkg.trim();
    }
    const args = pkgName ? [action, ...pkgName.split(/\s+/)] : [action];
    await main(args, { fromInteractive: true });
}
/** Load project plugins (./plugins/*.js) for lifecycle hooks. */
function loadPlugins(cwd) {
    const dir = path.join(cwd, "plugins");
    if (!fs.existsSync(dir))
        return [];
    const plugins = [];
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".js"))) {
        try {
            plugins.push(require(path.join(dir, file)));
        }
        catch (err) {
            console.warn(`Failed to load plugin ${file}: ${err.message}`);
        }
    }
    return plugins;
}
const ALIASES = {
    i: "install",
    add: "install",
    rm: "uninstall",
    remove: "uninstall",
    un: "uninstall",
    upgrade: "update",
    up: "update",
    ls: "list",
    dlx: "exec",
    x: "exec",
};
const COMMANDS = new Set([
    "init",
    "install",
    "uninstall",
    "update",
    "exec",
    "run",
    "outdated",
    "audit",
    "list",
    "info",
    "graph",
    "link",
    "unlink",
    "watch",
    "prefetch",
    "doctor",
    "fix",
    "clean",
    "status",
    "version",
    "pack",
    "publish",
    "clean-github-specs",
    "help",
]);
async function main(args = [], internal = {}) {
    const cwd = process.cwd();
    try {
        let argv = [...args];
        if (argv[0] === "--version" || argv[0] === "-v") {
            console.log(`blaze-install version ${BLAZE_VERSION}`);
            return;
        }
        if (argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") {
            printHelp();
            return;
        }
        if (argv.length === 0)
            argv = ["install"];
        if (argv[0] === "--interactive")
            argv = ["interactive", ...argv.slice(1)];
        // Global workspace flags may precede the command:
        //   blaze --filter pkg-a run build
        //   blaze -r run test
        const globalOpts = { filter: [], recursive: false, ifPresent: false };
        while (argv.length > 0) {
            const head = argv[0];
            if (head === "--filter") {
                if (argv[1] === undefined)
                    throw new UsageError("--filter requires a value.");
                globalOpts.filter.push(argv[1]);
                argv = argv.slice(2);
            }
            else if (head.startsWith("--filter=")) {
                globalOpts.filter.push(head.slice(9));
                argv = argv.slice(1);
            }
            else if (head === "-r" || head === "--recursive") {
                globalOpts.recursive = true;
                argv = argv.slice(1);
            }
            else if (head === "--if-present") {
                globalOpts.ifPresent = true;
                argv = argv.slice(1);
            }
            else
                break;
        }
        if (argv.length === 0)
            argv = ["install"];
        let command = ALIASES[argv[0]] || argv[0];
        const rest = argv.slice(1);
        // Bare package shorthand: `blaze lodash` == `blaze install lodash`.
        if (!COMMANDS.has(command) && command !== "interactive") {
            if (isPlausiblePackageSpec(command)) {
                return await main(["install", command, ...rest], internal);
            }
            console.error(`Unknown command: ${command}`);
            printHelp();
            process.exitCode = 1;
            return;
        }
        // run/exec forward arguments verbatim, so they parse their own tail.
        if (command === "run" || command === "exec") {
            const ctx = makeContext({}, cwd);
            if (command === "run")
                await cmdRun(ctx, rest, globalOpts);
            else
                await cmdExec(ctx, rest);
            return;
        }
        const { flags, positionals, passthrough } = parseFlags(rest);
        flags.filter = [...globalOpts.filter, ...(flags.filter || [])];
        if (globalOpts.recursive)
            flags.recursive = true;
        if (globalOpts.ifPresent)
            flags.ifPresent = true;
        if (flags.help) {
            printHelp();
            return;
        }
        const ctx = makeContext(flags, cwd);
        const allPositionals = [...positionals, ...passthrough];
        // Banner: interactive terminals only, never in --json/CI/--quiet.
        const bannerCommands = ["install", "uninstall", "update", "interactive"];
        if (bannerCommands.includes(command) &&
            process.stdout.isTTY &&
            !ctx.json &&
            !ctx.quiet &&
            !ctx.ci &&
            !internal.fromInteractive) {
            console.log(chalk.bold.cyan(`🚀 blaze-install v${BLAZE_VERSION}`));
        }
        const plugins = ctx.json ? [] : loadPlugins(cwd);
        const runHook = async (name, payload) => {
            for (const plugin of plugins) {
                if (typeof plugin[name] === "function") {
                    try {
                        await plugin[name](payload);
                    }
                    catch (err) {
                        ctx.warn(`Plugin ${name} hook failed: ${err.message}`);
                    }
                }
            }
        };
        await runHook("onCommand", { command, args: argv, context: { cwd } });
        switch (command) {
            case "interactive":
                await cmdInteractive(ctx);
                break;
            case "init": {
                const { initPackageJson } = require("./utils");
                await initPackageJson();
                break;
            }
            case "install":
                await runHook("beforeInstall", { args: argv, context: { cwd } });
                await cmdInstall(ctx, allPositionals);
                await runHook("afterInstall", { args: argv, context: { cwd } });
                break;
            case "uninstall":
                await runHook("beforeUninstall", { args: argv, context: { cwd } });
                await cmdUninstall(ctx, allPositionals);
                await runHook("afterUninstall", { args: argv, context: { cwd } });
                break;
            case "update":
                await runHook("beforeUpdate", { args: argv, context: { cwd } });
                await cmdUpdate(ctx, allPositionals);
                await runHook("afterUpdate", { args: argv, context: { cwd } });
                break;
            case "audit":
                await runHook("beforeAudit", { context: { cwd } });
                await cmdAudit(ctx, allPositionals);
                await runHook("afterAudit", { context: { cwd } });
                break;
            case "outdated":
                await cmdOutdated(ctx);
                break;
            case "list":
                cmdList(ctx);
                break;
            case "info":
                await cmdInfo(ctx, allPositionals);
                break;
            case "graph":
                await cmdGraph(ctx);
                break;
            case "link":
                await cmdLink(ctx, allPositionals);
                break;
            case "unlink":
                await cmdUnlink(ctx, allPositionals);
                break;
            case "watch":
                // Implemented in bin/blaze-install.js (long-lived watcher).
                throw new UsageError("`blaze watch` is available from the blaze CLI binary.");
            case "prefetch":
                await cmdPrefetch(ctx);
                break;
            case "doctor":
                await cmdDoctor(ctx);
                break;
            case "fix":
                await cmdFix(ctx);
                break;
            case "clean":
                await runHook("beforeClean", { context: { cwd } });
                await cmdClean(ctx);
                await runHook("afterClean", { context: { cwd } });
                break;
            case "status":
                await cmdStatus(ctx);
                break;
            case "version":
                await cmdVersion(ctx, allPositionals);
                break;
            case "pack":
                await cmdPack(ctx, allPositionals);
                break;
            case "publish":
                await cmdPublish(ctx, allPositionals);
                break;
            case "clean-github-specs":
                await cmdCleanGithubSpecs(ctx);
                break;
            default:
                console.error(`Unknown command: ${command}`);
                printHelp();
                process.exitCode = 1;
        }
    }
    catch (err) {
        if (err instanceof UsageError) {
            console.error(`Error: ${err.message}`);
            console.error("Run `blaze help` for usage.");
        }
        else if (args.includes("--verbose") || args.includes("--debug")) {
            console.error(err && err.stack ? err.stack : err);
        }
        else {
            console.error(chalk.red(`Error: ${err && err.message ? err.message : err}`));
        }
        process.exitCode = 1;
    }
}
module.exports = { main, printHelp, parsePackageArg, parseSpec, selectWorkspaces, workspaceMatches, collectWorkspaces };
