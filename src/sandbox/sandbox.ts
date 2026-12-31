import { Files, SandboxFileError } from "@cloudflare/sandbox";
import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
import { isObjectId, parseRawDiff } from "./changes";
import type { ChangedFile } from "./changes";
import {
  buildPrompt,
  commentOnIssue,
  comments,
  deniedOperationsNote,
  fetchFixPrompt,
  maxFixAttempts,
} from "../factory/issue-job";
import type { DeniedOperation, IssueJob, IssueRequest } from "../factory/issue-job";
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
// The text of a comment that is not known to have been sent
export const pendingCommentKey = "pending-comment";
const approvalTimeLimit = 7 * 24 * 60 * 60 * 1000;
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
  // Present on claude 2.1.308, confirmed by running `claude` in this
  // environment with --permission-mode auto --permission-prompts none,
  // since the referenced docs do not show the shape of a denial.
  permission_denials: z.array(z.object({ tool_name: z.string() })).optional(),
});

export type TaskStatus =
  | { state: "none" }
  | { state: "running" }
  | { state: "lost" }
  | { state: "succeeded"; result: string; deniedOperations: Array<DeniedOperation> }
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

export type Changes =
  | { state: "no-repository" }
  | { state: "busy" }
  | { state: "rejected"; error: string }
  | { state: "ready"; checkout: Checkout; files: Array<ChangedFile> };

