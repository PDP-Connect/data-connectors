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

test("a product in two shipments keeps the combined number purchased", () => {
	const detail = parseOrderDetailDom(html);
	assert.ok(detail);
	const counted = detail.items.find(item => item.quantity === 2);
	assert.ok(counted);
	// The fixture shows two units for $6.00. The second shipment is one
	// more unit of the same fictional product at the same unit price.
	const combined = combineRepeatedItems([
		counted,
		{ ...counted, quantity: 1, line_total: "$3.00" },
	]);
	assert.equal(combined.length, 1);
	const record = buildOrderItemRecord(
		"111-0000000-0000001", "2026-01-01", combined[0]!,
	);
	assert.equal(record.quantity, 3);
	assert.equal(record.line_total_cents, 900);
	assert.equal(record.unit_price_cents, 300);
});

test("a product counted past the largest saved number keeps its prices", () => {
	const counted = parseOrderDetailDom(html)?.items.find(item => item.quantity === 2);
	assert.ok(counted);
	const shipment = { ...counted, quantity: 600, line_total: "$1800.00" };
	const combined = combineRepeatedItems([shipment, shipment]);
	assert.equal(combined.length, 1);
	assert.equal(combined[0]!.quantity, 999);
	assert.equal(combined[0]!.line_total, "$3600.00");
	assert.equal(combined[0]!.unit_price, "$3.00");
});
