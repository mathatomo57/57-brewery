import type { ChangedFile, Checkout } from "../sandbox/changes";
import { errorMessage, maxPromptBytes, Sandbox } from "../sandbox/sandbox";
import type { TaskStatus } from "../sandbox/sandbox";
import {
  buildPrompt,
  commentFor,
  comments,
  deniedOperationsNote,
  fetchFixPrompt,
  fetchReview,
  notifyComment,
  sendComment,
} from "./issue-job";
import type {
  IssueComment,
  IssueJob,
  IssueRequest,
  Report,
  ReviewReference,
} from "./issue-job";
import { decide } from "./job-state";
import type { CheckFailure, JobAction, JobEvent, JobState } from "./job-state";
import { buildMergePrompt, inspectBranch, mergeMain, mergeMessage } from "./merge";
import { addFixCommit, openPullRequest, quote } from "./publish";
import {
  buildReviewCheckPrompt,
  buildReviewFixPrompt,
  isEmptyReview,
  judgmentSchema,
} from "./review";

export const jobKey = "issue-job";
export const approvalKey = "dependencies-approved";
export const savedChangesKey = "saved-changes";
export const approvalDeadlineKey = "approval-deadline";
export const taskDeadlineKey = "task-deadline";
export const pendingCommentKey = "pending-comment";

// "recorded" means that the event matters only after the current work.
export type EventResult = "started" | "recorded" | "ignored";

// What collectChangesForJob saves, so that the pull request can be made after
// the container that produced it has stopped.
type SavedChanges = { checkout: Checkout; files: Array<ChangedFile> };

// The sandbox of one issue, and the run that uses it. They are one Durable Object,
// because a container belongs to one, and the state of the run must be saved
// together with the alarm.
export class AgentSandbox extends Sandbox {
  // Starts a task without an issue, for the API
  async startTask(prompt: string): Promise<"started" | "busy"> {
    const result = await this.launchTask(prompt);

    if (result === "started") {
      await this.handle({ type: "task-started" });
    }

    return result;
  }

  // Called for the label that starts work on an issue
  startIssue(request: IssueRequest): Promise<EventResult> {
    const branch = `agent/issue-${request.issue}-${crypto.randomUUID().slice(0, 8)}`;
    return this.handle({ type: "work-requested", request, branch });
  }

  // What to work on again if a schedule or a proposal created this issue. The
  // webhook cannot take the text from the issue, because the owner did not write it.
  readStoredRequest(): IssueRequest | undefined {
    const job = this.ctx.storage.kv.get<IssueJob>(jobKey);

    if (!job?.scheduled && !job?.proposed) {
      return undefined;
    }

    const { repository, issue, title, body, delivery, scheduled, proposed, slackThread } = job;
    return {
      repository,
      issue,
      title,
      body,
      delivery,
      ...(scheduled && { scheduled }),
      ...(proposed && { proposed, slackThread }),
    };
  }

  // Called when GitHub Actions reports that the checks of a pull request the
  // factory opened have failed.
  startFix(failure: CheckFailure): Promise<EventResult> {
    return this.handle({ type: "check-failed", failure });
  }

  // Called for a review that asks for changes to a pull request
  startReview(review: ReviewReference, branch: string): Promise<EventResult> {
    return this.handle({ type: "review-submitted", review, branch });
  }

  // Called when main has new commits while the pull request is open
  mainMoved(branch: string): Promise<EventResult> {
    return this.handle({ type: "main-moved", branch });
  }

  async approveDependencies(approved: boolean): Promise<void> {
    await this.handle({ type: "approval-changed", approved });
  }

  // Called for the button on a notice. Returns false if the changes of that
  // notice do not wait any more, so that the button cannot approve others.
  async approveWaiting(deadline: number): Promise<boolean> {
    const { job, approvalDeadline } = this.readJobState();

    if (job?.phase !== "waiting" || approvalDeadline !== deadline) {
      return false;
    }

    await this.handle({ type: "approval-changed", approved: true });
    return true;
  }

  async alarm(): Promise<void> {
    await this.handle({ type: "alarm" });
  }

  // Asks what an event changes, saves it, and then acts on it. Nothing is
  // awaited between reading the state and setting the alarm, so that no other
  // event comes in between and storage saves everything in one transaction.
  private async handle(event: JobEvent): Promise<EventResult> {
    const state = this.readJobState();
    const decision = decide(state, event, Date.now());
    this.saveJobState(state, decision.state);

    if (decision.alarm !== undefined) {
      void this.ctx.storage.setAlarm(decision.alarm);
    }

    for (const action of decision.actions) {
      const result = await this.perform(action);

      if (result) {
        await this.handle(result);
      }
    }

    if (decision.state.job === state.job) {
      return "ignored";
    }

    return decision.alarm === undefined ? "recorded" : "started";
  }

