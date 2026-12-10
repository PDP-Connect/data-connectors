// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	type ConnectorSubprocessOptions,
	runConnectorProtocolSubprocess,
} from "./test-harness.ts";

const STREAMS = [
	"rows",
	"empty_proven",
	"empty_unreported",
	"uncovered",
	"skipped",
];

async function doneFor(
	collectionMode: "full_refresh" | undefined,
	streams: ConnectorSubprocessOptions["start"]["scope"]["streams"] = STREAMS.map(
		(name) => ({ name }),
	),
	knownManifest = false,
	recoveryOnly = false,
	noTimeField = false,
	reportFinished = true,
) {
	const result = await runConnectorProtocolSubprocess({
		allowFailedDone: true,
		env: {
			PDPP_TEST_KNOWN_DONE_MANIFEST: String(knownManifest),
			PDPP_TEST_DONE_NO_TIME_FIELD: String(noTimeField),
			PDPP_TEST_REPORT_FINISHED: String(reportFinished),
		},
		cwd: fileURLToPath(new URL("..", import.meta.url)),
		entrypoint: fileURLToPath(
			new URL(
				"./test-fixtures/protocol-subprocess-done-covered.ts",
				import.meta.url,
			),
		),
		start: {
			type: "START",
			scope: { streams },
			...(collectionMode ? { collection_mode: collectionMode } : {}),
			...(recoveryOnly ? { recovery_only: true } : {}),
		},
	});
	const done = result.messages.findLast((message) => message.type === "DONE");
	assert.ok(done, "the run ends with DONE");
	return {
		done: done as unknown as Record<string, unknown>,
		doneLine: result.rawStdout
			.split("\n")
			.findLast((line) => line.startsWith('{"type":"DONE"')),
		messages: result.messages as unknown as Record<string, unknown>[],
		rowKeys: result.messages.flatMap((message) =>
			message.type === "RECORD" && message.stream === "rows"
				? [message.key]
				: [],
		),
	};
}

// The host forwards DONE.covered to the Personal Server, which holds every
// requested stream left out of it.
test("a full-refresh DONE covers only streams with a whole-stream report", async () => {
	const { done } = await doneFor("full_refresh");
	assert.equal(done.status, "succeeded");
	assert.deepEqual(done.covered, ["empty_proven"]);
});

test("an incremental DONE accepts an explicit empty whole-stream report", async () => {
	const { done } = await doneFor(undefined);
	assert.equal(done.status, "succeeded");
	assert.deepEqual(done.covered, ["empty_proven"]);
});

test("a desktop full-refresh DONE cannot clear a time-bounded stream", async () => {
	const { done, rowKeys } = await doneFor("full_refresh", [
		{ name: "rows", time_range: { until: "2026-02-01T00:00:00Z" } },
	]);
	assert.equal(done.status, "succeeded");
	assert.deepEqual(rowKeys, ["r1"]);
	assert.deepEqual(done.covered, []);
});

test("desktop requires a whole report even on an incremental bounded read", async () => {
	const { done, rowKeys } = await doneFor(undefined, [
		{ name: "rows", time_range: { until: "2026-02-01T00:00:00Z" } },
	]);
	assert.deepEqual(rowKeys, ["r1"]);
	assert.deepEqual(done.covered, []);
});

test("desktop rejects a duplicate that would erase a time bound", async () => {
	const { done, rowKeys } = await doneFor("full_refresh", [
		{ name: "rows", time_range: { until: "2026-02-01T00:00:00Z" } },
		{ name: "rows" },
	]);
	assert.equal(done.status, "failed");
	assert.match(JSON.stringify(done.error), /duplicate requested stream/);
	assert.equal(Object.hasOwn(done, "finished"), false);
	assert.deepEqual(rowKeys, []);
});

test("desktop rejects an unknown name in a shipped manifest", async () => {
	const { done } = await doneFor(undefined, [{ name: "unknown" }], true);
	assert.equal(done.status, "failed");
	assert.match(JSON.stringify(done.error), /unknown requested stream: unknown/);
	assert.equal(Object.hasOwn(done, "finished"), false);
});

test("desktop handles shape, contradictory counts and duplicate claims through DONE", async () => {
	const { done } = await doneFor("full_refresh", [
		{ name: "shape_proven" },
		{ name: "bad_counts" },
		{ name: "duplicate_proofs" },
		{ name: "window_receipt" },
	]);
	assert.equal(done.status, "succeeded");
	assert.deepEqual(done.covered, ["shape_proven"]);
});

// A host may read the report itself, not only DONE.covered.
test("desktop never sends a whole-stream report for a time-bounded stream", async () => {
	const { done, messages } = await doneFor("full_refresh", [
		{ name: "empty_proven", time_range: { since: "2026-01-01T00:00:00Z" } },
		{ name: "rows" },
	]);
	assert.equal(done.status, "succeeded");
	assert.deepEqual(done.covered, []);
	const reports = messages.filter(
		(message) =>
			message.type === "DETAIL_COVERAGE" && message.stream === "empty_proven",
	);
	assert.equal(reports.length, 1);
	assert.equal(Object.hasOwn(reports[0] ?? {}, "whole_stream"), false);
});

