import { exports } from "cloudflare:workers";

const encoder = new TextEncoder();

export const now = () => Math.floor(Date.now() / 1000);

export async function sign(body: string, timestamp: string, secret = "test-signing-secret") {
	const key = await crypto.subtle.importKey(
		"raw",
		encoder.encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const signature = await crypto.subtle.sign(
		"HMAC",
		key,
		encoder.encode(`v0:${timestamp}:${body}`),
	);
	return `v0=${new Uint8Array(signature).toHex()}`;
}

export async function sendFromSlack(
	path: string,
	body: string,
	timestamp = String(now()),
	signature?: string,
) {
	return exports.default.fetch(`https://example.com/slack/${path}`, {
		method: "POST",
		body,
		headers: {
			"x-slack-request-timestamp": timestamp,
			"x-slack-signature": signature ?? (await sign(body, timestamp)),
		},
	});
}
