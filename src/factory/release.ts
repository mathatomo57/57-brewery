import {
	createBranch,
	mergeIntoBranch,
	readBranchHead,
	readPullRequest,
} from "../github/branches";
import { GitHubError } from "../github/github-api";
import { addComment } from "../github/github";
import { mainBranch } from "./merge";
import { createToken, openReleasePullRequest } from "./publish";
import { isReleaseCandidate, releaseBody, releaseBranch, releaseTitle } from "./release-state";

export type ReleaseCandidate = { number: number; commit: string };

const conflictComment =
	"検査は通過しましたが、リリースブランチへの自動マージが衝突したため、リリースPRには含めていません。必要であれば手元でリリースブランチに取り込んでください。";

// Merges a pull request whose checks just succeeded into the release branch,
// creating the branch and its pull request the first time this repository
// needs them. Returns whether it was included.
// See docs/adr/0025-release-train.md.
export async function includeInRelease(
	env: Env,
	repository: string,
	candidate: ReleaseCandidate,
	now: number,
): Promise<boolean> {
	const readToken = await createToken(env, repository, { pull_requests: "read" });
	const pull = await readPullRequest(readToken, repository, candidate.number);

	if (
		pull.state !== "open" ||
		pull.head.sha !== candidate.commit ||
		!isReleaseCandidate(
			{ base: pull.base, headBranch: pull.head.ref, author: pull.author, title: pull.title },
			mainBranch,
		)
	) {
		return false;
	}

	const token = await createToken(env, repository, { contents: "write", pull_requests: "write" });
	await ensureReleaseBranch(token, repository);
	const merge = await mergeIntoBranch(token, repository, {
		branch: releaseBranch,
		commit: candidate.commit,
		message: `Merge #${candidate.number} into ${releaseBranch}`,
	});

	if (merge.state === "conflict") {
		await addComment(token, repository, candidate.number, conflictComment);
		return false;
	}

	await openReleasePullRequest(env, repository, {
		head: releaseBranch,
		base: mainBranch,
		title: releaseTitle(now),
		body: releaseBody,
	});
	return true;
}

async function ensureReleaseBranch(token: string, repository: string): Promise<void> {
	try {
		await readBranchHead(token, repository, releaseBranch);
	} catch (error) {
		if (!(error instanceof GitHubError) || error.status !== 404) {
			throw error;
		}

		const main = await readBranchHead(token, repository, mainBranch);

		try {
			await createBranch(token, repository, releaseBranch, main);
		} catch (creationError) {
			// Another delivery of the same event can create it first.
			if (!(creationError instanceof GitHubError) || creationError.status !== 422) {
				throw creationError;
			}
		}
	}
}
