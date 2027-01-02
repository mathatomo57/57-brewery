import { Files, SandboxFileError } from "@cloudflare/sandbox";
import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
import { isObjectId, parseRawDiff } from "./changes";
import type { ChangedFile } from "./changes";
import {
  buildPrompt,
  commentFor,
  comments,
  deniedOperationsNote,
  fetchFixPrompt,
  fetchReview,
  notifyComment,
  sendComment,
} from "../factory/issue-job";
import type {
  DeniedOperation,
  IssueComment,
  Report,
  IssueJob,
  IssueRequest,
  ReviewReference,
} from "../factory/issue-job";
import { decide } from "../factory/job-state";
import type { JobAction, JobEvent, JobState } from "../factory/job-state";
import {
  buildReviewCheckPrompt,
  buildReviewFixPrompt,
  isEmptyReview,
  judgmentSchema,
} from "../factory/review";
import {
  buildMergePrompt,
  inspectBranch,
  mergeMain,
  mergeKeptScript,
  mergeMessage,
  startMergeScript,
} from "../factory/merge";
import { addFixCommit, openPullRequest, quote } from "../factory/publish";
import type { Checkout } from "../factory/publish";

const repositoryDirectory = "/workspace/repo";
const taskDirectory = "/workspace/task";
const eventsPath = `${taskDirectory}/stdout.log`;
const stderrPath = `${taskDirectory}/stderr.log`;
const exitCodePath = `${taskDirectory}/exit-code`;
const pidPath = `${taskDirectory}/pid`;
const inactivityTimeout = 30 * 60 * 1000;
const taskCheckInterval = 60 * 1000;
const taskTimeLimit = 30 * 60 * 1000;
const taskKey = "task";
export const taskDeadlineKey = "task-deadline";
const taskTimedOutKey = "task-timed-out";
// Whether a task has been started in the running container. While this is
// set, github.com stays unreachable, including across a Durable Object
// restart. A new container clears it, so a clone can reach github.com again.
const taskStartedKey = "task-started";
// The repository that the running container can clone
const repositoryKey = "repository";
const checkoutKey = "checkout";
export const jobKey = "issue-job";
export const approvalKey = "dependencies-approved";
export const savedChangesKey = "saved-changes";
export const approvalDeadlineKey = "approval-deadline";
export const pendingCommentKey = "pending-comment";
// Linux rejects a command argument of 128 KiB or more, including its NUL byte.
export const maxPromptBytes = 128 * 1024 - 1;
const maxChangedFiles = 100;
const maxChangedBytes = 5 * 1024 * 1024;

const caPath = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";
// The CA alone replaces the system trust store. This works because
// Outbound intercepts every HTTPS request from the container.
const trustEnv = {
  NODE_EXTRA_CA_CERTS: caPath,
  GIT_SSL_CAINFO: caPath,
  CURL_CA_BUNDLE: caPath,
  SSL_CERT_FILE: caPath,
};

// Runs the command in its own process group. Records its process ID when
// it starts and its exit code when it ends.
const taskScript = `dir=$1; shift
setsid sh -c 'echo "$$ $(cat /proc/sys/kernel/random/boot_id)" >"$0/pid"; exec "$@"' \\
	"$dir" "$@" >"$dir/stdout.log" 2>"$dir/stderr.log"
echo "$?" >"$dir/exit-code.tmp" && mv "$dir/exit-code.tmp" "$dir/exit-code"`;

// Succeeds while the process in the file runs and started in this instance.
const taskRunningScript = `read -r pid boot <"$1" &&
	[ "$boot" = "$(cat /proc/sys/kernel/random/boot_id)" ] &&
	kill -0 "$pid"`;

