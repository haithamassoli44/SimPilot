#!/bin/bash
# Live resource-protection scenarios (uses SIMPILOT_FAKE_PRESSURE and a temporary config override).
# Usage: test/integration/pressure-scenarios.sh <results dir>
set -u
OUT=${1:?results dir}; mkdir -p "$OUT"; R="$OUT/report.txt"
SP="${SIMPILOT:-simpilot}"
CFG="${SIMPILOT_CONFIG_DIR:-$HOME/.config/simpilot}/config.json"
say() { echo "$*" | tee -a "$R"; }
j() { python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))[sys.argv[2]])' "$1" "$2"; }

say "== P1: one simulator in use; under memory pressure (level 2, 40% free) a second one may neither boot nor replace an idle one"
"$SP" acquire --task minimal --owner p1-holder --json > "$OUT/p1-holder.json" 2>> "$OUT/p1.log"
"$SP" status | tee -a "$R"
SIMPILOT_FAKE_PRESSURE='{"level":2,"availPct":40}' "$SP" acquire --profile builtin:conservative --owner p1 --max-wait 20 --json > "$OUT/p1.json" 2>> "$OUT/p1.log"; say "acquire under pressure -> exit $? (75 = paused, retry later)"
grep -E "waiting|simpilot:" "$OUT/p1.log" | tail -2 | tee -a "$R"
"$SP" release --token "$(j "$OUT/p1-holder.json" token)" > /dev/null

say "== P2: post-boot check fails -> the new simulator is shut down again, new boots are held, the request re-queues"
python3 - "$CFG" "$OUT/p2-config.json" <<'PY'
import json,sys; c=json.load(open(sys.argv[1]))
c.setdefault('resources',{})['postBoot']={'maxPressureLevel':2,'minAvailPct':99}
c['resources']['holdAfterFailSec']=20; c['resources']['reopenAfterSec']=5
json.dump(c,open(sys.argv[2],'w'),indent=2)
PY
for s in $(sqlite3 "${SIMPILOT_STATE_DIR:-$HOME/Library/Application Support/simpilot}/state.db" "SELECT udid FROM slots WHERE state='free'"); do "$SP" slot shutdown --udid "$s" > /dev/null 2>&1; done
SIMPILOT_CONFIG="$OUT/p2-config.json" "$SP" acquire --task minimal --owner p2 --max-wait 45 --json > "$OUT/p2.json" 2> "$OUT/p2.log"; say "acquire with an unsatisfiable post-boot check -> exit $?"
cat "$OUT/p2.log" | tee -a "$R"
sqlite3 "${SIMPILOT_STATE_DIR:-$HOME/Library/Application Support/simpilot}/state.db" "SELECT datetime(ts/1000,'unixepoch','localtime')||' '||kind||' '||COALESCE(substr(detail,1,120),'') FROM events WHERE kind IN ('gate-hold','shutdown','prepare-abandoned') ORDER BY id DESC LIMIT 4" | tee -a "$R"

say "== P3: critical pressure: idle simulators would be shut down for relief (dry run); leased ones never"
sleep 60   # let the P2 hold expire
"$SP" acquire --task minimal --owner p3-leased --json > "$OUT/p3a.json" 2>> "$OUT/p3.log"
"$SP" acquire --task minimal --owner p3-idle --json > "$OUT/p3b.json" 2>> "$OUT/p3.log"; "$SP" release --token "$(j "$OUT/p3b.json" token)" > /dev/null
sqlite3 "${SIMPILOT_STATE_DIR:-$HOME/Library/Application Support/simpilot}/state.db" "UPDATE slots SET booted_at=booted_at-120000 WHERE state='free' AND booted_at IS NOT NULL"   # past min uptime
"$SP" status | tee -a "$R"
SIMPILOT_FAKE_PRESSURE='{"level":4,"availPct":10}' "$SP" cleanup --dry-run | tee -a "$R"
"$SP" release --token "$(j "$OUT/p3a.json" token)" > /dev/null
