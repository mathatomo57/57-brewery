import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { listPullRequestBranches, mergeIntoBranch } from "../src/github/branches";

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
