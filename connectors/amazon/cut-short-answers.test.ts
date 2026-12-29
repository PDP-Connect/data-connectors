// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type { Page } from "playwright";
import {
	type EmitDeps,
	lookAgainAtUnreadRows,
	type OrdersStateShape,
	planIncrementalYears,
	processListOrder,
	type RunFlags,
	walkOrderYears,
} from "./index.ts";
import type { ListPageOrder } from "./types.ts";

const RUN_AT = "2026-06-01T12:00:00.000Z";
const NO_WAIT = async () => undefined;
const id = (n: number) => `126-0000000-${n.toString().padStart(7, "0")}`;

function flags(): RunFlags {
	return {
		detailAttempts: 0,
		detailCaptured: false,
		failedDetailCaptured: false,
		repairAttempted: false,
		sessionRepairRequired: false,
		temporaryDetailFailures: 0,
		listPagesRead: 0,
		maxListPages: 100,
	};
}

const card = (n: number, year: number) =>
	`<div class="order-card js-order-card"><ul>
	<li class="order-header__header-list-item"><span class="a-color-secondary a-text-caps">Order placed</span><span>March 1, ${year}</span></li>
	<li class="order-header__header-list-item"><span class="a-color-secondary a-text-caps">Total</span><span>$10.00</span></li>
	<li><div class="yohtmlc-order-id"><span class="a-text-caps">Order #</span><span>${id(n)}</span></div></li>
	</ul><div class="delivery-box"><span class="delivery-box__primary-text">Delivered</span></div></div>`;

/**
 * A closed year of 25 orders whose first list page is cut short: Amazon's own
 * header says 25 orders and its Next control is on, but only 3 of the page's
 * 10 cards have rendered when the page is read. Later pages render in full.
 */
function cutShortListPage(shortFirstPage = true): Page {
	let html = "";
	let empty = false;
	return {
		goto: async (url: string) => {
			const index = Number(new URL(url).searchParams.get("startIndex"));
			const shown =
				index === 0
					? shortFirstPage
						? [1, 2, 3]
						: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
					: index === 10
						? [11, 12, 13, 14, 15, 16, 17, 18, 19, 20]
						: index === 20
							? [21, 22, 23, 24, 25]
							: [];
			empty = shown.length === 0;
			const next =
				index < 20
					? '<ul class="a-pagination"><li class="a-last"><a href="#">Next</a></li></ul>'
					: '<ul class="a-pagination"><li class="a-last a-disabled"><span>Next</span></li></ul>';
			html = `<html><body><span class="num-orders">25 orders</span> placed in 2024<div id="ordersContainer">${shown.map((n) => card(n, 2024)).join("")}</div>${next}</body></html>`;
			return null;
		},
		content: async () => html,
		evaluate: async () => ({
			any_card: 0,
			any_order_header: 0,
			order_cards: 0,
			body_preview: "",
			captcha: "false",
			no_orders_text: String(empty),
			sign_in_form: false,
			title: "Your Orders",
			url: "https://www.amazon.com/your-orders/orders",
		}),
		locator: () => ({
			first: () => ({ waitFor: async () => null }),
			nth: () => ({ waitFor: async () => null }),
		}),
	} as unknown as Page;
}

test("a list page cut short does not finish a closed year without the orders it never showed", async () => {
	const stored = new Set<string>();
	let state: OrdersStateShape = {};
	const deps: EmitDeps = {
		capture: null,
		emit: async (message: { type: string; cursor?: OrdersStateShape }) => {
			if (message.type === "STATE" && message.cursor) state = message.cursor;
		},
		emitRecord: async (stream: string, data: { id: string }) => {
			if (stream === "orders") stored.add(data.id);
		},
		emittedAt: RUN_AT,
		progress: async () => undefined,
		skipDetail: true,
		wantsItems: false,
		wantsOrders: true,
	} as unknown as EmitDeps;
	const walk = (page: Page, prior: OrdersStateShape) =>
		walkOrderYears(
			page,
			deps,
			flags(),
			[2024],
			{
				years: prior.years ?? {},
				...(prior.resume ? { resume: prior.resume } : {}),
				...(prior.shortListPages
					? { shortListPages: prior.shortListPages }
					: {}),
			},
			(walked) => ({
				years: walked.years ?? {},
				...(walked.resume ? { resume: walked.resume } : {}),
				...(walked.shortListPages
					? { shortListPages: walked.shortListPages }
					: {}),
			}),
			NO_WAIT,
		);
	// First sync: the page stays short. What it showed is stored, the walk
	// goes on to the later pages at once, and only the short page is kept
	// to be asked again; the year stays open for it.
	await walk(cutShortListPage(), {});
	assert.ok(stored.has(id(25)), "the later pages were read in the first sync");
	assert.ok(!stored.has(id(4)), "the orders the page never showed are missing");
	assert.deepEqual(state.resume ?? {}, {});
	assert.equal(state.shortListPages?.["2024:0"]?.short_syncs, 1);
	assert.equal(state.years?.["2024"]?.last_scraped, "");
	assert.ok(
		planIncrementalYears([2024], state.years ?? {}, 2026).planned.includes(
			2024,
		),
		"the closed year was recorded as collected, so later syncs skip it",
	);
	// Next sync only the kept page is asked again and it renders in full:
	// every order is stored, no count is left, and the year finishes.
	await walk(cutShortListPage(false), state);
	assert.deepEqual(state.shortListPages ?? {}, {});
	const missing = Array.from({ length: 25 }, (_, i) => id(i + 1)).filter(
		(orderId) => !stored.has(orderId),
	);
	assert.deepEqual(
		missing,
		[],
		`orders on the cut-short page were never stored: ${missing.join(", ")}`,
	);
	assert.ok(state.years?.["2024"]?.last_scraped);
	assert.deepEqual(state.resume ?? {}, {});
});

/** Detail page cut short after the first item grid; the rest never rendered. */
const detailWith = (asins: string[]) =>
	`<!doctype html><html><body><div id="orderDetails">
<div data-component="chargeSummary">Grand Total: $30.00</div>
${asins
	.map(
		(asin) => `<div data-component="purchasedItemsRightGrid">
<div data-component="itemTitle"><a href="/dp/${asin}">Fictional ${asin}</a></div>
<div data-component="unitPrice">$10.00 $10.00</div></div>`,
	)
	.join("")}</div></body></html>`;

function detailPage(html: string): Page {
	return {
		goto: async () => null,
		waitForSelector: async () => null,
		content: async () => html,
		url: () =>
			"https://www.amazon.com/gp/your-account/order-details?orderID=fixture",
	} as unknown as Page;
}

