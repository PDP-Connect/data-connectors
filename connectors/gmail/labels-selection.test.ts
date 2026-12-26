// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Labels that a narrow choice leaves out arrive when the choice is widened.

import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { emitLabelsStream, makeEmitDelete, makeEmitRecord } from "./index.ts";

type State = Record<string, unknown>;

/** One sync of the labels, with the messages that Gmail's connector writes. */
async function sync(
	t: TestContext,
	state: State,
	labels: string[],
	chosen?: string[],
	collectionMode?: "full_refresh" | "incremental",
): Promise<{ deleted: string[]; sent: string[]; state: State }> {
	const filters = new Map([["labels", chosen ? new Set(chosen) : null]]);
	const sent: string[] = [];
	const deleted: string[] = [];
	const now = "2026-11-12T00:00:00.000Z";
	const write = async (message: { type: string }): Promise<void> => {
		if (message.type !== "RECORD") return;
		const { key, op } = message as unknown as { key: string; op?: string };
		(op === "delete" ? deleted : sent).push(key);
	};
	let next = state;
	// The position goes to stdout directly, not through `write`.
	const stdout = t.mock.method(process.stdout, "write", (line: unknown) => {
		for (const text of String(line).split("\n")) {
			if (!text.includes('"STATE"')) continue;
			const message = JSON.parse(text) as { cursor: unknown; stream: string };
			next = { ...next, [message.stream]: message.cursor };
		}
		return true;
	});
	try {
		await emitLabelsStream(
			{ list: async () => labels.map((path) => ({ path })) as never },
			makeEmitRecord(filters, now, () => undefined, write),
			makeEmitDelete(filters, now, () => undefined, write),
			state,
			"someone@example.com",
			collectionMode,
		);
	} finally {
		stdout.mock.restore();
	}
	return { deleted, sent, state: next };
}

test("a label that a narrow choice left out arrives once when it is widened", async (t) => {
	const labels = ["INBOX", "Garden", "Kitchen"];
	const narrow = await sync(t, {}, labels, ["Garden"]);
	assert.deepEqual(narrow.sent, ["Garden"]);
	const wide = await sync(t, narrow.state, labels);
	assert.deepEqual(wide.sent, ["INBOX", "Kitchen"]);
	assert.deepEqual((await sync(t, wide.state, labels)).sent, []);
});

test("a label that was sent before and is gone is deleted, also after a narrow sync", async (t) => {
	const all = await sync(t, {}, ["INBOX", "Garden"]);
	const narrow = await sync(t, all.state, ["INBOX", "Garden"], ["INBOX"]);
	const gone = await sync(t, narrow.state, ["INBOX"]);
	assert.deepEqual(gone.deleted, ["Garden"]);
});

test("a label that was never sent and is gone is not deleted", async (t) => {
	const narrow = await sync(t, {}, ["INBOX", "Garden"], ["INBOX"]);
	const gone = await sync(t, narrow.state, ["INBOX"]);
	assert.deepEqual(gone.deleted, []);
	assert.deepEqual(gone.sent, []);
});


test("full refresh sends the unchanged selected label and retains deletion reconciliation", async t => {
 const all=await sync(t,{},["INBOX","Garden"]);
 const normal=await sync(t,all.state,["INBOX"]);
 assert.deepEqual(normal.sent,[]);assert.deepEqual(normal.deleted,["Garden"]);
 const refresh=await sync(t,all.state,["INBOX"],undefined,"full_refresh");
 assert.deepEqual(refresh.sent,["INBOX"]);assert.deepEqual(refresh.deleted,["Garden"]);
 assert.deepEqual((await sync(t,refresh.state,["INBOX"])).sent,[]);
});
