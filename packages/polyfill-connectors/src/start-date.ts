// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { type ConsentTimeField, isOutsideTimeRange } from "./time-range.ts";

/**
 * A stream's saved position says how far forward it was read. It does not say
 * what the start date (`time_range.since`) left out behind it. So every
 * position also holds the start date it was read under, as `read_since`:
 *
 * - a date: older records were left out;
 * - `null`: the stream was read without a start date;
 * - missing: unknown, because an older version saved the position.
 *
 * When this run's start date is earlier, or the saved one is unknown, the
 * position is not used and the stream is read again. Records keep their keys,
 * so what was sent before is replaced, not doubled.
 */
export interface ReadSince {
	read_since?: string | null;
}

export interface ReadPlan<Position extends ReadSince> {
	/** The saved position to go on from, or undefined to read from the start. */
	prior: Position | undefined;
	/** One sentence for the person when a saved position is not used, else null. */
	readAgain: string | null;
	/**
	 * Save this with a new position, once everything up to that position was
	 * read by this plan: at the end of a list that runs from new to old, or at
	 * any stop of a list that runs from old to new.
	 */
	finished: { read_since: string | null };
	/**
	 * Save this instead when the read stopped before that. It is the saved
	 * position as it was, so the next run still knows what it owes.
	 */
	unfinished: Position | { read_since: string | null };
}

/** Decides where a stream's read starts, and what to save when it stops. */
export function planRead<Position extends ReadSince>(
	saved: Position | null | undefined,
	since: string | undefined,
	format: ConsentTimeField["format"] = "date-time",
): ReadPlan<Position> {
	const readAgain = saved
		? whyReadAgain(saved.read_since, since, format)
		: null;
	const finished = { read_since: since ?? null };
	return {
		prior: saved && readAgain === null ? saved : undefined,
		readAgain,
		finished,
		unfinished: saved ?? finished,
	};
}

function whyReadAgain(
	readSince: string | null | undefined,
	since: string | undefined,
	format: ConsentTimeField["format"],
): string | null {
	if (readSince === undefined) {
		return "Reading everything again once, because an older version did not note which start date it used";
	}
	const startsEarlier =
		readSince !== null &&
		(since === undefined ||
			isOutsideTimeRange({ since: readSince }, since, format));
	return startsEarlier
		? "Reading everything again once, because the start date is now earlier"
		: null;
}
