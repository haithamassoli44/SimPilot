# Benchmarks

How much memory and settle time SimSlim profiles save on an iOS simulator, measured with `simpilot profile bench`.
The built-in rows can be reproduced on any Mac with SimPilot and SimSlim. The project rows came from real but
private projects: they are anonymized (no names, paths, UDIDs or bundle IDs) and cannot be reproduced exactly
outside the original machine.

## Environment of the published numbers

| | |
|---|---|
| Machine | MacBook Air, Apple M3, 24 GB RAM (fanless) |
| OS / Xcode | macOS 27.3, Xcode 27.2 |
| Simulator | iOS 27.2 runtime, iPhone 18 Pro device type, one pool simulator, cold boot |
| SimSlim / SimPilot | 0.15.0 / 0.2.0 |
| Host load | normal desktop use, no other simulator booted; memory pressure peaked at level 2 (warn) during every window |
| Samples | one run per profile; footprint = median of 6 samples taken every 10 s during the 60 s after the simulator settled |

Footprint is SimSlim's `measure` total for the simulator's process tree, in GiB (2^30 bytes). *Settle* is the time
from `simctl bootstatus` completing until the simulator's processes used less than 0.35 CPU cores for three
consecutive 5 s samples (the boot lock is held for that time).

## Results

Reproducible (built-in profiles):

| Profile | Daemons disabled | Footprint | Processes | Settle after boot |
|---|---|---|---|---|
| `builtin:stock` | 0 | 2.12 GiB | 226 | 97 s |
| `builtin:conservative` | 81 | 1.51 GiB | 163 | 85 s |
| `builtin:minimal` | 173 | 0.56 GiB | 74 | 26 s |

Anonymized observations (generated project profiles):

| Profile | Daemons disabled | Footprint | Processes | Settle after boot |
|---|---|---|---|---|
| a native app, `full` | 116 | 1.32 GiB | 136 | 57 s |
| a React Native app, `full` | 159 | 1.07 GiB | 107 | 47 s |
| an Expo app, `full` | 146 | 0.67 GiB | 89 | 36 s |
| eight task profiles across those apps (`ai-ml`, `media`, `notifications`, `widgets`, `minimal`) | 129–171 | 0.56–0.97 GiB | 75–105 | 25–48 s |

Three simulators on task profiles took about 1.7–2.9 GiB together, instead of about 6.4 GiB on stock.

These are single runs on one machine. Treat them as orders of magnitude, not as precise values: footprint varies with
device type, runtime build and what the host is doing, and settle time varies most.

## Reproduce

Prerequisites: a configured pool (see the README), SimSlim 0.15.x, and an otherwise idle Mac (close other
simulators; avoid heavy builds during the run). The benchmark cold-boots the slot for every profile and shuts it
down afterwards; it changes only the SimSlim profile of that pool slot, never app data.

```sh
# one pool slot, three built-in profiles, 60 s measurement window each (about 4–6 minutes in total)
simpilot profile bench --spec builtin:stock,builtin:conservative,builtin:minimal --udid <pool slot UDID> --window 60 --json > bench.json

# a project and task of your own
simpilot profile bench --spec <project dir>:minimal --udid <pool slot UDID>
```

Every run is also stored in `~/Library/Application Support/simpilot/state.db`:

```sh
sqlite3 -header -column ~/Library/Application\ Support/simpilot/state.db "
  SELECT profile_name, disabled_count, printf('%.2f', footprint_bytes / 1073741824.0) AS gib, processes,
         settle_ms / 1000 AS settle_s, pressure_max, avail_pct_min
  FROM profile_bench ORDER BY id"
```

Before you publish your own results, remove UDIDs, project names and paths; `profile_name` and the `spec` in
`--json` output contain the project's directory name.
