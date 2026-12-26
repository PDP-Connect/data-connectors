// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What a person keeps when the connector is updated.
 *
 * Every case starts from a position and a store as version 0.6.43 left them,
 * then runs this version on the same made-up orders and compares what the host
 * holds with what the source shows. "0.6.43" is main at 1a98f14c. There
 * `collect` (index.ts) saves an `orders` position only when
 * `inventoryIsComplete` holds or H-E-B says that there are no orders. No page
 * gives `inventoryIsComplete` an owner, so a person with orders has rows and no
 * position. `buildOrdersStateCursor` still names, and `resumeBoundary` still
 * reads, the `{ checkpoint, fingerprints }` of a version before that.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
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
import * as heb from "./index.ts";
import { validateRecord } from "./schemas.ts";

after(skipPoliteDelays());

const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
const PAGE = 3;

interface Order {
	/** Orders are 25 days apart, so a later sync does not reach the old ones. */
	n: number;
	status: string;
}
const orderId = (n: number): string => `HEB${1_000_000_000 + n}`;
const placed = (n: number): Date => new Date(Date.UTC(2026, 0, 25 * n));
const itemKey = (n: number): string => `${orderId(n)}|${500 + n}`;
const order = (n: number): Order => ({ n, status: "Delivered" });
/** Seven orders on three pages, the newest first. */
const madeUpOrders = (): Order[] => [7, 6, 5, 4, 3, 2, 1].map(order);

const itemRow = (n: number): string =>
	`<li data-qe-id="itemRow" data-index="0"><a data-qe-id="itemRowDetailsName" href="/product-detail/made-up/${500 + n}">Made-up item ${n}</a></li>`;

