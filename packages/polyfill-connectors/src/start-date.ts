// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { type ConsentTimeField, isOutsideTimeRange } from "./time-range.ts";

/**
 * A stream's saved position says how far forward it was read. It does not say
 * what the start date (`time_range.since`) left out behind it, so a connector
 * saves that start date with the position, as `read_since`, and reads the
 * stream again when a run asks for an earlier one. The records keep their keys,
 * so what was sent before is replaced, not doubled.
 */

/**
 * True when `since` admits records that a position read under `readSince` left
 * out. No `readSince` means the position was read without a start date, or was
 * saved before start dates were: nothing is known to be missing.
 */
export function startsEarlier(
	since: string | undefined,
	readSince: string | undefined,
	format: ConsentTimeField["format"] = "date-time",
): boolean {
	return (
		readSince !== undefined &&
		(since === undefined ||
			isOutsideTimeRange({ since: readSince }, since, format))
	);
}
