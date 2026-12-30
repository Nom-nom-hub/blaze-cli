"use strict";
/**
 * npm-compatible `overrides` (package.json).
 *
 * Supported forms:
 *   "overrides": {
 *     "shared": "1.5.0",                    // pin everywhere (transitive)
 *     "@scope/pkg": "^2.0.0",               // scoped name
 *     "parent>child": "1.0.0",              // only under parent
 *     "parent>@scope/child": "1.0.0",
 *     "parent@^1.0.0>child": "1.0.0",       // parent range qualifier
 *     "child@^2.0.0": "1.5.0",              // only when requested range matches
 *     "parent": { ".": "1.0.0", "child": "2.0.0" },  // nested form
 *     "shared": "$shared"                   // reference a direct dep spec
 *   }
 *
 * Like npm, an override may not contradict a direct dependency: pinning
 * a package you directly depend on to a different spec is an error
 * (change the dependency, or use "$name" to reuse its spec). Overrides
 * apply to transitive dependencies.
 *
 * Matching: the longest matching parent path wins; ties break toward
 * range-qualified keys, then toward the later rule in the file.
 */
const semver = require("semver");
/** Parse one path segment: name, @scope/name, optionally @range. */
function parseSegment(segment) {
    const s = String(segment).trim();
    if (!s)
        throw new Error("Invalid overrides key: empty segment");
    if (s.startsWith("@")) {
        const slash = s.indexOf("/");
        if (slash === -1)
            throw new Error(`Invalid overrides key segment: "${s}"`);
        const at = s.indexOf("@", slash);
        if (at === -1)
            return { name: s };
        return { name: s.slice(0, at), range: s.slice(at + 1) };
    }
    const at = s.indexOf("@");
    if (at === -1)
        return { name: s };
    if (at === 0)
        throw new Error(`Invalid overrides key segment: "${s}"`);
    return { name: s.slice(0, at), range: s.slice(at + 1) };
}
function parseKey(key) {
    return String(key).split(">").map(parseSegment);
}
/**
 * Flatten an overrides object into rules:
 * [{ path: [{name, range?}...], spec, order }]
 * Nested objects extend the path; "." refers to the parent itself.
 * "$name" specs resolve against the root manifest's direct deps.
 */
function compileOverrides(overrides, rootPkg = {}) {
    const rules = [];
    if (!overrides)
        return rules;
    if (typeof overrides !== "object" || Array.isArray(overrides)) {
        throw new Error("package.json \"overrides\" must be an object");
    }
    const direct = {
        ...(rootPkg.dependencies || {}),
        ...(rootPkg.devDependencies || {}),
        ...(rootPkg.optionalDependencies || {}),
    };
    let order = 0;
    const walk = (obj, prefix) => {
        for (const [key, value] of Object.entries(obj)) {
            if (key === ".") {
                if (typeof value !== "string") {
                    throw new Error("overrides \".\" value must be a version spec string");
                }
                rules.push({ path: prefix, spec: resolveRef(value), order: order++ });
                continue;
            }
            const path = [...prefix, ...parseKey(key)];
            if (typeof value === "string") {
                rules.push({ path, spec: resolveRef(value), order: order++ });
            }
            else if (value && typeof value === "object" && !Array.isArray(value)) {
                walk(value, path);
            }
            else {
                throw new Error(`Invalid overrides value for "${key}": expected a spec string or nested object`);
            }
        }
    };
    const resolveRef = (spec) => {
        if (typeof spec === "string" && spec.startsWith("$")) {
            const name = spec.slice(1);
            if (!(name in direct)) {
                throw new Error(`overrides reference "$${name}" but "${name}" is not a direct dependency`);
            }
            return direct[name];
        }
        return spec;
    };
    walk(overrides, []);
    for (const rule of rules) {
        if (rule.path.length === 0) {
            throw new Error("Invalid overrides: \".\" at the top level has no package");
        }
    }
    return rules;
}
function segmentMatchesName(segment, name, versionOrRange, isRange) {
    if (segment.name !== name)
        return false;
    if (!segment.range)
        return true;
    if (!versionOrRange)
        return false;
    if (isRange) {
        // Requested-range qualifier: match when ranges intersect, or equal.
        if (segment.range === versionOrRange)
            return true;
        return (semver.validRange(segment.range) &&
            semver.validRange(versionOrRange) &&
            semver.intersects(segment.range, versionOrRange));
    }
    return (semver.valid(versionOrRange) &&
        semver.validRange(segment.range) &&
        semver.satisfies(versionOrRange, segment.range));
}
/**
 * Find the override spec for a dependency request.
 * @param {Array} rules compiled rules
 * @param {string} name requested package name
 * @param {string} requestedSpec spec the dependent asked for
 * @param {Array<{name:string, version?:string}>} ancestors chain from
 *   root's direct dependency down to the immediate parent (empty for
 *   direct dependencies).
 * @returns {string|null} override spec, or null
 */
function overrideFor(rules, name, requestedSpec, ancestors = []) {
    let best = null;
    for (const rule of rules || []) {
        const path = rule.path;
        const last = path[path.length - 1];
        if (!segmentMatchesName(last, name, requestedSpec, true))
            continue;
        const parents = path.slice(0, -1);
        if (parents.length > ancestors.length)
            continue;
        // Parent segments must match the suffix of the ancestor chain.
        const offset = ancestors.length - parents.length;
        let ok = true;
        for (let i = 0; i < parents.length; i++) {
            const anc = ancestors[offset + i];
            if (!segmentMatchesName(parents[i], anc.name, anc.version, false)) {
                ok = false;
                break;
            }
        }
        if (!ok)
            continue;
        const score = path.length * 100 +
            (last.range ? 10 : 0) +
            parents.filter((p) => p.range).length * 5;
        if (!best ||
            score > best.score ||
            (score === best.score && rule.order > best.rule.order)) {
            best = { rule, score };
        }
    }
    return best ? best.rule.spec : null;
}
/**
 * npm rule: a top-level override for a direct dependency must carry the
 * exact same spec as the dependency itself ("$name" satisfies this by
 * construction). Returns an error message, or null when fine.
 */
function directOverrideConflict(rules, rootPkg = {}) {
    const direct = {
        ...(rootPkg.dependencies || {}),
        ...(rootPkg.devDependencies || {}),
    };
    for (const rule of rules || []) {
        if (rule.path.length !== 1)
            continue;
        const { name, range } = rule.path[0];
        if (range)
            continue;
        if (name in direct && direct[name] !== rule.spec) {
            return (`overrides pin "${name}" to "${rule.spec}" but it is a direct ` +
                `dependency at "${direct[name]}". Change the dependency itself, ` +
                `or use "$${name}" to reuse its spec for transitive copies.`);
        }
    }
    return null;
}
module.exports = {
    compileOverrides,
    overrideFor,
    directOverrideConflict,
    parseSegment,
};
