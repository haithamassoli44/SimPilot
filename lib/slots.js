'use strict';
/**
 * Pool slots: atomic reservation, profile-aware selection, safe profile switching, verified hand-over.
 * Leases/heartbeats/queue/idle-shutdown (the rest of the Simulator Manager) wrap reserve()+prepare()+release().
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { CONFIG_DIR, run, readJSON, writeJSONAtomic } = require('./util');
const { tx, event } = require('./db');
const host = require('./host');
const simslim = require('./simslim');

const DEFAULT_CONFIG = {
  maxConcurrentSimulators: 3,
  idleShutdownMinutes: 3,
  runtime: 'com.apple.CoreSimulator.SimRuntime.iOS-27-2',
  // first simulator: only critical pressure / <25% available blocks it (guarantees progress);
  // every additional one needs normal pressure and >=45% available
  resourceGate: { maxPressureLevel: 1, minAvailPct: 45, firstMaxPressureLevel: 2, firstMinAvailPct: 25 },
  bootLock: { settleMaxSec: 180, waitMaxSec: 900 },
  pool: [],
};

function loadConfig() {
  const f = path.join(CONFIG_DIR, 'config.json');
  let c = readJSON(f, null);
  if (!c) {
    const pool = [];
    const txt = path.join(CONFIG_DIR, 'pool.txt');
    if (fs.existsSync(txt)) for (const l of fs.readFileSync(txt, 'utf8').split('\n')) { const [name, udid] = l.trim().split(/\s+/); if (udid) pool.push({ name, udid }); }
    c = { ...DEFAULT_CONFIG, pool };
    writeJSONAtomic(f, c);
  }
  return { ...DEFAULT_CONFIG, ...c, resourceGate: { ...DEFAULT_CONFIG.resourceGate, ...c.resourceGate }, bootLock: { ...DEFAULT_CONFIG.bootLock, ...c.bootLock } };
}

class ManagerError extends Error { constructor(code, msg, detail) { super(msg); this.code = code; this.detail = detail; } }

function syncSlots(db, cfg) {
  const ins = db.prepare('INSERT OR IGNORE INTO slots(udid,name,updated_at) VALUES(?,?,?)');
  for (const s of cfg.pool) ins.run(s.udid, s.name, Date.now());
}

const pidAlive = pid => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

function profileDisabled(file, idx) {
  try { return new Set(simslim.effectiveDisabled(readJSON(file), idx)); } catch { return null; }
}

/**
 * Rank free slots for a request. Lower is better.
 *  0 booted + exact profile        (no boot, no switch)
 *  1 shutdown + exact              (boot only)
 *  2 booted + compatible superset  (no boot; more services than needed) – chosen when a boot is gated
 *  3 shutdown + switch             (switch ~9 s, then boot)
 *  4 booted + incompatible         (shutdown, switch, boot) – only if idle
 */
function rankSlots(rows, liveByUdid, req, idx, refsByUdid = {}) {
  const want = new Set(req.disabled);
  const out = [];
  for (const r of rows) {
    if (r.state !== 'free') continue;
    const live = liveByUdid[r.udid];
    if (!live) continue;                        // deleted/unavailable
    if ((refsByUdid[r.udid] || []).length) continue; // something outside the manager is using it
    const booted = live.state === 'Booted';
    const exact = r.profile_fp === req.fingerprint;
    const have = r.profile_file ? profileDisabled(r.profile_file, idx) : null;
    const compatible = !!have && [...have].every(l => want.has(l));
    let score;
    if (booted && exact) score = 0; else if (!booted && exact) score = 1; else if (booted && compatible) score = 2;
    else if (!booted) score = 3; else score = 4;
    out.push({ row: r, booted, exact, compatible, score, plan: ['ready', 'boot', 'ready-superset', 'switch-boot', 'shutdown-switch-boot'][score] });
  }
  return out.sort((a, b) => a.score - b.score || (a.row.last_used_at || 0) - (b.row.last_used_at || 0));
}

