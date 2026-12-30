"use strict";
/**
 * Back-compat wrapper over lockfile.js.
 * Old API: readLockfile(raw?) -> parsed blaze-lock.json | raw string | null
 * New callers should use readLockfileFile(cwd) from ./lockfile, which
 * distinguishes v2 lockfiles from legacy v1 ({legacy: true, raw}).
 * Here a legacy lockfile is unwrapped to its raw tree, as before.
 */
const fs = require("fs");
const path = require("path");
const { readLockfileFile } = require("./lockfile");
async function readLockfile(raw = false, cwd = process.cwd()) {
    if (typeof raw === "string") {
        cwd = raw;
        raw = false;
    }
    if (raw) {
        try {
            return fs.readFileSync(path.join(cwd, "blaze-lock.json"), "utf8");
        }
        catch (err) {
            if (err.code === "ENOENT")
                return null;
            throw err;
        }
    }
    const lock = readLockfileFile(cwd);
    if (!lock)
        return null;
    return lock.legacy ? lock.raw : lock;
}
module.exports = { readLockfile };
