'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const vm = require('vm');
const Module = require('module');
const { createProxy } = require('../lib/proxy');
const { parseConfig } = require('../lib/config');
const { summarize } = require('../lib/stats');
const { createCopilot, mapEffort, parseCopilotUsage } = require('../lib/copilot');

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));

async function until(check, ms = 4000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

class Text {
  constructor(value) {
    this.value = value;
  }
}

class Thinking {
  constructor(value) {
    this.value = value;
  }
}

class Data {
  constructor(data, mimeType) {
    this.data = data;
    this.mimeType = mimeType;
  }
}

class ToolCall {
  constructor(callId, name, input) {
    this.callId = callId;
    this.name = name;
    this.input = input;
  }
}

class ToolResult {}

function standinVscode({ target, thinking = true, data = true } = {}) {
  const vscode = {
    LanguageModelTextPart: Text,
    LanguageModelToolCallPart: ToolCall,
    LanguageModelToolResultPart: ToolResult,
    LanguageModelChatMessage: { User: (content) => ({ role: 'user', content }), Assistant: (content) => ({ role: 'assistant', content }) },
    LanguageModelChatToolMode: { Required: 'required' },
    CancellationTokenSource: class {
      constructor() {
        this.token = { isCancellationRequested: false };
      }
      cancel() {
        this.token.isCancellationRequested = true;
      }
      dispose() {}
    },
    lm: { selectChatModels: async () => (target ? [target] : []) },
  };
  if (thinking) vscode.LanguageModelThinkingPart = Thinking;
  if (data) vscode.LanguageModelDataPart = Data;
  return vscode;
}

async function collect(vscode, body = {}, model = 'mai-code-2-flash') {
  const out = [];
  for await (const part of createCopilot(vscode)({ model, body, signal: new AbortController().signal })) out.push(part);
  return out;
}

const usageJson = JSON.stringify({
  prompt_tokens: 100,
  completion_tokens: 30,
  prompt_tokens_details: { cached_tokens: 20 },
  completion_tokens_details: { reasoning_tokens: 5 },
  copilot_usage: { total_nano_aiu: 12345678 },
});

test('effort mapping passes known levels through and maps none, minimal or absent to low', async () => {
  for (const [given, expected] of [['low', 'low'], ['medium', 'medium'], ['high', 'high'], ['xhigh', 'xhigh'], ['max', 'max'], ['none', 'low'], ['minimal', 'low'], [undefined, 'low']]) {
    assert.strictEqual(mapEffort(given), expected);
    const calls = [];
    const target = {
      id: 'mai-code-2-flash',
      sendRequest: async (messages, options) => {
        calls.push({ messages, options });
        return { stream: (async function* stream() { yield new Text('ok'); })() };
      },
    };
    const vscode = standinVscode({ target });
    const body = { messages: [{ role: 'user', content: 'hi' }], ...(given === undefined ? {} : { reasoning_effort: given }) };
    assert.deepStrictEqual(await collect(vscode, body), [{ type: 'text', text: 'ok' }]);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].options.configuration.reasoningEffort, expected);
    assert.deepStrictEqual(calls[0].options.modelOptions, { _enableThinking: true });
    assert.match(calls[0].options.justification, /Copilot/);
  }
});

test('thinking and usage parts are forwarded and empty thinking parts are skipped', async () => {
  const target = {
    id: 'mai-code-2-flash',
    sendRequest: async () => ({
      stream: (async function* stream() {
        yield new Text('hello');
        yield new Thinking('a');
        yield new Thinking('');
        yield new Thinking(['b', 'c']);
        yield new Thinking([]);
        yield new Thinking(undefined);
        yield new Data(Buffer.from(usageJson), 'usage');
        yield new Data(Buffer.from(usageJson), 'image');
        yield new ToolCall('c1', 'run', { n: 1 });
      })(),
    }),
  };
  const out = await collect(standinVscode({ target }));
  assert.deepStrictEqual(out, [
    { type: 'text', text: 'hello' },
    { type: 'thinking', text: 'a' },
    { type: 'thinking', text: 'bc' },
    { type: 'usage', usage: { tokensIn: 100, tokensCached: 20, tokensOut: 30, tokensReasoning: 5, copilotUnits: 0.012345678 } },
    { type: 'tool', id: 'c1', name: 'run', input: { n: 1 } },
  ]);
});

