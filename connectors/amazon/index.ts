#!/usr/bin/env node

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP Amazon Connector (v0.1.0) — scaffolded 2026-04-19, BLOCKED on 2FA.
 *
 * Uses the shared Playwright persistent profile. Two-level session probe:
 * (1) nav greeting check, (2) deep check by navigating to /your-orders.
 *
 * Port of selectors from ~/code/data-connectors/amazon/amazon-playwright.js
 * (492 lines), cleaned to PDPP semantics:
 *   - No global `page` coupling
 *   - Emits RECORDs per Collection Profile (orders + order_items streams)
 *   - State per year (year-freezing incremental strategy)
 *   - Sequential, humanlike pacing (2s between navigations)
 *
 * Auth: relies on the bootstrapped profile (the owner logs in once via bootstrap).
 * On session expiry, emits INTERACTION kind=manual_action with sign-in URL.
 */

import { isMainModule } from "@pdpp/connector-protocol";
import pRetry, { AbortError } from "p-retry";
import type { BrowserContext, Page } from "playwright";
import {
	AMAZON_LOGIN_FIELDS,
	ensureAmazonSession,
} from "../../packages/polyfill-connectors/src/auto-login/amazon.ts";
import { resolveLoginCredentials } from "../../packages/polyfill-connectors/src/auto-login/login-credentials.ts";
import { connectorDiagnostic } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import {
	type BrowserCollectContext,
	createConnectorFailure,
	type DetailGapMessage,
	emitDetailCoverage,
	type NormalizeTerminalError,
	politeDelay,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	type FingerprintCursor,
	openFingerprintCursor,
	recordFingerprint,
} from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import { moreToCome } from "../../packages/polyfill-connectors/src/more-to-come.ts";
import { notedMissing } from "../../packages/polyfill-connectors/src/noted-missing.ts";
import { walkPagesWithCeiling } from "../../packages/polyfill-connectors/src/page-ceiling.ts";
import { plainStops } from "../../packages/polyfill-connectors/src/plain-stop.ts";
import {
	buildOrderItemRecord,
	buildOrderRecord,
	countOrderCardsWithoutOrderId,
	mergeOrderItems,
	type OrdersListEnd,
	parseAmazonProfileDom,
	parseOrderDate,
	parseOrderDetailDom,
	parseOrdersListDom,
	parseOrdersListEnd,
} from "./parsers.ts";
import { listPageOrderShape, validateRecord } from "./schemas.ts";
import {
	type AmazonStore,
	DEFAULT_AMAZON_STORE,
	orderDetailUrl,
	ordersListUrl,
	ordersUrl,
	resolveAmazonStore,
	signInUrl,
} from "./stores.ts";
import type {
	ListPageDiagnostics,
	ListPageOrder,
	OrderDetail,
} from "./types.ts";

/** The two lists a walk of the order years can send. */
export type OrderKind = "orders" | "order_items";

export interface YearState {
	/** Lists a sync left out while it walked this year. A sync that asks for
	 *  one of them walks the year again, also a frozen one. */
	without?: OrderKind[];
	frozen: boolean;
	/** Empty for a year that is still to be read (again) to the end. */
	last_scraped: string;
	order_count: number;
	/** Set while the year holds an order that could not be read: when a run
	 *  last read the year to the end. The year tried longest ago is next. */
	tried_at?: string;
	/** Rows still unread in a year read to the end. */
	undated_rows?: number;
	/** Consecutive completed old-year walks with the same unread and total counts. */
	undated_syncs?: number;
	/** Unread rows left after the retry limit. The year is read again a month
	 *  later (see `lookAgainAtUnreadRows`), or by a full refresh. */
	undated_given_up?: number;
	/** Orders Amazon counts in this year but a list page did not show, in a
	 *  year read to the end whose short pages are still asked again (see
	 *  `OrdersStateShape.shortListPages`). */
	short_pages?: number;
	/** Orders Amazon counts in this year but never showed, after their page
	 *  was asked the last time and given up on. The year is left alone
	 *  with this said, never recorded as if everything had been seen; a
	 *  full refresh looks again. */
	short_given_up?: number;
	/** Orders of this year on the waiting list at the last save. A version that
	 *  does not keep the list drops it and keeps this: the year is then listed
	 *  again (see `reopenYearsWithLostOrders`). */
	listed_owed?: number;
	/** Listed once more, while both lists are asked for, to find orders saved
	 *  without their items (see `seekOrdersWithoutItems`). */
	seek_items?: true;
}

export interface YearsCursor {
	[year: string]: YearState | undefined;
}

/**
 * One list page that showed fewer orders than Amazon's own count says it
 * holds, kept to be asked again on its own. The walk goes on past it in
 * the sync that finds it, so the later pages are never held back by it;
 * later syncs open only this page, at most `SHORT_LIST_PAGE_LIMIT` short
 * syncs in all, and then it is given up on. `order_ids` are the orders
 * the page showed: they are how the page is found again, because Amazon
 * numbers its pages by position and new orders move the places — a page
 * at the same place showing other orders is another page, and its count
 * starts again. One entry per year and place, removed when the page
 * answers in full or is given up on, so the state does not grow.
 */
export interface ShortListPage {
	/** Orders Amazon counts in the year, as its page last stated. */
	stated_orders: number;
	/** Orders this page holds that it did not show. */
	missing: number;
	/** The order numbers the page showed, in order. */
	order_ids: string[];
	/** Short syncs in a row for this page. At the limit it is given up on. */
	short_syncs: number;
	/** The startIndex of the page. */
	start_index: number;
	/** Cards on the page that could not be read when it was last short. */
	undated_rows: number;
	/** The give-up has been said. Kept while the year is still re-read
	 *  (the current and previous year), so it is not said again for the
	 *  same page; a full answer or changed content removes it. */
	told?: true;
	year: number;
}

export interface OrdersStateShape {
	/** Per-order fingerprint map (keyed by order id), excluding the
	 *  run-clock `fetched_at`. Sibling to `years` in the orders STATE
	 *  cursor. */
	fingerprints?: Record<string, string>;
	/** Order ids whose `order_items` detail has been durably hydrated by a
	 *  prior run, each mapped to the LIST-SURFACE fingerprint (see
	 *  `listSurfaceFingerprint`) observed at hydration time. Sibling to
	 *  `years`/`fingerprints` in the orders STATE cursor (order_items has no
	 *  STATE stream of its own — orders is the parent `state_stream`). Proof
	 *  is "detail durably emitted AND the list surface has not moved since" —
	 *  not permanent: an order whose list row changes (delivery status,
	 *  return/refund becoming visible) invalidates its entry and is
	 *  re-hydrated. NOT pruned, for the same partial-scan reason
	 *  `fingerprints` is not pruned: a frozen year's entries must stay valid
	 *  even though that year is no longer (re)visited. */
	hydratedOrders?: Record<string, string>;
	/** Orders whose `orders` record was sent with its detail page but whose
	 *  items were not all sent (items not asked for, or only some of them),
	 *  mapped to the list-surface fingerprint seen then. */
	enrichedOrders?: Record<string, string>;
	/** The item-price parser epoch (`ITEM_PRICE_EPOCH`) this cursor was last
	 *  written under. Absent: written before item prices were corrected. */
	item_price_epoch?: number;
	/** Where the walk continues a year it has never read to the end, keyed
	 *  by year (see `walkOrderYears`). Absent for a year read to the end. */
	resume?: Record<string, SavedYearResume>;
	/** The Your Orders card of each order whose detail page is still unread,
	 *  keyed by order id. A recovery-only run reads detail pages without
	 *  listing orders; with the saved card it can emit the complete order and
	 *  record it in `hydratedOrders`, so the next walk does not put the order
	 *  back on the waiting list. An entry leaves when its detail is read. */
	waitingOrders?: Record<string, ListPageOrder>;
	/** Waiting orders whose detail page was opened and did not give their
	 *  records: when first, when last, and in how many syncs. */
	waitingFailed?: Record<string, WaitingFailure>;
	/** Waiting orders whose page was a sign-in or check page, and when. They
	 *  are asked after all others. */
	waitingSignIn?: Record<string, string>;
	/** Orders saved without their items were looked for once. */
	itemsSought?: true;
	/** How many times an order's detail page was read and showed fewer items
	 *  than its list card proves, keyed by order id. Absent in a cursor from
	 *  before this was counted: no short read is remembered. At
	 *  `SHORT_DETAIL_READ_LIMIT` the page is taken as it is, so one broken
	 *  page does not cost a request in every sync for ever. */
	shortDetailReads?: Record<string, number>;
	/** List pages kept to be asked again, keyed by `year:start_index`
	 *  (see `ShortListPage`). Absent in a cursor from before this was
	 *  kept, and in one from the first cut-short patch: no page is kept,
	 *  and a saved place in `resume` is read as it stands. */
	shortListPages?: Record<string, ShortListPage>;
	/** The Amazon store (`AmazonStore.id`) the saved years, resume points
	 *  and short pages belong to. Absent in a cursor written before this
	 *  was saved: that position counts as the current store's, so nobody
	 *  reads everything again after the update. */
	store?: string;
	years?: YearsCursor;
}

/**
 * Item-price parser epoch. Whole Foods in-store ("fopo") and grocery
 * ("ufpo") detail pages produced wrong unit prices and counts before item
 * prices were corrected; the regular detail page did not. Hydration evidence
 * written under this epoch is stored with an `ITEM_PRICE_EVIDENCE_PREFIX`
 * and trusted as it is. Evidence without it (an older cursor) is trusted
 * for every order except one whose list card reads as Whole Foods or
 * grocery: that order is read once more into its existing record ids. State
 * does not record which page shape an order came from, so the list card is
 * what identifies it. The list page carries no detail link or store badge,
 * so a grocery order whose card shows none of the cues in `GROCERY_CARD_RE`
 * keeps its earlier prices until that order changes.
 * `reopenYearsForItemPriceReplay` makes the walk list the older years again
 * (without re-reading their ordinary orders).
 */
export const ITEM_PRICE_EPOCH = 1;
const ITEM_PRICE_EVIDENCE_PREFIX = `p${ITEM_PRICE_EPOCH}:`;
/** Marks evidence of items read while `orders` was left out: the `orders`
 *  record of that reading is still to be sent. A version that does not know
 *  the mark reads it as a changed order, and reads the order again. */
const ORDERS_OWED_PREFIX = "orders-owed:";

export function encodeHydrationEvidence(
	listFingerprint: string,
	ordersOwed = false,
): string {
	const evidence = `${ITEM_PRICE_EVIDENCE_PREFIX}${listFingerprint}`;
	return ordersOwed ? `${ORDERS_OWED_PREFIX}${evidence}` : evidence;
}

export function decodeHydrationEvidence(raw: string): {
	currentEpoch: boolean;
	fingerprint: string;
	ordersOwed?: true;
} {
	if (raw.startsWith(ORDERS_OWED_PREFIX)) {
		return {
			...decodeHydrationEvidence(raw.slice(ORDERS_OWED_PREFIX.length)),
			ordersOwed: true,
		};
	}
	return raw.startsWith(ITEM_PRICE_EVIDENCE_PREFIX)
		? {
				currentEpoch: true,
				fingerprint: raw.slice(ITEM_PRICE_EVIDENCE_PREFIX.length),
			}
		: { currentEpoch: false, fingerprint: raw };
}

const GROCERY_CARD_RE =
	/\bwhole\s*foods\b|\bamazon\s*fresh\b|\bgrocer(?:y|ies)\b|\/(?:fopo|uff)\/|ref_?=[^&\s"]*(?:wfm|fresh|uff|ufpo|fopo)/i;

/**
 * A list card that reads as a Whole Foods or grocery order: a link or a
 * status line on the card names Whole Foods, Amazon Fresh or grocery, or goes
 * to a fopo or uff page. Product names are not read, so a "Fresh ..." product
 * does not make an ordinary order look like grocery.
 */
export function isGroceryOrderCard(listOrder: ListPageOrder): boolean {
	const texts = [
		listOrder.deliveryStatus,
		...(listOrder.shipments ?? []).map((shipment) => shipment.status),
		...listOrder.items.map((item) => item.url),
	];
	return texts.some((text) => text != null && GROCERY_CARD_RE.test(text));
}

/** Completed readings of an old year that find the same unread rows before the
 *  year is left alone. */
const UNDATED_ROW_SYNC_LIMIT = 3;
const LOOK_AGAIN_AFTER_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * A year left with rows no run could read is read once more when a month has
 * passed, because a later version may be able to read them. It becomes a year
 * with unread rows again; the same count then leaves it alone for another
 * month.
 */
export function lookAgainAtUnreadRows(
	years: YearsCursor,
	emittedAt: string,
): YearsCursor {
	const next: YearsCursor = { ...years };
	for (const [year, state] of Object.entries(years)) {
		if (!state?.undated_given_up) continue;
		const age = Date.parse(emittedAt) - Date.parse(state.last_scraped);
		// A reading dated after this run comes from a clock that was wrong, so
		// it is no reason to wait.
		if (age >= 0 && age < LOOK_AGAIN_AFTER_MS) continue;
		const { undated_given_up: unread, ...rest } = state;
		next[year] = {
			...rest,
			frozen: false,
			last_scraped: "",
			undated_rows: unread,
			undated_syncs: UNDATED_ROW_SYNC_LIMIT - 1,
		};
	}
	return next;
}

/**
 * On the first run after item prices were corrected, make every year that
 * an earlier run finished listing get listed again, because a frozen or
 * already-collected year is otherwise never listed and its grocery orders
 * would keep their old prices. A reopened year keeps its order count (the
 * proof that Amazon lists orders for it) and loses only `last_scraped` and
 * `frozen`, so the walk reads it like a year it has not read, and it freezes
 * again when it completes. Only an order with older evidence and a grocery
 * card is read in detail; the rest cost list pages only. A cursor already
 * written under the current epoch, or with no older evidence, is unchanged.
 */
export function reopenYearsForItemPriceReplay(
	years: YearsCursor,
	hydratedOrders: ReadonlyMap<string, string>,
	epoch: number | undefined,
): { reopened: number[]; years: YearsCursor } {
	const hasOlderEvidence = [...hydratedOrders.values()].some(
		(raw) => !decodeHydrationEvidence(raw).currentEpoch,
	);
	if (epoch === ITEM_PRICE_EPOCH || !hasOlderEvidence) {
		return { reopened: [], years };
	}
	const reopened: number[] = [];
	const next: YearsCursor = { ...years };
	for (const [year, state] of Object.entries(years)) {
		if (state?.last_scraped) {
			next[year] = { ...state, frozen: false, last_scraped: "" };
			reopened.push(Number(year));
		}
	}
	return { reopened, years: next };
}

/** The prior cursor's `waitingOrders`; an entry that is not a list card is dropped. */
export function readPriorWaitingOrders(
	state: Record<string, unknown>,
): Map<string, ListPageOrder> {
	const raw = ((state.orders ?? {}) as Record<string, unknown>).waitingOrders;
	const out = new Map<string, ListPageOrder>();
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return out;
	}
	for (const [id, value] of Object.entries(raw)) {
		const parsed = listPageOrderShape.safeParse(value);
		if (parsed.success && parsed.data.orderId === id) {
			out.set(id, parsed.data as ListPageOrder);
		}
	}
	return out;
}

/** The prior cursor's `waitingFailed`; a mark of another shape is dropped. */
export function readPriorWaitingFailed(
	state: Record<string, unknown>,
): Map<string, WaitingFailure> {
	const raw = ((state.orders ?? {}) as Record<string, unknown>).waitingFailed;
	const out = new Map<string, WaitingFailure>();
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return out;
	}
	for (const [id, value] of Object.entries(raw)) {
		const mark = (value ?? {}) as Partial<WaitingFailure>;
		if (
			typeof mark.first === "string" &&
			typeof mark.last === "string" &&
			typeof mark.tries === "number" &&
			mark.tries > 0
		) {
			out.set(id, {
				first: mark.first,
				last: mark.last,
				tries: mark.tries,
				...(mark.loaded === true ? { loaded: true as const } : {}),
			});
		}
	}
	return out;
}

/** The prior cursor's `waitingSignIn`. */
export function readPriorWaitingSignIn(
	state: Record<string, unknown>,
): Map<string, string> {
	const raw = ((state.orders ?? {}) as Record<string, unknown>).waitingSignIn;
	return new Map(
		Object.entries(raw && typeof raw === "object" ? raw : {}).filter(
			(entry): entry is [string, string] => typeof entry[1] === "string",
		),
	);
}

/** The list card as it is saved: every field a record or the detail page check
 *  uses, without the ones that say nothing. */
function waitingCard({
	shipments,
	store,
	subscriptionCharge,
	...card
}: ListPageOrder): ListPageOrder {
	return {
		...card,
		...(shipments?.length ? { shipments } : {}),
		...(store ? { store } : {}),
		...(subscriptionCharge ? { subscriptionCharge } : {}),
	};
}

/** A page counts as one Amazon does not load after this many syncs that failed
 *  on it, over at least this long. It is still tried, after all others. */
const STUCK_PAGE_TRIES = 3;
const STUCK_PAGE_MS = 30 * 24 * 60 * 60 * 1000;

function isStuck(mark: WaitingFailure | undefined): boolean {
	return (
		mark !== undefined &&
		mark.tries >= STUCK_PAGE_TRIES &&
		Date.parse(mark.last) - Date.parse(mark.first) >= STUCK_PAGE_MS
	);
}

function noteWaitingSignIn(deps: EmitDeps, orderId: string): void {
	deps.waitingSignIn ??= new Map();
	deps.waitingSignIn.set(orderId, deps.emittedAt);
}

function noteWaitingFailure(
	deps: EmitDeps,
	orderId: string,
	loaded: boolean,
): void {
	deps.waitingFailed ??= new Map();
	const mark = deps.waitingFailed.get(orderId);
	deps.waitingFailed.set(orderId, {
		first: mark?.first ?? deps.emittedAt,
		last: deps.emittedAt,
		tries: (mark?.tries ?? 0) + 1,
		...(loaded ? { loaded } : {}),
	});
}

/** A card of another store's order: its page is not one of this store's. */
function ofThisStore(deps: EmitDeps, order: ListPageOrder): boolean {
	return !(order.store && deps.store && order.store !== deps.store.name);
}

/**
 * The order in which waiting orders are read: never failed first, newest
 * order first, then the one whose failure is oldest, and last the pages that
 * Amazon does not load. Behind all of these: orders whose page was a sign-in or
 * check page, the one asked longest ago first. It never follows the order of
 * the saved object, which a host may change.
 */
export function waitingOrderQueue(
	waiting: ReadonlyMap<string, ListPageOrder>,
	failed: ReadonlyMap<string, WaitingFailure> = new Map(),
	signIn: ReadonlyMap<string, string> = new Map(),
): ListPageOrder[] {
	const key = (order: ListPageOrder) => {
		const mark = failed.get(order.orderId);
		return {
			signIn: signIn.get(order.orderId) ?? "",
			group: mark ? (isStuck(mark) ? 2 : 1) : 0,
			failedAt: mark?.last ?? "",
			date: parseOrderDate(order.orderDateRaw) ?? "",
		};
	};
	return [...waiting.values()].sort((a, b) => {
		const [x, y] = [key(a), key(b)];
		return (
			x.signIn.localeCompare(y.signIn) ||
			x.group - y.group ||
			x.failedAt.localeCompare(y.failedAt) ||
			y.date.localeCompare(x.date) ||
			b.orderId.localeCompare(a.orderId)
		);
	});
}

function waitingPerYear(
	waiting: ReadonlyMap<string, ListPageOrder>,
): Map<string, number> {
	const counts = new Map<string, number>();
	for (const order of waiting.values()) {
		const year = parseOrderDate(order.orderDateRaw)?.slice(0, 4);
		if (year) counts.set(year, (counts.get(year) ?? 0) + 1);
	}
	return counts;
}

/** `entries` (year marks or saved places) with `listed_owed` as `waiting` is now. */
function withListedOwed<T extends { listed_owed?: number } | undefined>(
	entries: Record<string, T>,
	waiting: ReadonlyMap<string, ListPageOrder>,
): Record<string, T> {
	const counts = waitingPerYear(waiting);
	return Object.fromEntries(
		Object.entries(entries).map(([year, entry]) => {
			if (!entry) return [year, entry];
			const { listed_owed: _before, ...rest } = entry;
			const count = counts.get(year);
			return [year, (count ? { ...rest, listed_owed: count } : rest) as T];
		}),
	);
}

/**
 * A year that had orders on the waiting list, and now has none on it, was
 * saved since by a version that does not keep the list: the year is listed
 * again, so those orders are not lost.
 */
export function reopenYearsWithLostOrders(
	position: { years: YearsCursor; resume?: OrdersStateShape["resume"] },
	waiting: ReadonlyMap<string, ListPageOrder>,
): { years: YearsCursor; resume?: OrdersStateShape["resume"] } {
	const counts = waitingPerYear(waiting);
	const years: YearsCursor = { ...position.years };
	const resume = { ...position.resume };
	for (const [year, saved] of Object.entries(years)) {
		if (!saved?.listed_owed || counts.has(year)) continue;
		const { listed_owed: _lost, ...rest } = saved;
		years[year] = {
			...rest,
			without: kindsUnion(saved.without, ["order_items", "orders"]),
		};
	}
	for (const [year, saved] of Object.entries(resume)) {
		if (saved.listed_owed && !counts.has(year)) delete resume[year];
	}
	return { years, ...(position.resume ? { resume } : {}) };
}

/** The orders looked for that have neither their items nor a place in line. */
function unfoundOrders(deps: EmitDeps): string[] {
	return [...(deps.soughtOrders ?? [])].filter(
		(id) => !(deps.hydratedOrders?.has(id) || deps.waitingOrders?.has(id)),
	);
}

/**
 * An earlier version kept no place in line for some orders it saved without
 * their items: those read while `order_items` was left out, and others past the
 * pages of their sync. The first time both lists are asked for, and such an
 * order exists, the closed years are marked to be listed again. The saved place
 * does not say which year an order is of, so `walkOrderYears` looks through
 * them, newest first, until every one is found. An order Amazon no longer lists
 * is looked for that once.
 */
export function seekOrdersWithoutItems(
	saved: OrdersStateShape,
	years: YearsCursor,
	deps: EmitDeps,
): { years: YearsCursor; itemsSought: boolean } {
	const itemsSought = saved.itemsSought === true;
	if (!deps.wantsItems || deps.skipDetail || deps.itemResourcesRestricted) {
		return { years, itemsSought };
	}
	deps.soughtOrders = new Set([
		...Object.keys(saved.fingerprints ?? {}),
		...Object.keys(saved.enrichedOrders ?? {}),
	]);
	// The years are marked only for a sync that reads the line.
	if (!deps.wantsOrders) return { years, itemsSought };
	if (itemsSought || unfoundOrders(deps).length === 0) {
		return { years, itemsSought: true };
	}
	const marked = Object.entries(years).map(([year, entry]) => [
		year,
		entry &&
		entry.order_count > 0 &&
		isYearClosed(Number(year), deps.emittedAt) &&
		!entry.without?.includes("order_items")
			? { ...entry, seek_items: true as const }
			: entry,
	]);
	return { years: Object.fromEntries(marked), itemsSought: true };
}

/** The prior cursor's `shortDetailReads`; a count that is not a positive
 *  whole number is dropped. */
export function readPriorShortDetailReads(
	state: Record<string, unknown>,
): Map<string, number> {
	const raw = ((state.orders ?? {}) as Record<string, unknown>)
		.shortDetailReads;
	const out = new Map<string, number>();
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return out;
	}
	for (const [id, value] of Object.entries(raw)) {
		if (typeof value === "number" && Number.isInteger(value) && value > 0) {
			out.set(id, value);
		}
	}
	return out;
}

/** The prior cursor's `shortListPages`; an entry that is not a kept page
 *  as `ShortListPage` describes is dropped, and its page is simply found
 *  short again when the walk next reads it. */
export function readPriorShortListPages(
	state: Record<string, unknown>,
): Map<string, ShortListPage> {
	const raw = ((state.orders ?? {}) as Record<string, unknown>).shortListPages;
	const out = new Map<string, ShortListPage>();
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return out;
	}
	for (const [key, value] of Object.entries(raw)) {
		if (!value || typeof value !== "object" || Array.isArray(value)) {
			continue;
		}
		const page = value as Record<string, unknown>;
		const whole = (field: string): number | null =>
			typeof page[field] === "number" &&
			Number.isInteger(page[field]) &&
			(page[field] as number) >= 0
				? (page[field] as number)
				: null;
		const year = whole("year");
		const startIndex = whole("start_index");
		const stated = whole("stated_orders");
		const missing = whole("missing");
		const shortSyncs = whole("short_syncs");
		const undated = whole("undated_rows");
		if (
			year === null ||
			startIndex === null ||
			stated === null ||
			missing === null ||
			missing === 0 ||
			shortSyncs === null ||
			shortSyncs === 0 ||
			undated === null ||
			!Array.isArray(page.order_ids) ||
			!page.order_ids.every((id) => typeof id === "string") ||
			key !== `${year}:${startIndex}`
		) {
			continue;
		}
		out.set(key, {
			missing,
			order_ids: page.order_ids as string[],
			short_syncs: shortSyncs,
			stated_orders: stated,
			start_index: startIndex,
			undated_rows: undated,
			...(page.told === true ? { told: true as const } : {}),
			year,
		});
	}
	return out;
}

/** A year the walk stopped in before reading it to the end. */
export interface YearResume {
	/** The order numbers on the last page read. Amazon numbers its pages by
	 *  position: an order that is archived between two runs moves every later
	 *  one, so the next run looks for these before it reads on. */
	last_order_ids: string[];
	/** Orders listed on the pages before `start_index`, read by earlier runs. */
	orders_seen: number;
	/** The `startIndex` of the first list page not read yet. */
	start_index: number;
	/** Rows on those pages whose order date did not parse. */
	undated_rows: number;
	/** Rows of those pages that showed an order an earlier page had shown. */
	repeated_rows?: number;
	/** One of those pages showed nothing else. */
	page_repeated?: true;
	/** Lists those pages were walked without (see `YearState.without`). */
	without?: OrderKind[];
	/** See `YearState.listed_owed`. */
	listed_owed?: number;
}

export interface WaitingFailure {
	first: string;
	last: string;
	tries: number;
	/** The last time, the page loaded and its records were not all saved. */
	loaded?: true;
}

/** A place as it was saved. Up to version 0.2.45 one has no order numbers. */
export type SavedYearResume = Omit<YearResume, "last_order_ids"> &
	Partial<Pick<YearResume, "last_order_ids">>;

