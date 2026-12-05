// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseOrderDetailDom } from "./parsers.ts";

const checkout = (method: string) => `
  <div id="orderDetails">
    <div data-component="viewPaymentPlanSummaryWidget">Payment method ${method}</div>
    <div data-component="chargeSummary"><ul><li>Grand Total: $14.87</li></ul></div>
  </div>`;

test("masked payment tails are emitted without unrelated summary text", () => {
	for (const value of ["Visa ending in •••• 4242", "Visa ending in ****4242"]) {
		const detail = parseOrderDetailDom(
			checkout(`${value} Rewards message after the card`),
		);
		assert.equal(detail?.payment_method_summary, "Visa ending in 4242");
		assert.equal(detail?.grand_total, "$14.87");
	}
	assert.equal(
		parseOrderDetailDom(checkout("Visa ending in 4242"))
			?.payment_method_summary,
		"Visa ending in 4242",
	);
	assert.equal(
		parseOrderDetailDom(checkout("Gift Card balance"))?.payment_method_summary,
		"Gift Card balance",
	);
});