test("a detail page cut short does not mark the order hydrated and lose the items it never showed", async () => {
	const asins = ["B01AAAAAAA", "B01BBBBBBB", "B01CCCCCCC"];
	const listOrder: ListPageOrder = {
		deliveryStatus: "Delivered",
		items: asins.map((asin) => ({
			asin,
			name: `Fictional ${asin}`,
			url: null,
		})),
		orderDateRaw: "March 1, 2026",
		orderId: id(400),
		orderTotal: "$30.00",
		shipments: [{ status: "Delivered", refunded: false, asins }],
	};
	const hydratedOrders = new Map<string, string>();
	const waitingOrders = new Map<string, ListPageOrder>();
	const storedItems = new Map<string, { unit_price_cents: number | null }>();
	const deps: EmitDeps = {
		capture: null,
		emit: async () => undefined,
		emitRecord: async (
			stream: string,
			data: { id: string; unit_price_cents: number | null },
			options?: { beforeEmit?: () => Promise<void> },
		) => {
			await options?.beforeEmit?.();
			if (stream === "order_items") storedItems.set(data.id, data);
		},
		emittedAt: RUN_AT,
		hydratedOrders,
		progress: async () => undefined,
		skipDetail: false,
		waitingOrders,
		wantsItems: true,
		wantsOrders: true,
	} as unknown as EmitDeps;
	// First sync: the detail page is cut short after one of three items.
	await processListOrder(
		detailPage(detailWith(["B01AAAAAAA"])),
		deps,
		flags(),
		listOrder,
	);
	// Second sync: the same list card, and now the whole detail page.
	await processListOrder(
		detailPage(detailWith(asins)),
		deps,
		flags(),
		listOrder,
	);
	for (const asin of asins) {
		assert.equal(
			storedItems.get(`${id(400)}|${asin}`)?.unit_price_cents,
			1000,
			`item ${asin} never got its price: the cut-short detail page was taken as the whole order`,
		);
	}
});

/** 210 orders this year, one changed order last year; every page in full. */
function heavyYearPage(): Page {
	let html = "";
	let empty = false;
	return {
		goto: async (url: string) => {
			const params = new URL(url).searchParams;
			const year = Number(params.get("timeFilter")?.replace("year-", ""));
			const index = Number(params.get("startIndex"));
			const total = year === 2026 ? 210 : 1;
			const shown = Array.from(
				{ length: Math.max(0, Math.min(10, total - index)) },
				(_, i) => (year === 2026 ? 1000 : 2000) + index + i,
			);
			empty = shown.length === 0;
			html = `<html><body><span class="num-orders">${total} orders</span> placed in ${year}<div id="ordersContainer">${shown.map((n) => card(n, year)).join("")}</div></body></html>`;
			return null;
		},
		content: async () => html,
		evaluate: async () => ({
			any_card: 0,
			any_order_header: 0,
			order_cards: 0,
			body_preview: "",
			captcha: "false",
			no_orders_text: String(empty),
			sign_in_form: false,
			title: "Your Orders",
			url: "https://www.amazon.com/your-orders/orders",
		}),
		locator: () => ({
			first: () => ({ waitFor: async () => null }),
			nth: () => ({ waitFor: async () => null }),
		}),
	} as unknown as Page;
}

test("a heavy current year does not starve last year's changes out of every sync", async () => {
	const stored = new Set<string>();
	const deps: EmitDeps = {
		capture: null,
		emit: async () => undefined,
		emitRecord: async (stream: string, data: { id: string }) => {
			if (stream === "orders") stored.add(data.id);
		},
		emittedAt: RUN_AT,
		progress: async () => undefined,
		skipDetail: true,
		wantsItems: false,
		wantsOrders: true,
	} as unknown as EmitDeps;
	const runFlags = flags();
	runFlags.maxListPages = 20;
	// Both years were read to the end by an earlier sync, so both are
	// re-read for changes; last year's one order has since been refunded.
	await walkOrderYears(
		heavyYearPage(),
		deps,
		runFlags,
		[2026, 2025],
		{
			years: {
				"2026": { frozen: false, last_scraped: RUN_AT, order_count: 210 },
				"2025": { frozen: false, last_scraped: RUN_AT, order_count: 1 },
			},
		},
		(walked) => ({
			years: walked.years ?? {},
			...(walked.resume ? { resume: walked.resume } : {}),
		}),
		NO_WAIT,
	);
	assert.ok(
		stored.has(id(2000)),
		"last year's changed order was never re-read: this year's re-read spent the whole page budget and the walk stopped before last year",
	);
});

/** A year page as Amazon states it: `stated` orders, these cards shown. */
function statedPage(stated: number, pages: string[][]): Page {
	let html = "";
	let empty = false;
	return {
		goto: async (url: string) => {
			const index = Number(new URL(url).searchParams.get("startIndex"));
			const shown = pages[index / 10] ?? [];
			empty = shown.length === 0;
			html = `<html><body><span class="num-orders">${stated} orders</span> placed in 2024<div id="ordersContainer">${shown.join("")}</div></body></html>`;
			return null;
		},
		content: async () => html,
		evaluate: async () => ({
			any_card: 0,
			any_order_header: 0,
			order_cards: 0,
			body_preview: "",
			captcha: "false",
			no_orders_text: String(empty),
			sign_in_form: false,
			title: "Your Orders",
			url: "https://www.amazon.com/your-orders/orders",
		}),
		locator: () => ({
			first: () => ({ waitFor: async () => null }),
			nth: () => ({ waitFor: async () => null }),
		}),
	} as unknown as Page;
}

async function walkOneYear(page: Page): Promise<{
	state: OrdersStateShape;
	stored: Set<string>;
}> {
	const stored = new Set<string>();
	let state: OrdersStateShape = {};
	const deps: EmitDeps = {
		capture: null,
		emit: async (message: { type: string; cursor?: OrdersStateShape }) => {
			if (message.type === "STATE" && message.cursor) state = message.cursor;
		},
		emitRecord: async (stream: string, data: { id: string }) => {
			if (stream === "orders") stored.add(data.id);
		},
		emittedAt: RUN_AT,
		progress: async () => undefined,
		skipDetail: true,
		wantsItems: false,
		wantsOrders: true,
	} as unknown as EmitDeps;
	await walkOrderYears(
		page,
		deps,
		flags(),
		[2024],
		{ years: {} },
		(walked) => ({
			years: walked.years ?? {},
			...(walked.resume ? { resume: walked.resume } : {}),
		}),
		NO_WAIT,
	);
	return { state, stored };
}

test("a year that really has fewer orders is not stopped as cut short", async () => {
	const { state, stored } = await walkOneYear(
		statedPage(3, [[card(1, 2024), card(2, 2024), card(3, 2024)]]),
	);
	assert.equal(stored.size, 3);
	assert.ok(state.years?.["2024"]?.last_scraped, "the year finishes");
	assert.deepEqual(state.resume ?? {}, {});
});

