// Starts the merge in the clone, without a commit, and leaves the conflicts in
// the files. The output has the conflicting files, a NUL, and the messages of
// the commits on main that changed them.
export const startMergeScript = `head=$(git rev-parse HEAD)
git -c user.name=agent -c user.email=agent@localhost merge --no-commit --no-ff "$1" >&2
code=$?
[ "$code" -le 1 ] && git rev-parse --verify --quiet MERGE_HEAD >/dev/null || exit 1
files=$(git diff --name-only --diff-filter=U) || exit 1
printf '%s\\0' "$files"
[ -n "$files" ] || exit 0
git diff -z --name-only --diff-filter=U |
	xargs -0 git log --max-count=20 --format='%s%n%n%b' "$head..$1" --`;

// Fails when the merge was aborted. The files would then lack main, and the
// commit would undo its changes without a conflict.
export const mergeKeptScript = `[ "$(git rev-parse --verify --quiet MERGE_HEAD)" = "$1" ] ||
	git merge-base --is-ancestor "$1" HEAD`;
