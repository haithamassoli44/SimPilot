'use strict';
/**
 * Leases and the FIFO queue.
 *
 * acquire: enqueue a ticket -> every waiter runs scheduling passes (one transaction each) that grant slots
 *          to waiting tickets in arrival order -> the granted waiter prepares its slot (switch/boot/verify)
 *          -> post-boot resource check -> hand-over (lease with token, TTL, heartbeats).
 * While preparing, the lease is tied to the acquiring process (pid_strict): if it dies, the reconciler frees the slot.
 * After hand-over the lease lives on heartbeats (TTL), or on a strict owner pid (`run`, `--owner-pid`).
 */
const crypto = require('node:crypto');
const { tx, event } = require('./db');
const host = require('./host');
const simslim = require('./simslim');
const sched = require('./scheduler');
const resources = require('./resources');
const slots = require('./slots');
const { SimPilotError } = slots;

const sleep = ms => new Promise(r => setTimeout(r, ms));

/**
 * Observe the machine (slow: simctl + ps + sysctl). Done outside transactions.
 * Throws an ObserveError (code 'observe') when simctl or ps cannot be read: callers must not act blind.
 */
function observe(cfg) {
  const devs = host.devices();
  const procs = host.ps();
  return {
    devs, procs, live: Object.fromEntries(devs.map(d => [d.udid, d])),
    refs: Object.fromEntries(cfg.pool.map(s => [s.udid, host.hostRefs(s.udid, procs)])),
    // every running simulator counts: pool, the developer's own, Xcode test clones; booting ones included
    bootedCount: devs.filter(d => host.RUNNING.has(d.state)).length,
    pressure: host.pressure(),
  };
}

function poolRows(db, cfg) {
  const pool = new Set(cfg.pool.map(s => s.udid));
  return db.prepare('SELECT * FROM slots ORDER BY name').all().filter(r => pool.has(r.udid));
}

/** Drop tickets whose waiter is gone. Granted-but-unclaimed slots are freed by lease liveness (strict pid). */
function expireTickets(db, cfg, now = Date.now(), procs) {
  const gone = [];
  for (const t of db.prepare('SELECT id, token, pid, pid_start, state, polled_at FROM queue').all()) {
    const dead = !host.isAlive(t.pid, t.pid_start, procs);
    const stale = t.state === 'waiting' && now - t.polled_at > cfg.queue.staleSec * 1000;
    if (dead || stale) { db.prepare('DELETE FROM queue WHERE id=?').run(t.id); gone.push({ id: t.id, dead, stale }); event(db, null, 'ticket-expired', { id: t.id, pid: t.pid, dead, stale }); }
  }
  return gone;
}

/** One scheduling pass: grant free slots to waiting tickets in FIFO order. Atomic. */
function schedulePass(db, cfg, obs, idx, now = Date.now()) {
  return tx(db, () => {
    slots.syncSlots(db, cfg);
    expireTickets(db, cfg, now, obs.procs);
    // Ticket IDs reflect the commit order. A waiter's wall-clock timestamp can predate an earlier insert.
    const tickets = db.prepare(`SELECT * FROM queue WHERE state='waiting' ORDER BY id`).all().map(t => ({ ...t, req: JSON.parse(t.req) }));
    if (!tickets.length) return { grants: [], blocked: {} };
    const gate = resources.bootGate(db, cfg, obs.bootedCount, obs.pressure, now);
    const plan = sched.planGrants(tickets, { slots: poolRows(db, cfg), live: obs.live, refs: obs.refs, idx, cfg, bootedCount: obs.bootedCount, gate, pressure: obs.pressure, now });
    const grant = db.prepare(`UPDATE slots SET state='reserved', token=?, owner=?, owner_pid=?, owner_start=?, pid_strict=1, reserved_at=?, granted_at=?,
      heartbeat_at=?, lease_ttl_sec=?, phase=?, project_id=?, task=?, request_fp=?, pending_shutdown=0, note=NULL, updated_at=? WHERE udid=? AND state='free'`);
    for (const { ticket: t, option: o } of plan.grants) {
      const r = grant.run(t.token, t.owner, t.pid, t.pid_start ?? null, now, now, now, t.req.ttlSec || cfg.lease.ttlSec, o.boots ? 'pending-boot' : 'granted',
        t.req.projectId || null, t.req.task || null, t.req.fingerprint, now, o.udid);
      if (r.changes !== 1) continue;
      db.prepare(`UPDATE queue SET state='granted', udid=?, plan=?, granted_at=?, reason=NULL WHERE id=?`).run(o.udid, o.plan, now, t.id);
      event(db, o.udid, 'grant', { ticket: t.id, owner: t.owner, plan: o.plan, want: t.req.fingerprint, had: o.row.profile_fp, waitedMs: now - t.created_at });
    }
    const setReason = db.prepare('UPDATE queue SET reason=? WHERE id=?');
    for (const [id, why] of Object.entries(plan.blocked)) setReason.run(why, +id);
    return plan;
  });
}

