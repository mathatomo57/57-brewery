import { createExecutionContext, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";
import { conversationKey, failureReply, missingDraftReply } from "../src/chat/conversation";
import type { StoredConversation } from "../src/chat/conversation-state";
import { createToolRunner } from "../src/chat/tools";
import { handleSlackEvent } from "../src/entry/slack-events";
import type { Draft } from "../src/factory/proposal-state";
import { now, sendFromSlack } from "./slack-request";

const repository = "test-owner/test-repo";
const send = (body: string, timestamp?: string, signature?: string) =>
	sendFromSlack("events", body, timestamp, signature);

type EventFields = Partial<
	Record<"type" | "user" | "channel" | "ts" | "thread_ts" | "bot_id" | "subtype", string>
>;

let time = 1_800_000_000;

// A different time for each message, like in Slack
function nextTime(): string {
	time += 1;
	return `${time}.000100`;
}

async function say(text: string, event: EventFields = {}): Promise<string> {
	const response = await send(
		JSON.stringify({
			type: "event_callback",
			event: { type: text.startsWith("<@UBOT>") ? "app_mention" : "message", channel: "C01", user: "U01", ts: nextTime(), text, ...event },
		}),
	);
	expect(response.status).toBe(200);
	return response.text();
}

const conversationOf = (thread: string) => exports.Conversation.getByName(`C01-${thread}`);
const stored = (thread: string) =>
	runInDurableObject(conversationOf(thread), (_instance, state) =>
		state.storage.kv.get<StoredConversation>(conversationKey),
	);

// The alarm can also start by itself, so this waits until nothing is left.
async function settle(thread: string): Promise<void> {
	await vi.waitFor(async () => {
		await runDurableObjectAlarm(conversationOf(thread));
		const value = await stored(thread);
		expect(value?.waiting).toEqual([]);
		expect(value?.answering).toBeUndefined();
	});
}

const ClaudeRequest = z.looseObject({
	model: z.string(),
	system: z.string(),
	tool_choice: z.object({ type: z.string() }),
	messages: z.array(z.object({ role: z.string(), content: z.unknown() })),
});
const Reply = z.looseObject({ thread_ts: z.string(), markdown_text: z.string() });
const Card = z.looseObject({ thread_ts: z.string(), blocks: z.array(z.unknown()) });

const asked: Array<z.infer<typeof ClaudeRequest>> = [];
const askedHeaders: Array<Headers> = [];
const replies: Array<z.infer<typeof Reply>> = [];
const cards: Array<z.infer<typeof Card>> = [];
let slackAcceptsCards = true;
const readPaths: Array<string> = [];
const permissions: Array<unknown> = [];
let claude: (count: number) => Response | Promise<Response>;

const answer = (text: string, stopReason = "end_turn") =>
	Response.json({ content: [{ type: "text", text }], stop_reason: stopReason });
const requestTool = (name: string, input: object) =>
	Response.json({
		content: [
			{ type: "thinking", thinking: "", signature: "s" },
			{ type: "tool_use", id: "t1", name, input },
		],
		stop_reason: "tool_use",
	});

beforeEach(() => {
	for (const list of [asked, askedHeaders, replies, cards, readPaths, permissions]) {
		list.length = 0;
	}

	slackAcceptsCards = true;
	claude = () => answer("はい");
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const request = new Request(input, init);
		const { hostname, pathname, search } = new URL(request.url);

		if (hostname === "gateway.ai.cloudflare.com") {
			expect(pathname).toBe("/v1/test-account/default/anthropic/v1/messages");
			asked.push(ClaudeRequest.parse(await request.json()));
			askedHeaders.push(request.headers);
			return claude(asked.length);
		}

		if (hostname === "slack.com" && pathname === "/api/conversations.replies") {
			return Response.json({ ok: true, messages: [{ text: "PRができました。" }] });
		}

		if (hostname === "slack.com") {
			const message = await request.json();
			const card = Card.safeParse(message).data;

			if (card) {
				cards.push(card);
				return Response.json({ ok: slackAcceptsCards, error: "invalid_blocks" });
			}

			replies.push(Reply.parse(message));
			return Response.json({ ok: true });
		}

		if (hostname !== "api.github.com") {
			throw new Error(`Unexpected request to ${hostname}`);
		}

		if (pathname.endsWith("/installation")) {
			return Response.json({ id: 1 });
		}

		if (pathname.endsWith("/access_tokens")) {
			permissions.push(z.looseObject({ permissions: z.unknown() }).parse(await request.json()).permissions);
			return Response.json({ token: "t" });
		}

		expect(request.method).toBe("GET");
		readPaths.push(pathname + search);

		if (pathname.includes("/contents/")) {
			return Response.json({ type: "file", encoding: "base64", content: btoa("one\ntwo\nthree") });
		}

		return Response.json({ message: "Not Found" }, { status: 404 });
	});
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("the Slack endpoint", () => {
	it("answers the challenge", async () => {
		const response = await send(JSON.stringify({ type: "url_verification", challenge: "abc" }));
		expect(await response.text()).toBe("abc");
	});

	it("rejects a wrong or missing signature", async () => {
		expect((await send("{}", undefined, `v0=${"0".repeat(64)}`)).status).toBe(401);
		expect((await send("{}", undefined, "")).status).toBe(401);
	});

	it("rejects everything without a signing secret", async () => {
		const request = new Request("https://example.com/slack/events", {
			method: "POST",
			body: "{}",
			headers: {
				"x-slack-request-timestamp": String(now()),
				"x-slack-signature": `v0=${"0".repeat(64)}`,
			},
		});
		const verify = vi.spyOn(crypto.subtle, "verify").mockResolvedValue(true);
		const withoutSecret = { ...env, SLACK_SIGNING_SECRET: "" };
		const response = await handleSlackEvent(request, withoutSecret, createExecutionContext());
		expect(response.status).toBe(401);
		expect(verify).not.toHaveBeenCalled();
	});

	it("rejects an old request", async () => {
		expect((await send("{}", String(now() - 600))).status).toBe(401);
	});

	it.each([
		["another person", { user: "U02" }],
		["another channel", { channel: "C02" }],
		["a bot", { bot_id: "B01" }],
		["an edited message", { subtype: "message_changed" }],
	])("ignores %s", async (_description, event) => {
		const ts = nextTime();
		expect(await say("<@UBOT> こんにちは", { ts, ...event })).toBe("Ignored");
		expect(await stored(ts)).toBeUndefined();
	});

	it("ignores a message without a mention outside a conversation", async () => {
		const ts = nextTime();
		expect(await say("ひとりごと", { ts })).toBe("Ignored");
		expect(await say("返信", { thread_ts: ts })).toBe("Ignored");
		expect(await stored(ts)).toBeUndefined();
	});
});

describe("a conversation", () => {
	it("starts with a mention and continues without one", async () => {
		const ts = nextTime();
		expect(await say("<@UBOT> 次は何を &lt;作る&gt;?", { ts })).toBe("Recorded");
		await settle(ts);
		expect(replies).toMatchObject([
			{ channel: "C01", thread_ts: ts, markdown_text: "はい", unfurl_links: false },
		]);
		expect(asked[0].messages).toHaveLength(1);
		expect(asked[0].messages[0].content).toMatch(/次は何を <作る>\?$/);
		expect(askedHeaders[0].get("cf-aig-authorization")).toBe("Bearer test-gateway-token");
		expect(askedHeaders[0].has("x-api-key")).toBe(false);

		expect(await say("もう少し詳しく", { thread_ts: ts })).toBe("Recorded");
		await settle(ts);
		expect(asked[1].messages.map(({ role }) => role)).toEqual(["user", "assistant", "user"]);
		expect(replies).toHaveLength(2);
	});

	it("answers a message once when Slack repeats it", async () => {
		const ts = nextTime();
		await say("<@UBOT> こんにちは", { ts });
		expect(await say("<@UBOT> こんにちは", { ts })).toBe("Ignored");
		await settle(ts);
		expect(asked).toHaveLength(1);
	});

	it.each([
		["first", ["message", "app_mention"], ["Ignored", "Recorded"]],
		["last", ["app_mention", "message"], ["Recorded", "Ignored"]],
	])("counts a mention once when the plain message comes %s", async (_order, types, results) => {
		const ts = nextTime();
		expect(await say("<@UBOT> こんにちは", { ts, type: types[0] })).toBe(results[0]);
		expect(await say("<@UBOT> こんにちは", { ts, type: types[1] })).toBe(results[1]);
		await settle(ts);
		expect(asked).toHaveLength(1);
	});

	it("knows what a thread is about when it starts in the middle", async () => {
		const thread = nextTime();
		await say("<@UBOT> 何を変えたの?", { thread_ts: thread });
		await settle(thread);
		expect(asked[0].messages[0].content).toContain("PRができました。");
	});

	it("answers later what arrives during an answer", async () => {
		const ts = nextTime();
		claude = async (count) => {
			if (count === 1) {
				expect(await say("あと、これも", { thread_ts: ts })).toBe("Recorded");
			}

			return answer(`答え${count}`);
		};
		await say("<@UBOT> これは?", { ts });
		await settle(ts);
		expect(replies.map(({ markdown_text: text }) => text)).toEqual(["答え1", "答え2"]);
	});

	it.each([
		["Claude fails", () => new Response("limit", { status: 429 })],
		["Claude refuses", () => answer("", "refusal")],
	])("says so once when %s, and can continue", async (_description, response) => {
		vi.spyOn(console, "error").mockReturnValue();
		const ts = nextTime();
		claude = response;
		await say("<@UBOT> こんにちは", { ts });
		await settle(ts);
		expect(asked).toHaveLength(1);
		expect(replies.map(({ markdown_text: text }) => text)).toEqual([failureReply]);

		claude = () => answer("はい");
		await say("もう一度", { thread_ts: ts });
		await settle(ts);
		expect(replies.at(-1)?.markdown_text).toBe("はい");
	});

	it("does not ask Claude again when the previous attempt was interrupted", async () => {
		const ts = nextTime();
		await say("<@UBOT> こんにちは", { ts });
		await runInDurableObject(conversationOf(ts), (_instance, state) => {
			const value = state.storage.kv.get<StoredConversation>(conversationKey);
			state.storage.kv.put(conversationKey, { ...value, answering: 1 });
		});
		await settle(ts);
		expect(asked).toHaveLength(0);
		expect(replies.map(({ markdown_text: text }) => text)).toEqual([failureReply]);
		expect(await stored(ts)).toMatchObject({ waiting: [] });
	});

	it("does not let an answer mention anyone", async () => {
		const ts = nextTime();
		claude = () => answer("<!channel> <@U02> a < b");
		await say("<@UBOT> こんにちは", { ts });
		await settle(ts);
		expect(replies[0].markdown_text).toBe("<\u200B!channel> <\u200B@U02> a < b");
	});

	it("lets Claude read a file and returns its blocks unchanged", async () => {
		const ts = nextTime();
		claude = (count) =>
			count === 1 ? requestTool("read_file", { repository, path: "docs/a.md", start_line: 2 }) : answer("はい");
		await say("<@UBOT> 読んで", { ts });
		await settle(ts);
		expect(asked[1].messages.slice(1)).toEqual([
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "", signature: "s" },
					{
						type: "tool_use",
						id: "t1",
						name: "read_file",
						input: { repository, path: "docs/a.md", start_line: 2 },
					},
				],
			},
			{
				role: "user",
				content: [{ type: "tool_result", tool_use_id: "t1", content: "2: two\n3: three" }],
			},
		]);
		expect((await stored(ts))?.turns).toHaveLength(2);
	});

	it("stops using tools after some requests", async () => {
		const ts = nextTime();
		claude = () =>
			asked.at(-1)?.tool_choice.type === "none"
				? answer("ここまで")
				: requestTool("read_file", { repository, path: "a" });
		await say("<@UBOT> 読んで", { ts });
		await settle(ts);
		expect(asked).toHaveLength(12);
		expect(replies[0].markdown_text).toBe("ここまで");
	});
});

