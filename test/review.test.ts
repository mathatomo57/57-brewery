import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
	buildReviewCheckPrompt,
	buildReviewFixPrompt,
	isEmptyReview,
	judgmentSchema,
	parseJudgment,
} from "../src/factory/review";
import { readReview } from "../src/github/reviews";

afterEach(() => {
	vi.restoreAllMocks();
});

const issue = { title: "タイトル", body: "本文" };
const review = {
	state: "CHANGES_REQUESTED",
	body: "全体の指摘",
	comments: [
		{ path: "src/a.ts", line: 3, diffHunk: "@@ -1 +1 @@\n+a", body: "最初の指摘" },
		{ path: "src/b.ts", line: undefined, diffHunk: "@@ -2 +2 @@\n+b", body: "次の```指摘" },
	],
};
const point = (source: number, verdict: "valid" | "invalid" | "unclear") => ({
	source,
	claim: `claim ${source}`,
	verdict,
	reason: `reason ${source}`,
});

const comment = (body: string, reply?: number) => ({
	path: "a.ts",
	line: null,
	original_line: 5,
	diff_hunk: "@@",
	body,
	...(reply === undefined ? null : { in_reply_to_id: reply }),
});

describe("readReview", () => {
	it("reads every page of comments and leaves out replies", async () => {
		const firstPage = Array.from({ length: 100 }, (_, index) => comment(`comment ${index}`));
		const paths: Array<string> = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = new URL(new Request(input, init).url);
			paths.push(url.pathname + url.search);

			if (!url.pathname.endsWith("/comments")) {
				return Response.json({ state: "CHANGES_REQUESTED", body: null });
			}

			return Response.json(
				url.searchParams.get("page") === "1" ? firstPage : [comment("last"), comment("reply", 1)],
			);
		});

		const result = await readReview("token", "owner/repo", 7, 42);
		expect(result.body).toBe("");
		expect(result.comments).toHaveLength(101);
		expect(result.comments.at(-1)).toEqual({
			path: "a.ts",
			line: 5,
			diffHunk: "@@",
			body: "last",
		});
		expect(paths).toEqual([
			"/repos/owner/repo/pulls/7/reviews/42",
			"/repos/owner/repo/pulls/7/reviews/42/comments?per_page=100&page=1",
			"/repos/owner/repo/pulls/7/reviews/42/comments?per_page=100&page=2",
		]);
	});
});

describe("the prompts", () => {
	it("give the whole review to the check, as quoted data", () => {
		const prompt = buildReviewCheckPrompt(issue, review);
		expect(prompt).toContain("```text\n全体の指摘\n```");
		expect(prompt).toContain("## Comment 1\n\n```text\nsrc/a.ts, line 3\n```");
		expect(prompt).toContain("```text\n最初の指摘\n```");
		// The fence is longer than any in the text, so that the text cannot end it.
		expect(prompt).toContain("````text\n次の```指摘\n````");
	});

	it("give only the confirmed points to the fix", () => {
		const prompt = buildReviewFixPrompt(issue, review, [point(2, "valid")]);
		expect(prompt).toContain("claim 2\nreason 2");
		expect(prompt).toContain("次の```指摘");
		expect(prompt).not.toContain("最初の指摘");
		expect(prompt).not.toContain("全体の指摘");
	});
});

describe("isEmptyReview", () => {
	it.each([
		["a request with text", { ...review, comments: [] }, false],
		["a comment on a line", { ...review, state: "COMMENTED", body: "" }, false],
		["only text without a request", { ...review, state: "COMMENTED", comments: [] }, true],
		["a request without text", { ...review, body: " ", comments: [] }, true],
	])("handles %s", (_description, value, expected) => {
		expect(isEmptyReview(value)).toBe(expected);
	});
});

describe("parseJudgment", () => {
	it("reports a comment without a verdict as unclear", () => {
		const output = JSON.stringify({ points: [point(2, "valid")] });
		expect(parseJudgment(output, 2)).toEqual([
			point(2, "valid"),
			expect.objectContaining({ source: 1, verdict: "unclear" }),
		]);
	});

	it.each([
		["no output", undefined],
		["text", "valid"],
		["an unknown verdict", JSON.stringify({ points: [{ ...point(1, "valid"), verdict: "maybe" }] })],
	])("refuses %s", (_description, output) => {
		expect(parseJudgment(output, 1)).toBeUndefined();
	});

	it("has a schema that allows only the known verdicts", () => {
		// Claude Code does not start with a draft that it does not know.
		expect(judgmentSchema).not.toContain("$schema");
		expect(JSON.parse(judgmentSchema)).toMatchObject({
			type: "object",
			properties: {
				points: {
					items: { properties: { verdict: { enum: ["valid", "invalid", "unclear"] } } },
				},
			},
		});
	});
});