  private readJobState(): JobState {
    const { kv } = this.ctx.storage;
    return {
      job: kv.get<IssueJob>(jobKey),
      approved: kv.get(approvalKey) === true,
      hasSavedChanges: kv.get(savedChangesKey) !== undefined,
      approvalDeadline: kv.get<number>(approvalDeadlineKey),
      taskDeadline: kv.get<number>(taskDeadlineKey),
      pendingComment: this.readPendingComment(),
    };
  }

  private saveJobState(previous: JobState, next: JobState): void {
    if (next.job !== previous.job) {
      this.putOrDelete(jobKey, next.job);
    }

    if (next.approved !== previous.approved) {
      this.putOrDelete(approvalKey, next.approved || undefined);
    }

    if (previous.hasSavedChanges && !next.hasSavedChanges) {
      this.ctx.storage.kv.delete(savedChangesKey);
    }

    if (next.approvalDeadline !== previous.approvalDeadline) {
      this.putOrDelete(approvalDeadlineKey, next.approvalDeadline);
    }

    if (next.taskDeadline !== previous.taskDeadline) {
      this.putOrDelete(taskDeadlineKey, next.taskDeadline);
    }

    if (next.pendingComment !== previous.pendingComment) {
      this.putOrDelete(pendingCommentKey, next.pendingComment);
    }
  }

  private putOrDelete(key: string, value: IssueJob | IssueComment | number | true | undefined): void {
    if (value === undefined) {
      this.ctx.storage.kv.delete(key);
    } else {
      this.ctx.storage.kv.put(key, value);
    }
  }

  // Returns the event that reports the result, if the action has one.
  private async perform(action: JobAction): Promise<JobEvent | undefined> {
    const job = this.ctx.storage.kv.get<IssueJob>(jobKey);

    // If one of these throws, the alarm runs again.
    switch (action.type) {
      case "check-task":
        return { type: "task-checked", running: await this.isTaskRunning() };
      case "stop-task":
        await this.stopTask(action.error);
        return { type: "task-checked", running: false };
      case "read-task":
        return this.readTaskResult();
      default:
    }

    if (!job) {
      return undefined;
    }

    try {
      switch (action.type) {
        case "comment":
          await this.comment(job, action.comment);
          return undefined;
        case "send-pending-comment":
          return await this.sendPendingComment(job);
        case "prepare":
          return await this.prepare(job);
        case "start-task":
          await this.launchTask(
            action.prompt,
            job.kind === "review-check" ? judgmentSchema : undefined,
          );
          return { type: "task-started" };
        case "collect-changes":
          return await this.collectChangesForJob();
        case "publish":
          return await this.publish(job);
        case "inspect-branch":
          return { type: "branch-inspected", branch: await inspectBranch(this.env, job) };
        case "merge-main":
          return { type: "main-merged", result: await mergeMain(this.env, job, action.target) };
        case "stop-container":
          await this.stopContainer();
          return undefined;
      }
    } catch (error) {
      console.error(`The action ${action.type} failed`, error);
      return { type: "operation-failed", error: errorMessage(error) };
    }
  }

  private async readTaskResult(): Promise<JobEvent> {
    const status = await this.readTask().catch(
      (error: unknown): TaskStatus => ({
        state: "failed",
        error: errorMessage(error),
        deniedOperations: [],
      }),
    );
    return { type: "task-ended", status };
  }

  private async prepare(job: IssueJob): Promise<JobEvent> {
    if (job.kind === "merge") {
      return this.prepareMerge(job);
    }

    const request = await this.readRequest(job);

    if (request === undefined) {
      return { type: "review-empty" };
    }

    const { prompt, comment, commentCount } = request;

    if (new TextEncoder().encode(prompt).byteLength > maxPromptBytes) {
      throw new Error("The issue or the review is too long");
    }

    // An earlier run can have left files.
    await this.discardContainer();

    if (comment !== undefined) {
      await this.comment(job, commentFor(job, comment));
    }

    const clone = await this.cloneRepository(
      job.repository,
      job.kind === "create" ? undefined : job.branch,
    );

    if (clone.exitCode !== 0) {
      throw new Error(clone.stderr);
    }

    const commit = this.readCheckout()?.commit;
    return { type: "prepared", prompt, commit, commentCount };
  }

  // Starts the merge in the container, so that Claude Code finds the conflicts in
  // the files. Everything from GitHub is fetched before the task starts.
  private async prepareMerge(job: IssueJob & { kind: "merge" }): Promise<JobEvent> {
    const { repository, branch, target } = job;

    if (target === undefined) {
      throw new Error("There is no commit to merge");
    }

    await this.discardContainer();

    await this.comment(job, commentFor(job, comments.mergeStarted));
    const clone = await this.cloneRepository(repository, branch, true);

    if (clone.exitCode !== 0) {
      throw new Error(clone.stderr);
    }

    const head = this.readCheckout()?.commit;
    const { files, messages } = await this.startMerge(target);
    const prompt = buildMergePrompt(job, files, messages);

    if (new TextEncoder().encode(prompt).byteLength > maxPromptBytes) {
      throw new Error("The issue is too long");
    }

    return { type: "prepared", prompt, commit: head };
  }

