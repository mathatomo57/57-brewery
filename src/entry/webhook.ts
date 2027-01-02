import { z } from "zod";
import { findFactoryBranches, mainBranch } from "../factory/merge";
import { sandboxName } from "../factory/issue-job";
import { approvalLabel, factoryLabel, scheduleLabel } from "../factory/publish";
import { includeInRelease } from "../factory/release";
import { findRepository } from "../github/repositories";

const startLabel = factoryLabel;
const maxPayloadBytes = 1024 * 1024;
const checkWorkflowPath = ".github/workflows/check.yml";
const headBranch = /^agent\/issue-(\d+)-[0-9a-f]{8}$/;

const LabelEvent = z.object({
	action: z.enum(["labeled", "unlabeled"]),
	label: z.object({ name: z.string() }),
	issue: z.object({
		number: z.number().int().positive(),
		title: z.string(),
		body: z.string().nullable(),
		state: z.string(),
		user: z.object({ id: z.number() }).nullable(),
		pull_request: z.unknown().optional(),
	}),
	repository: z.object({ full_name: z.string() }),
	sender: z.object({ id: z.number(), type: z.string() }),
});

// After these, the issue cannot be a schedule any more.
const IssueEndEvent = z.object({
	action: z.enum(["closed", "deleted", "transferred"]),
	issue: z.object({ number: z.number().int().positive() }),
	repository: z.object({ full_name: z.string() }),
});

// The sender of this event is the App, not a user, so the owner is not checked.
const WorkflowRunEvent = z.object({
	action: z.string(),
	workflow_run: z.object({
		id: z.number(),
		event: z.string(),
		path: z.string(),
		conclusion: z.string().nullable(),
		head_branch: z.string(),
		head_sha: z.string(),
		// Null when the fork has been deleted
		head_repository: z.object({ full_name: z.string() }).nullable(),
		// Empty for a run that GitHub cannot match to a pull request
		pull_requests: z.array(z.object({ number: z.number() })).default([]),
	}),
	repository: z.object({ full_name: z.string() }),
});

const ReviewEvent = z.object({
	action: z.string(),
	review: z.object({ id: z.number(), state: z.string() }),
	pull_request: z.object({
		number: z.number(),
		state: z.string(),
		head: z.object({
			ref: z.string(),
			// Null when the fork has been deleted
			repo: z.object({ full_name: z.string() }).nullable(),
		}),
	}),
	repository: z.object({ full_name: z.string() }),
	sender: z.object({ id: z.number(), type: z.string() }),
});

const PushEvent = z.object({
	ref: z.string(),
	deleted: z.boolean(),
	repository: z.object({ full_name: z.string() }),
});

async function hasValidSignature(
	payload: ArrayBuffer,
	signature: string | null,
	secret: string,
): Promise<boolean> {
	const match = /^sha256=([0-9a-f]{64})$/.exec(signature ?? "");

	// Without the first check, a missing secret would accept a predictable
	// signature.
	if (!secret || !match) {
		return false;
	}

	const key = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["verify"],
	);
	// Compares in constant time
	return crypto.subtle.verify("HMAC", key, Uint8Array.fromHex(match[1]), payload);
}

function parseLabelEvent(payload: ArrayBuffer): z.infer<typeof LabelEvent> | undefined {
	try {
		return LabelEvent.safeParse(JSON.parse(new TextDecoder().decode(payload))).data;
	} catch {
		return undefined;
	}
}

function parseIssueEndEvent(payload: ArrayBuffer): z.infer<typeof IssueEndEvent> | undefined {
	try {
		return IssueEndEvent.safeParse(JSON.parse(new TextDecoder().decode(payload))).data;
	} catch {
		return undefined;
	}
}

function parseWorkflowRunEvent(payload: ArrayBuffer): z.infer<typeof WorkflowRunEvent> | undefined {
	try {
		return WorkflowRunEvent.safeParse(JSON.parse(new TextDecoder().decode(payload))).data;
	} catch {
		return undefined;
	}
}

function parseReviewEvent(payload: ArrayBuffer): z.infer<typeof ReviewEvent> | undefined {
	try {
		return ReviewEvent.safeParse(JSON.parse(new TextDecoder().decode(payload))).data;
	} catch {
		return undefined;
	}
}

function parsePushEvent(payload: ArrayBuffer): z.infer<typeof PushEvent> | undefined {
	try {
		return PushEvent.safeParse(JSON.parse(new TextDecoder().decode(payload))).data;
	} catch {
		return undefined;
	}
}

// Anyone can review a pull request in a public repository, so only known
// reviewers start work. A review that only comments can be a question from the
// owner, but bots also report problems that way.
function isReviewToCheck(env: Env, { review, sender }: z.infer<typeof ReviewEvent>): boolean {
	const state = review.state.toLowerCase();
	const id = String(sender.id);

	if (sender.type === "User") {
		return id === env.GITHUB_OWNER_ID && state === "changes_requested";
	}

	return (
		sender.type === "Bot" &&
		env.GITHUB_REVIEWER_BOT_IDS.split(/\s+/).includes(id) &&
		["changes_requested", "commented"].includes(state)
	);
}

