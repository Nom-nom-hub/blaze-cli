#!/usr/bin/env node
"use strict";

/**
 * blaze-install v2 tests.
 *
 * Unit-style and offline wherever possible: the resolver is driven with a
 * mock metadata fetcher (`_fetchPackageMeta`), the lockfile/.npmrc/watch
 * modules are exercised directly, and only the multi-package CLI check
 * touches the network (same assumption test-blaze-specs.js already makes).
 *
 * Covers:
 *   1. Resolver: nested placement on version conflicts (no silent
 *      substitution), hoisting when ranges agree, dev flagging.
 *   2. Lockfile v2: build/write/read round-trip, integrity + resolved
 *      recorded, frozen sync verification (in-sync passes, drift fails),
 *      legacy v1 detection, package-lock.json import (v3 and v1 shapes).
 *   3. .npmrc: scoped registries, default registry, ${ENV} auth-token
 *      interpolation, longest-prefix auth matching, username/_password.
 *   4. Multi-package install args via the real CLI.
 *   5. Watch import extraction: scoped, subpath, side-effect, dynamic,
 *      export-from, require, comments ignored, core/relative filtered.
 */

const assert = require("assert");
const { execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { resolveDependencies } = require("../src/resolveDependencies");
const {
  LOCKFILE_VERSION,
  buildLockfile,
  writeLockfileFile,
  readLockfileFile,
  verifyLockfileSync,
  importPackageLock,
  resolutionFromLockfile,
} = require("../src/lockfile");
const { parseNpmrcText, registryFor, authHeadersFor } = require("../src/npmrc");
const { extractImports, packageNameFromSpecifier } = require("../src/watchImports");

let passed = 0;
let failed = 0;
const failures = [];

function check(label, fn) {
  try {
    fn();
    passed++;
    console.log(`✅ ${label}`);
  } catch (err) {
    failed++;
    failures.push(label);
    console.error(`❌ ${label}\n   ${err.message}`);
  }
}

async function checkAsync(label, fn) {
  try {
    await fn();
    passed++;
    console.log(`✅ ${label}`);
  } catch (err) {
    failed++;
    failures.push(label);
    console.error(`❌ ${label}\n   ${err.message}`);
  }
}

function tmpDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `blaze-v2-${tag}-`));
}

// ---------------------------------------------------------------------------
// Mock registry metadata
// ---------------------------------------------------------------------------

function meta(name, versions) {
  // versions: { "1.0.0": { dependencies: {...} }, ... }
  const out = { name, "dist-tags": {}, versions: {} };
  const sorted = Object.keys(versions).sort();
  out["dist-tags"].latest = sorted[sorted.length - 1];
  for (const [version, extra] of Object.entries(versions)) {
    out.versions[version] = {
      name,
      version,
      dependencies: (extra && extra.dependencies) || {},
      dist: {
        tarball: `https://registry.example.com/${name}/-/${name}-${version}.tgz`,
        integrity: `sha512-fake-${name}-${version}`,
      },
    };
  }
  return out;
}

// a -> shared@^1, b -> shared@^2 : a genuine version conflict.
const REGISTRY = {
  a: meta("a", { "1.0.0": { dependencies: { shared: "^1.0.0" } } }),
  b: meta("b", { "1.0.0": { dependencies: { shared: "^2.0.0" } } }),
  c: meta("c", { "1.0.0": { dependencies: { shared: "^1.0.0" } } }),
  shared: meta("shared", { "1.5.0": {}, "2.1.0": {} }),
  devtool: meta("devtool", { "3.0.0": {} }),
};

function mockFetch(name) {
  if (!REGISTRY[name]) throw new Error(`mock registry has no ${name}`);
  return REGISTRY[name];
}