// What collectAndPublish saves, so that the pull request can be made after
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

  async cloneRepository(repository: string, ref: string | undefined): Promise<CommandResult> {
    await this.startSandbox();
    this.ctx.storage.kv.put(repositoryKey, repository);
    await this.setGitHubAccess();
    const branch = ref === undefined ? [] : ["--branch", ref];

    const result = await this.run(
      [
        "git",
        "clone",
        "--depth",
        "1",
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

  startTask(prompt: string): Promise<"started" | "busy"> {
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
        ["/bin/sh", "-c", taskScript, "agent", taskDirectory, ...agentCommand(prompt, this.env.MODEL)],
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
  async startIssue(request: IssueRequest): Promise<"started" | "ignored"> {
    const job = this.ctx.storage.kv.get<IssueJob>(jobKey);

    if (job && (job.delivery === request.delivery || !["done", "waiting"].includes(job.phase))) {
      return "ignored";
    }

    this.deleteSavedChanges();
    const branch = `agent/issue-${request.issue}-${crypto.randomUUID().slice(0, 8)}`;
    const next: IssueJob = { ...request, branch, kind: "create", phase: "queued", fixAttempts: 0 };
    this.ctx.storage.kv.put(jobKey, next);
    await this.ctx.storage.setAlarm(Date.now());
    return "started";
  }

  // Called when GitHub Actions reports that the checks of a pull request the
  // factory opened have failed.
  async startFix(request: CheckFailure): Promise<"started" | "ignored"> {
    const job = this.ctx.storage.kv.get<IssueJob>(jobKey);

    // Only a job that finished on this exact branch and commit is fixed. This
    // keeps a person's own commits on the pull request untouched.
    if (
      !job ||
      job.phase !== "done" ||
      job.branch !== request.branch ||
      job.lastCommit !== request.commit
    ) {
      return "ignored";
    }

    if (job.fixAttempts >= maxFixAttempts) {
      await this.comment(job, comments.couldNotFix(job.prUrl ?? ""));
      return "ignored";
    }

    const next: IssueJob = {
      ...job,
      kind: "fix",
      phase: "queued",
      failedRunId: request.runId,
      fixAttempts: job.fixAttempts + 1,
    };
    this.ctx.storage.kv.put(jobKey, next);
    await this.ctx.storage.setAlarm(Date.now());
    return "started";
  }

  // The approval holds for one pull request. It can come before the work starts.
  async approveDependencies(approved: boolean): Promise<void> {
    if (!approved) {
      this.ctx.storage.kv.delete(approvalKey);
      return;
    }

    this.ctx.storage.kv.put(approvalKey, true);

    if (this.ctx.storage.kv.get<IssueJob>(jobKey)?.phase === "waiting") {
      this.updateJob({ phase: "approved" });
      await this.ctx.storage.setAlarm(Date.now());
    }
  }

  async alarm(): Promise<void> {
    // Before the job is read, because a label can change it during the request.
    await this.sendPendingComment();
    const job = this.ctx.storage.kv.get<IssueJob>(jobKey);

    if (job?.phase === "queued") {
      return this.startJob(job);
    }

    if (job?.phase === "approved") {
      return this.publishSavedChanges(job);
    }

    if (job?.phase === "waiting") {
      return this.checkApprovalDeadline();
    }

    if (job?.phase === "starting" || job?.phase === "publishing") {
      return this.endJob(comments.interrupted);
    }

    await this.checkTask(job?.phase === "working" ? job : undefined);
  }

  // The deadline is re-checked instead of trusted, in case the alarm ever
  // fires before it. Without a deadline, there are no saved changes to keep.
  private async checkApprovalDeadline(): Promise<void> {
    const deadline = this.ctx.storage.kv.get<number>(approvalDeadlineKey) ?? 0;

    if (Date.now() < deadline) {
      await this.ctx.storage.setAlarm(deadline);
      return;
    }

    await this.endJob(comments.approvalExpired);
  }

  private async checkTask(job: IssueJob | undefined): Promise<void> {
    if (!this.container.running) {
      if (job) {
        await this.finishJob(job);
      }

      return;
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
        return;
      }

      await this.stopTask();
    }

    this.ctx.storage.kv.delete(taskKey);
    this.ctx.storage.kv.delete(taskDeadlineKey);

    if (job) {
      await this.finishJob(job);
    }
  }

  private updateJob(changes: Partial<IssueJob>): void {
    const job = this.ctx.storage.kv.get<IssueJob>(jobKey);

    if (job) {
      this.ctx.storage.kv.put(jobKey, { ...job, ...changes });
    }
  }

  private async startJob(job: IssueJob): Promise<void> {
    this.updateJob({ phase: "starting" });

    try {
      const prompt =
        job.kind === "fix" ? await fetchFixPrompt(this.env, job, maxPromptBytes) : buildPrompt(job);

      if (new TextEncoder().encode(prompt).byteLength > maxPromptBytes) {
        throw new Error("The issue is too long");
      }

      // An earlier run can have left files.
      if (this.container.running) {
        await this.container.destroy();
      }

      await this.comment(job, job.kind === "fix" ? comments.fixStarted : comments.started);
      const clone = await this.cloneRepository(
        job.repository,
        job.kind === "fix" ? job.branch : undefined,
      );

      if (clone.exitCode !== 0) {
        throw new Error(clone.stderr);
      }

      // Someone can push to the pull request after its checks failed.
      if (
        job.kind === "fix" &&
        this.ctx.storage.kv.get<Checkout>(checkoutKey)?.commit !== job.lastCommit
      ) {
        return await this.endJob(comments.branchMoved(job.prUrl ?? ""));
      }

      await this.startTask(prompt);
      this.updateJob({ phase: "working" });
    } catch (error) {
      console.error("Could not start the work on the issue", error);
      await this.endJob(comments.failed(errorMessage(error)));
    }
  }

  private async finishJob(job: IssueJob): Promise<void> {
    const status = await this.readTask().catch(
      (error: unknown): TaskStatus => ({
        state: "failed",
        error: errorMessage(error),
        deniedOperations: [],
      }),
    );

    if (status.state === "succeeded") {
      this.updateJob({ result: status.result, deniedOperations: status.deniedOperations });
      return this.collectAndPublish({
        ...job,
        result: status.result,
        deniedOperations: status.deniedOperations,
      });
    }

    await this.endJob(
      status.state === "failed"
        ? comments.failed(status.error, status.deniedOperations)
        : comments.changesLost,
    );
  }

  // Stops the sandbox's processes, reads the changes, saves them so that the
  // pull request can still be made once the container has stopped, and then
  // stops the container.
  private async collectAndPublish(job: IssueJob): Promise<void> {
    this.updateJob({ phase: "publishing" });

    try {
      if (!this.container.running) {
        return await this.endJob(comments.changesLost);
      }

      // Nothing can change the files between this point and the pull request.
      if (!(await this.stopProcesses())) {
        throw new Error("Could not stop the processes in the sandbox");
      }

      const changes = await this.collectChanges();

      if (changes.state === "no-repository") {
        return await this.endJob(comments.changesLost);
      }

      if (changes.state !== "ready") {
        throw new Error(changes.state === "rejected" ? changes.error : "A task is still running");
      }

      if (changes.files.length > 0) {
        this.ctx.storage.kv.put(savedChangesKey, {
          checkout: changes.checkout,
          files: changes.files,
        } satisfies SavedChanges);
      }

      // Nothing reads the container after this, and a running container costs
      // money. If this fails, the inactivity timeout stops it.
      await this.container.destroy().catch((error: unknown) => {
        console.error("Could not stop the container", error);
      });

      await this.publishChanges(job, changes);
    } catch (error) {
      console.error("Could not publish the work on the issue", error);
      await this.endJob(comments.failed(errorMessage(error), job.deniedOperations));
    }
  }

  // Runs after an approval, from the changes saved by collectAndPublish. The
  // container is not used here, so it does not matter whether it is running.
  private async publishSavedChanges(job: IssueJob): Promise<void> {
    this.updateJob({ phase: "publishing" });

    try {
      const changes = this.ctx.storage.kv.get<SavedChanges>(savedChangesKey);

      if (changes === undefined) {
        return await this.endJob(comments.changesLost);
      }

      await this.publishChanges(job, changes);
    } catch (error) {
      console.error("Could not publish the work on the issue", error);
      await this.endJob(comments.failed(errorMessage(error), job.deniedOperations));
    }
  }

  private async publishChanges(job: IssueJob, changes: SavedChanges): Promise<void> {
    const result = job.result ?? "";
    const deniedOperations = job.deniedOperations;
    const allowDependencyChanges = this.ctx.storage.kv.get(approvalKey) === true;
    const published =
      job.kind === "fix"
        ? await addFixCommit(this.env, changes, {
            // GitHub acts on keywords and mentions in a commit message, so it
            // has no text from the sandbox.
            message: `Fix checks for #${job.issue}`,
            allowDependencyChanges,
          })
        : await openPullRequest(this.env, changes, {
            title: job.title.trim().slice(0, 256) || `Issue #${job.issue}`,
            body: `Closes #${job.issue}\n\n${quote(result)}${deniedOperationsNote(deniedOperations)}`,
            branch: job.branch,
            allowDependencyChanges,
          });

    if (published.state === "needs-approval") {
      // The approval can arrive while the changes are collected.
      if (this.ctx.storage.kv.get(approvalKey) === true) {
        this.updateJob({ phase: "approved" });
        await this.ctx.storage.setAlarm(Date.now());
        return;
      }

      this.ctx.storage.kv.put(approvalDeadlineKey, Date.now() + approvalTimeLimit);
      // The alarm for the comment then sets the one for the deadline.
      this.saveOutcome("waiting", comments.needsApproval(published.paths));
      await this.sendPendingComment();
      return;
    }

    if (published.state === "refused") {
      throw new Error(published.reason);
    }

    if (published.state === "no-changes") {
      return await this.endJob(
        job.kind === "fix"
          ? comments.couldNotFix(job.prUrl ?? "", result, deniedOperations)
          : comments.noChanges(result, deniedOperations),
      );
    }

    if (published.state === "opened") {
      this.updateJob({ prUrl: published.url, lastCommit: published.commit });
      return await this.endJob(comments.opened(published.url));
    }

    this.updateJob({ lastCommit: published.commit });
    await this.endJob(comments.fixCommitted(job.prUrl ?? "", result, deniedOperations));
  }

  private async endJob(text: string): Promise<void> {
    this.saveOutcome("done", text);
    this.deleteSavedChanges();

    // When the changes are lost, the next run needs the same approval.
    if (text !== comments.changesLost) {
      this.ctx.storage.kv.delete(approvalKey);
    }

    // Nothing reads the container after this, and a running container costs
    // money. If this fails, the inactivity timeout stops it.
    if (this.container.running) {
      await this.container.destroy().catch((error: unknown) => {
        console.error("Could not stop the container", error);
      });
    }

    await this.sendPendingComment();
  }

  // Saves the phase, the comment about it, and an alarm in one transaction, so
  // that a restart at any point does not lose the comment. Storage makes writes
  // atomic only when nothing is awaited between them, so this is not async.
  private saveOutcome(phase: "done" | "waiting", text: string): void {
    this.updateJob({ phase });
    this.ctx.storage.kv.put(pendingCommentKey, text);
    void this.ctx.storage.setAlarm(Date.now());
  }

  // Only alarm handlers call this, and they never overlap, so the saved comment
  // cannot change while it is sent. A restart after the request can repeat it.
  private async sendPendingComment(): Promise<void> {
    const text = this.ctx.storage.kv.get<string>(pendingCommentKey);
    const job = this.ctx.storage.kv.get<IssueJob>(jobKey);

    if (text !== undefined && job) {
      await this.comment(job, text);
      this.ctx.storage.kv.delete(pendingCommentKey);
    }
  }

  private deleteSavedChanges(): void {
    this.ctx.storage.kv.delete(savedChangesKey);
    this.ctx.storage.kv.delete(approvalDeadlineKey);
  }

  // A comment that fails must not repeat or stop the work.
  private async comment(job: IssueJob, text: string): Promise<void> {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        await commentOnIssue(this.env, job, text);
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

    return { state: "succeeded", result: result.result ?? "", deniedOperations };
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
export function agentCommand(prompt: string, model: string): Array<string> {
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
    "--",
    prompt,
  ];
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
