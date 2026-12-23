'use strict';

// Loads ~/.agents/model-proxy/proxy.yaml.

const fs = require('fs');
const yaml = require('js-yaml');

const DIALECTS = ['deepseek', 'commandcode', 'passthrough'];
// Built-in list prices in USD per 1M tokens, read 2026-12-23.
// Sources: api-docs.deepseek.com/quick_start/pricing (DeepSeek),
// commandcode.ai/docs/resources/pricing-limits (Command Code, at-cost rates),
// docs.z.ai/guides/overview/pricing (Z.AI), and
// alibabacloud.com/help/en/model-studio/model-pricing (Alibaba, Singapore / International scope).
const DEFAULT_PRICES = {
  'api.deepseek.com': {
    'deepseek-flash': { input: 0.15, cachedInput: 0.003, output: 0.6, peakMultiplier: 2 },
  },
  'api.commandcode.ai': {
    'deepseek/deepseek-v4.1-flash': { input: 0.15, cachedInput: 0.003, output: 0.6, peakMultiplier: 2 },
    'z-ai/glm-5.3-flash': { input: 0.15, cachedInput: 0.03, output: 0.5, peakMultiplier: 1 },
  },
  'api.z.ai': {
    'glm-5.4': { input: 1.4, cachedInput: 0.26, output: 4.4, peakMultiplier: 1 },
    'glm-5.3': { input: 1.4, cachedInput: 0.26, output: 4.4, peakMultiplier: 1 },
    'glm-5.3-flash': { input: 0.15, cachedInput: 0.03, output: 0.5, peakMultiplier: 1 },
  },
  'token-plan.ap-southeast-1.maas.aliyuncs.com': {
    'qwen4-max': { input: 1.5, cachedInput: 0.075, output: 4.5, peakMultiplier: 1 },
    'qwen3.8-flash': { input: 0.15, cachedInput: 0.016, output: 0.47, peakMultiplier: 1 },
  },
};

function parsePrice(name, price) {
  if (!price || typeof price !== 'object' || Array.isArray(price)) throw new Error(`upstream "${name}": price must be a mapping`);
  const read = (key, required) => {
    const value = price[key];
    if (value === undefined && !required) return undefined;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error(`upstream "${name}": price.${key} must be a non-negative number`);
    return value;
  };
  return {
    input: read('input', true),
    cachedInput: read('cached-input', true),
    output: read('output', true),
    peakMultiplier: read('peak-multiplier', false) ?? 1,
  };
}

function defaultPrice(url, model) {
  const host = Object.hasOwn(DEFAULT_PRICES, url.hostname) ? DEFAULT_PRICES[url.hostname] : undefined;
  const price = host && Object.hasOwn(host, model) ? host[model] : undefined;
  return price ? { ...price } : undefined;
}

const DEFAULT_CONFIG = `# Model proxy: keeps reasoning effort and thinking working for custom endpoints,
# retries transient failures, and can fail over to the same model elsewhere.
# Saved changes apply immediately. Point a model's "url" in chatLanguageModels.json
# at http://127.0.0.1:<port>/<upstream name>/v1
version: 1
port: 47821
upstreams:
  deepseek:
    url: https://api.deepseek.com/v1
    dialect: deepseek
    model: deepseek-flash
    # VS Code sends no effort when "none" is picked, so treat that as thinking off.
    when-no-effort: disabled
    # Used after retries fail, only if a key is stored (command: "Model Proxy: Set Upstream Key").
    fallback: [commandcode]
  commandcode:
    url: https://api.commandcode.ai/provider/v1
    dialect: commandcode
    model: deepseek/deepseek-v4.1-flash
    when-no-effort: disabled
    fallback: [deepseek]
`;

function parseConfig(text) {
  const doc = yaml.load(text);
  if (!doc || doc.version !== 1) throw new Error('version must be 1');
  const port = doc.port === undefined ? 47821 : doc.port;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('port must be a number from 0 to 65535');
  if (!doc.upstreams || typeof doc.upstreams !== 'object') throw new Error('upstreams is required');
  const upstreams = {};
  for (const [name, u] of Object.entries(doc.upstreams)) {
    if (!/^[a-z0-9-]+$/.test(name)) throw new Error(`upstream name "${name}" must use a-z, 0-9 and -`);
    const url = new URL(u.url);
    const loopback = ['127.0.0.1', 'localhost'].includes(url.hostname);
    if (url.protocol !== 'https:' && !loopback) throw new Error(`upstream "${name}" must use https`);
    const dialect = u.dialect || 'passthrough';
    if (!DIALECTS.includes(dialect)) throw new Error(`upstream "${name}": dialect must be one of ${DIALECTS.join(', ')}`);
    const whenNoEffort = u['when-no-effort'] || 'default';
    if (!['default', 'disabled'].includes(whenNoEffort)) throw new Error(`upstream "${name}": when-no-effort must be default or disabled`);
    const retries = u.retries === undefined ? 1 : u.retries;
    if (!Number.isInteger(retries) || retries < 0 || retries > 5) throw new Error(`upstream "${name}": retries must be 0 to 5`);
    const timeout = u['timeout-seconds'] === undefined ? 120 : u['timeout-seconds'];
    if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout <= 0) throw new Error(`upstream "${name}": timeout-seconds must be a positive number`);
    const fallback = u.fallback === undefined ? [] : u.fallback;
    if (!Array.isArray(fallback) || !fallback.every((f) => typeof f === 'string')) throw new Error(`upstream "${name}": fallback must be a list of upstream names, such as [other]`);
    const explicitPrice = u.price !== undefined ? parsePrice(name, u.price) : undefined;
    const price = explicitPrice || defaultPrice(url, u.model);
    // A YAML price applies to the whole upstream; a built-in default only to its model.
    const priceModel = explicitPrice ? undefined : price ? u.model : undefined;
    const copilotFallback = u['copilot-fallback'];
    if (copilotFallback !== undefined && (typeof copilotFallback !== 'string' || !copilotFallback || !u.model)) throw new Error(`upstream "${name}": copilot-fallback must be a model name, and needs "model"`);
    upstreams[name] = { name, url: u.url.replace(/\/+$/, ''), dialect, model: u.model, whenNoEffort, retries, timeoutMs: timeout * 1000, fallback, copilotFallback, price, priceModel };
  }
  for (const u of Object.values(upstreams)) {
    for (const f of u.fallback) {
      if (!upstreams[f] || f === u.name) throw new Error(`upstream "${u.name}": unknown fallback "${f}"`);
      if (!upstreams[f].model || !u.model) throw new Error(`failover from "${u.name}" to "${f}" needs "model" on both`);
    }
  }
  return { port, upstreams };
}

function ensureConfig(file) {
  try {
    fs.writeFileSync(file, DEFAULT_CONFIG, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
}

module.exports = { parseConfig, ensureConfig, DEFAULT_CONFIG };
