import { z } from "zod";

const ErrorBody = z.object({ message: z.string() });

export class GitHubError extends Error {}

export async function callGitHub<T>(
	token: string,
	method: "GET" | "POST" | "PATCH",
	path: string,
	schema: z.ZodType<T>,
	payload?: object,
): Promise<T> {
	const response = await fetch(`https://api.github.com${path}`, {
		method,
		redirect: "manual",
		headers: {
			accept: "application/vnd.github+json",
			authorization: `Bearer ${token}`,
			"content-type": "application/json",
			// GitHub rejects requests without a user agent.
			"user-agent": "cloudflare-worker",
			"x-github-api-version": "2026-03-10",
		},
		...(payload === undefined ? null : { body: JSON.stringify(payload) }),
	});
	const json = await response.json().catch(() => null);

	if (!response.ok) {
		const error = ErrorBody.safeParse(json);
		throw new GitHubError(
			`GitHub responded with ${response.status} to ${method} ${path}: ${error.success ? error.data.message : "no message"}`,
		);
	}

	return schema.parse(json);
}
