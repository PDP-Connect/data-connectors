// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCurrentActivityDom } from "./parsers.ts";

const row = (data: string) =>
	parseCurrentActivityDom(
		`<table><tr class="mds-activity-table__row" data-values="${data}"><td>Fixture</td></tr></table>`,
		"2026-02-03",
	);

test("a transaction amount comes from the rightmost money token, not the description", () => {
	const [purchase] = row("01/31/2026, Purchase with $5.00 reward, -$27.84");
	assert.ok(purchase);
	assert.equal(purchase.amount_cents, -2784);
	const [credit] = row("01/31/2026, Purchase promotion $3.00, +$9.10");
	assert.equal(credit?.amount_cents, 910);
	assert.equal(
		row("Pending (3), Purchase fixture, $5.00")[0]?.amount_cents,
		-500,
	);
});
