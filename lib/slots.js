'use strict';
/**
 * Slot operations on a slot the caller has leased: safe profile switching, serialized boot, verified hand-over.
 * Every mutating step re-checks ownership (token) and refuses when a host process references the UDID.
 */
const { run } = require('./util');
const { tx, event } = require('./db');
const host = require('./host');
const simslim = require('./simslim');
const { profileDisabled } = require('./scheduler');
const resources = require('./resources');

class SimPilotError extends Error { constructor(code, msg, detail) { super(msg); this.code = code; this.detail = detail; } }

function syncSlots(db, cfg) {
  const ins = db.prepare('INSERT OR IGNORE INTO slots(udid,name,updated_at) VALUES(?,?,?)');
  const ren = db.prepare('UPDATE slots SET name=? WHERE udid=? AND name<>?');
  for (const s of cfg.pool) { ins.run(s.udid, s.name, Date.now()); ren.run(s.name, s.udid, s.name); }
}

function assertOwned(db, udid, token) {
  const r = db.prepare('SELECT state, token FROM slots WHERE udid=?').get(udid);
  if (!r || r.state !== 'reserved' || r.token !== token) throw new SimPilotError('not-owner', `slot ${udid} is not leased by this token`);
}

function setPhase(db, udid, token, phase) {
  db.prepare('UPDATE slots SET phase=?, updated_at=? WHERE udid=? AND token=?').run(phase, Date.now(), udid, token);
}

function lockStaleReason(lock, now, alive = host.isAlive) {
  if (lock.pid) return alive(lock.pid, lock.pid_start) ? null : `holder pid ${lock.pid} gone`;
  return lock.expires_at < now ? 'expired' : null;
}

