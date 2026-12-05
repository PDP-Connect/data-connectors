// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseOrderDetailDom } from "./parsers.ts";

const detail = (text: string) =>
	parseOrderDetailDom(`
  <div id="orderDetails"><div data-component="alerts">${text}</div></div>`);

test("escaped markup is not an Amazon order status", () => {
	const withMarkup = detail("Delivery &lt;placeholder&gt; copy");
	assert.ok(withMarkup);
	assert.equal(withMarkup.status_detail, null);
	assert.equal(
		detail("Delivered; left at the door.")?.status_detail,
		"Delivered; left at the door.",
	);
});
