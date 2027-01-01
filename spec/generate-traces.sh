#!/bin/sh
# Makes spec/traces from spec/issue-job.qnt. Run it after changing the model.
set -eu
cd "$(dirname "$0")"

# The TypeScript backend does not download a binary, unlike the default one.
quint() {
	npx --yes @informalsystems/quint@0.35.1 run issue-job.qnt --main traces --step traceStep \
		--backend typescript --mbt --seed 2 --verbosity 0 "$@"
}

rm -f traces/*.itf.json
quint --n-traces 40 --max-samples 400 --max-steps 40 --out-itf 'traces/{seq}.itf.json'

# Finding the state ends with an error, because it counts as a broken
# invariant. So the trace is checked instead.
quint --invariant noFailureAfterLastFix --max-samples 20000 --max-steps 80 \
	--out-itf traces/last-fix.itf.json || true
test -s traces/last-fix.itf.json