  // Returns what to ask Claude Code and what to say on the issue, or undefined
  // for a review without anything to check.
  private async readRequest(
    job: Exclude<IssueJob, { kind: "merge" }>,
  ): Promise<{ prompt: string; comment?: Report; commentCount?: number } | undefined> {
    switch (job.kind) {
      case "create":
        return { prompt: buildPrompt(job), comment: comments.started };
      case "fix":
        return {
          prompt: await fetchFixPrompt(this.env, job, maxPromptBytes),
          comment: comments.fixStarted,
        };
      case "review-check": {
        const review = await fetchReview(this.env, job);
        return isEmptyReview(review)
          ? undefined
          : {
              prompt: buildReviewCheckPrompt(job, review),
              comment: comments.reviewStarted,
              commentCount: review.comments.length,
            };
      }
      case "review-fix":
        // The comment with the verdicts already said that the fix starts.
        return {
          prompt: buildReviewFixPrompt(job, await fetchReview(this.env, job), job.points),
        };
    }
  }

  // Stops the sandbox's processes, reads the changes, and saves them so that
  // the pull request can still be made once the container has stopped.
  private async collectChangesForJob(): Promise<JobEvent> {
    if (!this.isRunning()) {
      return { type: "collected", changes: "lost" };
    }

    // Nothing can change the files between this point and the pull request.
    if (!(await this.stopProcesses())) {
      throw new Error("Could not stop the processes in the sandbox");
    }

    const changes = await this.collectChanges();

    if (changes.state === "ready" && changes.checkout.mergeInto !== undefined) {
      if (!(await this.isMergeKept(changes.checkout.commit))) {
        throw new Error("The merge was aborted, so the changes on main would be lost");
      }
    }

    if (changes.state === "no-repository") {
      return { type: "collected", changes: "lost" };
    }

    if (changes.state !== "ready") {
      throw new Error(changes.state === "rejected" ? changes.error : "A task is still running");
    }

    if (changes.files.length === 0) {
      return { type: "collected", changes: "none" };
    }

    this.ctx.storage.kv.put(savedChangesKey, {
      checkout: changes.checkout,
      files: changes.files,
    } satisfies SavedChanges);
    return { type: "collected", changes: "saved" };
  }

  // Uses the saved changes, so it does not matter whether the container runs.
  private async publish(job: IssueJob): Promise<JobEvent> {
    const changes = this.ctx.storage.kv.get<SavedChanges>(savedChangesKey);

    if (changes === undefined) {
      throw new Error("There are no saved changes");
    }

    const allowDependencyChanges = this.ctx.storage.kv.get(approvalKey) === true;
    const result =
      job.kind !== "create"
        ? await addFixCommit(this.env, changes, {
            // GitHub acts on keywords and mentions in a commit message, so it
            // has no text from the sandbox.
            message: commitMessage(job),
            allowDependencyChanges,
          })
        : await openPullRequest(this.env, changes, {
            title: job.title.trim().slice(0, 256) || `Issue #${job.issue}`,
            body: `Closes #${job.issue}\n\n${quote(job.result ?? "")}${deniedOperationsNote(job.deniedOperations)}`,
            branch: job.branch,
            allowDependencyChanges,
          });

    if (result.state === "refused") {
      throw new Error(result.reason);
    }

    return { type: "published", result };
  }

  // Only alarm handlers do this, and they never overlap, so the saved comment
  // cannot change while it is sent. A restart after the request can repeat it.
  // Versions before comments could go on the pull request stored only the text.
  private readPendingComment(): IssueComment | undefined {
    const stored = this.ctx.storage.kv.get<IssueComment | string>(pendingCommentKey);
    return typeof stored === "string" ? { text: stored } : stored;
  }

  private async sendPendingComment(job: IssueJob): Promise<JobEvent> {
    const comment = this.readPendingComment();

    if (comment !== undefined) {
      await this.comment(job, comment);
    }

    return { type: "comment-finished" };
  }

  // A comment that fails must not repeat or stop the work. The owner hears about
  // it on Slack also when GitHub did not take the comment.
  private async comment(job: IssueJob, comment: IssueComment): Promise<void> {
    await this.commentOnGitHub(job, comment);
    await notifyComment(
      this.env,
      job,
      comment,
      this.ctx.storage.kv.get<number>(approvalDeadlineKey),
    );
  }

  private async commentOnGitHub(job: IssueJob, comment: IssueComment): Promise<void> {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        await sendComment(this.env, job, comment);
        return;
      } catch (error) {
        console.error("Could not comment on the issue", error);
        await scheduler.wait(attempt * 1000);
      }
    }
  }
}

function commitMessage({ kind, issue }: IssueJob): string {
  switch (kind) {
    case "fix":
      return `Fix checks for #${issue}`;
    case "merge":
      return mergeMessage(issue);
    default:
      return `Address review for #${issue}`;
  }
}
