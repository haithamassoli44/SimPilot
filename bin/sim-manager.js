#!/usr/bin/env node
'use strict';
const path = require('node:path');
const { run } = require('../lib/util');
const dbm = require('../lib/db');
const host = require('../lib/host');
const simslim = require('../lib/simslim');
const profiles = require('../lib/profiles');
const slots = require('../lib/slots');
const { FEATURES } = require('../lib/features');
const { analyze } = require('../lib/analyze');
const { machMap, labelFor } = require('../lib/machmap');

const USAGE = `sim-manager — shared iOS simulator pool (profiles module)

  sim-manager compat [--udid <booted pool udid>] [--json]     check installed simslim against what we use
  sim-manager profile features                                list detectable features and their simslim keeps
  sim-manager profile analyze  <project> [--json]             detect required services (evidence per feature)
  sim-manager profile generate <project>... [--json]          analyse + persist one profile per task
  sim-manager profile resolve  --project <dir> --task <t> [--features a,b] [--json]
  sim-manager profile list | show <project>
  sim-manager profile override <project> [--task t] [--add f,..] [--remove f,..] [--profile conservative|minimal|stock|<file>] [--certain|--uncertain] [--clear]
  sim-manager profile bench --spec <builtin:minimal|<project>:<task>> ... [--window 60] [--json]
  sim-manager profile validate --udid <u> --since <time> --bundle <id> [--project <dir> --task <t> | --profile <file>]   app-workload check: calls into disabled services

  sim-manager slot status [--json]
  sim-manager slot prepare --project <dir> --task <t> [--features a,b] [--udid u] [--owner name] [--json]
  sim-manager slot release --udid <u> --token <t> [--shutdown] [--force]

Tasks: ${Object.keys(profiles.TASKS).join(', ')}.  Exit codes: 0 ok, 2 usage, 3 not owner, 4 config, 5 verify/doctor failed, 75 paused/busy (retry later).`;

function parse(argv) {
  const a = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    if (x.startsWith('--')) { const k = x.slice(2); const n = argv[i + 1]; if (n === undefined || n.startsWith('--')) a[k] = true; else { (a[k] = a[k] === undefined ? n : [].concat(a[k], n)); i++; } }
    else a._.push(x);
  }
  return a;
}
const list = v => (v === undefined || v === true ? [] : [].concat(v).flatMap(s => String(s).split(',')).map(s => s.trim()).filter(Boolean));
const out = (a, obj, human) => { if (a.json || !human) console.log(JSON.stringify(obj, null, 2)); else human(obj); };
const gb = b => (b / 1024 ** 3).toFixed(2) + ' GB';
const log = m => process.stderr.write(`[sim-manager] ${m}\n`);

