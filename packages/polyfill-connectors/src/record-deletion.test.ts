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

const LONG_AGO = ["2026-01-01", "2026-01-02", "2026-01-03"];

/** A saved list in which `away` has been missing for long enough to go. */
const savedList = (all: string[], ...away: string[]) => ({
	ids: all,
	missed: Object.fromEntries(away.map((id) => [id, LONG_AGO])),
});

/** What the last run does when `gone` could go and the read lacks it. */
const lastRun = (more: Partial<ListRead>, listed = ids(3)) =>
	sync({ me: savedList(ids(5), "a-3", "a-4") }, read(listed, more));

// ─── Lists ──────────────────────────────────────────────────────────────

test("an id goes after seven days and three saved runs without it, once", async () => {
	const days = [2, 3, 4, 8, 9, 10];
	const outcomes = await runs(read(ids(5)), ...daily(read(ids(3)), days));
	const gone = ["a-3", "a-4"];
	assert.deepEqual(deletedIn(outcomes), [[], [], [], [], [], gone, []]);
	assert.equal(outcomes[4]?.held, "waiting");
	assert.equal(outcomes[5]?.held, null);
});

test("seven days are not enough without three saved runs", async () => {
	const days = [2, 28, 29, 30];
	const outcomes = await runs(read(ids(5)), ...daily(read(ids(4)), days));
	assert.deepEqual(deletedIn(outcomes), [[], [], [], [], ["a-4"]]);
});

test("a list that is settled again in the same run counts once", async () => {
	const { deletions } = openRun({ day: 30 });
	const settle = (position: unknown) =>
		deletions.settleList(STREAM, position, read(["a-0"]));
	await deletions.emitRecord(STREAM, { id: "a-0", title: "x" });
	const missed = { "a-1": ["2026-12-02"] };
	const first = await settle({ me: { ids: ids(2), missed } });
	const again = await settle(first.position);
	const third = await settle(again.position);
	assert.deepEqual(third.deleted, []);
	assert.equal(third.position.me?.missed?.["a-1"]?.length, 2);
});

test("a list that gets shorter in every run deletes nothing", async () => {
	const sizes = [1000, 500, 250, 125];
	const outcomes = await runs(...sizes.map((size) => read(ids(size))));
	assert.deepEqual(deletedIn(outcomes), [[], [], [], []]);
});

test("a list that the source itself calls empty goes after the same wait", async () => {
	const { deleted, held } = await lastRun({ end: EMPTY_STATE }, []);
	assert.deepEqual(deleted, ["a-3", "a-4"]);
	assert.equal(held, "waiting");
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
	[
		"a source that can leave out rows that still exist",
		{ end: END_SIGNAL, mayOmit: true },
		"source_may_omit",
		ids(3),
	],
] satisfies [string, Partial<ListRead>, string | null, string[]][]) {
	test(`${name} deletes nothing, however long an id is away`, async () => {
		const outcome = await lastRun(more, listed);
		assert.deepEqual(outcome.deleted, []);
		assert.equal(outcome.held, held);
	});
}

const PROVES_NOTHING: Partial<ListRead>[] = [
	{ unreadable: 1 },
	{ end: NO_END_SIGNAL },
	{ mayOmit: true },
];

test("an id that any read lists again starts over, also a read that proves nothing", async () => {
	const short = read(ids(2));
	const all = await Promise.all(
		[{}, ...PROVES_NOTHING].map((more) =>
			runs(
				read(ids(10)),
				...daily(short, [2, 3, 4]),
				[read(ids(10), more), { day: 5 }],
				...daily(short, [9, 10, 11, 15]),
			),
		),
	);
	assert.deepEqual(all.flatMap(deletedIn).flat(), []);
});

test("a read that proves nothing does not count as a run without the id", async () => {
	const short = read(ids(2));
	const all = await Promise.all(
		PROVES_NOTHING.map((more) =>
			runs(
				read(ids(3)),
				...daily(short, [2, 3]),
				...daily(read(ids(2), more), [4, 5]),
				...daily(short, [30, 31]),
			),
		),
	);
	const expected = [[], [], [], [], [], [], ["a-2"]];
	assert.deepEqual(all.map(deletedIn), [expected, expected, expected]);
});

// ─── A lookup per id ────────────────────────────────────────────────────

test("ids that a lookup calls gone go at once, and the others stay", async () => {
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
	const some = await lastRun({ confirmGone });
	assert.deepEqual(some.deleted, []);
	assert.equal(some.held, "not_confirmed");
	// No row was read, so nothing can show whether it is a lookup.
	const none = read([], { confirmGone, end: EMPTY_STATE });
	const outcomes = await runs(read(ids(100)), none);
	assert.deepEqual(outcomes[1], { deleted: [], held: "waiting" });
});

