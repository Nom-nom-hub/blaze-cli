"use strict";
/**
 * `blaze doctor` — real, local checks only.
 *
 * v1 shelled out to `npm install` and to `node ./bin/blaze-install.js`
 * (a path that only exists inside the blaze repo itself), and its
 * `--json` mode printed a hardcoded {"status":"ok"} no matter what it
 * found. This version inspects the project on disk, reports structured
 * findings, and `--fix` only performs safe local repairs (removing
 * broken symlinks). It never runs another package manager.
 */
const fs = require("fs");
const path = require("path");
const os = require("os");
/** List package directories in node_modules, scoped-aware. */
function listInstalled(nodeModulesDir) {
    const names = [];
    let entries;
    try {
        entries = fs.readdirSync(nodeModulesDir, { withFileTypes: true });
    }
    catch {
        return names;
    }
    for (const entry of entries) {
        if (entry.name.startsWith("."))
            continue; // .bin, .cache, .package-lock.json
        if (entry.name.startsWith("@")) {
            let scoped;
            try {
                scoped = fs.readdirSync(path.join(nodeModulesDir, entry.name), {
                    withFileTypes: true,
                });
            }
            catch {
                continue;
            }
            for (const child of scoped) {
                if (!child.name.startsWith(".")) {
                    names.push(`${entry.name}/${child.name}`);
                }
            }
        }
        else {
            names.push(entry.name);
        }
    }
    return names;
}
/**
 * List every installed package instance, including nested
 * node_modules (version-conflict copies) and scoped packages.
 * Returns [{ name, relPath, dir }] with relPath posix-style,
 * e.g. "node_modules/a/node_modules/@scope/b".
 */
function listInstalledInstances(nodeModulesDir, relBase = "node_modules", seen = new Set()) {
    const out = [];
    let entries;
    try {
        entries = fs.readdirSync(nodeModulesDir, { withFileTypes: true });
    }
    catch {
        return out;
    }
    const visit = (name, dir, relPath) => {
        out.push({ name, relPath, dir });
        // Recurse into nested node_modules; guard symlink cycles.
        let real;
        try {
            real = fs.realpathSync(dir);
        }
        catch {
            return; // broken symlink: listed above, nothing inside
        }
        if (seen.has(real))
            return;
        seen.add(real);
        out.push(...listInstalledInstances(path.join(dir, "node_modules"), `${relPath}/node_modules`, seen));
        seen.delete(real);
    };
    for (const entry of entries) {
        if (entry.name.startsWith("."))
            continue;
        if (entry.name.startsWith("@")) {
            let scoped;
            try {
                scoped = fs.readdirSync(path.join(nodeModulesDir, entry.name), {
                    withFileTypes: true,
                });
            }
            catch {
                continue;
            }
            for (const child of scoped) {
                if (child.name.startsWith("."))
                    continue;
                const name = `${entry.name}/${child.name}`;
                visit(name, path.join(nodeModulesDir, entry.name, child.name), `${relBase}/${name}`);
            }
        }
        else {
            visit(entry.name, path.join(nodeModulesDir, entry.name), `${relBase}/${entry.name}`);
        }
    }
    return out;
}
function readJsonSafe(file) {
    try {
        return JSON.parse(fs.readFileSync(file, "utf8"));
    }
    catch {
        return null;
    }
}
/** Dependency names a manifest pulls in (peers count only if present). */
function manifestDepNames(manifest) {
    if (!manifest)
        return [];
    const names = new Set([
        ...Object.keys(manifest.dependencies || {}),
        ...Object.keys(manifest.optionalDependencies || {}),
        ...Object.keys(manifest.peerDependencies || {}),
    ]);
    if (Array.isArray(manifest.bundledDependencies)) {
        for (const name of manifest.bundledDependencies)
            names.add(name);
    }
    if (Array.isArray(manifest.bundleDependencies)) {
        for (const name of manifest.bundleDependencies)
            names.add(name);
    }
    return [...names];
}
/**
 * Classify installed packages as direct / transitive / orphaned.
 *
 * Transitive = reachable from a declared dependency through the
 * dependency graph (lockfile edges when a lockfile exists, merged
 * with edges from installed package.json files). Only packages
 * reachable from nothing are orphaned — transitive deps are normal
 * and must never be reported as an issue.
 */
