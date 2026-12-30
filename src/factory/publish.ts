import { isDependencyFile } from "../sandbox/changes";
import type { ChangedFile } from "../sandbox/changes";
import { createPullRequest } from "../github/github";
import { createInstallationToken } from "../github/github-app";
import type { Permissions } from "../github/github-app";

// Recorded right after the clone, before Claude Code can change the repository.
export type Checkout = {
	repository: string;
	branch: string;
	commit: string;
};

export type PublishResult =
	| { state: "opened"; url: string; number: number; branch: string }
	| { state: "refused"; status: 403 | 409; reason: string }
	| { state: "no-changes" }
	| { state: "needs-approval"; paths: Array<string> };

const maxQuotedLength = 4000;

export function createToken(env: Env, permissions: Permissions): Promise<string> {
	return createInstallationToken(
		{ clientId: env.GITHUB_APP_CLIENT_ID, privateKey: env.GITHUB_APP_PRIVATE_KEY },
		env.GITHUB_REPOSITORY,
		permissions,
	);
}

// Text from the sandbox goes to GitHub only as a code block. Links, images,
// mentions, and keywords such as "closes" do not work there.
export function quote(text: string): string {
	const quoted = text.length > maxQuotedLength ? `${text.slice(0, maxQuotedLength)}…` : text;
	const longestRun = Math.max(0, ...(quoted.match(/`+/g) ?? []).map((run) => run.length));
	const fence = "`".repeat(Math.max(3, longestRun + 1));
	return `${fence}text\n${quoted}\n${fence}`;
}

// Every pull request goes through these checks.
export async function openPullRequest(
	env: Env,
	{ checkout, files }: { checkout: Checkout; files: Array<ChangedFile> },
	options: { title: string; body: string; branch: string; allowDependencyChanges: boolean },
): Promise<PublishResult> {
	if (checkout.repository.toLowerCase() !== env.GITHUB_REPOSITORY.toLowerCase()) {
		return {
			state: "refused",
			status: 403,
			reason: `Pull requests are limited to ${env.GITHUB_REPOSITORY}`,
		};
	}

	if (checkout.branch === "HEAD") {
		return { state: "refused", status: 409, reason: "Clone a branch, not a tag" };
	}

	if (files.length === 0) {
		return { state: "no-changes" };
	}

	const paths = files.map(({ path }) => path).filter((path) => isDependencyFile(path));

	if (paths.length > 0 && !options.allowDependencyChanges) {
		return { state: "needs-approval", paths };
	}

	const note =
		paths.length > 0
			? `\n\n依存関係のファイルを変更しています。\n\n${quote(paths.join("\n"))}`
			: "";
	const pullRequest = await createPullRequest({
		// The only place that asks for write access to the code
		token: await createToken(env, { contents: "write", pull_requests: "write" }),
		repository: env.GITHUB_REPOSITORY,
		baseBranch: checkout.branch,
		baseCommit: checkout.commit,
		branch: options.branch,
		title: options.title,
		body: `${options.body}${note}`,
		files,
	});
	return { state: "opened", ...pullRequest };
}
