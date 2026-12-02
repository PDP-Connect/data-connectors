// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Returns and refunds as real Your Orders and order detail pages show them
// (fixtures scrubbed from live amazon.ca pages): a status per shipment box,
// and a "Refund Total" row in the detail charge summary. The order total stays
// the gross charge; these fields only label it.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
	buildOrderItemRecord,
	buildOrderRecord,
	mergeOrderItems,
	parseOrderDetailDom,
	parseOrdersListDom,
} from "./parsers.ts";
import { orderItemSchema, orderSchema } from "./schemas.ts";
import type { AmazonStore } from "./stores.ts";
import { storeForHost } from "./stores.ts";
import type { ListPageOrder } from "./types.ts";

function storeOf(host: string): AmazonStore {
	const store = storeForHost(host);
	assert.ok(store, host);
	return store;
}

const CA = storeOf("www.amazon.ca");

const listHtml = readFileSync(
	new URL(
		"./__fixtures__/orders-list-returns-real-shape.html",
		import.meta.url,
	),
	"utf8",
);
const detailHtml = readFileSync(
	new URL(
		"./__fixtures__/order-detail-refund-total-real-shape.html",
		import.meta.url,
	),
	"utf8",
);
const listOrders = parseOrdersListDom(listHtml, CA);

function listOrder(orderId: string): ListPageOrder {
	const order = listOrders.find((o) => o.orderId === orderId);
	assert.ok(order, orderId);
	return order;
}

function records(orderId: string, withDetail = false) {
	const order = listOrder(orderId);
	const detail = withDetail ? parseOrderDetailDom(detailHtml, CA) : null;
	const orderRecord = buildOrderRecord(
		order,
		detail,
		"2026-10-26",
		"2026-12-02T00:00:00.000Z",
	);
	const items = mergeOrderItems(order, detail).map((item) =>
		buildOrderItemRecord(order.orderId, "2026-10-26", item),
	);
	assert.equal(orderSchema.safeParse(orderRecord).success, true);
	for (const item of items) {
		assert.equal(orderItemSchema.safeParse(item).success, true);
	}
	return { order: orderRecord, items };
}

function itemFlags(items: ReturnType<typeof records>["items"]) {
	return items.map(({ asin, returned, refund_status }) => ({
		asin,
		returned,
		refund_status,
	}));
}

test("every card of the real-shape list parses", () => {
	assert.equal(listOrders.length, 7);
});

test("a partly returned order counts its refunded shipments and keeps its gross total", () => {
	const { order, items } = records("111-0000001-0000001");
	assert.equal(order.order_total_cents, 20_000);
	// The first box still reads "Delivered": delivery_status alone hides the return.
	assert.equal(order.delivery_status, "Delivered 27 October");
	assert.equal(order.shipment_count, 4);
	assert.equal(order.refunded_shipment_count, 2);
	assert.equal(order.refund_total, null);
	assert.deepEqual(itemFlags(items), [
		{ asin: "B0FAKE0101", returned: false, refund_status: null },
		{ asin: "B0FAKE0102", returned: false, refund_status: null },
		{ asin: "B0FAKE0103", returned: true, refund_status: "Return complete" },
		{ asin: "B0FAKE0104", returned: true, refund_status: "Refunded" },
	]);
});

test("the detail page's Refund Total row becomes refund_total", () => {
	const detail = parseOrderDetailDom(detailHtml, CA);
	assert.ok(detail);
	assert.equal(detail.grand_total, "$200.00");
	assert.equal(detail.refund_total, "$121.00");
	const { order, items } = records("111-0000001-0000001", true);
	assert.equal(order.order_total_cents, 20_000);
	assert.equal(order.refund_total, "$121.00");
	assert.equal(order.refund_total_cents, 12_100);
	assert.equal(order.refunded_shipment_count, 2);
	// Delivered items keep their own return line; returned ones (whose own
	// line is empty on the page) take their shipment's status.
	assert.deepEqual(itemFlags(items), [
		{
			asin: "B0FAKE0101",
			returned: false,
			refund_status: "Return window closed on November 26, 2026",
		},
		{
			asin: "B0FAKE0102",
			returned: false,
			refund_status: "Return window closed on November 26, 2026",
		},
		{ asin: "B0FAKE0103", returned: true, refund_status: "Return complete" },
		{ asin: "B0FAKE0104", returned: true, refund_status: "Refunded" },
	]);
});

test("a fully returned one-item order is labelled at order and item level", () => {
	const { order, items } = records("111-0000002-0000002");
	assert.equal(order.order_total_cents, 5000);
	assert.equal(order.shipment_count, 1);
	assert.equal(order.refunded_shipment_count, 1);
	assert.deepEqual(itemFlags(items), [
		{ asin: "B0FAKE0201", returned: true, refund_status: "Return complete" },
	]);
});

test("a product in a kept and a returned shipment is not flagged as returned", () => {
	const { order, items } = records("111-0000003-0000003");
	assert.equal(order.shipment_count, 2);
	assert.equal(order.refunded_shipment_count, 1);
	assert.equal(order.delivery_status, null);
	assert.deepEqual(itemFlags(items), [
		{ asin: "B0FAKE0301", returned: false, refund_status: null },
	]);
});

test("a refunded shipment of two products counts, without guessing which item went back", () => {
	const { order, items } = records("111-0000004-0000004");
	assert.equal(order.shipment_count, 1);
	assert.equal(order.refunded_shipment_count, 1);
	assert.deepEqual(
		itemFlags(items).map(({ returned }) => returned),
		[false, false],
	);
});

test("a replacement and an approved-but-unfinished return issued no refund", () => {
	for (const id of ["111-0000005-0000005", "111-0000006-0000006"]) {
		const { order, items } = records(id);
		assert.equal(order.shipment_count, 1, id);
		assert.equal(order.refunded_shipment_count, 0, id);
		assert.deepEqual(
			itemFlags(items).map(({ returned }) => returned),
			[false],
			id,
		);
	}
});

test("an ordinary delivered order has no refunded shipment", () => {
	const { order, items } = records("111-0000007-0000007");
	assert.equal(order.shipment_count, 1);
	assert.equal(order.refunded_shipment_count, 0);
	assert.equal(order.refund_total, null);
	assert.equal(order.refund_total_cents, null);
	assert.equal(items[0]?.returned, false);
});

test("a store whose wording is not recognised leaves the refunded count unknown", () => {
	const [order] = parseOrdersListDom(listHtml, storeOf("www.amazon.de"));
	assert.ok(order);
	const record = buildOrderRecord(order, null, "2026-10-26", "");
	assert.equal(record.shipment_count, 4);
	assert.equal(record.refunded_shipment_count, null);
	assert.deepEqual(
		mergeOrderItems(order, null).map((item) => item.refund_status ?? null),
		[null, null, null, null],
	);
});

test("an order card without shipment boxes reports no shipment counts", () => {
	const [order] = parseOrdersListDom(
		`<div class="order-card"><div class="yohtmlc-order-id"><span>111-0000009-0000009</span></div></div>`,
		CA,
	);
	assert.ok(order);
	assert.deepEqual(order.shipments, []);
	const record = buildOrderRecord(order, null, "2026-01-01", "");
	assert.equal(record.shipment_count, null);
	assert.equal(record.refunded_shipment_count, null);
});
