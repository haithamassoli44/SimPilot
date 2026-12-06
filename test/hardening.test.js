'use strict';
// Regression tests for the v0.2.1 hardening review. Each block names the issue it pins down.
const { tmp, project } = require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const dbm = require('../lib/db');
const host = require('../lib/host');
const slots = require('../lib/slots');
const lease = require('../lib/lease');
const resources = require('../lib/resources');
const sched = require('../lib/scheduler');
const validation = require('../lib/validation');
const { runCommand } = require('../lib/run');
const { planReconcile, applyActions, reconcile } = require('../lib/reconcile');
const { DEFAULTS, merge } = require('../lib/config');
const simslim = require('../lib/simslim');
const { fingerprint } = require('../lib/profiles');
const { writeJSONAtomic } = require('../lib/util');

const idx = simslim.catalogIndex(simslim.catalog());
const MIN = (() => { const f = path.join(tmp, 'hp', 'min.json'); const body = { except: [], keep: [] }; writeJSONAtomic(f, { name: 'min', ...body });
  const disabled = simslim.effectiveDisabled(body, idx); return { file: f, name: 'min', disabled, fingerprint: fingerprint(disabled) }; })();
const sslot = (udid, p, extra = {}) => ({ udid, name: udid, state: 'free', profile_fp: p?.fingerprint ?? null, profile_file: p?.file ?? null, last_used_at: 0, shutdown_at: 0, ...extra });

const cfg = merge(DEFAULTS, { pool: [{ name: 'S1', udid: 'S1' }, { name: 'S2', udid: 'S2' }, { name: 'S3', udid: 'S3' }] });
const freshDb = name => { const db = dbm.open(path.join(tmp, `${name}.db`)); slots.syncSlots(db, cfg); return db; };
const slotRow = (db, udid) => db.prepare('SELECT * FROM slots WHERE udid=?').get(udid);
const DEAD_PID = 99998;                                 // never alive in practice (checked below)
const WRONG_START = 'utc:Mon Jan 1 00:00:00 2001';
const withEnv = (k, v, fn) => { const old = process.env[k]; process.env[k] = v; try { return fn(); } finally { if (old === undefined) delete process.env[k]; else process.env[k] = old; } };
const withEnvAsync = async (k, v, fn) => { const old = process.env[k]; process.env[k] = v; try { return await fn(); } finally { if (old === undefined) delete process.env[k]; else process.env[k] = old; } };

/** reconcile state for planReconcile with real rows read from the DB */
function state(db, extra = {}) {
  return {
    now: Date.now(), cfg, rows: lease.poolRows(db, cfg), live: { S1: { state: 'Booted' }, S2: { state: 'Booted' }, S3: { state: 'Shutdown' } },
    refs: {}, tickets: db.prepare('SELECT * FROM queue').all().map(t => ({ ...t, req: JSON.parse(t.req) })), locks: db.prepare('SELECT * FROM locks').all(),
    pressure: { level: 1, availPct: 60 }, alive: (pid, start) => host.isAlive(pid, start), ...extra,
  };
}

test('precondition: the "dead" pid used below is not alive', () => { assert.equal(host.pidAlive(DEAD_PID), false); });

// ---------- 1. lease recovery vs concurrent heartbeats ----------
test('#1 a heartbeat between reconcile planning and applying keeps the lease', () => {
  const db = freshDb('h1');
  db.prepare(`UPDATE slots SET state='reserved', token='tok', phase='ready', owner_pid=?, heartbeat_at=?, lease_ttl_sec=60 WHERE udid='S1'`).run(process.pid, Date.now() - 61_000);
  const acts = planReconcile(state(db));
  assert.deepEqual(acts.filter(a => a.kind === 'free-lease').map(a => a.udid), ['S1']);
  lease.heartbeat(db, 'tok');                                         // owner is alive after all
  const done = applyActions(db, cfg, acts);
  assert.equal(slotRow(db, 'S1').state, 'reserved');
  assert.equal(slotRow(db, 'S1').token, 'tok');
  assert.match(done.find(a => a.kind === 'free-lease').skipped, /changed since planning/);
  assert.equal(lease.heartbeat(db, 'tok').udid, 'S1');                // token still valid
});

test('#1 a hand-over (phase change) between planning and applying keeps the lease', () => {
  const db = freshDb('h1b');
  db.prepare(`UPDATE slots SET state='reserved', token='tok', phase='verifying', owner_pid=?, pid_strict=1, heartbeat_at=1 WHERE udid='S1'`).run(DEAD_PID);
  const acts = planReconcile(state(db));
  assert.equal(acts[0].kind, 'free-lease');
  db.prepare(`UPDATE slots SET phase='ready', owner_pid=?, pid_strict=0, heartbeat_at=? WHERE udid='S1'`).run(process.pid, Date.now());
  applyActions(db, cfg, acts);
  assert.equal(slotRow(db, 'S1').state, 'reserved');
});

