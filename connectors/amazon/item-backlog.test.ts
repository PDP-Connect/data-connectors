// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Orders whose items wait for a later sync.
 *
 * An ordinary run opens one order-detail page; every other order comes from
 * its Your Orders card. The card titles the items of a small shipment and
 * collapses a larger one, so a two-shipment order can show one product out of
 * five. These tests follow such an order from the card, through a
 * recovery-only run that reads its detail page, to the next ordinary run.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { Page } from "playwright";
import type { BrowserCollectContext } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { recordFingerprint } from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import { makeRecordingEmit } from "../../packages/polyfill-connectors/src/test-harness.ts";
import {
	buildRecoveryOrdersStateCursor,
	detailPagesPerRun,
	type EmitDeps,
	encodeHydrationEvidence,
	listSurfaceFingerprint,
	newOrderItemsCoverage,
	processListOrder,
	type RunFlags,
	readPriorWaitingOrders,
	recoverPendingOrderItemDetailGapsBeforeForwardRun,
} from "./index.ts";
import {
	buildOrderRecord,
	parseOrderDetailDom,
	parseOrdersListDom,
} from "./parsers.ts";
import { validateRecord } from "./schemas.ts";
import type { ListPageOrder } from "./types.ts";

const ORDER_ID = "111-0000009-0000009";
const ORDER_DATE = "2026-01-05";
const TOWELS = "B0FAKE0901";
const SECOND_BOX = ["B0FAKE0902", "B0FAKE0903", "B0FAKE0904", "B0FAKE0905"];

/** One shipment box; a collapsed box links its products without titles. */
function box(status: string, asins: string[], titled: boolean): string {
	const products = asins
		.map((asin) =>
			titled
				? `<div class="item-box"><div class="yohtmlc-product-title"><a href="/dp/${asin}">Synthetic ${asin}</a></div></div>`
				: `<a href="/dp/${asin}"><img alt="" src="https://example.com/${asin}.jpg"></a>`,
		)
		.join("");
	return `<div class="a-box delivery-box"><span class="delivery-box__primary-text">${status}</span>${products}</div>`;
}

function card(boxes: string): ListPageOrder {
	const [order] =
		parseOrdersListDom(`<html><body><div class="order-card js-order-card"><ul>
    <li class="order-header__header-list-item"><span class="a-color-secondary a-text-caps">Order placed</span><span>January 5, 2026</span></li>
    <li class="order-header__header-list-item"><span class="a-color-secondary a-text-caps">Total</span><span>$50.00</span></li>
    <li class="order-header__header-list-item"><div class="yohtmlc-order-id"><span>Order #</span><span dir="ltr">${ORDER_ID}</span></div></li>
  </ul>${boxes}</div></body></html>`);
	assert.ok(order, "the card parses");
	return order;
}

const twoShipments = (): ListPageOrder =>
	card(
		box("Delivered January 6", [TOWELS], true) +
			box("Delivered January 7", SECOND_BOX, false),
	);

/** A detail page listing `shipments`, each with its own product rows. */
function detailHtml(shipments: string[][]): string {
	return `<html><body><div id="orderDetails">
    <div data-component="shippingAddress"><ul><li><span class="a-list-item">Fictional Person</span></li></ul></div>
    <div data-component="chargeSummary"><ul><li>Grand Total: $50.00</li></ul></div>
    <div data-component="shipments">${shipments
			.map(
				(asins) =>
					`<div class="a-box"><div data-component="purchasedItems">${asins
						.map(
							(asin) =>
								`<div data-component="purchasedItemsRightGrid"><div data-component="itemTitle"><a href="/dp/${asin}">Synthetic ${asin}</a></div><div data-component="unitPrice">$10.00</div></div>`,
						)
						.join("")}</div></div>`,
			)
			.join("")}</div></div></body></html>`;
}

function detailPage(html: string): { opened: string[]; page: Page } {
	const opened: string[] = [];
	const page = {
		content: () => Promise.resolve(html),
		goto: (url: string) => {
			opened.push(new URL(url).searchParams.get("orderID") ?? url);
			return Promise.resolve(null);
		},
		url: () =>
			"https://www.amazon.com/gp/your-account/order-details?orderID=fixture",
		waitForSelector: () => Promise.resolve(null),
	};
	return { opened, page: page as unknown as Page };
}

