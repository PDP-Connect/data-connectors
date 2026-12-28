// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The list of order years could not be read. Invented orders only. */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Page } from "playwright";
import { discoverYears } from "./index.ts";

test("the year list failing to read is said, and only the current year is taken", async () => {
	const page = (answers: Array<string[] | Error>): Pick<Page, "evaluate"> => {
		let call = 0;
		return {
			evaluate: async () => {
				const answer = answers[call];
				call += 1;
				if (answer instanceof Error) throw answer;
				return answer;
			},
		} as Pick<Page, "evaluate">;
	};
	// Both readings throw: a failure, and the current year still read.
	assert.deepEqual(
		await discoverYears(page([new Error("select"), new Error("links")]), 2026),
		{ failed: true, years: [2026] },
	);
	// One throws, the other finds years: nothing changes.
	assert.deepEqual(
		await discoverYears(page([new Error("select"), ["year-2024"]]), 2026),
		{ failed: false, years: [2024] },
	);
	assert.deepEqual(
		await discoverYears(page([["year-2025"], new Error("links")]), 2026),
		{ failed: false, years: [2025] },
	);
	// Neither throws and nothing is found: as today, the current year.
	assert.deepEqual(await discoverYears(page([[], []]), 2026), {
		failed: false,
		years: [2026],
	});
});
