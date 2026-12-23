'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { startService } = require('../lib/service');

const until = async (check, ms = 4000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
};

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-proxy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const freePort = () => new Promise((resolve) => {
  const s = http.createServer().listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});

test('a standby instance takes over when the serving one stops', async (t) => {
  const dir = tempDir(t);
  const port = await freePort();
  fs.writeFileSync(path.join(dir, 'proxy.yaml'), `version: 1\nport: ${port}\nupstreams:\n  a: { url: "https://example.invalid/v1" }\n`);
  const first = startService({ dir, retryMs: 50 });
  await until(() => first.status().state === 'serving');
  const second = startService({ dir, retryMs: 50 });
  t.after(() => second.stop());
  await until(() => second.status().state === 'standby');
  first.stop();
  await until(() => second.status().state === 'serving');
});

test('a standalone run gives the port to the extension', async (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'proxy.yaml'), `version: 1\nport: ${await freePort()}\nupstreams:\n  a: { url: "https://example.invalid/v1" }\n`);
  let yielded = false;
  const standalone = startService({ dir, retryMs: 50, standalone: true, onYield: () => (yielded = true) });
  t.after(() => standalone.stop());
  await until(() => standalone.status().state === 'serving');
  const extension = startService({ dir, retryMs: 50 });
  t.after(() => extension.stop());
  await until(() => yielded && extension.status().state === 'serving');
});

test('a broken edit keeps the last good config', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'proxy.yaml');
  fs.writeFileSync(file, `version: 1\nport: ${await freePort()}\nupstreams:\n  a: { url: "https://example.invalid/v1" }\n`);
  const service = startService({ dir, retryMs: 50 });
  t.after(() => service.stop());
  await until(() => service.status().state === 'serving');
  fs.writeFileSync(file, 'version: 2\n');
  await until(() => fs.readFileSync(service.logFile, 'utf8').includes('config-error'));
  assert.deepStrictEqual(service.upstreams(), ['a']);
  assert.strictEqual(service.status().state, 'serving');
});
