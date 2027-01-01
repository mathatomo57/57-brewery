// This file is JavaScript because the project has no types for Node.js
import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";

const path = new URL(".dev.vars", import.meta.url);

/**
 * Reads a setting that differs for each user. These are in .dev.vars, not in
 * the repository.
 * @param {string} name
 * @param {string | undefined} mode
 * @returns {string}
 */
export function setting(name, mode) {
	const value = existsSync(path) ? parseEnv(readFileSync(path, "utf8"))[name] : undefined;
	// Tests and type checks run without .dev.vars, but a deploy must not replace
	// the settings of the running Worker with empty values.
	if (!value && mode === "production") {
		throw new Error(`Set ${name} in .dev.vars. See .dev.vars.example.`);
	}
	return value ?? "";
}
