# SimPilot

**A shared iOS Simulator pool for AI coding agents (and humans) on one Mac — with per-project, per-task
[SimSlim](https://github.com/mobai-app/simslim) profiles that switch off the iOS services an app doesn't need.**

Several agents testing iOS apps on the same Mac tend to boot one simulator each, create new ones per task, and leave
them running. Each stock iOS simulator costs ~2 GB of RAM plus a burst of several CPU cores while it boots and settles.
SimPilot gives every agent a verified simulator from a fixed pool instead:

* **Fixed pool, no sprawl** — e.g. 3 simulators, reused across projects and tasks. Nothing is created or erased per task.
* **Leases** — atomic acquisition, exclusive ownership tokens, heartbeats, a FIFO queue, abandoned-session and crash recovery.
* **Resource protection** — capacity cap, memory-pressure gate with hysteresis, one boot at a time (held until the
  simulator *settles*), a post-boot check, reboot cooldown, pressure-relief shutdown of idle simulators.
* **Lean profiles** — SimPilot analyzes each project (dependencies, Expo config, `Info.plist`, entitlements, native
  modules, sources, tests) and generates a SimSlim profile per task. A minimal UI-test simulator idles at ~0.56 GB
  instead of ~2.1 GB.
* **Runtime validation** — scans the simulator log for the app calling a service the profile disabled, records it,
  learns the missing feature for the next lease, and offers a bounded, safe fallback to a wider profile.
* **Never interrupts work** — simulators referenced by any host process (xcodebuild, Maestro, agent-device runners,
  `simctl spawn` …) are never switched, shut down or re-leased, and processes are never killed.
* **Zero dependencies** — Node ≥ 22.5 (built-in `node:sqlite`), `xcrun simctl`, SimSlim. One SQLite file for state,
  one launchd agent for reconciliation.

> Status: 0.2 — used daily on one machine (macOS 27, Xcode 27.2, iOS 27.2 runtime, SimSlim 0.15). Expect rough edges
> on other setups; `simpilot doctor` and `simpilot compat` tell you what's wrong.

## Install

```sh
brew install mobai-app/tap/simslim          # SimSlim (tested with 0.15.x)
git clone https://github.com/haithamassoli44/SimPilot ~/tools/simpilot
ln -s ~/tools/simpilot/bin/simpilot.js ~/.local/bin/simpilot   # or anywhere on your PATH
```

Create the pool once — pick a device type and runtime you already have; SimPilot never creates simulators itself:

```sh
for i in 1 2 3; do xcrun simctl create simpool-$i "iPhone 17 Pro" com.apple.CoreSimulator.SimRuntime.iOS-26-0; done
```

Then list them in `~/.config/simpilot/config.json` (only these UDIDs are ever touched):

```json
{
  "runtime": "com.apple.CoreSimulator.SimRuntime.iOS-26-0",
  "pool": [
    { "name": "simpool-1", "udid": "…" },
    { "name": "simpool-2", "udid": "…" },
    { "name": "simpool-3", "udid": "…" }
  ]
}
```

```sh
simpilot daemon install     # launchd agent: reconcile every 30 s (idle shutdown, lease recovery)
simpilot agents install     # adds the usage rules to ~/.claude/CLAUDE.md and ~/.codex/AGENTS.md (backup kept)
simpilot doctor
```

## Use

```sh
# one-shot: lease, run, release
simpilot run --project . --task minimal -- xcodebuild test -scheme App -destination "id={udid}"

# interactive / multi-step (agents)
eval "$(simpilot acquire --project . --task notifications --owner my-agent)"
xcrun simctl install "$SIMPILOT_UDID" build/App.app
simpilot heartbeat --token "$SIMPILOT_TOKEN"            # at least every 10 min of work
simpilot validate  --token "$SIMPILOT_TOKEN" --bundle com.example.app
simpilot release   --token "$SIMPILOT_TOKEN"

simpilot status                                         # pool, leases, queue, gate, external simulators
```

`acquire` prints `SIMPILOT_UDID`, `SIMPILOT_TOKEN`, `SIMPILOT_DESTINATION`, `SIMPILOT_PROFILE`, `SIMPILOT_VALIDATION`
(`static` / `runtime-pass` / `runtime-fail`) and `SIMPILOT_LEASE_EXPIRES`; `--json` gives everything.

### Tasks

| Task | Keeps (only if the project uses them) |
|---|---|
| `minimal` | core only — plain UI flows |
| `notifications` | push, local notifications, live activities, widgets |
| `media` | camera, photos, music library, web content, speech |
| `ai-ml` | Apple Intelligence, Core ML/Vision, natural language, translation, speech |
| `widgets` | widgets, live activities, app intents |
| `full` | every feature detected in the project (default with `--project`) |
| `conservative` | a broad built-in profile (default without `--project`, and the fallback for uncertain analysis) |

Pick the narrowest task that covers the test. With `--project` and no task you get the project's `full` profile; without
a project you get `conservative`. `--expand` widens one step (task → project full → full ∪ conservative).
`--profile builtin:stock|builtin:conservative|builtin:minimal|<file.json>` forces a profile.

## How it works

```
agent ── acquire ──► queue (FIFO ticket) ──► scheduling pass (one SQLite transaction, any waiter runs it)
                                               │  best free slot per ticket, in arrival order:
                                               │   0 booted + exact profile → 1 shut down + exact → 2 shut down, switch
                                               │   → 3 booted idle slot of another profile (replace)
                                               │  new boots need: gate open · capacity · no boot in flight · cooldown over
                                               ▼
                                   grant (slot reserved by the waiter's token, tied to its pid)
                                               ▼
                device lock ─► [shutdown] ─► simslim on (switch) ─► boot ─► bootstatus ─► wait until CPU settles
                                               ▼
                         simslim verify (exact) ─► simslim doctor (required services) ─► post-boot resource check
                                               ▼
                         lease: token + TTL (heartbeats) or strict owner pid (run / --owner-pid)
                                               ▼
       release ─► slot stays warm ─► reconciler (launchd, 30 s): idle shutdown after 3 min, lease recovery …
```

**Profiles.** `simpilot profile analyze <dir>` shows the detected features with evidence. Each feature maps to SimSlim
categories or exact launchd labels (push → `apsd`, universal links → `swcd`, document picker → `searchd` …). The exact
disabled-daemon set is hashed into a *fingerprint*; slots are matched by fingerprint, so several slots can carry the same
profile and agents get a slot that already has theirs. Uncertain analysis (unknown native modules, no iOS target) falls
back to `conservative ∪ detected`. Overrides: `simpilot profile override <dir> --add icloud --task media` or a
`.simpilot.json` in the repo.

**Switching safely.** A profile is switched only on a slot the caller holds the lease for, only while shut down, only
under the machine-wide device lock, and only if no host process references the UDID. `simslim on` replaces the previous
overrides completely, so services disabled by an earlier profile come back; app data, Keychain and installed apps are
untouched. Before hand-over, `simslim verify` must match exactly (one automatic repair, else the slot is quarantined) and
`simslim doctor` must pass for every service the profile keeps.

**Leases.** A lease ends when released, when its TTL passes without a heartbeat (default 15 min), or — for `run` and
`--owner-pid` — when the owner process dies. Expired leases whose simulator is still used by a host process are extended,
never recovered. While a slot is being prepared, the lease is tied to the acquiring process: if it crashes mid-switch,
the slot is freed and its profile marked unknown, so the next lease re-applies and re-verifies it.

**Resources.** A new boot needs: booted simulators (pool + external + Xcode clones) below `maxConcurrentSimulators`;
memory pressure ≤ `normal.maxPressureLevel` and available ≥ `normal.minAvailPct` (a relaxed, configurable rule applies to
the first simulator so work can always progress); no other boot in flight; the slot's reboot cooldown over. Once closed,
the gate reopens only after resources stayed OK for `reopenAfterSec` (hysteresis). After boot + settle, resources are
checked again: failing shuts the new simulator down, holds new boots for `holdAfterFailSec` and re-queues the request
at its original position. Idle simulators are shut down early when the host is under real pressure.

**Validation.** `simpilot validate` (or `run --validate`) reads the simulator's unified log since the lease started.
The precise signal is `launchd_sim`'s `failed lookup: name = <mach service>, requestor = <process>`; Mach service names
are mapped to launchd labels from the runtime's own launchd plists. Calls are attributed to the **app** (its executable
and extensions), **app-facing** system UI (document/photo pickers, Safari view …), or **system** background noise
(ignored). App calls mark the profile `runtime-fail`, are stored as findings, and the features that re-enable those
services are *learned* for that project/task (`~/.config/simpilot/profiles/learned/`), so the next lease includes them.
A run without app calls into disabled services marks the profile `runtime-pass` — profiles validated by a real app run
are distinguished from those only inferred by static analysis. `run --retry-on-profile-failure` repeats a failed command
once on the wider profile — only after it finished, never by changing a running environment.