function runFlags(maxDetailAttempts: number): RunFlags {
	return {
		detailAttempts: 0,
		detailCaptured: false,
		failedDetailCaptured: false,
		maxDetailAttempts,
		repairAttempted: false,
		sessionRepairRequired: false,
		temporaryDetailFailures: 0,
	};
}

function newRun(prior: Partial<EmitDeps> = {}) {
	const harness = makeRecordingEmit(validateRecord);
	const deps: EmitDeps = {
		capture: null,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		emittedAt: "2026-01-20T12:00:00.000Z",
		hydratedOrders: new Map(),
		orderItemsCoverage: newOrderItemsCoverage(),
		progress: () => Promise.resolve(),
		skipDetail: false,
		waitingOrders: new Map(),
		wantsItems: true,
		wantsOrders: true,
		...prior,
	};
	const rows = (stream: string) =>
		harness.emitted.filter((r) => r.stream === stream).map((r) => r.data);
	const messages = (type: string) =>
		harness.protocolMessages.filter((m) => m.type === type);
	return { deps, messages, rows };
}

function gapFor(
	orderId: string,
	orderDate = ORDER_DATE,
): BrowserCollectContext["detailGaps"][number] {
	return {
		detail_locator: {
			kind: "amazon.order_detail",
			order_date: orderDate,
			order_id: orderId,
		},
		gap_id: `gap_${orderId}`,
		record_key: orderId,
		reference_only: true,
		status: "pending",
		stream: "order_items",
	};
}

async function recover(
	run: ReturnType<typeof newRun>,
	page: Page,
	gaps: BrowserCollectContext["detailGaps"],
	maxDetailAttempts = detailPagesPerRun(true),
) {
	return await recoverPendingOrderItemDetailGapsBeforeForwardRun(
		page,
		{
			capture: null,
			detailGaps: gaps,
			emit: run.deps.emit,
			emitRecord: run.deps.emitRecord,
			isRecordSelected: run.deps.isRecordSelected,
			orderDeps: run.deps,
		},
		runFlags(maxDetailAttempts),
		{ recoveryOnly: true, wantsItems: true },
	);
}

test("a card that titles one shipment and collapses the other gives no item count", () => {
	const listOrder = twoShipments();
	assert.equal(listOrder.items.length, 1);
	const record = buildOrderRecord(listOrder, null, ORDER_DATE, "");
	assert.equal(record.shipment_count, 2);
	assert.equal(record.item_count, null);
});

test("a shipment box that shows no product at all gives no item count", () => {
	const listOrder = card(
		box("Delivered January 6", [TOWELS], true) + box("Arriving", [], true),
	);
	assert.equal(
		buildOrderRecord(listOrder, null, ORDER_DATE, "").item_count,
		null,
	);
});

test("a card that titles every product in every shipment still gives the count", () => {
	const listOrder = card(
		box("Delivered January 6", [TOWELS], true) +
			box("Delivered January 7", SECOND_BOX.slice(0, 1), true),
	);
	assert.equal(buildOrderRecord(listOrder, null, ORDER_DATE, "").item_count, 2);
});

test("the detail page of a two-shipment order gives all five products and the count", () => {
	const detail = parseOrderDetailDom(detailHtml([[TOWELS], SECOND_BOX]));
	assert.deepEqual(
		detail?.items.map((item) => item.asin),
		[TOWELS, ...SECOND_BOX],
	);
	assert.equal(
		buildOrderRecord(twoShipments(), detail, ORDER_DATE, "").item_count,
		5,
	);
});

test("proof written before the count could be unknown still holds", () => {
	// Earlier runs fingerprinted the number of titles on the card. If the
	// unknown count entered the fingerprint, every such order would be re-read.
	const listOrder = twoShipments();
	assert.equal(
		listSurfaceFingerprint(listOrder, ORDER_DATE, ""),
		recordFingerprint(
			{
				...buildOrderRecord(listOrder, null, ORDER_DATE, ""),
				item_count: listOrder.items.length,
			},
			["fetched_at"],
		),
	);
});