test("cards that cannot be read do not make the page cut short", async () => {
	const withoutId = (n: number) =>
		card(n, 2024).replace(
			/<li><div class="yohtmlc-order-id">.*?<\/div><\/li>/,
			"",
		);
	const first = [
		...Array.from({ length: 7 }, (_, i) => card(i + 1, 2024)),
		withoutId(8),
		withoutId(9),
		withoutId(10),
	];
	const rest = Array.from({ length: 10 }, (_, i) => card(11 + i, 2024));
	const { state, stored } = await walkOneYear(statedPage(20, [first, rest]));
	// The walk went on past the page; the year stays open for the unread
	// cards, as before, instead of stopping at the page.
	assert.ok(stored.has(id(20)), "the next page was read");
	assert.equal(state.years?.["2024"]?.undated_rows, 3);
	assert.equal(state.years?.["2024"]?.last_scraped, "");
	assert.deepEqual(state.resume ?? {}, {});
});

test("light re-read years both finish and save no place", async () => {
	const stored = new Set<string>();
	let state: OrdersStateShape = {};
	const deps: EmitDeps = {
		capture: null,
		emit: async (message: { type: string; cursor?: OrdersStateShape }) => {
			if (message.type === "STATE" && message.cursor) state = message.cursor;
		},
		emitRecord: async (stream: string, data: { id: string }) => {
			if (stream === "orders") stored.add(data.id);
		},
		emittedAt: RUN_AT,
		progress: async () => undefined,
		skipDetail: true,
		wantsItems: false,
		wantsOrders: true,
	} as unknown as EmitDeps;
	const runFlags = flags();
	runFlags.maxListPages = 20;
	// heavyYearPage: 210 orders in 2026, 1 in 2025. With a budget that
	// covers both, nothing is cut and no place is saved.
	runFlags.maxListPages = 30;
	await walkOrderYears(
		heavyYearPage(),
		deps,
		runFlags,
		[2026, 2025],
		{
			years: {
				"2026": { frozen: false, last_scraped: RUN_AT, order_count: 210 },
				"2025": { frozen: false, last_scraped: RUN_AT, order_count: 1 },
			},
		},
		(walked) => ({
			years: walked.years ?? {},
			...(walked.resume ? { resume: walked.resume } : {}),
		}),
		NO_WAIT,
	);
	assert.ok(stored.has(id(1209)), "this year's last order");
	assert.ok(stored.has(id(2000)), "last year's order");
	assert.deepEqual(state.resume ?? {}, {});
});

test("two heavy re-read years each get their turn in every sync", async () => {
	const stored = new Set<string>();
	let state: OrdersStateShape = {
		years: {
			"2026": { frozen: false, last_scraped: RUN_AT, order_count: 210 },
			"2025": { frozen: false, last_scraped: RUN_AT, order_count: 210 },
		},
	};
	const deps: EmitDeps = {
		capture: null,
		emit: async (message: { type: string; cursor?: OrdersStateShape }) => {
			if (message.type === "STATE" && message.cursor) state = message.cursor;
		},
		emitRecord: async (stream: string, data: { id: string }) => {
			if (stream === "orders") stored.add(data.id);
		},
		emittedAt: RUN_AT,
		progress: async () => undefined,
		skipDetail: true,
		wantsItems: false,
		wantsOrders: true,
	} as unknown as EmitDeps;
	// heavyYearPage gives 2025 one order; this page gives both years 210.
	let html = "";
	let empty = false;
	const page = {
		goto: async (url: string) => {
			const params = new URL(url).searchParams;
			const year = Number(params.get("timeFilter")?.replace("year-", ""));
			const index = Number(params.get("startIndex"));
			const shown = Array.from(
				{ length: Math.max(0, Math.min(10, 210 - index)) },
				(_, i) => (year === 2026 ? 1000 : 2000) + index + i,
			);
			empty = shown.length === 0;
			html = `<html><body><span class="num-orders">210 orders</span> placed in ${year}<div id="ordersContainer">${shown.map((n) => card(n, year)).join("")}</div></body></html>`;
			return null;
		},
		content: async () => html,
		evaluate: async () => ({
			any_card: 0,
			any_order_header: 0,
			order_cards: 0,
			body_preview: "",
			captcha: "false",
			no_orders_text: String(empty),
			sign_in_form: false,
			title: "Your Orders",
			url: "https://www.amazon.com/your-orders/orders",
		}),
		locator: () => ({
			first: () => ({ waitFor: async () => null }),
			nth: () => ({ waitFor: async () => null }),
		}),
	} as unknown as Page;
	for (let sync = 0; sync < 6; sync += 1) {
		const runFlags = flags();
		runFlags.maxListPages = 20;
		await walkOrderYears(
			page,
			deps,
			runFlags,
			[2026, 2025],
			{
				years: state.years ?? {},
				...(state.resume ? { resume: state.resume } : {}),
			},
			(walked) => ({
				years: walked.years ?? {},
				...(walked.resume ? { resume: walked.resume } : {}),
			}),
			NO_WAIT,
		);
		assert.ok(
			(runFlags.listPagesRead ?? 0) <= 20,
			`sync ${sync} opened ${runFlags.listPagesRead} list pages`,
		);
	}
	// Each sync read both years' newest orders, within the same budget.
	assert.ok(stored.has(id(1000)), "this year's newest order was re-read");
	assert.ok(stored.has(id(2000)), "last year's newest order was re-read");
	assert.ok(stored.has(id(1099)), "this year got its share of pages");
	assert.ok(stored.has(id(2099)), "last year got its share of pages");
});

test("a cancelled order's detail page is not read again as cut short", async () => {
	let fetches = 0;
	const page = {
		goto: async () => {
			fetches += 1;
			return null;
		},
		waitForSelector: async () => null,
		content: async () =>
			'<!doctype html><html><body><div id="orderDetails"><div data-component="cancelled">This order has been cancelled</div></div></body></html>',
		url: () =>
			"https://www.amazon.com/gp/your-account/order-details?orderID=fixture",
	} as unknown as Page;
	const listOrder: ListPageOrder = {
		deliveryStatus: "Cancelled",
		items: [{ asin: "B01AAAAAAA", name: "Fictional B01AAAAAAA", url: null }],
		orderDateRaw: "March 1, 2026",
		orderId: id(401),
		orderTotal: "$10.00",
		shipments: [
			{ status: "Cancelled", refunded: false, asins: ["B01AAAAAAA"] },
		],
	};
	const deps: EmitDeps = {
		capture: null,
		emit: async () => undefined,
		emitRecord: async (
			_stream: string,
			_data: { id: string },
			options?: { beforeEmit?: () => Promise<void> },
		) => {
			await options?.beforeEmit?.();
		},
		emittedAt: RUN_AT,
		hydratedOrders: new Map(),
		progress: async () => undefined,
		shortDetailReads: new Map(),
		skipDetail: false,
		waitingOrders: new Map(),
		wantsItems: true,
		wantsOrders: true,
	} as unknown as EmitDeps;
	await processListOrder(page, deps, flags(), listOrder);
	await processListOrder(page, deps, flags(), listOrder);
	assert.equal(fetches, 1, "the cancelled order was read once");
	assert.equal(deps.shortDetailReads?.size, 0);
});

