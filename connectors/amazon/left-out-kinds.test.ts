// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Orders or items left out of some syncs, and asked for later. The sync below
 * follows collect() in index.ts, as update-from-main.test.ts does, over the
 * host model of ../_conformance/host-model. Invented orders only.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { Page } from "playwright";
import {
	consentTimeFieldResolver,
	type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { openFingerprintCursor } from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import {
	pauseReportFaults,
	watchReportFaults,
} from "../../packages/polyfill-connectors/src/held-position.ts";
import { timeRangeUnsupportedReason } from "../../packages/polyfill-connectors/src/time-range.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import {
	runOnce,
	type SyncPlan,
} from "../_conformance/host-model/run-syncs.ts";
import * as amazon from "./index.ts";
import { validateRecord } from "./schemas.ts";
import { DEFAULT_AMAZON_STORE } from "./stores.ts";
import type { ListPageDiagnostics, ListPageOrder } from "./types.ts";

watchReportFaults();

const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
const RUN_AT = "2026-06-01T12:00:00.000Z";
const PAGE = 10;
const NO_WAIT = async () => undefined;
/** A real sync: 20 list pages; one order page, and five for orders read before. */
const REAL_LIMIT = {
	detailPages: amazon.detailPagesPerRun(false),
	pageBudget: amazon.AMAZON_WALK_PAGE_BUDGET,
};
const DAY_MS = 24 * 60 * 60 * 1000;

interface Order {
	cents: number;
	/** The day in March; a later day is listed first. */
	day: number;
	id: string;
	status: string;
	/** A list card whose order date cannot be read. */
	undated?: boolean;
	year: number;
}

const orderId = (year: number, n: number): string =>
	`126-000${year}-${String(n).padStart(7, "0")}`;
