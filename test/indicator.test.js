'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const Module = require('module');

async function until(check) {
  for (let i = 0; i < 200 && !check(); i += 1) await new Promise((r) => setTimeout(r, 25));
  assert.ok(check());
}

test('status bar warns while the proxy cannot run and clears once it can', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-proxy-home-'));
  const dir = path.join(home, '.agents', 'model-proxy');
  fs.mkdirSync(dir, { recursive: true });
  const blocker = http.createServer((req, res) => res.end('not the proxy'));
  await new Promise((r) => blocker.listen(0, '127.0.0.1', r));
  fs.writeFileSync(path.join(dir, 'proxy.yaml'), `version: 1\nport: ${blocker.address().port}\nupstreams:\n  deepseek: { url: "https://api.deepseek.com/v1" }\n`);
  const realHome = process.env.HOME;
  process.env.HOME = home;

  let item;
  const vscode = {
    EventEmitter: class { constructor() { this.event = () => {}; } fire() {} dispose() {} },
    ThemeColor: class { constructor(id) { this.id = id; } },
    StatusBarAlignment: { Right: 2 },
    lm: { registerLanguageModelChatProvider: () => ({ dispose() {} }) },
    commands: { registerCommand: () => ({ dispose() {} }) },
    window: {
      createStatusBarItem: () => (item = { show() {}, dispose() {} }),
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
    blocker.close();
    Module._load = load;
    process.env.HOME = realHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  require('../extension').activate(context);

  await until(() => item.text.includes('$(warning)'));
  assert.strictEqual(item.backgroundColor.id, 'statusBarItem.errorBackground');
  assert.match(item.tooltip, /another program uses port/);

  blocker.closeAllConnections();
  blocker.close();
  await until(() => item.text.includes('$(plug)'));
  assert.strictEqual(item.backgroundColor, undefined);
});
