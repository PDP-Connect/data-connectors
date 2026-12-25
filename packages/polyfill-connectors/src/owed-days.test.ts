// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import {
	addDays,
	DayDebt,
	dayCount,
	type OwedSpan,
	readOwed,
	setApart,
	withoutDays,
} from "./owed-days.ts";

const LIMITS = { from: "2011-01-01", to: "2026-11-05" };

/** A source that refuses any read holding one of `bad`; `days` collects what it gave. */
function source(bad: string[], days: string[] = []) {
	return async ({ from, to }: OwedSpan) => {
		if (bad.some((day) => from <= day && day <= to))
			return { outcome: "refused" as const };
		for (let day = from; day <= to; day = addDays(day, 1)) days.push(day);
		return { outcome: "read" as const };
	};
}

test("a refused month is read in the same run, all but the refused day", async () => {
	const debt = new DayDebt([], "2026-11-05");
	debt.refused({ from: "2026-05-01", to: "2026-05-31" });
	const days: string[] = [];
	await debt.pay(LIMITS, 31, source(["2026-05-17"], days));
	assert.equal(new Set(days).size, 30);
	assert.deepEqual(debt.owed("2026-10-15"), [
		{ from: "2026-05-17", to: "2026-05-17", tries: 1, tried: "2026-11-05" },
	]);
	assert.deepEqual(debt.gaveUp, []);
});

test("a day is given up after it was refused on three different days, not three times", async () => {
	let saved: OwedSpan[] = [{ from: "2026-05-17", to: "2026-05-17" }];
	const run = async (today: string) => {
		const debt = new DayDebt(saved, today);
		await debt.pay(LIMITS, 31, source(["2026-05-17"]));
		saved = debt.owed("2026-10-15");
		return debt.gaveUp.length;
	};
	assert.deepEqual(
		[
			await run("2026-11-01"),
			await run("2026-11-01"),
			await run("2026-11-01"),
			await run("2026-11-02"),
			await run("2026-11-03"),
		],
		[0, 0, 0, 0, 1],
	);
	assert.deepEqual(saved, []);
	assert.equal(await run("2026-11-04"), 0);
});

test("a day given up is left out of the days read again while they hold it", () => {
	const refused = {
		from: "2026-11-01",
		to: "2026-11-01",
		tries: 3,
		tried: "2026-11-04",
	};
	const debt = new DayDebt([refused], "2026-11-05");
	assert.deepEqual(debt.owed("2026-10-15"), [refused]);
	assert.deepEqual(debt.owed("2026-11-02"), []);
	assert.deepEqual(
		withoutDays({ from: "2026-10-15", to: "2026-11-04" }, setApart([refused])),
		[
			{ from: "2026-10-15", to: "2026-10-31" },
			{ from: "2026-11-02", to: "2026-11-04" },
		],
	);
	// The days around a record that cannot be read are fine, so those are still read again.
	assert.deepEqual(setApart([{ ...refused, read: true }]), []);
});

test("a source that refuses everything is asked a few times and loses no day", async () => {
	const span = { from: "2026-05-01", to: "2026-05-31" };
	const debt = new DayDebt([span], "2026-11-05");
	let reads = 0;
	await debt.pay(LIMITS, 31, async () => {
		reads += 1;
		return { outcome: "refused" };
	});
	assert.equal(reads, 6);
	const owed = debt.owed("2026-10-15");
	assert.equal(
		owed.reduce((sum, part) => sum + dayCount(part), 0),
		31,
	);
	assert.deepEqual(withoutDays(span, owed), []);
});

test("days outside the granted range stay owed and are not asked for", async () => {
	const debt = new DayDebt(
		[{ from: "2026-03-01", to: "2026-03-28" }],
		"2026-11-05",
	);
	const days: string[] = [];
	await debt.pay(
		{ from: "2026-03-10", to: "2026-11-05" },
		31,
		source([], days),
	);
	assert.deepEqual([days[0], days.at(-1)], ["2026-03-10", "2026-03-28"]);
	assert.deepEqual(debt.owed("2026-10-15"), [
		{ from: "2026-03-01", to: "2026-03-09" },
	]);
});

test("readOwed keeps what reads and drops the rest", () => {
	const kept = [
		{ from: "2026-10-01", to: "2026-10-04" },
		{ from: "2026-10-06", to: "2026-10-06", tries: 2, tried: "2026-10-09" },
		{
			from: "2026-10-07",
			to: "2026-10-08",
			tries: 1,
			tried: "2026-10-09",
			read: true,
		},
	];
	assert.deepEqual(readOwed(kept), kept);
	assert.deepEqual(
		readOwed([
			null,
			{ from: "2026-10-04", to: "2026-10-01" },
			{ from: "2026-02-30", to: "2026-03-01" },
			{ from: "2026-10-04", to: "2026-10-04", tries: "3", tried: "x" },
		]),
		[{ from: "2026-10-04", to: "2026-10-04" }],
	);
	assert.deepEqual(readOwed("nope"), []);
});
