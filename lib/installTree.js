"use strict";
/**
 * Installer (v2).
 *
 * installTree({ packages }, options) places every entry of a resolution
 * (see resolveDependencies.js) at its path under cwd:
 *   - registry packages come from the global store
 *     (~/.blaze_store/<name>/<version>, see downloadAndExtract.js) and are
 *     hardlinked into node_modules by default (copy fallback per file,
 *     e.g. cross-device), or copied / symlinked per linkStrategy;
 *   - file: copies, link:/workspace: symlinks, github:/tarball specs
 *     download + extract;
 *   - optional packages that fail or don't match the platform are warned
 *     about and skipped; required failures throw;
 *   - node_modules entries not in `packages` are pruned (scoped-aware);
 *   - .bin shims are created via binShims.js;
 *   - lifecycle scripts (preinstall/install/postinstall) run with
 *     node_modules/.bin on PATH, INIT_CWD and npm_package_* set, unless
 *     ignoreScripts. Required script failure throws.
 *
 * Note: hardlinked files share inodes with the store, so a lifecycle
 * script that rewrites package files in place also modifies the store
 * copy (same trade-off pnpm makes). Use linkStrategy:"copy" to avoid it.
 *
 * Legacy call shape installTree(flatTree, destDir, options) still works.
 * Returns { installed: number, warnings: string[], installedPaths }.
 */