/**
 * Parse the prior `orders` STATE cursor's `fingerprints` map. Keyed by the
 * order record `id` (the Amazon order id). The cursor is `{ years,
 * fingerprints }`; `collect()` reads `state.orders.fingerprints`. Legacy
 * cursors (only `{ years }`) decode to an empty map, so the first
 * post-deploy run rebuilds the map and re-emits every re-scraped order
 * exactly once.
 */
function readPriorOrderFingerprints(
	state: Record<string, unknown>,
): Map<string, string> {
	const streamState = (state.orders ?? {}) as Record<string, unknown>;
	const raw = streamState.fingerprints;
	const out = new Map<string, string>();
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return out;
	}
	for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
		if (typeof value === "string" && value.length > 0) {
			out.set(id, value);
		}
	}
	return out;
}

/**
 * Parse the prior `orders` STATE cursor's `hydratedOrders` map into a
 * `Map<orderId, listSurfaceFingerprint>`. Tolerant of every prior shape:
 *
 *   - missing / non-object `hydratedOrders`  -> empty map
 *   - a legacy `hydratedOrderIds: string[]` (pre-fingerprint cursor shape,
 *     no per-order fingerprint recorded)     -> empty map
 *   - an entry whose value is not a non-empty string (missing fingerprint)
 *                                             -> that entry dropped
 *
 * In every tolerant case the order is simply absent from the returned map,
 * which `processListOrder` treats as "unknown list surface" — one honest
 * re-fetch, self-healing from that run onward. This mirrors the same
 * legacy-cursor tolerance `readPriorOrderFingerprints` already applies.
 */
function readPriorHydratedOrders(
	state: Record<string, unknown>,
	field: "enrichedOrders" | "hydratedOrders" = "hydratedOrders",
): Map<string, string> {
	const streamState = (state.orders ?? {}) as Record<string, unknown>;
	const raw = streamState[field];
	const out = new Map<string, string>();
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return out;
	}
	for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
		if (typeof value === "string" && value.length > 0) {
			out.set(id, value);
		}
	}
	return out;
}

type EmptyListPageAction = "abort" | "terminal";

interface EmptyListPageClassification {
	action: EmptyListPageAction;
	reason: string;
}

/**
 * What this connection already knows about the order history OF THE YEAR
 * currently being scraped, threaded explicitly into the otherwise-pure
 * empty-page classifier.
 *
 * `hasPriorOrders` is true when a prior run committed a `years[<year>]`
 * cursor whose `order_count` is greater than zero — the in-connector proof
 * that Amazon once listed orders for this account IN THIS YEAR.
 *
 * PER-YEAR, not per-account, and that is the whole difference from H-E-B.
 * H-E-B's list is one globally reverse-chronological feed, so any committed
 * checkpoint contradicts any empty page. Amazon is year-partitioned: it
 * renders a genuine, year-scoped "Looks like you didn't place an order in
 * 2015." for a year the owner simply did not shop, on an account holding
 * thousands of orders in other years. Account-wide evidence would abort every
 * such year forever and break the incremental year sweep. Only the SAME
 * year's own prior `order_count` can contradict that year's empty page.
 */
export interface PriorOrdersEvidence {
	hasPriorOrders: boolean;
	/** The page before this one was the year's last, by Amazon's own count of
	 *  orders or its switched-off "Next" (see `runYear`). */
	listEndSeen?: boolean;
}

/** Owner-facing message for the one classification whose whole point is to be
 *  read by a person. Says exactly what was observed and what was NOT
 *  concluded: neither selector drift nor a bot block is established, so
 *  neither is named. Stored records are untouched — this connector never
 *  deletes, tombstones, or overwrites on an empty page; it only declines to
 *  advance the year cursor. */
export const AMAZON_EMPTY_AFTER_PRIOR_ORDERS_MESSAGE =
	"Amazon reported no order history for a year in which orders were previously collected. " +
	"Your stored orders are retained and untouched. This run was stopped instead of recording " +
	"an empty history, because a page showing no orders cannot prove those orders are gone.";

// Navigation timeouts + pacing knobs
const NAV_TIMEOUT_MS = 30_000;
const DEEP_PROBE_WAIT_MS = 15_000;
const DETAIL_WAIT_MS = 15_000;
const PAGE_CONTENT_TIMEOUT_MS = 10_000;
export const LIST_PAGE_WAIT_MS = 25_000;
const PAGE_LIMIT = 50;
const START_INDEX_STEP = 10;
const POLITE_DELAY_MS = 300;
/** Pause after each order-detail page: 1.5 to 3 seconds, a person's pace. */
const DETAIL_PACE_MIN_MS = 1500;
const DETAIL_PACE_SPREAD_MS = 1500;
export function detailPaceMs(random: () => number = Math.random): number {
	return DETAIL_PACE_MIN_MS + Math.floor(random() * DETAIL_PACE_SPREAD_MS);
}
const RETRY_MIN_TIMEOUT_MS = 1500;
const RETRY_FACTOR = 2;
const RETRY_COUNT = 2;
// Keep optional detail enrichment comfortably below the controller watchdog;
// recovery-only runs can drain the durable gaps without re-walking the list.
// Live runs open one detail page: the most recent order's, for the shipping address
// and zip code. Every other order comes from the list pages, which is what
// makes a full read fast (live 2026-11-19: a buyer demo needs the order list
// and a current zip in about a minute, not item-level detail per order).
// Recovery-only runs read the rest (AMAZON_RECOVERY_DETAIL_PAGES_PER_RUN).
const AMAZON_DETAIL_PAGES_PER_RUN = 1;
/**
 * Detail pages a run may open on top of that for orders an earlier run read
 * and whose list card has changed since ("Shipped" to "Delivered"). Such an
 * order is only saved again with its detail page, so without pages of its own
 * its status would wait behind every new order. A first run has none.
 */
const AMAZON_CHANGED_ORDER_DETAIL_PAGES_PER_RUN = 5;
/**
 * Detail pages a recovery-only run opens. Such a run reads no order list, so
 * it exists only to work through the orders still waiting for their items; one
 * page per run left hundreds of orders waiting for months. Amazon stopped live
 * runs after about 32 unpaced detail pages in 2 minutes. 20 paced pages take
 * about 90 s, inside the time where detail pages stop
 * (AMAZON_WALK_BUDGET_MS less DETAIL_STOP_BEFORE_DEADLINE_MS). It counts
 * pages, not seconds, so a replay reads the same orders.
 */
export const AMAZON_RECOVERY_DETAIL_PAGES_PER_RUN = 20;
/** Order pages a sync may open for waiting orders on top of its one page (see
 *  `drainWaitingOrders`): as many as for changed orders, so no sync opens more
 *  order pages than one could before. */
export const AMAZON_WAITING_ORDER_PAGES_PER_RUN = 5;
export function detailPagesPerRun(recoveryOnly: boolean): number {
	return recoveryOnly
		? AMAZON_RECOVERY_DETAIL_PAGES_PER_RUN
		: AMAZON_DETAIL_PAGES_PER_RUN;
}
/** Upper bound when a caller sets no per-run limit (tests, other hosts). */
const MAX_DETAIL_ATTEMPTS_PER_RUN = 60;
/**
 * The order walk's budget, in list pages. A demo wants the order list in
 * about 30 seconds, and the host cuts a run off at 14 minutes, sign-in
 * included, losing every record. The walk stops before list page
 * AMAZON_WALK_PAGE_BUDGET + 1 and the run ends with the orders read; the
 * next run continues the year it stopped in (see walkOrderYears).
 *
 * It counts pages, not seconds, so a run's output does not depend on how
 * fast Amazon answered: a replay of the run stops at the same page. A wall
 * clock budget did not: replay feeds the connector the recorded clock
 * values in call order, but sign-in polling reads the clock a number of
 * times that depends on speed, so the walk's reads got other values and
 * replay asked for a list page the recording never loaded
 * (list_page_navigation_failed).
 *
 * 20 pages is 200 orders. Live amazon.ca, 2026-12-02: a list page took 1.1
 * to 2.5 s with its 300 ms pause, and the 30 s budget this replaces read 15
 * to 18 pages, so 20 reads at least as much in about the same time.
 */
export const AMAZON_WALK_PAGE_BUDGET = 20;
/**
 * A safety net for a walk whose pages are very slow: it stops at this wall
 * clock budget even before AMAZON_WALK_PAGE_BUDGET pages, so sign-in plus the
 * walk stays under the host's 14 minute limit. Live 2026-11-19 (amazon.ca):
 * with no budget, sign-in took 2 min, the walk reached 2022 and the run was
 * killed at 14 min with nothing kept. A normal walk ends on the page budget
 * well before this, so it does not decide what a normal run reads. Detail
 * pages stop 10 s before it.
 */
export const AMAZON_WALK_BUDGET_MS = 120_000;
const DETAIL_STOP_BEFORE_DEADLINE_MS = 10_000;
/** True once the walk has read its list-page budget for the run. */
export function walkPagesSpent(
	flags: Pick<RunFlags, "listPagesRead" | "maxListPages">,
): boolean {
	return (
		flags.maxListPages !== undefined &&
		(flags.listPagesRead ?? 0) >= flags.maxListPages
	);
}
export function walkTimeSpent(
	flags: Pick<RunFlags, "walkDeadlineAt">,
	marginMs = 0,
	now: number = Date.now(),
): boolean {
	return (
		flags.walkDeadlineAt !== undefined && now >= flags.walkDeadlineAt - marginMs
	);
}
const MAX_TEMPORARY_DETAIL_FAILURES_PER_RUN = 3;
// Module-scoped regexes (Biome useTopLevelRegex)
const RETRYABLE_ERROR_RE = /timeout|ECONN|ETIMEDOUT|net::|5\d\d/i;
const SIGNIN_URL_RE = /\/ap\/(signin|challenge|mfa)/;
/** Stops part way through the order walk where the orders already read are kept. */
export const AMAZON_MID_WALK_STOP_RE =
	/^amazon_(empty_list_page_(source_auth_or_challenge|empty_first_page_without_terminal_signal|empty_later_page_without_end_signal|selector_drift)|list_page_navigation_failed|list_page_no_orders_shown|list_page_read_failed|list_page_readiness_timeout|walk_page_budget|walk_time_budget)$/;
/** Our own limits: nothing went wrong at Amazon. */
const AMAZON_OWN_LIMIT_RE = /^amazon_walk_(page|time)_budget$/;
/** Amazon's own challenge forms: the character image, CVF and puzzle pages. */
export const AMAZON_CHALLENGE_SELECTOR =
	'form[action*="validateCaptcha"], input#captchacharacters, input[name="cvf_captcha_input"], form.cvf-widget-form-captcha, input#auth-captcha-guess, img#auth-captcha-image, awswaf-captcha, #cvf-aamation-challenge-iframe, [id^="aacb-captcha"]';
/** Amazon's exact challenge wording. Bare words such as "robot" or "captcha"
 * are product names too, so they are not evidence of a challenge. */
export const AMAZON_CHALLENGE_TEXT_PATTERN =
	"(enter|type) the characters (you see|shown|as they are given)|not a robot|unusual traffic|solve this puzzle";
const ORDERS_URL_RE = /\/your-orders|\/order-history/;
const YEAR_VALUE_RE = /year-(\d{4})/;
const DETAIL_URL_RE =
	/\/(?:gp\/your-account|fopo|uff\/your-account)\/order-details/;
export const AMAZON_SESSION_READY_SELECTOR =
	'form[name="signIn"], #orderTypeMenuContainer, #yourOrdersHeader, [data-component="orderCardList"], .your-orders-content-container, #searchOrdersInput, .order-card, .js-order-card';
export const AMAZON_NO_ORDERS_TEXT_PATTERN = String.raw`you have not placed any orders|no orders found|0\s+orders\s+placed\s+in|looks like you didn['’]t place an order in`;
export const LIST_PAGE_READY_SELECTOR =
	'.order-card, .js-order-card, .your-orders-content-container, #yourOrdersHeader, [data-component="orderCardList"], #orderTypeMenuContainer, #searchOrdersInput, #ordersContainer, #no-orders, [class*="no-orders" i]';

/** One order on a list page. */
const LIST_PAGE_ORDER_SELECTOR = "div.order-card, div.js-order-card";
/** Why a list page without orders may only be half loaded. */
const MAY_STILL_LOAD: ReadonlySet<string> = new Set([
	"empty_first_page_without_terminal_signal",
	"empty_later_page_without_end_signal",
	"selector_drift",
]);

export type AmazonDetailGapReason =
	| "retry_exhausted"
	| "temporary_unavailable"
	| "upstream_pressure";

type DetailFailureKind =
	| "deferred_budget"
	| "navigation_retry_exhausted"
	| "parse_missing"
	| "redirected_non_detail"
	| "session_repair_required";

export type DetailFetchResult =
	| { detail: OrderDetail; status: "hydrated" }
	| {
			failureKind: DetailFailureKind;
			reason: AmazonDetailGapReason;
			status: "deferred";
	  }
	| {
			failureKind: DetailFailureKind;
			reason: AmazonDetailGapReason;
			status: "failed";
	  };

/**
 * Connector-neutral recovery class for one Amazon detail-attempt outcome.
 *
 * These are the design-D4 scheduling classes the runtime and owner UI reason
 * about. The connector's job (design D5) is to translate its Amazon-specific
 * failure kinds into this neutral vocabulary so the runtime never sees a local
 * label like `navigation_retry_exhausted` and the owner never sees it as copy.
 * The connector does NOT own the scheduling/quarantine budget that turns a
 * repeated `connector_defect` into a durable terminal gap — that lives in the
 * runtime terminal-gap classifier. This class is the honest signal the runtime
 * consumes; it is emitted on the gap's `detail.class`/`last_error.class`.
 *
 *   - `run_cap_deferred`        — planned blast-radius stop (per-run detail cap
 *                                 or retry budget). Resumable; NOT source
 *                                 pressure.
 *   - `transient_no_progress`   — a transient DOM/parse/navigation failure that
 *                                 made no progress this attempt. Retryable, but
 *                                 the runtime is responsible for escalating
 *                                 repeated no-progress to a connector issue.
 *   - `provider_pressure`       — Amazon rate-limited / throttled the request.
 *                                 Arms the source-pressure cooldown.
 *   - `owner_repair_required`   — the authenticated session is gone (detail
 *                                 request redirected to sign-in/challenge/MFA).
 *                                 The owner must reconnect; retrying is busywork.
 *   - `connector_defect`        — a deterministic parser/navigation defect the
 *                                 connector itself must be fixed for.
 */
export type AmazonRecoveryClass =
	| "run_cap_deferred"
	| "transient_no_progress"
	| "provider_pressure"
	| "owner_repair_required"
	| "connector_defect";

export function reasonForDetailFailure(
	kind: DetailFailureKind,
): AmazonDetailGapReason {
	switch (kind) {
		case "navigation_retry_exhausted":
			return "retry_exhausted";
		case "deferred_budget":
			return "retry_exhausted";
		case "parse_missing":
		case "redirected_non_detail":
		case "session_repair_required":
			return "temporary_unavailable";
		default:
			return "temporary_unavailable";
	}
}

/**
 * Map an Amazon detail failure kind to its connector-neutral recovery class.
 * Pure and exhaustive so the classification can be unit-tested without driving
 * the browser and so a newly added failure kind is a compile error until it is
 * classified.
 *
 * NOTE ON `parse_missing`: a single parse-missing attempt is `transient_no_progress`,
 * not `connector_defect`. Whether *repeated* deterministic no-progress becomes a
 * durable connector defect is a runtime decision (per-item attempt budget +
 * terminal-gap classifier), not a per-attempt connector call. See the recovery
 * governor design D4/D10 and the runtime dependency noted in the change report.
 */
export function classifyAmazonDetailFailure(
	kind: DetailFailureKind,
): AmazonRecoveryClass {
	switch (kind) {
		case "deferred_budget":
			return "run_cap_deferred";
		case "session_repair_required":
			return "owner_repair_required";
		case "navigation_retry_exhausted":
		case "parse_missing":
		case "redirected_non_detail":
			return "transient_no_progress";
		default:
			return "transient_no_progress";
	}
}

function classForDetailFailure(kind: DetailFailureKind): string {
	return classifyAmazonDetailFailure(kind);
}

export async function readPageContentWithin(
	page: Pick<Page, "content">,
	timeoutMs = PAGE_CONTENT_TIMEOUT_MS,
): Promise<string> {
	let timer: ReturnType<typeof setTimeout> | null = null;
	try {
		return await Promise.race([
			page.content(),
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => {
					reject(new Error(`page_content_timeout after ${timeoutMs}ms`));
				}, timeoutMs);
			}),
		]);
	} finally {
		if (timer) {
			clearTimeout(timer);
		}
	}
}

// ─── Session probes ──────────────────────────────────────────────────────

async function deepSessionCheck(
	page: Page,
	store: AmazonStore = DEFAULT_AMAZON_STORE,
): Promise<boolean> {
	await page.goto(ordersUrl(store), {
		waitUntil: "domcontentloaded",
		timeout: NAV_TIMEOUT_MS,
	});
	// Wait for either the orders page to render or a sign-in form (both are
	// valid post-nav states; we branch on them).
	await page
		.locator(AMAZON_SESSION_READY_SELECTOR)
		.first()
		.waitFor({ state: "attached", timeout: DEEP_PROBE_WAIT_MS })
		.catch((cause: unknown) => {
			throw new Error(
				`amazon_session_orders_readiness_timeout after ${String(DEEP_PROBE_WAIT_MS)}ms`,
				{ cause },
			);
		});
	const url = page.url();
	if (SIGNIN_URL_RE.test(url)) {
		return false;
	}
	const loginForm = await page
		.locator('form[name="signIn"]')
		.first()
		.isVisible()
		.catch((): boolean => false);
	if (loginForm) {
		return false;
	}
	return ORDERS_URL_RE.test(url);
}

// ─── Year discovery & pagination ─────────────────────────────────────────

/** The local calendar year of the run's clock (`emittedAt`); not a clock read. */
export function calendarYearOf(emittedAt: string): number {
	return new Date(emittedAt).getFullYear();
}

/**
 * The years Amazon lists, newest first. `failed` is true only when
 * reading the year select AND reading the year links both threw: then
 * no older year was even looked for, so the caller must not claim the
 * whole history was read. The current year is still returned, and
 * still read. One reading throwing while the other finds years, and
 * neither throwing while nothing is found, are not failures.
 */
export async function discoverYears(
	page: Pick<Page, "evaluate">,
	currentYear: number,
): Promise<{ failed: boolean; years: number[] }> {
	// Try select#time-filter first, then link patterns.
	let selectFailed = false;
	const fromSelect = await page
		.evaluate((): string[] => {
			const sel =
				document.querySelector<HTMLSelectElement>("select#time-filter") ||
				document.querySelector<HTMLSelectElement>('select[name="timeFilter"]');
			if (!sel) {
				return [];
			}
			return [...sel.options].map((o) => o.value).filter(Boolean);
		})
		.catch((): string[] => {
			selectFailed = true;
			return [];
		});
	let linksFailed = false;
	const fromLinks = await page
		.evaluate((): string[] => {
			const links = [
				...document.querySelectorAll('a[href*="timeFilter=year-"]'),
			];
			return links
				.map((a) => a.getAttribute("href"))
				.filter((v): v is string => Boolean(v));
		})
		.catch((): string[] => {
			linksFailed = true;
			return [];
		});
	const years = new Set<number>();
	for (const v of [...fromSelect, ...fromLinks]) {
		const m = YEAR_VALUE_RE.exec(v);
		if (m?.[1]) {
			years.add(Number(m[1]));
		}
	}
	if (years.size === 0) {
		years.add(currentYear);
	}
	return {
		failed: selectFailed && linksFailed,
		years: [...years].sort((a, b) => b - a), // newest first
	};
}

/**
 * A sign-in or check page where an order page was asked for. Asked only when
 * no order page came up, so a product name cannot look like a check.
 */
async function showsSignInOrCheckPage(page: Page): Promise<boolean> {
	try {
		if (SIGNIN_URL_RE.test(page.url())) return true;
		for (const selector of ['form[name="signIn"]', AMAZON_CHALLENGE_SELECTOR]) {
			if (await page.locator(selector).first().isVisible()) return true;
		}
		return new RegExp(AMAZON_CHALLENGE_TEXT_PATTERN, "i").test(
			await readPageContentWithin(page),
		);
	} catch {
		return false;
	}
}

// ─── Per-order detail fetch ──────────────────────────────────────────────
// Scrapes /gp/your-account/order-details?orderID=<ID> using Amazon's own
// `data-component` attributes (English-in-code on every locale) rather
// than regexing concatenated innerText. See docs/reference/connector-authoring-guide.md
// §2 for why structure > text.
//
// DOM contract used (stable on Amazon across layouts since ≥2023):
//   [data-component="shippingAddress"]          → recipient + address (clean <ul><li>)
//   [data-component="viewPaymentPlanSummaryWidget"] → payment method
//   [data-component="chargeSummary"]            → Order Summary incl. Grand Total
//   [data-component="purchasedItemsRightGrid"]  → one per item; wraps itemTitle/orderedMerchant/unitPrice
//   [data-component="itemTitle"]                → product name (no cruft)
//   [data-component="orderedMerchant"]          → "Sold by: <seller>"
//   [data-component="unitPrice"]                → "$15.54 $15.54" (accessibility double)
//   [data-component="cancelled"]                → present+non-empty only on cancelled orders
//   .od-item-view-qty span                      → quantity (present only when qty>1)
//   [data-component="itemConnections"]          → cross-sell buttons (EXCLUDED from names)
//
// Fallback path: if no [data-component] attributes exist (hypothetical
// older layouts or post-A/B rollback), return null — the list-page
// record stands alone rather than risking corrupt structural-less parse.
//
// Cancelled orders have [data-component="cancelled"] with "This order has
// been cancelled" text and NO other structural fields. We detect and
// emit status_detail only.
async function fetchOrderDetail(
	page: Page,
	orderId: string,
	store: AmazonStore = DEFAULT_AMAZON_STORE,
): Promise<DetailFetchResult> {
	const url = orderDetailUrl(store, orderId);
	let signInOrCheck = false;

	// Retry transient navigation failures (network, timeout, 5xx) with
	// exponential backoff. AbortError bypasses retries — we use it for the
	// "Amazon redirected us to a non-detail URL" signal. Valid alternate
	// detail surfaces (for example /uff/... order cards) are handled below.
	try {
		await pRetry(
			async (): Promise<void> => {
				await page.goto(url, {
					waitUntil: "domcontentloaded",
					timeout: NAV_TIMEOUT_MS,
				});
				// Wait for the known detail page signatures. waitForSelector replaces
				// `await sleep(800)` — real sync primitive instead of a pacing guess.
				try {
					await page.waitForSelector(
						[
							"#orderDetails",
							'[data-component="cancelled"]',
							"#f3_food_ItemList",
							"#f3_food_WfmInStoreOrderSummary",
							".ufpo-item-list-table",
							"#ufpo-order-status-container",
							".js-order-card",
						].join(", "),
						{
							timeout: DETAIL_WAIT_MS,
							state: "attached",
						},
					);
				} catch (error) {
					signInOrCheck = await showsSignInOrCheckPage(page);
					if (signInOrCheck) throw new AbortError("amazon_detail_check_page");
					throw error;
				}
			},
			{
				retries: RETRY_COUNT,
				minTimeout: RETRY_MIN_TIMEOUT_MS,
				factor: RETRY_FACTOR,
				shouldRetry: ({ error }): boolean =>
					!(error instanceof AbortError) &&
					RETRYABLE_ERROR_RE.test(error.message),
			},
		);
	} catch {
		const failureKind: DetailFailureKind = signInOrCheck
			? "session_repair_required"
			: "navigation_retry_exhausted";
		return {
			failureKind,
			reason: reasonForDetailFailure(failureKind),
			status: "failed",
		};
	}

	try {
		const landedUrl = page.url();
		if (!DETAIL_URL_RE.test(landedUrl)) {
			// A detail request that lands on Amazon's sign-in/challenge/MFA flow is a
			// dead authenticated session, not a transient page miss: retrying it every
			// run is owner busywork. Route it to owner-repair so the run stops churning
			// retryable gaps and the owner is asked to reconnect. A redirect to any
			// OTHER non-detail URL stays a transient no-progress gap.
			const failureKind: DetailFailureKind = SIGNIN_URL_RE.test(landedUrl)
				? "session_repair_required"
				: "redirected_non_detail";
			return {
				failureKind,
				reason: reasonForDetailFailure(failureKind),
				status: "failed",
			};
		}
		const html = await readPageContentWithin(page);
		const detail = parseOrderDetailDom(html, store);
		if (detail) {
			return { detail, status: "hydrated" };
		}
		return {
			failureKind: "parse_missing",
			reason: reasonForDetailFailure("parse_missing"),
			status: "failed",
		};
	} catch {
		return {
			failureKind: "parse_missing",
			reason: reasonForDetailFailure("parse_missing"),
			status: "failed",
		};
	}
}

// ─── collect() helpers ───────────────────────────────────────────────────

export type EmitFn = BrowserCollectContext["emit"];
export type EmitRecordFn = BrowserCollectContext["emitRecord"];
export type CaptureDep = BrowserCollectContext["capture"];

/** Ephemeral per-run flags that cross year boundaries. */
export interface RunFlags {
	detailAttempts: number;
	/** Epoch ms after which the walk opens no more detail pages and no more
	 *  list pages, so the run ends with what it read before the host's run
	 *  deadline cuts it off (and every record with it). Absent: no limit. */
	walkDeadlineAt?: number;
	/** List pages this run has opened, across years. */
	listPagesRead?: number;
	/** The year being walked and what was read of it before the page that the
	 *  walk is about to open; a stop there leaves the year to resume from it. */
	walkPosition?: { resume: YearResume; year: number };
	/** List pages this run may open; absent: no limit. */
	maxListPages?: number | undefined;
	/** Orders this run read from list pages, whether or not they were sent. */
	ordersRead?: number;
	/** Detail pages this run may open; absent: MAX_DETAIL_ATTEMPTS_PER_RUN. */
	maxDetailAttempts?: number;
	/** Orders read before that brought a detail page of their own this run. */
	changedOrderDetailPages?: number;
	/** Orders whose detail page this run opened; none is opened twice. */
	openedOrders?: Set<string>;
	detailCaptured: boolean;
	failedDetailCaptured: boolean;
	/** One-shot budget: at most one mid-run automated session-repair attempt
	 *  per run (see `attemptAutomatedSessionRepair`), regardless of how many
	 *  detail fetches subsequently land on sign-in. Distinct from
	 *  `sessionRepairRequired` — that flag starts `false` and is set `true`
	 *  exactly once, by whichever sign-in bounce reaches it first (there is no
	 *  code path that clears it back to `false` once set); this one is the
	 *  same shape (starts `false`, set `true` at most once) but guards a
	 *  different decision (spend vs. don't-spend the repair attempt, not
	 *  latch vs. don't-latch the terminal state). */
	repairAttempted: boolean;
	/** Set once a detail attempt lands on Amazon's sign-in/challenge flow AND
	 *  either the one-shot repair attempt was ineligible/failed, or the budget
	 *  was already spent by an earlier bounce this run — there is no code path
	 *  that clears this back to `false`, so once set it stays set for the rest
	 *  of the run (a write-once latch, not a flag a successful repair resets).
	 *  The authenticated session is dead for the rest of this run, so
	 *  remaining detail attempts are deferred (a connector-local blast-radius
	 *  stop) rather than hammering sign-in once per order. This is NOT
	 *  cross-run scheduling — the runtime owns whether/when the next run
	 *  retries. */
	sessionRepairRequired: boolean;
	temporaryDetailFailures: number;
}

