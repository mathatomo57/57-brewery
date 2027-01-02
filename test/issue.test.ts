import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";
import { sandboxName } from "../src/factory/issue-job";
import type { IssueComment, IssueJob } from "../src/factory/issue-job";
import { scheduleKey } from "../src/factory/schedule";
import type { StoredSchedule } from "../src/factory/schedule-state";
import {
	AgentSandbox,
	approvalDeadlineKey,
	approvalKey,
	jobKey,
	pendingCommentKey,
	savedChangesKey,
	taskDeadlineKey,
} from "../src/factory/agent-sandbox";
import type { EventResult } from "../src/factory/agent-sandbox";
import { startMergeScript } from "../src/sandbox/merge-scripts";
import { releaseBranch } from "../src/factory/release-state";

// vitest.config.ts sets the secret, the owner, and the repository.
const secret = "test-webhook-secret";
const Payload = z.object({ title: z.string().optional(), body: z.string().optional() });
const BlobPayload = z.object({ content: z.string(), encoding: z.literal("base64") });
const realFetch = globalThis.fetch;
const sent: Array<{ path: string; title: string; body: string }> = [];
// The content sent to create a blob, so a test can check that binary content
// survives being saved and read back.
const blobContents: Array<string> = [];
// While "hold", a request for a comment does not get a response.
let commentRequests: "answer" | "hold" | "fail" = "answer";
// What GitHub answers about the branch of the pull request and its merge with main
let branchHead = "s";
let mergeStatus: 201 | 204 | 409 = 204;
let openBranches: Array<string> = [];
// The pull request that a workflow_run success event points at
type CandidatePull = {
	state: string;
	title: string;
	author: string;
	base: string;
	headRef: string;
	sha: string;
};
let candidatePull: CandidatePull = {
	state: "open",
	title: "タイトル",
	author: "someone",
	base: "main",
	headRef: "feature/x",
	sha: "",
};
// Whether GitHub answers that the release branch does not exist yet
let releaseBranchMissing = true;
let existingReleasePull: { number: number; url: string } | undefined;
// octocat/Hello-World has this commit on a branch that is not "test".
const mainCommit = "b1b3f9723831141a31a1a7252a213e216ea76e56";
const mergeCommit = "e".repeat(40);
const commitParents: Array<Array<string>> = [];
const publishedPaths: Array<string> = [];
const TreePayload = z.object({ tree: z.array(z.object({ path: z.string() })) });
const CommitPayload = z.object({ parents: z.array(z.string()) });

type EventOptions = {
	label?: string;
	action?: string;
	sender?: { id: number; type: string };
	author?: { id: number } | null;
	repository?: string;
	state?: string;
	pullRequest?: boolean;
	event?: string;
	delivery?: string;
	body?: string;
};

function payloadFor(issue: number, options: EventOptions): string {
	return JSON.stringify({
		action: options.action ?? "labeled",
		label: { name: options.label ?? "57-brewer" },
		issue: {
			number: issue,
			title: "挨拶を追加する",
			body: options.body ?? "日本語の本文 🎉",
			state: options.state ?? "open",
			user: options.author === undefined ? { id: 1001 } : options.author,
			...(options.pullRequest ? { pull_request: {} } : null),
		},
		repository: { full_name: options.repository ?? "test-owner/test-repo" },
		sender: options.sender ?? { id: 1001, type: "User" },
	});
}

async function sign(payload: string, key = secret): Promise<string> {
	const encoder = new TextEncoder();
	const algorithm = { name: "HMAC", hash: "SHA-256" };
	const hmacKey = await crypto.subtle.importKey("raw", encoder.encode(key), algorithm, false, [
		"sign",
	]);
	const signature = await crypto.subtle.sign("HMAC", hmacKey, encoder.encode(payload));
	return `sha256=${new Uint8Array(signature).toHex()}`;
}

function deliver(payload: string, headers: Record<string, string>): Promise<Response> {
	return exports.default.fetch(
		new Request("https://example.com/github/webhook", { method: "POST", body: payload, headers }),
	);
}

async function label(issue: number, options: EventOptions = {}): Promise<Response> {
	const payload = payloadFor(issue, options);
	return deliver(payload, {
		"x-github-event": options.event ?? "issues",
		"x-github-delivery": options.delivery ?? crypto.randomUUID(),
		"x-hub-signature-256": await sign(payload),
	});
}

const sandboxFor = (issue: number, repository = "test-owner/test-repo") =>
	exports.AgentSandbox.getByName(sandboxName(repository, issue));

function stored<T>(issue: number, key: string): Promise<T | undefined> {
	return runInDurableObject(sandboxFor(issue), (_instance, state) => state.storage.kv.get<T>(key));
}

function isRunning(issue: number): Promise<boolean | undefined> {
	return runInDurableObject(sandboxFor(issue), (_instance, state) => state.container?.running);
}

async function waitForPhase(issue: number, phase: IssueJob["phase"]): Promise<void> {
	await vi.waitFor(async () => expect((await stored<IssueJob>(issue, jobKey))?.phase).toBe(phase), {
		timeout: 30_000,
		interval: 200,
	});
}

// Replaces Claude Code, which hangs, with a result and the given changes.
async function finishTask(
	issue: number,
	script: string,
	isError = false,
	permissionDenials: Array<{ tool_name: string }> = [],
	output?: object,
): Promise<void> {
	const result = JSON.stringify({
		type: "result",
		subtype: "success",
		is_error: isError,
		result: "Done @someone",
		permission_denials: permissionDenials,
		structured_output: output,
	});
	await runInDurableObject(sandboxFor(issue), async (_instance, state) => {
		const process = await state.container?.exec([
			"/bin/sh",
			"-c",
			`kill -s KILL -- -1; sleep 0.3; cd /workspace/repo && ${script}
			printf '%s\\n' "$1" >/workspace/task/stdout.log; echo 0 >/workspace/task/exit-code`,
			"finish",
			result,
		]);
		expect((await process?.output())?.exitCode).toBe(0);
	});
	await runDurableObjectAlarm(sandboxFor(issue));
}

const comments = (issue: number) =>
	sent
		.values()
		.filter(({ path }) => path.endsWith(`/issues/${issue}/comments`))
		.map(({ body }) => body)
		.toArray();
// The fake GitHub gives every pull request this number.
const prComments = () => comments(7);
const notices: Array<string> = [];
const pullRequests = () => sent.filter(({ path }) => path.endsWith("/pulls"));

