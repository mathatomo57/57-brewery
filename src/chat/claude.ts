import { z } from "zod";

const maxTokens = 16_000;
// Requests to Claude for one answer. Each one can use several tools.
const maxRequests = 12;
const requestTimeout = 4 * 60 * 1000;
// An alarm of a Durable Object can run for 15 minutes. After this time, Claude
// has to answer with what it knows.
const toolTime = 8 * 60 * 1000;
const totalTime = 13 * 60 * 1000;

// Everything that Claude returns goes back unchanged, so other fields are kept.
const Block = z.looseObject({ type: z.string() });
const ClaudeResponse = z.object({ content: z.array(Block), stop_reason: z.string().nullable() });
const TextBlock = z.object({ type: z.literal("text"), text: z.string() });
const ToolUse = z.object({
	type: z.literal("tool_use"),
	id: z.string(),
	name: z.string(),
	input: z.unknown(),
});

export type Turn = { role: "user" | "assistant"; content: string };
export type Tool = { name: string; description: string; input_schema: object };
export type ToolResult = { content: string; is_error?: boolean };

type Message = Turn | { role: "user" | "assistant"; content: Array<object> };

export type Question = {
	system: string;
	turns: Array<Turn>;
	tools: Array<Tool>;
	runTool: (name: string, input: unknown) => Promise<ToolResult>;
};

async function callClaude(
	env: Env,
	body: object,
	timeLeft: number,
): Promise<z.infer<typeof ClaudeResponse>> {
	const response = await fetch(
		`https://gateway.ai.cloudflare.com/v1/${env.AI_GATEWAY_ACCOUNT_ID}/${env.AI_GATEWAY_ID}/anthropic/v1/messages`,
		{
			method: "POST",
			redirect: "manual",
			signal: AbortSignal.timeout(Math.min(requestTimeout, timeLeft)),
			headers: {
				"anthropic-version": "2023-06-01",
				"cf-aig-authorization": `Bearer ${env.AI_GATEWAY_TOKEN}`,
				"content-type": "application/json",
			},
			body: JSON.stringify(body),
		},
	);

	if (!response.ok) {
		const text = await response.text();
		throw new Error(`Claude responded with ${response.status}: ${text.slice(0, 500)}`);
	}

	return ClaudeResponse.parse(await response.json());
}

// Lets Claude use the tools until it has an answer.
export async function askClaude(
	env: Env,
	{ system, turns, tools, runTool }: Question,
): Promise<string> {
	const messages: Array<Message> = [...turns];
	const start = Date.now();

	for (let count = 1; count <= maxRequests; count += 1) {
		const elapsed = Date.now() - start;
		const isLast = count === maxRequests || elapsed > toolTime;
		const { content, stop_reason: reason } = await callClaude(
			env,
			{
				model: env.MODEL,
				max_tokens: maxTokens,
				output_config: { effort: "medium" },
				// The next request repeats everything up to here.
				cache_control: { type: "ephemeral" },
				system,
				tools,
				tool_choice: { type: isLast ? "none" : "auto" },
				messages,
			},
			totalTime - elapsed,
		);

		if (reason === "tool_use" && !isLast) {
			const uses = content.flatMap((block) => ToolUse.safeParse(block).data ?? []);
			const results = await Promise.all(
				uses.map(async ({ id, name, input }) => ({
					type: "tool_result",
					tool_use_id: id,
					...(await runTool(name, input)),
				})),
			);
			messages.push({ role: "assistant", content }, { role: "user", content: results });
			continue;
		}

		const answer = content
			.flatMap((block) => TextBlock.safeParse(block).data?.text ?? [])
			.join("")
			.trim();

		if (reason === "max_tokens" && answer) {
			return `${answer}\n\n(長くなったため、ここで切れています。)`;
		}

		if (reason !== "end_turn" || !answer) {
			throw new Error(`Claude stopped without an answer: ${reason}`);
		}

		return answer;
	}

	throw new Error("Claude did not answer");
}