## Commands

```
simpilot acquire  [--project <dir>] [--task <t>] [--features a,b] [--expand] [--profile …] [--owner <name>]
                  [--owner-pid <pid>] [--ttl <sec>] [--allow-superset] [--no-wait] [--max-wait <sec>] [--json]
simpilot heartbeat --token <t> [--ttl <sec>]
simpilot release   --token <t> [--shutdown]
simpilot run       [acquire options] [--validate --bundle <id>] [--retry-on-profile-failure] [--shutdown] -- <cmd…>
simpilot validate  --token <t> --bundle <id> [--since <time>] [--no-learn]
simpilot status | doctor | cleanup [--dry-run]
simpilot slot shutdown|unquarantine --udid <u>
simpilot daemon install|uninstall|status
simpilot agents install|uninstall|status|show [--file <path>]
simpilot compat
simpilot profile features|analyze|generate|list|show|resolve|override|learned|status|bench
```

Exit codes: `0` ok · `2` usage · `3` not the lease owner / lease lost · `4` config · `5` verify/doctor/validation failed ·
`75` busy or paused by resource protection (retry later).

## Configuration

`~/.config/simpilot/config.json` (deep-merged over the defaults in [`lib/config.js`](lib/config.js)):

| Key | Default | Meaning |
|---|---|---|
| `maxConcurrentSimulators` | 3 | booted simulators allowed machine-wide (pool + others) |
| `idle.shutdownAfterSec` / `idle.minUptimeSec` | 180 / 60 | idle shutdown of unleased simulators |
| `lease.ttlSec` / `lease.ownerGraceSec` | 900 / 30 | heartbeat TTL; grace after a strict owner died |
| `queue.maxWaitSec` / `queue.staleSec` | 1800 / 60 | max wait in queue; waiter considered gone |
| `resources.normal` | level ≤ 1, ≥ 45 % available | thresholds for booting one more simulator |
| `resources.firstSimulator` | enabled, level ≤ 2, ≥ 25 % | relaxed rule when nothing is booted |
| `resources.postBoot` | level ≤ 2, ≥ 20 % | checked after boot + settle |
| `resources.reopenAfterSec` / `holdAfterFailSec` | 30 / 120 | hysteresis / pause after failures |
| `resources.relief` | enabled, level ≤ 2, ≥ 20 % | below this, idle simulators are shut down early |
| `cooldown.rebootSec` | 20 | min time between shutdown and next boot of a slot |
| `bootLock.settleMaxSec` | 180 | max time the device lock waits for a boot to settle |
| `profiles.allowSuperset` | false | hand out a booted slot with *more* services as-is |
| `validation.maxProfileRetries` | 1 | bound for `run --retry-on-profile-failure` |

