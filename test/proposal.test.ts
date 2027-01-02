import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";
import type { IssueJob } from "../src/factory/issue-job";
import { propose, proposalKey } from "../src/factory/proposal";
import type { Draft, StoredProposal } from "../src/factory/proposal-state";
import { scheduleKey } from "../src/factory/schedule";
import type { StoredSchedule } from "../src/factory/schedule-state";
import { AgentSandbox, approvalDeadlineKey, approvalKey, jobKey } from "../src/factory/agent-sandbox";
import { sendFromSlack } from "./slack-request";

const repository = "test-owner/test-repo";
const place = { channel: "C01", thread: "1.1" };
const work: Draft = {
	kind: "work",
	repository,
	title: "検索を速くする",
	body: "索引を作る。\n<!channel> *強調*",
};
const schedule: Draft = {
	kind: "schedule",
	repository,
	title: "文書を直す",
	frequency: "毎週月曜日",
	time: "9:00",
	task: "文書とコードのずれを直す。",
};

const Sent = z.looseObject({
	blocks: z.array(z.looseObject({ type: z.string() })).optional(),
	text: z.string().optional(),
	ts: z.string().optional(),
});
const Actions = z.object({
	type: z.literal("actions"),
	elements: z.tuple([z.looseObject({ action_id: z.string(), value: z.string() })]),
});
const Created = z.object({ title: z.string(), body: z.string(), labels: z.array(z.string()) });

const posted: Array<z.infer<typeof Sent>> = [];
const updated: Array<z.infer<typeof Sent>> = [];
const created: Array<z.infer<typeof Created>> = [];
const github: Array<string> = [];
let answerCreate: () => Response;
// Each test uses its own issue, because the objects stay between tests.
let issue = 700;

const buttonOf = (message: z.infer<typeof Sent>) =>
	message.blocks?.flatMap((block) => Actions.safeParse(block).data?.elements ?? [])[0];

beforeEach(() => {
	for (const list of [posted, updated, created, github]) {
		list.length = 0;
	}

	issue += 1;
	answerCreate = () => Response.json({ number: issue, state: "open" });
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const request = new Request(input, init);
		const { hostname, pathname } = new URL(request.url);

		if (hostname === "slack.com") {
			const list = pathname === "/api/chat.update" ? updated : posted;
			list.push(Sent.parse(await request.json()));
			return Response.json({ ok: true });
		}

		if (hostname !== "api.github.com") {
			throw new Error(`Unexpected request to ${hostname}`);
		}

		if (pathname.endsWith("/installation")) {
			return Response.json({ id: 1 });
		}

		if (pathname.endsWith("/access_tokens")) {
			return Response.json({ token: "t" });
		}

		github.push(`${request.method} ${pathname}`);

		if (pathname.endsWith("/issues")) {
			created.push(Created.parse(await request.json()));
			return answerCreate();
		}

		return Response.json({});
	});
});

afterEach(() => {
	vi.restoreAllMocks();
});

type Press = { action: string; value: string; user?: string; channel?: string; text?: string };

async function press({ action, value, user = "U01", channel = "C01", text = "通知" }: Press) {
	const payload = JSON.stringify({
		type: "block_actions",
		user: { id: user },
		channel: { id: channel },
		message: { ts: "2.2", text },
		actions: [{ type: "button", action_id: action, value }],
	});
	const response = await sendFromSlack("interactions", new URLSearchParams({ payload }).toString());
	// Slack asks for nothing but the status.
	expect(response.status).toBe(200);
	expect(await response.text()).toBe("");
}

// Shows a draft and returns the value of its button.
async function show(draft: Draft): Promise<string> {
	expect(await propose(env, exports.Proposal, place, draft)).toBe(true);
	return buttonOf(posted.at(-1) ?? {})?.value ?? "";
}

const accept = (value: string) => press({ action: "accept-proposal", value });

