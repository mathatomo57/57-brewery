import { bindings, defineConfig, defineContainer, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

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
      // The only repository that GITHUB_TOKEN is used for
      GITHUB_REPOSITORY: bindings.text("mathatomo57/ai-factory-sandbox"),
      GITHUB_TOKEN: bindings.secret(),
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
