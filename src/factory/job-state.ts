import type { CheckFailure, TaskStatus } from "../sandbox/sandbox";
import { comments, maxFixAttempts, maxReviews } from "./issue-job";
import type { IssueJob, IssueRequest, ReviewReference } from "./issue-job";
import type { CommitResult, PublishResult } from "./publish";
import { parseJudgment } from "./review";

const approvalTimeLimit = 7 * 24 * 60 * 60 * 1000;

// Everything that decides what happens next. AgentSandbox stores each value
// under its own key.
export type JobState = {
	job: IssueJob | undefined;
	// Whether the owner allowed dependency changes
	approved: boolean;
	hasSavedChanges: boolean;
	approvalDeadline: number | undefined;
	// The text of a comment that is not known to have been sent
	pendingComment: string | undefined;
};

export type JobEvent =
	| { type: "work-requested"; request: IssueRequest; branch: string }
	| { type: "check-failed"; failure: CheckFailure }
	| { type: "review-submitted"; review: ReviewReference; branch: string }
	| { type: "approval-changed"; approved: boolean }
	| { type: "alarm" }
	// The results of actions
	| { type: "comment-finished" }
	// `commentCount` is only for the check of a review.
	| { type: "prepared"; prompt: string; commit: string | undefined; commentCount?: number }
	| { type: "review-empty" }
	| { type: "task-started" }
	| { type: "task-ended"; status: TaskStatus }
	| { type: "collected"; changes: "saved" | "none" | "lost" }
	| { type: "published"; result: Exclude<PublishResult | CommitResult, { state: "refused" }> }
	| { type: "operation-failed"; error: string };

export type JobAction =
	| { type: "comment"; text: string }
	| { type: "send-pending-comment" }
	// Builds the prompt and clones the repository into a new container
	| { type: "prepare" }
	| { type: "start-task"; prompt: string }
	// Without a job, the task was started through the API and has no result to report.
	| { type: "check-task"; reportEnd: boolean }
	| { type: "collect-changes" }
	| { type: "publish" }
	| { type: "stop-container" };

export type Decision = {
	state: JobState;
	// When to set the alarm. It is not an action, because it must be saved
	// together with the state.
	alarm?: number;
	actions: Array<JobAction>;
};

// Decides how a job continues. This has no side effects and does not read the
// clock, so that tests can try any order of events without a container.
export function decide(state: JobState, event: JobEvent, now: number): Decision {
	const { job } = state;

	switch (event.type) {
		case "work-requested":
			return requestWork(state, event.request, event.branch, now);
		case "check-failed":
			return requestFix(state, event.failure, now);
		case "review-submitted":
			return requestReview(state, event.review, event.branch, now);
		case "approval-changed":
			// The approval holds for one pull request. It can come before the work starts.
			return event.approved && job?.phase === "waiting"
				? {
						state: { ...state, approved: true, job: { ...job, phase: "approved" } },
						alarm: now,
						actions: [],
					}
				: { state: { ...state, approved: event.approved }, actions: [] };
		case "alarm":
			return wakeUp(state, now);
		case "comment-finished":
			return { state: { ...state, pendingComment: undefined }, actions: [] };
		default:
			return job ? continueJob(state, job, event, now) : ignore(state);
	}
}

function ignore(state: JobState): Decision {
	return { state, actions: [] };
}

function requestWork(
	state: JobState,
	request: IssueRequest,
	branch: string,
	now: number,
): Decision {
	const { job } = state;

	if (job && (job.delivery === request.delivery || !["done", "waiting"].includes(job.phase))) {
		return ignore(state);
	}

	return {
		state: {
			...state,
			job: { ...request, branch, kind: "create", phase: "queued", fixAttempts: 0 },
			hasSavedChanges: false,
			approvalDeadline: undefined,
		},
		alarm: now,
		actions: [],
	};
}

function requestFix(state: JobState, failure: CheckFailure, now: number): Decision {
	const { job } = state;

	// Only a failure on the exact commit that the factory made last is fixed.
	// This keeps a person's own commits on the pull request untouched.
	if (job?.branch !== failure.branch || job.lastCommit !== failure.commit) {
		return ignore(state);
	}

	// The current work can replace the commit, so this waits until it is over.
	if (job.phase !== "done") {
		const failedCheck = { runId: failure.runId, commit: failure.commit };
		return { state: { ...state, job: { ...job, failedCheck } }, actions: [] };
	}

	if (job.fixAttempts >= maxFixAttempts) {
		return {
			state,
			actions: [{ type: "comment", text: comments.couldNotFix(job.prUrl ?? "") }],
		};
	}

	return { state: { ...state, job: queueFix(job, failure.runId) }, alarm: now, actions: [] };
}

