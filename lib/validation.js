'use strict';
/**
 * Runtime profile validation: scan a simulator's unified log for failed calls into services the profile disabled,
 * attribute them (app / app-facing system UI / background system), persist findings, and learn the features
 * that would re-enable app-path services so future leases for the same project/task get them.
 *
 * Profile status per (project, task, fingerprint):
 *   static        inferred from source analysis only (default)
 *   runtime-pass  validated against a real app run with no app-path calls into disabled services
 *   runtime-fail  an app run called a disabled service: potentially incompatible with the task
 */
const fs = require('node:fs');
const path = require('node:path');
const { run, PROFILES_DIR, readJSON, writeJSONAtomic, uniqSorted } = require('./util');
const { tx, event } = require('./db');
const { machMap, labelFor } = require('./machmap');
const { FEATURES } = require('./features');

// Out-of-process system UI that runs on the app's behalf (pickers, share sheet, auth sheets)
const APP_FACING = /^(com\.apple\.Docum|DocumentManager|PhotosPicker|com\.apple\.PhotosUI|PhotosViewService|ContactsUI|ContactViewViewService|EventKitUIService|SafariViewService|AuthenticationServicesUI|ShareSheet|com\.apple\.WebKit)/;
const ORDER = { app: 0, 'app-facing': 1, system: 2 };

/**
 * Executable names of an app bundle and the extensions it ships: PlugIns/*.appex (app extensions) and
 * Extensions/*.appex (ExtensionKit). Each runs as its own process and calls services on the app's behalf.
 */
function bundleExecutables(dir) {
  const exe = d => { const r = run('plutil', ['-extract', 'CFBundleExecutable', 'raw', '-o', '-', path.join(d, 'Info.plist')]); return r.code === 0 ? r.stdout.trim() : ''; };
  const out = [exe(dir)];
  for (const sub of ['PlugIns', 'Extensions']) {
    try { for (const e of fs.readdirSync(path.join(dir, sub))) if (e.endsWith('.appex')) out.push(exe(path.join(dir, sub, e))); } catch {}
  }
  return uniqSorted(out.filter(Boolean));
}

/** Executable names of an installed app and its extensions (from the app container). */
function appProcesses(udid, bundle) {
  const r = run('xcrun', ['simctl', 'get_app_container', udid, bundle, 'app']);
  const dir = r.stdout.trim(); if (r.code !== 0 || !dir) return [];
  return bundleExecutables(dir);
}

// launchd_sim reports the requestor by its kernel command name, which is cut to 15 characters
const COMM_MAX = 15;
/** Is a logged process name one of the app's executables? Handles the truncated requestor name. */
function isAppProcess(proc, appProcs) {
  if (appProcs.has(proc)) return true;
  return proc.length >= COMM_MAX && [...appProcs].some(a => a.length > proc.length && a.startsWith(proc));
}

// compact style: "<date> <time> <type> <process>[<pid>:<tid>] [<subsystem>:<category>] <message>"
const HEADER = /^\d{4}-\d\d-\d\d \S+\s+\S+\s+(.+?)\[\d+(?::[0-9a-fx]+)?\]\s+(?:\[[^\]]*\]\s+)?(.*)$/i;
/** Split a log line into the emitting process and the message text (headers never count as evidence). */
function parseLine(line) {
  const m = HEADER.exec(line);
  if (m) return { proc: m[1].trim(), msg: m[2] };
  return /^\d{4}-\d\d-\d\d /.test(line) ? null : { proc: '?', msg: line };      // continuation line of a multi-line message
}

/**
 * One log line -> {label, service, process, origin} when it records a failed call into a disabled service.
 * Primary signal: launchd_sim "failed lookup: name = <mach service>, requestor = <proc>[pid]".
 * Secondary: the service named in an XPC error, else any com.apple.* token, resolved Mach service -> launchd label.
 */