/** Named lock with holder identity. Expiry is a fallback for legacy locks with no recorded holder. */
function acquireLock(db, name, token, owner, ttlMs, pid = process.pid, pidStart = pid === process.pid ? host.selfStart() : host.procStart(pid) ?? null) {
  return tx(db, () => {
    const cur = db.prepare('SELECT * FROM locks WHERE name=?').get(name);
    const why = cur && lockStaleReason(cur, Date.now());
    if (why) {
      db.prepare('DELETE FROM locks WHERE name=? AND token=?').run(name, cur.token);
      event(db, null, 'lock-reclaimed', { name, owner: cur.owner, pid: cur.pid, why });
    }
    return db.prepare('INSERT OR IGNORE INTO locks(name,token,owner,expires_at,pid,pid_start) VALUES(?,?,?,?,?,?)').run(name, token, owner, Date.now() + ttlMs, pid, pidStart).changes === 1;
  });
}
function releaseLock(db, name, token) { db.prepare('DELETE FROM locks WHERE name=? AND token=?').run(name, token); }
/** Extend a lock this token still holds. false = the lock was lost. */
function refreshLock(db, name, token, ttlMs) {
  return db.prepare('UPDATE locks SET expires_at=? WHERE name=? AND token=?').run(Date.now() + ttlMs, name, token).changes === 1;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Timeouts of the blocking device steps (spawnSync: no timer can refresh a lock while one runs).
const STEP_SEC = { shutdown: 120, switch: simslim.ON_TIMEOUT_SEC, boot: 300, bootstatus: 600 };
/** Boot-lock TTL: longer than the worst case of any single step, refreshed before every step. */
function deviceLockTtlMs(cfg) { return (Math.max(...Object.values(STEP_SEC), cfg.bootLock.settleMaxSec) + 300) * 1000; }

/**
 * Machine-wide device-operation lock ("boot lock"): one profile switch / boot at a time, held until the
 * simulator settles, so the next allocation decision sees the real memory cost of this one.
 * fn(step) must call step('<name>') before each device step: it refreshes the lock and throws if it was lost,
 * so an operation that outlived its lock never touches the device again.
 */
async function withDeviceLock(db, cfg, udid, token, fn) {
  const t0 = Date.now(); const ttl = deviceLockTtlMs(cfg);
  while (!acquireLock(db, 'boot', token, udid, ttl)) {
    if (Date.now() - t0 > cfg.bootLock.waitMaxSec * 1000) throw new SimPilotError('boot-lock', 'timed out waiting for the boot lock');
    await sleep(2000);
  }
  const step = what => { if (!refreshLock(db, 'boot', token, ttl)) throw new SimPilotError('boot-lock-lost', `boot lock lost before ${what}; not touching ${udid}`); };
  try { return { waitedMs: Date.now() - t0, ...(await fn(step)) }; } finally { releaseLock(db, 'boot', token); }
}

function deviceState(udid) { return host.devices().find(d => d.udid === udid)?.state; }

/** simctl shutdown + bookkeeping. Caller must own the slot (lease or reconcile reservation). */
function shutdownSlot(db, udid, why) {
  const r = run('xcrun', ['simctl', 'shutdown', udid], { timeout: STEP_SEC.shutdown * 1000 });
  if (r.code !== 0 && !/current state: Shutdown/.test(r.stderr)) throw new SimPilotError('shutdown', `simctl shutdown failed: ${r.stderr.slice(-300)}`);
  db.prepare('UPDATE slots SET shutdown_at=?, booted_at=NULL, updated_at=? WHERE udid=?').run(Date.now(), Date.now(), udid);
  event(db, udid, 'shutdown', { why });
}

async function bootAndSettle(db, cfg, udid, token, log, step = () => {}) {
  const devices = host.devices();
  if (devices.find(d => d.udid === udid)?.state !== 'Shutdown')
    throw new SimPilotError('busy', `slot ${udid} is no longer shut down`);
  const running = devices.filter(d => host.RUNNING.has(d.state)).length;
  const why = resources.capacityCheck(cfg, running) || resources.thresholdCheck(cfg, running, host.pressure());
  if (why) throw new SimPilotError('busy', why);
  if (host.hostRefs(udid).length) throw new SimPilotError('busy', 'slot became busy before boot');
  assertOwned(db, udid, token);
  setPhase(db, udid, token, 'booting');
  const tb = Date.now();
  step('boot');
  const b = run('xcrun', ['simctl', 'boot', udid], { timeout: STEP_SEC.boot * 1000 });
  if (b.code !== 0 && !/current state: Booted/.test(b.stderr)) throw new SimPilotError('boot', `simctl boot failed: ${b.stderr.slice(-300)}`);
  db.prepare('UPDATE slots SET booted_at=?, updated_at=? WHERE udid=?').run(Date.now(), Date.now(), udid);
  step('bootstatus');
  const s = run('xcrun', ['simctl', 'bootstatus', udid], { timeout: STEP_SEC.bootstatus * 1000 });
  if (s.code !== 0) throw new SimPilotError('boot', `bootstatus failed: ${s.stderr.slice(-300)}`);
  const readyMs = Date.now() - tb;
  log(`booted ${udid} in ${(readyMs / 1000).toFixed(1)}s; waiting for it to settle (boot lock held)`);
  step('settle');
  const st = await host.waitSettled(udid, { max: cfg.bootLock.settleMaxSec * 1000 });
  return { readyMs, settleMs: st.ms, settled: st.settled };
}

/** Take a slot out of service. With onlyIfFree, a slot that was leased in the meantime is left alone. */
function quarantine(db, udid, why, { onlyIfFree = false } = {}) {
  const r = db.prepare(`UPDATE slots SET state='quarantined', note=?, token=NULL, owner=NULL, owner_pid=NULL, owner_start=NULL, pid_strict=0, phase=NULL, updated_at=?
    WHERE udid=? AND (? = 0 OR state='free')`).run(why, Date.now(), udid, onlyIfFree ? 1 : 0);
  if (r.changes) event(db, udid, 'quarantine', { why });
  return r.changes === 1;
}

/**
 * Bring a leased slot to the requested profile, booted and verified.
 * Safety: only touches a slot this token leased; refuses if any host process references the UDID;
 * switches only while shut down and under the device lock; never erases (simslim rewrites launchd overrides only).
 */
async function prepare(db, cfg, udid, token, req, { log = () => {}, allowSuperset = false } = {}) {
  const idx = simslim.catalogIndex(simslim.catalog());
  const timings = {}; const t0 = Date.now();
  assertOwned(db, udid, token);
  const refs = host.hostRefs(udid);
  if (refs.length) throw new SimPilotError('busy', `slot ${udid} is referenced by host processes; not touching it`, refs);
  const row = db.prepare('SELECT * FROM slots WHERE udid=?').get(udid);
  let booted = deviceState(udid) === 'Booted';
  const exact = row.profile_fp === req.fingerprint;
  const have = profileDisabled(row.profile_file, idx);
  const superset = !exact && booted && allowSuperset && !!have && [...have].every(l => new Set(req.disabled).has(l));
  const needSwitch = !(exact || superset);
  let profileFile = needSwitch ? req.file : row.profile_file;

  const switchProfile = (file, fp, name, count, step) => {
    const state = deviceState(udid);
    if (state !== 'Booted' && state !== 'Shutdown') throw new SimPilotError('busy', `slot ${udid} is unavailable for a profile switch`);
    if (host.hostRefs(udid).length) throw new SimPilotError('busy', 'slot became busy before profile switch');
    assertOwned(db, udid, token);
    if (state === 'Booted') {
      step('shutdown'); shutdownSlot(db, udid, 'profile switch');
      if (host.hostRefs(udid).length) throw new SimPilotError('busy', 'slot became busy after shutdown');
    }
    booted = false;
    setPhase(db, udid, token, 'switching');
    // the profile is unknown while simslim rewrites it: a crash here must not leave a stale fingerprint behind
    db.prepare('UPDATE slots SET profile_fp=NULL, verified_fp=NULL, updated_at=? WHERE udid=?').run(Date.now(), udid);
    const ts = Date.now();
    step('profile switch');
    simslim.on(udid, file, { preserveBootState: true });
    timings.switchMs = Date.now() - ts;
    db.prepare(`UPDATE slots SET profile_fp=?, profile_name=?, profile_file=?, disabled_count=?, updated_at=? WHERE udid=?`)
      .run(fp, name, file, count, Date.now(), udid);
    event(db, udid, 'switch', { from: row.profile_fp, to: fp, name, ms: timings.switchMs });
    log(`switched ${row.name} profile ${row.profile_fp || 'unknown'} -> ${fp} (${name}) in ${(timings.switchMs / 1000).toFixed(1)}s`);
  };

  if (needSwitch || !booted) {
    Object.assign(timings, await withDeviceLock(db, cfg, udid, token, async step => {
      if (needSwitch) switchProfile(req.file, req.fingerprint, req.name, req.disabled.length, step);
      return booted ? {} : bootAndSettle(db, cfg, udid, token, log, step);
    }));
    booted = true;
  }

  // Verify the exact overrides of the profile the slot carries, then the services the task requires.
  setPhase(db, udid, token, 'verifying');
  let v = simslim.verify(udid, profileFile);
  if (!v.ok) {
    log(`verify drift on ${row.name} (extra ${v.extra.length}, missing ${v.missing.length}); repairing once`);
    event(db, udid, 'verify-drift', v);
    const cur = db.prepare('SELECT * FROM slots WHERE udid=?').get(udid);
    Object.assign(timings, await withDeviceLock(db, cfg, udid, token, async step => {
      switchProfile(profileFile, cur.profile_fp || req.fingerprint, cur.profile_name || req.name, cur.disabled_count || req.disabled.length, step);
      return bootAndSettle(db, cfg, udid, token, log, step);
    }));
    v = simslim.verify(udid, profileFile);
    if (!v.ok) { quarantine(db, udid, `profile drift after repair: ${JSON.stringify(v).slice(0, 300)}`); throw new SimPilotError('verify', 'profile verification failed; slot quarantined', v); }
  }
  const d = simslim.doctor(udid, req.doctor);
  if (!d.ok) {
    const bad = d.features.filter(f => !f.ok);
    quarantine(db, udid, `doctor failed: ${bad.map(f => f.id).join(',')}`);
    throw new SimPilotError('doctor', `required services unavailable: ${bad.map(f => `${f.id}(${(f.disabled || []).join(',')})`).join('; ')}`, d);
  }
  const fpNow = needSwitch || exact ? req.fingerprint : row.profile_fp;
  db.prepare('UPDATE slots SET verified_fp=?, verified_at=?, last_used_at=?, updated_at=? WHERE udid=?').run(fpNow, Date.now(), Date.now(), Date.now(), udid);
  event(db, udid, 'ready', { fp: fpNow, requested: req.fingerprint, doctor: req.doctor.length, ms: Date.now() - t0 });
  timings.totalMs = Date.now() - t0;
  return { udid, name: row.name, profile: fpNow === req.fingerprint ? req.name : row.profile_name, fingerprint: fpNow,
    requestedFingerprint: req.fingerprint, exact: fpNow === req.fingerprint, switched: needSwitch, booted: !!timings.readyMs,
    doctor: req.doctor, timings };
}

module.exports = { SimPilotError, syncSlots, assertOwned, setPhase, lockStaleReason, acquireLock, releaseLock, refreshLock, withDeviceLock, deviceLockTtlMs, STEP_SEC, shutdownSlot, quarantine, prepare, deviceState };
