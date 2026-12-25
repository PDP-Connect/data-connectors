// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Tests for the two cursor defects that let Chase collection stall silently.
 *
 * 1. `chooseActivity` picked "Since last statement" for a recent cursor.
 *    That option starts at the last statement, not at the cursor, so when a
 *    statement closed after the last run, the days between the cursor and the
 *    statement were never downloaded and the run still reported success.
 *
 * 2. `per_account` cursors were carried forward wholesale, so an account
 *    that disappeared from `discoverAccounts()` kept its cursor forever and
 *    was skipped silently with no gap emitted.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	chooseActivity,
	cursorAgeInDays,
	prunePerAccountCursors,
} from "./parsers.ts";
import type { TransactionCursor, TransactionsStateShape } from "./types.ts";

const ACCOUNT = "acct-1";
const RUN_DATE = "2026-08-20";
const RUN_TIME = `${RUN_DATE}T18:00:00.000Z`;

function stateWithCursor(maxSeenDate: string): TransactionsStateShape {
	return {
		per_account: {
			[ACCOUNT]: { max_seen_date: maxSeenDate, no_gaps: true },
		},
	};
}

// ─── cursorAgeInDays ─────────────────────────────────────────────────────

test("cursorAgeInDays measures whole days between cursor and run date", () => {
	assert.equal(cursorAgeInDays("2026-08-10", RUN_DATE), 10);
	assert.equal(cursorAgeInDays("2026-08-20", RUN_DATE), 0);
});

test("cursorAgeInDays tolerates a full ISO timestamp", () => {
	assert.equal(cursorAgeInDays("2026-08-10T12:34:56Z", RUN_DATE), 10);
});

test("cursorAgeInDays returns null for an unparseable date", () => {
	// Must NOT read as fresh — the caller takes the safe path on null.
	assert.equal(cursorAgeInDays("not-a-date", RUN_DATE), null);
	assert.equal(cursorAgeInDays("", RUN_DATE), null);
});

// ─── chooseActivity: an explicit scope still wins ────────────────────────

test("chooseActivity honours an explicit time_range over any cursor", () => {
	const requested = new Map([
		[
			"transactions",
			{ time_range: { since: "2026-05-01", until: "2026-07-31" } },
		],
	]);
	const choice = chooseActivity(
		requested,
		stateWithCursor("2026-08-19"),
		"transactions",
		ACCOUNT,
		RUN_TIME,
	);
	assert.equal(choice.activity, "date_range");
	assert.deepEqual(choice.dateRange, { from: "2026-05-01", to: "2026-07-31" });
});

test("chooseActivity bootstraps with 'all' when there is no cursor", () => {
	const choice = chooseActivity(
		new Map(),
		{},
		"transactions",
		ACCOUNT,
		RUN_TIME,
	);
	assert.equal(choice.activity, "all");
});

// ─── chooseActivity: an export starts before the saved position ──────────

test("chooseActivity starts just before the cursor, however recent it is", () => {
	// A run on Aug 1 saw everything to Jul 31, and a statement closed on Aug 5.
	// "Since last statement" on Aug 8 would leave out Aug 1 to Aug 5.
	for (const [cursor, runDate, from] of [
		["2026-07-31", "2026-08-08", "2026-06-16"],
		["2026-08-19", RUN_DATE, "2026-07-05"],
		["2026-07-26", RUN_DATE, "2026-06-11"],
		["2026-05-22", RUN_DATE, "2026-04-07"],
	] as const) {
		assert.deepEqual(
			chooseActivity(
				new Map(),
				stateWithCursor(cursor),
				"transactions",
				ACCOUNT,
				`${runDate}T18:00:00.000Z`,
			),
			{ activity: "date_range", dateRange: { from, to: runDate } },
		);
	}
});

