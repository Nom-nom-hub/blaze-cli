"use strict";
/**
 * Shared network tuning: transient-error retry with exponential backoff
 * and jitter, concurrency normalisation/limiting, and HTTP error
 * formatting.
 *
 * Cold installs fire many tarball/metadata requests at once; a single
 * dropped socket ("socket hang up", stream aborted) used to abort the
 * whole install with most packages already placed. Every registry /
 * tarball request now goes through withRetry so a transient failure is
 * retried instead of being fatal, and --concurrency / BLAZE_CONCURRENCY
 * actually bounds how many requests are in flight.
 */
const DEFAULT_CONCURRENCY = 16;
const MAX_CONCURRENCY = 64;
const DEFAULT_ATTEMPTS = 4;
const DEFAULT_BASE_DELAY_MS = 300;
const DEFAULT_MAX_DELAY_MS = 10000;
// A server asking us to wait longer than this is respected only up to
// the cap, so a bogus Retry-After cannot hang an install forever.
const MAX_RETRY_AFTER_MS = 60000;
const TRANSIENT_CODES = new Set([
    "ECONNRESET",
    "ECONNABORTED",
    "ECONNREFUSED",
    "ETIMEDOUT",
    "EPIPE",
    "EAI_AGAIN",
    "ENOTFOUND",
    "ENETUNREACH",
    "EHOSTUNREACH",
    "ERR_NETWORK",
    // Axios reports a response stream aborted mid-body (the common
    // cold-install failure) as ERR_BAD_RESPONSE with no response
    // attached; with a response, the status check in isTransientNetworkError decides first,
    // so 4xx still fail fast.
    "ERR_BAD_RESPONSE",
    "ERR_STREAM_PREMATURE_CLOSE",
    "UND_ERR_SOCKET",
    "UND_ERR_CONNECT_TIMEOUT",
    "UND_ERR_HEADERS_TIMEOUT",
    "UND_ERR_BODY_TIMEOUT",
]);
const TRANSIENT_MESSAGE = /socket hang up|stream (?:has been )?aborted|has been aborted|premature close|network error|connection (?:reset|closed|aborted)|timed? ?out/i;
function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
/**
 * Normalise a concurrency value (flag, config, env, or option) to a
 * positive integer, clamped to [1, MAX_CONCURRENCY]. Invalid values
 * fall back instead of throwing: the CLI validates --concurrency
 * itself, so anything invalid reaching here came from the environment
 * or a programmatic caller and should not be fatal.
 */
function normalizeConcurrency(value, fallback = DEFAULT_CONCURRENCY) {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 1)
        return fallback;
    return Math.min(Math.floor(n), MAX_CONCURRENCY);
}
/**
 * Resolve the effective concurrency: explicit option wins, then
 * BLAZE_CONCURRENCY, then the default.
 */
function resolveConcurrency(options = {}) {
    if (options.concurrency !== undefined && options.concurrency !== null) {
        return normalizeConcurrency(options.concurrency);
    }
    if (process.env.BLAZE_CONCURRENCY) {
        return normalizeConcurrency(process.env.BLAZE_CONCURRENCY);
    }
    return DEFAULT_CONCURRENCY;
}
function responseHeaders(err) {
    const headers = err && err.response && err.response.headers;
    return headers && typeof headers === "object" ? headers : {};
}
function headerValue(headers, name) {
    if (typeof headers.get === "function") {
        try {
            return headers.get(name);
        }
        catch {
            return undefined;
        }
    }
    for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === name)
            return headers[key];
    }
    return undefined;
}
/** Retry-After as milliseconds (delta-seconds or HTTP-date), or null. */
function retryAfterMs(err, now = Date.now()) {
    const raw = headerValue(responseHeaders(err), "retry-after");
    if (raw === undefined || raw === null || raw === "")
        return null;
    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds >= 0) {
        return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
    }
    const when = Date.parse(String(raw));
    if (!Number.isNaN(when)) {
        return Math.min(Math.max(when - now, 0), MAX_RETRY_AFTER_MS);
    }
    return null;
}
/**
 * Is this failure worth retrying? Rate limits and server errors, a
 * 403 that carries Retry-After (GitHub's secondary rate limit), and
 * transport-level failures (dropped/reset/timed-out sockets, DNS
 * hiccups). Other 4xx (404, 401, plain 403) fail fast: retrying them
 * only delays the real error — and for GitHub branch candidates it
 * delays trying the next candidate.
 */
function isTransientNetworkError(err) {
    if (!err)
        return false;
    const status = err.response && err.response.status;
    if (typeof status === "number") {
        if (status === 429 || status >= 500)
            return true;
        if (status === 403 && retryAfterMs(err) !== null)
            return true;
        return false;
    }
    if (err.code && TRANSIENT_CODES.has(err.code))
        return true;
    // Axios wraps the underlying socket error; check it too.
    if (err.cause && err.cause.code && TRANSIENT_CODES.has(err.cause.code)) {
        return true;
    }
    return TRANSIENT_MESSAGE.test(String(err.message || ""));
}
/**
 * Run `fn(attempt)` retrying transient failures with exponential
 * backoff + jitter, honouring Retry-After when the server sends it.
 * `attempts` is the total number of tries (default 4). Non-transient
 * errors and the final failure are rethrown unchanged.
 */
