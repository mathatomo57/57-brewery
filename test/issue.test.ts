import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";
import type { IssueJob } from "../src/factory/issue-job";
import { approvalKey, jobKey, taskDeadlineKey } from "../src/sandbox/sandbox";

// vitest.config.ts sets the secret, the owner, and the repository.
const secret = "test-webhook-secret";
const Payload = z.object({ title: z.string().optional(), body: z.string().optional() });
const realFetch = globalThis.fetch;
const sent: Array<{ path: string; title: string; body: string }> = [];

type EventOptions = {
	label?: string;
	action?: string;
	sender?: { id: number; type: string };
	repository?: string;
	state?: string;
	pullRequest?: boolean;
	event?: string;
	delivery?: string;
};

function payloadFor(issue: number, options: EventOptions): string {
	return JSON.stringify({
		action: options.action ?? "labeled",
		label: { name: options.label ?? "agent" },
		issue: {
			number: issue,
			title: "挨拶を追加する",
			body: "日本語の本文 🎉",
			state: options.state ?? "open",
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

const sandboxFor = (issue: number) => exports.AgentSandbox.getByName(`issue-${issue}`);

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
async function finishTask(issue: number, script: string, isError = false): Promise<void> {
	const result = JSON.stringify({
		type: "result",
		subtype: "success",
		is_error: isError,
		result: "Done @someone",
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
const pullRequests = () => sent.filter(({ path }) => path.endsWith("/pulls"));

beforeEach(() => {
	sent.length = 0;
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const request = new Request(input, init);
		const url = new URL(request.url);

		if (url.hostname === "gateway.ai.cloudflare.com") {
			return new Promise<Response>(() => {});
		}

		if (url.hostname === "github.com") {
			// A small public repository stands in for the configured one.
			url.pathname = url.pathname.replace("/test-owner/test-repo.git", "/octocat/Hello-World.git");
			const headers = new Headers(request.headers);
			headers.delete("authorization");
			return realFetch(new Request(url, new Request(request, { headers })));
		}

		if (url.hostname !== "api.github.com") {
			throw new Error(`Unexpected request to ${url.hostname}`);
		}

		if (request.method === "POST") {
			const { title = "", body = "" } = Payload.parse(await request.json());
			sent.push({ path: url.pathname, title, body });
		}

		return Response.json({
			id: 1,
			token: "t",
			sha: "s",
			tree: { sha: "s" },
			html_url: "https://github.com/test-owner/test-repo/pull/7",
			number: 7,
		});
	});
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("webhook signature", () => {
	it("rejects a missing, wrong, or reused signature", async () => {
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

describe("webhook filter", () => {
	it.each<[string, EventOptions]>([
		["another person", { sender: { id: 1002, type: "User" } }],
		["a bot", { sender: { id: 1001, type: "Bot" } }],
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

// These tests clone a small public repository into a real container.
describe("work on an issue", () => {
	it("waits for approval of dependency changes, then opens a pull request", async () => {
		const first = await label(1, { delivery: "delivery-1" });
		expect(first.status).toBe(202);
		expect(await first.text()).toBe("started");
		expect(await (await label(1)).text()).toBe("ignored");
		await waitForPhase(1, "working");
		expect(comments(1)).toHaveLength(1);

		await finishTask(1, "echo '{}' >package.json");
		await waitForPhase(1, "waiting");
		expect(comments(1)).toHaveLength(2);
		expect(comments(1)[1]).toContain("package.json");
		expect(pullRequests()).toHaveLength(0);
		expect(await isRunning(1)).toBe(true);
		expect(await (await label(1, { delivery: "delivery-1" })).text()).toBe("ignored");

		await label(1, { label: "allow-deps" });
		await waitForPhase(1, "done");
		await vi.waitFor(() => expect(comments(1)).toHaveLength(3));
		expect(await isRunning(1)).toBe(false);
		expect(pullRequests()).toHaveLength(1);
		expect(pullRequests()[0].title).toBe("挨拶を追加する");
		expect(pullRequests()[0].body).toContain("Closes #1\n\n```text\nDone @someone\n```");
		expect(comments(1)[2]).toContain("https://github.com/test-owner/test-repo/pull/7");
		expect(await stored(1, approvalKey)).toBeUndefined();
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

	it("reports a lost container and keeps the approval for the next run", async () => {
		await label(4);
		await waitForPhase(4, "working");
		await finishTask(4, "echo '{}' >package.json");
		await waitForPhase(4, "waiting");
		await runInDurableObject(sandboxFor(4), (_instance, state) => state.container?.destroy());
		await label(4, { label: "allow-deps" });
		await waitForPhase(4, "done");
		await vi.waitFor(() => expect(comments(4).at(-1)).toContain("変更が消えた"));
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

	it("reports work that was interrupted and does not repeat it", async () => {
		await runInDurableObject(sandboxFor(5), async (_instance, state) => {
			state.storage.kv.put(jobKey, {
				issue: 5,
				title: "",
				body: "",
				delivery: "1",
				branch: "agent/x",
				phase: "publishing",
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
