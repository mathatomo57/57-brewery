import { describe, expect, it } from "vite-plus/test";
import { agentCommand } from "../src/sandbox/sandbox";

describe("agentCommand", () => {
	it("asks for an answer that follows a schema only when there is one", () => {
		expect(agentCommand("Check", "claude-sonnet-5")).not.toContain("--json-schema");
		const command = agentCommand("Check", "claude-sonnet-5", "{}");
		expect(command[command.indexOf("--json-schema") + 1]).toBe("{}");
		expect(command.slice(-2)).toEqual(["--", "Check"]);
	});

	it("starts claude in auto mode instead of bypassing permissions", () => {
		const command = agentCommand("Resolve the issue", "claude-sonnet-5");

		expect(command).toContain("--permission-mode");
		expect(command[command.indexOf("--permission-mode") + 1]).toBe("auto");
		expect(command).toContain("--permission-prompts");
		expect(command[command.indexOf("--permission-prompts") + 1]).toBe("none");
		expect(command).not.toContain("--dangerously-skip-permissions");
	});

	it("still passes the model and the prompt", () => {
		const command = agentCommand("Resolve the issue", "claude-sonnet-5");

		expect(command[command.indexOf("--model") + 1]).toBe("claude-sonnet-5");
		expect(command.at(-1)).toBe("Resolve the issue");
	});
});
