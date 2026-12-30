"use strict";
/**
 * Doctor/fix false-positive regression (2026-12-29): transitive deps
 * were flagged as an issue, and tool packages used via scripts
 * (blaze-install bin `blaze`, @tauri-apps/cli bin `tauri`) were
 * flagged unused.
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const assert = require("assert");
const {
  runDoctor,
  classifyInstalled,
  findUnusedDependencies,
  workspaceDependencies,
} = require("../src/diagnostics");

function writePkg(dir, manifest) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(manifest, null, 2));
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "blaze-doctor-"));
  const pkg = {
    name: "fixture",
    version: "1.0.0",
    scripts: { dev: "tauri dev", setup: "blaze install", build: "mytool build" },
    workspaces: ["packages/*"],
    dependencies: { "direct-a": "^1.0.0", "@scope/direct": "^1.0.0" },
    devDependencies: {
      "blaze-install": "^2.0.0",
      "@tauri-apps/cli": "^2.0.0",
      "tool-pkg": "^1.0.0",
      "unused-pkg": "^1.0.0",
    },
  };
  writePkg(root, pkg);
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "src", "index.js"),
    'import "direct-a";\nimport "@scope/direct/sub";\n',
  );
  fs.mkdirSync(path.join(root, "src-tauri"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "src-tauri", "tauri.conf.json"),
    JSON.stringify({ productName: "fixture" }),
  );

  const nm = path.join(root, "node_modules");
  // direct-a pulls transitive-a + scoped transitive; transitive-a
  // carries a nested conflict copy (deep).
  writePkg(path.join(nm, "direct-a"), {
    name: "direct-a", version: "1.0.0",
    dependencies: { "transitive-a": "^1.0.0", "@scope/trans": "^1.0.0" },
  });
  writePkg(path.join(nm, "@scope", "direct"), {
    name: "@scope/direct", version: "1.0.0",
    dependencies: { "transitive-a": "^1.0.0" },
  });
  writePkg(path.join(nm, "transitive-a"), {
    name: "transitive-a", version: "1.0.0",
    dependencies: { deep: "^2.0.0" },
  });
  writePkg(path.join(nm, "transitive-a", "node_modules", "deep"), {
    name: "deep", version: "2.0.0",
  });
  writePkg(path.join(nm, "@scope", "trans"), { name: "@scope/trans", version: "1.0.0" });
  // Truly orphaned: reachable from nothing.
  writePkg(path.join(nm, "orphan-pkg"), { name: "orphan-pkg", version: "1.0.0" });
  writePkg(path.join(nm, "@scope", "orphan"), { name: "@scope/orphan", version: "1.0.0" });
  // Tool packages with bins whose names differ from the package name.
  writePkg(path.join(nm, "blaze-install"), {
    name: "blaze-install", version: "2.1.1", bin: { blaze: "bin/blaze-install.js" },
  });
  writePkg(path.join(nm, "@tauri-apps", "cli"), {
    name: "@tauri-apps/cli", version: "2.0.0", bin: { tauri: "tauri.js" },
  });
  writePkg(path.join(nm, "tool-pkg"), {
    name: "tool-pkg", version: "1.0.0", bin: { mytool: "cli.js" },
  });
  writePkg(path.join(nm, "unused-pkg"), { name: "unused-pkg", version: "1.0.0" });
  // Workspace package dep, hoisted to root node_modules.
  writePkg(path.join(root, "packages", "pkg-a"), {
    name: "pkg-a", version: "1.0.0", dependencies: { "ws-trans": "^1.0.0" },
  });
  writePkg(path.join(nm, "ws-trans"), { name: "ws-trans", version: "1.0.0" });

  const declared = { ...pkg.dependencies, ...pkg.devDependencies };
  const { direct, transitive, orphaned } = classifyInstalled(root, {
    ...declared,
    ...workspaceDependencies(root, pkg),
  });
  assert.strictEqual(direct.length, 7, `direct=${direct.map((i) => i.name)}`);
  assert.deepStrictEqual(
    transitive.map((i) => i.name).sort(),
    ["@scope/trans", "deep", "transitive-a"], // ws-trans is a direct seed via workspace
    "transitive = reachable non-direct incl. scoped + nested",
  );
  assert.deepStrictEqual(
    orphaned.map((i) => i.name).sort(),
    ["@scope/orphan", "orphan-pkg"],
  );

  // Lockfile edges count even when the installed manifest is bare.
  const lockRoot = fs.mkdtempSync(path.join(os.tmpdir(), "blaze-doctor-lock-"));
  writePkg(lockRoot, {
    name: "lock-fixture", version: "1.0.0",
    dependencies: { "direct-b": "^1.0.0" },
  });
  const lnm = path.join(lockRoot, "node_modules");
  writePkg(path.join(lnm, "direct-b"), { name: "direct-b", version: "1.0.0" });
  writePkg(path.join(lnm, "lock-trans"), { name: "lock-trans", version: "1.0.0" });
  fs.writeFileSync(
    path.join(lockRoot, "blaze-lock.json"),
    JSON.stringify({
      lockfileVersion: 2,
      packages: {
        "": { name: "lock-fixture", version: "1.0.0", dependencies: { "direct-b": "^1.0.0" } },
        "node_modules/direct-b": {
          version: "1.0.0", resolved: "https://x/direct-b.tgz", integrity: "sha512-x",
          dependencies: { "lock-trans": "^1.0.0" },
        },
        "node_modules/lock-trans": {
          version: "1.0.0", resolved: "https://x/lock-trans.tgz", integrity: "sha512-y",
        },
      },
    }),
  );
  const lockClass = classifyInstalled(lockRoot, { "direct-b": "^1.0.0" });
  assert.deepStrictEqual(lockClass.transitive.map((i) => i.name), ["lock-trans"]);
  assert.strictEqual(lockClass.orphaned.length, 0);

  // Doctor: transitive is a note, orphaned is the only node_modules issue.
  const lines = [];
  const origLog = console.log;
  console.log = (...args) => lines.push(args.join(" "));
  let result;
  try {
    result = await runDoctor(false, false, { cwd: root });
  } finally {
    console.log = origLog;
  }
  assert.strictEqual(result.checks.transitivePackages, 3);
  assert.strictEqual(result.checks.orphanedPackages, 2);
  const nmIssues = result.issues.filter((i) => i.check === "node_modules");
  assert.strictEqual(nmIssues.length, 1, JSON.stringify(result.issues));
  assert.match(nmIssues[0].message, /orphaned/);
  assert.ok(!nmIssues[0].message.includes("transitive-a"), "no transitive name dump");
  assert.ok(result.notes.some((n) => /3 transitive/.test(n)), JSON.stringify(result.notes));
  assert.ok(
    lines.some((l) => /issue\(s\)/.test(l) && !l.includes("transitive")),
    lines.join("\n"),
  );

  // Healthy project (no orphans): zero issues from node_modules.
  fs.rmSync(path.join(nm, "orphan-pkg"), { recursive: true });
  fs.rmSync(path.join(nm, "@scope", "orphan"), { recursive: true });
  console.log = () => {};
  try {
    result = await runDoctor(false, false, { cwd: root });
  } finally {
    console.log = origLog;
  }
  assert.strictEqual(result.checks.orphanedPackages, 0);
  assert.strictEqual(
    result.issues.filter((i) => i.check === "node_modules").length,
    0,
    JSON.stringify(result.issues),
  );

  // Unused: script/bin-referenced tools are used; only unused-pkg flags.
  assert.deepStrictEqual(findUnusedDependencies(root, pkg), ["unused-pkg"]);

  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(lockRoot, { recursive: true, force: true });
  console.log("test-doctor: OK");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
