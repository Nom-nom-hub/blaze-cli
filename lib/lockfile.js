"use strict";
/**
 * blaze-lock.json v2.
 *
 * Format (modelled on package-lock.json v3 so the shape is familiar):
 * {
 *   "name": "my-app",
 *   "version": "1.0.0",
 *   "lockfileVersion": 2,
 *   "packages": {
 *     "": { "name": ..., "version": ..., "dependencies": {...},
 *           "devDependencies": {...} },
 *     "node_modules/foo": { "name": "foo", "version": "1.2.3",
 *       "resolved": "https://.../foo-1.2.3.tgz", "integrity": "sha512-...",
 *       "dev": false, "optional": false, "dependencies": {...}, ... },
 *     "node_modules/foo/node_modules/bar": { ... }
 *   }
 * }
 *
 * Legacy v1 lockfiles (flat name -> {version, dependencies} tree, no
 * lockfileVersion) are reported as { legacy: true, raw } so callers can
 * re-resolve and upgrade instead of installing from them blindly.
 *
 * All functions are synchronous; `await` on their results still works.
 */
const fs = require("fs");
const path = require("path");
const semver = require("semver");
const { sortObject } = require("./utils");
const { compileOverrides, overrideFor } = require("./overrides");
const LOCKFILE_VERSION = 2;
const LOCKFILE_NAME = "blaze-lock.json";
function cloneSortedPackages(packages) {
    const out = {};
    const keys = Object.keys(packages || {}).sort((a, b) => a === "" ? -1 : b === "" ? 1 : a < b ? -1 : a > b ? 1 : 0);
    for (const key of keys) {
        const entry = { ...(packages[key] || {}) };
        if (entry.dependencies)
            entry.dependencies = sortObject(entry.dependencies);
        if (entry.devDependencies)
            entry.devDependencies = sortObject(entry.devDependencies);
        if (entry.optionalDependencies) {
            entry.optionalDependencies = sortObject(entry.optionalDependencies);
        }
        if (entry.peerDependencies)
            entry.peerDependencies = sortObject(entry.peerDependencies);
        out[key] = entry;
    }
    return out;
}
/**
 * Build a v2 lockfile object from a resolution ({packages, ...} or a bare
 * packages map) and the root package.json contents.
 */
function buildLockfile(resolution, rootPkg = {}) {
    const packages = resolution && resolution.packages ? resolution.packages : resolution || {};
    const rootEntry = packages[""] || {};
    const name = rootPkg.name || rootEntry.name || "";
    const version = rootPkg.version || rootEntry.version || "";
    const merged = { ...packages };
    merged[""] = {
        name,
        version,
        dependencies: sortObject(rootPkg.dependencies || rootEntry.dependencies || {}),
        devDependencies: sortObject(rootPkg.devDependencies || rootEntry.devDependencies || {}),
    };
    const overrides = rootPkg.overrides || rootEntry.overrides;
    if (overrides)
        merged[""].overrides = overrides;
    return {
        name,
        version,
        lockfileVersion: LOCKFILE_VERSION,
        packages: cloneSortedPackages(merged),
    };
}
/** Write a lockfile object to <cwd>/blaze-lock.json (atomic rename). */
function writeLockfileFile(lock, cwd = process.cwd()) {
    const file = path.join(cwd, LOCKFILE_NAME);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(lock, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, file);
    return file;
}
/**
 * Read <cwd>/blaze-lock.json.
 * Returns the v2 lock object, { legacy: true, raw } for a v1 lockfile,
 * or null when no lockfile exists.
 */
