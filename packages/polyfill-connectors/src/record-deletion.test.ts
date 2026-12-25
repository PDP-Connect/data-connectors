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
	mayOmit: false,
	owner: "me",
	unreadable: 0,
	...more,
});

interface RunOptions {
	/** The day of the run. */
	day?: number;
	/** How the runtime learns of deletions. The phone's has nothing. */
	isTombstone?: typeof isRecordDeletion | undefined;
	/** Listed ids whose record the schema rejects. */
	reject?: string[];
	scope?: Partial<StreamScope>;
	/** The day of each record, which the request's dates select on. */
	when?: (id: string) => string;
}

const JUNE = () => "2026-06-01";

/** One run through the runtime's own `emitRecord`. A record without a title is rejected. */
function openRun(options: RunOptions = {}) {
	const { day = 1, scope = {} } = options;
	const messages: EmittedMessage[] = [];
	const requested = new Map([[STREAM, { name: STREAM, ...scope }]]);
	const validateRecord: ValidateRecord = (_stream, data) =>
		typeof data.title === "string"
			? { ok: true, data }
			: { ok: false, issues: [{ path: "title", message: "missing" }] };
	const emittedAt = new Date(Date.UTC(2026, 11, day)).toISOString();
	const runtime = makeEmitRecord({
		emit: (message) => {
			messages.push(message);
			return Promise.resolve();
		},
		emittedAt,
		isTombstone:
			"isTombstone" in options ? options.isTombstone : isRecordDeletion,
		requested,
		timeRangeFieldFor: () => ({ field: "day", format: "date" }),
		validateRecord,
	});
	const deletions = openDeletions({
		emitRecord: runtime.emit,
		emittedAt,
		requested,
		isRecordSelected: runtime.isSelected,
		validateRecord,
	});
	const sent = (op: "delete" | undefined) =>
		messages.flatMap((message) =>
			message.type === "RECORD" && message.op === op ? [message.key] : [],
		);
	return { deletions, runtime, sent };
}

/** One run as a connector does it: sends what it read, then settles the list. */
async function sync(
	position: unknown,
	one: ListRead,
	options: RunOptions = {},
) {
	const { reject = [], when = JUNE } = options;
	const run = openRun(options);
	await Promise.all(
		[...one.listed].map((id) =>
			run.deletions.emitRecord(STREAM, {
				day: when(id),
				id,
				...(reject.includes(id) ? {} : { title: "x" }),
			}),
		),
	);
	const outcome = await run.deletions.settleList(STREAM, position, one);
	assert.deepEqual(run.sent("delete"), outcome.deleted);
	return { ...outcome, runtime: run.runtime, sent: run.sent };
}

/** Syncs one after another, a day apart unless `day` says otherwise. */
async function runs(...reads: (ListRead | [ListRead, RunOptions])[]) {
	let position: unknown;
	const outcomes: { deleted: readonly string[]; held: string | null }[] = [];
	for (const [index, entry] of reads.entries()) {
		const [one, options] = Array.isArray(entry) ? entry : [entry, {}];
		const outcome = await sync(position, one, { day: index + 1, ...options });
		position = JSON.parse(JSON.stringify(outcome.position));
		outcomes.push({ deleted: outcome.deleted, held: outcome.held });
	}
	return outcomes;
}

const deletedIn = (outcomes: { deleted: readonly string[] }[]) =>
	outcomes.map(({ deleted }) => deleted);

/** The same read on each of these days. */
const daily = (one: ListRead, days: number[]): [ListRead, RunOptions][] =>
	days.map((day) => [one, { day }]);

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
		{ confirmGone: (asked) => new Set(asked), owner: "other" },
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
		"not_read_whole",
		[],
	],
	["an empty list with a total of 0", {}, "not_read_whole", []],
	["one empty answer", { end: "one_answer" }, "not_read_whole", []],
	["one shorter answer", { end: "one_answer" }, "waiting", ids(3)],
	[
		"a source that can leave out rows that still exist",
		{ end: END_SIGNAL, mayOmit: true },
		"source_may_omit",
		ids(3),
	],
] satisfies [string, Partial<ListRead>, string | null, string[]][]) {
	test(`${name} deletes nothing`, async () => {
		assert.deepEqual(await second(more, { listed }), { deleted: [], held });
	});
}