async function bench(a) {
  const cfg = slots.loadConfig(); const db = dbm.open();
  const windowSec = +(a.window || 60);
  const results = [];
  for (const spec of list(a.spec)) {
    const req = profiles.resolveSpec(spec);
    log(`bench ${spec} -> ${req.name} fp=${req.fingerprint} disabled=${req.disabled.length}`);
    let r;
    for (let waited = 0; ; waited += 30) {
      try { r = slots.reserve(db, cfg, req, { owner: 'bench', udid: a.udid }); break; } catch (e) {
        // memory/capacity gate or busy slot: wait (up to 15 min) instead of aborting the whole bench
        if (!['gate', 'no-slot', 'busy'].includes(e.code) || waited >= 900) throw e;
        log(`  waiting: ${e.message}`); await new Promise(x => setTimeout(x, 30000));
      }
    }
    let res;
    try {
      // bench measures cold boots for comparability: start from shutdown
      if (r.booted) { slots.shutdown(r.udid); }
      res = await slots.prepare(db, cfg, r.udid, r.token, req, { log });
      const fps = []; let procs = 0, pmax = 0, amin = 100; const cpu0 = host.ps(); const t0 = Date.now();
      for (let t = 0; t < windowSec; t += 10) {
        const m = simslim.measure(r.udid); fps.push(m.bytes); procs = m.processes;
        const p = host.pressure(); pmax = Math.max(pmax, p.level); amin = Math.min(amin, p.availPct);
        await new Promise(x => setTimeout(x, 10000));
      }
      const cpu1 = host.ps(); const tree = host.simTree(cpu1, r.udid); let d = 0;
      for (const pid of tree) d += Math.max(0, (cpu1.get(pid)?.cpu || 0) - (cpu0.get(pid)?.cpu ?? 0));
      const idleCpu = d / ((Date.now() - t0) / 1000);
      fps.sort((x, y) => x - y);
      const row = { spec, profile: req.name, fingerprint: req.fingerprint, udid: r.udid, disabled: req.disabled.length,
        footprintBytes: fps[Math.floor(fps.length / 2)], min: fps[0], max: fps[fps.length - 1], processes: procs,
        bootReadyMs: res.timings.readyMs, settleMs: res.timings.settleMs, switchMs: res.timings.switchMs || 0, idleCpu, pressureMax: pmax, availPctMin: amin };
      db.prepare(`INSERT INTO profile_bench(ts,fingerprint,profile_name,udid,disabled_count,footprint_bytes,footprint_min,footprint_max,processes,boot_ready_ms,settle_ms,idle_cpu,pressure_max,avail_pct_min,detail)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(Date.now(), row.fingerprint, row.profile, row.udid, row.disabled, row.footprintBytes, row.min, row.max, row.processes,
        row.bootReadyMs ?? null, row.settleMs ?? null, row.idleCpu, row.pressureMax, row.availPctMin, JSON.stringify({ spec, switchMs: row.switchMs }));
      results.push(row);
      log(`  footprint ${gb(row.footprintBytes)} (${row.processes} procs), ready ${(row.bootReadyMs / 1000).toFixed(1)}s, settle ${(row.settleMs / 1000).toFixed(0)}s`);
    } finally {
      slots.release(db, r.udid, r.token, { shutdown: true });
      await new Promise(x => setTimeout(x, 15000)); // cooldown between runs
    }
  }
  out(a, results, rs => { for (const r of rs) console.log(`${r.spec.padEnd(40)} ${r.fingerprint} disabled=${String(r.disabled).padStart(3)} footprint=${gb(r.footprintBytes)} procs=${r.processes} ready=${(r.bootReadyMs / 1000).toFixed(1)}s settle=${(r.settleMs / 1000).toFixed(0)}s idleCpu=${r.idleCpu.toFixed(2)}`); });
}

/** Executable names of an installed app and its extensions (from the app container). */
function appProcesses(udid, bundle) {
  const r = run('xcrun', ['simctl', 'get_app_container', udid, bundle, 'app']);
  const dir = r.stdout.trim(); if (r.code !== 0 || !dir) return [];
  const fs = require('node:fs');
  const exe = d => { const x = run('defaults', ['read', path.join(d, 'Info'), 'CFBundleExecutable']); return x.stdout.trim(); };
  const out = [exe(dir)];
  try { for (const e of fs.readdirSync(path.join(dir, 'PlugIns'))) out.push(exe(path.join(dir, 'PlugIns', e))); } catch {}
  return out.filter(Boolean);
}

// Out-of-process system UI that runs on the app's behalf (pickers, share sheet, auth sheets)
const APP_FACING = /^(com\.apple\.Docum|DocumentManager|PhotosPicker|com\.apple\.PhotosUI|PhotosViewService|ContactsUI|ContactViewViewService|EventKitUIService|SafariViewService|AuthenticationServicesUI|ShareSheet|com\.apple\.WebKit)/;

/**
 * One log line -> {label, service, process, origin} when it records a failed call into a disabled service.
 * Primary signal: launchd_sim "failed lookup: name = <mach service>, requestor = <proc>[pid]".
 * Secondary: any com.apple.* token on a failure line, resolved Mach service -> launchd label.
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

/** Scan the simulator's unified log for failed connections to services the profile disabled. */
function validate(a) {
  const udid = a.udid; if (!udid || !a.since) throw Object.assign(new Error('--udid and --since required'), { exit: 2 });
  const idx = simslim.catalogIndex(simslim.catalog());
  const disabled = new Set(a.project ? profiles.resolve({ project: a.project, task: a.task || 'full' }).disabled
    : simslim.effectiveDisabled(require(path.resolve(a.profile)), idx));
  const appProcs = new Set([...list(a['app-process']), ...(a.bundle ? appProcesses(udid, a.bundle) : [])]);
  const r = run('xcrun', ['simctl', 'spawn', udid, 'log', 'show', '--start', a.since.replace('T', ' ').replace(/\.\d+Z?$|Z$/, ''), '--style', 'compact',
    '--predicate', 'eventMessage CONTAINS[c] "com.apple." AND (eventMessage CONTAINS[c] "invalid" OR eventMessage CONTAINS[c] "interrupted" OR eventMessage CONTAINS[c] "failed" OR eventMessage CONTAINS[c] "not found" OR eventMessage CONTAINS[c] "unavailable")'], { timeout: 300000 });
  const mmap = machMap(a.runtime ? `com.apple.CoreSimulator.SimRuntime.${a.runtime}` : undefined);
  const hits = new Map();
  for (const line of r.stdout.split('\n')) {
    const h = classifyLine(line, mmap, disabled, appProcs); if (!h) continue;
    const k = `${h.label}|${h.process}`; const prev = hits.get(k);
    if (prev) prev.count++; else hits.set(k, { ...h, count: 1, sample: line.slice(0, 240) });
  }
  const all = [...hits.values()].sort((x, y) => ({ app: 0, 'app-facing': 1, system: 2 }[x.origin] - { app: 0, 'app-facing': 1, system: 2 }[y.origin]) || y.count - x.count);
  const relevant = all.filter(h => h.origin !== 'system');
  // Smallest feature(s) that re-enable a label: exact label keeps first, else the category keep with the fewest labels
  const keptBy = ([, f]) => new Set([...(f.keep.labels || []), ...(f.keep.categories || []).flatMap(c => idx.byId.get(c)?.labels || [])]);
  const featureFor = l => {
    const exact = Object.entries(FEATURES).filter(([, f]) => (f.keep.labels || []).includes(l)).map(([id]) => id);
    if (exact.length) return exact;
    const cands = Object.entries(FEATURES).map(e => [e[0], keptBy(e)]).filter(([, s]) => s.has(l));
    const min = Math.min(...cands.map(([, s]) => s.size));
    return cands.filter(([, s]) => s.size === min).map(([id]) => id);
  };
  const res = { udid, since: a.since, scannedLines: r.stdout.split('\n').length, appProcesses: [...appProcs],
    appImpacting: relevant, systemNoise: all.filter(h => h.origin === 'system').map(({ sample, ...h }) => h),
    suggestFeatures: [...new Set(relevant.flatMap(h => featureFor(h.label)))], ok: !relevant.some(h => h.origin === 'app') };
  if (!appProcs.size) log('warning: no app processes known (check --bundle); app-origin calls cannot be attributed');
  if (!res.ok) process.exitCode = 5;
  out(a, res, x => {
    console.log(`scanned ${x.scannedLines} log lines since ${x.since}; app processes: ${x.appProcesses.join(', ') || '(none given: use --bundle)'}`);
    console.log(x.appImpacting.length ? 'calls into disabled services on the app path:' : 'no calls into disabled services from the app or its system pickers');
    for (const h of x.appImpacting) console.log(`  [${h.origin}] ${String(h.count).padStart(4)}× ${h.label.padEnd(36)} (${h.service}) from ${h.process}\n        ${h.sample}`);
    console.log(`background system lookups of disabled services (informational): ${x.systemNoise.length} distinct, ${x.systemNoise.reduce((s, h) => s + h.count, 0)} total`);
    if (x.suggestFeatures.length) console.log(`features that would enable the app-path services: ${x.suggestFeatures.join(', ')}`);
  });
}

async function main() {
  const a = parse(process.argv.slice(2));
  const [cmd, sub, ...rest] = a._;
  if (!cmd || a.help || cmd === 'help') { console.log(USAGE); return; }
  if (cmd === 'compat') {
    const r = simslim.compat({ bootedUdid: a.udid });
    return out(a, r, x => { console.log(`simslim ${x.version} — ${x.supported ? 'tested series' : 'UNTESTED version'}`); for (const c of x.checks) console.log(`  ${c.ok ? 'ok  ' : 'FAIL'} ${c.cmd}${c.note ? ` (${c.note})` : ''}`); if (!x.checks.every(c => c.ok)) process.exitCode = 4; });
  }
  if (cmd === 'profile') {
    switch (sub) {
      case 'features': return out(a, FEATURES, F => { for (const [id, f] of Object.entries(F)) console.log(`${id.padEnd(20)} ${f.desc}\n${' '.repeat(21)}keep: ${[...(f.keep.categories || []).map(c => 'category:' + c), ...(f.keep.labels || [])].join(', ') || '(core services only)'}  tasks: ${f.groups.join(',') || '-'}`); });
      case 'analyze': return out(a, analyze(rest[0] || '.'), x => {
        console.log(`${x.projectId} [${x.types.join('+')}] iOS app: ${x.iosApp}; scanned ${x.stats.scanned} files (${x.stats.testFiles} test)`);
        for (const [f, e] of Object.entries(x.features)) console.log(`  ${f.padEnd(20)} ${e.conf.padEnd(6)} ${e.evidence.map(v => `${v.kind}:${v.file}«${v.match}»`).slice(0, 2).join('  ')}`);
        if (x.uncertain) console.log(`  UNCERTAIN -> conservative fallback for non-minimal tasks: ${x.uncertainReasons.join('; ')}`);
      });
      case 'generate': {
        const res = (rest.length ? rest : ['.']).map(p => profiles.generate(p).manifest);
        return out(a, res, ms => { for (const m of ms) { console.log(`${m.projectId}${m.uncertain ? ' (uncertain: conservative fallback)' : ''}`); for (const [t, e] of Object.entries(m.tasks)) console.log(`  ${t.padEnd(13)} ${e.fingerprint} disabled=${String(e.disabledCount).padStart(3)}${e.fallback ? ' FALLBACK' : ''}  features: ${e.features.join(',') || '-'}`); } });
      }
      case 'resolve': return out(a, profiles.resolve({ project: a.project, task: a.task || 'full', features: list(a.features) }), r => console.log(`${r.name}\n  file ${r.file}\n  fingerprint ${r.fingerprint}, disabled ${r.disabled.length}${r.fallback ? ', conservative fallback' : ''}\n  doctor ${r.doctor.join(',') || '-'}${r.reason ? `\n  ${r.reason}` : ''}`));
      case 'list': return out(a, profiles.listProjects(), ms => { for (const m of ms) console.log(`${m.projectId.padEnd(30)} ${m.root}${m.uncertain ? '  (uncertain)' : ''}`); });
      case 'show': { const m = profiles.listProjects().find(x => x.projectId === rest[0] || x.root === path.resolve(rest[0] || '.')); if (!m) throw Object.assign(new Error('unknown project (run `profile generate` first)'), { exit: 2 }); return out(a, m, null); }
      case 'override': {
        const r = profiles.setOverride(rest[0] || '.', { task: a.task, add: list(a.add), remove: list(a.remove), profile: a.profile === true ? '' : a.profile,
          certain: a.certain ? true : a.uncertain ? false : undefined, clear: !!a.clear });
        profiles.generate(rest[0] || '.');
        return out(a, r, x => console.log(`overrides saved: ${x.file}\n${JSON.stringify(x.overrides, null, 2)}`));
      }
      case 'bench': return bench(a);
      case 'validate': return validate(a);
    }
  }
  if (cmd === 'slot') {
    const cfg = slots.loadConfig(); const db = dbm.open();
    switch (sub) {
      case 'status': return out(a, slots.status(db, cfg), s => {
        console.log(`booted ${s.booted}/${s.config.max} | pressure level ${s.pressure.level}, available ${s.pressure.availPct}%, swap ${s.pressure.swapUsedMB} MB | boot lock: ${s.bootLock ? s.bootLock.owner : 'free'}`);
        for (const x of s.slots) console.log(`  ${x.name.padEnd(10)} ${x.udid}  ${x.state.padEnd(11)} ${x.device.padEnd(8)} ${(x.profile || 'unknown').padEnd(36)} ${x.fingerprint || '-'}${x.verified ? ' verified' : ''}${x.hostRefs ? ` refs=${x.hostRefs}` : ''}${x.owner ? ` owner=${x.owner}${x.ownerAlive === false ? '(dead)' : ''}` : ''}${x.note ? ` note=${x.note}` : ''}`);
        for (const e of s.external) console.log(`  external   ${e.udid}  ${e.name} [${e.set}] (counted, never touched)`);
      });
      case 'prepare': {
        const req = a.project ? profiles.resolve({ project: a.project, task: a.task || 'full', features: list(a.features) }) : profiles.resolve({ task: a.task || 'conservative', features: list(a.features) });
        const r = slots.reserve(db, cfg, req, { owner: a.owner || 'cli', udid: a.udid });
        log(`reserved ${r.name} ${r.udid} plan=${r.plan}`);
        try {
          const p = await slots.prepare(db, cfg, r.udid, r.token, req, { log });
          return out(a, { ...p, token: r.token, plan: r.plan, profileFile: req.file, fallback: req.fallback }, x => console.log(`READY ${x.name} ${x.udid}\n  token ${x.token}\n  profile ${x.profile} (${x.fingerprint})${x.exact ? '' : ' [compatible superset]'}${x.switched ? ', switched' : ''}\n  doctor ok: ${x.doctor.join(',') || '-'}`));
        } catch (e) {
          try { const row = db.prepare('SELECT state FROM slots WHERE udid=?').get(r.udid); if (row.state === 'reserved') slots.release(db, r.udid, r.token); } catch {}
          throw e;
        }
      }
      case 'release': return out(a, slots.release(db, a.udid, a.token, { shutdown: !!a.shutdown, force: !!a.force }), x => console.log(`released ${x.udid}${x.shutdown ? ' (shut down)' : ''}`));
    }
  }
  throw Object.assign(new Error(`unknown command: ${a._.join(' ')}\n\n${USAGE}`), { exit: 2 });
}

const EXIT = { 'not-owner': 3, 'no-slot': 75, gate: 75, busy: 75, 'boot-lock': 75, race: 75, verify: 5, doctor: 5, boot: 5, shutdown: 5, 'owner-alive': 3 };
if (require.main === module) main().catch(e => { process.stderr.write(`sim-manager: ${e.message}\n`); if (e.detail && process.env.SIM_MANAGER_DEBUG) process.stderr.write(JSON.stringify(e.detail, null, 2) + '\n'); process.exitCode = e.exit || EXIT[e.code] || 1; });

module.exports = { classifyLine, APP_FACING };
