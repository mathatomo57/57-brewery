import workersLint from "@cloudflare/oxlint-config/vite-plus";
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite-plus";

// The direction of imports between the folders of src, from ADR 0024. Each
// pattern is an import that the folder must not have, also for types.
const forbiddenImports = {
	chat: ["../entry/*", "../sandbox/*"],
	factory: ["../entry/*", "../chat/*"],
	// Outbound makes tokens for clones, so it needs these two modules of github.
	sandbox: [
		"../entry/*",
		"../chat/*",
		"../factory/*",
		"../slack/*",
		"../github/*",
		"!../github/github-app",
		"!../github/repositories",
	],
	github: ["../*/*"],
	slack: ["../*/*"],
};

export default defineConfig({
	plugins: [cloudflare()],
	fmt: { useTabs: true },
	lint: {
		extends: [workersLint],
		env: workersLint.env,
		ignorePatterns: workersLint.ignorePatterns,
		options: { typeAware: true, typeCheck: true },
		overrides: [
			{
				// `import * as entrypoint` lets defineConfig infer the Worker's types.
				// cf only reads the entrypoint's path and doesn't load the module.
				files: ["cloudflare.config.ts"],
				rules: { "import/no-namespace": "off" },
			},
			{
				// Workers Logs captures console output from the Worker.
				files: ["src/**"],
				rules: {
					"no-console": ["error", { allow: ["log", "warn", "error"] }],
				},
			},
			...Object.entries(forbiddenImports).map(([folder, group]) => ({
				files: [`src/${folder}/**`],
				rules: {
					"no-restricted-imports": [
						"error" as const,
						{ patterns: [{ group, message: "See docs/adr/0024-functional-core.md" }] },
					] satisfies [string, object],
				},
			})),
		],
	},
});