test("a sudden drop is held: more than five and more than half", async () => {
	assert.deepEqual(await second({}, { listed: ids(4), saved: ids(10) }), {
		deleted: [],
		held: "waiting",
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
		held: "waiting",
	});
});

test("the same wrong list again deletes nothing until seven days have passed", async () => {
	const wrong = read(ids(10, "b"));
	const outcomes = await runs(read(ids(10)), ...daily(wrong, [2, 3, 8, 9]));
	assert.deepEqual(deletedIn(outcomes), [[], [], [], [], ids(10)]);
	assert.equal(outcomes[3]?.held, "waiting");
	assert.equal(outcomes[4]?.held, null);
});

test("a real clean-up does not stop later deletions, and goes after seven days", async () => {
	const outcomes = await runs(
		read(ids(100)),
		read(ids(40)),
		read(ids(39)),
		read(ids(38)),
		[read(ids(38)), { day: 9 }],
	);
	assert.deepEqual(deletedIn(outcomes).slice(0, 4), [
		[],
		[],
		["a-39"],
		["a-38"],
	]);
	assert.equal(outcomes[4]?.deleted.length, 60);
	assert.equal(outcomes[4]?.held, null);
});

test("ids that wait do not hide a second sudden drop", async () => {
	const outcomes = await runs(read(ids(100)), read(ids(40)), read(ids(15)));
	assert.deepEqual(deletedIn(outcomes), [[], [], []]);
	assert.equal(outcomes[2]?.held, "waiting");
});

test("a cleared list does not stop deletions among new records", async () => {
	const outcomes = await runs(
		read(ids(30)),
		read([], { end: EMPTY_STATE }),
		read(ids(10, "n")),
		read(ids(9, "n")),
	);
	assert.deepEqual(deletedIn(outcomes), [[], [], [], ["n-9"]]);
});

test("an id that any read lists again starts over, also a read that proves nothing", async () => {
	for (const more of [
		{},
		{ unreadable: 1 },
		{ end: NO_END_SIGNAL },
		{ mayOmit: true },
	] satisfies Partial<ListRead>[]) {
		const outcomes = await runs(
			read(ids(10)),
			...daily(read(ids(2)), [2]),
			[read(ids(10), more), { day: 5 }],
			...daily(read(ids(2)), [9, 15]),
		);
		assert.deepEqual(deletedIn(outcomes), [[], [], [], [], []]);
	}
});

test("a read that proves nothing deletes nothing, however long an id is away", async () => {
	for (const more of [
		{ unreadable: 1 },
		{ end: NO_END_SIGNAL },
		{ mayOmit: true },
	] satisfies Partial<ListRead>[]) {
		const outcomes = await runs(read(ids(10)), read(ids(2)), [
			read(ids(2), more),
			{ day: 30 },
		]);
		assert.deepEqual(outcomes[2]?.deleted, []);
	}
});

test("a list without an end needs seven days, also for one id", async () => {
	const answer = (count: number) => read(ids(count), { end: "one_answer" });
	const away = await runs(read(ids(5)), ...daily(answer(4), [2, 3, 9]));
	assert.deepEqual(deletedIn(away), [[], [], [], ["a-4"]]);
});

test("one answer that listed an id is remembered when another row was unreadable", async () => {
	const answer = (count: number, more: Partial<ListRead> = {}) =>
		read(ids(count), { end: "one_answer", ...more });
	const outcomes = await runs(
		read(ids(5)),
		[answer(4), { day: 2 }],
		[answer(5, { unreadable: 1 }), { day: 5 }],
		[answer(4), { day: 9 }],
		[answer(4), { day: 15 }],
		[answer(4), { day: 16 }],
	);
	assert.deepEqual(deletedIn(outcomes), [[], [], [], [], [], ["a-4"]]);
});

