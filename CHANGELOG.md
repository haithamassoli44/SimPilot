# Changelog

All notable changes to SimPilot. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
versions follow [Semantic Versioning](https://semver.org/) (pre-1.0: minor versions may change behavior).

## [0.2.1] — unreleased

Hardening and release preparation. No new features.

### Fixed

- **Lease recovery vs. heartbeats.** The reconciler could free a lease whose owner sent a heartbeat (or finished
  its hand-over) between planning and applying, and could shut down a simulator that was leased and released in
  that window. Every reconcile action is now a compare-and-set against the state it was planned from.
- **Stale-lock cleanup.** Reclaiming a stale lock deleted by name only and could remove a newer holder of the same
  lock. Only the exact lock judged stale (name, token, expiry) is deleted now.
- **Boot-lock expiry.** The device lock expired after 8 minutes while a profile switch alone may take up to 15.
  It is now refreshed before every blocking device step, its TTL exceeds the longest step, and an operation that
  lost its lock stops before touching the device again. The reconcile lock is refreshed per action.
- **PID reuse.** Liveness checks compared pids only. Owners, lock holders and queue waiters are now identified by
  pid + process start time, so a reused pid no longer keeps a dead owner's lease, lock or ticket alive.
- **Warm simulators under critical pressure.** Already-booted simulators were handed out regardless of memory.
  Nothing is handed out while memory is beyond the critical (`resources.postBoot`) thresholds.
- **Capacity with outside simulators.** Booting simulators were not counted, and nothing reacted when simulators
  started outside SimPilot pushed the machine over `maxConcurrentSimulators`. Booting ones count now, and the
  reconciler shuts down idle, unreferenced pool simulators (least recently used first) until the machine is back at
  capacity. Leased, busy and non-pool simulators are never touched.
- **Fail-safe observation.** A failing `simctl list` looked like "no devices" (every free slot could be quarantined),
  a failing `ps` looked like "no processes" (no protection for running work), and a failing `sysctl` let the memory
  gate pass. Observation failures now abort the pass or grant nothing; unknown memory pressure closes the boot gate
  but never causes a shutdown; `release --shutdown` without observation defers the shutdown to the reconciler.
- **Validation false positives.** The logging process name and `[subsystem:category]` tag were treated as evidence of
  a call into a disabled service. Only the message text counts now.
- **Validation false negatives.** `launchd_sim` truncates requestor names to 15 characters, so long app and
  extension executables were classified as system noise; ExtensionKit extensions under `Extensions/` were ignored.
  Both are attributed to the app now.
- **Learned features.** Concurrent learners could lose each other's updates, and an unreadable learned file was
  silently replaced. Writes are serialized through the state database, and an unreadable file is never
  overwritten.
- **Profile fallback.** Features of app-facing system UI (document/photo pickers) were learned permanently after any
  failed run, even when the failure was unrelated. They are now tried for the one bounded retry and learned only if
  that retry passes.
- **Node.js compatibility.** `npm test` failed before Node 26 (`node --test <dir>`), and binding `undefined` to
  SQLite failed on Node 22/24 when recording findings. The transaction helper no longer needs
  `DatabaseSync.isTransaction` (Node ≥ 22.16), so the minimum is Node 22.13. Node 22's SQLite experimental warning is
  no longer printed on every command.
- Benchmark output is labelled GiB (it always was GiB, printed as "GB").

### Added

- Regression tests for every confirmed issue (`test/hardening.test.js`), 60 unit tests in total.
- GitHub Actions CI: unit tests on macOS with Node 22.13.0, 22, 24 and 26.
- `doctor` checks that `simctl` can list devices and reports unreadable memory pressure; `status` shows
  observation failures instead of crashing.
- `SECURITY.md`, `CONTRIBUTING.md`, this changelog, `docs/benchmarks.md` (methodology and reproduction), a
  compatibility section and SimSlim acknowledgement in the README.
- Test hooks: `SIMPILOT_FAIL_CMDS` (simulate failing host commands) and `SIMPILOT_FAKE_PRESSURE=@file` (pressure read
  from a file on every call, used by the live pressure scenarios).

### Changed

- State database schema v3 (adds process start-time columns). Existing databases migrate in place on first use;
  leases taken by 0.2.0 keep working (no start time recorded: pid-only liveness, as before). Do not run 0.2.0 and
  0.2.1 against the same state database at the same time: 0.2.0 does not maintain the new columns.

## [0.2.0] — 2026-12-06

First public release.

- Fixed simulator pool with atomic leases, ownership tokens, heartbeats, TTL and strict-owner leases.
- FIFO queue with grant planning across waiters; warm-slot reuse; one boot at a time, held until the simulator
  settles.
- Resource protection: capacity cap, memory-pressure gate with hysteresis and a relaxed first-simulator rule,
  post-boot check with hold, reboot cooldown, pressure relief, replacement gating.
- Project analysis and per-project, per-task SimSlim profiles with fingerprints, overrides and safe switching
  (verify + doctor before hand-over, one repair, quarantine).
- Runtime validation of the unified log, findings, learned features and an opt-in bounded profile fallback.
- Reconciler with launchd agent: abandoned-lease and crash recovery, idle and deferred shutdown, never touching
  simulators in use by host processes.
- Agent instructions for Claude Code and Codex; `status`, `doctor`, `compat`, `cleanup`.

[0.2.1]: https://github.com/haithamassoli44/SimPilot/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/haithamassoli44/SimPilot/releases/tag/v0.2.0
