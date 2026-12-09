"use strict";
const axios = require("axios");
function getProxyUrl() {
    return (process.env.HTTPS_PROXY ||
        process.env.https_proxy ||
        process.env.HTTP_PROXY ||
        process.env.http_proxy ||
        null);
}
function configureAxios() {
    // Disable axios' built-in env-proxy handling. On Node 24 that path sets a
    // Host header that conflicts with the proxy authority and throws
    // ERR_INVALID_ARG_VALUE. Tunnel through the proxy with https-proxy-agent
    // instead, which performs CONNECT and keeps the origin Host header.
    axios.defaults.proxy = false;
    const proxyUrl = getProxyUrl();
    if (proxyUrl) {
        const { HttpsProxyAgent } = require("https-proxy-agent");
        axios.defaults.httpsAgent = new HttpsProxyAgent(proxyUrl);
    }
    return { proxyUrl };
}
configureAxios();
module.exports = { configureAxios, getProxyUrl };
