import { describe, expect, it } from "vite-plus/test";
import type { MergeResult } from "../src/github/branches";
import { comments } from "../src/factory/issue-job";
import type { IssueJob, Report } from "../src/factory/issue-job";
import { decide } from "../src/factory/job-state";
import type { JobAction, JobEvent, JobState } from "../src/factory/job-state";

const now = 1_000_000;
const week = 7 * 24 * 60 * 60 * 1000;
const url = "https://github.com/test-owner/test-repo/pull/7";
const request = {
	repository: "test-owner/test-repo",
	issue: 1,
	title: "タイトル",
	body: "本文",
	delivery: "delivery-1",
};
const phases = [
	"queued",
	"starting",
	"working",
	"waiting",
	"approved",
	"publishing",
	"merging",
	"done",
] as const;

type Phase = IssueJob["phase"];

function jobIn(phase: Phase, changes: Partial<Extract<IssueJob, { kind: "fix" }>> = {}): IssueJob {
	const base = { branch: "agent/issue-1-aaaaaaaa", lastCommit: "a", fixAttempts: 0, prUrl: url };
	return { ...request, ...base, kind: "fix", failedRunId: 1, phase, ...changes };
}

function stateIn(phase: Phase, changes: Partial<JobState> = {}): JobState {
	return {
		job: jobIn(phase),
		approved: false,
		hasSavedChanges: false,
		approvalDeadline: undefined,
		taskDeadline: undefined,
		pendingComment: undefined,
		...changes,
	};
}

const emptyState: JobState = { ...stateIn("done"), job: undefined };
const onPull = (report: Report) => ({ ...report, pull: 7 });
const typesOf = (actions: Array<JobAction>) => actions.map(({ type }) => type);

const workRequested = (delivery: string): JobEvent => ({
	type: "work-requested",
	request: { ...request, delivery },
	branch: "agent/issue-1-bbbbbbbb",
});
const checkFailed: JobEvent = {
	type: "check-failed",
	failure: { runId: 2, branch: "agent/issue-1-aaaaaaaa", commit: "a" },
};
const prepared = (commit: string): JobEvent => ({ type: "prepared", prompt: "p", commit });
const reviewSubmitted = (id: number): JobEvent => ({
	type: "review-submitted",
	review: { id, pull: 7 },
	branch: "agent/issue-1-aaaaaaaa",
});
const point = (verdict: "valid" | "invalid" | "unclear", source = 1) => ({
	source,
	claim: `claim ${source}`,
	verdict,
	reason: "reason",
});
const judged = (points: Array<ReturnType<typeof point>>): JobEvent => ({
	type: "task-ended",
	status: {
		state: "succeeded",
		result: "",
		output: JSON.stringify({ points }),
		deniedOperations: [],
	},
});
const succeeded: JobEvent = {
	type: "task-ended",
	status: { state: "succeeded", result: "Done", deniedOperations: [{ tool: "Bash", count: 1 }] },
};

describe("which events each phase accepts", () => {
	// Every other combination leaves the job as it is.
	const accepted: Array<[string, JobEvent, Array<Phase>]> = [
		["a new agent label", workRequested("delivery-2"), ["waiting", "done"]],
		["the same agent label again", workRequested("delivery-1"), []],
		// Before the end, it is only recorded.
		["a failed check", checkFailed, [...phases]],
		["a review", reviewSubmitted(1), [...phases]],
		["an empty review", { type: "review-empty" }, ["starting"]],
		["an approval", { type: "approval-changed", approved: true }, ["waiting"]],
		["a removed approval", { type: "approval-changed", approved: false }, []],
		["a prepared container", prepared("b"), ["starting"]],
		["a started task", { type: "task-started" }, ["starting"]],
		["an ended task", succeeded, ["working"]],
		["lost changes", { type: "collected", changes: "lost" }, ["publishing"]],
		["a pull request", { type: "published", result: { state: "no-changes" } }, ["publishing"]],
		["a failure", { type: "operation-failed", error: "e" }, ["starting", "publishing"]],
		["a finished comment", { type: "comment-finished" }, []],
	];

	it.each(accepted)("%s", (_description, event, expected) => {
		const changed = phases.filter((phase) => {
			const state = stateIn(phase);
			return decide(state, event, now).state.job !== state.job;
		});
		expect(changed).toEqual(expected);
	});

	it("ignores results when there is no job", () => {
		expect(decide(emptyState, { type: "review-empty" }, now)).toEqual({
			state: emptyState,
			actions: [],
		});
	});
});