/** H-E-B's list and order pages for `source`. No browser and no account. */
function site(source: readonly Order[]) {
	const listed = [...source].sort((a, b) => b.n - a.n);
	const last = Math.max(1, Math.ceil(listed.length / PAGE));
	const pages = Array.from({ length: last }, (_, i) => i + 1);
	const visits: string[] = [];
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
			if (pathname.startsWith("/my-account/order-history/")) {
				const n = Number(pathname.split("/").at(-1)?.slice(-6));
				visits.push(`order ${n}`);
				shown = n;
				html = `<html><body><main><h2>Order details</h2><section><ul>${itemRow(n)}</ul></section></main></body></html>`;
				return { ok: () => true };
			}
			shown = null;
			const at = Number(searchParams.get("page") ?? 1);
			assert.ok(at >= 1 && at <= last, `unexpected page: ${target}`);
			visits.push(`list ${at}`);
			if (listed.length === 0) {
				html = readFileSync(
					new URL(
						"./__fixtures__/orders-empty-nextdata-synthetic.html",
						import.meta.url,
					),
					"utf8",
				);
				return { ok: () => true };
			}
			const cards = listed
				.slice((at - 1) * PAGE, at * PAGE)
				.map(
					(o) =>
						`<div data-qe-id="orderDetailsCard"><a href="/my-account/order-history/${orderId(o.n)}">${placed(o.n).toLocaleDateString("en-US", { day: "numeric", month: "short", timeZone: "UTC", year: "numeric" })} $10.00, 1 items\nStatus: ${o.status}</a></div>`,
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

type Streams = "orders" | "order_items";

class Person {
	readonly gaps = new Map<string, DetailGapStartEntry>();
	readonly host: Host;
	readonly items = new Map<string, RecordData>();
	readonly orders = new Map<string, RecordData>();
	readonly positions: Record<string, unknown> = {};
	/** Orders sent by the last sync. */
	sent = 0;
	readonly source: Order[];
	readonly streams: readonly Streams[];

	constructor(host: Host, source: Order[], streams: readonly Streams[]) {
		this.host = host;
		this.source = source;
		this.streams = streams;
	}

	async sync() {
		const { page, visits } = site(this.source);
		const streams = this.streams.map((name) => ({ name }));
		const run = await runOnce(
			{
				host: this.host,
				manifest: MANIFEST,
				streams,
				validateRecord,
				collect: (ctx) =>
					heb.hebConnector.collect({
						...ctx,
						page,
						scope: { streams },
						sendInteraction: async () => {
							throw new Error("no sign-in in this test");
						},
					} as unknown as BrowserCollectContext),
			},
			this,
		);
		const kept = this.host.decide(run);
		const rowsOf = (stream: string) =>
			stream === "orders" ? this.orders : this.items;
		if (kept.rows) for (const stream of kept.replaced) rowsOf(stream).clear();
		this.sent = 0;
		for (const message of run.messages) {
			if (message.type === "RECORD" && kept.rows) {
				assert.notEqual(message.op, "delete", "nothing is deleted");
				if (message.stream === "orders") this.sent += 1;
				rowsOf(message.stream).set(String(message.key), message.data);
			}
			if (message.type === "STATE" && kept.positions.includes(message.stream))
				this.positions[message.stream] = message.cursor;
			if (message.type === "DETAIL_GAP_RECOVERED")
				this.gaps.delete(message.gap_id);
			if (
				message.type === "DETAIL_GAP" &&
				this.host.storedGapReasons.has(message.reason)
			) {
				const id = JSON.stringify([message.stream, message.record_key]);
				this.gaps.set(id, { ...message, gap_id: id } as DetailGapStartEntry);
			}
		}
		return { kept, run, visits };
	}

	/** The host holds every order the source shows, as the source shows it. */
	holds(expected: readonly Order[] = this.source): void {
		assert.deepEqual(
			[...this.orders.keys()].sort(),
			expected.map((o) => orderId(o.n)).sort(),
			`${this.host.name}: the stored orders`,
		);
		for (const o of expected)
			assert.equal(this.orders.get(orderId(o.n))?.status, o.status);
		if (this.streams.includes("order_items"))
			assert.deepEqual(
				[...this.items.keys()].sort(),
				expected.map((o) => itemKey(o.n)).sort(),
				`${this.host.name}: the stored items`,
			);
	}
}
// ─── Cases ────────────────────────────────────────────────────────────────

/** `recordFingerprint` of the made-up orders, as the old code computes it. */
const FINGERPRINTS: Record<string, string> = {
	HEB1000000007: "93e64847b4495242ba7a0d24653a2bda21e38443",
	HEB1000000006: "0cd039fb11b85126b8c083ba941cf3fe68f6b753",
	HEB1000000005: "fd6493833d7fa84b9686afba338eab1e32497db1",
	HEB1000000004: "9a84b4a704c1434acb89f653c2555f488b0d0d1e",
	HEB1000000003: "915dc12a919d694c18626f8d38076fa83d0eb288",
};

/** A person whose host holds these orders, as `buildOrderRecord` made them. */
function updated(
	host: Host,
	streams: readonly Streams[],
	held: readonly number[],
): Person {
	const person = new Person(host, madeUpOrders(), streams);
	for (const n of held)
		person.orders.set(orderId(n), {
			fulfillment_location: null,
			fulfillment_method: "unknown",
			id: orderId(n),
			item_count: 1,
			order_date: placed(n).toISOString().slice(0, 10),
			status: "Delivered",
			status_code: null,
			store_name: null,
			timeslot_end: null,
			timeslot_start: null,
			total: "$10.00",
			total_cents: 1000,
			unfulfilled_count: null,
		});
	return person;
}

/** `buildOrderDetailGap` of 0.6.43: every order had one, read or not. */
function rememberGap(person: Person, n: number): void {
	const order_date = placed(n).toISOString().slice(0, 10);
	person.gaps.set(`gap-${n}`, {
		detail_locator: {
			item_count: 1,
			kind: "heb.order_detail",
			order_date,
			order_id: orderId(n),
		},
		gap_id: `gap-${n}`,
		parent_stream: "orders",
		reason: "temporary_unavailable",
		record_key: orderId(n),
		reference_only: true,
		retryable: true,
		status: "pending",
		stream: "order_items",
	} as DetailGapStartEntry);
}

/** One order comes and one of last month changes. */
function change({ source }: Person, added: number, changed: number): void {
	source.push(order(added));
	const known = source.find((o) => o.n === changed);
	assert.ok(known);
	known.status = "Refunded";
}
const ALL = [7, 6, 5, 4, 3, 2, 1];
const listPages = (visits: readonly string[]) =>
	visits.filter((v) => v.startsWith("list"));

for (const host of HOSTS) {
	test(`orders without a position are read to the end once: ${host.name}`, async () => {
		// Every sync of 0.6.43 ended as failed, and of a failed sync the desktop
		// app keeps nothing.
		const person = updated(
			host,
			["orders"],
			host.name === "desktop" ? [] : ALL,
		);
		change(person, 8, 7);
		const first = await person.sync();
		person.holds();
		assert.equal(person.sent, 8, "all of them, one time more");
		assert.deepEqual(first.kept.positions, ["orders"]);

		change(person, 9, 8);
		await person.sync();
		person.holds();
		assert.equal(person.sent, 2, "only the new and the changed order");
		const last = await person.sync();
		assert.equal(person.sent, 0);
		assert.deepEqual(listPages(last.visits), ["list 1", "list 2"]);

		// H-E-B no longer lists an order: it stays.
		const all = [...person.source];
		person.source.splice(
			person.source.findIndex((o) => o.n === 6),
			1,
		);
		await person.sync();
		person.holds(all);
	});

	test(`a position from before 0.6.43 does not hide older orders: ${host.name}`, async () => {
		// Orders 1 and 2 were never read, and nothing in the position says so.
		const held = [7, 6, 5, 4, 3];
		const person = updated(host, ["orders"], held);
		person.positions.orders = {
			checkpoint: "2026-06-24",
			fingerprints: Object.fromEntries(
				held.map((n) => [orderId(n), FINGERPRINTS[orderId(n)]]),
			),
		};
		change(person, 8, 7);
		await person.sync();
		person.holds();
		assert.equal(person.sent, 4, "1, 2, the new and the changed order");
		const last = await person.sync();
		assert.equal(person.sent, 0);
		assert.deepEqual(listPages(last.visits), ["list 1", "list 2"]);
	});

	test(`a position that says "no orders" does not hide the first ones: ${host.name}`, async () => {
		const person = updated(host, ["orders"], []);
		person.positions.orders = {};
		const orders = person.source.splice(0);
		const empty = await person.sync();
		assert.equal(empty.run.done.status, "succeeded");
		person.source.push(...orders);
		await person.sync();
		person.holds();
		await person.sync();
		assert.equal(person.sent, 0);
	});
}

// No order's items are ever proven complete, in both versions, so a sync that
// asks for items ends as failed and the desktop app holds nothing of it.
for (const host of HOSTS.filter(({ name }) => name !== "desktop"))
	test(`items that were still missing arrive: ${host.name}`, async () => {
		const person = updated(host, ["orders", "order_items"], ALL);
		for (const n of ALL) {
			// The page of order 1 never loaded before the update.
			if (n !== 1)
				person.items.set(itemKey(n), {
					id: itemKey(n),
					name: `Made-up item ${n}`,
					order_id: orderId(n),
				});
			if (host.storedGapReasons.size > 0) rememberGap(person, n);
		}
		change(person, 8, 7);
		const first = await person.sync();
		person.holds();
		assert.deepEqual(first.kept.positions, ["orders"]);
		change(person, 9, 8);
		await person.sync();
		person.holds();
		assert.equal(person.sent, 2);
	});
