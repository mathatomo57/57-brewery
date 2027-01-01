import { z } from "zod";

const requestTimeout = 10_000;

// Slack answers with the status 200 also when it did not post the message.
const PostResponse = z.object({ ok: z.boolean(), error: z.string().optional() });
const RepliesResponse = z.object({
	ok: z.boolean(),
	error: z.string().optional(),
	messages: z.array(z.object({ text: z.string().optional() })).optional(),
});

// The limit of Slack for `markdown_text`
const maxReplyLength = 12_000;

// A link to an issue or a pull request on GitHub, and what the owner should know
// about it. `text` is always written in this repository, never by Claude Code.
export type SlackNotice = { text: string; url: string; title: string };

// Without this, a title could contain a mention or a link.
function escapeText(text: string): string {
	return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function buildMessage(owner: string, { text, url, title }: SlackNotice): string {
	const [, repository, number] =
		/^https:\/\/github\.com\/(.+)\/(?:issues|pull)\/(\d+)$/.exec(url) ?? [];
	const place = repository === undefined ? "GitHub" : `${repository} #${number}`;
	return `<@${owner}> ${text}\n<${escapeText(url)}|${escapeText(place)}> ${escapeText(title)}`;
}

// Tells the owner about something on GitHub. Without the settings for Slack,
// nothing is sent. GitHub has the same information, so a failure is only logged.
export async function notifyOwner(env: Env, notice: SlackNotice): Promise<void> {
	const { SLACK_BOT_TOKEN: token, SLACK_CHANNEL_ID: channel, SLACK_OWNER_ID: owner } = env;

	if (!token || !channel || !owner) {
		return;
	}

	await postMessage(
		token,
		{ channel, text: buildMessage(owner, notice) },
		"Slack did not post the notice",
	);
}

// Writes an answer of Claude in a thread. Its text can repeat what anyone wrote
// on GitHub, so it must not mention anyone, and Slack must not open its links.
export async function postReply(
	token: string | undefined,
	{ channel, thread, markdown }: { channel: string; thread: string; markdown: string },
): Promise<void> {
	// "<!channel>" and "<@U01>" are mentions. A zero-width space breaks them.
	const safe = markdown.replaceAll(/<(?=[!@#])/g, "<\u200B");
	const text = safe.length > maxReplyLength ? `${safe.slice(0, maxReplyLength - 1)}…` : safe;
	await postMessage(
		token,
		{ channel, thread_ts: thread, markdown_text: text },
		"Slack did not post the reply",
	);
}

// Returns the message that a thread is about, such as a notice.
export async function readThreadStart(
	token: string | undefined,
	channel: string,
	thread: string,
): Promise<string | undefined> {
	const query = new URLSearchParams({ channel, ts: thread, limit: "1" });
	const response = await fetch(`https://slack.com/api/conversations.replies?${query}`, {
		redirect: "manual",
		signal: AbortSignal.timeout(requestTimeout),
		headers: { authorization: `Bearer ${token}` },
	});
	const result = RepliesResponse.safeParse(await response.json().catch(() => null)).data;

	if (!result?.ok) {
		throw new Error(`Slack did not return the thread: ${response.status} ${result?.error ?? ""}`);
	}

	return result.messages?.[0]?.text;
}

// Does not throw, and does not repeat the request, because Slack may have posted
// the message.
async function postMessage(
	token: string | undefined,
	message: object,
	failure: string,
): Promise<void> {
	try {
		const response = await fetch("https://slack.com/api/chat.postMessage", {
			method: "POST",
			redirect: "manual",
			signal: AbortSignal.timeout(requestTimeout),
			headers: {
				authorization: `Bearer ${token}`,
				"content-type": "application/json; charset=utf-8",
			},
			body: JSON.stringify({ ...message, unfurl_links: false, unfurl_media: false }),
		});
		const result = PostResponse.safeParse(await response.json().catch(() => null)).data;

		if (!result?.ok) {
			console.error(failure, response.status, result?.error);
		}
	} catch (error) {
		console.error(failure, error);
	}
}
