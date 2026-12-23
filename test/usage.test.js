'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const Module = require('module');
const { createProxy } = require('../lib/proxy');
const { parseConfig } = require('../lib/config');
const { summarize } = require('../lib/stats');

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

async function until(check, ms = 4000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function proxyWithUpstream(t, handler, entryHeaders = {}) {
  const upstream = http.createServer(handler);
  const upPort = await listen(upstream);
  const logs = [];
  const upstreamConfig = { name: 'ds', url: `http://127.0.0.1:${upPort}/v1`, dialect: 'passthrough', retries: 0, timeoutMs: 2000, fallback: [] };
  const proxy = createProxy({ getConfig: () => ({ upstreams: { ds: upstreamConfig } }), log: (entry) => logs.push(entry) });
  const port = await listen(proxy);
  t.after(() => {
    proxy.closeAllConnections();
    proxy.close();
    upstream.closeAllConnections();
    upstream.close();
  });
  const send = (body, headers = {}) => fetch(`http://127.0.0.1:${port}/ds/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: 'Bearer user-key', 'content-type': 'application/json', ...entryHeaders, ...headers },
    body: JSON.stringify(body),
  });
  return { logs, send, port };
}

test('usage is captured from a split SSE stream without changing the client reply', async (t) => {
  const sse = [
    'data: {"choices":[{"delta":{"content":"SECRET-REPLY"}}]}\n\n',
    'data: {"choices":[],"usage":{"prompt_tokens":1200,"prompt_tokens_details":{"cached_tokens":300},"completion_tokens":450,"completion_tokens_details":{"reasoning_tokens":90}}}\n\n',
    'data: [DONE]\n\n',
  ].join('');
  const pieces = [];
  for (let i = 0; i < sse.length; i += 9) pieces.push(sse.slice(i, i + 9));
  const { logs, send } = await proxyWithUpstream(t, (req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      let index = 0;
      const write = () => {
        if (index >= pieces.length) return res.end();
        res.write(pieces[index++]);
        return setTimeout(write, 1);
      };
      write();
    });
  }, { 'x-initiator': 'user', 'x-interaction-type': 'chat.turn-1' });

  const res = await send({ model: 'deepseek-flash', stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'SECRET-PROMPT' }] });
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.headers.get('content-type'), 'text/event-stream');
  assert.strictEqual(await res.text(), sse);

  await until(() => logs.some((entry) => entry.tokensIn === 1200));
  const logged = logs.filter((entry) => entry.status === 200);
  assert.strictEqual(logged.length, 1);
  const [entry] = logged;
  assert.deepStrictEqual(
    [entry.tokensIn, entry.tokensCached, entry.tokensOut, entry.tokensReasoning],
    [1200, 300, 450, 90],
  );
  assert.strictEqual(entry.initiator, 'user');
  assert.strictEqual(entry.interaction, 'chat.turn-1');
  assert.strictEqual(typeof entry.ms, 'number');
  assert.strictEqual(typeof entry.totalMs, 'number');
  assert.ok(entry.totalMs >= entry.ms);
  assert.doesNotMatch(JSON.stringify(logs), /SECRET-PROMPT|SECRET-REPLY|user-key/);
});

test('usage is captured from a non-stream body and unsafe header labels are dropped', async (t) => {
  const reply = JSON.stringify({
    choices: [{ message: { content: 'SECRET-REPLY' } }],
    usage: { prompt_tokens: 10, prompt_cache_hit_tokens: 4, completion_tokens: 7, reasoning_tokens: 3 },
  });
  const { logs, send } = await proxyWithUpstream(t, (req, res) => {
    req.resume();
    req.on('end', () => res.writeHead(200, { 'content-type': 'application/json' }).end(reply));
  }, { 'x-initiator': 'bad value!', 'x-interaction-type': 'agent_turn.2' });

  const res = await send({ model: 'm', messages: [{ role: 'user', content: 'SECRET-PROMPT' }] });
  assert.strictEqual(await res.text(), reply);
  await until(() => logs.some((entry) => entry.tokensIn === 10));
  const [entry] = logs.filter((e) => e.status === 200);
  assert.deepStrictEqual([entry.tokensIn, entry.tokensCached, entry.tokensOut, entry.tokensReasoning], [10, 4, 7, 3]);
  assert.strictEqual('initiator' in entry, false);
  assert.strictEqual(entry.interaction, 'agent_turn.2');
  assert.doesNotMatch(JSON.stringify(logs), /SECRET-PROMPT|SECRET-REPLY|user-key/);
});

test('broken and client-aborted streams still write their request entry', async (t) => {
  const broken = await proxyWithUpstream(t, (req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"a":1}\n\n');
      setTimeout(() => res.destroy(), 15);
    });
  });
  await assert.rejects(async () => (await broken.send({ stream: true })).text());
  await until(() => broken.logs.some((entry) => entry.status === 'stream-broken') && broken.logs.some((entry) => entry.status === 200));
  assert.ok(broken.logs.some((entry) => entry.status === 'stream-broken'));
  const brokenEntry = broken.logs.find((entry) => entry.status === 200);
  assert.strictEqual(typeof brokenEntry.totalMs, 'number');

  const hanging = await proxyWithUpstream(t, (req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"a":1}\n\n');
    });
  });
  const abort = new AbortController();
  const res = await fetch(`http://127.0.0.1:${hanging.port}/ds/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: 'Bearer k', 'content-type': 'application/json' },
    body: '{"stream":true}',
    signal: abort.signal,
  });
  await res.body.getReader().read();
  abort.abort();
  await until(() => hanging.logs.some((entry) => entry.status === 200));
  assert.strictEqual(typeof hanging.logs.find((entry) => entry.status === 200).totalMs, 'number');
});

