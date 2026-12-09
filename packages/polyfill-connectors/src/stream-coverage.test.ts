// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type { StreamScope } from "@pdpp/connector-protocol";
import { buildFullScanCoverageMessage } from "./connector-runtime.ts";
import {
	normalizeRequestedScopes,
	StreamCoverageObserver,
} from "./stream-coverage.ts";

const record = { type: "RECORD", stream: "s", key: "one", data: { id: "one" } };
const state = { type: "STATE", stream: "s", cursor: { after: "one" } };
const complete = buildFullScanCoverageMessage("s", 1);
const empty = buildFullScanCoverageMessage("s", 0);
const windowReceipt = {
	type: "DETAIL_COVERAGE",
	stream: "s",
	state_stream: "s",
	reference_only: true,
	required_keys: [],
	hydrated_keys: [],
	considered: 1,
	covered: 1,
};
const shape = {
	type: "SKIP_RESULT",
	stream: "s",
	reason: "shape_check_unmodeled_value",
};
const skipped = {
	type: "SKIP_RESULT",
	stream: "s",
	reason: "page_budget_reached",
};
const gap = { type: "DETAIL_GAP", stream: "s" };

function read(
	messages: readonly (
		| { type: string; [key: string]: unknown }
		| ReturnType<typeof buildFullScanCoverageMessage>
	)[],
	scope: StreamScope = { name: "s" },
) {
	const observer = new StreamCoverageObserver(new Map([["s", scope]]));
	for (const message of messages) observer.observe(message);
	return observer.finish();
}

for (const [label, messages, expected] of [
	["end report with rows", [record, complete], ["s"]],
	["explicit empty inventory", [state, empty], ["s"]],
	["retained row with a shape notice", [record, shape, complete], ["s"]],
	["a generic receipt from a private window", [record, windowReceipt], []],
	["only a row and a checkpoint", [record, state], []],
	["late DOM rows still missing after the final response", [record, state], []],
	["only a checkpoint", [state], []],
	["reported page budget", [record, complete, skipped], []],
	["late detail gap", [record, complete, gap], []],
	["more covered than considered", [record, { ...complete, covered: 2 }], []],
	["bad considered", [record, { ...complete, considered: -1 }], []],
	["bad covered", [record, { ...complete, covered: "1" }], []],
	["bad gap list", [record, { ...complete, gap_keys: null }], []],
	[
		"missing key coverage",
		[record, { ...complete, required_keys: ["one"] }],
		[],
	],
	["mismatched row count", [complete], []],
	["duplicate report", [record, complete, complete], []],
	[
		"whole and generic receipts for the same stream",
		[record, complete, windowReceipt],
		[],
	],
	[
		"two events with one distinct key",
		[record, record, buildFullScanCoverageMessage("s", 2)],
		[],
	],
	[
		"a later gap that names no stream",
		[record, complete, { type: "DETAIL_GAP", state_stream: "s" }],
		[],
	],
	[
		"a later receipt with an unreadable stream",
		[record, complete, { ...windowReceipt, stream: 7, covered: 0 }],
		[],
	],
	[
		"a later skip with an empty stream name",
		[record, complete, { ...skipped, stream: "" }],
		[],
	],
	[
		"stream evidence that counts a gapped item",
		[
			record,
			complete,
			{
				type: "STREAM_EVIDENCE",
				stream: "s",
				reference_only: true,
				considered: 2,
				outcomes: { emitted: 1, unchanged: 0, gapped: 1, unaccounted: 0 },
			},
		],
		[],
	],
	[
		"stream evidence without readable outcomes",
		[
			record,
			complete,
			{
				type: "STREAM_EVIDENCE",
				stream: "s",
				reference_only: true,
				considered: 1,
			},
		],
		[],
	],
	[
		"stream evidence that accounts for every item",
		[
			record,
			complete,
			{
				type: "STREAM_EVIDENCE",
				stream: "s",
				reference_only: true,
				considered: 1,
				outcomes: { emitted: 1, unchanged: 0, gapped: 0, unaccounted: 0 },
			},
		],
		["s"],
	],
] as const) {
	test(`coverage uses connector evidence: ${label}`, () => {
		const result = read(messages);
		assert.deepEqual(result.covered, expected);
		assert.deepEqual(Object.keys(result.wholeStreamEvidence), expected);
	});
}

