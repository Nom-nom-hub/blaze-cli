const assert = require("assert");
const { buildCodeloadUrl, downloadGithubTarball } = require("../lib/installTree");

(async () => {
  const url = buildCodeloadUrl("sindresorhus", "slugify", "main");
  assert.strictEqual(
    url,
    "https://codeload.github.com/sindresorhus/slugify/tar.gz/main",
  );

  // HTTPS is tried first; SSH is only used after HTTPS fails.
  const calls = [];
  const result = await downloadGithubTarball({
    url,
    tarballPath: "/tmp/fake.tgz",
    ref: "main",
    hasSSH: true,
    sshUrl: "git@github.com:sindresorhus/slugify.git",
    httpsDownload: async () => {
      calls.push("https");
      throw new Error("https failed");
    },
    sshDownload: async () => {
      calls.push("ssh");
    },
  });
  assert.deepStrictEqual(calls, ["https", "ssh"]);
  assert.strictEqual(result.transport, "ssh");

  // When SSH is not available, HTTPS failure propagates and SSH is not tried.
  const calls2 = [];
  let threw = false;
  try {
    await downloadGithubTarball({
      url,
      tarballPath: "/tmp/fake2.tgz",
      ref: "main",
      hasSSH: false,
      sshUrl: "git@github.com:sindresorhus/slugify.git",
      httpsDownload: async () => {
        calls2.push("https");
        throw new Error("https failed");
      },
      sshDownload: async () => {
        calls2.push("ssh");
      },
    });
  } catch (e) {
    threw = true;
  }
  assert.strictEqual(threw, true);
  assert.deepStrictEqual(calls2, ["https"]);

  console.log("All GitHub HTTPS/SSH fallback checks passed.");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});