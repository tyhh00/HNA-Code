// Optional resource containment (Linux, systemd + cgroup v2).
//
// Every cell runs in its own transient systemd scope with a memory cap, and all the scopes sit in
// one slice with a total cap. The kernel enforces both, so a runaway agent (or a whole swarm) is
// killed inside its own box instead of taking down whatever else the machine is running.
//
// Fails closed: with limits on and no way to apply them, a cell refuses to start.
const fs = require('fs');
const path = require('path');
const { spawnSync, execFile } = require('child_process');

const DEFAULTS = { enabled: false, slice: 'hna.slice', totalMem: '', cellMem: '3G', cpu: '' };
const MEM = /^\d+(\.\d+)?[KMGT]?$/;
const CPU = /^\d+%$/;
const SLICE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*\.slice$/;

const clean = (v, re, fallback) => { const s = String(v == null ? '' : v).trim(); return re.test(s) ? s : fallback; };

// HNA_LIMITS (JSON, set by the server's command-line flags) wins over the saved settings, so an
// operator's caps can't be loosened from the UI.
function effective(settings) {
  let env = null;
  try { env = process.env.HNA_LIMITS ? JSON.parse(process.env.HNA_LIMITS) : null; } catch (_) {}
  const raw = { ...DEFAULTS, ...((settings && settings.limits) || {}), ...(env || {}) };
  return {
    enabled: !!raw.enabled, locked: !!env,
    slice: clean(raw.slice, SLICE, DEFAULTS.slice),
    totalMem: clean(raw.totalMem, MEM, ''),
    cellMem: clean(raw.cellMem, MEM, DEFAULTS.cellMem),
    cpu: clean(raw.cpu, CPU, ''),
  };
}

let supported = null;
function isSupported() {
  if (supported !== null) return supported;
  if (process.platform !== 'linux') return (supported = false);
  try {
    if (!fs.existsSync('/sys/fs/cgroup/cgroup.controllers')) return (supported = false);
    const r = spawnSync('systemd-run', ['--user', '--scope', '--quiet', '--collect', 'true'], { timeout: 5000, stdio: 'ignore' });
    supported = r.status === 0;
  } catch (_) { supported = false; }
  return supported;
}

// Set the pool's total. With neither value given the slice is left as the admin configured it
// (e.g. a persistent agents.slice unit), so the app never overrides a cap it wasn't asked to set.
function applyPool(lim) {
  if (!lim.enabled || !isSupported()) return true;
  const props = [];
  if (lim.totalMem) props.push(`MemoryMax=${lim.totalMem}`, 'MemorySwapMax=0');
  if (lim.cpu) props.push(`CPUQuota=${lim.cpu}`);
  if (!props.length) return true;
  const r = spawnSync('systemctl', ['--user', 'set-property', '--runtime', lim.slice, ...props], { timeout: 5000, stdio: 'ignore' });
  return r.status === 0;
}

// Wrap a cell's command. --scope execs in place: same pid, same tty, same environment.
// The oom_score_adj makes the kernel prefer an agent over anything else if the whole host runs out.
function wrap(cmd, lim) {
  return {
    file: 'systemd-run',
    args: ['--user', '--scope', '--quiet', '--collect', `--slice=${lim.slice}`,
      '-p', `MemoryMax=${lim.cellMem}`, '-p', 'MemorySwapMax=0', '-p', 'OOMPolicy=continue', '--',
      '/bin/sh', '-c', 'echo 800 > /proc/self/oom_score_adj 2>/dev/null; exec "$@"', 'hna-cell', cmd.file, ...cmd.args],
  };
}

// Live pool usage for the toolbar: { used, max, oomKills } in bytes, or null if nothing runs yet.
function poolStatus(lim) {
  return new Promise((resolve) => {
    if (!lim.enabled || !isSupported()) { resolve(null); return; }
    execFile('systemctl', ['--user', 'show', '-p', 'ControlGroup', '--value', lim.slice], { timeout: 4000 }, (err, out) => {
      const cg = String(out || '').trim();
      if (err || !cg) { resolve(null); return; }
      const read = (f) => { try { return fs.readFileSync(path.join('/sys/fs/cgroup', cg, f), 'utf8').trim(); } catch (_) { return ''; } };
      // memory.current counts reclaimable file cache; subtract it or the pool looks full after a build.
      const inactive = +((/^inactive_file (\d+)$/m.exec(read('memory.stat')) || [])[1] || 0);
      const max = read('memory.max');
      resolve({
        used: Math.max(0, (+read('memory.current') || 0) - inactive),
        max: /^\d+$/.test(max) ? +max : null,
        oomKills: +((/^oom_kill (\d+)$/m.exec(read('memory.events')) || [])[1] || 0),
      });
    });
  });
}

module.exports = { DEFAULTS, effective, isSupported, applyPool, wrap, poolStatus };
