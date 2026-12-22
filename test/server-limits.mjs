// Resource limits against the real kernel: a cell is placed in the pool, a runaway process in it is
// killed at the cell's cap, and the cell, its neighbours and the server carry on.
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import { spawnSync } from 'child_process';
import { WebSocket } from 'ws';
import { check, sandbox, startServer, until } from './_server.mjs';

const limits = createRequire(import.meta.url)('../src/main/limits.js');
console.log('settings');
const e = limits.effective({ limits: { enabled: true, cellMem: '2G; rm -rf /', totalMem: 'lots', slice: '../x.slice', cpu: '50' } });
check(e.cellMem === '3G' && e.totalMem === '' && e.slice === 'hna.slice' && e.cpu === '', 'malformed values fall back to safe ones');
process.env.HNA_LIMITS = '{"enabled":true,"cellMem":"1G"}';
check(limits.effective({ limits: { enabled: false, cellMem: '64G' } }).cellMem === '1G', 'launch flags win over saved settings');
delete process.env.HNA_LIMITS;

if (!limits.isSupported()) { console.log('SKIP: no systemd user session here, so nothing to enforce'); process.exit(0); }

const home = sandbox();
const slice = `hnatest${process.pid}.slice`;
const srv = await startServer(home, ['--folder', path.join(home, 'project'), '--slice', slice, '--mem-cell', '200M', '--mem-total', '600M', '--cpu', '200%']);
const out = {}; let state = null, pool = null;
try {
  const headers = { cookie: `hna_${srv.port}=${srv.token}`, origin: srv.base };
  const board = (await fetch(srv.base, { headers, redirect: 'manual' })).headers.get('location').split('/').pop();
  const ws = new WebSocket(`${srv.base.replace('http', 'ws')}/ws/${board}`, { headers });
  ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    if (m.c === 'pty:data') out[m.a[0]] = (out[m.a[0]] || '') + m.a[1];
    if (m.c === 'limits') pool = m.a[0].pool || pool;
    if (m.t === 'res') state = m.v;
  });
  await new Promise((r) => ws.on('open', r));
  const send = (c, ...a) => ws.send(JSON.stringify({ t: 'send', c, a }));
  console.log('containment');
  for (const cell of ['0', '1']) send('cell:ready', cell, 200, 24, 'shell');
  send('pty:input', '0', 'cat /proc/self/cgroup /proc/self/oom_score_adj; cat /sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)/memory.max; echo A-$((1+1))\r');
  await until(() => out['0'] && out['0'].includes('A-2'), 'cell 0');
  check(out['0'].includes(slice) && out['0'].includes('209715200') && /\b800\b/.test(out['0']), 'cell runs in the pool with its own cap, first in line if the host runs out');
  send('pty:input', '0', `python3 -c "b=[bytearray(1<<20) for _ in range(2000)]; print('ESC'+'APED')"; echo exit-$?-B\r`);
  await until(() => /exit-\d+-B/.test(out['0'].replace(/exit-\$\?-B/g, '')), 'runaway to end');
  check(out['0'].includes('exit-137-B') && !out['0'].includes('ESCAPED'), 'a process that goes over the cap is killed');
  send('pty:input', '0', 'echo alive-$((40+2))\r'); send('pty:input', '1', 'echo alive-$((40+2))\r');
  await until(() => out['0'].includes('alive-42') && out['1'] && out['1'].includes('alive-42'), 'cells after the kill');
  check(true, 'the cell itself and its neighbour are still running');
  await until(() => pool && pool.oomKills >= 1, 'pool status');
  check(pool.max === 600 * 1048576, `the page is told: ${pool.oomKills} killed, pool of 600M`);
  ws.close();
  console.log('PASS: resource limits');
} catch (err) {
  console.error(err); console.error(out, '\n--- server log\n' + srv.log()); process.exitCode = 1;
} finally {
  await srv.stop();
  spawnSync('systemctl', ['--user', 'stop', slice]);
  fs.rmSync(home, { recursive: true, force: true });
}
