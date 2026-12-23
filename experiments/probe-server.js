'use strict';

// Throwaway experiment server. It records the shape of the request VS Code
// sends (never message text) and, once per upstream, runs synthetic calls
// with the Authorization header of that request. The header stays in memory.

const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PROBE_PORT || 47822);
const OUT = process.argv[2] || path.join(__dirname, 'results');
const UPSTREAMS = {
  deepseek: { url: 'https://api.deepseek.com/v1/chat/completions', model: 'deepseek-flash' },
  commandcode: { url: 'https://api.commandcode.ai/provider/v1/chat/completions', model: 'deepseek/deepseek-v4.1-flash' },
};

fs.mkdirSync(OUT, { recursive: true });
const started = new Set();

const TOOLS = [{ type: 'function', function: { name: 'get_value', description: 'Return the value for a name', parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } } }];
const ASK_TOOL = { role: 'user', content: 'Call get_value with name "alpha", then tell me the value.' };

async function call(upstream, auth, body) {
  const res = await fetch(upstream.url, {
    method: 'POST',
    headers: { authorization: auth, 'content-type': 'application/json' },
    body: JSON.stringify({ model: upstream.model, max_tokens: 1024, ...body }),
    signal: AbortSignal.timeout(90000),
  });
  const text = await res.text();
  if (!res.ok) return { status: res.status, error: text.slice(0, 300) };
  if (body.stream) {
    const chunks = text.split('\n').filter((l) => l.startsWith('data: ') && !l.includes('[DONE]')).map((l) => JSON.parse(l.slice(6)));
    const keys = new Set();
    for (const c of chunks) for (const k of Object.keys((c.choices && c.choices[0] && c.choices[0].delta) || {})) keys.add(k);
    const usage = chunks.map((c) => c.usage).filter(Boolean).pop();
    return { status: res.status, deltaKeys: [...keys], usage: summariseUsage(usage) };
  }
  const json = JSON.parse(text);
  const choice = json.choices[0];
  return {
    status: res.status,
    reasoningChars: (choice.message.reasoning_content || '').length,
    contentChars: (choice.message.content || '').length,
    toolCalls: (choice.message.tool_calls || []).length,
    finish: choice.finish_reason,
    usage: summariseUsage(json.usage),
    message: choice.message,
  };
}

function summariseUsage(u) {
  if (!u) return undefined;
  return { completion: u.completion_tokens, reasoning: u.completion_tokens_details && u.completion_tokens_details.reasoning_tokens };
}