test('old configs load unchanged and the DeepSeek default price is applied only to deepseek-flash', () => {
  const old = parseConfig('version: 1\nport: 0\nupstreams:\n  a: { url: "https://models.example/v1", model: m }\n  ds: { url: "https://api.deepseek.com/v1", model: deepseek-flash }\n');
  assert.strictEqual(old.upstreams.a.price, undefined);
  assert.deepStrictEqual(old.upstreams.ds.price, { input: 0.15, cachedInput: 0.003, output: 0.6, peakMultiplier: 2 });
  assert.strictEqual(old.upstreams.ds.priceModel, 'deepseek-flash');

  const otherModel = parseConfig('version: 1\nport: 0\nupstreams:\n  ds: { url: "https://api.deepseek.com/v1", model: other }\n');
  assert.strictEqual(otherModel.upstreams.ds.price, undefined);

  const overridden = parseConfig('version: 1\nport: 0\nupstreams:\n  ds:\n    url: "https://api.deepseek.com/v1"\n    model: deepseek-flash\n    price: { input: 1, cached-input: 0.5, output: 2, peak-multiplier: 2.5 }\n');
  assert.deepStrictEqual(overridden.upstreams.ds.price, { input: 1, cachedInput: 0.5, output: 2, peakMultiplier: 2.5 });

  const withoutPeak = parseConfig('version: 1\nport: 0\nupstreams:\n  ds:\n    url: "https://models.example/v1"\n    price: { input: 1, cached-input: 0.5, output: 2 }\n');
  assert.deepStrictEqual(withoutPeak.upstreams.ds.price, { input: 1, cachedInput: 0.5, output: 2, peakMultiplier: 1 });

  assert.throws(() => parseConfig('version: 1\nport: 0\nupstreams:\n  a:\n    url: "https://models.example/v1"\n    price: { input: -1, cached-input: 0, output: 1 }\n'), /non-negative/);
});

