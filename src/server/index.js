// Headless HNA-Code: the same main process and renderer as the desktop app, served to a browser.
// For a Linux box with no display: run it there, reach it over an SSH tunnel.
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const Module = require('module');
const os = require('os');
const path = require('path');
const { WebSocketServer } = require('ws');
const { createElectron } = require('./electron-shim');
const { Hub } = require('./hub');

const ROOT = path.join(__dirname, '..', '..');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml' };
// The only files ever served. Everything else on this machine stays out of reach of HTTP.
const STATIC = {
  '/src/renderer/renderer.js': 'src/renderer/renderer.js',
  '/node_modules/@xterm/xterm/css/xterm.css': 'node_modules/@xterm/xterm/css/xterm.css',
  '/node_modules/@xterm/xterm/lib/xterm.js': 'node_modules/@xterm/xterm/lib/xterm.js',
  '/node_modules/@xterm/addon-fit/lib/addon-fit.js': 'node_modules/@xterm/addon-fit/lib/addon-fit.js',
  '/web/client.js': 'src/server/client.js',
  '/icon.png': 'build/icon-256.png',
};
const MAX_UPLOAD = 50 * 1024 * 1024;
const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

// Anyone holding this token gets a shell as this user, so it lives in a 0600 file and is compared
// in constant time. It persists so a bookmarked, logged-in browser survives a restart.
function loadToken(dataDir) {
  const f = path.join(dataDir, 'token');
  try { const t = fs.readFileSync(f, 'utf8').trim(); if (/^[0-9a-f]{48}$/.test(t)) return t; } catch (_) {}
  const t = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(f, t + '\n', { mode: 0o600 });
  fs.chmodSync(f, 0o600);
  return t;
}
const digest = (s) => crypto.createHash('sha256').update(String(s)).digest();
const same = (a, b) => crypto.timingSafeEqual(digest(a), digest(b));

function page() {
  const html = fs.readFileSync(path.join(ROOT, 'src/renderer/index.html'), 'utf8');
  return html.replace('<meta charset="utf-8" />',
    '<meta charset="utf-8" /><base href="/src/renderer/"><link rel="icon" href="/icon.png">' +
    '<script src="/web/client.js"></script><script src="/web/preload.js"></script>');
}
// The desktop preload is the renderer's API contract. Run it unchanged in the page against a fake
// `electron` whose ipcRenderer is a WebSocket, so the two front ends cannot drift apart.
function preload() {
  const src = fs.readFileSync(path.join(ROOT, 'src/main/preload.js'), 'utf8');
  return `(function (require, process) {\n${src}\n})(window.__hna.require, { platform: ${JSON.stringify(process.platform)} });\nwindow.__hna.installed();\n`;
}

