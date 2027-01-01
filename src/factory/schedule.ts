import { DurableObject } from "cloudflare:workers";
import { GitHubError } from "../github/github-api";
import { createIssue, isIssueOpen } from "../github/github";
import { notifyComment, sandboxName, sendComment } from "./issue-job";
import type { Report } from "./issue-job";
import { createToken, factoryLabel } from "./publish";

export const scheduleKey = "schedule";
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

export type StoredSchedule = {
	request: Omit<ScheduleIssue, "body" | "proposed"> & { task: string; timing: Timing };
	nextRun: number;
	// Failures to create the issue for `nextRun`
	attempts: number;
	// Set before GitHub is asked to create the issue for `nextRun`. If it is
	// still set without `created`, it is unknown whether the issue exists.
	creating?: boolean;
	created?: number;
	// The issue that was created most recently
	lastIssue?: number;
	// The open issue for which skipping was already reported
	reportedOpen?: number;
};

// Reads the text that GitHub makes from .github/ISSUE_TEMPLATE/schedule.yml
export function parseSchedule(body: string): { timing: Timing; task: string } | undefined {
	const form =
		/^### 頻度\n+([^\n]+)\n+### 時刻\n+([^\n]+)\n+### 頼みたいこと\n+([\s\S]+)$/.exec(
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

function describeDate(time: number): string {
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

// One object for each schedule, named like the sandbox of its issue. Its alarm
// is the next time to start work.
export class Schedule extends DurableObject<Env> {
	// Called when the owner adds the label. Adding it again replaces the schedule.
	// GitHub waits for this, so it does not wait for the comment.
	async register({ repository, issue, title, body, proposed }: ScheduleIssue): Promise<void> {
		const parsed = parseSchedule(body);

		if (!parsed) {
			await this.cancel();
			this.ctx.waitUntil(this.comment({ repository, issue, title }, scheduleComments.invalid));
			return;
		}

		const time = nextRun(parsed.timing, Date.now());
		this.ctx.storage.kv.put<StoredSchedule>(scheduleKey, {
			request: { repository, issue, title, ...parsed },
			nextRun: time,
			attempts: 0,
			lastIssue: this.read()?.lastIssue,
		});
		await this.ctx.storage.setAlarm(time);
		this.ctx.waitUntil(
			this.comment({ repository, issue, title }, scheduleComments.registered(time, proposed)),
		);
	}

	async cancel(): Promise<void> {
		this.ctx.storage.kv.delete(scheduleKey);
		await this.ctx.storage.deleteAlarm();
	}

	async alarm(): Promise<void> {
		const schedule = this.read();

		if (!schedule) {
			return;
		}

		// An alarm can run again after it set the next one.
		if (Date.now() < schedule.nextRun) {
			await this.ctx.storage.setAlarm(schedule.nextRun);
			return;
		}

		const { request } = schedule;
		const time = nextRun(request.timing, Date.now());

		try {
			const openIssue = await this.startWork(schedule);

			if (openIssue !== undefined && openIssue !== schedule.reportedOpen) {
				await this.comment(request, scheduleComments.skipped(openIssue, time));
				this.update({ reportedOpen: openIssue });
			}
		} catch (error) {
			console.error("Could not start the work of a schedule", error);

			// An alarm stops for good after some failures, so this does not throw.
			if (schedule.attempts + 1 < maxAttempts) {
				this.update({ attempts: schedule.attempts + 1 });
				await this.setAlarmIfActive(Date.now() + retryInterval);
				return;
			}

			const { creating, created } = this.read() ?? {};
			const isUncertain = creating && created === undefined;
			await this.comment(request, scheduleComments[isUncertain ? "uncertain" : "failed"](time));
		}

		this.update({ nextRun: time, attempts: 0, creating: undefined, created: undefined });
		await this.setAlarmIfActive(time);
	}

	// Returns the previous issue if it is still open. Then nothing is started.
	private async startWork(schedule: StoredSchedule): Promise<number | undefined> {
		const { request, nextRun: time, lastIssue } = schedule;
		const { repository, title, task } = request;
		let { created } = schedule;

		if (created === undefined) {
			if (schedule.creating) {
				throw new Error("The previous attempt may have created the issue");
			}

			const token = await createToken(this.env, repository, { issues: "write" });

			if (lastIssue !== undefined && (await isIssueOpen(token, repository, lastIssue))) {
				return lastIssue;
			}

			this.update({ creating: true });

			try {
				created = await createIssue(token, repository, {
					title: `${title}（${describeDate(time)}）`,
					body: `${task}\n\n---\n予定 #${request.issue} から作成しました。`,
					labels: [factoryLabel],
				});
			} catch (error) {
				// GitHub answered, so the issue does not exist and can be tried again.
				if (error instanceof GitHubError && error.status !== undefined) {
					this.update({ creating: undefined });
				}

				throw error;
			}

			this.update({ created, lastIssue: created });
		}

		// This ignores a delivery that it already has.
		await this.ctx.exports.AgentSandbox.getByName(sandboxName(repository, created)).startIssue({
			repository,
			issue: created,
			title,
			body: task,
			delivery: `schedule-${request.issue}-${time}`,
			scheduled: true,
		});
		return undefined;
	}

	private read(): StoredSchedule | undefined {
		return this.ctx.storage.kv.get<StoredSchedule>(scheduleKey);
	}

	// The schedule can be replaced or cancelled while GitHub is asked, so this
	// reads it again and does not bring it back.
	private update(changes: Partial<StoredSchedule>): void {
		const schedule = this.read();

		if (schedule) {
			this.ctx.storage.kv.put<StoredSchedule>(scheduleKey, { ...schedule, ...changes });
		}
	}

	private async setAlarmIfActive(time: number): Promise<void> {
		if (this.read()) {
			await this.ctx.storage.setAlarm(time);
		}
	}

	// A comment that fails must not stop the schedule.
	private async comment(
		issue: Pick<ScheduleIssue, "repository" | "issue" | "title">,
		report: Report,
	): Promise<void> {
		try {
			await sendComment(this.env, issue, report);
		} catch (error) {
			console.error("Could not comment on the schedule", error);
		}

		await notifyComment(this.env, issue, report);
	}
}