function classifyInstalled(cwd, declared) {
    const nodeModulesDir = path.join(cwd, "node_modules");
    const instances = listInstalledInstances(nodeModulesDir);
    const byPath = new Map(instances.map((i) => [i.relPath, i]));
    // Edges per instance path, from installed manifests…
    const edges = new Map();
    for (const inst of instances) {
        edges.set(inst.relPath, new Set(manifestDepNames(readJsonSafe(path.join(inst.dir, "package.json")))));
    }
    // …merged with lockfile edges (blaze-lock.json, else package-lock.json).
    for (const lockName of ["blaze-lock.json", "package-lock.json"]) {
        const lock = readJsonSafe(path.join(cwd, lockName));
        if (!lock || !lock.packages)
            continue;
        for (const [pkgPath, entry] of Object.entries(lock.packages)) {
            if (!pkgPath.startsWith("node_modules/"))
                continue;
            const set = edges.get(pkgPath) || new Set();
            for (const name of manifestDepNames(entry))
                set.add(name);
            edges.set(pkgPath, set);
        }
        break; // first lockfile found wins
    }
    // Node-style resolution: nearest node_modules wins.
    const resolveFrom = (parentRel, depName) => {
        let container = parentRel; // "" = project root
        for (;;) {
            const candidate = container
                ? `${container}/node_modules/${depName}`
                : `node_modules/${depName}`;
            if (byPath.has(candidate))
                return candidate;
            if (!container)
                return null;
            const idx = container.lastIndexOf("/node_modules/");
            container = idx === -1 ? "" : container.slice(0, idx);
        }
    };
    const directPaths = new Set();
    const reachable = new Set();
    const queue = [];
    for (const name of Object.keys(declared || {})) {
        const resolved = resolveFrom("", name);
        if (resolved) {
            directPaths.add(resolved);
            if (!reachable.has(resolved)) {
                reachable.add(resolved);
                queue.push(resolved);
            }
        }
    }
    while (queue.length) {
        const current = queue.shift();
        for (const depName of edges.get(current) || []) {
            const resolved = resolveFrom(current, depName);
            if (resolved && !reachable.has(resolved)) {
                reachable.add(resolved);
                queue.push(resolved);
            }
        }
    }
    const direct = instances.filter((i) => directPaths.has(i.relPath));
    const transitive = instances.filter((i) => reachable.has(i.relPath) && !directPaths.has(i.relPath));
    const orphaned = instances.filter((i) => !reachable.has(i.relPath));
    return { instances, direct, transitive, orphaned };
}
/**
 * Dependencies declared by workspace packages — hoisted into the
 * root node_modules, so doctor must treat them as reachable seeds,
 * not orphans. Supports literal dirs and trailing /* globs.
 */
