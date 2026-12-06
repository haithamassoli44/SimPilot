'use strict';
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = os.homedir();
const CONFIG_DIR = process.env.SIMPILOT_CONFIG_DIR || path.join(HOME, '.config', 'simpilot');
const STATE_DIR = process.env.SIMPILOT_STATE_DIR || path.join(HOME, 'Library', 'Application Support', 'simpilot');
const PROFILES_DIR = path.join(CONFIG_DIR, 'profiles');

/**
 * Run a command synchronously. Never goes through a shell.
 * Test hook: SIMPILOT_FAIL_CMDS="ps,sysctl" makes those commands fail, to exercise fail-safe paths.
 */
function run(cmd, args, { timeout = 120000, input, env } = {}) {
  const t0 = Date.now();
  if (process.env.SIMPILOT_FAIL_CMDS && process.env.SIMPILOT_FAIL_CMDS.split(',').includes(path.basename(cmd)))
    return { code: 127, stdout: '', stderr: `simulated failure of ${cmd} (SIMPILOT_FAIL_CMDS)`, ms: 0 };
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout, input, env, maxBuffer: 64 * 1024 * 1024 });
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