test("an order past the page limit is completed by a recovery run and stays complete", async () => {
	const listOrder = twoShipments();

	// 1. The ordinary run has no detail page left for this order.
	const first = newRun();
	const untouched = detailPage("");
	await processListOrder(untouched.page, first.deps, runFlags(0), listOrder);
	assert.deepEqual(untouched.opened, []);
	assert.equal(first.rows("orders")[0]?.item_count, null);
	assert.equal(first.messages("DETAIL_GAP").length, 1);
	const saved = JSON.parse(
		JSON.stringify({
			orders: buildRecoveryOrdersStateCursor({}, first.deps),
		}),
	);

	// 2. A recovery-only run, from the saved state, reads its detail page.
	const second = newRun({ waitingOrders: readPriorWaitingOrders(saved) });
	const result = await recover(
		second,
		detailPage(detailHtml([[TOWELS], SECOND_BOX])).page,
		[gapFor(ORDER_ID)],
	);
	assert.equal(result.recovered, 1);
	assert.equal(second.rows("order_items").length, 5);
	const [order] = second.rows("orders");
	assert.equal(order?.item_count, 5);
	assert.equal(order?.shipment_count, 2);
	assert.equal(order?.recipient_name, "Fictional Person");
	assert.equal(second.messages("DETAIL_GAP_RECOVERED").length, 1);
	assert.equal(second.deps.waitingOrders?.size, 0);

	// 3. The next ordinary run lists the same card: nothing to read or report.
	const third = newRun({ hydratedOrders: second.deps.hydratedOrders });
	const again = detailPage("");
	await processListOrder(again.page, third.deps, runFlags(1), listOrder);
	assert.deepEqual(again.opened, []);
	assert.equal(third.messages("DETAIL_GAP").length, 0);
	assert.equal(third.rows("orders").length, 0);
});

test("an order whose card changed after its recovery is read again", async () => {
	const hydratedOrders = new Map([
		[
			ORDER_ID,
			encodeHydrationEvidence(
				listSurfaceFingerprint(twoShipments(), ORDER_DATE, ""),
			),
		],
	]);
	const returned = card(
		box("Return complete", [TOWELS], true) +
			box("Delivered January 7", SECOND_BOX, false),
	);
	const run = newRun({ hydratedOrders });
	const { opened, page } = detailPage(detailHtml([[TOWELS], SECOND_BOX]));
	await processListOrder(page, run.deps, runFlags(1), returned);
	assert.deepEqual(opened, [ORDER_ID]);
});

test("a recovered order keeps the return its card shows", async () => {
	// The detail page prints no per-item return status, so without the card a
	// recovery run would mark the returned item as not returned.
	const returned = card(
		box("Return complete", [TOWELS], true) +
			box("Delivered January 7", SECOND_BOX, false),
	);
	const run = newRun({ waitingOrders: new Map([[ORDER_ID, returned]]) });
	await recover(run, detailPage(detailHtml([[TOWELS], SECOND_BOX])).page, [
		gapFor(ORDER_ID),
	]);
	assert.deepEqual(
		run.rows("order_items").map((item) => [item.asin, item.returned]),
		[[TOWELS, true], ...SECOND_BOX.map((asin) => [asin, false])],
	);
});

