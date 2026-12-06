'use strict';
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = os.homedir();
const CONFIG_DIR = process.env.SIM_MANAGER_CONFIG_DIR || path.join(HOME, '.config', 'sim-manager');
const STATE_DIR = process.env.SIM_MANAGER_STATE_DIR || path.join(HOME, 'Library', 'Application Support', 'sim-manager');
const PROFILES_DIR = path.join(CONFIG_DIR, 'profiles');

/** Run a command synchronously. Never goes through a shell. */
function run(cmd, args, { timeout = 120000, input } = {}) {
  const t0 = Date.now();
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout, input, maxBuffer: 64 * 1024 * 1024 });
  return { code: r.status ?? (r.error ? -1 : 0), stdout: r.stdout || '', stderr: (r.stderr || '') + (r.error ? String(r.error) : ''), ms: Date.now() - t0 };
}

function sha(s, n = 12) { return crypto.createHash('sha256').update(s).digest('hex').slice(0, n); }

function readJSON(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { if (fallback !== undefined) return fallback; throw e; }
}

/** Atomic write: temp file in same dir + rename. */
function writeJSONAtomic(p, obj) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n');
  fs.renameSync(tmp, p);
}

function uniqSorted(xs) { return [...new Set(xs)].sort(); }

module.exports = { HOME, CONFIG_DIR, STATE_DIR, PROFILES_DIR, run, sha, readJSON, writeJSONAtomic, uniqSorted };