test('#1 an idle shutdown is skipped if the slot was used between planning and applying', () => {
  const db = freshDb('h1c');
  const t = Date.now();
  db.prepare(`UPDATE slots SET last_used_at=?, booted_at=? WHERE udid='S1'`).run(t - 600_000, t - 900_000);
  const acts = planReconcile(state(db)).filter(a => a.kind === 'shutdown');
  assert.deepEqual(acts.map(a => a.udid), ['S1']);
  db.prepare(`UPDATE slots SET last_used_at=? WHERE udid='S1'`).run(Date.now());   // leased + released meanwhile
  const done = applyActions(db, cfg, acts);
  assert.match(done[0].skipped, /used or changed/);
  assert.equal(slotRow(db, 'S1').state, 'free');
  assert.equal(db.prepare(`SELECT COUNT(*) n FROM events WHERE kind='shutdown'`).get().n, 0);
});

test('#1 a manual shutdown (no planning snapshot) is not mistaken for a stale plan', () => {
  const db = freshDb('h1m');
  const U = '00000000-0000-4000-8000-00000000a001';                  // UUID-shaped: no host process mentions it
  db.prepare(`INSERT INTO slots(udid,name,last_used_at,booted_at) VALUES(?,?,?,?)`).run(U, 'M1', Date.now() - 1000, Date.now() - 600_000);
  // simctl is made to fail so nothing real is shut down; what matters is that the slot was taken for the shutdown
  const [a] = withEnv('SIMPILOT_FAIL_CMDS', 'xcrun', () => applyActions(db, cfg, [{ kind: 'shutdown', udid: U, name: 'M1', why: 'manual shutdown' }]));
  assert.equal(a.skipped, undefined);
  assert.match(a.error, /simctl shutdown failed/);
  assert.equal(slotRow(db, U).state, 'free');                         // reservation released again after the failure
});

test('#1 a stale-ticket expiry is skipped if the waiter polled again', () => {
  const db = freshDb('h1d');
  db.prepare(`INSERT INTO queue(token,owner,pid,created_at,polled_at,req) VALUES('w','x',?,1,?,'{}')`).run(process.pid, Date.now() - 120_000);
  const acts = planReconcile(state(db));
  assert.deepEqual(acts.filter(a => a.kind === 'expire-ticket').map(a => a.id), [1]);
  db.prepare(`UPDATE queue SET polled_at=? WHERE token='w'`).run(Date.now());
  applyActions(db, cfg, acts);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM queue').get().n, 1);
});

// ---------- 2. stale lock cleanup vs a newer lock with the same name ----------
test('#2 reclaiming a stale lock never deletes a newer holder of the same name', () => {
  const db = freshDb('l2');
  db.prepare(`INSERT INTO locks(name,token,owner,expires_at,pid) VALUES('boot','old','a',?,?)`).run(Date.now() + 60_000, DEAD_PID);
  const acts = planReconcile(state(db));
  assert.deepEqual(acts.filter(a => a.kind === 'reclaim-lock').map(a => a.token), ['old']);
  assert.equal(slots.acquireLock(db, 'boot', 'new', 'b', 60_000), true);   // another process reclaims and takes it first
  applyActions(db, cfg, acts);
  assert.equal(db.prepare(`SELECT token FROM locks WHERE name='boot'`).get()?.token, 'new');
});

test('#2 a stale lock without a recorded holder is still reclaimed', () => {
  const db = freshDb('l2b');
  db.prepare(`INSERT INTO locks(name,token,owner,expires_at) VALUES('boot','old','a',?)`).run(Date.now() - 1);
  applyActions(db, cfg, planReconcile(state(db)));
  assert.equal(db.prepare('SELECT COUNT(*) n FROM locks').get().n, 0);
});

// ---------- 3. boot lock expiry while its operation still runs ----------
test('#3 boot-lock TTL exceeds every blocking device step', () => {
  const ttl = slots.deviceLockTtlMs(cfg);
  for (const [k, sec] of Object.entries(slots.STEP_SEC)) assert.ok(ttl > sec * 1000, `ttl ${ttl} <= ${k} ${sec}s`);
  assert.ok(ttl > cfg.bootLock.settleMaxSec * 1000);
  assert.ok(slots.STEP_SEC.switch >= 15 * 60, 'covers simslim on timeout');
});

test('#3 the boot lock is refreshed before each step; a lost lock stops the operation before it touches the device', async () => {
  const db = freshDb('l3');
  const expire = () => db.prepare(`UPDATE locks SET expires_at=? WHERE name='boot'`).run(Date.now() - 1);
  const touched = [];
  await assert.rejects(slots.withDeviceLock(db, cfg, 'S1', 'mine', async step => {
    expire();                                                   // a long blocking step outlived the TTL ...
    step('boot'); touched.push('boot');                         // ... but nobody took over: refreshed, continue
    assert.ok(db.prepare(`SELECT expires_at FROM locks WHERE name='boot'`).get().expires_at > Date.now() + 60_000);
    assert.equal(slots.acquireLock(db, 'boot', 'other', 'x', 60_000), false);
    expire();
    assert.equal(slots.acquireLock(db, 'boot', 'other', 'x', 60_000), false);  // a slow live holder cannot be superseded
    assert.equal(planReconcile(state(db)).some(a => a.kind === 'reclaim-lock'), false);
    slots.releaseLock(db, 'boot', 'mine');                        // simulate losing the DB row
    assert.equal(slots.acquireLock(db, 'boot', 'other', 'x', 60_000), true);
    step('bootstatus'); touched.push('bootstatus');
    return {};
  }), e => e.code === 'boot-lock-lost');
  assert.deepEqual(touched, ['boot']);
  assert.equal(db.prepare(`SELECT token FROM locks WHERE name='boot'`).get().token, 'other');   // our release did not delete theirs
});

