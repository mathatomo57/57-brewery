import { z } from "zod";
import { isFromOwner, parseJson, readSlackRequest } from "./slack-request";

const Verification = z.object({ type: z.literal("url_verification"), challenge: z.string() });
const MessageEvent = z.object({
	type: z.literal("event_callback"),
	event: z.object({
		// For a mention, Slack sends both, in any order.
		type: z.enum(["app_mention", "message"]),
		channel: z.string(),
		user: z.string(),
		text: z.string(),
		ts: z.string(),
		thread_ts: z.string().optional(),
		// Present when a message was edited or deleted, among others
		subtype: z.undefined().optional(),
		bot_id: z.undefined().optional(),
	}),
});

// Slack expects a response within 3 seconds, so this only records the message.
// The Durable Object answers it in its alarm.
export async function handleSlackEvent(
	request: Request,
	env: Env,
	ctx: ExecutionContext,
): Promise<Response> {
	const { payload, refusal } = await readSlackRequest(request, env);

	if (refusal) {
		return refusal;
	}

	// Slack sends this once, when the address is registered.
	const verification = parseJson(Verification, payload);

	if (verification) {
		return new Response(verification.challenge, { headers: { "content-type": "text/plain" } });
	}

	const message = parseJson(MessageEvent, payload);

	if (!message || !isFromOwner(env, message.event.channel, message.event.user)) {
		return new Response("Ignored");
	}

	const { type, channel, text, ts, thread_ts: thread = ts } = message.event;
	const isMention = type === "app_mention";

	// A conversation starts with a mention.
	if (thread === ts && !isMention) {
		return new Response("Ignored");
	}

	const question = text
		.replace(/^\s*<@\w+>/, "")
		.replaceAll("&lt;", "<")
		.replaceAll("&gt;", ">")
		.replaceAll("&amp;", "&")
		.trim();
	const conversation = ctx.exports.Conversation.getByName(`${channel}-${thread}`);
	return new Response(await conversation.receive({ channel, thread, ts, text: question, isMention }));
}