for (const [name, waitingOrders] of [
	["with its saved card", new Map([[ORDER_ID, twoShipments()]])],
	["without a saved card", new Map<string, ListPageOrder>()],
] as const) {
	test(`a recovered order ${name} keeps waiting when an item is rejected`, async () => {
		const run = newRun({ waitingOrders });
		const { emitRecord } = run.deps;
		run.deps.emitRecord = async (stream, data, options) => {
			if (data.asin === SECOND_BOX[0]) return;
			await emitRecord(stream, data, options);
		};
		const cards = waitingOrders.size;
		const result = await recover(
			run,
			detailPage(detailHtml([[TOWELS], SECOND_BOX])).page,
			[gapFor(ORDER_ID)],
		);
		assert.equal(result.recovered, 0);
		assert.equal(run.messages("DETAIL_GAP_RECOVERED").length, 0);
		assert.equal(run.messages("DETAIL_GAP").length, 1);
		assert.equal(run.deps.hydratedOrders?.size, 0);
		assert.equal(run.deps.waitingOrders?.size, cards);
	});

	test(`a recovered order ${name} is done when the person chose only some items`, async () => {
		const run = newRun({
			isRecordSelected: (_stream, data) => data.asin !== SECOND_BOX[0],
			waitingOrders: new Map(waitingOrders),
		});
		const result = await recover(
			run,
			detailPage(detailHtml([[TOWELS], SECOND_BOX])).page,
			[gapFor(ORDER_ID)],
		);
		assert.equal(result.recovered, 1);
		assert.equal(run.rows("order_items").length, 4);
	});
}

for (const fixture of [
	"orders-list-current-year-ten-orders",
	"orders-list-returns-real-shape",
	"orders-list-subscription-charge-real-shape",
]) {
	test(`${fixture}: a card that titles every product keeps its count`, () => {
		const html = readFileSync(
			new URL(`./__fixtures__/${fixture}.html`, import.meta.url),
			"utf8",
		);
		const orders = parseOrdersListDom(html);
		assert.ok(orders.length > 0);
		assert.deepEqual(
			orders.map((o) => buildOrderRecord(o, null, ORDER_DATE, "").item_count),
			orders.map((o) => o.items.length || null),
		);
	});
}

test("an order without a saved card still gets its items, and is listed again", async () => {
	const run = newRun();
	const result = await recover(run, detailPage(detailHtml([[TOWELS]])).page, [
		gapFor(ORDER_ID),
	]);
	assert.equal(result.recovered, 1);
	assert.equal(run.rows("order_items").length, 1);
	assert.equal(run.rows("orders").length, 0);
	assert.equal(run.deps.hydratedOrders?.size, 0);
});

test("a recovery run reads the newest waiting orders first, up to its page limit", async () => {
	const { opened, page } = detailPage(detailHtml([[TOWELS]]));
	const run = newRun();
	await recover(
		run,
		page,
		[
			gapFor("111-0000001-0000001", "2024-03-01"),
			gapFor("111-0000003-0000003", "2026-01-05"),
			gapFor("111-0000002-0000002", "2025-06-01"),
		],
		2,
	);
	assert.deepEqual(opened, ["111-0000003-0000003", "111-0000002-0000002"]);
	assert.equal(run.messages("DETAIL_GAP").length, 1, "the oldest still waits");
});

test("only a recovery run opens more than one detail page", () => {
	assert.equal(detailPagesPerRun(false), 1);
	assert.equal(detailPagesPerRun(true), 20);
});

test("a recovery run's saved state keeps the order list progress it did not touch", () => {
	const prior = {
		hydratedOrders: { old: "p1:a" },
		resume: { "2024": { orders_seen: 10, start_index: 10, undated_rows: 0 } },
		waitingOrders: { [ORDER_ID]: twoShipments() },
		years: { "2025": { frozen: true, last_scraped: "2026-01-01" } },
	};
	const cursor = buildRecoveryOrdersStateCursor(prior as never, {
		hydratedOrders: new Map([
			["old", "p1:a"],
			[ORDER_ID, "p1:b"],
		]),
		waitingOrders: new Map(),
	});
	assert.deepEqual(cursor, {
		hydratedOrders: { old: "p1:a", [ORDER_ID]: "p1:b" },
		resume: prior.resume,
		years: prior.years,
	});
	assert.ok(
		!("item_price_epoch" in cursor),
		"an older cursor must still get its one item-price replay",
	);
});

test("a saved card that no longer parses is dropped, not trusted", () => {
	const state = {
		orders: {
			waitingOrders: { [ORDER_ID]: twoShipments(), broken: { orderId: 1 } },
		},
	};
	assert.deepEqual([...readPriorWaitingOrders(state).keys()], [ORDER_ID]);
});
