'use strict';

// Answers a chat-completions request with a GitHub Copilot model through VS Code's Language Model API.

function toParts(vscode, content) {
  if (typeof content === 'string') return content ? [new vscode.LanguageModelTextPart(content)] : [];
  const parts = [];
  for (const item of Array.isArray(content) ? content : []) {
    if (item?.type === 'text' && item.text) parts.push(new vscode.LanguageModelTextPart(item.text));
    else if (item?.type === 'image_url') {
      const data = /^data:([^;,]+);base64,(.*)$/s.exec(item.image_url?.url || '');
      if (data && vscode.LanguageModelDataPart) parts.push(new vscode.LanguageModelDataPart(Buffer.from(data[2], 'base64'), data[1]));
      else parts.push(new vscode.LanguageModelTextPart('[image not forwarded]'));
    }
  }
  return parts;
}

function parseArguments(text) {
  try {
    const value = JSON.parse(text || '{}');
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}

// The API has no system role, and all results of one step must arrive in one user message.
function toMessages(vscode, messages) {
  const out = [];
  let results;
  for (const m of messages || []) {
    if (m.role === 'tool') {
      if (!results) {
        results = [];
        out.push(vscode.LanguageModelChatMessage.User(results));
      }
      const text = typeof m.content === 'string' ? m.content : (m.content || []).map((p) => p.text || '').join('');
      results.push(new vscode.LanguageModelToolResultPart(m.tool_call_id, [new vscode.LanguageModelTextPart(text)]));
      continue;
    }
    results = undefined;
    const parts = toParts(vscode, m.content);
    if (m.role === 'assistant') {
      for (const call of m.tool_calls || []) parts.push(new vscode.LanguageModelToolCallPart(call.id, call.function?.name, parseArguments(call.function?.arguments)));
      if (parts.length) out.push(vscode.LanguageModelChatMessage.Assistant(parts));
    } else if (parts.length) out.push(vscode.LanguageModelChatMessage.User(parts));
  }
  return out;
}

function createCopilot(vscode) {
  return async function* copilot({ model, body, signal }) {
    const models = await vscode.lm.selectChatModels({ vendor: 'copilot' });
    const target = models.find((m) => m.id === model) || models.find((m) => m.family === model);
    if (!target) throw new Error(`Copilot model "${model}" is not available`);
    const tools = (body.tools || []).filter((t) => t.type === 'function').map((t) => ({ name: t.function.name, description: t.function.description || '', inputSchema: t.function.parameters }));
    const cancel = new vscode.CancellationTokenSource();
    const onAbort = () => cancel.cancel();
    signal.addEventListener('abort', onAbort);
    try {
      const response = await target.sendRequest(toMessages(vscode, body.messages), {
        justification: 'Model Proxy is using Copilot because your own model provider failed or ran out of credit.',
        ...(tools.length ? { tools } : {}),
        ...(tools.length && body.tool_choice === 'required' ? { toolMode: vscode.LanguageModelChatToolMode.Required } : {}),
      }, cancel.token);
      for await (const part of response.stream) {
        if (part instanceof vscode.LanguageModelTextPart) yield { type: 'text', text: part.value };
        else if (part instanceof vscode.LanguageModelToolCallPart) yield { type: 'tool', id: part.callId, name: part.name, input: part.input };
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
      cancel.dispose();
    }
  };
}

function createProbe(vscode, timeoutMs = 15000) {
  return async ({ model, code, arrived }) => {
    const models = (await vscode.lm.selectChatModels({ vendor: 'customendpoint' })).filter((m) => m.id === model);
    for (const target of models) {
      if (arrived()) return;
      const cancel = new vscode.CancellationTokenSource();
      const timer = setTimeout(() => cancel.cancel(), timeoutMs);
      try {
        const response = await target.sendRequest([vscode.LanguageModelChatMessage.User(code)], { justification: 'Model Proxy is checking that a failing request uses your own key.' }, cancel.token);
        // Drain the reply so VS Code finishes the request.
        for await (const part of response.stream) void part;
      } catch {
        // Another model with the same id may still answer.
      } finally {
        clearTimeout(timer);
        cancel.dispose();
      }
    }
  };
}

module.exports = { createCopilot, createProbe, toMessages };