// ---------- 4. pid reuse ----------
test('#4 liveness compares the process start time, not just the pid', () => {
  const me = host.selfStart();
  assert.match(me, /^utc:\w{3} \w{3} \d+ \d\d:\d\d:\d\d \d{4}$/);
  assert.equal(host.isAlive(process.pid, me), true);
  assert.equal(host.isAlive(process.pid, WRONG_START), false);    // same pid, different process
  assert.equal(host.isAlive(process.pid, null), true);            // legacy rows without a start time
  assert.equal(host.isAlive(DEAD_PID, null), false);
  const snap = host.ps();
  assert.equal(host.isAlive(process.pid, me, snap), true);
  assert.equal(host.isAlive(process.pid, WRONG_START, snap), false);
});

test('#4 a lease whose owner pid was reused is recovered; the real owner keeps it', () => {
  const db = freshDb('p4');
  const old = Date.now() - 120_000;
  db.prepare(`UPDATE slots SET state='reserved', token='a', phase='ready', pid_strict=1, owner_pid=?, owner_start=?, heartbeat_at=? WHERE udid='S1'`).run(process.pid, WRONG_START, old);
  db.prepare(`UPDATE slots SET state='reserved', token='b', phase='ready', pid_strict=1, owner_pid=?, owner_start=?, heartbeat_at=? WHERE udid='S2'`).run(process.pid, host.selfStart(), old);
  assert.deepEqual(planReconcile(state(db)).filter(a => a.kind === 'free-lease').map(a => a.udid), ['S1']);
});

test('#4 a lock or queue ticket held by a reused pid is reclaimed', () => {
  const db = freshDb('p4b');
  db.prepare(`INSERT INTO locks(name,token,owner,expires_at,pid,pid_start) VALUES('boot','x','a',?,?,?)`).run(Date.now() + 60_000, process.pid, WRONG_START);
  assert.equal(slots.acquireLock(db, 'boot', 'y', 'b', 60_000), true);
  assert.equal(slots.acquireLock(db, 'boot', 'z', 'c', 60_000), false);       // y is us, correctly identified: kept
  db.prepare(`INSERT INTO queue(token,owner,pid,pid_start,created_at,polled_at,req) VALUES('t1','x',?,?,1,?,'{}'),('t2','x',?,?,1,?,'{}')`)
    .run(process.pid, WRONG_START, Date.now(), process.pid, host.selfStart(), Date.now());
  lease.expireTickets(db, cfg);
  assert.deepEqual(db.prepare('SELECT token FROM queue').all().map(r => r.token), ['t2']);
});

test('#4 schema v3 migrates v2 databases in place', () => {
  const file = path.join(tmp, 'v2.db');
  const { DatabaseSync } = require('node:sqlite');
  const raw = new DatabaseSync(file);
  raw.exec(`CREATE TABLE locks(name TEXT PRIMARY KEY, token TEXT NOT NULL, owner TEXT, expires_at INTEGER NOT NULL, pid INTEGER);
    CREATE TABLE queue(id INTEGER PRIMARY KEY AUTOINCREMENT, token TEXT NOT NULL UNIQUE, owner TEXT, pid INTEGER, created_at INTEGER NOT NULL, polled_at INTEGER NOT NULL,
      state TEXT NOT NULL DEFAULT 'waiting', req TEXT NOT NULL, udid TEXT, plan TEXT, reason TEXT, granted_at INTEGER);
    INSERT INTO locks VALUES('boot','t','o',1,2);`);
  raw.close();
  const db = dbm.open(file);
  const cols = t => db.prepare(`PRAGMA table_info(${t})`).all().map(c => c.name);
  assert.ok(cols('locks').includes('pid_start')); assert.ok(cols('queue').includes('pid_start')); assert.ok(cols('slots').includes('owner_start'));
  assert.equal(db.prepare(`SELECT token FROM locks`).get().token, 't');
  assert.equal(dbm.getMeta(db, 'schema_version'), 3);
});

// ---------- 5. resource check before handing out warm simulators ----------
const plan = (tickets, slotsArr, live, extra) => sched.planGrants(tickets, { slots: slotsArr, live, refs: {}, idx, cfg, bootedCount: 1, gate: { open: true }, now: 1e12, ...extra });
const tk = (id, req) => ({ id, token: `t${id}`, req, created_at: id });

test('#5 under critical memory pressure not even a warm, exact simulator is handed out', () => {
  const live = { A: { state: 'Booted' } };
  let p = plan([tk(1, MIN)], [sslot('A', MIN)], live, { pressure: { level: 4, availPct: 50 } });
  assert.deepEqual(p.grants, []); assert.match(p.blocked[1], /paused: memory pressure level 4/);
  p = plan([tk(1, MIN)], [sslot('A', MIN)], live, { pressure: { level: 1, availPct: 10 } });
  assert.match(p.blocked[1], /paused: available memory 10%/);
  // elevated but not critical: warm simulators are still served (they add no simulator), new boots are not
  p = plan([tk(1, MIN)], [sslot('A', MIN)], live, { pressure: { level: 2, availPct: 40 }, gate: { open: false, reason: 'memory pressure level 2' } });
  assert.deepEqual(p.grants.map(g => g.option.plan), ['ready']);
});

