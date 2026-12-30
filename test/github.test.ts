import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { addCommit, createPullRequest, parseRepository } from "../src/github/github";

afterEach(() => {
	vi.restoreAllMocks();
});

const options = {
	token: "secret-token",
	repository: "owner/repo",
	baseBranch: "main",
	baseCommit: "base-commit",
	branch: "agent/test",
	title: "Title",
	body: "Body",
	files: [
		{
			path: "image.bin",
			deleted: false as const,
			mode: "100755" as const,
			content: new Uint8Array([0, 255, 128]),
		},
		{ path: "old.txt", deleted: true as const },
	],
};

describe("createPullRequest", () => {
	it("commits the files on a new branch and opens a pull request", async () => {
		const requests: Array<{ call: string; body: unknown }> = [];
		const replies = new Map<string, object>(
			Object.entries({
				"GET /git/commits/base-commit": { tree: { sha: "base-tree" } },
				"POST /git/blobs": { sha: "new-blob" },
				"POST /git/trees": { sha: "new-tree" },
				"POST /git/commits": { sha: "new-commit" },
				"POST /git/refs": {},
				"POST /pulls": { html_url: "https://github.com/owner/repo/pull/1", number: 1 },
			}),
		);
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const request = new Request(input, init);
			const path = request.url.replace("https://api.github.com/repos/owner/repo", "");
			const call = `${request.method} ${path}`;
			expect(request.headers.get("authorization")).toBe("Bearer secret-token");
			expect(request.headers.get("user-agent")).toBeTruthy();
			requests.push({ call, body: request.method === "POST" ? await request.json() : undefined });
			return Response.json(replies.get(call));
		});

		expect(await createPullRequest(options)).toEqual({
			url: "https://github.com/owner/repo/pull/1",
			number: 1,
			branch: "agent/test",
			commit: "new-commit",
		});
		expect(requests).toEqual([
			{ call: "GET /git/commits/base-commit", body: undefined },
			{ call: "POST /git/blobs", body: { content: "AP+A", encoding: "base64" } },
			{
				call: "POST /git/trees",
				body: {
					base_tree: "base-tree",
					tree: [
						{ path: "image.bin", mode: "100755", type: "blob", sha: "new-blob" },
						{ path: "old.txt", mode: "100644", type: "blob", sha: null },
					],
				},
			},
			{
				call: "POST /git/commits",
				body: { message: "Title", tree: "new-tree", parents: ["base-commit"] },
			},
			{ call: "POST /git/refs", body: { ref: "refs/heads/agent/test", sha: "new-commit" } },
			{
				call: "POST /pulls",
				body: { title: "Title", body: "Body", head: "agent/test", base: "main" },
			},
		]);
	});

	it("reports the message from GitHub without the token", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			Response.json({ message: "Resource not accessible" }, { status: 403 }),
		);
		const error = await createPullRequest(options).catch((error_: unknown) => error_);
		expect(String(error)).toContain("403");
		expect(String(error)).toContain("Resource not accessible");
		expect(String(error)).not.toContain("secret-token");
	});
});

describe("addCommit", () => {
	it("commits the files on the parent commit and updates the branch without forcing", async () => {
		const requests: Array<{ call: string; body: unknown }> = [];
		const replies = new Map<string, object>(
			Object.entries({
				"GET /git/commits/base-commit": { tree: { sha: "base-tree" } },
				"POST /git/blobs": { sha: "new-blob" },
				"POST /git/trees": { sha: "new-tree" },
				"POST /git/commits": { sha: "new-commit" },
				"PATCH /git/refs/heads/agent/test": {},
			}),
		);
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const request = new Request(input, init);
			const path = request.url.replace("https://api.github.com/repos/owner/repo", "");
			const call = `${request.method} ${path}`;
			requests.push({
				call,
				body: request.method === "GET" ? undefined : await request.json(),
			});
			return Response.json(replies.get(call));
		});

		const { token, repository, baseCommit, branch, title, files } = options;
		expect(await addCommit({ token, repository, baseCommit, branch, title, files })).toBe(
			"new-commit",
		);
		expect(requests).toEqual([
			{ call: "GET /git/commits/base-commit", body: undefined },
			{ call: "POST /git/blobs", body: { content: "AP+A", encoding: "base64" } },
			{
				call: "POST /git/trees",
				body: {
					base_tree: "base-tree",
					tree: [
						{ path: "image.bin", mode: "100755", type: "blob", sha: "new-blob" },
						{ path: "old.txt", mode: "100644", type: "blob", sha: null },
					],
				},
			},
			{
				call: "POST /git/commits",
				body: { message: "Title", tree: "new-tree", parents: ["base-commit"] },
			},
			{
				call: "PATCH /git/refs/heads/agent/test",
				body: { sha: "new-commit", force: false },
			},
		]);
	});
});

describe("parseRepository", () => {
	it.each([
		["https://github.com/owner/repo", "owner/repo"],
		["https://github.com/owner/my.repo.git", "owner/my.repo"],
		["https://github.com/owner/repo/", "owner/repo"],
		["https://github.com/owner", undefined],
		["https://github.com/owner/repo/tree/main", undefined],
	])("reads %s", (url, expected) => {
		expect(parseRepository(url)).toBe(expected);
	});
});
