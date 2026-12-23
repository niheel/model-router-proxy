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
