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
// Without `thread`, it is a new message in the channel.
export type SlackNotice = {
	text: string;
	url: string;
	title: string;
	thread?: string;
	button?: SlackButton;
};

// `value` comes back when the owner presses the button. With `confirm`, Slack
// asks first and shows this text.
export type SlackButton = { label: string; action: string; value: string; confirm?: string };

// A message in the channel
type Place = { channel: string; ts: string };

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

const plainText = (text: string) => ({ type: "plain_text", text, emoji: false });

// Shows the text exactly as it is. A section block would join its lines. With
// `isLong`, it is in a frame that also keeps the spaces.
export function literalBlock(text: string, isLong = false): object {
	return {
		type: "rich_text",
		elements: [
			{
				type: isLong ? "rich_text_preformatted" : "rich_text_section",
				elements: [{ type: "text", text }],
			},
		],
	};
}

// `text` is the formatting of Slack, so it must not contain text from elsewhere.
export function textBlock(text: string): object {
	return { type: "section", text: { type: "mrkdwn", text } };
}

export function buttonBlock({ label, action, value, confirm }: SlackButton): object {
	return {
		type: "actions",
		elements: [
			{
				type: "button",
				text: plainText(label),
				style: "primary",
				action_id: action,
				value,
				...(confirm && {
					confirm: {
						title: plainText("確認"),
						text: plainText(confirm),
						confirm: plainText(label),
						deny: plainText("やめる"),
					},
				}),
			},
		],
	};
}

// Tells the owner about something on GitHub. Without the settings for Slack,
// nothing is sent. GitHub has the same information, so a failure is only logged.
export async function notifyOwner(env: Env, notice: SlackNotice): Promise<void> {
	const { SLACK_BOT_TOKEN: token, SLACK_CHANNEL_ID: channel, SLACK_OWNER_ID: owner } = env;

	if (!token || !channel || !owner) {
		return;
	}

	const text = buildMessage(owner, notice);
	const blocks = notice.button && [textBlock(text), buttonBlock(notice.button)];
	await send(
		token,
		"chat.postMessage",
		{ channel, thread_ts: notice.thread, text, blocks, ...withoutPreviews },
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
	await send(
		token,
		"chat.postMessage",
		{ channel, thread_ts: thread, markdown_text: text, ...withoutPreviews },
		"Slack did not post the reply",
	);
}

// `text` is for places that cannot show blocks, such as a notification.
type Card = { text: string; blocks: Array<object> };

// Returns whether Slack posted it.
export function postCard(
	token: string | undefined,
	{ channel, thread }: { channel: string; thread: string },
	card: Card,
): Promise<boolean> {
	return send(
		token,
		"chat.postMessage",
		{ channel, thread_ts: thread, ...card, ...withoutPreviews },
		"Slack did not post the card",
	);
}

// Replaces a message of the bot, so that its button disappears or changes.
export async function updateCard(
	token: string | undefined,
	place: Place,
	card: Card,
): Promise<void> {
	await send(token, "chat.update", { ...place, ...card }, "Slack did not update the message");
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

const withoutPreviews = { unfurl_links: false, unfurl_media: false };

// Does not throw, and does not repeat the request, because Slack may have posted
// the message. Returns whether Slack confirmed it.
async function send(
	token: string | undefined,
	method: "chat.postMessage" | "chat.update",
	message: object,
	failure: string,
): Promise<boolean> {
	try {
		const response = await fetch(`https://slack.com/api/${method}`, {
			method: "POST",
			redirect: "manual",
			signal: AbortSignal.timeout(requestTimeout),
			headers: {
				authorization: `Bearer ${token}`,
				"content-type": "application/json; charset=utf-8",
			},
			body: JSON.stringify(message),
		});
		const result = PostResponse.safeParse(await response.json().catch(() => null)).data;

		if (result?.ok) {
			return true;
		}

		console.error(failure, response.status, result?.error);
	} catch (error) {
		console.error(failure, error);
	}

	return false;
}