test('undocumented Copilot features degrade silently when missing or changed', async () => {
  const textOnly = {
    id: 'mai-code-2-flash',
    sendRequest: async () => ({
      stream: (async function* stream() {
        yield new Text('still answers');
        yield { unknown: true };
        yield new Data(Buffer.from('not json'), 'usage');
        yield new Data(Buffer.from('{"prompt_tokens":7}'), 'usage');
      })(),
    }),
  };
  const oldApi = await collect(standinVscode({ target: textOnly, thinking: false, data: false }));
  assert.deepStrictEqual(oldApi, [{ type: 'text', text: 'still answers' }]);

  const changed = await collect(standinVscode({ target: textOnly }));
  assert.deepStrictEqual(changed, [
    { type: 'text', text: 'still answers' },
    { type: 'usage', usage: { tokensIn: 7 } },
  ]);
  assert.strictEqual(parseCopilotUsage(Buffer.from('not json')), undefined);
  assert.strictEqual(parseCopilotUsage(Buffer.from('{}')), undefined);
});

test('a failing sendRequest with extra options is retried once without them', async () => {
  const calls = [];
  const target = {
    id: 'mai-code-2-flash',
    sendRequest: async (messages, options) => {
      calls.push(options);
      if (options.configuration || options.modelOptions) throw new Error('unsupported option');
      return { stream: (async function* stream() { yield new Text('recovered'); })() };
    },
  };
  const out = await collect(standinVscode({ target }));
  assert.deepStrictEqual(out, [{ type: 'text', text: 'recovered' }]);
  assert.strictEqual(calls.length, 2);
  assert.ok(calls[0].configuration && calls[0].modelOptions);
  assert.strictEqual('configuration' in calls[1], false);
  assert.strictEqual('modelOptions' in calls[1], false);
  assert.match(calls[1].justification, /Copilot/);
});

test('a failing sendRequest is not retried when the error is not about the options', async () => {
  const calls = [];
  const target = {
    id: 'mai-code-2-flash',
    sendRequest: async (messages, options) => {
      calls.push(options);
      throw Object.assign(new Error('Too many requests'), { code: 'RateLimit' });
    },
  };
  await assert.rejects(collect(standinVscode({ target })), /Too many requests/);
  assert.strictEqual(calls.length, 1);
  assert.ok(calls[0].configuration && calls[0].modelOptions);
});

const sseEvents = (text) => text.split('\n\n').filter(Boolean).map((block) => (block.startsWith('data: ') ? block.slice(6) : block));

