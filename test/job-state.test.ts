import { describe, expect, it } from "vite-plus/test";
import { comments } from "../src/factory/issue-job";
import type { IssueJob } from "../src/factory/issue-job";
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
	"done",
] as const;

type Phase = IssueJob["phase"];

function jobIn(phase: Phase, changes: Partial<IssueJob> = {}): IssueJob {
	const base = { branch: "agent/issue-1-aaaaaaaa", lastCommit: "a", fixAttempts: 0, prUrl: url };
	return { ...request, ...base, kind: "fix", failedRunId: 1, phase, ...changes };
}

function stateIn(phase: Phase, changes: Partial<JobState> = {}): JobState {
	return {
		job: jobIn(phase),
		approved: false,
		hasSavedChanges: false,
		approvalDeadline: undefined,
		pendingComment: undefined,
		...changes,
	};
}

const emptyState: JobState = { ...stateIn("done"), job: undefined };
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
const succeeded: JobEvent = {
	type: "task-ended",
	status: { state: "succeeded", result: "Done", deniedOperations: [{ tool: "Bash", count: 1 }] },
};

describe("which events each phase accepts", () => {
	// Every other combination leaves the job as it is.
	const accepted: Array<[string, JobEvent, Array<Phase>]> = [
		["a new agent label", workRequested("delivery-2"), ["waiting", "done"]],
		["the same agent label again", workRequested("delivery-1"), []],
		["a failed check", checkFailed, ["done"]],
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
		expect(decide(emptyState, { type: "task-started" }, now)).toEqual({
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
			pendingComment: "前の結果",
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
				pendingComment: "前の結果",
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
			actions: [{ type: "comment", text: comments.couldNotFix(url) }],
		});
	});

	it("starts the task only on the commit that the factory made last", () => {
		expect(decide(stateIn("starting"), prepared("a"), now).actions).toEqual([
			{ type: "start-task", prompt: "p" },
		]);
		expect(decide(stateIn("starting"), prepared("b"), now).state.pendingComment).toBe(
			comments.branchMoved(url),
		);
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
		expect(decision.state.pendingComment).toBe(comments.interrupted);
	});

	it.each(phases)("sends a saved comment before anything else in %s", (phase) => {
		const state = stateIn(phase, { pendingComment: "結果" });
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
		expect(expired.pendingComment).toBe(comments.approvalExpired);
	});

	it("checks a task that was started through the API", () => {
		expect(decide(emptyState, alarm, now).actions).toEqual([
			{ type: "check-task", reportEnd: false },
		]);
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
		{ kind: "create" as const, text: comments.noChanges("Done") },
		{ kind: "fix" as const, failedRunId: 1, text: comments.couldNotFix(url, "Done") },
	])("ends a $kind job without changes", ({ text, ...kind }) => {
		const { state } = decide(
			stateIn("publishing", { job: { ...jobIn("publishing", { result: "Done" }), ...kind } }),
			{ type: "collected", changes: "none" },
			now,
		);
		expect(state.job?.phase).toBe("done");
		expect(state.pendingComment).toBe(text);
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
			pendingComment: comments.needsApproval(["package.json"]),
		});
		// Not the deadline, so that a restart does not delay the comment.
		expect(decision.alarm).toBe(now);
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
			job: { phase: "done", lastCommit: "b" },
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
		expect(state.pendingComment).toBe(comments.changesLost);
	});
});