// ---------- 6. capacity with simulators started outside SimPilot ----------
test('#6 booting simulators count toward capacity', () => {
  const saved = { devices: host.devices, ps: host.ps, pressure: host.pressure };
  try {
    host.devices = () => [{ udid: 'X1', state: 'Booted' }, { udid: 'X2', state: 'Booting' }, { udid: 'X3', state: 'Shutdown' }, { udid: 'X4', state: 'ShuttingDown' }];
    host.ps = () => new Map([[process.pid, { pid: process.pid, ppid: 1, cpu: 0, cmd: 'node' }]]);
    host.pressure = () => ({ level: 1, availPct: 60 });
    assert.equal(lease.observe(cfg).bootedCount, 2);
  } finally { Object.assign(host, saved); }
});

test('#6 over capacity (external simulators): idle pool simulators are shut down LRU-first; leased, busy and young ones never', () => {
  const now = 1e13;
  const free = (udid, last, extra = {}) => ({ udid, name: udid, state: 'free', last_used_at: last, booted_at: now - 600_000, pending_shutdown: 0, ...extra });
  const base = { now, cfg, live: { S1: { state: 'Booted' }, S2: { state: 'Booted' }, S3: { state: 'Booted' } }, refs: {}, tickets: [], locks: [], pressure: { level: 1, availPct: 60 }, alive: () => true };
  // 2 external + 3 pool booted = 5 > 3; S2 leased; S1 used least recently; S3 idle but recently used
  const rows = [free('S1', now - 60_000), { ...free('S2', now - 1000), state: 'reserved', token: 't', phase: 'ready', owner_pid: 1, heartbeat_at: now }, free('S3', now - 30_000)];
  let acts = planReconcile({ ...base, rows, bootedCount: 5 });
  assert.deepEqual(acts.filter(a => a.kind === 'shutdown').map(a => a.udid), ['S1', 'S3']);
  assert.match(acts.find(a => a.kind === 'shutdown').why, /over capacity: 5 running > max 3/);
  acts = planReconcile({ ...base, rows, bootedCount: 4 });
  assert.deepEqual(acts.filter(a => a.kind === 'shutdown').map(a => a.udid), ['S1']);
  // busy (runner attached) and just-booted slots are left alone even over capacity
  acts = planReconcile({ ...base, rows: [free('S1', now - 60_000, { booted_at: now - 10_000 }), free('S3', now - 30_000)], refs: { S3: [{ pid: 9, kind: 'agent-device-runner' }] }, bootedCount: 6 });
  assert.deepEqual(acts.filter(a => a.kind === 'shutdown'), []);
  // at or under capacity: nothing
  assert.deepEqual(planReconcile({ ...base, rows, bootedCount: 3 }).filter(a => a.kind === 'shutdown'), []);
});

// ---------- 7. fail-safe when simctl / sysctl / ps fail ----------
test('#7 simctl or ps failures raise instead of reporting an empty machine', () => {
  withEnv('SIMPILOT_FAIL_CMDS', 'xcrun', () => assert.throws(() => host.devices(), e => e.code === 'observe'));
  withEnv('SIMPILOT_FAIL_CMDS', 'ps', () => {
    assert.throws(() => host.ps(), e => e.code === 'observe');
    assert.equal(host.isAlive(process.pid, WRONG_START), true);      // cannot tell -> treated as alive (never frees work)
  });
});

test('#7 unreadable memory pressure closes the boot gate but never triggers shutdowns', () => {
  const pr = withEnv('SIMPILOT_FAIL_CMDS', 'sysctl', () => host.pressure());
  assert.ok(pr.unknown);
  assert.match(resources.thresholdCheck(cfg, 0, pr), /unknown/);
  assert.equal(resources.reliefNeeded(cfg, pr), null);
  assert.equal(resources.postBootCheck(cfg, pr), null);
  const db = freshDb('f7');
  assert.equal(resources.bootGate(db, cfg, 0, pr).open, false);
  const p = plan([tk(1, MIN)], [sslot('A', MIN), sslot('B', MIN)], { A: { state: 'Booted' }, B: { state: 'Shutdown' } }, { pressure: pr, gate: resources.bootGate(db, cfg, 1, pr) });
  assert.deepEqual(p.grants.map(g => g.option.plan), ['ready']);
});

test('#7 a reconcile pass that cannot list devices changes nothing (no mass quarantine)', () => {
  const db = freshDb('f7b');
  db.prepare(`UPDATE slots SET last_used_at=1, booted_at=1`).run();
  const before = db.prepare('SELECT udid, state FROM slots ORDER BY udid').all();
  withEnv('SIMPILOT_FAIL_CMDS', 'xcrun', () => assert.throws(() => reconcile(db, cfg), e => e.code === 'observe'));
  assert.deepEqual(db.prepare('SELECT udid, state FROM slots ORDER BY udid').all(), before);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM locks').get().n, 0);                    // reconcile lock released
});

