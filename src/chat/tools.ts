import { z } from "zod";
import { ScheduleDraft, WorkDraft } from "../factory/proposal-state";
import type { Draft } from "../factory/proposal-state";
import { createToken } from "../factory/publish";
import { callGitHub, GitHubError } from "../github/github-api";
import { findRepository } from "../github/repositories";
import type { Tool, ToolResult } from "./claude";

// Keeps one result from filling the conversation, which costs money.
const maxResultLength = 20_000;
const maxComments = 30;
// For one answer
const maxDrafts = 3;

const User = z.object({ login: z.string() }).nullable();
const Issue = z.object({
	number: z.number(),
	title: z.string(),
	state: z.string(),
	body: z.string().nullable(),
	user: User,
	labels: z.array(z.object({ name: z.string() })),
	comments: z.number(),
	updated_at: z.string(),
	pull_request: z.object({ merged_at: z.string().nullish() }).optional(),
});
const Comment = z.object({ user: User, created_at: z.string(), body: z.string().nullish() });
const Pull = z.object({
	head: z.object({ ref: z.string(), sha: z.string() }),
	base: z.object({ ref: z.string() }),
});
const Runs = z.object({
	workflow_runs: z.array(
		z.object({ name: z.string().nullish(), status: z.string().nullable(), conclusion: z.string().nullable() }),
	),
});
const File = z.object({ filename: z.string(), status: z.string(), patch: z.string().optional() });
const Tree = z.object({
	truncated: z.boolean(),
	tree: z.array(z.object({ path: z.string(), type: z.string() })),
});
const Content = z.object({ type: z.literal("file"), content: z.string(), encoding: z.literal("base64") });

const repository = z.string().describe("owner/name");
const number = z.number().int().positive().describe("IssueかPRの番号");

type Read = <T>(path: string, schema: z.ZodType<T>) => Promise<T>;

function defineTool<T>(
	description: string,
	input: z.ZodType<T & { repository: string }>,
	run: (read: Read, input: T) => Promise<string>,
) {
	return {
		description,
		input,
		async run(read: Read, value: unknown): Promise<string> {
			const parsed = input.safeParse(value);
			return parsed.success ? run(read, parsed.data) : z.prettifyError(parsed.error);
		},
	};
}

function describeIssue(issue: z.infer<typeof Issue>): string {
	const { number: id, title, state, user, labels, updated_at: updated, pull_request: pull } = issue;
	const status = pull?.merged_at ? "merged" : state;
	const names = labels.map(({ name }) => name).join(", ");
	return `#${id} ${pull ? "PR" : "Issue"} ${status} ${title} (作成者: ${user?.login ?? "不明"}、ラベル: ${names || "なし"}、更新: ${updated})`;
}

// Without this, a path such as "../../issues" would reach another part of the API.
function encodePath(path: string): string {
	const parts = path.split("/").filter((part) => part !== "");

	if (parts.some((part) => part === "." || part === "..")) {
		throw new GitHubError("The path must not contain . or ..");
	}

	return parts.map(encodeURIComponent).join("/");
}

const definitions = {
	list_issues: defineTool(
		"IssueとPRを、更新が新しい順に30件まで一覧する。",
		z.object({ repository, state: z.enum(["open", "closed", "all"]) }),
		async (read, { state }) => {
			const issues = await read(
				`/issues?state=${state}&sort=updated&per_page=30`,
				z.array(Issue),
			);
			return issues.map(describeIssue).join("\n") || "ありません。";
		},
	),
	read_issue: defineTool(
		"IssueかPRの本文とコメントを読む。PRならブランチと検査の結果も返す。作業の経過と結果はコメントに書かれている。",
		z.object({ repository, number }),
		async (read, { number: id }) => {
			const issue = await read(`/issues/${id}`, Issue);
			// Comments are sorted from the oldest, and the newest ones matter most.
			const page = Math.max(1, Math.ceil(issue.comments / maxComments));
			const pages = page > 1 ? [page - 1, page] : [page];
			const comments = (
				await Promise.all(
					pages.map((current) =>
						read(`/issues/${id}/comments?per_page=${maxComments}&page=${current}`, z.array(Comment)),
					),
				)
			)
				.flat()
				.slice(-maxComments);
			const parts = [describeIssue(issue), issue.body ?? ""];

			if (issue.pull_request) {
				const { head, base } = await read(`/pulls/${id}`, Pull);
				const { workflow_runs: runs } = await read(
					`/actions/runs?head_sha=${head.sha}&per_page=10`,
					Runs,
				);
				const results = runs.map((run) => `${run.name}: ${run.conclusion ?? run.status}`);
				parts.push(
					`ブランチ: ${head.ref} → ${base.ref}\n検査: ${results.join("、") || "まだありません"}`,
				);
			}

			for (const { user, created_at: time, body } of comments) {
				parts.push(`コメント ${user?.login ?? "不明"} ${time}\n${body ?? ""}`);
			}

			return parts.join("\n\n");
		},
	),
	read_changes: defineTool(
		"PRで変わったファイルと差分を読む。",
		z.object({ repository, number }),
		async (read, { number: id }) => {
			const files = await read(`/pulls/${id}/files?per_page=100`, z.array(File));
			const list = files.map(({ filename, status }) => `${status} ${filename}`).join("\n");
			const patches = files.map(({ filename, patch }) => `${filename}\n${patch ?? "(差分なし)"}`);
			return [list, ...patches].join("\n\n");
		},
	),
	list_files: defineTool(
		"リポジトリのファイルを一覧する。pathを渡すと、そのフォルダの中だけを返す。",
		z.object({ repository, path: z.string().optional() }),
		async (read, { path = "" }) => {
			const folder = path.replaceAll(/^\/+|\/+$/g, "");
			const { tree, truncated } = await read("/git/trees/HEAD?recursive=1", Tree);
			const paths = tree
				.filter(({ type, path: file }) => type === "blob" && (!folder || file.startsWith(`${folder}/`)))
				.map(({ path: file }) => file);
			return `${paths.join("\n") || "ありません。"}${truncated ? "\n(一部だけです)" : ""}`;
		},
	),
	read_file: defineTool(
		"ファイルを読む。長いファイルの続きは、start_lineを渡して読む。",
		z.object({
			repository,
			path: z.string().min(1),
			branch: z.string().optional().describe("省くと既定のブランチ"),
			start_line: z.number().int().positive().optional(),
		}),
		async (read, { path, branch, start_line: start = 1 }) => {
			const query = branch === undefined ? "" : `?ref=${encodeURIComponent(branch)}`;
			const { content } = await read(`/contents/${encodePath(path)}${query}`, Content);
			const lines = new TextDecoder().decode(Uint8Array.fromBase64(content)).split("\n");
			return lines
				.slice(start - 1)
				.map((line, index) => `${start + index}: ${line}`)
				.join("\n");
		},
	),
};

