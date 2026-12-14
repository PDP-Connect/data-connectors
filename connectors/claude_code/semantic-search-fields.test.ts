// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { manifestPath } from "../../packages/polyfill-connectors/src/connector-paths.ts";

/**
 * Semantic (embedding) search is limited to text a person searches for. Tool
 * output stays findable by exact words through `lexical_fields`.
 */

interface ManifestStream {
	name: string;
	query?: {
		search?: { lexical_fields?: string[]; semantic_fields?: string[] };
	};
	schema: { properties: Record<string, { description?: string }> };
}

function stream(name: string): ManifestStream {
	const manifest = JSON.parse(
		readFileSync(manifestPath("claude_code"), "utf8"),
	) as { streams: ManifestStream[] };
	const found = manifest.streams.find((s) => s.name === name);
	assert.ok(found, `stream ${name} exists`);
	return found;
}

test("claude_code messages: only prose is searched by meaning; content stays lexical", () => {
	const messages = stream("messages");
	assert.deepEqual(messages.query?.search?.semantic_fields, ["prose"]);
	assert.ok(messages.query?.search?.lexical_fields?.includes("content"));
	assert.ok(messages.schema.properties.prose?.description);
});

test("claude_code attachments: content_preview is lexical only", () => {
	const search = stream("attachments").query?.search;
	assert.equal(search?.semantic_fields, undefined);
	assert.ok(search?.lexical_fields?.includes("content_preview"));
});
