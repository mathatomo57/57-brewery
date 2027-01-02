import { z } from "zod";
import { callGitHub, GitHubError } from "./github-api";

const pageSize = 100;

const PullRequest = z.object({ state: z.string() });
const OpenPullRequest = z.object({
	head: z.object({
		ref: z.string(),
		// Null when the fork has been deleted
		repo: z.object({ full_name: z.string() }).nullable(),
	}),
});
const Reference = z.object({ object: z.object({ sha: z.string() }) });
const Commit = z.object({ sha: z.string(), parents: z.array(z.object({ sha: z.string() })) });
const PullRequestDetail = z.object({
	state: z.string(),
	title: z.string(),
	user: z.object({ login: z.string() }),
	base: z.object({ ref: z.string() }),
	head: z.object({ ref: z.string(), sha: z.string() }),
});
const OpenPull = z.object({ number: z.number(), html_url: z.string() });

export type PullRequestDetail = {
	state: string;
	title: string;
	author: string;
	base: string;
	head: { ref: string; sha: string };
};

export type MergeResult =
	| { state: "merged"; commit: string; parents: Array<string> }
	| { state: "up-to-date" }
	| { state: "conflict" };

// The branches of the open pull requests into `base`, without those from forks
export async function listPullRequestBranches(
	token: string,
	repository: string,
	base: string,
): Promise<Array<string>> {
	const branches: Array<string> = [];

	for (let page = 1; ; page += 1) {
		const pullRequests = await callGitHub(
			token,
			"GET",
			`/repos/${repository}/pulls?state=open&base=${base}&per_page=${pageSize}&page=${page}`,
			z.array(OpenPullRequest),
		);

		for (const { head } of pullRequests) {
			if (head.repo?.full_name.toLowerCase() === repository.toLowerCase()) {
				branches.push(head.ref);
			}
		}

		if (pullRequests.length < pageSize) {
			return branches;
		}
	}
}

export async function isPullRequestOpen(
	token: string,
	repository: string,
	pull: number,
): Promise<boolean> {
	const { state } = await callGitHub(
		token,
		"GET",
		`/repos/${repository}/pulls/${pull}`,
		PullRequest,
	);
	return state === "open";
}

export async function readBranchHead(
	token: string,
	repository: string,
	branch: string,
): Promise<string> {
	const reference = await callGitHub(
		token,
		"GET",
		`/repos/${repository}/git/ref/heads/${branch}`,
		Reference,
	);
	return reference.object.sha;
}

export async function readParents(
	token: string,
	repository: string,
	commit: string,
): Promise<Array<string>> {
	const { parents } = await callGitHub(
		token,
		"GET",
		`/repos/${repository}/git/commits/${commit}`,
		Commit,
	);
	return parents.map(({ sha }) => sha);
}

// Title, author, and branches of a pull request, for deciding whether it
// belongs on the release branch.
export async function readPullRequest(
	token: string,
	repository: string,
	pull: number,
): Promise<PullRequestDetail> {
	const detail = await callGitHub(
		token,
		"GET",
		`/repos/${repository}/pulls/${pull}`,
		PullRequestDetail,
	);
	return {
		state: detail.state,
		title: detail.title,
		author: detail.user.login,
		base: detail.base.ref,
		head: detail.head,
	};
}

// The open pull request from `head` into `base`, if there is one
export async function findOpenPullRequest(
	token: string,
	repository: string,
	{ head, base }: { head: string; base: string },
): Promise<{ number: number; url: string } | undefined> {
	const owner = repository.split("/")[0];
	const pulls = await callGitHub(
		token,
		"GET",
		`/repos/${repository}/pulls?state=open&base=${base}&head=${owner}:${head}`,
		z.array(OpenPull),
	);
	const [pull] = pulls;
	return pull && { number: pull.number, url: pull.html_url };
}

// Creates a branch at an existing commit, without a clone
export async function createBranch(
	token: string,
	repository: string,
	branch: string,
	commit: string,
): Promise<void> {
	await callGitHub(token, "POST", `/repos/${repository}/git/refs`, z.unknown(), {
		ref: `refs/heads/${branch}`,
		sha: commit,
	});
}

// Opens a pull request between two branches that already exist, without
// adding a commit
export async function openBranchPullRequest(
	token: string,
	repository: string,
	options: { head: string; base: string; title: string; body: string },
): Promise<{ number: number; url: string }> {
	const pull = await callGitHub(token, "POST", `/repos/${repository}/pulls`, OpenPull, options);
	return { number: pull.number, url: pull.html_url };
}

// Merges a commit into a branch on GitHub, without a clone
export async function mergeIntoBranch(
	token: string,
	repository: string,
	{ branch, commit, message }: { branch: string; commit: string; message: string },
): Promise<MergeResult> {
	try {
		const merge = await callGitHub(
			token,
			"POST",
			`/repos/${repository}/merges`,
			// The response is empty when the branch already has the commit.
			Commit.nullable(),
			{ base: branch, head: commit, commit_message: message },
		);
		return merge
			? { state: "merged", commit: merge.sha, parents: merge.parents.map(({ sha }) => sha) }
			: { state: "up-to-date" };
	} catch (error) {
		if (error instanceof GitHubError && error.status === 409) {
			return { state: "conflict" };
		}

		throw error;
	}
}
