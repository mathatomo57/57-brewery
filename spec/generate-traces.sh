#!/bin/sh
# Makes spec/traces from spec/issue-job.qnt. Run it after changing the model.
set -eu
cd "$(dirname "$0")"

# The TypeScript backend does not download a binary, unlike the default one.
quint() {
	npx --yes @informalsystems/quint@0.35.1 run issue-job.qnt --main traces \
		--backend typescript --mbt --seed 11 --verbosity 0 "$@"
}

rm -f traces/*.itf.json
quint --step traceStep --n-traces 40 --max-samples 400 --max-steps 40 \
	--out-itf 'traces/{seq}.itf.json'

states="noFailureAfterLastFix noFixAfterReview noCleanMerge noConflictResolved noMergeLimit"

# Finding a state ends with an error, because it counts as a broken invariant.
# So the trace is checked instead.
for state in $states; do
	quint --step directStep --invariant "$state" --max-samples 20000 --max-steps 120 \
		--out-itf "traces/$state.itf.json" >/dev/null 2>&1 &
done
wait
for state in $states; do
	test -s "traces/$state.itf.json"
done
