// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import {
	type EmittedMessage,
	makeEmitRecord,
	type StreamScope,
	type ValidateRecord,
} from "./connector-runtime.ts";
import type { ListEnd } from "./list-end.ts";
import {
	type Deletions,
	isRecordDeletion,
	type ListRead,
	openDeletions,
} from "./record-deletion.ts";

const STREAM = "likes";
const TOTAL: ListEnd = { kind: "proven", proof: "total" };
const END_SIGNAL: ListEnd = { kind: "proven", proof: "end_signal" };
const EMPTY_STATE: ListEnd = { kind: "proven", proof: "empty_state" };
const NO_END_SIGNAL: ListEnd = { kind: "no_end_signal" };

const ids = (count: number, prefix = "a") =>
	Array.from({ length: count }, (_, index) => `${prefix}-${index}`);

const read = (listed: string[], more: Partial<ListRead> = {}): ListRead => ({
	end: TOTAL,
	listed: new Set(listed),
	owner: "me",
	unreadable: 0,
	...more,
});

interface RunOptions {
	canDeleteRecords?: boolean;
	scope?: Partial<StreamScope>;
}

/** One run through the runtime's own `emitRecord`. A record without a title is rejected. */
function openRun({ canDeleteRecords = true, scope = {} }: RunOptions = {}) {
	const messages: EmittedMessage[] = [];
	const requested = new Map([[STREAM, { name: STREAM, ...scope }]]);
	const validateRecord: ValidateRecord = (_stream, data) =>
		typeof data.title === "string"
			? { ok: true, data }
			: { ok: false, issues: [{ path: "title", message: "missing" }] };
	const runtime = makeEmitRecord({
		emit: (message) => {
			messages.push(message);
			return Promise.resolve();
		},
		emittedAt: "2026-12-24T00:00:00Z",
		isTombstone: isRecordDeletion,
		requested,
		timeRangeFieldFor: () => ({ field: "day", format: "date" }),
		validateRecord,
	});
	const deletions = openDeletions({
		canDeleteRecords,
		emitRecord: runtime.emit,
		isRecordSelected: runtime.isSelected,
		requested,
		validateRecord,
	});
	const sent = (op: "delete" | undefined) =>
		messages.flatMap((message) =>
			message.type === "RECORD" && message.op === op ? [message.key] : [],
		);
	return { deletions, runtime, sent };
}

/** Settles reads one after another, each run with the position the last one saved. */
async function runs(...reads: (ListRead | [ListRead, RunOptions])[]) {
	let position: unknown;
	const outcomes: { deleted: unknown[]; held: string | null }[] = [];
	for (const entry of reads) {
		const [one, options] = Array.isArray(entry) ? entry : [entry, {}];
		const run = openRun(options);
		const outcome = await run.deletions.settleList(STREAM, position, one);
		position = JSON.parse(JSON.stringify(outcome.position));
		assert.deepEqual(run.sent("delete"), outcome.deleted);
		outcomes.push({ deleted: run.sent("delete"), held: outcome.held });
	}
	return outcomes;
}

/** What the second run does when five records were stored and three are listed. */
const second = async (
	more: Partial<ListRead>,
	{
		listed = ids(3),
		options = {},
		saved = ids(5),
	}: { listed?: string[]; options?: RunOptions; saved?: string[] } = {},
) => (await runs(read(saved), [read(listed, more), options]))[1];

// ─── Lists ──────────────────────────────────────────────────────────────

test("a proven list of the same account deletes what is gone, once", async () => {
	const outcomes = await runs(read(ids(5)), read(ids(3)), read(ids(3)));
	assert.deepEqual(
		outcomes.map(({ deleted }) => deleted),
		[[], ["a-3", "a-4"], []],
	);
});

