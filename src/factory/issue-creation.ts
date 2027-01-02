import { GitHubError } from "../github/github-api";

export type IssueCreation = {
	// Set before GitHub is asked to create the issue. If it is still set without
	// `created`, it is unknown whether the issue exists.
	creating?: boolean;
	created?: number;
};

// An uncertain creation must not run again, because it could make a second issue.
export function creationStatus({
	creating,
	created,
}: IssueCreation): "none" | "created" | "uncertain" {
	if (created !== undefined) {
		return "created";
	}

	return creating ? "uncertain" : "none";
}

// What to change after an error. If GitHub answered, the issue does not exist
// and can be tried again.
export function changesAfterError(error: unknown): IssueCreation {
	return error instanceof GitHubError && error.status !== undefined ? { creating: undefined } : {};
}
