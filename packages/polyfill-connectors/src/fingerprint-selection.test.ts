// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// A record that the person's choice leaves out is not remembered as sent, so
// it arrives when they choose more. A made-up connector on the shared runtime.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { EmittedMessage, StreamScope } from "@pdpp/connector-protocol";
import { makeEmitRecord } from "./connector-runtime.ts";
import { openFingerprintCursor } from "./fingerprint-cursor.ts";
import { onSkipped, recordSkipped } from "./refused-record.ts";

type Row = { id: string; label: string };
type Saved = { fingerprints: Record<string, string> };

const NOTHING: Saved = { fingerprints: {} };

/** The shared emit gate, and the labels of the records that it sent. */
function gate(resources?: string[], refused: readonly string[] = []) {
	const messages: EmittedMessage[] = [];
	const scope: StreamScope = { name: "rooms" };
	if (resources) scope.resources = resources;
	const { emit } = makeEmitRecord({
		requested: new Map([["rooms", scope]]),
		emit: async (message) => {
			messages.push(message);
		},
		emittedAt: "2026-11-12T00:00:00.000Z",
		validateRecord: (_stream, data) =>
			refused.includes(String(data.id))
				? { ok: false, issues: [{ path: "label", message: "refused" }] }
				: { ok: true, data },
		isTombstone: undefined,
		timeRangeFieldFor: () => null,
	});
	return {
		emit,
		sent: () =>
			messages.flatMap((message) =>
				message.type === "RECORD" ? [String(message.data.label)] : [],
			),
	};
}

/** One sync of a connector that reads its whole list and remembers it. */
async function sync(
	saved: Saved,
	rows: readonly Row[],
	options: { resources?: string[]; refused?: string[] } = {},
): Promise<{ deleted: string[]; saved: Saved; sent: string[] }> {
	const { emit, sent } = gate(options.resources, options.refused);
	const cursor = openFingerprintCursor(saved);
	for (const row of rows) {
		const record = { ...row };
		if (cursor.shouldEmit(record)) await emit("rooms", record);
	}
	// The way connectors find a deletion: remembered, and not listed any more.
	const listed = new Set(rows.map((row) => row.id));
	const deleted = Object.keys(saved.fingerprints).filter(
		(id) => !listed.has(id),
	);
	cursor.dropUnseenIds();
	return { deleted, saved: { fingerprints: cursor.toState() }, sent: sent() };
}

const A = { id: "a", label: "attic" };
const B = { id: "b", label: "barn" };
const B2 = { id: "b", label: "big barn" };

test("a record that was never sent arrives once when the choice is widened", async () => {
	const narrow = await sync(NOTHING, [A, B], { resources: ["a"] });
	assert.deepEqual(narrow.sent, ["attic"]);
	assert.deepEqual(Object.keys(narrow.saved.fingerprints), ["a"]);
	const wide = await sync(narrow.saved, [A, B]);
	assert.deepEqual(wide.sent, ["barn"]);
	assert.deepEqual((await sync(wide.saved, [A, B])).sent, []);
});

test("a record that changed while it was left out arrives in its new form", async () => {
	const first = await sync(NOTHING, [A, B]);
	const narrow = await sync(first.saved, [A, B2], { resources: ["a"] });
	assert.deepEqual(narrow.sent, []);
	assert.deepEqual(narrow.saved, first.saved, "the old value is still there");
	const wide = await sync(narrow.saved, [A, B2]);
	assert.deepEqual(wide.sent, ["big barn"]);
	assert.deepEqual((await sync(wide.saved, [A, B2])).sent, []);
});

test("a record that disappears is found as deleted, also when it was left out in between", async () => {
	const first = await sync(NOTHING, [A, B]);
	assert.deepEqual((await sync(first.saved, [A])).deleted, ["b"]);
	const narrow = await sync(first.saved, [A, B2], { resources: ["a"] });
	assert.deepEqual((await sync(narrow.saved, [A])).deleted, ["b"]);
});

test("a refused record is forgotten and tried again, as before", async () => {
	const first = await sync(NOTHING, [A, B]);
	const refused = await sync(first.saved, [A, B2], { refused: ["b"] });
	assert.deepEqual(Object.keys(refused.saved.fingerprints), ["a"]);
	assert.deepEqual((await sync(refused.saved, [A, B2])).sent, ["big barn"]);
});

test("two records with one id leave the value of the one that was sent", async () => {
	const copies: [Row, Row] = [
		{ id: "b", label: "one" },
		{ id: "b", label: "two" },
	];
	const only = (row: Row): Record<string, string> => {
		const cursor = openFingerprintCursor(NOTHING);
		cursor.shouldEmit(row);
		return cursor.toState();
	};
	const none = gate(["a"]);
	const all = gate();
	// Each case: noted both first, then sent or left out in either order.
	for (const [first, second, expected] of [
		[none, none, {}],
		[none, all, only(copies[1])],
		[all, none, only(copies[0])],
	] as const) {
		for (const lateFirst of [false, true]) {
			const one = { ...copies[0] };
			const two = { ...copies[1] };
			const cursor = openFingerprintCursor(NOTHING);
			cursor.shouldEmit(one);
			cursor.shouldEmit(two);
			const steps = [
				() => first.emit("rooms", one),
				() => second.emit("rooms", two),
			];
			if (lateFirst) steps.reverse();
			for (const step of steps) await step();
			assert.deepEqual(cursor.toState(), expected);
		}
	}
});

test("a save between the note and the emit is corrected by the save after it", async () => {
	const cursor = openFingerprintCursor(NOTHING);
	const record = { ...B };
	assert.equal(cursor.shouldEmit(record), true);
	cursor.toState();
	await gate(["a"]).emit("rooms", record);
	assert.deepEqual(cursor.toState(), {});
});

test("a copy that the connector sends needs its own link", async () => {
	const cursor = openFingerprintCursor(NOTHING);
	const noted = { ...B };
	const copy = { ...noted };
	cursor.shouldEmit(noted);
	onSkipped(copy, () => recordSkipped(noted));
	await gate(["a"]).emit("rooms", copy);
	assert.deepEqual(cursor.toState(), {});
});

test("a connector that asks the choice first behaves as before", async () => {
	const cursor = openFingerprintCursor(
		{ fingerprints: { b: "older" } },
		{ isRecordSelected: () => false },
	);
	const record = { ...B };
	assert.equal(cursor.shouldEmit(record), true);
	await gate(["a"]).emit("rooms", record);
	assert.deepEqual(cursor.toState(), { b: "older" });
});
