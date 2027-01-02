import { DurableObject } from "cloudflare:workers";
import { createIssue } from "../github/github";
import { buttonBlock, literalBlock, postCard, textBlock, updateCard } from "../slack/slack";
import { changesAfterError, creationStatus } from "./issue-creation";
import { sandboxName } from "./issue-job";
import { createToken, factoryLabel, scheduleLabel } from "./publish";
import { breakMentions, describeResult } from "./proposal-state";
import type { Draft, StoredProposal } from "./proposal-state";
import { buildScheduleBody, describeTime, nextRun, parseSchedule } from "./schedule-state";

export const proposalKey = "proposal";
export const acceptAction = "accept-proposal";

function describeNextRun({ frequency, time, task }: Draft & { kind: "schedule" }): string {
	const timing = parseSchedule(buildScheduleBody(frequency, time, task))?.timing;
	return timing ? describeTime(nextRun(timing, Date.now())) : "";
}

// The text of the draft comes from Claude, so it is only shown literally.
function buildCard(draft: Draft, id: string, result?: string, canPress = result === undefined) {
	const isWork = draft.kind === "work";
	const heading = isWork
		? "*依頼の案* この内容をIssueにそのまま書き、作業を始めます。"
		: "*予定の案* この内容をIssueにそのまま書き、予定を登録します。";
	const details = [
		`リポジトリ: ${draft.repository}`,
		`タイトル: ${draft.title}`,
		...(isWork
			? []
			: [`いつ: ${draft.frequency} ${draft.time}(日本時間、次は${describeNextRun(draft)})`]),
	];
	return {
		text: result ?? (isWork ? "依頼の案があります。" : "予定の案があります。"),
		blocks: [
			textBlock(heading),
			literalBlock(details.join("\n")),
			literalBlock(isWork ? draft.body : draft.task, true),
			...(result === undefined ? [] : [textBlock(result)]),
			...(canPress
				? [
						buttonBlock({
							label: isWork ? "作って始める" : "登録する",
							action: acceptAction,
							value: id,
						}),
					]
				: []),
		],
	};
}

// Shows a draft of Claude in the thread. Nothing happens until the owner
// presses the button.
export async function propose(
	env: Env,
	proposals: DurableObjectNamespace<Proposal>,
	place: Pick<StoredProposal, "channel" | "thread">,
	draft: Draft,
): Promise<boolean> {
	const id = crypto.randomUUID();
	await proposals.getByName(id).save({ id, draft, ...place });
	return postCard(env.SLACK_BOT_TOKEN, place, buildCard(draft, id));
}

// One object for each draft. Its alarm does what the owner accepted.
export class Proposal extends DurableObject<Env> {
	save(proposal: Pick<StoredProposal, "id" | "draft" | "channel" | "thread">): void {
		this.ctx.storage.kv.put<StoredProposal>(proposalKey, proposal);
	}

	// Slack waits for this, so the alarm does the work.
	async accept(message: string): Promise<void> {
		if (!this.read()) {
			return;
		}

		this.update({ message, pressed: true });
		await this.ctx.storage.setAlarm(Date.now());
	}

	async alarm(): Promise<void> {
		const proposal = this.read();

		if (!proposal?.pressed || proposal.message === undefined) {
			return;
		}

		const { id, draft, channel, message, finished } = proposal;
		let isDone = true;

		try {
			if (!finished) {
				await this.carryOut(proposal);
				this.update({ finished: true });
			}
		} catch (error) {
			console.error("Could not carry out a proposal", error);
			isDone = false;
		}

		const { text, canPress } = describeResult(this.read() ?? proposal, isDone);
		this.update({ pressed: undefined });
		await updateCard(
			this.env.SLACK_BOT_TOKEN,
			{ channel, ts: message },
			buildCard(draft, id, text, canPress),
		);
	}

	private async carryOut(proposal: StoredProposal): Promise<void> {
		const { id, draft, thread, created } = proposal;
		const { repository, title: name } = draft;
		const isWork = draft.kind === "work";
		const body = isWork ? draft.body : buildScheduleBody(draft.frequency, draft.time, draft.task);
		let issue = created;

		if (issue === undefined) {
			if (creationStatus(proposal) === "uncertain") {
				throw new Error("The previous attempt may have created the issue");
			}

			const token = await createToken(this.env, repository, { issues: "write" });
			this.update({ creating: true });

			try {
				issue = await createIssue(token, repository, {
					title: breakMentions(name),
					body: breakMentions(isWork ? `${body}\n\n---\nSlackでの依頼から作成しました。` : body),
					labels: [isWork ? factoryLabel : scheduleLabel],
				});
			} catch (error) {
				this.update(changesAfterError(error));
				throw error;
			}

			this.update({ created: issue });
		}

		const target = sandboxName(repository, issue);
		const request = { repository, issue, title: name, body, proposed: true };

		if (isWork) {
			// This ignores a delivery that it already has.
			await this.ctx.exports.AgentSandbox.getByName(target).startIssue({
				...request,
				delivery: `proposal-${id}`,
				slackThread: thread,
			});
		} else {
			await this.ctx.exports.Schedule.getByName(target).register(request);
		}
	}

	private read(): StoredProposal | undefined {
		return this.ctx.storage.kv.get<StoredProposal>(proposalKey);
	}

	private update(changes: Partial<StoredProposal>): void {
		const proposal = this.read();

		if (proposal) {
			this.ctx.storage.kv.put<StoredProposal>(proposalKey, { ...proposal, ...changes });
		}
	}
}
