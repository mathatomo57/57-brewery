import { z } from "zod";
import { callGitHub, GitHubError } from "./github-api";

const Step = z.object({ name: z.string(), number: z.number(), conclusion: z.string().nullable() });
const Job = z.object({ id: z.number(), steps: z.array(Step) });
const JobsResponse = z.object({ jobs: z.array(Job) });

export type FailedStep = { name: string; log: string };

// Keeps requests from a failed check readable without storing unbounded text.
const logLimit = 20_000;

const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z /;
const ansiEscape = new RegExp(`${String.fromCodePoint(0x1b)}\\[[0-9;]*[a-zA-Z]`, "g");

function cleanLog(text: string): string {
	const lines = text
		.replace(/^\uFEFF/, "")
		.split("\n")
		.map((line) => line.replace(timestamp, "").replaceAll(ansiEscape, ""));
	return lines.join("\n").slice(-logLimit);
}

// GitHub answers with a redirect to a signed, short-lived URL. The token must
// not go there, since that URL is outside GitHub.
async function readStepLog(
	token: string,
	repository: string,
	jobId: number,
	stepNumber: number,
): Promise<string> {
	const response = await fetch(
		`https://api.github.com/repos/${repository}/actions/jobs/${jobId}/steps/${stepNumber}/logs`,
		{
			redirect: "manual",
			headers: {
				authorization: `Bearer ${token}`,
				"user-agent": "cloudflare-worker",
				"x-github-api-version": "2026-03-10",
			},
		},
	);
	const location = response.headers.get("location");

	if (response.status !== 302 || !location) {
		throw new GitHubError(`Expected a redirect to the log of step ${stepNumber}`);
	}

	if (!location.startsWith("https:")) {
		throw new GitHubError(`Refused a redirect without https for the log of step ${stepNumber}`);
	}

	const log = await fetch(location);

	if (!log.ok) {
		throw new GitHubError(`Could not download the log of step ${stepNumber}: ${log.status}`);
	}

	return cleanLog(await log.text());
}

// Reads the logs of the steps that failed in a run of GitHub Actions.
export async function readFailedSteps(
	token: string,
	repository: string,
	runId: number,
): Promise<Array<FailedStep>> {
	const { jobs } = await callGitHub(
		token,
		"GET",
		`/repos/${repository}/actions/runs/${runId}/jobs`,
		JobsResponse,
	);
	const steps: Array<FailedStep> = [];

	for (const job of jobs) {
		for (const step of job.steps) {
			if (step.conclusion !== "failure") {
				continue;
			}

			const log = await readStepLog(token, repository, job.id, step.number);
			steps.push({ name: step.name, log });
		}
	}

	return steps;
}
