'use strict';
/** Configuration: ~/.config/simpilot/config.json, deep-merged over DEFAULTS. Older flat keys are migrated. */
const fs = require('node:fs');
const path = require('node:path');
const { CONFIG_DIR, readJSON, writeJSONAtomic } = require('./util');

const DEFAULTS = {
  maxConcurrentSimulators: 3,
  runtime: 'com.apple.CoreSimulator.SimRuntime.iOS-27-2',
  pool: [],                                   // [{ name, udid }] — the only simulators SimPilot ever touches
  idle: { shutdownAfterSec: 180, minUptimeSec: 60 },
  lease: { ttlSec: 900, heartbeatSec: 60, ownerGraceSec: 30 },
  queue: { pollMs: 2000, staleSec: 60, maxWaitSec: 1800 },
  resources: {
    // thresholds for booting one more simulator (pressure level: 1 normal, 2 warn, 4 critical)
    normal: { maxPressureLevel: 1, minAvailPct: 45 },
    // relaxed rule when no simulator is booted at all, so work can always make progress
    firstSimulator: { enabled: true, maxPressureLevel: 2, minAvailPct: 25 },
    // checked again after boot + settle; failing shuts the new simulator down and holds new boots
    postBoot: { maxPressureLevel: 2, minAvailPct: 20 },
    // hysteresis: once closed, the boot gate reopens only after resources stayed OK this long
    reopenAfterSec: 30,
    // pause new boots this long after a post-boot failure or a pressure-relief shutdown
    holdAfterFailSec: 120,
    // pressure relief: idle (unleased) simulators are shut down early when resources fall below this
    relief: { enabled: true, maxPressureLevel: 2, minAvailPct: 20 },
  },
  cooldown: { rebootSec: 20 },                // a slot is not booted again within this many seconds of a shutdown
  bootLock: { settleMaxSec: 180, waitMaxSec: 900 },
  profiles: { allowSuperset: false },         // true: a booted slot with MORE services may be handed out as-is
  validation: { maxProfileRetries: 1 },
};

const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
function merge(a, b) {
  const out = { ...a };
  for (const [k, v] of Object.entries(b || {})) out[k] = isObj(v) && isObj(a[k]) ? merge(a[k], v) : v;
  return out;
}

/** Map the 0.1 flat config keys onto the current shape. */
function migrate(c) {
  const m = { ...c };
  if (m.idleShutdownMinutes !== undefined) { m.idle = { ...(m.idle || {}), shutdownAfterSec: m.idleShutdownMinutes * 60 }; delete m.idleShutdownMinutes; }
  if (m.resourceGate) {
    const g = m.resourceGate; m.resources = m.resources || {};
    if (g.maxPressureLevel !== undefined) m.resources.normal = { maxPressureLevel: g.maxPressureLevel, minAvailPct: g.minAvailPct };
    if (g.firstMaxPressureLevel !== undefined) m.resources.firstSimulator = { enabled: true, maxPressureLevel: g.firstMaxPressureLevel, minAvailPct: g.firstMinAvailPct };
    delete m.resourceGate;
  }
  return m;
}

function configFile() { return process.env.SIMPILOT_CONFIG || path.join(CONFIG_DIR, 'config.json'); }

function loadConfig({ write = true } = {}) {
  const f = configFile();
  let raw = readJSON(f, null);
  if (!raw) {
    const pool = [];
    const txt = path.join(CONFIG_DIR, 'pool.txt');
    if (fs.existsSync(txt)) for (const l of fs.readFileSync(txt, 'utf8').split('\n')) { const [name, udid] = l.trim().split(/\s+/); if (udid) pool.push({ name, udid }); }
    raw = { pool };
  }
  const migrated = migrate(raw);
  const cfg = merge(DEFAULTS, migrated);
  if (write && JSON.stringify(migrated) !== JSON.stringify(raw)) writeJSONAtomic(f, migrated);
  return cfg;
}

module.exports = { DEFAULTS, loadConfig, merge, migrate, configFile };
