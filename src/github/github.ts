import { z } from "zod";
import type { ChangedFile } from "../sandbox/changes";
import { callGitHub } from "./github-api";

const GitObject = z.object({ sha: z.string() });
const Commit = z.object({ tree: GitObject });
const PullRequest = z.object({ html_url: z.string(), number: z.number() });

export type PullRequestOptions = {
	token: string;
	repository: string;
	baseBranch: string;
	baseCommit: string;
	branch: string;
	title: string;
	body: string;
	files: Array<ChangedFile>;
};

// Returns the canonical "owner/name" of a github.com URL.
export function parseRepository(url: string): string | undefined {
	const match = /^\/([\w-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(new URL(url).pathname);
	return match ? `${match[1]}/${match[2]}` : undefined;
}

// Commits the files on a new branch and opens a pull request. This runs in
// the Worker, so the sandbox never gets write access to GitHub.
export async function createPullRequest(
	options: PullRequestOptions,
): Promise<{ url: string; number: number; branch: string }> {
	const { baseBranch, baseCommit, branch, title, body, files } = options;

	function call<T>(
		method: "GET" | "POST",
		path: string,
		schema: z.ZodType<T>,
		payload?: object,
	): Promise<T> {
		return callGitHub(
			options.token,
			method,
			`/repos/${options.repository}${path}`,
			schema,
			payload,
		);
	}

	const base = await call("GET", `/git/commits/${baseCommit}`, Commit);
	const entries = [];

	// One at a time, because GitHub limits concurrent writes.
	for (const file of files) {
		if (file.deleted) {
			entries.push({ path: file.path, mode: "100644", type: "blob", sha: null });
			continue;
		}

		const blob = await call("POST", "/git/blobs", GitObject, {
			content: file.content.toBase64(),
			encoding: "base64",
		});
		entries.push({ path: file.path, mode: file.mode, type: "blob", sha: blob.sha });
	}

	const tree = await call("POST", "/git/trees", GitObject, {
		base_tree: base.tree.sha,
		tree: entries,
	});
	const commit = await call("POST", "/git/commits", GitObject, {
		message: title,
		tree: tree.sha,
		parents: [baseCommit],
	});
	await call("POST", "/git/refs", z.unknown(), {
		ref: `refs/heads/${branch}`,
		sha: commit.sha,
	});
	const pullRequest = await call("POST", "/pulls", PullRequest, {
		title,
		body,
		head: branch,
		base: baseBranch,
	});

	return { url: pullRequest.html_url, number: pullRequest.number, branch };
}