/** Resource protection for a NEW boot. Returns a reason string when the boot must wait, else null. */
function gateCheck(cfg, bootedCount, pr) {
  const g = cfg.resourceGate;
  if (bootedCount >= cfg.maxConcurrentSimulators) return `capacity ${bootedCount}/${cfg.maxConcurrentSimulators} booted`;
  const first = bootedCount === 0;
  const maxLevel = first ? g.firstMaxPressureLevel : g.maxPressureLevel;
  const minAvail = first ? g.firstMinAvailPct : g.minAvailPct;
  if (pr.level > maxLevel) return `memory pressure level ${pr.level} (max ${maxLevel}${first ? ' for the first simulator' : ''})`;
  if (pr.availPct < minAvail) return `available memory ${pr.availPct}% < ${minAvail}%`;
  return null;
}

/** Atomically reserve the best slot. Capacity + resource gate apply only when a new boot is needed. */
function reserve(db, cfg, req, { owner = 'cli', udid } = {}) {
  const idx = simslim.catalogIndex(simslim.catalog());
  syncSlots(db, cfg);
  const devs = host.devices();
  const live = Object.fromEntries(devs.map(d => [d.udid, d]));
  const procs = host.ps();
  const refs = Object.fromEntries(cfg.pool.map(s => [s.udid, host.hostRefs(s.udid, procs)]));
  const bootedCount = devs.filter(d => d.state === 'Booted').length;   // pool + external + Xcode clones + previews
  const pr = host.pressure();
  const token = crypto.randomUUID();
  return tx(db, () => {
    const rows = db.prepare('SELECT * FROM slots').all().filter(r => !udid || r.udid === udid);
    const ranked = rankSlots(rows, live, req, idx, refs);
    const gate = [];
    const pick = ranked.find(c => {
      if (c.score === 1 || c.score === 3) {          // new boot => capacity + resource protection
        const why = gateCheck(cfg, bootedCount, pr);
        if (why) { gate.push(why); return false; }
      }
      return true;
    });
    if (!pick) throw new ManagerError(ranked.length ? 'gate' : 'no-slot', ranked.length ? `allocation paused: ${[...new Set(gate)].join(', ')}` : 'no free pool slot', { gate, pressure: pr });
    const res = db.prepare(`UPDATE slots SET state='reserved', token=?, owner=?, owner_pid=?, reserved_at=?, updated_at=? WHERE udid=? AND state='free'`)
      .run(token, owner, process.ppid || process.pid, Date.now(), Date.now(), pick.row.udid);
    if (res.changes !== 1) throw new ManagerError('race', 'slot was taken concurrently; retry');
    event(db, pick.row.udid, 'reserve', { owner, plan: pick.plan, want: req.fingerprint, had: pick.row.profile_fp });
    return { udid: pick.row.udid, name: pick.row.name, token, plan: pick.plan, exact: pick.exact, booted: pick.booted };
  });
}

function assertOwned(db, udid, token) {
  const r = db.prepare('SELECT state, token FROM slots WHERE udid=?').get(udid);
  if (!r || r.state !== 'reserved' || r.token !== token) throw new ManagerError('not-owner', `slot ${udid} is not reserved by this token`);
}

function acquireLock(db, name, token, owner, ttlMs) {
  return tx(db, () => {
    db.prepare('DELETE FROM locks WHERE name=? AND expires_at < ?').run(name, Date.now());
    const r = db.prepare('INSERT OR IGNORE INTO locks(name,token,owner,expires_at) VALUES(?,?,?,?)').run(name, token, owner, Date.now() + ttlMs);
    return r.changes === 1;
  });
}
function releaseLock(db, name, token) { db.prepare('DELETE FROM locks WHERE name=? AND token=?').run(name, token); }

const sleep = ms => new Promise(r => setTimeout(r, ms));

