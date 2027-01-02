import { creationStatus } from "./issue-creation";
import type { IssueCreation } from "./issue-creation";
import type { Report } from "./issue-job";

const retryInterval = 10 * 60 * 1000;
const maxAttempts = 3;
const day = 24 * 60 * 60 * 1000;
// Japan has no daylight saving time, so its offset is always the same.
const japanOffset = 9 * 60 * 60 * 1000;
const weekdays = "日月火水木金土";

// When to work, in Japan time. Without a weekday or a date, it is every day.
export type Timing = { hour: number; minute: number; weekday?: number; date?: number };

// The issue as it was when the owner added the label. Later edits have no effect.
// With `proposed`, the owner accepted it in Slack and the bot created the issue.
export type ScheduleIssue = {
	repository: string;
	issue: number;
	title: string;
	body: string;
	proposed?: boolean;
};

// The creation is that of the issue for `nextRun`.
export type StoredSchedule = IssueCreation & {
	request: Omit<ScheduleIssue, "body" | "proposed"> & { task: string; timing: Timing };
	nextRun: number;
	// Failures to create the issue for `nextRun`
	attempts: number;
	// The issue that was created most recently
	lastIssue?: number;
	// The open issue for which skipping was already reported
	reportedOpen?: number;
};

// Reads the text that GitHub makes from .github/ISSUE_TEMPLATE/schedule.yml
export function parseSchedule(body: string): { timing: Timing; task: string } | undefined {
	const form = /^### 頻度\n+([^\n]+)\n+### 時刻\n+([^\n]+)\n+### 頼みたいこと\n+([\s\S]+)$/.exec(
		body.replaceAll("\r\n", "\n").trim(),
	);
	const time = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(form?.[2].trim() ?? "");
	const task = form?.[3].trim();

	// GitHub writes this for a field that was left empty.
	if (!form || !time || !task || task === "_No response_") {
		return undefined;
	}

	const clock = { hour: Number(time[1]), minute: Number(time[2]) };
	const frequency = form[1].trim();
	const weekday = /^毎週([日月火水木金土])曜日$/.exec(frequency);
	// Every month has these dates.
	const date = /^毎月([1-9]|1\d|2[0-8])日$/.exec(frequency);

	if (weekday) {
		return { timing: { ...clock, weekday: weekdays.indexOf(weekday[1]) }, task };
	}

	if (date) {
		return { timing: { ...clock, date: Number(date[1]) }, task };
	}

	return frequency === "毎日" ? { timing: clock, task } : undefined;
}

// The same text as the form makes, for a schedule that was not written there
export function buildScheduleBody(frequency: string, time: string, task: string): string {
	return `### 頻度\n\n${frequency}\n\n### 時刻\n\n${time}\n\n### 頼みたいこと\n\n${task}`;
}

// The first time after `after`
export function nextRun({ hour, minute, weekday, date }: Timing, after: number): number {
	const today = Math.floor((after + japanOffset) / day) * day;

	for (let midnight = today; ; midnight += day) {
		// The UTC parts of this value are the date in Japan.
		const inJapan = new Date(midnight);
		const time = midnight + (hour * 60 + minute) * 60 * 1000 - japanOffset;

		if (
			time > after &&
			(weekday === undefined || inJapan.getUTCDay() === weekday) &&
			(date === undefined || inJapan.getUTCDate() === date)
		) {
			return time;
		}
	}
}

export function describeDate(time: number): string {
	const inJapan = new Date(time + japanOffset);
	return `${inJapan.getUTCMonth() + 1}月${inJapan.getUTCDate()}日`;
}

export function describeTime(time: number): string {
	const inJapan = new Date(time + japanOffset);
	const minute = String(inJapan.getUTCMinutes()).padStart(2, "0");
	return `${describeDate(time)}(${weekdays[inJapan.getUTCDay()]}) ${inJapan.getUTCHours()}:${minute}`;
}

export const scheduleComments = {
	// The label counts only on an issue that the owner wrote.
	registered: (time: number, proposed = false) => ({
		text: `予定を登録しました。次は${describeTime(time)}(日本時間)に作業を始めます。\n\n止めるには、このIssueを閉じてください。${proposed ? "内容を変えるには、このIssueを閉じてから、Slackでもう一度登録してください。" : "内容を変えるには、本文を編集してから `57-brewer:schedule` ラベルを外して付け直してください。"}`,
	}),
	invalid: {
		text: "予定を登録できませんでした。Issueフォームと同じ形で、頻度、時刻、頼みたいことを書いてください。直したら、`57-brewer:schedule` ラベルを外して付け直してください。",
	},
	skipped: (issue: number, time: number) => ({
		text: `前回の #${issue} が開いているため、今回は作業を始めませんでした。#${issue} を閉じると、次の回から再開します。次は${describeTime(time)}(日本時間)です。`,
		notice: `前回の #${issue} が開いているため、予定の作業を始めませんでした。`,
	}),
	uncertain: (time: number) => ({
		text: `GitHubとの通信が途中で切れたため、今回の作業を始められませんでした。作業の始まっていないIssueが残っていたら、閉じてください。次は${describeTime(time)}(日本時間)です。`,
		notice: "予定の作業を始められませんでした。",
	}),
	failed: (time: number) => ({
		text: `途中で失敗したため、今回の作業を始められませんでした。次は${describeTime(time)}(日本時間)です。`,
		notice: "予定の作業を始められませんでした。",
	}),
} satisfies Record<string, Report | ((...args: Array<never>) => Report)>;

export type RunOutcome =
	| { type: "started" }
	// The previous issue is still open, so nothing was started.
	| { type: "skipped"; openIssue: number }
	// The creation as it was stored after the failure
	| { type: "failed"; creation: IssueCreation };

export type AfterRun = { changes: Partial<StoredSchedule>; alarm: number; report?: Report };

// Decides what follows a run. `schedule` is the one that the run started with.
export function decideAfterRun(
	{ request, attempts, reportedOpen }: StoredSchedule,
	outcome: RunOutcome,
	now: number,
): AfterRun {
	const time = nextRun(request.timing, now);
	const next: AfterRun = {
		changes: { nextRun: time, attempts: 0, creating: undefined, created: undefined },
		alarm: time,
	};

	switch (outcome.type) {
		case "started":
			return next;
		case "skipped":
			return outcome.openIssue === reportedOpen
				? next
				: {
						...next,
						changes: { ...next.changes, reportedOpen: outcome.openIssue },
						report: scheduleComments.skipped(outcome.openIssue, time),
					};
		case "failed": {
			if (attempts + 1 < maxAttempts) {
				return { changes: { attempts: attempts + 1 }, alarm: now + retryInterval };
			}

			const isUncertain = creationStatus(outcome.creation) === "uncertain";
			return { ...next, report: scheduleComments[isUncertain ? "uncertain" : "failed"](time) };
		}
	}
}
