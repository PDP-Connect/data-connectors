// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Items left out while nutrition is kept: the orders whose page one sync had
 * no time for are read by later ones. An invented site, one product an order.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { after } from "node:test";
import type {
	BrowserCollectContext,
	DetailGapStartEntry,
	RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { skipPoliteDelays } from "../../packages/polyfill-connectors/src/test-harness.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import {
	runOnce,
	type SyncPlan,
} from "../_conformance/host-model/run-syncs.ts";
import { hebConnector } from "./index.ts";
import { validateRecord } from "./schemas.ts";

after(skipPoliteDelays());

const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
const PAGE = 20;
const DAY = 86_400_000;

/** Order 1 is the oldest. Each is a day younger than the one before. */
const orderId = (n: number): string => `HEB${1_000_000_000 + n}`;
const placed = (n: number): Date => new Date(Date.UTC(2023, 0, 1) + n * DAY);

const itemRow = (n: number): string =>
	`<li data-qe-id="itemRow" data-index="0"><a data-qe-id="itemRowDetailsName" href="/product-detail/made-up/${5000 + n}">Made-up item ${n}</a></li>`;

/** H-E-B's list, order and product pages. No browser and no account. */
function site(count: number, broken: ReadonlySet<number>) {
	const listed = Array.from({ length: count }, (_, i) => count - i);
	const last = Math.ceil(count / PAGE);
	const pages = Array.from({ length: last }, (_, i) => i + 1);
	const visits = { orders: [] as number[], products: [] as number[] };
	let html = "";
	let shown: number | null = null;
	let url = "about:blank";
	const page = {
		content: async () => html,
		// What the page's own script reports about the rows of one order.
		evaluate: async () => {
			const rows =
				shown === null
					? []
					: [
							{
								html: itemRow(shown),
								key: "position:data-index=0",
								unitCount: 1,
							},
						];
			return {
				actionableControl: null,
				actionPerformed: null,
				atEnd: true,
				clientHeight: 100,
				loading: false,
				rowCount: rows.length,
				rows,
				scrollHeight: 100,
				scrollTop: 0,
				staticListEvidence: null,
			};
		},
		goto: async (target: string) => {
			url = target;
			const { pathname, searchParams } = new URL(target);
			if (pathname.startsWith("/product-detail/")) {
				visits.products.push(Number(pathname.split("/").at(-1)) - 5000);
				shown = null;
				html =
					"<main><div><h3>Nutrition Facts</h3><ul><li>Calories 0</li></ul></div></main>";
				return { ok: () => true };
			}
			if (pathname.startsWith("/my-account/order-history/")) {
				const n = Number(pathname.split("/").at(-1)?.slice(-6));
				visits.orders.push(n);
				if (broken.has(n)) throw new Error("fictional broken page");
				shown = n;
				html = `<html><body><main><h2>Order details</h2><section><ul>${itemRow(n)}</ul></section></main></body></html>`;
				return { ok: () => true };
			}
			shown = null;
			const at = Number(searchParams.get("page") ?? 1);
			assert.ok(at >= 1 && at <= last, `unexpected page: ${target}`);
			const cards = listed
				.slice((at - 1) * PAGE, at * PAGE)
				.map(
					(n) =>
						`<div data-qe-id="orderDetailsCard"><a href="/my-account/order-history/${orderId(n)}">${placed(n).toLocaleDateString("en-US", { day: "numeric", month: "short", timeZone: "UTC", year: "numeric" })} $10.00, 1 items\nStatus: Delivered</a></div>`,
				);
			const links = pages.map(
				(p) =>
					`<a aria-current="${p === at}" href="/my-account/your-orders?page=${p}">${p}</a>`,
			);
			const data = JSON.stringify({
				props: {
					pageProps: {
						errorMessage: null,
						page: at,
						pages: pages.map((p) => ({ to: `?page=${p}` })),
					},
				},
			});
			html = `<html><body><main>${cards.join("")}<nav aria-label="Pagination Navigation">${links.join("")}</nav><script id="__NEXT_DATA__" type="application/json">${data}</script></main></body></html>`;
			return { ok: () => true };
		},
		url: () => url,
		waitForSelector: async () => null,
		waitForTimeout: async () => undefined,
	};
	return { page, visits };
}

interface Position {
	detail_owed?: { order_date: string; order_id: string }[];
	detail_unlisted_from?: string;
}