function classifyLine(line, mmap, disabled, appProcs) {
  const p = parseLine(line); if (!p) return null;
  // only the message is evidence: the process column and the [subsystem:category] tag name the logger, not the callee
  const requestor = (/requestor = ([^\[]+)\[/.exec(p.msg) || [])[1];
  const proc = (requestor || p.proc).trim();
  const named = /(?:name = |service named "?)(com\.apple\.[A-Za-z0-9_.-]+)/.exec(p.msg);
  const tokens = named ? [named[1]] : [...p.msg.matchAll(/com\.apple\.[A-Za-z0-9_.-]+/g)].map(m => m[0]);
  for (const svc of tokens) {
    const label = labelFor(svc.replace(/\.$/, ''), mmap, disabled);
    if (!label || !disabled.has(label)) continue;
    const origin = isAppProcess(proc, appProcs) ? 'app' : APP_FACING.test(proc) ? 'app-facing' : 'system';
    return { label, service: svc, process: proc, origin };
  }
  return null;
}

/** Smallest feature(s) that re-enable a label: exact label keeps first, else the category keep with the fewest labels. */
function featuresFor(label, idx) {
  const exact = Object.entries(FEATURES).filter(([, f]) => (f.keep.labels || []).includes(label)).map(([id]) => id);
  if (exact.length) return exact;
  const cands = Object.entries(FEATURES)
    .map(([id, f]) => [id, new Set([...(f.keep.labels || []), ...(f.keep.categories || []).flatMap(c => idx.byId.get(c)?.labels || [])])])
    .filter(([, s]) => s.has(label));
  if (!cands.length) return [];
  const min = Math.min(...cands.map(([, s]) => s.size));
  return cands.filter(([, s]) => s.size === min).map(([id]) => id);
}

const logTime = s => String(s).replace('T', ' ').replace(/\.\d+Z?$|Z$/, '');
const localTime = ms => { const d = new Date(ms), p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`; };

/** Scan the log. Pure apart from the log query; nothing is persisted. */
function scan({ udid, since, disabled, appProcs, idx, runtime }) {
  const start = typeof since === 'number' ? localTime(since) : logTime(since);
  const r = run('xcrun', ['simctl', 'spawn', udid, 'log', 'show', '--start', start, '--style', 'compact',
    '--predicate', 'eventMessage CONTAINS[c] "com.apple." AND (eventMessage CONTAINS[c] "invalid" OR eventMessage CONTAINS[c] "interrupted" OR eventMessage CONTAINS[c] "failed" OR eventMessage CONTAINS[c] "not found" OR eventMessage CONTAINS[c] "unavailable")'], { timeout: 300000 });
  if (r.code !== 0) throw Object.assign(new Error(`log show failed: ${r.stderr.slice(-300)}`), { code: 'log' });
  // did the app actually run in this window? (distinguishes "validated" from "nothing happened")
  let activity = 0;
  if (appProcs.size) {
    const pred = [...appProcs].map(p => `process == "${p.replace(/"/g, '')}"`).join(' OR ');
    const a = run('xcrun', ['simctl', 'spawn', udid, 'log', 'show', '--start', start, '--style', 'compact', '--predicate', pred], { timeout: 300000 });
    activity = a.stdout.split('\n').filter(l => /^\d{4}-/.test(l)).length;
  }
  const mmap = machMap(runtime);
  const hits = new Map();
  for (const line of r.stdout.split('\n')) {
    const h = classifyLine(line, mmap, disabled, appProcs); if (!h) continue;
    const k = `${h.label}|${h.process}`; const prev = hits.get(k);
    if (prev) prev.count++; else hits.set(k, { ...h, count: 1, sample: line.slice(0, 240) });
  }
  const all = [...hits.values()].sort((x, y) => ORDER[x.origin] - ORDER[y.origin] || y.count - x.count);
  const app = all.filter(h => h.origin === 'app'), facing = all.filter(h => h.origin === 'app-facing');
  const status = app.length ? 'fail' : activity > 0 ? 'pass' : 'inconclusive';
  return {
    udid, since: start, scannedLines: r.stdout.split('\n').length, appProcesses: [...appProcs], appActivityLines: activity, status,
    appImpacting: [...app, ...facing], systemNoise: all.filter(h => h.origin === 'system').map(({ sample, ...h }) => h),
    suggestFeatures: uniqSorted(app.flatMap(h => featuresFor(h.label, idx))),
    advisoryFeatures: uniqSorted(facing.flatMap(h => featuresFor(h.label, idx))),
  };
}

// ---------- persistence ----------

function learnedFile(projectId) { return path.join(PROFILES_DIR, 'learned', `${projectId}.json`); }
function loadLearned(projectId) { return projectId ? readJSON(learnedFile(projectId), {}) : {}; }