for (const [name, more, held, listed] of [
	["another account", { owner: "other" }, null, ids(4, "b")],
	[
		"another account, whose lookup knows none of the ids",
		{ confirmGone: (missing) => new Set(missing), owner: "other" },
		null,
		ids(4, "b"),
	],
	["an account that was not read", { owner: null }, "account_unknown", ids(3)],
	[
		"a list without an end signal",
		{ end: NO_END_SIGNAL },
		"not_read_whole",
		ids(3),
	],
	[
		"a list that ended at the source's limit",
		{ end: { kind: "source_limit" } },
		"not_read_whole",
		ids(3),
	],
	[
		"a read that joined an earlier proven one",
		{ end: { kind: "proven", proof: "joined_to_proven_read" } },
		"not_read_whole",
		ids(3),
	],
	["an unreadable row", { unreadable: 1 }, "rows_unreadable", ids(3)],
	[
		"an empty list with only an end signal",
		{ end: END_SIGNAL },
		"empty_without_empty_state",
		[],
	],
	["an empty list with a total of 0", {}, "empty_without_empty_state", []],
	["one empty answer", { end: "one_answer" }, "empty_without_empty_state", []],
	["one shorter answer", { end: "one_answer" }, "not_confirmed", ids(3)],
] satisfies [string, Partial<ListRead>, string | null, string[]][]) {
	test(`${name} deletes nothing`, async () => {
		assert.deepEqual(await second(more, { listed }), { deleted: [], held });
	});
}

test("a sudden drop is held: more than five and more than half", async () => {
	assert.deepEqual(await second({}, { listed: ids(4), saved: ids(10) }), {
		deleted: [],
		held: "sudden_drop",
	});
	const half = await second({}, { listed: ids(5), saved: ids(10) });
	assert.equal(half?.deleted.length, 5);
	const small = await second({}, { listed: ids(94), saved: ids(100) });
	assert.equal(small?.deleted.length, 6);
});

test("the source's own empty state deletes up to five records and holds more", async () => {
	const empty = { end: EMPTY_STATE };
	const five = await second(empty, { listed: [] });
	assert.equal(five?.deleted.length, 5);
	assert.deepEqual(await second(empty, { listed: [], saved: ids(6) }), {
		deleted: [],
		held: "sudden_drop",
	});
});

test("ids confirmed one by one go, also after a sudden drop, and the others stay", async () => {
	const confirmed = new Set(ids(8));
	const outcome = await second(
		{ confirmGone: () => confirmed, end: END_SIGNAL },
		{ listed: [], saved: ids(10) },
	);
	assert.deepEqual(outcome, { deleted: ids(8), held: "not_confirmed" });
});

test("a held deletion arrives with the read that proves it", async () => {
	const proven = await runs(
		read(ids(5)),
		read(ids(3), { end: NO_END_SIGNAL }),
		read(ids(3)),
	);
	assert.deepEqual(proven[2]?.deleted, ["a-3", "a-4"]);
});

test("a list without an end needs two reads in a row", async () => {
	const answer = (count: number) => read(ids(count), { end: "one_answer" });
	const twice = await runs(read(ids(5)), answer(4), answer(4));
	assert.deepEqual(twice[2]?.deleted, ["a-4"]);
	const back = await runs(read(ids(5)), answer(4), answer(5), answer(4));
	assert.deepEqual(back[3]?.deleted, []);
});

test("coming back to the first account deletes what went meanwhile", async () => {
	const outcomes = await runs(
		read(ids(5)),
		read(ids(4, "b"), { owner: "other" }),
		read(ids(4)),
	);
	assert.deepEqual(outcomes[2]?.deleted, ["a-4"]);
});

test("a record that two accounts have goes when neither lists it", async () => {
	const outcomes = await runs(
		read(ids(3)),
		read(["a-2", "b-0"], { owner: "other" }),
		read(ids(2)),
		read(["b-0"], { owner: "other" }),
	);
	assert.deepEqual(outcomes.slice(2), [
		{ deleted: [], held: null },
		{ deleted: ["a-2"], held: null },
	]);
});

test("a position from before this module deletes nothing and starts the list", async () => {
	const { deletions, sent } = openRun();
	const old = { fingerprints: { "a-9": "x" }, record_ids: ["a-9"] };
	const { position } = await deletions.settleList(STREAM, old, read(ids(2)));
	assert.deepEqual(sent("delete"), []);
	assert.deepEqual({ ...position }, { me: { ids: ids(2) } });
});

// ─── Parts of a list ────────────────────────────────────────────────────