/** One boot at a time across all agents; the lock is held until the simulator settles. */
async function bootSerialized(db, cfg, udid, token, log) {
  const t0 = Date.now(); const ttl = (cfg.bootLock.settleMaxSec + 120) * 1000;
  while (!acquireLock(db, 'boot', token, udid, ttl)) {
    if (Date.now() - t0 > cfg.bootLock.waitMaxSec * 1000) throw new ManagerError('boot-lock', 'timed out waiting for the boot lock');
    await sleep(2000);
  }
  const waitedMs = Date.now() - t0;
  try {
    assertOwned(db, udid, token);
    const tb = Date.now();
    const b = run('xcrun', ['simctl', 'boot', udid], { timeout: 300000 });
    if (b.code !== 0 && !/current state: Booted/.test(b.stderr)) throw new ManagerError('boot', `simctl boot failed: ${b.stderr.slice(-300)}`);
    const s = run('xcrun', ['simctl', 'bootstatus', udid], { timeout: 600000 });
    if (s.code !== 0) throw new ManagerError('boot', `bootstatus failed: ${s.stderr.slice(-300)}`);
    const readyMs = Date.now() - tb;
    log(`booted ${udid} in ${(readyMs / 1000).toFixed(1)}s; waiting for it to settle (boot lock held)`);
    const st = await host.waitSettled(udid, { max: cfg.bootLock.settleMaxSec * 1000 });
    return { waitedMs, readyMs, settleMs: st.ms, settled: st.settled };
  } finally { releaseLock(db, 'boot', token); }
}

function shutdown(udid) {
  const r = run('xcrun', ['simctl', 'shutdown', udid], { timeout: 120000 });
  if (r.code !== 0 && !/current state: Shutdown/.test(r.stderr)) throw new ManagerError('shutdown', `simctl shutdown failed: ${r.stderr.slice(-300)}`);
}

function quarantine(db, udid, why) {
  db.prepare(`UPDATE slots SET state='quarantined', note=?, token=NULL, updated_at=? WHERE udid=?`).run(why, Date.now(), udid);
  event(db, udid, 'quarantine', { why });
}

/**
 * Bring a reserved slot to the requested profile, booted and verified.
 * Safety: only touches a slot this token reserved; refuses if any host process references the UDID;
 * switches only while shut down; never erases (simslim on rewrites launchd overrides only).
 */
async function prepare(db, cfg, udid, token, req, { log = () => {} } = {}) {
  const idx = simslim.catalogIndex(simslim.catalog());
  const timings = {}; const t0 = Date.now();
  assertOwned(db, udid, token);
  const refs = host.hostRefs(udid);
  if (refs.length) throw new ManagerError('busy', `slot ${udid} is referenced by host processes; not touching it`, refs);
  const row = db.prepare('SELECT * FROM slots WHERE udid=?').get(udid);
  const dev = host.devices().find(d => d.udid === udid);
  let booted = dev?.state === 'Booted';
  const have = row.profile_file ? profileDisabled(row.profile_file, idx) : null;
  const want = new Set(req.disabled);
  const exact = row.profile_fp === req.fingerprint;
  const compatible = !!have && [...have].every(l => want.has(l));
  // A booted slot with a compatible (superset) profile is used as-is: no reboot just to disable more.
  const needSwitch = !(exact || (booted && compatible));
  let profileFile = needSwitch ? req.file : row.profile_file;

  const doSwitch = () => {
    assertOwned(db, udid, token);
    if (host.devices().find(d => d.udid === udid)?.state === 'Booted') {
      if (host.hostRefs(udid).length) throw new ManagerError('busy', 'slot became busy; not shutting it down');
      shutdown(udid); booted = false;
    }
    const ts = Date.now();
    simslim.on(udid, req.file, { preserveBootState: true });
    timings.switchMs = Date.now() - ts;
    db.prepare(`UPDATE slots SET profile_fp=?, profile_name=?, profile_file=?, disabled_count=?, verified_fp=NULL, updated_at=? WHERE udid=?`)
      .run(req.fingerprint, req.name, req.file, req.disabled.length, Date.now(), udid);
    event(db, udid, 'switch', { from: row.profile_fp, to: req.fingerprint, name: req.name, ms: timings.switchMs });
    profileFile = req.file;
    log(`switched ${udid} profile ${row.profile_fp || 'unknown'} -> ${req.fingerprint} (${req.name}) in ${(timings.switchMs / 1000).toFixed(1)}s`);
  };

  if (needSwitch) doSwitch();
  if (!booted) Object.assign(timings, await bootSerialized(db, cfg, udid, token, log));

  // Verify exact overrides of the profile the slot actually carries, then the required services.
  let v = simslim.verify(udid, profileFile);
  if (!v.ok) {
    log(`verify drift on ${udid} (extra ${v.extra.length}, missing ${v.missing.length}); repairing once`);
    event(db, udid, 'verify-drift', v);
    shutdown(udid); booted = false;
    simslim.on(udid, profileFile, { preserveBootState: true });
    Object.assign(timings, await bootSerialized(db, cfg, udid, token, log));
    v = simslim.verify(udid, profileFile);
    if (!v.ok) { quarantine(db, udid, `profile drift after repair: ${JSON.stringify(v).slice(0, 300)}`); throw new ManagerError('verify', 'profile verification failed; slot quarantined', v); }
  }
  const d = simslim.doctor(udid, req.doctor);
  if (!d.ok) {
    const bad = d.features.filter(f => !f.ok);
    quarantine(db, udid, `doctor failed: ${bad.map(f => f.id).join(',')}`);
    throw new ManagerError('doctor', `required services unavailable: ${bad.map(f => `${f.id}(${(f.disabled || []).join(',')})`).join('; ')}`, d);
  }
  const fpNow = exact || needSwitch ? req.fingerprint : row.profile_fp;
  db.prepare('UPDATE slots SET verified_fp=?, verified_at=?, last_used_at=?, updated_at=? WHERE udid=?').run(fpNow, Date.now(), Date.now(), Date.now(), udid);
  event(db, udid, 'ready', { fp: fpNow, requested: req.fingerprint, doctor: req.doctor.length, ms: Date.now() - t0 });
  timings.totalMs = Date.now() - t0;
  return { udid, name: row.name, profile: fpNow === req.fingerprint ? req.name : row.profile_name, fingerprint: fpNow,
    requestedFingerprint: req.fingerprint, exact: fpNow === req.fingerprint, switched: needSwitch, doctor: req.doctor, timings };
}

