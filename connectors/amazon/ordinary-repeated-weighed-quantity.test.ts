// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	buildOrderItemRecord,
	combineRepeatedItems,
	parseOrderDetailDom,
} from "./parsers.ts";

const html = readFileSync(
	new URL("./__fixtures__/order-detail-fopo-minimal.html", import.meta.url),
	"utf8",
);

test("two weighed shipments preserve the sum of their purchased weights", () => {
	const detail = parseOrderDetailDom(html);
	assert.ok(detail);
	const weighed = detail.items.find(item => item.weight_quantity === 1.5);
	assert.ok(weighed);
	const combined = combineRepeatedItems([
		weighed,
		{ ...weighed, weight_quantity: 0.5, line_total: "$1.50" },
	]);
	assert.equal(combined.length, 1);
	const record = buildOrderItemRecord(
		"111-0000000-0000001", "2026-01-01", combined[0]!,
	);
	assert.equal(record.quantity, 1);
	assert.equal(record.weight_unit, "lb");
	assert.equal(record.weight_quantity, 2);
	assert.equal(record.line_total_cents, 600);
});