async function battery(name, auth) {
  const upstream = UPSTREAMS[name];
  const results = {};
  const save = () => fs.writeFileSync(path.join(OUT, `${name}.json`), JSON.stringify(results, null, 2));
  const run = async (id, body) => {
    try {
      const r = await call(upstream, auth, body);
      const { message, ...rest } = r;
      results[id] = rest;
      save();
      return message;
    } catch (e) {
      results[id] = { error: String(e.message || e) };
      save();
      return undefined;
    }
  };
  const q = [{ role: 'user', content: 'What is 17 + 26? Reply with the number.' }];
  const on = { thinking: { type: 'enabled' } };
  const off = { thinking: { type: 'disabled' } };

  await run('A1-default', { messages: q });
  await run('A2-effort-none-only', { messages: q, reasoning_effort: 'none' });
  await run('A3-thinking-disabled', { messages: q, ...off });
  for (const e of ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
    await run(`A4-effort-${e}`, { messages: q, ...on, reasoning_effort: e });
  }

  const first = await run('T0-tool-turn', { messages: [ASK_TOOL], tools: TOOLS, ...on });
  if (first && first.tool_calls) {
    const id = first.tool_calls[0].id;
    const reply = { role: 'tool', tool_call_id: id, content: '42' };
    const base = { role: 'assistant', content: first.content || '', tool_calls: first.tool_calls };
    const history = (assistant) => [ASK_TOOL, assistant, reply];
    await run('T1-replay-original', { messages: history({ ...base, reasoning_content: first.reasoning_content }), tools: TOOLS, ...on });
    await run('T2-replay-missing', { messages: history(base), tools: TOOLS, ...on });
    await run('T3-replay-empty', { messages: history({ ...base, reasoning_content: '' }), tools: TOOLS, ...on });
    await run('T4-replay-missing-disabled', { messages: history(base), tools: TOOLS, ...off });
    await run('T5-replay-both-names', { messages: history({ ...base, reasoning_content: first.reasoning_content, reasoning: first.reasoning_content }), tools: TOOLS, ...on });
    await run('T6-replay-placeholder', { messages: history({ ...base, reasoning_content: '(reasoning unavailable)' }), tools: TOOLS, ...on });
  }

  // History written by a different model: its own tool-call id, no reasoning.
  const foreignCall = { id: 'toolu_foreign_0001', type: 'function', function: { name: 'get_value', arguments: '{"name":"beta"}' } };
  const foreign = (extra) => [
    { role: 'user', content: 'Say hello.' },
    { role: 'assistant', content: 'Hello.', ...extra },
    { role: 'user', content: 'Now get beta.' },
    { role: 'assistant', content: '', tool_calls: [foreignCall], ...extra },
    { role: 'tool', tool_call_id: foreignCall.id, content: '7' },
  ];
  await run('F1-foreign-missing', { messages: foreign({}), tools: TOOLS, ...on });
  await run('F2-foreign-empty', { messages: foreign({ reasoning_content: '' }), tools: TOOLS, ...on });
  await run('F3-foreign-disabled', { messages: foreign({}), tools: TOOLS, ...off });
  await run('F4-foreign-placeholder', { messages: foreign({ reasoning_content: '(reasoning unavailable)' }), tools: TOOLS, ...on });
  await run('F5-plain-turn-missing', { messages: foreign({}).slice(0, 3), tools: TOOLS, ...on });

  await run('C1-choice-required', { messages: [ASK_TOOL], tools: TOOLS, tool_choice: 'required', ...on });
  await run('C2-choice-named', { messages: [ASK_TOOL], tools: TOOLS, tool_choice: { type: 'function', function: { name: 'get_value' } }, ...on });

  const long = [{ role: 'user', content: 'Count from 1 to 200, separated by spaces.' }];
  await run('M1-max-completion-tokens', { messages: long, max_tokens: undefined, max_completion_tokens: 16, ...off });
  await run('M2-max-tokens', { messages: long, max_tokens: 16, ...off });
  await run('S1-stream-usage', { messages: q, stream: true, stream_options: { include_usage: true }, ...on, reasoning_effort: 'high' });
  results.done = true;
  save();
}

function shape(body, headers) {
  return {
    at: new Date().toISOString(),
    headerNames: Object.keys(headers),
    bodyKeys: Object.keys(body),
    model: body.model,
    reasoning_effort: body.reasoning_effort,
    thinking: body.thinking,
    reasoning: body.reasoning,
    max_tokens: body.max_tokens,
    max_completion_tokens: body.max_completion_tokens,
    temperature: body.temperature,
    top_p: body.top_p,
    tool_choice: body.tool_choice,
    stream: body.stream,
    stream_options: body.stream_options,
    tools: (body.tools || []).length,
    messages: (body.messages || []).map((m) => `${m.role}:${Object.keys(m).filter((k) => k !== 'role').join('+')}`),
  };
}

http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const name = req.url.split('/')[1];
    if (!UPSTREAMS[name]) { res.writeHead(404).end(); return; }
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { res.writeHead(400).end(); return; }
    fs.appendFileSync(path.join(OUT, 'requests.jsonl'), `${JSON.stringify({ upstream: name, path: req.url, ...shape(body, req.headers) })}\n`);
    const auth = req.headers.authorization;
    if (auth && !started.has(name)) {
      started.add(name);
      battery(name, auth).catch((e) => fs.appendFileSync(path.join(OUT, 'errors.log'), `${name} ${e.message}\n`));
    }
    const base = { id: 'probe', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: body.model };
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: 'PROBE-DONE' }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
      res.end('data: [DONE]\n\n');
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ...base, object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'PROBE-DONE' }, finish_reason: 'stop' }] }));
    }
  });
}).listen(PORT, '127.0.0.1', () => console.log(`probe on ${PORT}, results in ${OUT}`));
