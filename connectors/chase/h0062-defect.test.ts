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

test("a balance column after the amount is not read as the amount", () => {
	assert.equal(
		row("May 14, 2026,CHECKING MERCHANT,-$39.08,$1,234.56")[0]?.amount_cents,
		-3908,
	);
	assert.equal(
		row("01/31/2026, Purchase with $5.00 reward, -$27.84, $512.10")[0]
			?.amount_cents,
		-2784,
	);
	assert.equal(
		row("Pending (3), Deposit fixture, +$9.10, $2,000.00")[0]?.amount_cents,
		910,
	);
});
