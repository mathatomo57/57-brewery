import { z } from "zod";
import { callGitHub } from "./github-api";

const Installation = z.object({ id: z.number() });
const AccessToken = z.object({ token: z.string() });

export type GitHubApp = {
	clientId: string;
	// PKCS#8 in DER format, encoded with Base64
	privateKey: string;
};

export type Permissions = {
	actions?: "read";
	contents?: "read" | "write";
	issues?: "read" | "write";
	pull_requests?: "read" | "write";
};

function encodePart(value: object): string {
	return encodeBytes(new TextEncoder().encode(JSON.stringify(value)));
}

function encodeBytes(bytes: Uint8Array): string {
	return bytes.toBase64({ alphabet: "base64url", omitPadding: true });
}

// Proves to GitHub that the request comes from the app.
async function signAppToken(app: GitHubApp): Promise<string> {
	const key = await crypto.subtle.importKey(
		"pkcs8",
		Uint8Array.fromBase64(app.privateKey),
		{ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
		false,
		["sign"],
	);
	const now = Math.floor(Date.now() / 1000);
	const header = encodePart({ alg: "RS256", typ: "JWT" });
	// GitHub recommends 60 seconds in the past, in case the clocks differ, and
	// accepts at most 10 minutes in the future.
	const claims = encodePart({ iat: now - 60, exp: now + 5 * 60, iss: app.clientId });
	const signature = await crypto.subtle.sign(
		"RSASSA-PKCS1-v1_5",
		key,
		new TextEncoder().encode(`${header}.${claims}`),
	);
	return `${header}.${claims}.${encodeBytes(new Uint8Array(signature))}`;
}

// Returns a token that expires after one hour and works only for this
// repository and these permissions.
export async function createInstallationToken(
	app: GitHubApp,
	repository: string,
	permissions: Permissions,
): Promise<string> {
	const appToken = await signAppToken(app);
	const installation = await callGitHub(
		appToken,
		"GET",
		`/repos/${repository}/installation`,
		Installation,
	);
	const { token } = await callGitHub(
		appToken,
		"POST",
		`/app/installations/${installation.id}/access_tokens`,
		AccessToken,
		{ repositories: [repository.split("/")[1]], permissions },
	);
	return token;
}