describe("starting work", () => {
	it("queues a new job and removes what an earlier one saved", () => {
		const state = stateIn("waiting", {
			approved: true,
			hasSavedChanges: true,
			approvalDeadline: now + 1,
			pendingComment: { text: "前の結果" },
		});
		expect(decide(state, workRequested("delivery-2"), now)).toEqual({
			state: {
				job: {
					...request,
					delivery: "delivery-2",
					branch: "agent/issue-1-bbbbbbbb",
					kind: "create",
					phase: "queued",
					fixAttempts: 0,
				},
				approved: true,
				hasSavedChanges: false,
				approvalDeadline: undefined,
				pendingComment: { text: "前の結果" },
			},
			alarm: now,
			actions: [],
		});
	});

	it("counts a fix before it starts", () => {
		const { state, alarm } = decide(stateIn("done"), checkFailed, now);
		expect(state.job).toMatchObject({
			kind: "fix",
			phase: "queued",
			failedRunId: 2,
			fixAttempts: 1,
		});
		expect(alarm).toBe(now);
	});

	it.each([
		["another branch", { branch: "other" }],
		["another commit", { commit: "b" }],
	])("does not fix a failure on %s", (_description, changes) => {
		const failure = { runId: 2, branch: "agent/issue-1-aaaaaaaa", commit: "a", ...changes };
		const state = stateIn("done");
		expect(decide(state, { type: "check-failed", failure }, now)).toEqual({ state, actions: [] });
	});

	it("only comments when the limit of fixes is reached", () => {
		const state = stateIn("done", { job: jobIn("done", { fixAttempts: 2 }) });
		expect(decide(state, checkFailed, now)).toEqual({
			state,
			actions: [{ type: "comment", comment: onPull(comments.couldNotFix()) }],
		});
	});

	it("starts the task only on the commit that the factory made last", () => {
		expect(decide(stateIn("starting"), prepared("a"), now).actions).toEqual([
			{ type: "start-task", prompt: "p" },
		]);
		expect(decide(stateIn("starting"), prepared("b"), now).state.pendingComment).toEqual(onPull(comments.branchMoved()));
	});
});

describe("an alarm", () => {
	const alarm: JobEvent = { type: "alarm" };

	it.each<[Phase, Phase, Array<string>]>([
		["queued", "starting", ["prepare"]],
		["working", "working", ["check-task"]],
		["approved", "publishing", ["publish"]],
		["done", "done", ["check-task"]],
	])("in %s leads to %s", (phase, next, actions) => {
		const decision = decide(stateIn(phase, { hasSavedChanges: true }), alarm, now);
		expect(decision.state.job?.phase).toBe(next);
		expect(typesOf(decision.actions)).toEqual(actions);
	});

	it.each<[Phase]>([["starting"], ["publishing"]])("reports an interruption in %s", (phase) => {
		const decision = decide(stateIn(phase), alarm, now);
		expect(decision.state.job?.phase).toBe("done");
		expect(decision.state.pendingComment).toEqual(onPull(comments.interrupted("fix")));
	});

	it.each(phases)("sends a saved comment before anything else in %s", (phase) => {
		const state = stateIn(phase, { pendingComment: { text: "結果" } });
		expect(decide(state, alarm, now)).toEqual({
			state,
			alarm: now,
			actions: [{ type: "send-pending-comment" }],
		});
	});

	it("waits for the approval until the deadline", () => {
		const state = stateIn("waiting", { approvalDeadline: now + 1, hasSavedChanges: true });
		expect(decide(state, alarm, now)).toEqual({ state, alarm: now + 1, actions: [] });

		const expired = decide(state, alarm, now + 1).state;
		expect(expired.job?.phase).toBe("done");
		expect(expired.hasSavedChanges).toBe(false);
		expect(expired.pendingComment).toEqual(onPull(comments.approvalExpired("fix")));
	});

	it("checks a task that was started through the API", () => {
		expect(decide(emptyState, alarm, now).actions).toEqual([{ type: "check-task" }]);
	});
});

