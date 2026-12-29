// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Items taken out of an open order. All orders here are invented. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { orderItemRecords, orderPhase } from "./parsers.ts";
import {
	type OrderItemsPosition,
	openRemovedItems,
	type ReadOrder,
} from "./removed-items.ts";

const list = (...names: string[]) =>
	orderItemRecords(
		"order",
		names.map((name) => ({ name, quantity: 1 })),
	);

/** One sync after another over one order; each starts from the saved position. */
function owner(saved?: unknown) {
	let position: unknown = saved;
	return {
		sync(phase: ReadOrder["phase"], names: string[] | null, unreadable = 0) {
			const records = list(...(names ?? []));
			const run = openRemovedItems(
				position === undefined ? undefined : structuredClone(position),
			);
			const removed = run.take({
				id: "order",
				listed: records.length + unreadable,
				phase,
				records,
				whole: names !== null && names.length > 0 && unreadable === 0,
			});
			position = run.position(true);
			return removed;
		},
		/** A sync that did not reach the order. */
		missed() {
			position = openRemovedItems(position).position(false);
		},
		/** A whole walk that no longer showed the order. */
		gone() {
			position = openRemovedItems(position).position(true);
		},
		open: () =>
			(position as OrderItemsPosition | undefined)?.open_orders ?? {},
	};
}

test("an item taken out of an open order goes at the second reading after the delivery", () => {
	const one = owner();
	assert.deepEqual(one.sync("open", ["soup", "rice", "tea"]), []);
	assert.deepEqual(one.sync("open", ["soup", "tea"]), []);
	assert.deepEqual(one.sync("delivered", ["soup", "tea"]), []);
	assert.deepEqual(one.sync("delivered", ["soup", "tea"]), ["order-item-2"]);
	assert.deepEqual(one.open(), {}, "and the order is settled");
	assert.deepEqual(one.sync("delivered", ["soup", "tea"]), []);
});

test("an order that is still open or was cancelled loses nothing", () => {
	const one = owner();
	one.sync("open", ["soup", "rice"]);
	for (let n = 0; n < 4; n += 1)
		assert.deepEqual(one.sync("open", ["soup"]), []);
	assert.deepEqual(one.sync("cancelled", ["soup"]), []);
	assert.deepEqual(one.sync("cancelled", ["soup"]), []);
	assert.deepEqual(one.open(), {});
});

test("a list that is missing or not readable neither counts nor resets", () => {
	const one = owner();
	one.sync("open", ["soup", "rice", "tea"]);
	assert.deepEqual(one.sync("delivered", ["soup"]), []);
	assert.deepEqual(one.sync("delivered", null), []);
	assert.deepEqual(one.sync("delivered", ["soup"], 1), []);
	one.missed();
	assert.deepEqual(one.sync("delivered", ["soup"]), [
		"order-item-1",
		"order-item-2",
	]);
});

test("a different list starts the count again", () => {
	const one = owner();
	one.sync("open", ["soup", "rice", "tea"]);
	assert.deepEqual(one.sync("delivered", ["soup", "rice"]), []);
	assert.deepEqual(one.sync("delivered", ["soup", "tea"]), []);
	assert.deepEqual(one.sync("delivered", ["soup"]), []);
	assert.deepEqual(one.sync("delivered", ["soup"]), [
		"order-item-1",
		"order-item-2",
	]);
});

test("one short list between whole ones removes nothing", () => {
	const one = owner();
	one.sync("open", ["soup", "rice"]);
	assert.deepEqual(one.sync("delivered", ["soup"]), []);
	assert.deepEqual(one.sync("delivered", ["soup", "rice"]), []);
	assert.deepEqual(one.sync("delivered", ["soup"]), []);
	assert.deepEqual(one.open(), {}, "a settled order is not followed further");
});

test("an order that a whole walk no longer shows is forgotten, and its items stay", () => {
	const one = owner();
	one.sync("open", ["soup", "rice"]);
	one.missed();
	assert.deepEqual(Object.keys(one.open()), ["order"]);
	one.gone();
	assert.deepEqual(one.open(), {});
	assert.deepEqual(one.sync("delivered", ["soup"]), []);
	assert.deepEqual(one.sync("delivered", ["soup"]), []);
});

test("only orders with an open difference are remembered, and damaged positions are ignored", () => {
	const one = owner();
	one.sync("delivered", ["soup"]);
	assert.deepEqual(one.open(), {});
	for (const saved of [
		null,
		7,
		{ open_orders: null },
		{ open_orders: { order: null } },
		{ open_orders: { order: { stored: "3" } } },
		{ open_orders: { order: { stored: -1 } } },
	]) {
		const damaged = owner(saved);
		assert.deepEqual(damaged.sync("delivered", ["soup"]), []);
		assert.deepEqual(damaged.sync("delivered", ["soup"]), []);
	}
});

test("the phase of an order comes from DoorDash's own times first", () => {
	const time = "2026-08-01T18:22:05.000Z";
	for (const [node, phase] of [
		[{}, "open"],
		[{ deliveryStatus: "in_progress" }, "open"],
		[{ fulfilledAt: time }, "delivered"],
		[{ deliveryStatus: "DELIVERED" }, "delivered"],
		[{ fulfilledAt: time, cancelledAt: time }, "cancelled"],
		[{ fulfilledAt: time, deliveryStatus: "canceled" }, "cancelled"],
	] as const)
		assert.equal(orderPhase(node), phase, JSON.stringify(node));
});
