// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type { EmittedMessage, StreamScope } from "@pdpp/connector-protocol";
import { watchHeldPositions } from "./held-position.ts";
import {
	endedEarly,
	OWED_MAX,
	owedItems,
	readUnder,
} from "./keep-the-place.ts";

async function messagesOf(
	end: Parameters<typeof endedEarly>[1],
): Promise<EmittedMessage[]> {
	const messages: EmittedMessage[] = [];
	await endedEarly(
		{
			emit: async (message) => {
				messages.push(message);
			},
		},
		end,
	);
	return messages;
}

test("a sync that the source ended says why, and keeps its place", async () => {
	const messages = await messagesOf({
		stream: "notes",
		message: "The site asks you to sign in again.",
		read: 3,
	});
	const [progress, counts] = messages;
	assert.equal(messages.length, 2);
	assert.deepEqual(progress, {
		type: "PROGRESS",
		stream: "notes",
		message: "The site asks you to sign in again.",
	});
	assert.ok(counts?.type === "DETAIL_COVERAGE");
	assert.deepEqual([counts.considered, counts.covered], [4, 3]);

	const run = watchHeldPositions();
	run.observe({ type: "STATE", stream: "notes", cursor: { after: 3 } });
	for (const message of messages) run.observe(message);
	assert.deepEqual(run.held(), []);
});

test("the phone gets the one skip beside which it keeps a place", async () => {
	const [skip, ...more] = await messagesOf({
		stream: "notes",
		message: "The site asked to slow down.",
		phoneReason: "notes_deferred",
		read: 3,
	});
	assert.deepEqual(more, []);
	assert.ok(skip?.type === "SKIP_RESULT");
	assert.equal(skip.reason, "notes_deferred");
	assert.deepEqual(skip.recovery_hint, {
		action: "retry_by_runtime",
		retryable: true,
	});
	assert.ok(!("continuation" in skip), "no host starts the next sync at once");
});

test("an owed item stays noted until it is stored, or gone from a full read", () => {
	const owed = owedItems(["a", "b", 7]);
	assert.deepEqual(owed.toState(), ["a", "b"]);
	owed.note("c");
	owed.note("c");
	owed.settle("a");
	assert.deepEqual(owed.toState(), ["b", "c"]);
	owed.settleUnseen();
	assert.deepEqual(owed.toState(), ["c"]);
	assert.deepEqual(owedItems(undefined).toState(), []);
});

test("more bad items than a place may owe hold the place", () => {
	const owed = owedItems([]);
	for (let id = 0; id < OWED_MAX; id++) owed.note(String(id));
	assert.equal(owed.tooMany, false);
	owed.note("one more");
	assert.equal(owed.tooMany, true);
});

const scope = (limits: Omit<StreamScope, "name">): StreamScope => ({
	name: "notes",
	...limits,
});

test("the same limits written in another way do not cause a full read", () => {
	const saved = readUnder(
		undefined,
		scope({ resources: ["b", "a"], time_range: { since: "2026-01-03" } }),
	).next("everything", true);
	const same = scope({
		time_range: { since: "2026-01-03T00:00:00Z" },
		resources: ["a", "b"],
	});
	assert.equal(readUnder(saved, same).isGood, true);
	for (const other of [
		undefined,
		scope({}),
		scope({ resources: ["a", "b"] }),
		scope({ resources: ["a"], time_range: { since: "2026-01-03" } }),
		scope({ resources: ["a", "b"], time_range: { since: "2026-01-04" } }),
		scope({ resources: ["a", "b"], time_range: { until: "2026-01-03" } }),
	]) {
		assert.equal(readUnder(saved, other).isGood, false, JSON.stringify(other));
	}
});

test("a place that left nothing out is good under any limits, one that did only under its own", () => {
	const limits = scope({ time_range: { since: "2026-01-03" } });
	const all = readUnder(undefined, undefined).next("everything", false);
	assert.equal(readUnder(all, limits).isGood, true);
	// Reading only the changes cannot make a place complete.
	const partly = readUnder(all, limits).next("changes", true);
	assert.equal(readUnder(partly, undefined).isGood, false);
	const later = readUnder(partly, limits).next("changes", false);
	assert.equal(readUnder(later, undefined).isGood, false);
	assert.equal(readUnder(later, limits).isGood, true);
	// Nobody knows what a place from before this was noted left out.
	assert.equal(readUnder(undefined, limits).isGood, false);
});
