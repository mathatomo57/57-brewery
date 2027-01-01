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
	const value = optionalSetting(name);
	// Tests and type checks run without these values, but a deploy must not replace
	// the settings of the running Worker with empty values.
	if (!value && mode === "production") {
		throw new Error(`Set ${name} in settings.env. See settings.env.example.`);
	}
	return value;
}

/**
 * Reads a setting that turns a feature on. Without it, the value is empty.
 * @param {string} name
 * @returns {string}
 */
export function optionalSetting(name) {
	const file = existsSync(path) ? parseEnv(readFileSync(path, "utf8")) : {};
	return process.env[name] ?? file[name] ?? "";
}
