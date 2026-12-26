// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { savedPosition } from "./test-harness.ts";

test("savedPosition keeps the position from before unless every skip carries a continuation", () => {
	const state = { type: "STATE", stream: "a", cursor: { day: 2 } };
	const skip = { type: "SKIP_RESULT", stream: "a", reason: "limit_reached" };
	const continuation = {
		boundary: "days",
		considered: 3,
		covered: 2,
		owner: "runtime",
		remaining: true,
		slice_start: 1,
		slice_end: 1,
	};
	const before = { day: 1 };
	const after = (...messages: Array<Record<string, unknown>>) =>
		savedPosition(messages, "a", before);
	assert.deepEqual(after(), before);
	assert.deepEqual(after(state), { day: 2 });
	assert.deepEqual(after(state, { ...skip, continuation }), { day: 2 });
	assert.deepEqual(after(state, { ...skip, stream: "b" }), { day: 2 });
	assert.deepEqual(after(state, skip), before);
	assert.deepEqual(after(skip, state), before);
	assert.deepEqual(after(state, { ...skip, stream: undefined }), before);
	assert.deepEqual(after(state, { ...skip, continuation }, skip), before);
	for (const reason of [
		"stream_collection_failed",
		"inventory_not_proven_complete",
	])
		assert.deepEqual(after(state, { ...skip, reason, continuation }), before);
	assert.throws(
		() =>
			after(state, { ...skip, continuation: { ...continuation, owner: "" } }),
		/invalid SKIP_RESULT\.continuation/,
	);
});