/**
 * Per-run, order-item detail coverage accumulator.
 *
 * Amazon enumerates the full order list per scraped year BEFORE hydrating any
 * order-detail page, so the set of list-page order ids it processes is a real
 * "considered" denominator (not a gap-only inference). The `order_items` stream
 * is enriched by the per-order detail page (seller, unit_price, item image,
 * detail-only items). When that detail fetch succeeds the order's items are
 * hydrated; when it returns null the list-page items still emit but the detail
 * enrichment is missing — an honest degraded-coverage signal, not silence.
 *
 * Each set holds order ids (globally unique across years), so the accumulator
 * spans every scraped year and is reported once after the year loop:
 *   - `required`  — every order considered for detail hydration (denominator).
 *   - `hydrated`  — orders whose detail page fetched and parsed (numerator).
 *   - `gap`       — orders whose detail fetch was attempted but degraded (null, or deferred by policy).
 */
export interface OrderItemsCoverage {
	gap: string[];
	hydrated: string[];
	required: string[];
}

export function newOrderItemsCoverage(): OrderItemsCoverage {
	return { gap: [], hydrated: [], required: [] };
}

/**
 * Per-run, `orders` list-stream coverage accumulator — a distinct denominator
 * from `OrderItemsCoverage` (that one tracks the `order_items` detail-page
 * enrichment; this one tracks the `orders` list stream itself, so
 * `orders`/`checkpoint_window` can report honest evidence even on a run that
 * skips order_items entirely).
 *
 * Every list-page order the year loop reaches `emitOrderAndItems` for is
 * "considered" (the denominator), whether or not `wantsOrders` is in scope —
 * the list scan enumerated it. An order is "covered" once the connector made
 * a real accounting decision for its `orders` record: either it emitted, or
 * the per-order fingerprint cursor deliberately suppressed a byte-identical
 * re-scrape (still a real decision, not a drop). An order whose date never
 * parses never reaches `emitOrderAndItems`, so it is recorded separately as
 * `dateDropped` — considered, but not covered, since no accounting decision
 * was made for it.
 */
export interface OrdersCoverage {
	considered: string[];
	covered: string[];
	dateDropped: string[];
}

export function newOrdersCoverage(): OrdersCoverage {
	return { considered: [], covered: [], dateDropped: [] };
}

/** An order the list shows but no record was made for: considered, not covered. */
function recordUnreadOrder(deps: EmitDeps, orderId: string): void {
	deps.ordersCoverage?.considered.push(orderId);
	deps.ordersCoverage?.dateDropped.push(orderId);
}

/** The detail-hydration outcome for one considered order. */
export type DetailOutcome = "hydrated" | "gap" | "unaccounted";

/**
 * Classify one order's detail outcome. Policy-deferred orders
 * (PDPP_AMAZON_SKIP_DETAIL=1) are "unaccounted": required but not in any
 * outcome set. Per spec, required_keys absent from outcomes defer the
 * checkpoint. Attempted-but-failed is gap (backed by DETAIL_GAP).
 */
export function classifyDetailOutcome(
	skipDetail: boolean,
	detail: OrderDetail | null,
): DetailOutcome {
	if (skipDetail) {
		return "unaccounted";
	}
	return detail ? "hydrated" : "gap";
}

/**
 * Record one order's detail outcome into the run-level coverage accumulator.
 * Pure aside from mutating the passed accumulator; only the order id (an opaque
 * Amazon order number, already carried in SKIP_RESULT diagnostics) crosses in,
 * never recipient/address/payment fields. Every recorded order joins
 * `required` (the denominator); the outcome decides which numerator/skip set it
 * also joins.
 *
 * Amazon can list one order twice, for example when a new order moves the list
 * by one between two pages. The server ends a sync that names a key twice, so
 * an order counts once, with its best outcome: what was saved stays saved.
 */
export function recordDetailOutcome(
	coverage: OrderItemsCoverage,
	orderId: string,
	outcome: DetailOutcome,
): void {
	if (!coverage.required.includes(orderId)) {
		coverage.required.push(orderId);
	}
	if (coverage.hydrated.includes(orderId)) {
		return;
	}
	const gapAt = coverage.gap.indexOf(orderId);
	if (outcome === "hydrated") {
		coverage.hydrated.push(orderId);
		if (gapAt !== -1) {
			coverage.gap.splice(gapAt, 1);
		}
	} else if (outcome === "gap" && gapAt === -1) {
		coverage.gap.push(orderId);
	}
	// "unaccounted" orders: required but not in hydrated or gap, per spec
}

/**
 * Build the per-order pending DETAIL_GAP for an order whose detail fetch was
 * attempted but came back null (a degraded gap, not a policy skip). The runtime
 * treats `DETAIL_COVERAGE.gap_keys` as a projection only — a `required` key is
 * satisfied at state-commit solely by a hydration, an optional skip, or a
 * durable pending DETAIL_GAP with a matching `record_key`
 * (`assertDetailCoverageSatisfiedBeforeCommit`). Emitting `gap_keys` without the
 * matching DETAIL_GAP would fail an otherwise-successful run at commit, so every
 * gap order MUST carry exactly one pending DETAIL_GAP on `order_items` (the same
 * stream the coverage report describes, so the runtime's
 * `gap.stream === coverage.stream` match holds).
 *
 * Reference-only and redacted: the opaque Amazon order id is the only datum that
 * crosses (it is already the `record_key`/`detail_locator.order_id`); no
 * recipient, address, payment, item title, or item text is carried. `reason`
 * stays redacted but precise enough to distinguish exhausted navigation retries
 * from parse-missing detail pages and connector-budget deferrals.
 */
export function buildOrderDetailGap(
	orderId: string,
	reason: AmazonDetailGapReason = "temporary_unavailable",
	failureKind?: DetailFailureKind | undefined,
	orderDate?: string | undefined,
): DetailGapMessage {
	return {
		type: "DETAIL_GAP",
		stream: "order_items",
		parent_stream: "orders",
		record_key: orderId,
		status: "pending",
		reason,
		retryable: true,
		reference_only: true,
		detail_locator: {
			kind: "amazon.order_detail",
			order_id: orderId,
			...(orderDate ? { order_date: orderDate } : {}),
		},
		...(failureKind
			? {
					detail: { class: classForDetailFailure(failureKind) },
					last_error: { class: classForDetailFailure(failureKind) },
				}
			: {}),
	};
}

function readRecoverableAmazonOrderDetailGap(
	gap: BrowserCollectContext["detailGaps"][number],
): {
	gapId: string;
	orderDate: string;
	orderId: string;
	recordKey: string | number;
} | null {
	if (gap.stream !== "order_items" || gap.status !== "pending") {
		return null;
	}
	const locator = gap.detail_locator;
	if (locator?.kind !== "amazon.order_detail") {
		return null;
	}
	const orderId = locator.order_id;
	const orderDate = locator.order_date;
	if (
		typeof orderId !== "string" ||
		typeof orderDate !== "string" ||
		orderId.length === 0 ||
		orderDate.length === 0
	) {
		return null;
	}
	return {
		gapId: gap.gap_id,
		orderDate,
		orderId,
		recordKey: gap.record_key ?? orderId,
	};
}

/** Injectable override for `attemptAutomatedSessionRepair`'s call to the
 *  real `ensureAmazonSession` — lets tests substitute a fake reauth without
 *  driving the full interactive login flow against a stub Page. Mirrors
 *  the USAA connector's `EmitDeps.reauthenticate` seam. */
export type AmazonReauthFn = (input: {
	context: BrowserContext;
	credentials?: Readonly<Record<string, string | undefined>> | undefined;
	ordersUrl?: string | undefined;
	page: Page;
	signInUrl?: string | undefined;
	sendInteraction: BrowserCollectContext["sendInteraction"];
}) => Promise<boolean>;

/**
 * Attempt exactly one mid-run session repair via `ensureAmazonSession` (or
 * `reauthenticate`, if injected), then retry the exact same order-detail
 * fetch once. Gated to the credentialed (this connection's resolved
 * `AMAZON_USERNAME`/`AMAZON_PASSWORD` pair) automated login path only — `ensureAmazonSession`
 * probes first and no-ops when the session is still live, but its
 * NO-credentials fallback opens an interactive owner hand-off that can
 * block up to 30 minutes and consume an OTP interaction slot; that path
 * stays reserved for `ensureSession` at run start, never triggered
 * speculatively mid-run from here. Returns null (no repair attempted, or
 * credentials absent) so the caller falls through to the existing terminal
 * `session_repair_required` behavior unchanged.
 */
async function attemptAutomatedSessionRepair(
	page: Page,
	context: BrowserContext,
	sendInteraction: BrowserCollectContext["sendInteraction"],
	flags: RunFlags,
	orderId: string,
	reauthenticate: AmazonReauthFn = ensureAmazonSession,
	credentials?: Readonly<Record<string, string | undefined>>,
	store: AmazonStore = DEFAULT_AMAZON_STORE,
): Promise<DetailFetchResult | null> {
	if (flags.repairAttempted) {
		return null;
	}
	flags.repairAttempted = true;
	// Connection-scoped, never ambient. This is a GATE, not a login site: it only
	// decides whether the credentialed repair path is eligible, so an absent pair
	// stays silent here and falls through to `session_repair_required` — the
	// owner-facing naming belongs to `ensureAmazonSession` at run start, which
	// must not be triggered speculatively mid-run (it can block 30 minutes).
	const resolved = resolveLoginCredentials(
		credentials,
		AMAZON_LOGIN_FIELDS,
		"amazon",
	);
	if (resolved.kind === "absent") {
		return null;
	}
	const recovered = await reauthenticate({
		context,
		credentials,
		ordersUrl: ordersUrl(store),
		page,
		sendInteraction,
		signInUrl: signInUrl(store),
	}).catch((): boolean => false);
	if (!recovered) {
		return null;
	}
	return fetchOrderDetail(page, orderId, store);
}

async function resolveOrderDetail(
	page: Page,
	context: BrowserContext | undefined,
	sendInteraction: BrowserCollectContext["sendInteraction"] | undefined,
	flags: RunFlags,
	orderId: string,
	reauthenticate?: AmazonReauthFn,
	credentials?: Readonly<Record<string, string | undefined>>,
	store: AmazonStore = DEFAULT_AMAZON_STORE,
): Promise<DetailFetchResult> {
	if (flags.sessionRepairRequired) {
		// The session died earlier this run and the one-shot automated repair
		// (if eligible) already failed or was never eligible. Do not touch the
		// browser again — the gap re-defers as owner-repair so the owner is
		// asked to reconnect instead of the run hammering sign-in once per
		// remaining order.
		return Promise.resolve({
			failureKind: "session_repair_required",
			reason: reasonForDetailFailure("session_repair_required"),
			status: "deferred",
		});
	}
	if (
		flags.detailAttempts >=
			(flags.maxDetailAttempts ?? MAX_DETAIL_ATTEMPTS_PER_RUN) ||
		walkTimeSpent(flags, DETAIL_STOP_BEFORE_DEADLINE_MS)
	) {
		return Promise.resolve({
			failureKind: "deferred_budget",
			reason: reasonForDetailFailure("deferred_budget"),
			status: "deferred",
		});
	}
	if (flags.temporaryDetailFailures >= MAX_TEMPORARY_DETAIL_FAILURES_PER_RUN) {
		return Promise.resolve({
			failureKind: "deferred_budget",
			reason: reasonForDetailFailure("deferred_budget"),
			status: "deferred",
		});
	}
	flags.detailAttempts += 1;
	const result = await fetchOrderDetail(page, orderId, store);
	if (
		!(
			result.status === "failed" &&
			result.failureKind === "session_repair_required" &&
			context &&
			sendInteraction
		)
	) {
		return result;
	}
	const repaired = await attemptAutomatedSessionRepair(
		page,
		context,
		sendInteraction,
		flags,
		orderId,
		reauthenticate ?? ensureAmazonSession,
		credentials,
		store,
	);
	return repaired ?? result;
}

/**
 * Fold one detail-attempt outcome into the per-run flags. Kept in one place so
 * the forward walk and the recovery loop escalate identically:
 *   - a navigation-retry-exhausted failure ratchets the transient no-progress
 *     count toward the per-run temporary-failure cap;
 *   - a session-repair-required failure latches the run into owner-repair so no
 *     further detail attempt touches the browser (blast-radius stop; the runtime
 *     still owns the cross-run retry decision).
 * `deferred` outcomes (already gated by flags) never re-ratchet.
 */
function recordDetailFailureFlags(
	flags: RunFlags,
	result: DetailFetchResult,
): void {
	if (result.status === "deferred") {
		return;
	}
	if (
		result.status === "failed" &&
		result.failureKind === "navigation_retry_exhausted"
	) {
		flags.temporaryDetailFailures += 1;
	}
	if (
		result.status === "failed" &&
		result.failureKind === "session_repair_required"
	) {
		flags.sessionRepairRequired = true;
	}
}

async function captureFailedDetailOnce(
	capture: CaptureDep,
	page: Page,
	flags: RunFlags,
	result: Extract<DetailFetchResult, { status: "failed" }>,
): Promise<void> {
	if (!capture || flags.failedDetailCaptured) {
		return;
	}
	await capture.captureDom(page, `order-detail-failed-${result.failureKind}`);
	flags.failedDetailCaptured = true;
}

export interface AmazonDetailRecoveryDeps {
	capture: CaptureDep;
	/** Threaded through to `resolveOrderDetail`'s mid-run session-repair
	 *  attempt. Optional so legacy callers/tests that don't exercise the
	 *  repair path can omit it — see `EmitDeps.context`. */
	context?: BrowserContext | undefined;
	/** This connection's resolved sign-in pair, threaded to the mid-run repair
	 *  gate. Optional for the same reason as `context`. */
	credentials?: Readonly<Record<string, string | undefined>> | undefined;
	detailGaps: readonly BrowserCollectContext["detailGaps"][number][];
	emit: EmitFn;
	emitRecord: EmitRecordFn;
	isRecordSelected?: BrowserCollectContext["isRecordSelected"] | undefined;
	/** Test-only override for `attemptAutomatedSessionRepair`'s reauth call.
	 *  Production callers omit it (falls back to the real `ensureAmazonSession`). */
	reauthenticate?: AmazonReauthFn | undefined;
	requestDetailGapPage?:
		| BrowserCollectContext["requestDetailGapPage"]
		| undefined;
	sendInteraction?: BrowserCollectContext["sendInteraction"] | undefined;
	/** The forward walk's deps. An order whose list card was saved (see
	 *  `OrdersStateShape.waitingOrders`) is emitted through them exactly as the
	 *  walk emits it. Without a saved card only its items are emitted. */
	orderDeps?: EmitDeps | undefined;
	/** The Amazon store this run reads (see stores.ts). Default: amazon.com. */
	store?: AmazonStore | undefined;
}

/** Newest orders first, so a run that cannot read them all reads the recent ones. */
function newestOrderFirst(
	gaps: readonly BrowserCollectContext["detailGaps"][number][],
): BrowserCollectContext["detailGaps"][number][] {
	const dateOf = (gap: BrowserCollectContext["detailGaps"][number]): string =>
		readRecoverableAmazonOrderDetailGap(gap)?.orderDate ?? "";
	return [...gaps].sort((a, b) => dateOf(b).localeCompare(dateOf(a)));
}

/**
 * Emit one recovered order: complete when its list card was saved, else its
 * items. True when every item the run's scope selects was emitted; false
 * leaves the order waiting, because an acknowledged gap is not retried.
 */
async function emitRecoveredOrder(
	deps: AmazonDetailRecoveryDeps,
	orderId: string,
	orderDate: string,
	detail: OrderDetail,
): Promise<boolean> {
	const listOrder = deps.orderDeps?.waitingOrders?.get(orderId);
	if (deps.orderDeps && listOrder) {
		// The accounting the forward walk reports: nothing required when the
		// scope excludes every item, "hydrated" when all the others were emitted.
		const coverage = newOrderItemsCoverage();
		await emitOrderAndItems(
			{ ...deps.orderDeps, orderItemsCoverage: coverage },
			listOrder,
			detail,
			orderDate,
		);
		return coverage.hydrated.length === coverage.required.length;
	}
	let complete = true;
	for (const item of detail.items) {
		const record = buildOrderItemRecord(orderId, orderDate, item);
		// First: an item that was not chosen is settled, whatever its shape.
		if (deps.isRecordSelected?.("order_items", record) === false) continue;
		if (
			typeof record.id !== "string" ||
			!record.id ||
			!validateRecord("order_items", record).ok
		) {
			complete = false;
			continue;
		}
		let emitted = false;
		await deps.emitRecord("order_items", record, {
			beforeEmit: async () => {
				emitted = true;
			},
		});
		complete = complete && emitted;
	}
	return complete;
}

/** Its items were sent from its page, and nothing of it waits or is owed. */
function isReadInFull(deps: EmitDeps | undefined, orderId: string): boolean {
	const held = deps?.hydratedOrders?.get(orderId);
	if (!held || deps?.waitingOrders?.has(orderId)) return false;
	const { currentEpoch, ordersOwed } = decodeHydrationEvidence(held);
	return currentEpoch && !ordersOwed;
}

async function recoverPendingOrderItemDetailGapPage(
	page: Page,
	deps: AmazonDetailRecoveryDeps,
	flags: RunFlags,
	gaps: readonly BrowserCollectContext["detailGaps"][number][],
): Promise<{ recovered: number; reDeferred: number; skipped: number }> {
	let recovered = 0;
	let reDeferred = 0;
	let skipped = 0;
	// Sent after the loop: the server hands out the order that was tried longest
	// ago first, so a refused order must be noted later than the ones postponed.
	const refusedOrders: DetailGapMessage[] = [];
	for (const gap of newestOrderFirst(gaps)) {
		const locator = readRecoverableAmazonOrderDetailGap(gap);
		if (!locator) {
			if (gap.stream === "order_items" && gap.status === "pending") {
				skipped += 1;
			}
			continue;
		}
		// Read since the gap was made, by a later list walk or from the waiting
		// list. Reading it again without its card would blank what the card
		// alone says, as a refunded shipment does.
		if (isReadInFull(deps.orderDeps, locator.orderId)) {
			await deps.emit({
				type: "DETAIL_GAP_RECOVERED",
				reference_only: true,
				gap_id: locator.gapId,
				stream: "order_items",
				record_key: locator.recordKey,
			});
			recovered += 1;
			continue;
		}
		const attemptsBefore = flags.detailAttempts;
		const result = await resolveOrderDetail(
			page,
			deps.context,
			deps.sendInteraction,
			flags,
			locator.orderId,
			deps.reauthenticate,
			deps.credentials,
			deps.store,
		);
		// The forward walk's pace; a run's last page needs no pause after it.
		if (
			flags.detailAttempts > attemptsBefore &&
			flags.detailAttempts < (flags.maxDetailAttempts ?? 0)
		) {
			await politeDelay(detailPaceMs());
		}
		if (result.status === "hydrated") {
			const complete = await emitRecoveredOrder(
				deps,
				locator.orderId,
				locator.orderDate,
				result.detail,
			);
			if (!complete) {
				// Keep the gap, and say so: the server counts the try.
				refusedOrders.push(
					buildOrderDetailGap(
						locator.orderId,
						"temporary_unavailable",
						undefined,
						locator.orderDate,
					),
				);
				reDeferred += 1;
				continue;
			}
			await deps.emit({
				type: "DETAIL_GAP_RECOVERED",
				reference_only: true,
				gap_id: locator.gapId,
				stream: "order_items",
				record_key: locator.recordKey,
			});
			recovered += 1;
			continue;
		}
		recordDetailFailureFlags(flags, result);
		if (result.status === "failed") {
			await captureFailedDetailOnce(deps.capture, page, flags, result);
		}
		await deps.emit(
			buildOrderDetailGap(
				locator.orderId,
				result.reason,
				result.failureKind,
				locator.orderDate,
			),
		);
		reDeferred += 1;
	}
	for (const notice of refusedOrders) await deps.emit(notice);
	return { recovered, reDeferred, skipped };
}

export async function recoverPendingOrderItemDetailGaps(
	page: Page,
	deps: AmazonDetailRecoveryDeps,
	flags: RunFlags,
): Promise<{ recovered: number; stoppedWithPending: boolean }> {
	let recovered = 0;
	let gaps = deps.detailGaps;
	while (gaps.length > 0) {
		const result = await recoverPendingOrderItemDetailGapPage(
			page,
			deps,
			flags,
			gaps,
		);
		recovered += result.recovered;
		if (!deps.requestDetailGapPage) {
			return {
				recovered,
				stoppedWithPending: result.reDeferred + result.skipped > 0,
			};
		}
		if (result.recovered === 0 && result.reDeferred + result.skipped > 0) {
			return { recovered, stoppedWithPending: true };
		}
		gaps = await deps.requestDetailGapPage({ streams: ["order_items"] });
	}
	return { recovered, stoppedWithPending: false };
}

export async function recoverPendingOrderItemDetailGapsBeforeForwardRun(
	page: Page,
	deps: AmazonDetailRecoveryDeps,
	flags: RunFlags,
	options: { recoveryOnly?: boolean; wantsItems: boolean },
): Promise<{
	recovered: number;
	stoppedWithPending: boolean;
	suppressForward: boolean;
}> {
	if (!options.wantsItems) {
		return {
			recovered: 0,
			stoppedWithPending: false,
			suppressForward: options.recoveryOnly === true,
		};
	}
	// A spent detail budget never skips the list walk: the order list comes
	// from list pages, and only a recovery-only run skips it.
	const recovery = await recoverPendingOrderItemDetailGaps(page, deps, flags);
	return {
		...recovery,
		suppressForward: options.recoveryOnly === true,
	};
}

/**
 * Emit the run-level `order_items` DETAIL_COVERAGE once after the year loop,
 * using the shared `emitDetailCoverage` helper. The detail stream described is
 * `order_items` (enriched by the per-order detail page); its cursor is anchored
 * by the `orders` list stream (`state_stream`). The caller (`collect()`) only
 * reaches this call site once the `for (const year of years)` sweep has run to
 * completion without throwing — a thrown error aborts the whole collect() call
 * before this line — so `coverage.required.length === 0` here always means
 * "the year sweep completed and considered zero orders across every in-scope
 * year," never "the sweep never ran." Always emits when the caller invokes it
 * (order_items in scope) — including that zero-required steady-state case
 * (considered: 0, covered: 0, empty key sets) — so a run that legitimately
 * swept its denominator to zero stays measured instead of silently
 * unreported. Reuses DETAIL_COVERAGE as a reference-only projection; it is
 * not promoted to portable protocol.
 */
export async function emitOrderItemsCoverage(
	deps: EmitDeps,
	coverage: OrderItemsCoverage,
): Promise<void> {
	await emitDetailCoverage(deps, {
		stream: "order_items",
		stateStream: "orders",
		requiredKeys: coverage.required,
		hydratedKeys: coverage.hydrated,
		gapKeys: coverage.gap,
		considered: coverage.required.length,
		covered: coverage.hydrated.length,
	});
}

/**
 * Emit the run-level `orders` DETAIL_COVERAGE once after the year loop, using
 * the shared `emitDetailCoverage` helper self-referentially (`stream` and
 * `stateStream` both `"orders"` — there is no separate detail-hydration phase
 * for the list stream itself, so `requiredKeys`/`hydratedKeys` stay empty and
 * the denominator/numerator live entirely in `considered`/`covered`, mirroring
 * the pattern used for USAA's `inbox_messages` and GitHub's `declareListConsidered`
 * streams). Always emits when the caller invokes it (orders in scope) —
 * including a zero-considered steady-state run — for the same reason
 * `emitOrderItemsCoverage` always emits: a completed sweep that considered
 * zero orders is a real measured zero, not silence.
 */
export async function emitOrdersCoverage(
	deps: EmitDeps,
	coverage: OrdersCoverage,
): Promise<void> {
	considerOwedOrders(deps, coverage);
	await emitDetailCoverage(deps, {
		stream: "orders",
		stateStream: "orders",
		requiredKeys: [],
		hydratedKeys: [],
		considered: coverage.considered.length,
		covered: coverage.covered.length,
	});
}

/**
 * Emit the `profile` singleton from the current page's account nav bar — no
 * extra navigation, since the session probe already lands on
 * `/your-orders/orders`, which carries the same nav bar as every other
 * signed-in Amazon page. Best-effort per D4: a name or Prime status the nav
 * bar does not clearly show comes back null, never guessed, and a page-read
 * failure degrades to a SKIP_RESULT instead of failing the whole run
 * (profile is not required).
 */
export async function collectAmazonProfile(
	page: Pick<Page, "content">,
	deps: Pick<EmitDeps, "emit" | "emitRecord">,
	store: AmazonStore = DEFAULT_AMAZON_STORE,
): Promise<void> {
	let html: string;
	try {
		html = await readPageContentWithin(page);
	} catch (error) {
		await deps.emit({
			type: "SKIP_RESULT",
			stream: "profile",
			reason: "profile_page_read_failed",
			message:
				"Could not read the current page to extract the account profile.",
			diagnostics: {
				error_class:
					error instanceof Error ? error.constructor.name : "unknown",
			},
		});
		await emitDetailCoverage(deps, {
			stream: "profile",
			stateStream: "profile",
			requiredKeys: [],
			hydratedKeys: [],
			considered: 1,
			covered: 0,
		});
		return;
	}
	const record = parseAmazonProfileDom(html, store);
	const covered = validateRecord("profile", record).ok ? 1 : 0;
	await deps.emitRecord("profile", record);
	await emitDetailCoverage(deps, {
		stream: "profile",
		stateStream: "profile",
		requiredKeys: [],
		hydratedKeys: [],
		considered: 1,
		covered,
	});
}

