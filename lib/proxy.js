'use strict';

// Loopback proxy for OpenAI-style chat completions. No VS Code dependency.

const http = require('http');
const { createHash } = require('crypto');
const { createVerifier } = require('./verify');

const MAX_BODY = 64 * 1024 * 1024;
const MAX_USAGE_TAIL = 64 * 1024;
// A streamed reply sends its first bytes when generation starts; a non-streaming one only when it is done.
const NON_STREAM_TIMEOUT_FACTOR = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_ACCEPTED_KEYS = 100;
const METHODS = { '/chat/completions': 'POST', '/models': 'GET' };
const ROLES = new Set(['system', 'developer', 'user', 'assistant', 'tool']);
const isTransient = (status) => status === 429 || status >= 500;
const canFailOver = (status) => status === 402 || isTransient(status);

// How providers report no credit or quota: DeepSeek uses 402, Z.AI 429 with a business code,
// Alibaba 429, 400 (Arrearage) or 403. Only the error's code fields are read, never its text.
const CREDIT_CODES = /^(1113|1308|1310|insufficient_quota|insufficient_balance|Arrearage|Throttling\.AllocationQuota|AllocationQuota\.FreeTierOnly|key_budget_exceeded)$/i;
function isOutOfCredit(status, text) {
  if (status === 402) return true;
  if (![400, 403, 429].includes(status)) return false;
  try {
    const data = JSON.parse(text);
    return [data.code, data.error?.code, data.error?.type].some((code) => CREDIT_CODES.test(String(code)));
  } catch {
    return false;
  }
}
// A 400 for how the request is written (too long, unsafe content, a bad parameter) would fail the same way at
// any provider, so it is never retried elsewhere. A 400 that names a condition of its own, such as CommandCode's
// session_id_required, is a provider policy, and the same request may be accepted by another provider.
const REQUEST_FAULT_CODES = /^(invalid_request_error|invalid_parameter|invalid_value|invalid_type|param|missing_required_parameter|unknown_parameter|empty_array|context_length_exceeded|content_filter|content_policy_violation|invalid_prompt|image_parse_error|data_inspection_failed)$/i;
function isPolicyRejection(status, text) {
  if (status !== 400) return false;
  try {
    const code = JSON.parse(text).error?.code;
    // Numeric business codes (Z.AI, Alibaba) cannot be told apart from request faults.
    return typeof code === 'string' && SAFE_LABEL.test(code) && !/^\d+$/.test(code) && !REQUEST_FAULT_CODES.test(code);
  } catch {
    return false;
  }
}
const SKIP_REQUEST_HEADERS = new Set(['host', 'connection', 'content-length', 'accept-encoding', 'keep-alive', 'transfer-encoding', 'upgrade', 'expect', 'sec-fetch-mode', 'authorization', 'cookie', 'proxy-authorization']);
// Headers meant for the primary, such as extra API keys, must not reach another company.
const FAILOVER_HEADERS = ['content-type', 'accept', 'accept-language', 'user-agent'];
const SKIP_RESPONSE_HEADERS = new Set(['connection', 'content-length', 'content-encoding', 'transfer-encoding', 'keep-alive']);
const SAFE_LABEL = /^[\w.-]{1,40}$/;
const safeLabel = (value) => (typeof value === 'string' && SAFE_LABEL.test(value) ? value : undefined);
const finiteNumber = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined);
// CommandCode reads a session ID from any of these, and keeps one a caller already sends.
const SESSION_HEADER = /^(commandcode-session-id|x-claude-code-session-id|session-id|session_id|x-session-affinity|x-deepseek-harness-session-id|agent-session-id|x-session-id)$/;
const textOf = (content) => (typeof content === 'string' ? content : Array.isArray(content) ? content.map((part) => (part?.type === 'text' && typeof part.text === 'string' ? part.text : '')).join('') : '');

// CommandCode requires one stable session ID per conversation, and VS Code sends none. It is derived from
// how the conversation opens, which every later request repeats unchanged. Only the hash leaves the machine.
function sessionId(body) {
  const hash = createHash('sha256');
  for (const m of Array.isArray(body?.messages) ? body.messages : []) {
    if (!m || typeof m !== 'object') continue;
    if (m.role === 'user') {
      hash.update(`\0user:${textOf(m.content)}`);
      break;
    }
    if (m.role === 'system' || m.role === 'developer') hash.update(`\0${m.role}:${textOf(m.content)}`);
  }
  return hash.digest('hex');
}

