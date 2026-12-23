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

test('known origins follow the config, so a removed site warns again if it returns', async (t) => {
  const warnings = [];
  const vscode = { window: { showWarningMessage: (m) => warnings.push(m) } };
  const load = Module._load;
  Module._load = function stub(request, ...rest) {
    return request === 'vscode' ? vscode : load.call(this, request, ...rest);
  };
  delete require.cache[require.resolve('../extension')];
  t.after(() => {
    Module._load = load;
    delete require.cache[require.resolve('../extension')];
  });
  const { watchOrigins } = require('../extension');
  const state = new Map();
  const context = { globalState: { get: (k, fallback) => state.get(k) || fallback, update: async (k, v) => { await new Promise((r) => setTimeout(r, 5)); state.set(k, v); } } };
  const watch = watchOrigins(context);
  const a = 'https://a.example';
  const b = 'https://b.example';
  await Promise.all([watch({ a, b }), watch({ a })]);
  assert.deepStrictEqual(state.get('modelProxy.knownOrigins'), ['https://api.deepseek.com', 'https://api.commandcode.ai', a]);
  assert.strictEqual(warnings.length, 1);
  assert.match(warnings[0], /a\.example.*b\.example/);
  await watch({ a, b });
  assert.strictEqual(warnings.length, 2);
  assert.match(warnings[1], /b\.example/);
  assert.doesNotMatch(warnings[1], /a\.example/);
});

test('family shorthand picks the same newest model whatever order the API lists them in', async (t) => {
  const list = [
    { vendor: 'copilot', id: 'claude-sonnet-4', name: 'Claude Sonnet 4', family: 'claude-sonnet-4' },
    { vendor: 'copilot', id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', family: 'claude-sonnet-4.6' },
    { vendor: 'copilot', id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', family: 'claude-sonnet-4.5' },
    { vendor: 'copilot', id: 'claude-sonnet-4-6-alias', name: 'Claude Sonnet 4.6 Alias', family: 'claude-sonnet-4.6' },
  ];
  let models = list;
  const vscode = { lm: { selectChatModels: async () => models } };
  const load = Module._load;
  Module._load = function stub(request, ...rest) {
    return request === 'vscode' ? vscode : load.call(this, request, ...rest);
  };
  delete require.cache[require.resolve('../extension')];
  t.after(() => {
    Module._load = load;
    delete require.cache[require.resolve('../extension')];
  });
  const { resolveTarget } = require('../extension');
  assert.strictEqual((await resolveTarget('sonnet')).id, 'claude-sonnet-4-6');
  models = [...list].reverse();
  assert.strictEqual((await resolveTarget('sonnet')).id, 'claude-sonnet-4-6');
});
