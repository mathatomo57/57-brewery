import { z } from "zod";
import type { ChangedFile } from "./changes";

const GitObject = z.object({ sha: z.string() });
const Commit = z.object({ tree: GitObject });
const PullRequest = z.object({ html_url: z.string(), number: z.number() });
const ErrorBody = z.object({ message: z.string() });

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

export class GitHubError extends Error {}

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

	async function call<T>(
		method: "GET" | "POST",
		path: string,
		schema: z.ZodType<T>,
		payload?: object,
	): Promise<T> {
		const response = await fetch(`https://api.github.com/repos/${options.repository}${path}`, {
			method,
			redirect: "manual",
			headers: {
				accept: "application/vnd.github+json",
				authorization: `Bearer ${options.token}`,
				"content-type": "application/json",
				// GitHub rejects requests without a user agent.
				"user-agent": "cloudflare-worker",
				"x-github-api-version": "2026-03-10",
			},
			...(payload === undefined ? null : { body: JSON.stringify(payload) }),
		});
		const json = await response.json().catch(() => null);

		if (!response.ok) {
			const error = ErrorBody.safeParse(json);
			throw new GitHubError(
				`GitHub responded with ${response.status} to ${method} ${path}: ${error.success ? error.data.message : "no message"}`,
			);
		}

		return schema.parse(json);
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