for (const [label, bounds] of [
	["time range", { time_range: { until: "2026-01-01T00:00:00Z" } }],
	["resources", { resources: ["one"] }],
	["projection", { fields: ["id"] }],
] as const) {
	test(`coverage rejects a report from a scoped read: ${label}`, () => {
		assert.deepEqual(read([record, complete], { name: "s", ...bounds }), {
			covered: [],
			finished: [],
			wholeStreamEvidence: {},
		});
	});
}

test("scope normalization rejects duplicates and unknown names", () => {
	assert.throws(
		() =>
			normalizeRequestedScopes([
				{ name: "s", resources: ["one"] },
				{ name: "s" },
			]),
		/duplicate requested stream: s/,
	);
	assert.throws(
		() => normalizeRequestedScopes([{ name: "x" }], new Set(["s"])),
		/unknown requested stream: x/,
	);
});

test("declared natural completion never substitutes for inferred whole proof", () => {
	const observer = new StreamCoverageObserver(
		new Map([
			["s", { name: "s" }],
			["silent", { name: "silent" }],
			["proved", { name: "proved" }],
		]),
	);
	observer.observe(record);
	observer.observe(state);
	observer.observe(buildFullScanCoverageMessage("proved", 0));
	observer.declareFinished?.("s");
	observer.declareFinished?.("s");
	observer.declareFinished?.("unrequested");
	assert.deepEqual(observer.finish().covered, ["proved"]);
	assert.deepEqual(Object.keys(observer.finish().wholeStreamEvidence), [
		"proved",
	]);
	assert.deepEqual(observer.finish().finished, ["s"]);
});

const incompleteCases = [
	["detail gap", gap],
	["collection skip", skipped],
	[
		"reported stream failure",
		{ ...skipped, reason: "stream_collection_failed" },
	],
	["backlog defer", { ...skipped, reason: "stream_collection_deferred" }],
	[
		"retryable skip",
		{ ...skipped, reason: "temporary_unavailable", retryable: true },
	],
	["uncovered detail", { ...windowReceipt, considered: 2 }],
	[
		"unaccounted inventory",
		{
			type: "STREAM_EVIDENCE",
			stream: "s",
			considered: 1,
			outcomes: { emitted: 0, unchanged: 0, gapped: 0, unaccounted: 1 },
		},
	],
	["whole count contradicting retained rows", complete],
] as const;
for (const [label, blocker] of incompleteCases) {
	test("a declared end is withheld after " + label, () => {
		const observer = new StreamCoverageObserver(
			new Map([["s", { name: "s" }]]),
		);
		observer.declareFinished?.("s");
		observer.observe(blocker);
		assert.deepEqual(observer.finish().covered, []);
		assert.deepEqual(observer.finish().finished, []);
	});
}

test("a retained row with a shape notice can still be explicitly finished", () => {
	const observer = new StreamCoverageObserver(new Map([["s", { name: "s" }]]));
	observer.observe(record);
	observer.observe(shape);
	observer.observe(complete);
	observer.declareFinished?.("s");
	assert.deepEqual(observer.finish().covered, ["s"]);
	assert.deepEqual(observer.finish().finished, ["s"]);
});

test("natural completion excludes bounded, host-withheld and recovery-only streams", () => {
	const requested = new Map<string, StreamScope>([
		["unbounded", { name: "unbounded" }],
		["bounded", { name: "bounded", resources: ["one"] }],
		["host_bounded", { name: "host_bounded" }],
		["host_withheld", { name: "host_withheld" }],
	]);
	for (const recoveryOnly of [false, true]) {
		const observer = new StreamCoverageObserver(
			requested,
			recoveryOnly,
			new Set(["host_bounded"]),
		);
		for (const name of requested.keys()) {
			observer.declareFinished?.(name);
		}
		assert.deepEqual(observer.finish().covered, []);
		assert.deepEqual(
			observer.finish(new Set(["host_withheld"])).finished,
			recoveryOnly ? [] : ["unbounded"],
		);
	}
});
