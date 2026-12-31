import { expect, it } from "vitest";

function countLines(text: string): number {
	const lines = text.split("\n");
	return lines.length;
}

it("counts the lines of a text", () => {
	expect(countLines("one")).toBe(1);
	expect(countLines("one\ntwo")).toBe(2);
});
