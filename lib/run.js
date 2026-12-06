'use strict';
/**
 * `simpilot run -- <command>`: acquire -> run the command with the UDID -> (validate) -> release.
 * The lease is tied to this process (strict pid) and heart-beaten while the command runs.
 * `{udid}` in arguments is replaced; SIMPILOT_UDID / SIMPILOT_DESTINATION / SIMPILOT_TOKEN are exported.
 *
 * Profile fallback (opt-in, --retry-on-profile-failure): only after the command has finished and failed, and the
 * validator found calls into disabled services, the run is repeated (bounded by validation.maxProfileRetries)
 * on a wider profile:
 *   - the app itself called disabled services: those features were learned; re-resolving picks them up
 *   - only system UI opened by the app (pickers, share sheet) did: its features are tried ad hoc, and learned
 *     only if that retry then passes (otherwise the failure was unrelated and the project profile stays as it was)
 *   - nothing new to add: the project's full profile (--expand chain)
 * A running command is never interrupted and its environment is never changed underneath it.
 */
const { spawn } = require('node:child_process');
const lease = require('./lease');
const validation = require('./validation');
const simslim = require('./simslim');
const { readJSON } = require('./util');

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
      const disabled = acq.exact ? req.disabled
        : simslim.effectiveDisabled(readJSON(lease.leaseByToken(db, acq.token)?.profile_file), idx);
      v = validation.scan({ udid: acq.udid, since: started, disabled: new Set(disabled), appProcs, idx });
      const rec = validation.record(db, v, { projectId: req.projectId, task: req.task, fingerprint: acq.fingerprint, bundle: opts.bundle });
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
async function runCommand(db, cfg, resolveReq, opts, cmd, log = () => {}, runAttempt = runOnce) {
  const attempts = [];
  let req = resolveReq({ expand: false });
  const maxRetries = opts.retryOnProfileFailure ? cfg.validation.maxProfileRetries : 0;
  let trial = null;          // advisory features being tried on this attempt (not yet learned)
  for (let i = 0; ; i++) {
    const r = await runAttempt(db, cfg, req, opts, cmd, log);
    const attempt = { profile: req.name, fingerprint: req.fingerprint, ...r };
    attempts.push(attempt);
    if (trial && r.code === 0 && r.validation?.status !== 'fail') {
      // the only change was the advisory features, and now the command passes: they are proven, remember them
      try {
        attempt.learnedAdvisory = validation.learn(trial.projectId, trial.task, trial.features, trial.evidence, { db });
        if (attempt.learnedAdvisory) log(`retry passed: learned ${trial.features.join(', ')} for ${trial.task}`);
      } catch (e) { log(`retry passed, but could not save advisory features: ${e.message}`); }
    }
    const appFailed = r.validation?.status === 'fail';
    const advisory = r.code !== 0 && !appFailed ? (r.validation?.advisoryFeatures || []) : [];
    if (r.code === 0 || !(appFailed || advisory.length) || i >= maxRetries) return { code: r.code, attempts };
    // learned features are part of the project's overrides now: re-resolving picks them up; advisory ones are ad hoc
    let next = resolveReq({ expand: false, extraFeatures: advisory });
    trial = advisory.length && next.fingerprint !== req.fingerprint
      ? { features: advisory, evidence: validation.evidenceOf(r.validation, 'app-facing'), projectId: req.projectId, task: req.task } : null;
    if (next.fingerprint === req.fingerprint) { next = resolveReq({ expand: true }); trial = null; }
    if (next.fingerprint === req.fingerprint) return { code: r.code, attempts };
    log(`command failed and ${appFailed ? 'the app' : 'system UI opened by the app'} called disabled services; retrying (${i + 1}/${maxRetries}) with a wider profile: ${next.name} (fp ${next.fingerprint})`);
    req = next;
  }
}

module.exports = { runCommand };