test('built-in list prices apply to matching endpoint and model only', () => {
  const config = parseConfig(`version: 1
port: 0
upstreams:
  cc-ds: { url: "https://api.commandcode.ai/provider/v1", model: "deepseek/deepseek-v4.1-flash" }
  cc-glm: { url: "https://api.commandcode.ai/provider/v1", model: "z-ai/glm-5.3-flash" }
  glm-54: { url: "https://api.z.ai/api/coding/paas/v4", model: "glm-5.4" }
  glm-53: { url: "https://api.z.ai/api/coding/paas/v4", model: "glm-5.3" }
  glm-53-flash: { url: "https://api.z.ai/api/coding/paas/v4", model: "glm-5.3-flash" }
  qwen-max: { url: "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1", model: "qwen4-max" }
  qwen-flash: { url: "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1", model: "qwen3.8-flash" }
  unknown-model: { url: "https://api.z.ai/api/coding/paas/v4", model: "glm-4.5" }
  other-host: { url: "https://models.example/v1", model: "qwen4-max" }
  proto-model: { url: "https://api.z.ai/api/coding/paas/v4", model: "toString" }
`);
  const price = (name) => config.upstreams[name].price;
  const model = (name) => config.upstreams[name].priceModel;
  assert.deepStrictEqual(price('cc-ds'), { input: 0.15, cachedInput: 0.003, output: 0.6, peakMultiplier: 2 });
  assert.deepStrictEqual(price('cc-glm'), { input: 0.15, cachedInput: 0.03, output: 0.5, peakMultiplier: 1 });
  assert.deepStrictEqual(price('glm-54'), { input: 1.4, cachedInput: 0.26, output: 4.4, peakMultiplier: 1 });
  assert.deepStrictEqual(price('glm-53'), { input: 1.4, cachedInput: 0.26, output: 4.4, peakMultiplier: 1 });
  assert.deepStrictEqual(price('glm-53-flash'), { input: 0.15, cachedInput: 0.03, output: 0.5, peakMultiplier: 1 });
  assert.deepStrictEqual(price('qwen-max'), { input: 1.5, cachedInput: 0.075, output: 4.5, peakMultiplier: 1 });
  assert.deepStrictEqual(price('qwen-flash'), { input: 0.15, cachedInput: 0.016, output: 0.47, peakMultiplier: 1 });
  assert.strictEqual(price('unknown-model'), undefined);
  assert.strictEqual(price('other-host'), undefined);
  assert.strictEqual(price('proto-model'), undefined);
  assert.strictEqual(model('proto-model'), undefined);
  assert.strictEqual(model('qwen-max'), 'qwen4-max');
});

test('summarize counts usage, latency, errors, recovery and cost with peak pricing', () => {
  const prices = {
    'deepseek/deepseek-flash': { input: 1, 'cached-input': 0.1, output: 2, 'peak-multiplier': 2 },
  };
  const at = (time) => new Date(time).toISOString();
  const entries = [
    { at: at('2026-12-23T02:00:00Z'), upstream: 'deepseek', model: 'deepseek-flash', status: 200, initiator: 'user', tokensIn: 1000, tokensCached: 200, tokensOut: 500, tokensReasoning: 100, ms: 100, totalMs: 300 },
    { at: at('2026-12-23T05:00:00Z'), upstream: 'deepseek', model: 'deepseek-flash', status: 503, attempt: 1, healed: true, ms: 250 },
    { at: at('2026-12-23T05:00:00Z'), upstream: 'commandcode', model: 'other-model', status: 200, initiator: 'user', failover: true, tokensIn: 2000, tokensCached: 0, tokensOut: 1000, tokensReasoning: 0, ms: 450 },
  ];
  const { totals, rows, insights } = summarize(entries, { prices });

  assert.strictEqual(totals.requests, 3);
  assert.strictEqual(totals.userTurns, 2);
  assert.strictEqual(totals.errors, 1);
  assert.strictEqual(totals.retries, 1);
  assert.strictEqual(totals.failovers, 1);
  assert.strictEqual(totals.repairs, 1);
  assert.deepStrictEqual([totals.tokensIn, totals.tokensCached, totals.tokensOut, totals.tokensReasoning], [3000, 200, 1500, 100]);
  assert.ok(Math.abs(totals.cachedPct - 200 / 3000 * 100) < 1e-9);
  assert.ok(Math.abs(totals.reasoningPct - 100 / 1500 * 100) < 1e-9);
  assert.deepStrictEqual([totals.p50, totals.p95], [300, 450]);
  assert.ok(Math.abs(totals.cost - 0.00364) < 1e-12);
  assert.ok(Math.abs(totals.costAtPeak - 0.00364) < 1e-12);
  assert.strictEqual(totals.missingTokens, 1);
  assert.strictEqual(totals.missingPrice, 1);

  const ds = rows.find((row) => row.upstream === 'deepseek');
  assert.deepStrictEqual([ds.requests, ds.errors, ds.tokensIn, ds.p50], [2, 1, 1000, 250]);
  assert.ok(Math.abs(ds.cost - 0.00364) < 1e-12);
  const cc = rows.find((row) => row.upstream === 'commandcode');
  assert.strictEqual(cc.cost, undefined);

  const noPrice = summarize(entries, { prices: {} });
  assert.strictEqual(noPrice.totals.cost, undefined, 'unknown price is never zero');
  assert.strictEqual(noPrice.totals.missingPrice, 2);

  const offPeakOnly = summarize([entries[0]], { prices: { deepseek: { input: 1, cachedInput: 0.1, output: 2, peakMultiplier: 1 } } });
  assert.ok(Math.abs(offPeakOnly.totals.cost - 0.00182) < 1e-12, 'peak applies only when peak-multiplier > 1');

  const weekend = summarize([{ ...entries[0], at: at('2026-12-26T02:00:00Z') }], { prices: { deepseek: { input: 1, cachedInput: 0.1, output: 2, peakMultiplier: 2 } } });
  assert.ok(Math.abs(weekend.totals.cost - 0.00182) < 1e-12, 'no peak on Saturday');
  assert.ok(insights.some((text) => /off-peak/.test(text)));
});

