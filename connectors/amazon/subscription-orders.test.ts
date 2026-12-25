// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Subscription charges count as orders. Your Orders lists a subscription
// charge (a Prime Video channel, for example) as its own card, numbered
// "D01-..." and dated "Subscription charged on" (live amazon.ca, 2026-12).
// Fixtures are scrubbed from those pages.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { EmittedMessage } from "@pdpp/connector-protocol";
import type { Page } from "playwright";

import { makeRecordingEmit } from "../../packages/polyfill-connectors/src/test-harness.ts";
import { type EmitDeps, emitOrderAndItems, scrapeListPage } from "./index.ts";
import {
	buildOrderRecord,
	countOrderCardsWithoutOrderId,
	parseOrderDate,
	parseOrderDetailDom,
	parseOrdersListDom,
} from "./parsers.ts";
import { listPageOrderShape, validateRecord } from "./schemas.ts";
import { storeForHost } from "./stores.ts";

const CA = storeForHost("www.amazon.ca");
assert.ok(CA);

const listHtml = readFileSync(
	new URL(
		"./__fixtures__/orders-list-subscription-charge-real-shape.html",
		import.meta.url,
	),
	"utf8",
);
const detailHtml = readFileSync(
	new URL(
		"./__fixtures__/order-detail-subscription-charge-real-shape.html",
		import.meta.url,
	),
	"utf8",
);

const SUBSCRIPTION_ID = "D01-0000002-0000002";
const RETAIL_ID = "701-0000001-0000001";

function listPageStub(html: string): Page {
	return Object.assign({} as Page, {
		content: (): Promise<string> => Promise.resolve(html),
		goto: (): Promise<null> => Promise.resolve(null),
		locator: (): { first: () => { waitFor: () => Promise<null> } } => ({
			first: () => ({ waitFor: (): Promise<null> => Promise.resolve(null) }),
		}),
	});
}

test("a subscription charge card is read as an order beside a retail order", () => {
	assert.equal(countOrderCardsWithoutOrderId(listHtml), 0);
	const orders = parseOrdersListDom(listHtml, CA);
	assert.deepEqual(
		orders.map((o) => o.orderId),
		[RETAIL_ID, SUBSCRIPTION_ID],
	);
	const [retail, subscription] = orders;
	assert.equal(retail?.subscriptionCharge, false);
	assert.ok(subscription);
	assert.equal(subscription.subscriptionCharge, true);
	assert.equal(subscription.orderDateRaw, "November 18, 2026");
	assert.equal(parseOrderDate(subscription.orderDateRaw), "2026-11-18");
	assert.equal(subscription.orderTotal, "$13.55");
	assert.deepEqual(subscription.items, [
		{
			asin: "B0FAKESUB1",
			name: "Synthetic Channel+",
			url: "https://www.amazon.ca/dp/B0FAKESUB1?ref=ppx_yo2ov_dt_b_fed_digi_asin_title_613",
		},
	]);
	assert.equal(listPageOrderShape.safeParse(subscription).success, true);
});

test("scrapeListPage keeps a subscription charge and reports no dropped card", async () => {
	const messages: EmittedMessage[] = [];
	const { orders } = await scrapeListPage(
		listPageStub(listHtml),
		null,
		2026,
		0,
		(message) => {
			messages.push(message);
			return Promise.resolve();
		},
		{ hasPriorOrders: false },
		CA,
	);
	assert.deepEqual(
		orders.map((o) => o.orderId),
		[RETAIL_ID, SUBSCRIPTION_ID],
	);
	assert.deepEqual(
		messages.filter((m) => m.type === "SKIP_RESULT"),
		[],
	);
});

test("the subscription charge's detail page gives its total and item", () => {
	const detail = parseOrderDetailDom(detailHtml, CA);
	assert.ok(detail);
	assert.equal(detail.grand_total, "$13.55");
	assert.equal(detail.recipient_name, "Fake Name");
	assert.equal(detail.payment_method_summary, "AMEX ending in 0000");
	assert.equal(detail.items.length, 1);
	assert.equal(detail.items[0]?.asin, "B0FAKESUB1");
	assert.equal(detail.items[0]?.unit_price, "$11.99");
});

test("a subscription charge is emitted as an order marked subscription_order and digital_order", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const deps: EmitDeps = {
		capture: null,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		emittedAt: "2026-12-02T00:00:00.000Z",
		progress: (): Promise<void> => Promise.resolve(),
		skipDetail: false,
		wantsItems: true,
		wantsOrders: true,
	};
	const [retailRow, subscriptionRow] = parseOrdersListDom(listHtml, CA);
	assert.ok(retailRow && subscriptionRow);
	await emitOrderAndItems(deps, retailRow, null, "2026-11-27");
	await emitOrderAndItems(
		deps,
		subscriptionRow,
		parseOrderDetailDom(detailHtml, CA),
		"2026-11-18",
	);
	const emittedOrders = harness.emitted
		.filter((r) => r.stream === "orders")
		.map((r) => r.data);
	assert.equal(emittedOrders.length, 2);
	const subscription = emittedOrders.find((o) => o.id === SUBSCRIPTION_ID);
	assert.ok(subscription, "the subscription charge must be emitted");
	assert.equal(subscription.order_date, "2026-11-18");
	assert.equal(subscription.order_total, "$13.55");
	assert.equal(subscription.order_total_cents, 1355);
	assert.equal(subscription.subscription_order, true);
	assert.equal(subscription.digital_order, true);
	assert.equal(subscription.item_count, 1);
	const retail = emittedOrders.find((o) => o.id === RETAIL_ID);
	assert.equal(retail?.subscription_order, false);
	assert.equal(retail?.digital_order, false);
	assert.ok(
		harness.emitted.some(
			(r) => r.stream === "order_items" && r.data.order_id === SUBSCRIPTION_ID,
		),
		"the subscription charge's item must be emitted",
	);
});

test("a list row stored before subscription charges were read is not a subscription order", () => {
	const [retail] = parseOrdersListDom(listHtml, CA);
	assert.ok(retail);
	const { subscriptionCharge: _omit, ...legacy } = retail;
	const record = buildOrderRecord(legacy, null, "2026-11-27", "");
	assert.equal(record.subscription_order, false);
});
