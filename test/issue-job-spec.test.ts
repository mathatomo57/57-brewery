/// <reference types="vite-plus/client" />
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";
import { decide } from "../src/factory/job-state";
import type { JobAction, JobEvent, JobState } from "../src/factory/job-state";

// Runs the traces that Quint made from spec/issue-job.qnt through `decide`, and
// compares the states after every step.

const Integer = z.object({ "#bigint": z.string() }).transform((value) => Number(value["#bigint"]));
const ModelState = z.object({
	phase: z.string(),
	kind: z.string(),
	handler: z.string(),
	approval: z.boolean(),
	change: z.string(),
	saved: z.boolean(),
	fixAttempts: Integer,
	reviews: Integer,
	waitingReviews: Integer,
	failedCheck: Integer,
	head: Integer,
	lastCommit: Integer,
	mergeWaiting: z.boolean(),
	mergeFixes: Integer,
	mergeStopped: z.boolean(),
	headMain: Integer,
	pendingComment: z.boolean(),
});
const Trace = z.object({
	states: z.array(
		z
			.object({ "traces::issueJob::s": ModelState, "mbt::actionTaken": z.string() })
			.transform((step) => ({
				action: step["mbt::actionTaken"],
				model: step["traces::issueJob::s"],
			})),
	),
});
type ModelState = z.infer<typeof ModelState>;

const traces = Object.entries(
	import.meta.glob("../spec/traces/*.itf.json", { eager: true, import: "default" }),
).map(([path, json]) => ({
	name: path.slice(path.lastIndexOf("/") + 1),
	trace: Trace.parse(json),
}));

const branch = "agent/issue-1-aaaaaaaa";
// The model counts commits from 1, and 0 is no commit.
const mainName = (main: number) => `main-${main}`;
const commitName = (commit: number) => (commit === 0 ? undefined : `commit-${commit}`);

// Stands in for AgentSandbox, GitHub, and a person.
class Factory {
	state: JobState = {
		job: undefined,
		approved: false,
		hasSavedChanges: false,
		approvalDeadline: undefined,
		taskDeadline: undefined,
		pendingComment: undefined,
	};
	private now = 0;
	private labels = 0;
	private reviewIds = 0;
	// What the last decision asked for and has not been done yet
	private requested: Array<JobAction["type"]> = [];
	private nextCommit = 1;
	private head = 0;
	private checkout = 0;
	// The commit that the current handler made, and the parents of each merge
	private made = 0;
	private main = 1;
	private headMain = 0;
	private checkoutMain = 0;
	private parents = new Map<number, [number, number]>();