test("a detail page that stays cut short is read a limited number of times", async () => {
	let fetches = 0;
	const page = {
		goto: async () => {
			fetches += 1;
			return null;
		},
		waitForSelector: async () => null,
		content: async () => detailWith(["B01AAAAAAA"]),
		url: () =>
			"https://www.amazon.com/gp/your-account/order-details?orderID=fixture",
	} as unknown as Page;
	const asins = ["B01AAAAAAA", "B01BBBBBBB", "B01CCCCCCC"];
	const listOrder: ListPageOrder = {
		deliveryStatus: "Delivered",
		items: asins.map((asin) => ({
			asin,
			name: `Fictional ${asin}`,
			url: null,
		})),
		orderDateRaw: "March 1, 2026",
		orderId: id(402),
		orderTotal: "$30.00",
		shipments: [{ status: "Delivered", refunded: false, asins }],
	};
	const deps: EmitDeps = {
		capture: null,
		emit: async () => undefined,
		emitRecord: async (
			_stream: string,
			_data: { id: string },
			options?: { beforeEmit?: () => Promise<void> },
		) => {
			await options?.beforeEmit?.();
		},
		emittedAt: RUN_AT,
		hydratedOrders: new Map(),
		progress: async () => undefined,
		shortDetailReads: new Map(),
		skipDetail: false,
		waitingOrders: new Map(),
		wantsItems: true,
		wantsOrders: true,
	} as unknown as EmitDeps;
	for (let sync = 0; sync < 6; sync += 1) {
		await processListOrder(page, deps, flags(), listOrder);
	}
	assert.equal(fetches, 3, "the broken page stopped costing a request");
	assert.equal(deps.shortDetailReads?.size, 0);
	assert.equal(deps.waitingOrders?.size, 0);
});

/** One sync after another, feeding each sync the state the last one saved. */
function syncHarness() {
	const stored = new Set<string>();
	const progressLines: string[] = [];
	const messages: Array<{
		type: string;
		considered?: number;
		covered?: number;
		message?: string;
		reason?: string;
		recovery_hint?: { action?: string; retryable?: boolean };
	}> = [];
	let state: OrdersStateShape = {};
	const sync = async (
		page: Page,
		years: number[],
		options: {
			fullRefresh?: boolean;
			maxListPages?: number;
			/** The phone tells the connector no collection mode. */
			phone?: boolean;
		} = {},
	) => {
		const deps: EmitDeps = {
			capture: null,
			emit: async (message: {
				type: string;
				cursor?: OrdersStateShape;
				reason?: string;
				message?: string;
			}) => {
				messages.push(message);
				if (message.type === "STATE" && message.cursor) {
					state = message.cursor;
				}
			},
			emitRecord: async (stream: string, data: { id: string }) => {
				if (stream === "orders") stored.add(data.id);
			},
			...(options.phone
				? {}
				: {
						collectionMode: options.fullRefresh
							? "full_refresh"
							: "incremental",
					}),
			emittedAt: RUN_AT,
			fullRefresh: options.fullRefresh === true,
			progress: async (message: string) => {
				progressLines.push(message);
			},
			skipDetail: true,
			wantsItems: false,
			wantsOrders: true,
		} as unknown as EmitDeps;
		const runFlags = flags();
		if (options.maxListPages !== undefined) {
			runFlags.maxListPages = options.maxListPages;
		}
		return await walkOrderYears(
			page,
			deps,
			runFlags,
			years,
			{
				years: state.years ?? {},
				...(state.resume ? { resume: state.resume } : {}),
				...(state.shortListPages
					? { shortListPages: state.shortListPages }
					: {}),
			},
			(walked) => ({
				years: walked.years ?? {},
				...(walked.resume ? { resume: walked.resume } : {}),
				...(walked.shortListPages
					? { shortListPages: walked.shortListPages }
					: {}),
			}),
			NO_WAIT,
		);
	};
	return {
		messages,
		progressLines,
		stored,
		sync,
		get state() {
			return state;
		},
		set state(next: OrdersStateShape) {
			state = next;
		},
	};
}

interface YearPages {
	/** startIndex values whose page load is refused (navigation fails). */
	refuse?: number[];
	/** Order numbers shown per startIndex; an absent page shows none. */
	pages: Record<number, number[]>;
	withoutId?: number[];
	stated: number;
}

/** List pages as Amazon states them, recording every page opened. */
function listPages(
	years: Record<number, YearPages>,
	visits: Array<{ index: number; year: number }>,
): Page {
	let html = "";
	let empty = false;
	return {
		goto: async (url: string) => {
			const params = new URL(url).searchParams;
			const year = Number(params.get("timeFilter")?.replace("year-", ""));
			const index = Number(params.get("startIndex"));
			visits.push({ index, year });
			const spec = years[year];
			if (!spec) throw new Error(`no fixture year ${year}`);
			if (spec.refuse?.includes(index)) {
				throw new Error("net::ERR_FAILED");
			}
			const shown = spec.pages[index] ?? [];
			empty = shown.length === 0;
			html = `<html><body><span class="num-orders">${spec.stated} orders</span> placed in ${year}<div id="ordersContainer">${shown
				.map((n) =>
					spec.withoutId?.includes(n)
						? card(n, year).replace(
								/<li><div class="yohtmlc-order-id">.*?<\/div><\/li>/,
								"",
							)
						: card(n, year),
				)
				.join("")}</div></body></html>`;
			return null;
		},
		content: async () => html,
		evaluate: async () => ({
			any_card: 0,
			any_order_header: 0,
			order_cards: 0,
			body_preview: "",
			captcha: "false",
			no_orders_text: String(empty),
			sign_in_form: false,
			title: "Your Orders",
			url: "https://www.amazon.com/your-orders/orders",
		}),
		locator: () => ({
			first: () => ({ waitFor: async () => null }),
			nth: () => ({ waitFor: async () => null }),
		}),
	} as unknown as Page;
}

const range = (from: number, to: number) =>
	Array.from({ length: to - from + 1 }, (_, i) => from + i);
