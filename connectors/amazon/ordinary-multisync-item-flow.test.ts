// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { Page } from "playwright";
import { consentTimeFieldResolver, type DetailGapStartEntry, type RecordData } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { openFingerprintCursor } from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import { server } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import {
	buildRecoveryOrdersStateCursor, emitOrderItemsCoverage, emitOrdersCoverage,
	type EmitDeps, type OrdersStateShape, type RunFlags,
	newOrderItemsCoverage, newOrdersCoverage, processListOrder,
} from "./index.ts";
import { parseOrdersListDom } from "./parsers.ts";
import { validateRecord } from "./schemas.ts";

const MANIFEST = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")) as SyncPlan["manifest"];
const ORDER = "111-0000000-0000001";
const A = "B0FAKE0001";
const B = "B0FAKE0002";

function card(asins: string[], status = "Shipped") {
	const products = asins.map(asin => `<div class="item-box"><div class="yohtmlc-product-title"><a href="/dp/${asin}">Invented ${asin}</a></div></div>`).join("");
	return `<html><body><div class="order-card js-order-card"><ul>
	<li class="order-header__header-list-item"><span class="a-color-secondary a-text-caps">Order placed</span><span>January 5, 2026</span></li>
	<li class="order-header__header-list-item"><span class="a-color-secondary a-text-caps">Total</span><span>$30.00</span></li>
	<li><div class="yohtmlc-order-id"><span>Order #</span><span>${ORDER}</span></div></li></ul>
	<div class="delivery-box"><span class="delivery-box__primary-text">${status}</span>${products}</div></div></body></html>`;
}
function detailItem(asin: string, quantity = 1) {
	return `<div class="a-row"><div data-component="purchasedItemsLeftGrid"><div class="od-item-view-qty"><span>${quantity}</span></div></div>
	<div data-component="purchasedItemsRightGrid"><div data-component="itemTitle"><a href="/dp/${asin}">Invented ${asin}</a></div><div data-component="unitPrice">$10.00</div></div></div>`;
}
function detail(rows: string[]) {
	return `<html><body><div id="orderDetails"><div data-component="chargeSummary"><ul><li>Grand Total: $30.00</li></ul></div><div data-component="shipments">${rows.join("")}</div></div></body></html>`;
}
function makeJourney() {
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	const rows = new Map<string, RecordData>();
	let turn = 0;
	return {
		rows,
		async sync(list: string, html: string) {
			turn += 1;
			let opened = 0;
			const page = {
				goto: async () => { opened += 1; return null; },
				waitForSelector: async () => null,
				content: async () => html,
				url: () => "https://www.amazon.com/gp/your-account/order-details?orderID=fixture",
			} as unknown as Page;
			const run = await runOnce({
				host: server, manifest: MANIFEST, streams: ["orders", "order_items"], validateRecord,
				timeRangeFieldFor: consentTimeFieldResolver("amazon"),
				collect: async ctx => {
					const prior = (ctx.state.orders ?? {}) as OrdersStateShape;
					if (turn > 1) assert.ok(prior.hydratedOrders?.[ORDER], "actual saved order evidence from an earlier sync");
					const deps: EmitDeps = {
						capture: null, emit: ctx.emit, emitRecord: ctx.emitRecord,
						progress: ctx.progress, emittedAt: `2026-06-0${turn}T12:00:00.000Z`,
						skipDetail: false, wantsOrders: true, wantsItems: true,
						ordersFingerprintCursor: openFingerprintCursor(prior, { excludeFromFingerprint: ["fetched_at"] }),
						hydratedOrders: new Map(Object.entries(prior.hydratedOrders ?? {})),
						enrichedOrders: new Map(Object.entries(prior.enrichedOrders ?? {})),
						waitingOrders: new Map(Object.entries(prior.waitingOrders ?? {})),
						shortDetailReads: new Map(Object.entries(prior.shortDetailReads ?? {})),
						ordersCoverage: newOrdersCoverage(), orderItemsCoverage: newOrderItemsCoverage(),
					};
					const flags: RunFlags = { detailAttempts: 0, detailCaptured: false, failedDetailCaptured: false,
						repairAttempted: false, sessionRepairRequired: false, temporaryDetailFailures: 0 };
					const [order] = parseOrdersListDom(list);
					assert.ok(order);
					await processListOrder(page, deps, flags, order);
					await emitOrdersCoverage(deps, deps.ordersCoverage!);
					await emitOrderItemsCoverage(deps, deps.orderItemsCoverage!);
					await ctx.emit({ type: "STATE", stream: "orders", cursor: buildRecoveryOrdersStateCursor(prior, deps) });
				},
			}, kept);
			assert.equal(run.done.status, "succeeded", run.error ?? "no reason given");
			const decision = server.decide(run);
			assert.ok(decision.rows);
			for (const msg of run.messages) {
				if (msg.type === "RECORD" && msg.stream === "order_items" && msg.op !== "delete") rows.set(String(msg.key), msg.data);
				if (msg.type === "STATE" && decision.positions.includes(msg.stream)) kept.positions[msg.stream] = msg.cursor;
			}
			assert.ok(kept.positions.orders, "a real state position is carried to the next synthetic sync");
			return opened;
		},
	};
}

test("a repeated list title does not hide a later new item on a second and third order sync", async () => {
	const flow = makeJourney();
	await flow.sync(card([A]), detail([detailItem(A)]));
	assert.deepEqual([...flow.rows.values()].map(r => r.asin), [A]);
	const laterCard = card([A, A, B]);
	const laterDetail = detail([detailItem(A), detailItem(B)]);
	await flow.sync(laterCard, laterDetail);
	await flow.sync(laterCard, laterDetail);
	assert.deepEqual([...flow.rows.values()].map(r => r.asin).sort(), [A, B]);
});

test("a blank detail grid between valid rows does not lose a new item across later order syncs", async () => {
	const flow = makeJourney();
	await flow.sync(card([A]), detail([detailItem(A)]));
	assert.deepEqual([...flow.rows.values()].map(r => r.asin), [A]);
	const laterCard = card([A], "Delivered");
	const laterDetail = detail([detailItem(A), '<div data-component="purchasedItemsRightGrid"></div>', detailItem(B)]);
	await flow.sync(laterCard, laterDetail);
	await flow.sync(laterCard, laterDetail);
	assert.deepEqual([...flow.rows.values()].map(r => r.asin).sort(), [A, B]);
});

test("a later shipment of the same product contributes its complete line to the stored item", async () => {
	const flow = makeJourney();
	await flow.sync(card([A]), detail([detailItem(A, 1)]));
	assert.equal(flow.rows.get(ORDER + "|" + A)?.quantity, 1);
	const laterCard = card([A], "Delivered");
	const laterDetail = detail([detailItem(A, 1), detailItem(A, 2)]);
	await flow.sync(laterCard, laterDetail);
	await flow.sync(laterCard, laterDetail);
	assert.equal(flow.rows.size, 1);
	assert.equal(flow.rows.get(ORDER + "|" + A)?.quantity, 3);
	assert.equal(flow.rows.get(ORDER + "|" + A)?.line_total_cents, 3000);
});
