'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { STATE_DIR } = require('./util');

const SCHEMA_VERSION = 3;

// Columns added after v1. Existing databases are migrated in place with ALTER TABLE ADD COLUMN.
const SLOT_COLUMNS = {
  pid_strict: 'INTEGER NOT NULL DEFAULT 0',   // 1: lease ends as soon as owner_pid dies (run, acquire while preparing)
  heartbeat_at: 'INTEGER', lease_ttl_sec: 'INTEGER', granted_at: 'INTEGER',
  phase: 'TEXT',                               // granted | switching | booting | verifying | ready | shutting-down
  project_id: 'TEXT', task: 'TEXT', request_fp: 'TEXT',
  booted_at: 'INTEGER', shutdown_at: 'INTEGER', pending_shutdown: 'INTEGER NOT NULL DEFAULT 0',
  owner_start: 'TEXT',                         // v3: start time of owner_pid (pid-reuse protection)
};

function ensureColumns(db, table, cols) {
  const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name));
  for (const [c, type] of Object.entries(cols)) if (!have.has(c)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${c} ${type}`);
}

function open(file = process.env.SIMPILOT_DB || path.join(STATE_DIR, 'state.db')) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  // busy_timeout must come first: switching to WAL and creating the schema both need the write lock
  db.exec('PRAGMA busy_timeout=15000;');
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');
  tx(db, () => {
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
      CREATE TABLE IF NOT EXISTS queue(
        id INTEGER PRIMARY KEY AUTOINCREMENT, token TEXT NOT NULL UNIQUE, owner TEXT, pid INTEGER,
        created_at INTEGER NOT NULL, polled_at INTEGER NOT NULL,
        state TEXT NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting','granted')),
        req TEXT NOT NULL, udid TEXT, plan TEXT, reason TEXT, granted_at INTEGER);
      CREATE TABLE IF NOT EXISTS profile_status(
        project_id TEXT NOT NULL, task TEXT NOT NULL, fingerprint TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('runtime-pass','runtime-fail')),
        runs INTEGER NOT NULL DEFAULT 0, last_run_at INTEGER, bundle TEXT, detail TEXT,
        PRIMARY KEY(project_id, task, fingerprint));
      CREATE TABLE IF NOT EXISTS profile_findings(
        id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, project_id TEXT, task TEXT, fingerprint TEXT, udid TEXT,
        label TEXT NOT NULL, service TEXT, origin TEXT NOT NULL, process TEXT, count INTEGER, features TEXT);
      CREATE INDEX IF NOT EXISTS events_ts ON events(ts);
    `);
    ensureColumns(db, 'slots', SLOT_COLUMNS);
    ensureColumns(db, 'locks', { pid: 'INTEGER', pid_start: 'TEXT' });
    ensureColumns(db, 'queue', { pid_start: 'TEXT' });
    db.prepare('INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run('schema_version', String(SCHEMA_VERSION));
  });
  return db;
}

/**
 * BEGIN IMMEDIATE: takes the write lock up front, so check-then-update is atomic across processes. Nested calls join.
 * Nesting is tracked per connection (DatabaseSync.isTransaction only exists from Node 22.16/24.0).
 */
const depth = new WeakMap();
function tx(db, fn) {
  if (depth.get(db)) return fn();
  db.exec('BEGIN IMMEDIATE');
  depth.set(db, 1);
  try { const r = fn(); depth.delete(db); db.exec('COMMIT'); return r; }
  catch (e) { depth.delete(db); try { db.exec('ROLLBACK'); } catch {} throw e; }
}

function event(db, udid, kind, detail) {
  db.prepare('INSERT INTO events(ts,udid,kind,detail) VALUES(?,?,?,?)').run(Date.now(), udid || null, kind, detail ? JSON.stringify(detail) : null);
}

function getMeta(db, k, fallback = null) {
  const r = db.prepare('SELECT v FROM meta WHERE k=?').get(k);
  if (!r) return fallback;
  try { return JSON.parse(r.v); } catch { return fallback; }
}
function setMeta(db, k, v) {
  db.prepare('INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, JSON.stringify(v));
}

module.exports = { open, tx, event, getMeta, setMeta, SCHEMA_VERSION };