// These only show a draft to the owner, who decides with a button.
const draftDefinitions = {
	propose_work: {
		description:
			"Claude Codeへの依頼の案を、ボタンと一緒にオーナーに見せる。オーナーがボタンを押すと、Issueが作られて作業が始まる。bodyには、目的、してほしいこと、しないこと、確かめ方を、会話を読んでいない人にも分かるように2,500字以内で書く。",
		input: WorkDraft,
		create: (input: unknown) => {
			const parsed = WorkDraft.safeParse(input);
			return parsed.success
				? { draft: { kind: "work" as const, ...parsed.data } }
				: { error: z.prettifyError(parsed.error) };
		},
	},
	propose_schedule: {
		description:
			"決まった日時に繰り返す作業の案を、ボタンと一緒にオーナーに見せる。オーナーがボタンを押すと、予定が登録される。frequencyは「毎日」「毎週月曜日」「毎月1日」(28日まで)、timeは日本時間で「9:00」の形で書く。taskには毎回することを2,500字以内で書く。作業ではリポジトリの外のサイトに接続できない。",
		input: ScheduleDraft,
		create: (input: unknown) => {
			const parsed = ScheduleDraft.safeParse(input);
			return parsed.success
				? { draft: { kind: "schedule" as const, ...parsed.data } }
				: { error: z.prettifyError(parsed.error) };
		},
	},
};

export const tools: Array<Tool> = Object.entries({ ...definitions, ...draftDefinitions }).map(
	([name, { description, input }]) => ({
		name,
		description,
		input_schema: z.toJSONSchema(input, { io: "input" }),
	}),
);

// Returns the function that Claude's requests go through. The tools only read,
// and only from the repositories of the factory, or add to `drafts`.
export function createToolRunner(
	env: Env,
	drafts: Array<Draft> = [],
): (name: string, input: unknown) => Promise<ToolResult> {
	// One token for each repository
	const tokens = new Map<string, Promise<string>>();

	return async (name, input) => {
		try {
			const definition = Object.entries(definitions).find(([key]) => key === name)?.[1];
			const draftDefinition = Object.entries(draftDefinitions).find(([key]) => key === name)?.[1];
			const requested = z.object({ repository: z.string() }).safeParse(input).data?.repository;
			const target = requested && findRepository(env, requested);

			if (draftDefinition && target) {
				const { draft, error } = draftDefinition.create(input);

				if (!draft) {
					return { content: error, is_error: true };
				}

				if (drafts.length >= maxDrafts) {
					return { content: `一度に見せられる案は${maxDrafts}つまでです。`, is_error: true };
				}

				drafts.push({ ...draft, repository: target });
				return { content: "返事のすぐ下に、案の全文とボタンを表示します。まだ何も始まっていません。" };
			}

			if (!definition || !target) {
				return { content: "この道具かリポジトリは使えません。", is_error: true };
			}

			const token =
				tokens.get(target) ??
				createToken(env, target, {
					actions: "read",
					contents: "read",
					issues: "read",
					pull_requests: "read",
				});
			tokens.set(target, token);
			const result = await definition.run(
				async (path, schema) =>
					callGitHub(await token, "GET", `/repos/${target}${path}`, schema),
				input,
			);
			return {
				content:
					result.length > maxResultLength
						? `${result.slice(0, maxResultLength)}\n(長いため、ここまでを返しました)`
						: result,
			};
		} catch (error) {
			console.error(`The tool ${name} failed`, error);
			const reason = error instanceof GitHubError ? error.message : "読み取れませんでした。";
			return { content: reason, is_error: true };
		}
	};
}
