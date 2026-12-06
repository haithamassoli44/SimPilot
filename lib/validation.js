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

/** Executable names of an installed app and its extensions (from the app container). */
function appProcesses(udid, bundle) {
  const r = run('xcrun', ['simctl', 'get_app_container', udid, bundle, 'app']);
  const dir = r.stdout.trim(); if (r.code !== 0 || !dir) return [];
  const exe = d => run('defaults', ['read', path.join(d, 'Info'), 'CFBundleExecutable']).stdout.trim();
  const out = [exe(dir)];
  try { for (const e of fs.readdirSync(path.join(dir, 'PlugIns'))) out.push(exe(path.join(dir, 'PlugIns', e))); } catch {}
  return out.filter(Boolean);
}

/**
 * One log line -> {label, service, process, origin} when it records a failed call into a disabled service.
 * Primary signal: launchd_sim "failed lookup: name = <mach service>, requestor = <proc>[pid]".
 * Secondary: the service named in an XPC error, else any com.apple.* token, resolved Mach service -> launchd label.
 */
function classifyLine(line, mmap, disabled, appProcs) {
  const lineProc = (/^\S+\s+\S+\s+\S+\s+([^\[\s]+)\[/.exec(line) || [])[1] || '?';
  const requestor = (/requestor = ([^\[]+)\[/.exec(line) || [])[1];
  const proc = (requestor || lineProc).trim();
  const named = /(?:name = |service named "?)(com\.apple\.[A-Za-z0-9_.-]+)/.exec(line);
  const tokens = named ? [named[1]] : [...line.matchAll(/com\.apple\.[A-Za-z0-9_.-]+/g)].map(m => m[0]);
  for (const svc of tokens) {
    const label = labelFor(svc.replace(/\.$/, ''), mmap, disabled);
    if (!label || !disabled.has(label)) continue;
    const origin = appProcs.has(proc) ? 'app' : APP_FACING.test(proc) ? 'app-facing' : 'system';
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

/** Remember features an app run proved necessary: for the failing task, and for the project (=> `full`). */
function learn(projectId, task, features, evidence) {
  if (!projectId || !features.length) return null;
  const f = learnedFile(projectId); const o = readJSON(f, {});
  o.add = uniqSorted([...(o.add || []), ...features]);
  const t = ((o.tasks ||= {})[task] ||= {});
  t.add = uniqSorted([...(t.add || []), ...features]);
  t.evidence = [...(t.evidence || []), ...evidence].slice(-50);
  o.updatedAt = new Date().toISOString();
  writeJSONAtomic(f, o);
  return { file: f, task, features };
}

function clearLearned(projectId) { try { fs.unlinkSync(learnedFile(projectId)); return true; } catch { return false; } }

/**
 * Persist a scan result for (project, task, fingerprint). Inconclusive runs record findings but no status.
 * learnAdvisory: also learn features for app-facing system UI (used when the workload itself failed).
 */
function record(db, result, { projectId, task, fingerprint, bundle, learnFeatures = true, learnAdvisory = false }) {
  const pid = projectId || '-', now = Date.now();
  let learned = null;
  tx(db, () => {
    const ins = db.prepare(`INSERT INTO profile_findings(ts,project_id,task,fingerprint,udid,label,service,origin,process,count,features) VALUES(?,?,?,?,?,?,?,?,?,?,?)`);
    for (const h of result.appImpacting) ins.run(now, pid, task, fingerprint, result.udid, h.label, h.service, h.origin, h.process, h.count, JSON.stringify(h.features || []));
    if (result.status !== 'inconclusive') {
      const st = result.status === 'pass' ? 'runtime-pass' : 'runtime-fail';
      db.prepare(`INSERT INTO profile_status(project_id,task,fingerprint,status,runs,last_run_at,bundle,detail) VALUES(?,?,?,?,1,?,?,?)
        ON CONFLICT(project_id,task,fingerprint) DO UPDATE SET status=CASE WHEN profile_status.status='runtime-fail' THEN 'runtime-fail' ELSE excluded.status END,
        runs=profile_status.runs+1, last_run_at=excluded.last_run_at, bundle=excluded.bundle, detail=excluded.detail`)
        .run(pid, task, fingerprint, st, now, bundle || null, JSON.stringify({ suggest: result.suggestFeatures, advisory: result.advisoryFeatures, appActivityLines: result.appActivityLines }));
    }
    event(db, result.udid, 'validate', { project: pid, task, fingerprint, status: result.status, suggest: result.suggestFeatures });
  });
  const feats = uniqSorted([...(result.status === 'fail' ? result.suggestFeatures : []), ...(learnAdvisory ? result.advisoryFeatures : [])]);
  if (learnFeatures && feats.length) {
    const ev = result.appImpacting.filter(h => h.origin === 'app' || learnAdvisory).map(h => ({ label: h.label, service: h.service, origin: h.origin, ts: new Date(now).toISOString() }));
    learned = learn(projectId, task, feats, ev);
  }
  return { learned };
}

function profileStatus(db, projectId, task, fingerprint) {
  const r = db.prepare('SELECT * FROM profile_status WHERE project_id=? AND task=? AND fingerprint=?').get(projectId || '-', task || '-', fingerprint);
  if (!r) return { status: 'static', runs: 0 };
  return { status: r.status, runs: r.runs, lastRunAt: new Date(r.last_run_at).toISOString(), bundle: r.bundle };
}

module.exports = { APP_FACING, appProcesses, classifyLine, featuresFor, scan, record, learn, loadLearned, clearLearned, learnedFile, profileStatus, localTime };
