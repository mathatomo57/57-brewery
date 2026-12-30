import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { ChangedFile } from "../src/sandbox/changes";
import { openPullRequest, quote } from "../src/factory/publish";

const checkout = { repository: "test-owner/test-repo", branch: "main", commit: "c".repeat(40) };
const readme: ChangedFile = { path: "README.md", deleted: true };
const manifest: ChangedFile = { path: "web/package.json", deleted: true };
const options = { title: "Title", body: "Body", branch: "agent/x", allowDependencyChanges: false };
const requests: Array<{ call: string; body: string }> = [];

beforeEach(() => {
	requests.length = 0;
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const request = new Request(input, init);
		const { pathname } = new URL(request.url);
		requests.push({ call: `${request.method} ${pathname}`, body: await request.text() });
		return Response.json({
			id: 1,
			token: "t",
			sha: "s",
			tree: { sha: "s" },
			html_url: "https://github.com/test-owner/test-repo/pull/7",
			number: 7,
		});
	});
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("openPullRequest", () => {
	it("asks for approval before it sends anything to GitHub", async () => {
		const files = [readme, manifest];
		expect(await openPullRequest(env, { checkout, files }, options)).toEqual({
			state: "needs-approval",
			paths: ["web/package.json"],
		});
		expect(requests).toHaveLength(0);
	});

	it("names the dependency files in an approved pull request", async () => {
		const result = await openPullRequest(
			env,
			{ checkout, files: [manifest] },
			{ ...options, allowDependencyChanges: true },
		);
		expect(result).toMatchObject({ state: "opened", number: 7, branch: "agent/x" });
		expect(requests.at(-1)?.call).toBe("POST /repos/test-owner/test-repo/pulls");
		expect(requests.at(-1)?.body).toContain("web/package.json");
	});

	it("opens a pull request without approval when no dependency changes", async () => {
		const result = await openPullRequest(env, { checkout, files: [readme] }, options);
		expect(result.state).toBe("opened");
	});

	it.each([
		["another repository", { ...checkout, repository: "test-owner/other" }, [readme], "refused"],
		["a tag", { ...checkout, branch: "HEAD" }, [readme], "refused"],
		["no changes", checkout, [], "no-changes"],
	])("does not open one for %s", async (_description, from, files, state) => {
		expect((await openPullRequest(env, { checkout: from, files }, options)).state).toBe(state);
		expect(requests).toHaveLength(0);
	});
});

describe("quote", () => {
	it("uses a fence that the text cannot close", () => {
		expect(quote("a\n````\n@someone")).toBe("`````text\na\n````\n@someone\n`````");
	});

	it("shortens long text", () => {
		expect(quote("a".repeat(10_000)).length).toBeLessThan(4100);
	});
});
