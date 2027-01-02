import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";
import { sandboxName, sendComment } from "../src/factory/issue-job";
import type { IssueRequest } from "../src/factory/issue-job";
import {
	describeTime,
	nextRun,
	parseSchedule,
	scheduleComments,
} from "../src/factory/schedule-state";
import type { StoredSchedule } from "../src/factory/schedule-state";
import { scheduleKey } from "../src/factory/schedule";
import { AgentSandbox } from "../src/factory/agent-sandbox";

const repository = "test-owner/test-repo";
const Sent = z.object({
	title: z.string().optional(),
	body: z.string().optional(),
	labels: z.array(z.string()).optional(),
	state: z.string().optional(),
});

const form = (frequency: string, time = "9:00", task = "文書を直してください。") =>
	`### 頻度\n\n${frequency}\n\n### 時刻\n\n${time}\n\n### 頼みたいこと\n\n${task}`;

describe("parseSchedule", () => {
	it.each([
		["毎日", { hour: 9, minute: 0 }],
		["毎週日曜日", { hour: 9, minute: 0, weekday: 0 }],
		["毎週土曜日", { hour: 9, minute: 0, weekday: 6 }],
		["毎月1日", { hour: 9, minute: 0, date: 1 }],
		["毎月28日", { hour: 9, minute: 0, date: 28 }],
	])("reads %s", (frequency, timing) => {
		expect(parseSchedule(form(frequency))).toEqual({ timing, task: "文書を直してください。" });
	});

	it("keeps headings and line breaks in the task", () => {
		const task = "一つ目\n\n### 時刻\n\n二つ目";
		expect(parseSchedule(form("毎日", "23:30", task).replaceAll("\n", "\r\n"))).toEqual({
			timing: { hour: 23, minute: 30 },
			task,
		});
	});

	it.each([
		["a date that some months lack", form("毎月31日")],
		["another frequency", form("隔週")],
		["a time that does not exist", form("毎日", "24:00")],
		["an empty task", form("毎日", "9:00", "_No response_")],
		["text without the form", "毎日9時に直して"],
	])("rejects %s", (_description, body) => {
		expect(parseSchedule(body)).toBeUndefined();
	});
});

describe("nextRun", () => {
	// 2027-01-01 is a Friday.
	it.each([
		["today", { hour: 9, minute: 0 }, "2027-01-01T08:59+09:00", "2027-01-01T09:00+09:00"],
		["tomorrow", { hour: 9, minute: 0 }, "2027-01-01T09:00+09:00", "2027-01-02T09:00+09:00"],
		[
			"early in Japan, the day before in UTC",
			{ hour: 0, minute: 30 },
			"2027-01-01T00:00+09:00",
			"2027-01-01T00:30+09:00",
		],
		[
			"a weekday",
			{ hour: 7, minute: 0, weekday: 1 },
			"2027-01-01T12:00+09:00",
			"2027-01-04T07:00+09:00",
		],
		[
			"a week later",
			{ hour: 7, minute: 0, weekday: 1 },
			"2027-01-04T07:00+09:00",
			"2027-01-11T07:00+09:00",
		],
		[
			"the next month",
			{ hour: 9, minute: 0, date: 1 },
			"2027-01-01T09:00+09:00",
			"2027-02-01T09:00+09:00",
		],
	])("finds %s", (_description, timing, after, expected) => {
		expect(nextRun(timing, Date.parse(after))).toBe(Date.parse(expected));
	});

	it("is described in Japan time", () => {
		expect(describeTime(Date.parse("2027-01-04T07:05+09:00"))).toBe("1月4日(月) 7:05");
	});
});

const sent: Array<{ method: string; path: string } & z.infer<typeof Sent>> = [];
const Notice = z.object({ text: z.string() });
const notices: Array<string> = [];
let openIssues: Array<number> = [];
// What GitHub answers when an issue is created
let creation: "created" | "error" | "no-answer" = "created";

const scheduleFor = (issue: number) =>
	exports.Schedule.getByName(sandboxName(repository, issue));
const stored = (issue: number) =>
	runInDurableObject(scheduleFor(issue), (_instance, state) =>
		state.storage.kv.get<StoredSchedule>(scheduleKey),
	);
const alarmOf = (issue: number) =>
	runInDurableObject(scheduleFor(issue), (_instance, state) => state.storage.getAlarm());
const commentsOn = (issue: number) =>
	sent
		.values()
		.filter(({ path }) => path.endsWith(`/issues/${issue}/comments`))
		.map(({ body }) => body)
		.toArray();
const created = () => sent.filter(({ path }) => path.endsWith("/issues"));

// Makes the next run due and lets the alarm do it.
async function run(issue: number, changes: Partial<StoredSchedule> = {}): Promise<number> {
	const due = Date.now() - 1000;
	await runInDurableObject(scheduleFor(issue), (_instance, state) => {
		const schedule = state.storage.kv.get<StoredSchedule>(scheduleKey);
		state.storage.kv.put(scheduleKey, { ...schedule, nextRun: due, ...changes });
	});
	await runDurableObjectAlarm(scheduleFor(issue));
	return due;
}

// Also waits for the comment, which is sent after the call ends.
async function register(issue: number, body = form("毎日")): Promise<void> {
	const count = commentsOn(issue).length;
	await scheduleFor(issue).register({ repository, issue, title: "文書を直す", body });
	await vi.waitFor(() => expect(commentsOn(issue)).toHaveLength(count + 1));
}

