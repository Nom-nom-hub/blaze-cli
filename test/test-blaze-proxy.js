const assert = require("assert");

// Save and restore proxy env.
const saved = {
  HTTP_PROXY: process.env.HTTP_PROXY,
  HTTPS_PROXY: process.env.HTTPS_PROXY,
  http_proxy: process.env.http_proxy,
  https_proxy: process.env.https_proxy,
};

process.env.HTTP_PROXY = "http://127.0.0.1:3128";
delete process.env.HTTPS_PROXY;
delete process.env.http_proxy;
delete process.env.https_proxy;

const axios = require("axios");
const { configureAxios, getProxyUrl } = require("../lib/proxyConfig");

assert.strictEqual(getProxyUrl(), "http://127.0.0.1:3128");

const result = configureAxios();
assert.strictEqual(result.proxyUrl, "http://127.0.0.1:3128");
assert.strictEqual(axios.defaults.proxy, false, "axios must not use built-in proxy handling");
assert.ok(axios.defaults.httpsAgent, "a proxy agent must be configured");
assert.strictEqual(axios.defaults.httpsAgent.constructor.name, "HttpsProxyAgent");

// Restore env.
Object.keys(saved).forEach((k) => {
  if (saved[k] === undefined) delete process.env[k];
  else process.env[k] = saved[k];
});

console.log("All proxy handling checks passed.");