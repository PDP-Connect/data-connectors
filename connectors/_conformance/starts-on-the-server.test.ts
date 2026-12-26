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
		"network: no page to fetch in",
		"browser: host_download_capture",
		"browser: host_archive_extraction",
		"browser: host_archive_entry_chunk_read",
	],
	signal: ["desktop_session"],
};

/** What one binding asks for that the server does not supply. */
function lacks(name: string, binding: Binding): string[] {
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
}

/**
 * Why the server refuses these bindings: what a required one lacks. A fetch
 * inside the page also needs a browser that the server can supply.
 */
function missing(bindings: Record<string, Binding>): string[] {
	const { browser } = bindings;
	const hasPage =
		browser !== undefined && lacks("browser", browser).length === 0;
	return Object.entries(bindings).flatMap(([name, binding]) => {
		if (!binding.required) return [];
		const found = lacks(name, binding);
		return found.length === 0 &&
			!hasPage &&
			binding.features?.includes("same_origin_page_fetch")
			? [`${name}: no page to fetch in`]
			: found;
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

test("a fetch inside the page needs a browser that the server can supply", () => {
	const network = { required: true, features: ["same_origin_page_fetch"] };
	const noPage = ["network: no page to fetch in"];
	assert.deepEqual(missing({ network }), noPage);
	assert.deepEqual(
		missing({
			browser: { required: false, features: ["cookie_read"] },
			network,
		}),
		noPage,
	);
	assert.deepEqual(missing({ browser: { required: false }, network }), []);
});
