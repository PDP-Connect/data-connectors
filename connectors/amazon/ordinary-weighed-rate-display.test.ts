// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	buildOrderItemRecord,
	parseOrderDetailDom,
} from "./parsers.ts";

const html = readFileSync(
	new URL("./__fixtures__/order-detail-fopo-minimal.html", import.meta.url),
	"utf8",
);

test("the purchased item's displayed per-weight price survives record building", () => {
	const detail = parseOrderDetailDom(html);
	assert.ok(detail);
	const weighed = detail.items.find(item => item.weight_quantity === 1.5);
	assert.ok(weighed);
	assert.equal(weighed.price_per_weight_unit, "$3.00");
	const record = buildOrderItemRecord(
		"111-0000000-0000001", "2026-01-01", weighed,
	);
	assert.equal(record.price_per_weight_unit, "$3.00");
	assert.equal(record.price_per_weight_unit_cents, 300);
	assert.equal(record.weight_unit, "lb");
});