// Stops every process except the first one, which keeps the container running.
// Commands that Claude Code starts can be in other process groups. Succeeds
// only if /proc shows that nothing else runs.
const stopTaskScript = `for i in 1 2 3 4 5 6 7 8 9 10; do
	kill -s KILL -- -1 2>/dev/null
	left=0
	for dir in /proc/[0-9]*; do
		pid=\${dir#/proc/}
		[ "$pid" = 1 ] || [ "$pid" = "$$" ] && continue
		read -r stat 2>/dev/null <"$dir/stat" || continue
		case "\${stat##*) }" in Z* | X*) ;; *) left=1 ;; esac
	done
	[ "$left" = 0 ] && exit 0
	sleep 0.2
done
exit 1`;

const timedOutStatus: TaskStatus = {
  state: "failed",
  error: `The task was stopped after ${taskTimeLimit / 60_000} minutes`,
  deniedOperations: [],
};

const ResultEvent = z.object({
  type: z.literal("result"),
  subtype: z.string(),
  is_error: z.boolean(),
  result: z.string().optional(),
  // Present only with --json-schema
  structured_output: z.unknown().optional(),
  // Present on claude 2.1.308, confirmed by running `claude` in this
  // environment with --permission-mode auto --permission-prompts none,
  // since the referenced docs do not show the shape of a denial.
  permission_denials: z.array(z.object({ tool_name: z.string() })).optional(),
});

export type TaskStatus =
  | { state: "none" }
  | { state: "running" }
  | { state: "lost" }
  | {
      state: "succeeded";
      result: string;
      // The JSON that follows the schema of the task, if it had one
      output?: string;
      deniedOperations: Array<DeniedOperation>;
    }
  | { state: "failed"; error: string; deniedOperations: Array<DeniedOperation> };

export type CommandResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
};

export type CheckFailure = {
  runId: number;
  branch: string;
  commit: string;
};

// "recorded" means that the event matters only after the current work.
export type EventResult = "started" | "recorded" | "ignored";

export type Changes =
  | { state: "no-repository" }
  | { state: "busy" }
  | { state: "rejected"; error: string }
  | { state: "ready"; checkout: Checkout; files: Array<ChangedFile> };

// What collectChangesForJob saves, so that the pull request can be made after
// the container that produced it has stopped.
type SavedChanges = { checkout: Checkout; files: Array<ChangedFile> };

