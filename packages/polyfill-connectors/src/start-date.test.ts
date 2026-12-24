// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { planRead } from "./start-date.ts";

const JUNE = "2026-06-01T00:00:00Z";
const DECEMBER = "2026-12-01T00:00:00Z";
const at = (read_since?: string | null) => ({
	last: "2026-12-10T00:00:00Z",
	...(read_since === undefined ? {} : { read_since }),
});

const cases: [
	name: string,
	saved: ReturnType<typeof at>,
	since: string | undefined,
	goesOn: boolean,
][] = [
	["the same start date", at(JUNE), JUNE, true],
	[
		"the same instant in another zone",
		at(JUNE),
		"2026-06-01T02:00:00+02:00",
		true,
	],
	["a later start date", at(JUNE), DECEMBER, true],
	["an earlier start date", at(DECEMBER), JUNE, false],
	["no start date any more", at(DECEMBER), undefined, false],
	["read without a start date before", at(null), undefined, true],
	["a first start date after a full read", at(null), JUNE, true],
	["an unknown start date", at(), undefined, false],
	["an unknown start date, and one now", at(), JUNE, false],
];

for (const [name, saved, since, goesOn] of cases) {
	test(`${name}: ${goesOn ? "goes on" : "reads again"}`, () => {
		const plan = planRead(saved, since);
		assert.equal(plan.prior, goesOn ? saved : undefined);
		assert.equal(plan.readAgain === null, goesOn);
		assert.deepEqual(plan.finished, { read_since: since ?? null });
		assert.deepEqual(
			plan.unfinished,
			saved,
			"an unfinished read owes the same",
		);
	});
}

test("a first read has nothing to say, and is not unknown when it stops early", () => {
	const first = planRead(undefined, JUNE);
	assert.equal(first.prior, undefined);
	assert.equal(first.readAgain, null);
	assert.equal(planRead(first.unfinished, JUNE).readAgain, null);
});

test("calendar dates compare as dates", () => {
	const saved = at("2026-12-01");
	assert.equal(planRead(saved, "2026-12-01", "date").prior, saved);
	assert.equal(planRead(saved, "2026-11-30", "date").prior, undefined);
});