describe("a draft", () => {
	const draft = { repository, title: "検索を速くする", body: "索引を作る。" };

	it("is shown below the answer and remembered", async () => {
		const ts = nextTime();
		claude = (count) => (count === 1 ? requestTool("propose_work", draft) : answer("こちらです。"));
		await say("<@UBOT> 検索を速くして", { ts });
		await settle(ts);
		expect(cards).toHaveLength(1);
		expect(cards[0].thread_ts).toBe(ts);
		expect(JSON.stringify(cards[0].blocks)).toContain("索引を作る。");
		// Showing a draft does not reach GitHub.
		expect(permissions).toEqual([]);

		claude = () => answer("はい");
		await say("もう少し短く", { thread_ts: ts });
		await settle(ts);
		expect(JSON.stringify(asked.at(-1)?.messages)).toContain("索引を作る。");
	});

	it("is not shown when Claude fails afterwards", async () => {
		vi.spyOn(console, "error").mockReturnValue();
		const ts = nextTime();
		claude = (count) =>
			count === 1 ? requestTool("propose_work", draft) : new Response("", { status: 500 });
		await say("<@UBOT> 検索を速くして", { ts });
		await settle(ts);
		expect(cards).toEqual([]);
		expect(replies.map(({ markdown_text: text }) => text)).toEqual([failureReply]);
	});

	it("is reported when Slack does not show it", async () => {
		vi.spyOn(console, "error").mockReturnValue();
		slackAcceptsCards = false;
		const ts = nextTime();
		claude = (count) => (count === 1 ? requestTool("propose_work", draft) : answer("こちらです。"));
		await say("<@UBOT> 検索を速くして", { ts });
		await settle(ts);
		expect(replies.at(-1)?.markdown_text).toBe(missingDraftReply);
	});

	it.each([
		["another repository", "propose_work", { ...draft, repository: "other/repo" }],
		["a body that is too long", "propose_work", { ...draft, body: "あ".repeat(2501) }],
		["a body that nobody can see", "propose_work", { ...draft, body: "\u200B\u{E0041}" }],
		[
			"a date that some months lack",
			"propose_schedule",
			{ repository, title: "a", frequency: "毎月31日", time: "9:00", task: "b" },
		],
	])("is refused for %s", async (_description, name, input) => {
		const drafts: Array<Draft> = [];
		expect(await createToolRunner(env, drafts)(name, input)).toMatchObject({ is_error: true });
		expect(drafts).toEqual([]);
	});

	it("loses the characters that nobody can see", async () => {
		const drafts: Array<Draft> = [];
		const body = "一行目\r\n\t二\u200B行\u202E目\u{E0041}\uFE0F";
		await createToolRunner(env, drafts)("propose_work", { ...draft, title: "a\nb", body });
		expect(drafts).toEqual([
			{ kind: "work", repository, title: "a b", body: "一行目\n\t二行目" },
		]);
	});

	it("is limited to three for one answer", async () => {
		const drafts: Array<Draft> = [];
		const run = createToolRunner(env, drafts);
		for (let count = 1; count <= 3; count += 1) {
			expect(await run("propose_work", draft)).not.toHaveProperty("is_error");
		}
		expect(await run("propose_work", draft)).toMatchObject({ is_error: true });
		expect(drafts).toHaveLength(3);
	});
});

describe("the tools", () => {
	it("can only read", async () => {
		await createToolRunner(env)("read_file", { repository, path: "a" });
		expect(permissions).toEqual([
			{ actions: "read", contents: "read", issues: "read", pull_requests: "read" },
		]);
	});

	it.each([
		["another repository", "read_file", { repository: "other/repo", path: "a" }],
		["a path outside the files", "read_file", { repository, path: "../issues" }],
		["an unknown tool", "write_file", { repository, path: "a" }],
	])("refuse %s", async (_description, name, input) => {
		vi.spyOn(console, "error").mockReturnValue();
		expect(await createToolRunner(env)(name, input)).toMatchObject({ is_error: true });
		expect(readPaths).toEqual([]);
	});

	it("report what GitHub answered", async () => {
		vi.spyOn(console, "error").mockReturnValue();
		const result = await createToolRunner(env)("read_issue", { repository, number: 1 });
		expect(result).toMatchObject({ is_error: true });
		expect(result.content).toContain("404");
	});
});
