// Connects browser tabs to boards.
//
// The desktop renderer lives exactly as long as its sessions. A browser tab does not: it reloads,
// sleeps, and loses its connection. So the hub mirrors every cell in a headless xterm and, when a
// tab attaches, sends a snapshot of the screen + scrollback before any live output.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Terminal } = require('@xterm/headless');
const { SerializeAddon } = require('@xterm/addon-serialize');

const SCROLLBACK = 2000;
const HIGH_WATER = 4 * 1024 * 1024; // stop streaming to a tab this far behind...
const LOW_WATER = 256 * 1024;       // ...and resync it from a snapshot once it has caught up

class Hub {
  constructor() {
    this.electron = null;       // set by index.js once the shim exists
    this.boards = new Map();    // BrowserWindow -> { client, mirrors: Map(cell -> mirror), pending: Map(cell -> signal) }
    this.active = null;         // the client whose message is being handled right now
    this.lastBoard = null;
    this.dialogs = new Map();
    this.dialogSeq = 0;
    this.ready = new Promise((r) => { this.markReady = r; });
  }

  // ---- board lifecycle (called by the shim) --------------------------------
  boardOpened(win) {
    this.boards.set(win, { client: null, mirrors: new Map(), pending: new Map() });
    this.markReady();
    this.boardFocused(win);
  }
  // On the desktop a window comes to the front; here the tab that asked for it goes there.
  boardFocused(win) {
    if (win.boardId !== 'home') this.lastBoard = win;
    if (this.active) this.active.goTo = win;
  }
  boardClosed(win) {
    const b = this.boards.get(win);
    this.boards.delete(win);
    if (this.lastBoard === win) this.lastBoard = [...this.boards.keys()].filter((w) => w.boardId !== 'home').pop() || null;
    if (!b) return;
    for (const m of b.mirrors.values()) m.term.dispose();
    if (b.client && b.client !== this.active) b.client.send({ t: 'go', url: '/' });
    else if (b.client && !b.client.goTo) b.client.goTo = 'root';
  }

  // ---- finding a board for a URL -------------------------------------------
  find(id) { return [...this.boards.keys()].find((w) => w.boardId === id) || null; }
  emit(channel, ...args) { this.electron.ipcMain.emit(channel, { sender: { id: -1 } }, ...args); }
  resolve(id) {
    let win = this.find(id);
    if (!win && id === 'home') { this.emit('window:home'); win = this.find(id); }
    // A board that isn't open (server restarted, or it was closed): reopen it from its saved state.
    if (!win && /^[\w-]+$/.test(id)) { this.emit('window:openExisting', id); win = this.find(id); }
    return win;
  }
  defaultUrl() { return this.urlOf(this.lastBoard); }
  urlOf(win) { return win && win !== 'root' && !win.isDestroyed() ? `/b/${win.boardId}` : '/b/home'; }

  // ---- terminal mirrors ----------------------------------------------------
  mirror(win, cell, cols, rows) {
    const b = this.boards.get(win);
    let m = b.mirrors.get(cell);
    if (!m) {
      const term = new Terminal({ cols: cols || 80, rows: rows || 24, scrollback: SCROLLBACK, allowProposedApi: true });
      const ser = new SerializeAddon();
      term.loadAddon(ser);
      m = { term, ser };
      b.mirrors.set(cell, m);
      // With no tab attached nobody answers terminal queries or hears the bell, so the mirror does.
      term.onData((d) => { if (!b.client) this.dispatch(win, 'send', 'pty:input', [cell, d]); });
      term.onBell(() => { if (!b.client) b.pending.set(cell, { kind: 'bell', cell }); });
    }
    return m;
  }
  dropMirror(b, cell) { const m = b.mirrors.get(cell); if (m) { m.term.dispose(); b.mirrors.delete(cell); } }

  // Snapshot a cell to a tab, then let live output flow. Output that lands while the mirror is
  // still flushing is held back so it is neither lost nor shown twice.
  attachCell(win, client, cell, { reset = false } = {}) {
    const b = this.boards.get(win);
    const m = b && b.mirrors.get(cell);
    if (!m) { client.cells.set(cell, 'live'); return; }
    const held = [];
    client.cells.set(cell, held);
    m.term.write('', () => {
      if (b.client !== client || client.cells.get(cell) !== held) return;
      const snap = m.ser.serialize({ scrollback: SCROLLBACK });
      client.send({ t: 'msg', c: 'pty:data', a: [cell, (reset ? '\x1bc' : '') + snap + held.join('')] });
      client.cells.set(cell, 'live');
    });
  }

  // ---- main -> tab ---------------------------------------------------------
  toBoard(win, channel, args) {
    const b = this.boards.get(win);
    if (!b) return;
    const client = b.client;
    if (channel === 'pty:data') {
      const cell = String(args[0]);
      this.mirror(win, cell).term.write(args[1]);
      if (!client) return;
      const state = client.cells.get(cell);
      if (Array.isArray(state)) state.push(args[1]);
      else if (state === 'live') {
        if (client.backlog() > HIGH_WATER) client.cells.set(cell, 'behind');
        else client.send({ t: 'msg', c: channel, a: args });
      }
      return;
    }
    if (channel === 'pty:exit') this.dropMirror(b, String(args[0]));
    // Signals that arrive with no tab open are kept, or a finished agent would never glow.
    if (channel === 'signal' && !client) { b.pending.set(String(args[0].cell), args[0]); return; }
    if (client) client.send({ t: 'msg', c: channel, a: args });
  }
  // Called on a timer: tabs that fell behind get a fresh snapshot instead of the missed bytes.
  catchUp() {
    for (const [win, b] of this.boards) {
      if (!b.client || b.client.backlog() > LOW_WATER) continue;
      for (const [cell, state] of b.client.cells) if (state === 'behind') this.attachCell(win, b.client, cell, { reset: true });
    }
  }

