import { z } from "zod";

const ErrorBody = z.object({ message: z.string() });

export class GitHubError extends Error {
	constructor(
		message: string,
		// Undefined when the error is not about the status of a response
		readonly status?: number,
	) {
		super(message);
	}
}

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
			response.status,
		);
	}

	return schema.parse(json);
}
