'use strict';

// Summary, cost estimate and insights for logged requests. Pure; no VS Code or file access.

// Peak = 01:00-04:00 and 06:00-10:00 UTC, Monday-Friday (holidays ignored).
const PEAK_HOURS = new Set([1, 2, 3, 6, 7, 8, 9]);

const numberOr = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined);

function normalizePrice(price) {
  if (!price || typeof price !== 'object') return undefined;
  const input = numberOr(price.input);
  const cachedInput = numberOr(price.cachedInput ?? price['cached-input'] ?? price.cached);
  const output = numberOr(price.output);
  if (input === undefined || cachedInput === undefined || output === undefined) return undefined;
  const peakMultiplier = numberOr(price.peakMultiplier ?? price['peak-multiplier']) ?? 1;
  return { input, cachedInput, output, peakMultiplier };
}

function priceFor(entry, prices) {
  if (typeof prices === 'function') return normalizePrice(prices(entry));
  if (!prices || typeof prices !== 'object') return undefined;
  const upstream = entry.upstream;
  const model = entry.model;
  const keys = [];
  if (upstream !== undefined && model !== undefined) {
    keys.push(`${upstream}/${model}`, `${upstream}:${model}`);
  }
  if (upstream !== undefined) keys.push(upstream);
  if (model !== undefined) keys.push(model);
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(prices, key)) return normalizePrice(prices[key]);
  }
  return undefined;
}

function isPeak(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return false;
  const day = date.getUTCDay();
  if (day === 0 || day === 6) return false;
  return PEAK_HOURS.has(date.getUTCHours());
}

function entryCost(entry, price) {
  const tokensIn = numberOr(entry.tokensIn);
  const tokensOut = numberOr(entry.tokensOut);
  if (tokensIn === undefined && tokensOut === undefined) return undefined;
  const tokensCached = Math.min(numberOr(entry.tokensCached) ?? 0, tokensIn ?? 0);
  const uncached = Math.max(0, (tokensIn ?? 0) - tokensCached);
  const base = (uncached * price.input + tokensCached * price.cachedInput + (tokensOut ?? 0) * price.output) / 1e6;
  const peak = price.peakMultiplier > 1 && isPeak(new Date(entry.at));
  return { cost: base * (peak ? price.peakMultiplier : 1), peak };
}

function percentile(values, p) {
  if (!values.length) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[index];
}

function emptyBucket() {
  return {
    requests: 0,
    userTurns: 0,
    errors: 0,
    retries: 0,
    failovers: 0,
    repairs: 0,
    tokensIn: 0,
    tokensCached: 0,
    tokensOut: 0,
    tokensReasoning: 0,
    missingTokens: 0,
    missingPrice: 0,
    copilotUnits: 0,
    cost: 0,
    costKnown: 0,
    peakCost: 0,
    durations: [],
  };
}

const isOk = (status) => typeof status === 'number' && status >= 200 && status < 300;

function addEntry(bucket, entry, price) {
  bucket.requests += 1;
  if (entry.initiator === 'user') bucket.userTurns += 1;
  if (!isOk(entry.status)) bucket.errors += 1;
  if (typeof entry.attempt === 'number' && entry.attempt > 0) bucket.retries += 1;
  if (entry.failover) bucket.failovers += 1;
  if (entry.healed) bucket.repairs += 1;

  const tokensIn = numberOr(entry.tokensIn);
  const tokensOut = numberOr(entry.tokensOut);
  const hasTokens = tokensIn !== undefined || tokensOut !== undefined;
  if (hasTokens) {
    bucket.tokensIn += tokensIn ?? 0;
    bucket.tokensCached += numberOr(entry.tokensCached) ?? 0;
    bucket.tokensOut += tokensOut ?? 0;
    bucket.tokensReasoning += numberOr(entry.tokensReasoning) ?? 0;
    if (price) {
      const cost = entryCost(entry, price);
      if (cost) {
        bucket.cost += cost.cost;
        bucket.costKnown += 1;
        if (cost.peak) bucket.peakCost += cost.cost;
      }
    } else {
      bucket.missingPrice += 1;
    }
  } else {
    bucket.missingTokens += 1;
  }
  bucket.copilotUnits += numberOr(entry.copilotUnits) ?? 0;

  const duration = numberOr(entry.totalMs) ?? numberOr(entry.ms);
  if (duration !== undefined) bucket.durations.push(duration);
}

