// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { RunBudget } from "./run-budget.ts";

/**
 * Wall-clock budget, in ms, for one collection run of a connector that cannot
 * finish a long sync in one go.
 *
 * The hosted runtime stops a run after its default 25-minute limit and exposes
 * no deadline to the connector. Stopping new work at 18 minutes leaves time to
 * finish the request or page in flight, emit the retryable skip and save the
 * sync state before that limit, so the next run continues where this one
 * stopped.
 *
 * A connector may stop a run at this budget only when the next sync resumes
 * past the point where it stopped. A budget that restarts the same walk
 * stops every retry at the same place and a long history never finishes.
 */
export const RUN_WALL_CLOCK_BUDGET_MS = 18 * 60_000;

/**
 * When this run began: a connector run is one process, and the hosted limit
 * counts from its start. Taken when this module loads, ahead of the browser
 * launch, sign-in and everything else the run does before it collects, so
 * that setup time is charged to the budget rather than added to the margin.
 */
const RUN_STARTED_AT_MS = Date.now();

/** A run that goes on to the end. */
export const NO_RUN_LIMIT: Pick<RunBudget, "shouldStop"> = {
	shouldStop: () => false,
};

/**
 * Whether this host has said that it keeps the place a stopped run leaves. One
 * that drops it, or says nothing (the phone), would read the same part again,
 * run after run, so there no run may stop early.
 */
export function keepsPlaceOfStoppedRun(host: {
	dropsPlaceBesideNotice?: boolean | undefined;
}): boolean {
	return host.dropsPlaceBesideNotice === false;
}

/** A `RunBudget` whose wall clock counts from the start of the run. */
class RunStartBudget extends RunBudget {
	private readonly clock: () => number;
	private readonly startedAtMs: number;

	constructor(clock: () => number, startedAtMs: number) {
		super({ maxWallClockMs: RUN_WALL_CLOCK_BUDGET_MS, now: clock });
		this.clock = clock;
		this.startedAtMs = startedAtMs;
	}

	override elapsedMs(): number {
		return Math.max(0, this.clock() - this.startedAtMs);
	}
}

/**
 * The run's wall-clock budget, anchored at the start of the run and not at
 * the first check, so the margin before the hosted limit is known. Tests pass
 * their own clock and start.
 */
export function startRunWallClockBudget(
	clock: () => number = Date.now,
	startedAtMs: number = RUN_STARTED_AT_MS,
): RunBudget {
	return new RunStartBudget(clock, startedAtMs);
}
