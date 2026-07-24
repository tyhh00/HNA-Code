// Session ownership across accounts. Regression for: an ambient CLAUDE_CONFIG_DIR (exported in the
// user's shell) collapsed profile discovery to ONE account, so resume lists only ever showed the
// launch profile's sessions. Discovery must MERGE the ambient dir with the home scan. On top:
// scans aggregate every profile, duplicates collapse to the SoT and carry their older copies, the
// import list shows the owning account per row, and each port records a hop so the journey
// (personal → work → …) can be shown.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { launchApp, sleep, tmpUserDataDir } from './_helper.mjs';

const udd = tmpUserDataDir();
const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-home-'));
const projDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-proj-'));

const dirA = path.join(fakeHome, '.claude');       // "personal" (home default)
const dirB = path.join(fakeHome, '.claude-work');  // "work" — ALSO pinned via CLAUDE_CONFIG_DIR

const encode = (cwd) => cwd.replace(/[:\\/]/g, '-');
function seedProfile(dir, email, isDefault) {
  fs.mkdirSync(path.join(dir, 'projects'), { recursive: true });
  const cfg = isDefault ? path.join(fakeHome, '.claude.json') : path.join(dir, '.claude.json');
  fs.writeFileSync(cfg, JSON.stringify({
    oauthAccount: { emailAddress: email, organizationName: `${email} Org`, accountUuid: `uuid-${email}` },
  }));
}
function writeTranscript(dir, sessionId, cwd, firstText) {
  const d = path.join(dir, 'projects', encode(cwd));
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, `${sessionId}.jsonl`),
    JSON.stringify({ type: 'user', cwd, message: { role: 'user', content: firstText }, sessionId }) + '\n');
}
const transcriptIn = (dir, sessionId) => path.join(dir, 'projects', encode(projDir), `${sessionId}.jsonl`);

seedProfile(dirA, 'personal@example.com', true);
seedProfile(dirB, 'work@example.com', false);
writeTranscript(dirA, 'OWN-PERS', projDir, 'a personal-only session');
writeTranscript(dirB, 'OWN-WORK', projDir, 'a work-only session');
writeTranscript(dirA, 'OWN-DUP', projDir, 'a session switched between accounts');
writeTranscript(dirB, 'OWN-DUP', projDir, 'a session switched between accounts');
{ const t = Date.now() / 1000 + 5; fs.utimesSync(transcriptIn(dirB, 'OWN-DUP'), t, t); } // work copy is SoT

let fail = false;
const assert = (c, m) => { if (!c) { fail = true; console.log('FAIL:', m); } else console.log('ok:', m); };

