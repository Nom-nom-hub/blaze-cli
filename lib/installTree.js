"use strict";
const axios = require("axios");
require("./proxyConfig");
const fs = require("fs/promises");
const path = require("path");
const os = require("os");
const { ensureInStore } = require("./downloadAndExtract");
const cliProgress = require("cli-progress");
const { spawn } = require("child_process");
const { createBinShims } = require("./binShims");
const chalk = require('chalk');
let boxen = require('boxen');
if (boxen && boxen.default)
    boxen = boxen.default;
/**
 * Build the cache path for a downloaded tarball and make sure its parent
 * directory exists.
 *
 * The package name is used as the file prefix, but a GitHub spec names the
 * package `user/repo` and a `github:` spec names it `github:user/repo`.
 * Those contain a slash and a colon, neither of which can be part of a
 * file name on every platform - a colon is illegal on Windows - and the
 * slash would turn the name into a nested directory that was never
 * created. Both cases made the download fail with ENOENT the first time
 * the package was fetched on a clean machine.
 *
 * The name is therefore flattened into a single safe file name. The hash
 * already identifies the tarball uniquely, so the prefix is only there to
 * make the cache readable.
 */
async function prepareTarballCachePath(name, hash) {
    const safePrefix = name.replace(/[^a-zA-Z0-9._-]/g, "-");
    const tarballPath = path.join(TARBALL_CACHE_DIR, `${safePrefix}-${hash}.tar.gz`);
    await fs.mkdir(path.dirname(tarballPath), { recursive: true });
    return tarballPath;
}
async function runLifecycleScript(pkgDir, scriptName, pkgName) {
    const pkgJsonPath = path.join(pkgDir, "package.json");
    try {
        const data = await fs.readFile(pkgJsonPath, "utf-8");
        const pkg = JSON.parse(data);
        if (pkg.scripts && pkg.scripts[scriptName]) {
            console.log(chalk.cyan(`[${pkgName}] Running ${scriptName} script...`));
            await new Promise((resolve) => {
                const child = spawn(process.platform === "win32" ? "cmd" : "sh", [process.platform === "win32" ? "/c" : "-c", pkg.scripts[scriptName]], {
                    cwd: pkgDir,
                    stdio: "inherit",
                });
                child.on("close", async (code) => {
                    if (code !== 0) {
                        console.warn(chalk.yellow(`[${pkgName}] ${scriptName} script failed with code ${code}`));
                    }
                    resolve();
                });
            });
        }
    }
    catch (err) {
        // Ignore errors reading package.json or missing scripts
    }
}
const METADATA_CACHE_DIR = path.join(os.homedir(), ".blaze_metadata_cache");
const TARBALL_CACHE_DIR = path.join(os.homedir(), ".blaze_cache", "tarballs");
async function getTarballUrl(name, version) {
    await fs.mkdir(METADATA_CACHE_DIR, { recursive: true });
    const cacheFile = path.join(METADATA_CACHE_DIR, `${name.replace("/", "_")}-${version}.json`);
    let metadata;
    try {
        const cachedData = await fs.readFile(cacheFile, "utf-8");
        metadata = JSON.parse(cachedData);
    }
    catch (err) {
        if (err.code !== "ENOENT") {
            console.warn(chalk.yellow(`Could not read metadata cache for ${name}@${version}: ${err.message}`));
        }
        const url = `https://registry.npmjs.org/${encodeURIComponent(name)}/${version}`;
        const { data } = await axios.get(url);
        metadata = data;
        try {
            await fs.writeFile(cacheFile, JSON.stringify(data), "utf-8");
        }
        catch (err) {
            console.warn(chalk.yellow(`Could not write to metadata cache for ${name}@${version}: ${err.message}`));
        }
    }
    if (metadata.dist && metadata.dist.tarball) {
        return {
            tarballUrl: metadata.dist.tarball,
            shasum: metadata.dist.shasum,
            integrity: metadata.dist.integrity,
            signature: metadata.dist.signature || null,
        };
    }
    return { tarballUrl: null, shasum: null, integrity: null, signature: null };
}
async function safeRemove(target) {
    try {
        const stat = await fs.lstat(target);
        if (stat.isDirectory() && !stat.isSymbolicLink()) {
            // console.log(chalk.gray(`➜ Removing directory at ${target}`));
            await fs.rm(target, { recursive: true, force: true });
        }
        else if (stat.isSymbolicLink()) {
            // console.log(chalk.gray(`➜ Removing symlink at ${target}`));
            await fs.unlink(target);
        }
        else {
            // console.log(chalk.gray(`➜ Removing file at ${target}`));
            await fs.unlink(target);
        }
    }
    catch (err) {
        if (err.code === "ENOENT") {
            // No log for non-existent
        }
        else {
            throw err;
        }
    }
}
async function handleLocalDep(depName, depSpec, nodeModulesDir) {
    const dest = path.join(nodeModulesDir, depName);
    let src = depSpec.replace(/^(file:|link:)/, "");
    src = path.resolve(process.cwd(), src);
    try {
        await fs.rm(dest, { recursive: true, force: true });
    }
    catch { }
    if (depSpec.startsWith("file:")) {
        await fs.cp(src, dest, { recursive: true });
        console.log(chalk.cyan(`Copied local dependency ${depName} from ${src}`));
    }
    else if (depSpec.startsWith("link:")) {
        try {
            await fs.symlink(src, dest, "dir");
            console.log(chalk.cyan(`Symlinked local dependency ${depName} from ${src}`));
        }
        catch (err) {
            if (err.code === "EPERM" || err.code === "EEXIST") {
                await fs.cp(src, dest, { recursive: true });
                console.log(chalk.cyan(`Copied local dependency ${depName} from ${src} (symlink not permitted)`));
            }
            else {
                throw err;
            }
        }
    }
}
async function parseGithubSpec(spec) {
    // github:user/repo[#ref] or user/repo[#ref]
    let m = spec.match(/^github:([^/]+)\/([^#]+)(#(.+))?$/);
    if (!m)
        m = spec.match(/^([^/]+)\/([^#]+)(#(.+))?$/);
    if (!m)
        return null;
    // A scoped npm package such as `@sindresorhus/merge-streams` also has the
    // `user/repo` shape, but the leading `@` means it is a registry package,
    // not a GitHub spec. Without this guard it was treated as GitHub user
    // `@sindresorhus` and the install failed with a 404.
    if (m[1].startsWith("@"))
        return null;
    const user = m[1], repo = m[2];
    const explicitRef = m[4];
    // If the user pinned an explicit ref (branch/tag/SHA), use it as-is and never
    // silently replace it with a default-branch fallback. Otherwise, ask GitHub
    // for the default and bundle the historical 'main'/'master' fallbacks so we
    // can transparently support repos whose default branch is still 'master'.
    let refCandidates;
    if (explicitRef) {
        refCandidates = [explicitRef];
    }
    else {
        const { getDefaultBranchCandidates } = require('./sshHelper');
        refCandidates = await getDefaultBranchCandidates(user, repo);
    }
    const ref = refCandidates[0];
    return {
        tarballUrl: `https://codeload.github.com/${user}/${repo}/tar.gz/${ref}`,
        sshUrl: `git@github.com:${user}/${repo}.git`,
        name: repo,
        ref,
        refCandidates,
        explicitPinned: !!explicitRef,
        user,
    };
}
function isTarballUrl(spec) {
    return /^https?:\/\/.+\.(tgz|tar\.gz)$/.test(spec);
}
async function downloadWithRetry(url, dest, headers = {}, maxRetries = 3) {
    const axiosOpts = { responseType: "stream", headers };
    let lastErr;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            const response = await axios.get(url, axiosOpts);
            const writer = require("fs").createWriteStream(dest);
            await new Promise((resolve, reject) => {
                response.data.pipe(writer);
                writer.on("finish", resolve);
                writer.on("error", reject);
            });
            return true;
        }
        catch (err) {
            lastErr = err;
            if (attempt < maxRetries) {
                console.warn(chalk.yellow(`Download failed (attempt ${attempt}): ${err.message}. Retrying...`));
                await new Promise(r => setTimeout(r, 1000 * attempt));
            }
        }
    }
    throw lastErr;
}
const { downloadWithSSH, getGitHubAuthHeaders, hasSSHKeys } = require('./sshHelper');
async function validateGithubOrTarballSpec(spec, gh) {
    // Cheap early-out for tarball URLs.
    if (isTarballUrl(spec))
        return true;
    // If the caller already parsed the spec (e.g. worker has `tarballMeta`
    // from the resolution phase), trust that result and skip the second
    // parseGithubSpec call — it would otherwise hit the GitHub API again
    // and increase install latency / rate-limit risk. Single-arg callers
    // still get the old behaviour via the fallback below.
    if (!gh)
        gh = await parseGithubSpec(spec);
    return !!gh;
}
function sanitizePackageDirName(name) {
    // Replace /, :, #, @, and any non-alphanumeric with -
    return name.replace(/[^a-zA-Z0-9._-]/g, "-");
}
const isVerbose = process.argv.includes('--verbose');
async function installTree(tree, destDir, options = {}) {
    const nodeModulesDir = path.join(destDir, "node_modules");
    await fs.mkdir(nodeModulesDir, { recursive: true });
    const pkgs = Object.entries(tree);
    const bar = new cliProgress.SingleBar({
        format: '{bar} {percentage}% | {value}/{total} 📦',
        barCompleteChar: '█',
        barIncompleteChar: '░',
        hideCursor: true,
        linewrap: false,
        clearOnComplete: false,
        barsize: 30,
    }, cliProgress.Presets.shades_classic);
    bar.start(pkgs.length, 0, { pkg: "" });
    const concurrency = 32;
    let i = 0;
    // Step 1: Resolve all tarball URLs in parallel
    const pkgsWithTarballs = await Promise.all(pkgs.map(async ([name, info]) => {
        if (info.version &&
            (info.version.startsWith("file:") || info.version.startsWith("link:"))) {
            return {
                name,
                info,
                tarballMeta: {
                    tarballUrl: null,
                    shasum: null,
                    integrity: null,
                    signature: null,
                },
            };
        }
        // Handle GitHub and tarball URLs
        if (isTarballUrl(info.version)) {
            return { name, info, tarballMeta: { tarballUrl: info.version } };
        }
        const gh = await parseGithubSpec(info.version);
        if (gh) {
            return { name, info, tarballMeta: gh };
        }
        // Check if this is an npm alias
        let packageNameForTarball = name;
        if (info._alias && info._realPackage) {
            packageNameForTarball = info._realPackage;
        }
        const tarballMeta = await getTarballUrl(packageNameForTarball, info.version);
        return { name, info, tarballMeta };
    }));
    async function worker({ name, info, tarballMeta }) {
        bar.update(i, { pkg: chalk.yellow(name) });
        // Handle file: and link: dependencies
        if (!tarballMeta.tarballUrl) {
            await handleLocalDep(name, info.version, nodeModulesDir);
            i++;
            bar.update(i, { pkg: chalk.yellow(name) });
            return;
        }
        // Only handle GitHub/tarball install if info.version is a GitHub/tarball spec.
        //
        // The decision must be driven by the *declared dependency spec*
        // (`info.version`), NOT by the shape of the resolved tarball URL. Every
        // normal npm package also resolves to a `.tgz` URL, so keying off
        // `tarballMeta.tarballUrl` misclassified every registry package as a
        // "GitHub/tarball" install and then failed validation with
        // "Invalid GitHub/tarball spec: 1.3.0".
        //
        // `gh` is only populated for real GitHub specs (parseGithubSpec set
        // user/name/refCandidates). Deriving it from `tarballMeta` avoided a
        // second GitHub API request per spec (rate-limit budget) — we keep that
        // property by reusing the already-parsed metadata instead of re-parsing.
        const gh = (tarballMeta && tarballMeta.user && tarballMeta.name)
            ? tarballMeta
            : null;
        const isGithubSpec = !!gh;
        const isRawTarballSpec = isTarballUrl(info.version);
        if (isGithubSpec || isRawTarballSpec) {
            // Validate cheaply using the already-parsed `gh` (no extra GitHub API
            // call). The outer condition already established the spec is valid via
            // `tarballMeta`, but this preserves the original error message for any
            // unforeseen edge cases.
            if (!(await validateGithubOrTarballSpec(info.version, gh))) {
                console.error(chalk.red(`Invalid GitHub/tarball spec: '${info.version}'.\nExamples: user/repo, user/repo#branch, github:user/repo#sha, https://example.com/pkg.tgz`));
                throw new Error(`Invalid GitHub/tarball spec: ${info.version}`);
            }
            const safeName = sanitizePackageDirName(name);
            const dest = path.join(nodeModulesDir, safeName);
            await safeRemove(dest);
            await fs.mkdir(dest, { recursive: true });
            await fs.mkdir(TARBALL_CACHE_DIR, { recursive: true });
            // Auth context (shared across all candidate attempts and the direct
            // tarball path — branch choice doesn't affect auth headers).
            // GitHub specs are fetched over HTTPS first so public repositories do
            // not require an SSH key. SSH is only used as a fallback for private
            // repositories where HTTPS returns 401/404.
            let headers = {};
            if (tarballMeta.tarballUrl.includes('codeload.github.com')) {
                const token = process.env.GITHUB_TOKEN;
                if (token) {
                    headers = { Authorization: `token ${token}` };
                }
            }
            const sshAvailable = await hasSSHKeys();
            const crypto = require("crypto");
            // We only enter the multi-branch fallback loop when this is a real
            // GitHub spec (parseGithubSpec populated refCandidates + user/name).
            // For raw tarball URLs (info.version = https://.../*.tgz) the
            // tarballUrl IS the source of truth and refCandidates/user/name are
            // absent — we must NOT overwrite it with a candidate-built URL.
            const isGithubRefSpec = !!tarballMeta.user &&
                !!tarballMeta.name &&
                Array.isArray(tarballMeta.refCandidates) &&
                tarballMeta.refCandidates.length > 0;
            let tarballPath = null;
            let usedCache = false;
            // Helper: drop a partial / zero-byte cache file left behind by an
            // earlier failed download so the next attempt doesn't treat it as a
            // valid cache hit.
            const dropStalePartial = async (p) => {
                try {
                    const st = await fs.stat(p);
                    if (st.size === 0)
                        await fs.unlink(p);
                }
                catch { }
            };
            if (isGithubRefSpec) {
                // GitHub spec — try each candidate branch in priority order and stop
                // at the first one that succeeds. HTTP 404 (and SSH clone failures,
                // see below) are treated as "branch missing" and trigger the next
                // candidate (issue #11: many repos like apache-superset/superset-
                // frontend still default to 'master').
                const candidates = tarballMeta.refCandidates;
                const explicitPinned = !!tarballMeta.explicitPinned;
                let downloaded = false;
                let lastErr = null;
                for (const candidateRef of candidates) {
                    const candidateTarballUrl = `https://codeload.github.com/${tarballMeta.user}/${tarballMeta.name}/tar.gz/${candidateRef}`;
                    const candidateUrlHash = crypto.createHash("sha1").update(candidateTarballUrl).digest("hex");
                    const candidateTarballPath = await prepareTarballCachePath(name, candidateUrlHash);
                    // Cache check: only treat non-empty files as hits; drop stale
                    // partial files from a prior failed download before proceeding.
                    await dropStalePartial(candidateTarballPath);
                    if (await fs.stat(candidateTarballPath).then(() => true, () => false)) {
                        tarballPath = candidateTarballPath;
                        tarballMeta.ref = candidateRef;
                        tarballMeta.tarballUrl = candidateTarballUrl;
                        usedCache = true;
                        downloaded = true;
                        break;
                    }
                    try {
                        // HTTPS first: works for public repos without SSH keys.
                        await downloadWithRetry(candidateTarballUrl, candidateTarballPath, headers, 3);
                        tarballPath = candidateTarballPath;
                        tarballMeta.ref = candidateRef;
                        tarballMeta.tarballUrl = candidateTarballUrl;
                        usedCache = false;
                        downloaded = true;
                        if (!explicitPinned && candidates.length > 1) {
                            console.log(chalk.cyan(`[${name}] Resolved default branch for ${info.version}: ${candidateRef}`));
                        }
                        break;
                    }
                    catch (httpsErr) {
                        lastErr = httpsErr;
                        await fs.unlink(candidateTarballPath).catch(() => { });
                        // Fall back to SSH only when HTTPS fails and an SSH key exists.
                        if (sshAvailable && tarballMeta.sshUrl) {
                            try {
                                await downloadWithSSH(tarballMeta.sshUrl, candidateRef, candidateTarballPath, isVerbose);
                                tarballPath = candidateTarballPath;
                                tarballMeta.ref = candidateRef;
                                tarballMeta.tarballUrl = candidateTarballUrl;
                                usedCache = false;
                                downloaded = true;
                                if (!explicitPinned && candidates.length > 1) {
                                    console.log(chalk.cyan(`[${name}] Resolved default branch for ${info.version}: ${candidateRef}`));
                                }
                                break;
                            }
                            catch (sshErr) {
                                lastErr = sshErr;
                                await fs.unlink(candidateTarballPath).catch(() => { });
                                if (candidates.length > 1) {
                                    console.warn(chalk.yellow(`[${name}] HTTPS and SSH attempts for ref '${candidateRef}' failed, trying next candidate.`));
                                    continue;
                                }
                                throw new Error(`GitHub install failed for ${name}: HTTPS download failed (${httpsErr.message}); SSH fallback failed (${sshErr.message}). ` +
                                    `For a private repository, configure GITHUB_TOKEN or an SSH key.`);
                            }
                        }
                        const is404 = httpsErr.response && httpsErr.response.status === 404;
                        if (is404 && candidates.length > 1) {
                            console.warn(chalk.yellow(`[${name}] Ref '${candidateRef}' not found, trying next candidate.`));
                            continue;
                        }
                        if (tarballMeta.tarballUrl.includes('codeload.github.com')) {
                            if (!process.env.GITHUB_TOKEN) {
                                console.error(chalk.red(`Failed to download from GitHub. For private repos, either:`));
                                console.error(chalk.red(`  1. Set GITHUB_TOKEN env var with a personal access token, or`));
                                console.error(chalk.red(`  2. Add your SSH key with 'ssh-add' for SSH authentication`));
                            }
                        }
                        if (httpsErr.response && (httpsErr.response.status === 403 || httpsErr.response.status === 404)) {
                            console.error(chalk.red(`HTTP ${httpsErr.response.status} for ${candidateTarballUrl}. Check repo access or token.`));
                        }
                        throw httpsErr;
                    }
                }
                if (!downloaded) {
                    throw lastErr || new Error(`Could not resolve a valid branch for ${info.version}`);
                }
            }
            else {
                // Raw tarball URL (or other non-GitHub-spec path). Single direct
                // download — preserves today's behaviour for `blaze install https://.../*.tgz`.
                const directUrl = tarballMeta.tarballUrl;
                const directHash = crypto.createHash("sha1").update(directUrl).digest("hex");
                const directTarballPath = await prepareTarballCachePath(name, directHash);
                await dropStalePartial(directTarballPath);
                if (await fs.stat(directTarballPath).then(() => true, () => false)) {
                    tarballPath = directTarballPath;
                    usedCache = true;
                }
                else {
                    try {
                        try {
                            await downloadWithRetry(directUrl, directTarballPath, headers, 3);
                        }
                        catch (httpsErr) {
                            if (sshAvailable && tarballMeta.sshUrl) {
                                await downloadWithSSH(tarballMeta.sshUrl, tarballMeta.ref, directTarballPath, isVerbose);
                            }
                            else {
                                throw httpsErr;
                            }
                        }
                        tarballPath = directTarballPath;
                        usedCache = false;
                    }
                    catch (err) {
                        await fs.unlink(directTarballPath).catch(() => { });
                        if (directUrl.includes('codeload.github.com')) {
                            if (!process.env.GITHUB_TOKEN) {
                                console.error(chalk.red(`Failed to download from GitHub. For private repos, either:`));
                                console.error(chalk.red(`  1. Set GITHUB_TOKEN env var with a personal access token, or`));
                                console.error(chalk.red(`  2. Add your SSH key with 'ssh-add' for SSH authentication`));
                            }
                        }
                        if (err.response && (err.response.status === 403 || err.response.status === 404)) {
                            console.error(chalk.red(`HTTP ${err.response.status} for ${directUrl}. Check repo access or token.`));
                        }
                        throw err;
                    }
                }
            }
            // Extract. Drop the on-disk tarball on extract failure so the next
            // run doesn't treat a corrupted/half-extracted package as a cache hit
            // and silently ship a broken node_modules entry.
            const tar = require("tar");
            try {
                await tar.x({ file: tarballPath, C: dest, strip: 1 });
            }
            catch (err) {
                await fs.unlink(tarballPath).catch(() => { });
                console.error(chalk.red(`Failed to extract tarball: ${tarballPath}\n${err.message}`));
                throw err;
            }
            if (isVerbose) {
                console.log(chalk.cyan(`Installed ${name} from ${tarballMeta.tarballUrl}${usedCache ? " (from cache)" : ""}`));
            }
            i++;
            bar.update(i, { pkg: chalk.yellow(name) });
            return;
        }
        const storePath = await ensureInStore(name, info.version, tarballMeta);
        const linkPath = path.join(nodeModulesDir, name);
        // Check if already installed and up-to-date
        const installedPkgJson = path.join(linkPath, "package.json");
        let skip = false;
        try {
            const data = await fs.readFile(installedPkgJson, "utf-8");
            const pkg = JSON.parse(data);
            if (pkg.version === info.version) {
                skip = true;
            }
        }
        catch { }
        if (skip) {
            // Already installed and up-to-date
            i++;
            bar.update(i, { pkg: chalk.yellow(name) });
            return;
        }
        await safeRemove(linkPath);
        const t0 = process.hrtime.bigint();
        if (options.useSymlinks) {
            try {
                await fs.symlink(storePath, linkPath, "dir");
            }
            catch (err) {
                console.warn(chalk.yellow(`⚠ Symlink failed for ${name}@${info.version} (${err.code || err.message}). Falling back to copy. This will be much slower!`));
                await fs.cp(storePath, linkPath, { recursive: true });
            }
        }
        else {
            await fs.cp(storePath, linkPath, { recursive: true });
        }
        const t1 = process.hrtime.bigint();
        if (isVerbose) {
            const linkTime = Number(t1 - t0) / 1000000; // Convert to milliseconds
            console.log(chalk.gray(`[TIMING] link/copy ${name}@${info.version}: ${linkTime.toFixed(2)}ms`));
        }
        // Run lifecycle scripts
        const t2 = process.hrtime.bigint();
        await runLifecycleScript(linkPath, "preinstall", name);
        await runLifecycleScript(linkPath, "install", name);
        await runLifecycleScript(linkPath, "postinstall", name);
        const t3 = process.hrtime.bigint();
        if (isVerbose) {
            const lifecycleTime = Number(t3 - t2) / 1000000; // Convert to milliseconds
            console.log(chalk.gray(`[TIMING] lifecycle ${name}@${info.version}: ${lifecycleTime.toFixed(2)}ms`));
        }
        i++;
        bar.update(i, { pkg: chalk.yellow(name) });
    }
    // Run workers in parallel with concurrency limit
    let idx = 0;
    async function runBatch() {
        const batch = [];
        for (let c = 0; c < concurrency && idx < pkgsWithTarballs.length; c++, idx++) {
            batch.push(worker(pkgsWithTarballs[idx]));
        }
        await Promise.all(batch);
        if (idx < pkgsWithTarballs.length) {
            await runBatch();
        }
    }
    try {
        await runBatch();
    }
    catch (err) {
        bar && bar.stop();
        console.log(boxen(chalk.red.bold('❌ Install failed!') + '\n' + chalk.gray(err.message), {
            padding: 1,
            margin: 1,
            borderStyle: 'round',
            borderColor: 'red',
            backgroundColor: 'black',
            align: 'center',
        }));
        process.exit(1);
    }
    bar.stop();
    // Create `node_modules/.bin` shims for every package that declares a `bin`
    // field. Without these, `npm run <script>` and `npx <tool>` cannot find
    // executables in a blaze-installed tree.
    try {
        const { created } = await createBinShims(nodeModulesDir, {
            verbose: isVerbose,
        });
        if (created.length > 0 && isVerbose) {
            console.log(chalk.gray(`[TIMING] created ${created.length} .bin shims`));
        }
    }
    catch (err) {
        console.warn(chalk.yellow(`⚠ Failed to create .bin shims: ${err.message}. Executables in node_modules may not be on PATH.`));
    }
    console.log(boxen(chalk.bold.green('✔ All packages installed!'), {
        padding: 1,
        margin: 1,
        borderStyle: 'round',
        borderColor: 'green',
        backgroundColor: 'black',
        align: 'center',
    }));
}
function buildCodeloadUrl(user, repo, ref) {
    return `https://codeload.github.com/${user}/${repo}/tar.gz/${ref}`;
}
async function downloadGithubTarball({ url, tarballPath, headers = {}, sshUrl, ref, hasSSH = false, httpsDownload, sshDownload, } = {}) {
    // HTTPS is always attempted first so public repositories do not require
    // an SSH key. SSH is only used as a fallback when HTTPS fails.
    const doHttps = httpsDownload || ((u, p, h) => downloadWithRetry(u, p, h, 3));
    try {
        await doHttps(url, tarballPath, headers);
        return { transport: "https", ref, url };
    }
    catch (httpsErr) {
        if (hasSSH && sshUrl) {
            const doSsh = sshDownload || ((s, r, p) => downloadWithSSH(s, r, p, false));
            await doSsh(sshUrl, ref, tarballPath);
            return { transport: "ssh", ref, url };
        }
        throw httpsErr;
    }
}
module.exports = {
    installTree,
    runLifecycleScript,
    parseGithubSpec,
    sanitizePackageDirName,
    buildCodeloadUrl,
    downloadGithubTarball,
};