beforeEach(() => {
	sent.length = 0;
	notices.length = 0;
	blobContents.length = 0;
	commentRequests = "answer";
	branchHead = "s";
	mergeStatus = 204;
	openBranches = [];
	candidatePull = {
		state: "open",
		title: "タイトル",
		author: "someone",
		base: "main",
		headRef: "feature/x",
		sha: fixCommit,
	};
	releaseBranchMissing = true;
	existingReleasePull = undefined;
	commitParents.length = 0;
	publishedPaths.length = 0;
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const request = new Request(input, init);
		const url = new URL(request.url);

		if (url.hostname === "gateway.ai.cloudflare.com") {
			return new Promise<Response>(() => {});
		}

		if (url.hostname === "github.com") {
			// A small public repository stands in for the configured one.
			url.pathname = url.pathname.replace(
				/^\/test-owner\/(test|second)-repo\.git/,
				"/octocat/Hello-World.git",
			);
			const headers = new Headers(request.headers);
			headers.delete("authorization");
			return realFetch(new Request(url, new Request(request, { headers })));
		}

		if (url.hostname === "logs.example") {
			return new Response("lint failed");
		}

		if (url.hostname === "slack.com") {
			notices.push(z.object({ text: z.string() }).parse(await request.json()).text);
			return Response.json({ ok: true });
		}

		if (url.hostname !== "api.github.com") {
			throw new Error(`Unexpected request to ${url.hostname}`);
		}

		if (/\/pulls\/7\/reviews\/[13]$/.test(url.pathname)) {
			return Response.json({ state: "COMMENTED", body: "まとめ" });
		}

		if (/\/pulls\/7\/reviews\/[13]\/comments$/.test(url.pathname)) {
			return Response.json([
				{ path: "README", line: 1, diff_hunk: "@@", body: "正しい指摘" },
				{ path: "README", line: 1, diff_hunk: "@@", body: "間違った指摘" },
			]);
		}

		if (url.pathname.endsWith("/pulls/7/reviews/2")) {
			return Response.json({ state: "COMMENTED", body: "" });
		}

		if (url.pathname.endsWith("/pulls/7/reviews/2/comments")) {
			return Response.json([
				{ path: "README", line: 1, diff_hunk: "@@", body: "返信", in_reply_to_id: 1 },
			]);
		}

		if (request.method === "GET" && /\/pulls\/\d+$/.test(url.pathname)) {
			return Response.json({
				state: candidatePull.state,
				title: candidatePull.title,
				user: { login: candidatePull.author },
				base: { ref: candidatePull.base },
				head: { ref: candidatePull.headRef, sha: candidatePull.sha },
			});
		}

		if (request.method === "GET" && url.pathname.endsWith("/pulls")) {
			if (url.searchParams.has("head")) {
				return Response.json(
					existingReleasePull
						? [{ number: existingReleasePull.number, html_url: existingReleasePull.url }]
						: [],
				);
			}

			const repo = { full_name: "test-owner/test-repo" };
			return Response.json(openBranches.map((ref) => ({ head: { ref, repo } })));
		}

		if (request.method === "GET" && url.pathname.includes("/git/ref/heads/")) {
			if (url.pathname.endsWith(`/${releaseBranch}`) && releaseBranchMissing) {
				return Response.json({ message: "Not Found" }, { status: 404 });
			}

			const sha = url.pathname.endsWith("/main") ? mainCommit : branchHead;
			return Response.json({ object: { sha } });
		}

		if (url.pathname.endsWith("/merges")) {
			sent.push({ path: url.pathname, title: "", body: await request.text() });
			const parents = [{ sha: branchHead }, { sha: mainCommit }];
			return mergeStatus === 204
				? new Response(null, { status: 204 })
				: Response.json(
						mergeStatus === 201 ? { sha: mergeCommit, parents } : { message: "Merge conflict" },
						{ status: mergeStatus },
					);
		}

		if (request.method === "POST" && url.pathname.endsWith("/git/refs")) {
			sent.push({ path: url.pathname, title: "", body: await request.text() });
			return Response.json({}, { status: 201 });
		}

		if (url.pathname.endsWith("/jobs")) {
			return Response.json({
				jobs: [{ id: 1, steps: [{ name: "Run lint", number: 7, conclusion: "failure" }] }],
			});
		}

		if (url.pathname.endsWith("/logs")) {
			return Response.redirect("https://logs.example/1", 302);
		}

		if (request.method !== "GET") {
			const json = await request.json();
			const { title = "", body = "" } = Payload.parse(json);
			sent.push({ path: url.pathname, title, body });

			if (url.pathname.endsWith("/git/blobs")) {
				blobContents.push(BlobPayload.parse(json).content);
			}

			if (url.pathname.endsWith("/git/trees")) {
				publishedPaths.push(...TreePayload.parse(json).tree.map(({ path }) => path));
			}

			if (url.pathname.endsWith("/git/commits")) {
				commitParents.push(CommitPayload.parse(json).parents);
			}

			if (url.pathname.endsWith("/comments")) {
				while (commentRequests === "hold") {
					await scheduler.wait(20);
				}

				if (commentRequests === "fail") {
					return new Response("error", { status: 500 });
				}
			}
		}

		return Response.json({
			id: 1,
			token: "t",
			sha: "s",
			tree: { sha: "s" },
			parents: [],
			state: "open",
			html_url: "https://github.com/test-owner/test-repo/pull/7",
			number: 7,
		});
	});
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("webhook signature", () => {
	it("rejects a missing, wrong, or reused signature", { tags: ["container"] }, async () => {
		const payload = payloadFor(900, {});
		const headers = { "x-github-event": "issues", "x-github-delivery": "1" };
		const otherPayload = await sign(payloadFor(901, {}));

		for (const signature of [
			"",
			"sha256=",
			await sign(payload, "wrong"),
			otherPayload,
			(await sign(payload)).replace("sha256=", ""),
		]) {
			const response = await deliver(payload, { ...headers, "x-hub-signature-256": signature });
			expect(response.status).toBe(401);
		}

		expect(await stored(900, jobKey)).toBeUndefined();
	});

	it("does not accept the API token instead", async () => {
		const response = await deliver(payloadFor(900, {}), {
			authorization: "Bearer test-api-token",
		});
		expect(response.status).toBe(401);
	});

	it("rejects other methods", async () => {
		const response = await exports.default.fetch(new Request("https://example.com/github/webhook"));
		expect(response.status).toBe(405);
	});
});

describe("webhook filter", { tags: ["container"] }, () => {
	it.each<[string, EventOptions]>([
		["another person", { sender: { id: 1002, type: "User" } }],
		["a bot", { sender: { id: 1001, type: "Bot" } }],
		["an issue from another person", { author: { id: 1002 } }],
		["an issue from a deleted account", { author: null }],
		["an approval on an issue from another person", { label: "allow-deps", author: { id: 1002 } }],
		["another repository", { repository: "test-owner/other" }],
		["a closed issue", { state: "closed" }],
		["a pull request", { pullRequest: true }],
		["another label", { label: "bug" }],
		["a removed label", { action: "unlabeled" }],
		["another action", { action: "opened" }],
		["another event", { event: "ping" }],
		["an approval from another person", { label: "allow-deps", sender: { id: 2, type: "User" } }],
	])("ignores %s", async (_description, options) => {
		const response = await label(910, options);
		expect(response.status).toBe(200);
		expect(await response.text()).toBe("Ignored");
		expect(await stored(910, jobKey)).toBeUndefined();
		expect(await stored(910, approvalKey)).toBeUndefined();
	});

	it("records and removes an approval", async () => {
		await label(911, { label: "allow-deps" });
		expect(await stored(911, approvalKey)).toBe(true);
		await label(911, { label: "allow-deps", action: "unlabeled" });
		expect(await stored(911, approvalKey)).toBeUndefined();
	});
});

