import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";
import { createInstallationToken } from "../src/github/github-app";

const Claims = z.object({ iss: z.string(), iat: z.number(), exp: z.number() });
const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };

afterEach(() => {
	vi.restoreAllMocks();
});

function decode(part: string): Uint8Array {
	return Uint8Array.fromBase64(part, { alphabet: "base64url" });
}

// vitest.config.ts creates the private key.
async function verify(token: string): Promise<boolean> {
	const [header, claims, signature] = token.split(".");
	const pkcs8 = Uint8Array.fromBase64(env.GITHUB_APP_PRIVATE_KEY);
	const privateKey = await crypto.subtle.importKey("pkcs8", pkcs8, algorithm, true, ["sign"]);
	const jwk = await crypto.subtle.exportKey("jwk", privateKey);

	if (!("kty" in jwk)) {
		throw new TypeError("Expected a JSON Web Key");
	}

	const { kty, n, e } = jwk;
	const publicKey = await crypto.subtle.importKey("jwk", { kty, n, e }, algorithm, false, [
		"verify",
	]);
	return crypto.subtle.verify(
		algorithm.name,
		publicKey,
		decode(signature),
		new TextEncoder().encode(`${header}.${claims}`),
	);
}

describe("createInstallationToken", () => {
	it("signs a short-lived app token and limits the installation token", async () => {
		const requests: Array<{ call: string; authorization: string; body: string }> = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const request = new Request(input, init);
			requests.push({
				call: `${request.method} ${request.url}`,
				authorization: request.headers.get("authorization") ?? "",
				body: await request.text(),
			});
			return Response.json(
				request.method === "GET" ? { id: 42 } : { token: "ghs_of-any-length_and.format" },
			);
		});

		const token = await createInstallationToken(
			{ clientId: "test-client-id", privateKey: env.GITHUB_APP_PRIVATE_KEY },
			"owner/repo",
			{ contents: "write", pull_requests: "write" },
		);

		expect(token).toBe("ghs_of-any-length_and.format");
		expect(requests.map(({ call }) => call)).toEqual([
			"GET https://api.github.com/repos/owner/repo/installation",
			"POST https://api.github.com/app/installations/42/access_tokens",
		]);
		expect(JSON.parse(requests[1].body)).toEqual({
			repositories: ["repo"],
			permissions: { contents: "write", pull_requests: "write" },
		});

		const appToken = requests[0].authorization.replace("Bearer ", "");
		expect(requests[1].authorization).toBe(`Bearer ${appToken}`);
		expect(await verify(appToken)).toBe(true);

		const [header, claims] = appToken
			.split(".")
			.map((part) => new TextDecoder().decode(decode(part)));
		const { iss, iat, exp } = Claims.parse(JSON.parse(claims));
		const now = Date.now() / 1000;
		expect(JSON.parse(header)).toEqual({ alg: "RS256", typ: "JWT" });
		expect(iss).toBe("test-client-id");
		expect(iat).toBeLessThan(now - 50);
		expect(exp).toBeGreaterThan(now);
		expect(exp).toBeLessThan(now + 600);
	});
});
