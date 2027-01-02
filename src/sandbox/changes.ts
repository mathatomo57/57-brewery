export type FileMode = "100644" | "100755" | "120000";

export type ChangedPath =
	| { path: string; deleted: true }
	| { path: string; deleted: false; mode: FileMode; blob: string };

export type ChangedFile =
	| { path: string; deleted: true }
	| { path: string; deleted: false; mode: FileMode; content: Uint8Array };

// Recorded right after the clone, before Claude Code can change the repository.
export type Checkout = {
	repository: string;
	branch: string;
	// The changes are compared with this commit.
	commit: string;
	// For a merge, the head of the branch. Then `commit` is the one on main.
	mergeInto?: string;
};

const dependencyFiles = new Set([
	".npmrc",
	".pnpmfile.cjs",
	".yarnrc",
	".yarnrc.yml",
	"bun.lock",
	"bun.lockb",
	"bunfig.toml",
	"npm-shrinkwrap.json",
	"package-lock.json",
	"package.json",
	"pnpm-lock.yaml",
	"pnpm-workspace.yaml",
	"yarn.lock",
]);

// Files that decide which packages run on other computers
export function isDependencyFile(path: string): boolean {
	return dependencyFiles.has(path.slice(path.lastIndexOf("/") + 1).toLowerCase());
}

const rawEntry = /^:\d{6} (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([AMDT])$/;

// Git names objects with SHA-1 (40 digits) or SHA-256 (64 digits), depending
// on the repository.
export function isObjectId(value: string): boolean {
	return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
}

function isFileMode(mode: string): mode is FileMode {
	return mode === "100644" || mode === "100755" || mode === "120000";
}

function isSafePath(path: string): boolean {
	// The decoder replaces bytes that are not UTF-8 with U+FFFD.
	return (
		!path.includes("\uFFFD") &&
		path
			.split("/")
			.every((part) => part !== "" && part !== "." && part !== ".." && !/^\.git$/i.test(part))
	);
}

// Parses `git diff --raw -z --no-renames --no-abbrev`. The output comes from
// the sandbox, so anything unexpected is an error.
export function parseRawDiff(output: string): Array<ChangedPath> {
	const fields = output.split("\0");

	if (fields.pop() !== "" || fields.length % 2 !== 0) {
		throw new Error("Git returned an incomplete list of changes");
	}

	const changes: Array<ChangedPath> = [];

	for (let index = 0; index < fields.length; index += 2) {
		const path = fields[index + 1];
		const match = rawEntry.exec(fields[index]);

		if (!match || !isSafePath(path)) {
			throw new Error(`Unsupported change: ${path}`);
		}

		const [, mode, previous, blob, status] = match;

		if (!isObjectId(previous) || !isObjectId(blob)) {
			throw new Error(`Unsupported object ID: ${path}`);
		}

		if (status === "D") {
			changes.push({ path, deleted: true });
		} else if (isFileMode(mode)) {
			changes.push({ path, deleted: false, mode, blob });
		} else {
			// For example, a submodule
			throw new Error(`Unsupported file mode ${mode}: ${path}`);
		}
	}

	return changes;
}
