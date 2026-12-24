'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { createProxy, adapt } = require('../lib/proxy');
const { parseConfig, DEFAULT_CONFIG } = require('../lib/config');

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));

// A fake upstream that answers with the queued replies and records what it got.
async function fakeUpstream(replies) {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push({ url: req.url, auth: req.headers.authorization, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString() || 'null') });
      const reply = replies.shift() || { status: 200, text: '{"ok":true}' };
      res.writeHead(reply.status, { 'content-type': reply.type || 'application/json' });
      if (!reply.chunks) return res.end(reply.text);
      for (const c of reply.chunks) res.write(c);
      return res.end();
    });
  });
  const port = await listen(server);
  return { seen, url: `http://127.0.0.1:${port}/v1`, close: () => server.close() };
}

async function setup(t, { primaryReplies = [], backupReplies = [], keys = {}, retries = 1 } = {}) {
  const primary = await fakeUpstream(primaryReplies);
  const backup = await fakeUpstream(backupReplies);
  const config = parseConfig(`
version: 1
port: 0
upstreams:
  ds: { url: "${primary.url}", dialect: deepseek, model: deepseek-flash, when-no-effort: disabled, retries: ${retries}, fallback: [cc] }
  cc: { url: "${backup.url}", dialect: commandcode, model: deepseek/deepseek-v4.1-flash, retries: 0 }
`);
  const logs = [];
  const server = createProxy({ getConfig: () => config, getKey: async (n) => keys[n], log: (e) => logs.push(e), backoffMs: 1 });
  const port = await listen(server);
  t.after(() => {
    server.close();
    primary.close();
    backup.close();
  });
  const send = (body, headers = {}) => fetch(`http://127.0.0.1:${port}/ds/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: 'Bearer user-key', 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ model: 'deepseek-flash', messages: [{ role: 'user', content: 'hi' }], ...body }),
  });
  return { primary, backup, logs, send, port };
}

test('default config parses', () => {
  assert.deepStrictEqual(Object.keys(parseConfig(DEFAULT_CONFIG).upstreams), ['deepseek', 'commandcode']);
});

test('config rejects plain http to a remote host', () => {
  assert.throws(() => parseConfig('version: 1\nupstreams:\n  a: { url: "http://example.com/v1" }'), /https/);
});

test('config rejects a fallback that is not a list of upstream names', () => {
  for (const value of ['cc', '5', '[cc, 5]']) {
    assert.throws(() => parseConfig(`version: 1\nupstreams:\n  a: { url: "https://example.invalid/v1", fallback: ${value} }\n  cc: { url: "https://example.invalid/v1" }`), /fallback must be a list of upstream names/);
  }
});

test('config rejects a timeout that is not a finite positive number', () => {
  for (const value of ['.inf', '-1', '0', '"10"']) {
    assert.throws(() => parseConfig(`version: 1\nupstreams:\n  a: { url: "https://example.invalid/v1", timeout-seconds: ${value} }`), /timeout-seconds must be a positive number/);
  }
});

test('deepseek: effort turns thinking on, none or missing turns it off', () => {
  const up = { dialect: 'deepseek', whenNoEffort: 'disabled' };
  const high = adapt({ reasoning_effort: 'high' }, up).body;
  assert.deepStrictEqual([high.thinking.type, high.reasoning_effort], ['enabled', 'high']);
  for (const body of [{}, { reasoning_effort: 'none' }]) {
    const out = adapt(body, up).body;
    assert.strictEqual(out.thinking.type, 'disabled');
    assert.strictEqual('reasoning_effort' in out, false);
  }
  assert.strictEqual(adapt({}, { dialect: 'deepseek', whenNoEffort: 'default' }).body.thinking, undefined);
});

test('commandcode: maps to the effort names it accepts', () => {
  const up = { dialect: 'commandcode', whenNoEffort: 'disabled' };
  assert.strictEqual(adapt({}, up).body.reasoning_effort, 'off');
  assert.strictEqual(adapt({ reasoning_effort: 'minimal' }, up).body.reasoning_effort, 'low');
  assert.strictEqual(adapt({ reasoning_effort: 'max' }, up).body.reasoning_effort, 'max');
});

test('fills missing reasoning_content and keeps existing reasoning', () => {
  const messages = [
    { role: 'assistant', content: 'from another model' },
    { role: 'assistant', content: '', tool_calls: [{}], reasoning_content: 'kept' },
    { role: 'tool', content: 'x' },
  ];
  const { body, info } = adapt({ reasoning_effort: 'high', messages }, { dialect: 'deepseek', whenNoEffort: 'disabled' });
  assert.deepStrictEqual(body.messages.map((m) => m.reasoning_content), ['', 'kept', undefined]);
  assert.strictEqual(info.backfilled, 1);
  assert.strictEqual(messages[0].reasoning_content, undefined);
});

test('streams the reply unchanged and passes the caller key', async (t) => {
  const chunks = ['data: {"a":1}\n\n', 'data: [DONE]\n\n'];
  const s = await setup(t, { primaryReplies: [{ status: 200, type: 'text/event-stream', chunks }] });
  const res = await s.send({ stream: true, reasoning_effort: 'max' });
  assert.strictEqual(res.headers.get('content-type'), 'text/event-stream');
  assert.strictEqual(await res.text(), chunks.join(''));
  assert.strictEqual(s.primary.seen[0].auth, 'Bearer user-key');
  assert.strictEqual(s.primary.seen[0].url, '/v1/chat/completions');
  assert.strictEqual(s.primary.seen[0].body.reasoning_effort, 'max');
});

test('a reasoning_content 400 is retried once without thinking', async (t) => {
  const error = { status: 400, text: '{"error":{"message":"The `reasoning_content` in the thinking mode must be passed back"}}' };
  const s = await setup(t, { primaryReplies: [error] });
  const res = await s.send({ reasoning_effort: 'high' });
  assert.strictEqual(res.status, 200);
  assert.deepStrictEqual(s.primary.seen.map((r) => r.body.thinking.type), ['enabled', 'disabled']);
});

test('other client errors are returned as they are, without retry or failover', async (t) => {
  const s = await setup(t, { primaryReplies: [{ status: 401, text: '{"error":"bad key"}' }], keys: { cc: 'backup-key' } });
  const res = await s.send({});
  assert.strictEqual(res.status, 401);
  assert.strictEqual(await res.text(), '{"error":"bad key"}');
  assert.strictEqual(s.primary.seen.length, 1);
  assert.strictEqual(s.backup.seen.length, 0);
});

test('a primary 400 that is a provider policy fails over; one that is a fault of the request does not', async (t) => {
  const policy = { status: 400, text: '{"error":{"message":"Missing session ID.","type":"invalid_request_error","code":"session_id_required"}}' };
  const fault = { status: 400, text: '{"error":{"message":"Too long.","type":"invalid_request_error","code":"context_length_exceeded"}}' };
  const s = await setup(t, { primaryReplies: [{ status: 200, text: '{"ok":true}' }, policy, fault], keys: { cc: 'backup-key' } });
  await (await s.send({})).text();
  assert.strictEqual(await (await s.send({})).text(), '{"ok":true}');
  assert.strictEqual(s.backup.seen.length, 1);
  s.backup.seen.length = 0;
  const res = await s.send({});
  assert.strictEqual(res.status, 400);
  assert.strictEqual(s.primary.seen.length, 3);
  assert.strictEqual(s.backup.seen.length, 0);
});

test('CommandCode requests carry a session ID that is stable for a conversation', async (t) => {
  // Every request fails over from the DeepSeek primary to the CommandCode backup.
  const s = await setup(t, { primaryReplies: [{ status: 200, text: '{}' }, ...Array.from({ length: 4 }, () => ({ status: 503, text: '{}' }))], keys: { cc: 'backup-key' }, retries: 0 });
  const system = { role: 'system', content: [{ type: 'text', text: 'You are an agent.' }] };
  const first = { role: 'user', content: 'fix the bug' };
  const conversation = (...rest) => ({ messages: [system, first, ...rest] });
  const id = () => s.backup.seen.at(-1).headers['commandcode-session-id'];

  // The stored failover key is spent only for a key the primary has accepted.
  await (await s.send({})).text();
  assert.strictEqual((await s.send(conversation())).status, 200);
  const opening = id();
  assert.match(opening, /^[0-9a-f]{64}$/);
  assert.strictEqual(s.primary.seen[0].headers['commandcode-session-id'], undefined);
  assert.strictEqual((await s.send(conversation({ role: 'assistant', content: 'done' }, { role: 'user', content: 'and the tests' }))).status, 200);
  assert.strictEqual(id(), opening);

  assert.strictEqual((await s.send({ messages: [system, { ...first, content: 'fix another bug' }] })).status, 200);
  assert.notStrictEqual(id(), opening);
  assert.strictEqual((await s.send(conversation())).status, 200);
  assert.strictEqual(id(), opening);
});

test('a session ID from the caller is sent instead of the derived one', async (t) => {
  const primary = await fakeUpstream([{ status: 200, text: '{}' }]);
  const config = parseConfig(`version: 1\nport: 0\nupstreams:\n  cc: { url: "${primary.url}", dialect: commandcode, model: m, retries: 0 }`);
  const server = createProxy({ getConfig: () => config });
  const port = await listen(server);
  t.after(() => { server.close(); primary.close(); });
  const res = await fetch(`http://127.0.0.1:${port}/cc/v1/chat/completions`, {
    method: 'POST', headers: { authorization: 'Bearer k', 'x-session-id': 'caller-id' }, body: '{"model":"m","messages":[{"role":"user","content":"hi"}]}',
  });
  await res.text();
  assert.deepStrictEqual([primary.seen[0].headers['x-session-id'], primary.seen[0].headers['commandcode-session-id']], ['caller-id', undefined]);
});