/** 2024: 25 orders; the first page shows 3 of its 10, the rest in full. */
const short2024: YearPages = {
	stated: 25,
	pages: { 0: [1, 2, 3], 10: range(11, 20), 20: range(21, 25) },
};
const full2024: YearPages = {
	stated: 25,
	pages: { 0: range(1, 10), 10: range(11, 20), 20: range(21, 25) },
};

test("short in every sync: later pages stored at once, only the short page asked again, given up on in the third sync", async () => {
	const h = syncHarness();
	const visits: Array<{ index: number; year: number }> = [];
	// Sync 1: the walk goes on past the short page in the same sync.
	await h.sync(listPages({ 2024: short2024 }, visits), [2024]);
	assert.ok(h.stored.has(id(25)), "later pages stored in the first sync");
	assert.ok(!h.stored.has(id(4)));
	assert.equal(h.state.shortListPages?.["2024:0"]?.short_syncs, 1);
	assert.equal(h.state.years?.["2024"]?.last_scraped, "");
	assert.equal(h.state.years?.["2024"]?.short_pages, 7);
	// Sync 2: only the kept page is asked again.
	visits.length = 0;
	await h.sync(listPages({ 2024: short2024 }, visits), [2024]);
	assert.deepEqual(
		visits.map((v) => v.index),
		[0],
		"the second sync re-read pages it already had",
	);
	assert.equal(h.state.shortListPages?.["2024:0"]?.short_syncs, 2);
	// Sync 3: given up on. Said once, with the counts; the year is then
	// left alone and never called complete without the missing orders.
	visits.length = 0;
	await h.sync(listPages({ 2024: short2024 }, visits), [2024]);
	assert.deepEqual(
		visits.map((v) => v.index),
		[0],
	);
	assert.deepEqual(h.state.shortListPages ?? {}, {});
	assert.equal(h.state.years?.["2024"]?.short_given_up, 7);
	const told = [
		...h.progressLines,
		...h.messages.map((m) => m.message ?? ""),
	].filter((line) => line.includes("could be saved"));
	assert.equal(told.length, 1, `give-up said ${told.length} times`);
	assert.match(told[0] ?? "", /counts 25 orders in 2024/);
	assert.match(told[0] ?? "", /did not show 7 of them/);
	assert.match(told[0] ?? "", /only 18 could be saved/);
	// Syncs 4 to 10: no page opened, nothing said again, and the year is
	// not called complete without the missing orders.
	for (let sync = 4; sync <= 10; sync += 1) {
		visits.length = 0;
		const linesBefore = h.progressLines.length;
		await h.sync(listPages({ 2024: short2024 }, visits), [2024]);
		assert.deepEqual(visits, [], `sync ${sync} opened a page`);
		const lines = h.progressLines.slice(linesBefore);
		assert.ok(
			lines.every((line) => !line.includes("already complete")),
			`sync ${sync} called the year complete: ${lines.join(" | ")}`,
		);
		assert.ok(
			lines.every((line) => !line.includes("could be saved")),
			`sync ${sync} repeated the give-up message`,
		);
		assert.ok(
			lines.some((line) => line.includes("did not show 7 of its orders")),
			`sync ${sync} skipped the year without saying orders are missing: ${lines.join(" | ")}`,
		);
	}
});

test("giving up a previously kept short page counts its still-unread rows", async () => {
	const h = syncHarness();
	h.state = {
		years: {
			"2024": {
				frozen: false,
				last_scraped: "",
				order_count: 18,
				short_pages: 7,
			},
		},
		shortListPages: {
			"2024:0": {
				year: 2024,
				start_index: 0,
				stated_orders: 25,
				missing: 7,
				order_ids: [id(1), id(2)],
				short_syncs: 2,
				undated_rows: 1,
			},
		},
	};
	await h.sync(
		listPages({ 2024: { ...short2024, withoutId: [3] } }, []),
		[2024],
	);
	const notice = [
		...h.progressLines,
		...h.messages.map((m) => m.message ?? ""),
	].find((line) => line.includes("could be saved"));
	assert.match(notice ?? "", /only 17 could be saved/);
});

test("short twice, then whole: nothing is lost and no count is left", async () => {
	const h = syncHarness();
	const visits: Array<{ index: number; year: number }> = [];
	await h.sync(listPages({ 2024: short2024 }, visits), [2024]);
	await h.sync(listPages({ 2024: short2024 }, visits), [2024]);
	assert.equal(h.state.shortListPages?.["2024:0"]?.short_syncs, 2);
	visits.length = 0;
	await h.sync(listPages({ 2024: full2024 }, visits), [2024]);
	assert.deepEqual(
		visits.map((v) => v.index),
		[0],
		"only the kept page was asked again",
	);
	for (const n of range(1, 25)) {
		assert.ok(h.stored.has(id(n)), `order ${n} never stored`);
	}
	assert.deepEqual(h.state.shortListPages ?? {}, {});
	assert.ok(h.state.years?.["2024"]?.last_scraped);
	assert.equal(h.state.years?.["2024"]?.short_pages, undefined);
	assert.equal(h.state.years?.["2024"]?.order_count, 25);
});

test("two years short at the same time keep separate counts", async () => {
	const h = syncHarness();
	const visits: Array<{ index: number; year: number }> = [];
	const short2023: YearPages = {
		stated: 15,
		pages: { 0: [101, 102], 10: range(111, 115) },
	};
	const full2023: YearPages = {
		stated: 15,
		pages: { 0: range(101, 110), 10: range(111, 115) },
	};
	await h.sync(
		listPages({ 2024: short2024, 2023: short2023 }, visits),
		[2024, 2023],
	);
	assert.ok(h.stored.has(id(25)) && h.stored.has(id(115)));
	assert.equal(h.state.shortListPages?.["2024:0"]?.short_syncs, 1);
	assert.equal(h.state.shortListPages?.["2023:0"]?.short_syncs, 1);
	// Second sync: only the two kept pages. 2023 answers in full, 2024
	// stays short; neither count touches the other.
	visits.length = 0;
	await h.sync(
		listPages({ 2024: short2024, 2023: full2023 }, visits),
		[2024, 2023],
	);
	assert.deepEqual(visits.map((v) => `${v.year}:${v.index}`).sort(), [
		"2023:0",
		"2024:0",
	]);
	assert.equal(h.state.shortListPages?.["2023:0"], undefined);
	assert.equal(h.state.shortListPages?.["2024:0"]?.short_syncs, 2);
	for (const n of range(101, 115)) {
		assert.ok(h.stored.has(id(n)), `2023 order ${n} never stored`);
	}
	// Third sync gives up on 2024 only, and says its count once.
	await h.sync(
		listPages({ 2024: short2024, 2023: full2023 }, visits),
		[2024, 2023],
	);
	assert.deepEqual(h.state.shortListPages ?? {}, {});
	assert.equal(h.state.years?.["2024"]?.short_given_up, 7);
	assert.equal(h.state.years?.["2023"]?.short_given_up, undefined);
	assert.equal(
		[...h.progressLines, ...h.messages.map((m) => m.message ?? "")].filter(
			(line) => line.includes("could be saved"),
		).length,
		1,
	);
});