const checked = (running: boolean): JobEvent => ({ type: "task-checked", running });

describe("the time limit of a task", () => {
	const minute = 60 * 1000;

	it.each([
		["of a job", stateIn("starting")],
		["from the API", emptyState],
	])("starts with a task %s", (_description, state) => {
		const decision = decide(state, { type: "task-started" }, now);
		expect(decision.state.taskDeadline).toBe(now + 30 * minute);
		expect(decision.alarm).toBe(now + minute);
		expect(decision.state.job?.phase).toBe(state.job && "working");
	});

	it.each([
		["in a minute", now + 2 * minute, now + minute],
		["at the deadline", now + 1, now + 1],
		["in a minute without a deadline", undefined, now + minute],
	])("checks a running task again %s", (_description, taskDeadline, alarm) => {
		const state = stateIn("working", { taskDeadline });
		expect(decide(state, checked(true), now)).toEqual({ state, alarm, actions: [] });
	});

	it("stops a task at the deadline", () => {
		for (const state of [stateIn("working"), emptyState]) {
			const due = { ...state, taskDeadline: now };
			expect(decide(due, checked(true), now)).toEqual({
				state: due,
				actions: [{ type: "stop-task", error: "The task was stopped after 30 minutes" }],
			});
		}
	});

	it("reads the result only for a job", () => {
		const ended = (state: JobState) => decide({ ...state, taskDeadline: now }, checked(false), now);
		expect(ended(stateIn("working"))).toMatchObject({
			state: { taskDeadline: now },
			actions: [{ type: "read-task" }],
		});
		expect(ended(emptyState)).toEqual({ state: emptyState, actions: [] });
	});

	it("forgets the deadline when the result was read", () => {
		const { state } = decide(stateIn("working", { taskDeadline: now }), succeeded, now);
		expect(state.taskDeadline).toBeUndefined();
	});

	it("does not delay work that was requested during the check", () => {
		expect(decide(stateIn("queued"), checked(true), now).alarm).toBeUndefined();
	});
});