test('#7 release without host observation frees the lease but defers the shutdown', () => {
  const db = freshDb('f7c');
  db.prepare(`UPDATE slots SET state='reserved', token='tok', phase='ready' WHERE udid='S1'`).run();
  const r = withEnv('SIMPILOT_FAIL_CMDS', 'xcrun,ps', () => lease.release(db, cfg, 'tok', { shutdown: true }));
  assert.equal(r.shutdown, false); assert.equal(r.pendingShutdown, true); assert.match(r.note, /could not observe/);
  assert.equal(slotRow(db, 'S1').state, 'free'); assert.equal(slotRow(db, 'S1').pending_shutdown, 1);
});

test('#7 acquire grants nothing while the host cannot be observed', async () => {
  const db = freshDb('f7d');
  await withEnvAsync('SIMPILOT_FAIL_CMDS', 'xcrun', () => assert.rejects(lease.acquire(db, cfg, { ...MIN, doctor: [] }, { wait: false }), e => e.code === 'busy' && /observation failed/.test(e.message)));
  assert.equal(db.prepare(`SELECT COUNT(*) n FROM slots WHERE state<>'free'`).get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM queue').get().n, 0);
});

// ---------- 8. validation false positives / negatives ----------
const MAP = { 'com.apple.bird.token': 'com.apple.bird', 'com.apple.tipsd': 'com.apple.tipsd', 'com.apple.modelmanager': 'com.apple.modelmanagerd' };
const DIS = new Set(['com.apple.bird', 'com.apple.tipsd', 'com.apple.modelmanagerd']);

test('#8 the logging subsystem tag and the process column are not evidence (false positives)', () => {
  const sub = '2026-12-06 13:53:05.998 E  iosApp[2101:b960e] [com.apple.bird:sync] request failed: timed out';
  assert.equal(validation.classifyLine(sub, MAP, DIS, new Set(['iosApp'])), null);
  const proc = '2026-12-06 13:53:05.998 E  com.apple.tipsd[77:1a] [user/501:] lookup failed for something else';
  assert.equal(validation.classifyLine(proc, MAP, DIS, new Set(['iosApp'])), null);
  // the same service named in the message still counts
  const msg = '2026-12-06 13:53:05.998 E  iosApp[2101:b960e] [com.apple.bird:sync] The connection to service named com.apple.bird.token was invalidated';
  assert.equal(validation.classifyLine(msg, MAP, DIS, new Set(['iosApp'])).origin, 'app');
});

test('#8 truncated requestor names of long app/extension executables are attributed to the app (false negatives)', () => {
  const apps = new Set(['ExampleShareExtension', 'iosApp']);
  const l = '2026-12-06 13:53:10.001 Df launchd_sim[98650:b95de] [user/501:] failed lookup: name = com.apple.modelmanager, requestor = ExampleShareExt[2101], error = 3';
  assert.equal(validation.classifyLine(l, MAP, DIS, apps).origin, 'app');
  assert.equal(validation.isAppProcess('iosA', apps), false);                 // short names are never prefix-matched
  assert.equal(validation.isAppProcess('ExampleShareExX', apps), false);
});

test('#8 extension executables in PlugIns/ and Extensions/ are app processes', () => {
  const root = project('bundle', {
    'My.app/Info.plist': { plist: { CFBundleExecutable: 'MyApp' } },
    'My.app/PlugIns/Share.appex/Info.plist': { plist: { CFBundleExecutable: 'MyShareExtension' } },
    'My.app/Extensions/Widget.appex/Info.plist': { plist: { CFBundleExecutable: 'MyWidgetExtension' } },
    'My.app/PlugIns/notes.txt': 'ignored',
  });
  assert.deepEqual(validation.bundleExecutables(path.join(root, 'My.app')), ['MyApp', 'MyShareExtension', 'MyWidgetExtension']);
});

// ---------- 9. profile fallback and learned-feature persistence ----------
test('#9 concurrent learners never lose each other\'s features', async () => {
  const file = path.join(tmp, 'learn.db'); dbm.open(file).close();
  const script = `const dbm=require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'db.js'))});
    const v=require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'validation.js'))});
    const db=dbm.open(process.argv[1]); for (let i=0;i<5;i++) v.learn('proj-race','full',['f'+process.argv[2]+'-'+i],[],{db});`;
  const runOne = i => new Promise(res => { const c = spawn(process.execPath, ['-e', script, file, String(i)], { env: process.env }); let e = ''; c.stderr.on('data', d => e += d); c.on('close', code => res({ code, e })); });
  const rs = await Promise.all(Array.from({ length: 8 }, (_, i) => runOne(i)));
  assert.deepEqual(rs.filter(r => r.code).map(r => r.e.slice(0, 200)), []);
  const o = JSON.parse(fs.readFileSync(validation.learnedFile('proj-race'), 'utf8'));
  assert.equal(o.add.length, 40);
  assert.equal(o.tasks.full.add.length, 40);
});

test('#9 an unreadable learned file is never overwritten', () => {
  const f = validation.learnedFile('proj-corrupt'); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, '{ broken');
  assert.throws(() => validation.learn('proj-corrupt', 'full', ['speech'], [], { db: freshDb('c9') }), /unreadable/);
  assert.equal(fs.readFileSync(f, 'utf8'), '{ broken');
});