// GitHub expects a response within 10 seconds, so this only records the work.
// The Durable Object does it in its alarm.
export async function handleWebhook(
	request: Request,
	env: Env,
	ctx: ExecutionContext,
): Promise<Response> {
	if (request.method !== "POST") {
		return new Response("Method not allowed", { status: 405 });
	}

	if (Number(request.headers.get("content-length") ?? 0) > maxPayloadBytes) {
		return new Response("Payload too large", { status: 413 });
	}

	const payload = await request.arrayBuffer();
	const signature = request.headers.get("x-hub-signature-256");

	if (!(await hasValidSignature(payload, signature, env.GITHUB_WEBHOOK_SECRET))) {
		return new Response("Unauthorized", { status: 401 });
	}

	const eventName = request.headers.get("x-github-event");

	if (eventName === "workflow_run") {
		const event = parseWorkflowRunEvent(payload);
		const repository = event && findRepository(env, event.repository.full_name);

		if (
			!event ||
			event.action !== "completed" ||
			event.workflow_run.event !== "pull_request" ||
			event.workflow_run.path !== checkWorkflowPath ||
			// A pull request from a fork can use the same branch name and commit.
			event.workflow_run.head_repository?.full_name !== event.repository.full_name ||
			!repository
		) {
			return new Response("Ignored");
		}

		if (event.workflow_run.conclusion === "success") {
			const [pull] = event.workflow_run.pull_requests;
			const included =
				pull !== undefined &&
				(await includeInRelease(
					env,
					repository,
					{ number: pull.number, commit: event.workflow_run.head_sha },
					Date.now(),
				));
			return new Response(included ? "Included" : "Ignored", { status: included ? 202 : 200 });
		}

		const match =
			event.workflow_run.conclusion === "failure"
				? headBranch.exec(event.workflow_run.head_branch)
				: null;

		if (!match) {
			return new Response("Ignored");
		}

		const sandbox = ctx.exports.AgentSandbox.getByName(sandboxName(repository, match[1]));
		const state = await sandbox.startFix({
			runId: event.workflow_run.id,
			branch: event.workflow_run.head_branch,
			commit: event.workflow_run.head_sha,
		});
		return new Response(state, { status: 202 });
	}

	if (eventName === "pull_request_review") {
		const event = parseReviewEvent(payload);
		const match = event ? headBranch.exec(event.pull_request.head.ref) : null;
		const repository = event && findRepository(env, event.repository.full_name);

		if (
			!event ||
			event.action !== "submitted" ||
			!isReviewToCheck(env, event) ||
			event.pull_request.state !== "open" ||
			event.pull_request.head.repo?.full_name !== event.repository.full_name ||
			!repository ||
			!match
		) {
			return new Response("Ignored");
		}

		const sandbox = ctx.exports.AgentSandbox.getByName(sandboxName(repository, match[1]));
		const state = await sandbox.startReview(
			{ id: event.review.id, pull: event.pull_request.number },
			event.pull_request.head.ref,
		);
		return new Response(state, { status: 202 });
	}

	if (eventName === "push") {
		const event = parsePushEvent(payload);
		const repository = event && findRepository(env, event.repository.full_name);

		if (!event || event.ref !== `refs/heads/${mainBranch}` || event.deleted || !repository) {
			return new Response("Ignored");
		}

		const branches = await findFactoryBranches(env, repository);
		await Promise.all(
			branches.flatMap((branch) => {
				const match = headBranch.exec(branch);
				return match
					? [
							ctx.exports.AgentSandbox.getByName(sandboxName(repository, match[1])).mainMoved(
								branch,
							),
						]
					: [];
			}),
		);
		return new Response("Recorded", { status: 202 });
	}

	const ended = eventName === "issues" ? parseIssueEndEvent(payload) : undefined;

	// Stopping a schedule is safe, so it does not matter who did it.
	if (ended) {
		const name = findRepository(env, ended.repository.full_name);

		if (!name) {
			return new Response("Ignored");
		}

		await ctx.exports.Schedule.getByName(sandboxName(name, ended.issue.number)).cancel();
		return new Response("Recorded", { status: 202 });
	}

	const delivery = request.headers.get("x-github-delivery");
	const event = eventName === "issues" ? parseLabelEvent(payload) : undefined;
	const repository = event && findRepository(env, event.repository.full_name);

	if (!event || !delivery || !repository || event.issue.pull_request) {
		return new Response("Ignored");
	}

	const { action, issue, label, sender } = event;
	const name = sandboxName(repository, issue.number);

	if (label.name === scheduleLabel && action === "unlabeled") {
		await ctx.exports.Schedule.getByName(name).cancel();
		return new Response("Recorded", { status: 202 });
	}

	// The app is also installed on other repositories, and anyone can open an
	// issue in a public one, so only labels from the owner count.
	if (
		sender.type !== "User" ||
		String(sender.id) !== env.GITHUB_OWNER_ID ||
		issue.state !== "open"
	) {
		return new Response("Ignored");
	}

	// The text of the issue becomes the prompt, so the owner must also have
	// written it. For an issue from a schedule or a proposal, the text comes from
	// what the owner accepted instead.
	const sandbox = ctx.exports.AgentSandbox.getByName(name);
	const content = { repository, issue: issue.number, title: issue.title, body: issue.body ?? "" };
	const isOwnIssue = String(issue.user?.id) === env.GITHUB_OWNER_ID;

	if (label.name === scheduleLabel && isOwnIssue) {
		await ctx.exports.Schedule.getByName(name).register(content);
		return new Response("Recorded", { status: 202 });
	}

	if (label.name !== approvalLabel && label.name !== startLabel) {
		return new Response("Ignored");
	}

	const work = isOwnIssue ? content : await sandbox.readStoredRequest();

	if (!work) {
		return new Response("Ignored");
	}

	if (label.name === approvalLabel) {
		await sandbox.approveDependencies(action === "labeled");
		return new Response("Recorded", { status: 202 });
	}

	if (action === "labeled") {
		const state = await sandbox.startIssue({ ...work, delivery });
		return new Response(state, { status: 202 });
	}

	return new Response("Ignored");
}
