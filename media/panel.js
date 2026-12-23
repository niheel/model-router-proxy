'use strict';

(function () {
  const vscode = acquireVsCodeApi();
  const input = document.getElementById('filter');
  const summary = document.getElementById('summary');
  const statusBox = document.getElementById('status');
  const list = document.getElementById('list');
  const empty = document.getElementById('empty');
  const more = document.getElementById('more');
  const main = document.getElementById('scroll');
  const rangeButtons = [...document.querySelectorAll('#ranges button')];
  const cards = document.getElementById('cards');
  const note = document.getElementById('note');
  const insightsBox = document.getElementById('insights-box');
  const insights = document.getElementById('insights');
  const modelsBody = document.getElementById('models-body');

  let current;
  let waiting = false;
  let settle;
  let typing;

  const DASH = '—';
  const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);

  function fmtTokens(value) {
    const n = num(value);
    if (n === undefined) return DASH;
    if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
    if (n >= 1e4) return `${(n / 1e3).toFixed(0)}k`;
    if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
    return String(Math.round(n));
  }

  function fmtCost(value) {
    const n = num(value);
    if (n === undefined) return DASH;
    if (n === 0) return '$0';
    if (n >= 1) return `$${n.toFixed(2)}`;
    if (n >= 0.01) return `$${n.toFixed(3)}`;
    if (n < 0.0001) return '<$0.0001';
    return `$${n.toFixed(4)}`;
  }

  function fmtUnits(value) {
    const n = num(value);
    if (n === undefined) return DASH;
    if (n === 0) return '0';
    if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
    if (n >= 1e4) return `${(n / 1e3).toFixed(0)}k`;
    if (n >= 1000) return `${(n / 1e3).toFixed(1)}k`;
    if (n < 0.01) return '<0.01';
    if (n >= 100) return n.toFixed(0);
    return n.toFixed(2);
  }

  function fmtPct(value) {
    const n = num(value);
    return n === undefined ? DASH : `${Math.round(n)}%`;
  }

  function fmtMs(value) {
    const n = num(value);
    if (n === undefined) return DASH;
    return n >= 1000 ? `${(n / 1000).toFixed(1)}s` : `${Math.round(n)}ms`;
  }

  function askMore() {
    waiting = true;
    vscode.postMessage({ type: 'more' });
    // If nothing more arrives (for example the log was rotated), don't stay stuck.
    clearTimeout(settle);
    settle = setTimeout(() => { waiting = false; }, 1500);
  }

  function div(className, text) {
    const el = document.createElement('div');
    el.className = className;
    el.textContent = text;
    return el;
  }

  function cell(text, title) {
    const td = document.createElement('td');
    td.textContent = text;
    if (title) td.title = title;
    return td;
  }

  function statCard(label, value, sub) {
    const el = div('stat', '');
    el.append(div('label', label), div('value', value));
    if (sub) el.append(div('sub', sub));
    return el;
  }

  function renderCards(totals) {
    const hasUsage = totals.requests > totals.missingTokens;
    const fragment = document.createDocumentFragment();
    fragment.append(
      statCard('est. cost', fmtCost(totals.cost)),
      statCard('Copilot units', fmtUnits(totals.copilotUnits), 'separate from USD'),
      statCard('requests / user turns', `${totals.requests} / ${totals.userTurns}`),
      statCard('tokens in', hasUsage ? fmtTokens(totals.tokensIn) : DASH, `cached ${fmtPct(totals.cachedPct)}`),
      statCard('tokens out', hasUsage ? fmtTokens(totals.tokensOut) : DASH, `reasoning ${fmtPct(totals.reasoningPct)}`),
      statCard('p50 / p95', `${fmtMs(totals.p50)} / ${fmtMs(totals.p95)}`),
      statCard('errors / retries', `${totals.errors} / ${totals.retries}`),
    );
    cards.replaceChildren(fragment);
    if (!totals.requests) {
      note.textContent = 'No requests in this range.';
      return;
    }
    const verb = totals.missingTokens === 1 ? 'request lacks' : 'requests lack';
    let text = `${totals.missingTokens} of ${totals.requests} ${verb} token data`;
    if (totals.missingPrice > 0) text += `; ${totals.missingPrice} lack a price`;
    note.textContent = `${text}.`;
  }

  function renderInsights(items) {
    const visible = Array.isArray(items) && items.length > 0;
    insightsBox.hidden = !visible;
    const fragment = document.createDocumentFragment();
    if (visible) {
      for (const text of items) {
        const li = document.createElement('li');
        li.textContent = text;
        fragment.append(li);
      }
    }
    insights.replaceChildren(fragment);
  }

  function renderModels(rows) {
    const fragment = document.createDocumentFragment();
    if (!Array.isArray(rows) || rows.length === 0) {
      const tr = document.createElement('tr');
      const td = cell('No requests in this range.');
      td.colSpan = 7;
      tr.append(td);
      fragment.append(tr);
      modelsBody.replaceChildren(fragment);
      return;
    }
    for (const row of rows) {
      const tr = document.createElement('tr');
      const model = document.createElement('td');
      model.append(div('m-up', row.upstream || DASH));
      if (row.model) model.append(div('m-name', row.model));
      const hasTokens = row.requests > row.missingTokens;
      const tokens = hasTokens ? fmtTokens((row.tokensIn || 0) + (row.tokensOut || 0)) : DASH;
      const tokensTitle = hasTokens ? `${row.tokensIn} in / ${row.tokensOut} out` : undefined;
      tr.append(
        model,
        cell(String(row.requests)),
        cell(tokens, tokensTitle),
        cell(fmtCost(row.cost)),
        cell(fmtUnits(row.copilotUnits)),
        cell(fmtMs(row.p50)),
        cell(String(row.errors)),
      );
      fragment.append(tr);
    }
    modelsBody.replaceChildren(fragment);
  }

  function render(msg) {
    waiting = false;
    const keepScroll = current && current.filter === msg.filter && current.range === msg.range ? main.scrollTop : 0;
    current = msg;

    summary.textContent = msg.filter
      ? `${msg.matched} of ${msg.total} match “${msg.filter}”`
      : `${msg.total} request${msg.total === 1 ? '' : 's'}, newest first`;

    for (const button of rangeButtons) {
      const active = button.dataset.range === msg.range;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    }

    statusBox.className = msg.status.healthy ? 'card' : 'card bad';
    const backups = (Array.isArray(msg.copilot) ? msg.copilot : []).map(({ model, allowed }) => div('up', `Copilot backup ${model}: ${allowed ? 'allowed' : 'not yet'}`));
    statusBox.replaceChildren(div('title', msg.status.text), div('detail', msg.status.detail), ...msg.upstreams.map((u) => div('up', u)), ...backups);

    const stats = msg.stats || {};
    renderCards(stats.totals || {});
    renderInsights(stats.insights || []);
    renderModels(stats.rows || []);

    const fragment = document.createDocumentFragment();
    for (const e of msg.entries) {
      const li = document.createElement('li');
      li.className = `request ${e.level}`;
      li.title = e.detail;
      const top = document.createElement('div');
      top.className = 'top';
      const upstream = document.createElement('span');
      upstream.className = 'upstream';
      upstream.textContent = e.upstream;
      const time = document.createElement('span');
      time.className = 'time';
      time.textContent = e.time;
      top.append(upstream, time);
      li.append(top, div('summary', e.summary), div('tokens', `${fmtTokens(e.tokensIn)} in / ${fmtTokens(e.tokensOut)} out`));
      fragment.append(li);
    }
    list.replaceChildren(fragment);

    empty.hidden = msg.entries.length > 0;
    empty.textContent = msg.total === 0 ? 'No requests logged yet.' : `No requests match “${msg.filter}”.`;
    more.hidden = msg.entries.length >= msg.matched;
    more.textContent = `Load more (${msg.matched - msg.entries.length} older)`;
    main.scrollTop = keepScroll;
  }

  input.addEventListener('input', () => {
    clearTimeout(typing);
    typing = setTimeout(() => {
      waiting = true;
      vscode.postMessage({ type: 'query', filter: input.value });
    }, 150);
  });

  for (const button of rangeButtons) {
    button.addEventListener('click', () => {
      const range = button.dataset.range;
      if (!range || (current && current.range === range)) return;
      waiting = false;
      vscode.postMessage({ type: 'range', range });
    });
  }

  document.getElementById('refresh')?.addEventListener('click', () => {
    waiting = false;
    vscode.postMessage({ type: 'refresh' });
  });
  more.addEventListener('click', () => { if (!waiting) askMore(); });
  main.addEventListener('scroll', () => {
    if (!current || waiting || current.entries.length >= current.matched) return;
    if (main.scrollTop + main.clientHeight >= main.scrollHeight - 100) askMore();
  });

  for (const [id, command] of [['open-settings', 'settings'], ['open-log', 'log']]) {
    document.getElementById(id).addEventListener('click', () => vscode.postMessage({ type: 'command', command }));
  }
  window.addEventListener('message', (event) => {
    if (event.data && event.data.type === 'data') render(event.data);
  });
  vscode.postMessage({ type: 'ready' });
})();