beforeEach(() => {
	sent.length = 0;
	notices.length = 0;
	openIssues = [];
	creation = "created";
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const request = new Request(input, init);
		const { hostname, pathname } = new URL(request.url);

		if (hostname === "slack.com") {
			notices.push(Notice.parse(await request.json()).text);
			return Response.json({ ok: true });
		}

		if (hostname !== "api.github.com") {
			throw new Error(`Unexpected request to ${hostname}`);
		}

		if (!pathname.startsWith("/repos/") || pathname.endsWith("/installation")) {
			return Response.json({ id: 1, token: "t" });
		}

		if (request.method === "GET") {
			const number = Number(pathname.split("/").at(-1));
			const state = openIssues.includes(number) ? "open" : "closed";
			return Response.json({ number, state });
		}

		sent.push({ method: request.method, path: pathname, ...Sent.parse(await request.json()) });

		if (pathname.endsWith("/issues") && creation !== "created") {
			if (creation === "no-answer") {
				throw new Error("The connection was lost");
			}

			return Response.json({ message: "error" }, { status: 502 });
		}

		return Response.json({ number: 500, state: "open" }, { status: 201 });
	});
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("Schedule", () => {
	it("stores the request and reports the next time", async () => {
		await register(1);
		const schedule = await stored(1);
		expect(schedule?.request).toMatchObject({ issue: 1, title: "文書を直す" });
		expect(await alarmOf(1)).toBe(schedule?.nextRun);
		expect(commentsOn(1)).toEqual([scheduleComments.registered(schedule?.nextRun ?? 0).text]);
		expect(notices).toEqual([]);
	});

	it("stops when it is cancelled or replaced with an invalid text", async () => {
		await register(2);
		await scheduleFor(2).cancel();
		expect(await stored(2)).toBeUndefined();
		expect(await alarmOf(2)).toBeNull();

		await register(2);
		await register(2, "毎日");
		expect(await stored(2)).toBeUndefined();
		expect(await alarmOf(2)).toBeNull();
		expect(commentsOn(2).at(-1)).toBe(scheduleComments.invalid.text);
	});

	it("does not start early", async () => {
		await register(3);
		await runDurableObjectAlarm(scheduleFor(3));
		expect(created()).toEqual([]);
		expect(await alarmOf(3)).toBe((await stored(3))?.nextRun);
	});

	it("waits while the previous issue is open and reports it once", async () => {
		await register(4);
		openIssues = [400];
		await run(4, { lastIssue: 400 });
		await run(4);
		expect(created()).toEqual([]);
		expect(commentsOn(4)).toHaveLength(2);
		expect(commentsOn(4)[1]).toContain("#400");
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("#400");
		expect(notices[0]).toContain("https://github.com/test-owner/test-repo/issues/4|");
		expect(await alarmOf(4)).toBeGreaterThan(Date.now());
	});

	it("tries again when GitHub answers with an error, and then waits for the next time", async () => {
		await register(5);
		creation = "error";
		const due = await run(5);
		expect(await stored(5)).toMatchObject({ nextRun: due, attempts: 1 });
		expect(await alarmOf(5)).toBeLessThan(Date.now() + 11 * 60 * 1000);
		await runDurableObjectAlarm(scheduleFor(5));
		await runDurableObjectAlarm(scheduleFor(5));
		expect(created()).toHaveLength(3);
		const schedule = await stored(5);
		expect(schedule?.nextRun).toBeGreaterThan(Date.now());
		expect(commentsOn(5).at(-1)).toBe(scheduleComments.failed(schedule?.nextRun ?? 0).text);
	});

	it("does not create a second issue when it is unknown whether the first one exists", async () => {
		await register(6);
		creation = "no-answer";
		await run(6);
		creation = "created";
		await runDurableObjectAlarm(scheduleFor(6));
		await runDurableObjectAlarm(scheduleFor(6));
		expect(created()).toHaveLength(1);
		const schedule = await stored(6);
		expect(schedule?.creating).toBeUndefined();
		expect(commentsOn(6).at(-1)).toBe(scheduleComments.uncertain(schedule?.nextRun ?? 0).text);
		expect(schedule?.nextRun).toBeGreaterThan(Date.now());
	});
});

describe("sendComment", () => {
	it("closes the issue before the comment", async () => {
		await sendComment(env, { repository, issue: 9 }, { text: "Done", close: true });
		expect(sent).toMatchObject([
			{ method: "PATCH", path: `/repos/${repository}/issues/9`, state: "closed" },
			{ method: "POST", path: `/repos/${repository}/issues/9/comments`, body: "Done" },
		]);
	});
});

describe("Schedule that is due", { tags: ["container"] }, () => {
	const requests: Array<IssueRequest> = [];

	beforeEach(() => {
		requests.length = 0;
		vi.spyOn(AgentSandbox.prototype, "startIssue").mockImplementation(async (request) => {
			requests.push(request);
			return "started";
		});
	});

	it("creates an issue and starts work with the stored text", async () => {
		await register(7);
		const due = await run(7);
		expect(created()).toMatchObject([{ labels: ["57-brewer"] }]);
		expect(created()[0].body).toContain("予定 #7 から作成しました。");
		expect(requests).toEqual([
			{
				repository,
				issue: 500,
				title: "文書を直す",
				body: "文書を直してください。",
				delivery: `schedule-7-${due}`,
				scheduled: true,
			},
		]);
		expect(await stored(7)).toMatchObject({ lastIssue: 500, attempts: 0 });
		expect(await alarmOf(7)).toBeGreaterThan(Date.now());
	});

	it("only starts the work again when the issue already exists", async () => {
		await register(8);
		await run(8, { creating: true, created: 501 });
		expect(created()).toEqual([]);
		expect(requests).toMatchObject([{ issue: 501 }]);
	});
});
