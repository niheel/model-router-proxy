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

test('panel pages through requests, filters them, and follows the log', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-proxy-home-'));
  const dir = path.join(home, '.agents', 'model-proxy');
  const logFile = path.join(dir, 'proxy.log');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'proxy.yaml'), `version: 1\nport: ${await freePort()}\nupstreams:\n  deepseek: { url: "https://api.deepseek.com/v1" }\n`);
  const logged = (upstream, extra) => fs.appendFileSync(logFile, `${JSON.stringify({ at: new Date().toISOString(), upstream, status: 200, ms: 1200, attempt: 0, ...extra })}\n`);
  for (let i = 1; i <= 130; i += 1) {
    if (i === 130) logged('commandcode', { status: 429, attempt: 1, effortOut: 'off', model: 'deepseek/deepseek-v4.1-flash' });
    else if (i % 13 === 0) logged('commandcode', { effortOut: 'high', model: 'deepseek/deepseek-v4.1-flash' });
    else logged('deepseek', { effortOut: 'high', model: 'deepseek-flash' });
  }
  const realHome = process.env.HOME;
  process.env.HOME = home;

  const posted = [];
  let receive;
  let provider;
  const vscode = {
    EventEmitter: class { constructor() { this.event = () => {}; } fire() {} dispose() {} },
    Uri: { joinPath: (base, ...parts) => ({ fsPath: path.join(base.fsPath, ...parts) }) },
    lm: { registerLanguageModelChatProvider: () => ({ dispose() {} }) },
    commands: { registerCommand: () => ({ dispose() {} }) },
    window: {
      registerWebviewViewProvider: (id, p) => { provider = p; return { dispose() {} }; },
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
    extensionUri: { fsPath: path.resolve(__dirname, '..') },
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
  provider.resolveWebviewView({
    webview: {
      options: {},
      cspSource: 'vscode-webview:',
      html: '',
      asWebviewUri: (uri) => ({ toString: () => `https://webview.invalid/${path.basename(uri.fsPath)}` }),
      postMessage: (message) => { posted.push(message); return Promise.resolve(true); },
      onDidReceiveMessage: (handler) => { receive = handler; return { dispose() {} }; },
    },
    onDidDispose: () => ({ dispose() {} }),
  });
  const latest = () => posted[posted.length - 1];
  const ask = (message) => { const before = posted.length; receive(message); return posted.length > before; };

  // First page: 50 newest of 130.
  await until(() => latest().status.text === 'Running in this window');
  let data = latest();
  assert.deepStrictEqual([data.filter, data.total, data.matched, data.entries.length], ['', 130, 130, 50]);
  assert.strictEqual(data.entries[0].upstream, 'commandcode');
  assert.strictEqual(data.entries[0].level, 'error');
  assert.strictEqual(data.entries[0].summary, '429 · thinking off · 1.2s · retry 1');
  assert.match(data.entries[0].detail, /Model: deepseek\/deepseek-v4\.1-flash/);
  assert.strictEqual(data.entries[1].level, 'ok');

  // Scrolling or "Load more" asks for the next 50 until all 130 are shown.
  for (const expected of [100, 130, 130]) {
    assert.ok(ask({ type: 'more' }));
    assert.strictEqual(latest().entries.length, expected);
  }

  // Search looks across all pages, matches every word, and ignores case.
  assert.ok(ask({ type: 'query', filter: 'commandcode THINKING' }));
  data = latest();
  assert.strictEqual(data.filter, 'commandcode THINKING');
  assert.deepStrictEqual([data.total, data.matched, data.entries.length], [130, 1, 1]);
  assert.strictEqual(data.entries[0].summary, '429 · thinking off · 1.2s · retry 1');

  ask({ type: 'query', filter: 'commandcode ok' });
  assert.deepStrictEqual([latest().matched, latest().entries.length], [9, 9]);

  ask({ type: 'query', filter: '429 retry' });
  assert.deepStrictEqual([latest().matched, latest().entries.length], [1, 1]);

  ask({ type: 'query', filter: 'deepseek-flash ok' });
  assert.deepStrictEqual([latest().matched, latest().entries.length], [120, 50]);

  ask({ type: 'more' });
  assert.strictEqual(latest().entries.length, 100);

  ask({ type: 'query', filter: 'nothing-like-this' });
  assert.deepStrictEqual([latest().matched, latest().entries.length], [0, 0]);

  ask({ type: 'query', filter: '' });
  data = latest();
  assert.deepStrictEqual([data.matched, data.entries.length], [130, 50]);

  // A new request in the log shows up on its own.
  logged('newest', { effortOut: 'medium' });
  await until(() => latest().total === 131);
  assert.deepStrictEqual([latest().entries[0].upstream, latest().entries.length], ['newest', 50]);
});
