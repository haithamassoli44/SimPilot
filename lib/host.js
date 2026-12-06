'use strict';
/** Host/simulator observation: simctl device state, process trees, pressure. Read-only. */
const { run } = require('./util');

function parseCpuTime(s) {
  let days = 0; if (s.includes('-')) { const [d, r] = s.split('-'); days = +d; s = r; }
  return s.split(':').reduce((acc, p) => acc * 60 + parseFloat(p), 0) + days * 86400;
}

function ps() {
  const r = run('ps', ['-A', '-o', 'pid=,ppid=,time=,command=']);
  const procs = new Map();
  for (const line of r.stdout.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line); if (!m) continue;
    procs.set(+m[1], { pid: +m[1], ppid: +m[2], cpu: parseCpuTime(m[3]), cmd: m[4] });
  }
  return procs;
}

/** pids of the launchd_sim tree for a device. */
function simTree(procs, udid) {
  const kids = new Map();
  for (const p of procs.values()) { if (!kids.has(p.ppid)) kids.set(p.ppid, []); kids.get(p.ppid).push(p.pid); }
  const root = [...procs.values()].find(p => p.cmd.includes('launchd_sim') && p.cmd.includes(udid));
  const out = new Set(); if (!root) return out;
  const st = [root.pid];
  while (st.length) { const x = st.pop(); if (out.has(x)) continue; out.add(x); st.push(...(kids.get(x) || [])); }
  return out;
}

/** Classify a host process that references a simulator UDID. */
function refKind(cmd) {
  if (/AgentDeviceRunner|agent-device/i.test(cmd)) return 'agent-device-runner';
  if (/\bxcodebuild\b/.test(cmd)) return 'xcodebuild';
  if (/maestro/i.test(cmd)) return 'maestro';
  if (/\bsimctl\b/.test(cmd)) return 'simctl';
  if (/\bdetox\b|\bappium\b|WebDriverAgent/i.test(cmd)) return 'test-driver';
  return 'other';
}

/**
 * Host processes (outside the simulator itself) that reference the UDID: xcodebuild -destination id=…,
 * agent-device runners, maestro, simctl spawn/launch … Their presence means "in use": never switch/shutdown.
 * SimPilot's own processes (this process, its ancestors and descendants, other simpilot CLIs) are ignored.
 */
function hostRefs(udid, procs = ps()) {
  const tree = simTree(procs, udid);
  const self = new Set(); let p = procs.get(process.pid);
  while (p) { self.add(p.pid); p = procs.get(p.ppid); if (p && self.has(p.pid)) break; }
  const mine = pid => { let q = procs.get(pid), n = 0; while (q && n++ < 64) { if (q.pid === process.pid) return true; q = procs.get(q.ppid); } return false; };
  return [...procs.values()].filter(x => x.cmd.includes(udid) && !tree.has(x.pid) && !self.has(x.pid) && !mine(x.pid)
    && !/\bps -A\b/.test(x.cmd) && !/simslim (measure|status|verify|doctor|version)/.test(x.cmd) && !/\bsimpilot(\.js)?\b/.test(x.cmd))
    .map(x => ({ pid: x.pid, kind: refKind(x.cmd), cmd: x.cmd.slice(0, 160) }));
}

/** All devices across default + testing (Xcode parallel clones) + previews sets. */
function devices() {
  const out = [];
  for (const set of [null, 'testing', 'previews']) {
    const args = set ? ['simctl', '--set', set, 'list', 'devices', '-j'] : ['simctl', 'list', 'devices', '-j'];
    const r = run('xcrun', args);
    if (r.code !== 0 || !r.stdout.trim()) continue;
    try {
      for (const [rt, devs] of Object.entries(JSON.parse(r.stdout).devices || {}))
        for (const d of devs) out.push({ udid: d.udid, name: d.name, state: d.state, runtime: rt, set: set || 'default' });
    } catch {}
  }
  return out;
}

/** Memory pressure (1 normal, 2 warn, 4 critical) and available %. SIMPILOT_FAKE_PRESSURE='{"level":4,"availPct":10}' for tests. */
function pressure() {
  if (process.env.SIMPILOT_FAKE_PRESSURE) return { swapUsedMB: 0, fake: true, ...JSON.parse(process.env.SIMPILOT_FAKE_PRESSURE) };
  const n = k => +run('sysctl', ['-n', k]).stdout.trim();
  const sw = /used = ([\d.]+)M/.exec(run('sysctl', ['vm.swapusage']).stdout);
  return { level: n('kern.memorystatus_vm_pressure_level'), availPct: n('kern.memorystatus_level'), swapUsedMB: sw ? +sw[1] : null };
}

const pidAlive = pid => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/** Wait until the device's process tree is quiet: < thresh cores for `need` consecutive samples. */
async function waitSettled(udid, { thresh = 0.35, need = 3, interval = 5000, max = 240000 } = {}) {
  const t0 = Date.now(); let prev = null, ok = 0, samples = [];
  while (Date.now() - t0 < max) {
    const procs = ps(); const tree = simTree(procs, udid); const now = Date.now();
    const cpu = new Map([...tree].map(pid => [pid, procs.get(pid)?.cpu || 0]));
    if (prev && tree.size) {
      // per-pid delta (a new pid counts from 0); exited pids drop out instead of producing negative deltas
      let d = 0; for (const [pid, c] of cpu) d += Math.max(0, c - (prev.cpu.get(pid) ?? 0));
      const cores = d / ((now - prev.t) / 1000);
      samples.push(cores);
      ok = cores < thresh ? ok + 1 : 0;
      if (ok >= need) return { settled: true, ms: now - t0 - (need - 1) * interval, samples };
    }
    prev = { cpu, t: now };
    await new Promise(r => setTimeout(r, interval));
  }
  return { settled: false, ms: Date.now() - t0, samples };
}

module.exports = { ps, simTree, hostRefs, refKind, devices, pressure, pidAlive, waitSettled };