async function backupProxy(t, { status = 402, error = { error: { code: 'insufficient_quota' } }, parts, warmup = false } = {}) {
  const seen = [];
  let warm = warmup;
  const provider = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push(JSON.parse(Buffer.concat(chunks).toString() || 'null'));
      if (warm) {
        warm = false;
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end('{}');
      }
      res.writeHead(status, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(error));
    });
  });
  const url = `http://127.0.0.1:${await listen(provider)}/v1`;
  const config = parseConfig(`version: 1\nupstreams:\n  p: { url: "${url}", model: m, retries: 0, copilot-fallback: mai-code-2-flash }`);
  const entries = [];
  const copilotCalls = [];
  const proxy = createProxy({
    getConfig: () => config,
    log: (entry) => entries.push(entry),
    backoffMs: 1,
    copilot: async function* copilot(request) {
      copilotCalls.push(request);
      yield* parts;
    },
  });
  const port = await listen(proxy);
  t.after(() => {
    proxy.closeAllConnections();
    proxy.close();
    provider.close();
  });
  const send = (body = {}) => fetch(`http://127.0.0.1:${port}/p/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: 'Bearer real', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm', stream: true, messages: [{ role: 'user', content: 'secret words' }], ...body }),
  });
  return { send, entries, copilotCalls, seen };
}

const TOOLS = [{ type: 'function', function: { name: 'run', description: '', parameters: { type: 'object' } } }];
const NOTE = '> Answered by mai-code-2-flash (GitHub Copilot): p is out of credit.\n\n';

test('backup note appears first for streamed tool requests only once per user turn', async (t) => {
  const s = await backupProxy(t, { parts: [{ type: 'thinking', text: 'hmm' }, { type: 'text', text: 'hello' }] });
  const response = await s.send({ tools: TOOLS });
  assert.strictEqual(response.status, 200);
  const raw = await response.text();
  const events = sseEvents(raw);
  const json = events.filter((e) => e !== '[DONE]').map((e) => JSON.parse(e));
  const contentDeltas = json.map((c) => c.choices[0]?.delta?.content || '').filter(Boolean);
  assert.strictEqual(contentDeltas[0], NOTE);
  assert.strictEqual(contentDeltas.join(''), `${NOTE}hello`);
  assert.deepStrictEqual(json.filter((c) => c.choices[0]?.delta?.reasoning_content).map((c) => c.choices[0].delta.reasoning_content), ['hmm']);
  assert.strictEqual(events.at(-1), '[DONE]');
  assert.deepStrictEqual(s.copilotCalls.map((c) => c.model), ['mai-code-2-flash']);

  // Same user turn: the history already has the note after the last user message.
  const sameTurn = await s.send({
    tools: TOOLS,
    messages: [
      { role: 'user', content: 'do it' },
      { role: 'assistant', content: [{ type: 'text', text: `${NOTE}hello` }], tool_calls: [{ id: 'c1', type: 'function', function: { name: 'run', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'done' },
    ],
  });
  const sameText = (await sameTurn.text()).split('\n\n').filter((b) => b.startsWith('data: {')).map((b) => JSON.parse(b.slice(6))).map((c) => c.choices[0]?.delta?.content || '').join('');
  assert.strictEqual(sameText, 'hello');

  // Next user turn: the note is added again.
  const nextTurn = await s.send({
    tools: TOOLS,
    messages: [
      { role: 'user', content: 'first' },
      { role: 'assistant', content: `${NOTE}hello` },
      { role: 'user', content: 'again' },
    ],
  });
  const nextText = (await nextTurn.text()).split('\n\n').filter((b) => b.startsWith('data: {')).map((b) => JSON.parse(b.slice(6))).map((c) => c.choices[0]?.delta?.content || '').join('');
  assert.strictEqual(nextText, `${NOTE}hello`);
});

test('backup note says unavailable for outages and appears for plain and non-streamed replies too', async (t) => {
  const down = await backupProxy(t, { status: 503, error: { error: { code: 'overloaded' } }, parts: [{ type: 'text', text: 'ok' }], warmup: true });
  await (await down.send()).text();
  const streamed = await down.send({ tools: TOOLS });
  const note = '> Answered by mai-code-2-flash (GitHub Copilot): p is unavailable.\n\n';
  const streamedText = async (response) => (await response.text()).split('\n\n').filter((b) => b.startsWith('data: {')).map((b) => JSON.parse(b.slice(6))).map((c) => c.choices[0]?.delta?.content || '').join('');
  assert.strictEqual(await streamedText(streamed), `${note}ok`);

  const noTools = await down.send({ stream: true });
  assert.strictEqual(await streamedText(noTools), `${note}ok`);

  const nonStream = await down.send({ stream: false, tools: TOOLS });
  assert.strictEqual((await nonStream.json()).choices[0].message.content, `${note}ok`);

  const nonStreamPlain = await down.send({ stream: false });
  assert.strictEqual((await nonStreamPlain.json()).choices[0].message.content, `${note}ok`);
});

test('backup thinking, usage and log fields are forwarded without message text', async (t) => {
  const usage = { tokensIn: 100, tokensCached: 20, tokensOut: 30, tokensReasoning: 5, copilotUnits: 0.012345678 };
  const s = await backupProxy(t, { parts: [{ type: 'thinking', text: 'a' }, { type: 'thinking', text: 'b' }, { type: 'text', text: 'hello' }, { type: 'usage', usage }] });
  const response = await s.send({ stream: true });
  const raw = await response.text();
  const events = sseEvents(raw);
  assert.strictEqual(events.at(-1), '[DONE]');
  const usageChunk = JSON.parse(events.at(-2));
  assert.deepStrictEqual(usageChunk.choices, []);
  assert.deepStrictEqual(usageChunk.usage, {
    prompt_tokens: 100,
    completion_tokens: 30,
    total_tokens: 130,
    prompt_tokens_details: { cached_tokens: 20 },
    completion_tokens_details: { reasoning_tokens: 5 },
  });
  const json = events.slice(0, -1).map((e) => JSON.parse(e));
  assert.deepStrictEqual(json.filter((c) => c.choices[0]?.delta?.reasoning_content).map((c) => c.choices[0].delta.reasoning_content), ['a', 'b']);
  await until(() => s.entries.some((e) => e.upstream === 'copilot' && e.status === 200 && e.tokensIn === 100));
  const entry = s.entries.find((e) => e.upstream === 'copilot' && e.status === 200);
  assert.deepStrictEqual(
    [entry.tokensIn, entry.tokensCached, entry.tokensOut, entry.tokensReasoning, entry.copilotUnits],
    [100, 20, 30, 5, 0.012345678],
  );
  assert.doesNotMatch(JSON.stringify(s.entries), /secret words|hello/);

  const wholeRes = await s.send({ stream: false });
  const whole = await wholeRes.json();
  assert.strictEqual(whole.choices[0].message.reasoning_content, 'ab');
  assert.strictEqual(whole.choices[0].message.content, `${NOTE}hello`);
  assert.deepStrictEqual(whole.usage.prompt_tokens, 100);
});

test('a backup without thinking or usage still answers with no such fields', async (t) => {
  const s = await backupProxy(t, { parts: [{ type: 'text', text: 'plain' }] });
  const response = await s.send({ stream: true });
  const raw = await response.text();
  assert.doesNotMatch(raw, /reasoning_content|usage/);
  assert.strictEqual(raw.includes('data: [DONE]'), true);
  const whole = await (await s.send({ stream: false })).json();
  assert.strictEqual('reasoning_content' in whole.choices[0].message, false);
  assert.strictEqual('usage' in whole, false);
  await until(() => s.entries.some((e) => e.upstream === 'copilot' && e.status === 200));
  const entry = s.entries.find((e) => e.upstream === 'copilot' && e.status === 200);
  for (const key of ['tokensIn', 'tokensCached', 'tokensOut', 'tokensReasoning', 'copilotUnits']) assert.strictEqual(key in entry, false, key);
});

test('a usage record with no answer returns the provider\'s error, not an empty reply', async (t) => {
  const s = await backupProxy(t, { parts: [{ type: 'usage', usage: { tokensIn: 3, tokensOut: 0 } }] });
  assert.strictEqual((await s.send()).status, 402);
});

test('Copilot units are aggregated separately and never added to the USD estimate', () => {
  const entries = [
    { at: '2026-12-23T12:00:00Z', upstream: 'p', model: 'm', status: 402, tokensIn: 100, tokensOut: 20 },
    { at: '2026-12-23T12:00:01Z', upstream: 'copilot', model: 'mai-code-2-flash', status: 200, tokensIn: 1000, tokensCached: 100, tokensOut: 200, tokensReasoning: 50, copilotUnits: 0.25 },
    { at: '2026-12-23T12:00:02Z', upstream: 'copilot', model: 'mai-code-2', status: 200, tokensIn: 500, tokensOut: 100, copilotUnits: 0.125 },
  ];
  const prices = { p: { input: 1, cachedInput: 1, output: 1 } };
  const { totals, rows } = summarize(entries, { prices });
  assert.strictEqual(totals.copilotUnits, 0.375);
  assert.ok(Math.abs(totals.cost - 0.00012) < 1e-9, `cost ${totals.cost}`);
  const copilot = rows.find((r) => r.upstream === 'copilot');
  assert.strictEqual(copilot.cost, undefined);
  assert.strictEqual(rows.reduce((sum, r) => sum + (r.copilotUnits || 0), 0), 0.375);
});

test('Allow Copilot Backup command sends one tiny request per configured model and the panel shows access', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-proxy-home-'));
  const dir = path.join(home, '.agents', 'model-proxy');
  fs.mkdirSync(dir, { recursive: true });
  const port = await new Promise((resolve) => {
    const s = http.createServer().listen(0, '127.0.0.1', () => {
      const { port: free } = s.address();
      s.close(() => resolve(free));
    });
  });
  fs.writeFileSync(path.join(dir, 'proxy.yaml'), `version: 1\nport: ${port}\nupstreams:\n  a: { url: "https://api.deepseek.com/v1", model: m, copilot-fallback: mai-code-2-flash }\n  b: { url: "https://models.example/v1", model: m, copilot-fallback: mai-code-2 }\n`);
  const logFile = path.join(dir, 'proxy.log');
  fs.writeFileSync(logFile, `${JSON.stringify({ at: new Date().toISOString(), upstream: 'copilot', model: 'mai-code-2-flash', status: 200, ms: 5, totalMs: 5, tokensIn: 10, tokensOut: 5, copilotUnits: 0.5 })}\n`);
  const realHome = process.env.HOME;
  process.env.HOME = home;

  const requested = [];
  const targets = ['mai-code-2-flash', 'mai-code-2'].map((id) => ({
    id,
    family: id,
    sendRequest: async (messages, options) => {
      requested.push({ id, messages, options });
      return { stream: (async function* stream() { yield new Text('ok'); })() };
    },
  }));
  const commands = {};
  const messages = [];
  let provider;
  const vscode = {
    EventEmitter: class { constructor() { this.event = () => {}; } fire() {} dispose() {} },
    Uri: { joinPath: (base, ...parts) => ({ fsPath: path.join(base.fsPath, ...parts) }) },
    lm: { registerLanguageModelChatProvider: () => ({ dispose() {} }), selectChatModels: async () => targets },
    commands: { registerCommand: (id, run) => ((commands[id] = run), { dispose() {} }), executeCommand() {} },
    window: {
      registerWebviewViewProvider: (id, p) => { if (id === 'modelProxy.panel') provider = p; return { dispose() {} }; },
      showInformationMessage: (m) => messages.push(m),
      showWarningMessage: (m) => messages.push(m),
      showErrorMessage: (m) => messages.push(m),
    },
    LanguageModelTextPart: Text,
    LanguageModelChatMessage: { User: (content) => ({ role: 'user', content }) },
    CancellationTokenSource: class { constructor() { this.token = {}; } cancel() {} dispose() {} },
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
    languageModelAccessInformation: { canSendRequest: (target) => target.id === 'mai-code-2-flash' },
  };
  t.after(() => {
    for (const s of context.subscriptions) s.dispose();
    Module._load = load;
    process.env.HOME = realHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  const manifest = require('../package.json');
  const entry = manifest.contributes.commands.find((c) => c.command === 'modelProxy.allowCopilot');
  assert.strictEqual(entry.title, 'Model Proxy: Allow Copilot Backup');
  require('../extension').activate(context);
  const posted = [];
  let receive;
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
  receive({ type: 'ready' });
  await until(() => posted.length && posted.at(-1).copilot && posted.at(-1).copilot.length === 2);
  const data = posted.at(-1);
  assert.deepStrictEqual(data.copilot, [
    { model: 'mai-code-2-flash', allowed: true },
    { model: 'mai-code-2', allowed: false },
  ]);
  assert.strictEqual(data.stats.totals.copilotUnits, 0.5);
  assert.strictEqual(data.stats.totals.cost, undefined);

  await commands['modelProxy.allowCopilot']();
  assert.deepStrictEqual(requested.map((r) => r.id), ['mai-code-2-flash', 'mai-code-2']);
  for (const call of requested) {
    assert.strictEqual(call.messages.length, 1);
    assert.strictEqual(call.messages[0].role, 'user');
    assert.match(call.options.justification, /permission/);
  }
  assert.ok(messages.some((m) => /allowed for mai-code-2-flash, mai-code-2/.test(m)));
});

test('panel renders Copilot units separately from the USD estimate and shows backup access', () => {
  const elements = new Map();
  const makeEl = (id) => {
    const el = {
      id,
      className: '',
      textContent: '',
      title: '',
      hidden: false,
      value: '',
      children: [],
      dataset: {},
      classList: { toggle() {}, add() {} },
      setAttribute() {},
      addEventListener() {},
      append(...nodes) {
        for (const n of nodes) {
          if (n && n.isFragment) this.children.push(...n.children);
          else this.children.push(n);
        }
      },
      replaceChildren(...nodes) {
        this.children = [];
        for (const n of nodes) {
          if (n && n.isFragment) this.children.push(...n.children);
          else this.children.push(n);
        }
      },
    };
    return el;
  };
  for (const id of ['filter', 'summary', 'status', 'list', 'empty', 'more', 'scroll', 'cards', 'note', 'insights-box', 'insights', 'models-body', 'open-settings', 'open-log']) elements.set(id, makeEl(id));
  const posted = [];
  let onMessage;
  const document = {
    getElementById: (id) => elements.get(id),
    querySelectorAll: () => [],
    createElement: (tag) => makeEl(tag),
    createDocumentFragment: () => ({ isFragment: true, children: [], append(...nodes) { this.children.push(...nodes); } }),
  };
  const sandbox = {
    acquireVsCodeApi: () => ({ postMessage: (m) => posted.push(m) }),
    document,
    window: { addEventListener: (type, handler) => { if (type === 'message') onMessage = handler; } },
    setTimeout,
    clearTimeout,
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'media', 'panel.js'), 'utf8'), sandbox);
  onMessage({
    data: {
      type: 'data',
      filter: '',
      range: '24h',
      ranges: [],
      status: { text: 'Running in this window', detail: '127.0.0.1:1', healthy: true },
      upstreams: ['deepseek → https://api.deepseek.com'],
      copilot: [{ model: 'mai-code-2-flash', allowed: true }, { model: 'mai-code-2', allowed: false }],
      entries: [],
      total: 0,
      matched: 0,
      stats: {
        totals: { requests: 1, userTurns: 1, missingTokens: 0, missingPrice: 1, copilotUnits: 1.5, errors: 0, retries: 0 },
        insights: [],
        rows: [{ upstream: 'copilot', model: 'mai-code-2-flash', requests: 1, missingTokens: 0, tokensIn: 10, tokensOut: 5, copilotUnits: 1.5 }],
      },
    },
  });
  const cards = {};
  for (const card of elements.get('cards').children) {
    const label = card.children.find((c) => c.className === 'label');
    const value = card.children.find((c) => c.className === 'value');
    cards[label.textContent] = value.textContent;
  }
  assert.strictEqual(cards['est. cost'], '—');
  assert.strictEqual(cards['Copilot units'], '1.50');
  const statusLines = elements.get('status').children.filter((c) => c.className === 'up').map((c) => c.textContent);
  assert.deepStrictEqual(statusLines, [
    'deepseek → https://api.deepseek.com',
    'Copilot backup mai-code-2-flash: allowed',
    'Copilot backup mai-code-2: not yet',
  ]);
  const rowCells = elements.get('models-body').children[0].children.map((c) => c.textContent);
  assert.strictEqual(rowCells[4], '1.50');
});