test("a refused sync and a sync with no list do not count as short", async () => {
	const h = syncHarness();
	const visits: Array<{ index: number; year: number }> = [];
	await h.sync(listPages({ 2024: short2024 }, visits), [2024]);
	assert.equal(h.state.shortListPages?.["2024:0"]?.short_syncs, 1);
	// Refused: the kept page cannot be opened at all.
	await assert.rejects(
		h.sync(listPages({ 2024: { ...short2024, refuse: [0] } }, visits), [2024]),
	);
	assert.equal(
		h.state.shortListPages?.["2024:0"]?.short_syncs,
		1,
		"a refused sync counted as short",
	);
	// No list at all: Amazon states 25 orders and shows no card.
	await assert.rejects(
		h.sync(
			listPages({ 2024: { stated: 25, pages: { 0: [] } } }, visits),
			[2024],
		),
	);
	assert.equal(
		h.state.shortListPages?.["2024:0"]?.short_syncs,
		1,
		"a sync that found no list counted as short",
	);
	// So the next two short syncs are the second and the third.
	await h.sync(listPages({ 2024: short2024 }, visits), [2024]);
	assert.equal(h.state.shortListPages?.["2024:0"]?.short_syncs, 2);
	await h.sync(listPages({ 2024: short2024 }, visits), [2024]);
	assert.deepEqual(h.state.shortListPages ?? {}, {});
	assert.equal(h.state.years?.["2024"]?.short_given_up, 7);
});

test("a stopped run keeps the count it saved", async () => {
	const h = syncHarness();
	const visits: Array<{ index: number; year: number }> = [];
	// The run stops at its page limit after the short page: what it saved
	// holds the count, so the next sync does not start the count again.
	await h.sync(listPages({ 2024: short2024 }, visits), [2024], {
		maxListPages: 1,
	});
	assert.equal(
		h.state.shortListPages?.["2024:0"]?.short_syncs,
		1,
		"the stopped run did not save the count",
	);
	assert.equal(h.state.resume?.["2024"]?.start_index, 10);
	// The next sync continues the year; the short page is found short
	// again on the way, and the later pages are stored.
	await h.sync(listPages({ 2024: short2024 }, visits), [2024]);
	assert.ok(h.stored.has(id(25)));
	assert.equal(h.state.shortListPages?.["2024:0"]?.short_syncs, 2);
	// One more short sync is the third: given up on, said once.
	await h.sync(listPages({ 2024: short2024 }, visits), [2024]);
	assert.deepEqual(h.state.shortListPages ?? {}, {});
	assert.equal(
		[...h.progressLines, ...h.messages.map((m) => m.message ?? "")].filter(
			(line) => line.includes("could be saved"),
		).length,
		1,
	);
});

test("the current year: a count does not stick to a place whose content has changed", async () => {
	const h = syncHarness();
	const visits: Array<{ index: number; year: number }> = [];
	const shortNow = (first: number[], stated: number): YearPages => ({
		stated,
		pages: { 0: first, 10: range(11, 20), 20: range(21, 25) },
	});
	await h.sync(listPages({ 2026: shortNow([1, 2, 3], 25) }, visits), [2026]);
	assert.equal(h.state.shortListPages?.["2026:0"]?.short_syncs, 1);
	// New orders move the list: the same place now holds other orders, so
	// the count starts again instead of sticking to the place.
	await h.sync(
		listPages({ 2026: shortNow([100, 101, 102], 27) }, visits),
		[2026],
	);
	assert.equal(
		h.state.shortListPages?.["2026:0"]?.short_syncs,
		1,
		"the count stuck to a place whose content had changed",
	);
	// The same content again counts on: second, then third and given up.
	await h.sync(
		listPages({ 2026: shortNow([100, 101, 102], 27) }, visits),
		[2026],
	);
	assert.equal(h.state.shortListPages?.["2026:0"]?.short_syncs, 2);
	await h.sync(
		listPages({ 2026: shortNow([100, 101, 102], 27) }, visits),
		[2026],
	);
	assert.equal(
		[...h.progressLines, ...h.messages.map((m) => m.message ?? "")].filter(
			(line) => line.includes("could be saved"),
		).length,
		1,
	);
	// Still the same short page in later syncs: not said again.
	await h.sync(
		listPages({ 2026: shortNow([100, 101, 102], 27) }, visits),
		[2026],
	);
	await h.sync(
		listPages({ 2026: shortNow([100, 101, 102], 27) }, visits),
		[2026],
	);
	assert.equal(
		[...h.progressLines, ...h.messages.map((m) => m.message ?? "")].filter(
			(line) => line.includes("could be saved"),
		).length,
		1,
		"the give-up was said again for the same page",
	);
	// A full answer clears what was kept.
	await h.sync(
		listPages(
			{
				2026: {
					stated: 27,
					pages: {
						0: range(100, 109),
						10: range(11, 20),
						20: range(21, 27),
					},
				},
			},
			visits,
		),
		[2026],
	);
	assert.deepEqual(h.state.shortListPages ?? {}, {});
});

test("a persistently unreadable card leaves an old year after three complete walks; refresh can recover it", async () => {
	const h = syncHarness();
	const visits: Array<{ index: number; year: number }> = [];
	const broken = { ...full2024, withoutId: [3] };
	for (let sync = 1; sync <= 3; sync += 1) {
		await h.sync(listPages({ 2024: broken }, visits), [2024]);
		assert.equal(h.state.years?.["2024"]?.frozen, sync === 3);
	}
	assert.equal(h.state.years?.["2024"]?.undated_given_up, 1);
	visits.length = 0;
	await h.sync(listPages({ 2024: broken }, visits), [2024]);
	assert.deepEqual(visits, []);
	assert.match(
		h.progressLines.at(-1) ?? "",
		/2024 \(1 order could not be read\)/,
	);
	await h.sync(listPages({ 2024: full2024 }, visits), [2024], {
		fullRefresh: true,
	});
	assert.ok(h.stored.has(id(3)));
	assert.equal(h.state.years?.["2024"]?.undated_given_up, undefined);
});

