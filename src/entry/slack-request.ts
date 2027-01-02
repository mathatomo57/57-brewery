import type { z } from "zod";

const maxPayloadBytes = 1024 * 1024;
// Slack recommends this, so that nobody can send an old request again.
const maxAge = 5 * 60;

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

// Returns the body of a request that Slack signed, or the response that refuses
// the request.
export async function readSlackRequest(request: Request, env: Env): Promise<
	{ payload: string; refusal?: undefined } | { payload?: undefined; refusal: Response }
> {
	if (request.method !== "POST") {
		return { refusal: new Response("Method not allowed", { status: 405 }) };
	}

	if (Number(request.headers.get("content-length") ?? 0) > maxPayloadBytes) {
		return { refusal: new Response("Payload too large", { status: 413 }) };
	}

	const body = await request.arrayBuffer();

	if (!(await hasValidSignature(body, request.headers, env.SLACK_SIGNING_SECRET))) {
		return { refusal: new Response("Unauthorized", { status: 401 }) };
	}

	return { payload: new TextDecoder().decode(body) };
}

export function parseJson<T>(schema: z.ZodType<T>, text: string): T | undefined {
	try {
		return schema.safeParse(JSON.parse(text)).data;
	} catch {
		return undefined;
	}
}

// Answers cost money and can contain private information, and buttons start
// work. So only the owner can use them, and only in the channel for the factory.
export function isFromOwner(env: Env, channel: string, user: string): boolean {
	return (
		Boolean(env.SLACK_CHANNEL_ID && env.SLACK_OWNER_ID) &&
		channel === env.SLACK_CHANNEL_ID &&
		user === env.SLACK_OWNER_ID
	);
}