const asin = (id: string): string => `B0${id.slice(-8).replace("-", "0")}`;
const money = (cents: number): string => `$${(cents / 100).toFixed(2)}`;
const order = (year: number, n: number): Order => ({
	cents: 1000 + n,
	day: n,
	id: orderId(year, n),
	status: "Shipped",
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

/**
 * Amazon's list and detail pages for `source`. No browser and no account.
 * A `broken` order page never loads. A `signIn` one shows a sign-in page, and
 * a `check` one a character check, at the address that was asked. A `refused`
 * one loads, with an item name that no record may have. A `repeating` year
 * says how many orders it has and shows its first ten at three places. A
 * `lastPageAgain` year shows its last page for every place past its end, and
 * states the given number of orders, or none. A `stale` year shows its first
 * page again in place of its second, with the number of orders on it; the
 * value is the number its first page states. An `again` order looks as given
 * on the first page past the end of its year, and as before on a later one.
 */
function site(
	source: readonly Order[],
	broken: ReadonlySet<string>,
	signIn: ReadonlySet<string>,
	check: ReadonlySet<string>,
	brokenYears: ReadonlySet<number>,
	refused: ReadonlySet<string>,
	repeating: ReadonlySet<number>,
	lastPageAgain: ReadonlyMap<number, number | null>,
	stale: ReadonlyMap<number, number>,
	again: ReadonlyMap<string, Partial<Order>>,
) {
	let html = "";
	let blocked = false;
	let shown = 0;
	let url = "";
	const opened: string[] = [];
	/** The order pages asked for, also one that does not load. */
	const details: string[] = [];
	const card = (o: Order): string => `<div class="order-card js-order-card"><ul>
		<li class="order-header__header-list-item"><span class="a-color-secondary a-text-caps">Order placed</span><span>${o.undated ? "some day" : `March ${o.day}, ${o.year}`}</span></li>
		<li class="order-header__header-list-item"><span class="a-color-secondary a-text-caps">Total</span><span>${money(o.cents)}</span></li>
		<li><div class="yohtmlc-order-id"><span class="a-text-caps">Order #</span><span>${o.id}</span></div></li>
		</ul><div class="delivery-box"><span class="delivery-box__primary-text">${o.status}</span></div></div>`;
	const detail = (o: Order): string => `<html><body><div id="orderDetails">
		<div data-component="alerts">Left at the fictional door</div>
		<div data-component="chargeSummary">Grand Total: ${money(o.cents)}</div>
		<div data-component="purchasedItemsRightGrid">
		<div data-component="itemTitle"><a href="/dp/${asin(o.id)}">${refused.has(o.id) ? "x" : "Fictional widget"}</a></div>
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
			blocked = false;
			const { searchParams } = new URL(target);
			const wanted = searchParams.get("orderID");
			if (wanted) {
				details.push(wanted);
				const found = source.find((o) => o.id === wanted);
				assert.ok(found, `no such order: ${target}`);
				if (broken.has(wanted)) throw new Error("fictional broken page");
				if (signIn.has(wanted)) url = "https://www.amazon.com/ap/signin";
				if (signIn.has(wanted) || check.has(wanted)) {
					blocked = true;
					html = "<html><body><form>Sign in</form></body></html>";
					return null;
				}
				html = detail(found);
				return null;
			}
			const year = Number(searchParams.get("timeFilter")?.replace("year-", ""));
			const start = Number(searchParams.get("startIndex") ?? 0);
			assert.ok(
				source.some((o) => o.year === year),
				`unexpected page: ${target}`,
			);
			opened.push(`${year}/${start}`);
			if (brokenYears.has(year)) throw new Error("fictional broken list");
			const all = source
				.filter((o) => o.year === year)
				.sort((a, b) => b.day - a.day || b.id.localeCompare(a.id));
			const sameTen = repeating.has(year);
			const lastPage = Math.floor((all.length - 1) / PAGE) * PAGE;
			let from = sameTen && start < 3 * PAGE ? 0 : start;
			if (lastPageAgain.has(year)) from = Math.min(start, lastPage);
			if (stale.has(year) && start === PAGE) from = 0;
			const rows = all
				.slice(from, from + PAGE)
				.map((o) =>
					start === lastPage + PAGE ? { ...o, ...again.get(o.id) } : o,
				);
			shown = rows.length;
			let count = sameTen ? all.length : (lastPageAgain.get(year) ?? null);
			if (stale.has(year)) {
				count = start === 0 ? (stale.get(year) ?? null) : PAGE;
			}
			const stated =
				count === null ? "" : `<span class="num-orders">${count} orders</span>`;
			html = `<html><body>${stated}<div id="ordersContainer">${rows.map(card).join("")}</div></body></html>`;
			return null;
		},
		locator: (selector: string) => ({
			first: () => ({
				isVisible: async () =>
					blocked && selector === amazon.AMAZON_CHALLENGE_SELECTOR,
				waitFor: async () => null,
			}),
		}),
		url: () => url,
		waitForSelector: async () => {
			if (blocked) throw new Error("fictional timeout");
			return null;
		},
	} as unknown as Page;
	return { details, opened, page };
}

// `keepsEveryPlace`: the collector on the person's computer, which saves the
// place of a left-out stream too (requested-streams-only.ts, isServer false).
// The host models are all server-like, so it is modelled here.
function person(
	host: Host,
	keepsEveryPlace: boolean,
	source: Order[] = madeUpOrders(),
) {
	const positions: Record<string, unknown> = {};
	const broken = new Set<string>();
	const signIn = new Set<string>();
	const check = new Set<string>();
	const brokenYears = new Set<number>();
	const refused = new Set<string>();
	const repeating = new Set<number>();
	const lastPageAgain = new Map<number, number | null>();
	const stale = new Map<number, number>();
	const again = new Map<string, Partial<Order>>();
	const stored = new Map<string, RecordData>();
	/** Stored values that a later record of the same key no longer had. */
	const lost: string[] = [];
	const rows = (stream: string): RecordData[] =>
		[...stored]
			.filter(([key]) => key.startsWith(`${stream} `))
			.map(([, data]) => data);
	let day = 0;
	const sync = async (
		streams: readonly (string | { name: string; time_range: object })[],
		options: {
			detailPages?: number;
			/** Days after the sync before; one, when not said. */
			daysLater?: number;
			pageBudget?: number;
		} = {},
	) => {
		const { details, opened, page } = site(
			source,
			broken,
			signIn,
			check,
			brokenYears,
			refused,
			repeating,
			lastPageAgain,
			stale,
			again,
		);
		day += options.daysLater ?? 1;
		const emittedAt = new Date(Date.parse(RUN_AT) + day * DAY_MS).toISOString();
		// Without `orders` the walk still sends its place and the items' count
		// under that list, and the shared code takes both out. A connector does
		// not know what was left out (see left-out.ts), so those corrections
		// do not fail this file.
		pauseReportFaults(!streams.includes("orders"));
		const run = await runOnce(
			{
				host,
				manifest: MANIFEST,
				streams,
				timeRangeFieldFor: consentTimeFieldResolver("amazon"),
				validateRecord,
				collect: async (ctx) => {
					const emit = async (message: Parameters<typeof ctx.emit>[0]) => {
						if (keepsEveryPlace && message.type === "STATE") {
							positions[message.stream] = message.cursor;
						}
						return ctx.emit(message);
					};
					const names = streams.map((s) =>
						typeof s === "string" ? s : s.name,
					);
					const wantsItems = names.includes("order_items");
					const wantsOrders = names.includes("orders");
					const saved = (ctx.state.orders ?? {}) as amazon.OrdersStateShape;
					const hydratedOrders = new Map(
						Object.entries(saved.hydratedOrders ?? {}),
					);
					const enrichedOrders = new Map(
						Object.entries(saved.enrichedOrders ?? {}),
					);
					const waitingOrders = new Map(
						Object.entries(saved.waitingOrders ?? {}),
					);
					const waitingFailed = amazon.readPriorWaitingFailed(ctx.state);
					const waitingSignIn = amazon.readPriorWaitingSignIn(ctx.state);
					const fingerprints = wantsOrders
						? openFingerprintCursor(saved, {
								excludeFromFingerprint: ["fetched_at"],
							})
						: undefined;
					const deps: amazon.EmitDeps = {
						capture: null,
						emit,
						emitRecord: ctx.emitRecord,
						emittedAt,
						enrichedOrders,
						hydratedOrders,
						isRecordSelected: ctx.isRecordSelected,
						orderItemsCoverage: wantsItems
							? amazon.newOrderItemsCoverage()
							: undefined,
						ordersCoverage: wantsOrders
							? amazon.newOrdersCoverage()
							: undefined,
						ordersFingerprintCursor: fingerprints,
						progress: ctx.progress,
						skipDetail: false,
						collectionMode: ctx.collectionMode,
						replacesLists: ctx.replacesLists,
						waitingOrders,
						waitingFailed,
						waitingSignIn,
						store: DEFAULT_AMAZON_STORE,
						wantsItems,
						wantsOrders,
					};
					const flags: amazon.RunFlags = {
						detailAttempts: 0,
						detailCaptured: false,
						failedDetailCaptured: false,
						listPagesRead: 0,
						maxDetailAttempts: options.detailPages ?? 1000,
						maxListPages: options.pageBudget ?? 100,
						repairAttempted: false,
						sessionRepairRequired: false,
						temporaryDetailFailures: 0,
					};
					const position = amazon.reopenYearsWithLostOrders(
						{
							years: amazon.lookAgainAtUnreadRows(saved.years ?? {}, emittedAt),
							...(saved.resume ? { resume: saved.resume } : {}),
						},
						waitingOrders,
					);
					const sought = amazon.seekOrdersWithoutItems(
						saved,
						position.years,
						deps,
					);
					const years = sought.years;
					const cursorOf = (progress: amazon.YearWalkProgress) =>
						amazon.buildAmazonOrdersStateCursor(
							progress,
							fingerprints,
							hydratedOrders,
							enrichedOrders,
							waitingOrders,
							undefined,
							undefined,
							waitingFailed,
							{ itemsSought: sought.itemsSought, waitingSignIn },
						);
					const listed = [...new Set(source.map((o) => o.year))].sort(
						(x, y) => y - x,
					);
					const walked = await amazon.walkOrderYears(
						page,
						deps,
						flags,
						amazon.planIncrementalYears(listed, years, 2026, deps).planned,
						{ years, ...(position.resume ? { resume: position.resume } : {}) },
						cursorOf,
						NO_WAIT,
					);
					if (
						amazon.shouldEmitTrailingOrdersState(
							walked.ordersStateEmitted,
							hydratedOrders,
						)
					) {
						await emit({
							type: "STATE",
							stream: "orders",
							cursor: cursorOf({
								years,
								...(position.resume ? { resume: position.resume } : {}),
							}),
						});
					}
					if (walked.yearSweepFinished) {
						if (deps.orderItemsCoverage && !walked.itemsMissingSaid) {
							await amazon.emitOrderItemsCoverage(
								deps,
								deps.orderItemsCoverage,
							);
						}
						if (deps.ordersCoverage) {
							await amazon.emitOrdersCoverage(deps, deps.ordersCoverage);
						}
					}
				},
			},
			{ positions, gaps: new Map() },
		);
		pauseReportFaults(false);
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
		}
		return {
			details,
			opened,
			messages: run.messages,
			state: positions.orders as amazon.OrdersStateShape | undefined,
		};
	};
	return {
		again,
		broken,
		brokenYears,
		check,
		lost,
		positions,
		refused,
		lastPageAgain,
		repeating,
		signIn,
		stale,
		sync,
		orderIds: () => new Set(rows("orders").map((r) => String(r.id))),
		itemOrderIds: () =>
			new Set(rows("order_items").map((r) => String(r.order_id))),
		orderRecord: (id: string) => stored.get(`orders ${id}`),
		itemPrices: (id: string) =>
			rows("order_items")
				.filter((r) => r.order_id === id)
				.map((r) => r.unit_price_cents),
	};
}

const ALL = ["profile", "orders", "order_items"];
const OLD = orderId(2023, 1);
const NEWEST = orderId(2026, 2);

const PEOPLE = [
	...HOSTS.map((h) => [h.name, h, false] as const),
	["collector on the computer", HOSTS[0] as Host, true] as const,
];

for (const [name, host, keeps] of PEOPLE) {
	test(`profile alone leaves the old years unread for later: ${name}`, async () => {
		const p = person(host, keeps);
		const first = await p.sync(["profile"]);
		assert.deepEqual(first.opened, [], "no order list is asked for");
		const { opened } = await p.sync(ALL);
		assert.ok(p.orderIds().has(OLD), `2023 order absent; opened ${opened}`);
	});

	test(`items switched on later are read in closed years, once: ${name}`, async () => {
		const p = person(host, keeps);
		// Two syncs, so that a closed year with a stable count is frozen.
		await p.sync(["profile", "orders"]);
		const without = await p.sync(["profile", "orders"]);
		// While items stay off, the old year is left alone as before.
		assert.ok(!without.opened.includes("2023/0"), `opened ${without.opened}`);
		const { opened } = await p.sync(ALL);
		assert.ok(p.itemOrderIds().has(OLD), `no 2023 item; opened ${opened}`);
		assert.equal(p.itemOrderIds().size, 16);
		const next = await p.sync(ALL);
		assert.ok(!next.opened.includes("2023/0"), `opened ${next.opened}`);
		assert.deepEqual(p.lost, []);
	});

	// The syncs before read every order page, as after many syncs.
	test(`items switched on later reach every order read before: ${name}`, async () => {
		const p = person(host, keeps);
		await p.sync(["profile", "orders"]);
		await p.sync(["profile", "orders"]);
		for (let n = 0; n < 4; n += 1) await p.sync(ALL, REAL_LIMIT);
		assert.equal(p.itemOrderIds().size, 16);
		const next = await p.sync(ALL, REAL_LIMIT);
		assert.ok(!next.opened.includes("2023/0"), `opened ${next.opened}`);
		assert.deepEqual(p.lost, []);
	});

	test(`orders only, then items only, then all: every item arrives: ${name}`, async () => {
		const p = person(host, keeps);
		await p.sync(["profile", "orders"]);
		await p.sync(["profile", "orders"]);
		await p.sync(["profile", "order_items"], REAL_LIMIT);
		for (let n = 0; n < 4; n += 1) await p.sync(ALL, REAL_LIMIT);
		assert.equal(p.itemOrderIds().size, 16);
		assert.equal(p.orderIds().size, 16);
		assert.deepEqual(p.lost, []);
	});

	test(`orders switched on later arrive when only their items were read: ${name}`, async () => {
		const p = person(host, keeps);
		await p.sync(["profile", "order_items"]);
		await p.sync(["profile", "order_items"]);
		await p.sync(ALL);
		assert.ok(p.orderIds().has(NEWEST));
		assert.ok(p.orderIds().has(OLD));
		assert.equal(p.orderIds().size, 16);
		assert.deepEqual(p.lost, []);
	});

	test(`orders on, off and on with a broken page in between blanks nothing: ${name}`, async () => {
		const source = madeUpOrders();
		const p = person(host, keeps, source);
		await p.sync(ALL);
		const before = p.orderRecord(NEWEST);
		for (const o of source) if (o.id === NEWEST) o.status = "Delivered";
		await p.sync(["profile", "order_items"]);
		p.broken.add(NEWEST);
		await p.sync(ALL);
		p.broken.clear();
		await p.sync(ALL);
		assert.deepEqual(p.lost, []);
		assert.equal(
			p.orderRecord(NEWEST)?.delivery_status,
			"Delivered",
			`still ${before?.delivery_status}`,
		);
	});

	test(`an order still owed when its page fails keeps its year to be read: ${name}`, async () => {
		const p = person(host, keeps);
		await p.sync(["profile", "order_items"]);
		await p.sync(["profile", "order_items"]);
		p.broken.add(OLD);
		await p.sync(ALL);
		p.broken.clear();
		await p.sync(ALL);
		assert.ok(p.orderIds().has(OLD), "the 2023 order never arrived");
		assert.deepEqual(p.lost, []);
	});
}

test("a long year stopped part way while items were left out is read again for them", async () => {
	const source = [
		order(2026, 1),
		order(2025, 1),
		order(2024, 1),
		...Array.from({ length: 25 }, (_, i) => order(2023, 25 - i)),
	];
	const p = person(HOSTS[0] as Host, false, source);
	const first = await p.sync(["profile", "orders"], { pageBudget: 6 });
	assert.deepEqual(first.state?.resume?.["2023"]?.without, ["order_items"]);
	for (let n = 0; n < 6; n += 1) await p.sync(ALL, { pageBudget: 6 });
	assert.equal(p.itemOrderIds().size, 28);
	assert.equal(p.orderIds().size, 28);
	assert.deepEqual(p.lost, []);
});

test("a year left alone for unreadable rows that also misses a kind is planned again", async () => {
	const source = madeUpOrders();
	source.push(
		{ ...order(2023, 2), undated: true },
		{ ...order(2024, 13), undated: true },
	);
	const p = person(HOSTS[0] as Host, false, source);
	let last = await p.sync(["profile", "orders"]);
	last = await p.sync(["profile", "orders"]);
	last = await p.sync(["profile", "orders"]);
	assert.equal(last.state?.years?.["2023"]?.undated_given_up, 1);
	assert.equal(last.state?.years?.["2024"]?.undated_given_up, 1);

	const again = await p.sync(ALL);
	assert.ok(p.itemOrderIds().has(OLD), `opened ${again.opened}`);
	assert.ok(p.itemOrderIds().has(orderId(2024, 1)));
	// Given up again at once, not after three more syncs.
	for (const year of ["2023", "2024"]) {
		assert.equal(again.state?.years?.[year]?.undated_given_up, 1, year);
		assert.equal(again.state?.years?.[year]?.frozen, true, year);
		assert.equal(again.state?.years?.[year]?.without, undefined, year);
	}
	// One count for both short years, and no count that says all is there.
	const counts = again.messages.filter(
		(m) => m.type === "DETAIL_COVERAGE" && m.stream === "orders",
	);
	assert.equal(counts.length, 1);
	assert.ok(
		counts.every(
			(m) => m.type === "DETAIL_COVERAGE" && m.covered !== m.considered,
		),
	);
	assert.ok(
		!again.messages.some(
			(m) => m.type === "DETAIL_COVERAGE" && m.stream === "order_items",
		),
	);
	const next = await p.sync(ALL);
	assert.ok(!next.opened.some((o) => o.startsWith("2023/")), `${next.opened}`);
});

/** Ten years of orders, newest year first: `counts[0]` orders in 2026. */
const tenYears = (counts: number[]): Order[] =>
	counts.flatMap((count, back) =>
		Array.from({ length: count }, (_, i) => ({
			...order(2026 - back, count - i),
			day: Math.ceil((count - i) / 6),
		})),
	);
const THIRTY_A_YEAR = Array.from({ length: 10 }, () => 30);
const SERVER = HOSTS[0] as Host;
type Person = ReturnType<typeof person>;

const waitingIds = (p: Person): string[] =>
	Object.keys(
		(p.positions.orders as amazon.OrdersStateShape | undefined)
			?.waitingOrders ?? {},
	).sort();

const said = (messages: readonly object[]): string =>
	messages
		.map((m) => ("message" in m ? String(m.message) : ""))
		.filter((m) => m.startsWith("Amazon:"))
		.join(" ");

/** An orders-only history, before items are asked for. */
async function ordersFirst(source: Order[], host = SERVER, keeps = false) {
	const p = person(host, keeps, source);
	for (let n = 0; n < 8 && p.orderIds().size < source.length; n += 1) {
		await p.sync(["profile", "orders"], REAL_LIMIT);
	}
	assert.equal(p.orderIds().size, source.length);
	return p;
}

/**
 * Syncs with items until `wanted` orders have them, at most `most`. Every sync
 * that is short of that says so, claims no more than it has, and opens at most
 * six order pages. Returns the syncs taken.
 */
async function untilItems(
	p: Person,
	wanted: number,
	most: number,
): Promise<number> {
	let syncs = 0;
	while (syncs < most && p.itemOrderIds().size < wanted) {
		const { details, messages } = await p.sync(ALL, REAL_LIMIT);
		syncs += 1;
		assert.ok(details.length <= 6, `${details.length} order pages`);
		const has = p.itemOrderIds().size;
		if (has === wanted) break;
		assert.match(
			said(messages),
			/still lacks? items|does not load/,
			`${syncs}`,
		);
		for (const m of messages) {
			if (m.type === "DETAIL_COVERAGE" && m.stream === "order_items") {
				assert.ok(
					(m.covered ?? 0) <= has && (m.covered ?? 0) < (m.considered ?? 0),
					`sync ${syncs}: claims ${m.covered} of ${m.considered}, has ${has}`,
				);
			}
		}
	}
	assert.equal(p.itemOrderIds().size, wanted, `after ${syncs} syncs`);
	return syncs;
}

/** `value` with the keys of every object in the other order. */
const reordered = (value: unknown): unknown => {
	if (Array.isArray(value)) return value.map(reordered);
	if (!value || typeof value !== "object") return value;
	return Object.fromEntries(
		Object.entries(value)
			.reverse()
			.map(([key, inner]) => [key, reordered(inner)]),
	);
};

test("the order of work does not change when a host reorders the saved place", async () => {
	const run = async (reorder: boolean): Promise<string[][]> => {
		const source = tenYears([30, 30, 30]);
		const p = await ordersFirst(source);
		p.broken.add(orderId(2026, 20));
		p.broken.add(orderId(2024, 25));
		const opened: string[][] = [];
		for (let n = 0; n < 25; n += 1) {
			if (reorder) p.positions.orders = reordered(p.positions.orders);
			opened.push((await p.sync(ALL, REAL_LIMIT)).details);
		}
		return opened;
	};
	const asSaved = await run(false);
	assert.deepEqual(await run(true), asSaved);
	assert.ok(asSaved.flat().length > 90, `${asSaved.flat().length}`);
});

for (const [name, keeps] of [
	["server", false],
	["collector on the computer", true],
] as const) {
	test(`syncs without orders keep the waiting list, and it is read later: ${name}`, async () => {
		const source = tenYears([30, 30, 30]);
		const p = await ordersFirst(source, SERVER, keeps);
		for (let n = 0; n < 3; n += 1) await p.sync(ALL, REAL_LIMIT);
		const before = waitingIds(p);
		assert.ok(before.length > 40, `${before.length}`);
		for (let n = 0; n < 4; n += 1) {
			const { details } = await p.sync(["profile", "order_items"], REAL_LIMIT);
			assert.ok(details.length <= 6, `${details.length}`);
		}
		const missing = before.filter((id) => !p.itemOrderIds().has(id));
		const kept = new Set(waitingIds(p));
		assert.deepEqual(
			missing.filter((id) => !kept.has(id)),
			[],
			"waiting orders dropped from the list",
		);
		await untilItems(p, 90, 30);
		assert.deepEqual(p.lost, []);
	});
}

test("ten years, two of them long: items asked for later all arrive, then the history is left alone", async () => {
	const source = tenYears([150, 150, 10, 10, 10, 10, 10, 10, 10, 10]);
	const p = await ordersFirst(source);
	await untilItems(p, 380, 90);
	assert.deepEqual(waitingIds(p), []);
	await p.sync(ALL, REAL_LIMIT);
	const later = await p.sync(ALL, REAL_LIMIT);
	assert.ok(
		later.opened.every((o) => /^202[56]\//.test(o)),
		`${later.opened}`,
	);
	assert.deepEqual(later.details, []);
	assert.equal(said(later.messages), "");
	assert.deepEqual(p.lost, []);
});

for (const [name, bad] of [
	[
		"one in each of three years",
		[orderId(2024, 30), orderId(2023, 30), orderId(2022, 30)],
	],
	[
		"two this year and one last year",
		[orderId(2026, 30), orderId(2026, 29), orderId(2025, 30)],
	],
	[
		"three in one year",
		[orderId(2023, 30), orderId(2023, 29), orderId(2023, 28)],
	],
] as const) {
	test(`order pages that never load hold back only their own orders: ${name}`, async () => {
		const p = await ordersFirst(tenYears(THIRTY_A_YEAR));
		for (const id of bad) p.broken.add(id);
		await untilItems(p, 297, 70);
		assert.deepEqual(waitingIds(p), [...bad].sort());
		await p.sync(ALL, { ...REAL_LIMIT, daysLater: 20 });
		await p.sync(ALL, { ...REAL_LIMIT, daysLater: 20 });
		const { details, messages } = await p.sync(ALL, REAL_LIMIT);
		assert.deepEqual([...details].sort(), [...bad].sort(), "still tried");
		assert.match(said(messages), /3 orders have a page that Amazon does not/);
		assert.doesNotMatch(said(messages), /still lack/);
		p.broken.clear();
		await untilItems(p, 300, 3);
		assert.deepEqual(waitingIds(p), []);
		assert.deepEqual(p.lost, []);
	});
}

for (const kind of ["signIn", "check"] as const) {
	test(`a ${kind} page in place of a waiting order stops that sync, not the list`, async () => {
		const p = await ordersFirst(tenYears([30, 30, 30]));
		await p.sync(ALL, REAL_LIMIT);
		const next = waitingIds(p).filter((id) => id.startsWith("126-0002026"));
		const blocked = next.at(-3) as string;
		p[kind].add(blocked);
		const hit = await p.sync(ALL, REAL_LIMIT);
		assert.equal(hit.details.at(-1), blocked, `${hit.details}`);
		assert.equal(hit.details.length, 3, "nothing is asked after it");
		assert.equal(hit.state?.waitingFailed, undefined);
		assert.ok(waitingIds(p).includes(blocked));
		for (let n = 0; n < 5; n += 1) {
			const before = p.itemOrderIds().size;
			const { details } = await p.sync(ALL, REAL_LIMIT);
			assert.ok(!details.includes(blocked), "it waits behind the others");
			assert.equal(p.itemOrderIds().size, before + 6, `sync ${n}`);
		}
		await untilItems(p, 89, 30);
		for (let n = 0; n < 5; n += 1) {
			const { details, messages, state } = await p.sync(ALL, {
				...REAL_LIMIT,
				daysLater: 20,
			});
			assert.deepEqual(details, [blocked], "still asked");
			assert.equal(state?.waitingFailed, undefined, "no failed try");
			assert.match(said(messages), /1 order still lacks items; Amazon asked/);
			assert.doesNotMatch(said(messages), /does not load|read them/);
		}
		p[kind].clear();
		await untilItems(p, 90, 1);
		assert.equal(
			(p.positions.orders as amazon.OrdersStateShape).waitingSignIn,
			undefined,
		);
		assert.deepEqual(p.lost, []);
	});
}

test("the newest order always showing a sign-in does not take the list's page again", async () => {
	const p = await ordersFirst(tenYears([30, 30, 30]));
	await p.sync(ALL, REAL_LIMIT);
	const [newest] = waitingIds(p).reverse() as [string];
	p.signIn.add(newest);
	await p.sync(ALL, REAL_LIMIT);
	const { details } = await p.sync(ALL, REAL_LIMIT);
	assert.ok(!details.includes(newest), `${details}`);
	assert.equal(details.length, 6);
});

// 0.2.45 saves only these, and writes the two recent years anew.
test("a step back to 0.2.45 and forward again loses no waiting order", async () => {
	const p = await ordersFirst(tenYears(THIRTY_A_YEAR));
	for (let n = 0; n < 4; n += 1) await p.sync(ALL, REAL_LIMIT);
	const saved = p.positions.orders as amazon.OrdersStateShape;
	assert.ok((saved.years?.["2019"]?.listed_owed ?? 0) > 20);
	const years = { ...saved.years };
	for (const year of ["2026", "2025"]) {
		const { listed_owed: _dropped, ...rest } = years[year] as amazon.YearState;
		years[year] = rest;
	}
	p.positions.orders = {
		item_price_epoch: saved.item_price_epoch,
		years,
		fingerprints: saved.fingerprints,
		hydratedOrders: saved.hydratedOrders,
	};
	await untilItems(p, 300, 70);
	await p.sync(ALL, REAL_LIMIT);
	const later = await p.sync(ALL, REAL_LIMIT);
	assert.ok(
		later.opened.every((o) => /^202[56]\//.test(o)),
		`${later.opened}`,
	);
	assert.deepEqual(p.lost, []);
});

test("a recovery-only run keeps the marks of what still waits, and only those", () => {
	const card = (year: number): ListPageOrder => ({
		deliveryStatus: null,
		items: [],
		orderDateRaw: `March 1, ${year}`,
		orderId: orderId(year, 1),
		orderTotal: null,
	});
	const mark = { first: RUN_AT, last: RUN_AT, tries: 1 };
	const cursor = amazon.buildRecoveryOrdersStateCursor(
		{
			waitingFailed: {
				[orderId(2023, 1)]: mark,
				[orderId(2024, 1)]: mark,
			},
			years: {
				"2023": {
					frozen: true,
					last_scraped: RUN_AT,
					order_count: 1,
					listed_owed: 1,
				},
				"2024": {
					frozen: true,
					last_scraped: RUN_AT,
					order_count: 1,
					listed_owed: 1,
				},
			},
		},
		{ waitingOrders: new Map([[orderId(2024, 1), card(2024)]]) },
	);
	assert.deepEqual(Object.keys(cursor.waitingFailed ?? {}), [orderId(2024, 1)]);
	assert.equal(cursor.years?.["2023"]?.listed_owed, undefined);
	assert.equal(cursor.years?.["2024"]?.listed_owed, 1);
});

test("items on from the start with nothing waiting: no page more than before", async () => {
	const p = person(
		SERVER,
		false,
		tenYears(Array.from({ length: 10 }, () => 7)),
	);
	for (let n = 0; n < 75; n += 1) await p.sync(ALL, REAL_LIMIT);
	assert.equal(p.itemOrderIds().size, 70);
	for (let n = 0; n < 3; n += 1) {
		const { details, opened, messages } = await p.sync(ALL, REAL_LIMIT);
		assert.deepEqual(details, []);
		assert.deepEqual(opened, ["2026/0", "2026/10", "2025/0", "2025/10"]);
		assert.equal(said(messages), "");
	}
	assert.deepEqual(p.lost, []);
});

// Main keeps the card of each order whose page it has not read, and reads it
// only in the server's recovery runs.
test("items on from the start with an old waiting list: it is read, six pages a sync", async () => {
	const source = tenYears(Array.from({ length: 10 }, () => 7));
	const p = person(SERVER, false, source);
	p.positions.orders = {
		item_price_epoch: amazon.ITEM_PRICE_EPOCH,
		years: Object.fromEntries(
			Array.from({ length: 10 }, (_, back) => [
				String(2026 - back),
				{ frozen: back > 1, last_scraped: RUN_AT, order_count: 7 },
			]),
		),
		waitingOrders: Object.fromEntries(
			source.map((o) => [
				o.id,
				{
					deliveryStatus: o.status,
					items: [],
					orderDateRaw: `March ${o.day}, ${o.year}`,
					orderId: o.id,
					orderTotal: money(o.cents),
				},
			]),
		),
	};
	const pages: number[] = [];
	for (let n = 0; n < 14; n += 1) {
		pages.push((await p.sync(ALL, REAL_LIMIT)).details.length);
	}
	assert.deepEqual(pages, [...Array(11).fill(6), 4, 0, 0]);
	assert.equal(p.itemOrderIds().size, 70);
	assert.deepEqual(waitingIds(p), []);
	assert.deepEqual(p.lost, []);
});

test("after a list page that does not load, no order page is asked for from the queue", async () => {
	const p = person(SERVER, false, tenYears([30, 30, 30]));
	p.brokenYears.add(2024);
	const stopped = await p.sync(ALL, REAL_LIMIT);
	assert.equal(stopped.details.length, 1);
	p.brokenYears.clear();
	const { details } = await p.sync(ALL, REAL_LIMIT);
	assert.equal(details.length, 6);
});

for (const host of HOSTS) {
	test(`items asked for later all arrive, one page never loading: ${host.name}`, async () => {
		const p = await ordersFirst(tenYears([30, 30, 30]), host);
		p.broken.add(orderId(2025, 30));
		await untilItems(p, 89, 30);
		assert.deepEqual(p.lost, []);
	});
}

test("a recovery run settles the gap of an order read since, without opening its page", async () => {
	const [read, waits] = [orderId(2024, 1), orderId(2024, 2)];
	const sent: Array<{ gap_id?: string; type: string }> = [];
	const card: ListPageOrder = {
		deliveryStatus: null,
		items: [],
		orderDateRaw: "March 2, 2024",
		orderId: waits,
		orderTotal: null,
	};
	const hydratedOrders = new Map(
		[read, waits].map((id) => [id, amazon.encodeHydrationEvidence("seen")]),
	);
	const opened: string[] = [];
	await amazon.recoverPendingOrderItemDetailGaps(
		{
			goto: async (url: string) => {
				opened.push(url);
				throw new Error("fictional broken page");
			},
		} as unknown as Page,
		{
			capture: null,
			detailGaps: [read, waits].map((id) => ({
				detail_locator: {
					kind: "amazon.order_detail",
					order_date: "2024-03-02",
					order_id: id,
				},
				gap_id: `gap ${id}`,
				status: "pending",
				stream: "order_items",
			})) as unknown as Parameters<
				typeof amazon.recoverPendingOrderItemDetailGaps
			>[1]["detailGaps"],
			emit: async (message) => {
				sent.push(message as { gap_id?: string; type: string });
			},
			emitRecord: async () => assert.fail("no record is made"),
			orderDeps: {
				hydratedOrders,
				waitingOrders: new Map([[waits, card]]),
			} as unknown as amazon.EmitDeps,
		},
		{
			detailAttempts: 0,
			detailCaptured: false,
			failedDetailCaptured: false,
			repairAttempted: false,
			sessionRepairRequired: false,
			temporaryDetailFailures: 0,
		},
	);
	assert.deepEqual(
		sent.filter((m) => m.type === "DETAIL_GAP_RECOVERED").map((m) => m.gap_id),
		[`gap ${read}`],
	);
	assert.equal(opened.length, 1);
	assert.ok(opened[0]?.includes(waits), String(opened[0]));
});

// So "items for this year only" is a sync with items left out, covered above:
// the runtime does not collect a list whose time range it cannot apply.
// ─── Places saved by the published version ─────────────────────────────

const PUBLISHED = JSON.parse(
	readFileSync(
		new URL("./__fixtures__/published-places.json", import.meta.url),
		"utf8",
	),
) as Record<
	"orders_only_then_items" | "items_then_orders_only" | "never_switched",
	amazon.OrdersStateShape
>;

/** The made-up orders those places were saved from. */
function publishedOrders(): Order[] {
	const year = (of: number, count: number): Order[] =>
		Array.from({ length: count }, (_, i) => ({
			...order(of, count - i),
			status: "Delivered",
		}));
	return [
		...year(2026, 12),
		...year(2025, 4),
		...year(2023, 14),
		...year(2022, 8),
	];
}

/** The orders with no items among `place`'s evidence: what a sync must still read. */
const unread = (place: amazon.OrdersStateShape): string[] =>
	publishedOrders()
		.map((o) => o.id)
		.filter((id) => !place.hydratedOrders?.[id])
		.sort();

/** Syncs until nothing more is asked of older years, keeping what was opened. */
async function fromPublished(place: amazon.OrdersStateShape) {
	const p = person(SERVER, false, publishedOrders());
	p.positions.orders = structuredClone(place);
	const details: string[] = [];
	const opened: string[] = [];
	for (let n = 0; n < 12; n += 1) {
		const sync = await p.sync(ALL, REAL_LIMIT);
		details.push(...sync.details);
		opened.push(...sync.opened);
		if (n === 0) {
			// A list card alone sends nothing again that is stored.
			const sent = [...p.orderIds()].filter((id) => !p.itemOrderIds().has(id));
			assert.deepEqual(sent, [], "orders sent again without new content");
		}
	}
	const last = await p.sync(ALL, REAL_LIMIT);
	return { p, details, opened, last };
}

const older = (pages: readonly string[]): string[] =>
	pages.filter((page) => !/^202[56]\//.test(page));

test("published: items switched on again reach the older years, listed once", async () => {
	const place = PUBLISHED.orders_only_then_items;
	assert.equal(Object.keys(place.hydratedOrders ?? {}).length, 16);
	assert.equal(place.waitingOrders, undefined, "nothing in line for them");
	const { p, details, opened, last } = await fromPublished(place);
	assert.deepEqual([...p.itemOrderIds()].sort(), unread(place));
	assert.deepEqual([...details].sort(), unread(place), "each page once");
	assert.deepEqual(older(opened), [
		"2023/0",
		"2023/10",
		"2023/20",
		"2022/0",
		"2022/10",
	]);
	assert.deepEqual(older(last.opened), []);
	assert.deepEqual(last.details, []);
	assert.equal(said(last.messages), "");
	assert.equal(last.state?.itemsSought, true);
	assert.deepEqual(
		Object.values(last.state?.years ?? {}).filter((y) => y?.seek_items),
		[],
	);
	assert.deepEqual(p.lost, []);
});

test("published: a year is not listed when every order looked for is found", async () => {
	const place = structuredClone(PUBLISHED.orders_only_then_items);
	// The same place, had the published version read the items of 2022.
	for (let n = 1; n <= 8; n += 1) {
		(place.hydratedOrders as Record<string, string>)[orderId(2022, n)] = "p1:0";
	}
	const { p, opened, last } = await fromPublished(place);
	assert.deepEqual(older(opened), ["2023/0", "2023/10", "2023/20"]);
	assert.equal(p.itemOrderIds().size, 14);
	assert.deepEqual(
		Object.values(last.state?.years ?? {}).filter((y) => y?.seek_items),
		[],
	);
});

test("published: orders that left the line while items were off get them, without older pages", async () => {
	const place = PUBLISHED.items_then_orders_only;
	const inLine = Object.keys(place.waitingOrders ?? {});
	assert.ok(
		unread(place).some((id) => !inLine.includes(id)),
		"some are in no line",
	);
	const { p, opened } = await fromPublished(place);
	assert.deepEqual([...p.itemOrderIds()].sort(), unread(place));
	assert.deepEqual(older(opened), [], "they are of the recent years");
	assert.deepEqual(p.lost, []);
});

test("published: never switched anything off, only the line is read", async () => {
	const place = PUBLISHED.never_switched;
	assert.deepEqual(
		Object.keys(place.waitingOrders ?? {}).sort(),
		unread(place),
		"the published version left them in line",
	);
	const { p, details, opened } = await fromPublished(place);
	assert.deepEqual([...p.itemOrderIds()].sort(), unread(place));
	assert.deepEqual([...details].sort(), unread(place));
	assert.deepEqual(older(opened), []);
	assert.deepEqual(p.lost, []);
});

test("published: an order Amazon no longer lists is looked for once and stays said", async () => {
	const place = structuredClone(PUBLISHED.orders_only_then_items);
	(place.fingerprints as Record<string, string>)["126-0009999-0000001"] = "0";
	const { p, last } = await fromPublished(place);
	assert.deepEqual(older(last.opened), []);
	for (const streams of [ALL, ["profile", "order_items"]]) {
		const { opened, messages } = await p.sync(streams, REAL_LIMIT);
		assert.deepEqual(older(opened), [], "not looked for again");
		assert.equal(
			said(messages),
			"Amazon: 1 order saved earlier has no items.",
			`${streams}`,
		);
		const counts = messages.flatMap((m) =>
			m.type === "DETAIL_COVERAGE" && m.stream === "order_items"
				? [(m.considered ?? 0) - (m.covered ?? 0)]
				: [],
		);
		// Without `orders` the shared code takes the count out: no claim at all.
		assert.deepEqual(
			counts,
			streams === ALL ? [1] : [],
			"the count does not say all is there",
		);
	}
});

test("published: looking goes on in later syncs when one sync's pages run out", async () => {
	const p = person(SERVER, false, publishedOrders());
	p.positions.orders = structuredClone(PUBLISHED.orders_only_then_items);
	const opened: string[] = [];
	for (let n = 0; n < 12; n += 1) {
		opened.push(
			...(await p.sync(ALL, { ...REAL_LIMIT, pageBudget: 5 })).opened,
		);
	}
	assert.deepEqual(older(opened).sort(), [
		"2022/0",
		"2022/10",
		"2023/0",
		"2023/10",
		"2023/20",
	]);
	assert.equal(p.itemOrderIds().size, 22);
});

// ─── What the person is told ─────────────────────────────────────────

test("while years are not read to their end the count is 'or more', and true", async () => {
	const p = person(SERVER, false, tenYears(THIRTY_A_YEAR));
	const counts: string[] = [];
	for (let n = 0; n < 8; n += 1) {
		const { messages } = await p.sync(ALL, REAL_LIMIT);
		const atLeast = /(\d+) orders or more still lack items/.exec(
			said(messages),
		);
		const upTo = /up to (\d+) orders? still lacks? items/.exec(said(messages));
		const missing = 300 - p.itemOrderIds().size;
		if (atLeast) {
			assert.ok(Number(atLeast[1]) <= missing, `${atLeast[1]} of ${missing}`);
			counts.push("or more");
		} else {
			assert.ok(upTo, said(messages));
			assert.ok(Number(upTo[1]) >= missing, `${upTo[1]} of ${missing}`);
			counts.push("up to");
		}
	}
	assert.equal(counts[0], "or more", `${counts}`);
	assert.equal(counts.at(-1), "up to", `${counts}`);
});

test("with orders left out nothing is promised for later syncs", async () => {
	const p = await ordersFirst(tenYears([30, 30, 30]));
	await p.sync(ALL, REAL_LIMIT);
	const { messages } = await p.sync(["profile", "order_items"], REAL_LIMIT);
	assert.match(said(messages), /they are read while orders are also on\./);
	assert.doesNotMatch(said(messages), /later syncs read them/);
});

test("when a list page does not load, nothing is promised for later syncs", async () => {
	const p = await ordersFirst(tenYears([30, 30, 30]));
	await p.sync(ALL, REAL_LIMIT);
	p.brokenYears.add(2025);
	const { messages } = await p.sync(ALL, REAL_LIMIT);
	assert.match(said(messages), /still lacks? items\./);
	assert.doesNotMatch(said(messages), /later syncs read them/);
});

test("a page that loads and whose items are refused is not said to not load", async () => {
	const p = await ordersFirst(tenYears([30, 30, 30]));
	const bad = orderId(2024, 5);
	p.refused.add(bad);
	await untilItems(p, 89, 30);
	await p.sync(ALL, { ...REAL_LIMIT, daysLater: 20 });
	await p.sync(ALL, { ...REAL_LIMIT, daysLater: 20 });
	const { details, messages } = await p.sync(ALL, REAL_LIMIT);
	assert.deepEqual(details, [bad]);
	assert.match(said(messages), /1 order has items that could not be saved/);
	assert.doesNotMatch(said(messages), /does not load|still lack/);
});

test("with orders left out a page that keeps failing is not promised for later", async () => {
	const p = await ordersFirst(tenYears([30, 30, 30]));
	p.broken.add(orderId(2024, 5));
	p.refused.add(orderId(2024, 6));
	await untilItems(p, 88, 30);
	await p.sync(ALL, { ...REAL_LIMIT, daysLater: 20 });
	await p.sync(ALL, { ...REAL_LIMIT, daysLater: 20 });
	const { messages } = await p.sync(["profile", "order_items"], REAL_LIMIT);
	assert.match(
		said(messages),
		/does not load; they are tried while orders are also on\./,
	);
	assert.match(
		said(messages),
		/could not be saved; they are tried while orders are also on\./,
	);
	assert.doesNotMatch(said(messages), /later syncs/);
});

// Amazon showing one page again must not stand for the pages behind it.
test("a year whose pages repeat is counted by its orders and read again", async () => {
	const p = person(SERVER, false, tenYears([1, 1, 23]));
	p.repeating.add(2024);
	for (let n = 0; n < 3; n += 1) {
		const { messages, state } = await p.sync(ALL, REAL_LIMIT);
		const year = state?.years?.["2024"];
		assert.deepEqual(
			[year?.order_count, year?.frozen, year?.short_pages],
			[10, false, 13],
			`sync ${n}`,
		);
		assert.match(
			messages.map((m) => ("message" in m ? m.message : "")).join(" "),
			/same orders on more than one page of 2024/,
		);
		const orders = messages.flatMap((m) =>
			m.type === "DETAIL_COVERAGE" && m.stream === "orders"
				? [(m.covered ?? 0) < (m.considered ?? 0)]
				: [],
		);
		assert.deepEqual(orders, [true], "no full count");
	}
	p.repeating.clear();
	const { state } = await p.sync(ALL, REAL_LIMIT);
	assert.equal(state?.years?.["2024"]?.order_count, 23);
	assert.equal(state?.years?.["2024"]?.short_pages, undefined);
	assert.equal(p.orderIds().size, 25);
});

// Past a year's end Amazon can show its last page again. Only its own count
// tells that nothing is hidden behind that page.
test("a last page shown again ends the year when all stated orders were read", async () => {
	const p = person(SERVER, false, tenYears([1, 1, 23]));
	p.lastPageAgain.set(2024, 23);
	const { messages, opened, state } = await p.sync(ALL, REAL_LIMIT);
	const year = state?.years?.["2024"];
	assert.deepEqual([year?.order_count, year?.short_pages], [23, undefined]);
	assert.notEqual(year?.last_scraped, "", "the year is finished");
	assert.deepEqual(
		opened.filter((place) => place.startsWith("2024/")),
		["2024/0", "2024/10", "2024/20", "2024/30"],
	);
	assert.doesNotMatch(said(messages), /same orders on more than one page/);
	assert.equal(p.orderIds().size, 25);
});

for (const [name, stated] of [
	["Amazon states no number", null],
	["Amazon states another number", 24],
] as const) {
	test(`a last page shown again leaves the year unfinished when ${name}`, async () => {
		const p = person(SERVER, false, tenYears([1, 1, 23]));
		p.lastPageAgain.set(2024, stated);
		let state: Awaited<ReturnType<typeof p.sync>>["state"];
		// Without an end the walk may stop at its page limit first.
		for (let n = 0; n < 6; n += 1) {
			({ state } = await p.sync(ALL, REAL_LIMIT));
			const year = state?.years?.["2024"];
			assert.ok(!year?.frozen && !year?.last_scraped, `sync ${n}`);
		}
		assert.equal(p.orderIds().size, 25, "what was shown is kept");
	});
}

// The same order can look different on the page shown again.
test("an order shown again with a readable date is stored", async () => {
	const source = tenYears([1, 1, 3]);
	const id = orderId(2024, 2);
	const p = person(
		SERVER,
		false,
		source.map((o) => (o.id === id ? { ...o, undated: true } : o)),
	);
	p.lastPageAgain.set(2024, 3);
	p.again.set(id, { undated: false });
	await p.sync(ALL, REAL_LIMIT);
	assert.ok(p.orderIds().has(id));
	assert.equal(p.orderIds().size, 5);
});

test("an order shown again with a new status is stored with it", async () => {
	const id = orderId(2024, 2);
	const p = person(SERVER, false, tenYears([1, 1, 3]));
	p.lastPageAgain.set(2024, 3);
	p.again.set(id, { status: "Delivered" });
	const { details, state } = await p.sync(ALL, REAL_LIMIT);
	const found = p.orderRecord(id);
	assert.equal(found?.delivery_status, "Delivered");
	assert.equal(state?.years?.["2024"]?.order_count, 3, "still counted once");
	assert.equal(
		details.filter((d) => d === orderId(2024, 1)).length,
		1,
		"an unchanged order is opened once",
	);
});

test("an order shown a third time is stored as it was shown last", async () => {
	const id = orderId(2024, 2);
	const p = person(SERVER, false, tenYears([1, 1, 3]));
	p.lastPageAgain.set(2024, null);
	p.again.set(id, { status: "Delayed" });
	await p.sync(ALL, REAL_LIMIT);
	assert.equal(p.orderRecord(id)?.delivery_status, "Shipped");
});

test("a page shown again with a smaller number of orders does not end the year", async () => {
	const p = person(SERVER, false, tenYears([1, 1, 20]));
	p.stale.set(2024, 20);
	const { state } = await p.sync(ALL, REAL_LIMIT);
	const year = state?.years?.["2024"];
	assert.ok(!year?.frozen && !year?.last_scraped, "the year is not finished");
	p.stale.clear();
	await p.sync(ALL, REAL_LIMIT);
	assert.equal(p.orderIds().size, 22);
});

test("a year continued from an earlier sync is not ended by a page shown again", async () => {
	const p = person(SERVER, false, tenYears([1, 1, 20]));
	// Two pages for each of the newer years, then the first page of 2024.
	const first = await p.sync(ALL, { pageBudget: 5 });
	assert.equal(first.state?.resume?.["2024"]?.start_index, PAGE);
	p.stale.set(2024, PAGE);
	const { state } = await p.sync(ALL, REAL_LIMIT);
	const year = state?.years?.["2024"];
	assert.ok(!year?.frozen && !year?.last_scraped, "the year is not finished");
	p.stale.clear();
	for (let n = 0; n < 2; n += 1) await p.sync(ALL, REAL_LIMIT);
	assert.equal(p.orderIds().size, 22);
});

/** The orders a sync counted and had, or null when it gave no full count. */
const ordersCount = (messages: readonly { type: string }[]) => {
	const found = messages.find(
		(m) =>
			m.type === "DETAIL_COVERAGE" && "stream" in m && m.stream === "orders",
	) as { considered?: number; covered?: number } | undefined;
	return found ? [found.considered ?? 0, found.covered ?? 0] : null;
};

test("an order whose record is still owed keeps the count of orders open until it arrives", async () => {
	const orders = ["profile", "orders"];
	const p = person(SERVER, true);
	for (let n = 0; n < 2; n += 1) await p.sync(["profile", "order_items"]);
	p.broken.add(OLD);
	for (let n = 0; n < 4; n += 1) {
		const { messages } = await p.sync(orders, REAL_LIMIT);
		assert.ok(!p.orderIds().has(OLD));
		const [considered, covered] = ordersCount(messages) ?? [1, 0];
		assert.ok(
			(covered ?? 0) < (considered ?? 0),
			`sync ${n}: ${covered} of ${considered}, and ${OLD} is missing`,
		);
	}
	assert.equal(p.orderIds().size, 15, "the other orders are not held back");
	p.broken.clear();
	for (let n = 0; n < 3; n += 1) await p.sync(orders, REAL_LIMIT);
	assert.ok(p.orderIds().has(OLD));
	const [considered, covered] =
		ordersCount((await p.sync(orders, REAL_LIMIT)).messages) ?? [];
	assert.equal(covered, considered);
});

test("an order that waits for its items stays in line while items are left out", async () => {
	const p = person(SERVER, false, tenYears([3, 3, 3]));
	// Each order's own page is read, for its record alone.
	await p.sync(["profile", "orders"]);
	const waits = orderId(2026, 2);
	p.broken.add(waits);
	for (let n = 0; n < 4; n += 1) await p.sync(ALL, REAL_LIMIT);
	assert.deepEqual(waitingIds(p), [waits]);
	// Every sync lists this year, also one without items.
	await p.sync(["profile", "orders"], REAL_LIMIT);
	assert.deepEqual(waitingIds(p), [waits]);
	p.broken.clear();
	await p.sync(ALL, REAL_LIMIT);
	assert.ok(p.itemOrderIds().has(waits));
	assert.deepEqual(waitingIds(p), []);
});

test("another store's order in the line is neither opened nor counted", async () => {
	const p = person(SERVER, false, publishedOrders());
	const place = structuredClone(PUBLISHED.never_switched);
	const elsewhere = "702-0000000-0000001";
	(place.waitingOrders as Record<string, ListPageOrder>)[elsewhere] = {
		deliveryStatus: null,
		items: [],
		orderDateRaw: "March 9, 2022",
		orderId: elsewhere,
		orderTotal: null,
		store: "amazon.ca",
	};
	p.positions.orders = place;
	for (let n = 0; n < 8; n += 1) {
		const { details } = await p.sync(ALL, REAL_LIMIT);
		assert.ok(!details.includes(elsewhere));
	}
	const { messages, state } = await p.sync(ALL, REAL_LIMIT);
	assert.equal(said(messages), "");
	assert.ok(state?.waitingOrders?.[elsewhere], "it is kept");
});

// An order whose items were read without `orders` owes that record. The older
// year is listed again without items, with pages for only some of them.
test("orders records owed for older items all arrive when items are then left out", async () => {
	const p = person(SERVER, true, tenYears([1, 1, 12]));
	const items = ["profile", "order_items"];
	const orders = ["profile", "orders"];
	await p.sync(items);
	assert.equal(p.itemOrderIds().size, 14);
	for (let n = 0; n < 6; n += 1) await p.sync(orders, REAL_LIMIT);
	assert.equal(p.orderIds().size, 14);
});

// Amazon changed an order that was read before, and its page failed once.
test("a changed order that failed once is read again while items are left out", async () => {
	const source = madeUpOrders();
	const changed = source[0] as Order;
	const p = person(SERVER, false, source);
	await p.sync(ALL, REAL_LIMIT);
	changed.cents = 7700;
	p.broken.add(changed.id);
	await p.sync(ALL, REAL_LIMIT);
	p.broken.clear();
	await p.sync(["profile", "orders"], REAL_LIMIT);
	assert.equal(p.orderRecord(changed.id)?.order_total_cents, 7700);
	assert.deepEqual(p.itemPrices(changed.id), [1002], "items were left out");
	await p.sync(ALL, REAL_LIMIT);
	assert.deepEqual(p.itemPrices(changed.id), [7700]);
});

test("a changed old order keeps its place for its items when only its record is sent", async () => {
	const source = madeUpOrders();
	const changed = source.find((o) => o.id === OLD) as Order;
	const p = person(SERVER, true, source);
	await p.sync(["profile", "order_items"]);
	assert.deepEqual(p.itemPrices(OLD), [1001]);
	changed.cents = 7700;
	p.broken.add(OLD);
	for (let n = 0; n < 3; n += 1) await p.sync(ALL, REAL_LIMIT);
	p.broken.clear();
	for (let n = 0; n < 2; n += 1)
		await p.sync(["profile", "orders"], REAL_LIMIT);
	assert.equal(p.orderRecord(OLD)?.order_total_cents, 7700);
	assert.deepEqual(p.itemPrices(OLD), [1001], "items were left out");
	for (let n = 0; n < 2; n += 1) await p.sync(ALL, REAL_LIMIT);
	assert.deepEqual(p.itemPrices(OLD), [7700]);
});

test("a changed old order keeps its place when an item could not be saved", async () => {
	const source = madeUpOrders();
	const changed = source.find((o) => o.id === OLD) as Order;
	const p = person(SERVER, true, source);
	await p.sync(["profile", "order_items"]);
	changed.cents = 7700;
	p.broken.add(OLD);
	await p.sync(ALL, REAL_LIMIT);
	p.broken.clear();
	p.refused.add(OLD);
	for (let n = 0; n < 2; n += 1) await p.sync(ALL, REAL_LIMIT);
	assert.equal(p.orderRecord(OLD)?.order_total_cents, 7700);
	assert.deepEqual(p.itemPrices(OLD), [1001], "the item is refused");
	p.refused.clear();
	for (let n = 0; n < 2; n += 1) await p.sync(ALL, REAL_LIMIT);
	assert.deepEqual(p.itemPrices(OLD), [7700]);
});

test("neither list takes a time range", () => {
	const fieldOf = consentTimeFieldResolver("amazon");
	for (const stream of ["orders", "order_items"]) {
		const since = "2026-01-01T00:00:00Z";
		assert.ok(
			timeRangeUnsupportedReason(stream, { since }, fieldOf(stream)),
			stream,
		);
	}
});
