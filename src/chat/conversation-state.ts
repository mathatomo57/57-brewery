import type { Draft } from "../factory/proposal-state";
import type { Turn } from "./claude";

// Older turns are forgotten, because every answer sends all of them again.
const maxTurns = 40;
const maxSeen = 100;

export type IncomingMessage = {
	channel: string;
	// The time of the first message, which identifies the thread
	thread: string;
	// The time of this message, which identifies it in the channel
	ts: string;
	text: string;
	isMention: boolean;
};

export type Question = Pick<IncomingMessage, "ts" | "text">;

export type StoredConversation = Pick<IncomingMessage, "channel" | "thread"> & {
	turns: Array<Turn>;
	waiting: Array<Question>;
	// Slack can send the same message more than once.
	seen: Array<string>;
	// The number of questions for which Claude was asked. If it is still set when
	// an alarm starts, the previous one stopped before it could finish.
	answering?: number;
};

// The first turn must be from the owner.
export function keepRecent(turns: Array<Turn>): Array<Turn> {
	const recent = turns.slice(-maxTurns);
	return recent.slice(recent.findIndex(({ role }) => role === "user"));
}

// Returns the conversation with the new message, or nothing if it is not for us.
export function addMessage(
	stored: StoredConversation | undefined,
	{ channel, thread, ts, text, isMention }: IncomingMessage,
): StoredConversation | undefined {
	if (stored ? stored.seen.includes(ts) : !isMention) {
		return undefined;
	}

	const current = stored ?? { channel, thread, turns: [], waiting: [], seen: [] };
	return {
		...current,
		waiting: [...current.waiting, { ts, text }],
		seen: [...current.seen, ts].slice(-maxSeen),
	};
}

// Decides which questions to answer now. Claude is asked only once for them,
// because a second attempt would cost money again.
export function decideAnswer({
	waiting,
	answering,
}: StoredConversation): { questions: Array<Question>; canAsk: boolean } | undefined {
	return waiting.length === 0
		? undefined
		: { questions: waiting.slice(0, answering), canAsk: answering === undefined };
}

// Claude remembers only the text of its answers, so this keeps the drafts for
// the next question.
export function buildAnswerTurns(reply: string, drafts: Array<Draft>): Array<Turn> {
	const answer: Turn = { role: "assistant", content: reply };
	const record = `(記録)この返事の下に表示した案:\n${JSON.stringify(drafts)}`;
	return drafts.length > 0 ? [answer, { role: "user", content: record }] : [answer];
}

// `latest` can have messages that arrived during the answer.
export function finishAnswer(
	latest: StoredConversation,
	answered: number,
	added: Array<Turn>,
): StoredConversation {
	return {
		...latest,
		turns: keepRecent([...latest.turns, ...added]),
		waiting: latest.waiting.slice(answered),
		answering: undefined,
	};
}