async function withRetry(fn, options = {}) {
    const attempts = Math.max(1, Math.floor(options.attempts) || DEFAULT_ATTEMPTS);
    const baseDelayMs = options.baseDelayMs !== undefined ? options.baseDelayMs : DEFAULT_BASE_DELAY_MS;
    const maxDelayMs = options.maxDelayMs !== undefined ? options.maxDelayMs : DEFAULT_MAX_DELAY_MS;
    const doSleep = options.sleep || sleep;
    const random = options.random || Math.random;
    let lastErr;
    for (let attempt = 1; attempt <= attempts; attempt++) {
        try {
            return await fn(attempt);
        }
        catch (err) {
            lastErr = err;
            if (attempt >= attempts || !isTransientNetworkError(err))
                throw err;
            const backoff = Math.min(baseDelayMs * 2 ** (attempt - 1), maxDelayMs);
            // Full jitter on top of half the backoff: spreads the retries of
            // many parallel downloads instead of re-colliding them.
            let delay = backoff / 2 + random() * (backoff / 2);
            const retryAfter = retryAfterMs(err);
            if (retryAfter !== null)
                delay = Math.max(delay, retryAfter);
            if (options.onRetry)
                options.onRetry(err, attempt, delay);
            await doSleep(delay);
        }
    }
    throw lastErr;
}
/**
 * Map over items with at most `limit` in flight. On the first failure
 * no new items are started, in-flight items are allowed to settle,
 * then the first error is thrown — so a failed install does not leave
 * background workers still writing into node_modules after the caller
 * has reported failure.
 */
async function mapLimit(items, limit, fn) {
    const results = new Array(items.length);
    const width = Math.max(1, Math.min(normalizeConcurrency(limit), items.length || 1));
    let idx = 0;
    let firstErr = null;
    async function worker() {
        while (idx < items.length && !firstErr) {
            const cur = idx++;
            try {
                results[cur] = await fn(items[cur], cur);
            }
            catch (err) {
                if (!firstErr)
                    firstErr = err;
            }
        }
    }
    await Promise.all(Array.from({ length: width }, worker));
    if (firstErr)
        throw firstErr;
    return results;
}
/**
 * A FIFO semaphore: `run(fn)` executes fn once a slot is free, with at
 * most `limit` running at once. Used to bound metadata prefetching in
 * the resolver, where work is enqueued incrementally rather than as a
 * fixed list.
 */
function createLimiter(limit) {
    const width = normalizeConcurrency(limit);
    let active = 0;
    const queue = [];
    function pump() {
        while (active < width && queue.length > 0) {
            const job = queue.shift();
            active++;
            Promise.resolve()
                .then(job.fn)
                .then(job.resolve, job.reject)
                .finally(() => {
                active--;
                pump();
            });
        }
    }
    return function run(fn) {
        return new Promise((resolve, reject) => {
            queue.push({ fn, resolve, reject });
            pump();
        });
    };
}
/** Short printable snippet of an HTTP response body, or "". */
function bodySnippet(data, maxLength = 300) {
    if (data === undefined || data === null || data === "")
        return "";
    let text;
    if (typeof data === "string")
        text = data;
    else if (Buffer.isBuffer(data))
        text = data.toString("utf8");
    else if (data instanceof ArrayBuffer)
        text = Buffer.from(data).toString("utf8");
    else {
        try {
            text = JSON.stringify(data);
        }
        catch {
            text = String(data);
        }
    }
    text = String(text).replace(/\s+/g, " ").trim();
    if (!text)
        return "";
    return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}
/**
 * One-line description of an HTTP/network failure including the status
 * and a snippet of the response body — registries explain 401/403s in
 * the body, and discarding it leaves the user with a bare status code.
 */
function describeHttpError(err) {
    const status = err && err.response && err.response.status;
    const snippet = bodySnippet(err && err.response && err.response.data);
    const parts = [];
    if (status)
        parts.push(`HTTP ${status}`);
    if (err && err.message)
        parts.push(err.message);
    let out = parts.join(": ") || String(err);
    if (snippet && !out.includes(snippet))
        out += ` — ${snippet}`;
    return out;
}
module.exports = {
    DEFAULT_CONCURRENCY,
    MAX_CONCURRENCY,
    normalizeConcurrency,
    resolveConcurrency,
    isTransientNetworkError,
    retryAfterMs,
    withRetry,
    mapLimit,
    createLimiter,
    bodySnippet,
    describeHttpError,
};
