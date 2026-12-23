'use strict';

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

test('left-bar panel refreshes to show live status and upstreams', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-proxy-home-'));
  const dir = path.join(home, '.agents', 'model-proxy');
  fs.mkdirSync(dir, { recursive: true });
  const port = await freePort();
  fs.writeFileSync(path.join(dir, 'proxy.yaml'), `version: 1\nport: ${port}\nupstreams:\n  deepseek: { url: "https://api.deepseek.com/v1" }\n`);
  const realHome = process.env.HOME;
  process.env.HOME = home;

  let provider;
  let rows = [];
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
  assert.ok(provider);
  for (let i = 0; i < 200 && rows[0]?.label !== 'Running in this window'; i += 1) await new Promise((r) => setTimeout(r, 25));

  assert.strictEqual(rows[0].label, 'Running in this window');
  assert.strictEqual(rows[0].description, `127.0.0.1:${port}`);
  assert.deepStrictEqual([rows[1].label, rows[1].description], ['deepseek', 'https://api.deepseek.com']);
});
