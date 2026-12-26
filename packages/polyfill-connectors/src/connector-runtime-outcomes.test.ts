// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What a connector says about one item, and whether the host may move the
 * stream's position past it: nothing was lost (PROGRESS), one item was not read
 * (DETAIL_GAP, or a plain skip for a host that does not store it), and the end
 * of the run.
 */

import assert from "node:assert/strict";
import test from "node:test";
import type {
	EmittedMessage,
	RecordData,
	ValidateRecord,
} from "@pdpp/connector-protocol/connector-runtime-protocol";
import {
	buildDetailGap,
	type ItemNotRead,
	itemNotRead,
	makeEmitRecord,
} from "./connector-runtime.ts";
import { openFingerprintCursor } from "./fingerprint-cursor.ts";
import { appliesConditionalRecords, storedGapReasons } from "./gap-reasons.ts";

const SERVER_NEXT = { detail_gap_reasons: ["connector_transform_failed"] };
const SECRET = "text of the person";

function emitter(validateRecord: ValidateRecord, start: object = {}) {
	const messages: EmittedMessage[] = [];
	const { emit, counters } = makeEmitRecord({
		requested: new Map([["events", { name: "events" }]]),
		emit: async (message) => {
			messages.push(message);
		},
		emittedAt: "2026-05-03T00:00:00.000Z",
		validateRecord,
		isTombstone: undefined,
		timeRangeFieldFor: () => null,
		storedGaps: storedGapReasons(start),
	});
	return { counters, emit, messages };
}

const refuse: ValidateRecord = () => ({
	ok: false,
	issues: [{ path: "size", message: "expected number" }],
});

const unknownKind: ValidateRecord = (_stream, data) => ({
	ok: true,
	data,
	anomalies: [{ path: "kind", value: data.kind, expected: ["a"] }],
});

test("a kept row with an unknown value is progress, so the position can move", async () => {
	const { counters, emit, messages } = emitter(unknownKind);
	await emit("events", { id: "1", kind: "new" });
	assert.deepEqual(
		messages.map((m) => m.type),
		["PROGRESS", "RECORD"],
	);
	const [report] = messages;
	assert.ok(report?.type === "PROGRESS");
	assert.equal(report.stream, "events");
	assert.match(report.message, /kind = "new"/);
	assert.equal(counters.totalAnomalous, 1);
});

test("the same unknown value is reported once, and a long one is cut", async () => {
	const { counters, emit, messages } = emitter(unknownKind);
	const row = (id: string, kind: string): RecordData => ({ id, kind });
	await emit("events", row("1", "new"));
	await emit("events", row("2", "new"));
	await emit("events", row("3", "x".repeat(500)));
	const reports = messages.filter((m) => m.type === "PROGRESS");
	assert.equal(reports.length, 2);
	assert.ok((reports[1]?.message.length ?? 0) < 200);
	assert.equal(counters.totalAnomalous, 3);
	assert.equal(messages.filter((m) => m.type === "RECORD").length, 3);
});

test("a refused row is a stored gap without the row, on a host that stores the reason", async () => {
	const { counters, emit, messages } = emitter(refuse, SERVER_NEXT);
	await emit("events", { id: "1", size: "big", text: SECRET });
	assert.equal(messages.length, 1);
	const gap = messages[0] as unknown as Record<string, unknown>;
	assert.equal(gap.type, "DETAIL_GAP");
	assert.equal(gap.reason, "connector_transform_failed");
	assert.equal(gap.retryable, true);
	assert.equal(gap.record_key, "1");
	assert.equal(JSON.stringify(gap).includes(SECRET), false);
	assert.equal(counters.totalSkipped, 1);
});

for (const [host, start] of [
	["the desktop app and the local collector", {}],
	["an older server", { detail_gaps: [] }],
	["server 2.6", { detail_gaps: [], protocol_capabilities: [] }],
] as const) {
	test(`a refused row is a plain skip without the row on ${host}`, async () => {
		const { emit, messages } = emitter(refuse, start);
		await emit("events", { id: "1", size: "big" });
		assert.deepEqual(messages, [
			{
				type: "SKIP_RESULT",
				stream: "events",
				reason: "shape_check_failed",
				message: "size: expected number",
				diagnostics: {
					issues: [{ path: "size", message: "expected number" }],
				},
			},
		]);
	});
}

