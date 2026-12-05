// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { buildKnownDetailCoverage } from "./detail-coverage-outcomes.ts";

test("buildKnownDetailCoverage projects mixed outcomes while retaining every required key", () => {
	const msg = buildKnownDetailCoverage({
		stream: "transactions",
		stateStream: "accounts",
		outcomes: [
			{ kind: "hydrated", accountId: "acc-1" },
			{ kind: "no_activity", accountId: "acc-2" },
			{ kind: "gap", accountId: "acc-3" },
			{ kind: "unaccounted", accountId: "acc-4" },
		],
		keyOf: (outcome) => outcome.accountId,
	});
	assert.deepEqual(msg, {
		type: "DETAIL_COVERAGE",
		reference_only: true,
		stream: "transactions",
		state_stream: "accounts",
		required_keys: ["acc-1", "acc-2", "acc-3", "acc-4"],
		hydrated_keys: ["acc-1", "acc-2"],
		gap_keys: ["acc-3"],
		considered: 4,
		covered: 2,
	});
});

test("buildKnownDetailCoverage keeps unaccounted debt in denominator without fabricating gap_keys", () => {
	const msg = buildKnownDetailCoverage({
		stream: "balances",
		stateStream: "accounts",
		outcomes: [
			{ kind: "hydrated", accountId: "acc-1" },
			{ kind: "unaccounted", accountId: "acc-2" },
		],
		keyOf: (outcome) => outcome.accountId,
	});
	assert.deepEqual(msg, {
		type: "DETAIL_COVERAGE",
		reference_only: true,
		stream: "balances",
		state_stream: "accounts",
		required_keys: ["acc-1", "acc-2"],
		hydrated_keys: ["acc-1"],
		considered: 2,
		covered: 1,
	});
	assert.equal("gap_keys" in msg, false);
});

test("buildKnownDetailCoverage emits explicit known-zero counts for an empty outcome list", () => {
	const msg = buildKnownDetailCoverage({
		stream: "transactions",
		stateStream: "accounts",
		outcomes: [],
		keyOf: (outcome: { kind: "hydrated"; id: string }) => outcome.id,
	});
	assert.deepEqual(msg, {
		type: "DETAIL_COVERAGE",
		reference_only: true,
		stream: "transactions",
		state_stream: "accounts",
		required_keys: [],
		hydrated_keys: [],
		considered: 0,
		covered: 0,
	});
	assert.equal("gap_keys" in msg, false);
});

test("buildKnownDetailCoverage preserves numeric keys", () => {
	const msg = buildKnownDetailCoverage({
		stream: "messages",
		stateStream: "conversations",
		outcomes: [
			{ kind: "no_activity", id: 101 },
			{ kind: "gap", id: 202 },
		],
		keyOf: (outcome) => outcome.id,
	});
	assert.deepEqual(msg.required_keys, [101, 202]);
	assert.deepEqual(msg.hydrated_keys, [101]);
	assert.deepEqual(msg.gap_keys, [202]);
	assert.equal(msg.considered, 2);
	assert.equal(msg.covered, 1);
});