  // ---- tab -> main ---------------------------------------------------------
  attach(win, client) {
    const b = this.boards.get(win);
    if (b.client) b.client.send({ t: 'taken' }); // one tab drives a board at a time; the newest wins
    b.client = client;
    if (win.boardId !== 'home') this.lastBoard = win;
  }
  detach(win, client) {
    const b = this.boards.get(win);
    if (b && b.client === client) b.client = null;
  }
  dispatch(win, kind, channel, args) {
    const event = { sender: win.webContents, returnValue: undefined };
    if (kind === 'send') { this.electron.ipcMain.emit(channel, event, ...args); return undefined; }
    const fn = this.electron.ipcMain.handlers.get(channel);
    if (!fn) throw new Error(`no handler for ${channel}`);
    return fn(event, ...args);
  }
  async fromClient(win, client, msg) {
    const b = this.boards.get(win);
    if (!b || b.client !== client) return; // a tab that was taken over, or whose board is gone
    if (msg.t === 'dialog') { const done = this.dialogs.get(msg.id); if (done) { this.dialogs.delete(msg.id); done(msg.path); } return; }
    if (msg.t === 'ls') { client.send({ t: 'res', id: msg.id, v: listDir(msg.path, msg.files) }); return; }
    const channel = String(msg.c);
    const args = Array.isArray(msg.a) ? msg.a : [];
    const cell = String(args[0]);

    if (channel === 'cell:ready') {
      const existed = b.mirrors.has(cell);
      const m = this.mirror(win, cell, args[1], args[2]);
      if (args[1] > 0 && args[2] > 0) m.term.resize(args[1], args[2]);
      if (existed) this.dispatch(win, 'send', 'pty:resize', args.slice(0, 3));
      this.attachCell(win, client, cell);
      const sig = b.pending.get(cell);
      if (sig) { b.pending.delete(cell); setImmediate(() => client.send({ t: 'msg', c: 'signal', a: [sig] })); }
    } else if (channel === 'pty:resize') {
      const m = b.mirrors.get(cell);
      if (m && args[1] > 0 && args[2] > 0) m.term.resize(args[1], args[2]);
    } else if (channel === 'cell:dispose') {
      this.dropMirror(b, cell); client.cells.delete(cell); b.pending.delete(cell);
    } else if (channel === 'cell:reload' || channel === 'cell:importSession' || channel === 'cell:setAgent') {
      const m = b.mirrors.get(cell); if (m) m.term.reset(); // the page resets its terminal too
    }

    // Everything main opens or focuses synchronously while handling this message is where the tab
    // should go next. Bulk imports open boards in the background, so they never navigate.
    client.goTo = null;
    this.active = client;
    let value, error;
    try { value = this.dispatch(win, msg.t, channel, args); }
    catch (err) { error = err; }
    finally { this.active = null; }
    const goTo = channel === 'window:newWithSessions' ? null : client.goTo;
    if (msg.t === 'inv') {
      try { if (!error) value = await value; } catch (err) { error = err; }
      client.send(error ? { t: 'res', id: msg.id, e: String(error.message || error) } : { t: 'res', id: msg.id, v: value === undefined ? null : value });
    } else if (error) console.error(`[ipc] ${channel}:`, error);
    if (goTo && goTo !== win) client.send({ t: 'go', url: this.urlOf(goTo) });
  }

  // ---- file dialogs: rendered by the page, answered with a path on this machine ----
  openDialog(opts) {
    const client = this.active;
    if (!client) return Promise.resolve({ canceled: true, filePaths: [] });
    const id = ++this.dialogSeq;
    const directory = (opts.properties || []).includes('openDirectory');
    const extensions = (opts.filters || []).flatMap((f) => f.extensions || []);
    client.send({ t: 'dialog', id, title: opts.title || 'Open', directory, extensions });
    return new Promise((resolve) => {
      this.dialogs.set(id, (p) => resolve(typeof p === 'string' && p ? { canceled: false, filePaths: [p] } : { canceled: true, filePaths: [] }));
      client.onClose.push(() => { if (this.dialogs.delete(id)) resolve({ canceled: true, filePaths: [] }); });
    });
  }
}

function listDir(p, wantFiles) {
  const dir = path.resolve(String(p || '').replace(/^~(?=$|\/)/, os.homedir()) || os.homedir());
  try {
    const dirs = [], files = [];
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      let isDir = e.isDirectory();
      if (e.isSymbolicLink()) { try { isDir = fs.statSync(path.join(dir, e.name)).isDirectory(); } catch (_) { continue; } }
      if (isDir) dirs.push(e.name); else if (wantFiles) files.push(e.name);
    }
    const cmp = (a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' });
    return { dir, parent: path.dirname(dir), dirs: dirs.sort(cmp), files: files.sort(cmp) };
  } catch (err) { return { dir, parent: path.dirname(dir), dirs: [], files: [], error: err.code || String(err) }; }
}

module.exports = { Hub };
