import { isDependencyFile } from "../sandbox/changes";
import type { ChangedFile, Checkout } from "../sandbox/changes";
import { addCommit, addLabel, createPullRequest } from "../github/github";
import { createInstallationToken } from "../github/github-app";
import { findRepository } from "../github/repositories";
import { findOpenPullRequest, openBranchPullRequest } from "../github/branches";
import { knowledgePaths } from "./knowledge";
import type { Permissions } from "../github/github-app";

export type PublishResult =
	| { state: "opened"; url: string; number: number; branch: string; commit: string }
	| { state: "refused"; status: 403 | 409; reason: string }
	| { state: "no-changes" }
	| { state: "needs-approval"; paths: Array<string> };

export type CommitResult =
	| { state: "committed"; commit: string }
	| { state: "refused"; status: 403 | 409; reason: string }
	| { state: "no-changes" }
	| { state: "needs-approval"; paths: Array<string> };

const maxQuotedLength = 4000;

export function createToken(
	env: Env,
	repository: string,
	permissions: Permissions,
): Promise<string> {
	return createInstallationToken(
		{ clientId: env.GITHUB_APP_CLIENT_ID, privateKey: env.GITHUB_APP_PRIVATE_KEY },
		repository,
		permissions,
	);
}

// Text from the sandbox goes to GitHub only as a code block. Links, images,
// mentions, and keywords such as "closes" do not work there.
export function quote(text: string, maxLength = maxQuotedLength): string {
	const quoted = text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
	const longestRun = Math.max(0, ...(quoted.match(/`+/g) ?? []).map((run) => run.length));
	const fence = "`".repeat(Math.max(3, longestRun + 1));
	return `${fence}text\n${quoted}\n${fence}`;
}

type Validation =
	| { state: "ok"; paths: Array<string> }
	| { state: "refused"; status: 403 | 409; reason: string }
	| { state: "no-changes" }
	| { state: "needs-approval"; paths: Array<string> };

// Shared by openPullRequest and addFixCommit, so that neither one can skip a check.
function validate(
	env: Env,
	checkout: Checkout,
	files: Array<ChangedFile>,
	allowDependencyChanges: boolean,
): Validation {
	if (findRepository(env, checkout.repository) === undefined) {
		return {
			state: "refused",
			status: 403,
			reason: `Pull requests are limited to ${env.GITHUB_REPOSITORIES}`,
		};
	}

	if (checkout.branch === "HEAD") {
		return { state: "refused", status: 409, reason: "Clone a branch, not a tag" };
	}

	if (files.length === 0) {
		return { state: "no-changes" };
	}

	const paths = files
		.values()
		.map(({ path }) => path)
		.filter((path) => isDependencyFile(path))
		.toArray();

	if (paths.length > 0 && !allowDependencyChanges) {
		return { state: "needs-approval", paths };
	}

	return { state: "ok", paths };
}

// On an issue, it starts the work. The factory puts it on its pull requests, to
// tell them from those of people.
export const factoryLabel = "57-brewer";
export const approvalLabel = "allow-deps";
export const scheduleLabel = "57-brewer:schedule";

// Every pull request goes through these checks.
export async function openPullRequest(
	env: Env,
	{ checkout, files }: { checkout: Checkout; files: Array<ChangedFile> },
	options: { title: string; body: string; branch: string; allowDependencyChanges: boolean },
): Promise<PublishResult> {
	const validation = validate(env, checkout, files, options.allowDependencyChanges);

	if (validation.state !== "ok") {
		return validation;
	}

	const note =
		validation.paths.length > 0
			? `\n\n依存関係のファイルを変更しています。\n\n${quote(validation.paths.join("\n"))}`
			: "";
	const knowledge = knowledgePaths(files);
	const knowledgeNote =
		knowledge.length > 0
			? `\n\n\`docs/\` の文書を変更しています。次の作業から Claude Code が参考にするため、マージの前に内容を確認してください。\n\n${quote(knowledge.join("\n"))}`
			: "";
	const token = await createToken(env, checkout.repository, {
		contents: "write",
		pull_requests: "write",
	});
	const pullRequest = await createPullRequest({
		token,
		repository: checkout.repository,
		baseBranch: checkout.branch,
		baseCommit: checkout.commit,
		branch: options.branch,
		title: options.title,
		body: `${options.body}${note}${knowledgeNote}`,
		files,
	});

	try {
		await addLabel(token, checkout.repository, pullRequest.number, factoryLabel);
	} catch (error) {
		// The pull request exists, so this must not count as a failure.
		console.error("Could not label the pull request", error);
	}

	return { state: "opened", ...pullRequest };
}

// Adds a fix or a merge of main to the branch of a pull request the factory
// already opened.
// Goes through the same checks as openPullRequest.
export async function addFixCommit(
	env: Env,
	{ checkout, files }: { checkout: Checkout; files: Array<ChangedFile> },
	options: { message: string; allowDependencyChanges: boolean },
): Promise<CommitResult> {
	const validation = validate(env, checkout, files, options.allowDependencyChanges);

	if (validation.state !== "ok") {
		return validation;
	}

	const { mergeInto } = checkout;

	if (
		mergeInto !== undefined &&
		files.some((file) => !file.deleted && hasConflictMarkers(file.content))
	) {
		return { state: "refused", status: 409, reason: "Some files still have conflict markers" };
	}

	const commit = await addCommit({
		token: await createToken(env, checkout.repository, { contents: "write" }),
		repository: checkout.repository,
		baseCommit: checkout.commit,
		branch: checkout.branch,
		title: options.message,
		files,
		...(mergeInto === undefined ? null : { parents: [mergeInto, checkout.commit] }),
	});
	return { state: "committed", commit };
}

// Opens a pull request between two branches that already exist, for the
// release branch of docs/adr/0025-release-train.md. There are no new files to
// check for dependency changes, because the commits already went through the
// checks above this one or through the approval they needed.
export async function openReleasePullRequest(
	env: Env,
	repository: string,
	options: { head: string; base: string; title: string; body: string },
): Promise<{ number: number; url: string }> {
	const token = await createToken(env, repository, { pull_requests: "write" });
	const existing = await findOpenPullRequest(token, repository, {
		head: options.head,
		base: options.base,
	});
	return existing ?? openBranchPullRequest(token, repository, options);
}

const decoder = new TextDecoder();

// Whether a file still has the lines that Git puts around both sides
function hasConflictMarkers(content: Uint8Array): boolean {
	const text = decoder.decode(content);
	return /^<{7} /m.test(text) && /^>{7} /m.test(text);
}
