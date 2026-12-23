'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { createProxy } = require('../lib/proxy');
const { parseConfig } = require('../lib/config');
const { createCopilot } = require('../lib/copilot');

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));

async function setup(t, { status, error, parts = [{ type: 'text', text: 'from copilot' }], copilotFails = false }) {
  const provider = http.createServer((req, res) => {
    res.writeHead(req.headers.authorization === 'Bearer real' ? status : 401, { 'content-type': 'application/json' });
    res.end(JSON.stringify(req.headers.authorization === 'Bearer real' ? error : { error: { code: 'invalid_api_key' } }));
  });
  const url = `http://127.0.0.1:${await listen(provider)}/v1`;
  const config = parseConfig(`version: 1\nupstreams:\n  p: { url: "${url}", model: m, retries: 0, copilot-fallback: mai-code-2-flash }`);
  const calls = [];
  const entries = [];
  const proxy = createProxy({
    getConfig: () => config,
    log: (entry) => entries.push(entry),
    backoffMs: 1,
    copilot: async function* copilot(request) {
      calls.push(request.model);
      if (copilotFails) throw new Error('no consent');
      yield* parts;
    },
  });
  const port = await listen(proxy);
  t.after(() => {
    proxy.close();
    provider.close();
  });
  const send = (key = 'real', body = {}) => fetch(`http://127.0.0.1:${port}/p/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}` },
    body: JSON.stringify({ model: 'm', stream: true, messages: [{ role: 'user', content: 'secret words' }], ...body }),
  });
  return { send, calls, entries };
}

const events = async (response) => (await response.text()).split('\n\n').filter((l) => l.startsWith('data: {')).map((l) => JSON.parse(l.slice(6)));

test('each provider\'s out-of-credit error switches to Copilot, even on the first request', async (t) => {
  const cases = [
    [402, { error: { message: 'Insufficient Balance' } }],
    [429, { error: { code: '1113', message: 'Insufficient balance' } }],
    [429, { error: { code: 'insufficient_quota' } }],
    [400, { code: 'Arrearage', message: 'Access denied' }],
    [403, { error: { code: 'AllocationQuota.FreeTierOnly' } }],
  ];
  for (const [status, error] of cases) {
    const s = await setup(t, { status, error });
    const response = await s.send();
    assert.strictEqual(response.status, 200, `${status} ${JSON.stringify(error)}`);
    const chunks = await events(response);
    assert.strictEqual(chunks.map((c) => c.choices[0].delta.content || '').join(''), '> Answered by mai-code-2-flash (GitHub Copilot): p is out of credit.\n\nfrom copilot');
    assert.strictEqual(chunks.at(-1).choices[0].finish_reason, 'stop');
    assert.deepStrictEqual(s.calls, ['mai-code-2-flash']);
    assert.deepStrictEqual(s.entries.filter((e) => e.upstream === 'copilot').map((e) => [e.status, e.failover]), [[200, true]]);
    assert.doesNotMatch(JSON.stringify(s.entries), /secret words|from copilot/);
  }
});

test('a made-up key, or an ordinary client error, never spends Copilot credits', async (t) => {
  const s = await setup(t, { status: 400, error: { error: { code: 'invalid_request', message: 'quota Arrearage' } } });
  assert.strictEqual((await s.send('made-up')).status, 401);
  assert.strictEqual((await s.send()).status, 400);
  assert.deepStrictEqual(s.calls, []);
});

test('Copilot tool calls come back in chat-completions form', async (t) => {
  const s = await setup(t, { status: 402, error: {}, parts: [{ type: 'tool', id: 'c1', name: 'run', input: { cmd: 'ls' } }] });
  const chunks = await events(await s.send());
  const toolChunk = chunks.find((c) => c.choices[0].delta.tool_calls);
  assert.deepStrictEqual(toolChunk.choices[0].delta.tool_calls, [{ index: 0, id: 'c1', type: 'function', function: { name: 'run', arguments: '{"cmd":"ls"}' } }]);
  assert.strictEqual(chunks.at(-1).choices[0].finish_reason, 'tool_calls');
  const whole = await (await s.send('real', { stream: false })).json();
  assert.strictEqual(whole.choices[0].message.tool_calls[0].function.name, 'run');
});

