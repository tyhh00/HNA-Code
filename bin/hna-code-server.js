#!/usr/bin/env node
const os = require('os');
const path = require('path');
const { start, loadToken } = require('../src/server/index.js');

const HELP = `hna-code-server: HNA-Code in your browser, for a machine with no display

  --port <n>          port to listen on (default 7420)
  --folder <dir>      open this folder straight away instead of the home page
  --data-dir <dir>    where boards and settings are kept (default ~/.config/hna-code-server)
  --print-url         print the sign-in link and exit
  --host <addr>       listen address (default 127.0.0.1; anything else needs --allow-remote)

Resource limits (Linux with systemd). Any of these turns limits on and locks them:
  --mem-cell <size>   memory cap per cell, e.g. 3G
  --mem-total <size>  memory cap for all cells together, e.g. 12G
  --cpu <percent>     CPU cap for all cells together; 100% is one core, e.g. 1200%
  --slice <name>      put cells in this systemd user slice (default hna.slice)
`;

function parse(argv) {
  const o = { port: 7420, host: '127.0.0.1', dataDir: path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'hna-code-server') };
  const limits = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => { const v = argv[++i]; if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`); return v; };
    const match = (re, hint) => { const v = val(); if (!re.test(v)) throw new Error(`${a}: expected ${hint}, got "${v}"`); return v; };
    switch (a) {
      case '--port': o.port = +match(/^\d{1,5}$/, 'a port number'); break;
      case '--host': o.host = val(); break;
      case '--folder': o.folder = val(); break;
      case '--data-dir': o.dataDir = path.resolve(val()); break;
      case '--allow-remote': o.allowRemote = true; break;
      case '--print-url': o.printUrl = true; break;
      case '--mem-cell': limits.cellMem = match(/^\d+(\.\d+)?[KMGT]$/, 'a size like 3G'); break;
      case '--mem-total': limits.totalMem = match(/^\d+(\.\d+)?[KMGT]$/, 'a size like 12G'); break;
      case '--cpu': limits.cpu = match(/^\d+%$/, 'a percentage like 1200%'); break;
      case '--slice': limits.slice = match(/^[A-Za-z0-9_][A-Za-z0-9_.-]*\.slice$/, 'a name like agents.slice'); break;
      case '-h': case '--help': o.help = true; break;
      default: throw new Error(`unknown option ${a}`);
    }
  }
  if (Object.keys(limits).length) process.env.HNA_LIMITS = JSON.stringify({ enabled: true, ...limits });
  return o;
}

(async () => {
  let o;
  try { o = parse(process.argv.slice(2)); } catch (err) { console.error(`${err.message}\n\n${HELP}`); process.exit(2); }
  if (o.help) { console.log(HELP); return; }
  const link = (port, token) => `http://localhost:${port}/?token=${token}`;
  if (o.printUrl) {
    require('fs').mkdirSync(o.dataDir, { recursive: true, mode: 0o700 });
    console.log(link(o.port, loadToken(o.dataDir)));
    return;
  }
  if (process.env.HNA_LIMITS && !require('../src/main/limits').isSupported()) {
    console.error('Resource limits were requested, but `systemd-run --user --scope` does not work here. Not starting without them.');
    process.exit(1);
  }
  const srv = await start(o);
  // The link carries the sign-in token, so it only goes to a terminal, never into a service log.
  console.log(process.stdout.isTTY ? `HNA-Code is running. Open ${link(srv.port, srv.token)}`
    : `HNA-Code is running on port ${srv.port}. Run hna-code-server --print-url for the sign-in link.`);
  let stopping = false;
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => { if (stopping) return; stopping = true; srv.stop(); setTimeout(() => process.exit(0), 600); });
  }
})().catch((err) => { console.error(err.message || err); process.exit(1); });