const storedSchedule = (issue: number) =>
	runInDurableObject(
		exports.Schedule.getByName(sandboxName("test-owner/test-repo", issue)),
		(_instance, state) => state.storage.kv.get<StoredSchedule>(scheduleKey),
	);

describe("webhook for schedules", { tags: ["container"] }, () => {
	const body =
		"### 頻度\n\n毎日\n\n### 時刻\n\n9:00\n\n### 頼みたいこと\n\n文書を直してください。";
	const scheduleLabel = "57-brewer:schedule";
	it.each<[string, EventOptions]>([
		["an issue from another person", { author: { id: 1002 } }],
		["a label from another person", { sender: { id: 1002, type: "User" } }],
		["a label from a bot", { sender: { id: 1001, type: "Bot" } }],
		["another repository", { repository: "test-owner/other" }],
		["a closed issue", { state: "closed" }],
	])("ignores %s", async (_description, options) => {
		const response = await label(920, { label: scheduleLabel, body, ...options });
		expect(await response.text()).toBe("Ignored");
		expect(await storedSchedule(920)).toBeUndefined();
	});

	it.each<[string, EventOptions]>([
		["the label is removed", { label: scheduleLabel, action: "unlabeled" }],
		["the issue is closed", { action: "closed", state: "closed" }],
		["the issue is deleted", { action: "deleted" }],
	])("registers a schedule and stops when %s", async (_description, options) => {
		expect((await label(921, { label: scheduleLabel, body })).status).toBe(202);
		expect((await storedSchedule(921))?.request.task).toBe("文書を直してください。");
		// Anyone who can do this may stop it.
		await label(921, { sender: { id: 1002, type: "User" }, ...options });
		expect(await storedSchedule(921)).toBeUndefined();
	});

	it.each([
		["a schedule", 922, { scheduled: true }],
		["a proposal", 923, { proposed: true, slackThread: "1.1" }],
	])("accepts labels from the owner on an issue that %s created", async (_source, issue, origin) => {
		const author = { id: 9999 };
		const job = jobFor(issue, { branch: `agent/issue-${issue}-abcdef12`, lastCommit: fixCommit });
		await seedJob(issue, { ...job, ...origin });
		await label(issue, { label: "allow-deps", author, sender: { id: 1002, type: "User" } });
		expect(await stored(issue, approvalKey)).toBeUndefined();
		await label(issue, { label: "allow-deps", author });
		expect(await stored(issue, approvalKey)).toBe(true);

		// The text of the event is different, because anyone could have edited it.
		const startIssue = vi.spyOn(AgentSandbox.prototype, "startIssue").mockResolvedValue("started");
		await label(issue, { author, delivery: "again" });
		expect(startIssue).toHaveBeenCalledExactlyOnceWith({
			repository: "test-owner/test-repo",
			issue,
			title: "タイトル",
			body: "本文",
			delivery: "again",
			...origin,
		});
	});
});

type WorkflowRunOptions = {
	action?: string;
	conclusion?: string | null;
	event?: string;
	path?: string;
	repository?: string;
	headRepository?: { full_name: string } | null;
	headBranch?: string;
	headSha?: string;
	pullNumbers?: Array<number>;
};

const fixCommit = "b3cbd5bbd7e81436d2eee04537ea2b4c0cad4cdf";

function workflowRunPayloadFor(options: WorkflowRunOptions): string {
	return JSON.stringify({
		action: options.action ?? "completed",
		workflow_run: {
			id: 42,
			event: options.event ?? "pull_request",
			path: options.path ?? ".github/workflows/check.yml",
			conclusion: options.conclusion === undefined ? "failure" : options.conclusion,
			head_branch: options.headBranch ?? "agent/issue-930-abcdef12",
			head_sha: options.headSha ?? fixCommit,
			head_repository:
				options.headRepository === undefined
					? { full_name: options.repository ?? "test-owner/test-repo" }
					: options.headRepository,
			pull_requests: (options.pullNumbers ?? [960]).map((number) => ({ number })),
		},
		repository: { full_name: options.repository ?? "test-owner/test-repo" },
	});
}

async function workflowRun(options: WorkflowRunOptions = {}): Promise<Response> {
	const payload = workflowRunPayloadFor(options);
	return deliver(payload, {
		"x-github-event": "workflow_run",
		"x-github-delivery": crypto.randomUUID(),
		"x-hub-signature-256": await sign(payload),
	});
}

function jobFor(
	issue: number,
	overrides: { branch: string; lastCommit: string; phase?: IssueJob["phase"] },
): IssueJob {
	return {
		repository: "test-owner/test-repo",
		issue,
		title: "タイトル",
		body: "本文",
		delivery: "delivery",
		kind: "create",
		phase: "done",
		fixAttempts: 0,
		prUrl: "https://github.com/test-owner/test-repo/pull/7",
		...overrides,
	};
}

async function seedJob(issue: number, job: IssueJob): Promise<void> {
	await runInDurableObject(sandboxFor(issue), (_instance, state) =>
		state.storage.kv.put(jobKey, job),
	);
}

describe("workflow_run webhook filter", () => {
	it.each<[string, WorkflowRunOptions]>([
		["another action", { action: "in_progress" }],
		["a conclusion that is neither a failure nor a success", { conclusion: "cancelled" }],
		["another triggering event", { event: "push" }],
		["another workflow file", { path: ".github/workflows/other.yml" }],
		["another repository", { repository: "test-owner/other" }],
		["a pull request from a fork", { headRepository: { full_name: "someone/test-repo" } }],
		["a pull request from a deleted fork", { headRepository: null }],
		["a branch that is not an agent branch", { headBranch: "main" }],
		["a branch with a short hex suffix", { headBranch: "agent/issue-930-abcdef1" }],
	])("ignores %s before reaching the sandbox", async (_description, options) => {
		const response = await workflowRun(options);
		expect(response.status).toBe(200);
		expect(await response.text()).toBe("Ignored");
	});

	it("ignores a commit that the factory did not make last", { tags: ["container"] }, async () => {
		await seedJob(
			931,
			jobFor(931, { branch: "agent/issue-931-aaaaaaaa", lastCommit: "a".repeat(40) }),
		);
		const response = await workflowRun({
			headBranch: "agent/issue-931-aaaaaaaa",
			headSha: "b".repeat(40),
		});
		expect(response.status).toBe(202);
		expect(await response.text()).toBe("ignored");
		expect((await stored<IssueJob>(931, jobKey))?.fixAttempts).toBe(0);
	});

	it("records a run for a job that has not finished", { tags: ["container"] }, async () => {
		await seedJob(
			932,
			jobFor(932, { branch: "agent/issue-932-aaaaaaaa", lastCommit: fixCommit, phase: "working" }),
		);
		const response = await workflowRun({
			headBranch: "agent/issue-932-aaaaaaaa",
			headSha: fixCommit,
		});
		expect(response.status).toBe(202);
		expect(await response.text()).toBe("recorded");
	});
});

const refs = () => sent.filter(({ path }) => path.endsWith("/git/refs"));

