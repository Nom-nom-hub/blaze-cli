"use strict";
/**
 * .npmrc support (v2).
 *
 * Reads, in increasing order of precedence:
 *   1. ~/.npmrc                     (user config)
 *   2. .npmrc in each ancestor of cwd, from the filesystem root down
 *   3. .npmrc in cwd                (project config — wins)
 *
 * Supported keys (npm-compatible subset):
 *   registry=https://registry.example.com/
 *   @scope:registry=https://npm.example.com/
 *   //host/path/:_authToken=${NPM_TOKEN}
 *   //host/path/:_auth=<base64 user:pass>
 *   //host/path/:username=...  +  //host/path/:_password=<base64 password>
 *
 * Values support ${ENV_VAR} interpolation. Tokens are never logged.
 * All functions are synchronous; `await` on their results still works.
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const DEFAULT_REGISTRY = "https://registry.npmjs.org/";
function interpolateEnv(value) {
    return value.replace(/\$\{([^}]+)\}/g, (match, name) => {
        const v = process.env[name];
        return v === undefined ? "" : v;
    });
}
function parseNpmrcText(text, into) {
    for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#") || line.startsWith(";"))
            continue;
        const eq = line.indexOf("=");
        if (eq === -1) {
            // Bare boolean key, e.g. `ignore-scripts`
            into[line.toLowerCase()] = "true";
            continue;
        }
        let key = line.slice(0, eq).trim();
        let value = line.slice(eq + 1).trim();
        if ((value.startsWith('"') && value.endsWith('"')) ||
            (value.startsWith("'") && value.endsWith("'"))) {
            value = value.slice(1, -1);
        }
        // Scope-registry keys keep their case-sensitive scope; plain keys are
        // case-insensitive in npm, so normalise those to lowercase. Auth keys
        // (//host/path/:_authToken) keep their exact suffix spelling.
        if (!key.startsWith("@") && !key.startsWith("//")) {
            key = key.toLowerCase();
        }
        into[key] = interpolateEnv(value);
    }
    return into;
}
function readNpmrcFile(file, into) {
    try {
        parseNpmrcText(fs.readFileSync(file, "utf8"), into);
    }
    catch (err) {
        if (err.code !== "ENOENT" && err.code !== "ENOTDIR")
            throw err;
    }
}
/**
 * Load merged .npmrc config for `cwd`. Returns a flat {key: value} object.
 * Project config wins over ancestor config, which wins over ~/.npmrc.
 */
function loadNpmrc(cwd = process.cwd()) {
    const config = {};
    // Lowest precedence: user config.
    readNpmrcFile(path.join(os.homedir(), ".npmrc"), config);
    // Ancestors of cwd, root first, so nearer directories override farther.
    const abs = path.resolve(cwd);
    const chain = [];
    let dir = abs;
    for (;;) {
        chain.unshift(dir);
        const parent = path.dirname(dir);
        if (parent === dir)
            break;
        dir = parent;
    }
    for (const d of chain) {
        // Skip the home .npmrc if cwd is inside home and we reach it as an
        // ancestor: it was already read at lowest precedence, and re-reading
        // it here would wrongly promote it above intermediate project files
        // only if home is nearer than them — in which case it *is* the nearer
        // file, so re-reading is actually correct npm behaviour.
        readNpmrcFile(path.join(d, ".npmrc"), config);
    }
    return config;
}
function ensureTrailingSlash(url) {
    return url.endsWith("/") ? url : url + "/";
}
/**
 * Registry URL (always ending in "/") for a package name, honouring
 * per-scope `@scope:registry` config.
 */
function registryFor(config, pkgName) {
    const cfg = config || {};
    if (pkgName && pkgName.startsWith("@")) {
        const scope = pkgName.split("/")[0];
        const scoped = cfg[`${scope}:registry`];
        if (scoped)
            return ensureTrailingSlash(scoped);
    }
    if (cfg.registry)
        return ensureTrailingSlash(cfg.registry);
    return DEFAULT_REGISTRY;
}
/** Convenience: load config for cwd and return the registry for pkgName. */
function getRegistry(pkgName, cwd = process.cwd()) {
    return registryFor(loadNpmrc(cwd), pkgName);
}
/**
 * Auth headers for a URL, from `//host/path/:_authToken` style keys.
 * The longest matching host+path prefix wins (npm's nerfed-URL rule).
 * Returns {} when no credentials apply. Never logs credential values.
 */
function authHeadersFor(config, url) {
    const cfg = config || {};
    let parsed;
    try {
        parsed = new URL(url);
    }
    catch {
        return {};
    }
    const host = parsed.host; // hostname[:port]
    const pathname = parsed.pathname || "/";
    // Collect candidate credential groups keyed by their //host/path/ prefix.
    const groups = new Map(); // prefix -> {token, auth, username, password}
    for (const [key, value] of Object.entries(cfg)) {
        // Greedy prefix: the host may carry a port (//host:4873/path/),
        // so anchor on the final :<credential> instead of the first colon.
        const m = key.match(/^(\/\/.+):(_authToken|_auth|username|_password)$/);
        if (!m)
            continue;
        const prefix = m[1]; // //host/path/
        if (!groups.has(prefix))
            groups.set(prefix, {});
        groups.get(prefix)[m[2]] = value;
    }
    let best = null;
    let bestLen = -1;
    for (const [prefix, creds] of groups) {
        // prefix is //host[/path...] — split host from path.
        const rest = prefix.slice(2);
        const slash = rest.indexOf("/");
        const prefixHost = slash === -1 ? rest : rest.slice(0, slash);
        let prefixPath = slash === -1 ? "/" : rest.slice(slash);
        if (!prefixPath.endsWith("/"))
            prefixPath += "/";
        if (prefixHost !== host)
            continue;
        if (!pathname.startsWith(prefixPath) && pathname + "/" !== prefixPath) {
            continue;
        }
        if (prefix.length > bestLen) {
            best = creds;
            bestLen = prefix.length;
        }
    }
    if (!best)
        return {};
    if (best._authToken) {
        return { Authorization: `Bearer ${best._authToken}` };
    }
    if (best._auth) {
        return { Authorization: `Basic ${best._auth}` };
    }
    if (best.username && best._password) {
        // npm stores _password base64-encoded.
        let password = best._password;
        try {
            password = Buffer.from(best._password, "base64").toString("utf8");
        }
        catch {
            // Malformed base64 password; fall through with an empty one.
        }
        const basic = Buffer.from(`${best.username}:${password}`).toString("base64");
        return { Authorization: `Basic ${basic}` };
    }
    return {};
}
module.exports = {
    loadNpmrc,
    registryFor,
    authHeadersFor,
    getRegistry,
    parseNpmrcText,
    DEFAULT_REGISTRY,
};
