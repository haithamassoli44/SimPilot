'use strict';
const { tmp } = require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const dbm = require('../lib/db');
const simslim = require('../lib/simslim');
const slots = require('../lib/slots');
const { writeJSONAtomic } = require('../lib/util');

const idx = simslim.catalogIndex(simslim.catalog());

function prof(name, body) {
  const f = path.join(tmp, 'p', `${name}.json`); writeJSONAtomic(f, { name, ...body });
  const disabled = simslim.effectiveDisabled(body, idx);
  return { file: f, name, disabled, fingerprint: require('../lib/profiles').fingerprint(disabled) };
}
const MIN = prof('min', { except: [], keep: [] });
const PUSH = prof('push', { except: [], keep: ['com.apple.apsd'] });
const CONS = prof('cons', { except: ['store', 'web', 'photos', 'search', 'pim', 'widgets', 'siri', 'other'], keep: [] });

const row = (udid, p, extra = {}) => ({ udid, name: udid, state: 'free', profile_fp: p?.fingerprint ?? null, profile_file: p?.file ?? null, last_used_at: 0, ...extra });

test('ranking: booted exact > shutdown exact > booted compatible superset > switch', () => {
  const rows = [row('A', CONS), row('B', MIN), row('C', PUSH), row('D', null)];
  const live = { A: { state: 'Booted' }, B: { state: 'Shutdown' }, C: { state: 'Booted' }, D: { state: 'Shutdown' } };
  // request PUSH (172 disabled): C is exact+booted; A (conservative) enables a superset => compatible
  let r = slots.rankSlots(rows, live, PUSH, idx);
  assert.deepEqual(r.map(x => [x.row.udid, x.plan]), [['C', 'ready'], ['A', 'ready-superset'], ['B', 'switch-boot'], ['D', 'switch-boot']]);
  // request MIN: B already carries MIN (shut down) and wins over the booted supersets A and C
  r = slots.rankSlots(rows, live, MIN, idx);
  assert.deepEqual(r.map(x => [x.row.udid, x.plan]), [['B', 'boot'], ['A', 'ready-superset'], ['C', 'ready-superset'], ['D', 'switch-boot']]);
});

test('ranking: a booted slot whose profile disables a required service is never "compatible"', () => {
  const rows = [row('A', MIN)];
  const r = slots.rankSlots(rows, { A: { state: 'Booted' } }, PUSH, idx);
  assert.equal(r[0].plan, 'shutdown-switch-boot');
});

test('ranking skips reserved, quarantined, missing and host-referenced slots', () => {
  const rows = [row('A', MIN, { state: 'reserved' }), row('B', MIN, { state: 'quarantined' }), row('C', MIN), row('D', MIN)];
  const r = slots.rankSlots(rows, { A: { state: 'Booted' }, B: { state: 'Booted' }, D: { state: 'Shutdown' } }, MIN, idx, { D: [{ pid: 1 }] });
  assert.deepEqual(r, []);
});

test('reservation is atomic across processes: 12 racers, 3 slots => exactly 3 winners', async () => {
  const file = path.join(tmp, 'race.db');
  const db = dbm.open(file);
  for (const u of ['S1', 'S2', 'S3']) db.prepare('INSERT INTO slots(udid,name) VALUES(?,?)').run(u, u);
  db.close();
  const script = `
    const dbm=require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'db.js'))});
    const db=dbm.open(process.argv[1]);
    const r=dbm.tx(db,()=>{const s=db.prepare("SELECT udid FROM slots WHERE state='free' ORDER BY udid LIMIT 1").get(); if(!s) return null;
      const u=db.prepare("UPDATE slots SET state='reserved', token=? WHERE udid=? AND state='free'").run(String(process.pid), s.udid); return u.changes===1?s.udid:null;});
    process.stdout.write(String(r));`;
  const runOne = () => new Promise(res => { const c = spawn(process.execPath, ['-e', script, file]); let o = '', e = ''; c.stdout.on('data', d => o += d); c.stderr.on('data', d => e += d); c.on('close', code => res({ o, e, code })); });
  const results = await Promise.all(Array.from({ length: 12 }, runOne));
  assert.deepEqual(results.filter(r => r.code !== 0).map(r => r.e.slice(0, 200)), []); // no racer may crash (e.g. SQLITE_BUSY)
  const wins = results.map(r => r.o).filter(x => /^S\d$/.test(x));
  assert.equal(wins.length, 3);
  assert.equal(new Set(wins).size, 3);
  assert.equal(results.filter(r => r.o === 'null').length, 9);
});

test('boot lock is exclusive and expires', () => {
  const db = dbm.open(path.join(tmp, 'lock.db'));
  assert.equal(slots.acquireLock(db, 'boot', 't1', 'a', 60000), true);
  assert.equal(slots.acquireLock(db, 'boot', 't2', 'b', 60000), false);
  slots.releaseLock(db, 'boot', 't2'); // wrong token: no effect
  assert.equal(slots.acquireLock(db, 'boot', 't2', 'b', 60000), false);
  slots.releaseLock(db, 'boot', 't1');
  assert.equal(slots.acquireLock(db, 'boot', 't2', 'b', 1), true);
  return new Promise(r => setTimeout(() => { assert.equal(slots.acquireLock(db, 'boot', 't3', 'c', 60000), true); r(); }, 10));
});

test('release requires the reservation token; forced release refuses a live owner', () => {
  const db = dbm.open(path.join(tmp, 'rel.db'));
  db.prepare(`INSERT INTO slots(udid,name,state,token,owner_pid) VALUES('X','X','reserved','tok',?)`).run(process.pid);
  assert.throws(() => slots.release(db, 'X', 'wrong'), /not reserved by this token/);
  assert.throws(() => slots.release(db, 'X', null, { force: true }), /alive/);
  assert.equal(slots.release(db, 'X', 'tok').released, true);
});

test('resource gate: first simulator tolerates warn pressure; additional ones need normal pressure', () => {
  const cfg = { maxConcurrentSimulators: 3, resourceGate: { maxPressureLevel: 1, minAvailPct: 45, firstMaxPressureLevel: 2, firstMinAvailPct: 25 } };
  assert.equal(slots.gateCheck(cfg, 0, { level: 2, availPct: 48 }), null);
  assert.match(slots.gateCheck(cfg, 0, { level: 4, availPct: 48 }), /pressure level 4/);
  assert.match(slots.gateCheck(cfg, 0, { level: 1, availPct: 20 }), /available memory 20%/);
  assert.match(slots.gateCheck(cfg, 1, { level: 2, availPct: 60 }), /pressure level 2/);
  assert.match(slots.gateCheck(cfg, 2, { level: 1, availPct: 40 }), /available memory 40% < 45%/);
  assert.equal(slots.gateCheck(cfg, 2, { level: 1, availPct: 50 }), null);
  assert.match(slots.gateCheck(cfg, 3, { level: 1, availPct: 90 }), /capacity 3\/3/);
});