/** End a lease that never reached hand-over (prepare failed, waiter aborted). */
function abandonPrepare(db, udid, token, why, { pendingShutdown = false } = {}) {
  return tx(db, () => {
    const r = db.prepare('SELECT phase FROM slots WHERE udid=? AND token=? AND state=?').get(udid, token, 'reserved');
    if (!r) return false;
    db.prepare(`UPDATE slots SET state='free', token=NULL, owner=NULL, owner_pid=NULL, owner_start=NULL, pid_strict=0, phase=NULL, heartbeat_at=NULL,
      profile_fp=CASE WHEN ?='switching' THEN NULL ELSE profile_fp END, pending_shutdown=?, last_used_at=?, updated_at=? WHERE udid=? AND token=?`)
      .run(r.phase, pendingShutdown ? 1 : 0, Date.now(), Date.now(), udid, token);
    event(db, udid, 'prepare-abandoned', { why, phase: r.phase });
    return true;
  });
}

function requeue(db, token, why) {
  db.prepare(`UPDATE queue SET state='waiting', udid=NULL, plan=NULL, granted_at=NULL, polled_at=?, reason=? WHERE token=?`).run(Date.now(), why, token);
}

/** Cancel everything a waiter holds (ticket + unfinished lease). Safe to call from signal handlers. */
function abort(db, token, why = 'aborted') {
  const t = db.prepare('SELECT * FROM queue WHERE token=?').get(token);
  db.prepare('DELETE FROM queue WHERE token=?').run(token);
  const s = db.prepare(`SELECT udid FROM slots WHERE token=? AND state='reserved' AND (phase IS NULL OR phase<>'ready')`).get(token);
  if (s) abandonPrepare(db, s.udid, token, why);
  return !!(t || s);
}

/**
 * Acquire a verified simulator for `req` (from profiles.resolve). Waits in the FIFO queue.
 * opts: { owner, ownerPid, strict, ttlSec, allowSuperset, wait, maxWaitSec, log, onToken }
 */
