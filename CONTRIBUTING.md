# Contributing

Thanks for your interest. SimPilot is small on purpose: one Node.js CLI, no runtime dependencies, one SQLite file,
one launchd agent. Please keep it that way.

> **Feature freeze.** Until 0.3, only bug fixes, hardening, tests, documentation and compatibility work are being
> merged. Feature ideas are welcome as issues for later.

## Ground rules

These are product guarantees, not style preferences. A change that weakens one will not be merged:

* Only simulators listed in the `pool` configuration are ever booted, shut down or re-profiled.
* Never erase, delete or create simulators; never erase app data or Keychain; never delete runtimes.
* Never kill a process. A simulator referenced by any host process is never switched, shut down or re-leased.
* Never run `xcrun simctl shutdown all`.
* When the host cannot be observed (simctl, ps or sysctl failing), do nothing destructive (fail closed).
* No new runtime dependencies and no network access.

## Development

Requirements: macOS, Node.js 22.13 or newer (`node:sqlite`), Xcode command-line tools. SimSlim is only needed for
live testing; unit tests use a fake.

```sh
git clone https://github.com/haithamassoli44/SimPilot && cd SimPilot
npm test                         # hermetic unit tests: temp dirs, fake SimSlim, catalog fixture
node bin/simpilot.js --help
```

Unit tests never boot a simulator and never touch your real configuration: they use temporary
`SIMPILOT_CONFIG_DIR` / `SIMPILOT_STATE_DIR` directories. Test hooks: `SIMPILOT_FAKE_PRESSURE` (fixed or
`@file` memory pressure) and `SIMPILOT_FAIL_CMDS=ps,sysctl,xcrun` (make those commands fail).

### Live scenarios

`test/integration/*.sh` run against a real pool and the installed launchd reconciler. They boot and shut down pool
simulators (only those), take several minutes each, and write a report to the directory you pass:

```sh
test/integration/pool-scenarios.sh     /tmp/simpilot-pool
test/integration/recovery-scenarios.sh /tmp/simpilot-recovery
test/integration/pressure-scenarios.sh /tmp/simpilot-pressure
```

Run them before sending a change to leasing, scheduling, reconciliation or resource protection, and mention the
result in the pull request.

## Pull requests

* One logical change per pull request; describe the problem and how you verified the fix.
* Bug fixes come with a regression test that fails without the fix (`test/hardening.test.js` shows the pattern).
* Keep pure planning code pure (`planGrants`, `planReconcile`): state in, actions out.
* Every state change that races with other processes must be atomic: a single conditional `UPDATE`/`DELETE`
  (compare-and-set) or a `tx()` (`BEGIN IMMEDIATE`).
* Update `CHANGELOG.md` under *Unreleased*.
* Do not commit personal data: project names, paths under your home directory, simulator UDIDs, emails.

## Releases

Maintainers: bump `package.json`, move *Unreleased* in `CHANGELOG.md` to the new version, make sure CI is green,
tag `vX.Y.Z`, and publish the GitHub release with the changelog section.
