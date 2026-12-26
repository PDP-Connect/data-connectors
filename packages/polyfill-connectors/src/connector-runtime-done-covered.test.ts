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
) {
	const result = await runConnectorProtocolSubprocess({
		allowFailedDone: true,
		env: { PDPP_TEST_KNOWN_DONE_MANIFEST: String(knownManifest) },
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
		},
	});
	const done = result.messages.findLast((message) => message.type === "DONE");
	assert.ok(done, "the run ends with DONE");
	return {
		done: done as unknown as Record<string, unknown>,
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
	const { done, messages, rowKeys } = await doneFor("full_refresh", [
		{ name: "rows", time_range: { until: "2026-02-01T00:00:00Z" } },
	]);
	// The connector also reported on streams that were not asked for.
	assert.deepEqual(
		new Set(messages.map((message) => message.stream)),
		new Set(["rows", undefined]),
	);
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
	assert.deepEqual(rowKeys, []);
});

test("desktop rejects an unknown name in a shipped manifest", async () => {
	const { done } = await doneFor(undefined, [{ name: "unknown" }], true);
	assert.equal(done.status, "failed");
	assert.match(JSON.stringify(done.error), /unknown requested stream: unknown/);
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
