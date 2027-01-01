import { z } from "zod";

const maxPayloadBytes = 1024 * 1024;
// Slack recommends this, so that nobody can send an old request again.
const maxAge = 5 * 60;

const Verification = z.object({ type: z.literal("url_verification"), challenge: z.string() });
const MessageEvent = z.object({
	type: z.literal("event_callback"),
	event: z.object({
		type: z.literal("message"),
		channel: z.string(),
		user: z.string(),
		text: z.string(),
		ts: z.string(),
		thread_ts: z.string().optional(),
		// Present when a message was edited or deleted, among others
		subtype: z.undefined().optional(),
		bot_id: z.undefined().optional(),
	}),
	// The bot that receives the event
	authorizations: z.array(z.object({ user_id: z.string() })),
});

async function hasValidSignature(
	payload: ArrayBuffer,
	headers: Headers,
	secret: string | undefined,
): Promise<boolean> {
	const timestamp = headers.get("x-slack-request-timestamp") ?? "";
	const match = /^v0=([0-9a-f]{64})$/.exec(headers.get("x-slack-signature") ?? "");

	// Without the first check, a missing secret would accept a predictable
	// signature.
	if (!secret || !match || !/^\d+$/.test(timestamp)) {
		return false;
	}

	if (Math.abs(Date.now() / 1000 - Number(timestamp)) > maxAge) {
		return false;
	}

	const encoder = new TextEncoder();
	const key = await crypto.subtle.importKey(
		"raw",
		encoder.encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["verify"],
	);
	const signed = await new Blob([encoder.encode(`v0:${timestamp}:`), payload]).arrayBuffer();
	// Compares in constant time
	return crypto.subtle.verify("HMAC", key, Uint8Array.fromHex(match[1]), signed);
}

// Slack expects a response within 3 seconds, so this only records the message.
// The Durable Object answers it in its alarm.
export async function handleSlackEvent(
	request: Request,
	env: Env,
	ctx: ExecutionContext,
): Promise<Response> {
	if (request.method !== "POST") {
		return new Response("Method not allowed", { status: 405 });
	}

	if (Number(request.headers.get("content-length") ?? 0) > maxPayloadBytes) {
		return new Response("Payload too large", { status: 413 });
	}

	const payload = await request.arrayBuffer();

	if (!(await hasValidSignature(payload, request.headers, env.SLACK_SIGNING_SECRET))) {
		return new Response("Unauthorized", { status: 401 });
	}

	let json: unknown;

	try {
		json = JSON.parse(new TextDecoder().decode(payload));
	} catch {
		return new Response("Ignored");
	}

	// Slack sends this once, when the address is registered.
	const verification = Verification.safeParse(json).data;

	if (verification) {
		return new Response(verification.challenge, { headers: { "content-type": "text/plain" } });
	}

	const message = MessageEvent.safeParse(json).data;

	// Answers cost money and can contain private information, so only the owner
	// gets them, and only in the channel for the factory.
	if (
		!message ||
		!env.SLACK_CHANNEL_ID ||
		!env.SLACK_OWNER_ID ||
		message.event.channel !== env.SLACK_CHANNEL_ID ||
		message.event.user !== env.SLACK_OWNER_ID
	) {
		return new Response("Ignored");
	}

	const { channel, text, ts, thread_ts: thread = ts } = message.event;
	const mentions = message.authorizations.map(({ user_id }) => `<@${user_id}>`);
	const isMention = mentions.some((mention) => text.includes(mention));

	// A conversation starts with a mention.
	if (thread === ts && !isMention) {
		return new Response("Ignored");
	}

	const question = mentions
		.reduce((rest, mention) => rest.replaceAll(mention, ""), text)
		.replaceAll("&lt;", "<")
		.replaceAll("&gt;", ">")
		.replaceAll("&amp;", "&")
		.trim();
	const conversation = ctx.exports.Conversation.getByName(`${channel}-${thread}`);
	return new Response(await conversation.receive({ channel, thread, ts, text: question, isMention }));
}