/** Per-run dependencies threaded through processListOrder → emitOrderAndItems. */
export interface EmitDeps {
	capture: CaptureDep;
	/** Threaded through to `resolveOrderDetail`'s mid-run session-repair
	 *  attempt (see `attemptAutomatedSessionRepair`). Optional so legacy
	 *  callers/tests that don't exercise the repair path can omit it — when
	 *  absent, a sign-in bounce falls straight through to the existing
	 *  terminal `session_repair_required` behavior, unchanged from before
	 *  this fix. */
	context?: BrowserContext | undefined;
	/** This connection's resolved sign-in pair, threaded to the mid-run repair
	 *  gate. Optional for the same reason as `context`. */
	credentials?: Readonly<Record<string, string | undefined>> | undefined;
	emit: EmitFn;
	emitRecord: EmitRecordFn;
	emittedAt: string;
	/** Order ids known to have a durably-hydrated `order_items` detail, mapped
	 *  to the list-surface fingerprint (see `listSurfaceFingerprint`) observed
	 *  at hydration time. Seeded from the PRIOR run's STATE cursor and mutated
	 *  in place as THIS run hydrates more orders (see
	 *  `readPriorHydratedOrders`). Proof is "hydrated AND the list surface has
	 *  not moved since" — an order whose list row changes is treated as
	 *  not-yet-hydrated and re-fetched. The current year is never frozen
	 *  (orders are ongoing), so every unfrozen year is re-listed on every run;
	 *  without this map `processListOrder` would re-attempt detail hydration
	 *  for every already-covered, unchanged order every run, burning the
	 *  per-run detail-attempt budget on repeat work instead of reaching
	 *  genuinely new orders. Optional so legacy callers/tests that don't
	 *  exercise the skip path can omit it. */
	hydratedOrders?: Map<string, string> | undefined;
	/** Order ids whose `orders` record was sent with its detail page while
	 *  their items were not all sent, mapped to the list-surface fingerprint
	 *  (see `OrdersStateShape.enrichedOrders`). */
	enrichedOrders?: Map<string, string> | undefined;
	/** Run-level `order_items` detail coverage accumulator. Optional so legacy
	 *  callers/tests that only exercise emit ordering can omit it; when present,
	 *  processListOrder records each considered order's detail outcome here and
	 *  collect() emits one DETAIL_COVERAGE after the year loop. */
	orderItemsCoverage?: OrderItemsCoverage | undefined;
	isRecordSelected?: BrowserCollectContext["isRecordSelected"] | undefined;
	itemResourcesRestricted?: boolean | undefined;
	/** Run-level `orders` list-stream coverage accumulator. Optional so legacy
	 *  callers/tests that only exercise emit ordering can omit it; when present,
	 *  processListOrder records each considered order's list-accounting outcome
	 *  here and collect() emits one self-referential DETAIL_COVERAGE after the
	 *  year loop. */
	ordersCoverage?: OrdersCoverage | undefined;
	/** Per-order fingerprint cursor (excludes the run-clock `fetched_at`).
	 *  Shared across all years for the whole orders stream because order ids
	 *  are globally unique. Optional so legacy callers/tests emit
	 *  unconditionally. */
	ordersFingerprintCursor?: FingerprintCursor | undefined;
	progress: BrowserCollectContext["progress"];
	/** Test-only override for `attemptAutomatedSessionRepair`'s reauth call.
	 *  Production callers omit it (falls back to the real `ensureAmazonSession`). */
	reauthenticate?: AmazonReauthFn | undefined;
	/** Threaded through to `resolveOrderDetail`'s mid-run session-repair
	 *  attempt alongside `context`. Optional for the same reason. */
	sendInteraction?: BrowserCollectContext["sendInteraction"] | undefined;
	skipDetail: boolean;
	/** The Amazon store this run reads (see stores.ts). Default: amazon.com. */
	store?: AmazonStore | undefined;
	/** List cards of orders whose detail is still unread (see
	 *  `OrdersStateShape.waitingOrders`); mutated in place like
	 *  `hydratedOrders`. */
	waitingOrders?: Map<string, ListPageOrder> | undefined;
	/** Failed pages of waiting orders (see `OrdersStateShape.waitingFailed`);
	 *  mutated in place like `waitingOrders`. */
	waitingFailed?: Map<string, WaitingFailure> | undefined;
	/** See `OrdersStateShape.waitingSignIn`; kept like `waitingFailed`. */
	waitingSignIn?: Map<string, string> | undefined;
	/** The orders saved before this sync, while items are looked for. */
	soughtOrders?: Set<string> | undefined;
	/** Short detail reads per order (see `OrdersStateShape.shortDetailReads`);
	 *  mutated in place like `waitingOrders`. */
	shortDetailReads?: Map<string, number> | undefined;
	/** List pages kept to be asked again (see
	 *  `OrdersStateShape.shortListPages`); mutated in place like
	 *  `shortDetailReads`. `walkOrderYears` seeds it from the prior
	 *  cursor when the caller did not. */
	shortListPages?: Map<string, ShortListPage> | undefined;
	/** Save the position now, because a kept page's count changed: a run
	 *  stopped after this keeps the count it saved. Set by
	 *  `walkOrderYears`, which owns the cursor. */
	persistShortListPages?: (() => Promise<void>) | undefined;
	/** This run is a full refresh: it looks again at every year, also one
	 *  given up on, and no kept count carries into it. */
	fullRefresh?: boolean | undefined;
	/** The app's own rules for a missing-items notice: see `notedMissing`. */
	collectionMode?: BrowserCollectContext["collectionMode"] | undefined;
	replacesLists?: boolean | undefined;
	wantsItems: boolean;
	wantsOrders: boolean;
}

/** Short detail reads of one order before its page is taken as it is. */
export const SHORT_DETAIL_READ_LIMIT = 3;

/**
 * Whether a detail page was cut short: it shows fewer items than the list
 * card proves the order holds. The card proves the ASINs on its item titles
 * and in its shipments; a detail page that never rendered some of them, or
 * rendered no item at all for an order whose card shows items, is not the
 * whole order. A cancelled order's page holds no items on purpose, and a
 * page with as many items as the card proves (their ASINs unread) is not
 * called short on a guess.
 */
export function detailPageCutShort(
	listOrder: ListPageOrder,
	detail: OrderDetail,
): boolean {
	if (detail.status_detail === "This order has been cancelled") {
		return false;
	}
	const proven = new Set<string>();
	for (const item of listOrder.items) {
		if (item.asin) proven.add(item.asin);
	}
	for (const shipment of listOrder.shipments ?? []) {
		for (const asin of shipment.asins) proven.add(asin);
	}
	if (detail.items.length === 0) {
		return proven.size > 0 || listOrder.items.length > 0;
	}
	if (detail.items.length >= proven.size) {
		return false;
	}
	const shown = new Set(detail.items.map((item) => item.asin).filter(Boolean));
	return [...proven].some((asin) => !shown.has(asin));
}

/**
 * What `emitOrderAndItems` did with one order. `accepted` is the old
 * answer: every requested record was taken (or already stored
 * unchanged). `refused` is its own signal: a requested order or item
 * record failed validation, so the run reports it
 * (`shape_check_failed`) and the year must count the order like a row
 * that could not be read. An order the person left out and a detail
 * page cut short are not refused: neither sets it.
 */
export interface EmitOrderOutcome {
	accepted: boolean;
	refused: boolean;
}

/** Emit the order record + per-item records for a single list-page order.
 *
 * The invariants this enforces:
 *   1. The order record emits BEFORE its item records (so downstream
 *      readers see the parent-child relationship in order).
 *   2. Items emit in mergeOrderItems() order — list-page items first,
 *      detail-only items appended — which is the dedup + enrichment
 *      order consumers depend on.
 *   3. Streams disabled via scope (wantsOrders/wantsItems) emit nothing;
 *      the other stream still flows.
 * Regressing any of these is a real bug; integration.test.ts covers them.
 */
export async function emitOrderAndItems(
	deps: EmitDeps,
	listOrder: ListPageOrder,
	detail: OrderDetail | null,
	orderDate: string,
): Promise<EmitOrderOutcome> {
	let refused = false;
	let itemsAccepted =
		typeof listOrder.orderId === "string" && listOrder.orderId.length > 0;
	let itemsSettled = false;
	let itemsRequired = true;
	try {
		let allEmitted = itemsAccepted;
		let orderEmitted = false;
		const orderRecord = buildOrderRecord(
			listOrder,
			detail,
			orderDate,
			deps.emittedAt,
		);
		if (deps.wantsOrders) {
			const excluded = isLegitimatelyExcluded(deps, "orders", orderRecord);
			if (!excluded && isRefusedRecord(deps, "orders", orderRecord)) {
				refused = true;
			}
			if (!excluded) deps.ordersCoverage?.considered.push(listOrder.orderId);
			const unchanged =
				!excluded &&
				validateRecord("orders", orderRecord).ok &&
				deps.ordersFingerprintCursor?.priorFingerprint(orderRecord.id) ===
					recordFingerprint(orderRecord, ["fetched_at"]);
			let emitted = unchanged;
			if (!unchanged && !excluded) {
				// beforeEmit runs only after SDK selection and validation. Fulfilment
				// proves local emission, not durable host acceptance.
				await deps.emitRecord("orders", orderRecord, {
					beforeEmit: async () => {
						emitted = true;
					},
				});
			}
			allEmitted = emitted;
			orderEmitted = emitted;
			if (emitted) deps.ordersCoverage?.covered.push(listOrder.orderId);
		}
		if (deps.wantsItems) {
			const merged = mergeOrderItems(listOrder, detail);
			// A parser/merge shortfall is not a complete local baseline either.
			if (detail && merged.length < detail.items.length) {
				allEmitted = false;
				itemsAccepted = false;
			}
			let emittedItems = 0;
			let excludedItems = 0;
			for (const item of merged) {
				const record = buildOrderItemRecord(listOrder.orderId, orderDate, item);
				if (
					listOrder.orderId &&
					isLegitimatelyExcluded(deps, "order_items", record)
				) {
					excludedItems += 1;
					allEmitted = false; // Do not cache a partial-scope bundle globally.
					continue;
				}
				if (isRefusedRecord(deps, "order_items", record)) refused = true;
				let emitted = false;
				await deps.emitRecord("order_items", record, {
					beforeEmit: async () => {
						emitted = true;
					},
				});
				if (emitted) emittedItems += 1;
				else {
					allEmitted = false;
					itemsAccepted = false;
				}
			}
			itemsRequired =
				merged.length === 0 ||
				excludedItems < merged.length ||
				(detail !== null && merged.length < detail.items.length);
			await emitItemCountReconciliation(
				deps,
				detail,
				emittedItems + excludedItems,
			);
			itemsSettled = true;
		}
		// Do not mutate either retry baseline until the whole requested bundle
		// has passed the local emitter. On throw/rejection the prior state survives.
		allEmitted = allEmitted && itemsAccepted;
		if (allEmitted && deps.wantsOrders) {
			deps.ordersFingerprintCursor?.shouldEmit(orderRecord);
		}
		if (detail) {
			const listFingerprint = listSurfaceFingerprint(
				listOrder,
				orderDate,
				deps.emittedAt,
			);
			// A detail page cut short is not recorded as read in full: what it
			// showed is stored above, the order stays waiting, and a later sync
			// reads the page again — a limited number of times, after which
			// the page is taken as it is.
			const cutShort = deps.wantsItems && detailPageCutShort(listOrder, detail);
			const shortReads = cutShort
				? (deps.shortDetailReads?.get(listOrder.orderId) ?? 0) + 1
				: 0;
			if (cutShort && shortReads < SHORT_DETAIL_READ_LIMIT) {
				deps.shortDetailReads ??= new Map();
				deps.shortDetailReads.set(listOrder.orderId, shortReads);
				deps.waitingOrders?.set(listOrder.orderId, waitingCard(listOrder));
				itemsAccepted = false;
				allEmitted = false;
				connectorDiagnostic("amazon", "detail_page_cut_short", {
					short_reads: shortReads,
				});
			} else if (allEmitted && deps.wantsItems) {
				deps.shortDetailReads?.delete(listOrder.orderId);
				deps.waitingOrders?.delete(listOrder.orderId);
				// Items read while `orders` is left out: that record is owed,
				// unless an earlier sync sent it for this same list card.
				const ordersOwed =
					!deps.wantsOrders &&
					deps.enrichedOrders?.get(listOrder.orderId) !== listFingerprint;
				deps.hydratedOrders?.set(
					listOrder.orderId,
					encodeHydrationEvidence(listFingerprint, ordersOwed),
				);
				deps.enrichedOrders?.delete(listOrder.orderId);
			} else if (orderEmitted) {
				if (cutShort) deps.shortDetailReads?.delete(listOrder.orderId);
				deps.enrichedOrders?.set(listOrder.orderId, listFingerprint);
				// The record is sent now, so the items' evidence owes it no more.
				const held = deps.hydratedOrders?.get(listOrder.orderId);
				const evidence = held ? decodeHydrationEvidence(held) : null;
				if (evidence?.ordersOwed) {
					// Its items were sent before, so nothing of this order waits now,
					// unless its card changed since and items are left out here.
					if (deps.wantsItems || evidence.fingerprint === listFingerprint) {
						deps.waitingOrders?.delete(listOrder.orderId);
					}
					deps.hydratedOrders?.set(
						listOrder.orderId,
						encodeHydrationEvidence(evidence.fingerprint),
					);
				}
			}
		}
		return { accepted: allEmitted, refused };
	} finally {
		if (detail && deps.wantsItems && deps.orderItemsCoverage && itemsRequired) {
			recordDetailOutcome(
				deps.orderItemsCoverage,
				listOrder.orderId,
				itemsSettled && itemsAccepted ? "hydrated" : "unaccounted",
			);
		}
	}
}

/** Selection is not validation: missing identities/schema failures remain debt. */
function isLegitimatelyExcluded(
	deps: EmitDeps,
	stream: string,
	record: Parameters<BrowserCollectContext["emitRecord"]>[1],
): boolean {
	return (
		typeof record.id === "string" &&
		record.id.length > 0 &&
		validateRecord(stream, record).ok &&
		deps.isRecordSelected?.(stream, record) === false
	);
}

/**
 * Whether validation refuses this record. A record the person left out
 * is not refused, even when it would also fail validation: the runtime
 * sets it aside by selection before it ever validates, and reports no
 * `shape_check_failed` for it.
 */
function isRefusedRecord(
	deps: EmitDeps,
	stream: string,
	record: Parameters<BrowserCollectContext["emitRecord"]>[1],
): boolean {
	return (
		!validateRecord(stream, record).ok &&
		deps.isRecordSelected?.(stream, record) !== false
	);
}

/**
 * Reconcile the items we emitted against the count the order page asserted, and
 * report a shortfall rather than letting it pass.
 *
 * The denominator is measured at the parse boundary — `detail.items` is what
 * the order-detail page listed, counted before the merge and independently of
 * what `mergeOrderItems` decided to emit. Deduplication across the two surfaces
 * means the merged list should never be SHORTER than the detail page's own
 * list; if it is, an item the page showed us did not survive into a record.
 *
 * Only runs when a detail page was actually fetched. Without it there is no
 * assertion to reconcile against — `resolveItemCount` reports null for exactly
 * that case, and inventing a denominator from the list card would fabricate a
 * shortfall on every 3+ item order (the list card renders no item titles once
 * Amazon collapses them behind "+N more items").
 */
async function emitItemCountReconciliation(
	deps: EmitDeps,
	detail: OrderDetail | null,
	emittedItemCount: number,
): Promise<void> {
	const declared = detail?.items?.length;
	if (declared === undefined || emittedItemCount >= declared) {
		return;
	}
	connectorDiagnostic("amazon", "item_count_shortfall", {
		declared_items: declared,
		emitted_items: emittedItemCount,
	});
	await deps.emit({
		type: "PROGRESS",
		stream: "order_items",
		message: `An order lists ${declared} items but we could only save ${emittedItemCount}`,
	});
}

/** What one list page holds. */
export interface ListPageRead extends OrdersListEnd {
	orders: ListPageOrder[];
	/** Order cards on the page that gave no usable order. */
	unreadableCards: number;
	/** Amazon's own count says this page holds more orders than it showed,
	 *  even after waiting and reading it once more. The orders shown are
	 *  stored, the walk goes on past it, and the page is kept to be asked
	 *  again on its own (see `ShortListPage`). */
	cutShort?: boolean;
}

/**
 * Whether a list page shows fewer order cards than Amazon's own count
 * above the list says this page holds. Cards that cannot be read count:
 * they were shown. A year that really has fewer orders says so in that
 * count, and a last page that is not full holds only the remainder, so
 * neither is cut short. Without Amazon's count nothing is claimed.
 */
export function listPageCutShort(
	read: ListPageRead,
	startIndex: number,
): boolean {
	if (read.statedOrders === null || read.statedOrders <= startIndex) {
		return false;
	}
	const expected = Math.min(START_INDEX_STEP, read.statedOrders - startIndex);
	return read.orders.length + read.unreadableCards < expected;
}

/** Short syncs of one list page before it is taken as it is. */
export const SHORT_LIST_PAGE_LIMIT = 3;

export function shortListPageKey(year: number, startIndex: number): string {
	return `${year}:${startIndex}`;
}

/**
 * Take one list page's answer into the kept pages. A page found short is
 * kept, or counted one short sync more when it is the same page as last
 * time: same stated count and the same orders shown, in the same order.
 * Other orders at the same place are another page — new orders move the
 * places — so its count starts again and the old entry is replaced, not
 * added to. A page that answers in full, with every order on it taken,
 * clears what was kept for its place. A page already given up on and
 * said is left as it is while it stays the same, so the give-up is not
 * said again. Returns whether the kept pages changed, so the caller can
 * save the position at once. Only a page that was read and showed orders
 * reaches here: a refused page, or one with no list at all, is not a
 * short sync and does not count.
 */
export function noteShortListPage(
	deps: EmitDeps,
	year: number,
	startIndex: number,
	read: ListPageRead,
	undatedRows: number,
	processedAll: boolean,
	countThisSync: boolean,
): boolean {
	deps.shortListPages ??= new Map();
	const key = shortListPageKey(year, startIndex);
	const prior = deps.shortListPages.get(key);
	if (!read.cutShort) {
		if (prior && processedAll && read.statedOrders !== null) {
			deps.shortListPages.delete(key);
			return true;
		}
		return false;
	}
	const stated = read.statedOrders ?? prior?.stated_orders ?? 0;
	const shownIds = read.orders.map((order) => order.orderId);
	const samePage =
		prior !== undefined &&
		prior.stated_orders === stated &&
		prior.order_ids.length === shownIds.length &&
		prior.order_ids.every((id, index) => id === shownIds[index]);
	if (samePage && prior.short_syncs >= SHORT_LIST_PAGE_LIMIT) {
		return false;
	}
	if (!countThisSync && samePage) {
		return false;
	}
	const expected = Math.min(START_INDEX_STEP, stated - startIndex);
	deps.shortListPages.set(key, {
		missing: Math.max(1, expected - read.orders.length - read.unreadableCards),
		order_ids: shownIds,
		short_syncs: samePage ? prior.short_syncs + 1 : 1,
		stated_orders: stated,
		start_index: startIndex,
		undated_rows: undatedRows,
		year,
	});
	connectorDiagnostic("amazon", "list_page_cut_short", {
		missing: expected - read.orders.length - read.unreadableCards,
		short_syncs: samePage ? prior.short_syncs + 1 : 1,
		start_index: startIndex,
		year,
	});
	return true;
}

/** What a year's kept pages still owe, and what was given up on. */
export interface ShortPageTotals {
	/** Missing orders on pages still asked again. */
	pendingMissing: number;
	/** Pages still asked again. */
	pendingPages: number;
	/** Missing orders given up on and not yet said. */
	givenUpMissing: number;
	/** Missing orders given up on in all, said or not. */
	givenUpTotal: number;
	/** Amazon's stated count for the year, from a kept page. */
	statedOrders: number | null;
}

export function shortPageTotals(
	pages: ReadonlyMap<string, ShortListPage> | undefined,
	year: number,
): ShortPageTotals {
	const totals: ShortPageTotals = {
		givenUpMissing: 0,
		givenUpTotal: 0,
		pendingMissing: 0,
		pendingPages: 0,
		statedOrders: null,
	};
	for (const page of pages?.values() ?? []) {
		if (page.year !== year) continue;
		totals.statedOrders = Math.max(
			totals.statedOrders ?? 0,
			page.stated_orders,
		);
		if (page.short_syncs >= SHORT_LIST_PAGE_LIMIT) {
			totals.givenUpTotal += page.missing;
			if (!page.told) totals.givenUpMissing += page.missing;
		} else {
			totals.pendingMissing += page.missing;
			totals.pendingPages += 1;
		}
	}
	return totals;
}

/**
 * Read the page's order cards. A card without an order number, or whose
 * values fail the shape-check, is counted and not reported as a SKIP_RESULT:
 * DataConnect saves no position for a stream with a plain one, so a single
 * such card would make every run of a long history read the same pages again.
 * `runYear` counts it like an order whose date cannot be read, so the person
 * is told and the year is read again.
 */
function extractAndShapeCheckOrders(
	html: string,
	store: AmazonStore,
): ListPageRead {
	const withoutOrderId = countOrderCardsWithoutOrderId(html);
	const orders: ListPageOrder[] = [];
	const failedFields = new Set<string>();
	let failedShape = 0;
	for (const r of parseOrdersListDom(html, store)) {
		const parsed = listPageOrderShape.safeParse(r);
		if (parsed.success) {
			orders.push(parsed.data as ListPageOrder);
			continue;
		}
		failedShape += 1;
		for (const issue of parsed.error.issues) {
			failedFields.add(issue.path.join("."));
		}
	}
	const unreadableCards = withoutOrderId + failedShape;
	if (unreadableCards > 0) {
		connectorDiagnostic("amazon", "order_cards_not_readable", {
			without_order_id: withoutOrderId,
			failed_shape_check: failedShape,
			failed_fields: [...failedFields].join(","),
		});
	}
	return { ...parseOrdersListEnd(html), orders, unreadableCards };
}

/**
 * Empty-page diagnostic branch: distinguish "no more orders" from
 * "our selectors missed the DOM". Emits SKIP_RESULT with drift details
 * when the page clearly has order-like elements but our selectors matched
 * nothing. The page itself is only kept when fixture capture is on
 * (`capture`): it shows names, addresses and orders.
 *
 * Returns true at the end of a year and throws at any other stop. While `waited`
 * is false, a page that may only be half loaded returns false and reports nothing.
 */
async function reportEmptyPageDiagnostics(
	page: Page,
	capture: CaptureDep,
	year: number,
	startIndex: number,
	emit: EmitFn,
	priorOrdersEvidence: PriorOrdersEvidence,
	store: AmazonStore,
	waited: boolean,
): Promise<boolean> {
	let diag: ListPageDiagnostics;
	try {
		diag = await page.evaluate(
			({
				challengeSelector,
				challengeTextPattern,
				noOrdersTextPattern,
			}): ListPageDiagnostics => {
				// biome-ignore-start lint/performance/useTopLevelRegex: runs in browser context (page.evaluate); module-scoped regexes in Node cannot cross the bridge.
				const CHALLENGE_TEXT_RE = new RegExp(challengeTextPattern, "i");
				const NO_ORDERS_RE = new RegExp(noOrdersTextPattern, "i");
				const ZERO_COUNT_RE = /^0(?!\d)/;
				const WS = /\s+/g;
				// biome-ignore-end lint/performance/useTopLevelRegex: runs in browser context (page.evaluate); module-scoped regexes in Node cannot cross the bridge.
				return {
					url: location.href,
					title: document.title,
					order_cards: document.querySelectorAll(
						"div.order-card, div.js-order-card",
					).length,
					any_card: document.querySelectorAll(
						'[class*="order" i][class*="card" i]',
					).length,
					any_order_header: document.querySelectorAll(
						'[class*="order" i][class*="header" i]',
					).length,
					// Only a sign-in form the person could see. Amazon's header account
					// menu carries a hidden form[name="signIn"] on ordinary pages, and an
					// empty last page of a year ("0 orders") read as a lost sign-in
					// (live 2026-11-19, amazon.ca: every run stopped after 2026).
					sign_in_form: [
						...document.querySelectorAll<HTMLFormElement>(
							'form[name="signIn"]',
						),
					].some((form) => {
						const rect = form.getBoundingClientRect();
						const style = getComputedStyle(form);
						return (
							rect.width > 0 &&
							rect.height > 0 &&
							style.visibility !== "hidden" &&
							style.display !== "none" &&
							form.closest("[hidden],[aria-hidden='true']") === null
						);
					}),
					// A challenge is Amazon's own challenge form or its exact wording.
					// Never a bare word: an empty year's "Buy it again" carousel can
					// list a product named "Robot ..." or "CAPTCHA ...".
					captcha: (
						Boolean(document.querySelector(challengeSelector)) ||
						CHALLENGE_TEXT_RE.test(document.body?.innerText || "")
					).toString(),
					// The order count Amazon prints above the list ("0 orders placed
					// in 2019", "0 Bestellungen aufgegeben in") is a terminal signal in
					// every store's language; the empty-state copy is English only.
					no_orders_text: (
						NO_ORDERS_RE.test(document.body?.innerText || "") ||
						ZERO_COUNT_RE.test(
							(document.querySelector(".num-orders")?.textContent || "").trim(),
						)
					).toString(),
					body_preview: (document.body?.innerText || "")
						.replace(WS, " ")
						.slice(0, 240),
				};
			},
			{
				challengeSelector: AMAZON_CHALLENGE_SELECTOR,
				challengeTextPattern: AMAZON_CHALLENGE_TEXT_PATTERN,
				noOrdersTextPattern: AMAZON_NO_ORDERS_TEXT_PATTERN,
			},
		);
	} catch (error) {
		await emit({
			type: "SKIP_RESULT",
			stream: "orders",
			reason: "renderer_diagnostics_failed",
			message: `Amazon year ${year} startIndex=${startIndex}: renderer diagnostics failed; refusing to advance the cursor.`,
			diagnostics: {
				error_class: error instanceof Error ? "Error" : "unknown",
			},
		});
		throw new Error("amazon_empty_list_page_renderer_diagnostics_failed", {
			cause: error,
		});
	}
	const classification = classifyEmptyListPageDiagnostics(
		diag,
		startIndex,
		priorOrdersEvidence,
	);
	// Structural facts only (no page text, title or query): which signal made
	// this page empty, so a stop in production says what Amazon showed.
	connectorDiagnostic("amazon", "empty_list_page", {
		reason: classification.reason,
		action: classification.action,
		year,
		start_index: startIndex,
		captcha: diag.captcha,
		sign_in_form: diag.sign_in_form,
		signin_url: SIGNIN_URL_RE.test(diag.url),
		url_path: safeUrlPath(diag.url),
		order_cards: diag.order_cards,
		any_card: diag.any_card,
		no_orders_text: diag.no_orders_text,
	});
	if (classification.action === "terminal") {
		return true;
	}
	if (!waited && MAY_STILL_LOAD.has(classification.reason)) {
		return false;
	}
	if (classification.reason === "source_auth_or_challenge") {
		await emit({
			type: "PROGRESS",
			stream: "orders",
			message: `Amazon year ${year}: sign-in or CAPTCHA challenge detected on ${store.name}; manual action required to continue`,
		});
	}
	if (diag && classification.reason === "selector_drift") {
		await capture?.captureDom(page, `orders-list-drift-${year}-${startIndex}`);
		await emit({
			type: "SKIP_RESULT",
			stream: "orders",
			reason: "selector_drift",
			message: `Year ${year} startIndex=${startIndex}: order containers visible on page but .order-card/.js-order-card selector matched 0.`,
			diagnostics: redactAmazonListPageDiagnostics(diag),
		});
	} else if (classification.reason === "empty_later_page_without_end_signal") {
		// The walk stops here and says so itself ("amazon_stopped_early"), so this
		// only names the page. A second skip would say the same thing twice.
		await emit({
			type: "PROGRESS",
			stream: "orders",
			message: `Amazon showed a page of your ${year} orders without any order on it, so the list is not at its end. The next sync reads it again`,
		});
	} else {
		await emit({
			type: "SKIP_RESULT",
			stream: "orders",
			reason: classification.reason,
			message:
				classification.reason === "amazon_empty_history_after_prior_orders"
					? AMAZON_EMPTY_AFTER_PRIOR_ORDERS_MESSAGE
					: `Year ${year} startIndex=${startIndex}: empty Amazon list page is not a proven terminal page; refusing to advance the cursor.`,
			diagnostics: diag
				? {
						...redactAmazonListPageDiagnostics(diag),
						has_prior_orders: priorOrdersEvidence.hasPriorOrders,
						year,
					}
				: { missing_diagnostics: true },
		});
	}
	const code = `amazon_empty_list_page_${classification.reason}`;
	if (classification.reason === "source_auth_or_challenge") {
		throw createConnectorFailure(code, code, {
			retryable: false,
			recoveryHint: { action: "refresh_credentials", retryable: false },
		});
	}
	throw new Error(code);
}