test("an id that a lookup still finds starts over", async () => {
	const empty = read([], { end: EMPTY_STATE });
	const outcomes = await runs(
		read(ids(10)),
		...daily(empty, [2, 3, 4]),
		[read(["b-0"], { confirmGone: () => new Set() }), { day: 8 }],
		[empty, { day: 10 }],
	);
	assert.deepEqual(deletedIn(outcomes).flat(), []);
});

test("a lookup that fails deletes nothing and does not end the sync", async () => {
	const outcome = await lastRun({
		confirmGone: () => Promise.reject(new Error("no answer")),
	});
	assert.deepEqual(outcome.deleted, []);
	assert.equal(outcome.held, "not_confirmed");
	assert.equal(outcome.heldCount, 2);
	// The next lookup that answers still finds them.
	const next = await sync(
		outcome.position,
		read(ids(3), { confirmGone: () => new Set(["a-3", "a-4"]) }),
	);
	assert.deepEqual(next.deleted, ["a-3", "a-4"]);
});

// ─── A damaged position ─────────────────────────────────────────────────

for (const [name, dates] of [
	["the same date three times", ["2026-01-01", "2026-01-01", "2026-01-01"]],
	["dates out of order", ["2026-01-01", "2026-01-03", "2026-01-02"]],
	["words that are no dates", ["2026-01-01", "x", "y"]],
	["a number in place of a date", ["2026-01-01", "2", "3"]],
] as const) {
	test(`a list of missed runs with ${name} proves nothing, and the wait starts again`, async () => {
		const position = { me: { ids: ids(2), missed: { "a-1": dates } } };
		const first = await sync(position, read(ids(1)));
		assert.deepEqual(first.deleted, []);
		assert.equal(first.held, "waiting");
		const outcomes = [];
		let saved: unknown = first.position;
		for (const day of [2, 3, 8]) {
			const next = await sync(saved, read(ids(1)), { day });
			saved = next.position;
			outcomes.push(next.deleted);
		}
		assert.deepEqual(outcomes, [[], [], ["a-1"]]);
	});
}

// ─── Rows that were not stored ──────────────────────────────────────────

test("a record under a new id that was rejected does not cost the old one", async () => {
	const position = { me: savedList(ids(2), "a-1") };
	const listed = read(["a-0", "new"]);
	const outcome = await sync(position, listed, { reject: ["new"] });
	assert.deepEqual(outcome.deleted, []);
	assert.equal(outcome.held, "rows_unreadable");
	assert.equal(outcome.heldCount, 1);
	// The new id is not stored, so it cannot go missing later.
	assert.deepEqual(outcome.position.me?.ids, ids(2));
	const next = await sync(outcome.position, listed);
	assert.deepEqual(next.deleted, ["a-1"]);
});

test("a rejected or skipped row holds, also when the connector did not hand it over", async () => {
	const position = { me: savedList(ids(2), "a-1") };
	const rejected = openRun();
	await rejected.deletions.emitRecord(STREAM, { id: "a-0", title: "x" });
	await rejected.deletions.emitRecord(STREAM, { id: "new" });
	const skipped = openRun();
	await skipped.deletions.emitRecord(STREAM, { id: "a-0", title: "x" });
	const outcomes = await Promise.all([
		rejected.deletions.settleList(STREAM, position, read(["a-0"])),
		skipped.deletions.settleList(STREAM, position, read(["a-0", "new"])),
	]);
	for (const { deleted, held } of outcomes) {
		assert.deepEqual(deleted, []);
		assert.equal(held, "rows_unreadable");
	}
});

test("an item that is added again after a stopped run is sent again", async () => {
	const position = { me: savedList(ids(5), "a-4") };
	const stopped = await sync(position, read(ids(4)));
	assert.deepEqual(stopped.deleted, ["a-4"]);
	// The run stopped before its STATE, so the next one has the old position.
	const next = await sync(position, read(ids(5)));
	assert.deepEqual(next.deleted, []);
	assert.deepEqual(next.sent(undefined), ids(5));
	assert.deepEqual({ ...next.position }, { me: { ids: ids(5) } });
});

// ─── Accounts and positions ─────────────────────────────────────────────

test("coming back to the first account deletes what went meanwhile", async () => {
	const other = await sync(
		{ me: savedList(ids(5), "a-4") },
		read(ids(4, "b"), { owner: "other" }),
	);
	assert.deepEqual(other.deleted, []);
	const back = await sync(other.position, read(ids(4)));
	assert.deepEqual(back.deleted, ["a-4"]);
});

test("a record that two accounts have goes when neither lists it", async () => {
	const position = {
		me: savedList(ids(3), "a-2"),
		other: savedList(["a-2", "b-0"], "a-2"),
	};
	const mine = await sync(position, read(ids(2)));
	assert.deepEqual(mine.deleted, []);
	assert.equal(mine.held, null);
	const theirs = await sync(mine.position, read(["b-0"], { owner: "other" }));
	assert.deepEqual(theirs.deleted, ["a-2"]);
});

