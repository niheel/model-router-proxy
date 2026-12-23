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

  let current;
  let waiting = false;
  let settle;
  let typing;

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

  function render(msg) {
    waiting = false;
    const keepScroll = current && current.filter === msg.filter ? main.scrollTop : 0;
    current = msg;

    summary.textContent = msg.filter
      ? `${msg.matched} of ${msg.total} match “${msg.filter}”`
      : `${msg.total} request${msg.total === 1 ? '' : 's'}, newest first`;

    statusBox.className = msg.status.healthy ? 'card' : 'card bad';
    statusBox.replaceChildren(div('title', msg.status.text), div('detail', msg.status.detail), ...msg.upstreams.map((u) => div('up', u)));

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
      li.append(top, div('summary', e.summary));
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
