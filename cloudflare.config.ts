import { bindings, defineConfig, defineContainer, exports } from "cf/config";
import * as entrypoint from "./src/entry/index.ts" with { type: "cf-worker" };
import { optionalSetting, setting } from "./settings.js";

const slackChannel = optionalSetting("SLACK_CHANNEL_ID");

const agentSandbox = defineContainer({
  name: "sandbox-coding-agent-agentsandbox",
  schedulingPolicy: "durable-object",
  images: {
    agent: {
      dockerfile: "./Dockerfile",
    },
  },
});

export default defineConfig(({ mode }) => ({
  worker: {
    name: "sandbox-coding-agent",
    entrypoint,
    // Set this to today's date
    compatibilityDate: "2026-12-30",
    compatibilityFlags: ["nodejs_compat"],
    observability: {
      enabled: true,
    },
    env: {
      AI_GATEWAY_ACCOUNT_ID: bindings.text(setting("AI_GATEWAY_ACCOUNT_ID", mode)),
      AI_GATEWAY_ID: bindings.text("default"),
      MODEL: bindings.text("claude-sonnet-5"),
      AI_GATEWAY_TOKEN: bindings.secret(),
      // Callers send this value as `Authorization: Bearer <API_TOKEN>`
      API_TOKEN: bindings.secret(),
      // The only repositories that the GitHub App is used for, separated by spaces
      GITHUB_REPOSITORIES: bindings.text(setting("GITHUB_REPOSITORIES", mode)),
      GITHUB_APP_CLIENT_ID: bindings.text(setting("GITHUB_APP_CLIENT_ID", mode)),
      // PKCS#8 in DER format, encoded with Base64
      GITHUB_APP_PRIVATE_KEY: bindings.secret(),
      // Only labels and reviews from this GitHub user start work
      GITHUB_OWNER_ID: bindings.text(setting("GITHUB_OWNER_ID", mode)),
      // The bots whose reviews also start work, separated by spaces
      GITHUB_REVIEWER_BOT_IDS: bindings.text(setting("GITHUB_REVIEWER_BOT_IDS", mode)),
      GITHUB_WEBHOOK_SECRET: bindings.secret(),
      // Without a channel, Slack is not used, and its two secrets are not needed.
      SLACK_CHANNEL_ID: bindings.text(slackChannel),
      // The Slack user that the notices mention, and the only one that gets answers and
      // can use the buttons
      SLACK_OWNER_ID: bindings.text(optionalSetting("SLACK_OWNER_ID")),
      ...(slackChannel && {
        SLACK_BOT_TOKEN: bindings.secret(),
        SLACK_SIGNING_SECRET: bindings.secret(),
      }),
    },
    exports: {
      AgentSandbox: exports.durableObject({
        storage: "sqlite",
        container: agentSandbox,
      }),
      Schedule: exports.durableObject({ storage: "sqlite" }),
      Conversation: exports.durableObject({ storage: "sqlite" }),
      Proposal: exports.durableObject({ storage: "sqlite" }),
    },
  },
  containers: [agentSandbox],
}));
