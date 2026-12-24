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
const { randomBytes } = require('crypto');
const { startService, MAX_ENTRIES } = require('./lib/service');
const { summarize } = require('./lib/stats');
const { createCopilot, createProbe, checkCopilotAccess, requestCopilotAccess } = require('./lib/copilot');

const VENDOR = 'fallbackproxy';
const SUFFIX = '.fallback-router.yaml';
const CONFIG_DIR = path.join(os.homedir(), '.agents', 'fallback-routers');
const LOG_FILE = path.join(os.homedir(), '.agents', 'fallback-proxy.log');
const SIMULATED_FAILURE = 'simulate-failure';

function log(...parts) {
  try {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
    const line = parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ');
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
    fs.chmodSync(LOG_FILE, 0o600);
  } catch {
    // Logging must never break a request.
  }
}

// Model error text can echo prompts, so only its short label is logged.
const errorLabel = (e) => String((e && (e.code || e.name)) || 'Error').slice(0, 60);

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

function versionParts(model) {
  const numbers = String(model.id || '').match(/\d+(?:\.\d+)*/g);
  return numbers ? numbers.flatMap((part) => part.split('.').map(Number)) : [];
}

// Newer version first; a shorter version (4) is older than a longer one (4.5).
function compareVersions(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const x = a[i] ?? -1;
    const y = b[i] ?? -1;
    if (x !== y) return y - x;
  }
  return 0;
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
      // Family shorthand such as "sonnet": newest version wins, ties broken by id, never by API order.
      score = 10;
    }
    if (score) candidates.push({ m, score });
  }
  const textOrder = (x, y) => (x < y ? -1 : x > y ? 1 : 0);
  candidates.sort((a, b) => b.score - a.score
    || compareVersions(versionParts(a.m), versionParts(b.m))
    || textOrder(String(a.m.id), String(b.m.id))
    || textOrder(String(a.m.vendor), String(b.m.vendor)));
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
          log('attempt', wrapper.id, '->', ref, 'FAILED after output started; not retrying:', errorLabel(e));
          throw e;
        }
        lastError = e;
        log('attempt', wrapper.id, '->', ref, 'FAILED:', errorLabel(e));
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
const KNOWN_ORIGINS = 'modelProxy.knownOrigins';

// A stored key is released only to the site it was saved for, so editing the YAML cannot redirect it.
async function storedKey(context, upstream, origin) {
  const stored = await context.secrets.get(secretName(upstream));
  if (!stored) return undefined;
  try {
    const { key, origin: savedFor } = JSON.parse(stored);
    return savedFor === origin ? key : undefined;
  } catch {
    return undefined;
  }
}

const DEFAULT_ORIGINS = ['https://api.deepseek.com', 'https://api.commandcode.ai'];

// Tells the user, once, when the settings start sending chats to a site not seen before.
// The stored set follows the config, so a removed destination warns again if it comes back;
// updates are queued so two config reloads in one window cannot overwrite each other.
function watchOrigins(context) {
  let queue = Promise.resolve();
  const check = async (origins) => {
    const stored = context.globalState.get(KNOWN_ORIGINS, DEFAULT_ORIGINS);
    const known = new Set([...DEFAULT_ORIGINS, ...(Array.isArray(stored) ? stored : [])]);
    const current = [...new Set(Object.values(origins))];
    const added = current.filter((origin) => !known.has(origin));
    const next = [...new Set([...DEFAULT_ORIGINS, ...current])];
    if (next.length !== known.size || next.some((origin) => !known.has(origin))) await context.globalState.update(KNOWN_ORIGINS, next);
    if (!added.length) return;
    const names = Object.entries(origins).filter(([, origin]) => added.includes(origin)).map(([name, origin]) => `"${name}" to ${origin}`);
    vscode.window.showWarningMessage(`Model Proxy now sends ${names.join(', ')}. If you did not change proxy.yaml, check it now.`);
  };
  return (origins) => {
    queue = queue.then(() => check(origins)).catch(() => {});
    return queue;
  };
}

