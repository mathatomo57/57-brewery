import { expect, it } from "vitest";

function countLines(text: string): number {
	const lines = text.split("\n");
	const lastLine = lines.at(-1);
	return lines.length - 1;
}

it("counts the lines of a text", () => {
	expect(countLines("one")).toBe(1);
	expect(countLines("one\ntwo")).toBe(2);
});
