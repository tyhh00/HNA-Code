// Start the headless server with its own HOME, a stub `claude`, and a private data dir.
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

export const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function until(fn, what, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`FAIL: timed out waiting for ${what}`);
    await sleep(150);
  }
}
export function check(ok, what) { if (!ok) throw new Error(`FAIL: ${what}`); console.log(`  ok  ${what}`); }

// Behaves like Claude Code as far as the app can tell: a session id, a transcript, and hooks.
const FAKE_CLAUDE = `#!/bin/bash
id="sess-$RANDOM$RANDOM"; args="$*"
while [ $# -gt 0 ]; do [ "$1" = "--resume" ] && id="$2"; shift; done
dir="$HOME/.claude/projects/$(pwd | tr '/' '-')"; mkdir -p "$dir"
echo '{"type":"user","cwd":"'"$(pwd)"'","message":{"content":"hello there"}}' >> "$dir/$id.jsonl"
hook() { echo '{"hook_event_name":"x","session_id":"'"$id"'","cwd":"'"$(pwd)"'"}' | bash "$HNA_TEST_HOOK" "$1"; }
hook start
echo "FAKE-CLAUDE args=[$args] id=$id"
while read -r line; do
  case "$line" in
    finish) sleep 2; hook stop; echo done-turn ;;
    *) echo "you said: $line" ;;
  esac
done
`;

export function sandbox() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hna-home-'));
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin); fs.mkdirSync(path.join(home, 'project')); fs.mkdirSync(path.join(home, '.claude'));
  fs.writeFileSync(path.join(bin, 'claude'), FAKE_CLAUDE, { mode: 0o755 });
  // A second CLI that rings the terminal bell when it wants you.
  fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/bash\necho FAKE-CODEX\nwhile read -r l; do sleep 2; printf "\\a"; echo rang; done\n', { mode: 0o755 });
  fs.writeFileSync(path.join(home, '.profile'), `export PATH="${bin}:$PATH"\n`);
  fs.writeFileSync(path.join(home, '.bashrc'), "PS1='$ '\n");
  return home;
}

export async function startServer(home, args = [], port = 17420 + Math.floor(Math.random() * 2000)) {
  const env = { ...process.env, HOME: home, SHELL: '/bin/bash', HNA_TEST_HOOK: path.join(root, 'src/hooks/signal.sh') };
  for (const k of Object.keys(env)) if (/^(CLAUDE|CW_|CC_|HNA_LIMITS|XDG_CONFIG)/.test(k)) delete env[k];
  env.CW_NO_IMPORT = '1'; // the stub's transcripts would otherwise trigger the import prompt
  const data = path.join(home, 'data');
  const proc = spawn(process.execPath, [path.join(root, 'bin/hna-code-server.js'), '--port', String(port), '--data-dir', data, ...args], { env });
  let log = '';
  proc.stdout.on('data', (d) => (log += d)); proc.stderr.on('data', (d) => (log += d));
  const exited = new Promise((r) => proc.on('exit', (code) => r(code)));
  await Promise.race([
    until(() => log.includes('is running'), 'server start'),
    exited.then((c) => { throw new Error(`server exited (${c}): ${log}`); }),
  ]);
  const token = fs.readFileSync(path.join(data, 'token'), 'utf8').trim();
  return { port, token, data, base: `http://127.0.0.1:${port}`, log: () => log, stop: async () => { proc.kill('SIGTERM'); await exited; } };
}
