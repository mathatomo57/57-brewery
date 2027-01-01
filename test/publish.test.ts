import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { ChangedFile } from "../src/sandbox/changes";
import { addFixCommit, openPullRequest, quote } from "../src/factory/publish";

const checkout = { repository: "test-owner/test-repo", branch: "main", commit: "c".repeat(40) };
const readme: ChangedFile = { path: "README.md", deleted: true };
const manifest: ChangedFile = { path: "web/package.json", deleted: true };
const options = { title: "Title", body: "Body", branch: "agent/x", allowDependencyChanges: false };
const requests: Array<{ call: string; body: string }> = [];
let labelStatus = 200;

beforeEach(() => {
	requests.length = 0;
	labelStatus = 200;
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const request = new Request(input, init);
		const { pathname } = new URL(request.url);
		requests.push({ call: `${request.method} ${pathname}`, body: await request.text() });

		if (pathname.endsWith("/labels")) {
			return Response.json({}, { status: labelStatus });
		}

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
		const pullRequest = requests.find(({ call }) => call.endsWith("/pulls"));
		expect(pullRequest?.body).toContain("web/package.json");
	});

	it("names the changed documents in docs/, and nothing else", async () => {
		const files = ["docs/approval.md", "docs/image.png", "src/docs/a.md"].map((path) => ({ ...readme, path }));
		await openPullRequest(env, { checkout, files }, options);
		const body = requests.find(({ call }) => call.endsWith("/pulls"))?.body;
		expect(body).toContain("マージの前に内容を確認してください");
		expect(body).toContain("docs/approval.md");
		expect(body).not.toContain("docs/image.png");
		expect(body).not.toContain("src/docs/a.md");
	});

	it("says nothing about documents when none changes", async () => {
		await openPullRequest(env, { checkout, files: [{ ...readme, path: "src/a.ts" }] }, options);
		const body = requests.find(({ call }) => call.endsWith("/pulls"))?.body;
		expect(body).not.toContain("の文書を変更しています");
	});

	it("opens a pull request without approval when no dependency changes", async () => {
		const result = await openPullRequest(env, { checkout, files: [readme] }, options);
		expect(result.state).toBe("opened");
	});

	it.each([200, 422])("labels the pull request, and keeps it when GitHub answers %i", async (status) => {
		labelStatus = status;
		const result = await openPullRequest(env, { checkout, files: [readme] }, options);
		expect(result).toMatchObject({ state: "opened", number: 7 });
		expect(requests.at(-1)).toEqual({
			call: "POST /repos/test-owner/test-repo/issues/7/labels",
			body: JSON.stringify({ labels: ["57-brewer"] }),
		});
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

const file = (text: string): ChangedFile => ({
	path: "a.ts",
	deleted: false,
	mode: "100644",
	content: new TextEncoder().encode(text),
});
const bodyOf = (call: string) => requests.find((request) => request.call.endsWith(call))?.body;

describe("addFixCommit for a merge", () => {
	const head = "a".repeat(40);
	const merge = { ...checkout, branch: "agent/x", mergeInto: head };
	const message = { message: "Merge main for #1", allowDependencyChanges: false };

	it("commits on the tree of main, with the branch as the first parent", async () => {
		const result = await addFixCommit(env, { checkout: merge, files: [file("both")] }, message);
		expect(result).toEqual({ state: "committed", commit: "s" });
		expect(requests.some(({ call }) => call.endsWith(`/git/commits/${checkout.commit}`))).toBe(
			true,
		);
		expect(JSON.parse(bodyOf("POST /repos/test-owner/test-repo/git/commits") ?? "")).toMatchObject({
			parents: [head, checkout.commit],
		});
		expect(JSON.parse(bodyOf("/git/refs/heads/agent/x") ?? "")).toEqual({ sha: "s", force: false });
	});

	it("refuses files that still have conflict markers", async () => {
		const text = "<<<<<<< HEAD\na\n=======\nb\n>>>>>>> main\n";
		const result = await addFixCommit(env, { checkout: merge, files: [file(text)] }, message);
		expect(result).toMatchObject({ state: "refused", reason: expect.stringContaining("conflict") });
		expect(requests).toHaveLength(0);
	});

	it("asks for approval when the pull request changes dependencies", async () => {
		const result = await addFixCommit(env, { checkout: merge, files: [manifest] }, message);
		expect(result).toEqual({ state: "needs-approval", paths: ["web/package.json"] });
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