describe("workflow_run success webhook (release)", () => {
	it("merges a pull request that passed the checks into the release branch", async () => {
		const response = await workflowRun({ conclusion: "success" });
		expect(response.status).toBe(202);
		expect(await response.text()).toBe("Included");
		expect(refs().map(({ body }) => body)).toEqual([
			JSON.stringify({ ref: `refs/heads/${releaseBranch}`, sha: mainCommit }),
		]);
		expect(merges().map(({ body }) => body)).toEqual([
			JSON.stringify({ base: releaseBranch, head: fixCommit, commit_message: "Merge #960 into release" }),
		]);
		expect(pullRequests()).toHaveLength(1);
		expect(pullRequests()[0]?.title).toMatch(/^Release \d{4}-\d{2}-\d{2}$/);
	});

	it("does not create the release branch again when it already exists", async () => {
		releaseBranchMissing = false;
		await workflowRun({ conclusion: "success" });
		expect(refs()).toEqual([]);
	});

	it("does not open another release pull request when one is already open", async () => {
		existingReleasePull = { number: 20, url: "https://github.com/test-owner/test-repo/pull/20" };
		await workflowRun({ conclusion: "success" });
		expect(pullRequests()).toEqual([]);
	});

	it.each<[string, Partial<CandidatePull>]>([
		["a pull request into another branch", { base: "other" }],
		["the release branch's own pull request", { headRef: releaseBranch }],
		["a pull request that is no longer open", { state: "closed" }],
	])("ignores %s", async (_description, overrides) => {
		candidatePull = { ...candidatePull, ...overrides };
		const response = await workflowRun({ conclusion: "success" });
		expect(response.status).toBe(200);
		expect(await response.text()).toBe("Ignored");
		expect(refs()).toEqual([]);
	});

	it("ignores an event for a commit that is no longer the head of the pull request", async () => {
		const response = await workflowRun({ conclusion: "success", headSha: "a".repeat(40) });
		expect(response.status).toBe(200);
		expect(await response.text()).toBe("Ignored");
	});

	it("ignores a major dependabot update", async () => {
		candidatePull = {
			...candidatePull,
			author: "dependabot[bot]",
			title: "Bump axios from 1.2.3 to 2.0.0",
		};
		const response = await workflowRun({ conclusion: "success" });
		expect(await response.text()).toBe("Ignored");
		expect(refs()).toEqual([]);
	});

	it.each(["Bump axios from 1.2.3 to 1.3.0", "Bump the packages group with 3 updates"])(
		"includes a minor or patch dependabot update: %s",
		async (title) => {
			candidatePull = { ...candidatePull, author: "dependabot[bot]", title };
			const response = await workflowRun({ conclusion: "success" });
			expect(await response.text()).toBe("Included");
		},
	);

	it("comments on the pull request and does not open the release pull request on a conflict", async () => {
		mergeStatus = 409;
		const response = await workflowRun({ conclusion: "success" });
		expect(await response.text()).toBe("Ignored");
		expect(comments(960)).toEqual([
			"検査は通過しましたが、リリースブランチへの自動マージが衝突したため、リリースPRには含めていません。必要であれば手元でリリースブランチに取り込んでください。",
		]);
		expect(pullRequests()).toEqual([]);
	});
});

type PushOptions = { ref?: string; deleted?: boolean; repository?: string; key?: string };

async function push(options: PushOptions = {}): Promise<Response> {
	const payload = JSON.stringify({
		ref: options.ref ?? "refs/heads/main",
		deleted: options.deleted ?? false,
		repository: { full_name: options.repository ?? "test-owner/test-repo" },
	});
	return deliver(payload, {
		"x-github-event": "push",
		"x-github-delivery": crypto.randomUUID(),
		"x-hub-signature-256": await sign(payload, options.key),
	});
}

const merges = () => sent.filter(({ path }) => path.endsWith("/merges"));

describe("push webhook", () => {
	it.each<[string, PushOptions]>([
		["another branch", { ref: "refs/heads/other" }],
		["a tag", { ref: "refs/tags/main" }],
		["a deleted branch", { deleted: true }],
		["another repository", { repository: "test-owner/other" }],
	])("ignores %s", async (_description, options) => {
		const response = await push(options);
		expect(response.status).toBe(200);
		expect(await response.text()).toBe("Ignored");
	});

	it("rejects a wrong signature", async () => {
		expect((await push({ key: "wrong" })).status).toBe(401);
	});

	it(
		"merges main into the pull requests of the factory only",
		{ tags: ["container"] },
		async () => {
			const branch = "agent/issue-950-aaaaaaaa";
			await seedJob(950, jobFor(950, { branch, lastCommit: fixCommit }));
			await seedJob(
				951,
				jobFor(951, { branch: "agent/issue-951-aaaaaaaa", lastCommit: fixCommit }),
			);
			openBranches = [branch, "agent/issue-951-bbbbbbbb", "feature/by-a-person"];
			branchHead = fixCommit;
			mergeStatus = 201;

			expect((await push()).status).toBe(202);
			await vi.waitFor(async () =>
				expect(await stored<IssueJob>(950, jobKey)).toMatchObject({
					phase: "done",
					lastCommit: mergeCommit,
				}),
			);
			expect(merges().map(({ body }) => body)).toEqual([
				JSON.stringify({
					base: branch,
					head: mainCommit,
					commit_message: "Merge main for #950",
				}),
			]);
			expect(comments(950)).toEqual([]);
			expect(prComments()).toEqual([]);
			expect(await isRunning(950)).toBe(false);
			expect((await stored<IssueJob>(951, jobKey))?.lastCommit).toBe(fixCommit);
		},
	);
});

type ReviewOptions = {
	action?: string;
	state?: string;
	sender?: { id: number; type: string };
	pullState?: string;
	branch?: string;
	headRepository?: { full_name: string } | null;
	repository?: string;
};

async function submitReview(options: ReviewOptions = {}): Promise<Response> {
	const repository = { full_name: options.repository ?? "test-owner/test-repo" };
	const payload = JSON.stringify({
		action: options.action ?? "submitted",
		review: { id: 1, state: options.state ?? "changes_requested" },
		pull_request: {
			number: 7,
			state: options.pullState ?? "open",
			head: {
				ref: options.branch ?? "agent/issue-940-abcdef12",
				repo: options.headRepository === undefined ? repository : options.headRepository,
			},
		},
		repository,
		sender: options.sender ?? { id: 1001, type: "User" },
	});
	return deliver(payload, {
		"x-github-event": "pull_request_review",
		"x-github-delivery": crypto.randomUUID(),
		"x-hub-signature-256": await sign(payload),
	});
}

