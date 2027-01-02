import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { taskDeadlineKey } from "../src/factory/agent-sandbox";

// These tests clone a small public repository into a real container.
const realFetch = globalThis.fetch;

afterEach(() => {
	vi.restoreAllMocks();
});

// AI Gateway never answers, so Claude Code hangs. octocat/Hello-World stands
// in for the configured repository, which does not exist on github.com.
async function startHangingTask(name: string) {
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
			url.pathname = url.pathname.replace("/test-owner/test-repo.git", "/octocat/Hello-World.git");
			const headers = new Headers(request.headers);
			headers.delete("authorization");
			return realFetch(new Request(url, new Request(request, { headers })));
		}

		return realFetch(request);
	});
	const sandbox = exports.AgentSandbox.getByName(name);
	const clone = await sandbox.cloneRepository("test-owner/test-repo", undefined);
	expect(clone.exitCode).toBe(0);
	expect(await sandbox.startTask("Do nothing")).toBe("started");
	expect(await sandbox.readTask()).toEqual({ state: "running" });
	return sandbox;
}

async function run(
	sandbox: Awaited<ReturnType<typeof startHangingTask>>,
	script: string,
): Promise<string> {
	return runInDurableObject(sandbox, async (_instance, state) => {
		const process = await state.container?.exec(["/bin/sh", "-c", script]);
		const output = await process?.output();
		return new TextDecoder().decode(output?.stdout).trim();
	});
}

function passDeadline(sandbox: Awaited<ReturnType<typeof startHangingTask>>): Promise<void> {
	return runInDurableObject(sandbox, (_instance, state) => {
		state.storage.kv.put(taskDeadlineKey, Date.now() - 1);
	});
}

const stopped = {
	state: "failed",
	error: "The task was stopped after 30 minutes",
	deniedOperations: [],
};
// Claude Code hangs, and "detached" is a command in a session of its own. State Z
// is a process that has ended but is still listed.
const countClaude = "cat /proc/[0-9]*/stat 2>/dev/null | grep -c '(claude[^)]*) [^ZX]' || true";
const countDetached = "cat /proc/[0-9]*/stat 2>/dev/null | grep -c '(detached) [^ZX]' || true";

describe("task time limit", { tags: ["container"] }, () => {
	it("lets a task run until the deadline, then stops it and keeps the changes", async () => {
		const sandbox = await startHangingTask("limit-stop");
		await vi.waitFor(async () => expect(await run(sandbox, countClaude)).not.toBe("0"), 10_000);
		await run(
			sandbox,
			"echo partial >/workspace/repo/partial.txt; cp /bin/sleep /tmp/detached; setsid /tmp/detached 987 >/dev/null 2>&1 &",
		);
		expect(await run(sandbox, countDetached)).toBe("1");

		await runDurableObjectAlarm(sandbox);
		expect(await sandbox.readTask()).toEqual({ state: "running" });

		await passDeadline(sandbox);
		await runDurableObjectAlarm(sandbox);
		expect(await sandbox.readTask()).toEqual(stopped);
		expect(await run(sandbox, countClaude)).toBe("0");
		expect(await run(sandbox, countDetached)).toBe("0");
		expect((await sandbox.readDiff()).stdout).toContain("partial.txt");

		// The alarm does not repeat, and the sandbox accepts another task.
		expect(await runDurableObjectAlarm(sandbox)).toBe(false);
		expect(await sandbox.startTask("Do nothing")).toBe("started");
		expect(await sandbox.readTask()).toEqual({ state: "running" });
	}, 60_000);

	it("stops the container when the sandbox has no working shell", async () => {
		const sandbox = await startHangingTask("limit-destroy");
		await run(sandbox, "sleep 1; rm /bin/sh");
		await passDeadline(sandbox);
		await runDurableObjectAlarm(sandbox);
		expect(await sandbox.readTask()).toEqual(stopped);
		expect(await runInDurableObject(sandbox, (_instance, state) => state.container?.running)).toBe(
			false,
		);
	}, 60_000);
});
