import { describe, expect, it } from "vite-plus/test";
import { buildFixPrompt, buildPrompt } from "../src/factory/issue-job";
import type { IssueRequest } from "../src/factory/issue-job";
import { keepKnowledge, knowledgeInstructions } from "../src/factory/knowledge";
import { buildMergePrompt } from "../src/factory/merge";
import { buildReviewFixPrompt } from "../src/factory/review";

const issue: IssueRequest = {
	repository: "test-owner/test-repo",
	issue: 1,
	title: "Title",
	body: "Body",
	delivery: "delivery",
};

describe("knowledge", () => {
	it("is read and updated only by the work on an issue", () => {
		expect(buildPrompt(issue)).toContain(knowledgeInstructions);
		expect(buildPrompt(issue)).not.toContain(keepKnowledge);
	});

	// These prompts contain logs, reviews, or commit messages from others.
	it.each([
		["a fix", buildFixPrompt(issue, [], 100_000)],
		["a review", buildReviewFixPrompt(issue, { state: "changes_requested", body: "", comments: [] }, [])],
		["a merge", buildMergePrompt(issue, "a.ts", "message")],
	])("is not extended by %s", (_description, prompt) => {
		expect(prompt).toContain(keepKnowledge);
		expect(prompt).not.toContain(knowledgeInstructions);
	});
});
