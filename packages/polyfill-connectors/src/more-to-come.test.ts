// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { validateRuntimeContinuationFact } from "@pdpp/connector-protocol/connector-runtime-protocol";
import { type MoreToCome, moreToCome, placeMoved } from "./more-to-come.ts";

const PART: MoreToCome = {
	stream: "messages",
	reason: "page_budget_deferred",
	message: "The next syncs read the rest.",
	boundary: "conversations",
	positionSaved: true,
	read: 40,
};

test("more to come carries what each host needs to keep the position", () => {
	const message = moreToCome(PART);
	assert.deepEqual(message, {
		type: "SKIP_RESULT",
		stream: "messages",
		reason: "page_budget_deferred",
		message: "The next syncs read the rest.",
		recovery_hint: { action: "retry_by_runtime", retryable: true },
		continuation: {
			boundary: "conversations",
			considered: 40,
			covered: 40,
			owner: "runtime",
			remaining: true,
			slice_end: 40,
			slice_start: 0,
		},
	});
	validateRuntimeContinuationFact(message.continuation);
});

test("diagnostics are passed on", () => {
	const diagnostics = { page_limit: 3 };
	assert.deepEqual(
		moreToCome({ ...PART, diagnostics }).diagnostics,
		diagnostics,
	);
});

test("the types refuse a part that is not more to come", () => {
	// The typecheck fails if one of these lines becomes valid.
	// @ts-expect-error a reason without the ending the phone looks for
	moreToCome({ ...PART, reason: "page_budget_reached" });
	// @ts-expect-error a run that saved no position would start over
	moreToCome({ ...PART, positionSaved: false });
	// @ts-expect-error there is no place for items that were not read
	moreToCome({ ...PART, considered: 41 });
});

test("a place moved only when it says something else than the place the run started from", () => {
	assert.equal(placeMoved({ a: 1, b: ["x"] }, { b: ["x"], a: 1 }), false);
	assert.equal(placeMoved({ a: 1, b: undefined }, { a: 1 }), false);
	assert.equal(placeMoved({ ids: ["1", "2"] }, { ids: ["2", "1"] }), true);
	assert.equal(placeMoved({ cursor: "c1" }, { cursor: "c2" }), true);
	assert.equal(placeMoved(undefined, { cursor: "c1" }), true);
});
