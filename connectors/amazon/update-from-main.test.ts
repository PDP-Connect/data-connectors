// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What a person keeps when the connector is updated.
 *
 * Every case starts from a position and a store as version 0.2.45 left them,
 * then runs this version on the same made-up orders and compares what the host
 * holds with what the source shows. "0.2.45" is main at 1a98f14c. There
 * `buildAmazonOrdersStateCursor` (index.ts) builds the position, and
 * `applyYearCompletionState` and `walkOrderYears` fill `years` and `resume`.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { Page } from "playwright";
import {
	consentTimeFieldResolver,
	type DetailGapStartEntry,
	type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { openFingerprintCursor } from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import {
	runOnce,
	type SyncPlan,
} from "../_conformance/host-model/run-syncs.ts";
import * as amazon from "./index.ts";
import { validateRecord } from "./schemas.ts";
import type { ListPageDiagnostics } from "./types.ts";

const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
const RUN_AT = "2026-06-01T12:00:00.000Z";
const YEARS = [2026, 2025, 2024, 2023];
const PAGE = 10;
const NO_WAIT = async () => undefined;

interface Order {
	cents: number;
	/** The day in March; a later day is listed first. */
	day: number;
	id: string;
	status: string;
	year: number;
}

const orderId = (year: number, n: number): string =>
	`126-000${year}-${String(n).padStart(7, "0")}`;
const itemKey = (id: string): string =>
	`${id}|B0${id.slice(-8).replace("-", "0")}`;
const money = (cents: number): string => `$${(cents / 100).toFixed(2)}`;
const order = (year: number, n: number): Order => ({
	cents: 1000 + n,
	day: n,
	id: orderId(year, n),
	status: "Delivered",
	year,
});

/** Two orders this year, one last year, twelve (two pages) and one before. */
function madeUpOrders(): Order[] {
	return [
		order(2026, 2),
		order(2026, 1),
		order(2025, 1),
		...Array.from({ length: 12 }, (_, i) => order(2024, 12 - i)),
		order(2023, 1),
	];
}

/** Amazon's list and detail pages for `source`. No browser and no account. */
function site(source: readonly Order[]) {
	let html = "";
	let shown = 0;
	let url = "";
	const opened: string[] = [];
	const card = (o: Order): string => `<div class="order-card js-order-card"><ul>
		<li class="order-header__header-list-item"><span class="a-color-secondary a-text-caps">Order placed</span><span>March ${o.day}, ${o.year}</span></li>
		<li class="order-header__header-list-item"><span class="a-color-secondary a-text-caps">Total</span><span>${money(o.cents)}</span></li>
		<li><div class="yohtmlc-order-id"><span class="a-text-caps">Order #</span><span>${o.id}</span></div></li>
		</ul><div class="delivery-box"><span class="delivery-box__primary-text">${o.status}</span></div></div>`;
	const detail = (o: Order): string => `<html><body><div id="orderDetails">
		<div data-component="alerts">Left at the fictional door</div>
		<div data-component="chargeSummary">Grand Total: ${money(o.cents)}</div>
		<div data-component="purchasedItemsRightGrid">
		<div data-component="itemTitle"><a href="/dp/${itemKey(o.id).split("|")[1]}">Fictional widget</a></div>
		<div data-component="unitPrice">${money(o.cents)} ${money(o.cents)}</div></div></div></body></html>`;
	const page = {
		content: async () => html,
		evaluate: async (): Promise<ListPageDiagnostics> => ({
			any_card: shown,
			any_order_header: shown,
			body_preview: "",
			captcha: "false",
			no_orders_text: String(shown === 0 && !url.endsWith("startIndex=0")),
			order_cards: shown,
			sign_in_form: false,
			title: "Your Orders",
			url,
		}),
		goto: async (target: string) => {
			url = target;
			const { searchParams } = new URL(target);
			const wanted = searchParams.get("orderID");
			if (wanted) {
				const found = source.find((o) => o.id === wanted);
				assert.ok(found, `no such order: ${target}`);
				html = detail(found);
				return null;
			}
			const year = Number(searchParams.get("timeFilter")?.replace("year-", ""));
			const start = Number(searchParams.get("startIndex") ?? 0);
			assert.ok(YEARS.includes(year), `unexpected page: ${target}`);
			opened.push(`${year}/${start}`);
			const rows = source
				.filter((o) => o.year === year)
				.sort((a, b) => b.day - a.day || b.id.localeCompare(a.id))
				.slice(start, start + PAGE);
			shown = rows.length;
			html = `<html><body><div id="ordersContainer">${rows.map(card).join("")}</div></body></html>`;
			return null;
		},
		locator: () => ({ first: () => ({ waitFor: async () => null }) }),
		url: () => url,
		waitForSelector: async () => null,
	} as unknown as Page;
	return { opened, page };
}

type Streams = "orders" | "order_items";

class Person {
	readonly gaps = new Map<string, DetailGapStartEntry>();
	readonly orders = new Map<string, RecordData>();
	readonly items = new Map<string, RecordData>();
	readonly positions: Record<string, unknown> = {};
	readonly host: Host;
	readonly source: Order[];
	readonly streams: readonly Streams[];
	/** Orders sent by the last sync. */
	sent = 0;

	constructor(host: Host, source: Order[], streams: readonly Streams[]) {
		this.host = host;
		this.source = source;
		this.streams = streams;
	}

	/** One sync. The call follows `collect()` in index.ts, without the browser. */
	async sync(budget = 100) {
		const { opened, page } = site(this.source);
		const run = await runOnce(
			{
				host: this.host,
				manifest: MANIFEST,
				streams: this.streams,
				timeRangeFieldFor: consentTimeFieldResolver("amazon"),
				validateRecord,
				collect: async (ctx) => {
					const wantsItems = this.streams.includes("order_items");
					const saved = (ctx.state.orders ?? {}) as amazon.OrdersStateShape;
					const hydratedOrders = new Map(
						Object.entries(saved.hydratedOrders ?? {}),
					);
					const enrichedOrders = new Map(
						Object.entries(saved.enrichedOrders ?? {}),
					);
					const { years } = amazon.reopenYearsForItemPriceReplay(
						saved.years ?? {},
						hydratedOrders,
						saved.item_price_epoch,
					);
					const fingerprints = openFingerprintCursor(saved, {
						excludeFromFingerprint: ["fetched_at"],
					});
					const ordersCoverage = amazon.newOrdersCoverage();
					const orderItemsCoverage = wantsItems
						? amazon.newOrderItemsCoverage()
						: undefined;
					const deps: amazon.EmitDeps = {
						capture: null,
						emit: ctx.emit,
						emitRecord: ctx.emitRecord,
						emittedAt: RUN_AT,
						enrichedOrders,
						hydratedOrders,
						isRecordSelected: ctx.isRecordSelected,
						orderItemsCoverage,
						ordersCoverage,
						ordersFingerprintCursor: fingerprints,
						progress: ctx.progress,
						skipDetail: false,
						wantsItems,
						wantsOrders: true,
					};
					const flags: amazon.RunFlags = {
						detailAttempts: 0,
						detailCaptured: false,
						failedDetailCaptured: false,
						listPagesRead: 0,
						// As `collect()` sets it: the newest order's page.
						maxDetailAttempts: 1,
						maxListPages: budget,
						repairAttempted: false,
						sessionRepairRequired: false,
						temporaryDetailFailures: 0,
					};
					const walked = await amazon.walkOrderYears(
						page,
						deps,
						flags,
						amazon.planIncrementalYears(YEARS, years, 2026).planned,
						{ years, ...(saved.resume ? { resume: saved.resume } : {}) },
						(progress) => ({
							item_price_epoch: amazon.ITEM_PRICE_EPOCH,
							...progress,
							...(fingerprints.size() > 0
								? { fingerprints: fingerprints.toState() }
								: {}),
							...(hydratedOrders.size > 0
								? { hydratedOrders: Object.fromEntries(hydratedOrders) }
								: {}),
							...(enrichedOrders.size > 0
								? { enrichedOrders: Object.fromEntries(enrichedOrders) }
								: {}),
						}),
						NO_WAIT,
					);
					if (walked.yearSweepFinished) {
						if (orderItemsCoverage)
							await amazon.emitOrderItemsCoverage(deps, orderItemsCoverage);
						await amazon.emitOrdersCoverage(deps, ordersCoverage);
					}
				},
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
			if (
				message.type === "DETAIL_GAP" &&
				this.host.storedGapReasons.has(message.reason)
			) {
				const id = JSON.stringify([message.stream, message.record_key]);
				this.gaps.set(id, { ...message, gap_id: id } as DetailGapStartEntry);
			}
		}
		return { opened, run };
	}

	get place(): amazon.OrdersStateShape {
		return this.positions.orders as amazon.OrdersStateShape;
	}

	/** The host holds every order the source shows, as the source shows it. */
	holds(expected: readonly Order[] = this.source): void {
		assert.deepEqual(
			[...this.orders.keys()].sort(),
			expected.map((o) => o.id).sort(),
			`${this.host.name}: the stored orders`,
		);
		for (const o of expected) {
			const row = this.orders.get(o.id);
			assert.equal(row?.order_total_cents, o.cents, `${o.id}: total`);
			assert.equal(row?.delivery_status, o.status, `${o.id}: status`);
		}
	}
}
// ─── Cases ────────────────────────────────────────────────────────────────

/** `recordFingerprint` of each stored order, as 0.2.45 saved it. */
const FINGERPRINTS: Record<string, string> = {
	"126-0002026-0000002": "7d164d2cea910750612a85b62c9b1eb46df3d489",
	"126-0002026-0000001": "e284e6eaf2c37312f6cdacb4fedfc47ef0221e93",
	"126-0002025-0000001": "ab07d44d829f65b3b049e03cb5b264d1898090c1",
	"126-0002024-0000012": "f899745dbdf070ea9047305039bab3e447f5b5b8",
	"126-0002024-0000011": "4c87ca907107e8511686848abb8285ca704486fd",
	"126-0002024-0000010": "46468d5d848b5968f0d0a36ffa0029ee2ffa952b",
	"126-0002024-0000009": "7ee83063ee89e0370dc7f95804ad439a0ecd47e0",
	"126-0002024-0000008": "3fdaa19f424883a162da564af249cfeacb6d449f",
	"126-0002024-0000007": "a864108488aa3b22b56e7832df7b84688a7555aa",
	"126-0002024-0000006": "893a7f74c6141c2390989567e6a69ad819832540",
	"126-0002024-0000005": "7c5a99d081d7585a612abce74198ac1b3237026b",
	"126-0002024-0000004": "cd11e09cfbd75e41b2f11bcc6df44a63365d6377",
	"126-0002024-0000003": "943200a305424d1a0acf89d539ddd00336ca9740",
	"126-0002024-0000002": "a8377bf40f2ccf3d89032567df2e7369cb51bdbf",
	"126-0002024-0000001": "82ffedf53adee89925d69c8213a64e839e682b81",
	"126-0002023-0000001": "575588dbcc3d821d423f9a2a98d74751984b4265",
};
/** The two orders whose detail page two syncs of 0.2.45 opened. */
const HYDRATED = {
	"126-0002026-0000002": "p1:3d4552bc95de8a4bc84fb58f77a793de504f976c",
	"126-0002026-0000001": "p1:a45943c13bdd25438fe64b4d7110fb0eb5d6255d",
};
const done = (order_count: number, frozen = false): amazon.YearState => ({
	frozen,
	last_scraped: "2026-05-31T12:00:00.000Z",
	order_count,
});
const fingerprintsOf = (rows: Iterable<string>) =>
	Object.fromEntries([...rows].map((id) => [id, FINGERPRINTS[id] ?? ""]));

/** A person whose host holds `position` and the orders that `isStored` names. */
function updated(
	host: Host,
	streams: readonly Streams[],
	position: (stored: string[]) => object,
	isStored: (o: Order) => boolean = () => true,
	source = madeUpOrders(),
): Person {
	const person = new Person(host, source, streams);
	const hasDetail = (id: string) => id in HYDRATED;
	for (const o of source.filter(isStored)) {
		// `buildOrderRecord` and `buildOrderItemRecord` of 0.2.45.
		person.orders.set(o.id, {
			delivery_status: o.status,
			digital_order: false,
			gift_order: false,
			id: o.id,
			item_count: hasDetail(o.id) ? 1 : null,
			order_date: `${o.year}-03-${String(o.day).padStart(2, "0")}`,
			order_total: money(o.cents),
			order_total_cents: o.cents,
			payment_method_summary: null,
			recipient_name: null,
			refund_total: null,
			refund_total_cents: null,
			refunded_shipment_count: 0,
			shipment_count: 1,
			shipping_address_summary: null,
			shipping_postal_code: null,
			status_detail: hasDetail(o.id) ? "Left at the fictional door" : null,
			store: "amazon.com",
			subscription_order: false,
		});
		if (hasDetail(o.id) && streams.includes("order_items"))
			person.items.set(itemKey(o.id), {
				id: itemKey(o.id),
				name: "Fictional widget",
				order_id: o.id,
				quantity: 1,
				unit_price_cents: o.cents,
			});
	}
	person.positions.orders = position([...person.orders.keys()]);
	return person;
}

/** One order comes, and one that was read with its detail page changes. */
function changeThisYear({ source }: Person): void {
	source.push(order(2026, 3));
	const known = source.find((o) => o.id === orderId(2026, 1));
	assert.ok(known);
	known.status = "Return complete";
	known.cents += 500;
}

const BOTH = ["orders", "order_items"] as const;

for (const host of HOSTS) {
	test(`a history read to the end goes on from its position: ${host.name}`, async () => {
		const person = updated(host, BOTH, (stored) => ({
			item_price_epoch: 1,
			years: {
				2023: done(1, true),
				2024: done(12),
				2025: done(1),
				2026: done(2),
			},
			fingerprints: fingerprintsOf(stored),
			hydratedOrders: HYDRATED,
		}));
		changeThisYear(person);
		const { opened } = await person.sync();
		person.holds();
		assert.equal(person.sent, 2, "only the new and the changed order");
		assert.deepEqual(opened, ["2026/0", "2026/10", "2025/0", "2025/10"]);
		assert.deepEqual(
			[...person.items.keys()].sort(),
			[1, 2, 3].map((n) => itemKey(orderId(2026, n))),
		);
		assert.equal(
			person.orders.get(orderId(2026, 1))?.status_detail,
			"Left at the fictional door",
			"what only the detail page shows is not blanked",
		);
		// Amazon no longer lists an order (the person archived it): it stays.
		const all = [...person.source];
		person.source.splice(1, 1);
		await person.sync();
		person.holds(all);
		await person.sync();
		assert.equal(person.sent, 0);
	});

	test(`orders without items keep what only the detail page shows: ${host.name}`, async () => {
		const person = updated(host, ["orders"], (stored) => ({
			item_price_epoch: 1,
			years: {
				2023: done(1, true),
				2024: done(12),
				2025: done(1),
				2026: done(2),
			},
			// 0.2.45 did not note whose detail page it had read without items.
			fingerprints: fingerprintsOf(stored),
		}));
		changeThisYear(person);
		for (let i = 0; i < 4; i += 1) await person.sync();
		person.holds();
		for (const n of [1, 2, 3])
			assert.equal(
				person.orders.get(orderId(2026, n))?.status_detail,
				"Left at the fictional door",
			);
	});

	test(`a year with an order that could not be read is read again: ${host.name}`, async () => {
		const hidden = orderId(2024, 10);
		const person = updated(
			host,
			BOTH,
			(stored) => ({
				item_price_epoch: 1,
				years: {
					2023: done(1),
					2024: {
						frozen: false,
						last_scraped: "",
						order_count: 12,
						undated_rows: 1,
					},
					2025: done(1),
					2026: done(2),
				},
				fingerprints: fingerprintsOf(stored),
				hydratedOrders: HYDRATED,
			}),
			(o) => o.id !== hidden,
		);
		changeThisYear(person);
		await person.sync();
		person.holds();
		assert.equal(person.place.years?.[2024]?.undated_rows, undefined);
		const { opened } = await person.sync();
		assert.ok(!opened.some((at) => at.startsWith("2024")), "it is done");
	});

	test(`a position from before item prices were corrected is read through once: ${host.name}`, async () => {
		const person = updated(host, BOTH, (stored) => ({
			// 0.2.45 still accepts this shape: no `item_price_epoch`, no "p1:" in
			// the evidence, and last year frozen (readPriorHydratedOrders, isFrozen).
			years: {
				2023: done(1, true),
				2024: done(12, true),
				2025: done(1, true),
				2026: done(2),
			},
			fingerprints: fingerprintsOf(stored),
			hydratedOrders: Object.fromEntries(
				Object.entries(HYDRATED).map(([id, value]) => [id, value.slice(3)]),
			),
		}));
		changeThisYear(person);
		const { opened } = await person.sync();
		person.holds();
		assert.ok(opened.includes("2023/0"));
		const again = await person.sync();
		assert.deepEqual(again.opened, ["2026/0", "2026/10", "2025/0", "2025/10"]);
		// Each sync opens one more detail page and sends that order with it.
		assert.ok(person.sent <= 1);
	});

	test(`the oldest position, years only, sends every listed order once more: ${host.name}`, async () => {
		const person = updated(host, BOTH, () => ({
			years: {
				2023: done(1, true),
				2024: done(12, true),
				2025: done(1, true),
				2026: done(2),
			},
		}));
		changeThisYear(person);
		for (let i = 0; i < 4; i += 1) await person.sync();
		person.holds();
		await person.sync();
		assert.equal(person.sent, 0);
	});
}

// The desktop app keeps no position beside the notice that 0.2.45 sends when it
// stops in the middle, so a person there cannot have this one.
for (const host of HOSTS.filter(({ name }) => name !== "desktop")) {
	test(`a first read that stopped in an old year goes on in it: ${host.name}`, async () => {
		const unread = new Set([
			orderId(2024, 1),
			orderId(2024, 2),
			orderId(2023, 1),
		]);
		const person = updated(
			host,
			BOTH,
			(stored) => ({
				item_price_epoch: 1,
				years: { 2025: done(1), 2026: done(2) },
				// 0.2.45 saved no order numbers with the place.
				resume: { 2024: { orders_seen: 10, start_index: 10, undated_rows: 0 } },
				fingerprints: fingerprintsOf(stored),
				hydratedOrders: HYDRATED,
			}),
			(o) => !unread.has(o.id),
		);
		changeThisYear(person);
		const visits: string[] = [];
		for (let i = 0; i < 5; i += 1)
			visits.push(...(await person.sync(6)).opened);
		person.holds();
		assert.ok(!visits.includes("2024/0"), "the pages already read stay read");
		assert.equal(person.place.years?.[2024]?.order_count, 12);
		assert.equal(visits.filter((at) => at.startsWith("2024")).length, 2);
		assert.equal(person.place.resume, undefined);
		assert.equal(person.sent, 0);
	});

	test(`a first read that stopped in the current year misses no new order: ${host.name}`, async () => {
		const source = [
			...Array.from({ length: 12 }, (_, i) => order(2026, 12 - i)),
			...madeUpOrders().filter((o) => o.year < 2026),
		];
		const person = updated(
			host,
			["orders"],
			() => ({
				item_price_epoch: 1,
				years: {},
				resume: { 2026: { orders_seen: 10, start_index: 10, undated_rows: 0 } },
			}),
			(o) => o.year === 2026 && o.day > 2,
			source,
		);
		source.push(order(2026, 13));
		for (let i = 0; i < 6; i += 1) await person.sync(6);
		person.holds();
	});
}

// In 0.2.45 `extractOrdersOnPage` turned a page that could not be read into a
// page without orders, and a later page without orders ended the year.
for (const host of HOSTS) {
	test(`an old year that 0.2.45 ended at an unreadable page is read again: ${host.name}`, async () => {
		const unread = new Set([orderId(2024, 1), orderId(2024, 2)]);
		const person = updated(
			host,
			BOTH,
			(stored) => ({
				item_price_epoch: 1,
				years: { 2023: done(1), 2024: done(10), 2025: done(1), 2026: done(2) },
				fingerprints: fingerprintsOf(stored),
				hydratedOrders: HYDRATED,
			}),
			(o) => !unread.has(o.id),
		);
		await person.sync();
		person.holds();
		const { opened } = await person.sync();
		assert.ok(!opened.some((at) => at.startsWith("2024")), "only once");
	});

	test(`an old year that really has ten orders is read once more, not always: ${host.name}`, async () => {
		const source = madeUpOrders().filter((o) => o.year !== 2024 || o.day > 2);
		const person = updated(
			host,
			BOTH,
			(stored) => ({
				item_price_epoch: 1,
				years: { 2023: done(1), 2024: done(10), 2025: done(1), 2026: done(2) },
				fingerprints: fingerprintsOf(stored),
				hydratedOrders: HYDRATED,
			}),
			() => true,
			source,
		);
		assert.ok((await person.sync()).opened.includes("2024/0"));
		person.holds();
		assert.equal(person.place.years?.[2024]?.frozen, true);
		const { opened } = await person.sync();
		assert.ok(!opened.some((at) => at.startsWith("2024")));
	});
}