describe("pull_request_review webhook filter", () => {
	it.each<[string, ReviewOptions]>([
		["a comment from the owner", { state: "commented" }],
		["an approval", { state: "approved" }],
		["another person", { sender: { id: 1002, type: "User" } }],
		["a person with the ID of a bot", { sender: { id: 2001, type: "User" } }],
		["another bot", { sender: { id: 2003, type: "Bot" } }],
		["an approval from a bot", { state: "approved", sender: { id: 2001, type: "Bot" } }],
		["another action", { action: "dismissed" }],
		["a closed pull request", { pullState: "closed" }],
		["a pull request from a fork", { headRepository: { full_name: "someone/test-repo" } }],
		["a pull request from a deleted fork", { headRepository: null }],
		["a branch that is not an agent branch", { branch: "main" }],
		["another repository", { repository: "test-owner/other" }],
	])("ignores %s before reaching the sandbox", async (_description, options) => {
		const response = await submitReview(options);
		expect(response.status).toBe(200);
		expect(await response.text()).toBe("Ignored");
	});

	it.each<[string, number, ReviewOptions]>([
		["a request from the owner", 940, { state: "CHANGES_REQUESTED" }],
		["a comment from a bot", 941, { state: "commented", sender: { id: 2001, type: "Bot" } }],
		["a request from another bot", 942, { sender: { id: 2002, type: "Bot" } }],
	])("records %s", { tags: ["container"] }, async (_description, issue, options) => {
		const branch = `agent/issue-${issue}-abcdef12`;
		await seedJob(issue, jobFor(issue, { branch, lastCommit: fixCommit, phase: "waiting" }));
		const response = await submitReview({ ...options, branch });
		expect(response.status).toBe(202);
		expect(await response.text()).toBe("recorded");
		expect((await stored<IssueJob>(issue, jobKey))?.waitingReviews).toEqual([{ id: 1, pull: 7 }]);
	});
});

// These tests clone a small public repository into a real container.
describe("work on an issue", { tags: ["container"] }, () => {
	it("waits for approval of dependency changes, then opens a pull request", async () => {
		const first = await label(1, { delivery: "delivery-1" });
		expect(first.status).toBe(202);
		expect(await first.text()).toBe("started");
		expect(await (await label(1)).text()).toBe("ignored");
		await waitForPhase(1, "working");
		expect(comments(1)).toHaveLength(1);

		// logo.png is not text, to check that its exact bytes survive being saved.
		await finishTask(
			1,
			"echo '{}' >package.json\nprintf '\\211PNG\\015\\012\\032\\012\\000\\001\\376\\377' >logo.png",
		);
		await waitForPhase(1, "waiting");
		expect(comments(1)).toHaveLength(2);
		expect(comments(1)[1]).toContain("package.json");
		expect(pullRequests()).toHaveLength(0);
		// The approval can take a long time to arrive, so the container is
		// stopped while waiting for it; the changes are saved instead.
		expect(await isRunning(1)).toBe(false);
		expect(await stored(1, savedChangesKey)).toBeDefined();
		expect(await (await label(1, { delivery: "delivery-1" })).text()).toBe("ignored");

		await label(1, { label: "allow-deps" });
		await waitForPhase(1, "done");
		await vi.waitFor(() => expect(comments(1)).toHaveLength(3));
		// The pull request is made from the saved changes, without starting the container.
		expect(await isRunning(1)).toBe(false);
		expect(pullRequests()).toHaveLength(1);
		expect(pullRequests()[0].title).toBe("挨拶を追加する");
		expect(pullRequests()[0].body).toContain("Closes #1\n\n```text\nDone @someone\n```");
		expect(comments(1)[2]).toContain("https://github.com/test-owner/test-repo/pull/7");
		// Only these two needed the owner. The notices leave out the result of the task.
		await vi.waitFor(() => expect(notices).toHaveLength(2));
		expect(notices[0]).toContain("承認が必要です");
		expect(notices[1]).toContain("<https://github.com/test-owner/test-repo/pull/7|");
		expect(notices.join()).not.toContain("Done");
		expect(await stored(1, approvalKey)).toBeUndefined();
		expect(await stored(1, savedChangesKey)).toBeUndefined();

		const logoBytes = new Uint8Array([
			0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0xfe, 0xff,
		]);
		expect(
			blobContents.some((content) => {
				const bytes = Uint8Array.fromBase64(content);
				return bytes.length === logoBytes.length && bytes.every((byte, i) => byte === logoBytes[i]);
			}),
		).toBe(true);
	}, 60_000);

	it("opens a pull request at once when the approval came first", async () => {
		await label(2, { label: "allow-deps" });
		await label(2);
		await waitForPhase(2, "working");
		await finishTask(2, "echo '{}' >package.json");
		await waitForPhase(2, "done");
		expect(pullRequests()).toHaveLength(1);
	}, 60_000);

	it("reports a failed task and a task without changes", async () => {
		await label(3);
		await waitForPhase(3, "working");
		await finishTask(3, "true", true);
		await waitForPhase(3, "done");
		await vi.waitFor(() => expect(comments(3).at(-1)).toContain("作業に失敗しました"));
		expect(await isRunning(3)).toBe(false);

		await label(3);
		await waitForPhase(3, "working");
		await finishTask(3, "true");
		await waitForPhase(3, "done");
		await vi.waitFor(() => expect(comments(3).at(-1)).toContain("ファイルの変更がなかった"));
		expect(await isRunning(3)).toBe(false);
		expect(pullRequests()).toHaveLength(0);
	}, 60_000);

	it("reports denied operations in the pull request body, grouped by tool and counted", async () => {
		await label(13);
		await waitForPhase(13, "working");
		await finishTask(13, "echo '{}' >package.json", false, [
			{ tool_name: "Bash" },
			{ tool_name: "Bash" },
			{ tool_name: "Write" },
		]);
		await waitForPhase(13, "waiting");
		await label(13, { label: "allow-deps" });
		await waitForPhase(13, "done");
		await vi.waitFor(() => expect(pullRequests()).toHaveLength(1));
		expect(pullRequests()[0].body).toContain("auto mode");
		expect(pullRequests()[0].body).toContain("Bash: 2件");
		expect(pullRequests()[0].body).toContain("Write: 1件");
	}, 60_000);

	it("does not mention denied operations when there were none", async () => {
		await label(14);
		await waitForPhase(14, "working");
		await finishTask(14, "echo '{}' >package.json");
		await waitForPhase(14, "waiting");
		await label(14, { label: "allow-deps" });
		await waitForPhase(14, "done");
		await vi.waitFor(() => expect(pullRequests()).toHaveLength(1));
		expect(pullRequests()[0].body).not.toContain("auto mode");
	}, 60_000);

	it("reports denied operations in an issue comment when no pull request is made", async () => {
		await label(15);
		await waitForPhase(15, "working");
		await finishTask(15, "true", false, [{ tool_name: "Bash" }]);
		await waitForPhase(15, "done");
		await vi.waitFor(() => expect(comments(15).at(-1)).toContain("ファイルの変更がなかった"));
		expect(comments(15).at(-1)).toContain("auto mode");
		expect(comments(15).at(-1)).toContain("Bash: 1件");
	}, 60_000);

	it("keeps the same issue number of two repositories apart", async () => {
		const second = sandboxFor(16, "test-owner/second-repo");
		await label(16, { repository: "Test-Owner/Second-Repo" });
		await vi.waitFor(
			async () =>
				expect(
					await runInDurableObject(
						second,
						(_instance, state) => state.storage.kv.get<IssueJob>(jobKey)?.phase,
					),
				).toBe("working"),
			{ timeout: 30_000, interval: 200 },
		);
		expect(await stored(16, jobKey)).toBeUndefined();

		await runInDurableObject(second, async (_instance, state) => {
			const process = await state.container?.exec([
				"/bin/sh",
				"-c",
				`kill -s KILL -- -1; sleep 0.3; echo hi >/workspace/repo/new.txt
				printf '%s\\n' "$1" >/workspace/task/stdout.log; echo 0 >/workspace/task/exit-code`,
				"finish",
				JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Done" }),
			]);
			expect((await process?.output())?.exitCode).toBe(0);
		});
		await runDurableObjectAlarm(second);
		await vi.waitFor(() => expect(comments(16)).toHaveLength(2));
		expect(pullRequests().map(({ path }) => path)).toEqual(["/repos/test-owner/second-repo/pulls"]);
		// Nothing goes to the other repository.
		expect(sent.filter(({ path }) => path.includes("test-repo"))).toHaveLength(0);
	}, 60_000);

	it("reports lost changes and keeps the approval for the next run", async () => {
		await label(4);
		await waitForPhase(4, "working");
		await finishTask(4, "echo '{}' >package.json");
		await waitForPhase(4, "waiting");
		// The container is already stopped; losing the saved changes themselves
		// is what makes the pull request impossible.
		await runInDurableObject(sandboxFor(4), (_instance, state) =>
			state.storage.kv.delete(savedChangesKey),
		);
		await label(4, { label: "allow-deps" });
		await waitForPhase(4, "done");
		await vi.waitFor(() => expect(comments(4).at(-1)).toContain("保存した変更が見つからない"));
		expect(await stored(4, approvalKey)).toBe(true);
	}, 60_000);

	it("stops the container when the time limit is reached", async () => {
		await label(6);
		await waitForPhase(6, "working");
		await runInDurableObject(sandboxFor(6), (_instance, state) => {
			state.storage.kv.put(taskDeadlineKey, Date.now() - 1);
		});
		await runDurableObjectAlarm(sandboxFor(6));
		await waitForPhase(6, "done");
		await vi.waitFor(() => expect(comments(6).at(-1)).toContain("stopped after 30 minutes"));
		expect(await isRunning(6)).toBe(false);
	}, 60_000);

	it("keeps the saved changes while the approval deadline has not passed, and deletes them after", async () => {
		await label(11);
		await waitForPhase(11, "working");
		await finishTask(11, "echo '{}' >package.json");
		await waitForPhase(11, "waiting");
		expect(await stored(11, savedChangesKey)).toBeDefined();

		// The alarm firing before the deadline must not delete anything.
		await runDurableObjectAlarm(sandboxFor(11));
		expect((await stored<IssueJob>(11, jobKey))?.phase).toBe("waiting");
		expect(await stored(11, savedChangesKey)).toBeDefined();
		expect(comments(11)).toHaveLength(2);

		await runInDurableObject(sandboxFor(11), (_instance, state) => {
			state.storage.kv.put(approvalDeadlineKey, Date.now() - 1);
		});
		await runDurableObjectAlarm(sandboxFor(11));
		await waitForPhase(11, "done");
		expect(await stored(11, savedChangesKey)).toBeUndefined();
		await vi.waitFor(() => expect(comments(11).at(-1)).toContain("削除しました"));
		expect(pullRequests()).toHaveLength(0);
	}, 60_000);

	it("ends a job that waits without a deadline", async () => {
		const job = jobFor(12, { branch: "agent/issue-12-aaaaaaaa", lastCommit: fixCommit });
		await seedJob(12, { ...job, phase: "waiting" });
		await runInDurableObject(sandboxFor(12), (_instance, state) =>
			state.storage.setAlarm(Date.now() + 60_000),
		);
		await runDurableObjectAlarm(sandboxFor(12));
		expect((await stored<IssueJob>(12, jobKey))?.phase).toBe("done");
	});

	it("reports work that was interrupted and does not repeat it", async () => {
		await runInDurableObject(sandboxFor(5), async (_instance, state) => {
			state.storage.kv.put(jobKey, {
				repository: "test-owner/test-repo",
				issue: 5,
				title: "",
				body: "",
				delivery: "1",
				branch: "agent/x",
				kind: "create",
				phase: "publishing",
				fixAttempts: 0,
			} satisfies IssueJob);
			await state.storage.setAlarm(Date.now() + 60_000);
		});
		await runDurableObjectAlarm(sandboxFor(5));
		await waitForPhase(5, "done");
		await vi.waitFor(() => expect(comments(5)).toHaveLength(1));
		expect(comments(5)[0]).toContain("途中で中断しました");
		expect(pullRequests()).toHaveLength(0);
	});
});

