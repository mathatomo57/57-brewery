import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
import { createIssue } from "../github/github";
import { GitHubError } from "../github/github-api";
import { buttonBlock, literalBlock, postCard, textBlock, updateCard } from "../slack/slack";
import { sandboxName } from "./issue-job";
import { createToken, factoryLabel, scheduleLabel } from "./publish";
import { buildScheduleBody, describeTime, nextRun, parseSchedule } from "./schedule";

export const proposalKey = "proposal";
export const acceptAction = "accept-proposal";
// The owner has to read everything that is accepted.
const maxTextLength = 2500;

// Characters that nobody can see could hide instructions from the owner.
function removeInvisible(text: string): string {
	return text
		.replaceAll(/\r\n?/g, "\n")
		.replaceAll(/[\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}]|(?![\n\t])\p{Cc}/gu, "")
		.trim();
}

// The issue is public, and a mention in it would notify someone else. The work
// does not read the issue, so it still gets the original text.
function breakMentions(text: string): string {
	return text.replaceAll(/@(?=\w)/g, "@\u200B");
}

const text = (limit: number) =>
	z.string().transform(removeInvisible).pipe(z.string().min(1).max(limit));
const title = text(200).transform((value) => value.replaceAll(/\s+/g, " "));

export const WorkDraft = z.object({
	repository: z.string(),
	title,
	body: text(maxTextLength),
});
export const ScheduleDraft = z
	.object({
		repository: z.string(),
		title,
		frequency: text(20),
		time: text(5),
		task: text(maxTextLength),
	})
	.refine(
		({ frequency, time, task }) => parseSchedule(buildScheduleBody(frequency, time, task)),
		"頻度は「毎日」「毎週月曜日」「毎月1日」(28日まで)、時刻は「9:00」の形で書いてください。",
	);

// What the owner accepts by pressing the button. It never changes, so the work
// gets the same text that the owner saw.
export type Draft =
	| ({ kind: "work" } & z.infer<typeof WorkDraft>)
	| ({ kind: "schedule" } & z.infer<typeof ScheduleDraft>);

export type StoredProposal = {
	id: string;
	draft: Draft;
	channel: string;
	thread: string;
	// The message with the button, known when the owner presses it
	message?: string;
	pressed?: boolean;
	// Set before GitHub is asked to create the issue. If it is still set without
	// `created`, it is unknown whether the issue exists.
	creating?: boolean;
	created?: number;
	finished?: boolean;
};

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
		let canPress = false;
		let result: string;

		try {
			if (!finished) {
				await this.carryOut(proposal);
				this.update({ finished: true });
			}

			result =
				draft.kind === "work"
					? `${this.link()}を作り、作業を始めました。`
					: `${this.link()}に予定を登録しました。`;
		} catch (error) {
			console.error("Could not carry out a proposal", error);
			const { creating, created } = this.read() ?? {};
			// Pressing again is safe only if it cannot create a second issue.
			canPress = !creating || created !== undefined;
			result = canPress
				? `${created === undefined ? "Issueを作れませんでした" : `${this.link()}は作りましたが、始められませんでした`}。もう一度押すと、続きから試します。`
				: "GitHubとの通信が途中で切れ、Issueを作れたか分かりません。GitHubで確認してください。作業は始めていません。";
		}

		this.update({ pressed: undefined });
		await updateCard(
			this.env.SLACK_BOT_TOKEN,
			{ channel, ts: message },
			buildCard(draft, id, result, canPress),
		);
	}

	private async carryOut({ id, draft, thread, creating, created }: StoredProposal): Promise<void> {
		const { repository, title: name } = draft;
		const isWork = draft.kind === "work";
		const body = isWork
			? draft.body
			: buildScheduleBody(draft.frequency, draft.time, draft.task);
		let issue = created;

		if (issue === undefined) {
			if (creating) {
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
				// GitHub answered, so the issue does not exist and can be tried again.
				if (error instanceof GitHubError && error.status !== undefined) {
					this.update({ creating: undefined });
				}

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

	private link(): string {
		const { draft, created } = this.read() ?? {};
		return `<https://github.com/${draft?.repository}/issues/${created}|Issue #${created}>`;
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
