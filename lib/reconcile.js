'use strict';
/**
 * Reconciliation (`simpilot cleanup`, run every 30 s by launchd): abandoned leases, crashed preparations,
 * stale queue tickets and locks, idle shutdown, deferred shutdown, pressure relief, missing devices.
 *
 * planReconcile() is pure (state in, actions out) so `cleanup --dry-run` shows exactly what would happen.
 * Rules that protect running work:
 *  - a simulator referenced by any host process (xcodebuild, maestro, agent-device runner, simctl …) is never
 *    shut down or re-leased; an expired lease with such activity is extended instead of recovered
 *  - processes are never killed
 *  - only pool UDIDs from config.json are ever touched
 */
const crypto = require('node:crypto');
const { tx, event } = require('./db');
const host = require('./host');
const resources = require('./resources');
const slots = require('./slots');
const lease = require('./lease');

function gather(db, cfg) {
  const obs = lease.observe(cfg);
  slots.syncSlots(db, cfg);
  return {
    now: Date.now(), cfg, ...obs,
    rows: lease.poolRows(db, cfg),
    tickets: db.prepare('SELECT * FROM queue ORDER BY created_at, id').all().map(t => ({ ...t, req: JSON.parse(t.req) })),
    locks: db.prepare('SELECT * FROM locks').all(),
    alive: pid => host.pidAlive(pid),
  };
}

function planReconcile(st) {
  const { now, cfg, rows, live, refs, tickets, locks, pressure, alive } = st;
  const acts = [];
  const sec = s => s * 1000;

  for (const l of locks) {
    if (l.expires_at < now || (l.pid && !alive(l.pid))) acts.push({ kind: 'reclaim-lock', name: l.name, why: l.expires_at < now ? 'expired' : `holder pid ${l.pid} gone` });
  }
  for (const t of tickets) {
    const dead = !alive(t.pid), stale = t.state === 'waiting' && now - t.polled_at > sec(cfg.queue.staleSec);
    if (dead || stale) acts.push({ kind: 'expire-ticket', id: t.id, why: dead ? `waiter pid ${t.pid} gone` : 'waiter stopped polling' });
  }
  const waitingFps = new Set(tickets.filter(t => t.state === 'waiting').map(t => t.req.fingerprint));
  const relief = resources.reliefNeeded(cfg, pressure);

  for (const r of rows) {
    const dev = live[r.udid]; const busy = refs[r.udid] || [];
    if (r.state === 'reserved') {
      const ownerDead = !!r.owner_pid && !alive(r.owner_pid);
      if (r.phase !== 'ready') {                          // preparing / shutting down: tied to a live process
        if (r.pid_strict && ownerDead && busy.length) { acts.push({ kind: 'skip', udid: r.udid, name: r.name, why: `${r.phase} interrupted; waiting for orphaned ${[...new Set(busy.map(b => b.kind))].join(', ')} to finish` }); continue; }
        if (r.pid_strict && ownerDead) acts.push({ kind: 'free-lease', udid: r.udid, name: r.name, token: r.token, why: `${r.phase || 'prepare'} interrupted: pid ${r.owner_pid} gone`, unknownProfile: r.phase === 'switching' });
        continue;
      }
      let why = null;
      if (r.pid_strict && ownerDead && now - (r.heartbeat_at || 0) > sec(cfg.lease.ownerGraceSec)) why = `owner pid ${r.owner_pid} gone`;
      else if (now - (r.heartbeat_at || 0) > sec(r.lease_ttl_sec || cfg.lease.ttlSec)) why = `no heartbeat for ${Math.round((now - (r.heartbeat_at || 0)) / 1000)}s (ttl ${r.lease_ttl_sec || cfg.lease.ttlSec}s)`;
      if (!why) continue;
      if (busy.length) acts.push({ kind: 'extend-lease', udid: r.udid, name: r.name, token: r.token, why: `${why}, but still in use by ${[...new Set(busy.map(b => b.kind))].join(', ')}` });
      else acts.push({ kind: 'free-lease', udid: r.udid, name: r.name, token: r.token, why: `abandoned: ${why}` });
      continue;
    }
    if (r.state !== 'free') continue;
    if (!dev) { acts.push({ kind: 'quarantine', udid: r.udid, name: r.name, why: 'device missing from simctl' }); continue; }
    const booted = dev.state === 'Booted';
    if (!booted) { if (r.pending_shutdown) acts.push({ kind: 'clear-pending', udid: r.udid, name: r.name, why: 'already shut down' }); continue; }
    if (!r.booted_at) { acts.push({ kind: 'note-boot', udid: r.udid, name: r.name, why: 'booted outside SimPilot; idle timer starts now' }); continue; }
    if (busy.length) { acts.push({ kind: 'skip', udid: r.udid, name: r.name, why: `in use by ${[...new Set(busy.map(b => b.kind))].join(', ')}` }); continue; }
    const uptime = now - r.booted_at;
    const idleFor = now - Math.max(r.last_used_at || 0, r.booted_at);
    if (uptime < sec(cfg.idle.minUptimeSec)) continue;
    if (r.pending_shutdown) { acts.push({ kind: 'shutdown', udid: r.udid, name: r.name, why: 'deferred shutdown (host processes gone)' }); continue; }
    if (relief) { acts.push({ kind: 'shutdown', udid: r.udid, name: r.name, why: `pressure relief: ${relief}`, relief: true }); continue; }
    if (waitingFps.has(r.profile_fp)) { acts.push({ kind: 'skip', udid: r.udid, name: r.name, why: 'kept warm: a waiting request wants this profile' }); continue; }
    if (idleFor >= sec(cfg.idle.shutdownAfterSec)) acts.push({ kind: 'shutdown', udid: r.udid, name: r.name, why: `idle ${Math.round(idleFor / 1000)}s` });
  }
  return acts;
}

