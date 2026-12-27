// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type {
	EmittedMessage,
	RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { collectShopify } from "./index.ts";
import {
	orderHistoryPagesToCache,
	type OrderHistoryApiPage,
} from "./order-history-api.ts";
import { validateRecord } from "./schemas.ts";

const A = "11111111-aaaa-4aaa-8aaa-111111111111";
const B = "22222222-bbbb-4bbb-8bbb-222222222222";
const lineItems = (titles: string[]) => ({
	__typename: "LineItemConnection",
	nodes: titles.map((productTitle) => ({
		__typename: "LineItem",
		productTitle,
	})),
});
function order(id: string, titles: string[]) {
	return {
		__typename: "Order",
		id,
		createdAt: "2026-01-15T10:00:00Z",
		displayStatus: "paid",
		effectiveTotalPrice: {
			__typename: "MoneyV2",
			amount: "0.00",
			currencyCode: "USD",
		},
		totalPriceAfterOfferApplied: null,
		totalItemCount: titles.length,
		shop: { __typename: "Shop", name: "Invented fixture shop" },
		lineItems: lineItems(titles),
	};
}
const initialTitles = ["Invented item one", "Invented item two"];
const revisedTitles = [
	"Revised fictional first item",
	"Revised fictional second item",
];
const otherTitles = ["Stable fictional item"];

/** Both replies are completely fictional, normal positive pages. No fetch or browser. */
function pages(updated: boolean): OrderHistoryApiPage[] {
	return [
		{
			after: null,
			archived: false,
			connection: {
				nodes: [order(A, initialTitles), order(B, otherTitles)],
				pageInfo: { hasNextPage: true, endCursor: "second-fixture-page" },
			},
		},
		{
			after: "second-fixture-page",
			archived: false,
			connection: {
				nodes: [
					{
						__typename: "Delivery",
						id: "invented-delivery",
						order: {
							id: A,
							lineItems: lineItems(updated ? revisedTitles : initialTitles),
						},
					},
				],
				pageInfo: { hasNextPage: false, endCursor: null },
			},
		},
	];
}

test("later delivery repeats update both nested items across ordinary complete syncs", async () => {
	let state: Record<string, unknown> = {};
	const stored = new Map<string, RecordData>();
	async function sync(updated: boolean) {
		const cache = orderHistoryPagesToCache(pages(updated));
		let nextState: Record<string, unknown> | undefined;
		await collectShopify({
			emit: async (message: EmittedMessage) => {
				if (message.type === "STATE")
					nextState = { ...state, [message.stream]: message.cursor };
			},
			emitRecord: async (stream, data) => {
				assert.equal(stream, "orders");
				assert.equal(validateRecord(stream, data).ok, true);
				stored.set(String(data.id), data);
			},
			progress: async () => undefined,
			requested: new Map([["orders", { name: "orders" }]]),
			state,
			readCache: async () => cache,
			scroll: async () => undefined,
			wait: async () => undefined,
			evidenceWait: async () => undefined,
		});
		assert.ok(
			nextState,
			"ordinary completed synthetic collection returns saved state",
		);
		state = nextState;
	}

	await sync(false);
	assert.deepEqual(stored.get(A)?.line_item_titles, initialTitles);
	await sync(true);
	await sync(true);
	assert.deepEqual(
		[...stored.entries()]
			.map(([id, data]) => [id, data.item_count, data.line_item_titles])
			.sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
		[
			[A, 2, revisedTitles],
			[B, 1, otherTitles],
		],
	);
});
