"use strict";
/**
 * Import-specifier extraction for `blaze watch` (v2).
 *
 * The v1 watcher used two regexes that excluded `/`, so scoped packages
 * (`@scope/pkg`), subpath imports (`lodash/fp`), side-effect imports
 * (`import 'pkg'`), dynamic `import()` and `export ... from` were all
 * invisible to it. This module extracts every static specifier form and
 * maps a specifier back to the package that provides it.
 */
const { builtinModules } = require("module");
// builtinModules contains both "fs" and "node:fs" (and subpaths such as
// "fs/promises" on newer Node). Normalise to bare names without the
// "node:" prefix so lookups work either way.
const CORE_MODULES = new Set();
for (const name of builtinModules) {
    CORE_MODULES.add(name);
    CORE_MODULES.add(name.replace(/^node:/, ""));
}
/**
 * Remove // and block comments while preserving string/template literals,
 * so a commented-out import does not trigger an install. Strings are kept
 * verbatim because the specifiers we want live inside them.
 */
function stripComments(code) {
    let out = "";
    let i = 0;
    const n = code.length;
    while (i < n) {
        const ch = code[i];
        const next = code[i + 1];
        if (ch === "/" && next === "/") {
            // Line comment: skip to (but keep) the newline.
            while (i < n && code[i] !== "\n")
                i++;
            continue;
        }
        if (ch === "/" && next === "*") {
            i += 2;
            while (i < n && !(code[i] === "*" && code[i + 1] === "/")) {
                if (code[i] === "\n")
                    out += "\n";
                i++;
            }
            i += 2;
            out += " ";
            continue;
        }
        if (ch === "'" || ch === '"' || ch === "`") {
            const quote = ch;
            out += ch;
            i++;
            while (i < n) {
                const c = code[i];
                out += c;
                i++;
                if (c === "\\") {
                    if (i < n) {
                        out += code[i];
                        i++;
                    }
                    continue;
                }
                if (c === quote)
                    break;
                // Unterminated single/double-quoted string (invalid JS, or an
                // apostrophe in JSX text): stop at the newline rather than
                // swallowing the rest of the file.
                if (c === "\n" && quote !== "`")
                    break;
            }
            continue;
        }
        out += ch;
        i++;
    }
    return out;
}
// A quoted specifier: 'x', "x", or `x` without ${} interpolation.
const SPEC = String.raw `(?:'([^'\n]+)'|"([^"\n]+)"|\`([^\`$]+)\`)`;
const PATTERNS = [
    // require('x') / require("x") / require(`x`)
    new RegExp(String.raw `\brequire\s*\(\s*${SPEC}\s*\)`, "g"),
    // import('x') — dynamic import. The negative lookahead keeps
    // `import.meta` and member calls like `foo.import('x')` out; the
    // lookbehind rejects `obj.import(...)`.
    new RegExp(String.raw `(?<![\w$.])import\s*\(\s*${SPEC}\s*\)`, "g"),
    // import ... from 'x'  (including `import type ... from`, multiline
    // named imports). [^'";] keeps the match from running past the
    // statement into a following string.
    new RegExp(String.raw `\bimport\s+(?:type\s+)?[^'";]*?\bfrom\s*${SPEC}`, "g"),
    // export ... from 'x'  /  export * as ns from 'x'
    new RegExp(String.raw `\bexport\s+(?:type\s+)?(?:\*|\{[^}]*\})(?:\s+as\s+[\w$]+)?\s*from\s*${SPEC}`, "g"),
    // import 'x' — side-effect import. Must not be `import(` (dynamic,
    // handled above) or `import.meta`.
    new RegExp(String.raw `\bimport\s+${SPEC}`, "g"),
];
/**
 * Extract every module specifier referenced by a source file.
 *
 * @param {string} code source text
 * @returns {string[]} unique specifiers, in first-seen order
 */
function extractImports(code) {
    if (typeof code !== "string" || code.length === 0)
        return [];
    const cleaned = stripComments(code);
    const found = [];
    const seen = new Set();
    // Collect matches with their offsets so the result is in source order
    // even though each pattern scans the whole file separately.
    const hits = [];
    for (const pattern of PATTERNS) {
        pattern.lastIndex = 0;
        let m;
        while ((m = pattern.exec(cleaned)) !== null) {
            const spec = m[1] || m[2] || m[3];
            if (spec)
                hits.push({ index: m.index, spec });
        }
    }
    hits.sort((a, b) => a.index - b.index);
    for (const { spec } of hits) {
        if (!seen.has(spec)) {
            seen.add(spec);
            found.push(spec);
        }
    }
    return found;
}
/**
 * Map a module specifier to the npm package that provides it.
 *
 * Returns null for anything that is not an installable package:
 * relative/absolute paths, `#imports` aliases, URLs, and Node core
 * modules (with or without the `node:` prefix, including subpaths
 * such as `fs/promises`).
 *
 * @param {string} spec e.g. "@scope/pkg/sub", "lodash/fp", "./local"
 * @returns {string|null} package root name, e.g. "@scope/pkg", "lodash"
 */
function packageNameFromSpecifier(spec) {
    if (typeof spec !== "string")
        return null;
    const s = spec.trim();
    if (!s)
        return null;
    if (s.startsWith(".") || // ./ ../
        s.startsWith("/") || // absolute path
        s.startsWith("#") || // package.json "imports" alias
        s.startsWith("~") || // bundler alias
        /^[a-z][a-z0-9+.-]*:/i.test(s) // node:, file:, https:, data:, ...
    ) {
        return null;
    }
    const parts = s.split("/");
    let name;
    if (s.startsWith("@")) {
        // Scoped package: @scope/name[/subpath...]
        if (parts.length < 2 || !parts[0].slice(1) || !parts[1])
            return null;
        name = `${parts[0]}/${parts[1]}`;
    }
    else {
        name = parts[0];
    }
    if (!name)
        return null;
    // Core modules, including subpaths (fs/promises, stream/web, ...).
    if (CORE_MODULES.has(s) || CORE_MODULES.has(name))
        return null;
    return name;
}
module.exports = { extractImports, packageNameFromSpecifier };
