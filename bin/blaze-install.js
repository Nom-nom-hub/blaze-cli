#!/usr/bin/env node
"use strict";

/**
 * blaze CLI entry point.
 *
 * Most commands dispatch to lib/index.js (built from src/). `watch` is
 * implemented here because it is a long-lived process that shells back
 * into this same entry point to install.
 */

const path = require("path");
const fs = require("fs");

function loadModule(name) {
  // Published package ships lib/ only; a repo checkout may not have run
  // the build yet (or may have edited src/ since), so prefer src/ when
  // it is newer than the built copy instead of silently running stale
  // code.
  const libPath = path.join(__dirname, "..", "lib", `${name}.js`);
  const srcPath = path.join(__dirname, "..", "src", `${name}.js`);
  const libExists = fs.existsSync(libPath);
  const srcExists = fs.existsSync(srcPath);
  if (srcExists && (!libExists || fs.statSync(srcPath).mtimeMs > fs.statSync(libPath).mtimeMs)) {
    return require(srcPath);
  }
  if (libExists) return require(libPath);
  return require(srcPath);
}

const args = process.argv.slice(2);
const command = args[0];

if (command === "--version" || command === "-v") {
  const { version } = require("../package.json");
  console.log(`blaze-install version ${version}`);
  process.exit(0);
}

if (command === "watch") {
  runWatch(args.slice(1));
} else {
  const { main } = loadModule("index");
  Promise.resolve(main(args)).catch((err) => {
    console.error(err && err.stack ? err.stack : err);
    process.exit(1);
  });
}

// ---------------------------------------------------------------------------
// blaze watch — install missing imports as they appear in source files.
// ---------------------------------------------------------------------------

function runWatch(watchArgs) {
  const chokidar = require("chokidar");
  const glob = require("glob");
  const { spawnSync } = require("child_process");
  const { extractImports, packageNameFromSpecifier } = loadModule("watchImports");

  const dryRun = watchArgs.includes("--dry-run");
  const saveDev = watchArgs.includes("-D") || watchArgs.includes("--save-dev");
  const unknown = watchArgs.filter(
    (a) => !["--dry-run", "-D", "--save-dev", "--verbose"].includes(a),
  );
  if (unknown.length) {
    console.error(`Unknown watch option(s): ${unknown.join(", ")}`);
    console.error("Usage: blaze watch [--dry-run] [-D|--save-dev]");
    process.exit(1);
  }

  // Resolve this CLI's own entry point instead of shelling out to a bare
  // `blaze` binary, which only exists on a global install.
  const selfEntry = path.join(__dirname, "blaze-install.js");

  const watchedExts = [
    ".js",
    ".ts",
    ".jsx",
    ".tsx",
    ".mjs",
    ".cjs",
    ".mts",
    ".cts",
    ".vue",
  ];
  const ignoredDirs = [
    "node_modules",
    ".git",
    ".blaze",
    "dist",
    "build",
    "out",
    "coverage",
    ".next",
    ".cache",
    ".vscode",
  ];
  const ignored = new RegExp(
    `(^|[/\\\\])(${ignoredDirs.map((d) => d.replace(".", "\\.")).join("|")})([/\\\\]|$)`,
  );

  /**
   * Installed set is re-read from package.json for every batch: the v1
   * watcher snapshotted it at startup, so packages added by hand (or by
   * a previous watch install) were re-installed, and removed packages
   * were never noticed.
   */
  function readInstalled() {
    try {
      const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
      return new Set([
        ...Object.keys(pkg.dependencies || {}),
        ...Object.keys(pkg.devDependencies || {}),
        ...Object.keys(pkg.optionalDependencies || {}),
      ]);
    } catch {
      return new Set();
    }
  }

  function packagesInFile(file) {
    let code;
    try {
      code = fs.readFileSync(file, "utf8");
    } catch {
      return [];
    }
    const names = new Set();
    for (const spec of extractImports(code)) {
      const name = packageNameFromSpecifier(spec);
      if (name) names.add(name);
    }
    return [...names];
  }

  let pending = new Set();
  let batchTimeout = null;
  const dryRunReported = new Set();

  function batchInstall() {
    batchTimeout = null;
    if (pending.size === 0) return;
    const installed = readInstalled();
    const missing = [...pending].filter((pkg) => !installed.has(pkg));
    pending = new Set();
    if (missing.length === 0) return;

    if (dryRun) {
      const fresh = missing.filter((pkg) => !dryRunReported.has(pkg));
      for (const pkg of fresh) dryRunReported.add(pkg);
      if (fresh.length) {
        console.log(
          `[blaze-watch] --dry-run: would install ${fresh.join(", ")} (nothing installed)`,
        );
      }
      return;
    }

    console.log(`[blaze-watch] Installing missing packages: ${missing.join(", ")}`);
    // ONE multi-package install for the whole batch (v1 shelled out the
    // same way, but install only honoured the first package while watch
    // marked them all installed).
    const installArgs = [selfEntry, "install", ...missing];
    if (saveDev) installArgs.push("-D");
    const result = spawnSync(process.execPath, installArgs, { stdio: "inherit" });
    if (result.status === 0) {
      // Success is verified against package.json on the next batch via
      // readInstalled(); nothing is marked installed on faith here.
      console.log(`[blaze-watch] Installed: ${missing.join(", ")}`);
    } else {
      console.warn(
        `[blaze-watch] Install failed (exit ${result.status}); will retry on the next change.`,
      );
      // Keep them pending so a later edit retries, but do not loop.
      for (const pkg of missing) pending.add(pkg);
    }
  }

  function scheduleBatch() {
    if (batchTimeout) clearTimeout(batchTimeout);
    batchTimeout = setTimeout(batchInstall, 1000);
  }

  // --- Initial scan ---
  const globPattern = `**/*.{${watchedExts.map((e) => e.replace(".", "")).join(",")}}`;
  const files = glob.sync(globPattern, {
    ignore: ignoredDirs.map((d) => `**/${d}/**`),
  });
  for (const file of files) {
    for (const pkg of packagesInFile(file)) pending.add(pkg);
  }
  batchInstall();

  // --- Watch for changes ---
  // Both "add" and "change": chokidar only emits "change" for files
  // that existed at startup, so a newly created module importing a new
  // package would otherwise be missed. ignoreInitial avoids re-scanning
  // everything the initial pass just covered.
  const inspectFile = (file, event) => {
    if (!watchedExts.some((ext) => file.endsWith(ext))) return;
    const installed = readInstalled();
    let queued = false;
    for (const pkg of packagesInFile(file)) {
      if (!installed.has(pkg) && !pending.has(pkg)) {
        pending.add(pkg);
        queued = true;
      }
    }
    if (queued) {
      console.log(`[blaze-watch] Detected ${event} in: ${file}`);
      scheduleBatch();
    }
  };

  const watcher = chokidar.watch(".", {
    ignored,
    persistent: true,
    ignoreInitial: true,
  });
  watcher
    .on("change", (file) => inspectFile(file, "change"))
    .on("add", (file) => inspectFile(file, "add"));

  console.log(
    `[blaze-watch] Watching for new imports${dryRun ? " (--dry-run: reporting only)" : ""}...`,
  );

  process.on("SIGINT", () => {
    watcher.close().finally(() => process.exit(0));
  });
}
