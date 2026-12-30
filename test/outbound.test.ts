import { exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

// vitest.config.ts sets the repository and the key of the app.
const repository = "https://github.com/test-owner/test-repo.git";
const discovery = "/info/refs?service=git-upload-pack";
const api = "https://api.github.com";
const sent: Array<Request> = [];
const minted: Array<unknown> = [];
let lookupStatus = 200;

beforeEach(() => {
	sent.length = 0;
	minted.length = 0;
	lookupStatus = 200;
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const request = new Request(input, init);

		if (request.url === `${api}/repos/test-owner/test-repo/installation`) {
			minted.push("lookup");
			return Response.json({ id: 42 }, { status: lookupStatus });
		}

		if (request.url === `${api}/app/installations/42/access_tokens`) {
			minted.push(await request.json());
			return Response.json({ token: "short-lived-token" }, { status: 201 });
		}

		sent.push(request);
		return new Response("ok");
	});
});

afterEach(() => {
	vi.restoreAllMocks();
});

function send(url: string, method = "GET"): Promise<Response> {
	return exports.Outbound.fetch(new Request(url, { method }));
}

describe("Outbound", () => {
	it.each([
		["GET", `${repository}${discovery}`],
		["POST", `${repository}/git-upload-pack`],
	])("adds a read-only token to %s %s", async (method, url) => {
		expect((await send(url, method)).status).toBe(200);
		expect(sent).toHaveLength(1);
		expect(sent[0].headers.get("authorization")).toBe(
			`Basic ${btoa("x-access-token:short-lived-token")}`,
		);
		expect(sent[0].redirect).toBe("manual");
		expect(minted).toEqual([
			"lookup",
			{ repositories: ["test-repo"], permissions: { contents: "read" } },
		]);
	});

	it.each([
		`https://github.com/octocat/Hello-World.git${discovery}`,
		`https://github.com/test-owner/test-repo-2.git${discovery}`,
	])("clones %s without the token", async (url) => {
		expect((await send(url)).status).toBe(200);
		expect(sent[0].headers.has("authorization")).toBe(false);
		expect(minted).toHaveLength(0);
	});

	it.each([
		["GET", `${repository}/info/refs?service=git-receive-pack`],
		["POST", `${repository}/git-receive-pack`],
		["POST", "https://github.com/octocat/Hello-World.git/git-receive-pack"],
		["GET", "https://github.com/test-owner/test-repo/settings"],
		["GET", `${repository}${discovery}&service=git-receive-pack`],
		["GET", "https://api.github.com/repos/test-owner/test-repo"],
		["GET", `https://github.com.example.com/test-owner/test-repo.git${discovery}`],
		["GET", `http://github.com/test-owner/test-repo.git${discovery}`],
	])("blocks %s %s", async (method, url) => {
		expect((await send(url, method)).status).toBe(403);
		expect(sent).toHaveLength(0);
		expect(minted).toHaveLength(0);
	});

	it("sends nothing to the repository when GitHub refuses the app", async () => {
		lookupStatus = 404;
		vi.spyOn(console, "error").mockImplementation(() => {});
		expect((await send(`${repository}${discovery}`)).status).toBe(502);
		expect(sent).toHaveLength(0);
	});
});
