// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { posix } from "node:path";
import test from "node:test";

// The publish version check hashes every file a connector imports
// (scripts/connector-artifact-inputs.mjs). Files imported from
// connectors/slack, which is held from publishing
// (scripts/connector-publish-allowlist.mjs), made any edit to them require a
// slack-browser release, including edits that changed no shipped byte. Tests
// may import the archive profile (archive-parity.test.ts does); they are not
// artifact inputs.
const LOCAL_SPECIFIER =
	/(?:\bfrom\s*|\bimport\s*\(\s*|^\s*import\s*)(["'])(\.{1,2}\/[^"']*)\1/gmu;
const OWN_DIRECTORY = "connectors/slack_browser";

test("slack_browser sources import no other connector's files", async () => {
	const directory = new URL("./", import.meta.url);
	const names = (await readdir(directory)).filter(
		(name) => name.endsWith(".ts") && !name.endsWith(".test.ts"),
	);
	assert.ok(names.includes("parsers.ts"));
	assert.ok(names.includes("schemas.ts"));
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
