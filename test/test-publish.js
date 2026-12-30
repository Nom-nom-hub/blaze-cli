"use strict";
/**
 * blaze pack/publish (v2.2): pack file-list parity against
 * `npm pack --dry-run --json` on multiple fixture shapes, tarball
 * integrity/modes/determinism, mock-registry publish protocol,
 * safety refusals (private, existing version), OTP challenge,
 * lifecycle order, and CLI smoke. No real registry is touched.
 */
const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const tar = require("tar");
const {
  collectPackFiles,
  packPackage,
  publishPackage,
  PublishError,
} = require("../src/publish");

let checks = 0;
function ok(cond, label) {
  checks++;
  assert.ok(cond, label);
  console.log(`  ok ${checks} - ${label}`);
}

function fixture(name, pkg, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `blaze-publish-${name}-`));
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(pkg, null, 2));
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  return dir;
}

function npmPackFiles(dir) {
  const res = spawnSync(
    "npm",
    ["pack", "--dry-run", "--json", "--ignore-scripts"],
    { cwd: dir, encoding: "utf8" },
  );
  assert.strictEqual(res.status, 0, `npm pack failed in ${dir}: ${res.stderr}`);
  return JSON.parse(res.stdout)[0].files.map((f) => f.path).sort();
}

async function parity(name, pkg, files) {
  const dir = fixture(name, pkg, files);
  const expected = npmPackFiles(dir);
  const { files: actual, excludedSecrets } = await collectPackFiles(dir, pkg);
  assert.deepStrictEqual(
    actual,
    expected,
    `${name}: blaze ${JSON.stringify(actual)} != npm ${JSON.stringify(expected)}`,
  );
  assert.deepStrictEqual(excludedSecrets, [], `${name}: no secrets in parity fixture`);
  ok(true, `pack parity vs npm: ${name} (${expected.length} files)`);
  return dir;
}

