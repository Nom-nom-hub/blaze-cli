"use strict";
/**
 * blaze pack / blaze publish (v2.2).
 *
 * File selection is delegated to npm-packlist — the same library npm
 * itself uses — driven by a minimal tree adapter (bundled deps +
 * workspaces) instead of a full Arborist tree. Packing a package is
 * the one place a package manager must never improvise: shipping a
 * file that should not ship (or dropping one that should) is the
 * classic publish embarrassment. On top of npm's rules blaze adds one
 * deliberate hardening: secret-looking files (.env, private keys,
 * credential files) are always excluded, even if `files` or a
 * negated ignore rule would include them, and the exclusion is
 * reported so it is never silent.
 *
 * Publishing speaks the registry protocol directly:
 *   GET  /<name>            (refuse if name@version already exists)
 *   PUT  /<name>            metadata document + base64 tarball attachment
 * Registry and auth come from .npmrc (per-scope registries,
 * ${ENV_VAR} tokens — never logged). OTP via --otp or an interactive
 * prompt when the registry challenges.
 */
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const readline = require("readline");
const { spawn, spawnSync } = require("child_process");
const semver = require("semver");
const tar = require("tar");
const packlist = require("npm-packlist");
const { loadNpmrc, registryFor, authHeadersFor } = require("./npmrc");
require("./proxyConfig");
const axios = require("axios");
class PublishError extends Error {
}
// ---------------------------------------------------------------------------
// Manifest validation / normalisation
// ---------------------------------------------------------------------------
const NAME_RE = /^(@[a-z0-9][a-z0-9-._~]*\/)?[a-z0-9][a-z0-9-._~]*$/;
function validateManifest(pkg, { forPublish = false } = {}) {
    if (!pkg || typeof pkg !== "object") {
        throw new PublishError("package.json is missing or not an object.");
    }
    if (!pkg.name || typeof pkg.name !== "string") {
        throw new PublishError("package.json has no \"name\". Add one before packing/publishing.");
    }
    if (!NAME_RE.test(pkg.name) || pkg.name.length > 214) {
        throw new PublishError(`Invalid package name "${pkg.name}". Names are lowercase, URL-safe, ` +
            "optionally @scope/name, max 214 characters.");
    }
    if (!pkg.version || !semver.valid(pkg.version)) {
        throw new PublishError(`Invalid or missing "version" in package.json: ${JSON.stringify(pkg.version)}. ` +
            "Use a valid semver version, e.g. 1.0.0.");
    }
    if (pkg.files !== undefined) {
        if (!Array.isArray(pkg.files) || pkg.files.some((f) => typeof f !== "string")) {
            throw new PublishError("\"files\" in package.json must be an array of strings.");
        }
    }
    if (forPublish && pkg.private) {
        throw new PublishError(`${pkg.name} is marked "private": true in package.json — refusing to publish. ` +
            "Remove that field if publishing is really intended.");
    }
    return pkg;
}
/** Unscoped part of a package name: @scope/name -> name. */
function unscopedName(name) {
    return name.startsWith("@") ? name.split("/")[1] : name;
}
function isScoped(name) {
    return name.startsWith("@");
}
/** Normalise bin (string form) and bundleDependencies alias for packlist. */
function normalizeForPacklist(pkg) {
    const out = { ...pkg };
    if (typeof out.bin === "string") {
        out.bin = { [unscopedName(out.name)]: out.bin };
    }
    const bundled = out.bundleDependencies || out.bundledDependencies;
    if (bundled === true) {
        out.bundleDependencies = Object.keys(out.dependencies || {});
    }
    else if (Array.isArray(bundled)) {
        out.bundleDependencies = bundled;
    }
    else {
        delete out.bundleDependencies;
    }
    return out;
}
/** Declared bin file paths (relative, posix), from either bin form. */
function binPaths(pkg) {
    if (!pkg.bin)
        return [];
    const values = typeof pkg.bin === "string" ? [pkg.bin] : Object.values(pkg.bin);
    return values
        .filter((v) => typeof v === "string")
        .map((v) => v.replace(/^\.\//, "").split(path.sep).join("/"));
}
// ---------------------------------------------------------------------------
// Secrets hardening (deliberate divergence from npm, always reported)
// ---------------------------------------------------------------------------
const SECRET_BASENAME_RES = [
    /^\.env(\..+)?$/, // .env, .env.local, .env.production …
    /\.pem$/,
    /\.key$/,
    /\.p12$/,
    /\.pfx$/,
    /^id_(rsa|dsa|ecdsa|ed25519)(\..*)?$/,
    /^\.npmrc$/,
    /^\.aws$/,
    /^credentials$/,
    /^\.netrc$/,
];
const SECRET_OK_BASENAMES = new Set([
    ".env.example",
    ".env.sample",
    ".env.template",
    ".env.defaults",
]);
function isSecretPath(relPosix) {
    const parts = relPosix.split("/");
    const base = parts[parts.length - 1];
    if (SECRET_OK_BASENAMES.has(base))
        return false;
    if (parts.includes(".aws") || parts.includes(".ssh") || parts.includes(".gnupg")) {
        return true;
    }
    return SECRET_BASENAME_RES.some((re) => re.test(base));
}
// ---------------------------------------------------------------------------
// Packlist tree adapter
// ---------------------------------------------------------------------------
function readJsonSafe(file) {
    try {
        return JSON.parse(fs.readFileSync(file, "utf8"));
    }
    catch {
        return null;
    }
}
/**
 * Resolve a dependency directory the way Node would from `fromDir`,
 * walking node_modules up to (and not past) the package root.
 */
function resolveDepDir(fromDir, rootDir, depName) {
    let dir = fromDir;
    for (;;) {
        const candidate = path.join(dir, "node_modules", depName);
        if (fs.existsSync(path.join(candidate, "package.json")))
            return candidate;
        if (path.resolve(dir) === path.resolve(rootDir))
            return null;
        const parent = path.dirname(dir);
        if (parent === dir)
            return null;
        dir = parent;
    }
}
/**
 * Build the minimal node shape npm-packlist needs for bundled deps:
 * { path, package, isProjectRoot, isLink, target, edgesOut }.
 * Edges cover dependencies + optionalDependencies (what packlist
 * bundles for non-root nodes); peer/dev are marked so they are refused.
 */
function buildNode(dir, rootDir, cache, isRoot = false) {
    const real = fs.existsSync(dir) ? fs.realpathSync(dir) : dir;
    if (cache.has(real))
        return cache.get(real);
    const pkg = readJsonSafe(path.join(dir, "package.json")) || {};
    const node = {
        path: dir,
        package: normalizeForPacklist({ name: pkg.name || path.basename(dir), version: pkg.version || "0.0.0", ...pkg }),
        isProjectRoot: isRoot,
        isLink: (() => {
            try {
                return fs.lstatSync(dir).isSymbolicLink();
            }
            catch {
                return false;
            }
        })(),
        edgesOut: new Map(),
    };
    node.target = node;
    cache.set(real, node);
    const edgeSpecs = [];
    if (isRoot) {
        for (const dep of node.package.bundleDependencies || []) {
            edgeSpecs.push([dep, {}]);
        }
    }
    else {
        for (const dep of Object.keys(pkg.dependencies || {}))
            edgeSpecs.push([dep, {}]);
        for (const dep of Object.keys(pkg.optionalDependencies || {}))
            edgeSpecs.push([dep, {}]);
        for (const dep of Object.keys(pkg.peerDependencies || {}))
            edgeSpecs.push([dep, { peer: true }]);
        for (const dep of Object.keys(pkg.devDependencies || {}))
            edgeSpecs.push([dep, { dev: true }]);
    }
    for (const [dep, flags] of edgeSpecs) {
        const depDir = resolveDepDir(dir, rootDir, dep);
        node.edgesOut.set(dep, {
            ...flags,
            to: depDir ? buildNode(depDir, rootDir, cache) : null,
        });
    }
    return node;
}
/** Workspace dirs from package.json `workspaces`, as Map name -> dir. */
function workspaceMap(dir, pkg) {
    const patterns = Array.isArray(pkg.workspaces)
        ? pkg.workspaces
        : (pkg.workspaces && pkg.workspaces.packages) || [];
    if (!patterns.length)
        return undefined;
    const glob = require("glob");
    const map = new Map();
    for (const pattern of patterns) {
        for (const match of glob.sync(pattern, { cwd: dir, absolute: true })) {
            const wsPkg = readJsonSafe(path.join(match, "package.json"));
            if (wsPkg && wsPkg.name && path.resolve(match) !== path.resolve(dir)) {
                map.set(wsPkg.name, path.resolve(match));
            }
        }
        const literal = path.resolve(dir, pattern);
        const litPkg = readJsonSafe(path.join(literal, "package.json"));
        if (litPkg && litPkg.name && path.resolve(literal) !== path.resolve(dir)) {
            map.set(litPkg.name, literal);
        }
    }
    return map.size ? map : undefined;
}
/**
 * The exact file list for the tarball (relative posix paths, sorted),
 * plus secret-looking files that npm would have shipped but blaze
 * refuses to. Throws if a declared bin/main file is missing from the
 * list — publishing a package whose entry point is absent is a bug,
 * not a warning.
 */
async function collectPackFiles(dir, pkg) {
    const root = path.resolve(dir);
    const normalized = normalizeForPacklist(pkg);
    const tree = buildNode(root, root, new Map(), true);
    tree.package = normalized;
    tree.workspaces = workspaceMap(root, pkg);
    let files;
    try {
        files = await packlist(tree);
    }
    catch (err) {
        throw new PublishError(`Could not determine package files: ${err.message}`);
    }
    files = [...new Set(files.map((f) => f.split(path.sep).join("/")))].sort();
    const excludedSecrets = files.filter(isSecretPath);
    if (excludedSecrets.length) {
        files = files.filter((f) => !isSecretPath(f));
    }
    const missing = [];
    for (const bin of binPaths(pkg)) {
        if (!files.includes(bin))
            missing.push(`bin file "${bin}"`);
    }
    if (pkg.main && typeof pkg.main === "string") {
        const main = pkg.main.replace(/^\.\//, "").split(path.sep).join("/");
        if (!files.includes(main))
            missing.push(`main file "${main}"`);
    }
    if (missing.length) {
        throw new PublishError(`Declared ${missing.join(" and ")} ${missing.length > 1 ? "are" : "is"} ` +
            "not in the package file list (missing on disk, or excluded by " +
            "\"files\"/.npmignore). Fix that before packing — publishing without " +
            "the entry point would ship a broken package.");
    }
    return { files, excludedSecrets };
}
// ---------------------------------------------------------------------------
// Tarball
// ---------------------------------------------------------------------------
function tarballFilename(pkg) {
    // On-disk pack filename: @scope/name -> scope-name-version.tgz
    const flat = pkg.name.replace(/^@/, "").replace("/", "-");
    return `${flat}-${pkg.version}.tgz`;
}
function attachmentFilename(pkg) {
    // Registry attachment / dist tarball basename: name-version.tgz
    return `${unscopedName(pkg.name)}-${pkg.version}.tgz`;
}
/**
 * Create the gzipped tarball in memory. Deterministic-ish: sorted
 * file list, portable headers, fixed mtime (SOURCE_DATE_EPOCH when
 * set, else a fixed epoch) so identical trees pack identically.
 * Bin files get the executable bit regardless of checkout mode.
 */
async function createTarball(dir, pkg, files) {
    const root = path.resolve(dir);
    const bins = new Set(binPaths(pkg));
    const epoch = Number(process.env.SOURCE_DATE_EPOCH);
    const mtime = new Date(Number.isFinite(epoch) && epoch > 0 ? epoch * 1000 : 0);
    const fileMeta = files.map((rel) => {
        const stat = fs.statSync(path.join(root, rel));
        return { path: rel, size: stat.size, mode: bins.has(rel) ? 0o755 : stat.mode & 0o777 };
    });
    const unpackedSize = fileMeta.reduce((sum, f) => sum + f.size, 0);
    const chunks = [];
    const stream = tar.create({
        gzip: true,
        portable: true,
        prefix: "package/",
        cwd: root,
        mtime,
        onWriteEntry(entry) {
            // entry.path is unprefixed here; header mode derives from
            // entry.stat.mode, so that is what must be raised for bins.
            if (bins.has(entry.path) && entry.stat) {
                entry.stat.mode = (entry.stat.mode & ~0o777) | 0o755;
            }
        },
    }, files);
    for await (const chunk of stream)
        chunks.push(chunk);
    const buffer = Buffer.concat(chunks);
    const integrity = "sha512-" + crypto.createHash("sha512").update(buffer).digest("base64");
    const shasum = crypto.createHash("sha1").update(buffer).digest("hex");
    return {
        buffer,
        filename: tarballFilename(pkg),
        attachment: attachmentFilename(pkg),
        integrity,
        shasum,
        size: buffer.length,
        unpackedSize,
        files: fileMeta,
    };
}
// ---------------------------------------------------------------------------
// Lifecycle scripts (npm order)
// ---------------------------------------------------------------------------
function runLifecycleScript(dir, pkg, scriptName, { log = () => { } } = {}) {
    const command = pkg.scripts && pkg.scripts[scriptName];
    if (!command)
        return Promise.resolve();
    log(`> ${pkg.name}@${pkg.version} ${scriptName}: ${command}`);
    const binDir = path.join(dir, "node_modules", ".bin");
    const env = {
        ...process.env,
        PATH: binDir + path.delimiter + (process.env.PATH || ""),
        INIT_CWD: dir,
        npm_package_name: pkg.name || "",
        npm_package_version: pkg.version || "",
        npm_lifecycle_event: scriptName,
    };
    return new Promise((resolve, reject) => {
        const isWin = process.platform === "win32";
        const child = isWin
            ? spawn("cmd.exe", ["/d", "/s", "/c", command], { cwd: dir, env, stdio: "inherit" })
            : spawn("/bin/sh", ["-c", command], { cwd: dir, env, stdio: "inherit" });
        child.on("error", (err) => reject(new PublishError(`Lifecycle script "${scriptName}" failed to start: ${err.message}`)));
        child.on("close", (code, signal) => {
            if (code === 0)
                resolve();
            else
                reject(new PublishError(`Lifecycle script "${scriptName}" failed (${signal ? `signal ${signal}` : `exit ${code}`}). ` +
                    "Nothing was packed/published."));
        });
    });
}
function readManifest(dir) {
    const file = path.join(dir, "package.json");
    let raw;
    try {
        raw = fs.readFileSync(file, "utf8");
    }
    catch {
        throw new PublishError(`No package.json found in ${dir}.`);
    }
    try {
        return JSON.parse(raw);
    }
    catch (err) {
        throw new PublishError(`package.json in ${dir} is not valid JSON: ${err.message}`);
    }
}
/**
 * Run pre-pack lifecycle scripts in npm order, then collect files and
 * build the tarball. `phase` is "pack" (prepack, prepare) or
 * "publish" (prepublishOnly, prepack, prepare). postpack runs after
 * the tarball exists; publish/postpublish run after a successful PUT
 * (handled by publishPackage). Manifest is re-read after scripts so
 * build steps that touch package.json are honoured — but a name or
 * version change mid-flight is an error, never a surprise publish.
 */
async function packPackage(dir, options = {}) {
    const root = path.resolve(dir);
    const phase = options.phase || "pack";
    const log = options.log || (() => { });
    let pkg = validateManifest(readManifest(root), {
        forPublish: phase === "publish",
    });
    const identity = `${pkg.name}@${pkg.version}`;
    if (!options.ignoreScripts) {
        const order = phase === "publish"
            ? ["prepublishOnly", "prepack", "prepare"]
            : ["prepack", "prepare"];
        for (const script of order) {
            await runLifecycleScript(root, pkg, script, { log });
        }
        const after = validateManifest(readManifest(root), {
            forPublish: phase === "publish",
        });
        if (`${after.name}@${after.version}` !== identity) {
            throw new PublishError(`Lifecycle scripts changed the package identity from ${identity} to ` +
                `${after.name}@${after.version}. Refusing to continue — pack/publish ` +
                "the new identity explicitly.");
        }
        pkg = after;
    }
    const { files, excludedSecrets } = await collectPackFiles(root, pkg);
    const tarball = await createTarball(root, pkg, files);
    if (!options.ignoreScripts) {
        await runLifecycleScript(root, pkg, "postpack", { log });
    }
    return { pkg, files, excludedSecrets, tarball };
}
// ---------------------------------------------------------------------------
// Publish document + registry protocol
// ---------------------------------------------------------------------------
function gitHead(dir) {
    try {
        const res = spawnSync("git", ["rev-parse", "HEAD"], {
            cwd: dir,
            encoding: "utf8",
        });
        if (res.status === 0) {
            const head = res.stdout.trim();
            if (/^[0-9a-f]{40}$/.test(head))
                return head;
        }
    }
    catch {
        // Not a git checkout; gitHead is optional metadata.
    }
    return null;
}
function gitDirty(dir) {
    try {
        const res = spawnSync("git", ["status", "--porcelain"], {
            cwd: dir,
            encoding: "utf8",
        });
        if (res.status !== 0)
            return null; // not a repo / git unavailable
        return res.stdout.trim().length > 0;
    }
    catch {
        return null;
    }
}
function readReadme(dir, files) {
    const candidate = files.find((f) => /^readme(\..*)?$/i.test(f));
    if (!candidate)
        return null;
    try {
        return { filename: candidate, content: fs.readFileSync(path.join(dir, candidate), "utf8") };
    }
    catch {
        return null;
    }
}
/**
 * The PUT /<name> metadata document, in the shape registries expect:
 * dist-tags, the version manifest with dist integrity/shasum/tarball,
 * and the base64 tarball attachment. Access is only sent for scoped
 * packages (unscoped packages are always public).
 */
function buildPublishDocument({ dir, pkg, files, tarball, registry, tag, access }) {
    const manifest = { ...pkg };
    // Underscore-prefixed fields are registry-internal; never send stale ones.
    for (const key of Object.keys(manifest)) {
        if (key.startsWith("_"))
            delete manifest[key];
    }
    manifest._id = `${pkg.name}@${pkg.version}`;
    const head = gitHead(dir);
    if (head)
        manifest.gitHead = head;
    manifest.dist = {
        integrity: tarball.integrity,
        shasum: tarball.shasum,
        tarball: `${registry}${pkg.name}/-/${tarball.attachment}`,
        fileCount: tarball.files.length,
        unpackedSize: tarball.unpackedSize,
    };
    const doc = {
        _id: pkg.name,
        name: pkg.name,
        description: pkg.description || "",
        "dist-tags": { [tag]: pkg.version },
        versions: { [pkg.version]: manifest },
        _attachments: {
            [tarball.attachment]: {
                content_type: "application/octet-stream",
                data: tarball.buffer.toString("base64"),
                length: tarball.buffer.length,
            },
        },
    };
    const readme = readReadme(dir, files);
    if (readme) {
        doc.readme = readme.content;
        doc.readmeFilename = readme.filename;
    }
    if (isScoped(pkg.name))
        doc.access = access;
    return doc;
}
function validateTag(tag) {
    if (!tag || typeof tag !== "string" || /\s/.test(tag)) {
        throw new PublishError(`Invalid dist-tag "${tag}".`);
    }
    if (semver.valid(tag) || semver.validRange(tag)) {
        throw new PublishError(`Invalid dist-tag "${tag}": tags must not look like a version or range.`);
    }
    return tag;
}
function resolvePublishOptions(pkg, options, config) {
    const publishConfig = pkg.publishConfig || {};
    let registry = options.registry || publishConfig.registry || registryFor(config, pkg.name);
    if (!/^https?:\/\//.test(registry)) {
        throw new PublishError(`Invalid registry URL "${registry}".`);
    }
    if (!registry.endsWith("/"))
        registry += "/";
    const tag = validateTag(options.tag || publishConfig.tag || "latest");
    let access = options.access || publishConfig.access || null;
    if (access !== null && access !== "public" && access !== "restricted") {
        throw new PublishError(`--access must be "public" or "restricted", got "${access}".`);
    }
    if (isScoped(pkg.name)) {
        access = access || "restricted"; // npm default for scoped
    }
    else if (access === "restricted") {
        throw new PublishError("Unscoped packages cannot be published with --access restricted. " +
            "Use a @scope/name package for restricted access.");
    }
    else {
        access = "public";
    }
    return { registry, tag, access };
}
function registryError(action, status, body, pkg, registry) {
    const detail = (body && (body.error || body.message)) ||
        (typeof body === "string" && body.trim().slice(0, 200)) ||
        "";
    const suffix = detail ? ` Registry said: ${detail}` : "";
    if (status === 401 || status === 403) {
        return new PublishError(`${action} was rejected (${status}) by ${registry}. ` +
            "Check the auth token in .npmrc for this registry (and that it has " +
            `publish rights for ${pkg.name}); if the account uses two-factor ` +
            `auth, pass --otp <code>.${suffix}`);
    }
    if (status === 404) {
        return new PublishError(`${action} got 404 from ${registry}. For a scoped package this usually ` +
            `means the scope ${pkg.name.split("/")[0]} does not exist or the token ` +
            `cannot publish to it.${suffix}`);
    }
    if (status === 409) {
        return new PublishError(`${pkg.name}@${pkg.version} already exists on ${registry}. ` +
            "Versions are immutable — bump the version and publish again." + suffix);
    }
    return new PublishError(`${action} failed (${status}) at ${registry}.${suffix}`);
}
function isOtpChallenge(status, headers, body) {
    if (status !== 401 && status !== 403)
        return false;
    const auth = String((headers && headers["www-authenticate"]) || "");
    if (/otp/i.test(auth))
        return true;
    const text = JSON.stringify(body || "");
    return /one-time|EOTP|otp/i.test(text);
}
async function promptOtp() {
    if (!process.stdin.isTTY || !process.stdout.isTTY)
        return null;
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
        const answer = await new Promise((resolve) => rl.question("Enter one-time password (OTP): ", resolve));
        return answer.trim() || null;
    }
    finally {
        rl.close();
    }
}
/**
 * Publish the package in `dir`. Dry-run packs and reports without any
 * network traffic. A real publish refuses private packages, refuses
 * an already-published name@version, warns on a dirty git tree
 * (blocks with strict), prints a summary before the PUT, and runs
 * publish/postpublish scripts after success.
 *
 * options: { registry, tag, access, otp, dryRun, strict,
 *            ignoreScripts, config, log, warn, http }
 * `http` is injectable for tests: async ({method,url,headers,data})
 *   -> {status, headers, data}. Default uses axios.
 */
async function publishPackage(dir, options = {}) {
    const root = path.resolve(dir);
    const log = options.log || (() => { });
    const warn = options.warn || (() => { });
    const config = options.config || loadNpmrc(root);
    // Validate identity/privacy before running any lifecycle scripts.
    const initial = validateManifest(readManifest(root), { forPublish: true });
    const { registry, tag, access } = resolvePublishOptions(initial, options, config);
    const dirty = gitDirty(root);
    if (dirty) {
        const msg = "Git working tree is dirty — the tarball may not match any commit.";
        if (options.strict) {
            throw new PublishError(`${msg} Refusing under --strict. Commit or stash first.`);
        }
        warn(`Warning: ${msg}`);
    }
    const { pkg, files, excludedSecrets, tarball } = await packPackage(root, {
        phase: "publish",
        ignoreScripts: options.ignoreScripts,
        log,
    });
    for (const secret of excludedSecrets) {
        warn(`Excluded secret-looking file from tarball: ${secret}`);
    }
    const summary = {
        name: pkg.name,
        version: pkg.version,
        tag,
        access,
        registry,
        filename: tarball.filename,
        files: tarball.files.length,
        size: tarball.size,
        unpackedSize: tarball.unpackedSize,
        integrity: tarball.integrity,
        shasum: tarball.shasum,
        dryRun: !!options.dryRun,
    };
    log(`${options.dryRun ? "[dry-run] Would publish" : "Publishing"} ` +
        `${pkg.name}@${pkg.version} (tag: ${tag}, access: ${access}) ` +
        `to ${registry} — ${summary.files} files, ` +
        `${summary.size} bytes packed / ${summary.unpackedSize} unpacked.`);
    if (options.dryRun) {
        return { ...summary, published: false };
    }
    const http = options.http ||
        (async ({ method, url, headers, data }) => {
            const res = await axios({
                method,
                url,
                headers,
                data,
                validateStatus: () => true,
                maxBodyLength: Infinity,
                maxContentLength: Infinity,
            });
            return { status: res.status, headers: res.headers, data: res.data };
        });
    const packageUrl = registry + encodeURIComponent(pkg.name);
    const auth = authHeadersFor(config, packageUrl);
    if (!auth.Authorization && !options.allowAnonymous) {
        throw new PublishError(`No credentials found for ${registry}. Add an auth token to .npmrc, e.g.:\n` +
            `  //${new URL(registry).host}/:_authToken=\${NPM_TOKEN}\n` +
            "Nothing was published.");
    }
    const baseHeaders = {
        Accept: "application/json",
        "Content-Type": "application/json",
        ...auth,
    };
    // Refuse an already-published version before uploading anything.
    const existing = await http({ method: "GET", url: packageUrl, headers: baseHeaders });
    if (existing.status === 200) {
        const versions = (existing.data && existing.data.versions) || {};
        if (versions[pkg.version]) {
            throw new PublishError(`${pkg.name}@${pkg.version} already exists on ${registry}. ` +
                "Versions are immutable — bump the version and publish again. " +
                "Nothing was uploaded.");
        }
    }
    else if (existing.status !== 404) {
        throw registryError("Checking the registry", existing.status, existing.data, pkg, registry);
    }
    const doc = buildPublishDocument({
        dir: root,
        pkg,
        files,
        tarball,
        registry,
        tag,
        access,
    });
    let otp = options.otp || null;
    for (let attempt = 0; attempt < 2; attempt++) {
        const headers = { ...baseHeaders };
        if (otp)
            headers["npm-otp"] = otp;
        const res = await http({ method: "PUT", url: packageUrl, headers, data: doc });
        if (res.status >= 200 && res.status < 300) {
            if (!options.ignoreScripts) {
                await runLifecycleScript(root, pkg, "publish", { log });
                await runLifecycleScript(root, pkg, "postpublish", { log });
            }
            log(`Published ${pkg.name}@${pkg.version} to ${registry} (tag: ${tag}).`);
            return { ...summary, published: true };
        }
        if (attempt === 0 && !otp && isOtpChallenge(res.status, res.headers, res.data)) {
            otp = await promptOtp();
            if (otp)
                continue;
            throw new PublishError("The registry requires a one-time password (OTP) for publishing. " +
                "Re-run with --otp <code> from your authenticator. Nothing was published.");
        }
        throw registryError("Publish", res.status, res.data, pkg, registry);
    }
    // Unreachable: the loop either returns or throws.
    throw new PublishError("Publish failed.");
}
module.exports = {
    PublishError,
    validateManifest,
    collectPackFiles,
    createTarball,
    packPackage,
    publishPackage,
    buildPublishDocument,
    resolvePublishOptions,
    isSecretPath,
    tarballFilename,
    attachmentFilename,
};