async function acquire(db, cfg, req, opts = {}) {
  const log = opts.log || (() => {});
  const idx = simslim.catalogIndex(simslim.catalog());
  const token = crypto.randomUUID();
  const t0 = Date.now();
  const qreq = { ...req, allowSuperset: opts.allowSuperset, ttlSec: opts.ttlSec };
  delete qreq.reason;
  db.prepare(`INSERT INTO queue(token, owner, pid, pid_start, created_at, polled_at, req) VALUES(?,?,?,?,?,?,?)`)
    .run(token, opts.owner || 'agent', process.pid, host.selfStart(), t0, t0, JSON.stringify(qreq));
  opts.onToken?.(token);
  const maxWait = (opts.maxWaitSec ?? cfg.queue.maxWaitSec) * 1000;
  let failures = 0, lastLog = 0;
  try {
    for (;;) {
      // ---- wait for a grant ----
      let t;
      for (;;) {
        let obs = null;
        try { obs = observe(cfg); } catch (e) { if (e.code !== 'observe') throw e; }
        // observation failed: grant nothing this round (fail-safe), keep waiting with the reason visible
        if (obs) schedulePass(db, cfg, obs, idx);
        else db.prepare('UPDATE queue SET reason=? WHERE token=? AND state=?').run('host observation failed (simctl/ps); retrying', token, 'waiting');
        t = db.prepare('SELECT * FROM queue WHERE token=?').get(token);
        if (!t) throw new SimPilotError('cancelled', 'queue ticket expired (waiter considered stale)');
        if (t.state === 'granted') break;
        db.prepare('UPDATE queue SET polled_at=? WHERE token=?').run(Date.now(), token);
        if (opts.wait === false) throw new SimPilotError('busy', `no simulator available now: ${t.reason || 'queue'}`, { reason: t.reason });
        if (Date.now() - t0 > maxWait) throw new SimPilotError('timeout', `waited ${Math.round((Date.now() - t0) / 1000)}s in queue: ${t.reason}`);
        if (Date.now() - lastLog > 15000) {
          const ahead = db.prepare(`SELECT COUNT(*) n FROM queue WHERE state='waiting' AND id < ?`).get(t.id).n;
          log(`waiting in queue (${ahead} ahead): ${t.reason || '…'}`); lastLog = Date.now();
        }
        await sleep(cfg.queue.pollMs);
      }
      const udid = t.udid;
      log(`granted ${udid} (${t.plan}) after ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      // ---- prepare ----
      let prepared;
      try {
        prepared = await slots.prepare(db, cfg, udid, token, req, { log, allowSuperset: t.plan === 'ready-superset' });
      } catch (e) {
        abandonPrepare(db, udid, token, `${e.code || 'error'}: ${e.message}`);
        if (failures++ < 2 && ['busy', 'verify', 'doctor', 'boot', 'boot-lock-lost', 'observe', 'not-owner'].includes(e.code)) { log(`prepare failed on ${udid} (${e.message}); requeued`); requeue(db, token, e.message); continue; }
        throw e;
      }
      // ---- final resource check, including warm slots verified after the queue's snapshot ----
      const pressure = host.pressure();
      const why = prepared.booted ? resources.postBootCheck(cfg, pressure) : resources.criticalCheck(cfg, pressure);
      if (why) {
        let pendingShutdown = false;
        try {
          if (prepared.booted) {
            pendingShutdown = true;
            log(`${why}: holding new boots`);
            tx(db, () => resources.hold(db, cfg, why));
            let refs;
            try { refs = host.hostRefs(udid); }
            catch (e) { if (e.code !== 'observe') throw e; log(`shutdown deferred: ${e.message}`); }
            if (refs?.length) log(`shutdown deferred: ${prepared.name} is in use`);
            if (refs?.length === 0) {
              slots.assertOwned(db, udid, token);
              slots.shutdownSlot(db, udid, why);
              pendingShutdown = false;
            }
          }
        } finally {
          abandonPrepare(db, udid, token, why, { pendingShutdown });
        }
        if (opts.wait !== false && failures++ < 2) { requeue(db, token, why); continue; }
        throw new SimPilotError('resources', why);
      }
      // ---- hand over ----
      const now = Date.now();
      const strict = !!opts.strict;
      const ownerPid = opts.ownerPid || process.ppid;
      const ttlSec = opts.ttlSec || cfg.lease.ttlSec;
      const ownerStart = ownerPid === process.pid ? host.selfStart() : host.procStart(ownerPid) ?? null;
      const ok = tx(db, () => {
        const r = db.prepare(`UPDATE slots SET phase='ready', owner_pid=?, owner_start=?, pid_strict=?, heartbeat_at=?, lease_ttl_sec=?, last_used_at=?, updated_at=?
          WHERE udid=? AND token=? AND state='reserved'`).run(ownerPid, ownerStart, strict ? 1 : 0, now, ttlSec, now, now, udid, token);
        db.prepare('DELETE FROM queue WHERE token=?').run(token);
        if (r.changes === 1) event(db, udid, 'lease', { owner: opts.owner, project: req.projectId, task: req.task, fp: prepared.fingerprint, strict, ttlSec, waitedMs: now - t0 });
        return r.changes === 1;
      });
      if (!ok) throw new SimPilotError('not-owner', 'lease was lost during preparation');
      return { ...prepared, token, plan: t.plan, owner: opts.owner, ownerPid, strict, leaseTtlSec: ttlSec,
        expiresAt: new Date(now + ttlSec * 1000).toISOString(), queuedMs: (t.granted_at || now) - t0 };
    }
  } catch (e) { abort(db, token, e.message); throw e; }
}

function leaseByToken(db, token) {
  return db.prepare(`SELECT * FROM slots WHERE token=? AND state='reserved'`).get(token) || null;
}

function heartbeat(db, token, { ttlSec } = {}) {
  const now = Date.now();
  const l = db.prepare(`UPDATE slots SET heartbeat_at=?, lease_ttl_sec=COALESCE(?, lease_ttl_sec), updated_at=?
    WHERE token=? AND state='reserved' RETURNING udid, name, lease_ttl_sec`).get(now, ttlSec || null, now, token);
  if (!l) throw new SimPilotError('not-owner', 'no active lease for this token (expired, released or recovered)');
  return { udid: l.udid, name: l.name, expiresAt: new Date(now + l.lease_ttl_sec * 1000).toISOString() };
}

/**
 * End a lease. The simulator stays booted (warm) unless --shutdown. With host processes still attached
 * (e.g. the agent-device runner lingering after device_close) the shutdown is deferred, never forced.
 */
function release(db, cfg, token, { shutdown = false, why = 'release' } = {}) {
  const l = leaseByToken(db, token);
  if (!l) throw new SimPilotError('not-owner', 'no active lease for this token (expired, released or recovered)');
  if (l.phase === 'shutting-down') throw new SimPilotError('busy', 'lease shutdown already in progress');
  // observation failure: release the lease but never shut down blind; a requested shutdown is deferred to the reconciler
  let refs = [], booted = false, unknown = null;
  try { refs = host.hostRefs(l.udid); booted = slots.deviceState(l.udid) === 'Booted'; } catch (e) { if (e.code !== 'observe') throw e; unknown = e.message; }
  let didShutdown = false;
  let phase = l.phase;
  let shutdownError;
  if (shutdown && booted && !refs.length && !unknown) {
    // keep the slot reserved while shutting down so nobody can be granted a dying simulator
    const claimed = db.prepare(`UPDATE slots SET phase='shutting-down', owner_pid=?, owner_start=?, pid_strict=1
      WHERE udid=? AND token=? AND state='reserved' AND phase IS ?`).run(process.pid, host.selfStart(), l.udid, token, l.phase);
    if (!claimed.changes) throw new SimPilotError('not-owner', 'lease changed before shutdown');
    phase = 'shutting-down';
    try { slots.shutdownSlot(db, l.udid, why); didShutdown = true; } catch (e) { shutdownError = e; }
  }
  const pending = shutdown && (booted || unknown) && !didShutdown ? 1 : 0;
  tx(db, () => {
    const freed = db.prepare(`UPDATE slots SET state='free', token=NULL, owner=NULL, owner_pid=NULL, owner_start=NULL, pid_strict=0, phase=NULL, heartbeat_at=NULL,
      reserved_at=NULL, pending_shutdown=?, last_used_at=?, updated_at=? WHERE udid=? AND token=? AND state='reserved' AND phase IS ?`)
      .run(pending, Date.now(), Date.now(), l.udid, token, phase);
    if (!freed.changes) throw new SimPilotError('not-owner', 'lease changed before release');
    event(db, l.udid, why, { owner: l.owner, shutdown: didShutdown, pendingShutdown: !!pending, refs: refs.map(r => r.kind) });
  });
  if (shutdownError) throw shutdownError;
  return { udid: l.udid, name: l.name, released: true, shutdown: didShutdown, pendingShutdown: !!pending,
    hostRefs: refs.map(r => ({ pid: r.pid, kind: r.kind })),
    note: unknown ? `could not observe the host (${unknown})${pending ? '; shutdown deferred to the reconciler' : ''}`
      : refs.length ? `${refs.map(r => r.kind).join(', ')} still attached: the slot stays unavailable until it exits${pending ? '; shutdown deferred' : ''}` : undefined };
}

module.exports = { observe, poolRows, expireTickets, schedulePass, acquire, abort, abandonPrepare, heartbeat, release, leaseByToken };
