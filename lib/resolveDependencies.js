"use strict";
/**
 * Dependency resolver (v2): npm-style hoisting with nested placement on
 * version conflicts. A conflicting version is NEVER silently substituted:
 * it is nested under the dependent that needs it.
 *
 * Placement (breadth-first, so direct dependencies claim root slots before
 * transitive ones): for a dependency requested by the package at
 * `parentPath`, visible slots are node_modules/<name> at the root and
 * inside every ancestor package. Node loads the *nearest* occupied slot:
 *   - nearest occupied satisfies the spec  -> reuse it;
 *   - nearest occupied conflicts           -> higher slots are shadowed,
 *     place in the highest free slot deeper than the conflict;
 *   - nothing occupied                     -> hoist to the root slot.
 *
 * npm: aliases are placed at node_modules/<alias> with entry.name set to
 * the real package name (as in package-lock.json). file:/link:/workspace:/
 * github:/tarball/git specs pass through with resolved === spec.
 *
 * Returns { packages, peerWarnings, optionalWarnings }; packages is keyed
 * by install path ("" = root, "node_modules/foo",
 * "node_modules/foo/node_modules/bar"), keys sorted deterministically.
 */
const fs = require("fs");
const path = require("path");
const semver = require("semver");
const { fetchPackageMeta } = require("./registry");
const { loadNpmrc } = require("./npmrc");
const { parseNpmAlias, platformMatches, sortObject } = require("./utils");
const { createLimiter, resolveConcurrency } = require("./network");
const { compileOverrides, overrideFor, directOverrideConflict } = require("./overrides");
function isGithubOrTarballSpec(spec) {
    if (typeof spec !== "string")
        return false;
    if (/^https?:\/\/.+\.(tgz|tar\.gz)$/.test(spec))
        return true;
    if (/^github:[^/]+\/[^#]+(#.+)?$/.test(spec))
        return true;
    // `user/repo` is a GitHub spec, but `@scope/name` has the same shape;
    // the leading `@` marks it as a registry package.
    if (/^@[^/]+\/[^#]+(#.+)?$/.test(spec))
        return false;
    return /^[^/]+\/[^#]+(#.+)?$/.test(spec);
}
function isPassthroughSpec(spec) {
    if (typeof spec !== "string")
        return false;
    return (spec.startsWith("file:") ||
        spec.startsWith("link:") ||
        spec.startsWith("workspace:") ||
        spec.startsWith("git+") ||
        spec.startsWith("git://") ||
        spec.startsWith("git@") ||
        isGithubOrTarballSpec(spec));
}
/** Ancestor containers for a package path, root ("") first. */
function containersFor(parentPath) {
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
    return containers;
}
/** Visible install slots for `name` requested from `parentPath`, root first. */
function slotsFor(parentPath, name) {
    return containersFor(parentPath).map((c) => c ? `${c}/node_modules/${name}` : `node_modules/${name}`);
}
function depthOf(p) {
    return (p.match(/node_modules\//g) || []).length;
}
function normalizeLicense(license) {
    if (!license)
        return undefined;
    if (typeof license === "string")
        return license;
    if (typeof license === "object" && license.type)
        return license.type;
    return undefined;
}
/**
 * @param {Object<string,string>} deps root dependencies {name: range}
 * @param {object} [options] {devDeps, omitDev, offline, cwd, config,
 *   autoInstallPeers, rootName, rootVersion, concurrency, timeout}
 *   concurrency bounds parallel metadata fetches (default:
 *   BLAZE_CONCURRENCY, then 16); placement itself stays sequential.
 * @returns {Promise<{packages: object, peerWarnings: string[],
 *   optionalWarnings: string[]}>}
 */
async function resolveDependencies(deps = {}, options = {}) {
    const cwd = options.cwd || process.cwd();
    const config = options.config || loadNpmrc(cwd);
    const offline = !!options.offline;
    const devDeps = options.devDeps || {};
    const fetchMeta = options._fetchPackageMeta ||
        ((name) => fetchPackageMeta(name, { offline, cwd, config, timeout: options.timeout }));
    // Bound parallel metadata fetches: enqueue() prefetches eagerly, and
    // a wide tree would otherwise open a socket per package at once.
    const limitFetch = createLimiter(resolveConcurrency(options));
    let rootName = options.rootName;
    let rootVersion = options.rootVersion;
    if (rootName === undefined || rootVersion === undefined) {
        try {
            const pkg = JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8"));
            if (rootName === undefined)
                rootName = pkg.name || "";
            if (rootVersion === undefined)
                rootVersion = pkg.version || "";
        }
        catch {
            if (rootName === undefined)
                rootName = "";
            if (rootVersion === undefined)
                rootVersion = "";
        }
    }
    // npm-compatible overrides: explicit option wins, else package.json.
    let overridesObj = options.overrides;
    let rootPkgForOverrides = options.rootPkg || null;
    if (overridesObj === undefined || !rootPkgForOverrides) {
        try {
            const pkg = JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8"));
            if (overridesObj === undefined)
                overridesObj = pkg.overrides;
            if (!rootPkgForOverrides)
                rootPkgForOverrides = pkg;
        }
        catch { /* no manifest: no overrides */ }
    }
    if (!rootPkgForOverrides) {
        rootPkgForOverrides = { dependencies: deps || {}, devDependencies: devDeps };
    }
    const overrideRules = compileOverrides(overridesObj, rootPkgForOverrides);
    const conflict = directOverrideConflict(overrideRules, rootPkgForOverrides);
    if (conflict)
        throw new Error(conflict);
    const placed = new Map(); // path -> entry
    const edges = []; // {from, to, optional, kind: 'prod'|'dev'|'dep'}
    const edgeKeys = new Set();
    const optionalWarnings = [];
    const failedRoots = new Map(); // path -> Error (subtree to prune)
    const metaPromises = new Map();
    function prefetch(name) {
        if (!metaPromises.has(name)) {
            const p = limitFetch(() => fetchMeta(name));
            p.catch(() => { }); // re-handled when awaited
            metaPromises.set(name, p);
        }
        return metaPromises.get(name);
    }
    function recordEdge(from, to, optional, kind) {
        const key = `${from}\n${to}\n${optional ? 1 : 0}\n${kind}`;
        if (edgeKeys.has(key))
            return;
        edgeKeys.add(key);
        edges.push({ from, to, optional: !!optional, kind });
    }
    function warnOptional(msg) {
        if (!optionalWarnings.includes(msg))
            optionalWarnings.push(msg);
    }
    const queue = [];
    let queueIdx = 0;
    function enqueue(task) {
        task.ancestors = task.ancestors || [];
        // Overrides rewrite transitive requests before anything is fetched.
        if (overrideRules.length && task.ancestors.length > 0) {
            const overridden = overrideFor(overrideRules, task.name, task.spec, task.ancestors);
            if (overridden !== null && overridden !== task.spec) {
                task.originalSpec = task.spec;
                task.spec = overridden;
            }
        }
        // Prefetch metadata in parallel; placement stays sequential.
        const alias = parseNpmAlias(task.spec);
        if (alias)
            prefetch(alias.realPkg);
        else if (!isPassthroughSpec(task.spec))
            prefetch(task.name);
        queue.push(task);
    }
    for (const name of Object.keys(deps || {}).sort()) {
        enqueue({ parentPath: "", edgeFrom: "", name, spec: deps[name],
            optional: false, kind: "prod", failureMode: "throw" });
    }
    if (!options.omitDev) {
        for (const name of Object.keys(devDeps).sort()) {
            if (deps && Object.prototype.hasOwnProperty.call(deps, name))
                continue;
            enqueue({ parentPath: "", edgeFrom: "", name, spec: devDeps[name],
                optional: false, kind: "dev", failureMode: "throw" });
        }
    }
    function decidePlacement(parentPath, name, matches) {
        const slots = slotsFor(parentPath, name);
        let nearestOccupiedIdx = -1;
        for (let i = 0; i < slots.length; i++) {
            if (placed.has(slots[i]))
                nearestOccupiedIdx = i;
        }
        if (nearestOccupiedIdx === -1)
            return { slot: slots[0] };
        const nearest = slots[nearestOccupiedIdx];
        if (matches(placed.get(nearest)))
            return { reuse: nearest };
        for (let i = nearestOccupiedIdx + 1; i < slots.length; i++) {
            if (!placed.has(slots[i]))
                return { slot: slots[i] };
        }
        return { conflict: nearest };
    }
    function entrySatisfiesSpec(entry, spec) {
        const alias = parseNpmAlias(spec);
        if (alias) {
            return (entry.name === alias.realPkg &&
                semver.validRange(alias.realRange) &&
                semver.satisfies(entry.version, alias.realRange));
        }
        if (isPassthroughSpec(spec))
            return entry.resolved === spec;
        if (!semver.validRange(spec))
            return false; // dist-tag: unknown, be safe
        return semver.satisfies(entry.version, spec);
    }
    /**
     * Choose a free slot for a resolved entry. On conflict, hoisting into
     * an intermediate ancestor's node_modules can shadow that ancestor's
     * own dependency on the same name (e.g. placing ms@2.0.0 in
     * send/node_modules breaks send's ms@2.1.3). A candidate slot is only
     * safe if every ancestor package that would see it as nearest either
     * doesn't depend on `name` or is satisfied by this entry. The deepest
     * slot (under the dependent itself) is always safe.
     */
    function chooseSlot(parentPath, name, entry, spec) {
        const containers = containersFor(parentPath);
        const slots = slotsFor(parentPath, name);
        let nearestOccupiedIdx = -1;
        for (let i = 0; i < slots.length; i++) {
            if (placed.has(slots[i]))
                nearestOccupiedIdx = i;
        }
        if (nearestOccupiedIdx === -1)
            return { slot: slots[0] };
        const nearest = slots[nearestOccupiedIdx];
        if (entrySatisfiesSpec(placed.get(nearest), spec)) {
            return { reuse: nearest };
        }
        for (let i = nearestOccupiedIdx + 1; i < slots.length; i++) {
            if (placed.has(slots[i]))
                continue;
            let safe = true;
            for (let j = i; j < containers.length && safe; j++) {
                const container = containers[j];
                let declared;
                if (container === "") {
                    declared =
                        (deps && deps[name]) || (!options.omitDev && devDeps[name]);
                }
                else {
                    const ancestor = placed.get(container);
                    declared =
                        ancestor &&
                            ((ancestor.dependencies && ancestor.dependencies[name]) ||
                                (ancestor.optionalDependencies &&
                                    ancestor.optionalDependencies[name]));
                }
                if (declared && overrideRules.length) {
                    const chain = containers.slice(1, j + 1)
                        .map((c) => placed.get(c))
                        .filter(Boolean)
                        .map((e) => ({ name: e.name, version: e.version }));
                    if (chain.length) {
                        const ov = overrideFor(overrideRules, name, declared, chain);
                        if (ov !== null)
                            declared = ov;
                    }
                }
                if (declared && !entrySatisfiesSpec(entry, declared))
                    safe = false;
            }
            if (safe)
                return { slot: slots[i] };
        }
        return { conflict: nearest };
    }
    async function processTask(task) {
        const { parentPath, name, spec } = task;
        const alias = parseNpmAlias(spec);
        const passthrough = !alias && isPassthroughSpec(spec);
        const realName = alias ? alias.realPkg : name;
        const range = alias ? alias.realRange : spec || "latest";
        const matches = (entry) => {
            if (passthrough)
                return entry.name === name && entry.resolved === spec;
            if (entry.name !== realName)
                return false;
            if (!semver.validRange(range))
                return false; // dist-tag: post-fetch
            return semver.satisfies(entry.version, range);
        };
        let decision = decidePlacement(parentPath, name, matches);
        if (decision.reuse) {
            recordEdge(task.edgeFrom, decision.reuse, task.optional, task.kind);
            return decision.reuse;
        }
        let entry;
        let childDeps = {};
        if (passthrough) {
            entry = { name, version: spec, resolved: spec, dev: false,
                optional: false, dependencies: {}, hasInstallScript: false };
        }
        else {
            const meta = await prefetch(realName);
            let version;
            if (!semver.validRange(range)) {
                version = meta["dist-tags"] && meta["dist-tags"][range];
                if (!version) {
                    throw new Error(`No dist-tag "${range}" found for ${realName}` +
                        (meta["dist-tags"]
                            ? `. Available tags: ${Object.keys(meta["dist-tags"]).join(", ")}`
                            : ""));
                }
            }
            else {
                version = semver.maxSatisfying(Object.keys(meta.versions || {}), range);
                if (!version)
                    throw new Error(`No version found for ${realName}@${range}`);
            }
            const pkg = meta.versions[version];
            if (!pkg)
                throw new Error(`Metadata for ${realName}@${version} is missing`);
            if (!semver.validRange(range)) {
                decision = decidePlacement(parentPath, name, (e) => e.name === realName && e.version === version);
                if (decision.reuse) {
                    recordEdge(task.edgeFrom, decision.reuse, task.optional, task.kind);
                    return decision.reuse;
                }
            }
            if (task.optional && !platformMatches(pkg)) {
                warnOptional(`Optional dependency skipped (platform ${process.platform}/${process.arch}): ${name}@${version}`);
                return null;
            }
            const dist = pkg.dist || {};
            entry = {
                name: realName,
                version,
                resolved: dist.tarball,
                dev: false,
                optional: false,
                dependencies: sortObject(pkg.dependencies || {}),
                hasInstallScript: !!(pkg.hasInstallScript ||
                    (pkg.scripts &&
                        (pkg.scripts.preinstall || pkg.scripts.install || pkg.scripts.postinstall))),
            };
            if (dist.integrity)
                entry.integrity = dist.integrity;
            if (dist.shasum)
                entry.shasum = dist.shasum;
            if (pkg.optionalDependencies && Object.keys(pkg.optionalDependencies).length) {
                entry.optionalDependencies = sortObject(pkg.optionalDependencies);
            }
            if (pkg.peerDependencies && Object.keys(pkg.peerDependencies).length) {
                entry.peerDependencies = sortObject(pkg.peerDependencies);
            }
            if (pkg.peerDependenciesMeta && Object.keys(pkg.peerDependenciesMeta).length) {
                entry.peerDependenciesMeta = pkg.peerDependenciesMeta;
            }
            if (pkg.bin)
                entry.bin = pkg.bin;
            if (pkg.os)
                entry.os = pkg.os;
            if (pkg.cpu)
                entry.cpu = pkg.cpu;
            if (pkg.libc)
                entry.libc = pkg.libc;
            if (pkg.engines)
                entry.engines = pkg.engines;
            const license = normalizeLicense(pkg.license);
            if (license)
                entry.license = license;
            const bundled = new Set([
                ...(pkg.bundledDependencies || []),
                ...(pkg.bundleDependencies || []),
            ]);
            for (const [depName, depSpec] of Object.entries(pkg.dependencies || {})) {
                if (!bundled.has(depName))
                    childDeps[depName] = { spec: depSpec, optional: false };
            }
            // optionalDependencies override a same-named dependency (npm rule).
            for (const [depName, depSpec] of Object.entries(pkg.optionalDependencies || {})) {
                if (!bundled.has(depName))
                    childDeps[depName] = { spec: depSpec, optional: true };
            }
        }
        decision = chooseSlot(parentPath, name, entry, spec);
        if (decision.reuse) {
            recordEdge(task.edgeFrom, decision.reuse, task.optional, task.kind);
            return decision.reuse;
        }
        if (decision.conflict) {
            const existing = placed.get(decision.conflict);
            throw new Error(`Cannot place ${name}@${spec} for ${parentPath || "root"}: ` +
                `${decision.conflict} already holds ${existing.name}@${existing.version}`);
        }
        const slot = decision.slot;
        if (depthOf(slot) > 100) {
            throw new Error(`Dependency nesting too deep at ${slot} (${name}@${spec})`);
        }
        placed.set(slot, entry);
        recordEdge(task.edgeFrom, slot, task.optional, task.kind);
        const childFailureMode = task.failureMode !== "throw" ? task.failureMode
            : task.optional ? "optional" : "throw";
        const childRoot = task.failureMode !== "throw" ? (task.failureRoot || slot)
            : task.optional ? slot : null;
        for (const depName of Object.keys(childDeps).sort()) {
            const child = childDeps[depName];
            enqueue({
                parentPath: slot,
                edgeFrom: slot,
                ancestors: [...(task.ancestors || []), { name: entry.name, version: entry.version }],
                name: depName,
                spec: child.spec,
                optional: child.optional,
                kind: "dep",
                failureMode: child.optional ? "optional" : childFailureMode,
                failureRoot: child.optional ? null : childRoot,
            });
        }
        return slot;
    }
    async function drainQueue(peerWarnings) {
        while (queueIdx < queue.length) {
            const task = queue[queueIdx++];
            try {
                await processTask(task);
            }
            catch (err) {
                if (task.failureMode === "optional") {
                    if (task.failureRoot) {
                        if (!failedRoots.has(task.failureRoot)) {
                            failedRoots.set(task.failureRoot, err);
                        }
                        warnOptional(`Optional dependency failed: ${task.failureRoot} ` +
                            `(sub-dependency ${task.name}@${task.spec}: ${err.message})`);
                    }
                    else {
                        warnOptional(`Optional dependency failed: ${task.name}@${task.spec} (${err.message})`);
                    }
                }
                else if (task.failureMode === "peer") {
                    if (task.failureRoot && !failedRoots.has(task.failureRoot)) {
                        failedRoots.set(task.failureRoot, err);
                    }
                    const msg = `Peer dependency auto-install failed: ${task.name}@${task.spec} (${err.message})`;
                    if (peerWarnings && !peerWarnings.includes(msg))
                        peerWarnings.push(msg);
                }
                else {
                    throw err;
                }
            }
        }
    }
    await drainQueue(null);
    // ---- Peer dependencies, evaluated after placement ----------------------
    const peerWarnings = [];
    const attemptedPeers = new Set();
    for (let round = 0; round < 10; round++) {
        peerWarnings.length = 0;
        let queuedPeer = false;
        for (const pkgPath of [...placed.keys()].sort()) {
            if (failedRoots.has(pkgPath))
                continue;
            const entry = placed.get(pkgPath);
            if (!entry.peerDependencies)
                continue;
            for (const [peerName, peerRange] of Object.entries(entry.peerDependencies)) {
                if (peerName === entry.name)
                    continue;
                const peerOptional = entry.peerDependenciesMeta &&
                    entry.peerDependenciesMeta[peerName] &&
                    entry.peerDependenciesMeta[peerName].optional;
                const slots = slotsFor(pkgPath, peerName);
                let found = null;
                for (let i = slots.length - 1; i >= 0; i--) {
                    if (placed.has(slots[i])) {
                        found = placed.get(slots[i]);
                        break;
                    }
                }
                if (!found && peerName === rootName && rootVersion) {
                    if (semver.validRange(peerRange) && semver.satisfies(rootVersion, peerRange)) {
                        continue;
                    }
                    found = { name: rootName, version: rootVersion };
                }
                if (!found) {
                    if (peerOptional)
                        continue;
                    if (options.autoInstallPeers &&
                        !attemptedPeers.has(peerName) &&
                        !placed.has(`node_modules/${peerName}`)) {
                        attemptedPeers.add(peerName);
                        queuedPeer = true;
                        enqueue({ parentPath: "", edgeFrom: pkgPath,
                            ancestors: containersFor(pkgPath).slice(1)
                                .map((c) => placed.get(c)).filter(Boolean)
                                .map((e) => ({ name: e.name, version: e.version })),
                            name: peerName,
                            spec: peerRange, optional: false, kind: "dep",
                            failureMode: "peer", failureRoot: null });
                    }
                    else if (!queuedPeer || attemptedPeers.has(peerName)) {
                        const msg = `Peer dependency missing: ${entry.name}@${entry.version} ` +
                            `requires ${peerName}@${peerRange}`;
                        if (!peerWarnings.includes(msg))
                            peerWarnings.push(msg);
                    }
                }
                else if (semver.validRange(peerRange) &&
                    semver.valid(found.version) &&
                    !semver.satisfies(found.version, peerRange)) {
                    const msg = `Peer dependency version mismatch: ${entry.name}@${entry.version} ` +
                        `requires ${peerName}@${peerRange}, found ${found.version}`;
                    if (!peerWarnings.includes(msg))
                        peerWarnings.push(msg);
                }
            }
        }
        if (!queuedPeer)
            break;
        await drainQueue(peerWarnings);
    }
    // ---- Reachability: prune failed subtrees, compute dev/optional --------
    const adjacency = new Map();
    for (const e of edges) {
        if (!adjacency.has(e.from))
            adjacency.set(e.from, []);
        adjacency.get(e.from).push(e);
    }
    function reachable(seedEdges, follow) {
        const seen = new Set();
        const stack = [];
        for (const e of seedEdges) {
            if (follow(e) && !seen.has(e.to)) {
                seen.add(e.to);
                stack.push(e.to);
            }
        }
        while (stack.length) {
            const cur = stack.pop();
            for (const e of adjacency.get(cur) || []) {
                if (follow(e) && !seen.has(e.to)) {
                    seen.add(e.to);
                    stack.push(e.to);
                }
            }
        }
        return seen;
    }
    // A failed optional subtree that is also required non-optionally is a
    // real failure, not a skippable one.
    const nonOptionalReachable = reachable(edges.filter((e) => e.from === ""), (e) => !e.optional);
    for (const [root, err] of failedRoots) {
        if (nonOptionalReachable.has(root))
            throw err;
    }
    const alive = reachable(edges.filter((e) => e.from === ""), (e) => !failedRoots.has(e.to));
    for (const p of [...placed.keys()]) {
        if (!alive.has(p))
            placed.delete(p);
    }
    const prodReachable = reachable(edges.filter((e) => e.from === "" && e.kind === "prod"), (e) => alive.has(e.to));
    const devReachable = reachable(edges.filter((e) => e.from === "" && e.kind === "dev"), (e) => alive.has(e.to));
    const nonOptAlive = reachable(edges.filter((e) => e.from === ""), (e) => !e.optional && alive.has(e.to));
    for (const [p, entry] of placed) {
        entry.dev = devReachable.has(p) && !prodReachable.has(p);
        entry.optional = !nonOptAlive.has(p);
    }
    const packages = {
        "": {
            name: rootName,
            version: rootVersion,
            dependencies: sortObject(deps || {}),
            devDependencies: sortObject(devDeps),
            ...(overridesObj ? { overrides: overridesObj } : {}),
        },
    };
    for (const p of [...placed.keys()].sort())
        packages[p] = placed.get(p);
    return { packages, peerWarnings, optionalWarnings };
}
module.exports = { resolveDependencies, isGithubOrTarballSpec, isPassthroughSpec };
