// Just enough of Electron's main-process API for src/main/main.js to run under plain Node.
// A BrowserWindow here is a "board" that lives on the server; a browser tab attaches to it through
// the hub (see hub.js). Closing the tab detaches; it does not close the board or its sessions.
const { EventEmitter } = require('events');
const os = require('os');
const path = require('path');

function createElectron({ hub, dataDir }) {
  let nextId = 1;
  const all = new Set();

  class WebContents extends EventEmitter {
    constructor(win) { super(); this.id = nextId++; this.win = win; }
    send(channel, ...args) { hub.toBoard(this.win, channel, args); }
    isDestroyed() { return this.win.isDestroyed(); }
    setWindowOpenHandler() {}
    getZoomLevel() { return 0; }   // the browser does its own zoom
    setZoomLevel() {}
  }

  class BrowserWindow extends EventEmitter {
    constructor(opts = {}) {
      super();
      this.boardId = opts.hnaId || 'home';
      this.title = opts.title || 'HNA-Code';
      this.destroyed = false;
      this.webContents = new WebContents(this);
      all.add(this);
      hub.boardOpened(this);
    }
    static getAllWindows() { return [...all]; }
    loadFile() {}
    isDestroyed() { return this.destroyed; }
    isMinimized() { return false; }
    restore() {}
    focus() { hub.boardFocused(this); }
    setTitle(t) { this.title = t; hub.toBoard(this, '__title', [t]); }
    close() {
      if (this.destroyed) return;
      this.emit('close', { preventDefault() {} });
      this.destroyed = true;
      all.delete(this);
      this.emit('closed');
      hub.boardClosed(this);
      // Deliberately no 'window-all-closed': the server outlives its last board.
    }
  }

  class IpcMain extends EventEmitter {
    constructor() { super(); this.handlers = new Map(); }
    handle(channel, fn) { this.handlers.set(channel, fn); }
  }

  const app = Object.assign(new EventEmitter(), {
    getPath: (name) => (name === 'userData' ? dataDir : name === 'home' ? os.homedir() : path.join(dataDir, name)),
    whenReady: () => Promise.resolve(),
    quit() {}, exit() {}, relaunch() {},
  });

  return {
    app, BrowserWindow, ipcMain: new IpcMain(),
    dialog: { showOpenDialog: (_win, opts) => hub.openDialog(opts || {}) },
    // The page handles links and the clipboard itself; nothing useful can happen on a headless box.
    shell: { openExternal: async () => {} },
    clipboard: { readText: () => '', writeText() {}, readImage: () => ({ isEmpty: () => true }) },
    Menu: { setApplicationMenu() {}, buildFromTemplate: () => null },
  };
}

module.exports = { createElectron };
