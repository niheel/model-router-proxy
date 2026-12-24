'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { createProxy } = require('../lib/proxy');
const { parseConfig } = require('../lib/config');

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));

async function fakeUpstream(replies) {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push({ headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString() || 'null') });
      const reply = replies.shift() || { status: 200, text: '{"ok":true}' };
      res.writeHead(reply.status, { 'content-type': 'application/json' });
      res.end(reply.text);
    });
  });
  const port = await listen(server);
  return { seen, url: `http://127.0.0.1:${port}/v1`, close: () => server.close() };
}

test('a healable reasoning 400 is healed on the primary before any policy failover', async (t) => {
  const primary = await fakeUpstream([
    { status: 200, text: '{"ok":true}' },
    { status: 400, text: '{"error":{"message":"reasoning_content must be passed back","code":"reasoning_content_required"}}' },
    { status: 200, text: '{"ok":true}' },
  ]);
  const backup = await fakeUpstream([{ status: 200, text: '{"ok":true}' }]);
  const config = parseConfig(`
version: 1
port: 0
upstreams:
  ds: { url: "${primary.url}", dialect: deepseek, model: deepseek-flash, fallback: [cc] }
  cc: { url: "${backup.url}", dialect: commandcode, model: deepseek/deepseek-v4.1-flash, retries: 0 }
`);
  const server = createProxy({ getConfig: () => config, getKey: async () => 'backup-key', backoffMs: 1 });
  const port = await listen(server);
  t.after(() => { server.close(); primary.close(); backup.close(); });
  const send = (body) => fetch(`http://127.0.0.1:${port}/ds/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: 'Bearer user-key', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek-flash', reasoning_effort: 'high', messages: [{ role: 'user', content: 'hi' }], ...body }),
  });
  await (await send({})).text();
  primary.seen.length = 0;
  backup.seen.length = 0;
  const res = await send({});
  assert.strictEqual(res.status, 200);
  assert.strictEqual(await res.text(), '{"ok":true}');
  assert.deepStrictEqual(primary.seen.map((r) => r.body.thinking.type), ['enabled', 'disabled']);
  assert.strictEqual(backup.seen.length, 0);
});

test('an empty caller session header does not suppress the derived CommandCode session ID', async (t) => {
  const primary = await fakeUpstream([{ status: 200, text: '{"ok":true}' }]);
  const config = parseConfig(`version: 1\nport: 0\nupstreams:\n  cc: { url: "${primary.url}", dialect: commandcode, model: m, retries: 0 }`);
  const server = createProxy({ getConfig: () => config });
  const port = await listen(server);
  t.after(() => { server.close(); primary.close(); });
  const res = await fetch(`http://127.0.0.1:${port}/cc/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: 'Bearer k', 'x-session-id': '', 'content-type': 'application/json' },
    body: '{"model":"m","messages":[{"role":"user","content":"hi"}]}',
  });
  await res.text();
  assert.match(primary.seen[0].headers['commandcode-session-id'] || '', /^[0-9a-f]{64}$/);
});

test('only listed policy codes fail over, in any error position; unlisted fault codes do not', async (t) => {
  const faults = [
    '{"error":{"message":"bad","code":"unsupported_parameter"}}',
    '{"error":{"message":"bad","code":"unsupported_value"}}',
    '{"error":{"message":"bad","code":"invalid_request"}}',
  ];
  const policyTopLevel = '{"code":"session_id_required","message":"missing session"}';
  const policyType = '{"error":{"type":"session_id_required","message":"missing session"}}';
  const primary = await fakeUpstream([
    { status: 200, text: '{"ok":true}' },
    ...faults.map((text) => ({ status: 400, text })),
    { status: 400, text: policyTopLevel },
    { status: 400, text: policyType },
  ]);
  const backup = await fakeUpstream([{ status: 200, text: '{"ok":true}' }, { status: 200, text: '{"ok":true}' }]);
  const config = parseConfig(`
version: 1
port: 0
upstreams:
  ds: { url: "${primary.url}", dialect: deepseek, model: deepseek-flash, retries: 0, fallback: [cc] }
  cc: { url: "${backup.url}", dialect: commandcode, model: deepseek/deepseek-v4.1-flash, retries: 0 }
`);
  const server = createProxy({ getConfig: () => config, getKey: async () => 'backup-key', backoffMs: 1 });
  const port = await listen(server);
  t.after(() => { server.close(); primary.close(); backup.close(); });
  const send = () => fetch(`http://127.0.0.1:${port}/ds/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: 'Bearer user-key', 'content-type': 'application/json' },
    body: '{"model":"deepseek-flash","messages":[{"role":"user","content":"hi"}]}',
  });
  await (await send()).text();
  for (const text of faults) {
    const res = await send();
    assert.strictEqual(res.status, 400);
    assert.strictEqual(await res.text(), text);
  }
  assert.strictEqual(backup.seen.length, 0);
  const topLevel = await send();
  assert.strictEqual(topLevel.status, 200);
  assert.strictEqual(await topLevel.text(), '{"ok":true}');
  assert.strictEqual(backup.seen.length, 1);
  const type = await send();
  assert.strictEqual(type.status, 200);
  assert.strictEqual(await type.text(), '{"ok":true}');
  assert.strictEqual(backup.seen.length, 2);
});

test('a 400 without an error code, or with the generic invalid_request_error code, is not treated as policy', async (t) => {
  const noCode = { status: 400, text: '{"error":{"message":"bad request"}}' };
  const generic = { status: 400, text: '{"error":{"message":"bad request","type":"invalid_request_error","code":"invalid_request_error"}}' };
  const primary = await fakeUpstream([{ status: 200, text: '{"ok":true}' }, noCode, generic]);
  const backup = await fakeUpstream([{ status: 200, text: '{"ok":true}' }]);
  const config = parseConfig(`
version: 1
port: 0
upstreams:
  ds: { url: "${primary.url}", dialect: deepseek, model: deepseek-flash, retries: 0, fallback: [cc] }
  cc: { url: "${backup.url}", dialect: commandcode, model: deepseek/deepseek-v4.1-flash, retries: 0 }
`);
  const server = createProxy({ getConfig: () => config, getKey: async () => 'backup-key', backoffMs: 1 });
  const port = await listen(server);
  t.after(() => { server.close(); primary.close(); backup.close(); });
  const send = () => fetch(`http://127.0.0.1:${port}/ds/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: 'Bearer user-key', 'content-type': 'application/json' },
    body: '{"model":"deepseek-flash","messages":[{"role":"user","content":"hi"}]}',
  });
  await (await send()).text();
  const first = await send();
  assert.strictEqual(first.status, 400);
  assert.strictEqual(await first.text(), noCode.text);
  const second = await send();
  assert.strictEqual(second.status, 400);
  assert.strictEqual(await second.text(), generic.text);
  assert.strictEqual(backup.seen.length, 0);
});