function readLockfileFile(cwd = process.cwd()) {
    const file = path.join(cwd, LOCKFILE_NAME);
    let text;
    try {
        text = fs.readFileSync(file, "utf8");
    }
    catch (err) {
        if (err.code === "ENOENT")
            return null;
        throw err;
    }
    let parsed;
    try {
        parsed = JSON.parse(text);
    }
    catch (err) {
        throw new Error(`Invalid ${LOCKFILE_NAME} in ${cwd}: ${err.message}`);
    }
    if (parsed && parsed.lockfileVersion === LOCKFILE_VERSION && parsed.packages) {
        return parsed;
    }
    return { legacy: true, raw: parsed };
}
function depsEqual(a, b) {
    const ka = Object.keys(a || {}).sort();
    const kb = Object.keys(b || {}).sort();
    if (ka.length !== kb.length)
        return false;
    return ka.every((k, i) => k === kb[i] && a[k] === b[k]);
}
function isPassthroughResolved(entry) {
    const r = entry.resolved || "";
    return (entry.link === true ||
        r.startsWith("file:") ||
        r.startsWith("link:") ||
        r.startsWith("workspace:") ||
        r.startsWith("git+") ||
        r.startsWith("git://") ||
        r.startsWith("github:") ||
        entry.version === r);
}
/** Visible slots for `name` from package path `parentPath`, root first. */
function slotsFor(parentPath, name) {
    const containers = [""];
    let rest = parentPath || "";
    let prefix = "";
    while (rest) {
        const m = rest.match(/^node_modules\/(@[^/]+\/[^/]+|[^/]+)(?:\/(.*))?$/);
        if (!m)
            break;
        prefix = prefix ? `${prefix}/node_modules/${m[1]}` : `node_modules/${m[1]}`;
        containers.push(prefix);
        rest = m[2] || "";
    }
    return containers.map((c) => c ? `${c}/node_modules/${name}` : `node_modules/${name}`);
}
/**
 * Verify a lockfile is in sync with package.json and internally
 * consistent (every required dependency present at a visible slot with a
 * satisfying version). Returns { ok, problems: string[] }.
 */