test("only the days that were read are judged, and the drop is measured there", async () => {
	const day = (prefix: string) => (id: string) => id.startsWith(prefix);
	const saved = [...ids(4), ...ids(40, "b")];
	const one = await second({ covers: day("a") }, { listed: ids(3), saved });
	assert.deepEqual(one, { deleted: ["a-3"], held: null });
	const many = await second(
		{ covers: day("a") },
		{ listed: ids(2), saved: [...ids(8), ...ids(40, "b")] },
	);
	assert.equal(many?.held, "sudden_drop");
});

test("a read of other days does not forget what one answer lacked", async () => {
	const part = (prefix: string, listed: string[]) =>
		read(listed, { covers: (id) => id.startsWith(prefix), end: "one_answer" });
	const outcomes = await runs(
		read([...ids(3), ...ids(3, "b")]),
		part("a", ids(2)),
		part("b", ids(3, "b")),
		part("a", ids(2)),
	);
	assert.deepEqual(
		outcomes.map(({ deleted }) => deleted),
		[[], [], [], ["a-2"]],
	);
});

test("a start date that stays set does not stop deletions, and a later one deletes nothing", async () => {
	const from = (since: string): RunOptions => ({
		scope: { time_range: { since } },
	});
	const fieldsOf = () => ({ day: "2026-06-01" });
	const outcomes = await runs(
		[read(ids(5), { fieldsOf }), from("2026-01-01")],
		[read(ids(4), { fieldsOf }), from("2026-01-01")],
		[read(ids(2), { fieldsOf }), from("2026-05-01")],
		[read(ids(1), { fieldsOf }), from("2026-05-01")],
		[read(ids(9), { fieldsOf }), from("2025-01-01")],
	);
	assert.deepEqual(outcomes, [
		{ deleted: [], held: null },
		{ deleted: ["a-4"], held: null },
		{ deleted: [], held: "narrowed" },
		{ deleted: ["a-1"], held: null },
		{ deleted: [], held: null },
	]);
});

test("a deletion the runtime would drop is held and kept in the position", async () => {
	const scope = { time_range: { since: "2026-01-01" } };
	const run = openRun({ scope });
	const saved = { me: { ids: ids(5), since: "2026-01-01" } };
	const outcome = await run.deletions.settleList(STREAM, saved, read(ids(4)));
	assert.deepEqual(run.sent("delete"), []);
	assert.equal(outcome.held, "not_sent");
	assert.equal(outcome.heldCount, 1);
	assert.deepEqual(outcome.position.me?.ids, ids(5));
});

test("a request for some ids, and a host without deletions, leave the position alone", async () => {
	for (const [options, held] of [
		[{ scope: { resources: ["a-0"] } }, "narrowed"],
		[{ canDeleteRecords: false }, "host_takes_no_deletions"],
	] satisfies [RunOptions, string][]) {
		const { deletions, sent } = openRun(options);
		const saved = { me: { ids: ids(5) } };
		const outcome = await deletions.settleList(STREAM, saved, read(["a-0"]));
		assert.equal(outcome.held, held);
		assert.deepEqual({ ...outcome.position }, saved);
		assert.deepEqual(sent("delete"), []);
	}
});

// ─── The connectors that move to this module ────────────────────────────

test("Signal: each message is the owner of its reactions, and has its own list", async () => {
	const saved = {
		"message-1": { ids: ["1:heart", "1:thumb"] },
		"message-2": { ids: ["2:heart"] },
	};
	const { deletions, sent } = openRun();
	const next: Record<string, unknown> = {};
	const settle = async (owner: keyof typeof saved, more: Partial<ListRead>) => {
		const own = { [owner]: saved[owner] };
		const list = read([], { owner, ...more });
		const outcome = await deletions.settleList(STREAM, own, list);
		Object.assign(next, outcome.position);
	};
	await settle("message-1", { end: EMPTY_STATE });
	// A renamed field makes the reaction unreadable. It was not taken back.
	await settle("message-2", { unreadable: 1 });
	assert.deepEqual(sent("delete"), ["1:heart", "1:thumb"]);
	assert.deepEqual(next["message-2"], saved["message-2"]);
});

