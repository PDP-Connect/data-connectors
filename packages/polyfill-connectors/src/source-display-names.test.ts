// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import test from "node:test";
import { manifestFileNames, manifestPath } from "./connector-paths.ts";

interface SourceNameManifest {
	source?: { display?: { name?: string } };
}

function sourceName(connector: string): string | undefined {
	const manifest = JSON.parse(
		readFileSync(manifestPath(connector), "utf8"),
	) as SourceNameManifest;
	return manifest.source?.display?.name;
}

// The service a person connects is named by the service, not by the way the
// data arrives. The app adds the way on its own line, so a qualifier in the
// name would show twice.
test("source names say the service, not the way the data arrives", () => {
	assert.equal(sourceName("coros_browser"), "COROS");
	assert.equal(sourceName("twitter_archive"), "X");
	assert.equal(sourceName("ical"), "iCal");
});

test("COROS and iCal name exactly one connector each", () => {
	const owners = new Map<string, string[]>();
	for (const file of manifestFileNames()) {
		const connector = file.replace(/\.json$/, "");
		const name = sourceName(connector);
		if (name) {
			owners.set(name, [...(owners.get(name) ?? []), connector]);
		}
	}
	assert.deepEqual(owners.get("COROS"), ["coros_browser"]);
	assert.deepEqual(owners.get("iCal"), ["ical"]);
});
