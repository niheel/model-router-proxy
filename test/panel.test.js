'use strict';

// Activates the extension against a stand-in for the VS Code API and opens the
// left-bar webview, which is where status and recent requests are shown.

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

async function until(check) {
  for (let i = 0; i < 200 && !check(); i += 1) await new Promise((r) => setTimeout(r, 25));
  assert.ok(check());
}

test('left-bar panel is a locked-down webview with live status and links', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-proxy-home-'));
  const dir = path.join(home, '.agents', 'model-proxy');
  fs.mkdirSync(dir, { recursive: true });
  const port = await freePort();
  fs.writeFileSync(path.join(dir, 'proxy.yaml'), `version: 1\nport: ${port}\nupstreams:\n  deepseek: { url: "https://api.deepseek.com/v1" }\n`);
  const realHome = process.env.HOME;
  process.env.HOME = home;

  const executed = [];
  let provider;
  const vscode = {
    EventEmitter: class { constructor() { this.event = () => {}; } fire() {} dispose() {} },
    Uri: { joinPath: (base, ...parts) => ({ fsPath: path.join(base.fsPath, ...parts) }) },
    lm: { registerLanguageModelChatProvider: () => ({ dispose() {} }) },
    commands: { registerCommand: () => ({ dispose() {} }), executeCommand: (id) => executed.push(id) },
    window: {
      registerWebviewViewProvider: (id, p) => { if (id === 'modelProxy.panel') provider = p; return { dispose() {} }; },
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
  assert.ok(provider, 'registered for modelProxy.panel');

  const posted = [];
  let receive;
  const view = {
    webview: {
      options: {},
      cspSource: 'vscode-webview:',
      html: '',
      asWebviewUri: (uri) => ({ toString: () => `https://webview.invalid/${path.basename(uri.fsPath)}` }),
      postMessage: (message) => { posted.push(message); return Promise.resolve(true); },
      onDidReceiveMessage: (handler) => { receive = handler; return { dispose() {} }; },
    },
    onDidDispose: () => ({ dispose() {} }),
  };
  provider.resolveWebviewView(view);

  const manifest = require('../package.json');
  assert.strictEqual(manifest.contributes.views.modelProxy.find((v) => v.id === 'modelProxy.panel').type, 'webview');
  for (const file of ['panel.html', 'panel.css', 'panel.js']) assert.ok(fs.existsSync(path.join(context.extensionUri.fsPath, 'media', file)));
  assert.strictEqual(view.webview.options.enableScripts, true);
  assert.strictEqual(view.webview.options.localResourceRoots.length, 1);
  assert.match(view.webview.html, /script-src 'nonce-[^']+';/);
  assert.match(view.webview.html, /https:\/\/webview\.invalid\/panel\.js/);
  assert.doesNotMatch(view.webview.html, /onclick=|onload=/i);

  await until(() => posted.some((m) => m.status.text === 'Running in this window'));
  const data = posted[posted.length - 1];
  assert.strictEqual(data.status.text, 'Running in this window');
  assert.strictEqual(data.status.detail, `127.0.0.1:${port}`);
  assert.deepStrictEqual(data.upstreams, ['deepseek → https://api.deepseek.com']);

  receive({ type: 'command', command: 'toString' });
  assert.deepStrictEqual(executed, []);
  receive({ type: 'command', command: 'log' });
  assert.deepStrictEqual(executed, ['modelProxy.openLog']);
});

test('the refresh button asks the panel to re-read the log right away', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-proxy-home-'));
  const dir = path.join(home, '.agents', 'model-proxy');
  fs.mkdirSync(dir, { recursive: true });
  const port = await freePort();
  fs.writeFileSync(path.join(dir, 'proxy.yaml'), `version: 1\nport: ${port}\nupstreams:\n  deepseek: { url: "https://api.deepseek.com/v1", model: deepseek-flash }\n`);
  const realHome = process.env.HOME;
  process.env.HOME = home;

  let provider;
  const vscode = {
    EventEmitter: class { constructor() { this.event = () => {}; } fire() {} dispose() {} },
    Uri: { joinPath: (base, ...parts) => ({ fsPath: path.join(base.fsPath, ...parts) }) },
    lm: { registerLanguageModelChatProvider: () => ({ dispose() {} }) },
    commands: { registerCommand: () => ({ dispose() {} }), executeCommand: () => {} },
    window: {
      registerWebviewViewProvider: (id, p) => { if (id === 'modelProxy.panel') provider = p; return { dispose() {} }; },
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
  const fresh = () => {
    for (const file of ['../extension', '../lib/service']) delete require.cache[require.resolve(file)];
  };
  fresh();
  t.after(() => {
    for (const s of context.subscriptions) s.dispose();
    Module._load = load;
    fresh();
    process.env.HOME = realHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  require('../extension').activate(context);
  const posted = [];
  let receive;
  const view = {
    webview: {
      options: {},
      cspSource: 'vscode-webview:',
      html: '',
      asWebviewUri: (uri) => ({ toString: () => `https://webview.invalid/${path.basename(uri.fsPath)}` }),
      postMessage: (message) => { posted.push(message); return Promise.resolve(true); },
      onDidReceiveMessage: (handler) => { receive = handler; return { dispose() {} }; },
    },
    onDidDispose: () => ({ dispose() {} }),
  };
  provider.resolveWebviewView(view);
  assert.match(view.webview.html, /id="refresh"/);
  await until(() => posted.some((m) => m.status.text === 'Running in this window'));

  // Most recent 05:00 UTC: off-peak on every day (peak is 01-04/06-10 UTC weekdays)
  // and always inside the panel's default 24-hour range, so the cost is stable.
  const at = new Date();
  at.setUTCHours(5, 0, 0, 0);
  if (at.getTime() > Date.now()) at.setUTCDate(at.getUTCDate() - 1);
  const entry = { at: at.toISOString(), pid: 1, upstream: 'deepseek', model: 'deepseek-flash', status: 200, initiator: 'user', tokensIn: 1000000, tokensCached: 0, tokensOut: 1000000, ms: 100, totalMs: 200 };
  fs.appendFileSync(path.join(dir, 'proxy.log'), `${JSON.stringify(entry)}\n`);
  const before = posted.length;
  receive({ type: 'refresh' });
  assert.strictEqual(posted.length, before + 1, 'refresh posts immediately, without waiting for the log watcher');
  const data = posted[posted.length - 1];
  assert.strictEqual(data.stats.totals.requests, 1);
  assert.ok(Math.abs(data.stats.totals.cost - 0.75) < 1e-9, `cost ${data.stats.totals.cost}`);
});

test('a refresh clicked during a Copilot access check runs the check again when it settles', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-proxy-home-'));
  const dir = path.join(home, '.agents', 'model-proxy');
  fs.mkdirSync(dir, { recursive: true });
  const port = await freePort();
  fs.writeFileSync(path.join(dir, 'proxy.yaml'), `version: 1\nport: ${port}\nupstreams:\n  deepseek: { url: "https://api.deepseek.com/v1", model: deepseek-flash, copilot-fallback: gpt-4o }\n`);
  const realHome = process.env.HOME;
  process.env.HOME = home;

  let provider;
  let checks = 0;
  const releases = [];
  const vscode = {
    EventEmitter: class { constructor() { this.event = () => {}; } fire() {} dispose() {} },
    Uri: { joinPath: (base, ...parts) => ({ fsPath: path.join(base.fsPath, ...parts) }) },
    lm: {
      registerLanguageModelChatProvider: () => ({ dispose() {} }),
      selectChatModels: async () => [{ id: 'gpt-4o', family: 'gpt-4o' }],
    },
    commands: { registerCommand: () => ({ dispose() {} }), executeCommand: () => {} },
    window: {
      registerWebviewViewProvider: (id, p) => { if (id === 'modelProxy.panel') provider = p; return { dispose() {} }; },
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
    languageModelAccessInformation: {
      canSendRequest: () => {
        checks += 1;
        return new Promise((resolve) => { releases.push(resolve); });
      },
    },
  };
  const fresh = () => {
    for (const file of ['../extension', '../lib/service']) delete require.cache[require.resolve(file)];
  };
  fresh();
  t.after(() => {
    for (const s of context.subscriptions) s.dispose();
    Module._load = load;
    fresh();
    process.env.HOME = realHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  require('../extension').activate(context);
  const posted = [];
  let receive;
  const view = {
    webview: {
      options: {},
      cspSource: 'vscode-webview:',
      html: '',
      asWebviewUri: (uri) => ({ toString: () => `https://webview.invalid/${path.basename(uri.fsPath)}` }),
      postMessage: (message) => { posted.push(message); return Promise.resolve(true); },
      onDidReceiveMessage: (handler) => { receive = handler; return { dispose() {} }; },
    },
    onDidDispose: () => ({ dispose() {} }),
  };
  provider.resolveWebviewView(view);
  await until(() => checks === 1);
  const beforeRefresh = posted.length;
  receive({ type: 'refresh' });
  assert.strictEqual(posted.length, beforeRefresh + 1, 'refresh posts immediately while the check is in flight');
  assert.strictEqual(checks, 1);

  releases.shift()(false);
  await until(() => checks === 2);
  const afterFirst = posted.filter((m) => m.type === 'data').at(-1);
  assert.deepStrictEqual(afterFirst.copilot, [{ model: 'gpt-4o', allowed: false }]);
  releases.shift()(true);
  await until(() => {
    const last = posted.filter((m) => m.type === 'data').at(-1);
    return (last?.copilot || []).some((c) => c.model === 'gpt-4o' && c.allowed === true);
  });
  assert.strictEqual(checks, 2);
});