// `keepsEveryPlace`: the collector on the person's computer, which saves the
// place of a left-out stream too. The host models are all server-like.
function person(host: Host, count: number, keepsEveryPlace = false) {
	const positions: Record<string, unknown> = {};
	const gaps = new Map<string, DetailGapStartEntry>();
	const broken = new Set<number>();
	const products = new Set<number>();
	const stored = new Map<string, RecordData>();
	/** Stored values that a later record of the same key no longer had. */
	const lost: string[] = [];
	const sync = async (names: readonly string[], orders = count) => {
		const { page, visits } = site(orders, broken);
		const streams = names.map((name) => ({ name }));
		const run = await runOnce(
			{
				host,
				manifest: MANIFEST,
				streams,
				validateRecord,
				collect: (ctx) =>
					hebConnector.collect({
						...ctx,
						emit: async (message: Parameters<typeof ctx.emit>[0]) => {
							if (keepsEveryPlace && message.type === "STATE") {
								positions[message.stream] = message.cursor;
							}
							return ctx.emit(message);
						},
						page,
						scope: { streams },
						sendInteraction: async () => {
							throw new Error("no sign-in in this test");
						},
					} as unknown as BrowserCollectContext),
			},
			{ positions, gaps },
		);
		const kept = host.decide(run);
		for (const message of run.messages) {
			if (message.type === "RECORD" && kept.rows) {
				const key = `${message.stream} ${String(message.key)}`;
				for (const [field, value] of Object.entries(stored.get(key) ?? {})) {
					if (value !== null && (message.data[field] ?? null) === null) {
						lost.push(`${key} ${field}`);
					}
				}
				stored.set(key, message.data);
			}
			if (message.type === "STATE" && kept.positions.includes(message.stream)) {
				positions[message.stream] = message.cursor;
			}
			if (message.type === "DETAIL_GAP_RECOVERED") gaps.delete(message.gap_id);
			if (
				message.type === "DETAIL_GAP" &&
				host.storedGapReasons.has(message.reason)
			) {
				const id = JSON.stringify([message.stream, message.record_key]);
				gaps.set(id, { ...message, gap_id: id } as DetailGapStartEntry);
			}
		}
		for (const n of visits.products) products.add(n);
		const position = (positions.orders ?? {}) as Position;
		return {
			orderPages: visits.orders,
			owed: position.detail_owed ?? [],
			unlistedFrom: position.detail_unlisted_from,
		};
	};
	return {
		broken,
		lost,
		products,
		sync,
		/** Whether an item of order `n` is stored. */
		hasItems: (n: number) =>
			[...stored].some(
				([key, data]) =>
					key.startsWith("order_items ") && data.order_id === orderId(n),
			),
	};
}

const KEPT = ["orders", "nutrition"];
const ALL = ["orders", "order_items", "nutrition"];

// The desktop app is not here: it saves no place of a run in which nutrition
// could not be proven complete, which H-E-B's pages never allow today.
for (const [name, host, keeps] of [
	...HOSTS.filter((h) => h.name !== "desktop").map(
		(h) => [h.name, h, false] as const,
	),
	["collector on the computer", HOSTS[0] as Host, true] as const,
]) {
	test(`orders with no time in one sync give their products to a later one: ${name}`, async () => {
		const p = person(host, 150, keeps);
		const first = await p.sync(KEPT);
		assert.equal(first.owed.length, 50);
		const second = await p.sync(KEPT);
		assert.equal(p.products.size, 150, "the oldest products are not read");
		assert.ok(second.orderPages.length <= 100);
		assert.equal(second.owed.length, 0);
	});
}

test("a full list keeps the place before the first order that did not fit", async () => {
	const p = person(HOSTS[0] as Host, 700);
	const first = await p.sync(KEPT);
	// 100 pages read, 500 listed, and 100 with no room.
	assert.equal(first.owed.length, 500);
	assert.equal(first.unlistedFrom, placed(100).toISOString().slice(0, 10));
	let last = first;
	for (
		let n = 0;
		n < 30 && (last.owed.length > 0 || last.unlistedFrom !== undefined);
		n += 1
	) {
		last = await p.sync(KEPT);
		assert.ok(last.owed.length <= 500);
		assert.ok(last.orderPages.length <= 100);
	}
	assert.equal(p.products.size, 700, "an order was dropped");
	assert.equal(last.owed.length, 0);
	assert.equal(last.unlistedFrom, undefined);
});

test("items on, off and on with a broken page in between blanks nothing", async () => {
	const p = person(HOSTS[0] as Host, 150);
	await p.sync(ALL);
	await p.sync(ALL);
	await p.sync(KEPT);
	p.broken.add(150);
	await p.sync(KEPT);
	assert.ok(p.hasItems(150), "a stored item is gone");
	p.broken.clear();
	await p.sync(ALL);
	assert.deepEqual(p.lost, []);
	assert.ok(p.hasItems(150));
});

test("a page that never loads keeps its order listed until it does", async () => {
	const p = person(HOSTS[0] as Host, 150);
	p.broken.add(1);
	await p.sync(KEPT);
	const second = await p.sync(KEPT);
	const third = await p.sync(KEPT);
	assert.deepEqual(
		third.owed.map((row) => row.order_id),
		[orderId(1)],
	);
	assert.ok(second.orderPages.includes(1));
	p.broken.clear();
	const fourth = await p.sync(KEPT);
	assert.equal(fourth.owed.length, 0);
	assert.ok(p.products.has(1));
});

// Gap recovery takes half a sync's pages, and the listed orders took the rest.
test("listed orders do not keep new orders waiting, and are still all read", async () => {
	const p = person(HOSTS[0] as Host, 300);
	assert.equal((await p.sync(KEPT)).owed.length, 200);
	await p.sync(ALL);
	const next = await p.sync(ALL, 305);
	for (let n = 301; n <= 305; n += 1) assert.ok(p.hasItems(n), `new ${n}`);
	let last = next;
	for (let n = 0; n < 12 && last.owed.length > 0; n += 1) {
		last = await p.sync(ALL, 305);
	}
	assert.equal(last.owed.length, 0);
	assert.equal(p.products.size, 305);
	assert.deepEqual(p.lost, []);
});

test("a sync without nutrition keeps the list of orders still to be read", async () => {
	const p = person(HOSTS[0] as Host, 150);
	await p.sync(KEPT);
	const without = await p.sync(["orders"]);
	assert.equal(without.owed.length, 50);
	await p.sync(KEPT);
	assert.equal(p.products.size, 150);
});

test("items asked for later reach the orders still listed", async () => {
	const p = person(HOSTS[0] as Host, 150);
	await p.sync(KEPT);
	assert.equal(p.hasItems(1), false);
	const next = await p.sync(ALL);
	assert.equal(next.owed.length, 0);
	assert.ok(p.hasItems(1) && p.hasItems(50), "no items for a listed order");
	assert.equal(p.products.size, 150);
});