describe("ending a job", () => {
	it("saves the result of the task and collects the changes", () => {
		const { state, actions } = decide(stateIn("working"), succeeded, now);
		expect(state.job).toMatchObject({
			phase: "publishing",
			result: "Done",
			deniedOperations: [{ tool: "Bash", count: 1 }],
		});
		expect(actions).toEqual([{ type: "collect-changes" }]);
	});

	it.each([
		{ kind: "create" as const, report: comments.noChanges("Done") },
		{ kind: "fix" as const, failedRunId: 1, report: comments.couldNotFix("Done") },
	])("ends a $kind job without changes", ({ report, ...kind }) => {
		const { state } = decide(
			stateIn("publishing", { job: { ...jobIn("publishing", { result: "Done" }), ...kind } }),
			{ type: "collected", changes: "none" },
			now,
		);
		expect(state.job?.phase).toBe("done");
		expect(state.pendingComment).toEqual(kind.kind === "create" ? report : onPull(report));
	});

	it("keeps the destination of a comment when a new run replaces the job", () => {
		const ended = decide(stateIn("starting"), prepared("b"), now).state;
		const { state } = decide(ended, workRequested("delivery-2"), now);
		expect(state.job).toMatchObject({ kind: "create", phase: "queued" });
		expect(state.job?.prUrl).toBeUndefined();
		expect(state.pendingComment).toEqual(onPull(comments.branchMoved()));
	});

	it("reports the new pull request on the issue", () => {
		const job: IssueJob = { ...jobIn("publishing"), kind: "create", prUrl: undefined };
		const result = { state: "opened" as const, url, number: 7, branch: job.branch, commit: "b" };
		const { state } = decide(stateIn("publishing", { job }), { type: "published", result }, now);
		expect(state.pendingComment).toEqual(comments.opened(url));
	});

	it("stops the container before it publishes", () => {
		const decision = decide(stateIn("publishing"), { type: "collected", changes: "saved" }, now);
		expect(typesOf(decision.actions)).toEqual(["stop-container", "publish"]);
	});

	const needsApproval: JobEvent = {
		type: "published",
		result: { state: "needs-approval", paths: ["package.json"] },
	};

	it("waits for an approval of dependency changes", () => {
		const decision = decide(stateIn("publishing", { hasSavedChanges: true }), needsApproval, now);
		expect(decision.state).toMatchObject({
			job: { phase: "waiting" },
			hasSavedChanges: true,
			approvalDeadline: now + week,
			pendingComment: onPull(comments.needsApproval(jobIn("waiting"), ["package.json"])),
		});
		// Not the deadline, so that a restart does not delay the comment.
		expect(decision.alarm).toBe(now);
	});

	it("closes the issue of a schedule when nothing changed", () => {
		const done = jobIn("publishing", { result: "Done", scheduled: true });
		const job: IssueJob = { ...done, kind: "create" };
		const noChanges = { type: "published", result: { state: "no-changes" } } as const;
		const decision = decide(stateIn("publishing", { job }), noChanges, now);
		expect(decision.state.job?.phase).toBe("done");
		expect(decision.state.pendingComment).toEqual({
			...comments.nothingToDo("Done"),
			close: true,
		});
	});

	it("adds the summary of the task to the approval request", () => {
		const job = jobIn("publishing", { result: "Done" });
		const decision = decide(
			stateIn("publishing", { job, hasSavedChanges: true }),
			needsApproval,
			now,
		);
		expect(decision.state.pendingComment).toEqual(
			onPull(comments.needsApproval(jobIn("waiting"), ["package.json"], "Done")),
		);
	});

	it("does not wait when the approval arrived in the meantime", () => {
		const decision = decide(stateIn("publishing", { approved: true }), needsApproval, now);
		expect(decision.state.job?.phase).toBe("approved");
		expect(decision.state.pendingComment).toBeUndefined();
		expect(decision.alarm).toBe(now);
	});

	it("records the commit and uses up the approval", () => {
		const state = stateIn("publishing", { approved: true, hasSavedChanges: true });
		const event: JobEvent = { type: "published", result: { state: "committed", commit: "b" } };
		const decision = decide(state, event, now);
		expect(decision.state).toMatchObject({
			// main can have moved in the meantime.
			job: { phase: "merging", kind: "merge", lastCommit: "b" },
			approved: false,
			hasSavedChanges: false,
		});
		expect(decision.alarm).toBe(now);
		expect(typesOf(decision.actions)).toEqual(["stop-container", "send-pending-comment"]);
	});

	it.each<[string, Phase, JobEvent]>([
		["the task is lost", "working", { type: "task-ended", status: { state: "lost" } }],
		["no changes are found", "publishing", { type: "collected", changes: "lost" }],
		["the saved changes are gone", "approved", { type: "alarm" }],
	])("keeps the approval for the next run when %s", (_description, phase, event) => {
		const { state } = decide(stateIn(phase, { approved: true }), event, now);
		expect(state.job?.phase).toBe("done");
		expect(state.approved).toBe(true);
		expect(state.pendingComment).toEqual(onPull(comments.changesLost("fix")));
	});
});