async function main() {
  // --- Pack parity fixtures -------------------------------------------
  await parity(
    "files-whitelist",
    {
      name: "fixture-files",
      version: "1.0.0",
      main: "src/main.js",
      bin: { fixture: "bin/cli.js" },
      files: ["lib", "!lib/secret.txt", "docs/*.md"],
    },
    {
      "lib/a.js": "",
      "lib/secret.txt": "nope",
      "lib/sub/b.js": "",
      "lib/.npmignore": "sub/\n",
      "docs/a.md": "",
      "docs/sub/b.md": "",
      "src/main.js": "",
      "bin/cli.js": "#!/usr/bin/env node\n",
      "README.md": "# fixture\n",
      LICENSE: "MIT\n",
      "CHANGELOG.md": "",
      "other.txt": "",
    },
  );

  await parity(
    "npmignore",
    { name: "fixture-npmignore", version: "1.0.0", main: "index.js" },
    {
      "index.js": "",
      "keep.js": "",
      "drop.log": "",
      "build/a.js": "",
      "src/.npmignore": "gen/\n",
      "src/gen/a.js": "",
      "src/ok.js": "",
      ".npmignore": "*.log\nbuild/\n",
      ".gitignore": "keep.js\n",
      README: "",
      "LICENCE.txt": "",
    },
  );

  await parity(
    "gitignore-fallback",
    { name: "fixture-gitignore", version: "1.0.0" },
    {
      "index.js": "",
      "drop.txt": "",
      "keep.txt": "",
      ".gitignore": "drop.txt\n",
      "sub/.gitignore": "inner.txt\n",
      "sub/inner.txt": "",
      "sub/ok.txt": "",
    },
  );

  await parity(
    "scoped-globs",
    {
      name: "@scope/fixture-globs",
      version: "2.0.0",
      files: ["*.js", "!exclude.js", "lib/**", "!lib/**/*.test.js"],
    },
    {
      "a.js": "",
      "exclude.js": "",
      "sub/b.js": "",
      "lib/a.js": "",
      "lib/x.test.js": "",
      "lib/sub/y.test.js": "",
      "lib/sub/z.js": "",
      "README.txt": "",
      copying: "",
    },
  );

  await parity(
    "bundled-deps",
    {
      name: "fixture-bundle",
      version: "1.0.0",
      dependencies: { dep: "1.0.0" },
      bundleDependencies: ["dep"],
    },
    {
      "index.js": "",
      "node_modules/dep/package.json": JSON.stringify({
        name: "dep",
        version: "1.0.0",
        dependencies: { trans: "1.0.0" },
      }),
      "node_modules/dep/index.js": "",
      "node_modules/trans/package.json": JSON.stringify({ name: "trans", version: "1.0.0" }),
      "node_modules/trans/index.js": "",
      "node_modules/other/package.json": JSON.stringify({ name: "other", version: "1.0.0" }),
      "node_modules/other/index.js": "",
    },
  );

  await parity(
    "always-include",
    { name: "fixture-always", version: "1.0.0", files: ["lib"] },
    {
      "lib/a.js": "",
      "README.markdown": "",
      COPYING: "",
      "package-lock.json": "{}",
      "index.js": "",
    },
  );

  // --- Secrets hardening (deliberate divergence from npm) -------------
  {
    const pkg = { name: "fixture-secrets", version: "1.0.0", files: ["lib", ".env"] };
    const dir = fixture("secrets", pkg, {
      "lib/a.js": "",
      "lib/.env.local": "SECRET=1",
      "lib/key.pem": "-----BEGIN PRIVATE KEY-----",
      "lib/.env.example": "SECRET=\n",
      ".env": "SECRET=2",
      ".npmrc": "//registry.npmjs.org/:_authToken=should-never-ship",
      "index.js": "",
    });
    const { files, excludedSecrets } = await collectPackFiles(dir, pkg);
    ok(!files.some((f) => f.includes(".env.local") || f.endsWith(".pem") || f === ".env"),
      "secret files excluded even when files[] includes them");
    ok(files.includes("lib/.env.example"), ".env.example still ships");
    ok(excludedSecrets.length >= 3, `excluded secrets reported (${excludedSecrets.join(", ")})`);
    ok(!files.includes(".npmrc"), ".npmrc never ships");
  }

  // --- Tarball: prefix, bin mode, integrity, determinism --------------
  {
    const pkg = {
      name: "@scope/fixture-tar",
      version: "1.2.3",
      main: "index.js",
      bin: "bin/cli.js",
      files: ["index.js", "bin"],
    };
    const dir = fixture("tarball", pkg, {
      "index.js": "module.exports = 1;\n",
      "bin/cli.js": "#!/usr/bin/env node\nconsole.log(1);\n",
      "README.md": "# tar\n",
    });
    fs.chmodSync(path.join(dir, "bin/cli.js"), 0o644); // not executable in checkout
    const first = await packPackage(dir, { ignoreScripts: true });
    const second = await packPackage(dir, { ignoreScripts: true });
    ok(first.tarball.buffer.equals(second.tarball.buffer), "tarball deterministic for identical tree");
    ok(first.tarball.filename === "scope-fixture-tar-1.2.3.tgz", "scoped pack filename");
    const integrity =
      "sha512-" + crypto.createHash("sha512").update(first.tarball.buffer).digest("base64");
    const shasum = crypto.createHash("sha1").update(first.tarball.buffer).digest("hex");
    ok(first.tarball.integrity === integrity, "integrity is sha512 of tarball");
    ok(first.tarball.shasum === shasum, "shasum is sha1 of tarball");

    const entries = [];
    const tmpTgz = path.join(dir, "out.tgz");
    fs.writeFileSync(tmpTgz, first.tarball.buffer);
    await tar.list({
      file: tmpTgz,
      onentry: (entry) => entries.push({ path: entry.path, mode: entry.mode }),
    });
    ok(entries.every((e) => e.path.startsWith("package/")), "tarball entries under package/ prefix");
    const binEntry = entries.find((e) => e.path === "package/bin/cli.js");
    ok(binEntry && (binEntry.mode & 0o111) !== 0, "bin file executable in tarball");
  }

  // --- Validation refusals --------------------------------------------
  {
    const dir = fixture("private", { name: "fixture-private", version: "1.0.0", private: true }, {
      "index.js": "",
    });
    await assert.rejects(
      () => publishPackage(dir, { dryRun: true }),
      (err) => err instanceof PublishError && /private/.test(err.message),
    );
    ok(true, "private:true refused");

    const badBin = fixture(
      "bad-bin",
      { name: "fixture-badbin", version: "1.0.0", bin: { x: "bin/missing.js" } },
      { "index.js": "" },
    );
    await assert.rejects(
      () => packPackage(badBin, { ignoreScripts: true }),
      /bin file/,
    );
    ok(true, "missing declared bin refused");

    const badVersion = fixture("bad-version", { name: "fixture-badver", version: "banana" }, {
      "index.js": "",
    });
    await assert.rejects(() => packPackage(badVersion, { ignoreScripts: true }), /version/);
    ok(true, "invalid version refused");
  }

  // --- Mock registry publish ------------------------------------------
  const requests = [];
  let existingVersions = {};
  let requireOtp = false;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      res.setHeader("Content-Type", "application/json");
      if (req.method === "GET") {
        if (Object.keys(existingVersions).length === 0) {
          res.statusCode = 404;
          res.end(JSON.stringify({ error: "Not found" }));
        } else {
          res.statusCode = 200;
          res.end(JSON.stringify({ name: "x", versions: existingVersions }));
        }
        return;
      }
      if (req.method === "PUT") {
        if (requireOtp && req.headers["npm-otp"] !== "123456") {
          res.statusCode = 403;
          res.setHeader("www-authenticate", 'OTP realm="npm"');
          res.end(JSON.stringify({ error: "one-time password required" }));
          return;
        }
        res.statusCode = 201;
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.statusCode = 405;
      res.end("{}");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const registry = `http://127.0.0.1:${server.address().port}/`;
  const config = {
    [`//127.0.0.1:${server.address().port}/:_authToken`]: "test-token-never-logged",
  };

  try {
    const pkg = {
      name: "@scope/fixture-publish",
      version: "1.0.0",
      description: "mock publish fixture",
      main: "index.js",
      files: ["index.js"],
    };
    const dir = fixture("publish", pkg, {
      "index.js": "module.exports = 2;\n",
      "README.md": "# publish fixture\n",
      "secret.txt": "not in files[]\n",
    });

    // Dry-run: zero network.
    requests.length = 0;
    const dry = await publishPackage(dir, {
      registry,
      config,
      dryRun: true,
      ignoreScripts: true,
    });
    ok(dry.published === false && dry.dryRun === true, "dry-run reports unpublished");
    ok(requests.length === 0, "dry-run makes no network requests");

    // Real publish against the mock.
    requests.length = 0;
    const result = await publishPackage(dir, {
      registry,
      config,
      access: "public",
      tag: "next",
      ignoreScripts: true,
    });
    ok(result.published === true, "mock publish succeeds");
    const put = requests.find((r) => r.method === "PUT");
    ok(!!put, "PUT sent to registry");
    ok(put.headers.authorization === "Bearer test-token-never-logged", "auth header from .npmrc token");
    const doc = JSON.parse(put.body);
    ok(doc.name === "@scope/fixture-publish" && doc._id === "@scope/fixture-publish", "document identity");
    ok(doc["dist-tags"].next === "1.0.0", "dist-tag recorded");
    ok(doc.access === "public", "scoped access sent");
    const versionDoc = doc.versions["1.0.0"];
    ok(versionDoc._id === "@scope/fixture-publish@1.0.0", "version _id");
    ok(versionDoc.dist.tarball === `${registry}@scope/fixture-publish/-/fixture-publish-1.0.0.tgz`,
      "dist tarball URL");
    const attachment = doc._attachments["fixture-publish-1.0.0.tgz"];
    ok(!!attachment && attachment.content_type === "application/octet-stream", "attachment present");
    const tarballBuf = Buffer.from(attachment.data, "base64");
    ok(attachment.length === tarballBuf.length, "attachment length matches");
    const integrity =
      "sha512-" + crypto.createHash("sha512").update(tarballBuf).digest("base64");
    ok(versionDoc.dist.integrity === integrity, "attachment integrity matches dist.integrity");
    ok(doc.readme && doc.readme.includes("publish fixture"), "readme in document");

    // Existing version: refuse before PUT.
    existingVersions = { "1.0.0": {} };
    requests.length = 0;
    await assert.rejects(
      () => publishPackage(dir, { registry, config, ignoreScripts: true }),
      /already exists/,
    );
    ok(!requests.some((r) => r.method === "PUT"), "existing version refused before upload");
    existingVersions = {};

    // OTP challenge: no code + non-TTY = clear error; with code = success.
    requireOtp = true;
    await assert.rejects(
      () => publishPackage(dir, { registry, config, ignoreScripts: true }),
      /--otp/,
    );
    ok(true, "OTP challenge without code gives --otp guidance");
    const otpResult = await publishPackage(dir, {
      registry,
      config,
      otp: "123456",
      ignoreScripts: true,
    });
    ok(otpResult.published === true, "publish with --otp succeeds");
    requireOtp = false;

    // No credentials: refuse before network.
    requests.length = 0;
    await assert.rejects(
      () => publishPackage(dir, { registry, config: {}, ignoreScripts: true }),
      /No credentials/,
    );
    ok(requests.length === 0, "missing credentials refused before network");
  } finally {
    server.close();
  }

  // --- Lifecycle order --------------------------------------------------
  {
    const orderFile = path.join(os.tmpdir(), `blaze-lifecycle-${process.pid}.txt`);
    fs.writeFileSync(orderFile, "");
    const script = (name) =>
      `node -e "require('fs').appendFileSync(process.env.ORDER_FILE, '${name}\\n')"`;
    process.env.ORDER_FILE = orderFile;
    const pkg = {
      name: "fixture-lifecycle",
      version: "1.0.0",
      files: ["index.js"],
      scripts: {
        prepublishOnly: script("prepublishOnly"),
        prepack: script("prepack"),
        prepare: script("prepare"),
        postpack: script("postpack"),
        publish: script("publish"),
        postpublish: script("postpublish"),
      },
    };
    const dir = fixture("lifecycle", pkg, { "index.js": "" });
    const calls = [];
    await publishPackage(dir, {
      registry: "http://127.0.0.1:9/",
      config: { "//127.0.0.1:9/:_authToken": "t" },
      http: async ({ method }) => {
        calls.push(method);
        return method === "GET"
          ? { status: 404, headers: {}, data: { error: "Not found" } }
          : { status: 201, headers: {}, data: { ok: true } };
      },
    });
    const order = fs.readFileSync(orderFile, "utf8").trim().split("\n");
    assert.deepStrictEqual(order, [
      "prepublishOnly",
      "prepack",
      "prepare",
      "postpack",
      "publish",
      "postpublish",
    ]);
    ok(true, "lifecycle scripts run in npm order");
    delete process.env.ORDER_FILE;
  }

  // --- CLI smoke --------------------------------------------------------
  {
    const pkg = { name: "fixture-cli", version: "0.1.0", files: ["index.js"] };
    const dir = fixture("cli", pkg, { "index.js": "", "README.md": "# cli\n" });
    const bin = path.join(__dirname, "..", "bin", "blaze-install.js");
    const pack = spawnSync(
      process.execPath,
      [bin, "pack", "--dry-run", "--ignore-scripts", "--json"],
      { cwd: dir, encoding: "utf8" },
    );
    assert.strictEqual(pack.status, 0, pack.stderr);
    const packJson = JSON.parse(pack.stdout);
    ok(packJson.filename === "fixture-cli-0.1.0.tgz" && packJson.dryRun, "CLI pack --dry-run --json");

    const pub = spawnSync(
      process.execPath,
      [bin, "publish", "--dry-run", "--ignore-scripts", "--json"],
      { cwd: dir, encoding: "utf8" },
    );
    assert.strictEqual(pub.status, 0, pub.stderr);
    const pubJson = JSON.parse(pub.stdout);
    ok(pubJson.dryRun && pubJson.published === false, "CLI publish --dry-run --json");
  }

  console.log(`\ntest-publish: ${checks} checks passed`);
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