async function main() {
  console.log("Testing blaze v2 (resolver / lockfile / .npmrc / watch)...\n");

  // -------------------------------------------------------------------------
  // 1. Resolver: nested version conflicts
  // -------------------------------------------------------------------------

  let resolution;
  await checkAsync("resolver nests conflicting versions instead of substituting", async () => {
    resolution = await resolveDependencies(
      { a: "^1.0.0", b: "^1.0.0" },
      { _fetchPackageMeta: mockFetch, config: {}, rootName: "app", rootVersion: "1.0.0" },
    );
    const pkgs = resolution.packages;
    assert.strictEqual(pkgs["node_modules/a"].version, "1.0.0");
    assert.strictEqual(pkgs["node_modules/b"].version, "1.0.0");
    // One shared version hoists to the root, the other nests under its
    // dependent. Both versions must be present somewhere in the tree.
    const sharedVersions = Object.entries(pkgs)
      .filter(([p]) => p.endsWith("node_modules/shared"))
      .map(([p, e]) => [p, e.version])
      .sort();
    assert.strictEqual(sharedVersions.length, 2, JSON.stringify(sharedVersions));
    assert.deepStrictEqual(
      sharedVersions.map(([, v]) => v).sort(),
      ["1.5.0", "2.1.0"],
    );
    const nested = sharedVersions.filter(([p]) => p !== "node_modules/shared");
    assert.strictEqual(nested.length, 1, "exactly one copy is nested");
    // The nested copy must sit under the dependent that needs that major.
    const [nestedPath, nestedVersion] = nested[0];
    const parent = nestedPath.split("/node_modules/")[0].replace("node_modules/", "");
    if (nestedVersion.startsWith("1.")) assert.strictEqual(parent, "a");
    else assert.strictEqual(parent, "b");
    // Integrity + resolved URL are recorded for every registry package.
    for (const [p, e] of Object.entries(pkgs)) {
      if (p === "") continue;
      assert.ok(e.resolved && e.resolved.endsWith(".tgz"), `${p} resolved`);
      assert.ok(e.integrity && e.integrity.startsWith("sha512-"), `${p} integrity`);
    }
  });

  await checkAsync("resolver hoists a single copy when ranges agree", async () => {
    const res = await resolveDependencies(
      { a: "^1.0.0", c: "^1.0.0" },
      { _fetchPackageMeta: mockFetch, config: {}, rootName: "app", rootVersion: "1.0.0" },
    );
    const shared = Object.keys(res.packages).filter((p) =>
      p.endsWith("node_modules/shared"),
    );
    assert.deepStrictEqual(shared, ["node_modules/shared"]);
    assert.strictEqual(res.packages["node_modules/shared"].version, "1.5.0");
  });

  await checkAsync("resolver flags dev-only packages as dev", async () => {
    const res = await resolveDependencies(
      { a: "^1.0.0" },
      {
        _fetchPackageMeta: mockFetch,
        config: {},
        rootName: "app",
        rootVersion: "1.0.0",
        devDeps: { devtool: "^3.0.0" },
      },
    );
    assert.strictEqual(res.packages["node_modules/devtool"].dev, true);
    assert.strictEqual(res.packages["node_modules/a"].dev, false);
    assert.strictEqual(res.packages["node_modules/shared"].dev, false);
  });

  // -------------------------------------------------------------------------
  // 2. Lockfile v2
  // -------------------------------------------------------------------------

  const rootPkg = {
    name: "app",
    version: "1.0.0",
    dependencies: { a: "^1.0.0", b: "^1.0.0" },
  };
  let lock;
  check("buildLockfile produces a v2 lockfile with integrity", () => {
    assert.ok(resolution, "resolver test must have produced a resolution");
    lock = buildLockfile(resolution, rootPkg);
    assert.strictEqual(lock.lockfileVersion, LOCKFILE_VERSION);
    assert.strictEqual(lock.lockfileVersion, 2);
    assert.strictEqual(lock.name, "app");
    assert.deepStrictEqual(lock.packages[""].dependencies, rootPkg.dependencies);
    assert.ok(lock.packages["node_modules/a"].integrity.startsWith("sha512-"));
    assert.ok(lock.packages["node_modules/a"].resolved.endsWith(".tgz"));
  });

  check("lockfile write/read round-trips", () => {
    const dir = tmpDir("lock");
    try {
      writeLockfileFile(lock, dir);
      const back = readLockfileFile(dir);
      assert.deepStrictEqual(back, lock);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  check("verifyLockfileSync passes for an in-sync lockfile (frozen)", () => {
    const { ok, problems } = verifyLockfileSync(lock, rootPkg);
    assert.strictEqual(ok, true, problems.join("; "));
  });

  check("verifyLockfileSync fails when package.json drifts (frozen)", () => {
    const drifted = {
      ...rootPkg,
      dependencies: { ...rootPkg.dependencies, c: "^1.0.0" },
    };
    const { ok, problems } = verifyLockfileSync(lock, drifted);
    assert.strictEqual(ok, false);
    assert.ok(problems.some((p) => p.includes("out of sync")), problems.join("; "));
  });

  check("verifyLockfileSync fails when integrity is stripped", () => {
    const broken = JSON.parse(JSON.stringify(lock));
    delete broken.packages["node_modules/a"].integrity;
    delete broken.packages["node_modules/a"].resolved;
    const { ok, problems } = verifyLockfileSync(broken, rootPkg);
    assert.strictEqual(ok, false);
    assert.ok(problems.some((p) => p.includes("integrity")), problems.join("; "));
    assert.ok(problems.some((p) => p.includes("resolved")), problems.join("; "));
  });

  check("legacy v1 lockfile is detected, not installed from blindly", () => {
    const dir = tmpDir("legacy");
    try {
      fs.writeFileSync(
        path.join(dir, "blaze-lock.json"),
        JSON.stringify({ a: { version: "1.0.0", dependencies: {} } }),
      );
      const read = readLockfileFile(dir);
      assert.strictEqual(read.legacy, true);
      assert.strictEqual(verifyLockfileSync(read, rootPkg).ok, false);
      assert.throws(() => resolutionFromLockfile(read), /legacy/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  check("importPackageLock converts package-lock.json v3 (nested included)", () => {
    const dir = tmpDir("import3");
    try {
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(rootPkg));
      fs.writeFileSync(
        path.join(dir, "package-lock.json"),
        JSON.stringify({
          name: "app",
          version: "1.0.0",
          lockfileVersion: 3,
          packages: {
            "": { name: "app", version: "1.0.0", dependencies: rootPkg.dependencies },
            "node_modules/a": {
              version: "1.0.0",
              resolved: "https://registry.example.com/a/-/a-1.0.0.tgz",
              integrity: "sha512-aaa",
              dependencies: { shared: "^1.0.0" },
            },
            "node_modules/shared": {
              version: "1.5.0",
              resolved: "https://registry.example.com/shared/-/shared-1.5.0.tgz",
              integrity: "sha512-s15",
            },
            "node_modules/b": {
              version: "1.0.0",
              resolved: "https://registry.example.com/b/-/b-1.0.0.tgz",
              integrity: "sha512-bbb",
              dependencies: { shared: "^2.0.0" },
            },
            "node_modules/b/node_modules/shared": {
              version: "2.1.0",
              resolved: "https://registry.example.com/shared/-/shared-2.1.0.tgz",
              integrity: "sha512-s21",
            },
          },
        }),
      );
      const imported = importPackageLock(dir);
      assert.strictEqual(imported.lockfileVersion, 2);
      assert.strictEqual(imported.packages["node_modules/a"].integrity, "sha512-aaa");
      assert.strictEqual(
        imported.packages["node_modules/b/node_modules/shared"].version,
        "2.1.0",
      );
      assert.strictEqual(verifyLockfileSync(imported, rootPkg).ok, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  check("importPackageLock converts package-lock.json v1 (nested tree)", () => {
    const dir = tmpDir("import1");
    try {
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(rootPkg));
      fs.writeFileSync(
        path.join(dir, "package-lock.json"),
        JSON.stringify({
          name: "app",
          version: "1.0.0",
          lockfileVersion: 1,
          dependencies: {
            a: {
              version: "1.0.0",
              resolved: "https://registry.example.com/a/-/a-1.0.0.tgz",
              integrity: "sha512-aaa",
              dependencies: {
                shared: {
                  version: "1.5.0",
                  resolved: "https://registry.example.com/shared/-/shared-1.5.0.tgz",
                  integrity: "sha512-s15",
                },
              },
            },
          },
        }),
      );
      const imported = importPackageLock(dir);
      assert.strictEqual(imported.lockfileVersion, 2);
      assert.strictEqual(
        imported.packages["node_modules/a/node_modules/shared"].version,
        "1.5.0",
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  check("importPackageLock keeps workspace link entries in sync (no version/integrity)", () => {
    const dir = tmpDir("import-link");
    try {
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(rootPkg));
      fs.writeFileSync(
        path.join(dir, "package-lock.json"),
        JSON.stringify({
          name: "app",
          version: "1.0.0",
          lockfileVersion: 3,
          packages: {
            "": { name: "app", version: "1.0.0", dependencies: rootPkg.dependencies },
            "node_modules/a": {
              version: "1.0.0",
              resolved: "https://registry.example.com/a/-/a-1.0.0.tgz",
              integrity: "sha512-aaa",
            },
            "node_modules/b": {
              version: "1.0.0",
              resolved: "https://registry.example.com/b/-/b-1.0.0.tgz",
              integrity: "sha512-bbb",
            },
            // Exactly how npm records a workspace: no version, no
            // integrity on the link entry; version on the target entry.
            "node_modules/pkg-b": { resolved: "packages/pkg-b", link: true },
            "packages/pkg-b": { version: "1.0.0", dependencies: { a: "^1.0.0" } },
          },
        }),
      );
      const imported = importPackageLock(dir);
      const link = imported.packages["node_modules/pkg-b"];
      assert.strictEqual(link.link, true);
      assert.strictEqual(link.resolved, "link:packages/pkg-b");
      assert.strictEqual(link.version, "1.0.0");
      const { ok, problems } = verifyLockfileSync(imported, rootPkg);
      assert.strictEqual(ok, true, problems.join("; "));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  check("importPackageLock returns null when there is nothing to import", () => {
    const dir = tmpDir("import-none");
    try {
      assert.strictEqual(importPackageLock(dir), null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // -------------------------------------------------------------------------
  // 3. .npmrc
  // -------------------------------------------------------------------------

  check(".npmrc scoped registry wins for its scope only", () => {
    const config = parseNpmrcText(
      [
        "registry=https://registry.example.com/",
        "@myco:registry=https://npm.myco.example.com",
        "# a comment",
        "; another comment",
      ].join("\n"),
      {},
    );
    assert.strictEqual(
      registryFor(config, "@myco/widget"),
      "https://npm.myco.example.com/",
    );
    assert.strictEqual(registryFor(config, "lodash"), "https://registry.example.com/");
    assert.strictEqual(
      registryFor(config, "@other/widget"),
      "https://registry.example.com/",
    );
    assert.strictEqual(registryFor({}, "lodash"), "https://registry.npmjs.org/");
  });

  check(".npmrc ${ENV} auth token interpolation + Bearer header", () => {
    process.env.BLAZE_TEST_NPM_TOKEN = "test-token-value";
    try {
      const config = parseNpmrcText(
        "//npm.myco.example.com/:_authToken=${BLAZE_TEST_NPM_TOKEN}\n",
        {},
      );
      const headers = authHeadersFor(
        config,
        "https://npm.myco.example.com/@myco%2fwidget",
      );
      assert.strictEqual(headers.Authorization, "Bearer test-token-value");
      // A different host gets no credentials.
      assert.deepStrictEqual(
        authHeadersFor(config, "https://registry.npmjs.org/lodash"),
        {},
      );
    } finally {
      delete process.env.BLAZE_TEST_NPM_TOKEN;
    }
  });

  check(".npmrc longest auth prefix wins; username/_password becomes Basic", () => {
    const config = parseNpmrcText(
      [
        "//npm.example.com/:_authToken=host-token",
        "//npm.example.com/private/:_authToken=path-token",
        `//legacy.example.com/:username=alice`,
        `//legacy.example.com/:_password=${Buffer.from("s3cret").toString("base64")}`,
      ].join("\n"),
      {},
    );
    assert.strictEqual(
      authHeadersFor(config, "https://npm.example.com/private/pkg").Authorization,
      "Bearer path-token",
    );
    assert.strictEqual(
      authHeadersFor(config, "https://npm.example.com/public/pkg").Authorization,
      "Bearer host-token",
    );
    assert.strictEqual(
      authHeadersFor(config, "https://legacy.example.com/pkg").Authorization,
      `Basic ${Buffer.from("alice:s3cret").toString("base64")}`,
    );
  });

  // -------------------------------------------------------------------------
  // 4. Multi-package install args (real CLI)
  // -------------------------------------------------------------------------

  await checkAsync("CLI installs every package argument, not just the first", async () => {
    const dir = tmpDir("multi");
    const cli = path.resolve(__dirname, "..", "bin", "blaze-install.js");
    try {
      fs.writeFileSync(
        path.join(dir, "package.json"),
        JSON.stringify({ name: "multi-test", version: "1.0.0" }, null, 2),
      );
      execFileSync(
        process.execPath,
        [cli, "install", "is-odd", "is-even", "--ignore-scripts", "--quiet"],
        { cwd: dir, encoding: "utf8", timeout: 120000 },
      );
      for (const name of ["is-odd", "is-even"]) {
        assert.ok(
          fs.existsSync(path.join(dir, "node_modules", name, "package.json")),
          `${name} installed`,
        );
      }
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
      assert.ok(pkg.dependencies["is-odd"], "is-odd saved");
      assert.ok(pkg.dependencies["is-even"], "is-even saved");
      const written = readLockfileFile(dir);
      assert.strictEqual(written.lockfileVersion, 2);
      assert.ok(written.packages["node_modules/is-odd"].integrity);
      assert.ok(written.packages["node_modules/is-even"].integrity);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // -------------------------------------------------------------------------
  // 5. Watch import extraction
  // -------------------------------------------------------------------------

  check("watch extraction sees scoped/subpath/side-effect/dynamic/export-from", () => {
    const code = [
      `import React from "react";`,
      `import { thing } from "@scope/pkg/sub/path";`,
      `import "side-effect-pkg";`,
      `const fp = require("lodash/fp");`,
      `const lazy = await import("dynamic-pkg");`,
      `export { x } from "re-exported";`,
      `export * as ns from "@scope/other";`,
      `import type { T } from "type-only-pkg";`,
      `const fs = require("fs");`,
      `import path from "node:path";`,
      `import local from "./local";`,
      `// import ghost from "commented-out";`,
      `/* const y = require("also-commented"); */`,
    ].join("\n");
    const specs = extractImports(code);
    for (const expected of [
      "react",
      "@scope/pkg/sub/path",
      "side-effect-pkg",
      "lodash/fp",
      "dynamic-pkg",
      "re-exported",
      "@scope/other",
      "type-only-pkg",
      "fs",
      "node:path",
      "./local",
    ]) {
      assert.ok(specs.includes(expected), `missing ${expected} in ${specs}`);
    }
    assert.ok(!specs.includes("commented-out"), "line comment ignored");
    assert.ok(!specs.includes("also-commented"), "block comment ignored");

    const packages = specs.map(packageNameFromSpecifier).filter(Boolean);
    assert.deepStrictEqual(packages.sort(), [
      "@scope/other",
      "@scope/pkg",
      "dynamic-pkg",
      "lodash",
      "re-exported",
      "react",
      "side-effect-pkg",
      "type-only-pkg",
    ]);
  });

  check("packageNameFromSpecifier maps subpaths and rejects non-packages", () => {
    assert.strictEqual(packageNameFromSpecifier("@scope/pkg/sub"), "@scope/pkg");
    assert.strictEqual(packageNameFromSpecifier("lodash/fp"), "lodash");
    assert.strictEqual(packageNameFromSpecifier("lodash"), "lodash");
    assert.strictEqual(packageNameFromSpecifier("./local"), null);
    assert.strictEqual(packageNameFromSpecifier("../up"), null);
    assert.strictEqual(packageNameFromSpecifier("/absolute"), null);
    assert.strictEqual(packageNameFromSpecifier("#imports"), null);
    assert.strictEqual(packageNameFromSpecifier("fs"), null);
    assert.strictEqual(packageNameFromSpecifier("node:fs"), null);
    assert.strictEqual(packageNameFromSpecifier("fs/promises"), null);
    assert.strictEqual(packageNameFromSpecifier("https://example.com/x.js"), null);
    assert.strictEqual(packageNameFromSpecifier("@scope"), null);
    assert.strictEqual(packageNameFromSpecifier(""), null);
  });

  console.log();
  if (failed > 0) {
    console.error(`❌ ${failed} of ${passed + failed} v2 check(s) failed: ${failures.join(", ")}`);
    process.exit(1);
  }
  console.log(`🎉 All ${passed} blaze v2 checks passed!`);
}

main().catch((err) => {
  console.error("❌ blaze v2 tests threw:", err);
  process.exit(1);
});