	// `before` and `after` are the states of the model. Only the choices that the
	// model makes at random are read from `after`.
	step(action: string, before: ModelState, after: ModelState): void {
		switch (action) {
			case "labelAgent":
				this.labels += 1;
				this.head = 0;
				this.headMain = 0;
				this.send({
					type: "work-requested",
					request: {
						repository: "test-owner/test-repo",
						issue: 1,
						title: "",
						body: "",
						delivery: `delivery-${this.labels}`,
					},
					branch,
				});
				return;
			case "approve":
				this.send({ type: "approval-changed", approved: true });
				return;
			case "withdrawApproval":
				this.send({ type: "approval-changed", approved: false });
				return;
			case "humanCommit":
				this.commit();
				return;
			case "pushMain":
				this.main += 1;

				// GitHub lists only open pull requests.
				if (this.head > 0) {
					this.send({ type: "main-moved", branch });
				}

				return;
			case "inspect":
				this.take("inspect-branch");
				this.handle({
					type: "branch-inspected",
					branch: {
						state: "open",
						head: commitName(this.head) ?? "",
						parents: this.parentsOf(this.head),
						main: mainName(this.main),
					},
				});
				return;
			case "mergeMain":
				this.merge(after);
				return;
			case "recordMerge":
				this.take("merge-main");
				this.handle({
					type: "main-merged",
					result: {
						state: "merged",
						commit: commitName(this.made) ?? "",
						parents: this.parentsOf(this.made),
					},
				});
				return;
			case "checksPass":
				// The factory does nothing when the checks pass.
				return;
			case "checksFail":
				this.send({
					type: "check-failed",
					failure: { runId: 1, branch, commit: commitName(this.head) ?? "" },
				});
				return;
			case "submitReview":
				this.reviewIds += 1;
				this.send({ type: "review-submitted", review: { id: this.reviewIds, pull: 1 }, branch });
				return;
			case "skipReview":
				this.take("prepare");
				this.handle({ type: "review-empty" });
				return;
			case "judgeReview": {
				this.take("read-task");
				// The model chooses whether a point is right.
				const verdict = after.kind === "review-fix" ? "valid" : "invalid";
				const points = [{ source: 0, claim: "", verdict, reason: "" }];
				this.handle({
					type: "task-ended",
					status: {
						state: "succeeded",
						result: "",
						output: JSON.stringify({ points }),
						deniedOperations: [],
					},
				});
				return;
			}
			case "wake":
				this.wake();
				return;
			case "clone":
				this.take("prepare");
				this.checkout = this.head;
				this.checkoutMain = this.main;
				this.handle({ type: "prepared", prompt: "", commit: commitName(this.head) });
				return;
			case "recordStart":
			case "blockGitHub":
			case "reconnect":
				// AgentSandbox blocks github.com while it starts a task, and `decide`
				// does not know about it. test/outbound.test.ts covers it.
				return;
			case "exec":
				this.take("start-task");
				this.handle({ type: "task-started" });
				return;
			case "taskRuns":
			case "taskEnds":
				this.take("check-task");
				this.handle({ type: "task-checked", running: action === "taskRuns" });
				return;
			case "timeLimit":
				// The model has no clock.
				this.now = this.state.taskDeadline ?? this.now;
				this.take("check-task");
				this.handle({ type: "task-checked", running: true });
				return;
			case "stopTask":
				this.take("stop-task");
				this.handle({ type: "task-checked", running: false });
				this.take("read-task");
				this.fail();
				return;
			case "collect":
				this.take("read-task");
				this.handle({
					type: "task-ended",
					status: { state: "succeeded", result: "", deniedOperations: [] },
				});
				// AgentSandbox saves the changes before it reports them.
				this.state = { ...this.state, hasSavedChanges: after.change !== "none" };
				return;
			case "publish":
				this.publish(before.change);
				return;
			case "write":
				this.write();
				return;
			case "recordCommit": {
				const commit = commitName(this.made) ?? "";
				this.handle({
					type: "published",
					result:
						this.state.job?.kind !== "create"
							? { state: "committed", commit }
							: { state: "opened", url: "", number: 1, branch, commit },
				});
				return;
			}
			case "comment":
				this.take("send-pending-comment");
				this.send({ type: "comment-finished" });
				return;
			case "stepFails":
			case "mergeFails":
				this.fail();
				return;
			case "restart":
				// What the handler was doing is lost.
				this.requested = [];
				return;
			default:
				throw new Error(`The model has an unknown action: ${action}`);
		}
	}

	// An event from outside does not change what the alarm handler is doing.
	private send(event: JobEvent): void {
		this.state = decide(this.state, event, this.now).state;
	}

	private handle(event: JobEvent): void {
		const decision = decide(this.state, event, this.now);
		this.state = decision.state;
		this.requested = decision.actions.map(({ type }) => type);
	}

	// The model does a step only if the factory asked for it.
	private take(action: JobAction["type"]): void {
		expect(this.requested).toContain(action);
		this.requested = this.requested.filter((type) => type !== action);
	}

	private wake(): void {
		// The model has no clock. After the comment, an alarm means the deadline.
		if (this.state.job?.phase === "waiting" && this.state.pendingComment === undefined) {
			this.now = this.state.approvalDeadline ?? this.now;
		}

		this.handle({ type: "alarm" });
	}

	private publish(change: string): void {
		if (this.requested.includes("collect-changes")) {
			this.take("collect-changes");
			this.handle({
				type: "collected",
				changes: this.state.hasSavedChanges ? "saved" : "none",
			});
		}

		if (change === "none") {
			return;
		}

		this.take("publish");

		if (change === "dependencies" && !this.state.approved) {
			this.handle({
				type: "published",
				result: { state: "needs-approval", paths: ["package.json"] },
			});
		}
	}

	private write(): void {
		// GitHub refuses to move the branch when it has another commit.
		if (this.state.job?.kind !== "create" && this.head !== this.checkout) {
			this.handle({ type: "operation-failed", error: "" });
			return;
		}

		const { job } = this.state;
		this.commit();
		this.made = this.head;

		if (job?.kind === "create") {
			this.headMain = this.checkoutMain;
		} else if (job?.kind === "merge") {
			this.headMain = this.target();
			this.parents.set(this.head, [this.checkout, this.headMain]);
		}
	}

	private target(): number {
		const { job } = this.state;
		return job?.kind === "merge" ? Number(job.target?.slice("main-".length)) : 0;
	}