function pickUsage(usage) {
  if (!usage || typeof usage !== 'object') return undefined;
  const out = {};
  const tokensIn = finiteNumber(usage.prompt_tokens);
  const tokensCached = finiteNumber(usage.prompt_cache_hit_tokens) ?? finiteNumber(usage.prompt_tokens_details?.cached_tokens);
  const tokensOut = finiteNumber(usage.completion_tokens);
  const tokensReasoning = finiteNumber(usage.completion_tokens_details?.reasoning_tokens) ?? finiteNumber(usage.reasoning_tokens);
  if (tokensIn !== undefined) out.tokensIn = tokensIn;
  if (tokensCached !== undefined) out.tokensCached = tokensCached;
  if (tokensOut !== undefined) out.tokensOut = tokensOut;
  if (tokensReasoning !== undefined) out.tokensReasoning = tokensReasoning;
  return Object.keys(out).length ? out : undefined;
}

// Pulls usage objects out of the last 64 KB of a reply, where both non-stream bodies
// and the final SSE chunk carry them. Scans balanced braces so a cut-off tail still works.
function extractUsage(tail) {
  const needle = '"usage"';
  let result;
  let from = 0;
  for (;;) {
    const at = tail.indexOf(needle, from);
    if (at === -1) break;
    from = at + 1;
    let i = at + needle.length;
    while (i < tail.length && /\s/.test(tail[i])) i += 1;
    if (tail[i] !== ':') continue;
    i += 1;
    while (i < tail.length && /\s/.test(tail[i])) i += 1;
    if (tail[i] !== '{') continue;
    const start = i;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (; i < tail.length; i += 1) {
      const ch = tail[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
      } else if (ch === '"') inString = true;
      else if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    if (end === -1) continue;
    try {
      const picked = pickUsage(JSON.parse(tail.slice(start, end)));
      if (picked) result = picked;
    } catch {
      // Not a complete usage object; keep looking.
    }
  }
  return result;
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  let out = '';
  for (const part of content) {
    if (typeof part === 'string') out += part;
    else if (part && typeof part.text === 'string') out += part.text;
  }
  return out;
}

// The one place the note's wording is defined; detection below reads the same constants.
const NOTE_START = '> Answered by ';
const NOTE_SOURCE = ' (GitHub Copilot): ';

function backupNote(model, provider, reason) {
  return `${NOTE_START}${model}${NOTE_SOURCE}${provider || 'provider'} is ${reason}.`;
}

// True when an assistant message after the latest user message already carries a backup note.
function hasBackupNote(messages) {
  if (!Array.isArray(messages)) return false;
  let lastUser = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') {
      lastUser = i;
      break;
    }
  }
  for (let i = lastUser + 1; i < messages.length; i += 1) {
    const message = messages[i];
    if (message?.role !== 'assistant') continue;
    const text = contentText(message.content);
    if (text.includes(NOTE_START) && text.includes(NOTE_SOURCE)) return true;
  }
  return false;
}

function sseUsage(usage) {
  if (!usage) return undefined;
  const out = {};
  if (usage.tokensIn !== undefined) out.prompt_tokens = usage.tokensIn;
  if (usage.tokensOut !== undefined) out.completion_tokens = usage.tokensOut;
  if (usage.tokensIn !== undefined || usage.tokensOut !== undefined) out.total_tokens = (usage.tokensIn ?? 0) + (usage.tokensOut ?? 0);
  if (usage.tokensCached !== undefined) out.prompt_tokens_details = { cached_tokens: usage.tokensCached };
  if (usage.tokensReasoning !== undefined) out.completion_tokens_details = { reasoning_tokens: usage.tokensReasoning };
  return Object.keys(out).length ? out : undefined;
}

function logUsage(usage) {
  const out = {};
  for (const key of ['tokensIn', 'tokensCached', 'tokensOut', 'tokensReasoning', 'copilotUnits']) {
    const value = finiteNumber(usage && usage[key]);
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function createUsageCapture() {
  const chunks = [];
  let size = 0;
  return {
    push(chunk) {
      try {
        const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk);
        chunks.push(buffer);
        size += buffer.length;
        while (size > MAX_USAGE_TAIL && chunks.length > 0) {
          const drop = size - MAX_USAGE_TAIL;
          const first = chunks[0];
          if (first.length <= drop) {
            chunks.shift();
            size -= first.length;
          } else {
            chunks[0] = Buffer.from(first.subarray(drop));
            size -= drop;
          }
        }
      } catch {
        // Capture must never affect the reply.
      }
    },
    usage() {
      try {
        return extractUsage(Buffer.concat(chunks, size).toString('utf8'));
      } catch {
        return undefined;
      }
    },
  };
}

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
  if (!REDIRECT_STATUSES.has(response.status)) return response;
  const location = response.headers.get('location');
  const next = location && new URL(location, url);
  await response.body?.cancel();
  if (![307, 308].includes(response.status) || !next || next.origin !== new URL(url).origin) {
    throw new Error('refused a redirect from the provider');
  }
  return fetchImpl(next.href, { ...init, redirect: 'error' });
}

