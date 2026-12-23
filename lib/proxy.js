'use strict';

// Loopback proxy for OpenAI-style chat completions. No VS Code dependency.

const http = require('http');
const { createHash } = require('crypto');

const MAX_BODY = 64 * 1024 * 1024;
const MAX_ACCEPTED_KEYS = 100;
const METHODS = { '/chat/completions': 'POST', '/models': 'GET' };
const ROLES = new Set(['system', 'developer', 'user', 'assistant', 'tool']);
const isTransient = (status) => status === 429 || status >= 500;
const canFailOver = (status) => status === 402 || isTransient(status);
const SKIP_REQUEST_HEADERS = new Set(['host', 'connection', 'content-length', 'accept-encoding', 'keep-alive', 'transfer-encoding', 'upgrade', 'expect', 'sec-fetch-mode', 'authorization', 'cookie', 'proxy-authorization']);
// Headers meant for the primary, such as extra API keys, must not reach another company.
const FAILOVER_HEADERS = ['content-type', 'accept', 'accept-language', 'user-agent'];
const SKIP_RESPONSE_HEADERS = new Set(['connection', 'content-length', 'content-encoding', 'transfer-encoding', 'keep-alive']);

/**
 * Adapts a request body to what the upstream understands.
 * VS Code sends `reasoning_effort` only, and omits it both for "none" and when unset.
 */
function adapt(body, upstream) {
  const out = { ...body };
  const info = { effortIn: body.reasoning_effort, backfilled: 0 };
  if (upstream.dialect === 'passthrough') return { body: out, info };

  let effort = out.reasoning_effort;
  if (effort === undefined && upstream.whenNoEffort === 'disabled') effort = 'none';

  if (upstream.dialect === 'deepseek') {
    if (effort === 'none' || effort === 'off') {
      out.thinking = { type: 'disabled' };
      delete out.reasoning_effort;
    } else if (effort !== undefined) {
      out.thinking = { type: 'enabled' };
      out.reasoning_effort = effort;
    }
    if (out.max_completion_tokens !== undefined && out.max_tokens === undefined) {
      out.max_tokens = out.max_completion_tokens;
      delete out.max_completion_tokens;
    }
  } else if (upstream.dialect === 'commandcode') {
    const mapped = { none: 'off', minimal: 'low', ultra: 'max' }[effort] || effort;
    if (mapped !== undefined) out.reasoning_effort = mapped;
    delete out.thinking;
  }
  info.effortOut = out.reasoning_effort;
  info.thinking = out.thinking ? out.thinking.type : undefined;

  // DeepSeek rejects history without reasoning_content that it did not write itself
  // (another model's turns, or steps where VS Code kept no reasoning). "" is accepted.
  if (Array.isArray(out.messages)) {
    info.replayed = 0;
    out.messages = out.messages.map((m) => {
      if (m.role !== 'assistant') return m;
      if (typeof m.reasoning_content === 'string') {
        if (m.reasoning_content) info.replayed += 1;
        return m;
      }
      info.backfilled += 1;
      return { ...m, reasoning_content: typeof m.reasoning === 'string' ? m.reasoning : '' };
    });
  }
  return { body: out, info };
}

// A redirect could carry the prompt and headers to another site, so only same-site ones are followed.
async function fetchSameOrigin(fetchImpl, url, init) {
  const response = await fetchImpl(url, { ...init, redirect: 'manual' });
  if (response.status < 300 || response.status >= 400) return response;
  const location = response.headers.get('location');
  const next = location && new URL(location, url);
  await response.body?.cancel();
  if (![307, 308].includes(response.status) || !next || next.origin !== new URL(url).origin) {
    throw new Error('refused a redirect from the provider');
  }
  return fetchImpl(next.href, { ...init, redirect: 'error' });
}