test('#9 app-facing (advisory) features are not learned from a failed run by themselves', () => {
  const db = freshDb('a9');
  const res = { udid: 'S1', status: 'pass', appImpacting: [{ label: 'com.apple.bird', origin: 'app-facing', process: 'com.apple.Docum', count: 3 }], suggestFeatures: [], advisoryFeatures: ['icloud'], appActivityLines: 10 };
  assert.equal(validation.record(db, res, { projectId: 'proj-adv', task: 'full', fingerprint: 'fp' }).learned, null);
  assert.equal(fs.existsSync(validation.learnedFile('proj-adv')), false);
});

test('#9 advisory features are tried once and learned only if the retry passes', async () => {
  const db = freshDb('r9');
  const mk = (pid, code2) => {
    const calls = []; let n = 0;
    const resolveReq = ({ expand = false, extraFeatures = [] } = {}) => { calls.push({ expand, extraFeatures }); return { projectId: pid, task: 'ui', name: extraFeatures.length ? 'wider' : 'base', fingerprint: extraFeatures.length ? 'fp2' : expand ? 'fp3' : 'fp1' }; };
    const runAttempt = async () => n++ === 0
      ? { code: 1, validation: { status: 'pass', advisoryFeatures: ['icloud'], appImpacting: [{ label: 'com.apple.bird', service: 'com.apple.bird', origin: 'app-facing' }] } }
      : { code: code2, validation: { status: 'pass', advisoryFeatures: [], appImpacting: [] } };
    return { calls, go: () => runCommand(db, merge(cfg, { validation: { maxProfileRetries: 1 } }), resolveReq, { retryOnProfileFailure: true }, ['x'], () => {}, runAttempt) };
  };
  let s = mk('proj-pass', 0); let r = await s.go();
  assert.equal(r.code, 0); assert.deepEqual(r.attempts.map(a => a.fingerprint), ['fp1', 'fp2']);
  assert.deepEqual(s.calls[1].extraFeatures, ['icloud']);
  assert.deepEqual(JSON.parse(fs.readFileSync(validation.learnedFile('proj-pass'), 'utf8')).tasks.ui.add, ['icloud']);
  s = mk('proj-fail', 1); r = await s.go();
  assert.equal(r.code, 1); assert.equal(r.attempts.length, 2);                                // bounded: one retry
  assert.equal(fs.existsSync(validation.learnedFile('proj-fail')), false);                  // unrelated failure: nothing persisted
  // without the opt-in flag there is no retry at all
  let n = 0; r = await runCommand(db, cfg, () => ({ projectId: 'p', task: 't', name: 'b', fingerprint: 'fp1' }), {}, ['x'], () => {}, async () => { n++; return { code: 1, validation: { status: 'fail', advisoryFeatures: [], appImpacting: [] } }; });
  assert.equal(n, 1);
});

test('process identity agrees across time zones and handles existing local-time records conservatively', () => {
  const script = `const host = require('./lib/host'); const p = +process.argv[1];
    console.log(JSON.stringify([host.procStart(p), host.ps().get(p).start]));`;
  const observeIn = TZ => {
    const child = spawnSync(process.execPath, ['-e', script, String(process.pid)], {
      cwd: path.join(__dirname, '..'), env: { ...process.env, TZ }, encoding: 'utf8',
    });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
  };
  const utc = observeIn('UTC');
  assert.deepEqual(observeIn('America/Los_Angeles'), utc);
  assert.deepEqual(utc, [host.selfStart(), host.selfStart()]);
  assert.equal(host.isAlive(process.pid, 'Mon Jan 1 00:00:00 2001'), true);
  assert.equal(host.isAlive(DEAD_PID, 'Mon Jan 1 00:00:00 2001'), false);
});

test('missing optional simulator sets are empty, but other listing failures abort observation', () => {
  const bin = path.join(tmp, 'fake-xcrun');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'xcrun'), `#!/bin/sh
if [ "$2" = "--set" ] || [ "$SIMPILOT_TEST_MISSING_DEFAULT" = "1" ]; then
  if [ "$3" = "testing" ] && [ "$SIMPILOT_TEST_BROKEN_SET" = "1" ]; then
    echo "service unavailable" >&2; exit 1
  fi
  echo "Provided set path does not exist." >&2; exit 1
fi
if [ "$SIMPILOT_TEST_MALFORMED_DEVICES" = "1" ]; then echo '{"devices":[]}'; exit 0; fi
echo '{"devices":{"test-runtime":[{"udid":"S1","state":"Shutdown","name":"S1"}]}}'
`, { mode: 0o755 });
  withEnv('PATH', bin + path.delimiter + process.env.PATH, () => {
    assert.deepEqual(host.devices().map(d => [d.udid, d.set]), [['S1', 'default']]);
    withEnv('SIMPILOT_TEST_BROKEN_SET', '1', () => assert.throws(() => host.devices(), /service unavailable/));
    withEnv('SIMPILOT_TEST_MISSING_DEFAULT', '1', () => assert.throws(() => host.devices(), /set path does not exist/));
    withEnv('SIMPILOT_TEST_MALFORMED_DEVICES', '1', () => assert.throws(() => host.devices(), /no device list/));
  });
});