const alarmOf = (issue: number) =>
	runInDurableObject(sandboxFor(issue), (_instance, state) => state.storage.getAlarm());

// These tests start from the state that a restart leaves, or hold the request
// for a comment and look at what a restart at that moment would leave.
describe("comments across a restart", { tags: ["container"] }, () => {
	const base = { branch: "agent/issue-1-aaaaaaaa", lastCommit: fixCommit };
	const changes = (path: string) => ({
		checkout: { repository: "test-owner/test-repo", branch: "main", commit: fixCommit },
		files: [{ path, deleted: false, mode: "100644", content: new Uint8Array([10]) }],
	});

	async function seed(
		issue: number,
		phase: IssueJob["phase"],
		values: Record<string, string | number | boolean | ReturnType<typeof changes>>,
	): Promise<void> {
		await runInDurableObject(sandboxFor(issue), async (_instance, state) => {
			state.storage.kv.put(jobKey, jobFor(issue, { ...base, phase }));
			for (const [key, value] of Object.entries(values)) {
				state.storage.kv.put(key, value);
			}
			await state.storage.setAlarm(Date.now());
		});
	}

	it("sends the saved result once", async () => {
		await seed(20, "done", { [pendingCommentKey]: "結果" });
		await vi.waitFor(async () => expect(await stored(20, pendingCommentKey)).toBeUndefined());
		await runDurableObjectAlarm(sandboxFor(20));
		expect(comments(20)).toEqual(["結果"]);
	});

	it("sends the saved request for approval and keeps the deadline", async () => {
		const deadline = Date.now() + 60 * 60 * 1000;
		await seed(21, "waiting", {
			[pendingCommentKey]: "承認の依頼",
			[approvalDeadlineKey]: deadline,
		});
		await vi.waitFor(async () => expect(await alarmOf(21)).toBe(deadline));
		expect(comments(21)).toEqual(["承認の依頼"]);
		expect((await stored<IssueJob>(21, jobKey))?.phase).toBe("waiting");
	});

	it("sends the saved result and then starts the next run", async () => {
		await seed(22, "queued", { [pendingCommentKey]: "前の結果" });
		await waitForPhase(22, "working");
		expect(comments(22)[0]).toBe("前の結果");
		expect(comments(22)[1]).toContain("作業を始めました");
	}, 60_000);

	it("sends the saved request for approval and then opens the pull request", async () => {
		await seed(23, "approved", {
			[pendingCommentKey]: "承認の依頼",
			[approvalKey]: true,
			[savedChangesKey]: changes("package.json"),
		});
		await vi.waitFor(() => expect(comments(23)).toHaveLength(2));
		expect(comments(23)[0]).toBe("承認の依頼");
		expect(comments(23)[1]).toContain("PRを作成しました");
		expect(pullRequests()).toHaveLength(1);
	});

	it("gives up after three failures", async () => {
		commentRequests = "fail";
		await seed(24, "done", { [pendingCommentKey]: "結果" });
		await vi.waitFor(async () => expect(await stored(24, pendingCommentKey)).toBeUndefined(), {
			timeout: 15_000,
			interval: 200,
		});
		expect(comments(24)).toHaveLength(3);
	}, 20_000);

	it.each([
		{ issue: 25, path: "new.txt", phase: "merging", text: "PRを作成しました" },
		{ issue: 26, path: "package.json", phase: "waiting", text: "package.json" },
	])("saves the comment and an alarm together with $phase", async ({ issue, path, phase, text }) => {
		commentRequests = "hold";
		await seed(issue, "approved", { [savedChangesKey]: changes(path) });
		await vi.waitFor(() => expect(comments(issue)).toHaveLength(1));
		expect((await stored<IssueJob>(issue, jobKey))?.phase).toBe(phase);
		expect((await stored<IssueComment>(issue, pendingCommentKey))?.text).toContain(text);
		const alarm = await alarmOf(issue);
		expect(alarm).not.toBeNull();
		expect(alarm).toBeLessThanOrEqual(Date.now());

		commentRequests = "answer";
		await vi.waitFor(async () => expect(await stored(issue, pendingCommentKey)).toBeUndefined());
		expect(comments(issue)).toHaveLength(1);
	});

	it("acts on an approval that arrives while the saved comment is sent", async () => {
		commentRequests = "hold";
		await seed(27, "waiting", {
			[pendingCommentKey]: "承認の依頼",
			[approvalDeadlineKey]: Date.now() + 60 * 60 * 1000,
			[savedChangesKey]: changes("package.json"),
		});
		await vi.waitFor(() => expect(comments(27)).toHaveLength(1));
		await label(27, { label: "allow-deps" });
		commentRequests = "answer";
		await vi.waitFor(() => expect(pullRequests()).toHaveLength(1));
		await waitForPhase(27, "done");
	});
});