test('retries a transient failure', async (t) => {
  const s = await setup(t, { primaryReplies: [{ status: 503, text: '{}' }] });
  assert.strictEqual((await s.send({})).status, 200);
  assert.strictEqual(s.primary.seen.length, 2);
});

test('fails over with the stored key and the backup model name', async (t) => {
  const down = { status: 520, text: '{}' };
  const s = await setup(t, { primaryReplies: [{ status: 200, text: '{}' }, down, down], keys: { cc: 'backup-key' } });
  await (await s.send({})).text();
  assert.strictEqual((await s.send({ reasoning_effort: 'none' })).status, 200);
  const [got] = s.backup.seen;
  assert.deepStrictEqual([got.auth, got.body.model, got.body.reasoning_effort, got.body.thinking], ['Bearer backup-key', 'deepseek/deepseek-v4.1-flash', 'off', undefined]);
});

test('a key the primary never accepted cannot spend the stored failover key', async (t) => {
  const down = { status: 503, text: '{}' };
  const s = await setup(t, { primaryReplies: [{ status: 200, text: '{}' }, down, down], keys: { cc: 'backup-key' } });
  await (await s.send({})).text();
  assert.strictEqual((await s.send({}, { authorization: 'Bearer made-up' })).status, 503);
  assert.strictEqual(s.backup.seen.length, 0);
});

