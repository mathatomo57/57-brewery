import { describe, expect, it } from "vite-plus/test";
import {
	addMessage,
	buildAnswerTurns,
	decideAnswer,
	finishAnswer,
} from "../src/chat/conversation-state";
import type { StoredConversation } from "../src/chat/conversation-state";
import { changesAfterError, creationStatus } from "../src/factory/issue-creation";
import { describeResult } from "../src/factory/proposal-state";
import type { Draft } from "../src/factory/proposal-state";
import { decideAfterRun, nextRun, scheduleComments } from "../src/factory/schedule-state";
import type { RunOutcome, StoredSchedule } from "../src/factory/schedule-state";
import { GitHubError } from "../src/github/github-api";

describe("the creation of an issue", () => {
	it.each([
		[{}, "none"],
		[{ creating: true }, "uncertain"],
		[{ creating: true, created: 7 }, "created"],
	])("%j is %s", (creation, status) => {
		expect(creationStatus(creation)).toBe(status);
	});

	it("can be tried again only if GitHub answered", () => {
		expect(changesAfterError(new GitHubError("Refused", 422))).toEqual({ creating: undefined });
		// It must not mark a schedule that replaced this one in the meantime.
		expect(changesAfterError(new GitHubError("No answer"))).toEqual({});
		expect(changesAfterError(new Error("No answer"))).toEqual({});
	});
});

const failed = (creation = {}): RunOutcome => ({ type: "failed", creation });

describe("what follows a run of a schedule", () => {
	const now = Date.UTC(2027, 0, 2);
	const timing = { hour: 9, minute: 30 };
	const time = nextRun(timing, now);
	const schedule: StoredSchedule = {
		request: { repository: "owner/repo", issue: 1, title: "掃除", task: "掃除する", timing },
		nextRun: now,
		attempts: 0,
	};
	const next = { nextRun: time, attempts: 0, creating: undefined, created: undefined };

	it("waits for the next time after the work started", () => {
		expect(decideAfterRun(schedule, { type: "started" }, now)).toEqual({
			changes: next,
			alarm: time,
		});
	});

	it("reports an open issue only once", () => {
		const skipped: RunOutcome = { type: "skipped", openIssue: 5 };
		expect(decideAfterRun(schedule, skipped, now)).toEqual({
			changes: { ...next, reportedOpen: 5 },
			alarm: time,
			report: scheduleComments.skipped(5, time),
		});
		const again = decideAfterRun({ ...schedule, reportedOpen: 5 }, skipped, now);
		expect(again).toEqual({ changes: next, alarm: time });
	});

	it("tries again in ten minutes, and gives up after the third failure", () => {
		expect(decideAfterRun({ ...schedule, attempts: 1 }, failed(), now)).toEqual({
			changes: { attempts: 2 },
			alarm: now + 10 * 60 * 1000,
		});
		const last = { ...schedule, attempts: 2 };
		expect(decideAfterRun(last, failed(), now)).toEqual({
			changes: next,
			alarm: time,
			report: scheduleComments.failed(time),
		});
		expect(decideAfterRun(last, failed({ creating: true }), now).report).toEqual(
			scheduleComments.uncertain(time),
		);
	});
});

describe("the result of a proposal", () => {
	const draft: Draft = { kind: "work", repository: "owner/repo", title: "直す", body: "本文" };

	// Pressing again must never create a second issue.
	it.each([
		["nothing was created", {}, true, "Issueを作れませんでした"],
		["the issue exists", { creating: true, created: 7 }, true, "始められませんでした"],
		["it is unknown", { creating: true }, false, "作れたか分かりません"],
	])("after a failure when %s", (_description, creation, canPress, text) => {
		const result = describeResult({ draft, ...creation }, false);
		expect(result.canPress).toBe(canPress);
		expect(result.text).toContain(text);
	});

	it("cannot be accepted again after it was carried out", () => {
		const result = describeResult({ draft, creating: true, created: 7 }, true);
		expect(result.canPress).toBe(false);
		expect(result.text).toContain("https://github.com/owner/repo/issues/7");
	});
});

describe("a conversation", () => {
	const message = { channel: "C1", thread: "1", ts: "1", text: "こんにちは", isMention: true };
	const stored: StoredConversation = {
		channel: "C1",
		thread: "1",
		turns: [],
		waiting: [{ ts: "1", text: "こんにちは" }],
		seen: ["1"],
	};

	it("starts with a mention, and then takes every new message", () => {
		expect(addMessage(undefined, { ...message, isMention: false })).toBeUndefined();
		expect(addMessage(undefined, message)).toEqual(stored);
		expect(addMessage(stored, message)).toBeUndefined();
		const second = addMessage(stored, { ...message, ts: "2", isMention: false });
		expect(second?.waiting.map(({ ts }) => ts)).toEqual(["1", "2"]);
	});

	it("asks Claude only once for the same questions", () => {
		const waiting = [...stored.waiting, { ts: "2", text: "続き" }];
		expect(decideAnswer({ ...stored, waiting: [] })).toBeUndefined();
		expect(decideAnswer({ ...stored, waiting })).toEqual({ questions: waiting, canAsk: true });
		expect(decideAnswer({ ...stored, waiting, answering: 1 })).toEqual({
			questions: [waiting[0]],
			canAsk: false,
		});
	});

	it("keeps messages that arrived during the answer", () => {
		const late = { ts: "2", text: "続き" };
		const added = [{ role: "user" as const, content: "こんにちは" }, ...buildAnswerTurns("はい", [])];
		const latest = { ...stored, waiting: [...stored.waiting, late], answering: 1 };
		expect(finishAnswer(latest, 1, added)).toEqual({
			...stored,
			turns: added,
			waiting: [late],
			answering: undefined,
		});
	});
});
