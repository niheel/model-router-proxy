'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const Module = require('module');
const { createProxy } = require('../lib/proxy');

const freePort = () => new Promise((resolve) => {
  const s = http.createServer().listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});

async function until(check) {
  for (let i = 0; i < 200 && !check(); i += 1) await new Promise((r) => setTimeout(r, 25));
  assert.ok(check());
}

test('a logged request records its shape but no message text', async (t) => {
  const entries = [];
  const upstream = { name: 'x', url: 'https://models.example/v1', dialect: 'passthrough', retries: 0, timeoutMs: 1000, fallback: [] };
  const proxy = createProxy({
    getConfig: () => ({ upstreams: { x: upstream } }),
    fetchImpl: async () => new Response('{}', { status: 200 }),
    log: (entry) => entries.push(entry),
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => proxy.close());

  await fetch(`http://127.0.0.1:${proxy.address().port}/x/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: 'Bearer k' },
    body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'private text' }, { role: 'tool', content: 'private output' }] }),
  });

  assert.deepStrictEqual([entries[0].messages, entries[0].lastRole], [2, 'tool']);
  assert.doesNotMatch(JSON.stringify(entries), /private/);
});

test('panel lists recent requests newest first and follows the log', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-proxy-home-'));
  const dir = path.join(home, '.agents', 'model-proxy');
  const logFile = path.join(dir, 'proxy.log');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'proxy.yaml'), `version: 1\nport: ${await freePort()}\nupstreams:\n  deepseek: { url: "https://api.deepseek.com/v1" }\n`);
  const logged = (upstream, extra) => fs.appendFileSync(logFile, `${JSON.stringify({ at: new Date().toISOString(), upstream, status: 200, ms: 1200, attempt: 0, ...extra })}\n`);
  logged('first', { effortOut: 'high' });
  logged('second', { status: 429, thinking: 'disabled' });
  const realHome = process.env.HOME;
  process.env.HOME = home;

  let rows = [];
  let provider;
  const vscode = {
    EventEmitter: class {
      constructor() { this.listeners = []; this.event = (f) => this.listeners.push(f); }
      fire() { for (const f of this.listeners) f(); }
      dispose() {}
    },
    TreeItem: class { constructor(label) { this.label = label; } },
    ThemeIcon: class { constructor(id) { this.id = id; } },
    lm: { registerLanguageModelChatProvider: () => ({ dispose() {} }) },
    commands: { registerCommand: () => ({ dispose() {} }) },
    window: {
      registerTreeDataProvider: (id, p) => {
        provider = p;
        p.onDidChangeTreeData(() => { rows = p.getChildren(); });
        return { dispose() {} };
      },
      showInformationMessage() {},
      showWarningMessage() {},
      showErrorMessage() {},
    },
  };
  const load = Module._load;
  Module._load = function stub(request, ...rest) {
    return request === 'vscode' ? vscode : load.call(this, request, ...rest);
  };
  const context = {
    subscriptions: [],
    extension: { packageJSON: { version: 'test' } },
    secrets: { get: async () => undefined },
    globalState: { get: (k, fallback) => fallback, update: async () => {} },
  };
  t.after(() => {
    for (const s of context.subscriptions) s.dispose();
    Module._load = load;
    process.env.HOME = realHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  require('../extension').activate(context);
  const requests = () => rows.slice(rows.findIndex((r) => r.label === 'Recent requests') + 1);
  rows = provider.getChildren();

  assert.match(requests()[0].label, /second$/);
  assert.deepStrictEqual([requests()[0].description, requests()[0].iconPath.id], ['429 · thinking off · 1.2s', 'error']);
  assert.deepStrictEqual([requests()[1].description, requests()[1].iconPath.id], ['200 · high · 1.2s', 'pass']);

  logged('third', {});
  await until(() => /third$/.test(requests()[0]?.label));
});
