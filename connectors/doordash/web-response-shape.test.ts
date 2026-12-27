// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The orders page's own `getConsumerOrdersWithDetails` query names the fields
 * below; public clients that replay it read them the same way (see types.ts).
 * All values are invented.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Page } from "playwright";
import {
	type BrowserCollectContext,
	itemNotRead,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { makeRecordingEmit } from "../../packages/polyfill-connectors/src/test-harness.ts";
import { collectAllStreams } from "./index.ts";
import { parseOrdersResponse } from "./parsers.ts";
import { validateRecord } from "./schemas.ts";

const envelope = (orders: unknown[]) => ({
	data: { getConsumerOrdersWithDetails: orders },
});

const webOrder = (overrides: Record<string, unknown> = {}) => ({
	id: "1",
	orderUuid: "order-1",
	createdAt: "2026-08-01T18:22:05.000Z",
	cancelledAt: null,
	fulfilledAt: "2026-08-01T19:02:00.000Z",
	deliveryAddress: { id: "2", formattedAddress: "1 Example St" },
	orders: [
		{
			id: "3",
			items: [
				{
					id: "4",
					name: "Noodles",
					quantity: 2,
					originalItemPrice: 1495,
					orderItemExtras: [
						{
							name: "Broth",
							orderItemExtraOptions: [
								{
									name: "Miso",
									orderItemExtras: [
										{
											name: "Heat",
											orderItemExtraOptions: [{ name: "Mild" }],
										},
									],
								},
							],
						},
					],
				},
			],
		},
		{
			id: "5",
			items: [{ id: "6", name: "Gyoza", quantity: 1, originalItemPrice: 600 }],
		},
	],
	paymentCard: { id: "7", last4: "0000", type: "Visa" },
	grandTotal: { unitAmount: 2500, currency: "CAD", decimalPlaces: 2 },
	store: { id: "8", name: "Example Noodles" },
	...overrides,
});

type OpenGap = { gap_id: string; record_key: string; stream: string };

async function sync(pages: unknown[], detailGaps: OpenGap[] = []) {
	const harness = makeRecordingEmit(validateRecord);
	let call = 0;
	const listeners = new Set<(response: unknown) => void>();
	const page = {
		evaluate: async () => undefined,
		goto: async () => null,
		on: (event: string, listener: (response: unknown) => void) => {
			if (event === "response") listeners.add(listener);
		},
		off: () => undefined,
		waitForResponse: async () => {
			const body = pages[call++];
			if (body === undefined) throw new Error("synthetic timeout");
			const response = {
				url: () =>
					"https://www.doordash.com/graphql/getConsumerOrdersWithDetails",
				ok: () => true,
				json: async () => body,
			};
			for (const listener of listeners) listener(response);
			return response;
		},
	} as unknown as Page;
	const streams = ["orders", "order_items"];
	await collectAllStreams(
		{
			detailGaps,
			emit: harness.emit,
			emitRecord: harness.emitRecord,
			// This direct fixture models a host that remembers temporary gaps.
			itemNotRead: (item: Parameters<typeof itemNotRead>[0]) =>
				harness.emit(itemNotRead(item, new Set(["temporary_unavailable"]))),
			page,
			progress: async () => undefined,
			requested: new Map(streams.map((name) => [name, { name }])),
		} as unknown as BrowserCollectContext,
		async () => undefined,
	);
	const records = (stream: string) =>
		harness.emitted
			.filter((row) => row.stream === stream)
			.map((row) => row.data);
	const coverage = (stream: string) => {
		const message = harness.protocolMessages.find(
			(m) => m.type === "DETAIL_COVERAGE" && m.stream === stream,
		);
		assert.ok(message?.type === "DETAIL_COVERAGE");
		return [message.covered, message.considered];
	};
	const skips = harness.protocolMessages.filter(
		(m) => m.type === "SKIP_RESULT",
	);
	const gaps = harness.protocolMessages.flatMap((m) =>
		m.type === "DETAIL_GAP" ? [m.stream] : [],
	);
	const recovered = harness.protocolMessages.flatMap((m) =>
		m.type === "DETAIL_GAP_RECOVERED" ? [m.gap_id] : [],
	);
	return { coverage, gaps, records, recovered, skips };
}

test("items of every cart in an order are saved with price, currency and options", async () => {
	const run = await sync([envelope([webOrder()]), envelope([])]);
	assert.deepEqual(run.records("order_items"), [
		{
			id: "order-1-item-0",
			order_id: "order-1",
			name: "Noodles",
			quantity: 2,
			unit_price_cents: 1495,
			currency: "CAD",
			customizations: ["Miso", "Mild"],
		},
		{
			id: "order-1-item-1",
			order_id: "order-1",
			name: "Gyoza",
			quantity: 1,
			unit_price_cents: 600,
			currency: "CAD",
			customizations: [],
		},
	]);
	assert.equal(run.records("orders")[0]?.item_count, 2);
	assert.deepEqual(run.coverage("order_items"), [2, 2]);
});

test("an order keeps its currency, card and outcome", async () => {
	const run = await sync([
		envelope([
			webOrder(),
			webOrder({
				orderUuid: "order-2",
				cancelledAt: "2026-08-01T18:30:00.000Z",
				fulfilledAt: null,
			}),
			webOrder({ orderUuid: "order-3", fulfilledAt: null, paymentCard: null }),
		]),
		envelope([]),
	]);
	assert.deepEqual(
		run
			.records("orders")
			.map((o) => [
				o.total_cents,
				o.currency,
				o.status,
				o.payment_method_summary,
			]),
		[
			[2500, "CAD", "fulfilled", "Visa ending in 0000"],
			[2500, "CAD", "cancelled", "Visa ending in 0000"],
			[2500, "CAD", null, null],
		],
	);
});

for (const [name, orders] of [
	["no carts at all", undefined],
	["a cart without its item list", [{ id: "3" }]],
	["only empty item lists", [{ id: "3", items: [] }]],
] as const) {
	test(`items are reported as unread for an order with ${name}`, async () => {
		const run = await sync([envelope([webOrder({ orders })]), envelope([])]);
		assert.equal(run.records("orders")[0]?.item_count, null);
		assert.deepEqual(run.coverage("orders"), [1, 1]);
		assert.deepEqual(run.coverage("order_items"), [0, 1]);
		assert.deepEqual([run.gaps, run.skips], [["order_items"], []]);
	});
}

for (const [name, first] of [
	["null", null],
	["missing", undefined],
] as const) {
	test(`no item is written for an order whose first cart has a ${name} item list`, async () => {
		const [, second] = webOrder().orders;
		const run = await sync([
			envelope([
				webOrder({ orders: [{ id: "3", items: first }, second] }),
				webOrder({ orderUuid: "order-2" }),
			]),
			envelope([]),
		]);
		// Item ids count across the carts: "Gyoza" would take the id under which
		// an earlier sync saved "Noodles".
		assert.deepEqual(
			run.records("order_items").map((i) => i.id),
			["order-2-item-0", "order-2-item-1"],
		);
		assert.deepEqual(
			run.records("orders").map((o) => o.item_count),
			[null, 2],
		);
		assert.deepEqual(run.coverage("order_items"), [2, 3]);
	});
}

test("an item without a name counts as unread instead of vanishing", async () => {
	const run = await sync([
		envelope([
			webOrder({ orders: [{ items: [{ name: null }, { name: "Gyoza" }] }] }),
		]),
		envelope([]),
	]);
	assert.deepEqual(
		run.records("order_items").map((i) => i.id),
		["order-1-item-1"],
	);
	assert.deepEqual(run.coverage("order_items"), [1, 2]);
	assert.deepEqual([run.gaps, run.skips], [["order_items"], []]);
});

test("an order that stays unreadable holds back no other order, and its gap closes once it is read", async () => {
	const unread = webOrder({ orderUuid: "unread", orders: undefined });
	const open: OpenGap = {
		gap_id: "gap-1",
		record_key: "unread-orders",
		stream: "order_items",
	};
	const ids = (run: Awaited<ReturnType<typeof sync>>) =>
		run.records("orders").map((row) => row.id);

	const first = await sync([envelope([unread, webOrder()]), envelope([])]);
	assert.deepEqual(ids(first), ["unread", "order-1"]);
	assert.deepEqual([first.gaps, first.skips], [["order_items"], []]);

	const newer = webOrder({ orderUuid: "order-2" });
	const second = await sync(
		[envelope([newer, unread, webOrder()]), envelope([])],
		[open],
	);
	assert.deepEqual(ids(second), ["order-2", "unread", "order-1"]);
	assert.deepEqual(
		[second.gaps, second.recovered, second.skips],
		[["order_items"], [], []],
	);

	// A sync that does not see the whole list proves nothing about the gap.
	const cut = await sync(
		[envelope([newer]), { errors: [{ message: "synthetic" }] }],
		[open],
	);
	assert.deepEqual(cut.recovered, []);
	assert.deepEqual(
		cut.skips.map((m) => m.stream),
		["orders", "order_items"],
	);

	const third = await sync(
		[
			envelope([newer, webOrder({ orderUuid: "unread" }), webOrder()]),
			envelope([]),
		],
		[open],
	);
	assert.deepEqual(
		[third.gaps, third.recovered, third.skips],
		[[], ["gap-1"], []],
	);
	assert.equal(third.records("order_items").length, 6);
});

test("the website's empty page ends the history as complete", async () => {
	const last = parseOrdersResponse(envelope([]));
	assert.deepEqual([last.recognized, last.explicitEmpty], [true, true]);
	const run = await sync([envelope([webOrder()]), envelope([])]);
	assert.deepEqual(run.skips, []);
});

test("a shape-rejected order does not settle its pending unread-order gap", async () => {
	const open: OpenGap = {
		gap_id: "fixture-order-gap",
		record_key: "unread-orders",
		stream: "orders",
	};
	const run = await sync(
		[envelope([webOrder({ deliveryStatus: "x".repeat(65) })]), envelope([])],
		[open],
	);
	assert.deepEqual(run.recovered, []);
	assert.ok(run.gaps.includes("orders"));
	assert.deepEqual(run.coverage("orders"), [0, 1]);
});

test("a shape-rejected item does not settle its pending unread-item gap", async () => {
	const open: OpenGap = {
		gap_id: "fixture-item-gap",
		record_key: "unread-orders",
		stream: "order_items",
	};
	const run = await sync(
		[
			envelope([
				webOrder({
					orders: [{ items: [{ name: "x".repeat(1001), quantity: 1 }] }],
				}),
			]),
			envelope([]),
		],
		[open],
	);
	assert.deepEqual(run.recovered, []);
	assert.ok(run.gaps.includes("order_items"));
	assert.deepEqual(run.coverage("order_items"), [0, 1]);
});
