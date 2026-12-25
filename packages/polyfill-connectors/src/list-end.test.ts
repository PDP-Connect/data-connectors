// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { type ListEnd, unprovenListSkip } from "./list-end.ts";
import { portableUnprovenEnumerationSkip } from "./unproven-enumeration.ts";

const REPORT = {
	stream: "orders",
	message: "The shop did not show where its list ends.",
	oldestRecordAt: "2024-03-03",
};

test("a list whose end the source proved has nothing to report", () => {
	for (const proof of [
		"end_signal",
		"total",
		"empty_state",
		"joined_to_proven_read",
	] as const) {
		assert.equal(unprovenListSkip({ kind: "proven", proof }, REPORT), null);
	}
});

test("a list without proof says how it ended and how far back it was read", () => {
	for (const kind of ["no_end_signal", "source_limit"] as const) {
		const end: ListEnd = { kind };
		const skip = unprovenListSkip(end, REPORT);
		assert.ok(skip);
		assert.deepEqual(portableUnprovenEnumerationSkip(skip), {
			type: "SKIP_RESULT",
			stream: "orders",
			reason: "stream_collection_failed",
			message: REPORT.message,
			recovery_hint: { action: "retry_by_runtime", retryable: true },
			diagnostics: {
				list_end: kind,
				oldest_record_at: "2024-03-03",
				original_reason: "inventory_not_proven_complete",
			},
		});
	}
});

test("a list that showed no dated record has no oldest date", () => {
	const skip = unprovenListSkip(
		{ kind: "no_end_signal" },
		{ ...REPORT, oldestRecordAt: null },
	);
	assert.deepEqual(skip?.diagnostics, { list_end: "no_end_signal" });
});