export class AgentSandbox extends DurableObject<Env> {
  private readonly container: Container;
  private readonly files: Files;
  private setup: Promise<void> | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);

    const container = ctx.container;

    if (!container) {
      throw new Error("No container is configured");
    }

    this.container = container;
    this.files = new Files(container);

    if (container.running) {
      void ctx.blockConcurrencyWhile(() => container.setInactivityTimeout(inactivityTimeout));
    }
  }

  // Without the history, unless it is needed for a merge
  async cloneRepository(
    repository: string,
    ref: string | undefined,
    withHistory = false,
  ): Promise<CommandResult> {
    await this.startSandbox();
    this.ctx.storage.kv.put(repositoryKey, repository);
    await this.setGitHubAccess();
    const branch = ref === undefined ? [] : ["--branch", ref];

    const result = await this.run(
      [
        "git",
        "clone",
        ...(withHistory ? [] : ["--depth", "1"]),
        ...branch,
        "--",
        `https://github.com/${repository}.git`,
        repositoryDirectory,
      ],
      "/workspace",
      trustEnv,
    );

    if (result.exitCode === 0) {
      const head = await this.run(
        ["git", "rev-parse", "HEAD", "--abbrev-ref", "HEAD"],
        repositoryDirectory,
        {},
      );
      const [commit, branchName] = head.stdout.trim().split("\n");

      // An empty repository has no commit to compare with, so Git fails.
      if (head.exitCode === 0) {
        if (!isObjectId(commit)) {
          throw new Error(`Git returned an unexpected commit: ${commit}`);
        }

        const checkout: Checkout = { repository, branch: branchName, commit };
        this.ctx.storage.kv.put(checkoutKey, checkout);
      }
    }

    return result;
  }

  startTask(prompt: string, jsonSchema?: string): Promise<"started" | "busy"> {
    return this.ctx.blockConcurrencyWhile(async () => {
      await this.startSandbox();

      if ((await this.taskStatus()).state === "running") {
        return "busy";
      }

      await this.files.remove(taskDirectory, { recursive: true, force: true });
      await this.files.mkdir(taskDirectory);
      this.ctx.storage.kv.delete(taskTimedOutKey);

      // Recorded before the switch, so a restart during the switch still
      // keeps github.com unreachable. Rolled back if the switch fails, so
      // the task does not start without it.
      this.ctx.storage.kv.put(taskStartedKey, true);

      try {
        await this.setGitHubAccess();
      } catch (error) {
        this.ctx.storage.kv.delete(taskStartedKey);
        throw error;
      }

      await this.container.exec(
        [
          "/bin/sh",
          "-c",
          taskScript,
          "agent",
          taskDirectory,
          ...agentCommand(prompt, this.env.MODEL, jsonSchema),
        ],
        {
          cwd: repositoryDirectory,
          env: { ...trustEnv, ...this.agentEnv() },
          stdout: "ignore",
          stderr: "ignore",
        },
      );

      this.ctx.storage.kv.put(taskKey, "started");
      this.ctx.storage.kv.put(taskDeadlineKey, Date.now() + taskTimeLimit);
      await this.ctx.storage.setAlarm(Date.now() + taskCheckInterval);
      return "started";
    });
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

    if (action.type === "check-task") {
      const ended = await this.checkTask();
      return ended && action.reportEnd ? this.readTaskResult() : undefined;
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
          await this.startTask(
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

  // Returns whether no task runs any more.
  private async checkTask(): Promise<boolean> {
    if (!this.container.running) {
      return true;
    }

    // Code in the sandbox can make the check fail. Then the time limit still
    // applies.
    const running = await this.taskStatus().then(
      ({ state }) => state === "running",
      () => true,
    );

    if (running) {
      const deadline = this.ctx.storage.kv.get<number>(taskDeadlineKey) ?? Infinity;

      if (Date.now() < deadline) {
        await this.ctx.storage.setAlarm(Math.min(Date.now() + taskCheckInterval, deadline));
        return false;
      }

      await this.stopTask();
    }

    this.ctx.storage.kv.delete(taskKey);
    this.ctx.storage.kv.delete(taskDeadlineKey);
    return true;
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
    if (this.container.running) {
      await this.container.destroy();
    }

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

    const commit = this.ctx.storage.kv.get<Checkout>(checkoutKey)?.commit;
    return { type: "prepared", prompt, commit, commentCount };
  }

  // Starts the merge in the container, so that Claude Code finds the conflicts in
  // the files. Everything from GitHub is fetched before the task starts.
  private async prepareMerge(job: IssueJob & { kind: "merge" }): Promise<JobEvent> {
    const { repository, branch, target } = job;

    if (target === undefined) {
      throw new Error("There is no commit to merge");
    }

    if (this.container.running) {
      await this.container.destroy();
    }

    await this.comment(job, commentFor(job, comments.mergeStarted));
    const clone = await this.cloneRepository(repository, branch, true);

    if (clone.exitCode !== 0) {
      throw new Error(clone.stderr);
    }

    const head = this.ctx.storage.kv.get<Checkout>(checkoutKey)?.commit;
    const merge = await this.run(
      ["/bin/sh", "-c", startMergeScript, "merge", target],
      repositoryDirectory,
      {},
    );

    if (merge.exitCode !== 0) {
      throw new Error(merge.stderr);
    }

    // Comparing with the branch would count every change on main as a change of
    // the pull request.
    this.ctx.storage.kv.put(checkoutKey, {
      repository,
      branch,
      commit: target,
      mergeInto: head,
    } satisfies Checkout);

    const separator = merge.stdout.indexOf("\0");
    const prompt = buildMergePrompt(
      job,
      merge.stdout.slice(0, separator),
      merge.stdout.slice(separator + 1),
    );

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
    if (!this.container.running) {
      return { type: "collected", changes: "lost" };
    }

    // Nothing can change the files between this point and the pull request.
    if (!(await this.stopProcesses())) {
      throw new Error("Could not stop the processes in the sandbox");
    }

    const changes = await this.collectChanges();

    if (changes.state === "ready" && changes.checkout.mergeInto !== undefined) {
      const kept = await this.run(
        ["/bin/sh", "-c", mergeKeptScript, "merge", changes.checkout.commit],
        repositoryDirectory,
        {},
      );

      if (kept.exitCode !== 0) {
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

  // A running container costs money. If this fails, the inactivity timeout
  // stops it.
  private async stopContainer(): Promise<void> {
    if (this.container.running) {
      await this.container.destroy().catch((error: unknown) => {
        console.error("Could not stop the container", error);
      });
    }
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

  private async stopProcesses(): Promise<boolean> {
    const stopped = await this.run(["/bin/sh", "-c", stopTaskScript], "/", {}).catch(
      () => undefined,
    );
    return stopped?.exitCode === 0;
  }

  // Keeps the container, so that the changes up to this point can be read.
  private async stopTask(): Promise<void> {
    // First, so that the task counts as failed even if the next step throws.
    this.ctx.storage.kv.put(taskTimedOutKey, true);
    console.warn("The task reached the time limit");

    if (!(await this.stopProcesses())) {
      console.warn("Could not stop the task, so the container is stopped");
      await this.container.destroy();
    }
  }

  async readTask(): Promise<TaskStatus> {
    if (!this.container.running) {
      if (this.ctx.storage.kv.get(taskTimedOutKey) !== undefined) {
        return timedOutStatus;
      }

      return this.ctx.storage.kv.get(taskKey) === undefined ? { state: "none" } : { state: "lost" };
    }

    return this.taskStatus();
  }

  async readDiff(): Promise<CommandResult> {
    await this.startSandbox();

    // Compare with the cloned commit, so that commits by Claude Code show up.
    const base = this.ctx.storage.kv.get<Checkout>(checkoutKey)?.commit ?? "HEAD";

    return this.run(
      ["/bin/sh", "-c", 'git add --intent-to-add . && git diff "$1"', "diff", base],
      repositoryDirectory,
      {},
    );
  }

  async collectChanges(): Promise<Changes> {
    const checkout = this.ctx.storage.kv.get<Checkout>(checkoutKey);

    if (!this.container.running || checkout === undefined) {
      return { state: "no-repository" };
    }

    await this.startSandbox();

    if ((await this.taskStatus()).state === "running") {
      return { state: "busy" };
    }

    const diff = await this.run(
      [
        "/bin/sh",
        "-c",
        'git add --all && git diff --cached --raw -z --no-renames --no-abbrev "$1"',
        "diff",
        checkout.commit,
      ],
      repositoryDirectory,
      {},
    );

    if (diff.exitCode !== 0) {
      return { state: "rejected", error: diff.stderr.slice(-2000) };
    }

    try {
      const paths = parseRawDiff(diff.stdout);

      if (paths.length > maxChangedFiles) {
        throw new Error(`More than ${maxChangedFiles} files changed`);
      }

      const files: Array<ChangedFile> = [];
      let remaining = maxChangedBytes;

      for (const change of paths) {
        if (change.deleted) {
          files.push(change);
          continue;
        }

        // One at a time, to stop at the size limit.
        const content = await this.readBlob(change.blob, remaining);
        remaining -= content.byteLength;
        files.push({ path: change.path, deleted: false, mode: change.mode, content });
      }

      return { state: "ready", checkout, files };
    } catch (error) {
      return { state: "rejected", error: errorMessage(error) };
    }
  }

  private agentEnv(): Record<string, string> {
    return {
      ANTHROPIC_BASE_URL: `https://gateway.ai.cloudflare.com/v1/${this.env.AI_GATEWAY_ACCOUNT_ID}/${this.env.AI_GATEWAY_ID}/anthropic`,
      ANTHROPIC_API_KEY: "provided-by-worker",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      IS_SANDBOX: "1",
      // When a background command ends after the final answer, Claude Code
      // answers again. That answer would replace the summary of the work.
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
      // Packages cannot run code while they are installed. Outbound blocks the
      // requests for audits.
      npm_config_ignore_scripts: "true",
      npm_config_audit: "false",
      npm_config_fund: "false",
      npm_config_update_notifier: "false",
    };
  }

  private async startSandbox(): Promise<void> {
    // Set up each new container, and a running container
    // after this Durable Object restarts.
    if (this.setup === undefined || !this.container.running) {
      this.setup = this.setUpSandbox().catch((error: unknown) => {
        this.setup = undefined;
        throw error;
      });
    }

    await this.setup;
  }

  private async setUpSandbox(): Promise<void> {
    if (!this.container.running) {
      this.ctx.storage.kv.delete(taskKey);
      this.ctx.storage.kv.delete(checkoutKey);
      this.ctx.storage.kv.delete(taskDeadlineKey);
      this.ctx.storage.kv.delete(taskTimedOutKey);
      this.ctx.storage.kv.delete(taskStartedKey);
      this.ctx.storage.kv.delete(repositoryKey);
      this.container.start({
        image: this.container.images.agent,
        instance: "standard-1",
        enableInternet: false,
      });
    }

    try {
      // Called again for a container that is already running, this replaces
      // its interception target instead of adding another. A task that
      // already started stays blocked from github.com, even across this
      // restart.
      await this.setGitHubAccess();
      await this.container.setInactivityTimeout(inactivityTimeout);
    } catch (error) {
      // The next request starts a new container.
      await this.container.destroy();
      throw error;
    }
  }

  // Allows only the repository to clone, and nothing once a task has started.
  private async setGitHubAccess(): Promise<void> {
    const repository =
      this.ctx.storage.kv.get(taskStartedKey) === true
        ? undefined
        : this.ctx.storage.kv.get<string>(repositoryKey);
    const outbound = this.ctx.exports.Outbound({ props: { repository } });
    await this.container.interceptAllOutboundHttp(outbound);
    await this.container.interceptOutboundHttps("*", outbound);
  }

  private async taskStatus(): Promise<TaskStatus> {
    if (this.ctx.storage.kv.get(taskTimedOutKey) !== undefined) {
      return timedOutStatus;
    }

    const exitCode = await this.readOptionalText(exitCodePath);

    if (exitCode !== undefined) {
      return this.outcome(Number.parseInt(exitCode, 10));
    }

    const pid = await this.readOptionalText(pidPath);

    if (pid === undefined) {
      // The task writes its process ID right after it starts.
      return this.ctx.storage.kv.get(taskKey) === undefined
        ? { state: "none" }
        : { state: "running" };
    }

    const probe = await this.run(["/bin/sh", "-c", taskRunningScript, "probe", pidPath], "/", {});

    if (probe.exitCode === 0) {
      return { state: "running" };
    }

    // The task can finish after the first read, so read the exit code
    // again.
    const lateExitCode = await this.readOptionalText(exitCodePath);

    if (lateExitCode !== undefined) {
      return this.outcome(Number.parseInt(lateExitCode, 10));
    }

    return { state: "lost" };
  }

  private async outcome(exitCode: number): Promise<TaskStatus> {
    let result: z.infer<typeof ResultEvent> | undefined;
    const events = await this.files.readFile(eventsPath);

    for await (const line of readLines(events.body)) {
      const parsed = parseResultEvent(line);

      if (parsed !== undefined) {
        result = parsed;
      }
    }

    if (result === undefined) {
      const stderr = (await this.readOptionalText(stderrPath)) ?? "";
      return {
        state: "failed",
        error: `claude exited with ${exitCode}: ${stderr.slice(-2000)}`,
        deniedOperations: [],
      };
    }

    const deniedOperations = summarizeDenials(result.permission_denials ?? []);

    if (result.is_error) {
      return { state: "failed", error: result.result ?? result.subtype, deniedOperations };
    }

    return {
      state: "succeeded",
      result: result.result ?? "",
      ...(result.structured_output === undefined
        ? null
        : { output: JSON.stringify(result.structured_output) }),
      deniedOperations,
    };
  }

  private async readOptionalText(path: string): Promise<string | undefined> {
    try {
      return await (await this.files.readFile(path)).text();
    } catch (error) {
      if (SandboxFileError.is(error) && error.code === "ENOENT") {
        return undefined;
      }

      throw error;
    }
  }

  // Returns the exact bytes, because a file is not always text.
  private async readBlob(blob: string, limit: number): Promise<Uint8Array> {
    const process = await this.container.exec(["git", "cat-file", "blob", blob], {
      cwd: repositoryDirectory,
      stderr: "ignore",
    });
    const stdout: ReadableStream<Uint8Array> | null = process.stdout;
    const chunks: Array<Uint8Array> = [];
    let size = 0;

    for await (const chunk of stdout ?? []) {
      size += chunk.byteLength;

      if (size > limit) {
        process.kill();
        throw new Error(`The changes are larger than ${maxChangedBytes} bytes`);
      }

      chunks.push(chunk);
    }

    if ((await process.exitCode) !== 0) {
      throw new Error(`Git could not read ${blob}`);
    }

    const content = new Uint8Array(size);
    let offset = 0;

    for (const chunk of chunks) {
      content.set(chunk, offset);
      offset += chunk.byteLength;
    }

    return content;
  }

  private async run(
    command: Array<string>,
    cwd: string,
    env: Record<string, string>,
  ): Promise<CommandResult> {
    const process = await this.container.exec(command, { cwd, env });
    const output = await process.output();
    const decoder = new TextDecoder();

    return {
      exitCode: output.exitCode,
      stdout: decoder.decode(output.stdout),
      stderr: decoder.decode(output.stderr),
    };
  }
}

// auto mode lets a classifier deny risky operations before they run, instead
// of skipping permission checks entirely. --permission-prompts none denies,
// rather than asks, anything that would otherwise prompt a person.
export function agentCommand(prompt: string, model: string, jsonSchema?: string): Array<string> {
  return [
    "claude",
    "--print",
    "--output-format",
    "stream-json",
    "--verbose",
    "--permission-mode",
    "auto",
    "--permission-prompts",
    "none",
    "--no-session-persistence",
    "--model",
    model,
    ...(jsonSchema === undefined ? [] : ["--json-schema", jsonSchema]),
    "--",
    prompt,
  ];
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function summarizeDenials(
  denials: Array<{ tool_name: string }>,
): Array<DeniedOperation> {
  const counts = new Map<string, number>();

  for (const { tool_name } of denials) {
    counts.set(tool_name, (counts.get(tool_name) ?? 0) + 1);
  }

  return [...counts.entries()].map(([tool, count]) => ({ tool, count }));
}

function parseResultEvent(line: string): z.infer<typeof ResultEvent> | undefined {
  try {
    return ResultEvent.safeParse(JSON.parse(line)).data;
  } catch {
    return undefined;
  }
}

async function* readLines(body: ReadableStream<Uint8Array> | null): AsyncGenerator<string> {
  if (body === null) {
    return;
  }

  const decoder = new TextDecoder();
  let buffered = "";

  for await (const chunk of body) {
    buffered += decoder.decode(chunk, { stream: true });
    const lines = buffered.split("\n");
    buffered = lines.pop() ?? "";
    yield* lines;
  }

  buffered += decoder.decode();

  if (buffered !== "") {
    yield buffered;
  }
}
