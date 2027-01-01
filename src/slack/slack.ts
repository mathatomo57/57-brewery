import { z } from "zod";

const requestTimeout = 10_000;

// Slack answers with the status 200 also when it did not post the message.
const PostResponse = z.object({ ok: z.boolean(), error: z.string().optional() });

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
// nothing is sent. GitHub has the same information, so a failure is only logged,
// and the request is not repeated, because Slack may have posted the message.
export async function notifyOwner(env: Env, notice: SlackNotice): Promise<void> {
	const { SLACK_BOT_TOKEN: token, SLACK_CHANNEL_ID: channel, SLACK_OWNER_ID: owner } = env;

	if (!token || !channel || !owner) {
		return;
	}

	try {
		const response = await fetch("https://slack.com/api/chat.postMessage", {
			method: "POST",
			redirect: "manual",
			signal: AbortSignal.timeout(requestTimeout),
			headers: {
				authorization: `Bearer ${token}`,
				"content-type": "application/json; charset=utf-8",
			},
			body: JSON.stringify({
				channel,
				text: buildMessage(owner, notice),
				unfurl_links: false,
				unfurl_media: false,
			}),
		});
		const result = PostResponse.safeParse(await response.json().catch(() => null)).data;

		if (!result?.ok) {
			console.error("Slack did not post the notice", response.status, result?.error);
		}
	} catch (error) {
		console.error("Could not send the notice to Slack", error);
	}
}