/** The path of a URL with ids masked, never its query or host. */
export function safeUrlPath(url: string): string {
	try {
		return new URL(url).pathname
			.split("/")
			.slice(0, 5)
			.map((segment) =>
				/\d/.test(segment) || segment.length >= 16 ? ":id" : segment,
			)
			.join("/");
	} catch {
		return "";
	}
}

/** Browser text, titles, and URLs are useful for local classification but are
 * not durable connector evidence. Keep only structural facts in SKIP_RESULT. */
export function redactAmazonListPageDiagnostics(
	diag: ListPageDiagnostics,
): ListPageDiagnostics {
	return { ...diag, body_preview: "", title: "", url: "" };
}

export function classifyEmptyListPageDiagnostics(
	diag: ListPageDiagnostics | null,
	startIndex: number,
	priorOrdersEvidence: PriorOrdersEvidence = { hasPriorOrders: false },
): EmptyListPageClassification {
	if (!diag) {
		return { action: "abort", reason: "renderer_diagnostics_failed" };
	}
	const captcha = diag.captcha === "true";
	if (diag.sign_in_form || captcha || SIGNIN_URL_RE.test(diag.url)) {
		return { action: "abort", reason: "source_auth_or_challenge" };
	}
	if (
		(diag.any_card > 0 || diag.any_order_header > 0) &&
		diag.order_cards === 0
	) {
		return { action: "abort", reason: "selector_drift" };
	}
	// A year that has already yielded orders can never prove itself empty.
	// `hasPriorOrders` is this connection's own prior `years[<year>].order_count`
	// for the SAME year being scraped — durable evidence that Amazon previously
	// listed orders there — threaded in explicitly by `scrapeListPage` rather
	// than read from ambient state, so this branch stays pure and unit-testable.
	//
	// Without this check, a year holding hundreds of stored orders could finish
	// as {action:"terminal", reason:"no_orders_text"}, letting the run advance
	// the year cursor and report covered:0/considered:0 — replacing a measured
	// coverage claim with a fabricated proven-zero. The two causes are
	// indistinguishable from the page alone: Amazon may have purged the history
	// upstream (making our stored copy the only copy), or the page may render
	// empty for a degraded session. So the run fails loudly and lets a human
	// decide, rather than guessing.
	//
	// Scoped to `startIndex === 0` because only the FIRST page of a year makes
	// the claim "this year is empty". A later page coming back empty is the
	// ordinary end of a year that plainly did yield orders — the rows preceding it
	// were just collected on this very run — and must keep falling through to
	// the checks below.
	//
	// Ordering: BELOW the auth/challenge and selector-drift checks (an
	// established block or a real markup change is the more specific and more
	// actionable diagnosis, and must not be relabelled), and ABOVE the
	// `no_orders_text` branch, so Amazon's own empty-state copy cannot
	// short-circuit past it.
	if (
		startIndex === 0 &&
		diag.no_orders_text === "true" &&
		priorOrdersEvidence.hasPriorOrders
	) {
		return {
			action: "abort",
			reason: "amazon_empty_history_after_prior_orders",
		};
	}
	if (diag.no_orders_text === "true") {
		return { action: "terminal", reason: "no_orders_text" };
	}
	// A later page needs a sign of the end as much as the first one does: Amazon
	// can show the top of a page before the orders on it, and an older year that
	// ended there is not opened again.
	if (startIndex > 0 && priorOrdersEvidence.listEndSeen) {
		return { action: "terminal", reason: "pagination_exhausted" };
	}
	if (startIndex > 0) {
		return {
			action: "abort",
			reason: "empty_later_page_without_end_signal",
		};
	}
	return {
		action: "abort",
		reason: "empty_first_page_without_terminal_signal",
	};
}

/**
 * Navigate to one list-page URL for `year` at `startIndex`, wait for the
 * list signal, optionally capture a fixture, and return the shape-checked
 * orders. A page with no order card at all emits drift diagnostics first.
 */
export async function scrapeListPage(
	page: Page,
	capture: CaptureDep,
	year: number,
	startIndex: number,
	emit: EmitFn,
	priorOrdersEvidence: PriorOrdersEvidence = { hasPriorOrders: false },
	store: AmazonStore = DEFAULT_AMAZON_STORE,
): Promise<ListPageRead> {
	const url = ordersListUrl(store, year, startIndex);
	try {
		await page.goto(url, {
			waitUntil: "domcontentloaded",
			timeout: NAV_TIMEOUT_MS,
		});
	} catch (error) {
		await emit({
			type: "SKIP_RESULT",
			stream: "orders",
			reason: "list_page_navigation_failed",
			message:
				"Amazon list-page navigation failed; refusing to reuse the previous page as current data.",
			diagnostics: {
				error_class:
					error instanceof Error ? error.constructor.name : "unknown",
			},
		});
		throw new Error("amazon_list_page_navigation_failed", { cause: error });
	}
	// Wait for a bounded list-page signal before reading the DOM. The selector
	// spans old card selectors, the current signed-in container/search control,
	// the shared list wrapper, and explicit empty states.
	try {
		await page
			.locator(LIST_PAGE_READY_SELECTOR)
			.first()
			.waitFor({ state: "attached", timeout: LIST_PAGE_WAIT_MS });
	} catch (error) {
		await emit({
			type: "SKIP_RESULT",
			stream: "orders",
			reason: "list_page_readiness_timeout",
			message:
				"Amazon order list did not render a recognized order or empty-history signal before the bounded wait expired.",
			diagnostics: {
				start_index: startIndex,
				timeout_ms: LIST_PAGE_WAIT_MS,
				year,
			},
		});
		throw new Error("amazon_list_page_readiness_timeout", { cause: error });
	}
	// Fixture capture: one list-page snapshot per year (page 1 only).
	if (capture && startIndex === 0) {
		await capture.captureDom(page, `orders-list-${year}`);
	}
	// A page that was not read is not a page without orders: on a later page
	// that would end the year here, and an older year is never opened again.
	const readOrders = async (): Promise<ListPageRead> => {
		try {
			return extractAndShapeCheckOrders(
				await readPageContentWithin(page),
				store,
			);
		} catch (error) {
			await emit({
				type: "SKIP_RESULT",
				stream: "orders",
				reason: "list_page_read_failed",
				message: `Amazon year ${year}: an order page loaded but could not be read; the orders on it and after it are not collected yet.`,
				diagnostics: {
					error_class:
						error instanceof Error ? error.constructor.name : "unknown",
					start_index: startIndex,
					year,
				},
			});
			throw new Error("amazon_list_page_read_failed", { cause: error });
		}
	};
	const endsHere = (waited: boolean): Promise<boolean> =>
		reportEmptyPageDiagnostics(
			page,
			capture,
			year,
			startIndex,
			emit,
			priorOrdersEvidence,
			store,
			waited,
		);
	const hasNoOrders = (list: ListPageRead): boolean =>
		list.orders.length === 0 && list.unreadableCards === 0;

	let read = await readOrders();
	if (!hasNoOrders(read) && listPageCutShort(read, startIndex)) {
		// The header rendered before every card did: wait for the last card
		// Amazon's count promises on this page, then read the page once more.
		const expected = Math.min(
			START_INDEX_STEP,
			(read.statedOrders ?? startIndex) - startIndex,
		);
		const cards = page.locator(LIST_PAGE_ORDER_SELECTOR);
		const lastCard =
			typeof cards.nth === "function" ? cards.nth(expected - 1) : cards.first();
		await lastCard
			.waitFor({ state: "attached", timeout: LIST_PAGE_WAIT_MS })
			.catch(() => undefined);
		read = await readOrders();
		if (listPageCutShort(read, startIndex)) {
			read = { ...read, cutShort: true };
		}
	}
	if (hasNoOrders(read) && !(await endsHere(false))) {
		// Amazon can show the top of the page first: give the orders time.
		await page
			.locator(LIST_PAGE_ORDER_SELECTOR)
			.first()
			.waitFor({ state: "attached", timeout: LIST_PAGE_WAIT_MS })
			.catch(() => undefined);
		read = await readOrders();
		if (hasNoOrders(read)) await endsHere(true);
	}
	return read;
}

/**
 * Fetch the order detail page (if enabled), capture one detail fixture
 * per run, and emit the order + item records.
 */
/**
 * Returns `false` when the order row was dropped because its order date could
 * not be parsed, or when validation refused its order or an item record
 * (caller counts both for a per-year summary, so the year is tried again
 * and never frozen). Returns `true`
 * when the order was processed. We never emit the raw order id here — only the
 * count crosses into operator-visible evidence.
 */
interface ListOrderDetailResolution {
	detail: OrderDetail | null;
	detailFailureKind: DetailFailureKind | null;
	detailGapReason: AmazonDetailGapReason;
}

/**
 * The fingerprint of everything the LIST page alone can prove about an
 * order — computed the same way as an enriched `orders` record but with
 * `detail: null`, so detail-only fields (recipient, payment, status_detail,
 * gift/digital flags) are excluded and only list-observable fields
 * (delivery status, list total, list item count) participate. Comparing
 * this against the fingerprint recorded at hydration time is the change
 * trigger: if the list surface has not moved, the prior enriched detail is
 * still valid; if it has (delivery progressed, a return appeared), the
 * order must be re-hydrated.
 */
export function listSurfaceFingerprint(
	listOrder: ListPageOrder,
	orderDate: string,
	emittedAt: string,
): string {
	// The number of titles shown, not `item_count`: that is null when the card
	// hides items, and using it here would make every such order read as changed.
	return recordFingerprint(
		{
			...buildOrderRecord(listOrder, null, orderDate, emittedAt),
			item_count: listOrder.items.length || null,
		},
		["fetched_at"],
	);
}

/**
 * Resolve one list-page order's detail (or record why it did not resolve),
 * honoring the explicit `skipDetail` policy. Extracted from `processListOrder`
 * to keep that function's branching within the cognitive-complexity budget.
 * Callers that already know the order is already-hydrated-and-unchanged
 * return early before reaching this function (see `processListOrder`).
 */
async function resolveDetailForListOrder(
	page: Page,
	deps: EmitDeps,
	flags: RunFlags,
	listOrder: ListPageOrder,
): Promise<ListOrderDetailResolution> {
	const resolution: ListOrderDetailResolution = {
		detail: null,
		detailFailureKind: null,
		detailGapReason: "temporary_unavailable",
	};
	if (deps.skipDetail) {
		return resolution;
	}
	const result = await resolveOrderDetail(
		page,
		deps.context,
		deps.sendInteraction,
		flags,
		listOrder.orderId,
		deps.reauthenticate,
		deps.credentials,
		deps.store,
	);
	if (result.status === "hydrated") {
		resolution.detail = result.detail;
		return resolution;
	}
	resolution.detailGapReason = result.reason;
	resolution.detailFailureKind = result.failureKind;
	recordDetailFailureFlags(flags, result);
	if (result.status === "failed") {
		await captureFailedDetailOnce(deps.capture, page, flags, result);
	}
	return resolution;
}

/** The answer for a page this sync leaves for the queue. */
const QUEUED_DETAIL: ListOrderDetailResolution = {
	detail: null,
	detailFailureKind: "deferred_budget",
	detailGapReason: "retry_exhausted",
};

/** A sync that asks for `orders` saves the waiting list, and reads from it. */
function drainsWaitingOrders(deps: EmitDeps): boolean {
	return (
		deps.wantsOrders && !deps.skipDetail && deps.waitingOrders !== undefined
	);
}

/**
 * Read waiting orders with the order pages this sync has left: up to
 * AMAZON_WAITING_ORDER_PAGES_PER_RUN more than the one page of every sync. It
 * stops at once at a sign-in or check page. True when a page was opened.
 */
export async function drainWaitingOrders(
	page: Page,
	deps: EmitDeps,
	flags: RunFlags,
	pace: (ms: number) => Promise<void> = politeDelay,
): Promise<boolean> {
	const waiting = deps.waitingOrders;
	if (!(waiting && drainsWaitingOrders(deps))) return false;
	// With items left out, or only some of them chosen, only the orders whose
	// own record is owed are read.
	const wantsItems = deps.wantsItems && !deps.itemResourcesRestricted;
	const queue = waitingOrderQueue(
		waiting,
		deps.waitingFailed,
		deps.waitingSignIn,
	).filter(
		(order) =>
			!flags.openedOrders?.has(order.orderId) &&
			ofThisStore(deps, order) &&
			(wantsItems || isRecordOwed(deps, order.orderId)),
	);
	flags.maxDetailAttempts =
		AMAZON_DETAIL_PAGES_PER_RUN + AMAZON_WAITING_ORDER_PAGES_PER_RUN;
	const coverage = wantsItems ? deps.orderItemsCoverage : undefined;
	let opened = false;
	for (const listOrder of queue) {
		const orderDate = parseOrderDate(listOrder.orderDateRaw);
		if (!orderDate) continue;
		const attemptsBefore = flags.detailAttempts;
		const { detail, detailGapReason, detailFailureKind } =
			await resolveDetailForListOrder(page, deps, flags, listOrder);
		// No page was opened: the sync's pages or time are spent, the session
		// is gone, or too many pages failed.
		if (flags.detailAttempts === attemptsBefore) break;
		opened = true;
		await pace(detailPaceMs());
		if (detail) {
			const own = newOrdersCoverage();
			await emitOrderAndItems(
				{
					...deps,
					wantsItems,
					orderItemsCoverage: coverage,
					ordersCoverage: own,
				},
				listOrder,
				detail,
				orderDate,
			);
			addOrdersCoverage(deps.ordersCoverage, own);
		} else if (coverage && !coverage.gap.includes(listOrder.orderId)) {
			await deps.emit(
				buildOrderDetailGap(
					listOrder.orderId,
					detailGapReason,
					detailFailureKind ?? undefined,
					orderDate,
				),
			);
			recordDetailOutcome(coverage, listOrder.orderId, "gap");
		}
		// A sign-in or check page is no failure of this order. It is asked after
		// all others from now on, so it cannot hold them back.
		if (flags.sessionRepairRequired) {
			noteWaitingSignIn(deps, listOrder.orderId);
			break;
		}
		if (detail) deps.waitingSignIn?.delete(listOrder.orderId);
		// A page cut short did load: it is read again first, a limited number
		// of times (SHORT_DETAIL_READ_LIMIT).
		if (
			waiting.has(listOrder.orderId) &&
			!(detail && deps.shortDetailReads?.has(listOrder.orderId))
		) {
			noteWaitingFailure(deps, listOrder.orderId, detail !== null);
		}
	}
	return opened;
}

/** Its items were sent while `orders` was left out; its own record was not. */
function isRecordOwed(deps: EmitDeps, orderId: string): boolean {
	const held = deps.hydratedOrders?.get(orderId);
	return (
		held !== undefined && decodeHydrationEvidence(held).ordersOwed === true
	);
}

/**
 * Count the waiting orders whose own record is owed as considered, not covered.
 * Their year can be finished and left alone, so no list shows them again; the
 * count must not say that every order is there while one still waits.
 */
function considerOwedOrders(deps: EmitDeps, coverage: OrdersCoverage): void {
	const considered = new Set(coverage.considered);
	for (const [orderId, order] of deps.waitingOrders ?? []) {
		if (considered.has(orderId) || !isRecordOwed(deps, orderId)) continue;
		const orderDate = parseOrderDate(order.orderDateRaw);
		if (!(orderDate && ofThisStore(deps, order))) continue;
		const record = buildOrderRecord(order, null, orderDate, deps.emittedAt);
		if (isLegitimatelyExcluded(deps, "orders", record)) continue;
		coverage.considered.push(orderId);
	}
}

/** Add to the sync's `orders` count what the queue sent, each order once. */
function addOrdersCoverage(
	into: OrdersCoverage | undefined,
	from: OrdersCoverage,
): void {
	if (!into) return;
	for (const id of from.considered) {
		if (!into.considered.includes(id)) into.considered.push(id);
	}
	for (const id of from.covered) {
		if (!into.covered.includes(id)) into.covered.push(id);
	}
}

/**
 * Say how many orders still lack items, with counts that do not say all is
 * there: orders on the waiting list, and orders of years not yet listed with
 * items. While a year is not read to its end only the list itself is certain,
 * and the count is "or more". False when none is missing, and then the walk's
 * own count stands.
 */
async function sayItemsStillMissing(
	deps: EmitDeps,
	years: YearsCursor,
	{
		listsOpen,
		stoppedByAmazon,
	}: { listsOpen: boolean; stoppedByAmazon: boolean },
): Promise<boolean> {
	const waiting = deps.waitingOrders;
	// With only some items chosen, the list also holds orders nobody asked for.
	if (
		!(waiting && deps.wantsItems) ||
		deps.skipDetail ||
		deps.itemResourcesRestricted
	) {
		return false;
	}
	const here = [...waiting.values()]
		.filter((order) => ofThisStore(deps, order))
		.map((order) => order.orderId);
	const marks = here.map((id) => deps.waitingFailed?.get(id)).filter(isStuck);
	const unsaved = marks.filter((mark) => mark?.loaded).length;
	const stuck = marks.length - unsaved;
	const listed = waitingPerYear(waiting);
	const unlisted = Object.entries(years)
		.filter(([, saved]) => saved?.without?.includes("order_items"))
		.reduce(
			(sum, [year, saved]) =>
				sum + Math.max(0, (saved?.order_count ?? 0) - (listed.get(year) ?? 0)),
			0,
		);
	const inLine = here.length - marks.length;
	const later = inLine + (listsOpen ? 0 : unlisted);
	const unfound = unfoundOrders(deps);
	const more = listsOpen && (unlisted > 0 || unfound.length > 0);
	// Every list is read and these are still without items: no later sync looks
	// for them, and the count never says all is there.
	const gone = listsOpen || unlisted > 0 ? [] : unfound;
	if (later + marks.length + gone.length === 0 && !more) return false;
	// Promise only what a later sync does.
	const promise = !deps.wantsOrders
		? "; they are read while orders are also on"
		: stoppedByAmazon
			? ""
			: !listsOpen &&
					unlisted === 0 &&
					inLine > 0 &&
					here.every((id) => deps.waitingSignIn?.has(id))
				? "; Amazon asked to sign in for their page, and later syncs ask again"
				: "; later syncs read them";
	const lack = (count: number): string =>
		listsOpen
			? `${count} ${count === 1 ? "order" : "orders"} or more still ${count === 1 ? "lacks" : "lack"} items`
			: `up to ${count} ${count === 1 ? "order still lacks" : "orders still lack"} items`;
	const has = (count: number): string =>
		count === 1 ? "order has" : "orders have";
	const tried = deps.wantsOrders
		? "later syncs keep trying"
		: "they are tried while orders are also on";
	const message = [
		later > 0
			? `Amazon: ${lack(later)}${promise}.`
			: more
				? `Amazon: more orders may still lack items${promise}.`
				: "",
		stuck > 0
			? `Amazon: ${stuck} ${has(stuck)} a page that Amazon does not load; ${tried}.`
			: "",
		unsaved > 0
			? `Amazon: ${unsaved} ${has(unsaved)} items that could not be saved; ${tried}.`
			: "",
		gone.length > 0
			? `Amazon: ${gone.length} ${gone.length === 1 ? "order saved earlier has" : "orders saved earlier have"} no items.`
			: "",
	]
		.filter(Boolean)
		.join(" ");
	const coverage = deps.orderItemsCoverage ?? newOrderItemsCoverage();
	const covered = coverage.hydrated.filter((id) => !waiting.has(id)).length;
	const considered =
		new Set([...coverage.required, ...here, ...gone]).size + unlisted;
	for (const notice of notedMissing({
		ctx: deps,
		considered,
		covered,
		message,
		notedInState: true,
		reason: "amazon_order_items_deferred",
		stream: "order_items",
	})) {
		// `order_items` has no position of its own: `orders` holds the list.
		await deps.emit(
			notice.type === "DETAIL_COVERAGE"
				? { ...notice, state_stream: "orders" }
				: notice,
		);
	}
	return true;
}

export async function processListOrder(
	page: Page,
	deps: EmitDeps,
	flags: RunFlags,
	listOrder: ListPageOrder,
): Promise<boolean> {
	const orderDate = parseOrderDate(listOrder.orderDateRaw);
	if (!orderDate) {
		// A list row whose date does not parse never reaches the detail lane, so it
		// is not counted toward order-item coverage; runYear counts it for the
		// year, which then stays incomplete. It was still enumerated by
		// the list scan, so the `orders` coverage denominator must not silently
		// drop it: considered, but not covered (no accounting decision was made
		// for its `orders` record).
		recordUnreadOrder(deps, listOrder.orderId);
		return false;
	}
	// All children inherit the order date, so time exclusion is provable before
	// hydration. A list card is NOT a complete child-resource inventory.
	if (
		listOrder.orderId &&
		deps.wantsItems &&
		!deps.itemResourcesRestricted &&
		deps.isRecordSelected?.("order_items", {
			id: listOrder.orderId,
			order_date: orderDate,
		}) === false
	) {
		deps = { ...deps, wantsItems: false, orderItemsCoverage: undefined };
	}
	const parentExcluded =
		!deps.wantsOrders ||
		isLegitimatelyExcluded(
			deps,
			"orders",
			buildOrderRecord(listOrder, null, orderDate, deps.emittedAt),
		);
	if (!deps.wantsItems && parentExcluded) return true;
	// The current (and previous) year is re-listed on every run — orders are
	// ongoing, so year-freezing never applies to it (see planIncrementalYears).
	// An order already known-hydrated AND whose list surface has not moved
	// since needs no repeat detail fetch or re-emit: its enriched records are
	// already durable and unchanged. A list-surface change (delivery status
	// moved, a return/refund became visible) invalidates the entry below and
	// forces a full re-hydration, so detail-driven fields never go stale.
	const currentListFingerprint = listSurfaceFingerprint(
		listOrder,
		orderDate,
		deps.emittedAt,
	);
	const priorEvidence = deps.hydratedOrders?.get(listOrder.orderId);
	const prior = priorEvidence ? decodeHydrationEvidence(priorEvidence) : null;
	const priorEnriched = deps.enrichedOrders?.get(listOrder.orderId);
	// Evidence from before item prices were corrected cannot vouch for a
	// Whole Foods or grocery order's prices; the order is read once more.
	const needsPriceReplay =
		prior !== null && !prior.currentEpoch && isGroceryOrderCard(listOrder);
	// Its items were read while `orders` was left out, and now `orders` is
	// asked for: the order is read again for that record.
	const ordersOwed = prior?.ordersOwed === true && !parentExcluded;
	const alreadyHydrated =
		!deps.skipDetail &&
		!deps.itemResourcesRestricted &&
		!needsPriceReplay &&
		((prior?.fingerprint === currentListFingerprint && !ordersOwed) ||
			// Without items the `orders` record alone is the whole order.
			(!deps.wantsItems && priorEnriched === currentListFingerprint));
	if (alreadyHydrated) {
		// Saved for its record alone, it can still wait for its items.
		if (prior?.fingerprint === currentListFingerprint) {
			deps.waitingOrders?.delete(listOrder.orderId);
		}
		// Already-hydrated AND unchanged: nothing new to prove or emit on
		// either stream. Emitting a list-page-only `orders` record here would
		// silently downgrade the durable enriched record (recipient, payment,
		// status_detail nulled) even though nothing actually changed.
		if (deps.orderItemsCoverage) {
			recordDetailOutcome(
				deps.orderItemsCoverage,
				listOrder.orderId,
				"hydrated",
			);
		}
		// The list scan still enumerated this order and the fingerprint match is
		// itself a real accounting decision (list surface unchanged since a prior
		// durable emit) — considered and covered, even though nothing re-emits.
		if (!parentExcluded && deps.ordersCoverage) {
			deps.ordersCoverage.considered.push(listOrder.orderId);
			deps.ordersCoverage.covered.push(listOrder.orderId);
		}
		return true;
	}
	const readBefore = prior !== null || priorEnriched !== undefined;
	// A waiting order whose page has failed, or was a sign-in, keeps its turn in
	// the queue (waitingOrderQueue): it takes none of the list's pages. With
	// items left out that queue reads only the orders whose record is owed.
	const leftInQueue =
		drainsWaitingOrders(deps) &&
		((deps.wantsItems && !deps.itemResourcesRestricted) || ordersOwed) &&
		deps.waitingOrders?.has(listOrder.orderId) === true &&
		(deps.waitingFailed?.has(listOrder.orderId) === true ||
			deps.waitingSignIn?.has(listOrder.orderId) === true);
	if (
		readBefore &&
		!leftInQueue &&
		flags.maxDetailAttempts !== undefined &&
		(flags.changedOrderDetailPages ?? 0) <
			AMAZON_CHANGED_ORDER_DETAIL_PAGES_PER_RUN
	) {
		flags.changedOrderDetailPages = (flags.changedOrderDetailPages ?? 0) + 1;
		flags.maxDetailAttempts += 1;
	}
	const attemptsBefore = flags.detailAttempts;
	const { detail, detailGapReason, detailFailureKind } = leftInQueue
		? QUEUED_DETAIL
		: await resolveDetailForListOrder(page, deps, flags, listOrder);
	if (!detail && (deps.wantsItems || ordersOwed) && !deps.skipDetail) {
		deps.waitingOrders?.set(listOrder.orderId, waitingCard(listOrder));
	}
	if (flags.detailAttempts > attemptsBefore) {
		flags.openedOrders ??= new Set();
		flags.openedOrders.add(listOrder.orderId);
		if (deps.waitingOrders?.has(listOrder.orderId)) {
			if (flags.sessionRepairRequired) {
				noteWaitingSignIn(deps, listOrder.orderId);
			} else if (!detail) {
				noteWaitingFailure(deps, listOrder.orderId, false);
			}
		}
	}
	if (deps.capture && !(flags.detailCaptured || deps.skipDetail) && detail) {
		await deps.capture.captureDom(page, `order-detail-${listOrder.orderId}`);
		flags.detailCaptured = true;
	}
	const resolution = { detail, detailGapReason, detailFailureKind };
	if (readBefore && !detail) {
		return postponeOrderReadBefore(deps, listOrder, orderDate, resolution, {
			ordersOwed,
			parentExcluded,
		});
	}
	return processResolvedListOrder(deps, listOrder, orderDate, resolution);
}