test("rows that age out of a source that says so are kept", async () => {
	const window = (from: number) =>
		read(ids(34).slice(from, from + 30), { end: END_SIGNAL, mayOmit: true });
	const outcomes = await runs(window(0), window(1), window(2), window(4));
	assert.deepEqual(deletedIn(outcomes), [[], [], [], []]);
	assert.equal(outcomes[3]?.held, "source_may_omit");
});

// ─── A lookup per id ────────────────────────────────────────────────────

test("ids that a lookup calls gone go, also in a sudden drop, and the others stay", async () => {
	const gone = new Set(ids(9).slice(1));
	const asked: (readonly string[])[] = [];
	const confirmGone = (some: readonly string[]) => {
		asked.push(some);
		return gone;
	};
	const outcomes = await runs(
		read(ids(10)),
		read(ids(1), { confirmGone }),
		read(ids(1), { confirmGone: () => new Set() }),
		read([...ids(1), "a-9"], { confirmGone }),
	);
	assert.deepEqual(outcomes[1], { deleted: [...gone], held: "not_confirmed" });
	assert.deepEqual(outcomes[2], { deleted: [], held: "not_confirmed" });
	// With nothing missing there is nothing to ask.
	assert.equal(asked.length, 1);
});

test("a blanket answer in place of a lookup deletes nothing", async () => {
	const confirmGone = (asked: readonly string[]) => new Set(asked);
	const some = await second({ confirmGone }, { listed: ids(1), saved: ids(9) });
	assert.deepEqual(some, { deleted: [], held: "not_confirmed" });
	// No row was read, so nothing can show whether it is a lookup.
	const saved = ids(100);
	for (const [end, held] of [
		[END_SIGNAL, "not_read_whole"],
		[EMPTY_STATE, "waiting"],
	] satisfies [ListEnd, string][]) {
		const none = await second({ confirmGone, end }, { listed: [], saved });
		assert.deepEqual(none, { deleted: [], held });
	}
});

test("an id that a lookup still finds starts over", async () => {
	const empty = { end: EMPTY_STATE };
	const outcomes = await runs(
		read(ids(10)),
		[read([], empty), { day: 2 }],
		[read(["b-0"], { confirmGone: () => new Set() }), { day: 8 }],
		[read([], empty), { day: 10 }],
	);
	assert.deepEqual(deletedIn(outcomes), [[], [], [], []]);
});

// ─── Rows that were not stored ──────────────────────────────────────────

test("a record under a new id that was rejected does not cost the old one", async () => {
	const position = { me: { ids: ["a-0", "a-1"] } };
	const listed = read(["a-0", "new"]);
	const outcome = await sync(position, listed, { reject: ["new"] });
	assert.deepEqual(outcome.deleted, []);
	assert.equal(outcome.held, "rows_unreadable");
	assert.equal(outcome.heldCount, 1);
	// The new id is not stored, so it cannot stand in for another later.
	assert.deepEqual(outcome.position.me?.ids, ["a-0", "a-1"]);
	const next = await sync(outcome.position, listed);
	assert.deepEqual(next.deleted, ["a-1"]);
});

test("a rejected or skipped row holds, also when the connector did not hand it over", async () => {
	const position = { me: { ids: ["a-0", "a-1"] } };
	const unlisted = openRun();
	await unlisted.deletions.emitRecord(STREAM, { id: "a-0", title: "x" });
	await unlisted.deletions.emitRecord(STREAM, { id: "new" });
	const skipped = openRun();
	skipped.deletions.noteUnchanged(STREAM, "a-0");
	for (const [run, listed] of [
		[unlisted, ["a-0"]],
		[skipped, ["a-0", "new"]],
	] satisfies [typeof skipped, string[]][]) {
		const outcome = await run.deletions.settleList(
			STREAM,
			position,
			read(listed),
		);
		assert.equal(outcome.held, "rows_unreadable");
		assert.deepEqual(run.sent("delete"), []);
	}
});

// ─── Accounts and positions ─────────────────────────────────────────────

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
	const old = { fingerprints: { "a-9": "x" }, record_ids: ["a-9"] };
	const { deleted, position } = await sync(old, read(ids(2)));
	assert.deepEqual(deleted, []);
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
	assert.equal(many?.held, "waiting");
});

