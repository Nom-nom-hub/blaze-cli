"use strict";
/**
 * Registry metadata fetching with a TTL + ETag cache (v2).
 *
 * Cache: ~/.blaze_cache/metadata/<name>-<registry-hash>.json
 *   { fetchedAt, etag, registry, name, data }   (data = full packument)
 *
 * - Fresh entries (age < TTL, default 1h, env BLAZE_METADATA_TTL_MS)
 *   are returned without a network request.
 * - Stale entries are revalidated with If-None-Match; a 304 refreshes
 *   fetchedAt and returns the cached packument.
 * - Offline mode returns the cache at any age and errors if absent.
 * - The legacy v1 cache file (~/.blaze_cache/metadata-<name>.json, raw
 *   packument, no expiry) is honoured as an infinitely stale entry so
 *   offline installs keep working after upgrading; online it is
 *   revalidated/replaced rather than trusted forever.
 *
 * Registry + auth come from .npmrc via ./npmrc. Proxy support is via
 * ./proxyConfig, which configures axios defaults (as existing code does).
 */
const axios = require("axios");
require("./proxyConfig");
const crypto = require("crypto");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { loadNpmrc, registryFor, authHeadersFor } = require("./npmrc");
const { withRetry, describeHttpError } = require("./network");
const DEFAULT_TTL_MS = 60 * 60 * 1000; // 1h
function metadataCacheDir() {
    return path.join(os.homedir(), ".blaze_cache", "metadata");
}
function ttlMs() {
    const raw = process.env.BLAZE_METADATA_TTL_MS;
    if (raw !== undefined && raw !== "") {
        const n = Number(raw);
        if (Number.isFinite(n) && n >= 0)
            return n;
    }
    return DEFAULT_TTL_MS;
}
function cacheFileFor(name, registry) {
    const hash = crypto
        .createHash("sha256")
        .update(`${registry}\n${name}`)
        .digest("hex")
        .slice(0, 12);
    const safe = name.replace(/[^a-zA-Z0-9._-]/g, "_");
    return path.join(metadataCacheDir(), `${safe}-${hash}.json`);
}
function legacyCacheFileFor(name) {
    return path.join(os.homedir(), ".blaze_cache", `metadata-${name.replace("/", "_")}.json`);
}
async function readCache(name, registry) {
    try {
        const raw = await fs.readFile(cacheFileFor(name, registry), "utf8");
        const entry = JSON.parse(raw);
        if (entry && entry.data && entry.data.versions)
            return entry;
    }
    catch {
        // No (readable) v2 cache entry; try the legacy file below.
    }
    // Legacy v1 cache: raw packument with no fetchedAt/etag.
    try {
        const raw = await fs.readFile(legacyCacheFileFor(name), "utf8");
        const data = JSON.parse(raw);
        if (data && data.versions) {
            return { fetchedAt: 0, etag: null, registry, name, data, legacy: true };
        }
    }
    catch {
        // No legacy cache entry either.
    }
    return null;
}
async function writeCache(name, registry, entry) {
    const file = cacheFileFor(name, registry);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(entry), "utf8");
    await fs.rename(tmp, file);
}
// Dedupe concurrent fetches for the same package+registry within a process.
const inFlight = new Map();
/**
 * Fetch the full packument for `name`.
 * @param {string} name
 * @param {{offline?: boolean, cwd?: string, config?: object}} [options]
 */
async function fetchPackageMeta(name, options = {}) {
    const cwd = options.cwd || process.cwd();
    const config = options.config || loadNpmrc(cwd);
    const registry = registryFor(config, name);
    const key = `${registry}\n${name}\n${options.offline ? "offline" : "online"}`;
    if (inFlight.has(key))
        return inFlight.get(key);
    const promise = fetchPackageMetaInner(name, { ...options, cwd, config, registry });
    inFlight.set(key, promise);
    try {
        return await promise;
    }
    finally {
        inFlight.delete(key);
    }
}
async function fetchPackageMetaInner(name, { offline = false, config, registry, timeout, retryAttempts }) {
    const cached = await readCache(name, registry);
    const now = Date.now();
    if (cached && now - (cached.fetchedAt || 0) < ttlMs()) {
        return cached.data;
    }
    if (offline) {
        if (cached)
            return cached.data;
        throw new Error(`Offline mode: metadata for ${name} not found in cache ` +
            `(${cacheFileFor(name, registry)})`);
    }
    const url = registry + encodeURIComponent(name);
    const headers = {
        Accept: "application/json",
        ...authHeadersFor(config, url),
    };
    if (cached && cached.etag)
        headers["If-None-Match"] = cached.etag;
    let response;
    try {
        // Retry transient failures (dropped sockets, 429, 5xx) with
        // backoff, same as tarball downloads.
        response = await withRetry(() => axios.get(url, {
            headers,
            timeout: timeout || undefined,
            validateStatus: (s) => s === 200 || s === 304,
        }), { attempts: retryAttempts });
    }
    catch (err) {
        throw new Error(`Failed to fetch metadata for ${name} from ${registry}: ${describeHttpError(err)}`, { cause: err });
    }
    if (response.status === 304 && cached) {
        const refreshed = { ...cached, fetchedAt: now };
        delete refreshed.legacy;
        await writeCache(name, registry, refreshed).catch(() => { });
        return cached.data;
    }
    const data = response.data;
    if (!data || !data.versions) {
        throw new Error(`Invalid metadata for ${name} from ${registry}`);
    }
    const etag = (response.headers && (response.headers.etag || response.headers.ETag)) ||
        null;
    await writeCache(name, registry, {
        fetchedAt: now,
        etag,
        registry,
        name,
        data,
    }).catch(() => { });
    return data;
}
module.exports = { fetchPackageMeta, metadataCacheDir };