const axios = require("axios");
require("./proxyConfig");
const crypto = require("crypto");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const tar = require("tar");
const { ensureInStore, downloadTarballCAS, verifyTarballIntegrity, } = require("./downloadAndExtract");
const { createBinShims } = require("./binShims");
const { loadNpmrc } = require("./npmrc");
const { withRetry, mapLimit, resolveConcurrency } = require("./network");
const { fetchPackageMeta } = require("./registry");
const { platformMatches } = require("./utils");
const { downloadWithSSH, hasSSHKeys } = require("./sshHelper");
const isVerbose = process.argv.includes("--verbose");
// ---------------------------------------------------------------- helpers
function isTarballUrl(spec) {
    return typeof spec === "string" && /^https?:\/\/.+\.(tgz|tar\.gz)$/.test(spec);
}
function sanitizePackageDirName(name) {
    return name.replace(/[^a-zA-Z0-9._-]/g, "-");
}
function buildCodeloadUrl(user, repo, ref) {
    return `https://codeload.github.com/${user}/${repo}/tar.gz/${ref}`;
}
async function parseGithubSpec(spec) {
    if (typeof spec !== "string")
        return null;
    let s = spec;
    // git+https://github.com/user/repo.git#ref / git+ssh://git@github.com/...
    const gitUrl = s.match(/^git\+(?:https?|ssh):\/\/(?:git@)?github\.com\/([^/]+)\/([^#]+?)(?:\.git)?(?:#(.+))?$/);
    if (gitUrl)
        s = `github:${gitUrl[1]}/${gitUrl[2]}${gitUrl[3] ? "#" + gitUrl[3] : ""}`;
    let m = s.match(/^github:([^/]+)\/([^#]+)(?:#(.+))?$/);
    if (!m)
        m = s.match(/^([^/]+)\/([^#]+)(?:#(.+))?$/);
    if (!m)
        return null;
    if (m[1].startsWith("@"))
        return null; // scoped registry package
    const user = m[1];
    const repo = m[2].replace(/\.git$/, "");
    const explicitRef = m[3];
    let refCandidates;
    if (explicitRef) {
        refCandidates = [explicitRef];
    }
    else {
        const { getDefaultBranchCandidates } = require("./sshHelper");
        refCandidates = await getDefaultBranchCandidates(user, repo);
    }
    return {
        tarballUrl: buildCodeloadUrl(user, repo, refCandidates[0]),
        sshUrl: `git@github.com:${user}/${repo}.git`,
        name: repo,
        ref: refCandidates[0],
        refCandidates,
        explicitPinned: !!explicitRef,
        user,
    };
}
async function downloadWithRetry(url, dest, headers = {}, maxRetries = 4) {
    // Transient failures only: a 404 for a wrong branch candidate must
    // fail fast so the next candidate is tried without delay.
    const response = await withRetry(() => axios.get(url, {
        responseType: "arraybuffer",
        headers,
    }), { attempts: maxRetries });
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(dest, Buffer.from(response.data));
    return true;
}
async function downloadGithubTarball({ url, tarballPath, headers = {}, sshUrl, ref, hasSSH = false, httpsDownload, sshDownload, } = {}) {
    // HTTPS first (public repos need no SSH key); SSH is the fallback.
    const doHttps = httpsDownload || ((u, p, h) => downloadWithRetry(u, p, h, 4));
    try {
        await doHttps(url, tarballPath, headers);
        return { transport: "https", ref, url };
    }
    catch (httpsErr) {
        if (hasSSH && sshUrl) {
            const doSsh = sshDownload || ((s, r, p) => downloadWithSSH(s, r, p, false));
            await doSsh(sshUrl, ref, tarballPath);
            return { transport: "ssh", ref, url };
        }
        throw httpsErr;
    }
}
/**
 * Run one lifecycle script in pkgDir. Throws on non-zero exit.
 * options: {cwd (project root / INIT_CWD), version}
 */
async function runLifecycleScript(pkgDir, scriptName, pkgName, options = {}) {
    let pkg;
    try {
        pkg = JSON.parse(await fs.readFile(path.join(pkgDir, "package.json"), "utf8"));
    }
    catch {
        return false;
    }
    const command = pkg.scripts && pkg.scripts[scriptName];
    if (!command)
        return false;
    const root = options.cwd || process.cwd();
    const binDirs = [
        path.join(root, "node_modules", ".bin"),
        path.join(pkgDir, "node_modules", ".bin"),
    ];
    const env = {
        ...process.env,
        PATH: [...binDirs, process.env.PATH || ""].join(path.delimiter),
        INIT_CWD: root,
        npm_package_name: pkgName || pkg.name || "",
        npm_package_version: options.version || pkg.version || "",
        npm_lifecycle_event: scriptName,
        npm_config_prefix: root,
    };
    if (isVerbose)
        console.log(`[${pkgName}] Running ${scriptName} script...`);
    await new Promise((resolve, reject) => {
        const child = spawn(process.platform === "win32" ? "cmd" : "sh", [process.platform === "win32" ? "/c" : "-c", command], { cwd: pkgDir, stdio: "inherit", env });
        child.on("error", reject);
        child.on("close", (code) => {
            if (code === 0)
                resolve();
            else {
                reject(new Error(`${pkgName} ${scriptName} script failed with exit code ${code}: ${command}`));
            }
        });
    });
    return true;
}
async function safeRemove(target) {
    await fs.rm(target, { recursive: true, force: true });
}
// ------------------------------------------------------------ linking
async function hardlinkTree(src, dest, isRoot = true) {
    await fs.mkdir(dest, { recursive: true });
    const entries = await fs.readdir(src, { withFileTypes: true });
    for (const entry of entries) {
        if (isRoot && entry.name === ".blaze-complete")
            continue;
        const srcPath = path.join(src, entry.name);
        const destPath = path.join(dest, entry.name);
        if (entry.isDirectory()) {
            await hardlinkTree(srcPath, destPath, false);
        }
        else if (entry.isSymbolicLink()) {
            const target = await fs.readlink(srcPath);
            await fs.symlink(target, destPath).catch(async () => {
                await fs.cp(srcPath, destPath);
            });
        }
        else if (entry.isFile()) {
            try {
                await fs.link(srcPath, destPath);
            }
            catch {
                // Cross-device / filesystem without hardlinks: copy this file.
                await fs.copyFile(srcPath, destPath);
                const stat = await fs.stat(srcPath);
                await fs.chmod(destPath, stat.mode).catch(() => { });
            }
        }
    }
}
async function linkStoreToDest(storePath, dest, strategy) {
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await safeRemove(dest);
    if (strategy === "symlink") {
        try {
            await fs.symlink(storePath, dest, process.platform === "win32" ? "junction" : "dir");
            return;
        }
        catch {
            // fall through to hardlink/copy
        }
    }
    if (strategy === "copy") {
        await fs.cp(storePath, dest, {
            recursive: true,
            filter: (src) => path.basename(src) !== ".blaze-complete",
        });
        return;
    }
    await hardlinkTree(storePath, dest);
}
// ------------------------------------------------------------ workspaces
async function findWorkspacePackage(cwd, name) {
    let rootPkg;
    try {
        rootPkg = JSON.parse(await fs.readFile(path.join(cwd, "package.json"), "utf8"));
    }
    catch {
        return null;
    }
    const patterns = Array.isArray(rootPkg.workspaces)
        ? rootPkg.workspaces
        : (rootPkg.workspaces && rootPkg.workspaces.packages) || [];
    const candidateDirs = [];
    for (const pattern of patterns) {
        const segments = pattern.split("/");
        let dirs = [cwd];
        for (const segment of segments) {
            const next = [];
            for (const dir of dirs) {
                if (segment === "*") {
                    try {
                        for (const e of await fs.readdir(dir, { withFileTypes: true })) {
                            if (e.isDirectory())
                                next.push(path.join(dir, e.name));
                        }
                    }
                    catch {
                        // Unreadable workspace dir; no candidates from it.
                    }
                }
                else if (segment === "**") {
                    next.push(dir);
                }
                else {
                    next.push(path.join(dir, segment));
                }
            }
            dirs = next;
        }
        candidateDirs.push(...dirs);
    }
    for (const dir of candidateDirs) {
        try {
            const pkg = JSON.parse(await fs.readFile(path.join(dir, "package.json"), "utf8"));
            if (pkg.name === name)
                return dir;
        }
        catch {
            // No readable package.json in this candidate dir.
        }
    }
    return null;
}
// ------------------------------------------------------------ pruning
async function pruneNodeModules(cwd, keepPaths) {
    const keep = new Set(keepPaths);
    const hasKeptDescendant = (prefix) => {
        for (const p of keep) {
            if (p.startsWith(prefix + "/node_modules/"))
                return true;
        }
        return false;
    };
    async function pruneDir(nmDir, prefix) {
        let entries;
        try {
            entries = await fs.readdir(nmDir, { withFileTypes: true });
        }
        catch {
            return;
        }
        for (const entry of entries) {
            if (entry.name === ".bin" || entry.name === ".package-lock.json")
                continue;
            if (entry.name.startsWith("."))
                continue;
            const entryPath = path.join(nmDir, entry.name);
            if (entry.name.startsWith("@") && entry.isDirectory()) {
                // Scoped container: prune each @scope/name inside it.
                let children = [];
                try {
                    children = await fs.readdir(entryPath, { withFileTypes: true });
                }
                catch {
                    // Scope dir vanished or is unreadable; nothing to prune.
                }
                for (const child of children) {
                    if (child.name.startsWith("."))
                        continue;
                    const rel = prefix
                        ? `${prefix}/node_modules/${entry.name}/${child.name}`
                        : `node_modules/${entry.name}/${child.name}`;
                    const childPath = path.join(entryPath, child.name);
                    if (keep.has(rel) || hasKeptDescendant(rel)) {
                        await pruneDir(path.join(childPath, "node_modules"), rel);
                    }
                    else {
                        await safeRemove(childPath);
                    }
                }
                const remaining = await fs.readdir(entryPath).catch(() => ["x"]);
                if (remaining.length === 0)
                    await safeRemove(entryPath);
                continue;
            }
            const rel = prefix
                ? `${prefix}/node_modules/${entry.name}`
                : `node_modules/${entry.name}`;
            if (keep.has(rel) || hasKeptDescendant(rel)) {
                await pruneDir(path.join(entryPath, "node_modules"), rel);
            }
            else {
                await safeRemove(entryPath);
            }
        }
    }
    await pruneDir(path.join(cwd, "node_modules"), "");
}
// ------------------------------------------------------------ per-package
async function extractTarballTo(tarballPath, dest) {
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await safeRemove(dest);
    await fs.mkdir(dest, { recursive: true });
    try {
        await tar.x({ file: tarballPath, cwd: dest, strip: 1 });
    }
    catch (err) {
        await safeRemove(dest).catch(() => { });
        throw err;
    }
}
async function installGithubSpec(spec, dest, ctx) {
    const gh = await parseGithubSpec(spec);
    if (!gh)
        throw new Error(`Invalid GitHub spec: ${spec}`);
    const headers = {};
    if (process.env.GITHUB_TOKEN) {
        headers.Authorization = `token ${process.env.GITHUB_TOKEN}`;
    }
    const cacheDir = path.join(os.homedir(), ".blaze_cache", "tarballs");
    await fs.mkdir(cacheDir, { recursive: true });
    const sshAvailable = await hasSSHKeys().catch(() => false);
    let lastErr = null;
    for (const ref of gh.refCandidates) {
        const url = buildCodeloadUrl(gh.user, gh.name, ref);
        const hash = crypto.createHash("sha1").update(url).digest("hex");
        const tarballPath = path.join(cacheDir, `${sanitizePackageDirName(gh.name)}-${hash}.tar.gz`);
        const cached = await fs
            .stat(tarballPath)
            .then((s) => s.size > 0, () => false);
        if (!cached) {
            if (ctx.offline) {
                throw new Error(`Offline mode: GitHub tarball not in cache: ${spec}`);
            }
            try {
                await downloadGithubTarball({
                    url,
                    tarballPath,
                    headers,
                    sshUrl: gh.sshUrl,
                    ref,
                    hasSSH: sshAvailable,
                });
            }
            catch (err) {
                lastErr = err;
                await fs.unlink(tarballPath).catch(() => { });
                continue; // try next branch candidate
            }
        }
        await extractTarballTo(tarballPath, dest);
        return;
    }
    throw lastErr || new Error(`Could not download GitHub spec: ${spec}`);
}
/** Returns {kind} on success, {skipped: reason} when intentionally skipped. */
async function installEntry(pkgPath, entry, ctx) {
    const dest = path.join(ctx.cwd, pkgPath);
    const spec = entry.resolved || entry.version;
    const name = entry.name || pkgPath.split("/node_modules/").pop();
    if (!platformMatches(entry)) {
        if (entry.optional) {
            ctx.warnings.push(`Skipped optional ${name}@${entry.version}: platform ${process.platform}/${process.arch} not supported`);
            return { skipped: "platform" };
        }
        ctx.warnings.push(`Warning: ${name}@${entry.version} does not declare support for ${process.platform}/${process.arch}; installing anyway`);
    }
    if (typeof spec === "string" && spec.startsWith("file:")) {
        const src = path.resolve(ctx.cwd, spec.slice("file:".length));
        await fs.access(path.join(src, "package.json")).catch(() => {
            throw new Error(`file: dependency not found: ${spec} (looked in ${src})`);
        });
        await fs.mkdir(path.dirname(dest), { recursive: true });
        await safeRemove(dest);
        await fs.cp(src, dest, {
            recursive: true,
            filter: (s) => {
                const base = path.basename(s);
                return base !== "node_modules" && base !== ".git";
            },
        });
        return { kind: "file" };
    }
    if (typeof spec === "string" && spec.startsWith("link:")) {
        const src = path.resolve(ctx.cwd, spec.slice("link:".length));
        await fs.access(src).catch(() => {
            throw new Error(`link: dependency not found: ${spec} (looked in ${src})`);
        });
        await fs.mkdir(path.dirname(dest), { recursive: true });
        await safeRemove(dest);
        try {
            await fs.symlink(src, dest, process.platform === "win32" ? "junction" : "dir");
        }
        catch {
            await fs.cp(src, dest, { recursive: true });
        }
        return { kind: "link" };
    }
    if (typeof spec === "string" && spec.startsWith("workspace:")) {
        const dir = await findWorkspacePackage(ctx.cwd, name);
        if (!dir) {
            ctx.warnings.push(`Workspace package ${name} (${spec}) not found in workspaces; skipping`);
            return { skipped: "workspace-not-found", keep: true };
        }
        await fs.mkdir(path.dirname(dest), { recursive: true });
        await safeRemove(dest);
        try {
            await fs.symlink(dir, dest, process.platform === "win32" ? "junction" : "dir");
        }
        catch {
            await fs.cp(dir, dest, { recursive: true });
        }
        return { kind: "workspace" };
    }
    const isDirectTarball = isTarballUrl(spec) && entry.version === spec;
    const isGithub = typeof spec === "string" &&
        entry.version === spec &&
        (spec.startsWith("github:") ||
            spec.startsWith("git+") ||
            spec.startsWith("git://") ||
            /^[^@/]+\/[^#]+(#.+)?$/.test(spec));
    if (isGithub) {
        await installGithubSpec(spec, dest, ctx);
        return { kind: "github" };
    }
    if (isDirectTarball) {
        const { cachePath } = await downloadTarballCAS(spec, {
            config: ctx.config,
            cwd: ctx.cwd,
            offline: ctx.offline,
            timeout: ctx.timeout,
        });
        if (!(await verifyTarballIntegrity(cachePath, entry))) {
            throw new Error(`Integrity verification failed for ${name} (${spec})`);
        }
        await extractTarballTo(cachePath, dest);
        return { kind: "tarball" };
    }
    // Registry package.
    let tarballUrl = entry.resolved;
    let integrity = entry.integrity;
    let shasum = entry.shasum;
    if (!tarballUrl) {
        const meta = await fetchPackageMeta(name, {
            offline: ctx.offline,
            cwd: ctx.cwd,
            config: ctx.config,
            timeout: ctx.timeout,
        });
        const versionMeta = meta.versions && meta.versions[entry.version];
        if (!versionMeta || !versionMeta.dist || !versionMeta.dist.tarball) {
            throw new Error(`No tarball found for ${name}@${entry.version}`);
        }
        tarballUrl = versionMeta.dist.tarball;
        integrity = integrity || versionMeta.dist.integrity;
        shasum = shasum || versionMeta.dist.shasum;
    }
    const storePath = await ensureInStore(name, entry.version, { tarballUrl, integrity, shasum }, { config: ctx.config, cwd: ctx.cwd, offline: ctx.offline, timeout: ctx.timeout });
    await linkStoreToDest(storePath, dest, ctx.linkStrategy);
    return { kind: "registry" };
}
// ------------------------------------------------------------ main
function normalizePackages(input) {
    if (!input || typeof input !== "object")
        return {};
    if (input.packages && typeof input.packages === "object")
        return input.packages;
    const keys = Object.keys(input);
    const looksLikePaths = keys.some((k) => k === "" || k.startsWith("node_modules/"));
    if (looksLikePaths)
        return input;
    // Legacy flat tree: name -> {version, dependencies, _alias, _realPackage}
    const packages = { "": { name: "", version: "", dependencies: {}, devDependencies: {} } };
    for (const [name, info] of Object.entries(input)) {
        const version = info && info.version;
        packages[`node_modules/${name}`] = {
            name: (info && info._realPackage) || name,
            version,
            resolved: typeof version === "string" &&
                (version.startsWith("file:") ||
                    version.startsWith("link:") ||
                    version.startsWith("github:") ||
                    isTarballUrl(version) ||
                    /^[^@/]+\/[^#]+$/.test(version))
                ? version
                : undefined,
            dev: false,
            optional: false,
            dependencies: (info && info.dependencies) || {},
            hasInstallScript: false,
        };
    }
    return packages;
}
function depthOf(p) {
    return (p.match(/node_modules\//g) || []).length;
}
/**
 * @param {{packages: object}} resolution
 * @param {object} [options] {cwd, omitDev, ignoreScripts, offline, config,
 *   linkStrategy: 'hardlink'|'copy'|'symlink', concurrency, timeout}
 *   concurrency defaults to BLAZE_CONCURRENCY, then 16.
 * @returns {Promise<{installed: number, warnings: string[], installedPaths: string[]}>}
 */
async function installTree(input, options = {}, legacyOptions = {}) {
    if (typeof options === "string") {
        options = { ...legacyOptions, cwd: options };
    }
    const cwd = options.cwd || process.cwd();
    const ctx = {
        cwd,
        offline: !!options.offline,
        config: options.config || loadNpmrc(cwd),
        linkStrategy: options.linkStrategy || (options.useSymlinks ? "symlink" : "hardlink"),
        concurrency: resolveConcurrency(options),
        timeout: options.timeout,
        warnings: [],
    };
    const packages = normalizePackages(input);
    const entries = Object.entries(packages)
        .filter(([p]) => p !== "")
        .filter(([, entry]) => !(options.omitDev && entry.dev))
        .sort((a, b) => depthOf(a[0]) - depthOf(b[0]) || (a[0] < b[0] ? -1 : 1));
    await fs.mkdir(path.join(cwd, "node_modules"), { recursive: true });
    const installedPaths = [];
    const keepPaths = [];
    const kinds = new Map();
    const failedPaths = [];
    // Install level by level so a parent is never replaced after its
    // nested children have been placed inside it.
    const levels = new Map();
    for (const item of entries) {
        const d = depthOf(item[0]);
        if (!levels.has(d))
            levels.set(d, []);
        levels.get(d).push(item);
    }
    for (const depth of [...levels.keys()].sort((a, b) => a - b)) {
        await mapLimit(levels.get(depth), ctx.concurrency, async ([pkgPath, entry]) => {
            const failedAncestor = failedPaths.find((f) => pkgPath.startsWith(f + "/node_modules/"));
            if (failedAncestor) {
                ctx.warnings.push(`Skipped ${pkgPath}: parent ${failedAncestor} failed to install`);
                return;
            }
            try {
                const result = await installEntry(pkgPath, entry, ctx);
                if (result.skipped) {
                    if (result.keep)
                        keepPaths.push(pkgPath);
                    return;
                }
                kinds.set(pkgPath, result.kind);
                installedPaths.push(pkgPath);
                keepPaths.push(pkgPath);
            }
            catch (err) {
                if (entry.optional) {
                    failedPaths.push(pkgPath);
                    ctx.warnings.push(`Optional dependency failed to install: ${entry.name || pkgPath}@${entry.version} (${err.message})`);
                    return;
                }
                throw new Error(`Failed to install ${pkgPath}: ${err.message}`, { cause: err });
            }
        });
    }
    await pruneNodeModules(cwd, keepPaths);
    // Fresh .bin so shims for pruned packages don't linger.
    await safeRemove(path.join(cwd, "node_modules", ".bin"));
    try {
        await createBinShims(path.join(cwd, "node_modules"), { verbose: isVerbose });
    }
    catch (err) {
        ctx.warnings.push(`Failed to create .bin shims: ${err.message}`);
    }
    if (!options.ignoreScripts) {
        let scriptsRan = false;
        const ordered = [...installedPaths].sort((a, b) => depthOf(b) - depthOf(a) || (a < b ? -1 : 1));
        for (const pkgPath of ordered) {
            const kind = kinds.get(pkgPath);
            if (kind === "link" || kind === "workspace")
                continue;
            const entry = packages[pkgPath];
            const dest = path.join(cwd, pkgPath);
            for (const scriptName of ["preinstall", "install", "postinstall"]) {
                try {
                    const ran = await runLifecycleScript(dest, scriptName, entry.name, {
                        cwd,
                        version: entry.version,
                    });
                    if (ran)
                        scriptsRan = true;
                }
                catch (err) {
                    if (entry.optional) {
                        ctx.warnings.push(`Optional dependency script failed: ${entry.name}@${entry.version} (${err.message})`);
                        break;
                    }
                    throw err;
                }
            }
        }
        if (scriptsRan) {
            // Scripts may have created binaries; refresh shims.
            try {
                await createBinShims(path.join(cwd, "node_modules"), {
                    verbose: isVerbose,
                });
            }
            catch {
                // Shims already exist from before scripts ran; keep them.
            }
        }
    }
    installedPaths.sort();
    return {
        installed: installedPaths.length,
        warnings: ctx.warnings,
        installedPaths,
    };
}
module.exports = {
    installTree,
    runLifecycleScript,
    parseGithubSpec,
    sanitizePackageDirName,
    buildCodeloadUrl,
    downloadGithubTarball,
    isTarballUrl,
};
