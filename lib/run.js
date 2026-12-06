'use strict';
/**
 * `simpilot run -- <command>`: acquire -> run the command with the UDID -> (validate) -> release.
 * The lease is tied to this process (strict pid) and heart-beaten while the command runs.
 * `{udid}` in arguments is replaced; SIMPILOT_UDID / SIMPILOT_DESTINATION / SIMPILOT_TOKEN are exported.
 *
 * Profile fallback (opt-in, --retry-on-profile-failure): only after the command has finished, failed, AND the
 * validator found app calls into disabled services, the run is repeated once (bounded by validation.maxProfileRetries)
 * on a wider profile: learned features first, the project's full profile if nothing new was learned.
 * A running command is never interrupted and its environment is never changed underneath it.
 */
const { spawn } = require('node:child_process');
const lease = require('./lease');
const validation = require('./validation');
const simslim = require('./simslim');

async function runOnce(db, cfg, req, opts, cmd, log) {
  const acq = await lease.acquire(db, cfg, req, { ...opts, strict: true, ownerPid: process.pid, log });
  log(`leased ${acq.name} ${acq.udid} (${acq.profile}, fp ${acq.fingerprint}) for: ${cmd.join(' ')}`);
  const env = { ...process.env, SIMPILOT_UDID: acq.udid, SIMPILOT_TOKEN: acq.token, SIMPILOT_DEVICE_NAME: acq.name,
    SIMPILOT_DESTINATION: `platform=iOS Simulator,id=${acq.udid}` };
  const args = cmd.map(a => a.replaceAll('{udid}', acq.udid));
  const started = Date.now() - 1000;
  const hb = setInterval(() => { try { lease.heartbeat(db, acq.token); } catch (e) { log(`warning: ${e.message}`); } }, Math.max(5000, cfg.lease.heartbeatSec * 500));
  let child; const fwd = sig => () => { if (child && child.exitCode === null) child.kill(sig); };
  const handlers = ['SIGINT', 'SIGTERM', 'SIGHUP'].map(s => [s, fwd(s)]);
  for (const [s, h] of handlers) process.on(s, h);
  let code;
  try {
    code = await new Promise(resolve => {
      child = spawn(args[0], args.slice(1), { stdio: 'inherit', env });
      child.on('error', e => { log(`cannot start ${args[0]}: ${e.message}`); resolve(127); });
      child.on('close', (c, sig) => resolve(c ?? (sig ? 128 + (require('node:os').constants.signals[sig] || 1) : 1)));
    });
  } finally {
    clearInterval(hb);
    for (const [s, h] of handlers) process.off(s, h);
  }
  let v = null;
  if (opts.validate) {
    try {
      const idx = simslim.catalogIndex(simslim.catalog());
      const appProcs = new Set([...(opts.appProcesses || []), ...(opts.bundle ? validation.appProcesses(acq.udid, opts.bundle) : [])]);
      v = validation.scan({ udid: acq.udid, since: started, disabled: new Set(req.disabled), appProcs, idx });
      const rec = validation.record(db, v, { projectId: req.projectId, task: req.task, fingerprint: req.fingerprint, bundle: opts.bundle, learnAdvisory: code !== 0 });
      v.learned = rec.learned;
      log(`validation: ${v.status}${v.suggestFeatures.length ? ` (app needs: ${v.suggestFeatures.join(', ')})` : ''}`);
    } catch (e) { log(`validation skipped: ${e.message}`); }
  }
  const rel = lease.release(db, cfg, acq.token, { shutdown: !!opts.shutdown });
  if (rel.note) log(rel.note);
  return { code, lease: { udid: acq.udid, name: acq.name, profile: acq.profile, fingerprint: acq.fingerprint, plan: acq.plan, timings: acq.timings }, validation: v };
}

/**
 * resolveReq({ expand }) -> profile request. Returns { code, attempts }.
 */
async function runCommand(db, cfg, resolveReq, opts, cmd, log = () => {}) {
  const attempts = [];
  let req = resolveReq({ expand: false });
  const maxRetries = opts.retryOnProfileFailure ? cfg.validation.maxProfileRetries : 0;
  for (let i = 0; ; i++) {
    const r = await runOnce(db, cfg, req, opts, cmd, log);
    attempts.push({ profile: req.name, fingerprint: req.fingerprint, ...r });
    // the profile is implicated when the app called a disabled service, or the failed run's system UI did (and something was learned)
    const profileFailed = r.validation?.status === 'fail' || (r.code !== 0 && !!r.validation?.learned);
    if (r.code === 0 || !profileFailed || i >= maxRetries) return { code: r.code, attempts };
    // learned features are now part of the project's overrides: re-resolving picks them up
    let next = resolveReq({ expand: false });
    if (next.fingerprint === req.fingerprint) next = resolveReq({ expand: true });
    if (next.fingerprint === req.fingerprint) return { code: r.code, attempts };
    log(`command failed and the app called disabled services; retrying (${i + 1}/${maxRetries}) with a wider profile: ${next.name} (fp ${next.fingerprint})`);
    req = next;
  }
}

module.exports = { runCommand };
