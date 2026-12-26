// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Whether the server starts each connector. It refuses one before its first
 * line runs when the manifest requires something the server does not supply.
 * SERVER is the server's own list; host-model/originals.json records where it
 * stands, and the "Host rules unchanged" check fails when it changes there.
 */

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

interface Binding {
	constraints?: object;
	features?: string[];
	inputs?: unknown[];
	interface?: string;
	kind?: string;
	required: boolean;
}

const SERVER = {
	bindings: new Set(["browser", "filesystem", "network"]),
	features: new Set([
		"host_http_request",
		"page_condition_wait",
		"page_content_read",
		"page_navigation",
		"page_script_evaluation",
		"same_origin_page_fetch",
	]),
};

/** Connectors made for another app, with what the server lacks for them. */
const ELSEWHERE: Record<string, string[]> = {
	anthropic: [
		"browser: host_download_capture",
		"browser: host_archive_extraction",
		"browser: host_archive_entry_chunk_read",
	],
	signal: ["desktop_session"],
};

/** What a required binding asks for that the server does not supply. */
function missing(bindings: Record<string, Binding>): string[] {
	return Object.entries(bindings).flatMap(([name, binding]) => {
		if (!binding.required) return [];
		if (!SERVER.bindings.has(name)) return [name];
		const found = (binding.features ?? [])
			.filter((feature) => !SERVER.features.has(feature))
			.map((feature) => `${name}: ${feature}`);
		if (Object.keys(binding.constraints ?? {}).length > 0)
			found.push(`${name}: constraints`);
		if ((binding.inputs ?? []).length > 0) found.push(`${name}: inputs`);
		if (!["1", undefined].includes(binding.interface?.split("@")[1]))
			found.push(`${name}: ${binding.interface}`);
		return found;
	});
}

test("the server starts every connector, except those made for another app", () => {
	const root = new URL("../", import.meta.url);
	const refused: Record<string, string[]> = {};
	let read = 0;
	for (const key of readdirSync(root).sort()) {
		const file = new URL(`${key}/manifest.json`, root);
		if (!existsSync(file)) continue;
		read += 1;
		const { runtime_requirements: needs } = JSON.parse(
			readFileSync(file, "utf8"),
		) as { runtime_requirements?: { bindings?: Record<string, Binding> } };
		const found = missing(needs?.bindings ?? {});
		if (found.length > 0) refused[key] = found;
	}
	assert.ok(read > 50, `only ${read} manifests read`);
	assert.deepEqual(refused, ELSEWHERE);
});

test("a limit, an unknown feature and an unknown binding are each refused", () => {
	assert.deepEqual(
		missing({
			browser: { required: true, features: ["cookie_read"] },
			desktop_session: { required: true },
			filesystem: { required: false, inputs: [{}] },
			network: {
				required: true,
				constraints: { hosts: ["https://a.example"] },
			},
		}),
		["browser: cookie_read", "desktop_session", "network: constraints"],
	);
});