const { app, win } = await launchApp({
  launchCmd: 'echo resumed', userDataDir: udd,
  // The regression under test: CLAUDE_CONFIG_DIR pinned to one profile must NOT hide the others.
  extraEnv: { HOME: fakeHome, CLAUDE_CONFIG_DIR: dirB, CW_ROOT_FOLDER: projDir },
});
try {
  await win.waitForFunction(() => window.__ready === true, { timeout: 20000 });
  await sleep(800);

  // ---- ambient CLAUDE_CONFIG_DIR merges with the home scan -------------------
  const profs = await win.evaluate(() => window.grid.listProfiles());
  assert(profs.length === 2, `both profiles discovered despite CLAUDE_CONFIG_DIR being set (got ${profs.length})`);

  // ---- scans aggregate every profile, duplicates collapse to SoT -------------
  const scan = await win.evaluate(() => window.grid.scanWorkspace());
  const byId = Object.fromEntries(scan.sessions.map((s) => [s.sessionId, s]));
  assert(!!byId['OWN-PERS'], 'personal-only session shows up in resume');
  assert(!!byId['OWN-WORK'], 'work-only session shows up in resume');
  assert(scan.sessions.filter((s) => s.sessionId === 'OWN-DUP').length === 1, 'switched session listed once');
  assert(String((byId['OWN-DUP'] || {}).configDir || '').endsWith('.claude-work'), 'duplicate attributed to its SoT (work)');
  const copies = (byId['OWN-DUP'] || {}).copies || [];
  assert(copies.length === 1 && copies[0].label === '.claude', `SoT row carries its older copy (got ${JSON.stringify(copies)})`);
  assert(!(byId['OWN-PERS'] || {}).copies, 'single-profile session has no copies');

  // ---- the import list shows ownership ---------------------------------------
  await win.evaluate((rows) => window.__showImport({ folder: rows.folder, sessions: rows.sessions }, true), scan);
  await sleep(300);
  const ui = await win.evaluate(() => {
    const rows = [...document.querySelectorAll('#imp-list .imp-row')];
    const rowOf = (t) => rows.find((r) => r.textContent.includes(t));
    return {
      chips: document.querySelectorAll('#imp-list .imp-acct').length,
      persChip: (rowOf('personal-only') || {}).textContent || '',
      dupRow: (rowOf('switched between') || {}).textContent || '',
    };
  });
  assert(ui.chips === 3, `every row carries an account chip (got ${ui.chips})`);
  assert(/\.claude(?!-work)/.test(ui.persChip), 'personal session chipped with its owner');
  assert(ui.dupRow.includes('.claude-work') && ui.dupRow.includes('also in .claude'),
    `switched session shows owner + "also in" (got "${ui.dupRow.trim()}")`);
  await win.evaluate(() => document.getElementById('imp-skip').click());

  // ---- a port records a hop, and the journey is shown -------------------------
  await win.evaluate((p) => window.grid.importSession('0', 'OWN-PERS', p, 80, 24), projDir);
  await sleep(1500);
  const res = await win.evaluate((d) => window.grid.switchProfile('0', d, 80, 24, { port: true }), dirB);
  assert(res && res.ok === true && res.ported === true, `port to work succeeded (got ${JSON.stringify(res)})`);
  await sleep(1200);

  const histFile = path.join(udd, 'port-history.json');
  assert(fs.existsSync(histFile), 'port history persisted in HNA-Code data dir (not Claude store)');
  const hist = JSON.parse(fs.readFileSync(histFile, 'utf8'));
  const hops = hist['OWN-PERS'] || [];
  assert(hops.length === 1 && String(hops[0].from).endsWith('.claude') && String(hops[0].to).endsWith('.claude-work'),
    `hop recorded personal -> work (got ${JSON.stringify(hops)})`);

  const prof = await win.evaluate(() => window.grid.cellProfile('0'));
  assert(prof.hops && prof.hops.length === 1, 'cell:profile reports the journey for the badge tooltip');
  const badgeTitle = await win.evaluate(() => document.querySelector('.cell[data-pane="0"] .cell-acct').title);
  assert(/Journey: \.claude → \.claude-work/.test(badgeTitle), `badge tooltip shows the journey (got "${badgeTitle.split('\n').find((l) => l.includes('Journey')) || badgeTitle}")`);

  // Port BACK -> journey grows in order (work would be a 2nd hop: personal -> work -> personal).
  const back = await win.evaluate((d) => window.grid.switchProfile('0', d, 80, 24, { port: true }), dirA);
  assert(back && back.ported === true, 'ported back to personal');
  await sleep(800);
  const hops2 = JSON.parse(fs.readFileSync(histFile, 'utf8'))['OWN-PERS'] || [];
  assert(hops2.length === 2 && String(hops2[1].to).endsWith('.claude') && !String(hops2[1].to).endsWith('.claude-work'),
    `second hop recorded in order (got ${JSON.stringify(hops2.map((h) => h.to))})`);

  console.log(fail ? 'RESULT: FAIL' : 'RESULT: PASS');
} finally {
  await app.close();
}
for (const d of [udd, fakeHome, projDir]) fs.rmSync(d, { recursive: true, force: true });
if (fail) process.exit(1);
