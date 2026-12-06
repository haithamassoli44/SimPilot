# sim-manager — profiles module

Project- and task-specific SimSlim profiles for the fixed 3-slot iOS 27.2 simulator pool.
Node ≥ 22 (uses built-in `node:sqlite`), no dependencies. Tested with **simslim 0.15.0**.

This is the first module of the Simulator Manager. Leases, heartbeats, the queue and idle shutdown
are not built yet; they will wrap `slots.reserve()` → `slots.prepare()` → `slots.release()`.

## How a profile is chosen

```
project dir ──analyze──► features (+evidence, confidence) ──task filter──► features for this task
                                                         ──overrides───► add/remove/force
                                                         ──uncertain?──► ∪ conservative (except task=minimal)
features ──feature catalog──► simslim profile {except: categories, keep: labels}
profile ──simslim catalog──► exact disabled-label set ──sha256──► fingerprint (slot matching key)
```

* **Analyzer** (`lib/analyze.js`) reads `package.json` deps (+ whether each ships native iOS code), the Expo config
  (plugins, `ios.infoPlist`, `ios.entitlements`, `associatedDomains`), every `Info.plist` and `.entitlements`
  (via `plutil`), Swift/ObjC/TS/JS/KMP-iOS sources, and test files (XCTest, `.maestro/`, `e2e/`).
  Unclassified native modules, a missing iOS target, or no scanned sources mark the project **uncertain**.
* **Feature catalog** (`lib/features.js`) maps ~35 features to simslim categories/labels and `simslim doctor` ids.
  Label-level keeps where the daemon is known exactly (push→`apsd`, universal links→`swcd`, document picker→`searchd`,
  App Intents→`linkd`, …); whole categories where it is not (Siri/speech, Photos, widgets, iCloud, …).
  Core-served features (camera, location, local notifications, Keychain, background tasks) need no keeps.
* **Tasks**: `minimal`, `notifications`, `media`, `ai-ml`, `widgets`, `full`, `conservative`.
  A task profile = project features ∩ task group. `minimal` is honoured even for uncertain projects (caller's explicit choice).
* **Fallback**: uncertain projects, or no project, get `conservative ∪ detected` for every non-minimal task.
* **Overrides**: `~/.config/sim-manager/profiles/overrides/<projectId>.json` (wins) or `<project>/.sim-manager.json`:
  ```json
  { "add": ["icloud"], "remove": ["maps"], "certain": true,
    "tasks": { "media": { "add": ["push"] }, "full": { "profile": "conservative" } } }
  ```
  Edit with `sim-manager profile override <project> …`.

## Slot hand-over (safe switching)

`slot prepare` = reserve → (switch) → boot → settle → **verify** → **doctor** → hand over.

| Ranking | Plan |
|---|---|
| 0 booted, exact fingerprint | ready |
| 1 shut down, exact | boot |
| 2 booted, compatible superset (its disabled set ⊆ requested) — used when a boot is gated | ready-superset |
| 3 shut down, other profile | switch (≈9–11 s) + boot |
| 4 booted, incompatible, idle | shutdown + switch + boot |

Safety rules enforced in code:
* Reservation is one `BEGIN IMMEDIATE` transaction (`UPDATE … WHERE state='free'`); racing processes cannot share a slot.
* Profiles are switched only on a slot reserved by the caller's token, only while shut down, and only when **no host
  process references the UDID** (xcodebuild, agent-device runners, maestro, simctl spawn…). Otherwise exit 75.
* `simslim on` replaces the previous overrides completely (verified: minimal→conservative leaves 0 extra disables).
  Nothing is erased: app data, Keychain and installed apps survive switches.
* One boot at a time machine-wide (`locks` table), held until the simulator's CPU settles, not just `bootstatus`.
* New boots are gated by capacity (all booted devices incl. external and Xcode clones ≤ 3) and memory
  (pressure level ≤ 1, available ≥ 45%). Gated requests exit 75 (queueing comes with the manager).
* Before hand-over: `simslim verify --profile` must be an exact match (one automatic repair), then
  `simslim doctor --requires <every doctor feature the profile keeps>`. Failures quarantine the slot.
* External developer simulators are never touched; only UDIDs listed in `config.json` are managed.

## Workload validation

`profile validate` checks a profile against a real app session: run the app's flows on a prepared slot, then scan
that simulator's unified log since the session started.

* Logs name **Mach services** (`com.apple.modelmanager`), profiles name **launchd labels** (`com.apple.modelmanagerd`).
  `lib/machmap.js` joins them using the runtime's own `LaunchDaemons`/`LaunchAgents` plists
  (≈1,440 services on iOS 27.2, cached per runtime build in the state dir).
* Primary signal: `launchd_sim` `failed lookup: name = <service>, requestor = <process>[pid]`; secondary: XPC
  "connection to service named …" errors.
* Hits are attributed to **app** (the app's executable and its extensions, from `--bundle`), **app-facing**
  (out-of-process pickers and sheets the app opens: document picker, Photos picker, Safari view, …) or **system**
  (background noise, informational). Any **app** hit → exit 5. **App-facing** hits are reported with the smallest
  feature that would re-enable the service; they degrade system UI rather than the app itself.

## Commands

```
sim-manager compat [--udid <booted pool udid>]
sim-manager profile features | analyze <dir> | generate <dir>... | resolve --project <dir> --task <t> [--features a,b]
sim-manager profile list | show <dir|id> | override <dir> [--task t] [--add ..] [--remove ..] [--profile ..] [--certain] [--clear]
sim-manager profile bench --spec builtin:minimal --spec <dir>:<task> ... [--window 60]
sim-manager profile validate --udid <u> --since "<local time>" --bundle <id> [--project <dir> --task <t>]
sim-manager slot status | prepare --project <dir> --task <t> [--udid u] [--owner n] | release --udid u --token t [--shutdown] [--force]
```
Exit codes: 0 ok · 2 usage · 3 not owner · 4 config/compat · 5 verify/doctor/validate failed · 75 busy/gated (retry).

## simslim 0.15.0 compatibility (verified 2026-12-06)

| Command used | Status |
|---|---|
| `version`, `profiles --json` (incl. `alwaysEnabled`), `doctor --list --json`, `list --json` | ok |
| `on <udid> --profile f --preserve-boot-state` (shut-down slot, ≈9–11 s, full replace of previous profile) | ok |
| `verify <udid> --profile f --json` → `{ok, extra[], missing[]}` (booted only) | ok |
| `doctor <udid> --requires ids --json` → per-feature `{id, ok, disabled[]}` | ok |
| `status <udid> --json`, `measure <udid> --json` (`measure --json` is undocumented) | ok |
| Profile files: unknown fields / categories / unmanaged labels are rejected → generated profiles are pure | ok |
| `watch` — **not used**: it rewrites every shut-down simulator in the set, incl. developer devices | — |

`sim-manager compat` re-runs these checks; versions outside 0.15.x are reported as untested.

## Files

* Config: `~/.config/sim-manager/config.json` (pool UDIDs, max 3, idle 3 min, resource gate)
* Profiles: `~/.config/sim-manager/profiles/{builtin,projects/<id>,overrides,adhoc}`
* State: `~/Library/Application Support/sim-manager/state.db` (slots, locks, events, profile_bench)

## Tests

`node --test test/` — hermetic (temp dirs, fake simslim, catalog fixture). Covers disabled-set math vs real simslim
counts, analyzer detection incl. false-positive guards, task narrowing, fallback, overrides, regeneration on source
change, slot ranking, a 12-process reservation race, boot-lock exclusivity/expiry, token-checked release.