/**
 * An order an earlier run saved with its detail page, whose page was not read
 * this time. Its list card alone would blank what is stored (seller, prices,
 * recipient, address), so the whole order waits: the stored records stay as
 * they are, the old evidence stays, and the next run that lists it tries again.
 */
async function postponeOrderReadBefore(
	deps: EmitDeps,
	listOrder: ListPageOrder,
	orderDate: string,
	resolution: ListOrderDetailResolution,
	{
		ordersOwed,
		parentExcluded,
	}: { ordersOwed: boolean; parentExcluded: boolean },
): Promise<true> {
	if (deps.orderItemsCoverage) {
		const outcome = classifyDetailOutcome(deps.skipDetail, null);
		if (outcome === "gap") {
			await deps.emit(
				buildOrderDetailGap(
					listOrder.orderId,
					resolution.detailGapReason,
					resolution.detailFailureKind ?? undefined,
					orderDate,
				),
			);
		}
		recordDetailOutcome(deps.orderItemsCoverage, listOrder.orderId, outcome);
	}
	// Covered: the order is stored, and what waits is its change. An order
	// whose record is still owed is not.
	if (!parentExcluded && deps.ordersCoverage) {
		deps.ordersCoverage.considered.push(listOrder.orderId);
		if (!ordersOwed) deps.ordersCoverage.covered.push(listOrder.orderId);
	}
	await deps.progress(
		"The update of one order already saved waits for a later sync",
		{ stream: "orders" },
	);
	return true;
}

/** Production post-hydration path, also usable by deterministic emitter tests. */
export async function processResolvedListOrder(
	deps: EmitDeps,
	listOrder: ListPageOrder,
	orderDate: string,
	{ detail, detailGapReason, detailFailureKind }: ListOrderDetailResolution,
): Promise<boolean> {
	const outcome = classifyDetailOutcome(deps.skipDetail, detail);
	// A detail page cut short, still under its read limit, is a gap like a
	// page that could not be read: a later sync reads it again.
	const cutShortGap =
		outcome === "hydrated" &&
		deps.wantsItems &&
		detail !== null &&
		detailPageCutShort(listOrder, detail) &&
		(deps.shortDetailReads?.get(listOrder.orderId) ?? 0) + 1 <
			SHORT_DETAIL_READ_LIMIT;
	if (deps.orderItemsCoverage && (outcome === "gap" || cutShortGap)) {
		await deps.emit(
			buildOrderDetailGap(
				listOrder.orderId,
				detailGapReason,
				detailFailureKind ?? undefined,
				orderDate,
			),
		);
	}
	try {
		const emitted = await emitOrderAndItems(deps, listOrder, detail, orderDate);
		return !emitted.refused;
	} finally {
		if (!detail && deps.orderItemsCoverage) {
			recordDetailOutcome(deps.orderItemsCoverage, listOrder.orderId, outcome);
		}
	}
}

interface YearRunResult {
	orderCount: number;
	/** Amazon's stated count for the year, when a page stated it. */
	statedOrders: number | null;
	/** What the year's kept short pages still owe (see `shortPageTotals`). */
	short: ShortPageTotals;
	/** True when the year's walk stopped at `PAGE_LIMIT` with orders still
	 *  arriving, rather than because the year ran out of pages. */
	truncated: boolean;
	unparseableDateCount: number;
	/** A page showed only orders that earlier pages had shown, so the pages
	 *  behind it may never have been shown. Not set when the walk read as
	 *  many different orders as Amazon states for the year. */
	pageRepeated?: boolean;
}

interface YearCompletionArgs {
	/** The run's clock, read once before `collect()`: `last_scraped` and the
	 *  current-year test use it instead of a fresh clock read, so a replay of
	 *  the run writes the same STATE (AUTHORING.md step 6). */
	emittedAt: string;
	newYearsState: YearsCursor;
	prior: YearState | undefined;
	progress: BrowserCollectContext["progress"];
	/** A year cut short by the page ceiling must never be recorded as complete. */
	truncated: boolean;
	unparseableDateCount: number;
	year: number;
	yearOrderCount: number;
	/** What the year's kept short pages still owe. Absent: none. */
	short?: ShortPageTotals;
	/** The kept pages themselves, so a give-up can be marked said, and a
	 *  closed year's given-up pages removed once the year is left alone. */
	shortListPages?: Map<string, ShortListPage>;
	/** Where a missing-orders notice goes, in the app's own form. Absent:
	 *  the sentence goes out as progress, as the unreadable-rows one does. */
	emit?: EmitFn;
	collectionMode?: BrowserCollectContext["collectionMode"] | undefined;
	replacesLists?: boolean | undefined;
	/** See `YearRunResult.pageRepeated`. */
	pageRepeated?: boolean | undefined;
	/** Where the counts of a short year go, for the walk's one report. */
	shortYears?: ShortYears;
	/** Lists the pages of this year were walked without. Absent: none. */
	without?: OrderKind[];
}

/**
 * Whether a year is old enough to be left alone once it was read. Last year is
 * not: an order of December is delivered, returned or refunded in January.
 */
function isYearClosed(year: number, emittedAt: string): boolean {
	return year < calendarYearOf(emittedAt) - 1;
}

function hasScrapeTime(saved: YearState | undefined): boolean {
	return (
		typeof saved?.last_scraped === "string" &&
		Number.isFinite(Date.parse(saved.last_scraped))
	);
}

/** Whether a year was last read to the end after its returns were in: the
 *  orders of December are delivered, returned or refunded in January. */
function readAfterReturns(year: number, saved: YearState): boolean {
	return (
		hasScrapeTime(saved) &&
		Date.parse(saved.last_scraped) >= Date.parse(`${year + 1}-02-01`)
	);
}

function ordersPhrase(count: number): string {
	return `${count} ${count === 1 ? "order" : "orders"}`;
}

/** Whether a year holds orders that no sync could store, tried again or not. */
function hasMissingOrders(saved: YearState | undefined): boolean {
	return Boolean(
		saved?.undated_given_up ||
			saved?.short_given_up ||
			saved?.undated_rows ||
			saved?.short_pages,
	);
}

function skippedYearNotice(
	year: number,
	saved: YearState | undefined,
	otherwise: string,
): string {
	const missing = [
		saved?.short_given_up
			? `Amazon did not show ${saved.short_given_up} of its orders`
			: "",
		saved?.undated_given_up
			? `${ordersPhrase(saved.undated_given_up)} could not be read`
			: "",
	].filter(Boolean);
	return `Skipping year ${year} (${missing.join("; ") || otherwise})`;
}

/** The counts of the years of one sync that hold an order it could not store. */
type ShortYears = Map<number, { considered: number; covered: number }>;

async function reportShortYears(
	emit: EmitDeps["emit"],
	shortYears: ShortYears,
): Promise<void> {
	const counts = [...shortYears.values()];
	await emitDetailCoverage(
		{ emit },
		{
			stream: "orders",
			stateStream: "orders",
			requiredKeys: [],
			hydratedKeys: [],
			considered: counts.reduce((sum, year) => sum + year.considered, 0),
			covered: counts.reduce((sum, year) => sum + year.covered, 0),
		},
	);
}

export async function applyYearCompletionState({
	collectionMode,
	emit,
	emittedAt,
	newYearsState,
	pageRepeated = false,
	prior,
	progress,
	replacesLists,
	short,
	shortListPages,
	shortYears,
	truncated,
	unparseableDateCount,
	without = [],
	year,
	yearOrderCount,
}: YearCompletionArgs): Promise<void> {
	// A year whose walk hit PAGE_LIMIT is a PREFIX of that year, not the year.
	// Recording it would be the permanent-loss case this connector's freeze
	// policy makes irreversible: `order_count` would hold the capped prefix
	// count, and because a truncated year reproduces the SAME capped count on
	// every run, `stableCount` goes true on the very next run and freezes a past
	// year for good — and `collect()` skips frozen years outright
	// (`if (prior?.frozen) continue`), so the untraversed tail becomes
	// unreachable by ANY future run. Leaving the prior state untouched keeps the
	// year eligible for a later, fuller scan.
	if (truncated) {
		connectorDiagnostic("amazon", "year_cursor_not_advanced", {
			year,
			reason: "page_limit",
			page_limit: PAGE_LIMIT,
			orders_seen: yearOrderCount,
		});
		await progress(
			`Amazon year ${year}: stopped after ${PAGE_LIMIT} pages of orders; some orders from this year were not read`,
			{ stream: "orders" },
		);
		return;
	}
	const pendingMissing = short?.pendingMissing ?? 0;
	const givenUpMissing = short?.givenUpMissing ?? 0;
	const givenUpTotal = short?.givenUpTotal ?? 0;
	const stated = short?.statedOrders ?? null;
	// A missing-orders sentence in the form the app keeps the position
	// beside: the saved state holds the missing page, or the year with its
	// count of unread orders, and a later sync asks for it again, so the
	// position may move on past it. Without an emit to send it through, it
	// goes out as progress.
	const considered = stated ?? yearOrderCount;
	const sayMissing = async (
		message: string,
		missing: number,
		reason: "amazon_short_page_deferred" | "amazon_order_unread_deferred",
	): Promise<void> => {
		if (!emit) {
			await progress(message, { stream: "orders" });
			return;
		}
		for (const notice of notedMissing({
			ctx: { collectionMode, replacesLists },
			considered,
			covered: Math.max(0, considered - missing - unparseableDateCount),
			message,
			notedInState: true,
			reason,
			stream: "orders",
		})) {
			// An app takes one count for each list in a sync, so the walk sends
			// the counts of all its years together (reportShortYears).
			if (notice.type === "DETAIL_COVERAGE") {
				shortYears?.set(year, {
					considered,
					covered: notice.covered ?? 0,
				});
			} else {
				await emit(notice);
			}
		}
	};
	// Given up on in this sync, or in a sync that stopped before it could
	// be said: said once, in plain words, with how many orders Amazon
	// counted but did not show and how many could be saved. The pages are
	// marked said, so no later sync says it again for the same page.
	if (givenUpMissing > 0 && stated !== null) {
		const saved = Math.max(
			0,
			stated - pendingMissing - givenUpTotal - unparseableDateCount,
		);
		const stillAsked = pendingMissing + unparseableDateCount;
		await sayMissing(
			`Amazon counts ${ordersPhrase(stated)} in ${year} but did not show ${givenUpTotal} of them${
				stillAsked > 0 ? `, and ${stillAsked} more could not be read` : ""
			}, so only ${saved} could be saved.`,
			pendingMissing + givenUpTotal,
			"amazon_short_page_deferred",
		);
		for (const page of shortListPages?.values() ?? []) {
			if (
				page.year === year &&
				page.short_syncs >= SHORT_LIST_PAGE_LIMIT &&
				!page.told
			) {
				page.told = true;
			}
		}
	}
	// Count only completed old-year walks, not truncated/partial attempts.
	// Changed counts restart the retry budget. Recent years still get their
	// ordinary re-reads, and pending short pages still hold any year open.
	const closed = isYearClosed(year, emittedAt);
	const sameCount = prior?.order_count === yearOrderCount;
	// A year given up on that was walked again for a list it lacked, with the
	// same rows still unreadable, is given up on at once.
	const undatedSyncs =
		closed && unparseableDateCount > 0
			? sameCount && prior?.undated_given_up === unparseableDateCount
				? UNDATED_ROW_SYNC_LIMIT
				: sameCount && prior?.undated_rows === unparseableDateCount
					? Math.min(UNDATED_ROW_SYNC_LIMIT, (prior.undated_syncs ?? 0) + 1)
					: 1
			: 0;
	const undatedGivenUp = undatedSyncs >= UNDATED_ROW_SYNC_LIMIT;
	// A year whose pages repeated is not finished: it counts as one with orders
	// not shown, and is read again from the top, its kept pages with it.
	const unshown = pageRepeated
		? Math.max(1, pendingMissing, (stated ?? 0) - yearOrderCount)
		: pendingMissing;
	if (pageRepeated) {
		for (const [key, page] of shortListPages ?? []) {
			if (page.year === year) shortListPages?.delete(key);
		}
	}
	if ((unparseableDateCount === 0 || undatedGivenUp) && unshown === 0) {
		const stableCount =
			prior !== undefined && prior.order_count === yearOrderCount;
		if (undatedGivenUp) {
			await sayMissing(
				`Amazon year ${year}: ${ordersPhrase(unparseableDateCount)} still could not be read; this year is left alone for a month and then read again.`,
				givenUpTotal,
				"amazon_order_unread_deferred",
			);
		}
		newYearsState[String(year)] = {
			order_count: yearOrderCount,
			// A year given up on is left alone once closed: its page was
			// asked the last time, and the missing orders were said.
			frozen: closed && (stableCount || givenUpTotal > 0 || undatedGivenUp),
			last_scraped: emittedAt,
			...(undatedGivenUp ? { undated_given_up: unparseableDateCount } : {}),
			...(givenUpTotal > 0 ? { short_given_up: givenUpTotal } : {}),
			...(without.length > 0 ? { without } : {}),
		};
		if (closed && givenUpTotal > 0) {
			// The year state now carries the missing count; the kept
			// pages themselves are not needed to ask or say anything
			// again, so they do not stay in the state.
			for (const [key, page] of shortListPages ?? []) {
				if (page.year === year && page.short_syncs >= SHORT_LIST_PAGE_LIMIT) {
					shortListPages?.delete(key);
				}
			}
		}
	} else {
		connectorDiagnostic("amazon", "year_cursor_not_advanced", {
			year,
			reason: pageRepeated
				? "repeated_list_page"
				: pendingMissing > 0
					? "short_list_page"
					: "unparseable_order_rows",
			short_missing: pendingMissing,
			unparseable_rows: unparseableDateCount,
		});
		// Remember that every page was read, so that reading this year again
		// cannot use up the pages of a year no run has read (walkOrderYears).
		// Also for a year that was complete before: an old year is only read
		// again while its state says that an order is missing.
		newYearsState[String(year)] = {
			order_count: yearOrderCount,
			frozen: false,
			last_scraped: "",
			tried_at: emittedAt,
			...(unparseableDateCount > 0
				? { undated_rows: unparseableDateCount }
				: {}),
			...(undatedSyncs > 0 ? { undated_syncs: undatedSyncs } : {}),
			...(unshown > 0 ? { short_pages: unshown } : {}),
			...(givenUpTotal > 0 ? { short_given_up: givenUpTotal } : {}),
			...(without.length > 0 ? { without } : {}),
		};
		if (unparseableDateCount > 0) {
			await sayMissing(
				`Amazon year ${year}: ${ordersPhrase(unparseableDateCount)} could not be read; a later sync reads this year again.`,
				pendingMissing + givenUpTotal,
				"amazon_order_unread_deferred",
			);
		}
		if (pageRepeated) {
			await sayMissing(
				`Amazon showed the same orders on more than one page of ${year}, so a later sync reads that year again.`,
				unshown + givenUpTotal,
				"amazon_short_page_deferred",
			);
		} else if (pendingMissing > 0) {
			await sayMissing(
				`Amazon showed fewer of your ${year} orders than it says there are, so a later sync reads ${
					(short?.pendingPages ?? 1) > 1 ? "those pages" : "that page"
				} again.`,
				pendingMissing + givenUpTotal,
				"amazon_short_page_deferred",
			);
		}
	}
}

/**
 * Build the `orders` STATE cursor: year cursors plus the optional per-order
 * fingerprint map and known-hydrated order map. Shared by every STATE emit
 * site in `collect()` so the carry-forward fields are assembled identically
 * regardless of which site triggers the emit.
 */
export function buildAmazonOrdersStateCursor(
	walked: YearWalkProgress,
	ordersFingerprintCursor: FingerprintCursor | undefined,
	hydratedOrders: ReadonlyMap<string, string>,
	enrichedOrders: ReadonlyMap<string, string>,
	waitingOrders: ReadonlyMap<string, ListPageOrder>,
	shortDetailReads?: ReadonlyMap<string, number>,
	store?: AmazonStore,
	waitingFailed?: ReadonlyMap<string, WaitingFailure>,
	{
		itemsSought,
		waitingSignIn,
	}: {
		itemsSought?: boolean;
		waitingSignIn?: ReadonlyMap<string, string> | undefined;
	} = {},
): OrdersStateShape {
	const cursor: OrdersStateShape = {
		item_price_epoch: ITEM_PRICE_EPOCH,
		...(store ? { store: store.id } : {}),
		years: withListedOwed(walked.years ?? {}, waitingOrders),
	};
	if (walked.resume && Object.keys(walked.resume).length > 0) {
		cursor.resume = withListedOwed(walked.resume, waitingOrders);
	}
	if (walked.shortListPages && Object.keys(walked.shortListPages).length > 0) {
		cursor.shortListPages = walked.shortListPages;
	}
	if (ordersFingerprintCursor && ordersFingerprintCursor.size() > 0) {
		cursor.fingerprints = ordersFingerprintCursor.toState();
	}
	if (hydratedOrders.size > 0) {
		cursor.hydratedOrders = Object.fromEntries(hydratedOrders);
	}
	if (enrichedOrders.size > 0) {
		cursor.enrichedOrders = Object.fromEntries(enrichedOrders);
	}
	if (waitingOrders.size > 0) {
		cursor.waitingOrders = Object.fromEntries(waitingOrders);
	}
	const failed = stillWaiting(waitingFailed, waitingOrders);
	if (failed) cursor.waitingFailed = failed;
	const signIn = stillWaiting(waitingSignIn, waitingOrders);
	if (signIn) cursor.waitingSignIn = signIn;
	if (itemsSought) cursor.itemsSought = true;
	if (shortDetailReads && shortDetailReads.size > 0) {
		cursor.shortDetailReads = Object.fromEntries(shortDetailReads);
	}
	return cursor;
}

/** The marks of orders that still wait. */
function stillWaiting<T>(
	failed: ReadonlyMap<string, T> | undefined,
	waiting: ReadonlyMap<string, ListPageOrder> | undefined,
): Record<string, T> | undefined {
	const kept = [...(failed ?? [])].filter(([id]) => waiting?.has(id));
	return kept.length > 0 ? Object.fromEntries(kept) : undefined;
}

/**
 * The `orders` cursor after a recovery-only run: the prior cursor with this
 * run's per-order progress. The run listed no orders, so the year cursors,
 * the resume points and `item_price_epoch` stay as they were.
 */
export function buildRecoveryOrdersStateCursor(
	prior: OrdersStateShape,
	orderDeps: Pick<
		EmitDeps,
		| "enrichedOrders"
		| "hydratedOrders"
		| "ordersFingerprintCursor"
		| "shortDetailReads"
		| "waitingFailed"
		| "waitingOrders"
		| "waitingSignIn"
	>,
	store?: AmazonStore,
): OrdersStateShape {
	const {
		enrichedOrders: _priorEnriched,
		shortDetailReads: _priorShortDetailReads,
		waitingOrders: _priorWaiting,
		waitingFailed: priorFailed,
		waitingSignIn: priorSignIn,
		...rest
	} = prior;
	// A recovery-only run on another store must not carry the old
	// store's years, resume points or short pages into this store's
	// position. A position with no store counts as this store's.
	if (store && rest.store && rest.store !== store.id) {
		delete rest.years;
		delete rest.resume;
		delete rest.shortListPages;
	}
	if (store) rest.store = store.id;
	const {
		enrichedOrders,
		hydratedOrders,
		ordersFingerprintCursor,
		shortDetailReads,
		waitingOrders,
	} = orderDeps;
	const listed = waitingOrders ?? new Map<string, ListPageOrder>();
	const failed = stillWaiting(
		orderDeps.waitingFailed ?? new Map(Object.entries(priorFailed ?? {})),
		listed,
	);
	const signIn = stillWaiting(
		orderDeps.waitingSignIn ?? new Map(Object.entries(priorSignIn ?? {})),
		listed,
	);
	if (rest.years) rest.years = withListedOwed(rest.years, listed);
	if (rest.resume) rest.resume = withListedOwed(rest.resume, listed);
	return {
		...rest,
		...(failed ? { waitingFailed: failed } : {}),
		...(signIn ? { waitingSignIn: signIn } : {}),
		...(ordersFingerprintCursor && ordersFingerprintCursor.size() > 0
			? { fingerprints: ordersFingerprintCursor.toState() }
			: {}),
		...(hydratedOrders?.size
			? { hydratedOrders: Object.fromEntries(hydratedOrders) }
			: {}),
		...(enrichedOrders?.size
			? { enrichedOrders: Object.fromEntries(enrichedOrders) }
			: {}),
		...(waitingOrders?.size
			? { waitingOrders: Object.fromEntries(waitingOrders) }
			: {}),
		...(shortDetailReads?.size
			? { shortDetailReads: Object.fromEntries(shortDetailReads) }
			: {}),
	};
}

/**
 * Decide whether `collect()` must emit a trailing `orders` STATE after the
 * year loop, to persist durable progress the loop itself never reached a
 * STATE emit for. `ordersStateEmitted` (NOT `years.length === 0`) is the
 * right signal: a run asked for particular years (`PDPP_AMAZON_YEARS`) can
 * get only frozen ones, so `years.length > 0` while no year is walked.
 * Exported for direct unit coverage of this decision, independent of a full
 * `collect()` drive (which needs a browser context this repo's other connector
 * test suites also don't build).
 */
export function shouldEmitTrailingOrdersState(
	ordersStateEmitted: boolean,
	hydratedOrders: ReadonlyMap<string, string>,
): boolean {
	return !ordersStateEmitted && hydratedOrders.size > 0;
}

/**
 * Derive the prior-orders evidence for ONE year from this connection's stored
 * `years` cursor. Exported and pure because `collect()` lives inside the
 * `isMainModule` block and cannot be driven from a test — without this seam
 * the year-state-to-evidence link would be the one untested link in the
 * chain, and a mutation that hardcodes `false` here (silently disarming the
 * guard for every connection) would go unnoticed.
 *
 * The evidence is `order_count > 0`, not the mere existence of a year cursor.
 * A year that was scraped and legitimately held zero orders commits a cursor
 * with `order_count: 0`; that year must stay free to report empty again on
 * every later run. Only a year that actually yielded orders can contradict a
 * later "no orders" page.
 */
export function priorOrdersEvidenceForYear(
	yearsState: YearsCursor,
	year: number,
): PriorOrdersEvidence {
	return { hasPriorOrders: (yearsState[String(year)]?.order_count ?? 0) > 0 };
}

/** Store the orders one list page showed; returns how many could not be
 *  read for their date. Unreadable cards are counted by the caller. */
async function processListedOrders(
	page: Page,
	deps: EmitDeps,
	flags: RunFlags,
	year: number,
	orders: ListPageOrder[],
	pageNumber: number,
	pace: (ms: number) => Promise<void>,
): Promise<number> {
	let undatedRows = 0;
	await deps.progress(
		`Amazon year ${year}: page ${pageNumber} found ${orders.length} orders`,
		{ stream: "orders" },
	);
	for (const [index, order] of orders.entries()) {
		await deps.progress(
			`Amazon year ${year}: processing order ${index + 1}/${orders.length} on page ${pageNumber}`,
			{ stream: "orders" },
		);
		const detailAttemptsBefore = flags.detailAttempts;
		const processed = await processListOrder(page, deps, flags, order);
		// Pace the order-detail pages: back to back they read as a bot, and
		// live runs were stopped by Amazon after about 32 of them in 2 minutes.
		if (flags.detailAttempts > detailAttemptsBefore) {
			await pace(detailPaceMs());
		}
		if (processed) {
			flags.ordersRead = (flags.ordersRead ?? 0) + 1;
		} else {
			undatedRows += 1;
		}
	}
	return undatedRows;
}

/** Open one list page within the run's page and time limits. */
async function openListPage(
	page: Page,
	deps: EmitDeps,
	flags: RunFlags,
	year: number,
	startIndex: number,
	priorOrdersEvidence: PriorOrdersEvidence,
): Promise<ListPageRead> {
	if (walkPagesSpent(flags)) {
		throw new Error("amazon_walk_page_budget");
	}
	if (walkTimeSpent(flags)) {
		throw new Error("amazon_walk_time_budget");
	}
	flags.listPagesRead = (flags.listPagesRead ?? 0) + 1;
	const pageNumber = startIndex / START_INDEX_STEP + 1;
	await deps.progress(`Amazon year ${year}: scanning page ${pageNumber}`, {
		stream: "orders",
	});
	const listed = await scrapeListPage(
		page,
		deps.capture,
		year,
		startIndex,
		deps.emit,
		priorOrdersEvidence,
		deps.store,
	);
	if (
		listed.orders.length === 0 &&
		listed.unreadableCards >= START_INDEX_STEP &&
		!flags.ordersRead
	) {
		// A full page of orders and not one readable, before any was read:
		// Amazon changed the page, it is not one odd order.
		throw new Error("amazon_empty_list_page_selector_drift");
	}
	if (
		listed.cutShort &&
		listed.orders.length === 0 &&
		listed.unreadableCards === 0
	) {
		// No list at all on a page Amazon counts orders on. That is not a
		// short page and does not count as one: the walk stops here and a
		// later sync reads the page again.
		throw new Error("amazon_list_page_no_orders_shown");
	}
	return listed;
}

