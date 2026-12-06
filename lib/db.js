'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { STATE_DIR } = require('./util');

const SCHEMA_VERSION = 1;

function open(file = process.env.SIM_MANAGER_DB || path.join(STATE_DIR, 'state.db')) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  // busy_timeout must come first: switching to WAL and creating the schema both need the write lock
  db.exec('PRAGMA busy_timeout=10000;');
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
    CREATE TABLE IF NOT EXISTS slots(
      udid TEXT PRIMARY KEY, name TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'free' CHECK (state IN ('free','reserved','quarantined')),
      token TEXT, owner TEXT, owner_pid INTEGER, reserved_at INTEGER,
      profile_fp TEXT, profile_name TEXT, profile_file TEXT, disabled_count INTEGER,
      verified_fp TEXT, verified_at INTEGER, last_used_at INTEGER, note TEXT, updated_at INTEGER);
    CREATE TABLE IF NOT EXISTS locks(name TEXT PRIMARY KEY, token TEXT NOT NULL, owner TEXT, expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, udid TEXT, kind TEXT NOT NULL, detail TEXT);
    CREATE TABLE IF NOT EXISTS profile_bench(id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, fingerprint TEXT, profile_name TEXT,
      udid TEXT, disabled_count INTEGER, footprint_bytes INTEGER, footprint_min INTEGER, footprint_max INTEGER, processes INTEGER,
      boot_ready_ms INTEGER, settle_ms INTEGER, idle_cpu REAL, pressure_max INTEGER, avail_pct_min INTEGER, detail TEXT);
  `);
  db.prepare('INSERT OR IGNORE INTO meta(k,v) VALUES(?,?)').run('schema_version', String(SCHEMA_VERSION));
  return db;
}

/** BEGIN IMMEDIATE: takes the write lock up front, so check-then-update is atomic across processes. */
function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
}

function event(db, udid, kind, detail) {
  db.prepare('INSERT INTO events(ts,udid,kind,detail) VALUES(?,?,?,?)').run(Date.now(), udid || null, kind, detail ? JSON.stringify(detail) : null);
}

module.exports = { open, tx, event, SCHEMA_VERSION };
