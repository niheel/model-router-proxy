'use strict';

// Two features:
// 1. The model proxy (lib/): a loopback proxy for custom endpoints that keeps
//    effort and thinking working, retries, and can fail over.
// 2. Optional wrapper models from ~/.agents/fallback-routers/*.fallback-router.yaml,
//    for failover to models the proxy cannot reach, such as hosted Copilot models.

const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');
const yaml = require('js-yaml');
const { startService } = require('./lib/service');

const VENDOR = 'fallbackproxy';
const SUFFIX = '.fallback-router.yaml';
const CONFIG_DIR = path.join(os.homedir(), '.agents', 'fallback-routers');
const LOG_FILE = path.join(os.homedir(), '.agents', 'fallback-proxy.log');
const SIMULATED_FAILURE = 'simulate-failure';

function log(...parts) {
  try {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
    const line = parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ');
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} ${line}\n`);
  } catch {
    // Logging must never break a request.
  }
}

function loadConfigs() {
  const result = new Map();
  let files = [];
  try {
    files = fs.readdirSync(CONFIG_DIR).filter((f) => f.endsWith(SUFFIX)).sort();
  } catch {
    return result;
  }
  for (const file of files) {
    const id = file.slice(0, -SUFFIX.length);
    try {
      const doc = yaml.load(fs.readFileSync(path.join(CONFIG_DIR, file), 'utf8'));
      if (!doc || doc.version !== 1) throw new Error('version must be 1');
      if (!Array.isArray(doc.model) || doc.model.length === 0) throw new Error('model must be a non-empty list');
      const name = doc['display-name'] || id;
      result.set(id, {
        id,
        name,
        description: doc.description || '',
        model: doc.model.filter((m) => typeof m === 'string' && m.length > 0),
        imageInput: doc['image-input'] !== false,
        toolCalling: doc['tool-calling'] !== false,
        maxInputTokens: doc['max-input-tokens'] || 200000,
        maxOutputTokens: doc['max-output-tokens'] || 16384,
      });
    } catch (e) {
      log('config-error', file, String((e && e.message) || e));
    }
  }
  return result;
}

function toChatMessage(m) {
  const user = m.role === vscode.LanguageModelChatMessageRole.User;
  return user ? vscode.LanguageModelChatMessage.User([...m.content]) : vscode.LanguageModelChatMessage.Assistant([...m.content]);
}

async function resolveTarget(ref) {
  const models = (await vscode.lm.selectChatModels({})).filter((m) => m.vendor !== VENDOR);
  const candidates = [];
  for (const m of models) {
    const qualified = `${m.vendor}/${m.id}`;
    let score = 0;
    if (m.id === ref || qualified === ref || `${m.vendor}:${m.id}` === ref) {
      score = 100;
    } else if (ref.startsWith(`${m.vendor}/`)) {
      // Router-style id: vendor/group.../model. The picker id may omit the group.
      const rest = ref.slice(m.vendor.length + 1);
      if (rest === m.id || rest.endsWith(`/${m.id}`)) score = 50 + m.id.length;
    } else if (m.family === ref || m.name === ref) {
      score = 20;
    } else if (!ref.includes('/') && m.name.toLowerCase().split(/\s+/).includes(ref.toLowerCase())) {
      // Family shorthand such as "sonnet": first listed match wins.
      score = 10;
    }
    if (score) candidates.push({ m, score });
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates.length ? candidates[0].m : undefined;
}

function isUsable(part) {
  if (part instanceof vscode.LanguageModelTextPart) return part.value.length > 0;
  return part instanceof vscode.LanguageModelToolCallPart;
}

class Provider {
  constructor() {
    this._onChange = new vscode.EventEmitter();
    this.onDidChangeLanguageModelChatInformation = this._onChange.event;
    this._configs = new Map();
  }

  reload() {
    this._configs = loadConfigs();
    log('config-reloaded', [...this._configs.keys()]);
    this._onChange.fire();
  }

  provideLanguageModelChatInformation() {
    return [...this._configs.values()].map((c) => ({
      id: c.id,
      name: c.name,
      family: `fallbackproxy-${c.id}`,
      version: '0.0.1',
      tooltip: c.description || undefined,
      detail: `Fallback chain: ${c.model.join(' → ')}`,
      maxInputTokens: c.maxInputTokens,
      maxOutputTokens: c.maxOutputTokens,
      capabilities: { imageInput: c.imageInput, toolCalling: c.toolCalling },
    }));
  }

  async provideLanguageModelChatResponse(model, messages, options, progress, token) {
    const wrapper = this._configs.get(model.id);
    if (!wrapper) throw new Error(`Unknown fallback model ${model.id}`);

    let lastError;
    for (const ref of wrapper.model) {
      if (token.isCancellationRequested) throw new Error('Cancelled');
      if (ref === SIMULATED_FAILURE) {
        lastError = new Error('Simulated failure');
        log('attempt', wrapper.id, '->', ref, 'FAILED (simulated)');
        continue;
      }
      const target = await resolveTarget(ref);
      if (!target) {
        lastError = new Error(`No model matched ${ref}`);
        log('attempt', wrapper.id, '->', ref, 'SKIPPED (not selectable)');
        continue;
      }
      let emitted = false;
      try {
        log('calling', ref, 'as', `${target.vendor}/${target.id}`);
        const started = Date.now();
        const response = await target.sendRequest(messages.map(toChatMessage), {
          modelOptions: options && options.modelOptions,
          tools: options && options.tools,
          toolMode: options && options.toolMode,
          justification: `Fallback wrapper ${wrapper.id} is trying ${ref}.`,
        }, token);
        const buffered = [];
        for await (const part of response.stream) {
          if (token.isCancellationRequested) throw new Error('Cancelled');
          if (emitted) {
            progress.report(part);
          } else if (isUsable(part)) {
            emitted = true;
            for (const p of buffered) progress.report(p);
            buffered.length = 0;
            progress.report(part);
          } else {
            buffered.push(part);
          }
        }
        if (!emitted) log('attempt', wrapper.id, '->', ref, `completed with no usable content in ${Date.now() - started}ms`);
        else log('attempt', wrapper.id, '->', ref, `OK in ${Date.now() - started}ms`);
        if (!emitted) {
          lastError = new Error(`${ref} returned no content`);
          continue;
        }
        return;
      } catch (e) {
        if (token.isCancellationRequested) throw e;
        if (emitted) {
          log('attempt', wrapper.id, '->', ref, 'FAILED after output started; not retrying:', String((e && e.message) || e));
          throw e;
        }
        lastError = e;
        log('attempt', wrapper.id, '->', ref, 'FAILED:', String((e && e.message) || e));
      }
    }
    throw lastError || new Error('No fallback chain entries');
  }

  async provideTokenCount(model, text, token) {
    const str = typeof text === 'string' ? text : text.content.map((p) => (p instanceof vscode.LanguageModelTextPart ? p.value : '')).join('');
    void token;
    return Math.ceil(str.length / 4);
  }
}

function activate(context) {
  startProxy(context);
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  const provider = new Provider();
  provider.reload();
  context.subscriptions.push(provider._onChange, vscode.lm.registerLanguageModelChatProvider(VENDOR, provider));

  const watcher = fs.watch(CONFIG_DIR, (_event, file) => {
    if (file && !file.endsWith(SUFFIX)) return;
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => provider.reload(), 200);
  });
  let reloadTimer;
  context.subscriptions.push({ dispose: () => { clearTimeout(reloadTimer); watcher.close(); } });
  log('activated');
}

const secretName = (upstream) => `modelProxy.key.${upstream}`;

function startProxy(context) {
  const service = startService({
    version: context.extension.packageJSON.version,
    getKey: (upstream) => context.secrets.get(secretName(upstream)),
  });
  context.subscriptions.push({ dispose: () => service.stop() });

  const pick = () => vscode.window.showQuickPick(service.upstreams(), { title: 'Model Proxy: upstream' });
  const command = (id, run) => context.subscriptions.push(vscode.commands.registerCommand(id, run));

  command('modelProxy.setKey', async () => {
    const upstream = await pick();
    if (!upstream) return;
    const key = await vscode.window.showInputBox({ title: `API key for ${upstream} (used only for failover)`, password: true, ignoreFocusOut: true });
    if (key) await context.secrets.store(secretName(upstream), key.trim());
  });
  command('modelProxy.clearKey', async () => {
    const upstream = await pick();
    if (upstream) await context.secrets.delete(secretName(upstream));
  });
  command('modelProxy.status', async () => {
    const { state, port, detail, upstreams } = service.status();
    const keys = [];
    for (const u of upstreams) if (await context.secrets.get(secretName(u))) keys.push(u);
    vscode.window.showInformationMessage(`Model Proxy ${state} on 127.0.0.1:${port}. Failover keys: ${keys.join(', ') || 'none'}.${detail ? ` ${detail}` : ''}`);
  });
  command('modelProxy.openConfig', () => vscode.window.showTextDocument(vscode.Uri.file(service.configFile)));
  command('modelProxy.openLog', () => vscode.window.showTextDocument(vscode.Uri.file(service.logFile)));
}

function deactivate() {}

module.exports = { activate, deactivate };