describe("a failed check during other work", () => {
	const failed = { runId: 2, commit: "a" };

	it("is fixed when the work ends without a new commit", () => {
		const recorded = decide(stateIn("publishing"), checkFailed, now).state;
		expect(recorded.job).toMatchObject({ phase: "publishing", failedCheck: failed });

		const ended = decide(recorded, { type: "collected", changes: "none" }, now);
		expect(ended.state.job).toMatchObject({
			kind: "fix",
			phase: "queued",
			failedRunId: 2,
			fixAttempts: 1,
		});
		expect(ended.state.pendingComment).toEqual(onPull(comments.couldNotFix("")));
		expect(ended.alarm).toBe(now);
	});

	it.each([
		["the work made a new commit", { failedCheck: failed, mergeStopped: true }, "b"],
		["the limit of fixes is reached", { failedCheck: failed, fixAttempts: 2 }, undefined],
	])("is not fixed when %s", (_description, changes, commit) => {
		const event: JobEvent = commit
			? { type: "published", result: { state: "committed", commit } }
			: { type: "collected", changes: "none" };
		const state = stateIn("publishing", { job: jobIn("publishing", changes) });
		expect(decide(state, event, now).state.job).toMatchObject({
			phase: "done",
			failedCheck: undefined,
		});
	});
});

const checking = (changes: Partial<IssueJob> = {}): JobState =>
	stateIn("working", {
		job: {
			...jobIn("working"),
			...changes,
			kind: "review-check",
			review: { id: 1, pull: 7 },
			reviewedCommit: "a",
			commentCount: 2,
			reviews: 1,
		},
	});

describe("a review", () => {
	it("is checked at once when no work runs, and only once", () => {
		const { state, alarm } = decide(stateIn("done"), reviewSubmitted(1), now);
		expect(state.job).toMatchObject({
			kind: "review-check",
			phase: "queued",
			review: { id: 1, pull: 7 },
			reviews: 1,
			waitingReviews: [],
		});
		expect(alarm).toBe(now);
		expect(decide(state, reviewSubmitted(1), now)).toEqual({ state, actions: [] });
	});

	it("waits for the current work and for the fix of failed checks", () => {
		let { state } = decide(stateIn("publishing"), reviewSubmitted(1), now);
		expect(state.job).toMatchObject({ phase: "publishing", waitingReviews: [{ id: 1, pull: 7 }] });
		state = decide(state, checkFailed, now).state;
		state = decide(state, { type: "operation-failed", error: "e" }, now).state;
		expect(state.job).toMatchObject({ kind: "fix", phase: "queued" });
		state = { ...state, pendingComment: undefined };
		state = decide(state, { type: "alarm" }, now).state;
		state = decide(state, { type: "operation-failed", error: "e" }, now).state;
		expect(state.job).toMatchObject({ kind: "review-check", phase: "queued", waitingReviews: [] });
	});

	it("gets only one comment over the limit", () => {
		const job = { ...jobIn("done"), reviews: 2 };
		const { state, actions } = decide(stateIn("done", { job }), reviewSubmitted(3), now);
		expect(state.job?.phase).toBe("done");
		expect(actions).toEqual([{ type: "comment", comment: onPull(comments.reviewLimit()) }]);
		expect(decide(state, reviewSubmitted(4), now).actions).toEqual([]);
	});

	it("is ignored on another branch", () => {
		const state = stateIn("done");
		const event: JobEvent = {
			type: "review-submitted",
			review: { id: 1, pull: 7 },
			branch: "agent/issue-1-cccccccc",
		};
		expect(decide(state, event, now)).toEqual({ state, actions: [] });
	});

	it("does not count when it says nothing about the code", () => {
		const queued = decide(stateIn("done"), reviewSubmitted(1), now).state;
		const starting = decide(queued, { type: "alarm" }, now).state;
		const { state } = decide(starting, { type: "review-empty" }, now);
		expect(state.job).toMatchObject({ phase: "done", reviews: 0 });
		expect(state.pendingComment).toBeUndefined();
	});

	it("is fixed in a new container, with only the points that are right", () => {
		const points = [point("valid", 1), point("invalid", 2), point("unclear", 0)];
		const decision = decide(checking({ fixAttempts: 2 }), judged(points), now);
		expect(decision.state.job).toMatchObject({
			kind: "review-fix",
			phase: "queued",
			points: [points[0]],
			reviewedCommit: "a",
			fixAttempts: 0,
		});
		expect(decision.state.pendingComment).toEqual(onPull(comments.reviewConfirmed(points)));
		expect(decision.alarm).toBe(now);
		expect(typesOf(decision.actions)).toEqual(["stop-container", "send-pending-comment"]);
	});

	it("is not fixed when no point is right", () => {
		const points = [point("invalid", 1), point("unclear", 2)];
		const { state } = decide(checking(), judged(points), now);
		expect(state.job?.phase).toBe("done");
		expect(state.pendingComment).toEqual(onPull(comments.reviewRejected(points)));
	});

	it("fails without verdicts", () => {
		const { state } = decide(checking(), succeeded, now);
		expect(state.job?.phase).toBe("done");
		expect(state.pendingComment?.text).toContain("had no verdicts");
	});

	it("is not fixed on another commit than the checked one", () => {
		const queued = decide(checking(), judged([point("valid"), point("valid", 2)]), now).state;
		const starting = decide({ ...queued, pendingComment: undefined }, { type: "alarm" }, now).state;
		expect(starting.job).toMatchObject({ kind: "review-fix", phase: "starting" });
		expect(typesOf(decide(starting, prepared("a"), now).actions)).toEqual(["start-task"]);
		expect(decide(starting, prepared("b"), now).state.pendingComment).toEqual(onPull(comments.branchMoved()));
	});
});

