import { describe, expect, it } from "vite-plus/test";
import { isDependencyFile, isObjectId, parseRawDiff } from "../src/sandbox/changes";

const none = "0".repeat(40);
const blob = "a".repeat(40);

function entry(mode: string, status: string, path: string): string {
	return `:100644 ${mode} ${none} ${status === "D" ? none : blob} ${status}\0${path}\0`;
}

describe("parseRawDiff", () => {
	it("returns nothing for an empty diff", () => {
		expect(parseRawDiff("")).toEqual([]);
	});

	it("reads added, executable, linked, and deleted files", () => {
		const output =
			entry("100644", "A", "docs/日本語 notes.md") +
			entry("100755", "M", "run.sh") +
			entry("120000", "T", "link") +
			entry("000000", "D", "old.txt");
		expect(parseRawDiff(output)).toEqual([
			{ path: "docs/日本語 notes.md", deleted: false, mode: "100644", blob },
			{ path: "run.sh", deleted: false, mode: "100755", blob },
			{ path: "link", deleted: false, mode: "120000", blob },
			{ path: "old.txt", deleted: true },
		]);
	});

	it.each(["../escape", "/absolute", "a//b", ".git/config", "a/.GIT/hooks", "bad\uFFFDname"])(
		"rejects the path %s",
		(path) => {
			expect(() => parseRawDiff(entry("100644", "A", path))).toThrow("Unsupported change");
		},
	);

	it("reads a repository that uses SHA-256", () => {
		const longBlob = "b".repeat(64);
		const output = `:000000 100644 ${"0".repeat(64)} ${longBlob} A\0NOTES.md\0`;
		expect(parseRawDiff(output)).toEqual([
			{ path: "NOTES.md", deleted: false, mode: "100644", blob: longBlob },
		]);
	});

	it("rejects an object ID that is cut off", () => {
		expect(() => parseRawDiff(`:000000 100644 ${none} abc123 A\0a\0`)).toThrow(
			"Unsupported object ID",
		);
	});

	it("rejects a submodule", () => {
		expect(() => parseRawDiff(entry("160000", "A", "module"))).toThrow("Unsupported file mode");
	});

	it("rejects output that is cut off", () => {
		expect(() => parseRawDiff(entry("100644", "A", "a").slice(0, -1))).toThrow("incomplete");
	});
});

describe("isObjectId", () => {
	it.each([
		["a".repeat(40), true],
		["a".repeat(64), true],
		["a".repeat(41), false],
		["", false],
		["g".repeat(40), false],
	])("checks %s", (value, expected) => {
		expect(isObjectId(value)).toBe(expected);
	});
});

describe("isDependencyFile", () => {
	it.each([
		"package.json",
		"apps/web/package.json",
		"package-lock.json",
		"pnpm-lock.yaml",
		"yarn.lock",
		"bun.lock",
		".npmrc",
		"Package.json",
	])("finds %s", (path) => {
		expect(isDependencyFile(path)).toBe(true);
	});

	it.each(["README.md", "src/package.json.ts", "package.json/notes.md", "my-package.json"])(
		"ignores %s",
		(path) => {
			expect(isDependencyFile(path)).toBe(false);
		},
	);
});
