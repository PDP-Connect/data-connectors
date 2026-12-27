// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

// Importing the CLI would start its stdin runner; isolate the exact photo loop.
const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
const start = source.indexOf("async function emitPhotos(");
const end = source.indexOf("\n/**", start);
assert.ok(start >= 0 && end > start);
const emitPhotos = runInNewContext(
	stripTypeScriptTypes(source.slice(start, end)) + "\nemitPhotos",
	{
		Buffer,
		DETAIL_FIELDS: [],
		MAX_REPLACEMENT_BYTES: 1_000_000,
		REPORTED_UPLOADS_MAX: 20,
		makeBlobUploadGapReporter: () => async () => {},
		trackReplacements: (run: {
			emitRecord: (stream: string, record: unknown) => Promise<void>;
		}) => ({
			emitRecord: (record: unknown) => run.emitRecord("photos", record),
			replace: async () => false,
		}),
		validateRecord: () => ({ ok: true }),
		buildPhotoRecordForFile: async ({ time }: { time: string | null }) =>
			time === null
				? null
				: { record: { event_time: time }, retryableUpload: false },
	},
);

test("reports photos with no date and imports photos at or before the saved cursor", async () => {
	const since = "2026-01-02T00:00:00.000Z";
	const newer = "2026-01-03T00:00:00.000Z";
	const events: Record<string, unknown>[] = [];
	const records: Record<string, unknown>[] = [];
	const result = await emitPhotos(
		{
			emit: async (event: Record<string, unknown>) => {
				events.push(event);
			},
			emitRecord: async (_stream: string, record: Record<string, unknown>) => {
				records.push(record);
			},
		},
		[{ time: null }, { time: "2026-01-01T00:00:00.000Z" }, { time: newer }],
		new Map(),
		since,
		new Set(),
		{},
	);
	assert.equal(result.latest, newer);
	assert.equal(records.length, 2);
	assert.equal(records[0]?.event_time, "2026-01-01T00:00:00.000Z");
	assert.equal(records[1]?.event_time, newer);
	// The caller tells it as progress: a skip would cost the stream its STATE.
	assert.deepEqual(events, []);
	assert.equal(result.missingTimeCount, 1);
});
