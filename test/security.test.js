'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { createHmac } = require('crypto');
const { createProxy } = require('../lib/proxy');
const { parseConfig } = require('../lib/config');
const { startService } = require('../lib/service');

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));

function serve(t, handler) {
  const seen = [];
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers });
      handler(req, res, seen.length);
    });
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return listen(server).then((port) => ({ seen, port, url: `http://127.0.0.1:${port}/v1` }));
}

const answer = (status, body = '{}', headers = {}) => (req, res) => res.writeHead(status, headers).end(body);

async function proxyFor(t, primaryUrl, backupUrl, options = {}) {
  const config = parseConfig(`
version: 1
port: 0
upstreams:
  a: { url: "${primaryUrl}", model: m, retries: 0, fallback: [b] }
  b: { url: "${backupUrl}", model: m2, retries: 0 }
`);
  const asked = [];
  const server = createProxy({ getConfig: () => config, getKey: async (name, origin) => (asked.push([name, origin]), 'backup-key'), ...options });
  const port = await listen(server);
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const send = (extra = {}, key = 'user-key', method = 'POST', path = '/chat/completions') =>
    fetch(`http://127.0.0.1:${port}/a/v1${path}`, { method, headers: { authorization: `Bearer ${key}`, ...extra }, body: method === 'POST' ? '{"model":"m"}' : undefined });
  return { send, asked, port };
}

test('only chat POST and models GET are forwarded', async (t) => {
  const primary = await serve(t, answer(200));
  const backup = await serve(t, answer(200));
  const { send } = await proxyFor(t, primary.url, backup.url);
  assert.strictEqual((await send({}, 'k', 'OPTIONS')).status, 405);
  assert.strictEqual((await send({}, 'k', 'DELETE')).status, 405);
  assert.strictEqual(primary.seen.length, 0);
});

test('a public endpoint cannot make a made-up key eligible for the stored key', async (t) => {
  const primary = await serve(t, (req, res) => res.writeHead(req.method === 'GET' ? 200 : 503).end('{}'));
  const backup = await serve(t, answer(200));
  const { send } = await proxyFor(t, primary.url, backup.url);
  assert.strictEqual((await send({}, 'made-up', 'GET', '/models')).status, 200);
  assert.strictEqual((await send({}, 'made-up')).status, 503);
  assert.strictEqual(backup.seen.length, 0);
});

test('a rejected key loses failover, and the stored key is asked for by destination', async (t) => {
  const statuses = [200, 401, 503, 200, 503];
  const primary = await serve(t, (req, res, n) => res.writeHead(statuses[n - 1]).end('{}'));
  const backup = await serve(t, answer(200));
  const { send, asked } = await proxyFor(t, primary.url, backup.url);
  assert.strictEqual((await send()).status, 200);
  assert.strictEqual((await send()).status, 401);
  assert.strictEqual((await send()).status, 503);
  assert.strictEqual(backup.seen.length, 0);
  assert.strictEqual((await send()).status, 200);
  assert.strictEqual((await send()).status, 200);
  assert.deepStrictEqual(asked, [['b', new URL(backup.url).origin]]);
});

test('headers meant for the primary are not sent to the failover provider', async (t) => {
  const primary = await serve(t, (req, res, n) => res.writeHead(n === 1 ? 200 : 503).end('{}'));
  const backup = await serve(t, answer(200));
  const { send } = await proxyFor(t, primary.url, backup.url);
  const extra = { 'x-api-key': 'primary-only', cookie: 'c=1', 'user-agent': 'copilot' };
  await (await send(extra)).text();
  await (await send(extra)).text();
  assert.strictEqual(primary.seen[0].headers['x-api-key'], 'primary-only');
  assert.strictEqual(primary.seen[0].headers.cookie, undefined);
  const [got] = backup.seen;
  assert.deepStrictEqual([got.headers['x-api-key'], got.headers.cookie, got.headers['user-agent']], [undefined, undefined, 'copilot']);
});

test('redirects are followed on the same site and refused to another', async (t) => {
  const elsewhere = await serve(t, answer(200));
  let location;
  const primary = await serve(t, (req, res) => (req.url === '/v1/moved' ? res.end('{"moved":true}') : res.writeHead(307, { location }).end()));
  const backup = await serve(t, answer(500));
  const { send } = await proxyFor(t, primary.url, backup.url, { getKey: async () => undefined });
  location = '/v1/moved';
  assert.strictEqual(await (await send()).text(), '{"moved":true}');
  location = `${elsewhere.url}/chat/completions`;
  assert.strictEqual((await send()).status, 502);
  assert.strictEqual(elsewhere.seen.length, 0);
});

test('a 304 is passed through and a 302 is refused even on the same site', async (t) => {
  let status = 302;
  const primary = await serve(t, (req, res) => {
    if (req.url === '/v1/moved') return res.end('{"moved":true}');
    if (status === 304) return res.writeHead(304, { etag: '"x"' }).end();
    return res.writeHead(status, { location: '/v1/moved' }).end();
  });
  const backup = await serve(t, answer(500));
  const { send } = await proxyFor(t, primary.url, backup.url, { getKey: async () => undefined });
  assert.strictEqual((await send({}, 'user-key', 'GET', '/models')).status, 502);
  status = 304;
  assert.strictEqual((await send({}, 'user-key', 'GET', '/models')).status, 304);
  assert.strictEqual(primary.seen.filter((s) => s.url === '/v1/moved').length, 0);
});

const until = async (check) => {
  const end = Date.now() + 4000;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
};

test('another program on the port raises an alert even if it claims to be the proxy', async (t) => {
  const impostor = await serve(t, answer(200, '{"name":"model-proxy","proof":"00"}'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-proxy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'proxy.yaml'), `version: 1\nport: ${impostor.port}\nupstreams:\n  a: { url: "https://example.invalid/v1" }\n`, { mode: 0o644 });
  const alerts = [];
  const service = startService({ dir, retryMs: 30, onAlert: (m) => alerts.push(m) });
  t.after(() => service.stop());
  await until(() => service.status().state === 'port-blocked' && alerts.length);
  await new Promise((r) => setTimeout(r, 150));
  assert.strictEqual(alerts.length, 1);
  for (const name of ['proxy.yaml', 'instance-secret', 'proxy.log', 'extension-claim']) {
    assert.strictEqual(fs.statSync(path.join(dir, name)).mode & 0o777, 0o600, name);
  }
});

test('the health check proves the instance holds the local secret', async (t) => {
  const config = parseConfig('version: 1\nport: 0\nupstreams:\n  a: { url: "https://example.invalid/v1" }');
  const prove = (nonce) => createHmac('sha256', 'secret').update(nonce).digest('hex');
  const server = createProxy({ getConfig: () => config, prove });
  const port = await listen(server);
  t.after(() => server.close());
  const nonce = 'ab'.repeat(16);
  const body = await (await fetch(`http://127.0.0.1:${port}/__proxy/health?nonce=${nonce}`)).json();
  assert.strictEqual(body.proof, prove(nonce));
});
