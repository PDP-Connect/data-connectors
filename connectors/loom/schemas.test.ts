// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Schema tests for the Loom connector.
 *
 * IMPORTANT: loom/index.ts does not yet emit any RECORD (Apollo extraction is
 * deferred; it emits SKIP_RESULT). So unlike the other Lane A connectors, these
 * fixtures are NOT parser-derived — they are records shaped to the connector's
 * MANIFEST stream contract (manifests/loom.json). They prove the schema accepts
 * the declared contract and rejects representative drift, so the first real emit
 * is shape-checked. Whoever wires extraction MUST replace these with
 * fixture-proven records and tighten the id shapes.
 */

import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { transcriptsSchema, validateRecord, videosSchema } from "./schemas.ts";

// Manifest-contract-shaped video record (videos stream).
const VIDEO_RECORD = {
	id: "abc123def456",
	title: "Sprint demo",
	description: "Walkthrough of the new dashboard.",
	duration_seconds: 312,
	view_count: 7,
	created_at: "2024-06-05T13:45:22.000Z",
	share_url: "https://www.loom.com/share/abc123def456",
	has_transcript: true,
};

// Manifest-contract-shaped transcript record (transcripts stream).
const TRANSCRIPT_RECORD = {
	id: "abc123def456:transcript",
	video_id: "abc123def456",
	text: "Hi everyone, today I'll walk through the new dashboard...",
};

test("videos schema accepts a contract-shaped record", () => {
	const result = videosSchema.safeParse(VIDEO_RECORD);
	assert.ok(result.success, JSON.stringify(result.error?.issues));
});

test("videos schema accepts a minimal record (only id, rest null)", () => {
	const result = videosSchema.safeParse({
		id: "abc123def456",
		title: null,
		description: null,
		duration_seconds: null,
		view_count: null,
		created_at: null,
		share_url: null,
		has_transcript: null,
	});
	assert.ok(result.success, JSON.stringify(result.error?.issues));
});

test("video title length matches the declared 1,000 character cap", () => {
	assert.equal(
		videosSchema.safeParse({ ...VIDEO_RECORD, title: "a".repeat(1000) })
			.success,
		true,
	);
	const rejected = videosSchema.safeParse({
		...VIDEO_RECORD,
		title: "a".repeat(1001),
	});
	assert.equal(rejected.success, false);
	if (!rejected.success)
		assert.deepEqual(
			rejected.error.issues.map((issue) => issue.path),
			[["title"]],
		);
});

test("unknown video duration is nullable, but the field cannot be omitted", () => {
	assert.equal(
		videosSchema.safeParse({ ...VIDEO_RECORD, duration_seconds: null }).success,
		true,
	);
	const { duration_seconds: _duration, ...missingDuration } = VIDEO_RECORD;
	const rejected = videosSchema.safeParse(missingDuration);
	assert.equal(rejected.success, false);
	if (!rejected.success)
		assert.deepEqual(
			rejected.error.issues.map((issue) => issue.path),
			[["duration_seconds"]],
		);
});

test("transcripts schema accepts a contract-shaped record", () => {
	const result = transcriptsSchema.safeParse(TRANSCRIPT_RECORD);
	assert.ok(result.success, JSON.stringify(result.error?.issues));
});

test("videos schema rejects a fractional duration but accepts zero", () => {
	const row = { ...VIDEO_RECORD, share_url: null, duration_seconds: 1.5 };
	const result = videosSchema.safeParse(row);
	assert.equal(result.success, false);
	assert.equal(result.error?.issues[0]?.path[0], "duration_seconds");
	assert.equal(
		videosSchema.safeParse({ ...row, duration_seconds: 0 }).success,
		true,
	);
});

test("videos schema distinguishes a missing view count from an explicit null", () => {
	const row: Partial<typeof VIDEO_RECORD> = { ...VIDEO_RECORD };
	delete row.view_count;
	delete row.share_url;
	const result = videosSchema.safeParse({ ...row, share_url: null });
	assert.equal(result.success, false);
	assert.equal(result.error?.issues[0]?.path[0], "view_count");
	assert.equal(
		videosSchema.safeParse({ ...row, share_url: null, view_count: null })
			.success,
		true,
	);
});

test("videos schema rejects a negative view_count", () => {
	assert.equal(
		videosSchema.safeParse({ ...VIDEO_RECORD, view_count: -1 }).success,
		false,
	);
});