function verifyLockfileSync(lock, pkgJson = {}) {
    const problems = [];
    if (!lock)
        return { ok: false, problems: ["no lockfile"] };
    if (lock.legacy) {
        return { ok: false, problems: ["legacy v1 lockfile (re-resolve to upgrade)"] };
    }
    if (lock.lockfileVersion !== LOCKFILE_VERSION) {
        problems.push(`unsupported lockfileVersion: ${lock.lockfileVersion}`);
    }
    const packages = lock.packages || {};
    const root = packages[""];
    if (!root) {
        problems.push('lockfile has no root ("") entry');
        return { ok: false, problems };
    }
    if (pkgJson.name && root.name && pkgJson.name !== root.name) {
        problems.push(`root name mismatch: package.json "${pkgJson.name}" vs lockfile "${root.name}"`);
    }
    if (pkgJson.version && root.version && pkgJson.version !== root.version) {
        problems.push(`root version mismatch: package.json "${pkgJson.version}" vs lockfile "${root.version}"`);
    }
    if (!depsEqual(root.dependencies, pkgJson.dependencies)) {
        problems.push("dependencies out of sync with package.json");
    }
    if (!depsEqual(root.devDependencies, pkgJson.devDependencies)) {
        problems.push("devDependencies out of sync with package.json");
    }
    if (JSON.stringify(root.overrides || null) !== JSON.stringify(pkgJson.overrides || null)) {
        problems.push("overrides out of sync with package.json");
    }
    let overrideRules = [];
    try {
        overrideRules = compileOverrides(pkgJson.overrides, pkgJson);
    }
    catch (err) {
        problems.push(`invalid overrides: ${err.message}`);
    }
    // Direct production dependencies must be placed at the root slot.
    // (Dev dependencies are range-checked above; a lockfile built with
    // --omit=dev legitimately lacks their entries.)
    for (const name of Object.keys(pkgJson.dependencies || {})) {
        if (!packages[`node_modules/${name}`]) {
            problems.push(`missing root entry for dependency "${name}"`);
        }
    }
    for (const [pkgPath, entry] of Object.entries(packages)) {
        if (pkgPath === "")
            continue;
        // Workspace/link entries (npm records them as
        // { resolved: "packages/foo", link: true } with no version or
        // integrity) are symlinked from disk, never fetched, so the
        // version/resolved/integrity requirements below do not apply.
        if (!entry.version && !isPassthroughResolved(entry)) {
            problems.push(`${pkgPath}: missing version`);
        }
        if (!isPassthroughResolved(entry)) {
            if (!entry.resolved)
                problems.push(`${pkgPath}: missing resolved URL`);
            if (!entry.integrity && !entry.shasum) {
                problems.push(`${pkgPath}: missing integrity`);
            }
        }
        const required = entry.dependencies || {};
        const optional = entry.optionalDependencies || {};
        for (const [depName, range] of Object.entries({ ...required, ...optional })) {
            const isOptional = depName in optional && !(depName in required);
            const slots = slotsFor(pkgPath, depName);
            let found = null;
            for (let i = slots.length - 1; i >= 0; i--) {
                if (packages[slots[i]]) {
                    found = packages[slots[i]];
                    break;
                }
            }
            if (!found) {
                if (!isOptional) {
                    problems.push(`${pkgPath}: dependency "${depName}@${range}" not in lockfile`);
                }
                continue;
            }
            let effectiveRange = range;
            if (overrideRules.length) {
                const chain = slotsFor(pkgPath, depName)
                    .slice(1)
                    .map((slot) => slot.slice(0, slot.length - `/node_modules/${depName}`.length))
                    .map((container) => packages[container])
                    .filter(Boolean)
                    .map((e) => ({ name: e.name, version: e.version }));
                if (chain.length) {
                    const ov = overrideFor(overrideRules, depName, range, chain);
                    if (ov !== null)
                        effectiveRange = ov;
                }
            }
            if (semver.validRange(effectiveRange) &&
                semver.valid(found.version) &&
                !semver.satisfies(found.version, effectiveRange)) {
                problems.push(`${pkgPath}: dependency "${depName}@${range}" resolved to incompatible ${found.version}`);
            }
        }
    }
    return { ok: problems.length === 0, problems };
}
function nameFromPath(pkgPath) {
    const idx = pkgPath.lastIndexOf("node_modules/");
    return idx === -1 ? pkgPath : pkgPath.slice(idx + "node_modules/".length);
}
function normalizeImportedEntry(pkgPath, entry, allPackages) {
    const out = { name: entry.name || nameFromPath(pkgPath), version: entry.version };
    if (entry.link) {
        // npm workspace link: { resolved: "packages/foo", link: true }, no
        // version/integrity on the link entry itself; the version lives on
        // the target entry ("packages/foo"). Represent it in blaze's own
        // link: form so installTree symlinks it instead of fetching it.
        out.link = true;
        const target = allPackages && entry.resolved ? allPackages[entry.resolved] : null;
        if (!out.version && target && target.version)
            out.version = target.version;
        if (entry.resolved) {
            out.resolved = entry.resolved.startsWith("link:")
                ? entry.resolved
                : `link:${entry.resolved}`;
        }
    }
    else if (entry.resolved) {
        out.resolved = entry.resolved;
    }
    if (entry.integrity)
        out.integrity = entry.integrity;
    out.dev = !!(entry.dev || entry.devOptional);
    out.optional = !!entry.optional;
    out.dependencies = sortObject(entry.dependencies || {});
    if (entry.optionalDependencies && Object.keys(entry.optionalDependencies).length) {
        out.optionalDependencies = sortObject(entry.optionalDependencies);
    }
    if (entry.peerDependencies && Object.keys(entry.peerDependencies).length) {
        out.peerDependencies = sortObject(entry.peerDependencies);
    }
    if (entry.peerDependenciesMeta)
        out.peerDependenciesMeta = entry.peerDependenciesMeta;
    if (entry.bin)
        out.bin = entry.bin;
    if (entry.os)
        out.os = entry.os;
    if (entry.cpu)
        out.cpu = entry.cpu;
    if (entry.libc)
        out.libc = entry.libc;
    if (entry.engines)
        out.engines = entry.engines;
    out.hasInstallScript = !!entry.hasInstallScript;
    if (entry.license) {
        out.license =
            typeof entry.license === "string" ? entry.license : entry.license.type;
    }
    return out;
}
/**
 * Import an existing package-lock.json (v1/v2/v3) as a blaze v2 lockfile.
 * Returns null when there is no package-lock.json in cwd.
 */