const inspected = (head: string, parents: Array<string> = []): JobEvent => ({
	type: "branch-inspected",
	branch: { state: "open", head, parents, main: "m" },
});
const merged = (result: MergeResult): JobEvent => ({ type: "main-merged", result });

describe("merging main", () => {
	const branch = "agent/issue-1-aaaaaaaa";
	const moved: JobEvent = { type: "main-moved", branch };
	const merging = (changes: Partial<Extract<IssueJob, { kind: "merge" }>> = {}): JobState =>
		stateIn("merging", {
			job: { ...jobIn("merging"), target: undefined, mergeWaiting: false, ...changes, kind: "merge" },
		});

	it("starts when the job is done, and waits for other work", () => {
		const done = decide(stateIn("done"), moved, now);
		expect(done.state.job).toMatchObject({ phase: "merging", kind: "merge", mergeWaiting: false });
		expect(done.alarm).toBe(now);

		const working = decide(stateIn("working"), moved, now);
		expect(working.state.job).toMatchObject({ phase: "working", kind: "fix", mergeWaiting: true });
		expect(working.alarm).toBeUndefined();
	});

	it.each<[string, JobState, string]>([
		["another branch", stateIn("done"), "agent/issue-1-cccccccc"],
		["no job", emptyState, branch],
		[
			"no commit yet",
			stateIn("working", { job: jobIn("working", { lastCommit: undefined }) }),
			branch,
		],
		["too many conflicts", stateIn("done", { job: jobIn("done", { mergeStopped: true }) }), branch],
	])("is ignored with %s", (_description, state, name) => {
		expect(decide(state, { type: "main-moved", branch: name }, now)).toEqual({
			state,
			actions: [],
		});
	});

	it("saves the commit on main before it asks GitHub to merge", () => {
		const { state, actions } = decide(merging(), inspected("a"), now);
		expect(state.job).toMatchObject({ phase: "merging", target: "m" });
		expect(actions).toEqual([{ type: "merge-main", target: "m" }]);
	});

	it("records a merge without a comment", () => {
		const event = merged({ state: "merged", commit: "b", parents: ["a", "m"] });
		const { state, actions } = decide(merging({ target: "m" }), event, now);
		expect(state.job).toMatchObject({ phase: "done", lastCommit: "b" });
		expect(state.job?.mergeFixes ?? 0).toBe(0);
		expect(state.pendingComment).toBeUndefined();
		expect(actions).toEqual([]);
	});

	it("does not record a merge on top of a commit from a person", () => {
		const event = merged({ state: "merged", commit: "b", parents: ["person", "m"] });
		const { state } = decide(merging({ target: "m" }), event, now);
		expect(state.job).toMatchObject({ phase: "done", lastCommit: "a" });
	});

	it("does nothing when the branch already has main", () => {
		const { state, actions } = decide(
			merging({ target: "m" }),
			merged({ state: "up-to-date" }),
			now,
		);
		expect(state.job).toMatchObject({ phase: "done", lastCommit: "a" });
		expect(actions).toEqual([]);
	});

	it.each<[string, JobEvent]>([
		["a commit from a person", inspected("person", ["a"])],
		["a merge of another commit", inspected("person", ["a", "other"])],
		["a merge the other way around", inspected("person", ["m", "a"])],
		["a closed pull request", { type: "branch-inspected", branch: { state: "closed" } }],
	])("leaves the branch as it is with %s", (_description, event) => {
		const { state, actions } = decide(merging({ target: "m" }), event, now);
		expect(state.job).toMatchObject({ phase: "done", lastCommit: "a" });
		expect(state.pendingComment).toBeUndefined();
		expect(actions).toEqual([]);
	});

	it("records its own merge after a restart", () => {
		const interrupted = merging({ target: "m" });
		expect(typesOf(decide(interrupted, { type: "alarm" }, now).actions)).toEqual([
			"inspect-branch",
		]);
		const { state, actions } = decide(interrupted, inspected("b", ["a", "m"]), now);
		expect(state.job).toMatchObject({ phase: "done", lastCommit: "b" });
		expect(actions).toEqual([]);
	});

	it("counts a conflict before Claude Code starts", () => {
		const { state, alarm, actions } = decide(
			merging({ target: "m", fixAttempts: 2 }),
			merged({ state: "conflict" }),
			now,
		);
		expect(state.job).toMatchObject({ phase: "queued", kind: "merge", mergeFixes: 1, target: "m" });
		expect(state.job?.fixAttempts).toBe(2);
		expect(alarm).toBe(now);
		expect(actions).toEqual([]);
	});

	it("does not start Claude Code for a fourth conflict", () => {
		const conflict = merged({ state: "conflict" });
		const { state } = decide(merging({ target: "m", mergeFixes: 3 }), conflict, now);
		expect(state.job).toMatchObject({ phase: "done", mergeFixes: 3, mergeStopped: true });
		expect(state.pendingComment).toEqual(onPull(comments.mergeLimit()));
		expect(decide(state, moved, now).actions).toEqual([]);
		expect(decide(state, moved, now).state.job?.phase).toBe("done");
	});

	it("fixes a failed check only after the merge", () => {
		const during = decide(merging({ target: "m" }), checkFailed, now);
		expect(during.state.job?.phase).toBe("merging");
		expect(during.actions).toEqual([]);

		const unchanged = decide(during.state, merged({ state: "up-to-date" }), now);
		expect(unchanged.state.job).toMatchObject({ phase: "queued", kind: "fix" });

		// The failure is about the commit before the merge.
		const event = merged({ state: "merged", commit: "b", parents: ["a", "m"] });
		expect(decide(during.state, event, now).state.job?.phase).toBe("done");
	});

	it("tells the person when GitHub fails", () => {
		const event: JobEvent = { type: "operation-failed", error: "GitHub: 500" };
		const { state } = decide(merging({ target: "m" }), event, now);
		expect(state.job?.phase).toBe("done");
		expect(state.pendingComment).toEqual(onPull(comments.mergeFailed("GitHub: 500")));
	});
});