test('a primary that never replies times out and fails over', async (t) => {
  let hang = false;
  const primary = http.createServer((req, res) => {
    if (!hang) res.end('{}');
  });
  const backup = await fakeUpstream([]);
  const primaryPort = await listen(primary);
  const config = parseConfig(`
version: 1
port: 0
upstreams:
  a: { url: "http://127.0.0.1:${primaryPort}/v1", model: m, retries: 0, timeout-seconds: 0.2, fallback: [b] }
  b: { url: "${backup.url}", model: m2 }
`);
  const server = createProxy({ getConfig: () => config, getKey: async () => 'backup-key' });
  const port = await listen(server);
  t.after(() => {
    server.close();
    primary.closeAllConnections();
    primary.close();
    backup.close();
  });
  const send = () => fetch(`http://127.0.0.1:${port}/a/v1/chat/completions`, { method: 'POST', headers: { authorization: 'Bearer k' }, body: '{"model":"m","stream":true}' });
  await (await send()).text();
  hang = true;
  assert.strictEqual((await send()).status, 200);
  assert.strictEqual(backup.seen.length, 1);
});

test('a non-streaming request that never gets a reply times out at the longer cap and fails over', async (t) => {
  let hang = false;
  const primary = http.createServer((req, res) => {
    req.resume();
    if (!hang) res.end('{}');
  });
  const backup = await fakeUpstream([]);
  const primaryPort = await listen(primary);
  const config = parseConfig(`
version: 1
port: 0
upstreams:
  a: { url: "http://127.0.0.1:${primaryPort}/v1", model: m, retries: 0, timeout-seconds: 0.05, fallback: [b] }
  b: { url: "${backup.url}", model: m2 }
`);
  const server = createProxy({ getConfig: () => config, getKey: async () => 'backup-key' });
  const port = await listen(server);
  t.after(() => {
    server.closeAllConnections();
    server.close();
    primary.closeAllConnections();
    primary.close();
    backup.close();
  });
  const send = () => fetch(`http://127.0.0.1:${port}/a/v1/chat/completions`, { method: 'POST', headers: { authorization: 'Bearer k', 'content-type': 'application/json' }, body: '{"model":"m"}' });
  await (await send()).text();
  hang = true;
  const started = Date.now();
  const res = await send();
  const elapsed = Date.now() - started;
  assert.strictEqual(res.status, 200);
  assert.strictEqual(await res.text(), '{"ok":true}');
  assert.strictEqual(backup.seen.length, 1);
  // 5 x 50 ms: not cut at the streaming first-byte limit, but not left to hang.
  assert.ok(elapsed >= 200, `waited ${elapsed}ms`);
});