test("a position from before this module deletes nothing and starts the list", async () => {
	const old = { fingerprints: { "a-9": "x" }, record_ids: ["a-9"] };
	const { deleted, position } = await sync(old, read(ids(2)));
	assert.deepEqual(deleted, []);
	assert.deepEqual({ ...position }, { me: { ids: ids(2) } });
});

// ─── Limited requests ───────────────────────────────────────────────────

for (const [name, scope] of [
	["a start date", { time_range: { since: "2026-01-01" } }],
	["an end date", { time_range: { until: "2026-12-01" } }],
	["some ids", { resources: ["a-0", "a-4"] }],
] satisfies [string, Partial<StreamScope>][]) {
	test(`a request with ${name} deletes nothing from a list, and forgets nothing`, async () => {
		const me = savedList(ids(6), "a-4");
		const outcome = await sync({ me }, read(ids(4)), { scope });
		assert.deepEqual(outcome.deleted, []);
		assert.equal(outcome.held, "request_is_limited");
		// Nor does it count as a run without a-5.
		assert.deepEqual({ ...outcome.position }, { me });
		// Asking the runtime about a-4 would stop it from saving any position.
		assert.equal(outcome.runtime.withheldAtOrAfterUntil.size, 0);
	});
}

test("a record whose date was changed to one outside the request stays", async () => {
	const moved = "2026-01-05";
	const outcome = await sync(
		{ me: savedList(["2026-06-01"], "2026-06-01") },
		read([moved]),
		{ scope: { time_range: { since: "2026-05-01" } }, when: (id) => id },
	);
	assert.deepEqual(outcome.sent(undefined), []);
	assert.deepEqual(outcome.deleted, []);
	assert.deepEqual(outcome.position.me?.ids, ["2026-06-01"]);
});

test("a runtime that takes no deletions gets none, and nothing looks deleted", async () => {
	const saved = { me: savedList(ids(3), "a-2") };
	const outcome = await sync(saved, read(ids(2)), { isTombstone: undefined });
	assert.equal(outcome.held, "runtime_takes_no_deletions");
	assert.equal(outcome.heldCount, 1);
	assert.deepEqual(outcome.position.me?.ids, ids(3));
	// Not sent as an ordinary record either.
	assert.deepEqual(outcome.sent(undefined), ids(2));
	const { deletions, sent } = openRun({ isTombstone: undefined });
	await deletions.emitRecord(STREAM, { id: "new", title: "x" });
	assert.equal(await deletions.replaced(STREAM, { id: "old" }, "new"), false);
	assert.deepEqual(sent(undefined), ["new"]);
});

// ─── The connectors that move to this module ────────────────────────────

test("Signal: each message is the owner of its reactions, and has its own list", async () => {
	const saved = {
		"message-1": savedList(["1:heart", "1:thumb"], "1:heart", "1:thumb"),
		"message-2": savedList(["2:heart"], "2:heart"),
	};
	const { deletions, sent } = openRun();
	const settle = (owner: keyof typeof saved, more: Partial<ListRead>) => {
		const list = read([], { end: EMPTY_STATE, owner, ...more });
		return deletions.settleList(STREAM, { [owner]: saved[owner] }, list);
	};
	await settle("message-1", {});
	// A renamed field makes the reaction unreadable. It was not taken back.
	const second = await settle("message-2", { unreadable: 1 });
	assert.deepEqual(sent("delete"), ["1:heart", "1:thumb"]);
	assert.deepEqual(second.position["message-2"], saved["message-2"]);
});

test("Chase: a pending charge goes when it posts, and leaves the list of pending ones", async () => {
	const pending = ids(4).slice(2);
	const { deletions, sent } = openRun();
	await Promise.all(
		["posted-0", ...pending].map((id) =>
			deletions.emitRecord(STREAM, { id, title: "x" }),
		),
	);
	await deletions.replaced(STREAM, { id: "a-0" }, "posted-0");
	assert.deepEqual(sent("delete"), ["a-0"]);
	// The page showed the pending block and its count, and a-1 is not in it.
	const outcome = await deletions.settleList(
		STREAM,
		{ me: savedList(ids(4), "a-1") },
		read(pending),
	);
	assert.deepEqual(outcome.deleted, ["a-1"]);
	assert.deepEqual({ ...outcome.position }, { me: { ids: pending } });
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
	assert.equal(await replaced("new", "new"), false);
	assert.deepEqual(sent("delete"), ["old"]);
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
	await Promise.all(
		ids(5).map((id) => deletions.emitRecord(STREAM, { id, title: "x" })),
	);
	const outcome = await deletions.settleList(
		STREAM,
		{ me: savedList(ids(5), "a-4") },
		read(ids(4)),
	);
	assert.deepEqual(sent("delete"), []);
	assert.deepEqual({ ...outcome.position }, { me: { ids: ids(5) } });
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
