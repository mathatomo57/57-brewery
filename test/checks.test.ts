import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { readFailedSteps } from "../src/github/checks";

afterEach(() => {
	vi.restoreAllMocks();
});

const jobsUrl = "https://api.github.com/repos/owner/repo/actions/runs/123/jobs";

function logsUrl(jobId: number, stepNumber: number): string {
	return `https://api.github.com/repos/owner/repo/actions/jobs/${jobId}/steps/${stepNumber}/logs`;
}

describe("readFailedSteps", () => {
	it("reads only the steps that failed", async () => {
		const requests: Array<{ url: string; authorization: string | null }> = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const request = new Request(input, init);
			requests.push({ url: request.url, authorization: request.headers.get("authorization") });

			if (request.url === jobsUrl) {
				return Response.json({
					jobs: [
						{
							id: 1,
							steps: [
								{ name: "build", number: 1, conclusion: "success" },
								{ name: "test", number: 2, conclusion: "failure" },
							],
						},
						{ id: 2, steps: [{ name: "lint", number: 1, conclusion: "failure" }] },
					],
				});
			}

			if (request.url === logsUrl(1, 2)) {
				return Response.redirect("https://objects.example/1-2", 302);
			}

			if (request.url === logsUrl(2, 1)) {
				return Response.redirect("https://objects.example/2-1", 302);
			}

			if (request.url === "https://objects.example/1-2") {
				return new Response("test failed\n");
			}

			if (request.url === "https://objects.example/2-1") {
				return new Response("lint failed\n");
			}

			throw new Error(`Unexpected request to ${request.url}`);
		});

		expect(await readFailedSteps("secret-token", "owner/repo", 123)).toEqual([
			{ name: "test", log: "test failed\n" },
			{ name: "lint", log: "lint failed\n" },
		]);

		const logRequests = requests.filter(({ url }) => !url.startsWith("https://api.github.com"));
		expect(logRequests).toEqual([
			{ url: "https://objects.example/1-2", authorization: null },
			{ url: "https://objects.example/2-1", authorization: null },
		]);
	});

	it("does not send the token to the redirect target", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const request = new Request(input, init);

			if (request.url === jobsUrl) {
				return Response.json({
					jobs: [{ id: 1, steps: [{ name: "test", number: 2, conclusion: "failure" }] }],
				});
			}

			if (request.url === logsUrl(1, 2)) {
				expect(request.headers.get("authorization")).toBe("Bearer secret-token");
				return Response.redirect("https://objects.example/1-2", 302);
			}

			expect(request.headers.get("authorization")).toBeNull();
			return new Response("log\n");
		});

		await readFailedSteps("secret-token", "owner/repo", 123);
	});

	it("refuses a redirect that does not use https", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const request = new Request(input, init);

			if (request.url === jobsUrl) {
				return Response.json({
					jobs: [{ id: 1, steps: [{ name: "test", number: 2, conclusion: "failure" }] }],
				});
			}

			return new Response(null, { status: 302, headers: { location: "http://objects.example/1-2" } });
		});

		await expect(readFailedSteps("secret-token", "owner/repo", 123)).rejects.toThrow();
	});

	it("fails when the log cannot be downloaded", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const request = new Request(input, init);

			if (request.url === jobsUrl) {
				return Response.json({
					jobs: [{ id: 1, steps: [{ name: "test", number: 2, conclusion: "failure" }] }],
				});
			}

			if (request.url === logsUrl(1, 2)) {
				return Response.redirect("https://objects.example/1-2", 302);
			}

			return new Response("expired", { status: 403 });
		});

		await expect(readFailedSteps("secret-token", "owner/repo", 123)).rejects.toThrow("403");
	});

	it("removes the leading timestamp and ANSI escape sequences from each line", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const request = new Request(input, init);

			if (request.url === jobsUrl) {
				return Response.json({
					jobs: [{ id: 1, steps: [{ name: "test", number: 2, conclusion: "failure" }] }],
				});
			}

			if (request.url === logsUrl(1, 2)) {
				return Response.redirect("https://objects.example/1-2", 302);
			}

			return new Response(
				"﻿2026-01-01T00:00:00.1234567Z \u001b[36mHello\u001b[0m\n" +
					"2026-01-01T00:00:00.1234568Z World\n",
			);
		});

		const [step] = await readFailedSteps("secret-token", "owner/repo", 123);
		expect(step.log).toBe("Hello\nWorld\n");
	});

	it("keeps only the last 20,000 characters of a step's log", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const request = new Request(input, init);

			if (request.url === jobsUrl) {
				return Response.json({
					jobs: [{ id: 1, steps: [{ name: "test", number: 2, conclusion: "failure" }] }],
				});
			}

			if (request.url === logsUrl(1, 2)) {
				return Response.redirect("https://objects.example/1-2", 302);
			}

			return new Response(`${"x".repeat(19_999)}${"y".repeat(10_000)}`);
		});

		const [step] = await readFailedSteps("secret-token", "owner/repo", 123);
		expect(step.log).toHaveLength(20_000);
		expect(step.log).toBe(`${"x".repeat(10_000)}${"y".repeat(10_000)}`);
	});
});
