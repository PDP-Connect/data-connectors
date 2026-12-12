// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The runtime keys a record by `String(data.id)` unless the connector names
 * its key fields, and a Personal Server rejects a record whose key disagrees
 * with the manifest `primary_key`. Every stream whose primary key is not `id`
 * alone must be declared.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { META_RECORD_KEY_FIELDS } from "./index.ts";
import { followingRecord, postLikeRecords, postRecord } from "./parsers.ts";
import { validateRecord } from "./schemas.ts";

const manifest = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as {
	streams: {
		name: string;
		primary_key: string[];
		schema: { properties: Record<string, { type: unknown }> };
	}[];
};

test("profile enrichment does not certify missing counts as zero", async () => {
	const { profileEnrichmentIsComplete } = await import("./parsers.ts");
	const profile = {
		id: "123",
		username: "synthetic",
		follower_count: 0,
		following_count: 0,
		media_count: 0,
		is_verified: false,
	};
	assert.equal(profileEnrichmentIsComplete(profile), true);
	assert.equal(
		profileEnrichmentIsComplete({ ...profile, media_count: null }),
		false,
	);
});

test("profile counts retain valid siblings when one count is unreadable", async () => {
	const { profileCountsFromGraphQL } = await import("./parsers.ts");
	assert.deepEqual(
		profileCountsFromGraphQL({
			data: {
				user: { follower_count: 0, following_count: -1, media_count: 2 },
			},
		}),
		{ follower_count: 0, following_count: null, post_count: 2 },
	);
});

test("the runtime key fields are the manifest primary keys that are not id alone", () => {
	const expected = Object.fromEntries(
		manifest.streams
			.filter((stream) => stream.primary_key.join() !== "id")
			.map((stream) => [stream.name, stream.primary_key]),
	);
	assert.deepEqual(META_RECORD_KEY_FIELDS, expected);
});

test("post rows without any identity do not produce a record key", () => {
	assert.equal(
		postRecord({ node: { caption: { text: "Synthetic caption" } } }),
		null,
	);
	assert.equal(
		postRecord({ node: { pk: "fixture-post" } })?.id,
		"fixture-post",
	);
});

test("following rows need both an identity and a visible username", () => {
	assert.equal(followingRecord({ username: "fixture-user" }), null);
	assert.equal(followingRecord({ id: "fixture-id" }), null);
	assert.equal(
		followingRecord({ id: "fixture-id", username: "fixture-user" })?.id,
		"fixture-id",
	);
});

test("post_likes emitted key fields are strings matching the declaration", () => {
	const stream = manifest.streams.find((s) => s.name === "post_likes");
	assert.ok(stream);
	for (const field of stream.primary_key) {
		assert.equal(stream.schema.properties[field]?.type, "string", field);
	}
	const records = postLikeRecords({
		node: {
			id: "post1",
			facepile_top_likers: [
				{ id: "u1", username: "alice" },
				{ id: "u2", username: "bob" },
			],
		},
	});
	assert.deepEqual(
		records.map((record) => record.liker_ordinal),
		["0", "1"],
	);
	for (const record of records) {
		assert.equal(typeof record.liker_ordinal, "string");
		assert.equal(validateRecord("post_likes", record).ok, true);
	}
});
