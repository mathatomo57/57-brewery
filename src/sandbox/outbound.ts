import { WorkerEntrypoint } from "cloudflare:workers";
import { createInstallationToken } from "../github/github-app";

const gatewayHost = "gateway.ai.cloudflare.com";

// Set by AgentSandbox to allow github.com only while it is safe to reach it.
// A missing value means no, so that forgetting to pass it denies access.
export type OutboundProps = {
  allowGitHub: boolean;
};

export class Outbound extends WorkerEntrypoint<Env, OutboundProps> {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const gatewayPath = `/v1/${this.env.AI_GATEWAY_ACCOUNT_ID}/${this.env.AI_GATEWAY_ID}`;

    if (url.protocol !== "https:") {
      return new Response(`${url.hostname} is reachable only over HTTPS\n`, {
        status: 403,
      });
    }

    if (
      url.hostname === gatewayHost &&
      (url.pathname === gatewayPath || url.pathname.startsWith(`${gatewayPath}/`))
    ) {
      const headers = new Headers(request.headers);
      headers.delete("x-api-key");
      headers.set("cf-aig-authorization", `Bearer ${this.env.AI_GATEWAY_TOKEN}`);
      return fetch(new Request(request, { headers }));
    }

    if (url.hostname === "github.com") {
      if (this.ctx.props?.allowGitHub !== true) {
        return new Response("This sandbox cannot reach github.com right now\n", { status: 403 });
      }

      return this.readRepository(request, url);
    }

    if (url.hostname === "registry.npmjs.org") {
      return this.readPackage(request);
    }

    return new Response(`${url.hostname} is not reachable from this sandbox\n`, { status: 403 });
  }

  // Allows downloads only. Publishing a package would be a way to send code out
  // of the sandbox.
  private async readPackage(request: Request): Promise<Response> {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("This sandbox can only download from npm\n", { status: 403 });
    }

    const headers = new Headers(request.headers);
    headers.delete("authorization");
    headers.delete("cookie");
    return fetch(new Request(request, { headers, redirect: "manual" }));
  }

  // Allows only the two requests that Git sends to clone or fetch, and only
  // for GITHUB_REPOSITORY. A push uses git-receive-pack, so the sandbox
  // cannot write to GitHub.
  private async readRepository(request: Request, url: URL): Promise<Response> {
    const match =
      request.method === "GET" && url.search === "?service=git-upload-pack"
        ? /^\/([^/]+\/[^/]+)\/info\/refs$/.exec(url.pathname)
        : request.method === "POST" && url.search === ""
          ? /^\/([^/]+\/[^/]+)\/git-upload-pack$/.exec(url.pathname)
          : null;

    const repository = `${this.env.GITHUB_REPOSITORY}.git`.toLowerCase();

    if (!match || match[1].toLowerCase() !== repository) {
      return new Response(`This sandbox can only clone and fetch ${this.env.GITHUB_REPOSITORY}\n`, {
        status: 403,
      });
    }

    const headers = new Headers(request.headers);

    try {
      const token = await createInstallationToken(
        {
          clientId: this.env.GITHUB_APP_CLIENT_ID,
          privateKey: this.env.GITHUB_APP_PRIVATE_KEY,
        },
        this.env.GITHUB_REPOSITORY,
        { contents: "read" },
      );
      headers.set("authorization", `Basic ${btoa(`x-access-token:${token}`)}`);
    } catch (error) {
      console.error("Could not get a GitHub token", error);
      return new Response("The Worker could not authenticate with GitHub\n", { status: 502 });
    }

    // Do not follow redirects, because they could carry the token elsewhere.
    return fetch(new Request(request, { headers, redirect: "manual" }));
  }
}
