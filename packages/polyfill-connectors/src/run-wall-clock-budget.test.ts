// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
	namedRunStopMs,
	RUN_WALL_CLOCK_BUDGET_MS,
	startRunWallClockBudget,
} from "./run-wall-clock-budget.ts";

test("the run budget counts from the start of the run, not from the first check", (t) => {
	setDeadline(t, undefined);
	const runStart = 1_000_000;
	let now = runStart;
	const budget = startRunWallClockBudget(() => now, runStart);
	// Setup that runs before the first check is charged to the budget.
	now = runStart + RUN_WALL_CLOCK_BUDGET_MS - 1;
	assert.equal(budget.shouldStop(), false);
	assert.equal(budget.remainingWallClockMs(), 1);
	now = runStart + RUN_WALL_CLOCK_BUDGET_MS;
	assert.equal(budget.tripReason(), "max_wall_clock");
	assert.equal(budget.remainingWallClockMs(), 0);
});

test("a run that began before its first check starts already spent", (t) => {
	setDeadline(t, undefined);
	const runStart = 5_000;
	const budget = startRunWallClockBudget(
		() => runStart + RUN_WALL_CLOCK_BUDGET_MS + 10,
		runStart,
	);
	assert.equal(budget.shouldStop(), true);
});

function setDeadline(t: TestContext, value: string | undefined): void {
	const prior = process.env.PDPP_RUN_ENDS_AT;
	if (value === undefined) delete process.env.PDPP_RUN_ENDS_AT;
	else process.env.PDPP_RUN_ENDS_AT = value;
	t.after(() => {
		if (prior === undefined) delete process.env.PDPP_RUN_ENDS_AT;
		else process.env.PDPP_RUN_ENDS_AT = prior;
	});
}

const START = Date.parse("2026-12-31T18:00:00.000Z");
const minute = 60_000;
for (const [duration, margin] of [
	[4 * 60 * minute, 7 * minute],
	[25 * minute, 7 * minute],
	[10_000, 2_800],
	[1, 1],
] as const) {
	test(`host deadline ${duration}ms leaves ${margin}ms to finish`, (t) => {
		setDeadline(t, new Date(START + duration).toISOString());
		let now = START;
		const budget = startRunWallClockBudget(() => now, START);
		assert.equal(budget.remainingWallClockMs(), duration - margin);
		assert.equal(namedRunStopMs(START), START + duration - margin);
		if (duration > margin) {
			now = START + duration - margin - 1;
			assert.equal(budget.shouldStop(), false);
		}
		now = START + duration - margin;
		assert.equal(budget.shouldStop(), true);
	});
}

test("host deadline counts setup time against the run", (t) => {
	setDeadline(t, new Date(START + 25 * minute).toISOString());
	const budget = startRunWallClockBudget(() => START + 10 * minute, START);
	assert.equal(budget.remainingWallClockMs(), 8 * minute);
});

for (const [name, value] of [
	["past", new Date(START - 1).toISOString()],
	["now", new Date(START).toISOString()],
	["unreadable", "not a date"],
	["without zone", "2026-12-31T22:00:00.000"],
	["invalid calendar date", "2027-02-30T18:00:00.000Z"],
] as const) {
	test(`host deadline ${name} falls back to 18 minutes`, (t) => {
		setDeadline(t, value);
		const budget = startRunWallClockBudget(() => START, START);
		assert.equal(budget.remainingWallClockMs(), RUN_WALL_CLOCK_BUDGET_MS);
		assert.equal(namedRunStopMs(START), null);
	});
}

test("setup consuming the available deadline budget stops new work immediately", (t) => {
	setDeadline(t, new Date(START + 10 * minute).toISOString());
	const budget = startRunWallClockBudget(() => START + 8 * minute, START);
	assert.equal(budget.shouldStop(), true);
	assert.equal(budget.remainingWallClockMs(), 0);
});

test("an end that passed while the run went on stops it at once", (t) => {
	setDeadline(t, new Date(START + minute).toISOString());
	const budget = startRunWallClockBudget(() => START + 2 * minute, START);
	assert.equal(budget.shouldStop(), true);
});