	private merge(after: ModelState): void {
		const target = this.target();

		if (this.headMain >= target) {
			this.take("merge-main");
			this.handle({ type: "main-merged", result: { state: "up-to-date" } });
		} else if (after.handler === "recordMerge") {
			const parent = this.head;
			this.commit();
			this.made = this.head;
			this.headMain = target;
			this.parents.set(this.head, [parent, target]);
		} else {
			// The model chooses whether there is a conflict.
			this.take("merge-main");
			this.handle({ type: "main-merged", result: { state: "conflict" } });
		}
	}

	private parentsOf(commit: number): Array<string> {
		const parents = this.parents.get(commit);
		return parents ? [commitName(parents[0]) ?? "", mainName(parents[1])] : ["other"];
	}

	private commit(): void {
		this.head = this.nextCommit;
		this.nextCommit += 1;
	}

	private fail(): void {
		this.handle(
			this.state.job?.phase === "working"
				? { type: "task-ended", status: { state: "failed", error: "", deniedOperations: [] } }
				: { type: "operation-failed", error: "" },
		);
	}

	compared() {
		const { job, approved, hasSavedChanges, pendingComment } = this.state;
		return {
			phase: job?.phase ?? "none",
			kind: job?.kind ?? "create",
			approved,
			saved: hasSavedChanges,
			fixAttempts: job?.fixAttempts ?? 0,
			lastCommit: job?.lastCommit,
			reviews: job?.reviews ?? 0,
			waitingReviews: job?.waitingReviews?.length ?? 0,
			failedCheck: job?.failedCheck?.commit,
			mergeWaiting: job?.mergeWaiting ?? false,
			mergeFixes: job?.mergeFixes ?? 0,
			mergeStopped: job?.mergeStopped ?? false,
			pendingComment: pendingComment !== undefined,
			head: this.head,
			headMain: this.headMain,
		};
	}
}

const comparedModel = (model: ModelState) => ({
	phase: model.phase,
	kind: model.kind,
	approved: model.approval,
	saved: model.saved,
	fixAttempts: model.fixAttempts,
	lastCommit: commitName(model.lastCommit),
	reviews: model.reviews,
	waitingReviews: model.waitingReviews,
	failedCheck: commitName(model.failedCheck),
	mergeWaiting: model.mergeWaiting,
	mergeFixes: model.mergeFixes,
	mergeStopped: model.mergeStopped,
	pendingComment: model.pendingComment,
	head: model.head,
	headMain: model.headMain,
});

describe("the model of a job", () => {
	it.each(traces)("matches the code in $name", ({ name, trace }) => {
		const factory = new Factory();

		for (const [index, { action, model }] of trace.states.entries()) {
			const place = `${name}, step ${index}, ${action}`;

			if (index > 0) {
				factory.step(action, trace.states[index - 1].model, model);
			}

			expect(factory.compared(), place).toEqual(comparedModel(model));
		}
	});

	// Without this, a change to the model could leave parts of it untested.
	it("uses every action, phase, and change of phase", () => {
		const actions = new Set<string>();
		const changes = new Set<string>();
		let failedAfterLastFix = false;

		for (const { trace } of traces) {
			for (const [index, { action, model }] of trace.states.entries()) {
				const before = trace.states[index - 1]?.model;
				actions.add(action);

				if (before && before.phase !== model.phase) {
					changes.add(`${before.phase} > ${model.phase}`);
				}

				failedAfterLastFix ||=
					action === "checksFail" &&
					before.phase === "done" &&
					before.fixAttempts === 2 &&
					before.head === before.lastCommit;
			}
		}

		expect([...actions].toSorted()).toEqual(
			[
				"init",
				"labelAgent",
				"approve",
				"withdrawApproval",
				"humanCommit",
				"pushMain",
				"checksPass",
				"checksFail",
				"submitReview",
				"wake",
				"inspect",
				"mergeMain",
				"recordMerge",
				"mergeFails",
				"clone",
				"skipReview",
				"recordStart",
				"blockGitHub",
				"exec",
				"taskRuns",
				"taskEnds",
				"timeLimit",
				"stopTask",
				"collect",
				"judgeReview",
				"publish",
				"write",
				"recordCommit",
				"comment",
				"stepFails",
				"restart",
				"reconnect",
			].toSorted(),
		);
		expect([...changes].toSorted()).toEqual(
			[
				"none > queued",
				"queued > starting",
				"starting > working",
				"starting > done",
				"starting > queued",
				"working > publishing",
				"working > done",
				"working > queued",
				"publishing > waiting",
				"publishing > done",
				"publishing > queued",
				"waiting > approved",
				"waiting > queued",
				"waiting > done",
				"approved > publishing",
				"done > queued",
				"done > merging",
				"starting > merging",
				"publishing > merging",
				"merging > queued",
				"merging > done",
			].toSorted(),
		);
		expect(failedAfterLastFix).toBe(true);
	});
});