function requestReview(
	state: JobState,
	review: ReviewReference,
	branch: string,
	now: number,
): Decision {
	const { job } = state;
	const seenReviews = job?.seenReviews ?? [];

	if (job?.branch !== branch || seenReviews.includes(review.id)) {
		return ignore(state);
	}

	const reviews = job.reviews ?? 0;
	const seen = { ...job, seenReviews: [...seenReviews, review.id] };

	if (reviews >= maxReviews) {
		return {
			state: { ...state, job: { ...seen, reviewLimitReported: true } },
			actions: job.reviewLimitReported
				? []
				: [{ type: "comment", text: comments.reviewLimit(job.prUrl ?? "") }],
		};
	}

	const accepted = {
		...seen,
		reviews: reviews + 1,
		waitingReviews: [...(job.waitingReviews ?? []), review],
	};

	return job.phase === "done"
		? { state: { ...state, job: continueRun(accepted) }, alarm: now, actions: [] }
		: { state: { ...state, job: accepted }, actions: [] };
}

function queueFix(job: IssueJob, failedRunId: number): IssueJob {
	return {
		...job,
		kind: "fix",
		phase: "queued",
		failedRunId,
		failedCheck: undefined,
		// Counted before the task starts, so that an interruption cannot repeat it
		// without a limit
		fixAttempts: job.fixAttempts + 1,
	};
}

// Whether the checks of the last commit failed during work that did not replace
// that commit. A review can be about a commit that a person added later.
function needsFix(job: IssueJob): boolean {
	const reviewedCommit =
		job.kind === "review-check" || job.kind === "review-fix" ? job.reviewedCommit : undefined;
	return (
		job.failedCheck !== undefined &&
		job.failedCheck.commit === job.lastCommit &&
		job.fixAttempts < maxFixAttempts &&
		(reviewedCommit === undefined || reviewedCommit === job.lastCommit)
	);
}

// What follows when a piece of work is over: a fix for checks that failed in the
// meantime, then the next review
function continueRun(job: IssueJob): IssueJob {
	if (job.failedCheck && needsFix(job)) {
		return queueFix(job, job.failedCheck.runId);
	}

	const [review, ...waitingReviews] = job.waitingReviews ?? [];
	return review
		? {
				...job,
				kind: "review-check",
				phase: "queued",
				review,
				reviewedCommit: undefined,
				waitingReviews,
				failedCheck: undefined,
			}
		: { ...job, phase: "done", failedCheck: undefined };
}

function wakeUp(state: JobState, now: number): Decision {
	const { job } = state;

	// A label can change the job while the comment is sent, so the job continues
	// from another alarm.
	if (job && state.pendingComment !== undefined) {
		return { state, alarm: now, actions: [{ type: "send-pending-comment" }] };
	}

	switch (job?.phase) {
		case "queued":
			return {
				state: { ...state, job: { ...job, phase: "starting" } },
				actions: [{ type: "prepare" }],
			};
		case "approved":
			return state.hasSavedChanges
				? {
						state: { ...state, job: { ...job, phase: "publishing" } },
						actions: [{ type: "publish" }],
					}
				: loseChanges(state, job, now);
		case "waiting": {
			// The deadline is re-checked instead of trusted, in case the alarm ever
			// fires before it. Without a deadline, there are no saved changes to keep.
			const deadline = state.approvalDeadline ?? 0;
			return now < deadline
				? { state, alarm: deadline, actions: [] }
				: end(state, job, comments.approvalExpired(job.kind), now);
		}
		case "starting":
		case "publishing":
			return end(state, job, comments.interrupted(job.kind), now);
		default:
			return {
				state,
				actions: [{ type: "check-task", reportEnd: job?.phase === "working" }],
			};
	}
}

// Handles the result of an action. A result that does not fit the phase is
// ignored.
function continueJob(
	state: JobState,
	job: IssueJob,
	event: Extract<
		JobEvent,
		{
			type:
				| "prepared"
				| "review-empty"
				| "task-started"
				| "task-ended"
				| "collected"
				| "published"
				| "operation-failed";
		}
	>,
	now: number,
): Decision {
	if (event.type === "prepared" && job.phase === "starting") {
		return startTask(state, job, event, now);
	}

	// Not worth a comment, and it does not count.
	if (event.type === "review-empty" && job.phase === "starting") {
		const next = continueRun({ ...job, reviews: (job.reviews ?? 1) - 1 });
		return { state: { ...state, job: next }, alarm: now, actions: [] };
	}

	if (event.type === "task-started" && job.phase === "starting") {
		return { state: { ...state, job: { ...job, phase: "working" } }, actions: [] };
	}

	if (event.type === "task-ended" && job.phase === "working") {
		return endTask(state, job, event.status, now);
	}

	if (event.type === "collected" && job.phase === "publishing") {
		switch (event.changes) {
			case "saved":
				// Nothing reads the container after this.
				return { state, actions: [{ type: "stop-container" }, { type: "publish" }] };
			case "none":
				return endWithoutChanges(state, job, now);
			case "lost":
				return loseChanges(state, job, now);
		}
	}

	if (event.type === "published" && job.phase === "publishing") {
		return endPublishing(state, job, event.result, now);
	}

	if (event.type === "operation-failed" && job.phase === "starting") {
		return end(state, job, comments.failed(job.kind, event.error), now);
	}

	if (event.type === "operation-failed" && job.phase === "publishing") {
		return end(state, job, comments.failed(job.kind, event.error, job.deniedOperations), now);
	}

	return ignore(state);
}

