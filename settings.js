// This file is JavaScript because the project has no types for Node.js
import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";

const path = new URL("settings.env", import.meta.url);

/**
 * Reads a setting that differs for each user, from the environment or from
 * settings.env, which is not in the repository. Secrets do not belong here.
 * @param {string} name
 * @param {string | undefined} mode
 * @returns {string}
 */
export function setting(name, mode) {
	const file = existsSync(path) ? parseEnv(readFileSync(path, "utf8")) : {};
	const value = process.env[name] ?? file[name];
	// Tests and type checks run without these values, but a deploy must not replace
	// the settings of the running Worker with empty values.
	if (!value && mode === "production") {
		throw new Error(`Set ${name} in settings.env. See settings.env.example.`);
	}
	return value ?? "";
}