test('release cannot shut down or free a replacement lease acquired during observation', t => {
  const db = freshDb('release-race');
  db.exec(`UPDATE slots SET state='reserved', token='old', phase='ready' WHERE udid='S1'`);
  t.mock.method(host, 'hostRefs', () => []);
  t.mock.method(slots, 'deviceState', () => {
    db.exec(`UPDATE slots SET token='new' WHERE udid='S1'`);
    return 'Booted';
  });
  const shutdown = t.mock.method(slots, 'shutdownSlot', () => {});
  assert.throws(() => lease.release(db, cfg, 'old', { shutdown: true }), e => e.code === 'not-owner');
  assert.equal(shutdown.mock.callCount(), 0);
  assert.equal(slotRow(db, 'S1').token, 'new');
});

test('a concurrent release cannot clear the shutdown reservation', t => {
  const db = freshDb('release-in-progress');
  db.exec(`UPDATE slots SET state='reserved', token='mine', phase='ready' WHERE udid='S1'`);
  t.mock.method(host, 'hostRefs', () => []);
  t.mock.method(slots, 'deviceState', () => 'Booted');
  t.mock.method(slots, 'shutdownSlot', () => {
    assert.throws(() => lease.release(db, cfg, 'mine'), e => e.code === 'busy');
    assert.equal(slotRow(db, 'S1').phase, 'shutting-down');
  });
  assert.equal(lease.release(db, cfg, 'mine', { shutdown: true }).shutdown, true);
  assert.equal(slotRow(db, 'S1').state, 'free');
});

test('failed release shutdown clears the lease and leaves the shutdown pending', t => {
  const db = freshDb('failed-release-shutdown');
  db.exec(`UPDATE slots SET state='reserved', token='mine', phase='ready' WHERE udid='S1'`);
  t.mock.method(host, 'hostRefs', () => []);
  t.mock.method(slots, 'deviceState', () => 'Booted');
  t.mock.method(slots, 'shutdownSlot', () => { throw new slots.SimPilotError('shutdown', 'simctl failed'); });
  assert.throws(() => lease.release(db, cfg, 'mine', { shutdown: true }), e => e.code === 'shutdown');
  assert.equal(slotRow(db, 'S1').state, 'free');
  assert.equal(slotRow(db, 'S1').pending_shutdown, 1);
});

test('post-boot pressure rollback defers shutdown when a process has attached or inspection fails', async t => {
  const db = freshDb('postboot-refs');
  const request = { ...MIN, doctor: [], pinUdid: 'S1' };
  t.mock.method(host, 'devices', () => [{ udid: 'S1', state: 'Shutdown' }]);
  let busy = false;
  t.mock.method(host, 'pressure', () => busy ? { level: 4, availPct: 10 } : { level: 1, availPct: 60 });
  const refs = t.mock.method(host, 'hostRefs', () => busy ? [{ kind: 'test-driver', pid: process.pid }] : []);
  t.mock.method(slots, 'prepare', async () => { busy = true; return { booted: true, name: 'S1' }; });
  const shutdown = t.mock.method(slots, 'shutdownSlot', () => {});

  await assert.rejects(lease.acquire(db, cfg, request, { wait: false }), /post-boot memory pressure/);
  assert.equal(shutdown.mock.callCount(), 0);
  assert.equal(slotRow(db, 'S1').pending_shutdown, 1);
  assert.equal(slotRow(db, 'S1').state, 'free');

  busy = false;
  db.prepare("DELETE FROM meta WHERE k='gate'").run();
  refs.mock.mockImplementation(() => { if (busy) throw new host.ObserveError('ps unavailable'); return []; });
  await assert.rejects(lease.acquire(db, cfg, request, { wait: false }), /post-boot memory pressure/);
  assert.equal(shutdown.mock.callCount(), 0);
  assert.equal(slotRow(db, 'S1').pending_shutdown, 1);

  busy = false;
  db.prepare("DELETE FROM meta WHERE k='gate'").run();
  refs.mock.mockImplementation(() => []);
  await assert.rejects(lease.acquire(db, cfg, request, { wait: false }), /post-boot memory pressure/);
  assert.equal(shutdown.mock.callCount(), 1);
  assert.equal(slotRow(db, 'S1').pending_shutdown, 0);
});

test('a verified warm slot is not handed over if pressure turns critical during preparation', async t => {
  const db = freshDb('warm-pressure');
  const request = { ...MIN, doctor: [], pinUdid: 'S1' };
  db.prepare("UPDATE slots SET profile_fp=? WHERE udid='S1'").run(MIN.fingerprint);
  t.mock.method(host, 'devices', () => [{ udid: 'S1', state: 'Booted' }]);
  t.mock.method(host, 'hostRefs', () => []);
  let verified = false;
  t.mock.method(host, 'pressure', () => verified ? { level: 4, availPct: 10 } : { level: 1, availPct: 60 });
  t.mock.method(slots, 'prepare', async () => { verified = true; return { booted: false }; });
  const shutdown = t.mock.method(slots, 'shutdownSlot', () => {});
  await assert.rejects(lease.acquire(db, cfg, request, { wait: false }), /memory pressure/);
  assert.equal(shutdown.mock.callCount(), 0);
  assert.equal(slotRow(db, 'S1').state, 'free');
});