function importPackageLock(cwd = process.cwd()) {
    const file = path.join(cwd, "package-lock.json");
    let parsed;
    try {
        parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    }
    catch (err) {
        if (err.code === "ENOENT")
            return null;
        throw new Error(`Invalid package-lock.json in ${cwd}: ${err.message}`);
    }
    let rootPkg = {};
    try {
        rootPkg = JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8"));
    }
    catch {
        // No readable package.json; root entry stays unnamed.
    }
    const packages = {};
    if (parsed.packages && typeof parsed.packages === "object") {
        // lockfileVersion 2/3
        for (const [pkgPath, entry] of Object.entries(parsed.packages)) {
            if (pkgPath === "")
                continue;
            // Skip workspace/link entries outside node_modules (e.g. "packages/a");
            // their node_modules link entries are kept as-is.
            if (!pkgPath.startsWith("node_modules/") && !pkgPath.includes("/node_modules/")) {
                continue;
            }
            packages[pkgPath] = normalizeImportedEntry(pkgPath, entry || {}, parsed.packages);
        }
        const rootEntry = parsed.packages[""] || {};
        packages[""] = {
            name: rootPkg.name || rootEntry.name || parsed.name || "",
            version: rootPkg.version || rootEntry.version || parsed.version || "",
            dependencies: sortObject(rootPkg.dependencies || rootEntry.dependencies || {}),
            devDependencies: sortObject(rootPkg.devDependencies || rootEntry.devDependencies || {}),
            ...(rootPkg.overrides ? { overrides: rootPkg.overrides } : {}),
        };
    }
    else if (parsed.dependencies && typeof parsed.dependencies === "object") {
        // lockfileVersion 1: nested dependencies tree
        const walk = (deps, prefix) => {
            for (const [name, entry] of Object.entries(deps)) {
                const pkgPath = prefix
                    ? `${prefix}/node_modules/${name}`
                    : `node_modules/${name}`;
                packages[pkgPath] = normalizeImportedEntry(pkgPath, entry || {});
                if (entry && entry.dependencies)
                    walk(entry.dependencies, pkgPath);
            }
        };
        walk(parsed.dependencies, "");
        packages[""] = {
            name: rootPkg.name || parsed.name || "",
            version: rootPkg.version || parsed.version || "",
            dependencies: sortObject(rootPkg.dependencies || {}),
            devDependencies: sortObject(rootPkg.devDependencies || {}),
            ...(rootPkg.overrides ? { overrides: rootPkg.overrides } : {}),
        };
    }
    else {
        return null;
    }
    return {
        name: packages[""].name,
        version: packages[""].version,
        lockfileVersion: LOCKFILE_VERSION,
        packages: cloneSortedPackages(packages),
    };
}
/** Convert a v2 lockfile back into a resolution for installTree. */
function resolutionFromLockfile(lock) {
    if (!lock)
        throw new Error("resolutionFromLockfile: no lockfile");
    if (lock.legacy) {
        throw new Error("resolutionFromLockfile: legacy v1 lockfile cannot be installed from; re-resolve first");
    }
    return {
        packages: cloneSortedPackages(lock.packages || {}),
        peerWarnings: [],
        optionalWarnings: [],
    };
}
module.exports = {
    LOCKFILE_VERSION,
    buildLockfile,
    writeLockfileFile,
    readLockfileFile,
    verifyLockfileSync,
    importPackageLock,
    resolutionFromLockfile,
};