/**
 * Ask only the kept short pages of a year again. Every other page of the
 * year was read to its end by an earlier sync and its orders are stored,
 * so this costs one page per kept page, however long the year is. A page
 * already given up on is not opened again; it only waits to be said.
 */
async function runYearShortPages(
	page: Page,
	deps: EmitDeps,
	flags: RunFlags,
	year: number,
	priorOrdersEvidence: PriorOrdersEvidence,
	priorOrderCount: number,
	pace: (ms: number) => Promise<void>,
	countedThisSync: Set<string>,
): Promise<YearRunResult> {
	const kept = [...(deps.shortListPages?.values() ?? [])]
		.filter((keptPage) => keptPage.year === year)
		.sort((a, b) => a.start_index - b.start_index);
	let statedOrders: number | null = null;
	let undatedRows = 0;
	for (const keptPage of kept) {
		statedOrders = Math.max(statedOrders ?? 0, keptPage.stated_orders);
		if (keptPage.short_syncs >= SHORT_LIST_PAGE_LIMIT) {
			// This page was not opened again, but its unread rows are still missing.
			undatedRows += keptPage.undated_rows;
			continue;
		}
		flags.walkPosition = {
			year,
			resume: {
				last_order_ids: keptPage.order_ids,
				orders_seen: priorOrderCount,
				start_index: keptPage.start_index,
				undated_rows: 0,
			},
		};
		const listed = await openListPage(
			page,
			deps,
			flags,
			year,
			keptPage.start_index,
			// The year was read to its end before, so a page past the end
			// means that it now holds fewer orders.
			{ ...priorOrdersEvidence, listEndSeen: keptPage.start_index > 0 },
		);
		const empty = listed.orders.length === 0 && listed.unreadableCards === 0;
		const shownNow = new Set(listed.orders.map((order) => order.orderId));
		if (
			empty ||
			(listed.statedOrders !== null &&
				(listed.statedOrders !== keptPage.stated_orders ||
					(!listed.cutShort &&
						!keptPage.order_ids.every((id) => shownNow.has(id)))))
		) {
			// Orders came into this closed year or left it, so its orders
			// moved between the pages and the missing ones can now be on
			// another page. The year is read to its end again rather than
			// recorded from the kept page alone. The page stays kept until
			// that read reaches it; one past the end of the year is gone.
			if (empty || (listed.statedOrders ?? Infinity) <= keptPage.start_index) {
				deps.shortListPages?.delete(
					shortListPageKey(year, keptPage.start_index),
				);
			}
			return runYear(
				page,
				deps,
				flags,
				year,
				priorOrdersEvidence,
				undefined,
				pace,
				{
					countedShortPages: countedThisSync,
				},
			);
		}
		if (listed.statedOrders !== null) {
			statedOrders = listed.statedOrders;
		}
		for (let i = 0; i < listed.unreadableCards; i += 1) {
			recordUnreadOrder(deps, "");
		}
		const pageUndated =
			listed.unreadableCards +
			(await processListedOrders(
				page,
				deps,
				flags,
				year,
				listed.orders,
				keptPage.start_index / START_INDEX_STEP + 1,
				pace,
			));
		// The year's result counts all still-unread rows, not merely the
		// increase since the last sync. Kept pages partition the year, so
		// each contributes its current count once.
		undatedRows += pageUndated;
		if (
			noteShortListPage(
				deps,
				year,
				keptPage.start_index,
				listed,
				pageUndated,
				true,
				!countedThisSync.has(shortListPageKey(year, keptPage.start_index)),
			)
		) {
			countedThisSync.add(shortListPageKey(year, keptPage.start_index));
			await deps.persistShortListPages?.();
		}
		await pace(POLITE_DELAY_MS);
	}
	const short = shortPageTotals(deps.shortListPages, year);
	if (short.statedOrders !== null) statedOrders = short.statedOrders;
	return {
		// What Amazon counts, less what its pages still do not show: the
		// orders of this year that are stored, unreadable cards included
		// in the count as they are in a full walk.
		orderCount:
			statedOrders === null
				? priorOrderCount
				: Math.max(0, statedOrders - short.pendingMissing - short.givenUpTotal),
		short,
		statedOrders,
		truncated: false,
		unparseableDateCount: undatedRows,
	};
}

/**
 * Scrape every list page for one year and emit records. Returns both the total
 * order count seen for the year (used for freeze-once-stable policy) and the
 * count of orders we could not emit because their card or date was unreadable.
 * With `resumeFrom`, the walk continues after the orders that earlier runs
 * read, and both counts include those. With `retryShortPages`, only the
 * year's kept short pages are opened (see `runYearShortPages`).
 */
export async function runYear(
	page: Page,
	deps: EmitDeps,
	flags: RunFlags,
	year: number,
	priorOrdersEvidence: PriorOrdersEvidence = { hasPriorOrders: false },
	resumeFrom?: YearResume,
	pace: (ms: number) => Promise<void> = politeDelay,
	options: {
		countedShortPages?: Set<string>;
		priorOrderCount?: number;
		retryShortPages?: boolean;
	} = {},
): Promise<YearRunResult> {
	if (options.retryShortPages) {
		return runYearShortPages(
			page,
			deps,
			flags,
			year,
			priorOrdersEvidence,
			options.priorOrderCount ?? 0,
			pace,
			options.countedShortPages ?? new Set(),
		);
	}
	let position: YearResume = resumeFrom ?? {
		last_order_ids: [],
		orders_seen: 0,
		start_index: 0,
		undated_rows: 0,
	};
	// Open the last page read once more, to find where the list continues.
	let findPlace =
		position.start_index > 0 && position.last_order_ids.length > 0;
	let pageBefore: OrdersListEnd | undefined;
	let statedOrders: number | null = null;
	// The orders this year has shown, to tell a page that shows them again.
	const shown = new Set(position.last_order_ids);
	// The last card this walk read of each, to tell one that comes again changed.
	const lastCards = new Map<string, string>();
	// A page is counted short at most once in one sync, however often the
	// walk opens it while finding its place or starting the year again.
	const countedThisSync = options.countedShortPages ?? new Set<string>();
	// This walk itself read as many different orders as Amazon states. Only a
	// walk from the first page, whose pages all state one number, can say so.
	let readAllStated = false;
	let fromTop = position.start_index === 0;
	let oneStatedNumber = true;
	const walk = await walkPagesWithCeiling({
		maxPages: PAGE_LIMIT,
		fetchPage: async () => {
			const startIndex =
				position.start_index - (findPlace ? START_INDEX_STEP : 0);
			// Where a stop before this page leaves the year (see walkOrderYears).
			flags.walkPosition = { year, resume: position };
			const listed = await openListPage(page, deps, flags, year, startIndex, {
				...priorOrdersEvidence,
				listEndSeen:
					pageBefore !== undefined &&
					(pageBefore.isLastPage ||
						(pageBefore.statedOrders !== null &&
							position.orders_seen >= pageBefore.statedOrders)),
			});
			pageBefore = listed;
			if (listed.statedOrders !== null) {
				oneStatedNumber &&=
					statedOrders === null || statedOrders === listed.statedOrders;
				statedOrders = listed.statedOrders;
			}
			const pageNumber = startIndex / START_INDEX_STEP + 1;
			const { unreadableCards } = listed;
			let orders = listed.orders;
			let ordersSeen = position.orders_seen + orders.length + unreadableCards;
			// Whether every order the page showed is taken below. A page
			// opened only to find the place takes some of them, so a full
			// answer there does not clear a kept page: the orders it never
			// showed may stand before the place.
			let processedAll = true;
			if (findPlace) {
				findPlace = false;
				processedAll = false;
				const readBefore = new Set(position.last_order_ids);
				const lastRead = orders.findLastIndex((o) => readBefore.has(o.orderId));
				if (!isYearClosed(year, deps.emittedAt)) {
					// New orders move this year's list on. Later runs read it from the
					// top again (walkOrderYears), so it never has to start over here.
					if (lastRead < 0) {
						if (
							noteShortListPage(
								deps,
								year,
								startIndex,
								listed,
								unreadableCards,
								false,
								!countedThisSync.has(shortListPageKey(year, startIndex)),
							)
						) {
							countedThisSync.add(shortListPageKey(year, startIndex));
							await deps.persistShortListPages?.();
						}
						return true;
					}
				} else if (
					lastRead < 0 ||
					orders[lastRead]?.orderId !== position.last_order_ids.at(-1)
				) {
					// The last order read moved by more than a page, was archived, or
					// stands further on because an order came back on a page already
					// read. No later run opens this year, so read it from the top.
					shown.clear();
					lastCards.clear();
					fromTop = true;
					position = {
						last_order_ids: [],
						orders_seen: 0,
						start_index: 0,
						undated_rows: 0,
					};
					return true;
				}
				const onPage = new Set(orders.map((o) => o.orderId));
				if (
					lastRead === orders.length - 1 &&
					position.last_order_ids.every((id) => onPage.has(id))
				) {
					// Nothing moved. The page was still read, so a short
					// answer counts and a full one does not clear a kept
					// page whose missing orders stand before the place.
					if (
						noteShortListPage(
							deps,
							year,
							startIndex,
							listed,
							unreadableCards,
							false,
							!countedThisSync.has(shortListPageKey(year, startIndex)),
						)
					) {
						countedThisSync.add(shortListPageKey(year, startIndex));
						await deps.persistShortListPages?.();
					}
					return true;
				}
				// What follows moved up from the next page. As many orders left the
				// pages before, so the number seen stays the same.
				orders = orders.slice(lastRead + 1);
				ordersSeen = position.orders_seen;
			} else if (orders.length === 0 && unreadableCards === 0) {
				// EXIT A — honest completion: the year is exhausted.
				await deps.progress(
					`Amazon year ${year}: no more orders after ${position.orders_seen} seen`,
					{ stream: "orders" },
				);
				return false;
			}
			for (let i = 0; i < unreadableCards; i += 1) recordUnreadOrder(deps, "");
			// An order shown before is counted once, and read again only when its
			// card changed: the first one can lack a readable date or a status.
			// The page opened to find the place holds such orders by design.
			const repeated = processedAll
				? orders.filter((order) => shown.has(order.orderId)).length
				: 0;
			const nothingNew = repeated > 0 && repeated === orders.length;
			const toRead = orders.filter((order) => {
				const card = JSON.stringify(order);
				const unchanged = lastCards.get(order.orderId) === card;
				lastCards.set(order.orderId, card);
				return !(processedAll && unchanged);
			});
			for (const order of listed.orders) shown.add(order.orderId);
			const pageUndated =
				unreadableCards +
				(await processListedOrders(
					page,
					deps,
					flags,
					year,
					toRead,
					pageNumber,
					pace,
				));
			// What the page showed is stored above. A short page is kept to
			// be asked again on its own and the walk goes on to the later
			// pages in this same sync, so one bad page delays nothing. The
			// count is saved at once, so a run stopped after this page
			// keeps it.
			if (
				noteShortListPage(
					deps,
					year,
					startIndex,
					listed,
					pageUndated,
					processedAll,
					!countedThisSync.has(shortListPageKey(year, startIndex)),
				)
			) {
				countedThisSync.add(shortListPageKey(year, startIndex));
				await deps.persistShortListPages?.();
			}
			position = {
				last_order_ids: listed.orders.map((o) => o.orderId),
				orders_seen: ordersSeen,
				start_index: startIndex + START_INDEX_STEP,
				undated_rows: position.undated_rows + pageUndated,
				...(repeated > 0 || position.repeated_rows
					? { repeated_rows: (position.repeated_rows ?? 0) + repeated }
					: {}),
				...(nothingNew || position.page_repeated
					? { page_repeated: true as const }
					: {}),
			};
			// Amazon can show the last page again past the end of a year. That
			// hides nothing when every order it states was read. A page in the
			// middle can also come again, with a smaller number on it: then the
			// numbers differ, or an earlier sync read the page that says so.
			if (
				nothingNew &&
				fromTop &&
				oneStatedNumber &&
				position.undated_rows === 0 &&
				shown.size === statedOrders
			) {
				readAllStated = true;
				return false;
			}
			await pace(POLITE_DELAY_MS);
			return true;
		},
	});
	// Orders with an unreadable card or date send no SKIP_RESULT: DataConnect
	// saves no position for a stream with a plain one, so a single such order
	// would make every run of a long history read the same pages again. They are reported
	// by applyYearCompletionState instead, in a form that keeps the position:
	// the year is not complete and is read again, a sentence tells the person,
	// and the run does not claim that every order was covered.
	// A truncated year is reported to the owner as a deferred remainder, never
	// left to read as a finished year. `..._deferred` is load-bearing: the
	// reference implementation classifies a skip by its reason string, and only
	// a deferred-matching reason maps to the `deferred` axis instead of
	// `terminal_gap` — the remaining orders are postponed by a page budget, not
	// permanently unreachable.
	if (walk.truncated) {
		await deps.emit({
			type: "SKIP_RESULT",
			stream: "orders",
			reason: "older_pages_deferred_page_budget",
			message: `Amazon year ${year}: stopped at the ${PAGE_LIMIT}-page limit with more orders still listed`,
			diagnostics: {
				page_limit: PAGE_LIMIT,
				total_seen: position.orders_seen,
				year,
			},
		});
	}
	if (!walk.truncated && statedOrders !== null) {
		// The year ends before these pages now, so they owe nothing, also
		// one that was given up on.
		for (const [key, kept] of deps.shortListPages ?? []) {
			if (kept.year === year && kept.start_index >= statedOrders) {
				deps.shortListPages?.delete(key);
			}
		}
	}
	const short = shortPageTotals(deps.shortListPages, year);
	return {
		orderCount: position.orders_seen - (position.repeated_rows ?? 0),
		short: {
			...short,
			statedOrders: statedOrders ?? short.statedOrders,
		},
		statedOrders,
		truncated: walk.truncated,
		unparseableDateCount: position.undated_rows,
		...(position.page_repeated && !readAllStated ? { pageRepeated: true } : {}),
	};
}

/** The year walk's part of the `orders` STATE cursor. */
export type YearWalkProgress = Pick<
	OrdersStateShape,
	"years" | "resume" | "shortListPages"
>;

/**
 * The saved year position as this store may use it. Amazon keeps order
 * history per store, so years read on one store say nothing about
 * another: when a store is saved and the current one differs, years,
 * resume points and short pages start empty, and the older years are
 * read on this store instead of skipped. A saved position with no
 * store counts as the current store's.
 */
export function yearPositionForStore(
	prior: {
		resume?: OrdersStateShape["resume"];
		shortListPages?: OrdersStateShape["shortListPages"];
		store?: string | undefined;
		years?: YearsCursor | undefined;
	},
	store: AmazonStore,
): YearWalkProgress {
	if (prior.store && prior.store !== store.id) {
		return { years: {} };
	}
	return {
		years: prior.years ?? {},
		...(prior.resume ? { resume: prior.resume } : {}),
		...(prior.shortListPages ? { shortListPages: prior.shortListPages } : {}),
	};
}

/** What `walkOrderYears` leaves for `collect()` to finish the run with. */
export interface YearWalkResult {
	ordersSeen: number;
	ordersStateEmitted: boolean;
	yearSweepFinished: boolean;
	/** The walk said how many orders still lack items: no other count of
	 *  `order_items` may follow. */
	itemsMissingSaid?: boolean;
}

/**
 * Walk the planned years, emit each year's orders and a STATE after each
 * finished year, and stop with the orders read when Amazon (or the walk
 * budget) stops the walk part way. First the current and previous year are
 * re-read, then come the years no run has read to the end, then the older
 * years that hold an order no run could read; the last two continue from
 * where the last run stopped (`priorState.resume`). `buildStateCursor` assembles the `orders`
 * STATE cursor around the year cursors and resume points it is given.
 */
export async function walkOrderYears(
	page: Page,
	deps: EmitDeps,
	flags: RunFlags,
	years: readonly number[],
	priorState: YearWalkProgress,
	buildStateCursor: (walked: YearWalkProgress) => OrdersStateShape,
	pace: (ms: number) => Promise<void> = politeDelay,
): Promise<YearWalkResult> {
	const { emit, emittedAt, progress } = deps;
	const leftOut = leftOutKinds(deps);
	// A walk that sends neither list would mark years as read while nothing of
	// them was saved.
	if (leftOut.length === 2) {
		return {
			ordersSeen: 0,
			ordersStateEmitted: false,
			yearSweepFinished: false,
		};
	}
	// A full refresh looks again at every year, also one given up on: no
	// year mark, saved place or kept count carries into it.
	const yearsState = deps.fullRefresh ? {} : (priorState.years ?? {});
	const newYearsState: YearsCursor = { ...yearsState };
	const newResume = new Map<string, YearResume>(
		deps.fullRefresh
			? []
			: // Without order numbers the year goes on from `start_index` alone.
				Object.entries(priorState.resume ?? {}).map(([year, saved]) => [
					year,
					{ ...saved, last_order_ids: saved.last_order_ids ?? [] },
				]),
	);
	deps.shortListPages ??= new Map();
	if (deps.fullRefresh) {
		deps.shortListPages.clear();
	} else if (deps.shortListPages.size === 0 && priorState.shortListPages) {
		for (const [key, keptPage] of Object.entries(priorState.shortListPages)) {
			deps.shortListPages.set(key, { ...keptPage });
		}
	}
	const shortListPages = deps.shortListPages;
	let ordersStateEmitted = false;
	const buildOrdersStateCursor = (): OrdersStateShape =>
		buildStateCursor({
			years: newYearsState,
			...(newResume.size > 0 ? { resume: Object.fromEntries(newResume) } : {}),
			...(shortListPages.size > 0
				? { shortListPages: Object.fromEntries(shortListPages) }
				: {}),
		});
	// A kept page's count is saved the moment it changes, so a run stopped
	// after that page keeps the count it saved.
	deps.persistShortListPages = async () => {
		await emit({
			type: "STATE",
			stream: "orders",
			cursor: buildOrdersStateCursor(),
		});
		ordersStateEmitted = true;
	};

	// Tracks whether the loop below has emitted STATE at least once, so
	// the trailing fallback emit (below the loop) fires exactly when the
	// loop emitted nothing — including "every planned year is frozen",
	// which `years.length === 0` does not cover.
	let ordersSeen = 0;
	// Amazon stopped the walk: no order page is asked for after that. Such a
	// sync's position is not kept, so a later sync would open the same pages.
	let stoppedByAmazon = false;

	// An earlier version also froze last year: such a mark counts for nothing,
	// also later, when it was set before the year's returns were in.
	const lacksList = (year: number): boolean =>
		lacksAskedList(yearsState[String(year)], deps);
	const isFrozen = (year: number): boolean => {
		const saved = yearsState[String(year)];
		return (
			isYearClosed(year, emittedAt) &&
			saved?.frozen === true &&
			readAfterReturns(year, saved) &&
			!lacksList(year)
		);
	};
	for (const year of years) {
		if (isFrozen(year)) {
			connectorDiagnostic("amazon", "year_skipped_frozen", { year });
			await progress(
				skippedYearNotice(year, yearsState[String(year)], "already complete"),
			);
		}
	}
	// Three groups, in this order:
	//  1. The current and previous year, when some run read them to the end:
	//     re-read from the top for changes. While another group waits this
	//     may use only half the page budget, and the two years share that
	//     allowance, so a heavy current year cannot keep last year's changes
	//     out of every sync: each year gets its share in every sync, newest
	//     orders first, which is where a December refund shows in January.
	//     No place is saved for a cut re-read: the list shifts under it as
	//     new orders arrive, and the next sync reads from the top again.
	//  2. Years no run has read to the end. Each continues from where the last
	//     run stopped (`resume`), so each run reads pages no run has read
	//     before and the walk reaches every older year in time.
	//  3. Older years read to the end that hold an order no run could read,
	//     or a short page still asked again. Their other orders are stored,
	//     so they come last. A year that only owes a short page opens only
	//     that page; one that owes an unreadable order is read to its end
	//     again, and the one tried longest ago is next, so every one is
	//     read in time, however many there are.
	const walkable = years.filter((year) => !isFrozen(year));
	// An old year that lacks a list now asked for counts as not read: it is
	// walked to its end, from a saved place when a sync stops part way.
	const readToTheEnd = (year: number): boolean =>
		!lacksList(year) &&
		Boolean(
			hasScrapeTime(yearsState[String(year)]) ||
				yearsState[String(year)]?.undated_rows ||
				yearsState[String(year)]?.short_pages,
		);
	const reReads = walkable.filter(
		(year) => readToTheEnd(year) && !isYearClosed(year, emittedAt),
	);
	const unread = walkable.filter((year) => !readToTheEnd(year));
	// A year listed only to find orders without items: after the other unread
	// years, and not at all once every one is found.
	const onlySought = (year: number): boolean => {
		const saved = yearsState[String(year)];
		return Boolean(
			saved?.seek_items &&
				!saved.without?.some((kind) => !leftOut.includes(kind)) &&
				(hasScrapeTime(saved) || saved.undated_rows || saved.short_pages),
		);
	};
	const triedAt = (year: number): string =>
		newResume.has(String(year))
			? ""
			: (yearsState[String(year)]?.tried_at ?? "");
	const retries = walkable
		.filter((year) => readToTheEnd(year) && isYearClosed(year, emittedAt))
		.sort((a, b) => triedAt(a).localeCompare(triedAt(b)));
	const reReadPageLimit =
		flags.maxListPages === undefined
			? undefined
			: unread.length + retries.length > 0
				? Math.floor(flags.maxListPages / 2)
				: flags.maxListPages;
	let reReadsLeft = reReads.length;

	// False once a year ends early (recognized stop, truncation, a re-read cut
	// short, a year continued from an earlier run). Coverage below then stays
	// unclaimed: its denominator only counts the orders this run listed, so it
	// would read as complete while other pages were not read this run.
	let yearSweepFinished = true;
	const shortYears: ShortYears = new Map();
	let unreadYearFinished = false;
	for (const year of [
		...reReads,
		...unread.filter((other) => !onlySought(other)),
		...unread.filter(onlySought),
		...retries,
	]) {
		if (onlySought(year) && unfoundOrders(deps).length === 0) {
			newResume.delete(String(year));
			continue;
		}
		const prior = yearsState[String(year)];
		const reRead = reReads.includes(year);
		const resumeFrom = reRead ? undefined : newResume.get(String(year));
		if ((resumeFrom?.start_index ?? 0) > 0) yearSweepFinished = false;
		const pageBudget = flags.maxListPages;
		if (reRead && reReadPageLimit !== undefined) {
			// This year's share of what is left of the re-read allowance, so
			// the other re-read year still gets its turn in this sync. A year
			// the other one does not need pages for lends them: its size is
			// known from the run that read it to the end.
			const pagesLeft = Math.max(
				0,
				reReadPageLimit - (flags.listPagesRead ?? 0),
			);
			const equalShare = Math.ceil(pagesLeft / Math.max(1, reReadsLeft));
			const reserve = reReads
				.filter(
					(other) =>
						other !== year && walkable.indexOf(other) > walkable.indexOf(year),
				)
				.reduce((sum, other) => {
					const count = yearsState[String(other)]?.order_count ?? 0;
					return sum + Math.ceil(count / START_INDEX_STEP) + 1;
				}, 0);
			const share = Math.max(equalShare, pagesLeft - reserve);
			flags.maxListPages = (flags.listPagesRead ?? 0) + share;
		}
		if (reRead) reReadsLeft -= 1;
		// A prior `years[<year>].order_count > 0` is this connection's own
		// record that Amazon has listed orders for this account in THIS year
		// before. It is what makes a later "no orders in <year>" page a
		// contradiction to escalate rather than a result to trust. Read here,
		// next to the year cursor it derives from, and passed down explicitly.
		// A closed year that only owes kept short pages opens only those
		// pages: the rest of the year was read to its end and is stored.
		const retryShortPages =
			retries.includes(year) &&
			Boolean(prior?.short_pages) &&
			!prior?.undated_rows &&
			resumeFrom === undefined &&
			[...shortListPages.values()].some((keptPage) => keptPage.year === year);
		if (retryShortPages) yearSweepFinished = false;
		// A walk that stops before the year's end keeps what the year was
		// walked without.
		if (prior && leftOut.length > 0) {
			newYearsState[String(year)] = {
				...prior,
				without: kindsUnion(prior.without, leftOut),
			};
		}
		// Lists missing from pages this walk does not open again.
		const earlierWithout = retryShortPages
			? prior?.without
			: resumeFrom?.without;
		let yearResult: Awaited<ReturnType<typeof runYear>>;
		try {
			yearResult = await runYear(
				page,
				deps,
				flags,
				year,
				priorOrdersEvidenceForYear(yearsState, year),
				resumeFrom,
				pace,
				{
					priorOrderCount: prior?.order_count ?? 0,
					retryShortPages,
				},
			);
		} catch (error) {
			const code = error instanceof Error ? error.message : "";
			const stoppedAt =
				flags.walkPosition?.year === year
					? flags.walkPosition.resume
					: undefined;
			if (
				reRead &&
				reReadPageLimit !== undefined &&
				code === "amazon_walk_page_budget" &&
				(flags.listPagesRead ?? 0) < (pageBudget ?? 0)
			) {
				// The re-read used its share: the rest of the budget goes to
				// the other years, and this year is read from the top again
				// next sync.
				flags.maxListPages = pageBudget;
				yearSweepFinished = false;
				connectorDiagnostic("amazon", "re_read_cut_for_unread_years", {
					year,
					pages_read: flags.listPagesRead ?? 0,
				});
				continue;
			}
			flags.maxListPages = pageBudget;
			// When Amazon stops the walk part way (sign-in again, a challenge, a
			// page that will not load), the orders already read are kept and the
			// run ends with them, rather than failing and losing every one. Count
			// orders read, not sent: a run with a start date, or with nothing
			// new, can read many pages and send none.
			const ordersRead = flags.ordersRead ?? 0;
			if (ordersRead === 0 || !AMAZON_MID_WALK_STOP_RE.test(code)) {
				throw error;
			}
			yearSweepFinished = false;
			// Not frozen and not marked read to the end. Only a re-read starts
			// at the top again; any other year continues next run from the
			// page this one stopped before.
			if (!reRead && stoppedAt) {
				const without = kindsUnion(resumeFrom?.without, leftOut);
				newResume.set(String(year), {
					...stoppedAt,
					...(without.length > 0 ? { without } : {}),
				});
			}
			connectorDiagnostic("amazon", "stopped_early_kept_orders", {
				code,
				year,
				orders_kept: ordersRead,
				resume_start_index: newResume.get(String(year))?.start_index ?? null,
			});
			// Only our own limit, and only when the next run starts further on. A
			// run that spent its limit on re-reads would stop here again.
			const stoppedAtOwnLimit = AMAZON_OWN_LIMIT_RE.test(code);
			stoppedByAmazon = !stoppedAtOwnLimit;
			// Every order is stored and this run only looked again: nothing to
			// report as missing, and a skip would make DataConnect drop what the
			// STATE below saves.
			const onlyReadAgain =
				stoppedAtOwnLimit && (unread.length === 0 || retries.includes(year));
			const positionSaved =
				!reRead &&
				(unreadYearFinished ||
					((stoppedAt?.start_index ?? 0) > 0 && stoppedAt !== resumeFrom));
			const diagnostics = { code, year, orders_kept: ordersRead };
			if (!onlyReadAgain) {
				await emit(
					stoppedAtOwnLimit && positionSaved
						? moreToCome({
								stream: "orders",
								reason: "order_history_deferred",
								message: `Your Amazon order history is too long for one sync. This one stopped in ${year}, and the next syncs read the rest.`,
								boundary: "order_list_pages",
								positionSaved,
								read: flags.listPagesRead ?? 0,
								diagnostics,
							})
						: {
								type: "SKIP_RESULT",
								stream: "orders",
								reason: "amazon_stopped_early",
								message: `Amazon stopped the order history at ${year}; kept the ${ordersRead} orders read before it.`,
								diagnostics,
							},
				);
			}
			// The orders read are real: never follow with "no orders on this store".
			ordersSeen += ordersRead;
			// Save fingerprints, hydration and where to continue; the stopped
			// year is not marked read, so nothing is frozen or advanced.
			await emit({
				type: "STATE",
				stream: "orders",
				cursor: buildOrdersStateCursor(),
			});
			ordersStateEmitted = true;
			break;
		}
		flags.maxListPages = pageBudget;
		const {
			orderCount: yearOrderCount,
			short,
			truncated,
			unparseableDateCount,
			pageRepeated,
		} = yearResult;

		ordersSeen += yearOrderCount;
		if (truncated) yearSweepFinished = false;
		else if (!reRead) unreadYearFinished = true;
		// A year with orders Amazon counts but did not show, or showed in a
		// form that could not be read, is not a complete sweep, however the
		// walk ended. applyYearCompletionState says what is missing.
		if (
			short.pendingMissing > 0 ||
			short.givenUpTotal > 0 ||
			unparseableDateCount > 0 ||
			pageRepeated
		) {
			yearSweepFinished = false;
		}
		// The walk reached the year's end: nothing is left to continue, and
		// the year state counts every page, including those earlier runs read.
		// A year that only owed kept pages has no place saved either.
		newResume.delete(String(year));
		await applyYearCompletionState({
			collectionMode: deps.collectionMode,
			emit,
			emittedAt,
			newYearsState,
			prior,
			progress,
			pageRepeated,
			replacesLists: deps.replacesLists,
			short,
			shortListPages,
			shortYears,
			truncated,
			unparseableDateCount,
			without: kindsUnion(earlierWithout, leftOut),
			year,
			yearOrderCount,
		});
		// Carry the per-order fingerprint map and known-hydrated order map
		// forward alongside the year cursors so the next run can suppress
		// re-scraped orders whose body is unchanged modulo the run clock, and
		// skip re-fetching detail for orders whose list surface has not
		// moved. NOT pruned: orders is a partial scan (frozen years are
		// skipped, so their ids are never re-seen).
		await emit({
			type: "STATE",
			stream: "orders",
			cursor: buildOrdersStateCursor(),
		});
		ordersStateEmitted = true;
	}
	// Every order looked for is found: no year is listed for them any more.
	let marksDropped = false;
	if (deps.soughtOrders && unfoundOrders(deps).length === 0) {
		for (const [year, saved] of Object.entries(newYearsState)) {
			if (!saved?.seek_items) continue;
			const { seek_items: _found, ...rest } = saved;
			newYearsState[year] = rest;
			marksDropped = true;
		}
	}
	const drained =
		!stoppedByAmazon && (await drainWaitingOrders(page, deps, flags, pace));
	if (drained || marksDropped) {
		await emit({
			type: "STATE",
			stream: "orders",
			cursor: buildOrdersStateCursor(),
		});
		ordersStateEmitted = true;
	}
	const itemsMissingSaid = await sayItemsStillMissing(deps, newYearsState, {
		// A year not read to its end may hold more than is counted.
		listsOpen: years.some((year) => {
			const saved = newYearsState[String(year)];
			return (
				!saved ||
				newResume.has(String(year)) ||
				saved.seek_items === true ||
				!hasScrapeTime(saved)
			);
		}),
		stoppedByAmazon,
	});
	if (shortYears.size > 0) await reportShortYears(emit, shortYears);
	// Nor is a run that skipped a year with missing orders.
	if (Object.values(newYearsState).some(hasMissingOrders)) {
		yearSweepFinished = false;
	}
	return {
		ordersSeen,
		ordersStateEmitted,
		yearSweepFinished,
		...(itemsMissingSaid ? { itemsMissingSaid } : {}),
	};
}

