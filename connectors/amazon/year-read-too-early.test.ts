// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** A closed year last read before its returns could settle. Invented orders only. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { planIncrementalYears } from "./index.ts";

test("a closed year last read before 1 February of the next year is planned once more", () => {
	const state = (lastScraped: string) => ({
		"2024": { frozen: false, last_scraped: lastScraped, order_count: 3 },
		"2026": {
			frozen: false,
			last_scraped: "2026-06-01T12:00:00.000Z",
			order_count: 1,
		},
	});
	// Read in January 2025, then cut short: planned again in 2026, and
	// planned again while `last_scraped` stays where it was.
	assert.ok(
		planIncrementalYears(
			[2026, 2025, 2024],
			state("2025-01-15T12:00:00.000Z"),
			2026,
		).planned.includes(2024),
		"a year read before February was skipped",
	);
	for (const lastScraped of ["not a time", "2025-02-01T00:30:00+02:00"]) {
		assert.ok(
			planIncrementalYears([2024], state(lastScraped), 2026).planned.includes(
				2024,
			),
		);
	}
	// On or after 1 February 2025: skipped, as before. A full reading
	// moves `last_scraped` past the line, so it is then skipped too.
	for (const lastScraped of [
		"2025-02-01T00:00:00.000Z",
		"2025-06-01T12:00:00.000Z",
		"2026-06-01T12:00:00.000Z",
		"Fri, 02 May 2025 12:00:00 GMT",
		"2025-01-31T23:30:00-02:00",
	]) {
		assert.ok(
			!planIncrementalYears(
				[2026, 2025, 2024],
				state(lastScraped),
				2026,
			).planned.includes(2024),
			`a year read at ${lastScraped} was planned again`,
		);
	}
});