test('if Copilot also fails, the provider\'s own error is returned', async (t) => {
  const s = await setup(t, { status: 402, error: { error: { message: 'Insufficient Balance' } }, copilotFails: true });
  const response = await s.send();
  assert.strictEqual(response.status, 402);
  assert.match(await response.text(), /Insufficient Balance/);
});

test('a rejected backup key still leaves Copilot as the last resort', async (t) => {
  const provider = http.createServer((req, res) => {
    res.writeHead(req.url.startsWith('/a/') ? 402 : 401, { 'content-type': 'application/json' });
    res.end('{}');
  });
  const base = `http://127.0.0.1:${await listen(provider)}`;
  const config = parseConfig(`version: 1\nupstreams:\n  a: { url: "${base}/a", model: m, retries: 0, fallback: [b], copilot-fallback: c }\n  b: { url: "${base}/b", model: m, retries: 0 }`);
  const proxy = createProxy({
    getConfig: () => config,
    getKey: async () => 'stale',
    copilot: async function* copilot() { yield { type: 'text', text: 'ok' }; },
  });
  const port = await listen(proxy);
  t.after(() => {
    proxy.close();
    provider.close();
  });
  const response = await fetch(`http://127.0.0.1:${port}/a/v1/chat/completions`, { method: 'POST', headers: { authorization: 'Bearer real' }, body: '{"model":"m"}' });
  assert.strictEqual((await response.json()).choices[0].message.content, '> Answered by c (GitHub Copilot): a is out of credit.\n\nok');
});

test('history with tool steps is translated for the Language Model API', async () => {
  class Part { constructor(...args) { this.args = args; } }
  class Text extends Part { get value() { return this.args[0]; } }
  class Call extends Part {}
  let sent;
  const vscode = {
    LanguageModelTextPart: Text,
    LanguageModelToolCallPart: Call,
    LanguageModelToolResultPart: class extends Part {},
    LanguageModelChatMessage: { User: (content) => ({ role: 'user', content }), Assistant: (content) => ({ role: 'assistant', content }) },
    CancellationTokenSource: class { constructor() { this.token = {}; } cancel() {} dispose() {} },
    lm: {
      selectChatModels: async () => [{
        id: 'mai-code-2-flash',
        sendRequest: async (messages, options) => {
          sent = { messages, options };
          return { stream: (async function* stream() { yield new Text('ok'); })() };
        },
      }],
    },
  };
  const body = {
    tools: [{ type: 'function', function: { name: 'run', parameters: { type: 'object' } } }],
    messages: [
      { role: 'system', content: 'rules' },
      { role: 'user', content: [{ type: 'text', text: 'go' }] },
      { role: 'assistant', content: null, tool_calls: [{ id: 'a', function: { name: 'run', arguments: '{"n":1}' } }, { id: 'b', function: { name: 'run', arguments: 'not json' } }] },
      { role: 'tool', tool_call_id: 'a', content: 'one' },
      { role: 'tool', tool_call_id: 'b', content: 'two' },
    ],
  };
  const out = [];
  for await (const part of createCopilot(vscode)({ model: 'mai-code-2-flash', body, signal: new AbortController().signal })) out.push(part);

  assert.deepStrictEqual(out, [{ type: 'text', text: 'ok' }]);
  assert.deepStrictEqual(sent.messages.map((m) => [m.role, m.content.length]), [['user', 1], ['user', 1], ['assistant', 2], ['user', 2]]);
  assert.deepStrictEqual(sent.messages[2].content.map((p) => p.args), [['a', 'run', { n: 1 }], ['b', 'run', {}]]);
  assert.deepStrictEqual(sent.options.tools, [{ name: 'run', description: '', inputSchema: { type: 'object' } }]);
});
