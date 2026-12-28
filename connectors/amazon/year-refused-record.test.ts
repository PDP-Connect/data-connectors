// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** A record that validation refuses keeps its year open. Invented orders only. */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Page } from "playwright";
import {
	type EmitDeps,
	emitOrderAndItems,
	processListOrder,
	processResolvedListOrder,
	type RunFlags,
} from "./index.ts";
import { validateRecord } from "./schemas.ts";
import type { ListPageOrder, OrderDetail } from "./types.ts";

const RUN_AT = "2026-06-01T12:00:00.000Z";

function flags(): RunFlags {
	return {
		detailAttempts: 0,
		detailCaptured: false,
		failedDetailCaptured: false,
		repairAttempted: false,
		sessionRepairRequired: false,
		temporaryDetailFailures: 0,
	};
}

/**
 * Deps whose `emitRecord` behaves as the runtime's does: a record the
 * person left out is set aside, a record validation refuses is not
 * taken (`beforeEmit` never runs), anything else is taken.
 */
function deps(overrides: Partial<EmitDeps> = {}): EmitDeps {
	const base: EmitDeps = {
		capture: null,
		emit: async () => undefined,
		emitRecord: async (stream, data, options) => {
			if (base.isRecordSelected?.(stream, data) === false) return;
			if (!validateRecord(stream, data).ok) return;
			await options?.beforeEmit?.();
		},
		emittedAt: RUN_AT,
		progress: async () => undefined,
		skipDetail: true,
		wantsItems: true,
		wantsOrders: true,
		...overrides,
	};
	return base;
}

function order(overrides: Partial<ListPageOrder> = {}): ListPageOrder {
	return {
		deliveryStatus: "Delivered",
		items: [
			{
				asin: "B01ABCDEFG",
				name: "Fictional widget",
				url: "https://www.amazon.com/dp/B01ABCDEFG",
			},
		],
		orderDateRaw: "March 1, 2024",
		orderId: "111-1234567-8901234",
		orderTotal: "$10.00",
		...overrides,
	};
}

const NO_PAGE = {} as Page;

test("a refused order or item counts like a row that could not be read; a left-out order and a cut-short detail page do not", async () => {
	// An item validation refuses (its name is seller cruft): the order
	// counts as unread, so its year is tried again and never frozen.
	assert.equal(
		await processListOrder(
			NO_PAGE,
			deps(),
			flags(),
			order({
				items: [
					{
						asin: "B01ABCDEFG",
						name: "Sold by Fictional Seller",
						url: "https://www.amazon.com/dp/B01ABCDEFG",
					},
				],
			}),
		),
		false,
		"a refused item was counted as read",
	);
	// An order record validation refuses (a cents-less total).
	assert.equal(
		await processListOrder(
			NO_PAGE,
			deps(),
			flags(),
			order({ orderTotal: "$10" }),
		),
		false,
		"a refused order was counted as read",
	);
	// The same refused item, left out by the person: not refused, and
	// not counted. Selection is decided before validation.
	assert.equal(
		await processListOrder(
			NO_PAGE,
			deps({ isRecordSelected: () => false }),
			flags(),
			order({
				items: [
					{
						asin: "B01ABCDEFG",
						name: "Sold by Fictional Seller",
						url: "https://www.amazon.com/dp/B01ABCDEFG",
					},
				],
			}),
		),
		true,
		"a left-out order was counted as unread",
	);
	// A detail page cut short: not accepted, but not refused either.
	const twoItems = order({
		items: [
			{ asin: "B01ABCDEFG", name: "Fictional widget", url: null },
			{ asin: "B02HIJKLMN", name: "Fictional gadget", url: null },
		],
		shipments: [
			{
				asins: ["B01ABCDEFG", "B02HIJKLMN"],
				refunded: false,
				status: "Delivered",
			},
		],
	});
	const cutShort: OrderDetail = {
		digital_order: false,
		gift_order: false,
		grand_total: "$10.00",
		items: [
			{
				asin: "B01ABCDEFG",
				item_image_url: null,
				name: "Fictional widget",
				quantity: 1,
				refund_status: null,
				seller: null,
				unit_price: "$10.00",
				url: null,
			},
		],
		payment_method_summary: null,
		recipient_name: null,
		shipping_address_summary: null,
		status_detail: null,
	};
	assert.deepEqual(
		await emitOrderAndItems(deps(), twoItems, cutShort, "2024-03-01"),
		{ accepted: false, refused: false },
	);
	assert.equal(
		await processResolvedListOrder(deps(), twoItems, "2024-03-01", {
			detail: cutShort,
			detailFailureKind: null,
			detailGapReason: "temporary_unavailable",
		}),
		true,
		"a cut-short detail page was counted as unread",
	);
});
