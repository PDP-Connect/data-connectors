// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import {
	RUN_WALL_CLOCK_BUDGET_MS,
	startRunWallClockBudget,
} from "./run-wall-clock-budget.ts";

test("the run budget counts from the start of the run, not from the first check", () => {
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

test("a run that began before its first check starts already spent", () => {
	const runStart = 5_000;
	const budget = startRunWallClockBudget(
		() => runStart + RUN_WALL_CLOCK_BUDGET_MS + 10,
		runStart,
	);
	assert.equal(budget.shouldStop(), true);
});
