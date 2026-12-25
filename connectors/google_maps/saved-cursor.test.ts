// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
const normalize = source.indexOf("\nfunction normalizePersistedCursor(");
const start =
	normalize < 0 ? source.indexOf("\nasync function loadExports(") : normalize;
const end = source.indexOf("\nasync function finishPoints(", start);
assert.ok(start >= 0 && end > start);
const collector =
	stripTypeScriptTypes(source.slice(start, end)) + "\nloadExports";

test("a malformed saved cursor cannot suppress valid Google Maps rows or survive the import", async () => {
	const emitted: string[] = [];
	const timestamp = "2024-01-01T00:00:00.000Z";
	const load = runInNewContext(collector, {
		discoverTimelineFiles: async () => ({
			complete: true,
			files: ["synthetic-timeline.json"],
		}),
		connectorDiagnostic: () => {},
		createHash,
		createReadStream: () => [Buffer.from("synthetic export")],
		streamTimelineFile: async ({
			pointSince,
			segmentSince,
			summary,
		}: {
			pointSince?: string;
			segmentSince?: string;
			summary: { latestPoint?: string; latestSegment?: string };
		}) => {
			if (!pointSince || timestamp > pointSince) {
				emitted.push("point");
				summary.latestPoint = timestamp;
			}
			if (!segmentSince || timestamp > segmentSince) {
				emitted.push("segment");
				summary.latestSegment = timestamp;
			}
		},
	});
	const ctx = {
		requested: new Set(["timeline_points", "timeline_segments"]),
		progress: async () => {},
	};
	const corrupt = await load(ctx, "synthetic", {
		timeline_points: { last_timestamp: "zzz-unrecognized" },
		timeline_segments: { last_start_time: "9999-02-31T00:00:00.000Z" },
	});
	assert.deepEqual(emitted, ["point", "segment"]);
	assert.equal(corrupt.latestPoint, timestamp);
	assert.equal(corrupt.latestSegment, timestamp);
	emitted.length = 0;
	const known = await load(ctx, "synthetic", {
		timeline_points: {
			last_timestamp: timestamp,
			file_hashes: [...corrupt.fileHashes],
		},
		timeline_segments: {
			last_start_time: timestamp,
			file_hashes: [...corrupt.fileHashes],
		},
	});
	assert.deepEqual(emitted, []);
	assert.equal(known.latestPoint, timestamp);
	assert.equal(known.latestSegment, timestamp);
});

test("equal-age exports choose per-entry date then stable newer-seen priority", async () => {
	const date = (day: string) => `2024-01-${day}T00:00:00.000Z`;
	const old = [
		{ id: "entry", start_time: date("01"), end_time: date("04") },
		{ id: "tie", start_time: date("01"), end_time: date("02") },
		{ id: "latest", start_time: date("10"), end_time: date("10") },
	];
	const newer = [
		{ id: "entry", start_time: date("01"), end_time: date("03") },
		{ id: "tie", start_time: date("01"), end_time: date("02") },
		{ id: "latest", start_time: date("10"), end_time: date("10") },
	];
	const files = new Map([["a", old], ["z", newer]]);
	const hash = (rows: unknown) => createHash("sha256").update("2").update(JSON.stringify(rows)).digest("hex");
	const order = runInNewContext(stripTypeScriptTypes(source.slice(start, end)) + "\norderTimelineFiles", {
		createHash,
		createReadStream: (file: string) => [Buffer.from(JSON.stringify(files.get(file)))],
		streamGoogleMapsExport: async (file: string, cb: (event: unknown) => Promise<void>) => {
			for (const row of files.get(file) ?? []) await cb({ kind: "record", value: row });
		},
		parseGoogleMapsExportElement: (_format: unknown, value: unknown) => ({ points: [], segments: [value] }),
		validateRecord: () => ({ ok: true }),
	});
	// Metadata only: the real decoder and host integration are tested separately.
	const selected = await order(["a", "z"], new Set([hash(old)]));
	assert.equal(selected.segments.get("entry"), "a", "newer date inside entry wins");
	assert.equal(selected.segments.get("tie"), "z", "newly seen artifact wins exact ties");
	files.set("a", newer);
	files.set("z", old);
	const repeated = await order(["z", "a"], new Set([hash(newer), hash(old)]));
	assert.equal(repeated.segments.get("entry"), "z");
	assert.equal(repeated.segments.get("tie"), "a");
});