const HEALTHY = {
  starting: ['$(sync~spin)', 'Starting'],
  serving: ['$(plug)', 'Running in this window'],
  standby: ['$(plug)', 'Served by another window or process'],
};

// The icon is cosmetic, so a failure here must not stop the proxy.
function createIndicator(context) {
  try {
    const item = vscode.window.createStatusBarItem('modelProxy.indicator', vscode.StatusBarAlignment.Right);
    item.name = 'Model Proxy';
    item.command = 'modelProxy.status';
    context.subscriptions.push(item);
    const update = ({ state, detail }) => {
      const [icon, text] = HEALTHY[state] || ['$(warning)', 'Not running'];
      item.text = `${icon} Model Proxy`;
      item.tooltip = detail ? `${text}: ${detail}` : text;
      item.backgroundColor = HEALTHY[state] ? undefined : new vscode.ThemeColor('statusBarItem.errorBackground');
    };
    update({ state: 'starting' });
    item.show();
    return update;
  } catch {
    return () => {};
  }
}

const PAGE = 50;
const PANEL_COMMANDS = { settings: 'modelProxy.openConfig', log: 'modelProxy.openLog' };
const RANGES = {
  '1h': { label: '1 hour', ms: 60 * 60 * 1000 },
  '24h': { label: '24 hours', ms: 24 * 60 * 60 * 1000 },
  '7d': { label: '7 days', ms: 7 * 24 * 60 * 60 * 1000 },
  all: { label: 'All' },
};
const DEFAULT_RANGE = '24h';

function describeRequest(entry, now = new Date()) {
  const ok = entry.status >= 200 && entry.status < 300;
  const recovered = entry.failover || entry.healed || entry.attempt > 0;
  const off = entry.thinking === 'disabled' || entry.effortOut === 'off';
  const effort = off ? 'thinking off' : entry.effortOut || 'default effort';
  const flags = [entry.attempt > 0 && `retry ${entry.attempt}`, entry.failover && 'failover', entry.healed && 'repaired'].filter(Boolean);
  const after = { user: 'your message', tool: 'a tool result' }[entry.lastRole] || entry.lastRole;
  const seconds = `${(entry.ms / 1000).toFixed(1)}s`;
  const date = new Date(entry.at);
  const time = date.toDateString() === now.toDateString() ? date.toLocaleTimeString() : `${date.toLocaleDateString()} ${date.toLocaleTimeString()}`;
  const summary = [entry.status, effort, seconds, ...flags].join(' · ');
  const number = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
  const tokensIn = number(entry.tokensIn);
  const tokensOut = number(entry.tokensOut);
  const tokensCached = number(entry.tokensCached);
  const tokensReasoning = number(entry.tokensReasoning);
  const copilotUnits = number(entry.copilotUnits);
  const hasTokens = tokensIn !== undefined || tokensOut !== undefined;
  const tokensLine = hasTokens && `Tokens: ${tokensIn !== undefined ? tokensIn : '?'} in${tokensCached !== undefined ? ` (${tokensCached} cached)` : ''}, ${tokensOut !== undefined ? tokensOut : '?'} out${tokensReasoning !== undefined ? ` (${tokensReasoning} reasoning)` : ''}`;
  const detail = [
    `${time}, ${entry.upstream}`,
    `Model: ${entry.model || 'none (model list request)'}`,
    `Result: ${entry.status}${entry.errorCode || entry.errorType ? ` (${entry.errorCode || entry.errorType})` : ''} after ${seconds}`,
    `Effort: VS Code sent ${entry.effortIn || 'none'}, provider got ${entry.effortOut || 'none'}${entry.thinking ? `, thinking ${entry.thinking}` : ''}`,
    tokensLine,
    copilotUnits !== undefined && `Copilot units: ${copilotUnits} (separate from USD estimate)`,
    entry.initiator && `Initiator: ${entry.initiator}${entry.interaction ? ` (${entry.interaction})` : ''}`,
    entry.messages && `Messages: ${entry.messages}${after ? `, sent after ${after}` : ''}`,
    entry.replayed !== undefined && `Reasoning: ${entry.replayed} replayed, ${entry.backfilled} filled in`,
    flags.length && `Recovery: ${flags.join(', ')}`,
  ].filter(Boolean).join('\n');
  // What the search box matches: only fields already in the log.
  const search = [time, entry.upstream, entry.model, entry.status, effort, seconds, flags.join(' '), ok ? 'ok success' : 'error failed', entry.errorCode, entry.errorType].filter(Boolean).join(' ').toLowerCase();
  return { time, upstream: entry.upstream, level: !ok ? 'error' : recovered ? 'recovered' : 'ok', summary, detail, search, tokensIn, tokensOut, tokensCached, tokensReasoning };
}