test("chooseActivity reads everything when the position may have days missing before it", () => {
	// Versions that used "Since last statement" could leave such days, and a
	// later export of another kind hid that it had been used.
	for (const last_activity of [
		"since_last_statement",
		"date_range",
		"all",
	] as const) {
		const state = {
			per_account: {
				[ACCOUNT]: { last_activity, max_seen_date: "2026-08-19" },
			},
		};
		assert.deepEqual(
			chooseActivity(new Map(), state, "transactions", ACCOUNT, RUN_TIME),
			{ activity: "all" },
		);
	}
});

test("chooseActivity never asks for a day that has not begun in the US", () => {
	// 8 PM on Aug 19 in New York is already Aug 20 in UTC.
	const choice = chooseActivity(
		new Map(),
		stateWithCursor("2026-08-19"),
		"transactions",
		ACCOUNT,
		"2026-08-20T00:30:00.000Z",
	);
	assert.deepEqual(choice.dateRange, { from: "2026-07-05", to: "2026-08-19" });
});

test("a request with a start date never asks for a day that has not begun in the US", () => {
	const rangeFor = (time_range: { since: string; until?: string }) =>
		chooseActivity(
			new Map([["transactions", { time_range }]]),
			{},
			"transactions",
			ACCOUNT,
			"2026-08-20T00:30:00.000Z",
		).dateRange;
	assert.deepEqual(rangeFor({ since: "2026-08-01" }), {
		from: "2026-08-01",
		to: "2026-08-19",
	});
	assert.deepEqual(rangeFor({ since: "2026-08-20" }), {
		from: "2026-08-19",
		to: "2026-08-19",
	});
	assert.deepEqual(rangeFor({ since: "2026-08-01", until: "2026-12-01" }), {
		from: "2026-08-01",
		to: "2026-08-19",
	});
});

test("chooseActivity reads everything when the cursor is not a date", () => {
	const choice = chooseActivity(
		new Map(),
		stateWithCursor("garbage"),
		"transactions",
		ACCOUNT,
		RUN_TIME,
	);
	assert.equal(choice.activity, "all");
});

test("chooseActivity never starts after the run date", () => {
	const choice = chooseActivity(
		new Map(),
		stateWithCursor("2027-01-01"),
		"transactions",
		ACCOUNT,
		RUN_TIME,
	);
	assert.deepEqual(choice, {
		activity: "date_range",
		dateRange: { from: "2026-07-06", to: RUN_DATE },
	});
});

// ─── prunePerAccountCursors ──────────────────────────────────────────────

const CURSORS: Record<string, TransactionCursor> = {
	"acct-1": { max_seen_date: "2026-08-19" } as TransactionCursor,
	"acct-2": { max_seen_date: "2026-08-18" } as TransactionCursor,
	"acct-gone": { max_seen_date: "2025-01-01" } as TransactionCursor,
};

test("prunePerAccountCursors drops cursors for undiscovered accounts", () => {
	const { kept, dropped } = prunePerAccountCursors(
		CURSORS,
		new Set(["acct-1", "acct-2"]),
	);
	assert.deepEqual(Object.keys(kept).sort(), ["acct-1", "acct-2"]);
	assert.deepEqual(dropped, ["acct-gone"]);
});

test("prunePerAccountCursors keeps every cursor when all accounts are present", () => {
	const { kept, dropped } = prunePerAccountCursors(
		CURSORS,
		new Set(["acct-1", "acct-2", "acct-gone"]),
	);
	assert.deepEqual(Object.keys(kept).sort(), ["acct-1", "acct-2", "acct-gone"]);
	assert.deepEqual(dropped, []);
});

test("prunePerAccountCursors reports the drop rather than swallowing it", () => {
	// The orphaned cursor must be VISIBLE: a vanished account may be a closed
	// account or a discovery regression, and silently dropping it hides both.
	const { dropped } = prunePerAccountCursors(CURSORS, new Set(["acct-1"]));
	assert.deepEqual(
		[...dropped].sort((a, b) => a.localeCompare(b)),
		["acct-2", "acct-gone"],
	);
});

test("prunePerAccountCursors handles an empty cursor map", () => {
	const { kept, dropped } = prunePerAccountCursors({}, new Set(["acct-1"]));
	assert.deepEqual(kept, {});
	assert.deepEqual(dropped, []);
});