function release(db, udid, token, { shutdown: doShutdown = false, force = false } = {}) {
  return tx(db, () => {
    const r = db.prepare('SELECT * FROM slots WHERE udid=?').get(udid);
    if (!r) throw new ManagerError('no-slot', `unknown slot ${udid}`);
    if (!force) assertOwned(db, udid, token);
    else if (r.state === 'reserved' && pidAlive(r.owner_pid)) throw new ManagerError('owner-alive', `owner pid ${r.owner_pid} is alive; refusing forced release`);
    if (doShutdown) {
      if (host.hostRefs(udid).length) throw new ManagerError('busy', 'slot is referenced by host processes; not shutting down');
      shutdown(udid);
    }
    db.prepare(`UPDATE slots SET state='free', token=NULL, owner=NULL, owner_pid=NULL, reserved_at=NULL, last_used_at=?, updated_at=? WHERE udid=?`).run(Date.now(), Date.now(), udid);
    event(db, udid, force ? 'release-forced' : 'release', { shutdown: doShutdown });
    return { udid, released: true, shutdown: doShutdown };
  });
}

function status(db, cfg) {
  syncSlots(db, cfg);
  const devs = host.devices(); const live = Object.fromEntries(devs.map(d => [d.udid, d]));
  const procs = host.ps(); const poolSet = new Set(cfg.pool.map(s => s.udid));
  const slots = db.prepare('SELECT * FROM slots ORDER BY name').all().map(r => ({
    udid: r.udid, name: r.name, state: r.state, device: live[r.udid]?.state || 'missing', profile: r.profile_name, fingerprint: r.profile_fp,
    verified: r.verified_fp === r.profile_fp && !!r.verified_at, disabled: r.disabled_count, owner: r.owner,
    ownerAlive: r.state === 'reserved' ? pidAlive(r.owner_pid) : null, hostRefs: host.hostRefs(r.udid, procs).length, note: r.note,
  }));
  const external = devs.filter(d => d.state === 'Booted' && !poolSet.has(d.udid)).map(d => ({ udid: d.udid, name: d.name, set: d.set }));
  const bootLock = db.prepare('SELECT * FROM locks WHERE name=?').get('boot') || null;
  return { config: { max: cfg.maxConcurrentSimulators, idleShutdownMinutes: cfg.idleShutdownMinutes, gate: cfg.resourceGate },
    booted: devs.filter(d => d.state === 'Booted').length, pressure: host.pressure(), slots, external, bootLock };
}

module.exports = { loadConfig, ManagerError, gateCheck, rankSlots, reserve, prepare, release, status, syncSlots, acquireLock, releaseLock, quarantine, shutdown, bootSerialized };