function createProxy({ getConfig, getKey = async () => undefined, log = () => {}, version = '0', fetchImpl = fetch, backoffMs = 500, maxBody = MAX_BODY, prove, copilot, probe }) {
  // With a probe, backups run only for the owner's own key. Without one (standalone and
  // tests, where the extension's keys and Copilot are absent) an accepted key is enough.
  const verifier = probe && createVerifier(probe);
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
      if (Number(req.headers['content-length']) > maxBody) {
        req.resume();
        return sendError(res, 413, 'model-proxy: request body too large', { connection: 'close' });
      }
      let raw;
      try {
        raw = await readBody(req, maxBody);
      } catch (error) {
        if (error.statusCode !== 413) throw error;
        return sendError(res, 413, `model-proxy: ${error.message}`, { connection: 'close' });
      }
      if (verifier && verifier.intercept(primary.name, raw, auth)) {
        log({ event: 'key-check', upstream: primary.name });
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const chunk = (delta, finish) => `data: ${JSON.stringify({ id: 'key-check', object: 'chat.completion.chunk', created: 0, model: 'key-check', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
        return res.end(`${chunk({ role: 'assistant', content: 'ok' }, null)}${chunk({}, 'stop')}data: [DONE]\n\n`);
      }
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
    let pending = Boolean(body) && body.model === primary.model;
    let primaryReason;
    const addFallbacks = async () => {
      if (!pending) return;
      const backups = primary.fallback.length || (copilot && primary.copilotFallback);
      const allowed = backups && (verifier ? await verifier.owns(primary, auth) : accepted.has(fingerprint));
      if (!allowed) {
        if (backups) log({ event: 'fallback-refused', upstream: primary.name });
        return;
      }
      pending = false;
      for (const name of primary.fallback) {
        const upstream = getConfig().upstreams[name];
        if (!upstream) continue;
        const key = await Promise.resolve(getKey(name, new URL(upstream.url).origin)).catch((error) => log({ event: 'key-lookup-failed', upstream: name, error: error.message }));
        // Without a stored key, use the one VS Code sends to that provider, for this request only.
        const header = key ? `Bearer ${key}` : verifier && (await verifier.keyFor(upstream));
        if (header) chain.push({ upstream, auth: header, model: upstream.model });
      }
      // Copilot last: it needs no key, but spends Copilot credits.
      if (copilot && primary.copilotFallback) chain.push({ copilot: primary.copilotFallback, provider: primary.name, reason: primaryReason || 'unavailable', upstream: { name: 'copilot', timeoutMs: primary.timeoutMs } });
    };

    // Counts and roles only, to tell requests apart in the log; never message text.
    const messages = Array.isArray(body?.messages) ? body.messages : undefined;
    const lastRole = messages?.at(-1)?.role;
    const shape = { messages: messages?.length, lastRole: ROLES.has(lastRole) ? lastRole : undefined };
    const initiator = safeLabel(req.headers['x-initiator']);
    const interaction = safeLabel(req.headers['x-interaction-type']);

    const started = Date.now();
    let last;
    for (let index = 0; index < chain.length; index += 1) {
      const target = chain[index];
      if (target.copilot) {
        const entry = { upstream: 'copilot', model: target.copilot, attempt: 0, failover: true, ...shape, initiator, interaction };
        if (await replyFromCopilot(res, target, body, abort.signal, entry, started)) return undefined;
        continue;
      }
      const source = body && target.model ? { ...body, model: target.model } : body;
      let prepared = source ? adapt(source, target.upstream) : { body: undefined, info: {} };
      let healed = false;
      for (let attempt = 0; attempt <= target.upstream.retries; attempt += 1) {
        if (abort.signal.aborted) return undefined;
        const entry = { upstream: target.upstream.name, model: source && String(source.model).slice(0, 100), attempt, failover: index > 0, healed, ...shape, ...prepared.info };
        if (initiator !== undefined) entry.initiator = initiator;
        if (interaction !== undefined) entry.interaction = interaction;
        const forwarded = index === 0 ? headers : Object.fromEntries(FAILOVER_HEADERS.filter((h) => headers[h]).map((h) => [h, headers[h]]));
        // CommandCode requires a stable session ID per conversation; a caller's own one is kept.
        const hasSessionHeader = Object.keys(forwarded).some((h) => SESSION_HEADER.test(h) && String(forwarded[h] ?? '').trim() !== '');
        const session = source && target.upstream.dialect === 'commandcode' && !hasSessionHeader ? sessionId(source) : undefined;
        // Limits the wait for the first byte only, so a long stream is never cut. Non-streaming replies arrive
        // all at once when generation is done, so they get a longer cap than a streamed reply's first byte.
        const deadline = new AbortController();
        const waitLimit = source ? (source.stream ? target.upstream.timeoutMs : target.upstream.timeoutMs * NON_STREAM_TIMEOUT_FACTOR) : undefined;
        const timer = waitLimit === undefined ? undefined : setTimeout(() => deadline.abort(), waitLimit);
        let response;
        let reader;
        let first;
        try {
          response = await fetchSameOrigin(fetchImpl, target.upstream.url + match[2], {
            method: req.method,
            headers: { ...forwarded, authorization: target.auth, ...(session ? { 'commandcode-session-id': session } : {}) },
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
          const elapsed = Date.now() - started;
          log({ ...entry, status: deadline.signal.aborted ? 'timeout' : 'network-error', ms: elapsed, totalMs: elapsed });
          if (attempt < target.upstream.retries) await sleep(backoffMs * 2 ** attempt);
          continue;
        }

        if (response.ok) {
          clearTimeout(timer);
          if (index === 0 && req.method === 'POST') remember(fingerprint);
          return pipe(response, reader, first, res, abort.signal, entry, { ms: Date.now() - started, started });
        }

        const text = await response.text().catch(() => '');
        clearTimeout(timer);
        last = { status: response.status, type: response.headers.get('content-type') || 'application/json', text, retryAfter: response.headers.get('retry-after') };
        const elapsed = Date.now() - started;
        log({ ...entry, status: response.status, ms: elapsed, totalMs: elapsed, ...errorSummary(text) });
        if (isOutOfCredit(response.status, text)) {
          // Only a real key can be out of credit (a made-up one gets 401), so it may fail over.
          if (index === 0 && req.method === 'POST') remember(fingerprint);
          if (index === 0) primaryReason = 'out of credit';
          last.failover = true;
          break;
        }
        if (index === 0 && (response.status === 401 || response.status === 403)) accepted.delete(fingerprint);

        if (response.status === 400 && !healed && /reasoning_content/.test(text) && target.upstream.dialect === 'deepseek') {
          // Last resort: run this one request without thinking instead of failing the chat.
          healed = true;
          prepared = { body: { ...prepared.body, thinking: { type: 'disabled' } }, info: { ...prepared.info, thinking: 'disabled' } };
          delete prepared.body.reasoning_effort;
          attempt -= 1;
          continue;
        }
        if (index === 0 && isPolicyRejection(response.status, text)) {
          last.failover = true;
          break;
        }
        if (!isTransient(response.status)) break;
        if (attempt < target.upstream.retries) {
          const wait = Number(last.retryAfter) * 1000;
          await sleep(Number.isFinite(wait) && wait > 0 ? Math.min(wait, 10000) : backoffMs * 2 ** attempt);
        }
      }
      // A failing fallback moves on to the next one; the primary only for outages and credit.
      if (index === 0 && last && !last.failover && !canFailOver(last.status)) break;
      if (index === 0) primaryReason ||= 'unavailable';
      await addFallbacks();
    }

    const out = { 'content-type': last.type };
    if (last.retryAfter) out['retry-after'] = last.retryAfter;
    res.writeHead(last.status, out);
    return res.end(last.text);
  }

  // Returns false, having written nothing, when Copilot fails before its first output.
  async function replyFromCopilot(res, target, body, signal, entry, started) {
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), target.upstream.timeoutMs);
    const parts = copilot({ model: target.copilot, body, signal: AbortSignal.any([signal, deadline.signal]) });
    const usage = {};
    const done = (status) => log({ ...entry, status, ms: firstMs ?? Date.now() - started, totalMs: Date.now() - started, ...logUsage(usage) });
    let firstMs;
    let next;
    try {
      next = await parts.next();
      // A usage record on its own is not an answer.
      while (!next.done && next.value.type === 'usage') {
        Object.assign(usage, logUsage(next.value.usage));
        next = await parts.next();
      }
      if (next.done) throw new Error('empty reply');
    } catch (error) {
      clearTimeout(timer);
      if (!signal.aborted) done('copilot-error');
      log({ event: 'copilot-failed', error: String(error.code || error.name).slice(0, 60) });
      return signal.aborted;
    }
    clearTimeout(timer);
    firstMs = Date.now() - started;

    const head = { id: `chatcmpl-copilot-${started}`, created: Math.floor(started / 1000), model: body.model };
    const calls = [];
    let text = '';
    let reasoning = '';
    const send = (delta, finish = null) => res.write(`data: ${JSON.stringify({ ...head, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    const model = String(target.copilot).replace(/[\r\n]+/g, ' ').slice(0, 100);
    const reason = target.reason === 'out of credit' ? 'out of credit' : 'unavailable';
    const note = backupNote(model, target.provider, reason);
    // Every backup answer says who answered, once per user turn.
    const withNote = !hasBackupNote(body.messages);
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      send({ role: 'assistant', content: '' });
      if (withNote) send({ content: `${note}\n\n` });
    }
    try {
      for (; !next.done && !signal.aborted; next = await parts.next()) {
        const part = next.value;
        if (part.type === 'text') {
          text += part.text;
          if (body.stream) send({ content: part.text });
        } else if (part.type === 'thinking') {
          const thinking = typeof part.text === 'string' ? part.text : '';
          if (thinking) {
            reasoning += thinking;
            if (body.stream) send({ reasoning_content: thinking });
          }
        } else if (part.type === 'usage') {
          Object.assign(usage, logUsage(part.usage));
        } else if (part.type === 'tool') {
          const call = { id: part.id, type: 'function', function: { name: part.name, arguments: JSON.stringify(part.input ?? {}) } };
          if (body.stream) send({ tool_calls: [{ index: calls.length, ...call }] });
          calls.push(call);
        }
      }
    } catch {
      done('stream-broken');
      res.destroy();
      return true;
    }
    const finish = calls.length ? 'tool_calls' : 'stop';
    const wholeUsage = sseUsage(usage);
    if (body.stream) {
      send({}, finish);
      if (wholeUsage) res.write(`data: ${JSON.stringify({ ...head, object: 'chat.completion.chunk', choices: [], usage: wholeUsage })}\n\n`);
      res.end('data: [DONE]\n\n');
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ...head,
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: withNote ? `${note}\n\n${text}` : text, ...(reasoning ? { reasoning_content: reasoning } : {}), ...(calls.length ? { tool_calls: calls } : {}) }, finish_reason: finish }],
        ...(wholeUsage ? { usage: wholeUsage } : {}),
      }));
    }
    done(200);
    return true;
  }

  async function pipe(response, reader, first, res, signal, entry, meta) {
    const headers = {};
    response.headers.forEach((v, k) => {
      if (!SKIP_RESPONSE_HEADERS.has(k)) headers[k] = v;
    });
    res.writeHead(response.status, headers);
    res.flushHeaders();
    const capture = createUsageCapture();
    let failure;
    let aborted = false;
    try {
      for (let part = first; part && !part.done; part = await reader.read()) {
        capture.push(part.value);
        if (!res.write(part.value)) await drained(res);
        if (signal.aborted) {
          aborted = true;
          break;
        }
      }
      if (!aborted) res.end();
    } catch (error) {
      failure = error;
    }
    if (failure) {
      if (!signal.aborted) log({ ...entry, status: 'stream-broken', totalMs: Date.now() - meta.started, error: failure.message });
      // Cut the connection so the client sees a failure rather than a short answer.
      res.destroy();
    }
    // Written when the stream ends, including broken or client-aborted streams.
    const usage = capture.usage();
    log({ ...entry, status: response.status, ms: meta.ms, totalMs: Date.now() - meta.started, ...(usage || {}) });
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

function readBody(req, maxBody) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (size > maxBody) {
        done = true;
        chunks.length = 0;
        // Keep draining the request so the 413 reply can still reach the caller.
        reject(Object.assign(new Error('request body too large'), { statusCode: 413 }));
      } else chunks.push(c);
    });
    req.on('end', () => {
      if (!done) resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (error) => {
      if (!done) reject(error);
    });
  });
}

function sendError(res, status, message, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify({ error: { message, type: 'model_proxy_error' } }));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

module.exports = { createProxy, adapt };