test("desktop keeps the whole-stream report for an unbounded stream", async () => {
	const { done, messages } = await doneFor("full_refresh", [
		{ name: "empty_proven" },
	]);
	assert.deepEqual(done.covered, ["empty_proven"]);
	const report = messages.find(
		(message) =>
			message.type === "DETAIL_COVERAGE" && message.stream === "empty_proven",
	);
	assert.equal(report?.whole_stream, true);
});

test("a declaration does not implicitly opt in or change the old DONE bytes", async () => {
	const { done, doneLine } = await doneFor(
		undefined,
		undefined,
		false,
		false,
		false,
		false,
	);
	assert.equal(Object.hasOwn(done, "finished"), false);
	assert.equal(
		doneLine,
		'{"type":"DONE","status":"succeeded","records_emitted":3,"covered":["empty_proven"]}',
	);
});

test("a non-opted-in early success keeps the old DONE bytes", async () => {
	const { done, doneLine } = await doneFor(
		undefined,
		[{ name: "rows", time_range: { until: "2026-02-01T00:00:00Z" } }],
		false,
		false,
		true,
		false,
	);
	assert.equal(Object.hasOwn(done, "finished"), false);
	assert.equal(
		doneLine,
		'{"type":"DONE","status":"succeeded","records_emitted":0,"covered":[]}',
	);
});

test("succeeded DONE separates declared natural ends from legacy coverage", async () => {
	const { done } = await doneFor("full_refresh");
	assert.equal(done.status, "succeeded");
	assert.deepEqual(done.covered, ["empty_proven"]);
	assert.deepEqual(done.finished, ["rows"]);
});

test("succeeded DONE excludes late detail gaps and collection or retryable skips", async () => {
	const { done, messages } = await doneFor(undefined, [
		...STREAMS.map((name) => ({ name })),
		{ name: "late_gap" },
		{ name: "backlog" },
		{ name: "retry_skip" },
	]);
	assert.equal(done.status, "succeeded");
	assert.deepEqual(done.covered, ["empty_proven"]);
	assert.deepEqual(done.finished, ["rows"]);
	assert.ok(
		messages.some(
			(msg) => msg.type === "DETAIL_GAP" && msg.stream === "late_gap",
		),
	);
	assert.ok(
		messages.some(
			(msg) =>
				msg.type === "SKIP_RESULT" &&
				msg.reason === "stream_collection_deferred",
		),
	);
	assert.ok(
		messages.some(
			(msg) => msg.type === "SKIP_RESULT" && msg.stream === "retry_skip",
		),
	);
});

test("succeeded DONE states none finished after a bounded or recovery-only run", async () => {
	const bounded = await doneFor(undefined, [
		{ name: "rows", time_range: { until: "2026-02-01T00:00:00Z" } },
	]);
	assert.equal(bounded.done.status, "succeeded");
	assert.deepEqual(bounded.done.covered, []);
	assert.deepEqual(bounded.done.finished, []);

	const recovery = await doneFor(undefined, undefined, false, true);
	assert.equal(recovery.done.status, "succeeded");
	assert.deepEqual(recovery.done.covered, []);
	assert.deepEqual(recovery.done.finished, []);
});

test("succeeded DONE explicitly has no finished streams when no declarations qualify", async () => {
	const { done } = await doneFor(undefined, [{ name: "empty_proven" }]);
	assert.equal(done.status, "succeeded");
	assert.deepEqual(done.covered, ["empty_proven"]);
	assert.deepEqual(done.finished, []);
});

test("a reported stream failure yields failed DONE without finished or an explicit connector skip", async () => {
	const { done, messages } = await doneFor(undefined, [
		{ name: "reported_failure" },
	]);
	assert.equal(done.status, "failed");
	assert.equal(Object.hasOwn(done, "finished"), false);
	assert.ok(
		messages.some(
			(message) =>
				message.type === "SKIP_RESULT" &&
				message.stream === "reported_failure" &&
				message.reason === "stream_collection_failed",
		),
		"the runtime supplies the failure receipt",
	);
});

test("failed DONE omits finished even after a connector declared an end", async () => {
	const { done } = await doneFor("full_refresh", [
		{ name: "terminal_failure" },
	]);
	assert.equal(done.status, "failed");
	assert.match(JSON.stringify(done.error), /synthetic fixture failure/);
	assert.equal(Object.hasOwn(done, "covered"), false);
	assert.equal(Object.hasOwn(done, "finished"), false);
});

test("early success when every scope is withheld explicitly finishes nothing", async () => {
	const { done, messages } = await doneFor(
		undefined,
		[{ name: "rows", time_range: { until: "2026-02-01T00:00:00Z" } }],
		false,
		false,
		true,
	);
	assert.equal(done.status, "succeeded");
	assert.equal(done.records_emitted, 0);
	assert.deepEqual(done.covered, []);
	assert.deepEqual(done.finished, []);
	assert.ok(
		messages.some(
			(msg) =>
				msg.type === "SKIP_RESULT" && msg.reason === "scope_not_supported",
		),
	);
});