Environment: `SIMPILOT_CONFIG_DIR`, `SIMPILOT_STATE_DIR`, `SIMPILOT_CONFIG`, `SIMPILOT_DB`, `SIMPILOT_SIMSLIM`,
`SIMPILOT_OWNER`; `SIMPILOT_FAKE_PRESSURE='{"level":4,"availPct":10}'` is a test hook.

## Agents

`simpilot agents install` writes the managed section in [`share/agent-instructions.md`](share/agent-instructions.md)
into `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md` (or `--file …`). The rules: always go through SimPilot, use the
leased UDID explicitly (never `booted`), pick the narrowest task, heartbeat, validate on service errors, close device
sessions before releasing.

**agent-device / T3 device panel:** after `device_close`, the agent-device XCTest runner keeps referencing the UDID for
about 2–5 minutes in testing. SimPilot treats that like any host process: `release` succeeds, the slot is not re-leased and
not shut down until the runner exits on its own. It is never killed.

## Measurements

One machine (MacBook Air M3, 24 GB, fanless), iOS 27.2 runtime, cold boot, 60 s after settling, median of 10 s samples
(`simpilot profile bench`):

| Profile | Daemons disabled | Footprint | Processes | Settle after boot |
|---|---|---|---|---|
| stock | 0 | 2.12 GB | 226 | 97 s |
| conservative | 81 | 1.51 GB | 163 | 85 s |
| a native app, full | 116 | 1.32 GB | 136 | 57 s |
| a React Native app, full | 159 | 1.07 GB | 107 | 47 s |
| an Expo app, full | 146 | 0.67 GB | 89 | 36 s |
| task profiles (ai-ml, media, notifications…) | 129–171 | 0.56–0.97 GB | 75–105 | 25–48 s |
| minimal | 173 | 0.56 GB | 74 | 26 s |

Three simulators on task profiles use ~1.7–3 GB instead of ~6.4 GB, and settle 2–4× faster (shorter device-lock hold).

## Files

* `~/.config/simpilot/config.json` — pool and settings
* `~/.config/simpilot/profiles/{builtin,projects/<id>,overrides,learned,adhoc}` — generated and manual profiles
* `~/Library/Application Support/simpilot/state.db` — slots, leases, queue, locks, events, validations, benchmarks
* `~/Library/Application Support/simpilot/logs/reconcile.log`
* `~/Library/LaunchAgents/io.github.simpilot.reconcile.plist`

## Tests

`npm test` — hermetic (temp dirs, fake SimSlim, catalog fixture): profile math against real SimSlim counts, analyzer
detection and false-positive guards, planner, gate hysteresis, cross-process reservation races and FIFO fairness,
reconcile planning, lease tokens, learned overrides, agent-file install. `test/integration/pool-scenarios.sh` runs
live multi-agent scenarios against a real pool.

## Uninstall / rollback

```sh
simpilot daemon uninstall
simpilot agents uninstall            # or restore ~/.claude/CLAUDE.md.simpilot.bak / ~/.codex/AGENTS.md.simpilot.bak
for u in <pool udids>; do simslim off "$u"; done     # restore stock services on pool simulators (shut down first)
rm ~/.local/bin/simpilot
rm -rf ~/.config/simpilot ~/Library/Application\ Support/simpilot
```

Pool simulators remain normal simulators with their apps and data; delete them with `xcrun simctl delete` if you no
longer want them.

## License

MIT
