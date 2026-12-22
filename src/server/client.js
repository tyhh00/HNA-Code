// Runs in the browser before the desktop preload: a stand-in for Electron's renderer-side modules,
// backed by a WebSocket, plus the few things a browser has to draw for itself (folder picker,
// connection overlay).
(function () {
  const board = decodeURIComponent(location.pathname.split('/').pop());
  const listeners = new Map(); // channel -> [fn]
  const calls = new Map();     // request id -> { resolve, reject }
  const queue = [];
  let seq = 0, ws = null, leaving = false;

  const post = (obj) => { const s = JSON.stringify(obj); if (ws && ws.readyState === 1) ws.send(s); else queue.push(s); };
  const request = (obj) => new Promise((resolve, reject) => { const id = ++seq; calls.set(id, { resolve, reject }); post({ ...obj, id }); });
  const go = (url) => { leaving = true; location.assign(url); };

  const ipcRenderer = {
    send: (c, ...a) => post({ t: 'send', c, a }),
    invoke: (c, ...a) => request({ t: 'inv', c, a }),
    // Only the clipboard uses this. The page reads the clipboard through paste events instead.
    sendSync: (c) => (c === 'clipboard:hasImage' ? false : ''),
    on: (c, fn) => { if (!listeners.has(c)) listeners.set(c, []); listeners.get(c).push(fn); },
  };

  function connect() {
    ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/${board}`);
    ws.onopen = () => { for (const s of queue.splice(0)) ws.send(s); };
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.t === 'msg') {
        if (m.c === '__title') document.title = m.a[0];
        for (const fn of listeners.get(m.c) || []) fn({}, ...m.a);
      } else if (m.t === 'res') {
        const c = calls.get(m.id); calls.delete(m.id);
        if (c) { if ('e' in m) c.reject(new Error(m.e)); else c.resolve(m.v); }
      } else if (m.t === 'hello') document.title = m.title;
      else if (m.t === 'go') go(m.url);
      else if (m.t === 'dialog') pickPath(m);
      else if (m.t === 'taken') { leaving = true; notice('This board is open in another tab', 'Your sessions are still running.', 'Use it here'); }
    };
    ws.onclose = () => { if (!leaving) reconnect(); };
  }
  // The server keeps every session and its screen, so recovering is just loading the page again.
  async function reconnect() {
    leaving = true;
    notice('Connection lost', 'Your sessions keep running on the server. Reconnecting…');
    for (;;) {
      await new Promise((r) => setTimeout(r, 1500));
      try { if ((await fetch('/healthz', { cache: 'no-store' })).ok) { location.reload(); return; } } catch (_) {}
    }
  }
  window.addEventListener('pagehide', () => { leaving = true; });
  window.addEventListener('pageshow', (e) => { if (e.persisted) location.reload(); });

  // ---- small DOM helpers ---------------------------------------------------
  function el(tag, props = {}, ...kids) { const n = Object.assign(document.createElement(tag), props); n.append(...kids); return n; }
  function overlay(...kids) {
    const card = el('div', { className: 'import-card' }, ...kids);
    card.style.width = '560px';
    const ov = el('div', { className: 'web-overlay' }, card);
    document.body.append(ov);
    return ov;
  }
  function notice(title, text, action) {
    document.querySelectorAll('.web-overlay').forEach((n) => n.remove());
    const kids = [el('div', { className: 'import-head', textContent: title }), el('p', { className: 'import-sub', textContent: text })];
    if (action) kids.push(el('div', { className: 'import-foot' }, el('span', { className: 'spacer' }), el('button', { className: 'big-btn', textContent: action, onclick: () => location.reload() })));
    overlay(...kids);
  }

  // Folder / file picker for a path on the server.
  function pickPath({ id, title, directory, extensions }) {
    const input = el('input', { type: 'text', className: 'web-path', spellcheck: false });
    input.setAttribute('aria-label', 'Path');
    const list = el('div', { className: 'imp-list web-list' });
    const hidden = el('input', { type: 'checkbox' });
    const status = el('span', { className: 'hint' });
    let current = null;
    const finish = (path) => { ov.remove(); document.removeEventListener('keydown', onKey, true); post({ t: 'dialog', id, path }); };
    const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(null); } };
    const row = (icon, name, onclick) => el('button', { className: 'web-row', onclick }, el('span', { textContent: icon }), el('span', { textContent: name }));
    const join = (name) => (current.dir === '/' ? '/' : current.dir + '/') + name;
    function draw() {
      const show = (n) => hidden.checked || !n.startsWith('.');
      const okFile = (n) => !extensions.length || extensions.includes(n.split('.').pop().toLowerCase());
      list.replaceChildren(
        ...(current.dir === '/' ? [] : [row('↑', 'Parent folder', () => load(current.parent))]),
        ...current.dirs.filter(show).map((n) => row('📁', n, () => load(join(n)))),
        ...current.files.filter((n) => show(n) && okFile(n)).map((n) => row('📄', n, () => finish(join(n)))));
      status.textContent = current.error ? `Can't open this folder (${current.error})` : '';
    }
    async function load(p) {
      current = await request({ t: 'ls', path: p, files: !directory });
      input.value = current.dir;
      draw();
      return !current.error;
    }
    hidden.onchange = draw;
    input.onkeydown = (e) => { e.stopPropagation(); if (e.key === 'Enter') load(input.value); if (e.key === 'Escape') finish(null); };
    const foot = el('div', { className: 'import-foot' },
      el('label', { className: 'hint' }, hidden, ' Show hidden'), status, el('span', { className: 'spacer' }),
      el('button', { className: 'ghost-btn', textContent: 'Cancel', onclick: () => finish(null) }));
    if (directory) foot.append(el('button', { className: 'big-btn', textContent: 'Open this folder', onclick: async () => { if (await load(input.value)) finish(current.dir); } }));
    const ov = overlay(el('div', { className: 'import-head', textContent: title }), input, list, foot);
    document.addEventListener('keydown', onKey, true);
    load('~').then(() => input.focus());
  }

  async function writeClipboard(text) {
    try { await navigator.clipboard.writeText(text); return; } catch (_) {}
    const t = el('textarea', { value: text }); // plain-HTTP origins other than localhost
    document.body.append(t); t.select(); document.execCommand('copy'); t.remove();
  }

  window.__hna = {
    require: () => ({
      ipcRenderer,
      contextBridge: { exposeInMainWorld: (name, api) => { window[name] = { ...api }; } },
      webUtils: { getPathForFile: () => null },
    }),
    // Called once the desktop preload has defined window.grid: replace what a browser does itself.
    installed() {
      Object.assign(window.grid, {
        web: true,
        openExternal: (url) => { if (/^https?:\/\//.test(url)) window.open(url, '_blank', 'noopener,noreferrer'); },
        clipboardWrite: (text) => { writeClipboard(String(text || '')); },
        // Store a pasted or dropped file on the server; resolves to its path there.
        upload: async (file) => {
          const r = await fetch(`/upload?name=${encodeURIComponent(file.name || 'image.png')}`, { method: 'POST', body: file });
          if (!r.ok) throw new Error(await r.text());
          return r.text();
        },
      });
      document.addEventListener('DOMContentLoaded', () => document.body.classList.add('web'));
      connect();
    },
  };
})();