test("Chase: pending charges go when they post or when the pending block shows them all", async () => {
	const pending = ids(8);
	const settle = (posted: string[], blockShown: boolean, unreadable = 0) =>
		second(
			{
				confirmGone: (missing) => new Set(blockShown ? missing : posted),
				end: END_SIGNAL,
				unreadable,
			},
			{ listed: [], saved: pending },
		);
	assert.equal((await settle(pending, false))?.deleted.length, 8);
	assert.equal((await settle([], true))?.deleted.length, 8);
	// The pending block is missing from the page, and only one charge has posted.
	assert.deepEqual(await settle(["a-0"], false), {
		deleted: ["a-0"],
		held: "not_confirmed",
	});
	// "Pending" was renamed, so its rows cannot be read.
	assert.deepEqual(await settle(["a-0"], true, 1), {
		deleted: [],
		held: "rows_unreadable",
	});
});

// ─── Single records ─────────────────────────────────────────────────────

test("a replaced record goes only when the new one was stored in this run", async () => {
	const { deletions, sent } = openRun();
	const replaced = (id: string, newId: string) =>
		deletions.replaced(STREAM, { id }, newId);
	assert.equal(await replaced("old", "new"), false);
	await deletions.emitRecord(STREAM, { id: "rejected" });
	assert.equal(await replaced("old", "rejected"), false);
	await deletions.emitRecord(STREAM, { id: "new", title: "x" });
	assert.equal(await replaced("old", "new"), true);
	deletions.noteUnchanged(STREAM, "same");
	assert.equal(await replaced("older", "same"), true);
	assert.equal(await replaced("same", "same"), false);
	assert.deepEqual(sent("delete"), ["old", "older"]);
});

test("a replaced record stays when the request leaves the new one out", async () => {
	const { deletions, sent } = openRun({
		scope: { time_range: { since: "2026-01-01" } },
	});
	const old = { day: "2026-02-01", id: "old" };
	const record = { day: "2025-12-31", id: "new", title: "x" };
	await deletions.emitRecord(STREAM, record);
	assert.equal(await deletions.replaced(STREAM, old, "new"), false);
	assert.deepEqual(sent("delete"), []);
});

test("a record read in this run is not deleted by a list that lacks it", async () => {
	const { deletions, sent } = openRun();
	await deletions.emitRecord(STREAM, { id: "a-4", title: "x" });
	const saved = { me: { ids: ids(5) } };
	const outcome = await deletions.settleList(STREAM, saved, read(ids(4)));
	assert.deepEqual(sent("delete"), []);
	assert.equal(outcome.held, "not_sent");
});

test("the source's mark counts only when its row has it", async () => {
	const { deletions, sent } = openRun();
	const marked = (row: Record<string, unknown>) =>
		deletions.markedBySource(
			STREAM,
			{ id: "x" },
			{ field: "deleted", row, value: true },
		);
	assert.equal(await marked({}), false);
	assert.equal(await marked({ deleted: false }), false);
	assert.equal(await marked({ deleted: "true" }), false);
	assert.equal(await marked({ deleted: true }), true);
	assert.deepEqual(sent("delete"), ["x"]);
});

// ─── Wrong calls ────────────────────────────────────────────────────────

test("a row that a connector marks itself is not a deletion", async () => {
	const { runtime, sent } = openRun();
	await runtime.emit(STREAM, { deleted: true, id: "x" });
	assert.deepEqual(sent("delete"), []);
});

/** Type-checked, never called: each of these must fail to compile. */
export const wrongCalls = (deletions: Deletions): unknown[] => [
	// @ts-expect-error there is no call that deletes an id
	deletions.deleteRecord(STREAM, "x"),
	// @ts-expect-error a list needs its owner, its end and its unreadable rows
	deletions.settleList(STREAM, undefined, { listed: new Set(["x"]) }),
	// @ts-expect-error the end is evidence from the source, not a yes
	deletions.settleList(STREAM, undefined, read([], { end: true })),
	// @ts-expect-error a replaced record needs the id it is stored under now
	deletions.replaced(STREAM, { id: "x" }),
	// @ts-expect-error a mark needs the source's row
	deletions.markedBySource(STREAM, { id: "x" }, { field: "a", value: true }),
];