/**
 * Remember features an app run proved necessary: for the failing task, and for the project (=> `full`).
 * The read-modify-write runs inside a write transaction on the state database, which serializes concurrent
 * learners across processes (no lost updates). An unreadable learned file is never overwritten.
 */
function learn(projectId, task, features, evidence, { db } = {}) {
  if (!projectId || !features.length) return null;
  const f = learnedFile(projectId);
  const write = () => {
    let o = {};
    if (fs.existsSync(f)) {
      try { o = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { throw new Error(`learned file ${f} is unreadable (${e.message}); not overwriting it`); }
    }
    o.add = uniqSorted([...(o.add || []), ...features]);
    const t = ((o.tasks ||= {})[task] ||= {});
    t.add = uniqSorted([...(t.add || []), ...features]);
    t.evidence = [...(t.evidence || []), ...evidence].slice(-50);
    o.updatedAt = new Date().toISOString();
    writeJSONAtomic(f, o);
  };
  if (db) tx(db, write); else write();
  return { file: f, task, features };
}

function clearLearned(projectId) { try { fs.unlinkSync(learnedFile(projectId)); return true; } catch { return false; } }

/**
 * Persist a scan result for (project, task, fingerprint). Inconclusive runs record findings but no status.
 * Only features the app itself needed (origin 'app', status fail) are learned. Features of app-facing system UI
 * (pickers, share sheets) are advisory: they are tried for one retry and learned only if that retry passes
 * (see run.js), so unrelated failures never widen a project's profile permanently.
 */
function record(db, result, { projectId, task, fingerprint, bundle, learnFeatures = true }) {
  const pid = projectId || '-', now = Date.now();
  let learned = null;
  tx(db, () => {
    const ins = db.prepare(`INSERT INTO profile_findings(ts,project_id,task,fingerprint,udid,label,service,origin,process,count,features) VALUES(?,?,?,?,?,?,?,?,?,?,?)`);
    // ?? null: node:sqlite before Node 26 refuses to bind undefined
    for (const h of result.appImpacting) ins.run(now, pid, task ?? null, fingerprint ?? null, result.udid ?? null, h.label, h.service ?? null, h.origin, h.process ?? null, h.count ?? null, JSON.stringify(h.features || []));
    if (result.status !== 'inconclusive') {
      const st = result.status === 'pass' ? 'runtime-pass' : 'runtime-fail';
      db.prepare(`INSERT INTO profile_status(project_id,task,fingerprint,status,runs,last_run_at,bundle,detail) VALUES(?,?,?,?,1,?,?,?)
        ON CONFLICT(project_id,task,fingerprint) DO UPDATE SET status=CASE WHEN profile_status.status='runtime-fail' THEN 'runtime-fail' ELSE excluded.status END,
        runs=profile_status.runs+1, last_run_at=excluded.last_run_at, bundle=excluded.bundle, detail=excluded.detail`)
        .run(pid, task ?? '-', fingerprint ?? '-', st, now, bundle || null, JSON.stringify({ suggest: result.suggestFeatures, advisory: result.advisoryFeatures, appActivityLines: result.appActivityLines }));
    }
    event(db, result.udid, 'validate', { project: pid, task, fingerprint, status: result.status, suggest: result.suggestFeatures });
  });
  const feats = result.status === 'fail' ? result.suggestFeatures : [];
  if (learnFeatures && feats.length) learned = learn(projectId, task, feats, evidenceOf(result, 'app', now), { db });
  return { learned };
}

const evidenceOf = (result, origin, now = Date.now()) => result.appImpacting.filter(h => h.origin === origin)
  .map(h => ({ label: h.label, service: h.service, origin: h.origin, ts: new Date(now).toISOString() }));

function profileStatus(db, projectId, task, fingerprint) {
  const r = db.prepare('SELECT * FROM profile_status WHERE project_id=? AND task=? AND fingerprint=?').get(projectId || '-', task || '-', fingerprint);
  if (!r) return { status: 'static', runs: 0 };
  return { status: r.status, runs: r.runs, lastRunAt: new Date(r.last_run_at).toISOString(), bundle: r.bundle };
}

module.exports = { APP_FACING, appProcesses, bundleExecutables, isAppProcess, parseLine, evidenceOf, classifyLine, featuresFor, scan, record, learn, loadLearned, clearLearned, learnedFile, profileStatus, localTime };