test("a year left with an unreadable card is read again after a month, once while it stays unreadable", async () => {
	const h = syncHarness();
	const visits: Array<{ index: number; year: number }> = [];
	const broken = { ...full2024, withoutId: [3] };
	for (let sync = 1; sync <= 3; sync += 1) {
		await h.sync(listPages({ 2024: broken }, visits), [2024]);
	}
	const after = (days: number) =>
		new Date(Date.parse(RUN_AT) + days * 86_400_000).toISOString();
	assert.deepEqual(
		lookAgainAtUnreadRows(h.state.years ?? {}, after(29)),
		h.state.years,
	);
	const lookAgain = () => {
		h.state = {
			...h.state,
			years: lookAgainAtUnreadRows(h.state.years ?? {}, after(31)),
		};
		assert.ok(
			planIncrementalYears([2024], h.state.years ?? {}, 2026).planned.includes(
				2024,
			),
		);
		visits.length = 0;
	};
	lookAgain();
	await h.sync(listPages({ 2024: broken }, visits), [2024]);
	assert.ok(visits.length > 0);
	assert.equal(h.state.years?.["2024"]?.undated_given_up, 1);
	assert.equal(h.state.years?.["2024"]?.frozen, true);

	lookAgain();
	await h.sync(listPages({ 2024: full2024 }, visits), [2024]);
	assert.ok(h.stored.has(id(3)));
	assert.equal(h.state.years?.["2024"]?.undated_given_up, undefined);
});

test("a sync that skips a year left with a missing order does not say that every order was read", async () => {
	const cases: [string, YearPages, "undated_given_up" | "short_given_up"][] = [
		["unreadable card", { ...full2024, withoutId: [3] }, "undated_given_up"],
		["order not shown", short2024, "short_given_up"],
	];
	for (const [name, broken, field] of cases) {
		const h = syncHarness();
		for (let sync = 1; sync <= 3; sync += 1) {
			const walked = await h.sync(listPages({ 2024: broken }, []), [2024]);
			assert.equal(walked.yearSweepFinished, false, `${name}, sync ${sync}`);
		}
		assert.ok(h.state.years?.["2024"]?.[field], name);
		// The year is skipped now, and also when it is not planned at all.
		for (const years of [[2024], []]) {
			const walked = await h.sync(listPages({ 2024: broken }, []), years);
			assert.equal(walked.yearSweepFinished, false, `${name}, skipped`);
		}
		await h.sync(listPages({ 2024: full2024 }, []), [2024], {
			fullRefresh: true,
		});
		const walked = await h.sync(listPages({ 2024: full2024 }, []), [2024]);
		assert.equal(walked.yearSweepFinished, true, `${name}, read at last`);
	}
});

test("an unreadable card is said in the form in which each app keeps the position", async () => {
	const broken = { ...full2024, withoutId: [3] };
	const phone = syncHarness();
	for (let sync = 1; sync <= 3; sync += 1) {
		phone.messages.length = 0;
		await phone.sync(listPages({ 2024: broken }, []), [2024], { phone: true });
		const skips = phone.messages.filter((m) => m.type === "SKIP_RESULT");
		assert.equal(skips.length, 1);
		assert.equal(skips[0]?.reason, "amazon_order_unread_deferred");
		assert.deepEqual(skips[0]?.recovery_hint, {
			action: "retry_by_runtime",
			retryable: true,
		});
		assert.match(skips[0]?.message ?? "", /1 order (still )?could not be read/);
		assert.ok(phone.messages.every((m) => m.type !== "DETAIL_COVERAGE"));
	}
	assert.equal(phone.state.years?.["2024"]?.undated_given_up, 1);

	const server = syncHarness();
	await server.sync(listPages({ 2024: broken }, []), [2024]);
	assert.ok(server.messages.every((m) => m.type !== "SKIP_RESULT"));
	const coverage = server.messages.filter((m) => m.type === "DETAIL_COVERAGE");
	assert.equal(coverage.length, 1);
	assert.equal(coverage[0]?.considered, 25);
	assert.equal(coverage[0]?.covered, 24);
});

test("a sync with several short years sends one count for all of them", async () => {
	const h = syncHarness();
	const unread = { ...full2024, withoutId: [3] };
	const both = { ...short2024, withoutId: [3] };
	await h.sync(listPages({ 2023: unread, 2024: both }, []), [2024, 2023]);
	assert.deepEqual(
		h.messages
			.filter((m) => m.type === "DETAIL_COVERAGE")
			.map((m) => [m.considered, m.covered]),
		// 25 orders each: one unread, and 7 not shown with one unread.
		[[50, 24 + 17]],
	);
	assert.ok(h.messages.every((m) => m.type !== "SKIP_RESULT"));
	assert.equal(
		h.messages.filter((m) => m.type === "PROGRESS").length,
		3,
		"each reason in each year is said",
	);
});

test("a reading dated in the future does not keep a year from being read again", () => {
	const years = {
		"2024": {
			frozen: true,
			last_scraped: "2031-01-01T00:00:00.000Z",
			order_count: 25,
			undated_given_up: 1,
		},
	};
	assert.equal(lookAgainAtUnreadRows(years, RUN_AT)["2024"]?.undated_rows, 1);
});

test("a full refresh looks again at a year given up on", async () => {
	const h = syncHarness();
	const visits: Array<{ index: number; year: number }> = [];
	for (let sync = 0; sync < 3; sync += 1) {
		await h.sync(listPages({ 2024: short2024 }, visits), [2024]);
	}
	assert.equal(h.state.years?.["2024"]?.short_given_up, 7);
	visits.length = 0;
	await h.sync(listPages({ 2024: full2024 }, visits), [2024], {
		fullRefresh: true,
	});
	assert.ok(visits.length > 0, "the full refresh opened no page");
	for (const n of range(1, 25)) {
		assert.ok(h.stored.has(id(n)), `order ${n} never stored`);
	}
	assert.equal(h.state.years?.["2024"]?.short_given_up, undefined);
	assert.deepEqual(h.state.shortListPages ?? {}, {});
});

test("a saved place from before this change, and one from the first patch, are read as they are", async () => {
	const visits: Array<{ index: number; year: number }> = [];
	// Before this change: a place with no order numbers (up to 0.2.45).
	const older = syncHarness();
	older.state = {
		resume: { "2024": { orders_seen: 10, start_index: 10, undated_rows: 0 } },
		years: {},
	};
	await older.sync(listPages({ 2024: full2024 }, visits), [2024]);
	assert.ok(older.stored.has(id(25)));
	assert.deepEqual(older.state.resume ?? {}, {});
	assert.deepEqual(older.state.shortListPages ?? {}, {});
	// From the first patch: the walk stopped at the short page and saved
	// that place. It is read on from there, the walk now goes on past the
	// short page, and the count starts at one short sync.
	const first = syncHarness();
	first.state = {
		resume: {
			"2024": {
				last_order_ids: range(1, 10).map(id),
				orders_seen: 10,
				start_index: 10,
				undated_rows: 0,
			},
		},
		years: {},
	};
	const shortSecond: YearPages = {
		stated: 25,
		pages: { 0: range(1, 10), 10: [11, 12], 20: range(21, 25) },
	};
	await first.sync(listPages({ 2024: shortSecond }, visits), [2024]);
	assert.ok(first.stored.has(id(25)), "the later page was not read");
	assert.equal(first.state.shortListPages?.["2024:10"]?.short_syncs, 1);
	assert.equal(first.state.years?.["2024"]?.short_pages, 8);
});

