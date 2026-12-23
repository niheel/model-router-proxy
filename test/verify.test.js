'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { createProxy } = require('../lib/proxy');
const { parseConfig } = require('../lib/config');

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));

// A provider where every key is out of credit, and a stand-in for VS Code's probe request.
async function setup(t, { vscodeKeys = { a: 'owner-a', b: 'owner-b' }, extra = '' } = {}) {
  const seen = [];
  const provider = http.createServer((req, res) => {
    const name = req.url.split('/')[1];
    seen.push([name, req.headers.authorization]);
    res.writeHead(name === 'a' ? 402 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ from: name }));
  });
  const base = `http://127.0.0.1:${await listen(provider)}`;
  const config = parseConfig(`version: 1\nupstreams:\n  a: { url: "${base}/a", model: m, retries: 0, copilot-fallback: c${extra} }\n  b: { url: "${base}/b", model: n, retries: 0 }`);
  const state = { copilot: 0, probes: 0, port: 0 };
  const post = (upstream, key, content, model = 'm') => fetch(`http://127.0.0.1:${state.port}/${upstream}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}` },
    body: JSON.stringify({ model, messages: [{ role: 'user', content }] }),
  });
  const proxy = createProxy({
    getConfig: () => config,
    copilot: async function* copilot() { state.copilot += 1; yield { type: 'text', text: 'from copilot' }; },
    probe: async ({ model, code }) => {
      state.probes += 1;
      const upstream = model === 'm' ? 'a' : 'b';
      if (vscodeKeys[upstream]) await (await post(upstream, vscodeKeys[upstream], code, model)).text();
    },
  });
  state.port = await listen(proxy);
  t.after(() => {
    proxy.close();
    provider.close();
  });
  return { state, seen, send: (key) => post('a', key, 'hello') };
}

test('only the key VS Code holds gets a backup, and the check never reaches the provider', async (t) => {
  const s = await setup(t);
  assert.strictEqual((await s.send('someone-elses-funded-or-empty-key')).status, 402);
  assert.strictEqual(s.state.copilot, 0);

  const owner = await s.send('owner-a');
  assert.strictEqual((await owner.json()).choices[0].message.content, '> Answered by c (GitHub Copilot): a is out of credit.\n\nfrom copilot');
  assert.strictEqual((await s.send('someone-else-again')).status, 402);
  assert.strictEqual(s.state.copilot, 1);
  assert.strictEqual(s.state.probes, 1, 'bad keys do not trigger a check each time');
  assert.ok(s.seen.every(([, auth]) => auth !== undefined));
  assert.strictEqual(s.seen.length, 3);
});

test('no proof from VS Code means no backup', async (t) => {
  const s = await setup(t, { vscodeKeys: {} });
  assert.strictEqual((await s.send('owner-a')).status, 402);
  assert.strictEqual(s.state.copilot, 0);
});

test('another provider is called with the key VS Code holds for it, with nothing stored', async (t) => {
  const s = await setup(t, { extra: ', fallback: [b]' });
  assert.deepStrictEqual(await (await s.send('owner-a')).json(), { from: 'b' });
  assert.deepStrictEqual(s.seen, [['a', 'Bearer owner-a'], ['b', 'Bearer owner-b']]);
  assert.strictEqual(s.state.copilot, 0);
});