async function start({ host = '127.0.0.1', port = 7420, dataDir, folder, allowRemote = false }) {
  if (!LOOPBACK.has(host) && !allowRemote) {
    throw new Error(`refusing to listen on ${host}: this is a shell on your machine over plain HTTP.\n` +
      'Use an SSH tunnel (see the README), or pass --allow-remote if a TLS proxy or VPN sits in front.');
  }
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const token = loadToken(dataDir);
  const cookieName = `hna_${port}`;

  const hub = new Hub();
  const electron = createElectron({ hub, dataDir });
  hub.electron = electron;
  const load = Module._load;
  Module._load = function (request, ...rest) { return request === 'electron' ? electron : load.call(this, request, ...rest); };
  if (folder) process.env.CW_ROOT_FOLDER = path.resolve(folder);

  const authed = (req) => {
    const m = new RegExp(`(?:^|;\\s*)${cookieName}=([0-9a-f]+)`).exec(req.headers.cookie || '');
    return !!m && same(m[1], token);
  };
  // Cookies ignore ports, so a page on another localhost port (a dev server an agent started, say)
  // would send ours along. Requiring our exact origin is what keeps it out.
  const sameOrigin = (req) => {
    try { return new URL(req.headers.origin).host === req.headers.host; } catch (_) { return false; }
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const send = (code, type, body, extra = {}) => {
      res.writeHead(code, {
        'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', ...extra,
      });
      res.end(body);
    };
    if (url.pathname === '/healthz') return send(200, 'text/plain', 'ok');
    const given = url.searchParams.get('token');
    if (given !== null && same(given, token)) {
      return send(302, 'text/plain', '', {
        Location: '/', 'Set-Cookie': `${cookieName}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`,
      });
    }
    if (!authed(req)) return send(401, 'text/plain', 'Not signed in. Open the link printed by `hna-code-server --print-url`.\n');

    if (req.method === 'POST' && url.pathname === '/upload') {
      if (!sameOrigin(req)) return send(403, 'text/plain', 'bad origin');
      return receiveUpload(req, url, send);
    }
    if (req.method !== 'GET') return send(405, 'text/plain', 'method not allowed');
    if (url.pathname === '/') return send(302, 'text/plain', '', { Location: hub.defaultUrl() });
    const board = /^\/b\/([\w-]+)$/.exec(url.pathname);
    if (board) return hub.resolve(board[1]) ? send(200, MIME['.html'], page()) : send(302, 'text/plain', '', { Location: '/b/home' });
    if (url.pathname === '/web/preload.js') return send(200, MIME['.js'], preload());
    const file = Object.prototype.hasOwnProperty.call(STATIC, url.pathname) && STATIC[url.pathname];
    if (!file) return send(404, 'text/plain', 'not found');
    return send(200, MIME[path.extname(file)], fs.readFileSync(path.join(ROOT, file)));
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    const m = /^\/ws\/([\w-]+)$/.exec(req.url);
    if (!m || !authed(req) || !sameOrigin(req)) { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return; }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const win = hub.resolve(m[1]);
      if (!win) { ws.close(4004, 'no such board'); return; }
      const client = {
        cells: new Map(), goTo: null, onClose: [],
        send: (obj) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj)); },
        backlog: () => ws.bufferedAmount,
      };
      ws.alive = true;
      ws.on('pong', () => { ws.alive = true; });
      ws.on('error', () => {});
      ws.on('message', (raw) => {
        let msg; try { msg = JSON.parse(raw); } catch (_) { return; }
        hub.fromClient(win, client, msg).catch((err) => console.error('[server]', err));
      });
      ws.on('close', () => { hub.detach(win, client); for (const fn of client.onClose) fn(); });
      hub.attach(win, client);
      client.send({ t: 'hello', title: win.title });
    });
  });
  const ping = setInterval(() => {
    for (const ws of wss.clients) { if (!ws.alive) { ws.terminate(); continue; } ws.alive = false; ws.ping(); }
  }, 25000);
  const catchUp = setInterval(() => hub.catchUp(), 250);

  // Bind first: if the port is taken we must fail before any session or hook is touched.
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  require('../main/main.js');
  await hub.ready;

  const stop = () => {
    clearInterval(ping); clearInterval(catchUp);
    // Drop the tabs first: they then wait for the server to return, instead of being sent to the
    // home page as their boards close.
    for (const ws of wss.clients) ws.terminate();
    electron.app.emit('before-quit'); // boards stay marked open, so they come back next time
    for (const win of electron.BrowserWindow.getAllWindows()) win.close();
    server.close();
  };
  return { port: server.address().port, token, stop, hub };
}

// Pasted images and dropped files: stored privately on this machine, and the page types the path.
const uploadDir = () => path.join(os.tmpdir(), `hna-uploads-${process.getuid ? process.getuid() : 'u'}`);
function receiveUpload(req, url, send) {
  const dir = uploadDir();
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = fs.lstatSync(dir); // /tmp is shared: never write through someone else's directory
    if (!st.isDirectory() || (process.getuid && st.uid !== process.getuid())) throw new Error('unsafe upload dir');
  } catch (_) { return send(500, 'text/plain', 'cannot store uploads'); }
  const name = path.basename(url.searchParams.get('name') || 'file').replace(/[^\w.-]+/g, '_').slice(-100) || 'file';
  const file = path.join(dir, `${Date.now()}-${crypto.randomBytes(3).toString('hex')}-${name}`);
  const out = fs.createWriteStream(file, { mode: 0o600, flags: 'wx' });
  let size = 0, failed = false;
  const fail = (code, why) => { if (failed) return; failed = true; out.destroy(); fs.rm(file, { force: true }, () => {}); send(code, 'text/plain', why, { Connection: 'close' }); };
  req.on('data', (c) => { size += c.length; if (size > MAX_UPLOAD) { fail(413, 'too large'); req.resume(); } });
  req.on('aborted', () => fail(400, 'aborted'));
  out.on('error', () => fail(500, 'write failed'));
  out.on('finish', () => { if (!failed) send(200, 'text/plain; charset=utf-8', file); });
  req.pipe(out);
}

module.exports = { start, loadToken };
