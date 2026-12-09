// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import {
	buildDetailGap,
	buildFullScanCoverageMessage,
	runConnector,
} from "../connector-runtime.ts";

// One stream of each kind for the run end's `covered` list.
const knownManifest = process.env.PDPP_TEST_KNOWN_DONE_MANIFEST === "true";
runConnector({
	name: knownManifest ? "youtube" : "protocol-subprocess-done-covered",
	reportFinished: process.env.PDPP_TEST_REPORT_FINISHED === "true",
	...(knownManifest || process.env.PDPP_TEST_DONE_NO_TIME_FIELD === "true"
		? {}
		: { timeRangeField: "updated_at" }),
	async collect({
		declareFinished,
		emit,
		emitRecord,
		reportStreamFailure,
		requested,
	}) {
		// Rows, no whole-stream report.
		await emitRecord("rows", { id: "r1", updated_at: "2026-01-01T00:00:00Z" });
		await emitRecord("rows", { id: "r2", updated_at: "2026-02-01T00:00:00Z" });
		// Read to its end, found empty, and reported as read in full.
		await emit(buildFullScanCoverageMessage("empty_proven", 0));
		// Ended empty with a checkpoint but no whole-stream report.
		await emit({
			type: "STATE",
			stream: "empty_unreported",
			cursor: { verified_empty: true },
		});
		// Rows, but the connector's own report leaves one item unread.
		await emitRecord("uncovered", { id: "u1" });
		await emit({
			type: "DETAIL_COVERAGE",
			reference_only: true,
			stream: "uncovered",
			state_stream: "uncovered",
			required_keys: [],
			hydrated_keys: [],
			considered: 2,
			covered: 1,
		});
		if (requested.has("shape_proven")) {
			await emitRecord("shape_proven", { id: "shape" });
			await emit({
				type: "SKIP_RESULT",
				stream: "shape_proven",
				reason: "shape_check_unmodeled_value",
				message: "The row was retained with an unmodeled field.",
			});
			await emit(buildFullScanCoverageMessage("shape_proven", 1));
		}
		if (requested.has("bad_counts")) {
			await emitRecord("bad_counts", { id: "counts" });
			await emit({
				...buildFullScanCoverageMessage("bad_counts", 1),
				covered: 2,
			});
		}
		if (requested.has("window_receipt")) {
			await emitRecord("window_receipt", { id: "one" });
			await emit({
				type: "DETAIL_COVERAGE",
				reference_only: true,
				stream: "window_receipt",
				state_stream: "window_receipt",
				considered: 1,
				covered: 1,
				required_keys: [],
				hydrated_keys: [],
			});
		}
		if (requested.has("duplicate_proofs")) {
			await emit(buildFullScanCoverageMessage("duplicate_proofs", 0));
			await emit(buildFullScanCoverageMessage("duplicate_proofs", 0));
		}
		for (const stream of ["rows", "uncovered", "skipped", "unrequested"]) {
			declareFinished?.(stream);
		}
		if (requested.has("late_gap")) {
			declareFinished?.("late_gap");
			await emit(
				buildDetailGap({
					stream: "late_gap",
					recordKey: "one",
					reason: "retry_exhausted",
					locator: { kind: "fixture.item" },
				}),
			);
		}
		for (const [stream, reason] of [
			["backlog", "stream_collection_deferred"],
			["retry_skip", "temporary_unavailable"],
		] as const) {
			if (!requested.has(stream)) continue;
			declareFinished?.(stream);
			await emit({
				type: "SKIP_RESULT",
				stream,
				reason,
				message: "This test stream has work left.",
				recovery_hint: { action: "retry_by_runtime", retryable: true },
			});
		}
		if (requested.has("terminal_failure")) {
			declareFinished?.("terminal_failure");
			await reportStreamFailure?.(
				"terminal_failure",
				"synthetic fixture failure",
				{ retryable: true },
			);
		}
		if (requested.has("reported_failure")) {
			await reportStreamFailure?.(
				"reported_failure",
				"synthetic detail read failed",
				{ retryable: true },
			);
		}
		// Skipped.
		await emit({
			type: "SKIP_RESULT",
			stream: "skipped",
			reason: "not_available",
			message: "not available",
		});
	},
});
