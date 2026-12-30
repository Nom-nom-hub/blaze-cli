"use strict";
const fs = require("fs/promises");
const path = require("path");
const chalk = require("chalk");
/**
 * Initialize a new package.json in the current directory
 */
async function initPackageJson() {
    const pkgPath = path.join(process.cwd(), "package.json");
    let rawName = path.basename(process.cwd()).toLowerCase().replace(/[^a-z0-9-]/g, '-');
    // Replace multiple hyphens with a single one, and trim leading/trailing hyphens
    let sanitizedName = rawName.replace(/-+/g, '-').replace(/^-+|-+$/g, '');
    if (!sanitizedName)
        sanitizedName = "package";
    const defaultPkg = {
        name: sanitizedName,
        version: "1.0.0",
        description: "",
        main: "index.js",
        scripts: {
            test: "echo \"Error: no test specified\" && exit 1"
        },
        keywords: [],
        author: "",
        license: "ISC"
    };
    try {
        // Use atomic file creation to avoid race conditions
        await fs.writeFile(pkgPath, JSON.stringify(defaultPkg, null, 2) + "\n", { flag: 'wx', encoding: 'utf-8' });
        console.log(chalk.green("✅ Created package.json"));
        console.log(chalk.cyan("📝 Edit package.json to add your project details"));
    }
    catch (error) {
        if (error.code === 'EEXIST') {
            console.log(chalk.yellow("⚠️ package.json already exists in this directory."));
        }
        else if (error.code === 'EACCES' ||
            error.code === 'EPERM' ||
            error.code === 'EROFS') {
            console.log(chalk.red("❌ Cannot create package.json: Permission denied or directory is not writable."));
            console.log(chalk.yellow("Check your directory permissions or try running the command with elevated privileges."));
        }
        else {
            throw error;
        }
    }
}
/**
 * Parse npm alias syntax: alias@npm:real-pkg@range
 * @param {string} versionRange - The version range to parse
 * @returns {Object|null} - Parsed alias info or null if not an alias
 */
function parseNpmAlias(versionRange) {
    if (typeof versionRange !== "string" || !versionRange.startsWith("npm:")) {
        return null;
    }
    const rest = versionRange.slice("npm:".length);
    // Scoped: npm:@scope/name[@range]; unscoped: npm:name[@range].
    // Range may be omitted (means "latest").
    const match = rest.match(/^(@[^/]+\/[^@]+|[^@/]+)(?:@(.+))?$/);
    if (!match)
        return null;
    return {
        realPkg: match[1],
        realRange: match[2] || "latest"
    };
}
/** libc of the current runtime: "glibc" | "musl" | null (non-Linux). */
function currentLibc() {
    if (process.platform !== "linux")
        return null;
    try {
        const report = process.report && process.report.getReport();
        if (report && report.header && report.header.glibcVersionRuntime) {
            return "glibc";
        }
    }
    catch {
        // No process report; assume musl on Linux.
    }
    return "musl";
}
function listMatches(list, value) {
    if (!Array.isArray(list) || list.length === 0)
        return true;
    if (value == null)
        return true;
    let hasPositive = false;
    for (const item of list) {
        if (typeof item !== "string")
            continue;
        if (item.startsWith("!")) {
            if (item.slice(1) === value)
                return false;
        }
        else {
            hasPositive = true;
            if (item === value)
                return true;
        }
    }
    return !hasPositive;
}
/**
 * Does a package entry's os/cpu/libc allow the current platform?
 * Entries without those fields match everywhere. Negations ("!win32")
 * follow npm semantics.
 */
function platformMatches(entry) {
    if (!entry)
        return true;
    return (listMatches(entry.os, process.platform) &&
        listMatches(entry.cpu, process.arch) &&
        listMatches(entry.libc, currentLibc()));
}
/** Return a shallow copy with keys sorted (deterministic output). */
function sortObject(obj) {
    if (!obj || typeof obj !== "object")
        return {};
    const out = {};
    for (const key of Object.keys(obj).sort())
        out[key] = obj[key];
    return out;
}
/**
 * Resolve npm alias with cycle detection and depth limiting
 * @param {string} name - Package name
 * @param {string} versionRange - Version range
 * @param {Function} worker - Worker function for recursive resolution
 * @param {Object} resolved - Resolved packages object
 * @param {Array} aliasChain - Current alias resolution chain (for cycle detection)
 * @param {number} maxDepth - Maximum alias depth (default: 10)
 */
async function resolveNpmAlias(name, versionRange, worker, resolved, aliasChain = [], maxDepth = 10) {
    const aliasInfo = parseNpmAlias(versionRange);
    if (!aliasInfo) {
        return false; // Not an alias
    }
    const { realPkg, realRange } = aliasInfo;
    // Alias cycle detection and depth limiting
    if (aliasChain.includes(name)) {
        throw new Error(`Alias cycle detected: ${[...aliasChain, name].join(" -> ")}`);
    }
    if (aliasChain.length >= maxDepth) {
        throw new Error(`Alias chain too deep (>${maxDepth}): ${[...aliasChain, name].join(" -> ")}`);
    }
    // Create new chain with current alias
    const newAliasChain = [...aliasChain, name];
    // Recursively resolve the real package with the new chain
    await worker([realPkg, realRange], newAliasChain);
    // Copy the resolved real package under the alias name
    resolved[name] = {
        ...resolved[realPkg],
        _alias: true,
        _realPackage: realPkg
    };
    return true; // Alias was resolved
}
module.exports = {
    initPackageJson,
    parseNpmAlias,
    resolveNpmAlias,
    currentLibc,
    platformMatches,
    sortObject
};
