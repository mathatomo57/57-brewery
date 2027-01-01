import { bindings, defineConfig, defineContainer, exports } from "cf/config";
import * as entrypoint from "./src/entry/index.ts" with { type: "cf-worker" };

const agentSandbox = defineContainer({
  name: "sandbox-coding-agent-agentsandbox",
  schedulingPolicy: "durable-object",
  images: {
    agent: {
      dockerfile: "./Dockerfile",
    },
  },
});

export default defineConfig({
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
      AI_GATEWAY_ACCOUNT_ID: bindings.text("abce629e2140f3f4696c947cda07647e"),
      AI_GATEWAY_ID: bindings.text("default"),
      MODEL: bindings.text("claude-sonnet-5"),
      AI_GATEWAY_TOKEN: bindings.secret(),
      // Callers send this value as `Authorization: Bearer <API_TOKEN>`
      API_TOKEN: bindings.secret(),
      // The only repositories that the GitHub App is used for, separated by spaces
      GITHUB_REPOSITORIES: bindings.text("mathatomo57/57-brewery mathatomo57/mathatomo57-web"),
      GITHUB_APP_CLIENT_ID: bindings.text("Iv23li8RkZvZ9HocB1kf"),
      // PKCS#8 in DER format, encoded with Base64
      GITHUB_APP_PRIVATE_KEY: bindings.secret(),
      // Only labels and reviews from this GitHub user start work
      GITHUB_OWNER_ID: bindings.text("118036554"),
      // The bots whose reviews also start work, separated by spaces:
      // coderabbitai[bot] and chatgpt-codex-connector[bot]
      GITHUB_REVIEWER_BOT_IDS: bindings.text("136622811 199175422"),
      GITHUB_WEBHOOK_SECRET: bindings.secret(),
    },
    exports: {
      AgentSandbox: exports.durableObject({
        storage: "sqlite",
        container: agentSandbox,
      }),
    },
  },
  containers: [agentSandbox],
});
