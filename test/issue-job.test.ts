import { describe, expect, it } from "vite-plus/test";
import { buildFixPrompt, comments } from "../src/factory/issue-job";

const request = {
	repository: "test-owner/test-repo",
	issue: 1,
	title: "タイトル",
	body: "本文",
	delivery: "1",
};

describe("buildFixPrompt", () => {
	it("keeps the end of a long log, where the error is", () => {
		const log = `${"x".repeat(19_000)}\nError: the reason`;
		const prompt = buildFixPrompt(request, [{ name: "Run tests", log }], 128 * 1024);
		expect(prompt).toContain("## Run tests");
		expect(prompt).toContain("Error: the reason");
	});

	it("removes the start of the logs to stay within the limit", () => {
		const steps = ["lint", "tests"].map((name) => ({
			name,
			log: `start of ${name}\n${"あ".repeat(10_000)}\nend of ${name}`,
		}));
		const prompt = buildFixPrompt(request, steps, 20_000);
		expect(new TextEncoder().encode(prompt).byteLength).toBeLessThanOrEqual(20_000);
		expect(prompt).toContain("end of lint");
		expect(prompt).toContain("end of tests");
		expect(prompt).not.toContain("start of lint");
	});
});

describe("comments.needsApproval", () => {
	const job = { kind: "create" as const, issue: 1 };
	const paths = ["package.json"];

	it("stays the same as before when the summary is empty", () => {
		expect(comments.needsApproval(job, paths)).toEqual(comments.needsApproval(job, paths, ""));
		expect(comments.needsApproval(job, paths).text).not.toContain("Done");
	});

	it("adds the summary, quoted, when it is not empty", () => {
		const { text } = comments.needsApproval(job, paths, "Done");
		expect(text).toContain("Done");
		expect(text).toContain("```text\nDone\n```");
	});
});
