import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

// vitest.config.ts sets the repository and the key of the app.
const repository = "https://github.com/test-owner/test-repo.git";
const discovery = "/info/refs?service=git-upload-pack";
const api = "https://api.github.com";
const realFetch = globalThis.fetch;
const sent: Array<Request> = [];
const minted: Array<unknown> = [];
let lookupStatus = 200;

beforeEach(() => {
	sent.length = 0;
	minted.length = 0;
	lookupStatus = 200;
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const request = new Request(input, init);

		if (/^\/repos\/test-owner\/[^/]+\/installation$/.test(new URL(request.url).pathname)) {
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

// With no `repository`, github.com is unreachable. Most tests pass it
// explicitly, because that is the state AgentSandbox keeps while a clone is
// safe to make.
function send(
	url: string,
	method = "GET",
	headers?: HeadersInit,
	allowed?: string,
): Promise<Response> {
	const outbound =
		allowed === undefined ? exports.Outbound : exports.Outbound({ props: { repository: allowed } });
	return outbound.fetch(new Request(url, { method, headers }));
}

describe("Outbound", () => {
	it.each(["GET", "HEAD"])("downloads from npm with %s and without credentials", async (method) => {
		const headers = { authorization: "Bearer npm-token", cookie: "session=1" };
		const response = await send("https://registry.npmjs.org/is-number", method, headers);
		expect(response.status).toBe(200);
		expect(sent).toHaveLength(1);
		expect(sent[0].headers.has("authorization")).toBe(false);
		expect(sent[0].headers.has("cookie")).toBe(false);
		expect(sent[0].redirect).toBe("manual");
		expect(minted).toHaveLength(0);
	});

	it.each([
		["GET", `${repository}${discovery}`],
		["POST", `${repository}/git-upload-pack`],
	])("adds a read-only token to %s %s", async (method, url) => {
		expect((await send(url, method, undefined, "test-owner/test-repo")).status).toBe(200);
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
	])("blocks a clone of %s even when github.com is reachable", async (url) => {
		expect((await send(url, "GET", undefined, "test-owner/test-repo")).status).toBe(403);
		expect(sent).toHaveLength(0);
		expect(minted).toHaveLength(0);
	});

	it("blocks every clone when no repository is passed", async () => {
		expect((await send(`${repository}${discovery}`)).status).toBe(403);
		expect(sent).toHaveLength(0);
		expect(minted).toHaveLength(0);
	});

	it("blocks a clone of another repository of the factory", async () => {
		const url = `https://github.com/test-owner/second-repo.git${discovery}`;
		expect((await send(url, "GET", undefined, "test-owner/test-repo")).status).toBe(403);
		expect(sent).toHaveLength(0);
		expect((await send(url, "GET", undefined, "test-owner/second-repo")).status).toBe(200);
		expect(sent).toHaveLength(1);
	});

	it("blocks a clone of a repository that is not in GITHUB_REPOSITORIES", async () => {
		const url = `https://github.com/octocat/Hello-World.git${discovery}`;
		expect((await send(url, "GET", undefined, "octocat/Hello-World")).status).toBe(403);
		expect(sent).toHaveLength(0);
		expect(minted).toHaveLength(0);
	});

	it.each([
		["GET", `${repository}/info/refs?service=git-receive-pack`],
		["POST", `${repository}/git-receive-pack`],
		["POST", "https://github.com/octocat/Hello-World.git/git-receive-pack"],
		["GET", "https://github.com/test-owner/test-repo/settings"],
		["GET", `${repository}${discovery}&service=git-receive-pack`],
		["GET", "https://api.github.com/repos/test-owner/test-repo"],
		["PUT", "https://registry.npmjs.org/some-package"],
		["POST", "https://registry.npmjs.org/-/npm/v1/security/advisories/bulk"],
		["DELETE", "https://registry.npmjs.org/some-package"],
		["GET", "http://registry.npmjs.org/is-number"],
		["GET", "https://registry.npmjs.org.example.com/is-number"],
		["GET", "https://www.npmjs.com/package/is-number"],
		["GET", `https://github.com.example.com/test-owner/test-repo.git${discovery}`],
		["GET", `http://github.com/test-owner/test-repo.git${discovery}`],
	])("blocks %s %s", async (method, url) => {
		expect((await send(url, method, undefined, "test-owner/test-repo")).status).toBe(403);
		expect(sent).toHaveLength(0);
		expect(minted).toHaveLength(0);
	});

	it("sends nothing to the repository when GitHub refuses the app", async () => {
		lookupStatus = 404;
		vi.spyOn(console, "error").mockImplementation(() => {});
		expect((await send(`${repository}${discovery}`, "GET", undefined, "test-owner/test-repo")).status).toBe(502);
		expect(sent).toHaveLength(0);
	});
});

// octocat/Hello-World stands in for the configured repository, which does not
// exist on github.com.
describe("github.com access in the sandbox", { tags: ["container"] }, () => {
	it("stays blocked once a task starts, even after the sandbox restarts", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const request = new Request(input, init);
			const url = new URL(request.url);

			if (url.hostname === "gateway.ai.cloudflare.com") {
				return new Promise<Response>(() => {});
			}

			if (url.hostname === "api.github.com") {
				return url.pathname.endsWith("/installation")
					? Response.json({ id: 42 })
					: Response.json({ token: "short-lived-token" }, { status: 201 });
			}

			if (url.hostname === "github.com") {
				url.pathname = url.pathname.replace(
					"/test-owner/test-repo.git",
					"/octocat/Hello-World.git",
				);
				const headers = new Headers(request.headers);
				headers.delete("authorization");
				return realFetch(new Request(url, new Request(request, { headers })));
			}

			return realFetch(request);
		});

		const sandbox = exports.AgentSandbox.getByName("outbound-restart");
		const clone = await sandbox.cloneRepository("test-owner/test-repo", undefined);
		expect(clone.exitCode).toBe(0);

		// Matches sandbox.ts's trustEnv, so git trusts the certificate that
		// Outbound's interception presents for github.com.
		const caPath = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";
		const lsRemote = () =>
			runInDurableObject(sandbox, async (_instance, state) => {
				const process = await state.container?.exec(
					["git", "ls-remote", repository],
					{ env: { GIT_SSL_CAINFO: caPath }, stderr: "combined" },
				);
				const output = await process?.output();
				return { exitCode: output?.exitCode, text: new TextDecoder().decode(output?.stdout) };
			});

		// The repository is reachable until the task starts, so the failures below
		// come from the switch and not from the allowlist.
		expect((await lsRemote()).exitCode).toBe(0);
		expect(await sandbox.startTask("Do nothing")).toBe("started");

		const beforeRestart = await lsRemote();
		expect(beforeRestart.exitCode).not.toBe(0);
		expect(beforeRestart.text).toContain("403");

		await evictDurableObject(sandbox);
		// The container keeps running, so this calls setUpSandbox again.
		await sandbox.readDiff();

		const afterRestart = await lsRemote();
		expect(afterRestart.exitCode).not.toBe(0);
		expect(afterRestart.text).toContain("403");
	}, 60_000);
});