test("a refused row is sent again by the next run, not remembered as delivered", async () => {
	const refused = { id: "1", size: "big" };
	const accepted = { id: "2", size: 2 };
	const cursor = openFingerprintCursor(null);
	const { emit } = emitter(
		(stream, data) =>
			data.id === "1" ? refuse(stream, data) : { ok: true, data },
		SERVER_NEXT,
	);
	assert.equal(cursor.shouldEmit(refused), true);
	await emit("events", refused);
	assert.equal(cursor.shouldEmit(accepted), true);
	await emit("events", accepted);
	const next = openFingerprintCursor({ fingerprints: cursor.toState() });
	assert.equal(next.shouldEmit(refused), true);
	assert.equal(next.shouldEmit(accepted), false);
});

test("each host stores only the gap reasons it is known to accept", () => {
	const transport = [
		"rate_limited",
		"retry_exhausted",
		"temporary_unavailable",
		"upstream_pressure",
	];
	const stored = (start: object) => [...storedGapReasons(start)].sort();
	assert.deepEqual(stored({ type: "START" }), []);
	// The collector can send its capabilities, and refuses every gap.
	assert.deepEqual(stored({ protocol_capabilities: ["OBSERVATION"] }), []);
	assert.deepEqual(stored({ detail_gaps: [] }), transport);
	assert.deepEqual(stored({ detail_gaps: [], protocol_capabilities: [] }), [
		"rate_limited",
		"retry_exhausted",
		"source_unrepresentable",
		"temporary_unavailable",
		"upstream_pressure",
	]);
	assert.deepEqual(
		stored({ detail_gaps: [], detail_gap_reasons: ["rate_limited", 1] }),
		["rate_limited"],
	);
});

test("a permanent gap is not retryable, and every other gap is", () => {
	const gap = { stream: "files", recordKey: "f1", locator: { kind: "file" } };
	assert.equal(
		buildDetailGap({ ...gap, reason: "source_unrepresentable" }).retryable,
		false,
	);
	assert.equal(
		buildDetailGap({ ...gap, reason: "rate_limited" }).retryable,
		true,
	);
});

test("one item that can never be read is a permanent gap, or the connector's own skip", () => {
	const item: ItemNotRead = {
		stream: "files",
		recordKey: "f1",
		parentStream: "messages",
		reason: "source_unrepresentable",
		message: "The source deleted this file.",
		locator: { kind: "file", file_id: "f1" },
		otherwise: {
			reason: "file_gone",
			recovery_hint: { action: "none", retryable: false },
		},
	};
	assert.deepEqual(itemNotRead(item, new Set(["source_unrepresentable"])), {
		type: "DETAIL_GAP",
		stream: "files",
		parent_stream: "messages",
		record_key: "f1",
		status: "pending",
		reason: "source_unrepresentable",
		retryable: false,
		reference_only: true,
		detail_locator: { kind: "file", file_id: "f1" },
		detail: { class: "file_gone" },
		last_error: {
			class: "file_gone",
			message: "The source deleted this file.",
		},
	});
	assert.deepEqual(itemNotRead(item, new Set()), {
		type: "SKIP_RESULT",
		stream: "files",
		reason: "file_gone",
		message: "The source deleted this file.",
		recovery_hint: { action: "none", retryable: false },
	});
});

test("only a host that lists CONDITIONAL_RECORDS is told what is incomplete", () => {
	const applies = (protocol_capabilities?: unknown) =>
		appliesConditionalRecords({ protocol_capabilities });
	assert.equal(applies(["OBSERVATION", "CONDITIONAL_RECORDS"]), true);
	assert.equal(applies(["OBSERVATION"]), false);
	assert.equal(applies("CONDITIONAL_RECORDS"), false);
	assert.equal(applies(), false);
});