function createProxy({ getConfig, getKey = async () => undefined, log = () => {}, version = '0', fetchImpl = fetch, backoffMs = 500, prove }) {
  // Caller keys the primary has accepted for a chat. A stored failover key is only spent
  // for these, so another local program cannot use it by sending a made-up key.
  const accepted = new Set();
  const remember = (fingerprint) => {
    accepted.delete(fingerprint);
    accepted.add(fingerprint);
    if (accepted.size > MAX_ACCEPTED_KEYS) accepted.delete(accepted.values().next().value);
  };
  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      log({ event: 'proxy-error', error: String((error && error.message) || error) });
      if (!res.headersSent) sendError(res, 502, `model-proxy: ${error.message}`);
      else res.destroy();
    });
  });
  // Replies can stream for a long time; only receiving the request is time limited.
  server.requestTimeout = 5 * 60 * 1000;
  server.timeout = 0;

  async function handle(req, res) {
    const { port } = server.address();
    const host = req.headers.host;
    // Refuse browser pages: they send Origin, or a rebound DNS name as Host.
    if (req.headers.origin || (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`)) return sendError(res, 403, 'forbidden');
    const [pathname, query] = req.url.split('?');
    if (req.method === 'GET' && pathname === '/__proxy/health') {
      const nonce = new URLSearchParams(query).get('nonce');
      const proof = prove && /^[0-9a-f]{32,64}$/.test(nonce || '') ? prove(nonce) : undefined;
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ name: 'model-proxy', version, pid: process.pid, proof }));
    }
    const match = /^\/([a-z0-9-]+)\/v1(\/chat\/completions|\/models)$/.exec(pathname);
    const primary = match && getConfig().upstreams[match[1]];
    if (!primary) return sendError(res, 404, 'unknown upstream or path');
    if (req.method !== METHODS[match[2]]) return sendError(res, 405, 'method not allowed');
    const auth = req.headers.authorization;
    if (!auth) return sendError(res, 401, 'missing Authorization header');

    const abort = new AbortController();
    res.on('close', () => abort.abort());

    let body;
    if (req.method === 'POST') {
      const raw = await readBody(req);
      try {
        body = JSON.parse(raw);
      } catch {
        return sendError(res, 400, 'request body is not JSON');
      }
    }

    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) if (!SKIP_REQUEST_HEADERS.has(k)) headers[k] = v;

    const fingerprint = `${primary.name}:${createHash('sha256').update(auth).digest('hex')}`;
    const chain = [{ upstream: primary, auth }];
    // Looked up only once the primary has failed, so a slow key store never delays healthy requests.
    let pending = body && body.model === primary.model && accepted.has(fingerprint) ? [...primary.fallback] : [];
    const addFallbacks = async () => {
      for (const name of pending) {
        const upstream = getConfig().upstreams[name];
        if (!upstream) continue;
        const key = await Promise.resolve(getKey(name, new URL(upstream.url).origin)).catch((error) => log({ event: 'key-lookup-failed', upstream: name, error: error.message }));
        if (key) chain.push({ upstream, auth: `Bearer ${key}`, model: upstream.model });
      }
      pending = [];
    };

    // Counts and roles only, to tell requests apart in the log; never message text.
    const messages = Array.isArray(body?.messages) ? body.messages : undefined;
    const lastRole = messages?.at(-1)?.role;
    const shape = { messages: messages?.length, lastRole: ROLES.has(lastRole) ? lastRole : undefined };

    const started = Date.now();
    let last;
    for (let index = 0; index < chain.length; index += 1) {
      const target = chain[index];
      const source = body && target.model ? { ...body, model: target.model } : body;
      let prepared = source ? adapt(source, target.upstream) : { body: undefined, info: {} };
      let healed = false;
      for (let attempt = 0; attempt <= target.upstream.retries; attempt += 1) {
        if (abort.signal.aborted) return undefined;
        const entry = { upstream: target.upstream.name, model: source && String(source.model).slice(0, 100), attempt, failover: index > 0, healed, ...shape, ...prepared.info };
        const forwarded = index === 0 ? headers : Object.fromEntries(FAILOVER_HEADERS.filter((h) => headers[h]).map((h) => [h, headers[h]]));
        // Limits the wait for the first byte only. Non-streaming replies arrive all at once, so they are not limited.
        const deadline = new AbortController();
        const timer = source && source.stream ? setTimeout(() => deadline.abort(), target.upstream.timeoutMs) : undefined;
        let response;
        let reader;
        let first;
        try {
          response = await fetchSameOrigin(fetchImpl, target.upstream.url + match[2], {
            method: req.method,
            headers: { ...forwarded, authorization: target.auth },
            body: prepared.body === undefined ? undefined : JSON.stringify(prepared.body),
            signal: AbortSignal.any([abort.signal, deadline.signal]),
          });
          if (response.ok && response.body) {
            reader = response.body.getReader();
            first = await reader.read();
          }
        } catch (error) {
          clearTimeout(timer);
          if (abort.signal.aborted) return undefined;
          const why = deadline.signal.aborted ? 'timed out waiting for a reply' : error.message;
          last = { status: 502, type: 'application/json', text: JSON.stringify({ error: { message: `model-proxy: cannot reach ${target.upstream.name}: ${why}` } }) };
          log({ ...entry, status: deadline.signal.aborted ? 'timeout' : 'network-error', ms: Date.now() - started });
          if (attempt < target.upstream.retries) await sleep(backoffMs * 2 ** attempt);
          continue;
        }

        if (response.ok) {
          clearTimeout(timer);
          if (index === 0 && req.method === 'POST') remember(fingerprint);
          log({ ...entry, status: response.status, ms: Date.now() - started });
          return pipe(response, reader, first, res, abort.signal, entry);
        }

        const text = await response.text().catch(() => '');
        clearTimeout(timer);
        last = { status: response.status, type: response.headers.get('content-type') || 'application/json', text, retryAfter: response.headers.get('retry-after') };
        log({ ...entry, status: response.status, ms: Date.now() - started, ...errorSummary(text) });
        if (index === 0 && (response.status === 401 || response.status === 403)) accepted.delete(fingerprint);

        if (response.status === 400 && !healed && /reasoning_content/.test(text) && target.upstream.dialect === 'deepseek') {
          // Last resort: run this one request without thinking instead of failing the chat.
          healed = true;
          prepared = { body: { ...prepared.body, thinking: { type: 'disabled' } }, info: { ...prepared.info, thinking: 'disabled' } };
          delete prepared.body.reasoning_effort;
          attempt -= 1;
          continue;
        }
        if (!isTransient(response.status)) break;
        if (attempt < target.upstream.retries) {
          const wait = Number(last.retryAfter) * 1000;
          await sleep(Number.isFinite(wait) && wait > 0 ? Math.min(wait, 10000) : backoffMs * 2 ** attempt);
        }
      }
      if (last && !canFailOver(last.status)) break;
      await addFallbacks();
    }

    const out = { 'content-type': last.type };
    if (last.retryAfter) out['retry-after'] = last.retryAfter;
    res.writeHead(last.status, out);
    return res.end(last.text);
  }

  async function pipe(response, reader, first, res, signal, entry) {
    const headers = {};
    response.headers.forEach((v, k) => {
      if (!SKIP_RESPONSE_HEADERS.has(k)) headers[k] = v;
    });
    res.writeHead(response.status, headers);
    res.flushHeaders();
    try {
      for (let part = first; part && !part.done; part = await reader.read()) {
        if (!res.write(part.value)) await drained(res);
        if (signal.aborted) return;
      }
      res.end();
    } catch (error) {
      if (!signal.aborted) log({ ...entry, status: 'stream-broken', error: error.message });
      // Cut the connection so the client sees a failure rather than a short answer.
      res.destroy();
    }
  }

  return server;
}

function drained(res) {
  return new Promise((resolve) => {
    const done = () => {
      res.off('drain', done);
      res.off('close', done);
      resolve();
    };
    res.on('drain', done);
    res.on('close', done);
  });
}

// Error text can echo prompts, so only the provider's short error labels are logged.
function errorSummary(text) {
  try {
    const { error } = JSON.parse(text);
    const label = (v) => (typeof v === 'string' && /^[\w.-]{1,60}$/.test(v) ? v : undefined);
    return { errorType: label(error.type), errorCode: label(error.code), reasoningError: /reasoning_content/.test(text) || undefined };
  } catch {
    return { errorType: 'unreadable' };
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('request body too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendError(res, status, message) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { message, type: 'model_proxy_error' } }));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

module.exports = { createProxy, adapt };
