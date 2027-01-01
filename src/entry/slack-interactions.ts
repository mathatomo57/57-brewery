import { z } from "zod";
import { ApprovalRequest, approveAction, sandboxName } from "../factory/issue-job";
import { acceptAction } from "../factory/proposal";
import { approvalLabel, createToken } from "../factory/publish";
import { addLabel } from "../github/github";
import { findRepository } from "../github/repositories";
import { textBlock, updateCard } from "../slack/slack";
import { isFromOwner, parseJson, readSlackRequest } from "./slack-request";

const ButtonPress = z.object({
	type: z.literal("block_actions"),
	user: z.object({ id: z.string() }),
	channel: z.object({ id: z.string() }),
	message: z.object({ ts: z.string(), text: z.string() }),
	actions: z.tuple([z.object({ action_id: z.string(), value: z.string() })]),
});

// The run goes on without the label. It only shows on GitHub what was decided.
async function showApproval(env: Env, repository: string, issue: number): Promise<void> {
	try {
		const token = await createToken(env, repository, { issues: "write" });
		await addLabel(token, repository, issue, approvalLabel);
	} catch (error) {
		console.error("Could not add the label for the approval", error);
	}
}

// Slack sends this when someone presses a button, and expects a response within
// 3 seconds.
export async function handleSlackInteraction(
	request: Request,
	env: Env,
	ctx: ExecutionContext,
): Promise<Response> {
	const { payload, refusal } = await readSlackRequest(request, env);

	if (refusal) {
		return refusal;
	}

	const press = parseJson(ButtonPress, new URLSearchParams(payload).get("payload") ?? "");

	if (!press || !isFromOwner(env, press.channel.id, press.user.id)) {
		return new Response();
	}

	const { channel, message, actions } = press;
	const [{ action_id: action, value }] = actions;

	if (action === acceptAction && z.uuid().safeParse(value).success) {
		await ctx.exports.Proposal.getByName(value).accept(message.ts);
		return new Response();
	}

	const approval = action === approveAction ? parseJson(ApprovalRequest, value) : undefined;
	const repository = approval && findRepository(env, approval.repository);

	if (!approval || !repository) {
		return new Response();
	}

	const { issue, deadline } = approval;
	const sandbox = ctx.exports.AgentSandbox.getByName(sandboxName(repository, issue));
	const isApproved = await sandbox.approveWaiting(deadline);
	const text = `${message.text}\n${isApproved ? "承認しました。PRへの反映を始めます。" : "この変更は、もう承認を待っていません。今の状態はリンク先で確認してください。"}`;
	ctx.waitUntil(
		Promise.all([
			isApproved && showApproval(env, repository, issue),
			updateCard(
				env.SLACK_BOT_TOKEN,
				{ channel: channel.id, ts: message.ts },
				{ text, blocks: [textBlock(text)] },
			),
		]),
	);
	return new Response();
}
