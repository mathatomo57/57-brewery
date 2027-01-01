import { z } from "zod";
import { callGitHub } from "./github-api";

const pageSize = 100;

const Review = z.object({ state: z.string(), body: z.string().nullable() });
const ReviewComment = z.object({
	path: z.string(),
	// The documentation lists both, but real responses leave them out. The diff
	// ends at the commented line, so they are not required.
	line: z.number().nullish(),
	original_line: z.number().nullish(),
	diff_hunk: z.string(),
	body: z.string(),
	in_reply_to_id: z.number().nullish(),
});

export type ReviewText = {
	state: string;
	body: string;
	comments: Array<{ path: string; line: number | undefined; diffHunk: string; body: string }>;
};

// Reads a review and its comments on lines. GitHub also makes a review for a
// reply to a comment, so replies are left out.
export async function readReview(
	token: string,
	repository: string,
	pull: number,
	id: number,
): Promise<ReviewText> {
	const path = `/repos/${repository}/pulls/${pull}/reviews/${id}`;
	const review = await callGitHub(token, "GET", path, Review);
	const comments: Array<z.infer<typeof ReviewComment>> = [];

	for (let page = 1; ; page += 1) {
		const current = await callGitHub(
			token,
			"GET",
			`${path}/comments?per_page=${pageSize}&page=${page}`,
			z.array(ReviewComment),
		);
		comments.push(...current);

		if (current.length < pageSize) {
			break;
		}
	}

	return {
		state: review.state,
		body: review.body ?? "",
		comments: comments
			.values()
			.filter(({ in_reply_to_id }) => in_reply_to_id === undefined || in_reply_to_id === null)
			.map(({ path: file, line, original_line, diff_hunk, body }) => ({
				path: file,
				line: line ?? original_line ?? undefined,
				diffHunk: diff_hunk,
				body,
			}))
			.toArray(),
	};
}
