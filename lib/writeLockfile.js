"use strict";
/**
 * Back-compat wrapper over lockfile.js.
 * Accepts:
 *   - a v2 lockfile object ({lockfileVersion: 2, packages}) -> written as-is
 *   - a resolution ({packages, peerWarnings, ...}) -> built into a v2
 *     lockfile using <cwd>/package.json for the root entry
 *   - a legacy flat tree (name -> {version, ...}) -> written verbatim,
 *     preserving the old behaviour for any remaining v1 callers
 * New callers should use buildLockfile/writeLockfileFile from ./lockfile.
 */
const fs = require("fs");
const path = require("path");
const { buildLockfile, writeLockfileFile } = require("./lockfile");
async function writeLockfile(tree, cwd = process.cwd()) {
    if (tree && tree.lockfileVersion && tree.packages) {
        writeLockfileFile(tree, cwd);
        return;
    }
    if (tree && tree.packages && typeof tree.packages === "object") {
        let rootPkg = {};
        try {
            rootPkg = JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8"));
        }
        catch {
            // No readable package.json; lockfile root stays unnamed.
        }
        writeLockfileFile(buildLockfile(tree, rootPkg), cwd);
        return;
    }
    // Legacy flat tree: verbatim, as v1 did.
    const lockPath = path.resolve(cwd, "blaze-lock.json");
    await fs.promises.writeFile(lockPath, JSON.stringify(tree, null, 2) + "\n", "utf8");
}
module.exports = { writeLockfile };