function startTask(
	state: JobState,
	job: IssueJob,
	{ prompt, commit, commentCount }: Extract<JobEvent, { type: "prepared" }>,
	now: number,
): Decision {
	// Someone can push to the pull request after its checks failed, or after the
	// points of a review were checked.
	if (
		(job.kind === "fix" && commit !== job.lastCommit) ||
		(job.kind === "review-fix" && commit !== job.reviewedCommit)
	) {
		const moved = { ...job, failedCheck: undefined };
		return end(state, moved, comments.branchMoved(job.prUrl ?? ""), now);
	}

	const next =
		job.kind === "review-check" ? { ...job, reviewedCommit: commit, commentCount } : job;
	return { state: { ...state, job: next }, actions: [{ type: "start-task", prompt }] };
}

function endTask(state: JobState, job: IssueJob, status: TaskStatus, now: number): Decision {
	if (status.state === "succeeded" && job.kind === "review-check") {
		return endReviewCheck(state, job, status.output, now);
	}

	if (status.state === "succeeded") {
		const { result, deniedOperations } = status;
		return {
			state: { ...state, job: { ...job, phase: "publishing", result, deniedOperations } },
			actions: [{ type: "collect-changes" }],
		};
	}

	return status.state === "failed"
		? end(state, job, comments.failed(job.kind, status.error, status.deniedOperations), now)
		: loseChanges(state, job, now);
}

function endReviewCheck(
	state: JobState,
	job: IssueJob & { kind: "review-check" },
	output: string | undefined,
	now: number,
): Decision {
	const points = parseJudgment(output, job.commentCount ?? 0);

	if (!points) {
		return end(state, job, comments.failed(job.kind, "The check of the review had no verdicts"), now);
	}

	const confirmed = points.filter(({ verdict }) => verdict === "valid");

	if (confirmed.length === 0) {
		return end(state, job, comments.reviewRejected(job.prUrl ?? "", points), now);
	}

	// The fix starts in a new container, without files that the check changed.
	return {
		state: {
			...state,
			job: { ...job, kind: "review-fix", phase: "queued", points: confirmed, fixAttempts: 0 },
			pendingComment: comments.reviewConfirmed(points),
		},
		alarm: now,
		actions: [{ type: "stop-container" }, { type: "send-pending-comment" }],
	};
}

function endPublishing(
	state: JobState,
	job: IssueJob,
	published: Extract<JobEvent, { type: "published" }>["result"],
	now: number,
): Decision {
	const { result = "", deniedOperations, prUrl = "" } = job;

	switch (published.state) {
		case "needs-approval":
			// The approval can arrive while the changes are collected.
			if (state.approved) {
				return {
					state: { ...state, job: { ...job, phase: "approved" } },
					alarm: now,
					actions: [],
				};
			}

			// The alarm for the comment then sets the one for the deadline.
			return {
				state: {
					...state,
					job: { ...job, phase: "waiting" },
					approvalDeadline: now + approvalTimeLimit,
					pendingComment: comments.needsApproval(published.paths),
				},
				alarm: now,
				actions: [{ type: "send-pending-comment" }],
			};
		case "no-changes":
			return endWithoutChanges(state, job, now);
		case "opened":
			return end(
				state,
				{ ...job, prUrl: published.url, lastCommit: published.commit },
				comments.opened(published.url),
				now,
			);
		case "committed":
			return end(
				state,
				{ ...job, lastCommit: published.commit },
				comments.fixCommitted(prUrl, result, deniedOperations),
				now,
			);
	}
}

function endWithoutChanges(state: JobState, job: IssueJob, now: number): Decision {
	const { result = "", deniedOperations, prUrl = "" } = job;

	switch (job.kind) {
		case "fix":
			return end(state, job, comments.couldNotFix(prUrl, result, deniedOperations), now);
		case "review-fix":
			return end(state, job, comments.reviewUnchanged(prUrl, result, deniedOperations), now);
		default:
			return end(state, job, comments.noChanges(result, deniedOperations), now);
	}
}

// The next run needs the same approval, so it is kept.
function loseChanges(state: JobState, job: IssueJob, now: number): Decision {
	const decision = end(state, job, comments.changesLost(job.kind), now);
	return { ...decision, state: { ...decision.state, approved: state.approved } };
}

function end(state: JobState, job: IssueJob, text: string, now: number): Decision {
	return {
		state: {
			...state,
			job: continueRun(job),
			approved: false,
			hasSavedChanges: false,
			approvalDeadline: undefined,
			pendingComment: text,
		},
		// Sends the comment if a restart stops the actions, and continues the run.
		alarm: now,
		actions: [{ type: "stop-container" }, { type: "send-pending-comment" }],
	};
}
