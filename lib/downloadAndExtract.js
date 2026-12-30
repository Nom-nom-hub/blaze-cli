"use strict";
/**
 * Tarball download + global store (v2).
 *
 * Store: ~/.blaze_store/<name>/<version> (scoped names nest naturally:
 * ~/.blaze_store/@scope/name/<version>). A `.blaze-complete` marker
 * ({name, version, resolved, integrity}) is written after a verified
 * extract; when it matches the request, re-extract (and re-download) is
 * skipped entirely.
 *
 * Tarball cache: ~/.blaze_cache/<sha256(url)>.tgz. Cached tarballs are
 * integrity-verified before use; a corrupt cache entry is deleted and
 * re-downloaded once. Downloads send .npmrc auth headers for the URL.
 */
const axios = require("axios");
require("./proxyConfig");
const crypto = require("crypto");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const tar = require("tar");
const { authHeadersFor, loadNpmrc } = require("./npmrc");
const { withRetry } = require("./network");
function storeDir() {
    return path.join(os.homedir(), ".blaze_store");
}
function cacheDir() {
    return path.join(os.homedir(), ".blaze_cache");
}
function storePathFor(name, version) {
    // Version is normally semver; sanitise anything path-hostile (specs).
    const safeVersion = String(version).replace(/[^a-zA-Z0-9._+-]/g, "-");
    return path.join(storeDir(), name, safeVersion);
}
async function downloadTarballCAS(tarballUrl, options = {}) {
    await fs.mkdir(cacheDir(), { recursive: true });
    const digest = crypto.createHash("sha256").update(tarballUrl).digest("hex");
    const cachePath = path.join(cacheDir(), `${digest}.tgz`);
    try {
        const stat = await fs.stat(cachePath);
        if (stat.size > 0)
            return { cachePath, digest, fromCache: true };
        await fs.unlink(cachePath).catch(() => { });
    }
    catch {
        // No cached tarball yet; download below.
    }
    if (options.offline) {
        throw new Error(`Offline mode: tarball not in cache: ${tarballUrl}`);
    }
    const config = options.config || loadNpmrc(options.cwd || process.cwd());
    const headers = {
        ...authHeadersFor(config, tarballUrl),
        ...(options.headers || {}),
    };
    // Retry transient failures (dropped sockets, 429, 5xx) with backoff:
    // one aborted stream must not abort a whole cold install.
    const response = await withRetry(() => axios.get(tarballUrl, {
        responseType: "arraybuffer",
        headers,
        timeout: options.timeout || undefined,
    }), { attempts: options.retryAttempts });
    // Unique tmp name: concurrent downloads of the same URL (aliases,
    // duplicate placements) must not write through one shared tmp file.
    const tmp = `${cachePath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    await fs.writeFile(tmp, Buffer.from(response.data));
    try {
        await fs.rename(tmp, cachePath);
    }
    catch (err) {
        // Another download of the same tarball may have landed first
        // (rename over an existing file fails on some platforms).
        await fs.unlink(tmp).catch(() => { });
        const stat = await fs.stat(cachePath).catch(() => null);
        if (!stat || stat.size === 0)
            throw err;
    }
    return { cachePath, digest, fromCache: false };
}
async function computeTarballSHA1(filePath) {
    const data = await fs.readFile(filePath);
    return crypto.createHash("sha1").update(data).digest("hex");
}
async function computeTarballSHA512Base64(filePath) {
    const data = await fs.readFile(filePath);
    return crypto.createHash("sha512").update(data).digest("base64");
}
/**
 * Verify a tarball file against integrity ("sha512-<base64>", possibly
 * several space-separated hashes) and/or hex shasum. Returns true when
 * nothing to verify or everything matches.
 */
async function verifyTarballIntegrity(filePath, { integrity, shasum } = {}) {
    if (integrity) {
        const data = await fs.readFile(filePath);
        let matched = false;
        let checked = false;
        for (const part of String(integrity).split(/\s+/)) {
            const dash = part.indexOf("-");
            if (dash === -1)
                continue;
            const algo = part.slice(0, dash);
            const expected = part.slice(dash + 1).split("?")[0];
            if (!["sha1", "sha256", "sha384", "sha512"].includes(algo))
                continue;
            checked = true;
            const actual = crypto.createHash(algo).update(data).digest("base64");
            if (actual === expected)
                matched = true;
        }
        if (checked && !matched)
            return false;
    }
    if (shasum) {
        const actual = await computeTarballSHA1(filePath);
        if (actual !== shasum)
            return false;
    }
    return true;
}
const inFlight = new Map();
/**
 * Ensure name@version is extracted in the store; returns the store path.
 * tarballMeta: {tarballUrl|resolved, integrity, shasum, headers}
 * options: {config, cwd, offline}
 */
async function ensureInStore(name, version, tarballMeta = {}, options = {}) {
    const tarballUrl = tarballMeta.tarballUrl || tarballMeta.resolved;
    const key = `${name}@${version}\n${tarballUrl || ""}`;
    if (inFlight.has(key))
        return inFlight.get(key);
    const promise = ensureInStoreInner(name, version, tarballMeta, options);
    inFlight.set(key, promise);
    try {
        return await promise;
    }
    finally {
        inFlight.delete(key);
    }
}
async function ensureInStoreInner(name, version, tarballMeta, options) {
    const storePath = storePathFor(name, version);
    const markerPath = path.join(storePath, ".blaze-complete");
    // Skip re-extract when a verified extract is already in the store.
    try {
        const marker = JSON.parse(await fs.readFile(markerPath, "utf8"));
        await fs.access(path.join(storePath, "package.json"));
        if (marker.name === name &&
            marker.version === version &&
            (!tarballMeta.integrity || marker.integrity === tarballMeta.integrity)) {
            return storePath;
        }
    }
    catch {
        // No usable store marker; (re)download and extract below.
    }
    const tarballUrl = tarballMeta.tarballUrl || tarballMeta.resolved;
    if (!tarballUrl) {
        throw new Error(`No tarball URL for ${name}@${version}`);
    }
    let { cachePath, fromCache } = await downloadTarballCAS(tarballUrl, {
        ...options,
        headers: tarballMeta.headers,
    });
    let ok = await verifyTarballIntegrity(cachePath, tarballMeta);
    if (!ok && fromCache && !options.offline) {
        // Corrupt cache entry: drop it and download fresh once.
        await fs.unlink(cachePath).catch(() => { });
        ({ cachePath } = await downloadTarballCAS(tarballUrl, {
            ...options,
            headers: tarballMeta.headers,
        }));
        ok = await verifyTarballIntegrity(cachePath, tarballMeta);
    }
    if (!ok) {
        throw new Error(`Integrity verification failed for ${name}@${version} (${tarballUrl})`);
    }
    // Extract to a temp sibling, then rename into place so a crashed or
    // concurrent extract never leaves a half-written store entry.
    const tmpDir = `${storePath}.tmp-${process.pid}-${Date.now()}`;
    await fs.mkdir(tmpDir, { recursive: true });
    try {
        await tar.x({ file: cachePath, cwd: tmpDir, strip: 1 });
        await fs.writeFile(path.join(tmpDir, ".blaze-complete"), JSON.stringify({
            name,
            version,
            resolved: tarballUrl,
            integrity: tarballMeta.integrity || null,
        }) + "\n", "utf8");
        await fs.mkdir(path.dirname(storePath), { recursive: true });
        await fs.rm(storePath, { recursive: true, force: true });
        await fs.rename(tmpDir, storePath);
    }
    catch (err) {
        await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => { });
        throw err;
    }
    return storePath;
}
module.exports = {
    ensureInStore,
    downloadTarballCAS,
    verifyTarballIntegrity,
    computeTarballSHA1,
    computeTarballSHA512Base64,
    storePathFor,
};
