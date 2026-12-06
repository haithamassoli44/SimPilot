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

say "== P2a: post-boot thresholds that cannot be met are also the critical floor -> nothing is granted, nothing boots"
python3 - "$CFG" "$OUT/p2-config.json" <<'PY'
import json,sys; c=json.load(open(sys.argv[1]))
c.setdefault('resources',{})['holdAfterFailSec']=20; c['resources']['reopenAfterSec']=5
json.dump(c,open(sys.argv[2],'w'),indent=2)
PY
DBF="${SIMPILOT_STATE_DIR:-$HOME/Library/Application Support/simpilot}/state.db"
for s in $(sqlite3 "$DBF" "SELECT udid FROM slots WHERE state='free'"); do "$SP" slot shutdown --udid "$s" > /dev/null 2>&1; done
SIMPILOT_FAKE_PRESSURE='{"level":1,"availPct":10}' SIMPILOT_CONFIG="$OUT/p2-config.json" "$SP" acquire --task minimal --owner p2a --max-wait 10 --json > /dev/null 2> "$OUT/p2a.log"; say "acquire at 10% available -> exit $? (75 = paused)"
grep -E "waiting|simpilot:" "$OUT/p2a.log" | tail -1 | tee -a "$R"
say "booted pool simulators: $(sqlite3 "$DBF" "SELECT COUNT(*) FROM slots WHERE booted_at IS NOT NULL")"

say "== P2b: pressure turns critical while the simulator boots -> post-boot check shuts it down, holds new boots, re-queues"
PF="$OUT/p2-pressure.json"; echo '{"level":1,"availPct":60}' > "$PF"; T0=$(python3 -c 'import time;print(int(time.time()*1000))')
SIMPILOT_FAKE_PRESSURE="@$PF" SIMPILOT_CONFIG="$OUT/p2-config.json" "$SP" acquire --task minimal --owner p2b --max-wait 45 --json > "$OUT/p2.json" 2> "$OUT/p2.log" & AP=$!
for _ in $(seq 1 120); do [ "$(sqlite3 "$DBF" "SELECT COUNT(*) FROM slots WHERE owner='p2b' AND phase IN ('booting','verifying')")" = 1 ] && break; sleep 0.5; done
echo '{"level":4,"availPct":10}' > "$PF"; say "pressure set to critical during phase $(sqlite3 "$DBF" "SELECT phase FROM slots WHERE owner='p2b'")"
wait $AP; say "acquire -> exit $? (75 = paused after the post-boot failure)"
cat "$OUT/p2.log" | tee -a "$R"
sqlite3 "$DBF" "SELECT datetime(ts/1000,'unixepoch','localtime')||' '||kind||' '||COALESCE(substr(detail,1,120),'') FROM events WHERE ts>=$T0 AND kind IN ('gate-hold','shutdown','grant','prepare-abandoned') ORDER BY id" | tee -a "$R"

say "== P3: critical pressure: idle simulators would be shut down for relief (dry run); leased ones never"
sleep 60   # let the P2 hold expire
"$SP" acquire --task minimal --owner p3-leased --json > "$OUT/p3a.json" 2>> "$OUT/p3.log"
"$SP" acquire --task minimal --owner p3-idle --json > "$OUT/p3b.json" 2>> "$OUT/p3.log"; "$SP" release --token "$(j "$OUT/p3b.json" token)" > /dev/null
sqlite3 "${SIMPILOT_STATE_DIR:-$HOME/Library/Application Support/simpilot}/state.db" "UPDATE slots SET booted_at=booted_at-120000 WHERE state='free' AND booted_at IS NOT NULL"   # past min uptime
"$SP" status | tee -a "$R"
SIMPILOT_FAKE_PRESSURE='{"level":4,"availPct":10}' "$SP" cleanup --dry-run | tee -a "$R"
"$SP" release --token "$(j "$OUT/p3a.json" token)" > /dev/null
