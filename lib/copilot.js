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

// The extras reach Copilot through modelOptions, configuration and modelCapabilities; an API that refuses them should say so.
const OPTION_ERROR = /(_enableThinking|modelOptions|reasoningEffort|configuration|(unsupported|unknown|invalid|unrecognized|unexpected)[\w\s-]{0,20}option)/i;

function isOptionError(error) {
  return OPTION_ERROR.test(String((error && error.message) || error || ''));
}

const COPILOT_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

function mapEffort(effort) {
  return COPILOT_EFFORTS.has(effort) ? effort : 'low';
}

function thinkingText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.filter((item) => typeof item === 'string').join('');
  return '';
}

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function parseCopilotUsage(data) {
  try {
    const raw = JSON.parse(Buffer.from(data).toString('utf8'));
    if (!raw || typeof raw !== 'object') return undefined;
    const usage = {};
    const tokensIn = finite(raw.prompt_tokens);
    const tokensCached = finite(raw.prompt_tokens_details?.cached_tokens);
    const tokensOut = finite(raw.completion_tokens);
    const tokensReasoning = finite(raw.completion_tokens_details?.reasoning_tokens);
    const nano = finite(raw.copilot_usage?.total_nano_aiu);
    if (tokensIn !== undefined) usage.tokensIn = tokensIn;
    if (tokensCached !== undefined) usage.tokensCached = tokensCached;
    if (tokensOut !== undefined) usage.tokensOut = tokensOut;
    if (tokensReasoning !== undefined) usage.tokensReasoning = tokensReasoning;
    if (nano !== undefined) usage.copilotUnits = nano / 1e9;
    return Object.keys(usage).length ? usage : undefined;
  } catch {
    return undefined;
  }
}

async function selectCopilotModel(vscode, model) {
  const models = await vscode.lm.selectChatModels({ vendor: 'copilot' });
  return models.find((m) => m.id === model) || models.find((m) => m.family === model);
}

function createCopilot(vscode) {
  return async function* copilot({ model, body, signal }) {
    const target = await selectCopilotModel(vscode, model);
    if (!target) throw new Error(`Copilot model "${model}" is not available`);
    const tools = (body.tools || []).filter((t) => t.type === 'function').map((t) => ({ name: t.function.name, description: t.function.description || '', inputSchema: t.function.parameters }));
    const cancel = new vscode.CancellationTokenSource();
    const onAbort = () => cancel.cancel();
    signal.addEventListener('abort', onAbort);
    try {
      const messages = toMessages(vscode, body.messages);
      const base = {
        justification: 'Model Proxy is using Copilot because your own model provider failed or ran out of credit.',
        ...(tools.length ? { tools } : {}),
        ...(tools.length && body.tool_choice === 'required' ? { toolMode: vscode.LanguageModelChatToolMode.Required } : {}),
      };
      const extra = {
        configuration: { reasoningEffort: mapEffort(body.reasoning_effort) },
        modelOptions: { _enableThinking: true },
      };
      let response;
      try {
        response = await target.sendRequest(messages, { ...base, ...extra }, cancel.token);
      } catch (error) {
        // Retry plain only when the extras look rejected, so a real failure (rate limit, consent) is not sent twice.
        if (signal.aborted || !isOptionError(error)) throw error;
        response = await target.sendRequest(messages, base, cancel.token);
      }
      for await (const part of response.stream) {
        if (vscode.LanguageModelThinkingPart && part instanceof vscode.LanguageModelThinkingPart) {
          const text = thinkingText(part.value);
          if (text) yield { type: 'thinking', text };
        } else if (vscode.LanguageModelDataPart && part instanceof vscode.LanguageModelDataPart) {
          if (part.mimeType === 'usage') {
            const usage = parseCopilotUsage(part.data);
            if (usage) yield { type: 'usage', usage };
          }
        } else if (part instanceof vscode.LanguageModelTextPart) yield { type: 'text', text: part.value };
        else if (part instanceof vscode.LanguageModelToolCallPart) yield { type: 'tool', id: part.callId, name: part.name, input: part.input };
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
      cancel.dispose();
    }
  };
}

async function checkCopilotAccess(vscode, accessInformation, models) {
  const out = (Array.isArray(models) ? models : []).map((model) => ({ model, allowed: false }));
  if (!out.length || !accessInformation || typeof accessInformation.canSendRequest !== 'function') return out;
  let targets = [];
  try {
    if (vscode.lm && typeof vscode.lm.selectChatModels === 'function') targets = await vscode.lm.selectChatModels({ vendor: 'copilot' });
  } catch {
    return out;
  }
  await Promise.all(out.map(async (item) => {
    const target = targets.find((m) => m.id === item.model) || targets.find((m) => m.family === item.model);
    if (!target) return;
    try {
      item.allowed = Boolean(await accessInformation.canSendRequest(target));
    } catch {
      item.allowed = false;
    }
  }));
  return out;
}

// Sends one tiny request per model so VS Code can ask for consent and record the answer.
async function requestCopilotAccess(vscode, models, timeoutMs = 120000) {
  const results = [];
  for (const model of models || []) {
    let target;
    try {
      target = await selectCopilotModel(vscode, model);
    } catch {
      target = undefined;
    }
    if (!target) {
      results.push({ model, ok: false });
      continue;
    }
    const cancel = new vscode.CancellationTokenSource();
    const timer = setTimeout(() => cancel.cancel(), timeoutMs);
    try {
      const response = await target.sendRequest([vscode.LanguageModelChatMessage.User('Hi')], {
        justification: 'Model Proxy is asking permission to use GitHub Copilot as a backup when your model provider fails or runs out of credit.',
      }, cancel.token);
      for await (const part of response.stream) void part;
      results.push({ model, ok: true });
    } catch {
      results.push({ model, ok: false });
    } finally {
      clearTimeout(timer);
      cancel.dispose();
    }
  }
  return results;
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

module.exports = { createCopilot, createProbe, toMessages, mapEffort, parseCopilotUsage, checkCopilotAccess, requestCopilotAccess };
