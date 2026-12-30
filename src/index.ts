import { z } from "zod";
import { createPullRequest, parseRepository } from "./github";
import { GitHubError } from "./github-api";
import { createInstallationToken } from "./github-app";

export { Outbound } from "./outbound";
export { AgentSandbox } from "./sandbox";

const sandboxName = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

// Linux rejects a command argument of 128 KiB or more, including its NUL byte.
const maxPromptBytes = 128 * 1024 - 1;

const RepositoryRequest = z.object({
	url: z.url({ protocol: /^https$/, hostname: /^github\.com$/ }),
	ref: z.string().min(1).optional(),
});

const PullRequestRequest = z.object({
	title: z.string().trim().min(1).max(256),
	body: z.string().max(60_000).default(""),
});

async function isAuthorized(request: Request, token: string): Promise<boolean> {
	// Without this check, a missing secret would accept a predictable header.
	if (!token) {
		return false;
	}

	// Digests have the same length, which timingSafeEqual requires, and do not
	// reveal the length of the token.
	const encoder = new TextEncoder();
	const [actual, expected] = await Promise.all([
		crypto.subtle.digest("SHA-256", encoder.encode(request.headers.get("authorization") ?? "")),
		crypto.subtle.digest("SHA-256", encoder.encode(`Bearer ${token}`)),
	]);
	return crypto.subtle.timingSafeEqual(actual, expected);
}

export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		if (!(await isAuthorized(request, env.API_TOKEN))) {
			return new Response("Unauthorized", {
				status: 401,
				headers: { "www-authenticate": "Bearer" },
			});
		}

		const url = new URL(request.url);
		const match = /^\/sandboxes\/([^/]+)\/(repository|task|diff|pr)$/.exec(url.pathname);

		if (!match) {
			return new Response("Not found", { status: 404 });
		}

		const [, name, resource] = match;

		if (!sandboxName.test(name)) {
			return new Response(
				"The sandbox name must be 1-63 lowercase letters, digits, or hyphens, with no hyphen at either end",
				{ status: 400 },
			);
		}

		const sandbox = ctx.exports.AgentSandbox.getByName(name);

		try {
			if (resource === "repository" && request.method === "POST") {
				const body = RepositoryRequest.safeParse(await request.json().catch(() => null));

				const repository = body.success ? parseRepository(body.data.url) : undefined;

				if (!body.success || repository === undefined) {
					return new Response('Send {"url": "https://github.com/OWNER/REPOSITORY"}', {
						status: 400,
					});
				}

				const result = await sandbox.cloneRepository(repository, body.data.ref);
				return Response.json(result, {
					status: result.exitCode === 0 ? 200 : 502,
				});
			}

			if (resource === "task" && request.method === "POST") {
				const prompt = await request.text();

				if (prompt.trim() === "") {
					return new Response("Send a prompt", { status: 400 });
				}

				if (new TextEncoder().encode(prompt).byteLength > maxPromptBytes) {
					return new Response("Send a prompt smaller than 128 KiB", {
						status: 413,
					});
				}

				if ((await sandbox.startTask(prompt)) === "busy") {
					return new Response("A task is already running", { status: 409 });
				}

				return Response.json({ state: "running" }, { status: 202 });
			}

			if (resource === "task" && request.method === "GET") {
				return Response.json(await sandbox.readTask());
			}

			if (resource === "diff" && request.method === "GET") {
				const result = await sandbox.readDiff();

				if (result.exitCode !== 0) {
					return Response.json(result, { status: 502 });
				}

				return new Response(result.stdout, {
					headers: { "content-type": "text/plain" },
				});
			}

			if (resource === "pr" && request.method === "POST") {
				const body = PullRequestRequest.safeParse(await request.json().catch(() => null));

				if (!body.success) {
					return new Response('Send {"title": "TITLE", "body": "DESCRIPTION"}', { status: 400 });
				}

				const changes = await sandbox.collectChanges();

				if (changes.state === "no-repository") {
					return new Response("Clone a repository first", { status: 409 });
				}

				if (changes.state === "busy") {
					return new Response("A task is still running", { status: 409 });
				}

				if (changes.state === "rejected") {
					return new Response(changes.error, { status: 422 });
				}

				const { checkout, files } = changes;

				if (checkout.repository.toLowerCase() !== env.GITHUB_REPOSITORY.toLowerCase()) {
					return new Response(`Pull requests are limited to ${env.GITHUB_REPOSITORY}`, {
						status: 403,
					});
				}

				if (checkout.branch === "HEAD") {
					return new Response("Clone a branch, not a tag", { status: 409 });
				}

				if (files.length === 0) {
					return new Response("There are no changes", { status: 409 });
				}

				// The only place that asks for write access
				const token = await createInstallationToken(
					{ clientId: env.GITHUB_APP_CLIENT_ID, privateKey: env.GITHUB_APP_PRIVATE_KEY },
					env.GITHUB_REPOSITORY,
					{ contents: "write", pull_requests: "write" },
				);
				const pullRequest = await createPullRequest({
					token,
					repository: env.GITHUB_REPOSITORY,
					baseBranch: checkout.branch,
					baseCommit: checkout.commit,
					branch: `agent/${name}-${crypto.randomUUID().slice(0, 8)}`,
					title: body.data.title,
					body: body.data.body,
					files,
				});
				return Response.json(pullRequest, { status: 201 });
			}

			return new Response("Method not allowed", { status: 405 });
		} catch (error) {
			console.error("Sandbox request failed", error);

			if (error instanceof GitHubError) {
				return new Response(error.message, { status: 502 });
			}

			return new Response("Sandbox request failed", { status: 500 });
		}
	},
} satisfies ExportedHandler<Env>;