function applyActions(db, cfg, acts, { log = () => {} } = {}) {
  const done = [];
  for (const a of acts) {
    try {
      switch (a.kind) {
        case 'reclaim-lock':
          db.prepare('DELETE FROM locks WHERE name=?').run(a.name); event(db, null, 'lock-reclaimed', a); break;
        case 'expire-ticket':
          db.prepare('DELETE FROM queue WHERE id=?').run(a.id); event(db, null, 'ticket-expired', a); break;
        case 'free-lease':
          tx(db, () => {
            const r = db.prepare(`UPDATE slots SET state='free', token=NULL, owner=NULL, owner_pid=NULL, pid_strict=0, phase=NULL, heartbeat_at=NULL,
              profile_fp=CASE WHEN ? THEN NULL ELSE profile_fp END, verified_fp=CASE WHEN ? THEN NULL ELSE verified_fp END,
              last_used_at=?, updated_at=? WHERE udid=? AND token=? AND state='reserved'`).run(a.unknownProfile ? 1 : 0, a.unknownProfile ? 1 : 0, Date.now(), Date.now(), a.udid, a.token);
            if (r.changes) { db.prepare('DELETE FROM locks WHERE token=?').run(a.token); db.prepare('DELETE FROM queue WHERE token=?').run(a.token); event(db, a.udid, 'lease-recovered', a); }
          });
          break;
        case 'extend-lease':
          db.prepare(`UPDATE slots SET heartbeat_at=? WHERE udid=? AND token=? AND state='reserved'`).run(Date.now(), a.udid, a.token);
          event(db, a.udid, 'lease-extended', a); break;
        case 'quarantine':
          slots.quarantine(db, a.udid, a.why); break;
        case 'clear-pending':
          db.prepare('UPDATE slots SET pending_shutdown=0 WHERE udid=?').run(a.udid); break;
        case 'note-boot':
          db.prepare('UPDATE slots SET booted_at=?, last_used_at=MAX(COALESCE(last_used_at,0), ?) WHERE udid=? AND booted_at IS NULL').run(Date.now(), Date.now(), a.udid); break;
        case 'shutdown': {
          // take the slot out of the pool first: a concurrent grant can never receive a simulator being shut down
          const token = `reconcile:${crypto.randomUUID()}`;
          const took = db.prepare(`UPDATE slots SET state='reserved', token=?, owner='simpilot-reconcile', owner_pid=?, pid_strict=1, phase='shutting-down', updated_at=?
            WHERE udid=? AND state='free'`).run(token, process.pid, Date.now(), a.udid).changes === 1;
          if (!took) { a.skipped = 'slot taken concurrently'; break; }
          try {
            if (host.hostRefs(a.udid).length) { a.skipped = 'became busy'; break; }
            slots.shutdownSlot(db, a.udid, a.why);
            if (a.relief) tx(db, () => resources.hold(db, cfg, a.why));
          } finally {
            db.prepare(`UPDATE slots SET state='free', token=NULL, owner=NULL, owner_pid=NULL, pid_strict=0, phase=NULL,
              pending_shutdown=CASE WHEN ? THEN pending_shutdown ELSE 0 END, updated_at=? WHERE udid=? AND token=?`).run(a.skipped ? 1 : 0, Date.now(), a.udid, token);
          }
          break;
        }
        default: continue;    // 'skip' and other informational entries
      }
      if (a.kind !== 'skip') { done.push(a); log(`${a.kind}${a.name ? ` ${a.name}` : ''}: ${a.why}${a.skipped ? ` (skipped: ${a.skipped})` : ''}`); }
    } catch (e) { a.error = e.message; done.push(a); log(`${a.kind} ${a.name || ''} failed: ${e.message}`); }
  }
  return done;
}

/** Full reconcile pass, serialized machine-wide by the 'reconcile' lock. */
function reconcile(db, cfg, { dryRun = false, log } = {}) {
  const token = crypto.randomUUID();
  if (!dryRun && !slots.acquireLock(db, 'reconcile', token, 'reconcile', 120000)) return { skipped: 'another reconcile is running', actions: [] };
  try {
    const st = gather(db, cfg);
    const acts = planReconcile(st);
    if (dryRun) return { dryRun: true, actions: acts, pressure: st.pressure };
    return { actions: applyActions(db, cfg, acts, { log }), pressure: st.pressure };
  } finally { if (!dryRun) slots.releaseLock(db, 'reconcile', token); }
}

module.exports = { gather, planReconcile, applyActions, reconcile };
