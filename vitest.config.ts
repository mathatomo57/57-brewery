import { generateKeyPairSync } from "node:crypto";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";

// A new key for each run, so that no key is in the repository
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

export default defineConfig({
	test: {
		tags: [
			{
				name: "container",
				description: "Reaches AgentSandbox, which needs a container and so Docker",
			},
		],
	},
	plugins: [
		cloudflareTest({
			config: true,
			// `npm run test:no-docker` sets this, because the factory has no Docker
			containers: !process.env.NO_DOCKER,
			// Fixed values, so that the tests do not depend on local secrets
			miniflare: {
				bindings: {
					API_TOKEN: "test-api-token",
					AI_GATEWAY_ACCOUNT_ID: "test-account",
					AI_GATEWAY_TOKEN: "test-gateway-token",
					GITHUB_REPOSITORIES: "test-owner/test-repo test-owner/second-repo",
					GITHUB_APP_CLIENT_ID: "test-client-id",
					GITHUB_OWNER_ID: "1001",
					GITHUB_REVIEWER_BOT_IDS: "2001 2002",
					GITHUB_WEBHOOK_SECRET: "test-webhook-secret",
					SLACK_CHANNEL_ID: "C01",
					SLACK_OWNER_ID: "U01",
					SLACK_BOT_TOKEN: "test-slack-token",
					SLACK_SIGNING_SECRET: "test-signing-secret",
					GITHUB_APP_PRIVATE_KEY: privateKey
						.export({ type: "pkcs8", format: "der" })
						.toString("base64"),
				},
			},
		}),
	],
});
