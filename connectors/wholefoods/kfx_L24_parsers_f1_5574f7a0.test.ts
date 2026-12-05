// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { parseOrderDetailDom } from "./parsers.ts";

function orderItem(price: string, delivery: boolean) {
	const item = `<a data-component="itemTitle" href="/dp/B000000001">Whole Foods item</a>
		<span>Qty: 1</span><span>${price}</span>`;
	const html = delivery
		? `<div id="line-items"><div id="test-item-grid-row">${item}</div></div>`
		: `<div data-component="purchasedItemsRightGrid">${item}</div>`;
	const result = parseOrderDetailDom(html);
	assert.equal(result.items.length, 1);
	return result.items[0];
}

test("order item credits are not recorded as positive charges", () => {
	for (const delivery of [false, true]) {
		for (const value of [
			"-$4.50",
			"− $4.50",
			"($4.50)",
			"$-4.50",
			"-$4.50 ($7.00 regular)",
		]) {
			assert.equal(orderItem(value, delivery)?.unitPriceDollars, null, value);
		}
		assert.equal(orderItem("$4.50", delivery)?.unitPriceDollars, 4.5);
	}
});
