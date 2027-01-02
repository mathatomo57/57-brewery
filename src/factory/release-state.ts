// The branch that collects pull requests that passed the checks, for a human
// to review and merge into main as a release. See docs/adr/0025-release-train.md.
export const releaseBranch = "release";

export const dependabotLogin = "dependabot[bot]";

// What the webhook knows about the pull request whose checks just succeeded.
export type CandidatePullRequest = {
	base: string;
	headBranch: string;
	author: string;
	title: string;
};

// Individual dependabot titles look like "Bump axios from 1.2.3 to 2.0.0",
// optionally followed by more text (for example, about a security advisory).
// Grouped titles look like "Bump the packages group with 3 updates" and never
// mix in a major update, because dependabot.yml restricts the groups to minor
// and patch updates. A title this does not recognize is treated as a major
// update, so that it waits for a person instead of being included by mistake.
const individualBump = /^Bump \S+ from (\S+) to (\S+)/;
const groupedBump = /^Bump the \S+ group\b/;

function majorVersion(version: string): string {
	return version.replace(/^v/, "").split(".", 1)[0] ?? version;
}

export function isDependabotMajorUpdate(title: string): boolean {
	const individual = individualBump.exec(title);

	if (individual) {
		return majorVersion(individual[1]) !== majorVersion(individual[2]);
	}

	return !groupedBump.test(title);
}

// Whether a pull request whose checks succeeded should join the release
// branch without waiting for a person.
export function isReleaseCandidate(pull: CandidatePullRequest, main: string): boolean {
	if (pull.base !== main || pull.headBranch === releaseBranch) {
		return false;
	}

	return pull.author !== dependabotLogin || !isDependabotMajorUpdate(pull.title);
}

export function releaseTitle(now: number): string {
	return `Release ${new Date(now).toISOString().slice(0, 10)}`;
}

export const releaseBody =
	"検査を通過したPRを集めたリリースPRです。マージするとmainに反映されます。\n\n" +
	"このPRをマージするかどうかは人が判断します。自動では行いません。";
