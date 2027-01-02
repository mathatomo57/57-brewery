import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
	createBranch,
	findOpenPullRequest,
	listPullRequestBranches,
	mergeIntoBranch,
	openBranchPullRequest,
	readPullRequest,
} from "../src/github/branches";

afterEach(() => {
	vi.restoreAllMocks();
});

const reply = (response: () => Response) =>
	vi.spyOn(globalThis, "fetch").mockImplementation(async () => response());

const merge = () =>
	mergeIntoBranch("t", "owner/repo", { branch: "agent/x", commit: "m", message: "Merge" });

describe("mergeIntoBranch", () => {
	it.each<[number, () => Response, object]>([
		[
			201,
			() => Response.json({ sha: "b", parents: [{ sha: "a" }, { sha: "m" }] }, { status: 201 }),
			{ state: "merged", commit: "b", parents: ["a", "m"] },
		],
		[204, () => new Response(null, { status: 204 }), { state: "up-to-date" }],
		[
			409,
			() => Response.json({ message: "Merge conflict" }, { status: 409 }),
			{ state: "conflict" },
		],
	])("understands %i", async (_status, response, expected) => {
		const fetch = reply(response);
		expect(await merge()).toEqual(expected);
		const request = new Request(...(fetch.mock.calls[0] ?? [""]));
		expect(request.url).toBe("https://api.github.com/repos/owner/repo/merges");
		expect(await request.json()).toEqual({ base: "agent/x", head: "m", commit_message: "Merge" });
	});

	it("reports other errors", async () => {
		reply(() => Response.json({ message: "Forbidden" }, { status: 403 }));
		await expect(merge()).rejects.toThrow("Forbidden");
	});
});

describe("readPullRequest", () => {
	it("reads the title, author, and branches", async () => {
		reply(() =>
			Response.json({
				state: "open",
				title: "Bump axios from 1.2.3 to 1.3.0",
				user: { login: "dependabot[bot]" },
				base: { ref: "main" },
				head: { ref: "dependabot/bun/axios-1.3.0", sha: "h" },
			}),
		);
		expect(await readPullRequest("t", "owner/repo", 7)).toEqual({
			state: "open",
			title: "Bump axios from 1.2.3 to 1.3.0",
			author: "dependabot[bot]",
			base: "main",
			head: { ref: "dependabot/bun/axios-1.3.0", sha: "h" },
		});
	});
});

describe("findOpenPullRequest", () => {
	it("returns the pull request, if there is one", async () => {
		const fetch = reply(() => Response.json([{ number: 9, html_url: "https://example.com/9" }]));
		expect(await findOpenPullRequest("t", "owner/repo", { head: "release", base: "main" })).toEqual(
			{ number: 9, url: "https://example.com/9" },
		);
		const request = new Request(...(fetch.mock.calls[0] ?? [""]));
		expect(request.url).toBe(
			"https://api.github.com/repos/owner/repo/pulls?state=open&base=main&head=owner:release",
		);
	});

	it("returns undefined without one", async () => {
		reply(() => Response.json([]));
		expect(
			await findOpenPullRequest("t", "owner/repo", { head: "release", base: "main" }),
		).toBeUndefined();
	});
});

describe("createBranch", () => {
	it("creates a ref at the given commit", async () => {
		const fetch = reply(() => Response.json({}, { status: 201 }));
		await createBranch("t", "owner/repo", "release", "m");
		const request = new Request(...(fetch.mock.calls[0] ?? [""]));
		expect(request.url).toBe("https://api.github.com/repos/owner/repo/git/refs");
		expect(await request.json()).toEqual({ ref: "refs/heads/release", sha: "m" });
	});
});

describe("openBranchPullRequest", () => {
	it("opens a pull request between existing branches", async () => {
		const fetch = reply(() =>
			Response.json({ number: 9, html_url: "https://example.com/9" }, { status: 201 }),
		);
		const options = { head: "release", base: "main", title: "Release", body: "body" };
		expect(await openBranchPullRequest("t", "owner/repo", options)).toEqual({
			number: 9,
			url: "https://example.com/9",
		});
		const request = new Request(...(fetch.mock.calls[0] ?? [""]));
		expect(request.url).toBe("https://api.github.com/repos/owner/repo/pulls");
		expect(await request.json()).toEqual(options);
	});
});

describe("listPullRequestBranches", () => {
	it("reads every page and leaves out forks", async () => {
		const own = { head: { ref: "own", repo: { full_name: "Owner/Repo" } } };
		const pages = [
			Array.from({ length: 100 }, () => own),
			[
				{ head: { ref: "last", repo: { full_name: "owner/repo" } } },
				{ head: { ref: "fork", repo: { full_name: "other/repo" } } },
				{ head: { ref: "deleted-fork", repo: null } },
			],
		];
		const fetch = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async () => Response.json(pages.shift()));
		const branches = await listPullRequestBranches("t", "owner/repo", "main");
		expect(branches).toHaveLength(101);
		expect(branches.at(-1)).toBe("last");
		expect(fetch).toHaveBeenCalledTimes(2);
	});
});