// The alarm can also start by itself, so this waits until it has finished.
async function settle(value: string): Promise<void> {
	await vi.waitFor(async () => {
		await runDurableObjectAlarm(exports.Proposal.getByName(value));
		const stored = await runInDurableObject(exports.Proposal.getByName(value), (_object, state) =>
			state.storage.kv.get<StoredProposal>(proposalKey),
		);
		expect(stored?.pressed).toBeUndefined();
		expect(updated.length).toBeGreaterThan(0);
	});
}

const mockStart = () =>
	vi.spyOn(AgentSandbox.prototype, "startIssue").mockResolvedValue("started");

describe("a proposal", () => {
	it("shows all of its text literally, and does nothing by itself", async () => {
		const value = await show(work);
		expect(posted[0].blocks).toContainEqual({
			type: "rich_text",
			elements: [
				{ type: "rich_text_preformatted", elements: [{ type: "text", text: work.body }] },
			],
		});
		expect(posted[0]).toMatchObject({ channel: "C01", thread_ts: "1.1" });
		expect(value).toMatch(/^[\da-f-]{36}$/);
		await runDurableObjectAlarm(exports.Proposal.getByName(value));
		expect(github).toEqual([]);
	});

	it("creates the issue and starts work with the text that was shown", { tags: ["container"] }, async () => {
		const start = mockStart();
		const value = await show(work);
		await accept(value);
		await settle(value);
		expect(created).toEqual([
			{
				title: work.title,
				body: expect.stringContaining(work.body),
				labels: ["57-brewer"],
			},
		]);
		expect(start).toHaveBeenCalledExactlyOnceWith({
			repository,
			issue,
			title: work.title,
			body: work.body,
			delivery: `proposal-${value}`,
			proposed: true,
			slackThread: "1.1",
		});
		expect(updated.at(-1)).toMatchObject({ channel: "C01", ts: "2.2" });
		expect(updated.at(-1)?.text).toContain(`issues/${issue}|`);
		expect(buttonOf(updated.at(-1) ?? {})).toBeUndefined();

		// A second press of the same button
		await accept(value);
		await settle(value);
		expect(created).toHaveLength(1);
		expect(start).toHaveBeenCalledOnce();
	});

	it("does not mention anyone on GitHub, but keeps the text for the work", { tags: ["container"] }, async () => {
		const start = mockStart();
		const value = await show({ ...work, body: "@someone の @types/node を直す" });
		await accept(value);
		await settle(value);
		expect(created[0].body).toContain("@\u200Bsomeone の @\u200Btypes/node を直す");
		expect(start.mock.calls[0][0].body).toBe("@someone の @types/node を直す");
	});

	it("registers a schedule", async () => {
		const value = await show(schedule);
		expect(JSON.stringify(posted[0].blocks)).toMatch(/毎週月曜日 9:00\(日本時間、次は.+\(月\) 9:00\)/);
		await accept(value);
		await settle(value);
		expect(created[0].labels).toEqual(["57-brewer:schedule"]);
		const stored = await runInDurableObject(
			exports.Schedule.getByName(`${repository}#${issue}`),
			(_object, state) => state.storage.kv.get<StoredSchedule>(scheduleKey),
		);
		expect(stored?.request).toEqual({
			repository,
			issue,
			title: schedule.title,
			task: schedule.task,
			timing: { hour: 9, minute: 0, weekday: 1 },
		});
	});

	it("can be pressed again when GitHub refused the issue", { tags: ["container"] }, async () => {
		vi.spyOn(console, "error").mockReturnValue();
		const start = mockStart();
		answerCreate = () => Response.json({ message: "Forbidden" }, { status: 403 });
		const value = await show(work);
		await accept(value);
		await settle(value);
		expect(buttonOf(updated.at(-1) ?? {})?.value).toBe(value);

		answerCreate = () => Response.json({ number: issue, state: "open" });
		await accept(value);
		await settle(value);
		expect(start).toHaveBeenCalledOnce();
	});

	it("does not create a second issue when the work could not start", { tags: ["container"] }, async () => {
		vi.spyOn(console, "error").mockReturnValue();
		const start = mockStart().mockRejectedValueOnce(new Error("Network connection lost"));
		const value = await show(work);
		await accept(value);
		await settle(value);
		expect(updated.at(-1)?.text).toContain("始められませんでした");
		await accept(value);
		await settle(value);
		expect(created).toHaveLength(1);
		expect(start).toHaveBeenCalledTimes(2);
	});

	it("stops when it is unknown whether the issue exists", { tags: ["container"] }, async () => {
		vi.spyOn(console, "error").mockReturnValue();
		const start = mockStart();
		answerCreate = () => {
			throw new Error("The connection was lost");
		};
		const value = await show(work);
		await accept(value);
		await settle(value);
		expect(updated.at(-1)?.text).toContain("GitHubで確認してください");
		expect(buttonOf(updated.at(-1) ?? {})).toBeUndefined();
		await accept(value);
		await settle(value);
		expect(created).toHaveLength(1);
		expect(start).not.toHaveBeenCalled();
	});
});

