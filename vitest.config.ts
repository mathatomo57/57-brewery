import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig({
	plugins: [
		cloudflareTest({
			config: true,
			// Fixed values, so that the tests do not depend on local secrets
			miniflare: {
				bindings: {
					API_TOKEN: "test-api-token",
					AI_GATEWAY_TOKEN: "test-gateway-token",
					GITHUB_REPOSITORY: "test-owner/test-repo",
					GITHUB_TOKEN: "test-github-token",
				},
			},
		}),
	],
});
