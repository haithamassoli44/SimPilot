'use strict';
/**
 * Thin wrapper over the installed `simslim` CLI.
 * Verified against simslim 0.15.0 (see `simpilot compat`).
 */
const fs = require('node:fs');
const path = require('node:path');
const { run, STATE_DIR, readJSON, writeJSONAtomic, uniqSorted } = require('./util');

const BIN = process.env.SIMPILOT_SIMSLIM || 'simslim';
const SUPPORTED = /^0\.15\./; // tested series; other versions => compat warning, `doctor` fails closed
const PROFILE_KEYS = new Set(['name', 'description', 'except', 'keep']); // simslim rejects unknown fields

function version() {
  const r = run(BIN, ['version']);
  const m = /simslim\s+v?(\d+\.\d+\.\d+)/.exec(r.stdout);
  return m ? m[1] : null;
}

function jsonOf(r, what) {
  try { return JSON.parse(r.stdout); } catch { throw new Error(`simslim ${what}: unparseable output (code ${r.code}): ${(r.stderr || r.stdout).slice(0, 300)}`); }
}

/** Category catalog (cached per simslim version). */
function catalog({ refresh = false } = {}) {
  const v = version() || 'unknown';
  const cache = path.join(STATE_DIR, `simslim-catalog-${v}.json`);
  if (!refresh && fs.existsSync(cache)) return readJSON(cache);
  const cats = jsonOf(run(BIN, ['profiles', '--json']), 'profiles');
  const doctor = jsonOf(run(BIN, ['doctor', '--list', '--json']), 'doctor --list');
  const out = { version: v, categories: cats, doctorFeatures: doctor };
  writeJSONAtomic(cache, out);
  return out;
}

function catalogIndex(cat) {
  const byId = new Map(cat.categories.map(c => [c.id, c]));
  const labelCats = new Map();
  const alwaysOn = new Set();
  for (const c of cat.categories) {
    for (const l of c.labels) { if (!labelCats.has(l)) labelCats.set(l, []); labelCats.get(l).push(c.id); }
    for (const a of c.alwaysEnabled || []) alwaysOn.add(a.label);
  }
  const doctorIds = new Map(cat.doctorFeatures.map(f => [f.id, f.labels]));
  return { byId, labelCats, alwaysOn, doctorIds, allLabels: [...labelCats.keys()] };
}

/** Validate a profile object the same way simslim does (fail before touching a device). */
function validateProfile(p, idx) {
  const errs = [];
  for (const k of Object.keys(p)) if (!PROFILE_KEYS.has(k)) errs.push(`unknown field "${k}"`);
  for (const c of p.except || []) if (!idx.byId.has(c)) errs.push(`unknown category "${c}"`);
  for (const l of p.keep || []) if (!idx.labelCats.has(l)) errs.push(`"${l}" is not a managed daemon`);
  return errs;
}

/**
 * Labels simslim will disable for a profile.
 * A label is disabled iff it belongs to some non-excepted category, none of its categories is excepted
 * ("a daemon shared with a fully enabled category keeps running"), it is not kept, and not always-enabled.
 */
function effectiveDisabled(p, idx) {
  const except = new Set(p.except || []);
  const keep = new Set(p.keep || []);
  const out = [];
  for (const [label, cats] of idx.labelCats) {
    if (cats.some(c => except.has(c))) continue;
    if (keep.has(label) || idx.alwaysOn.has(label)) continue;
    out.push(label);
  }
  return uniqSorted(out);
}

const ON_TIMEOUT_SEC = 15 * 60;
function on(udid, profileFile, { preserveBootState = true } = {}) {
  const args = ['on', udid, '--profile', profileFile];
  if (preserveBootState) args.push('--preserve-boot-state');
  const r = run(BIN, args, { timeout: ON_TIMEOUT_SEC * 1000 });
  if (r.code !== 0) throw new Error(`simslim on failed (${r.code}): ${(r.stderr || r.stdout).slice(-400)}`);
  return r;
}

/** Exact match check; requires booted. Returns {ok, extra:[], missing:[]} */
function verify(udid, profileFile) {
  const r = run(BIN, ['verify', udid, '--profile', profileFile, '--json']);
  const j = jsonOf(r, 'verify');
  return { ok: !!j.ok && r.code === 0, extra: j.extra || [], missing: j.missing || [] };
}

function doctor(udid, ids) {
  if (!ids.length) return { ok: true, features: [] };
  const r = run(BIN, ['doctor', udid, '--requires', ids.join(','), '--json']);
  const j = jsonOf(r, 'doctor');
  return { ok: !!j.ok && r.code === 0, features: j.features || [] };
}

function measure(udid) {
  const j = jsonOf(run(BIN, ['measure', udid, '--json']), 'measure');
  return { processes: j.processes, bytes: j.bytes, cpu: j.cpu };
}

function status(udid) { return jsonOf(run(BIN, ['status', udid, '--json']), 'status'); }

/** Probe every command the manager depends on. Only read-only commands are executed. */
function compat({ bootedUdid } = {}) {
  const v = version();
  const checks = [];
  const add = (cmd, ok, note = '') => checks.push({ cmd, ok, note });
  add('simslim version', !!v, v || 'not found');
  add('version in tested series 0.15.x', !!v && SUPPORTED.test(v), v || '');
  try { const c = catalog({ refresh: true }); add('profiles --json', c.categories.length > 0, `${c.categories.length} categories`); add('doctor --list --json', c.doctorFeatures.length > 0, `${c.doctorFeatures.length} features`); }
  catch (e) { add('profiles/doctor --list --json', false, e.message); }
  const l = run(BIN, ['list', '--json']); add('list --json', l.code === 0 && l.stdout.trim().startsWith('['));
  if (bootedUdid) {
    try { status(bootedUdid); add('status --json', true); } catch (e) { add('status --json', false, e.message); }
    try { const m = measure(bootedUdid); add('measure --json (undocumented)', typeof m.bytes === 'number'); } catch (e) { add('measure --json', false, e.message); }
  } else {
    add('status/measure/verify/doctor (need a booted pool slot)', true, 'skipped; verified during slot prepare');
  }
  return { version: v, supported: !!v && SUPPORTED.test(v), checks };
}

module.exports = { BIN, SUPPORTED, version, catalog, catalogIndex, validateProfile, effectiveDisabled, on, verify, doctor, measure, status, compat, ON_TIMEOUT_SEC };
