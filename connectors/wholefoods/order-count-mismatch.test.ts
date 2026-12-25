// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * One order whose detail item count cannot be reconciled with the search
 * count must not end the run (w28-wf-count: a real run failed on the third of
 * 49 orders, "detail item count 14 did not match search result count 13").
 * The live cause is NOT confirmed; these fixtures are synthetic, derived from
 * the in-store fixture, and only pin the behavior: deliver every order, report
 * the unverifiable ones once with a stable reason code.
 *
 * The integer-quantity fixture covers one hypothesis: an in-store row
 * `Qty: 3 @ $x each` is ONE search row but three units on the detail page.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, afterEach, beforeEach, test } from "node:test";
import type { Page } from "playwright";
import {
	assertUserFacingProgress,
	setConnectorDiagnosticSink,
} from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import { openFingerprintCursor } from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import {
	makeRecordingEmit,
	skipPoliteDelays,
} from "../../packages/polyfill-connectors/src/test-harness.ts";
import * as connector from "./index.ts";
import * as parsers from "./parsers.ts";
import { validateRecord } from "./schemas.ts";
import type { OrderStub } from "./types.ts";

// Pacing pauses are anti-bot courtesy that these tests do not assert on, so
// they fire on the next tick instead of sleeping.
after(skipPoliteDelays());

/** Diagnostic lines written during the current test. */
const diagnostics: string[] = [];
beforeEach(() => {
	diagnostics.length = 0;
	setConnectorDiagnosticSink((line) => {
		diagnostics.push(line);
	});
});
afterEach(() => {
	setConnectorDiagnosticSink(undefined);
});

const FIXTURE = readFileSync(
	new URL("./__fixtures__/order-detail-instore-fopo.html", import.meta.url),
	"utf8",
);
/** First fixture row becomes `Qty: 3 @ $6.49 each`: one row, three units. */
const INTEGER_QTY_FIXTURE = FIXTURE.replace("Qty: 1\n", "Qty: 3\n");

function stub(orderId: string, expectedItemCount: number): OrderStub {
	return {
		expectedItemCount,
		orderDateRaw: null,
		orderId,
		orderUrl: `https://www.amazon.com/fopo/order-details?orderID=${orderId}`,
	};
}

function pageServing(htmlByOrder: Record<string, string>): Page {
	let current = "";
	let currentUrl = "";
	return {
		content: () => Promise.resolve(current),
		goto: (url: string) => {
			currentUrl = url;
			const orderId = new URL(url).searchParams.get("orderID") ?? "";
			// The fixture is one captured page; each order shows its own id.
			current = (htmlByOrder[orderId] ?? "").replaceAll(
				"000-0000000-0000000",
				orderId,
			);
			return Promise.resolve(null);
		},
		locator: () => ({ first: () => ({ waitFor: () => Promise.resolve() }) }),
		url: () => currentUrl,
	} as unknown as Page;
}

async function runOrders(
	stubs: OrderStub[],
	html: Record<string, string>,
	state?: { fingerprints: Record<string, string> },
) {
	const harness = makeRecordingEmit(validateRecord);
	const progressUpdates: { message: string; details?: unknown }[] = [];
	const ordersCursor = openFingerprintCursor(state);
	const outcome = await connector.collectOrderStubs({
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		ordersCursor,
		page: pageServing(html),
		progress: (message, details) => {
			progressUpdates.push({ message, details });
			return Promise.resolve();
		},
		state: {},
		stubs,
		wantsItems: true,
		wantsNutrition: false,
		wantsOrders: true,
	});
	return {
		...harness,
		progressUpdates,
		outcome,
		orderMarks: ordersCursor.toState(),
	};
}

const A = "111-1111111-1111111";
const B = "222-2222222-2222222";
const C = "333-3333333-3333333";

test("known order values are bound to their saved fingerprint and expire", () => {
	const now = Date.parse("2026-12-01T12:00:00Z");
	const values = connector.recentConfirmedOrders({
		confirmed_order_values: {
			"fixture-current": { fingerprint: "current", order_date: "2026-11-15", item_count: 4, total_cents: 1234 },
			"fixture-old": { fingerprint: "old", order_date: "2026-08-01", item_count: 2, total_cents: null },
			"fixture-invalid": { fingerprint: "invalid", order_date: "2026-11-15", item_count: -1, total_cents: null },
		},
	}, now);
	assert.deepEqual(Object.keys(values), ["fixture-current"]);
	assert.deepEqual(connector.matchingConfirmedOrder(values, "fixture-current", "current"), {
		fingerprint: "current", order_date: "2026-11-15", item_count: 4, total_cents: 1234,
	});
	assert.equal(connector.matchingConfirmedOrder(values, "fixture-current", "different"), undefined);
	assert.equal(connector.matchingConfirmedOrder(values, "fixture-current", undefined), undefined);
});

