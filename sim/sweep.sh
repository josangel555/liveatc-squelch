#!/bin/bash
# Run simulator with several configs against the 90s sample.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p sim/sweep

OUT=sim/sweep/results.tsv
echo -e "tag\topenOff\tcloseOff\thold\trel\tenvDecay\ttransitions\tpctOpen\tfloor" > "$OUT"

run() {
  local tag="$1" oo="$2" co="$3" hd="$4" rl="$5" ed="$6"
  local prefix="sim/sweep/${tag}"
  node sim/simulate.mjs sample/atc_90s.wav "$prefix" \
    --openOffset "$oo" --closeOffset "$co" --hold "$hd" --release "$rl" --envDecay "$ed" \
    2>"$prefix.log"
  read trans pct floor < <(python3 -c "
import json, sys
d = json.load(open(sys.argv[1]))
print(d['transitions'], d['pctOpen'], d['finalFloor'])
" "${prefix}.json")
  printf "%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n" "$tag" "$oo" "$co" "$hd" "$rl" "$ed" "$trans" "$pct" "$floor" >> "$OUT"
}

run default      3 1.5 800  80  15
run loose        1 0.5 800  80  15
run strict       6 3.0 800  80  15
run tight_tail   3 1.5 200  60  30
run long_tail    3 1.5 1500 100 10
run no_env       3 1.5 800  80  60
run v0.4.4_like  4 1.5 250  60  30

column -t -s $'\t' "$OUT"