test("a read of other days does not forget when an id was first missed", async () => {
	const part = (prefix: string, listed: string[]) =>
		read(listed, { covers: (id) => id.startsWith(prefix), end: "one_answer" });
	const outcomes = await runs(
		read([...ids(3), ...ids(3, "b")]),
		[part("a", ids(2)), { day: 2 }],
		[part("b", ids(3, "b")), { day: 5 }],
		[part("a", ids(2)), { day: 9 }],
	);
	assert.deepEqual(deletedIn(outcomes), [[], [], [], ["a-2"]]);
});

test("a request with dates judges only the ids inside them, and forgets no other", async () => {
	const when = (id: string) => (id < "a-3" ? "2026-01-01" : "2026-06-01");
	const fieldsOf = (id: string) => ({ day: when(id) });
	const from = (since: string): RunOptions => ({
		scope: { time_range: { since } },
		when,
	});
	const all = ids(6);
	const without = (...gone: string[]) =>
		read(
			all.filter((id) => !gone.includes(id)),
			{ fieldsOf },
		);
	const outcomes = await runs(
		[without(), { when }],
		// The source is asked for the later days only: a-0 to a-2 are not listed,
		// a-5 was deleted, and so was a-1, which this request cannot tell.
		[without("a-0", "a-1", "a-2", "a-5"), from("2026-05-01")],
		[without("a-1", "a-5"), { when }],
	);
	assert.deepEqual(outcomes, [
		{ deleted: [], held: null },
		{ deleted: ["a-5"], held: null },
		{ deleted: ["a-1"], held: null },
	]);
});

test("ids outside a request with dates never become doubtful", async () => {
	const when = (id: string) => (id < "b" ? "2026-01-01" : "2026-06-01");
	const fieldsOf = (id: string) => ({ day: when(id) });
	const late: RunOptions = {
		scope: { time_range: { since: "2026-05-01" } },
		when,
	};
	const every = read([...ids(9), "b-0"], { fieldsOf });
	const outcomes = await runs(
		[every, { when }],
		[read(["b-0"], { fieldsOf }), { ...late, day: 2 }],
		[read(["b-0"], { fieldsOf }), { ...late, day: 20 }],
		// The first wide read that lacks them is where their seven days start.
		[read(["b-0"], { fieldsOf }), { day: 21, when }],
	);
	assert.deepEqual(outcomes.slice(1), [
		{ deleted: [], held: null },
		{ deleted: [], held: null },
		{ deleted: [], held: "waiting" },
	]);
});

test("a request with dates deletes nothing when the ids have no date", async () => {
	const scope = { time_range: { since: "2026-01-01" } };
	const saved = { me: { ids: ids(5) } };
	const outcome = await sync(saved, read(ids(4)), { scope });
	assert.deepEqual(outcome.deleted, []);
	assert.deepEqual(outcome.position.me?.ids, ids(5));
});

test("a request with an end date deletes nothing and does not stop positions from being saved", async () => {
	const when = (id: string) => (id < "a-3" ? "2026-01-01" : "2026-06-01");
	const outcome = await sync(
		{ me: { ids: ids(5) } },
		read(ids(2), { fieldsOf: (id) => ({ day: when(id) }) }),
		{ scope: { time_range: { until: "2026-05-01" } }, when },
	);
	assert.deepEqual(outcome.deleted, []);
	assert.deepEqual(outcome.position.me?.ids, ids(5));
	assert.equal(outcome.runtime.withheldAtOrAfterUntil.size, 0);
});

test("a request for some ids judges only those", async () => {
	const saved = { me: { ids: ids(5) } };
	const scope = { resources: ["a-0", "a-1"] };
	const outcome = await sync(saved, read(["a-0"]), { scope });
	assert.deepEqual(outcome.deleted, ["a-1"]);
	assert.deepEqual(outcome.position.me?.ids, ["a-0", "a-2", "a-3", "a-4"]);
});