test("an integer-quantity in-store row is one search row, not three", () => {
	const { items } = parsers.parseOrderDetailDom(INTEGER_QTY_FIXTURE);
	assert.equal(items.length, 3);
	assert.equal(parsers.orderDetailUnitCount(items), 5);
	assert.equal(connector.orderDetailCountsMatch(stub(A, 3), items), true);
	assert.equal(connector.orderDetailCountsMatch(stub(A, 5), items), true);
	assert.equal(connector.orderDetailCountsMatch(stub(A, 4), items), false);
});

test("equal units do not hide a search product the detail page lacks", () => {
	const { items } = parsers.parseOrderDetailDom(FIXTURE);
	const first = items[0]?.productId;
	assert.ok(first);
	const all = items
		.map((item) => item.productId)
		.filter((id) => id) as string[];
	assert.equal(
		connector.orderDetailCountsMatch(
			{ ...stub(A, 3), searchProductIds: all },
			items,
		),
		true,
	);
	assert.equal(
		connector.orderDetailCountsMatch(
			{ ...stub(A, 3), searchProductIds: [...all, "B0MISSING00"] },
			items,
		),
		false,
	);
});

test("a count mismatch saves order 2 and its items with an unknown item count", async () => {
	const harness = await runOrders([stub(A, 3), stub(B, 9), stub(C, 3)], {
		[A]: FIXTURE,
		[B]: FIXTURE,
		[C]: FIXTURE,
	});
	const orders = harness.emitted.filter((r) => r.stream === "orders");
	assert.deepEqual(
		orders.map((r) => [r.data.id, r.data.item_count]),
		[
			[A, 3],
			[B, null],
			[C, 3],
		],
	);
	assert.equal(
		harness.emitted.filter((r) => r.stream === "order_items").length,
		9,
	);
	assert.equal(
		harness.protocolMessages.filter((m) => m.type === "SKIP_RESULT").length,
		0,
	);
	const warnings = harness.protocolMessages.filter((m) => {
		const progress = m as { type?: string; message?: string };
		return (
			progress.type === "PROGRESS" &&
			progress.message === "Could not confirm the item count for an order"
		);
	}) as unknown as { stream?: string; message?: string }[];
	assert.equal(warnings.length, 1);
	assert.equal(warnings[0]?.stream, "orders");
	assert.equal(
		warnings[0]?.message,
		"Could not confirm the item count for an order",
	);
	assert.ok(
		diagnostics.some(
			(line) =>
				line.startsWith(
					"[wholefoods-diagnostic] order_item_count_unverified ",
				) &&
				line.includes(
					`"reason":"${connector.ORDER_ITEM_COUNT_UNVERIFIED_REASON}"`,
				) &&
				line.includes('"search_count":9') &&
				line.includes('"detail_rows":3') &&
				line.includes('"detail_units":3'),
		),
		diagnostics.join("\n"),
	);
	const summaries = harness.progressUpdates.filter((update) =>
		update.message.startsWith("Item counts could not be checked"),
	);
	assert.equal(summaries.length, 1);
	assert.equal(
		summaries[0]?.message,
		"Item counts could not be checked for 1 of 3 Whole Foods orders",
	);
	assert.ok(
		diagnostics.some((line) =>
			line.startsWith(
				'[wholefoods-diagnostic] order_item_counts_unverified_summary {"reason":',
			),
		),
		diagnostics.join("\n"),
	);
	assertUserFacingProgress([
		...harness.protocolMessages,
		...harness.progressUpdates.map((update) => ({
			type: "PROGRESS",
			message: update.message,
		})),
	]);
	assert.deepEqual(summaries[0]?.details, {
		count: 1,
		stream: "orders",
		total: 3,
	});
});

test("an unknown count preserves a remembered order while new orders are saved", async () => {
	const first = await runOrders([stub(A, 3)], { [A]: FIXTURE });
	const marks = { fingerprints: first.orderMarks };
	const second = await runOrders(
		[stub(A, 9), stub(B, 9), stub(C, 3)],
		{ [A]: FIXTURE, [B]: FIXTURE, [C]: FIXTURE },
		marks,
	);
	assert.deepEqual(
		second.emitted
			.filter((r) => r.stream === "orders")
			.map((r) => [r.data.id, r.data.item_count]),
		[
			[B, null],
			[C, 3],
		],
	);
	assert.equal(second.orderMarks[A], first.orderMarks[A]);
	assert.equal(second.outcome.preservedCountOrders, 1);
	assert.equal(
		second.emitted.filter((r) => r.stream === "order_items").length,
		9,
	);
	const third = await runOrders(
		[stub(A, 3)],
		{ [A]: FIXTURE },
		{ fingerprints: second.orderMarks },
	);
	assert.equal(third.emitted.filter((r) => r.stream === "orders").length, 0);
	assert.equal(third.outcome.preservedCountOrders, 0);
});