test('summarize filters by since and handles empty results', () => {
  const base = { upstream: 'a', status: 200, ms: 100 };
  const entries = [
    { ...base, at: '2026-12-23T10:00:00Z' },
    { ...base, at: '2026-12-22T10:00:00Z' },
  ];
  assert.strictEqual(summarize(entries, { since: '2026-12-23T00:00:00Z' }).totals.requests, 1);
  assert.strictEqual(summarize(entries, { since: new Date('2026-12-23T00:00:00Z') }).totals.requests, 1);
  assert.strictEqual(summarize(entries, { since: Date.parse('2026-12-23T00:00:00Z') }).totals.requests, 1);
  assert.strictEqual(summarize(entries, {}).totals.requests, 2);
  const empty = summarize([], {});
  assert.deepStrictEqual([empty.totals.requests, empty.totals.cost, empty.totals.p50, empty.rows.length, empty.insights.length], [0, undefined, undefined, 0, 0]);
});

test('insights follow the five rules and are capped at four', () => {
  const prices = { ds: { input: 1, cachedInput: 0.1, output: 2, peakMultiplier: 2 } };
  const offPeak = '2026-12-23T05:00:00Z';
  const peak = '2026-12-23T02:00:00Z';
  const entry = (extra = {}) => ({ at: offPeak, upstream: 'ds', model: 'm', status: 200, tokensIn: 1000, tokensCached: 100, tokensOut: 1000, tokensReasoning: 100, ms: 100, ...extra });

  const cache = summarize(Array.from({ length: 10 }, () => entry({ tokensOut: 10, tokensReasoning: 0 })), { prices });
  assert.ok(cache.insights.some((text) => /Keep a chat on one model/.test(text)));

  const avg = summarize([entry({ tokensIn: 150000, tokensCached: 0, tokensOut: 10, tokensReasoning: 0 })], { prices });
  assert.ok(avg.insights.some((text) => /new chat for a new task/.test(text)));

  const reasoning = summarize([entry({ tokensOut: 1000, tokensReasoning: 700 })], { prices });
  assert.ok(reasoning.insights.some((text) => /low or medium effort/.test(text)));

  const noisy = summarize([
    ...Array.from({ length: 9 }, () => entry({ upstream: 'noisy', tokensOut: 10, tokensReasoning: 0 })),
    entry({ upstream: 'noisy', status: 429, tokensOut: 10, tokensReasoning: 0 }),
  ], { prices });
  assert.ok(noisy.insights.some((text) => /noisy/.test(text) && /429/.test(text)));

  const peakHeavy = summarize([
    entry({ at: peak, tokensIn: 1000, tokensCached: 0, tokensOut: 1000, tokensReasoning: 0 }),
    entry({ at: offPeak, tokensIn: 1000, tokensCached: 0, tokensOut: 1000, tokensReasoning: 0 }),
  ], { prices });
  assert.ok(peakHeavy.insights.some((text) => /off-peak/.test(text)));

  const offPeakHeavy = summarize([
    entry({ at: peak, tokensIn: 10, tokensCached: 0, tokensOut: 10, tokensReasoning: 0 }),
    entry({ at: offPeak, tokensIn: 1000, tokensCached: 0, tokensOut: 1000, tokensReasoning: 0 }),
  ], { prices });
  assert.strictEqual(offPeakHeavy.insights.some((text) => /off-peak/.test(text)), false);

  const all = summarize([
    ...Array.from({ length: 9 }, () => entry({ at: peak, upstream: 'ds', tokensIn: 200000, tokensCached: 0, tokensOut: 1000, tokensReasoning: 800 })),
    entry({ at: peak, upstream: 'ds', status: 503, tokensIn: 200000, tokensCached: 0, tokensOut: 1000, tokensReasoning: 800 }),
  ], { prices });
  assert.strictEqual(all.insights.length, 4);
  for (const text of all.insights) assert.match(text, /\. .+\.$/);
});

