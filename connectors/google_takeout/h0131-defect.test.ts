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
		makeBlobUploadGapReporter: () => async () => {},
		buildPhotoRecordForFile: async ({ time }: { time: string | null }) =>
			time === null ? null : { event_time: time },
	},
);

test("emits dated photos at or before the cursor and reports only missing dates", async () => {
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
		1024,
	);
	assert.equal(result.latest, newer);
	assert.equal(records.length, 2);
	assert.deepEqual(
		records.map((record) => record.event_time),
		["2026-01-01T00:00:00.000Z", newer],
	);
	assert.equal(events.length, 1);
	assert.equal(events[0]?.type, "SKIP_RESULT");
	assert.equal(events[0]?.reason, "photo_event_time_missing");
	assert.deepEqual(JSON.parse(JSON.stringify(events[0]?.diagnostics)), {
		missing_time_count: 1,
	});
});

async function runEmitPhotos(
	previousCursor: string | undefined,
	times: (string | null)[],
) {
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
		times.map((time) => ({ time })),
		new Map(),
		previousCursor,
		1024,
	);
	return { events, records, result };
}

test("cursor never moves backward when all photos predate it", async () => {
	const since = "2026-02-01T00:00:00.000Z";
	const { events, records, result } = await runEmitPhotos(since, [
		"2026-01-01T00:00:00.000Z",
	]);
	assert.equal(records.length, 1);
	assert.equal(records[0]?.event_time, "2026-01-01T00:00:00.000Z");
	assert.equal(events.length, 0);
	assert.equal(result.latest, since);
});

test("without a cursor, emits every dated photo and latest is the newer", async () => {
	const { events, records, result } = await runEmitPhotos(undefined, [
		"2026-01-01T00:00:00.000Z",
		"2026-01-03T00:00:00.000Z",
	]);
	assert.equal(records.length, 2);
	assert.equal(events.length, 0);
	assert.equal(result.latest, "2026-01-03T00:00:00.000Z");
});
