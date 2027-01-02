import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { comments, notifyComment } from "../src/factory/issue-job";
import type { IssueComment } from "../src/factory/issue-job";
import { buildMessage, notifyOwner } from "../src/slack/slack";

const repository = "test-owner/test-repo";
const issue = { repository, issue: 1, title: "検索を速くする" };
const notice = {
	text: "作業に失敗しました。",
	url: `https://github.com/${repository}/issues/1`,
	title: issue.title,
};

function answerWith(response: () => Response) {
	return vi.spyOn(globalThis, "fetch").mockImplementation(async () => response());
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("buildMessage", () => {
	it("mentions the owner and links to the place", () => {
		expect(buildMessage("U01", notice)).toBe(
			`<@U01> 作業に失敗しました。\n<${notice.url}|${repository} #1> 検索を速くする`,
		);
	});

	it("does not let a title mention anyone or add a link", () => {
		const message = buildMessage("U01", {
			...notice,
			title: "<!channel> <https://example.com|a> & b",
		});
		expect(message).toContain("&lt;!channel&gt; &lt;https://example.com|a&gt; &amp; b");
	});
});

describe("notifyOwner", () => {
	it("posts to the channel with the token", async () => {
		const fetch = answerWith(() => Response.json({ ok: true }));
		await notifyOwner(env, notice);
		expect(fetch).toHaveBeenCalledOnce();
		const request = new Request(...fetch.mock.calls[0]);
		expect(request.url).toBe("https://slack.com/api/chat.postMessage");
		expect(request.headers.get("authorization")).toBe("Bearer test-slack-token");
		expect(await request.json()).toEqual({
			channel: "C01",
			text: buildMessage("U01", notice),
			unfurl_links: false,
			unfurl_media: false,
		});
	});

	it.each(["SLACK_BOT_TOKEN", "SLACK_CHANNEL_ID", "SLACK_OWNER_ID"])(
		"sends nothing without %s",
		async (name) => {
			const fetch = answerWith(() => Response.json({ ok: true }));
			await notifyOwner({ ...env, [name]: "" }, notice);
			expect(fetch).not.toHaveBeenCalled();
		},
	);

	it.each([
		["refuses", () => Response.json({ ok: false, error: "not_in_channel" })],
		["limits the rate", () => new Response("", { status: 429 })],
		[
			"does not answer",
			() => {
				throw new Error("The connection was lost");
			},
		],
	])("logs it and continues when Slack %s", async (_description, response) => {
		const log = vi.spyOn(console, "error").mockReturnValue();
		const fetch = answerWith(response);
		await expect(notifyOwner(env, notice)).resolves.toBeUndefined();
		expect(fetch).toHaveBeenCalledOnce();
		expect(log).toHaveBeenCalledOnce();
		expect(JSON.stringify(log.mock.calls)).not.toContain("test-slack-token");
	});
});

async function postedText(comment: IssueComment): Promise<string | undefined> {
	const fetch = answerWith(() => Response.json({ ok: true }));
	await notifyComment(env, issue, comment);
	return fetch.mock.calls.length === 0 ? undefined : new Request(...fetch.mock.calls[0]).text();
}

describe("notifyComment", () => {
	it("links to the new pull request", async () => {
		const url = `https://github.com/${repository}/pull/7`;
		expect(await postedText(comments.opened(url))).toContain(`<${url}|${repository} #7>`);
	});

	it("links to the pull request that has the comment", async () => {
		const text = await postedText({ ...comments.reviewLimit(), pull: 7 });
		expect(text).toContain(`https://github.com/${repository}/pull/7|`);
	});

	it("leaves out the output of Claude Code and the reason of a failure", async () => {
		expect(
			await postedText(
				comments.needsApproval({ kind: "create", issue: 1 }, ["package.json"], "secret"),
			),
		).not.toContain("secret");
		expect(await postedText(comments.failed("create", "secret"))).not.toContain("secret");
	});

	it("does not report work that needs nothing from the owner", async () => {
		expect(await postedText(comments.started)).toBeUndefined();
		expect(await postedText(comments.fixCommitted("Done"))).toBeUndefined();
		expect(await postedText(comments.nothingToDo("Done"))).toBeUndefined();
	});
});

describe("a notice about work that began in Slack", () => {
	it("goes to the thread where it began", async () => {
		const fetch = answerWith(() => Response.json({ ok: true }));
		await notifyComment(env, { ...issue, slackThread: "1.1" }, comments.opened(notice.url));
		expect(await new Request(...fetch.mock.calls[0]).json()).toMatchObject({
			channel: "C01",
			thread_ts: "1.1",
		});
	});
});

describe("the button for the approval", () => {
	const place = { repository, issue: 1, title: issue.title };
	const buttonIn = async (report: IssueComment, deadline?: number) => {
		const fetch = answerWith(() => Response.json({ ok: true }));
		await notifyComment(env, place, report, deadline);
		return JSON.stringify(await new Request(...fetch.mock.calls[0]).json());
	};
	const needsApproval = comments.needsApproval({ kind: "create", issue: 1 }, ["package.json"]);

	it("is on the notice, and names the changes that wait", async () => {
		const sent = await buttonIn(needsApproval, 123);
		expect(sent).toContain("approve-dependencies");
		expect(sent).toContain(JSON.stringify(JSON.stringify({ repository, issue: 1, deadline: 123 })));
	});

	it("is missing without a deadline, and on other notices", async () => {
		expect(await buttonIn(needsApproval)).not.toContain("blocks");
		vi.restoreAllMocks();
		expect(await buttonIn(comments.failed("create", "x"), 123)).not.toContain("blocks");
	});
});