// octocat/Hello-World has no agent/issue-* branch, so these tests rewrite the
// recorded run to its "test" branch and call AgentSandbox directly, instead
// of going through the webhook (whose branch format it would not match).
async function moveToTestBranch(issue: number): Promise<void> {
	await runInDurableObject(sandboxFor(issue), (_instance, state) => {
		const job = state.storage.kv.get<IssueJob>(jobKey);
		state.storage.kv.put(jobKey, { ...job, branch: "test", lastCommit: fixCommit });
	});
}

function startFix(issue: number, runId: number, commit: string): Promise<EventResult> {
	return runInDurableObject(sandboxFor(issue), (instance) =>
		instance.startFix({ runId, branch: "test", commit }),
	);
}

const branchUpdates = () => sent.filter(({ path }) => path.endsWith("/git/refs/heads/test"));

describe("fixing a failed check", { tags: ["container"] }, () => {
	it("fixes a failure in the container and commits to the same branch", async () => {
		await label(17);
		await waitForPhase(17, "working");
		await finishTask(17, "echo original >file.txt");
		await waitForPhase(17, "done");
		expect(pullRequests()).toHaveLength(1);
		await moveToTestBranch(17);

		expect(await startFix(17, 1, fixCommit)).toBe("started");
		await waitForPhase(17, "working");
		expect(prComments().at(-1)).toContain("検査の失敗を直しています");

		await finishTask(17, "echo fixed >>file.txt");
		await waitForPhase(17, "done");
		expect(prComments().at(-1)).toContain("修正を追加しました");
		// A fix adds a commit; it does not open another pull request.
		expect(pullRequests()).toHaveLength(1);
		expect(branchUpdates()).toHaveLength(1);

		const afterFirstFix = await stored<IssueJob>(17, jobKey);
		expect(afterFirstFix?.fixAttempts).toBe(1);
		expect(afterFirstFix?.branch).toBe("test");
		expect(afterFirstFix?.lastCommit).toBeDefined();
		expect(afterFirstFix?.lastCommit).not.toBe(fixCommit);

		// The fake GitHub does not move the branch, so record its real commit again.
		await moveToTestBranch(17);
		expect(await startFix(17, 2, fixCommit)).toBe("started");
		await waitForPhase(17, "working");
		await finishTask(17, "true", true);
		await waitForPhase(17, "done");
		await vi.waitFor(() => expect(prComments().at(-1)).toContain("作業に失敗しました"));

		const afterSecondFix = await stored<IssueJob>(17, jobKey);
		expect(afterSecondFix?.fixAttempts).toBe(2);
		// The failed attempt did not commit, so the recorded commit is unchanged.
		expect(afterSecondFix?.lastCommit).toBe(fixCommit);
		expect(branchUpdates()).toHaveLength(1);

		// A third failure of the same commit has reached the limit, so no task starts.
		const before = prComments().length;
		expect(await startFix(17, 3, afterSecondFix?.lastCommit ?? "")).toBe("ignored");
		expect(await stored<IssueJob>(17, jobKey)).toEqual(afterSecondFix);
		expect(prComments()).toHaveLength(before + 1);
		expect(prComments().at(-1)).toContain("自動では直せませんでした");
	}, 60_000);

	it("says that it could not fix the checks when nothing changed", async () => {
		await seedJob(9, jobFor(9, { branch: "test", lastCommit: fixCommit }));
		expect(await startFix(9, 1, fixCommit)).toBe("started");
		await waitForPhase(9, "working");
		await finishTask(9, "true");
		await waitForPhase(9, "done");
		await vi.waitFor(() => expect(prComments().at(-1)).toContain("自動では直せませんでした"));
		expect(branchUpdates()).toHaveLength(0);
	}, 60_000);

	it("stops when someone pushed to the pull request after the failure", async () => {
		const older = "a".repeat(40);
		await seedJob(10, jobFor(10, { branch: "test", lastCommit: older }));
		expect(await startFix(10, 1, older)).toBe("started");
		await waitForPhase(10, "done");
		await vi.waitFor(() => expect(prComments().at(-1)).toContain("新しいコミットがある"));
		expect(await isRunning(10)).toBe(false);
		expect(branchUpdates()).toHaveLength(0);
	}, 60_000);

	it("waits for approval when a fix changes dependencies", async () => {
		await label(8);
		await waitForPhase(8, "working");
		await finishTask(8, "echo original >file.txt");
		await waitForPhase(8, "done");
		await moveToTestBranch(8);

		expect(await startFix(8, 1, fixCommit)).toBe("started");
		await waitForPhase(8, "working");
		await finishTask(8, "echo '{}' >package.json");
		await waitForPhase(8, "waiting");
		expect(prComments().at(-1)).toContain("Issue #8 に");
		expect(pullRequests()).toHaveLength(1);

		await label(8, { label: "allow-deps" });
		await waitForPhase(8, "done");
		expect(prComments().at(-1)).toContain("修正を追加しました");
		expect(pullRequests()).toHaveLength(1);
		expect((await stored<IssueJob>(8, jobKey))?.fixAttempts).toBe(1);
	}, 60_000);
});

const waitForTask = (issue: number, job: object) =>
	vi.waitFor(
		async () =>
			expect(await stored<IssueJob>(issue, jobKey)).toMatchObject({ phase: "working", ...job }),
		{ timeout: 30_000, interval: 200 },
	);

