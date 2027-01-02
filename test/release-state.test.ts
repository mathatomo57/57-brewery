import { describe, expect, it } from "vite-plus/test";
import {
	dependabotLogin,
	isDependabotMajorUpdate,
	isReleaseCandidate,
	releaseBranch,
	releaseTitle,
} from "../src/factory/release-state";

describe("isDependabotMajorUpdate", () => {
	it.each([
		["Bump axios from 1.2.3 to 2.0.0", true],
		["Bump axios from 1.2.3 to 1.3.0", false],
		["Bump axios from 1.2.3 to 1.2.4", false],
		["Bump axios from v1.2.3 to v2.0.0", true],
		["Bump axios from 1.2.3 to 2.0.0 to fix a security issue", true],
		["Bump the packages group with 3 updates", false],
		["Bump the packages group across 1 directory with 2 updates", false],
		["Something else entirely", true],
	])("%s -> %s", (title, expected) => {
		expect(isDependabotMajorUpdate(title)).toBe(expected);
	});
});

describe("isReleaseCandidate", () => {
	const base = { base: "main", headBranch: "agent/issue-1-aaaaaaaa", author: "someone", title: "" };

	it("accepts a pull request from a person into main", () => {
		expect(isReleaseCandidate(base, "main")).toBe(true);
	});

	it("rejects a pull request into another branch", () => {
		expect(isReleaseCandidate({ ...base, base: "other" }, "main")).toBe(false);
	});

	it("rejects the release branch's own pull request", () => {
		expect(isReleaseCandidate({ ...base, headBranch: releaseBranch }, "main")).toBe(false);
	});

	it("accepts a minor or patch dependabot update", () => {
		expect(
			isReleaseCandidate(
				{ ...base, author: dependabotLogin, title: "Bump axios from 1.2.3 to 1.3.0" },
				"main",
			),
		).toBe(true);
	});

	it("rejects a major dependabot update", () => {
		expect(
			isReleaseCandidate(
				{ ...base, author: dependabotLogin, title: "Bump axios from 1.2.3 to 2.0.0" },
				"main",
			),
		).toBe(false);
	});

	it("accepts a grouped dependabot update", () => {
		expect(
			isReleaseCandidate(
				{ ...base, author: dependabotLogin, title: "Bump the packages group with 3 updates" },
				"main",
			),
		).toBe(true);
	});
});

describe("releaseTitle", () => {
	it("uses the UTC date", () => {
		expect(releaseTitle(Date.parse("2027-01-02T23:30:00Z"))).toBe("Release 2027-01-02");
	});
});
