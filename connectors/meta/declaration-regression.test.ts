// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

interface Stream {
	name: string;
	primary_key: string[];
	schema: { required: string[]; properties: Record<string, { type?: string | string[] }> };
}

test("meta declaration input keeps every primary-key field required and string-only", () => {
	const { streams } = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")) as { streams: Stream[] };
	const fixed = streams.find((stream) => stream.name === "post_likes");
	assert.ok(fixed, "expected published post_likes stream");
	assert.deepEqual(fixed.primary_key, ["post_id", "liker_ordinal"]);
	for (const stream of streams) {
		for (const field of stream.primary_key) {
			assert.equal(stream.schema.properties[field]?.type, "string", `${stream.name}.${field}`);
			assert.ok(stream.schema.required.includes(field), `${stream.name}.${field} must be required`);
		}
	}
});
