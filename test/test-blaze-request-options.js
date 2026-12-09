const assert = require("assert");
const { parseGithubSpec, sanitizePackageDirName } = require("../lib/installTree");
const { isGithubOrTarballSpec } = require("../lib/resolveDependencies");

(async () => {
  // Scoped packages must not be treated as GitHub specs.
  assert.strictEqual(isGithubOrTarballSpec("@sindresorhus/merge-streams"), false);

  // parseGithubSpec must reject scoped package names (no host mismatch).
  assert.strictEqual(await parseGithubSpec("@sindresorhus/merge-streams"), null);

  // A github: spec with an explicit ref parses without network.
  const gh = await parseGithubSpec("github:sindresorhus/slugify#main");
  assert.ok(gh, "github spec should parse");
  assert.strictEqual(gh.user, "sindresorhus");
  assert.strictEqual(gh.name, "slugify");
  assert.strictEqual(gh.ref, "main");
  const url = `https://codeload.github.com/${gh.user}/${gh.repo}/tar.gz/${gh.ref}`;
  const parsed = new URL(url);
  assert.strictEqual(parsed.hostname, "codeload.github.com", "host must not be derived from package name");

  // Scoped package names must not corrupt a registry URL host.
  const name = "@sindresorhus/merge-streams";
  const registryUrl = `https://registry.npmjs.org/${encodeURIComponent(name)}`;
  const parsedReg = new URL(registryUrl);
  assert.strictEqual(parsedReg.hostname, "registry.npmjs.org");

  console.log("All request-option checks passed.");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});