describe("the endpoint for buttons", () => {
	it("rejects a wrong signature", async () => {
		const response = await sendFromSlack("interactions", "payload={}", undefined, "v0=0");
		expect(response.status).toBe(401);
	});

	it.each([
		["another person", { user: "U02" }],
		["another channel", { channel: "C02" }],
		["an unknown button", { action: "other" }],
		["an unknown draft", { value: crypto.randomUUID() }],
		["a value that is not an id", { value: "x" }],
	])("ignores %s", async (_description, changes) => {
		const value = await show(work);
		await press({ action: "accept-proposal", value, ...changes });
		await runDurableObjectAlarm(exports.Proposal.getByName(value));
		expect(created).toEqual([]);
	});

	it("does not approve in another repository", async () => {
		const value = JSON.stringify({ repository: "other/repo", issue: 1, deadline: 1 });
		await press({ action: "approve-dependencies", value });
		expect(updated).toEqual([]);
	});
});

const sandbox = () => exports.AgentSandbox.getByName(`${repository}#${issue}`);
const isApproved = () =>
	runInDurableObject(sandbox(), (_object, state) => state.storage.kv.get(approvalKey));
const approve = (value: object) =>
	press({ action: "approve-dependencies", value: JSON.stringify({ repository, issue, ...value }) });

describe("the button for the approval", { tags: ["container"] }, () => {
	const deadline = Date.now() + 60 * 60 * 1000;

	async function seed(phase: IssueJob["phase"]): Promise<void> {
		await runInDurableObject(sandbox(), (_object, state) => {
			state.storage.kv.put(jobKey, {
				repository,
				issue,
				title: "a",
				body: "b",
				delivery: "1",
				branch: `agent/issue-${issue}-abcdef12`,
				kind: "create",
				phase,
				fixAttempts: 0,
			} satisfies IssueJob);
			state.storage.kv.put(approvalDeadlineKey, deadline);
		});
	}

	it("approves the changes that wait, and adds the label", async () => {
		// The alarm would go on with the run.
		vi.spyOn(AgentSandbox.prototype, "alarm").mockResolvedValue();
		await seed("waiting");
		await approve({ deadline });
		expect(await isApproved()).toBe(true);
		await vi.waitFor(() => {
			expect(github).toContain(`POST /repos/${repository}/issues/${issue}/labels`);
			expect(updated[0]?.text).toMatch(/^通知\n承認しました/);
		});
		expect(buttonOf(updated[0])).toBeUndefined();
		// Otherwise it goes on with the run during the next test.
		await runInDurableObject(sandbox(), (_object, state) => state.storage.deleteAlarm());
	});

	it.each([
		["other changes wait", "waiting" as const, deadline - 1],
		["nothing waits", "done" as const, deadline],
	])("approves nothing when %s", async (_description, phase, pressed) => {
		await seed(phase);
		await approve({ deadline: pressed });
		expect(await isApproved()).toBeUndefined();
		await vi.waitFor(() => expect(updated[0]?.text).toContain("もう承認を待っていません"));
		expect(github).toEqual([]);
	});
});