test("a runtime that takes no deletions gets none, and nothing looks deleted", async () => {
	const saved = { me: { ids: ids(3) } };
	const outcome = await sync(saved, read(ids(2)), { isTombstone: undefined });
	assert.equal(outcome.held, "runtime_takes_no_deletions");
	assert.equal(outcome.heldCount, 1);
	assert.deepEqual(outcome.position.me?.ids, ids(3));
	// Not sent as an ordinary record either.
	assert.deepEqual(outcome.sent(undefined), ids(2));
	const { deletions, sent } = openRun({ isTombstone: undefined });
	deletions.noteUnchanged(STREAM, "new");
	assert.equal(await deletions.replaced(STREAM, { id: "old" }, "new"), false);
	assert.deepEqual(sent(undefined), []);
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
	await settle("message-2", { end: EMPTY_STATE, unreadable: 1 });
	assert.deepEqual(sent("delete"), ["1:heart", "1:thumb"]);
	assert.deepEqual(next["message-2"], saved["message-2"]);
});

test("Chase: a pending charge goes when it posts, and leaves the list of pending ones", async () => {
	const position = { me: { ids: ids(8) } };
	const { deletions, sent } = openRun();
	await deletions.emitRecord(STREAM, { id: "posted-0", title: "x" });
	await deletions.replaced(STREAM, { id: "a-0" }, "posted-0");
	for (const id of ids(8).slice(2)) deletions.noteUnchanged(STREAM, id);
	// The page showed the pending block and its count, and a-1 is not in it.
	const outcome = await deletions.settleList(
		STREAM,
		position,
		read(ids(8).slice(2)),
	);
	assert.deepEqual(sent("delete"), ["a-0", "a-1"]);
	assert.equal(outcome.held, null);
	// Without the block, nothing shows where the pending charges went.
	const hidden = await second({ end: NO_END_SIGNAL }, { listed: [] });
	assert.deepEqual(hidden, { deleted: [], held: "not_read_whole" });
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

test("a replaced record goes when an earlier run stored the new one", async () => {
	const { deletions, sent } = openRun();
	const storedBefore = new Set(["export-1", "export-2", "old-3"]);
	const replaced = (id: string, newId: string) =>
		deletions.replaced(STREAM, { id }, newId, storedBefore);
	assert.equal(await replaced("old-1", "export-1"), true);
	assert.equal(await replaced("old-2", "unknown"), false);
	assert.equal(await replaced("old-3", "old-3"), false);
	// Deleted in this run, so it is no copy any more.
	assert.equal(await replaced("export-2", "export-1"), true);
	assert.equal(await replaced("old-4", "export-2"), false);
	assert.deepEqual(sent("delete"), ["old-1", "export-2"]);
});

test("a replaced record stays when this run read it too", async () => {
	const { deletions, sent } = openRun();
	await deletions.emitRecord(STREAM, { id: "old", title: "x" });
	await deletions.emitRecord(STREAM, { id: "new", title: "x" });
	assert.equal(await deletions.replaced(STREAM, { id: "old" }, "new"), false);
	assert.deepEqual(sent("delete"), []);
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
	for (const id of ids(5)) deletions.noteUnchanged(STREAM, id);
	const saved = { me: { ids: ids(5) } };
	const outcome = await deletions.settleList(STREAM, saved, read(ids(4)));
	assert.deepEqual(sent("delete"), []);
	assert.deepEqual(outcome.position.me?.ids, ids(5));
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
	// Also when an earlier page of this run still had the record.
	await deletions.emitRecord(STREAM, { id: "x", title: "x" });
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
	// @ts-expect-error whether the source can leave out rows has no default
	deletions.settleList(STREAM, undefined, {
		end: TOTAL,
		listed: new Set(["x"]),
		owner: "me",
		unreadable: 0,
	}),
	// @ts-expect-error the end is evidence from the source, not a yes
	deletions.settleList(STREAM, undefined, read([], { end: true })),
	// @ts-expect-error a replaced record needs the id it is stored under now
	deletions.replaced(STREAM, { id: "x" }),
	// @ts-expect-error a mark needs the source's row
	deletions.markedBySource(STREAM, { id: "x" }, { field: "a", value: true }),
];
