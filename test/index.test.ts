import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vite-plus/test";

// These tests cover only the requests that the Worker rejects itself.
// Requests that reach the sandbox need a running container.
function sendWithoutToken(path: string, init?: RequestInit): Promise<Response> {
	return exports.default.fetch(new Request(`https://example.com${path}`, init));
}

// vitest.config.ts sets the API token.
function send(path: string, init?: RequestInit): Promise<Response> {
	const headers = new Headers(init?.headers);
	headers.set("authorization", "Bearer test-api-token");
	return sendWithoutToken(path, { ...init, headers });
}

describe("authentication", () => {
	it.each([
		["GET", "/"],
		["POST", "/sandboxes/agent-1/repository"],
		["POST", "/sandboxes/agent-1/task"],
		["GET", "/sandboxes/agent-1/task"],
		["GET", "/sandboxes/agent-1/diff"],
		["POST", "/sandboxes/agent-1/pr"],
	])("responds with 401 to %s %s without a token", async (method, path) => {
		const response = await sendWithoutToken(path, { method });
		expect(response.status).toBe(401);
		expect(response.headers.get("www-authenticate")).toBe("Bearer");
	});

	it.each([
		["a wrong token", "Bearer wrong-api-token"],
		["the start of the token", "Bearer test-api"],
		["a token with extra characters", "Bearer test-api-token-2"],
		["an empty token", "Bearer "],
		["a token without a scheme", "test-api-token"],
		["another scheme", "Basic test-api-token"],
	])("rejects %s", async (_description, authorization) => {
		const response = await sendWithoutToken("/sandboxes/agent-1/task", {
			headers: { authorization },
		});
		expect(response.status).toBe(401);
	});

	it("accepts the correct token", async () => {
		// 404 comes from the router, so the request passed authentication.
		const response = await send("/");
		expect(response.status).toBe(404);
	});
});

describe("routing", () => {
	it.each(["/", "/sandboxes/agent-1", "/sandboxes/agent-1/unknown"])(
		"responds with 404 to %s",
		async (path) => {
			const response = await send(path);
			expect(response.status).toBe(404);
		},
	);

	it.each([
		["DELETE", "/sandboxes/agent-1/task"],
		["GET", "/sandboxes/agent-1/repository"],
		["POST", "/sandboxes/agent-1/diff"],
	])("responds with 405 to %s %s", async (method, path) => {
		const response = await send(path, { method });
		expect(response.status).toBe(405);
	});
});

describe("sandbox name", () => {
	it.each(["Agent-1", "-agent", "agent-", "agent_1", "a".repeat(64)])(
		"rejects %s",
		async (name) => {
			const response = await send(`/sandboxes/${name}/task`);
			expect(response.status).toBe(400);
			expect(await response.text()).toContain("The sandbox name must be");
		},
	);
});

describe("POST /sandboxes/:name/repository", () => {
	it.each([
		["a body that is not JSON", "not json"],
		["a missing URL", "{}"],
		["a host other than github.com", '{"url": "https://example.com/owner/repo"}'],
		["a URL without HTTPS", '{"url": "http://github.com/owner/repo"}'],
		["an empty ref", '{"url": "https://github.com/owner/repo", "ref": ""}'],
	])("rejects %s", async (_description, body) => {
		const response = await send("/sandboxes/agent-1/repository", { method: "POST", body });
		expect(response.status).toBe(400);
		expect(await response.text()).toContain("https://github.com/OWNER/REPOSITORY");
	});
});

describe("POST /sandboxes/:name/task", () => {
	it("rejects a blank prompt", async () => {
		const response = await send("/sandboxes/agent-1/task", { method: "POST", body: " \n" });
		expect(response.status).toBe(400);
	});

	it("rejects a prompt of 128 KiB, counted in bytes", async () => {
		// "あ" is 3 bytes in UTF-8, so this is under the limit in characters only.
		const body = "あ".repeat(Math.ceil((128 * 1024) / 3));
		const response = await send("/sandboxes/agent-1/task", { method: "POST", body });
		expect(response.status).toBe(413);
	});
});

describe("POST /sandboxes/:name/pr", () => {
	it.each(["not json", "{}", '{"title": " "}'])("rejects %s", async (body) => {
		const response = await send("/sandboxes/agent-1/pr", { method: "POST", body });
		expect(response.status).toBe(400);
	});

	it("responds with 409 before a clone", { tags: ["container"] }, async () => {
		const response = await send("/sandboxes/agent-1/pr", {
			method: "POST",
			body: '{"title": "Title"}',
		});
		expect(response.status).toBe(409);
	});
});
