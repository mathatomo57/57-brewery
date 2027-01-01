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
