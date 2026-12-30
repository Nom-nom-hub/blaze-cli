#!/usr/bin/env node
"use strict";

/**
 * blaze-install v2.1 tests: npm-compatible overrides + workspace
 * --filter / recursive run.
 *
 * Offline: resolver driven with mock metadata; CLI checks run against
 * a temp monorepo fixture with no registry dependencies.
 */

const assert = require("assert");
const { spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { resolveDependencies } = require("../src/resolveDependencies");
const { compileOverrides, overrideFor } = require("../src/overrides");
const { buildLockfile, verifyLockfileSync } = require("../src/lockfile");
const { selectWorkspaces } = require("../src/index");

let passed = 0;
let failed = 0;
function check(label, fn) {
  try {
    fn();
    passed++;
    console.log(`✅ ${label}`);
  } catch (err) {
    failed++;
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
    console.error(`❌ ${label}\n   ${err.message}`);
  }
}

function meta(name, versions) {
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

const REGISTRY = {
  a: meta("a", { "1.0.0": { dependencies: { shared: "^2.0.0" } } }),
  b: meta("b", { "1.0.0": { dependencies: { shared: "^2.0.0", "@scope/lib": "^1.0.0" } } }),
  shared: meta("shared", { "1.5.0": {}, "2.1.0": {} }),
  "@scope/lib": meta("@scope/lib", { "1.2.0": {}, "2.0.0": {} }),
};
const mockFetch = (name) => {
  if (!REGISTRY[name]) throw new Error(`mock registry has no ${name}`);
  return REGISTRY[name];
};
const baseOpts = { _fetchPackageMeta: mockFetch, config: {}, rootName: "app", rootVersion: "1.0.0" };

async function main() {
  console.log("Testing blaze v2.1 (overrides / workspace filter)...\n");

  // --- overrides compiler ---
  check("overrides: plain, scoped, parent>child, nested, $ref compile", () => {
    const rules = compileOverrides(
      {
        shared: "1.5.0",
        "@scope/lib": "^2.0.0",
        "a>shared": "2.1.0",
        b: { ".": "1.0.0", shared: "1.5.0" },
        pinned: "$shared",
      },
      { dependencies: { shared: "^1.0.0" } },
    );
    assert.strictEqual(overrideFor(rules, "shared", "^2.0.0", [{ name: "c", version: "1.0.0" }]), "1.5.0");
    assert.strictEqual(overrideFor(rules, "shared", "^2.0.0", [{ name: "a", version: "1.0.0" }]), "2.1.0");
    assert.strictEqual(overrideFor(rules, "@scope/lib", "^1.0.0", [{ name: "b", version: "1.0.0" }]), "^2.0.0");
    assert.strictEqual(overrideFor(rules, "b", "^1.0.0", [{ name: "x", version: "1.0.0" }]), "1.0.0");
    assert.strictEqual(overrideFor(rules, "pinned", "^9.0.0", [{ name: "x", version: "1.0.0" }]), "^1.0.0");
    assert.strictEqual(overrideFor(rules, "nope", "^1.0.0", [{ name: "a", version: "1.0.0" }]), null);
  });

  check("overrides: $ref to missing direct dep errors", () => {
    assert.throws(
      () => compileOverrides({ shared: "$missing" }, { dependencies: {} }),
      /not a direct dependency/,
    );
  });

  // --- resolver honours overrides ---
  await checkAsync("resolver: override pins transitive version (conflict case)", async () => {
    const res = await resolveDependencies(
      { a: "^1.0.0", b: "^1.0.0" },
      { ...baseOpts, overrides: { shared: "1.5.0" }, rootPkg: { dependencies: { a: "^1.0.0", b: "^1.0.0" } } },
    );
    const shared = Object.entries(res.packages).filter(([p]) => p.endsWith("node_modules/shared"));
    assert.strictEqual(shared.length, 1, JSON.stringify(shared));
    assert.strictEqual(shared[0][1].version, "1.5.0");
  });

  await checkAsync("resolver: parent>child override only applies under that parent", async () => {
    const res = await resolveDependencies(
      { a: "^1.0.0", b: "^1.0.0" },
      { ...baseOpts, overrides: { "a>shared": "1.5.0" }, rootPkg: { dependencies: { a: "^1.0.0", b: "^1.0.0" } } },
    );
    const versions = Object.entries(res.packages)
      .filter(([p]) => p.endsWith("node_modules/shared"))
      .map(([, e]) => e.version)
      .sort();
    assert.deepStrictEqual(versions, ["1.5.0", "2.1.0"]);
  });

  await checkAsync("resolver: scoped override applies", async () => {
    const res = await resolveDependencies(
      { b: "^1.0.0" },
      { ...baseOpts, overrides: { "@scope/lib": "2.0.0" }, rootPkg: { dependencies: { b: "^1.0.0" } } },
    );
    assert.strictEqual(res.packages["node_modules/@scope/lib"].version, "2.0.0");
  });

  await checkAsync("resolver: direct-dep override conflict errors (npm rule)", async () => {
    await assert.rejects(
      resolveDependencies(
        { shared: "^2.0.0" },
        { ...baseOpts, overrides: { shared: "1.5.0" }, rootPkg: { dependencies: { shared: "^2.0.0" } } },
      ),
      /direct dependency/,
    );
  });

  // --- lockfile records + verifies overrides ---
  await checkAsync("lockfile: overrides recorded, frozen verify passes, drift fails", async () => {
    const rootPkg = {
      name: "app",
      version: "1.0.0",
      dependencies: { a: "^1.0.0", b: "^1.0.0" },
      overrides: { shared: "1.5.0" },
    };
    const res = await resolveDependencies(rootPkg.dependencies, {
      ...baseOpts,
      overrides: rootPkg.overrides,
      rootPkg,
    });
    const lock = buildLockfile(res, rootPkg);
    assert.deepStrictEqual(lock.packages[""].overrides, { shared: "1.5.0" });
    const ok = verifyLockfileSync(lock, rootPkg);
    assert.strictEqual(ok.ok, true, ok.problems.join("; "));
    const drifted = { ...rootPkg, overrides: { shared: "2.1.0" } };
    assert.strictEqual(verifyLockfileSync(lock, drifted).ok, false);
  });

  // --- workspace selection ---
  check("filter: name, glob, scoped glob, path, basename; unknown errors", () => {
    const cwd = "/repo";
    const ws = [
      { name: "pkg-a", dir: "/repo/packages/pkg-a", pkg: {} },
      { name: "@scope/pkg-b", dir: "/repo/packages/pkg-b", pkg: {} },
      { name: "tool", dir: "/repo/apps/tool", pkg: {} },
    ];
    assert.deepStrictEqual(selectWorkspaces(ws, ["pkg-a"], cwd).map((w) => w.name), ["pkg-a"]);
    assert.deepStrictEqual(selectWorkspaces(ws, ["@scope/*"], cwd).map((w) => w.name), ["@scope/pkg-b"]);
    assert.deepStrictEqual(selectWorkspaces(ws, ["packages/*"], cwd).map((w) => w.name), ["pkg-a", "@scope/pkg-b"]);
    assert.deepStrictEqual(selectWorkspaces(ws, ["./apps/tool"], cwd).map((w) => w.name), ["tool"]);
    assert.deepStrictEqual(selectWorkspaces(ws, ["pkg-b"], cwd).map((w) => w.name), ["@scope/pkg-b"]);
    assert.throws(() => selectWorkspaces(ws, ["nope"], cwd), /No workspace package matches/);
  });

  // --- CLI e2e: temp monorepo ---
  const bin = path.join(__dirname, "..", "bin", "blaze-install.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "blaze-v21-mono-"));
  const write = (rel, obj) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(obj, null, 2));
  };
  write("package.json", {
    name: "mono",
    version: "1.0.0",
    private: true,
    workspaces: ["packages/*"],
    scripts: { hello: "echo root-hello" },
  });
  write("packages/pkg-a/package.json", {
    name: "pkg-a",
    version: "1.0.0",
    scripts: { build: "node -e \"console.log('build-a')\"", test: "node -e \"console.log('test-a')\"" },
  });
  write("packages/pkg-b/package.json", {
    name: "@scope/pkg-b",
    version: "1.0.0",
    scripts: { build: "node -e \"console.log('build-b')\"" },
  });
  const run = (args) =>
    spawnSync(process.execPath, [bin, ...args], { cwd: root, encoding: "utf8" });

  check("cli: blaze --filter pkg-a run build", () => {
    const r = run(["--filter", "pkg-a", "run", "build"]);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes("build-a"), r.stdout);
    assert.ok(!r.stdout.includes("build-b"), r.stdout);
  });

  check("cli: blaze run --filter @scope/* build", () => {
    const r = run(["run", "--filter", "@scope/*", "build"]);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes("build-b"), r.stdout);
    assert.ok(!r.stdout.includes("build-a"), r.stdout);
  });

  check("cli: blaze -r run build runs every workspace", () => {
    const r = run(["-r", "run", "build"]);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes("build-a") && r.stdout.includes("build-b"), r.stdout);
  });

  check("cli: recursive run skips missing script only with --if-present (filter)", () => {
    const strict = run(["--filter", "pkg-a", "--filter", "@scope/pkg-b", "run", "test"]);
    assert.strictEqual(strict.status, 1, strict.stdout + strict.stderr);
    const lax = run(["-r", "run", "--if-present", "test"]);
    assert.strictEqual(lax.status, 0, lax.stderr);
    assert.ok(lax.stdout.includes("test-a"), lax.stdout);
  });

  check("cli: unknown filter errors, root run still works", () => {
    const bad = run(["--filter", "nope", "run", "build"]);
    assert.strictEqual(bad.status, 1);
    const rootRun = run(["run", "hello"]);
    assert.strictEqual(rootRun.status, 0, rootRun.stderr);
    assert.ok(rootRun.stdout.includes("root-hello"), rootRun.stdout);
  });

  check("cli: recursive install links workspaces", () => {
    const r = run(["-r", "install", "--ignore-scripts"]);
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    assert.ok(fs.existsSync(path.join(root, "node_modules", "pkg-a", "package.json")));
    assert.ok(fs.existsSync(path.join(root, "node_modules", "@scope", "pkg-b", "package.json")));
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