function finalize(bucket) {
  return {
    requests: bucket.requests,
    userTurns: bucket.userTurns,
    errors: bucket.errors,
    retries: bucket.retries,
    failovers: bucket.failovers,
    repairs: bucket.repairs,
    tokensIn: bucket.tokensIn,
    tokensCached: bucket.tokensCached,
    tokensOut: bucket.tokensOut,
    tokensReasoning: bucket.tokensReasoning,
    cachedPct: bucket.tokensIn > 0 ? (bucket.tokensCached / bucket.tokensIn) * 100 : undefined,
    reasoningPct: bucket.tokensOut > 0 ? (bucket.tokensReasoning / bucket.tokensOut) * 100 : undefined,
    p50: percentile(bucket.durations, 0.5),
    p95: percentile(bucket.durations, 0.95),
    cost: bucket.costKnown > 0 ? bucket.cost : undefined,
    costAtPeak: bucket.costKnown > 0 ? bucket.peakCost : undefined,
    missingTokens: bucket.missingTokens,
    missingPrice: bucket.missingPrice,
    copilotUnits: bucket.copilotUnits > 0 ? bucket.copilotUnits : undefined,
  };
}

function sinceTime(since) {
  if (since === undefined || since === null) return undefined;
  const ms = since instanceof Date ? since.getTime() : typeof since === 'number' ? since : typeof since === 'string' ? Date.parse(since) : NaN;
  return Number.isFinite(ms) ? ms : undefined;
}

function entryTime(entry) {
  if (typeof entry.at === 'number') return Number.isFinite(entry.at) ? entry.at : NaN;
  return typeof entry.at === 'string' ? Date.parse(entry.at) : NaN;
}

function buildInsights(list, totals, providers) {
  const insights = [];
  const withUsage = list.filter((entry) => numberOr(entry.tokensIn) !== undefined || numberOr(entry.tokensOut) !== undefined).length;

  if (withUsage >= 10 && totals.cachedPct !== undefined && totals.cachedPct < 50) {
    insights.push(`Cached input is ${Math.round(totals.cachedPct)}% of tokens in. Keep a chat on one model; switching resets the cache.`);
  }
  if (withUsage > 0) {
    const averageIn = totals.tokensIn / withUsage;
    if (averageIn > 100000) {
      insights.push(`Average input is ${Math.round(averageIn)} tokens per request. Start a new chat for a new task.`);
    }
  }
  if (totals.reasoningPct !== undefined && totals.reasoningPct > 60) {
    insights.push(`Reasoning is ${Math.round(totals.reasoningPct)}% of output tokens. Use low or medium effort for routine work.`);
  }

  const noisy = [...providers.entries()]
    .filter(([, p]) => p.requests >= 10 && p.errors / p.requests >= 0.05)
    .sort((a, b) => b[1].errors / b[1].requests - a[1].errors / a[1].requests);
  for (const [name, p] of noisy) {
    const [status] = [...p.statuses.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
    insights.push(`${name} had ${Math.round((p.errors / p.requests) * 100)}% errors, most commonly ${status}. Check the provider or use a fallback upstream.`);
  }

  if (totals.cost !== undefined && totals.cost > 0 && totals.costAtPeak / totals.cost >= 0.3) {
    insights.push(`${Math.round((totals.costAtPeak / totals.cost) * 100)}% of estimated cost was at peak rates. Defer heavy work to off-peak.`);
  }
  return insights.slice(0, 4);
}

function summarize(entries, { since, prices } = {}) {
  const cutoff = sinceTime(since);
  const list = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || typeof entry !== 'object') continue;
    if (cutoff !== undefined) {
      const time = entryTime(entry);
      if (!Number.isFinite(time) || time < cutoff) continue;
    }
    list.push(entry);
  }

  const totalBucket = emptyBucket();
  const rows = new Map();
  const providers = new Map();
  for (const entry of list) {
    const price = priceFor(entry, prices);
    addEntry(totalBucket, entry, price);

    const key = `${entry.upstream}\u0000${entry.model ?? ''}`;
    let row = rows.get(key);
    if (!row) {
      row = { upstream: entry.upstream, model: entry.model, bucket: emptyBucket() };
      rows.set(key, row);
    }
    addEntry(row.bucket, entry, price);

    const name = entry.upstream ?? 'unknown';
    let provider = providers.get(name);
    if (!provider) {
      provider = { requests: 0, errors: 0, statuses: new Map() };
      providers.set(name, provider);
    }
    provider.requests += 1;
    if (!isOk(entry.status)) {
      provider.errors += 1;
      const status = String(entry.status);
      provider.statuses.set(status, (provider.statuses.get(status) || 0) + 1);
    }
  }

  const totals = finalize(totalBucket);
  const rowList = [...rows.values()]
    .map(({ upstream, model, bucket }) => ({ upstream, model, ...finalize(bucket) }))
    .sort((a, b) => b.requests - a.requests || b.tokensIn + b.tokensOut - (a.tokensIn + a.tokensOut) || String(a.upstream).localeCompare(String(b.upstream)) || String(a.model ?? '').localeCompare(String(b.model ?? '')));

  return { totals, rows: rowList, insights: buildInsights(list, totals, providers) };
}

module.exports = { summarize };