test('an oversized request body is refused with 413 and never forwarded', async (t) => {
  const upstream = await fakeUpstream([]);
  const config = parseConfig(`version: 1\nport: 0\nupstreams:\n  a: { url: "${upstream.url}", model: m }`);
  const server = createProxy({ getConfig: () => config, maxBody: 64 });
  const port = await listen(server);
  t.after(() => {
    server.closeAllConnections();
    server.close();
    upstream.close();
  });
  const url = `http://127.0.0.1:${port}/a/v1/chat/completions`;
  const withLength = await fetch(url, { method: 'POST', headers: { authorization: 'Bearer k', 'content-type': 'application/json' }, body: 'x'.repeat(65) });
  assert.strictEqual(withLength.status, 413);
  assert.match((await withLength.json()).error.message, /too large/);

  const chunked = await new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'POST', headers: { authorization: 'Bearer k', 'content-type': 'application/json' } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    for (let i = 0; i < 10; i += 1) req.write('x'.repeat(10));
    req.end();
  });
  assert.strictEqual(chunked, 413);
  assert.strictEqual(upstream.seen.length, 0);
});

test('no failover without a stored key, or for a different model', async (t) => {
  const down = { status: 503, text: '{"error":"down"}' };
  const s = await setup(t, { primaryReplies: [down, down, down, down] });
  assert.strictEqual((await s.send({})).status, 503);
  s.backup.seen.length = 0;
  assert.strictEqual((await s.send({ model: 'other-model' })).status, 503);
  assert.strictEqual(s.backup.seen.length, 0);
});

test('refuses browser requests and requests without a key', async (t) => {
  const s = await setup(t);
  assert.strictEqual((await s.send({}, { origin: 'https://evil.example' })).status, 403);
  assert.strictEqual((await s.send({}, { authorization: '' })).status, 401);
  const health = await (await fetch(`http://127.0.0.1:${s.port}/__proxy/health`)).json();
  assert.strictEqual(health.name, 'model-proxy');
  assert.strictEqual(s.primary.seen.length, 0);
});

test('cancelling the chat cancels the upstream call, and a broken stream is not reported as complete', async (t) => {
  let upstreamClosed = false;
  let mode = 'hang';
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"a":1}\n\n');
    if (mode === 'break') setTimeout(() => res.destroy(), 20);
    else res.on('close', () => (upstreamClosed = true));
  });
  const upstreamPort = await listen(upstream);
  const config = parseConfig(`version: 1\nport: 0\nupstreams:\n  a: { url: "http://127.0.0.1:${upstreamPort}/v1" }`);
  const server = createProxy({ getConfig: () => config });
  const port = await listen(server);
  t.after(() => {
    server.closeAllConnections();
    server.close();
    upstream.closeAllConnections();
    upstream.close();
  });
  const send = (signal) => fetch(`http://127.0.0.1:${port}/a/v1/chat/completions`, { method: 'POST', headers: { authorization: 'Bearer k' }, body: '{}', signal });

  const abort = new AbortController();
  const res = await send(abort.signal);
  await res.body.getReader().read();
  abort.abort();
  for (let i = 0; i < 100 && !upstreamClosed; i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.strictEqual(upstreamClosed, true);

  mode = 'break';
  await assert.rejects(async () => (await send()).text());
});

test('logs no message text or keys', async (t) => {
  const s = await setup(t, { primaryReplies: [{ status: 200, text: '{}' }] });
  await (await s.send({ messages: [{ role: 'user', content: 'SECRET-PROMPT' }] })).text();
  assert.doesNotMatch(JSON.stringify(s.logs), /SECRET-PROMPT|user-key/);
});