const startReview = (issue: number, id: number) =>
	runInDurableObject(sandboxFor(issue), (instance) =>
		instance.startReview({ id, pull: 7 }, "test"),
	);

describe("fixing a review", { tags: ["container"] }, () => {
	it("checks the points in one container and fixes the right ones in another", async () => {
		// The head of the branch is a commit that the factory did not make.
		await seedJob(28, jobFor(28, { branch: "test", lastCommit: "a".repeat(40) }));
		expect(await startReview(28, 1)).toBe("started");
		await waitForPhase(28, "working");
		expect(prComments().at(-1)).toContain("正しいかを確かめています");

		await finishTask(28, "echo checked >check.txt", false, [], {
			points: [
				{ source: 1, claim: "正しい指摘", verdict: "valid", reason: "README の 1 行目" },
				{ source: 2, claim: "間違った指摘", verdict: "invalid", reason: "起きない" },
			],
		});
		await vi.waitFor(
			async () =>
				expect(await stored<IssueJob>(28, jobKey)).toMatchObject({
					kind: "review-fix",
					phase: "working",
				}),
			{ timeout: 30_000, interval: 200 },
		);
		expect(prComments().at(-1)).toContain("[正しい] 正しい指摘\n根拠: README の 1 行目");
		expect(prComments().at(-1)).toContain("[間違い] 間違った指摘");
		expect(branchUpdates()).toHaveLength(0);

		await finishTask(28, "echo fixed >fixed.txt");
		await waitForPhase(28, "done");
		await vi.waitFor(() => expect(prComments().at(-1)).toContain("修正を追加しました"));
		expect(branchUpdates()).toHaveLength(1);
		// The file that the check made is not published.
		expect(blobContents.map((content) => atob(content))).toEqual(["fixed\n"]);
		expect(pullRequests()).toHaveLength(0);
	}, 90_000);

	it("continues by itself with what arrived during the work", async () => {
		await seedJob(31, jobFor(31, { branch: "test", lastCommit: fixCommit }));
		await startReview(31, 1);
		await waitForTask(31, { kind: "review-check", review: { id: 1 } });
		expect(await startReview(31, 3)).toBe("recorded");
		expect(await startFix(31, 1, fixCommit)).toBe("recorded");

		// The failed checks come first, then the other review.
		await finishTask(31, "true", false, [], { points: [] });
		await waitForTask(31, { kind: "fix" });
		await finishTask(31, "true");
		await waitForTask(31, { kind: "review-check", review: { id: 3 } });
		await finishTask(31, "true", false, [], { points: [] });
		await waitForPhase(31, "done");
	}, 90_000);

	it("says nothing about a reply of a bot", async () => {
		await seedJob(29, jobFor(29, { branch: "test", lastCommit: fixCommit }));
		expect(await startReview(29, 2)).toBe("started");
		await vi.waitFor(async () =>
			expect(await stored<IssueJob>(29, jobKey)).toMatchObject({ phase: "done", reviews: 0 }),
		);
		expect(prComments()).toHaveLength(0);
		expect(await isRunning(29)).toBe(false);
	});
});

const moveMain = (issue: number) =>
	runInDurableObject(sandboxFor(issue), (instance) => instance.mainMoved("test"));

describe("merging main", { tags: ["container"] }, () => {
	it("resolves a conflict and commits it with both parents", async () => {
		await seedJob(40, jobFor(40, { branch: "test", lastCommit: fixCommit }));
		branchHead = fixCommit;
		mergeStatus = 409;
		await moveMain(40);
		await waitForTask(40, { kind: "merge", mergeFixes: 1, target: mainCommit });
		expect(prComments()).toEqual([expect.stringContaining("衝突を直しています")]);

		// The next push must not find another conflict.
		mergeStatus = 204;
		await finishTask(40, "git rev-parse MERGE_HEAD >resolved.txt");
		await waitForPhase(40, "done");
		await vi.waitFor(() => expect(prComments().at(-1)).toContain("衝突を直しました"));
		expect(commitParents).toEqual([[fixCommit, mainCommit]]);
		expect(branchUpdates()).toHaveLength(1);
		// Compared with main: what the pull request added, and the resolution. Only
		// main changed README, so a dependency file there would need no approval.
		expect(publishedPaths.toSorted()).toEqual(["CONTRIBUTING.md", "resolved.txt"]);
		expect(blobContents.map((content) => atob(content))).toContain(`${mainCommit}\n`);
		expect(pullRequests()).toHaveLength(0);
	}, 60_000);

	it("does not commit when conflict markers are left", async () => {
		await seedJob(41, jobFor(41, { branch: "test", lastCommit: fixCommit }));
		branchHead = fixCommit;
		mergeStatus = 409;
		await moveMain(41);
		await waitForTask(41, { kind: "merge" });
		await finishTask(41, String.raw`printf '<<<<<<< HEAD\na\n=======\nb\n>>>>>>> main\n' >README`);
		await waitForPhase(41, "done");
		await vi.waitFor(() => expect(prComments().at(-1)).toContain("conflict markers"));
		expect(branchUpdates()).toHaveLength(0);
	}, 60_000);

	it("does not commit when the merge was aborted", async () => {
		await seedJob(43, jobFor(43, { branch: "test", lastCommit: fixCommit }));
		branchHead = fixCommit;
		mergeStatus = 409;
		await moveMain(43);
		await waitForTask(43, { kind: "merge" });
		await finishTask(43, "git merge --abort && echo more >more.txt");
		await waitForPhase(43, "done");
		await vi.waitFor(() => expect(prComments().at(-1)).toContain("The merge was aborted"));
		expect(branchUpdates()).toHaveLength(0);
	}, 60_000);

	it("leaves a conflict in the files and describes the side of main", async () => {
		await seedJob(42, jobFor(42, { branch: "test", lastCommit: fixCommit }));
		branchHead = fixCommit;
		mergeStatus = 409;
		await moveMain(42);
		await waitForTask(42, { kind: "merge" });
		const output = await runInDurableObject(sandboxFor(42), async (_instance, state) => {
			const process = await state.container?.exec([
				"/bin/sh",
				"-c",
				`set -e; mkdir /tmp/r; cd /tmp/r; git init -q -b main
				commit() { git add -A; git -c user.name=a -c user.email=a@b commit -qm "$1"; }
				echo base >"a b.txt"; echo base >other.txt; commit base
				git checkout -q -b pr; echo pr >"a b.txt"; commit "on the pull request"
				git checkout -q main; echo main >"a b.txt"; commit "on main"
				echo more >other.txt; commit "another file"
				target=$(git rev-parse HEAD); git checkout -q pr
				sh -c "$1" merge "$target" | tr '\\0' '|'
				cat "a b.txt"; git rev-parse -q --verify MERGE_HEAD >/dev/null && echo merging`,
				"test",
				startMergeScript,
			]);
			return new TextDecoder().decode((await process?.output())?.stdout);
		});
		expect(output).toMatch(/^a b\.txt\|on main\n/);
		expect(output).toContain("<<<<<<< HEAD\npr\n=======\nmain\n>>>>>>> ");
		expect(output).not.toContain("another file");
		expect(output).not.toContain("on the pull request");
		expect(output).toContain("merging");
	}, 60_000);
});
