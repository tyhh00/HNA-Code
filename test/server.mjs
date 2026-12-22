// Headless server, driven by a real browser: sign-in, terminals, detach/reattach, takeover,
// per-cell agents, glow while nobody is watching, uploads, the folder picker, and restart/resume.
import { chromium } from 'playwright';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { WebSocket } from 'ws';
import { check, sandbox, sleep, startServer, until } from './_server.mjs';

const home = sandbox();
const project = path.join(home, 'project');
let srv = await startServer(home);
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1500, height: 900 } });
ctx.setDefaultTimeout(10000);

const buf = (page, id) => page.evaluate((cid) => {
  const t = window.__cellTerms && window.__cellTerms[cid]; if (!t) return '';
  const b = t.buffer.active; let out = '';
  for (let i = 0; i < b.length; i++) { const l = b.getLine(i); out += (l.isWrapped ? '' : '\n') + l.translateToString(true); }
  return out;
}, id);
const has = (page, id, text) => until(async () => (await buf(page, id)).includes(text), `cell ${id} to show "${text}"`);
const type = async (page, id, text) => { await page.locator(`.cell[data-cell="${id}"] .xterm-helper-textarea`).focus(); await page.keyboard.type(text); await page.keyboard.press('Enter'); };
const pick = async (page, id, label) => {
  await page.locator(`.cell[data-cell="${id}"] .cell-agent`).click();
  await page.locator('.agent-menu .menu-item', { has: page.getByText(label, { exact: true }) }).click();
};
const status = (opts) => new Promise((resolve) => http.get({ host: '127.0.0.1', port: srv.port, ...opts }, (r) => { r.resume(); resolve(r.statusCode); }));
const wsOpens = (headers) => new Promise((resolve) => {
  const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws/home`, { headers });
  ws.on('open', () => { ws.close(); resolve(true); }); ws.on('error', () => resolve(false));
});

try {
  console.log('access');
  const cookie = `hna_${srv.port}=${srv.token}`;
  check(await status({ path: '/b/home' }) === 401, 'no cookie: refused');
  check(await status({ path: '/?token=nope' }) === 401, 'wrong token: refused');
  check(await status({ path: '/package.json', headers: { cookie } }) === 404, 'files outside the allowlist are not served');
  check(!(await wsOpens({ origin: srv.base })), 'websocket without cookie: refused');
  check(!(await wsOpens({ cookie, origin: 'http://127.0.0.1:3000' })), 'websocket from another localhost port: refused');
  check(await wsOpens({ cookie, origin: srv.base }), 'websocket with cookie and our origin: accepted');
  check((fs.statSync(path.join(srv.data, 'token')).mode & 0o777) === 0o600, 'token file is private');

  console.log('open a folder');
  let page = await ctx.newPage();
  const errors = []; ctx.on('weberror', (e) => errors.push(String(e.error())));
  await page.goto(`${srv.base}/?token=${srv.token}`);
  check(!page.url().includes('token'), 'token is gone from the address bar');
  await page.locator('#home-open').click();
  await page.locator('.web-path').fill(project); await page.locator('.web-path').press('Enter');
  await until(async () => (await page.locator('.web-path').inputValue()) === project, 'picker to load');
  await page.getByText('Open this folder').click();
  await page.waitForURL(/\/b\/\w+-w1$/);
  await page.waitForFunction(() => window.__ready);
  const board = page.url();
  await has(page, '0', 'FAKE-CLAUDE args=[]');
  await type(page, '0', 'alpha');
  await has(page, '0', 'you said: alpha');
  check(true, 'picked a folder in the page; cells run the default agent and take input');

  console.log('agents');
  const id0 = /id=(\S+)/.exec(await buf(page, '0'))[1];
  await sleep(600);
  await pick(page, '0', 'Claude · Sonnet');
  await has(page, '0', `args=[--model sonnet --resume ${id0}]`);
  check(true, 'switching Claude model resumes the same conversation');
  await pick(page, '1', 'Codex'); await has(page, '1', 'FAKE-CODEX');
  await pick(page, '2', 'Shell'); await type(page, '2', 'echo rt$((6*7))ok'); await has(page, '2', 'rt42ok');
  check(true, 'other cells run another CLI and a plain shell');
  await page.locator('.cell[data-cell="3"] .cell-agent').click();
  check(await page.locator('.agent-menu .missing').count() > 0, 'agents that are not installed are marked');
  await page.keyboard.press('Escape'); await page.mouse.click(700, 10);

  console.log('upload');
  await page.evaluate(() => {
    const dt = new DataTransfer(); dt.items.add(new File([new Uint8Array([1, 2, 3])], 'my shot.png', { type: 'image/png' }));
    document.querySelector('.cell[data-cell="2"] .xterm-helper-textarea').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  const up = await until(async () => /(\/\S+my_shot\.png)/.exec((await buf(page, '2')).replace(/\n/g, '')), 'uploaded path');
  check(fs.readFileSync(up[1]).length === 3, 'a pasted image lands on the server and its path is typed'); fs.rmSync(up[1]);
  await page.keyboard.press('Control+U');

  console.log('nobody watching');
  await type(page, '2', 'clear; for i in $(seq 1 60); do echo line-$i; sleep 0.05; done; echo LOOP-END');
  await type(page, '0', 'finish'); await type(page, '1', 'x');
  await page.screenshot({ path: path.join(home, 'before.png') });
  await page.close(); await sleep(4500);
  page = await ctx.newPage(); await page.goto(board); await page.waitForFunction(() => window.__ready);
  await has(page, '2', 'LOOP-END');
  const lines = (await buf(page, '2')).split('\n').filter((l) => /^line-\d+$/.test(l));
  check(lines.length === 60 && new Set(lines).size === 60, 'reattach shows output from while the tab was closed, once each');
  check((await buf(page, '0')).includes(id0), 'the Claude cell is the same live session');
  await until(() => page.evaluate(() => window.__glow['0'] === 'idle'), 'Claude cell to glow');
  await until(() => page.evaluate(() => window.__glow['1'] === 'idle'), 'Codex cell to glow');
  check(true, 'agents that finished meanwhile glow: Claude by hook, Codex by bell');

  console.log('takeover');
  const second = await ctx.newPage(); await second.goto(board); await second.waitForFunction(() => window.__ready);
  await page.getByText('open in another tab').waitFor();
  await type(second, '2', 'echo from-second'); await has(second, '2', 'from-second');
  check(true, 'the newest tab drives the board and the old one says so');
  await page.close(); page = second;

  console.log('heavy output');
  await type(page, '2', 'clear; seq 1 400000; echo FLOOD-END');
  await until(async () => /\nFLOOD-END/.test(await buf(page, '2')), 'flood to finish', 60000);
  await type(page, '2', 'echo still-$((40+2))'); await has(page, '2', 'still-42');
  check(true, 'survives 400k lines and stays responsive');

  console.log('restart');
  await sleep(800); await srv.stop();
  await page.getByText('Connection lost').waitFor();
  srv = await startServer(home, [], srv.port);
  await page.waitForFunction(() => window.__ready && !document.querySelector('.web-overlay'), null, { timeout: 20000 });
  check(page.url() === board, 'the open tab reconnects to its board by itself');
  await has(page, '0', `args=[--model sonnet --resume ${id0}]`);
  await has(page, '1', 'FAKE-CODEX');
  check(true, 'after a server restart cells come back with their agent, and Claude resumes');

  console.log('windows');
  await page.locator('#win-btn').click(); await page.locator('#win-menu [data-new]').click();
  await page.waitForURL(/-w2$/); await page.waitForFunction(() => window.__ready);
  await page.locator('#help-btn').click(); await page.locator('#help-menu [data-act="remove"]').click();
  await page.waitForURL(/\/b\/home$/);
  await page.goto(board); await page.waitForFunction(() => window.__ready);
  check((await buf(page, '0')) !== undefined && await status({ path: '/healthz' }) === 200, 'boards open and close without stopping the server');
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
  check(errors.length === 0, `no page errors ${errors.join(' | ')}`);
  console.log('PASS: headless server');
} catch (err) {
  console.error(err); console.error('--- server log\n' + srv.log()); process.exitCode = 1;
} finally {
  await browser.close(); await srv.stop(); fs.rmSync(home, { recursive: true, force: true });
}
