// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type EmittedMessage,
	makeEmitRecord,
	type StreamScope,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { CONSENT_TIME_FIELDS } from "../../packages/polyfill-connectors/src/generated/consent-time-fields.generated.ts";
import { collectShopify } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const ORDER_DATES = {
	old: "2023-05-01T18:22:05.000Z",
	recent: "2024-05-01T18:22:05.000Z",
};
const ORDERS = {
	ROOT_QUERY: {
		viewer: { __ref: "Customer:current" },
		'deliveriesOrdersList:{"filter":{}}': {
			nodes: Object.keys(ORDER_DATES).map((id) => ({ __ref: `Order:${id}` })),
			pageInfo: { hasNextPage: false },
		},
	},
	"Customer:current": { id: "gid://shopify/Customer/current" },
	"Shop:acme": { name: "Acme Goods" },
	...Object.fromEntries(
		Object.entries(ORDER_DATES).map(([id, createdAt]) => [
			`Order:${id}`,
			{
				id: `gid://shopify/Order/${id}`,
				createdAt,
				displayStatus: "FULFILLED",
				shop: { __ref: "Shop:acme" },
				effectiveTotalPrice: { amount: "10.00", currencyCode: "USD" },
				totalItemCount: 1,
				lineItems: { nodes: [] },
			},
		]),
	),
};

/** One sync through the runtime's own record gate; `state` is what it saved. */
async function sync(
	state: Record<string, unknown> = {},
	scope: Omit<StreamScope, "name"> = {},
) {
	const messages: EmittedMessage[] = [];
	const emit = (message: EmittedMessage): Promise<void> => {
		messages.push(message);
		return Promise.resolve();
	};
	const requested = new Map<string, StreamScope>([
		["orders", { name: "orders", ...scope }],
	]);
	const gate = makeEmitRecord({
		requested,
		emit,
		emittedAt: "2026-12-14T00:00:00Z",
		validateRecord,
		isTombstone: undefined,
		timeRangeFieldFor: (stream) =>
			CONSENT_TIME_FIELDS.shopify?.[stream] ?? null,
	});
	await collectShopify({
		emit,
		emitRecord: gate.emit,
		isRecordSelected: gate.isSelected,
		progress: () => Promise.resolve(),
		readCache: () => Promise.resolve(ORDERS),
		requested,
		scroll: () => Promise.resolve(),
		state,
	});

	const saved: Record<string, unknown> = { ...state };
	const sent: { date: unknown; id: string }[] = [];
	for (const message of messages) {
		if (message.type === "RECORD") {
			sent.push({
				date: message.data.order_date,
				id: String(message.data.id),
			});
		} else if (message.type === "STATE") {
			saved[message.stream] = message.cursor;
		}
	}
	return {
		dates: sent.map(({ date }) => date),
		sent,
		state: saved,
		withheldAtOrAfterUntil: gate.withheldAtOrAfterUntil,
	};
}

test("shopify: a full sync after a time-limited one sends the orders the limit held back", async () => {
	const narrow = await sync(
		{},
		{ time_range: { since: "2024-01-01T00:00:00Z" } },
	);
	assert.deepEqual(narrow.dates, [ORDER_DATES.recent]);

	const full = await sync(narrow.state);
	assert.deepEqual(full.dates, [ORDER_DATES.old]);

	const unchanged = await sync(full.state);
	assert.deepEqual(unchanged.dates, []);
});

test("shopify: a full sync after one limited to chosen orders sends the others", async () => {
	const all = await sync();
	const chosen = all.sent.find(({ date }) => date === ORDER_DATES.recent);
	const narrow = await sync({}, { resources: [String(chosen?.id)] });
	assert.deepEqual(narrow.dates, [ORDER_DATES.recent]);

	const full = await sync(narrow.state);
	assert.deepEqual(full.dates, [ORDER_DATES.old]);
});

test("shopify: narrowing then widening a fully read history keeps its known fingerprints", async () => {
	const all = await sync();
	const chosen = all.sent.find(({ date }) => date === ORDER_DATES.recent);
	assert.ok(chosen);
	const narrowed = await sync(all.state, { resources: [chosen.id] });
	assert.deepEqual(narrowed.dates, []);
	const widened = await sync(narrowed.state);
	assert.deepEqual(widened.dates, []);
});

test("shopify: narrowing the date range does not forget previously accepted orders", async () => {
	const all = await sync();
	const narrowed = await sync(all.state, {
		time_range: { since: "2024-01-01T00:00:00Z" },
	});
	assert.deepEqual((await sync(narrowed.state)).dates, []);
});

test("shopify: the runtime still learns of an order held back by the end of the range", async () => {
	const { dates, withheldAtOrAfterUntil } = await sync(
		{},
		{ time_range: { until: "2024-01-01T00:00:00Z" } },
	);
	assert.deepEqual(dates, [ORDER_DATES.old]);
	assert.deepEqual([...withheldAtOrAfterUntil], ["orders"]);
});