test("two short pages of one year are each kept once, and the kept state does not grow", async () => {
	const h = syncHarness();
	const visits: Array<{ index: number; year: number }> = [];
	const twoShort: YearPages = {
		stated: 25,
		pages: { 0: [1, 2, 3], 10: [11, 12], 20: range(21, 25) },
	};
	await h.sync(listPages({ 2024: twoShort }, visits), [2024]);
	assert.deepEqual(Object.keys(h.state.shortListPages ?? {}).sort(), [
		"2024:0",
		"2024:10",
	]);
	assert.equal(h.state.years?.["2024"]?.short_pages, 15);
	// Asked again: the same two entries, counts up by one, nothing added.
	visits.length = 0;
	await h.sync(listPages({ 2024: twoShort }, visits), [2024]);
	assert.deepEqual(
		visits.map((v) => v.index),
		[0, 10],
	);
	assert.equal(Object.keys(h.state.shortListPages ?? {}).length, 2);
	assert.equal(h.state.shortListPages?.["2024:10"]?.short_syncs, 2);
	// Third short sync gives up on both and says the year's count once.
	await h.sync(listPages({ 2024: twoShort }, visits), [2024]);
	assert.deepEqual(h.state.shortListPages ?? {}, {});
	assert.equal(h.state.years?.["2024"]?.short_given_up, 15);
	const told = [
		...h.progressLines,
		...h.messages.map((m) => m.message ?? ""),
	].filter((line) => line.includes("could be saved"));
	assert.equal(told.length, 1);
	assert.match(told[0] ?? "", /did not show 15 of them/);
	assert.match(told[0] ?? "", /only 10 could be saved/);
});

test("a closed year that gains orders while a page is kept is read to its end again", async () => {
	const h = syncHarness();
	const visits: Array<{ index: number; year: number }> = [];
	await h.sync(listPages({ 2024: short2024 }, visits), [2024]);
	// An order came back at the top of the year: Amazon now counts 26 and
	// every page has moved. Asking only the kept page would record the
	// year from that page alone and miss where the orders moved to.
	visits.length = 0;
	await h.sync(
		listPages(
			{
				2024: {
					stated: 26,
					pages: {
						0: [26, ...range(1, 9)],
						10: range(10, 19),
						20: range(20, 25),
					},
				},
			},
			visits,
		),
		[2024],
	);
	assert.ok(
		visits.some((visit) => visit.index === 20),
		"the year was not read to its end again",
	);
	for (const n of range(1, 26)) {
		assert.ok(h.stored.has(id(n)), `order ${n} never stored`);
	}
	assert.deepEqual(h.state.shortListPages ?? {}, {});
	assert.equal(h.state.years?.["2024"]?.order_count, 26);
});

/** 2024: 25 orders; order 11 is missing from the second page. */
const missing11: YearPages = {
	stated: 25,
	pages: { 0: range(1, 10), 10: range(12, 20), 20: range(21, 25) },
};

for (const [label, stated, pages] of [
	[
		"an earlier order was archived",
		24,
		{
			0: [1, 2, 3, 5, 6, 7, 8, 9, 10, 11],
			10: range(12, 21),
			20: range(22, 25),
		},
	],
	[
		"one order left and another came back",
		25,
		{
			0: [1, 2, 3, 5, 6, 7, 8, 9, 10, 11],
			10: range(12, 21),
			20: range(22, 26),
		},
	],
] as const) {
	test(`the missing order is found on another page after ${label}`, async () => {
		const h = syncHarness();
		const visits: Array<{ index: number; year: number }> = [];
		await h.sync(listPages({ 2024: missing11 }, visits), [2024]);
		assert.ok(!h.stored.has(id(11)));
		const moved: YearPages = {
			stated,
			pages: Object.fromEntries(
				Object.entries(pages).map(([index, shown]) => [index, [...shown]]),
			),
		};
		for (let n = 0; n < 3; n += 1) {
			await h.sync(listPages({ 2024: moved }, visits), [2024]);
		}
		assert.ok(h.stored.has(id(11)), "the order that moved up is stored");
		assert.deepEqual(h.state.shortListPages ?? {}, {});
		assert.equal(h.state.years?.["2024"]?.order_count, stated);
	});
}

test("a kept page past the end of a year that shrank goes away", async () => {
	const h = syncHarness();
	const visits: Array<{ index: number; year: number }> = [];
	const lastShort: YearPages = {
		stated: 22,
		pages: { 0: range(1, 10), 10: range(11, 20), 20: [21] },
	};
	await h.sync(listPages({ 2024: lastShort }, visits), [2024]);
	assert.equal(h.state.shortListPages?.["2024:20"]?.missing, 1);
	// Orders 1 and 2 were archived: 22 now stands on the second page.
	const shrunk: YearPages = {
		stated: 20,
		pages: { 0: range(3, 12), 10: range(13, 22) },
	};
	for (let n = 0; n < 3; n += 1) {
		await h.sync(listPages({ 2024: shrunk }, visits), [2024]);
	}
	assert.ok(h.stored.has(id(22)));
	assert.deepEqual(h.state.shortListPages ?? {}, {});
	visits.length = 0;
	await h.sync(listPages({ 2024: shrunk }, visits), [2024]);
	assert.deepEqual(visits, [], "the settled year is not opened again");
});

test("a page given up on says nothing once the year ends before it", async () => {
	const h = syncHarness();
	const visits: Array<{ index: number; year: number }> = [];
	const shown = (first: number[]): YearPages => ({
		stated: 22,
		pages: { 0: first, 10: range(11, 20), 20: [21] },
	});
	// The last page is given up on while the first, short with other orders
	// each time, is still asked again.
	for (const first of [range(1, 8), range(2, 9), range(3, 10)]) {
		await h.sync(listPages({ 2024: shown(first) }, visits), [2024]);
	}
	const whole: YearPages = {
		stated: 20,
		pages: { 0: range(1, 10), 10: range(11, 20) },
	};
	for (let n = 0; n < 3; n += 1) {
		await h.sync(listPages({ 2024: whole }, visits), [2024]);
	}
	assert.deepEqual(h.state.shortListPages ?? {}, {});
	assert.equal(h.state.years?.["2024"]?.short_given_up, undefined);
	assert.equal(h.state.years?.["2024"]?.order_count, 20);
});
