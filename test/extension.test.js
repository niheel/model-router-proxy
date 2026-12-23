'use strict';

// Activates the extension against a stand-in for the VS Code API, so a startup
// error shows here and not at the next VS Code restart.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const Module = require('module');

const freePort = () => new Promise((resolve) => {
  const s = http.createServer().listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});

test('extension starts the proxy and binds stored keys to their destination', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-proxy-home-'));
  const dir = path.join(home, '.agents', 'model-proxy');
  fs.mkdirSync(dir, { recursive: true });
  const port = await freePort();
  fs.writeFileSync(path.join(dir, 'proxy.yaml'), `version: 1\nport: ${port}\nupstreams:\n  deepseek: { url: "https://api.deepseek.com/v1" }\n  other: { url: "https://models.example/v1" }\n`);
  const realHome = process.env.HOME;
  process.env.HOME = home;

  const commands = {};
  const secrets = new Map();
  const state = new Map();
  const messages = [];
  const vscode = {
    EventEmitter: class { constructor() { this.event = () => {}; } fire() {} dispose() {} },
    lm: { registerLanguageModelChatProvider: () => ({ dispose() {} }) },
    commands: { registerCommand: (id, run) => ((commands[id] = run), { dispose() {} }) },
    window: {
      showQuickPick: async () => 'deepseek',
      showInputBox: async () => ' test-key ',
      showInformationMessage: (m) => messages.push(m),
      showWarningMessage: (m) => messages.push(m),
      showErrorMessage: (m) => messages.push(m),
    },
  };
  const load = Module._load;
  Module._load = function stub(request, ...rest) {
    return request === 'vscode' ? vscode : load.call(this, request, ...rest);
  };
  const context = {
    subscriptions: [],
    extension: { packageJSON: { version: 'test' } },
    secrets: { get: async (k) => secrets.get(k), store: async (k, v) => secrets.set(k, v), delete: async (k) => secrets.delete(k) },
    globalState: { get: (k, fallback) => state.get(k) || fallback, update: async (k, v) => state.set(k, v) },
  };
  t.after(() => {
    for (const s of context.subscriptions) s.dispose();
    Module._load = load;
    process.env.HOME = realHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  require('../extension').activate(context);

  let health;
  for (let i = 0; i < 100 && !health; i += 1) {
    health = await fetch(`http://127.0.0.1:${port}/__proxy/health`).then((r) => r.json()).catch(() => new Promise((r) => setTimeout(r, 25)));
  }
  assert.strictEqual(health.name, 'model-proxy');
  await commands['modelProxy.setKey']();
  assert.deepStrictEqual(JSON.parse(secrets.get('modelProxy.key.deepseek')), { key: 'test-key', origin: 'https://api.deepseek.com' });
  await commands['modelProxy.status']();
  assert.ok(messages.some((m) => /models\.example/.test(m)), 'warns about a new destination');
  assert.ok(messages.some((m) => /serving/.test(m)));
});
