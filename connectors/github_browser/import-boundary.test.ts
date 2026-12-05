// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { posix } from "node:path";
import test from "node:test";
import { parseLegacyEventPageItem } from "./parsers.ts";

// The publish version check hashes every file a connector imports
// (scripts/connector-artifact-inputs.mjs). A file imported from
// connectors/github, which is held from publishing
// (scripts/connector-publish-allowlist.mjs), made any edit to that file
// require a github-browser release, including edits that changed no shipped
// byte.
const LOCAL_SPECIFIER =
	/(?:\bfrom\s*|\bimport\s*\(\s*|^\s*import\s*)(["'])(\.{1,2}\/[^"']*)\1/gmu;
const OWN_DIRECTORY = "connectors/github_browser";

test("github_browser sources import no other connector's files", async () => {
	const directory = new URL("./", import.meta.url);
	const names = (await readdir(directory)).filter(
		(name) => name.endsWith(".ts") && !name.endsWith(".test.ts"),
	);
	assert.ok(names.includes("parsers.ts"));
	const foreign: string[] = [];
	const sources = await Promise.all(
		names.map(async (name) => ({
			name,
			text: await readFile(new URL(name, directory), "utf8"),
		})),
	);
	for (const { name, text } of sources) {
		for (const match of text.matchAll(LOCAL_SPECIFIER)) {
			const specifier = match[2] ?? "";
			const resolved = posix.normalize(posix.join(OWN_DIRECTORY, specifier));
			if (
				resolved.startsWith("connectors/") &&
				!resolved.startsWith(`${OWN_DIRECTORY}/`)
			) {
				foreign.push(`${name}: ${specifier}`);
			}
		}
	}
	assert.deepEqual(foreign, []);
});

test("an event with an empty identity field is unreadable, and public is kept as read", () => {
	const event = {
		id: "1",
		type: "WatchEvent",
		created_at: "2026-01-01T00:00:00Z",
		repo: { name: "sample-user/demo" },
		public: false,
		payload: { action: "started" },
	};
	assert.equal(parseLegacyEventPageItem(event).row?.isPublic, false);
	assert.equal(
		parseLegacyEventPageItem({ ...event, public: true }).row?.isPublic,
		true,
	);
	for (const broken of [
		{ ...event, id: "" },
		{ ...event, type: "" },
		{ ...event, created_at: "" },
		{ ...event, repo: { name: "" } },
	]) {
		assert.deepEqual(parseLegacyEventPageItem(broken), {
			row: null,
			complete: false,
			unreadableFields: ["identity"],
		});
	}
});
