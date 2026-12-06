'use strict';
/**
 * Resource protection for booting simulators.
 *  - capacity: never more than maxConcurrentSimulators booted (pool + external + Xcode clones)
 *  - thresholds: memory pressure level and available % (relaxed rule for the first simulator, configurable)
 *  - hysteresis: once the gate closes it reopens only after resources stayed OK for `reopenAfterSec`
 *  - hold: after a post-boot failure or a relief shutdown, new boots pause for `holdAfterFailSec`
 * Gate state lives in the `meta` table so every process sees the same gate.
 */
const { getMeta, setMeta, event } = require('./db');

/** Instantaneous check for booting one more simulator. Returns null when OK, else the reason. */
function thresholdCheck(cfg, bootedCount, pr) {
  if (pr.unknown) return `memory pressure unknown (${pr.unknown})`;    // fail closed: no new boots blind
  const r = cfg.resources;
  const first = bootedCount === 0 && r.firstSimulator.enabled;
  const t = first ? r.firstSimulator : r.normal;
  if (pr.level > t.maxPressureLevel) return `memory pressure level ${pr.level} (max ${t.maxPressureLevel}${first ? ' for the first simulator' : ''})`;
  if (pr.availPct < t.minAvailPct) return `available memory ${pr.availPct}% < ${t.minAvailPct}%${first ? ' (first simulator)' : ''}`;
  return null;
}

function capacityCheck(cfg, bootedCount) {
  return bootedCount >= cfg.maxConcurrentSimulators ? `capacity ${bootedCount}/${cfg.maxConcurrentSimulators} booted` : null;
}

/**
 * Evaluate (and persist) the boot gate. Call inside a transaction when the result is acted upon.
 * Returns { open, reason }.
 */
function bootGate(db, cfg, bootedCount, pr, now = Date.now()) {
  const st = getMeta(db, 'gate', { open: true, okSince: null, holdUntil: 0, reason: null });
  const save = () => setMeta(db, 'gate', st);
  if (st.holdUntil && now < st.holdUntil) return { open: false, reason: `hold ${Math.ceil((st.holdUntil - now) / 1000)}s: ${st.holdReason}` };
  const why = thresholdCheck(cfg, bootedCount, pr);
  if (why) {
    if (st.open || st.reason !== why || st.okSince) { st.open = false; st.okSince = null; st.reason = why; save(); }
    return { open: false, reason: why };
  }
  if (!st.open) {
    if (!st.okSince) { st.okSince = now; save(); }
    const need = cfg.resources.reopenAfterSec * 1000;
    if (now - st.okSince < need) return { open: false, reason: `recovering: resources OK for ${Math.round((now - st.okSince) / 1000)}s of ${cfg.resources.reopenAfterSec}s (was: ${st.reason})` };
    st.open = true; st.reason = null; st.okSince = null; save();
    event(db, null, 'gate-open', {});
  }
  return { open: true, reason: null };
}

/** Pause new boots (post-boot failure, relief shutdown). */
function hold(db, cfg, reason, now = Date.now()) {
  const st = getMeta(db, 'gate', { open: true });
  Object.assign(st, { open: false, okSince: null, holdUntil: now + cfg.resources.holdAfterFailSec * 1000, holdReason: reason, reason });
  setMeta(db, 'gate', st);
  event(db, null, 'gate-hold', { reason, sec: cfg.resources.holdAfterFailSec });
}

/**
 * Critical floor (resources.postBoot thresholds): above it nothing is handed out, not even an already-booted
 * simulator, because the workload that follows (install, launch, tests) needs memory the host does not have.
 * Unknown pressure is not treated as critical here: it already blocks new boots, and refusing warm simulators
 * on a measurement failure would stop all work. null = OK.
 */
function criticalCheck(cfg, pr) {
  if (!pr || pr.unknown) return null;
  const t = cfg.resources.postBoot;
  if (pr.level > t.maxPressureLevel) return `memory pressure level ${pr.level} > ${t.maxPressureLevel}`;
  if (pr.availPct < t.minAvailPct) return `available memory ${pr.availPct}% < ${t.minAvailPct}%`;
  return null;
}

/** After boot+settle: may this simulator stay up? null = OK (also when pressure is unreadable: never shut down blind). */
function postBootCheck(cfg, pr) {
  const why = criticalCheck(cfg, pr);
  return why && `post-boot ${why}`;
}

/** Should idle simulators be shut down early to relieve the host? */
function reliefNeeded(cfg, pr) {
  const t = cfg.resources.relief;
  if (!t.enabled || pr.unknown) return null;                           // never shut down on a failed measurement
  if (pr.level > t.maxPressureLevel) return `pressure level ${pr.level}`;
  if (pr.availPct < t.minAvailPct) return `available memory ${pr.availPct}%`;
  return null;
}

module.exports = { thresholdCheck, capacityCheck, criticalCheck, bootGate, hold, postBootCheck, reliefNeeded };
