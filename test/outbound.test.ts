import { exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

// vitest.config.ts sets the repository and the tokens.
const repository = "https://github.com/test-owner/test-repo.git";
const discovery = "/info/refs?service=git-upload-pack";
const sent: Array<Request> = [];

beforeEach(() => {
	sent.length = 0;
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		sent.push(new Request(input, init));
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
	])("adds the GitHub token to %s %s", async (method, url) => {
		expect((await send(url, method)).status).toBe(200);
		expect(sent).toHaveLength(1);
		expect(sent[0].headers.get("authorization")).toBe(
			`Basic ${btoa("x-access-token:test-github-token")}`,
		);
		expect(sent[0].redirect).toBe("manual");
	});

	it.each([
		`https://github.com/octocat/Hello-World.git${discovery}`,
		`https://github.com/test-owner/test-repo-2.git${discovery}`,
	])("clones %s without the token", async (url) => {
		expect((await send(url)).status).toBe(200);
		expect(sent[0].headers.has("authorization")).toBe(false);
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
	});
});
