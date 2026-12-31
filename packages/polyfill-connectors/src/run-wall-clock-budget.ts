// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { RunBudget } from "./run-budget.ts";

/**
 * Wall-clock budget, in ms, for one collection run of a connector that cannot
 * finish a long sync in one go.
 *
 * One known host stops a run after 25 minutes without naming an end time.
 * Its fallback budget of 18 minutes leaves seven minutes to finish the
 * request or page in flight, emit the retryable skip and save the sync state.
 * A host that names PDPP_RUN_ENDS_AT instead is not limited to 25 minutes.
 *
 * A connector may stop a run at this budget only when the next sync resumes
 * past the point where it stopped. A budget that restarts the same walk
 * stops every retry at the same place and a long history never finishes.
 */
export const RUN_WALL_CLOCK_BUDGET_MS = 18 * 60_000;
const SAVE_MARGIN_MS = 7 * 60_000;

/**
 * When this run began: a connector run is one process, and the hosted limit
 * counts from its start. Taken when this module loads, ahead of the browser
 * launch, sign-in and everything else the run does before it collects, so
 * that setup time is charged to the budget rather than added to the margin.
 */
const RUN_STARTED_AT_MS = Date.now();

/**
 * When a run must stop reading, if the host names its end; null if it does
 * not. For a connector with a time limit of its own, which must not pass it.
 */
export function namedRunStopMs(
	startedAtMs: number = RUN_STARTED_AT_MS,
): number | null {
	const end = process.env.PDPP_RUN_ENDS_AT;
	if (end === undefined) return null;
	const endsAtMs = Date.parse(end);
	// Only canonical UTC instants with milliseconds; reject local times and
	// calendar dates that Date.parse silently normalizes. An end that passes
	// while the run goes on stays its end.
	if (
		!Number.isFinite(endsAtMs) ||
		new Date(endsAtMs).toISOString() !== end ||
		endsAtMs <= startedAtMs
	) {
		return null;
	}
	const duration = endsAtMs - startedAtMs;
	// For short runs reserve the same 7/25 share, rounded up to a ms;
	// for longer runs reserve seven minutes.
	return endsAtMs - Math.min(SAVE_MARGIN_MS, Math.ceil((duration * 7) / 25));
}

function wallClockBudget(startedAtMs: number): number {
	const stop = namedRunStopMs(startedAtMs);
	return stop === null ? RUN_WALL_CLOCK_BUDGET_MS : stop - startedAtMs;
}

/** A `RunBudget` whose wall clock counts from the start of the run. */
class RunStartBudget extends RunBudget {
	private readonly clock: () => number;
	private readonly startedAtMs: number;

	constructor(clock: () => number, startedAtMs: number) {
		super({ maxWallClockMs: wallClockBudget(startedAtMs), now: clock });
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