test('an external boot after the grant is counted before booting a pool simulator', async t => {
  const db = freshDb('external-during-prepare');
  const request = { ...MIN, doctor: [], pinUdid: 'S1' };
  const devices = [{ udid: 'S1', state: 'Shutdown' }];
  let snapshots = 0;
  db.prepare("UPDATE slots SET profile_fp=?, profile_file=? WHERE udid='S1'").run(MIN.fingerprint, MIN.file);
  t.mock.method(host, 'devices', () => ++snapshots === 1 ? devices : [...devices, { udid: 'outside', state: 'Booting' }]);
  t.mock.method(host, 'hostRefs', () => []);
  t.mock.method(host, 'pressure', () => ({ level: 1, availPct: 60 }));
  const verify = t.mock.method(simslim, 'verify', () => ({ ok: true }));
  await withEnvAsync('SIMPILOT_FAIL_CMDS', 'xcrun', () => assert.rejects(
    lease.acquire(db, merge(cfg, { maxConcurrentSimulators: 1 }), request, { wait: false }), /capacity 1\/1/
  ));
  assert.equal(verify.mock.callCount(), 0);
  const abandoned = db.prepare("SELECT detail FROM events WHERE kind='prepare-abandoned'").get();
  assert.match(JSON.parse(abandoned.detail).why, /capacity 1\/1/);
  assert.equal(slotRow(db, 'S1').state, 'free');
});

test('advisory learning failure preserves a passing retry and its result', async () => {
  const db = freshDb('advisory-write-failure');
  const projectId = 'proj-corrupt-advisory';
  const file = validation.learnedFile(projectId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{ broken');
  const resolveReq = ({ extraFeatures = [] }) => ({
    projectId, task: 'ui', name: 'ui', fingerprint: extraFeatures.length ? 'wide' : 'base',
  });
  const logs = [];
  const runAttempt = async (_db, _cfg, req) => req.fingerprint === 'wide'
    ? { code: 0, validation: { status: 'pass' } }
    : { code: 1, validation: { status: 'pass', advisoryFeatures: ['icloud'], appImpacting: [] } };
  const result = await runCommand(db, cfg, resolveReq, { retryOnProfileFailure: true }, ['test'], msg => logs.push(msg), runAttempt);
  assert.equal(result.code, 0);
  assert.equal(result.attempts.length, 2);
  assert.match(logs.join('\n'), /advisory features.*unreadable/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{ broken');
});

test('run validation scans and records the actual profile of a warm superset', async t => {
  const db = freshDb('superset-validation');
  const file = path.join(tmp, 'stock.json');
  writeJSONAtomic(file, { name: 'stock', except: [...idx.byId.keys()], keep: [] });
  t.mock.method(lease, 'acquire', async () => ({ udid: 'S1', name: 'S1', fingerprint: 'stock-fp', exact: false, token: 'mine' }));
  t.mock.method(lease, 'leaseByToken', () => ({ profile_file: file }));
  t.mock.method(lease, 'release', () => ({}));
  const scan = t.mock.method(validation, 'scan', () => ({ status: 'pass', appImpacting: [], suggestFeatures: [] }));
  const record = t.mock.method(validation, 'record', () => ({}));
  const request = { ...MIN, projectId: 'proj-superset', task: 'ui' };
  const r = await runCommand(db, cfg, () => request, { validate: true }, [process.execPath, '-e', '']);
  assert.equal(r.code, 0);
  assert.deepEqual(scan.mock.calls[0].arguments[0].disabled, new Set());
  assert.equal(record.mock.calls[0].arguments[2].fingerprint, 'stock-fp');
});

test('CLI reports observation and manual shutdown failures with their defined exit codes', () => {
  const file = path.join(tmp, 'exit-config.json');
  const dbFile = path.join(tmp, 'exit.db');
  const udid = '00000000-0000-4000-8000-00000000a002';
  const cliConfig = { pool: [{ udid, name: 'pool' }] };
  writeJSONAtomic(file, cliConfig);
  const db = dbm.open(dbFile);
  slots.syncSlots(db, cliConfig);
  db.close();
  const cli = (failure, ...args) => spawnSync(process.execPath, [path.join(__dirname, '../bin/simpilot.js'), ...args], {
    env: { ...process.env, SIMPILOT_CONFIG: file, SIMPILOT_DB: dbFile, SIMPILOT_FAIL_CMDS: failure }, encoding: 'utf8',
  });
  const observation = cli('xcrun', 'cleanup', '--dry-run');
  assert.equal(observation.status, 75, observation.stderr);
  const shutdown = cli('xcrun', 'slot', 'shutdown', '--udid', udid);
  assert.equal(shutdown.status, 5, shutdown.stderr);
  assert.match(shutdown.stderr, /simctl shutdown failed/);
  const shutdownWithoutObservation = cli('ps', 'slot', 'shutdown', '--udid', udid);
  assert.equal(shutdownWithoutObservation.status, 75, shutdownWithoutObservation.stderr);
});