function panelHtml(webview, extensionUri) {
  const nonce = randomBytes(16).toString('base64');
  const media = (name) => webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', name)).toString();
  const template = fs.readFileSync(path.join(__dirname, 'media', 'panel.html'), 'utf8');
  return template
    .replaceAll('{{cspSource}}', webview.cspSource)
    .replaceAll('{{nonce}}', nonce)
    .replaceAll('{{styleUri}}', media('panel.css'))
    .replaceAll('{{scriptUri}}', media('panel.js'));
}

// The left-bar panel; like the status bar item, a failure here must not stop the proxy.
function createPanel(context, service, origins) {
  try {
    let view;
    let copilot = [];
    let refreshingCopilot = false;
    let refreshCopilotAgain = false;
    const state = { filter: '', limit: PAGE, range: DEFAULT_RANGE };

    const push = () => {
      if (!view) return;
      const { state: current, port, detail, upstreams } = service.status();
      const healthy = HEALTHY[current];
      const now = Date.now();
      const range = Object.hasOwn(RANGES, state.range) ? state.range : DEFAULT_RANGE;
      const span = RANGES[range].ms;
      const since = span === undefined ? undefined : now - span;
      const recentRaw = service.recent(MAX_ENTRIES);
      const raw = since === undefined ? recentRaw : recentRaw.filter((entry) => {
        const at = Date.parse(entry.at);
        return Number.isFinite(at) && at >= since;
      });
      const stats = summarize(raw, { prices: service.prices() });
      const nowDate = new Date(now);
      const all = raw.map((entry) => describeRequest(entry, nowDate));
      const tokens = state.filter.toLowerCase().split(/\s+/).filter(Boolean);
      const matched = tokens.length ? all.filter((entry) => tokens.every((token) => entry.search.includes(token))) : all;
      const message = {
        type: 'data',
        filter: state.filter,
        range,
        ranges: Object.entries(RANGES).map(([id, r]) => ({ id, label: r.label })),
        status: { text: healthy ? healthy[1] : 'Not running', detail: detail || `127.0.0.1:${port}`, healthy: Boolean(healthy) },
        upstreams: upstreams.map((name) => `${name} → ${origins()[name]}`),
        copilot: copilot.slice(),
        entries: matched.slice(0, state.limit),
        total: all.length,
        matched: matched.length,
        stats,
      };
      Promise.resolve(view.webview.postMessage(message)).catch(() => {});
    };

    const refreshCopilot = async () => {
      if (!view) return;
      if (refreshingCopilot) {
        refreshCopilotAgain = true;
        return;
      }
      refreshingCopilot = true;
      try {
        do {
          refreshCopilotAgain = false;
          const next = await checkCopilotAccess(vscode, context.languageModelAccessInformation, service.copilotModels());
          if (view && JSON.stringify(next) !== JSON.stringify(copilot)) {
            copilot = next;
            push();
          }
        } while (refreshCopilotAgain);
      } catch {
        // Access stays as last shown.
      } finally {
        refreshingCopilot = false;
        refreshCopilotAgain = false;
      }
    };

    context.subscriptions.push(vscode.window.registerWebviewViewProvider('modelProxy.panel', {
      resolveWebviewView(webviewView) {
        view = webviewView;
        webviewView.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')] };
        webviewView.webview.html = panelHtml(webviewView.webview, context.extensionUri);
        webviewView.webview.onDidReceiveMessage((message) => {
          if (!message || typeof message !== 'object') return;
          if (message.type === 'ready') {
            push();
            refreshCopilot();
          } else if (message.type === 'refresh') {
            push();
            refreshCopilot();
          } else if (message.type === 'query' && typeof message.filter === 'string') {
            const filter = message.filter.slice(0, 200);
            if (filter !== state.filter) state.limit = PAGE;
            state.filter = filter;
            if (typeof message.range === 'string' && Object.hasOwn(RANGES, message.range) && message.range !== state.range) {
              state.range = message.range;
              state.limit = PAGE;
            }
            push();
          } else if (message.type === 'range' && typeof message.range === 'string' && Object.hasOwn(RANGES, message.range)) {
            if (message.range !== state.range) state.limit = PAGE;
            state.range = message.range;
            push();
          } else if (message.type === 'more') {
            state.limit = Math.min(state.limit + PAGE, MAX_ENTRIES);
            push();
          } else if (message.type === 'command' && Object.hasOwn(PANEL_COMMANDS, message.command)) {
            vscode.commands.executeCommand(PANEL_COMMANDS[message.command]);
          }
        });
        webviewView.onDidDispose?.(() => {
          if (view === webviewView) view = undefined;
        });
        push();
        refreshCopilot();
      },
    }));
    return () => {
      push();
      refreshCopilot();
    };
  } catch {
    return () => {};
  }
}

