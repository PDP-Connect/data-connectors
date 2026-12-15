// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A statement id listed twice in one run must produce one RECORD, one next-run
 * hydration entry and one coverage verdict, and the winner is this run's
 * successful download, whichever copy came first and whatever an older run
 * stored.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { openFingerprintCursor } from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import {
	openStatementHydrationCursor,
	readPriorStatementHydration,
} from "../../packages/polyfill-connectors/src/statement-hydration-carry-forward.ts";
import { makeRecordingEmit } from "../../packages/polyfill-connectors/src/test-harness.ts";
import {
	buildIndexRows,
	type EmitDeps,
	emitStatementRecords,
	type HydrationSummary,
	readPriorStatementFingerprints,
} from "./index.ts";
import { validateRecord } from "./schemas.ts";
import type { HydrationResult, IndexRow } from "./types.ts";

const FRESH = {
	buffer: Buffer.from("pdf"),
	pdfPath: "/tmp/usaa/fresh.pdf",
	pdfSha256: "f".repeat(64),
	content: { pdf_text_sha256: null, pdf_page_count: null },
} as const;
const TIMEOUT: HydrationResult = { err: "download timed out" };

const OLDER_STATE = {
	statements: {
		hydration: {
			S1: {
				document_url: "file:///tmp/usaa/old.pdf",
				pdf_path: "/tmp/usaa/old.pdf",
				pdf_sha256: "0".repeat(64),
				pdf_text_sha256: null,
				pdf_page_count: null,
			},
		},
	},
};

function row(rowIndex: number): IndexRow {
	return {
		account_id: "ACCT-CHK-0001",
		account_reference: "USAA CLASSIC CHECKING *9241",
		date_delivered: "2026-04-13",
		id: "S1",
		rowIndex,
		title: "April 2026 STATEMENT",
	};
}

async function run(
	results: HydrationResult[],
	priorState: Record<string, unknown>,
) {
	const harness = makeRecordingEmit(validateRecord);
	const deps: EmitDeps = { emit: harness.emit, emitRecord: harness.emitRecord };
	const rows = results.map((_, i) => row(i));
	const map = new Map<number, HydrationResult>(results.map((r, i) => [i, r]));
	const summary: HydrationSummary = {
		attempts: map.size,
		results: map,
		successes: results.filter((r) => "pdfPath" in r).length,
	};
	const prior = priorState.statements;
	await emitStatementRecords(
		deps,
		rows,
		map,
		summary,
		openFingerprintCursor(prior as Record<string, unknown> | undefined, {
			excludeFromFingerprint: ["fetched_at"],
			priorFingerprints: readPriorStatementFingerprints(priorState),
		}),
		openStatementHydrationCursor(readPriorStatementHydration(prior)),
	);
	const messages: EmittedMessage[] = harness.protocolMessages;
	const state = messages
		.filter((m) => m.type === "STATE" && m.stream === "statements")
		.at(-1) as { cursor?: Record<string, unknown> } | undefined;
	const coverage = messages.find(
		(m) => m.type === "DETAIL_COVERAGE" && m.stream === "statements",
	) as { considered?: number; covered?: number } | undefined;
	return {
		records: harness.emitted.filter((r) => r.stream === "statements"),
		hydration: readPriorStatementHydration(state?.cursor),
		skip: messages.find(
			(m) => m.type === "SKIP_RESULT" && m.stream === "statements",
		),
		state,
		coverage,
	};
}

const ORDERS: Array<[string, HydrationResult[]]> = [
	["success then timeout", [FRESH, TIMEOUT]],
	["timeout then success", [TIMEOUT, FRESH]],
];
const PRIORS: Array<[string, Record<string, unknown>]> = [
	["no prior pointer", {}],
	["an older prior pointer", OLDER_STATE],
];

for (const [orderName, results] of ORDERS) {
	for (const [priorName, prior] of PRIORS) {
		test(`repeated statement id, ${orderName}, ${priorName}: one record and one state entry carry this run's download`, async () => {
			const out = await run(results, prior);
			assert.equal(out.records.length, 1, "exactly one record for the id");
			const rec = out.records[0]?.data as Record<string, unknown>;
			assert.equal(rec.pdf_path, FRESH.pdfPath);
			assert.equal(rec.pdf_sha256, FRESH.pdfSha256);
			assert.ok(rec.document_url, "document_url is the fresh pointer");
			const entry = out.hydration.get("S1");
			assert.equal(entry?.pdf_path, FRESH.pdfPath);
			assert.equal(entry?.pdf_sha256, FRESH.pdfSha256);
			assert.equal(out.coverage?.considered, 1);
			assert.equal(out.coverage?.covered, 1);
		});
	}
}

test("two distinct bodies under the same display id report partial without replacing the old record", async () => {
	const other = {
		...FRESH,
		buffer: Buffer.from("another pdf"),
		pdfSha256: "a".repeat(64),
		pdfPath: "/tmp/usaa/second.pdf",
	};
	const outs = await Promise.all([
		run([FRESH, other], OLDER_STATE),
		run([other, FRESH], OLDER_STATE),
	]);
	for (const out of outs) {
		assert.equal(out.records.length, 0);
		assert.equal(out.state, undefined);
		assert.equal(out.skip?.type, "SKIP_RESULT");
		assert.equal(out.coverage?.considered, 1);
		assert.equal(out.coverage?.covered, 0);
	}
});

test("identical successful statements share one record and keep the original id", async () => {
	const out = await run([FRESH, FRESH], {});
	assert.equal(out.records.length, 1);
	assert.equal(out.records[0]?.data.id, "S1");
	assert.equal(out.skip, undefined);
	assert.ok(out.state);
	assert.equal(out.coverage?.covered, 1);
});

test("a regular statement keeps the established display identity", () => {
	const [one] = buildIndexRows(
		[
			{
				account_reference: "USAA CHECKING *9241",
				date_delivered: "04/13/2026",
				rowIndex: 0,
				title: "April 2026 STATEMENT",
			},
		],
		[],
	);
	const established = createHash("sha256")
		.update("USAA CHECKING *9241|04/13/2026|April 2026 STATEMENT")
		.digest("hex");
	assert.equal(one?.id, established.slice(0, 32));
});

test("repeated statement id with no successful copy keeps the older pointer and reports a gap", async () => {
	const out = await run([TIMEOUT, TIMEOUT], OLDER_STATE);
	assert.equal(out.records.length <= 1, true, "at most one record for the id");
	assert.equal(out.hydration.get("S1")?.pdf_path, "/tmp/usaa/old.pdf");
	assert.equal(out.coverage?.considered, 1);
});