// ─── Incremental year planning ───────────────────────────────────────────

/** Orders on one full page of Amazon's list. */
const LIST_PAGE_ORDERS = 10;

/**
 * Up to 0.2.45, a list page that could not be read, or that showed no orders
 * yet, counted as the end of its year, so the orders on it and after it are
 * missing. Such a year always ends on a full page. It is read once more: with the
 * same count it is frozen, with a new one it holds what was missing.
 */
const mayHaveEndedEarly = (year: YearState): boolean =>
	!year.frozen &&
	!year.short_given_up &&
	year.order_count > 0 &&
	year.order_count % LIST_PAGE_ORDERS === 0;

/** The lists this sync leaves out. */
export function leftOutKinds(deps: {
	wantsItems: boolean;
	wantsOrders: boolean;
}): OrderKind[] {
	return [
		...(deps.wantsOrders ? [] : (["orders"] as const)),
		...(deps.wantsItems ? [] : (["order_items"] as const)),
	];
}

function kindsUnion(
	...lists: ReadonlyArray<readonly OrderKind[] | undefined>
): OrderKind[] {
	return [...new Set(lists.flatMap((list) => list ?? []))].sort();
}

/** Whether a year was walked without a list that this sync asks for. */
function lacksAskedList(
	saved: YearState | undefined,
	asked: { wantsItems: boolean; wantsOrders: boolean },
): boolean {
	const leftOut = leftOutKinds(asked);
	return Boolean(
		saved?.without?.some((kind) => !leftOut.includes(kind)) ||
			(saved?.seek_items && leftOut.length === 0),
	);
}

/**
 * Given the full set of discovered years and prior year state, return the
 * subset that should be scraped on this run.
 *
 * Invariants:
 *   - Current year is always included (orders are ongoing).
 *   - Previous year is always included (returns / late-arriving shipments
 *     can post after year-end).
 *   - Any year ≥2 years ago whose `last_scraped` is on or after
 *     1 February of the year after it is skipped — a reading that late
 *     saw the year's returns and refunds settle, and re-scraping it on
 *     every incremental run is unbounded behaviour. A year last read
 *     before that (its new reading may have stopped half way, keeping
 *     the old `last_scraped`) is planned once more; a full reading
 *     moves `last_scraped`, and a reading cut again leaves it where it
 *     was, so the year is planned again.
 *   - A year walked without a list this sync asks for (`without`, against
 *     `asked`) is planned again.
 *   - Any year ≥2 years ago with NO prior `last_scraped` (newly discovered)
 *     is included so first-time discovery still works.
 *   - If there is no prior scraped state at all (first run), all years are
 *     returned so the initial backfill completes normally.
 *
 * This function is exported for unit testing. The `currentYear` parameter
 * is injected to keep the function pure (no `new Date()` at call time).
 */
export function planIncrementalYears(
	years: number[],
	yearsState: YearsCursor,
	currentYear: number,
	asked: { wantsItems: boolean; wantsOrders: boolean } = {
		wantsItems: false,
		wantsOrders: false,
	},
): { planned: number[]; skipped: Array<{ year: number; reason: string }> } {
	// If there is no prior scraped state at all, treat this as a first run —
	// return all discovered years so the initial backfill completes normally.
	const hasAnyScrapeHistory = Object.values(yearsState).some(hasScrapeTime);
	if (!hasAnyScrapeHistory) {
		return { planned: [...years], skipped: [] };
	}

	const planned: number[] = [];
	const skipped: Array<{ year: number; reason: string }> = [];
	const prevYear = currentYear - 1;

	for (const year of years) {
		if (year >= prevYear) {
			// Current and previous year are always eligible.
			planned.push(year);
			continue;
		}
		const prior = yearsState[String(year)];
		if (
			prior?.last_scraped &&
			readAfterReturns(year, prior) &&
			!mayHaveEndedEarly(prior) &&
			!lacksAskedList(prior, asked)
		) {
			// Historical year with prior state: skip to prevent unbounded re-scrape.
			skipped.push({
				year,
				reason: `prior state last_scraped=${prior.last_scraped}`,
			});
		} else {
			// Newly discovered historical year (no prior state), one that may
			// have ended early, or one last read before 1 February of the
			// year after it: include once.
			planned.push(year);
		}
	}

	return { planned, skipped };
}

/**
 * True when a run read every year Amazon lists on this store, found no order
 * in any of them, and this connection has never stored one: nothing proves
 * the account orders HERE. Frozen or skipped years always carry stored orders,
 * so they make this false.
 */
export function noOrdersOnStore(
	yearsRead: readonly number[],
	ordersSeen: number,
	yearsState: YearsCursor,
): boolean {
	if (yearsRead.length === 0 || ordersSeen > 0) {
		return false;
	}
	return !Object.values(yearsState).some(
		(year) => (year?.order_count ?? 0) > 0,
	);
}

/**
 * The browser's cookies, for `resolveAmazonStore`. Never throws: a context
 * that cannot list cookies (a host that hands over a restricted context, a
 * test double) just gives that signal no say.
 */
export async function readStoreCookies(
	context: Pick<BrowserContext, "cookies"> | undefined,
): Promise<Awaited<ReturnType<BrowserContext["cookies"]>>> {
	try {
		return (await context?.cookies?.()) ?? [];
	} catch {
		return [];
	}
}

/** What the person is told when their store showed no orders. */
export function amazonNoOrdersOnStoreMessage(store: AmazonStore): string {
	return `No orders on ${store.name} for this Amazon account. If you shop on another Amazon store (amazon.ca, amazon.co.uk, amazon.de, ...), pick that store and connect again.`;
}

// ─── Main ────────────────────────────────────────────────────────────────

// Guarded so `import "./index.ts"` in tests doesn't spin up the runtime
/**
 * A stopped Amazon sync gives DataConnect a reason it knows (a recovery hint)
 * and one plain sentence. The thrown text goes to the run log. The first
 * matching rule decides, so the sign-in stops come before the page stops.
 */
export const normalizeAmazonTerminalError: NormalizeTerminalError = plainStops(
	"amazon",
	[
		{
			hint: "refresh_credentials",
			match: /source_auth_or_challenge|amazon_session_required/,
			sentence: "Amazon asked for a new sign-in, so sign in again.",
		},
		{
			hint: "manual_action_required",
			match:
				/amazon_login_manual_incomplete|amazon_login_unexpected_ui|amazon_2fa_not_provided/,
			sentence: "Finish the Amazon sign-in in the secure browser.",
		},
		{
			hint: "refresh_credentials",
			match: /amazon_login_incomplete_after_submit/,
			sentence: "Amazon did not finish signing in, so sign in again.",
		},
		{
			hint: "manual_action_required",
			match: /amazon_empty_history_after_prior_orders/,
			sentence:
				"Check your Amazon order history in a browser, then try this sync again.",
		},
		{
			hint: "update_selector",
			match: /amazon_empty_list_page_selector_drift/,
			sentence:
				"Amazon's order page looks different, so it cannot be read yet.",
		},
		{
			hint: "retry_by_runtime",
			match:
				/amazon_empty_list_page_empty_first_page_without_terminal_signal|amazon_empty_list_page_empty_later_page_without_end_signal|amazon_empty_list_page_renderer_diagnostics_failed|amazon_list_page_navigation_failed|amazon_list_page_no_orders_shown|amazon_list_page_read_failed|amazon_list_page_readiness_timeout|amazon_walk_page_budget|amazon_walk_time_budget/,
			sentence:
				"Amazon's order list did not finish loading, and the next sync will continue.",
		},
	],
);

// and block the Node event loop on stdin. Only fires when this module
// IS the process entry point (i.e. `tsx connectors/amazon/index.ts`).
if (isMainModule(import.meta.url)) {
	runConnector({
		name: "amazon",
		normalizeTerminalError: normalizeAmazonTerminalError,
		validateRecord,
		// See the chase declaration: without this the runtime resolves `{}`, never
		// raises the `credentials` INTERACTION, and Amazon's hand-off says "no
		// optional sign-in details were provided" without naming the fields the
		// owner must supply.
		auth: { kind: "env", required: ["AMAZON_USERNAME", "AMAZON_PASSWORD"] },
		// Persistent profile keeps cookies and session state across runs; browser
		// mode is selected by the deployment, not by this connector.
		browser: { profileName: "amazon" },
		async ensureSession({
			assist,
			capture,
			checkpoint,
			completeAssistance,
			context,
			credentials,
			onCredentialSubmit,
			page,
			sendInteraction,
		}): Promise<void> {
			// The store to sign in to and read (stores.ts): PDPP_AMAZON_STORE,
			// else the store this profile is already signed in to, else amazon.com.
			const { store } = resolveAmazonStore({
				cookies: await readStoreCookies(context),
				pageUrl: page.url(),
				requested: process.env.PDPP_AMAZON_STORE,
			});
			await ensureAmazonSession({
				assist,
				...(capture ? { capture } : {}),
				checkpoint,
				completeAssistance,
				context,
				credentials,
				onCredentialSubmit,
				ordersUrl: ordersUrl(store),
				page,
				sendInteraction,
				signInUrl: signInUrl(store),
			});
			await checkpoint("amazon-deep-session-check");
			const deepOk = await deepSessionCheck(page, store);
			if (!deepOk) {
				throw new Error("amazon_session_required");
			}
		},
		async collect(ctx: BrowserCollectContext): Promise<void> {
			const {
				scope,
				state,
				emitRecord,
				emit,
				progress,
				capture,
				emittedAt,
				page,
				context,
				credentials,
				sendInteraction,
			} = ctx;
			const requested = new Map((scope?.streams || []).map((s) => [s.name, s]));
			const wantsItems = requested.has("order_items");
			const wantsOrders = requested.has("orders");
			// THE STORE (stores.ts). Amazon keeps order history per store, so
			// every page this run reads is on ONE store: the one asked for
			// (PDPP_AMAZON_STORE), else the store of the page the run was handed
			// (the hosted service signs in on the person's store and hands over
			// its page), else the one store the browser is signed in to, else
			// amazon.com.
			const storeChoice = resolveAmazonStore({
				cookies: await readStoreCookies(context),
				pageUrl: page.url(),
				requested: process.env.PDPP_AMAZON_STORE,
			});
			const { store } = storeChoice;
			connectorDiagnostic("amazon", "store_resolved", {
				from: storeChoice.from,
				store: store.name,
				...(storeChoice.unknownRequest ? { unknown_request: true } : {}),
			});
			await progress(
				`Reading your Amazon orders on ${store.name}${
					storeChoice.unknownRequest
						? ` (PDPP_AMAZON_STORE names no Amazon store; using ${store.name})`
						: ""
				}`,
			);
			const flags: RunFlags = {
				detailAttempts: 0,
				walkDeadlineAt: Date.now() + AMAZON_WALK_BUDGET_MS,
				listPagesRead: 0,
				maxListPages: AMAZON_WALK_PAGE_BUDGET,
				maxDetailAttempts: detailPagesPerRun(ctx.recoveryOnly === true),
				detailCaptured: false,
				failedDetailCaptured: false,
				repairAttempted: false,
				sessionRepairRequired: false,
				temporaryDetailFailures: 0,
			};

			// Seeded once for the whole run; mutated in place by the forward walk
			// and by the recovery pass.
			const hydratedOrders = readPriorHydratedOrders(state);
			const enrichedOrders = readPriorHydratedOrders(state, "enrichedOrders");
			const waitingOrders = readPriorWaitingOrders(state);
			const waitingFailed = readPriorWaitingFailed(state);
			const waitingSignIn = readPriorWaitingSignIn(state);
			const shortDetailReads = readPriorShortDetailReads(state);
			// Short pages kept on another store are not this store's pages.
			// A saved position with no store counts as this store's.
			const savedStore = (state.orders as OrdersStateShape | undefined)?.store;
			const shortListPages =
				savedStore && savedStore !== store.id
					? new Map<string, ShortListPage>()
					: readPriorShortListPages(state);

			// Per-order fingerprint cursor (excludes the run-clock `fetched_at`).
			// One cursor for the whole orders stream — order ids are globally
			// unique across years. Only opened when orders are requested. NOT
			// pruned: orders is a partial scan (year-freezing skips historical
			// years — see emitOrderAndItems).
			const ordersFingerprintCursor = requested.has("orders")
				? openFingerprintCursor(state.orders, {
						excludeFromFingerprint: ["fetched_at"],
						priorFingerprints: readPriorOrderFingerprints(state),
					})
				: undefined;

			// Order-item detail coverage is only meaningful when the detail-enriched
			// `order_items` stream is in scope. When it is not requested, the
			// accumulator stays undefined and processListOrder records nothing.
			const orderItemsCoverage = wantsItems
				? newOrderItemsCoverage()
				: undefined;
			// `orders` list-stream coverage is only meaningful when `orders` itself
			// is in scope — mirrors the `wantsItems`-gated accumulator above.
			const ordersCoverage = wantsOrders ? newOrdersCoverage() : undefined;
			const deps: EmitDeps = {
				capture,
				context,
				credentials,
				emit,
				emitRecord,
				emittedAt,
				hydratedOrders,
				enrichedOrders,
				orderItemsCoverage,
				isRecordSelected: ctx.isRecordSelected,
				itemResourcesRestricted:
					requested.get("order_items")?.resources !== undefined,
				ordersCoverage,
				ordersFingerprintCursor,
				progress,
				sendInteraction,
				skipDetail: process.env.PDPP_AMAZON_SKIP_DETAIL === "1",
				collectionMode: ctx.collectionMode,
				fullRefresh: ctx.collectionMode === "full_refresh",
				replacesLists: ctx.replacesLists,
				shortDetailReads,
				shortListPages,
				store,
				waitingOrders,
				waitingFailed,
				waitingSignIn,
				wantsItems,
				wantsOrders,
			};

			const gapRecovery =
				await recoverPendingOrderItemDetailGapsBeforeForwardRun(
					page,
					{
						capture,
						context,
						credentials,
						// A live run's one detail page goes to the newest order (the zip);
						// pending gaps stay for a recovery-only run.
						detailGaps: ctx.recoveryOnly === true ? ctx.detailGaps : [],
						emit,
						emitRecord,
						isRecordSelected: ctx.isRecordSelected,
						orderDeps: deps,
						requestDetailGapPage:
							ctx.recoveryOnly === true ? ctx.requestDetailGapPage : undefined,
						sendInteraction,
						store,
					},
					flags,
					{ recoveryOnly: ctx.recoveryOnly === true, wantsItems },
				);
			if (gapRecovery.stoppedWithPending) {
				connectorDiagnostic("amazon", "gap_recovery_stopped_pending", {
					stopped_with_pending: true,
				});
				await progress(
					"Some order items are still missing; the next run will keep trying",
				);
			}
			if (gapRecovery.suppressForward) {
				if (wantsOrders && gapRecovery.recovered > 0) {
					await emit({
						type: "STATE",
						stream: "orders",
						cursor: buildRecoveryOrdersStateCursor(
							(state.orders ?? {}) as OrdersStateShape,
							deps,
							store,
						),
					});
				}
				return;
			}

			if (requested.has("profile")) {
				await collectAmazonProfile(page, { emit, emitRecord }, store);
			}

			// STATE is stream-keyed per Collection Profile: `state` is
			// { <stream>: <cursor>, ... }. We write STATE stream='orders'
			// cursor={years:{...}}, so reads must go through state.orders.
			const ordersState = (state.orders ?? {}) as OrdersStateShape;
			const legacyYears = (state as { years?: YearsCursor }).years;
			// Years, resume points and short pages saved on another store
			// start empty here; with no store saved they count as this
			// store's (see `yearPositionForStore`).
			const priorPosition = yearPositionForStore(
				{
					years: ordersState.years ?? legacyYears ?? {},
					resume: ordersState.resume,
					shortListPages: ordersState.shortListPages,
					store: ordersState.store,
				},
				store,
			);
			const priorYears: YearsCursor = priorPosition.years ?? {};
			// Years an earlier run finished listing are listed once more when
			// grocery orders may still carry old item prices.
			const priceReplay = reopenYearsForItemPriceReplay(
				priorYears,
				hydratedOrders,
				ordersState.item_price_epoch,
			);
			// A full refresh looks again at every year, also one given up
			// on: no year mark carries into its planning or its walk.
			const saved = reopenYearsWithLostOrders(
				{
					years: lookAgainAtUnreadRows(priceReplay.years, emittedAt),
					...(priorPosition.resume ? { resume: priorPosition.resume } : {}),
				},
				waitingOrders,
			);
			const sought = seekOrdersWithoutItems(ordersState, saved.years, deps);
			const yearsState: YearsCursor =
				ctx.collectionMode === "full_refresh" ? {} : sought.years;
			if (priceReplay.reopened.length > 0) {
				connectorDiagnostic("amazon", "item_price_replay_years_reopened", {
					years: priceReplay.reopened.length,
				});
			}

			await progress("Amazon session verified; discovering years");
			const discovery = await discoverYears(page, calendarYearOf(emittedAt));
			const discoveredYears = discovery.years;
			let years: number[];
			// Targeted-year override for spot checks and explicit backfills.
			// Bypasses incremental planning entirely.
			if (process.env.PDPP_AMAZON_YEARS) {
				const filter = new Set(
					process.env.PDPP_AMAZON_YEARS.split(",").map((y) => Number(y.trim())),
				);
				years = discoveredYears.filter((y) => filter.has(y));
			} else {
				// Incremental planning: bound the year set so historical years with
				// prior scraped state are not re-scraped on every run.
				const currentYear = calendarYearOf(emittedAt);
				const { planned, skipped } = planIncrementalYears(
					discoveredYears,
					yearsState,
					currentYear,
					deps,
				);
				for (const { year, reason } of skipped) {
					connectorDiagnostic("amazon", "year_skipped_incremental", {
						year,
						reason,
					});
					await progress(
						skippedYearNotice(
							year,
							yearsState[String(year)],
							"already collected",
						),
					);
				}
				years = planned;
			}
			await progress(`Years to scrape: ${years.join(", ")}`);

			// Capture fixtures (gated on PDPP_CAPTURE_FIXTURES=1). One orders-list
			// page per year and one order-detail page overall is enough to drive
			// offline parser tests — more just bloats the fixture tree.

			const priorWalk: YearWalkProgress = {
				years: yearsState,
				...(saved.resume ? { resume: saved.resume } : {}),
				...(shortListPages.size > 0
					? { shortListPages: Object.fromEntries(shortListPages) }
					: {}),
			};
			const buildOrdersStateCursor = (
				walked: YearWalkProgress = priorWalk,
			): OrdersStateShape =>
				buildAmazonOrdersStateCursor(
					walked,
					ordersFingerprintCursor,
					hydratedOrders,
					enrichedOrders,
					waitingOrders,
					shortDetailReads,
					store,
					waitingFailed,
					{ itemsSought: sought.itemsSought, waitingSignIn },
				);
			const {
				itemsMissingSaid,
				ordersSeen,
				ordersStateEmitted,
				yearSweepFinished: walkFinished,
			} = await walkOrderYears(
				page,
				deps,
				flags,
				years,
				priorWalk,
				buildOrdersStateCursor,
			);
			// Without the list of years, the walk did not cover the whole history.
			const yearSweepFinished = walkFinished && !discovery.failed;
			// NO ORDERS ON THIS STORE. Every year Amazon lists came back empty and
			// this connection never stored an order: either the account has never
			// ordered, or it orders on another Amazon store (a Canadian account
			// signs in on amazon.com too, but its orders are on amazon.ca). Say
			// which store was read, so the person can pick theirs.
			if (
				wantsOrders &&
				!discovery.failed &&
				!process.env.PDPP_AMAZON_YEARS &&
				noOrdersOnStore(years, ordersSeen, yearsState)
			) {
				await emit({
					type: "SKIP_RESULT",
					stream: "orders",
					reason: "amazon_no_orders_on_store",
					message: amazonNoOrdersOnStoreMessage(store),
					diagnostics: { store: store.name, years_read: years.length },
				});
			}
			// The loop may emit no STATE at all — every planned year frozen, or no
			// years discovered — even though the recovery pass above hydrated
			// gaps or a prior run's `hydratedOrders` map is non-empty. Without
			// this, that durable progress would never reach a STATE emit this run.
			if (shouldEmitTrailingOrdersState(ordersStateEmitted, hydratedOrders)) {
				await emit({
					type: "STATE",
					stream: "orders",
					cursor: buildOrdersStateCursor(),
				});
			}

			// Both year readings threw: only the current year was read, so
			// say so in a form the next sync retries, and claim no complete
			// coverage below. The plain skip also keeps the older position,
			// so the current year is read again rather than left as the
			// whole history.
			if (discovery.failed && (wantsOrders || wantsItems)) {
				await emit({
					type: "SKIP_RESULT",
					stream: wantsOrders ? "orders" : "order_items",
					reason: "list_page_read_failed",
					message: `Amazon's list of order years could not be read, so only ${calendarYearOf(emittedAt)} was read this time; the next sync will look for the older years again.`,
					recovery_hint: { action: "retry_by_runtime", retryable: true },
					diagnostics: {
						current_year: calendarYearOf(emittedAt),
						years_read: years.length,
					},
				});
			}

			// After every scraped year settles, emit one run-level `order_items`
			// DETAIL_COVERAGE: the order list is a real "considered" denominator, so
			// the console can tell a fully-hydrated run from one that degraded some
			// order-detail fetches without inferring it from gaps alone. No-ops when
			// order_items is out of scope or no order was considered.
			if (yearSweepFinished && orderItemsCoverage && !itemsMissingSaid) {
				await emitOrderItemsCoverage(deps, orderItemsCoverage);
			}
			// Same honesty posture as order_items: emit once the year sweep
			// completes, including the zero-considered steady-state case, so the
			// `orders` list stream is never left permanently unmeasured.
			if (yearSweepFinished && ordersCoverage) {
				await emitOrdersCoverage(deps, ordersCoverage);
			}
		},
	});
}
