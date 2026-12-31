import { runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { expect, it } from "vite-plus/test";

// This test downloads a small package from npm into a real container.
it("installs from npm but cannot publish", { tags: ["container"], timeout: 60_000 }, async () => {
	const sandbox = exports.AgentSandbox.getByName("npm-read");
	const clone = await sandbox.cloneRepository("octocat/Hello-World", undefined);
	expect(clone.exitCode).toBe(0);

	const run = (script: string) =>
		runInDurableObject(sandbox, async (_instance, state) => {
			const process = await state.container?.exec(["/bin/sh", "-c", script], {
				cwd: "/tmp",
				env: {
					HOME: "/root",
					NODE_EXTRA_CA_CERTS: "/etc/cloudflare/certs/cloudflare-containers-ca.crt",
				},
				stderr: "combined",
			});
			const output = await process?.output();
			return { exitCode: output?.exitCode, text: new TextDecoder().decode(output?.stdout) };
		});

	const install = await run(
		"npm init -y >/dev/null && npm install --no-audit is-number@7.0.0 && node -p 'require(\"is-number\")(5)'",
	);
	expect(install.text).toContain("true");
	expect(install.exitCode).toBe(0);

	const publish = await run(
		"npm publish --//registry.npmjs.org/:_authToken=not-a-real-token --access public",
	);
	expect(publish.exitCode).not.toBe(0);
	expect(publish.text).toContain("403");
});
