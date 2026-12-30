"use strict";
/**
 * `blaze prefetch` — warm the metadata + tarball caches so a later
 * `blaze install --offline` can work without the network.
 *
 * v1 hardcoded registry.npmjs.org, wrote metadata files in its own
 * format (which the resolver's never-expiring cache then trusted
 * forever), and crashed on packages whose metadata file it had just
 * failed to write. v2 goes through the shared registry/npmrc layer:
 * metadata is fetched via fetchPackageMeta (same cache the resolver
 * uses, honoring scoped/private registries and auth), and tarballs are
 * downloaded into ~/.blaze_cache via downloadTarballCAS (same cache
 * the installer reads, with transient-failure retry). Packages are
 * fetched in parallel, bounded by --concurrency / BLAZE_CONCURRENCY.
 */
const fs = require("fs/promises");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
require("./proxyConfig");
const { mapLimit, resolveConcurrency } = require("./network");
function cacheDir() {
    return path.join(os.homedir(), ".blaze_cache");
}
function tarballCachePath(url) {
    const hash = crypto.createHash("sha256").update(url).digest("hex");
    return path.join(cacheDir(), `${hash}.tgz`);
}
/**
 * Prefetch metadata and tarballs for a dependency set.
 *
 * @param {Object} deps dependencies map (name -> range/spec)
 * @param {{devDeps?:Object, cwd?:string, config?:Object, quiet?:boolean,
 *   concurrency?:number, timeout?:number}} [options]
 * @returns {Promise<{packages:number, tarballs:number, skipped:number}>}
 */
async function prefetchAll(deps, options = {}) {
    const cwd = options.cwd || process.cwd();
    const quiet = !!options.quiet;
    const log = (...a) => {
        if (!quiet)
            console.log(...a);
    };
    // Lazy requires keep this module loadable standalone and let the
    // core resolver/registry modules own their own initialization.
    const { resolveDependencies } = require("./resolveDependencies");
    const { fetchPackageMeta } = require("./registry");
    const { downloadTarballCAS } = require("./downloadAndExtract");
    const { loadNpmrc } = require("./npmrc");
    const config = options.config || (await loadNpmrc(cwd));
    const concurrency = resolveConcurrency(options);
    log("Prefetching dependencies and tarballs for offline use...");
    const resolution = await resolveDependencies(deps || {}, {
        devDeps: options.devDeps || {},
        offline: false,
        cwd,
        config,
        concurrency,
        timeout: options.timeout,
    });
    const packages = Object.entries(resolution.packages || {}).filter(([key]) => key !== "");
    await fs.mkdir(cacheDir(), { recursive: true });
    let tarballs = 0;
    let skipped = 0;
    await mapLimit(packages, concurrency, async ([, info]) => {
        const name = info && info.name;
        if (!name) {
            skipped++;
            return;
        }
        // Warm the metadata cache through the shared registry layer.
        // Non-registry specs (file:, link:, github:, tarball URLs) have no
        // registry metadata to fetch.
        const spec = info.version || "";
        const isLocal = typeof spec === "string" &&
            (spec.startsWith("file:") || spec.startsWith("link:"));
        if (!isLocal && !info.resolved) {
            // Nothing downloadable recorded; still try metadata so offline
            // resolution has something to work with.
            try {
                await fetchPackageMeta(name, {
                    offline: false,
                    cwd,
                    config,
                    timeout: options.timeout,
                });
            }
            catch {
                skipped++;
            }
            return;
        }
        if (!isLocal) {
            try {
                await fetchPackageMeta(name, {
                    offline: false,
                    cwd,
                    config,
                    timeout: options.timeout,
                });
            }
            catch {
                // Metadata is best-effort here; the tarball below is the
                // payload an offline install actually needs.
            }
        }
        const url = info.resolved;
        if (!url || !/^https?:\/\//.test(url)) {
            skipped++;
            return;
        }
        try {
            const { fromCache } = await downloadTarballCAS(url, {
                config,
                cwd,
                timeout: options.timeout,
            });
            if (!fromCache)
                tarballs++;
        }
        catch (err) {
            skipped++;
            if (!quiet) {
                console.warn(`Could not prefetch ${name}@${info.version}: ${err.message}`);
            }
        }
    });
    log(`Prefetch complete. ${packages.length} package(s) resolved, ${tarballs} tarball(s) downloaded to ${cacheDir()}${skipped ? `, ${skipped} skipped` : ""}.`);
    return { packages: packages.length, tarballs, skipped };
}
module.exports = { prefetchAll, tarballCachePath };