const freePort = () => new Promise((resolve) => {
  const s = http.createServer().listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});

test('the panel range selector filters cards, table, insights and the request list', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-proxy-home-'));
  const dir = path.join(home, '.agents', 'model-proxy');
  const logFile = path.join(dir, 'proxy.log');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'proxy.yaml'), `version: 1\nport: ${await freePort()}\nupstreams:\n  deepseek:\n    url: "https://api.deepseek.com/v1"\n    model: deepseek-flash\n    price: { input: 0.15, cached-input: 0.003, output: 0.6 }\n`);
  const ago = (ms) => new Date(Date.now() - ms).toISOString();
  const logged = (at, extra) => fs.appendFileSync(logFile, `${JSON.stringify({ at, upstream: 'deepseek', model: 'deepseek-flash', status: 200, ms: 100, totalMs: 200, attempt: 0, tokensIn: 100, tokensOut: 20, ...extra })}\n`);
  logged(ago(10 * 60 * 1000), { initiator: 'user' });
  logged(ago(2 * 60 * 60 * 1000));
  logged(ago(3 * 24 * 60 * 60 * 1000));
  logged(ago(10 * 24 * 60 * 60 * 1000));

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
  await until(() => latest() && latest().status && latest().status.text === 'Running in this window');

  let data = latest();
  assert.strictEqual(data.range, '24h');
  assert.deepStrictEqual([data.total, data.matched, data.entries.length, data.stats.totals.requests], [2, 2, 2, 2]);
  assert.strictEqual(data.stats.totals.userTurns, 1);
  assert.ok(Math.abs(data.stats.totals.cost - 2 * ((100 * 0.15 + 20 * 0.6) / 1e6)) < 1e-12);
  assert.strictEqual(data.stats.rows[0].upstream, 'deepseek');
  assert.strictEqual(typeof data.entries[0].tokensIn, 'number');
  assert.strictEqual(typeof data.entries[0].detail, 'string');

  for (const [range, total] of [['1h', 1], ['7d', 3], ['all', 4]]) {
    receive({ type: 'range', range });
    data = latest();
    assert.strictEqual(data.range, range);
    assert.deepStrictEqual([data.total, data.stats.totals.requests, data.entries.length], [total, total, total]);
  }

  receive({ type: 'query', filter: 'deepseek', range: '1h' });
  data = latest();
  assert.deepStrictEqual([data.range, data.total, data.matched], ['1h', 1, 1]);
});