function workspaceDependencies(cwd, pkg) {
    const patterns = Array.isArray(pkg && pkg.workspaces)
        ? pkg.workspaces
        : (pkg && pkg.workspaces && pkg.workspaces.packages) || [];
    const deps = {};
    for (const pattern of patterns) {
        const dirs = [];
        if (pattern.endsWith("/*")) {
            const base = path.join(cwd, pattern.slice(0, -2));
            try {
                for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
                    if (entry.isDirectory())
                        dirs.push(path.join(base, entry.name));
                }
            }
            catch { /* no such workspace dir */ }
        }
        else {
            dirs.push(path.join(cwd, pattern));
        }
        for (const dir of dirs) {
            const manifest = readJsonSafe(path.join(dir, "package.json"));
            if (!manifest)
                continue;
            // The workspace package itself is linked into node_modules.
            if (manifest.name)
                deps[manifest.name] = manifest.version || "*";
            Object.assign(deps, manifest.dependencies || {}, manifest.devDependencies || {}, manifest.optionalDependencies || {});
        }
    }
    return deps;
}
const SCAN_IGNORE_DIRS = new Set([
    "node_modules", ".git", "dist", "build", "coverage", "target", ".next", ".cache",
]);
const SOURCE_EXTS = new Set([".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".mts", ".cts", ".vue", ".svelte"]);
const CONFIG_EXTS = new Set([".json", ".jsonc", ".toml", ".yaml", ".yml", ".html"]);
function escapeRegExp(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function tokenRegex(token) {
    return new RegExp(`(^|[^\\w@/-])${escapeRegExp(token)}([^\\w/-]|$)`);
}
/** Bin command names a package provides, from its installed manifest. */
function binNamesFor(cwd, name) {
    const manifest = readJsonSafe(path.join(cwd, "node_modules", name, "package.json"));
    const bins = new Set();
    if (manifest && typeof manifest.bin === "string") {
        bins.add(name.split("/").pop());
    }
    else if (manifest && manifest.bin && typeof manifest.bin === "object") {
        for (const key of Object.keys(manifest.bin))
            bins.add(key);
    }
    return [...bins];
}
/**
 * Direct dependencies that look unused. A package counts as used if
 * it is imported/required in source, or referenced by name or by one
 * of its bin commands in package.json scripts/other fields or in a
 * config file (vite/tauri/eslint/tsconfig/workflows/…). Tool
 * packages like blaze-install (bin: blaze) and @tauri-apps/cli
 * (bin: tauri) are the classic false positives this guards against.
 */
function findUnusedDependencies(cwd, pkg) {
    const declared = {
        ...(pkg.dependencies || {}),
        ...(pkg.devDependencies || {}),
    };
    const { extractImports, packageNameFromSpecifier } = require("./watchImports");
    const used = new Set();
    const configTexts = [];
    const walk = (dir, depth) => {
        if (depth > 8)
            return;
        let entries;
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        }
        catch {
            return;
        }
        for (const entry of entries) {
            if (SCAN_IGNORE_DIRS.has(entry.name))
                continue;
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                walk(full, depth + 1);
                continue;
            }
            // Root package.json is handled separately (minus dep sections);
            // scanning it raw would mark every declared dep as referenced.
            if (dir === cwd && entry.name === "package.json")
                continue;
            if (/^(blaze-lock|package-lock|yarn\.lock|pnpm-lock\.yaml)$/.test(entry.name))
                continue;
            const ext = path.extname(entry.name).toLowerCase();
            const isConfig = CONFIG_EXTS.has(ext) ||
                /config\./.test(entry.name) ||
                /^\.(babelrc|eslintrc|prettierrc)/.test(entry.name) ||
                entry.name === "tauri.conf.json";
            if (!SOURCE_EXTS.has(ext) && !isConfig)
                continue;
            let text;
            try {
                if (fs.statSync(full).size > 512 * 1024)
                    continue;
                text = fs.readFileSync(full, "utf8");
            }
            catch {
                continue;
            }
            if (SOURCE_EXTS.has(ext)) {
                for (const spec of extractImports(text)) {
                    const name = packageNameFromSpecifier(spec);
                    if (name)
                        used.add(name);
                }
            }
            if (isConfig)
                configTexts.push(text);
        }
    };
    walk(cwd, 0);
    // package.json minus the dependency sections themselves: scripts,
    // eslintConfig, babel, jest, tauri, bin, etc. all count as usage.
    const { dependencies, devDependencies, optionalDependencies, peerDependencies, ...rest } = pkg;
    void dependencies;
    void devDependencies;
    void optionalDependencies;
    void peerDependencies;
    configTexts.push(JSON.stringify(rest));
    const configText = configTexts.join("\n");
    return Object.keys(declared).filter((name) => {
        if (used.has(name))
            return false;
        if (name.startsWith("@types/"))
            return false; // consumed by tsc
        if (name === "typescript")
            return false;
        if (tokenRegex(name).test(configText))
            return false;
        for (const bin of binNamesFor(cwd, name)) {
            if (tokenRegex(bin).test(configText))
                return false;
        }
        return true;
    });
}
function isBrokenSymlink(p) {
    try {
        if (!fs.lstatSync(p).isSymbolicLink())
            return false;
    }
    catch {
        return false;
    }
    // statSync follows the link; ENOENT means the target is gone.
    try {
        fs.statSync(p);
        return false;
    }
    catch {
        return true;
    }
}
/**
 * Run doctor checks against a project directory.
 *
 * @param {boolean} fix perform safe repairs (broken-symlink removal)
 * @param {boolean} json print pure JSON instead of human text
 * @param {{cwd?: string}} [options]
 * @returns {Promise<{ok:boolean,status:string,issues:Array,fixed:string[],checks:Object}>}
 */
async function runDoctor(fix = false, json = false, options = {}) {
    const cwd = options.cwd || process.cwd();
    const issues = [];
    const notes = [];
    const fixed = [];
    const checks = {};
    const add = (level, check, message) => issues.push({ level, check, message });
    // --- Node version ---------------------------------------------------
    const nodeMajor = Number(process.versions.node.split(".")[0]);
    checks.node = process.versions.node;
    if (nodeMajor < 18) {
        add("error", "node", `Node ${process.versions.node} is below blaze's minimum of 18.`);
    }
    // --- package.json ---------------------------------------------------
    const pkgPath = path.join(cwd, "package.json");
    let pkg = null;
    if (!fs.existsSync(pkgPath)) {
        add("error", "package.json", "No package.json in this directory. Run `blaze init` to create one.");
    }
    else {
        try {
            pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
            checks.packageJson = true;
        }
        catch (err) {
            add("error", "package.json", `package.json is not valid JSON: ${err.message}`);
        }
    }
    const declared = pkg
        ? {
            ...(pkg.dependencies || {}),
            ...(pkg.devDependencies || {}),
            ...(pkg.optionalDependencies || {}),
        }
        : {};
    checks.declaredDependencies = Object.keys(declared).length;
    // --- Lockfile -------------------------------------------------------
    const lockPath = path.join(cwd, "blaze-lock.json");
    checks.lockfile = fs.existsSync(lockPath);
    if (pkg && Object.keys(declared).length > 0 && !checks.lockfile) {
        add("warning", "lockfile", "blaze-lock.json is missing. Run `blaze install` to generate it.");
    }
    if (checks.lockfile && pkg) {
        try {
            // Lazy require: diagnostics must stay loadable on its own.
            const lockfile = require("./lockfile");
            const lock = await lockfile.readLockfileFile(cwd);
            if (lock && lock.legacy) {
                add("warning", "lockfile", "blaze-lock.json is a legacy v1 lockfile. Run `blaze install` to upgrade it to v2.");
                checks.lockfileLegacy = true;
            }
            else if (lock && typeof lockfile.verifyLockfileSync === "function") {
                const { ok, problems } = lockfile.verifyLockfileSync(lock, pkg);
                checks.lockfileInSync = ok;
                if (!ok) {
                    for (const problem of problems || []) {
                        add("error", "lockfile", `Lockfile out of sync: ${problem}`);
                    }
                    if (!problems || problems.length === 0) {
                        add("error", "lockfile", "Lockfile is out of sync with package.json. Run `blaze install`.");
                    }
                }
            }
        }
        catch (err) {
            add("warning", "lockfile", `Could not verify blaze-lock.json: ${err.message}`);
        }
    }
    // --- node_modules ---------------------------------------------------
    const nodeModulesDir = path.join(cwd, "node_modules");
    checks.nodeModules = fs.existsSync(nodeModulesDir);
    if (pkg && Object.keys(declared).length > 0 && !checks.nodeModules) {
        add("warning", "node_modules", "node_modules is missing. Run `blaze install` to create it.");
    }
    if (checks.nodeModules) {
        const installed = listInstalled(nodeModulesDir);
        checks.installedPackages = installed.length;
        const missing = Object.keys(declared).filter((name) => !installed.includes(name));
        // Workspace packages are linked, not installed; they appear in
        // `installed` when linked, so anything still missing is real.
        for (const name of missing) {
            add("warning", "node_modules", `${name} is declared in package.json but missing from node_modules.`);
        }
        // Transitive deps are normal — info only, never an issue.
        // Only packages reachable from no declared dependency are orphaned.
        const { transitive, orphaned } = classifyInstalled(cwd, {
            ...declared,
            ...workspaceDependencies(cwd, pkg),
        });
        checks.transitivePackages = transitive.length;
        checks.orphanedPackages = orphaned.length;
        if (transitive.length > 0) {
            notes.push(`${transitive.length} transitive package(s) in node_modules (pulled in by your dependencies — normal).`);
        }
        if (orphaned.length > 0) {
            const names = orphaned.map((i) => i.name);
            add("warning", "node_modules", `${orphaned.length} orphaned package(s) in node_modules are not reachable from any declared dependency: ${names.slice(0, 10).join(", ")}${names.length > 10 ? `, … (+${names.length - 10} more)` : ""}. Run \`blaze install\` to prune.`);
        }
        // Broken symlinks (scoped-aware), the one repair --fix performs.
        for (const name of installed) {
            const p = path.join(nodeModulesDir, name);
            if (isBrokenSymlink(p)) {
                if (fix) {
                    try {
                        fs.unlinkSync(p);
                        fixed.push(`Removed broken symlink ${path.relative(cwd, p)}`);
                    }
                    catch (err) {
                        add("error", "symlinks", `Broken symlink ${name} could not be removed: ${err.message}`);
                    }
                }
                else {
                    add("warning", "symlinks", `Broken symlink: node_modules/${name} (run \`blaze doctor --fix\` to remove it)`);
                }
            }
        }
    }
    // --- Cache / store --------------------------------------------------
    for (const [label, dir] of [
        ["cache", path.join(os.homedir(), ".blaze_cache")],
        ["store", path.join(os.homedir(), ".blaze_store")],
    ]) {
        checks[label] = fs.existsSync(dir) ? dir : null;
    }
    const ok = !issues.some((i) => i.level === "error");
    const result = {
        ok,
        status: ok ? (issues.length ? "warnings" : "ok") : "issues",
        issues,
        notes,
        fixed,
        checks,
    };
    if (json) {
        console.log(JSON.stringify(result, null, 2));
    }
    else {
        console.log("Running blaze doctor...");
        if (issues.length === 0) {
            console.log("No issues found. Project looks healthy.");
        }
        for (const note of notes)
            console.log(`ℹ ${note}`);
        for (const issue of issues) {
            const mark = issue.level === "error" ? "✖" : issue.level === "warning" ? "⚠" : "ℹ";
            console.log(`${mark} [${issue.check}] ${issue.message}`);
        }
        for (const entry of fixed)
            console.log(`✔ ${entry}`);
        console.log(ok
            ? `blaze doctor completed: ${issues.length} issue(s), ${fixed.length} fix(es).`
            : `blaze doctor found errors. Fix the ✖ items above, then re-run.`);
    }
    return result;
}
module.exports = {
    runDoctor,
    listInstalled,
    listInstalledInstances,
    classifyInstalled,
    findUnusedDependencies,
    workspaceDependencies,
};
