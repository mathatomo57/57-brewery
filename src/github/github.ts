import { z } from "zod";
import { callGitHub, GitHubError } from "./github-api";

const GitObject = z.object({ sha: z.string() });
const Commit = z.object({ tree: GitObject });
const PullRequest = z.object({ html_url: z.string(), number: z.number() });
const Issue = z.object({ number: z.number(), state: z.string() });

export async function addLabel(
	token: string,
	repository: string,
	number: number,
	label: string,
): Promise<void> {
	await call(token, repository, "POST", `/issues/${number}/labels`, z.unknown(), {
		labels: [label],
	});
}

export async function createIssue(
	token: string,
	repository: string,
	issue: { title: string; body: string; labels: Array<string> },
): Promise<number> {
	return (await call(token, repository, "POST", "/issues", Issue, issue)).number;
}

export async function isIssueOpen(
	token: string,
	repository: string,
	number: number,
): Promise<boolean> {
	try {
		return (await call(token, repository, "GET", `/issues/${number}`, Issue)).state === "open";
	} catch (error) {
		// The issue has been deleted.
		if (error instanceof GitHubError && [404, 410].includes(error.status ?? 0)) {
			return false;
		}

		throw error;
	}
}

export async function closeIssue(token: string, repository: string, number: number): Promise<void> {
	await call(token, repository, "PATCH", `/issues/${number}`, z.unknown(), { state: "closed" });
}

// GitHub uses the same path for issues and pull requests.
export async function addComment(
	token: string,
	repository: string,
	number: number,
	body: string,
): Promise<void> {
	await call(token, repository, "POST", `/issues/${number}/comments`, z.unknown(), { body });
}

export type CommitFile =
	| { path: string; deleted: true }
	| {
			path: string;
			deleted: false;
			mode: "100644" | "100755" | "120000";
			content: Uint8Array;
	  };

export type CommitOptions = {
	token: string;
	repository: string;
	baseCommit: string;
	branch: string;
	title: string;
	files: Array<CommitFile>;
	// The files are compared with baseCommit. A merge has other parents.
	parents?: Array<string>;
};

export type PullRequestOptions = CommitOptions & {
	baseBranch: string;
	body: string;
};

// Returns the canonical "owner/name" of a github.com URL.
export function parseRepository(url: string): string | undefined {
	const match = /^\/([\w-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(new URL(url).pathname);
	return match ? `${match[1]}/${match[2]}` : undefined;
}

function call<T>(
	token: string,
	repository: string,
	method: "GET" | "POST" | "PATCH",
	path: string,
	schema: z.ZodType<T>,
	payload?: object,
): Promise<T> {
	return callGitHub(token, method, `/repos/${repository}${path}`, schema, payload);
}

// Builds a commit, on top of baseCommit, with the given files. Does not move
// any branch; the caller decides which ref to point at the new commit.
async function createCommit(
	options: Omit<CommitOptions, "branch">,
): Promise<{ sha: string }> {
	const { token, repository, baseCommit, title, files, parents = [baseCommit] } = options;
	const base = await call(token, repository, "GET", `/git/commits/${baseCommit}`, Commit);
	const entries = [];

	// One at a time, because GitHub limits concurrent writes.
	for (const file of files) {
		if (file.deleted) {
			entries.push({ path: file.path, mode: "100644", type: "blob", sha: null });
			continue;
		}

		const blob = await call(token, repository, "POST", "/git/blobs", GitObject, {
			content: file.content.toBase64(),
			encoding: "base64",
		});
		entries.push({ path: file.path, mode: file.mode, type: "blob", sha: blob.sha });
	}

	const tree = await call(token, repository, "POST", "/git/trees", GitObject, {
		base_tree: base.tree.sha,
		tree: entries,
	});
	return call(token, repository, "POST", "/git/commits", GitObject, {
		message: title,
		tree: tree.sha,
		parents,
	});
}

// Adds a commit to an existing branch, without overwriting commits that
// someone else may have pushed in the meantime.
export async function addCommit(options: CommitOptions): Promise<string> {
	const { token, repository, branch } = options;
	const commit = await createCommit(options);
	await call(token, repository, "PATCH", `/git/refs/heads/${branch}`, z.unknown(), {
		sha: commit.sha,
		force: false,
	});
	return commit.sha;
}

// Commits the files on a new branch and opens a pull request. This runs in
// the Worker, so the sandbox never gets write access to GitHub.
export async function createPullRequest(
	options: PullRequestOptions,
): Promise<{ url: string; number: number; branch: string; commit: string }> {
	const { token, repository, baseBranch, branch, body, title } = options;
	const commit = await createCommit(options);
	await call(token, repository, "POST", "/git/refs", z.unknown(), {
		ref: `refs/heads/${branch}`,
		sha: commit.sha,
	});
	const pullRequest = await call(token, repository, "POST", "/pulls", PullRequest, {
		title,
		body,
		head: branch,
		base: baseBranch,
	});

	return {
		url: pullRequest.html_url,
		number: pullRequest.number,
		branch,
		commit: commit.sha,
	};
}
