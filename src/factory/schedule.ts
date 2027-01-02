import { DurableObject } from "cloudflare:workers";
import { createIssue, isIssueOpen } from "../github/github";
import { notifyComment, sandboxName, sendComment } from "./issue-job";
import type { Report } from "./issue-job";
import { changesAfterError, creationStatus } from "./issue-creation";
import { createToken, factoryLabel } from "./publish";
import {
	decideAfterRun,
	describeDate,
	nextRun,
	parseSchedule,
	scheduleComments,
} from "./schedule-state";
import type { RunOutcome, ScheduleIssue, StoredSchedule } from "./schedule-state";

export const scheduleKey = "schedule";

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

		const outcome = await this.startWork(schedule).catch((error: unknown): RunOutcome => {
			// An alarm stops for good after some failures, so this does not throw.
			console.error("Could not start the work of a schedule", error);
			return { type: "failed", creation: this.read() ?? {} };
		});
		const { changes, alarm, report } = decideAfterRun(schedule, outcome, Date.now());

		if (report) {
			await this.comment(schedule.request, report);
		}

		this.update(changes);

		// It can be cancelled in the meantime.
		if (this.read()) {
			await this.ctx.storage.setAlarm(alarm);
		}
	}

	private async startWork(schedule: StoredSchedule): Promise<RunOutcome> {
		const { request, nextRun: time, lastIssue } = schedule;
		const { repository, title, task } = request;
		let { created } = schedule;

		if (created === undefined) {
			if (creationStatus(schedule) === "uncertain") {
				throw new Error("The previous attempt may have created the issue");
			}

			const token = await createToken(this.env, repository, { issues: "write" });

			if (lastIssue !== undefined && (await isIssueOpen(token, repository, lastIssue))) {
				return { type: "skipped", openIssue: lastIssue };
			}

			this.update({ creating: true });

			try {
				created = await createIssue(token, repository, {
					title: `${title}（${describeDate(time)}）`,
					body: `${task}\n\n---\n予定 #${request.issue} から作成しました。`,
					labels: [factoryLabel],
				});
			} catch (error) {
				this.update(changesAfterError(error));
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
		return { type: "started" };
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