test("videos schema preserves explicit zero duration and view count", () => {
	const parsed = videosSchema.parse({
		...VIDEO_RECORD,
		duration_seconds: 0,
		view_count: 0,
	});
	assert.equal(parsed.duration_seconds, 0);
	assert.equal(parsed.view_count, 0);
});

test("videos schema rejects fractional duration rather than rounding it", () => {
	assert.equal(
		videosSchema.safeParse({ ...VIDEO_RECORD, duration_seconds: 1.5 }).success,
		false,
	);
});

test("videos schema rejects a non-URL share_url", () => {
	assert.equal(
		videosSchema.safeParse({ ...VIDEO_RECORD, share_url: "not a url" }).success,
		false,
	);
});

test("video duration rejects fractional seconds at the duration field", () => {
	const result = videosSchema.safeParse({
		...VIDEO_RECORD,
		duration_seconds: 1.5,
	});
	assert.equal(result.success, false);
	assert.deepEqual(
		result.error?.issues.map((issue) => issue.path),
		[["duration_seconds"]],
	);
	assert.equal(
		videosSchema.safeParse({ ...VIDEO_RECORD, duration_seconds: 0 }).success,
		true,
	);
});

test("a transcript must identify the video it belongs to", () => {
	const { video_id: _, ...unlinked } = TRANSCRIPT_RECORD;
	const result = transcriptsSchema.safeParse(unlinked);
	assert.equal(result.success, false);
	assert.deepEqual(
		result.error?.issues.map((issue) => issue.path),
		[["video_id"]],
	);
	assert.equal(transcriptsSchema.safeParse(TRANSCRIPT_RECORD).success, true);
});

test("validateRecord routes both streams and passes unknown streams through", () => {
	assert.equal(validateRecord("videos", VIDEO_RECORD).ok, true);
	assert.equal(validateRecord("transcripts", TRANSCRIPT_RECORD).ok, true);
	assert.equal(validateRecord("unknown_stream", { x: 1 }).ok, true);
});

test("videos schema distinguishes an unknown count from zero and rejects fractional counts", () => {
	for (const view_count of [null, 0]) {
		assert.equal(
			videosSchema.safeParse({ ...VIDEO_RECORD, view_count }).success,
			true,
		);
	}
	assert.equal(
		videosSchema.safeParse({ ...VIDEO_RECORD, view_count: 0.5 }).success,
		false,
	);
});

test("transcripts schema requires a nonempty bounded video reference even with no text", () => {
	const record = {
		id: "fixture-transcript",
		video_id: "v".repeat(128),
		text: null,
	};
	assert.equal(transcriptsSchema.safeParse(record).success, true);
	for (const video_id of ["", "v".repeat(129)]) {
		assert.equal(
			transcriptsSchema.safeParse({ ...record, video_id }).success,
			false,
		);
	}
});

test("navigation failure never claims a reachable session", async () => {
	const key = Symbol.for("loom-test-capture");
	type Collect = (context: unknown) => Promise<void>;
	const globals = globalThis as typeof globalThis & Record<symbol, Collect | undefined>;
	const runtime = 'export const politeDelay = async () => {}; export function runConnector(options) { globalThis[Symbol.for("loom-test-capture")] = options.collect; }';
	const hooks = registerHooks({
		resolve(specifier, context, nextResolve) {
			if (context.parentURL === new URL("./index.ts", import.meta.url).href &&
				specifier.endsWith("/connector-runtime.ts")) {
				return { url: "data:text/javascript," + encodeURIComponent(runtime), shortCircuit: true };
			}
			return nextResolve(specifier, context);
		},
	});
	let collect: Collect | undefined;
	try {
		await import("./index.ts");
		collect = globals[key];
	} finally {
		hooks.deregister();
		delete globals[key];
	}
	assert.ok(collect);
	const emitted: { type?: string; reason?: string }[] = [];
	const emit = async (row: { type?: string; reason?: string }) => { emitted.push(row); };
	await assert.rejects(
		collect({ page: { goto: async () => { throw new Error("synthetic browser details"); } }, emit }),
		{ message: "loom_navigation_failed" },
	);
	assert.equal(emitted.length, 0);
	await collect({ page: { goto: async () => null }, emit });
	assert.equal(emitted.length, 1);
	assert.equal(emitted[0]?.type, "SKIP_RESULT");
	assert.equal(emitted[0]?.reason, "loom_apollo_wiring_pending");
});
