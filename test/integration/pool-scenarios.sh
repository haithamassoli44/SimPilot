#!/bin/bash
# Live multi-agent scenarios against the real pool. Uses builtin/test profiles only (no app needed).
# Usage: test/integration/pool-scenarios.sh <results dir>
set -u
OUT=${1:?results dir}; mkdir -p "$OUT"
SP="${SIMPILOT:-simpilot}"; HERE=$(cd "$(dirname "$0")" && pwd)
ts() { python3 -c 'import time;print(int(time.time()*1000))'; }
acq() { # name, args...
  local n=$1; shift
  local t0=$(ts); "$SP" acquire --json --owner "$n" "$@" > "$OUT/$n.json" 2> "$OUT/$n.log"; local rc=$?
  echo "$n rc=$rc start=$t0 end=$(ts)" >> "$OUT/timeline.txt"
}
tok() { python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["token"])' "$OUT/$1.json"; }
summary() { python3 - "$OUT" "$@" <<'PY'
import json,sys
out=sys.argv[1]
for n in sys.argv[2:]:
    try: d=json.load(open(f"{out}/{n}.json"))
    except Exception as e: print(f"{n:8} FAILED ({open(f'{out}/{n}.log').read().strip().splitlines()[-1:]})"); continue
    t=d["timings"]
    print(f"{n:8} {d['name']:10} plan={d['plan']:21} profile={d['profile'][:24]:24} switched={d['switched']!s:5} queued={d['queuedMs']/1000:6.1f}s prepare={t.get('totalMs',0)/1000:6.1f}s lockWait={t.get('waitedMs',0)/1000:5.1f}s settle={t.get('settleMs',0)/1000:5.1f}s")
PY
}
echo "== S1: three agents request the same minimal profile at the same time" | tee -a "$OUT/report.txt"
for i in 1 2 3; do acq a$i --task minimal & done; wait
summary a1 a2 a3 | tee -a "$OUT/report.txt"
"$SP" status | tee -a "$OUT/report.txt"
for i in 1 2 3; do "$SP" release --token "$(tok a$i)" >/dev/null; done

echo "== S2: three agents request minimal again: warm slots are reused" | tee -a "$OUT/report.txt"
for i in 1 2 3; do acq b$i --task minimal & done; wait
summary b1 b2 b3 | tee -a "$OUT/report.txt"
for i in 1 2 3; do "$SP" release --token "$(tok b$i)" >/dev/null; done

echo "== S3: three agents request different profiles at the same time (pool full: idle slots are switched one at a time)" | tee -a "$OUT/report.txt"
acq c1 --task minimal & acq c2 --profile builtin:conservative & acq c3 --profile "$HERE/push-only.json" & wait
summary c1 c2 c3 | tee -a "$OUT/report.txt"
"$SP" status | tee -a "$OUT/report.txt"

echo "== S4: queue fairness: three more agents arrive 3 s apart while the pool is fully leased" | tee -a "$OUT/report.txt"
acq d1 --task minimal --max-wait 900 & sleep 3; acq d2 --task minimal --max-wait 900 & sleep 3; acq d3 --task minimal --max-wait 900 & sleep 5
"$SP" status | tee -a "$OUT/report.txt"
for n in c1 c2 c3; do sleep 10; echo "release $n at $(ts)" >> "$OUT/timeline.txt"; "$SP" release --token "$(tok $n)" >/dev/null; done
wait
summary d1 d2 d3 | tee -a "$OUT/report.txt"
grep -E "^d[123] " "$OUT/timeline.txt" | sort -t= -k4 -n | awk '{print "grant order:", $1, $4}' | tee -a "$OUT/report.txt"
for n in d1 d2 d3; do "$SP" release --token "$(tok $n)" >/dev/null; done
"$SP" status | tee -a "$OUT/report.txt"