function startProxy(context) {
  let current;
  let refreshPanel = () => {};
  const showStatus = createIndicator(context);
  const service = startService({
    version: context.extension.packageJSON.version,
    copilot: createCopilot(vscode),
    probe: createProbe(vscode),
    onStatus: (status) => {
      showStatus(status);
      refreshPanel();
    },
    getKey: (upstream, origin) => storedKey(context, upstream, origin),
    onLog: () => refreshPanel(),
    onAlert: (message) => vscode.window.showErrorMessage(`Model Proxy: ${message}`),
    onOrigins: (origins) => {
      current = origins;
      watchOrigins(context)(origins);
      refreshPanel();
    },
  });
  context.subscriptions.push({ dispose: () => service.stop() });
  refreshPanel = createPanel(context, service, () => current);

  const pick = () => vscode.window.showQuickPick(service.upstreams(), { title: 'Model Proxy: upstream' });
  const command = (id, run) => context.subscriptions.push(vscode.commands.registerCommand(id, run));

  command('modelProxy.setKey', async () => {
    const upstream = await pick();
    if (!upstream) return;
    const origin = current[upstream];
    const key = await vscode.window.showInputBox({ title: `API key for ${upstream} (used only for failover, sent only to ${origin})`, password: true, ignoreFocusOut: true });
    if (key) await context.secrets.store(secretName(upstream), JSON.stringify({ key: key.trim(), origin }));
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
  command('modelProxy.allowCopilot', async () => {
    const models = service.copilotModels();
    if (!models.length) {
      vscode.window.showInformationMessage('Model Proxy: no Copilot backup models are configured. Add copilot-fallback to an upstream in settings.');
      return;
    }
    const results = await requestCopilotAccess(vscode, models);
    const allowed = results.filter((r) => r.ok).map((r) => r.model);
    const failed = results.filter((r) => !r.ok).map((r) => r.model);
    if (failed.length) {
      vscode.window.showWarningMessage(`Model Proxy: Copilot backup not allowed for ${failed.join(', ')}${allowed.length ? `; allowed for ${allowed.join(', ')}` : ''}.`);
    } else {
      vscode.window.showInformationMessage(`Model Proxy: Copilot backup allowed for ${allowed.join(', ')}.`);
    }
    refreshPanel();
  });
}

function deactivate() {}

module.exports = { activate, deactivate, resolveTarget, watchOrigins };
