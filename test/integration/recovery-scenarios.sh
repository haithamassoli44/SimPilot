#!/bin/bash
# Live crash/abandonment/pressure scenarios. Relies on the launchd reconciler (simpilot daemon install).
# Usage: test/integration/recovery-scenarios.sh <results dir>
set -u
OUT=${1:?results dir}; mkdir -p "$OUT"; R="$OUT/report.txt"
SP="${SIMPILOT:-simpilot}"; HERE=$(cd "$(dirname "$0")" && pwd)
DB="${SIMPILOT_STATE_DIR:-$HOME/Library/Application Support/simpilot}/state.db"
say() { echo "$*" | tee -a "$R"; }
j() { python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))[sys.argv[2]])' "$1" "$2"; }
slotrow() { sqlite3 "$DB" "SELECT name||' state='||state||' phase='||COALESCE(phase,'-')||' fp='||COALESCE(profile_fp,'unknown') FROM slots WHERE udid='$1'"; }
events() { sqlite3 "$DB" "SELECT datetime(ts/1000,'unixepoch','localtime')||' '||kind||' '||COALESCE(substr(detail,1,150),'') FROM events WHERE udid='$1' AND ts>=$2 ORDER BY id"; }
now() { python3 -c 'import time;print(int(time.time()*1000))'; }
wait_until() { local t=$1; shift; for _ in $(seq 1 "$t"); do eval "$@" && return 0; sleep 1; done; return 1; }

say "== R1: lease without heartbeats expires and is recovered by the reconciler"
T0=$(now); "$SP" acquire --task minimal --ttl 40 --owner r1 --json > "$OUT/r1.json"; U=$(j "$OUT/r1.json" udid); TOK=$(j "$OUT/r1.json" token)
say "leased $(slotrow $U); no heartbeats from now on"
wait_until 150 "[ \"\$(sqlite3 \"$DB\" \"SELECT state FROM slots WHERE udid='$U'\")\" = free ]" && say "recovered after $(( ($(now)-T0)/1000 ))s: $(slotrow $U)" || say "NOT recovered"
"$SP" heartbeat --token "$TOK" >/dev/null 2>&1; say "heartbeat with the old token -> exit $? (3 = lease lost)"
events $U $T0 | tee -a "$R"

say "== R2: strict owner (--owner-pid) dies -> lease recovered after the grace period"
sleep 1000 & P=$!
T0=$(now); "$SP" acquire --task minimal --owner r2 --owner-pid $P --json > "$OUT/r2.json"; U=$(j "$OUT/r2.json" udid)
kill $P; say "owner pid $P killed at +$(( ($(now)-T0)/1000 ))s"
wait_until 150 "[ \"\$(sqlite3 \"$DB\" \"SELECT state FROM slots WHERE udid='$U'\")\" = free ]" && say "recovered after $(( ($(now)-T0)/1000 ))s" || say "NOT recovered"
events $U $T0 | tee -a "$R"

say "== R3: 'simpilot run' killed -9 while its test process keeps using the simulator -> lease kept until the test ends"
T0=$(now); "$SP" run --task minimal --owner r3 -- sh -c 'echo "test on {udid}"; sleep 150' > "$OUT/r3.out" 2> "$OUT/r3.log" & RP=$!
wait_until 300 "grep -q 'test on' \"$OUT/r3.out\""; U=$(sed -n 's/test on //p' "$OUT/r3.out")
kill -9 $RP; say "run (pid $RP) killed -9; child still running: $(pgrep -f "test on $U" | head -1)"
sleep 75; say "after 75 s: $(slotrow $U) (lease must still be held)"
pkill -f "test on $U"; say "test process ended"
wait_until 120 "[ \"\$(sqlite3 \"$DB\" \"SELECT state FROM slots WHERE udid='$U'\")\" = free ]" && say "recovered $(( ($(now)-T0)/1000 ))s after start" || say "NOT recovered"
events $U $T0 | tee -a "$R"

say "== R4: acquirer killed -9 during a profile switch -> slot freed, profile marked unknown, next lease re-applies + verifies"
T0=$(now); "$SP" acquire --profile "$HERE/push-only.json" --owner r4 --json > "$OUT/r4.json" 2> "$OUT/r4.log" & AP=$!
wait_until 300 "[ -n \"\$(sqlite3 \"$DB\" \"SELECT udid FROM slots WHERE owner='r4' AND phase IN ('switching','booting')\")\" ]"
U=$(sqlite3 "$DB" "SELECT udid FROM slots WHERE owner='r4'"); PH=$(sqlite3 "$DB" "SELECT phase FROM slots WHERE owner='r4'")
kill -9 $AP; say "acquire killed in phase '$PH' on $U"
wait_until 300 "[ \"\$(sqlite3 \"$DB\" \"SELECT state FROM slots WHERE udid='$U'\")\" = free ]" && say "freed after $(( ($(now)-T0)/1000 ))s: $(slotrow $U)" || say "NOT freed"
"$SP" acquire --profile "$HERE/push-only.json" --owner r4b --json > "$OUT/r4b.json" 2> "$OUT/r4b.log"; say "next acquire: rc=$? slot=$(j "$OUT/r4b.json" name) plan=$(j "$OUT/r4b.json" plan) switched=$(j "$OUT/r4b.json" switched) verified exact=$(j "$OUT/r4b.json" exact)"
"$SP" release --token "$(j "$OUT/r4b.json" token)" > /dev/null
events $U $T0 | tee -a "$R"

