#!/usr/bin/env node
"use strict";

/**
 * blaze-install benchmark: cold vs warm install, blaze vs npm.
 *
 *   node benchmarks/benchmark.js [--runs N] [--json] [--keep]
 *
 * Method, kept deliberately boring so the numbers mean something:
 *   - A fixed small dependency set (below) is installed into a fresh temp
 *     project for every timed run. node_modules and lockfiles are deleted
 *     between runs, so each run is a real install, not a no-op.
 *   - "Cold" = the package manager's cache/store is empty: blaze gets a
 *     fresh HOME (so ~/.blaze_cache and ~/.blaze_store start empty), npm
 *     gets a fresh --cache directory.
 *   - "Warm" = the same cache/store is reused across runs, so tarballs and
 *     metadata are already local. This is the everyday repeat-install case.
 *   - Lifecycle scripts are disabled for both (--ignore-scripts) so the
 *     comparison is resolution + download + linking, not postinstalls.
 *   - Each cell runs N times (default 3); the median is reported.
 *
 * Output: a human table, then the same results as JSON. With --json only
 * the JSON is printed. Nothing here writes outside temp directories.
 */

const { spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

// Fixed small dep set: a handful of common packages with transitive deps,
// pinned to exact versions so every run resolves the identical tree.
const DEPENDENCIES = {
  chalk: "4.1.2",
  debug: "4.4.3",
  "is-odd": "3.0.1",
  lodash: "4.17.21",
  ms: "2.1.3",
  semver: "7.7.2",
};

const BLAZE_BIN = path.resolve(__dirname, "..", "bin", "blaze-install.js");

function parseArgs(argv) {
  const opts = { runs: 3, json: false, keep: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--runs") opts.runs = Math.max(1, parseInt(argv[++i], 10) || 3);
    else if (argv[i] === "--json") opts.json = true;
    else if (argv[i] === "--keep") opts.keep = true;
    else if (argv[i] === "--help" || argv[i] === "-h") {
      console.log("Usage: node benchmarks/benchmark.js [--runs N] [--json] [--keep]");
      process.exit(0);
    }
  }
  return opts;
}

function writeProject(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify(
      { name: "blaze-benchmark", version: "1.0.0", dependencies: DEPENDENCIES },
      null,
      2,
    ) + "\n",
  );
}

function resetProject(dir) {
  for (const entry of ["node_modules", "blaze-lock.json", "package-lock.json"]) {
    fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
  }
}

function timeCommand(command, args, { cwd, env }) {
  const start = process.hrtime.bigint();
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    timeout: 10 * 60 * 1000,
  });
  const ms = Number(process.hrtime.bigint() - start) / 1e6;
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(" ")} exited ${result.status}\n` +
        `${result.stdout || ""}\n${result.stderr || ""}`,
    );
  }
  // Sanity: the install must actually have produced the tree.
  for (const name of Object.keys(DEPENDENCIES)) {
    if (!fs.existsSync(path.join(cwd, "node_modules", name, "package.json"))) {
      throw new Error(`${command} finished but node_modules/${name} is missing`);
    }
  }
  return ms;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function runCell(label, runs, setup, command) {
  const times = [];
  for (let i = 0; i < runs; i++) {
    const ctx = setup(i);
    times.push(timeCommand(command.cmd, command.args(ctx), ctx));
    if (ctx.cleanup) ctx.cleanup();
  }
  return { label, runsMs: times.map((t) => Math.round(t)), medianMs: Math.round(median(times)) };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "blaze-benchmark-"));
  const results = [];

  try {
    // --- blaze, cold: fresh HOME per run (empty cache + store) ---
    results.push(
      runCell("blaze cold", opts.runs, (i) => {
        const dir = path.join(root, `blaze-cold-${i}`);
        const home = path.join(root, `blaze-cold-home-${i}`);
        writeProject(dir);
        fs.mkdirSync(home, { recursive: true });
        return {
          cwd: dir,
          env: { ...process.env, HOME: home, USERPROFILE: home },
        };
      }, {
        cmd: process.execPath,
        args: () => [BLAZE_BIN, "install", "--ignore-scripts", "--quiet"],
      }),
    );

    // --- blaze, warm: one HOME reused, project reset between runs ---
    {
      const dir = path.join(root, "blaze-warm");
      const home = path.join(root, "blaze-warm-home");
      writeProject(dir);
      fs.mkdirSync(home, { recursive: true });
      const env = { ...process.env, HOME: home, USERPROFILE: home };
      // Prime the cache/store (untimed), then time repeat installs.
      timeCommand(process.execPath, [BLAZE_BIN, "install", "--ignore-scripts", "--quiet"], {
        cwd: dir,
        env,
      });
      results.push(
        runCell("blaze warm", opts.runs, () => {
          resetProject(dir);
          return { cwd: dir, env };
        }, {
          cmd: process.execPath,
          args: () => [BLAZE_BIN, "install", "--ignore-scripts", "--quiet"],
        }),
      );
    }

    // --- npm, cold: fresh --cache per run ---
    results.push(
      runCell("npm cold", opts.runs, (i) => {
        const dir = path.join(root, `npm-cold-${i}`);
        writeProject(dir);
        return {
          cwd: dir,
          env: { ...process.env },
          cache: path.join(root, `npm-cold-cache-${i}`),
        };
      }, {
        cmd: process.platform === "win32" ? "npm.cmd" : "npm",
        args: (ctx) => [
          "install",
          "--ignore-scripts",
          "--no-audit",
          "--no-fund",
          "--loglevel=error",
          `--cache=${ctx.cache}`,
        ],
      }),
    );

    // --- npm, warm: one cache reused, project reset between runs ---
    {
      const dir = path.join(root, "npm-warm");
      const cache = path.join(root, "npm-warm-cache");
      writeProject(dir);
      const npm = process.platform === "win32" ? "npm.cmd" : "npm";
      const args = [
        "install",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--loglevel=error",
        `--cache=${cache}`,
      ];
      timeCommand(npm, args, { cwd: dir, env: { ...process.env } });
      results.push(
        runCell("npm warm", opts.runs, () => {
          resetProject(dir);
          return { cwd: dir, env: { ...process.env } };
        }, { cmd: npm, args: () => args }),
      );
    }
  } finally {
    if (!opts.keep) fs.rmSync(root, { recursive: true, force: true });
    else console.error(`Benchmark dirs kept at ${root}`);
  }

  const report = {
    date: new Date().toISOString(),
    node: process.version,
    platform: `${process.platform}/${process.arch}`,
    dependencies: DEPENDENCIES,
    runsPerCell: opts.runs,
    results,
  };

  if (!opts.json) {
    console.log(
      `\nInstall benchmark — ${Object.keys(DEPENDENCIES).length} direct deps ` +
        `(${Object.keys(DEPENDENCIES).join(", ")}), median of ${opts.runs}\n`,
    );
    console.log("  manager / cache    median      runs (ms)");
    console.log("  -----------------  ----------  ------------------------------");
    for (const r of results) {
      console.log(
        `  ${r.label.padEnd(17)}  ${`${r.medianMs} ms`.padEnd(10)}  ${r.runsMs.join(", ")}`,
      );
    }
    console.log();
  }
  console.log(JSON.stringify(report, null, 2));
}

main();
