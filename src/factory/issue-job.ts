import { z } from "zod";
import { callGitHub } from "../github/github-api";
import { createToken, quote } from "./publish";

export type IssueRequest = {
	issue: number;
	title: string;
	body: string;
	// Identifies the event, also when GitHub sends it again
	delivery: string;
};

export type IssueJob = IssueRequest & {
	branch: string;
	// "starting" and "publishing" do not repeat. If an alarm finds one of them,
	// the previous alarm was interrupted.
	phase: "queued" | "starting" | "working" | "waiting" | "approved" | "publishing" | "done";
	result?: string;
};

export function buildPrompt({ title, body }: IssueRequest): string {
	return `Resolve the following GitHub issue in the current repository.

- Change only what the issue asks for.
- Leave the changes in the working tree. Do not commit or push. A pull request is created from them.
- If the project has tests or a build, run them when possible.
- End with a short summary of the changes and of what you checked, in the language of the issue.

# ${title}

${body}`;
}

const retryHint = "もう一度実行するには、`agent` ラベルを外してから付け直してください。";

export const comments = {
	started: "作業を始めました。終わったら、このIssueにコメントします。",
	opened: (url: string) => `PRを作成しました: ${url}`,
	noChanges: (result: string) =>
		`作業は終わりましたが、ファイルの変更がなかったため、PRは作成していません。\n\n${quote(result)}\n\n${retryHint}`,
	needsApproval: (paths: Array<string>) =>
		`依存関係のファイルが変わっているため、PRの作成を止めています。\n\n${quote(paths.join("\n"))}\n\n問題がなければ \`allow-deps\` ラベルを付けてください（すでに付いている場合は、外してから付け直してください）。30分ほどたつと変更は消えます。その場合は \`agent\` ラベルも付け直してください。`,
	changesLost: `コンテナが停止し、変更が消えたため、PRを作成できませんでした。${retryHint}`,
	interrupted: `処理が途中で中断しました。PRが作成されていないかを確認してください。${retryHint}`,
	failed: (reason: string) => `作業に失敗しました。\n\n${quote(reason)}\n\n${retryHint}`,
};

export async function commentOnIssue(env: Env, issue: number, body: string): Promise<void> {
	const token = await createToken(env, { issues: "write" });
	await callGitHub(
		token,
		"POST",
		`/repos/${env.GITHUB_REPOSITORY}/issues/${issue}/comments`,
		z.unknown(),
		{ body },
	);
}
