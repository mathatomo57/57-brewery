import { z } from "zod";
import { creationStatus } from "./issue-creation";
import type { IssueCreation } from "./issue-creation";
import { buildScheduleBody, parseSchedule } from "./schedule-state";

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
export function breakMentions(text: string): string {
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

export type StoredProposal = IssueCreation & {
	id: string;
	draft: Draft;
	channel: string;
	thread: string;
	// The message with the button, known when the owner presses it
	message?: string;
	pressed?: boolean;
	finished?: boolean;
};

// What the card shows after a try. The owner can press again only if that cannot
// create a second issue.
export function describeResult(
	proposal: Pick<StoredProposal, "draft" | "creating" | "created">,
	isDone: boolean,
): { text: string; canPress: boolean } {
	const { draft, created } = proposal;
	const link = `<https://github.com/${draft.repository}/issues/${created}|Issue #${created}>`;

	if (isDone) {
		const text =
			draft.kind === "work" ? `${link}を作り、作業を始めました。` : `${link}に予定を登録しました。`;
		return { text, canPress: false };
	}

	const again = "もう一度押すと、続きから試します。";

	switch (creationStatus(proposal)) {
		case "none":
			return { text: `Issueを作れませんでした。${again}`, canPress: true };
		case "created":
			return { text: `${link}は作りましたが、始められませんでした。${again}`, canPress: true };
		case "uncertain":
			return {
				text: "GitHubとの通信が途中で切れ、Issueを作れたか分かりません。GitHubで確認してください。作業は始めていません。",
				canPress: false,
			};
	}
}
