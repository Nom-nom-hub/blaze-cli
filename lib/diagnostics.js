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
        const orphans = installed.filter((name) => !(name in declared));
        checks.orphanedPackages = orphans.length;
        if (orphans.length > 0) {
            add("info", "node_modules", `${orphans.length} package(s) in node_modules are not direct dependencies (transitive or orphaned): ${orphans.slice(0, 10).join(", ")}${orphans.length > 10 ? ", …" : ""}`);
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
module.exports = { runDoctor, listInstalled };
