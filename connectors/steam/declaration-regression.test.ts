// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

interface Stream {
	name: string;
	consent_time_field?: string;
	schema: { properties: Record<string, { type?: string | string[]; format?: string }> };
}

test("Steam bounded access points to emitted RFC 3339 strings, not legacy epoch values", () => {
	const { streams } = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")) as { streams: Stream[] };
	const owned = streams.find((stream) => stream.name === "owned_games");
	const friends = streams.find((stream) => stream.name === "friends");
	const recent = streams.find((stream) => stream.name === "recently_played_games");
	assert.ok(owned && friends && recent);
	assert.equal(owned.consent_time_field, "last_played_at");
	assert.equal(friends.consent_time_field, "friend_since_at");
	assert.equal(recent.consent_time_field, undefined, "Steam's recently played response does not reliably supply a play time");
	for (const [stream, field] of [[owned, "last_played_at"], [friends, "friend_since_at"]] as const) {
		const schema = stream.schema.properties[field];
		assert.ok(schema, `${stream.name}.${field} must be top-level`);
		assert.deepEqual(schema.type, ["string", "null"]);
		assert.equal(schema.format, "date-time");
	}
});