test("an online row without an ASIN keeps its order, omits the item record, and reports PROGRESS", async () => {
	const onlineRow = `<div data-component="purchasedItemsRightGrid">
		<div data-component="itemTitle"><a href="/product/unknown">Unidentified item</a></div>
		<div data-component="unitPrice">$4.99</div>
	</div>`;
	const onlineStub = {
		...stub(A, 1),
		orderUrl: `https://www.amazon.com/your-orders/order-details?orderID=${A}`,
	};
	const harness = await runOrders([onlineStub, stub(B, 3)], {
		[A]: onlineRow,
		[B]: FIXTURE,
	});
	const orders = harness.emitted.filter((record) => record.stream === "orders");
	const itemRecords = harness.emitted.filter(
		(record) => record.stream === "order_items",
	);
	assert.deepEqual(
		orders.map((record) => [record.data.id, record.data.item_count]),
		[
			[A, null],
			[B, 3],
		],
	);
	assert.equal(itemRecords.length, 3);
	assert.ok(itemRecords.every((record) => record.data.order_id === B));
	const warning = harness.protocolMessages.find((message) => {
		const progress = message as { type?: string; message?: string };
		return progress.message?.includes("had no product ID");
	}) as { message?: string; stream?: string; type?: string } | undefined;
	assert.equal(warning?.type, "PROGRESS");
	assert.equal(warning?.stream, "orders");
	assert.equal(
		warning?.message,
		"1 order item(s) had no product ID and were left out",
	);
	assert.ok(
		diagnostics.some(
			(line) =>
				line.startsWith("[wholefoods-diagnostic] order_item_asin_missing ") &&
				line.includes(
					`"reason":"${connector.ORDER_ITEM_ASIN_MISSING_REASON}"`,
				) &&
				line.includes('"count":1'),
		),
		diagnostics.join("\n"),
	);
});

test("a product on two lines is left out and counted; the other items are saved", async () => {
	const rows = ["B0TWICE0001", "B0TWICE0001", "B0SINGLE001"]
		.map(
			(asin) => `<div data-component="purchasedItemsRightGrid">
		<div data-component="itemTitle"><a href="/dp/${asin.slice(0, 10)}">Item</a></div>
		<div data-component="unitPrice">$4.99</div>
	</div>`,
		)
		.join("");
	const harness = await runOrders(
		[
			{
				...stub(A, 3),
				orderUrl: `https://www.amazon.com/your-orders/order-details?orderID=${A}`,
			},
		],
		{ [A]: rows },
	);
	assert.deepEqual(
		harness.emitted.map((record) => [record.stream, record.data.id]),
		[
			["orders", A],
			["order_items", `${A}#B0SINGLE00`],
		],
	);
	assert.equal(harness.emitted[0]?.data.item_count, null);
	assert.ok(
		harness.protocolMessages.some(
			(message) =>
				(message as { message?: string }).message ===
				"2 order item(s) list the same product as another line and were left out",
		),
	);
});

test("a run with matching counts reports no reason code", async () => {
	const harness = await runOrders([stub(A, 3), stub(B, 3)], {
		[A]: FIXTURE,
		[B]: INTEGER_QTY_FIXTURE,
	});
	assert.equal(
		harness.protocolMessages.filter((m) => m.type === "SKIP_RESULT").length,
		0,
	);
	assert.equal(harness.emitted.filter((r) => r.stream === "orders").length, 2);
});

test("a signed-out order page still fails the run", async () => {
	await assert.rejects(
		runOrders([stub(A, 3)], {
			[A]: '<html><form name="signIn"></form></html>',
		}),
		/blocked or signed out/,
	);
});

import { recordFingerprint } from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";

test("a legacy order proves an earlier status only by an exact full fingerprint", () => {
	const current = {
		id: A, order_date: "2026-12-01", order_url: stub(A, 3).orderUrl,
		status: "Delivered", item_count: 3, total_cents: null,
	};
	const old = { ...current, status: "On its way", item_count: 5 };
	const fingerprint = recordFingerprint(old);
	assert.deepEqual(connector.legacyOrderObservation(current, fingerprint, 5), {
		fingerprint, order_date: current.order_date, status: "On its way",
		item_count: null, total_cents: null,
	});
	assert.equal(connector.legacyOrderObservation(current, fingerprint, 9), undefined,
		"unknown legacy details must not be reconstructed from a non-matching hash");
	assert.equal(connector.legacyOrderObservation({ ...current, order_date: "2026-12-02" }, fingerprint, 5), undefined);
	assert.equal(validateRecord("orders", { ...current, item_count: null }).ok, true);
});
