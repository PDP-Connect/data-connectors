#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP Whole Foods Connector.
 *
 * Whole Foods orders are placed through Amazon, so this connector reuses the
 * shared Amazon session library (`../../packages/polyfill-connectors/src/auto-login/amazon.ts` —
 * `ensureAmazonSession`/`AMAZON_LOGIN_FIELDS`, the same module
 * `connectors/amazon/index.ts` uses) rather than re-implementing Amazon
 * sign-in. A connector never imports another connector (see
 * packages/polyfill-connectors/AGENTS.md); this only imports from `src/`.
 *
 * Streams (D8, docs/migration/connector-cutover/CONTRACTS.md):
 *   - profile      — the Amazon account's name/email.
 *   - orders       — Whole-Foods-filtered Amazon orders.
 *   - order_items  — line items within those orders.
 *   - nutrition    — typed nutrition facts per unique product, read from the
 *                     Amazon product page, then the Whole Foods product pages the
 *                     order links to. Nothing is looked up anywhere else: a
 *                     product whose panel could not be read has no row.
 *
 * Unlike connectors/amazon, this connector does not year-partition or run a
 * cross-run detail-gap-recovery pass: Whole Foods order volume per account is
 * small (the legacy connector paginated a filtered search, not the full order
 * history), so a flat per-order-id fingerprint cursor is enough to avoid
 * re-hydrating unchanged orders every run. Simple over clever, per the
 * code-quality canon — amazon's year-freezing/detail-gap machinery solves a
 * scale problem Whole Foods does not have.
 */

import { isMainModule } from "@pdpp/connector-protocol";
import type { Page } from "playwright";
import { ensureAmazonSession } from "../../packages/polyfill-connectors/src/auto-login/amazon.ts";
import { connectorDiagnostic } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import {
	type BrowserCollectContext,
	emitDetailCoverage,
	politeDelay,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { openFingerprintCursor, recordFingerprint } from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import {
	type ListEnd,
	unprovenListSkip,
} from "../../packages/polyfill-connectors/src/list-end.ts";
import {
	type BindingCause,
	type BoundProduct,
	bindOrder,
	bindProduct,
	isUnbound,
	normalizeName,
	onSourceSite,
	type Via,
	WHOLE_FOODS_ORIGIN,
} from "./binding.ts";
import {
	type AbsenceProof,
	type AcceptedNutrition,
	type NutritionLookup,
	noMatch,
	type PageReadFailure,
	type SourceAnswer,
	selectNutrition,
} from "./nutrition-acceptance.ts";
import {
	hasOrderDetailEvidence,
	hasOrderSearchEmptyState,
	isCancelledOrderDetail,
	mergeProductIds,
	ORDER_DETAIL_READY_SELECTOR,
	OrderDetailUnreadableError,
	orderDetailUnitCount,
	parseAmazonProfileDom,
	parseDollarsToCents,
	parseOrderDateIso,
	parseOrderDetailDom,
	parseOrderSearchPageDom,
	readAmazonProductPage,
	readOrderObservation,
	readWholeFoodsProductPage,
	readWholeFoodsSearchPage,
} from "./parsers.ts";
import { validateRecord } from "./schemas.ts";
import type {
	NutritionRecord,
	OrderDetail,
	OrderDetailItem,
	OrderItemRecord,
	OrderRecord,
	OrderStub,
	ProfileRecord,
} from "./types.ts";

const NAV_TIMEOUT_MS = 30_000;
const NAV_SETTLE_MS = 2500;
const POLITE_DELAY_MS = 800;
// Search pages hold about 10 item rows and a live walk took ~5.3 s per page
// (load+settle+delay). Desktop kills a run after 15 minutes without a
// message, so the walk sends one progress message per page. There is no
// page cap: the search URL supports only a page number, so a saved page
// position cannot prove a skipped prefix was covered (orders can be added
// or removed), and any finite cap would leave a longer history permanently
// unread past the cap. The walk therefore continues until the source's own
// end signal; an explicit maxPages remains only as a test seam.

const AMAZON_ORDER_HISTORY_URL = "https://www.amazon.com/gp/css/homepage.html";
const AMAZON_SEARCH_BASE =
	"https://www.amazon.com/your-orders/search?search=Whole+Foods+Market";
// Content-ready signals for an Amazon your-orders page (list or search
// results). A live capture (2026-09-22) showed `domcontentloaded` +
// `politeDelay` alone can settle before Amazon's client-rendered order
// content paints, so every navigation into your-orders/* waits for one of
// these first. Mirrors connectors/amazon/index.ts's `deepSessionCheck`
// wait list (`form[name="signIn"]` covers a session that quietly expired
// mid-run).
export const ORDERS_PAGE_READY_SELECTOR =
	'form[name="signIn"], .order-card, .js-order-card, .your-orders-content-container, #searchOrdersInput, .hzsearch-results-summary, [class*="no-orders" i]';
const NAV_READY_WAIT_MS = 15_000;

function wholeFoodsSearchUrl(page: number): string {
	return `${AMAZON_SEARCH_BASE}&page=${page}`;
}

/** A saved order-search position: the next unread search page and the last
 *  order read before it, so a later run can tell where it stopped. */
export interface SearchResume {
	boundary_order_id: string | null;
	next_page: number;
}

/** Read a saved search position from a prior orders cursor, tolerantly: a
 *  missing or malformed position simply starts the search at the head. */
function parseSearchResume(state: unknown): SearchResume | null {
	if (typeof state !== "object" || state === null) return null;
	const resume = (state as { search_resume?: unknown }).search_resume;
	if (typeof resume !== "object" || resume === null) return null;
	const { boundary_order_id, next_page } = resume as {
		boundary_order_id?: unknown;
		next_page?: unknown;
	};
	if (
		typeof next_page !== "number" ||
		!Number.isInteger(next_page) ||
		next_page <= 1
	) {
		return null;
	}
	return {
		boundary_order_id:
			typeof boundary_order_id === "string" ? boundary_order_id : null,
		next_page,
	};
}

/** Read saved per-product nutrition tile offsets from a prior nutrition
 *  cursor, tolerantly: malformed entries are dropped, never fatal. */
function parseTileOffsets(state: unknown): Record<string, number> {
	const offsets: Record<string, number> = {};
	if (typeof state !== "object" || state === null) return offsets;
	const saved = (state as { tile_offsets?: unknown }).tile_offsets;
	if (typeof saved !== "object" || saved === null) return offsets;
	for (const [productId, offset] of Object.entries(saved)) {
		if (typeof offset === "number" && Number.isInteger(offset) && offset > 0) {
			offsets[productId] = offset;
		}
	}
	return offsets;
}

/**
 * The order list or an order detail page did not give the source's own
 * evidence of what it contains (or where the list ends). Per Collection
 * Profile §5.5 the affected streams are reported as `stream_collection_failed`
 * and never as complete. Auth and block failures stay plain errors: they are
 * not a statement about the list.
 */
export class OrderEnumerationUnprovenError extends Error {
	/** How the list ended after a clean read. Null when a page could not be
	 *  read as the page asked for: that read failed, and has no end. */
	listEnd: ListEnd | null = null;
	/** Orders discovered before the enumeration became unproven. They are real
	 *  source rows, so the caller still delivers them (without a finishing
	 *  STATE) before it reports the failure. */
	partialStubs: readonly OrderStub[] = [];
	/** Where the next run continues the order search, when this run stopped
	 *  at its page budget with more pages behind it. Null otherwise. */
	searchResume: SearchResume | null = null;
	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "OrderEnumerationUnprovenError";
	}
}

/** A clean read of the order search that gave no proof of the list's end. */
function noOrderListEnd(message: string): OrderEnumerationUnprovenError {
	const error = new OrderEnumerationUnprovenError(message);
	error.listEnd = { kind: "no_end_signal" };
	return error;
}

/** A navigation answered with a non-success HTTP status. */
class NavigationHttpError extends Error {
	readonly status: number;
	constructor(status: number) {
		super(`Whole Foods navigation failed with HTTP ${String(status)}`);
		this.name = "NavigationHttpError";
		this.status = status;
	}
}

/** Navigation and a known page-ready signal must succeed before parsing. */
async function navigateAndSettle(
	page: Page,
	url: string,
	readySelector?: string,
	inspectHttpError = false,
): Promise<number | null> {
	const response = await page.goto(url, {
		timeout: NAV_TIMEOUT_MS,
		waitUntil: "domcontentloaded",
	});
	if (response && !response.ok() && !inspectHttpError) {
		throw new NavigationHttpError(response.status());
	}
	if (readySelector) {
		try {
			await page.locator(readySelector).first().waitFor({
				state: "attached",
				timeout: NAV_READY_WAIT_MS,
			});
		} catch (error) {
			throw new OrderEnumerationUnprovenError(
				`wholefoods_order_page_readiness_timeout after ${String(NAV_READY_WAIT_MS)}ms`,
				{ cause: error },
			);
		}
	}
	await politeDelay(NAV_SETTLE_MS);
	return response?.status() ?? null;
}

/**
 * Navigate to a page of the order enumeration (a search page or an order
 * detail). A timeout, a network error or a non-auth HTTP error is not the
 * source's own evidence about the list, so it is an unproven enumeration.
 * HTTP 401/403 stay plain errors: they are sign-in and block failures, not a
 * statement about the list. The message carries only the error kind, because
 * the browser's own text names the URL, which holds an order id.
 */
async function navigateOrderPage(
	page: Page,
	url: string,
	readySelector: string,
): Promise<void> {
	try {
		await navigateAndSettle(page, url, readySelector);
	} catch (error) {
		if (
			error instanceof OrderEnumerationUnprovenError ||
			(error instanceof NavigationHttpError &&
				(error.status === 401 || error.status === 403))
		) {
			throw error;
		}
		const kind = error instanceof Error ? error.name : "unknown";
		throw new OrderEnumerationUnprovenError(
			`wholefoods_order_navigation_failed: ${kind}`,
			{ cause: error },
		);
	}
}

// ─── Profile ────────────────────────────────────────────────────────────

async function collectProfile(
	page: Page,
	emitRecord: BrowserCollectContext["emitRecord"],
	reportStreamFailure: BrowserCollectContext["reportStreamFailure"],
): Promise<void> {
	let html: string;
	try {
		await navigateAndSettle(page, AMAZON_ORDER_HISTORY_URL);
		html = await page.content();
	} catch (error) {
		if (
			!reportStreamFailure ||
			(error instanceof NavigationHttpError &&
				(error.status === 401 || error.status === 403))
		)
			throw error;
		await reportStreamFailure(
			"profile",
			"Whole Foods could not read the optional account profile this run.",
			{ retryable: true },
		);
		return;
	}
	const { customerId, name } = parseAmazonProfileDom(html);
	// Live evidence (2026-09-22, see the connector's report
	// CONTRACT-CHANGE-REQUEST) showed the capability map's assumed `email`
	// field is not safely obtainable — no reachable page renders it without
	// crossing a re-authentication gate. Prefer Amazon's stable opaque
	// `customerId` when present. If the authenticated nav greeting is the only
	// available identity, emit the legacy singleton profile instead of going
	// silent; this preserves the old connector's `{ name, email }` profile
	// parity for accounts/pages that omit the analytics id.
	if (!(customerId || name)) {
		const message =
			"Whole Foods reached the Amazon account page, but the page did not expose an authenticated account identity.";
		if (!reportStreamFailure) {
			throw new Error(message);
		}
		await reportStreamFailure("profile", message, { retryable: true });
		return;
	}
	const record: ProfileRecord = { email: null, id: customerId ?? "me", name };
	await emitRecord("profile", record);
}

// ─── Orders: discovery ────────────────────────────────────────────────────

async function discoverOrderStubs(
	page: Page,
	progress: BrowserCollectContext["progress"],
	options: { maxPages?: number; resume?: SearchResume | null } = {},
): Promise<{
	listEnd: ProvenListEnd;
	searchResume: SearchResume | null;
	stubs: OrderStub[];
}> {
	const stubs: OrderStub[] = [];
	let listEnd: ProvenListEnd;
	try {
		listEnd = await walkSearchPages(page, progress, stubs, options);
	} catch (error) {
		if (error instanceof OrderEnumerationUnprovenError) {
			error.partialStubs = stubs;
		}
		throw error;
	}
	// The walk saw the source's own end signal, so no position is saved.
	return { listEnd, searchResume: null, stubs };
}

type ProvenListEnd = Extract<ListEnd, { kind: "proven" }>;

/** Amazon's own proof that the search ends at a page without a next link, or
 *  an unproven-enumeration error. Never the missing link alone. A disabled
 *  "Next" counts only on the page that was asked for. A search that fits on
 *  one page renders no page controls, but Amazon states its total. */
function proveSearchEnd(
	last: ReturnType<typeof parseOrderSearchPageDom>,
	pageNum: number,
	ordersRead: number,
): ProvenListEnd {
	if (last.statedOrderTotal !== null && last.statedOrderTotal !== ordersRead) {
		throw noOrderListEnd(
			`Whole Foods order search states ${last.statedOrderTotal} orders but showed ${ordersRead}`,
		);
	}
	// The caller accepts a page without rows only with Amazon's empty message.
	if (ordersRead === 0) {
		if (last.countsOnePeriod) {
			throw noOrderListEnd(
				"Whole Foods order search showed no orders for one period only",
			);
		}
		return { kind: "proven", proof: "empty_state" };
	}
	if (last.isLastPage && last.selectedPage === pageNum) {
		return { kind: "proven", proof: "end_signal" };
	}
	if (last.statedOrderTotal !== null) return { kind: "proven", proof: "total" };
	throw noOrderListEnd(
		"Whole Foods order search ended without a last-page signal",
	);
}

/** Walk the search pages, appending each new order to `stubs`. Throws an
 *  unproven-enumeration error unless the source proves the list's end. */
async function walkSearchPages(
	page: Page,
	progress: BrowserCollectContext["progress"],
	stubs: OrderStub[],
	options: { maxPages?: number; resume?: SearchResume | null } = {},
): Promise<ProvenListEnd> {
	const maxPages = options.maxPages ?? Number.POSITIVE_INFINITY;
	const seen = new Set<string>();
	const readPages = new Set<string>();
	let firstTotal: number | null = null;
	let totalChanged = false;
	// A saved page number is only the position in the previous view. Orders
	// can be removed as well as added, so neither a head read nor the final
	// page proves that a skipped middle was covered. Start at the head and
	// read each page in order. Stored fingerprints still deduplicate output.
	let pageNum = 1;
	let pagesRead = 0;
	let unreadableRows = 0;
	while (true) {
		pagesRead += 1;
		await navigateOrderPage(
			page,
			wholeFoodsSearchUrl(pageNum),
			ORDERS_PAGE_READY_SELECTOR,
		);
		let html: string;
		try {
			html = await page.content();
		} catch (error) {
			throw new OrderEnumerationUnprovenError(
				"Whole Foods could not read the order search page",
				{ cause: error },
			);
		}
		if (isBlockedPage(html) || /<form[^>]*name=["']signIn["']/i.test(html)) {
			throw new Error("Whole Foods order search was blocked or signed out");
		}
		const searchPage = parseOrderSearchPageDom(html);
		const {
			hasNextPage,
			rowSignature,
			selectedPage,
			stubs: pageStubs,
		} = searchPage;
		unreadableRows += searchPage.unreadableRows;
		firstTotal ??= searchPage.statedOrderTotal;
		totalChanged ||=
			searchPage.statedOrderTotal !== null &&
			searchPage.statedOrderTotal !== firstTotal;
		if (
			pageStubs.length === 0 &&
			searchPage.unreadableRows === 0 &&
			!hasOrderSearchEmptyState(html)
		) {
			throw new OrderEnumerationUnprovenError(
				"Whole Foods order search returned no recognizable results or empty-state evidence",
			);
		}
		// The page served must be the page requested, on the last page too. A
		// page already read (an earlier page, or the same rows again) is
		// rejected before its rows are added: adding them again would inflate
		// the item counts of orders read so far. A page that skipped ahead is
		// unread source rows, so they are kept, and the skip is reported after.
		const servedOtherPage = () =>
			new OrderEnumerationUnprovenError(
				"Whole Foods order pagination served a different page than requested",
			);
		if (selectedPage !== null && selectedPage < pageNum)
			throw servedOtherPage();
		if (rowSignature && readPages.has(rowSignature)) {
			throw new OrderEnumerationUnprovenError(
				"Whole Foods order pagination repeated a page",
			);
		}
		for (const stub of pageStubs) {
			if (seen.has(stub.orderId)) {
				const existing = stubs.find((s) => s.orderId === stub.orderId);
				if (existing) {
					existing.expectedItemCount += stub.expectedItemCount;
					existing.searchProductIds = mergeProductIds(
						existing.searchProductIds,
						stub.searchProductIds ?? [],
					);
				}
				continue;
			}
			seen.add(stub.orderId);
			stubs.push(stub);
		}
		await progress(`Scanned Whole Foods search page ${pageNum}`, {
			count: stubs.length,
			stream: "orders",
		});
		if (selectedPage !== null && selectedPage > pageNum)
			throw servedOtherPage();
		if (searchPage.loading) {
			throw new OrderEnumerationUnprovenError(
				"Whole Foods order search page did not finish loading",
			);
		}
		if (hasNextPage && pagesRead >= maxPages) {
			// This run could not cover all pages. Keep the observed boundary for
			// diagnostics, not as authority to skip unread pages on the next run.
			const stopped = noOrderListEnd(
				"Whole Foods order search exceeded the page limit before reaching the end",
			);
			stopped.searchResume = {
				boundary_order_id: stubs.at(-1)?.orderId ?? null,
				next_page: pageNum + 1,
			};
			throw stopped;
		}
		if (!hasNextPage) {
			if (unreadableRows > 0) {
				throw new OrderEnumerationUnprovenError(
					`Whole Foods order search showed ${unreadableRows} row(s) without a readable order number`,
				);
			}
			// An order that left or joined the list during the read moves others
			// between the pages, and one of them can be on no page that was read.
			if (totalChanged) {
				throw noOrderListEnd(
					"Whole Foods order search changed its stated number of orders during the read",
				);
			}
			return proveSearchEnd(searchPage, pageNum, stubs.length);
		}
		// Nothing shows that the next request would reach another page.
		if (pageStubs.length === 0 && selectedPage === null) {
			throw new OrderEnumerationUnprovenError(
				"Whole Foods order search showed a page without a readable order or a page number",
			);
		}
		if (rowSignature) readPages.add(rowSignature);
		pageNum += 1;
		await politeDelay(POLITE_DELAY_MS);
	}
}

// ─── Orders: detail + record building ─────────────────────────────────────

/** Stable reason code for an order whose detail item count matches neither
 *  the search-card row count nor the detail-row count. Display copy lives in
 *  manifest.json `reason_display_messages`. */
export const ORDER_ITEM_COUNT_UNVERIFIED_REASON =
	"wholefoods_order_item_count_unverified";
export const ORDER_ITEM_ASIN_MISSING_REASON =
	"wholefoods_order_item_asin_missing";
/** Reason code for products whose nutrition pages could not be read. Display
 *  copy lives in manifest.json `reason_display_messages`. */
export const NUTRITION_UNREAD_REASON = "wholefoods_nutrition_unread";

/**
 * True when the order-detail page agrees with the search-page row count.
 *
 * `expectedItemCount` counts search-page ROWS that link the order. The detail
 * side has two honest measures: units (`orderDetailUnitCount`: a repeated
 * product's `Qty: N` is N, a weighed row is 1) and distinct rows
 * (`items.length`). Legacy pages render each unit as its own search row, so
 * units match; an in-store row with `Qty: 3 @ $x each` may be ONE search row,
 * so rows match. Either agreement is a like-with-like match. A count that
 * matches neither means a detail row is missing or extra, and the caller must
 * report the order's item count as unverified.
 */
function orderDetailCountsMatch(
	stub: OrderStub,
	items: readonly OrderDetailItem[],
): boolean {
	return (
		(orderDetailUnitCount(items) === stub.expectedItemCount ||
			items.length === stub.expectedItemCount) &&
		searchProductsAppearInDetail(stub, items)
	);
}

/** Equal counts do not show that no product is missing: a missing product
 *  can be offset by a higher quantity on another. Every distinct product the
 *  search rows link must also be a product on the detail page. A search row
 *  with no product link carries no such evidence, so only the count applies. */
function searchProductsAppearInDetail(
	stub: OrderStub,
	items: readonly OrderDetailItem[],
): boolean {
	const detailProductIds = new Set(items.map((item) => item.productId));
	return (stub.searchProductIds ?? []).every((id) => detailProductIds.has(id));
}

function buildOrderRecord(
	stub: OrderStub,
	orderDateRaw: string | null,
	items: readonly OrderDetailItem[],
	status: OrderRecord["status"] = null,
): OrderRecord {
	return {
		id: stub.orderId,
		item_count: status === "Cancelled" ? 0 : items.length,
		order_date: parseOrderDateIso(orderDateRaw ?? stub.orderDateRaw),
		order_url: stub.orderUrl,
		status,
		total_cents: null,
	};
}

function buildOrderItemRecord(
	orderId: string,
	item: OrderDetailItem,
): OrderItemRecord {
	// Amazon ASINs are globally unique per product but not per order line, so
	// the item id is the (order, product) pair — mirrors connectors/amazon's
	// order_items id shape.
	if (!item.productId) {
		throw new Error(
			`Whole Foods order ${orderId} has an item without a source product ASIN`,
		);
	}
	const id = `${orderId}#${item.sourceLineId ?? item.productId}`;
	return {
		id,
		image_url: item.imageUrl,
		name: item.name,
		order_id: orderId,
		product_id: item.productId,
		product_url: item.productUrl,
		quantity: item.quantity,
		quantity_unit: item.quantityUnit ?? null,
		price_unit: item.priceUnit ?? null,
		line_total_cents: parseDollarsToCents(item.lineTotalDollars),
		unit_price_cents: parseDollarsToCents(item.unitPriceDollars),
	};
}

/** Item records for an order. A row without a source ASIN (possible on
 *  in-store pages) has no valid `product_id`, so it gets no record; it still
 *  counts toward the order's item count and total. */
export function buildOrderItemRecords(
	orderId: string,
	items: readonly OrderDetailItem[],
): OrderItemRecord[] {
	// Without a source line ID, repeated ASINs are ambiguous: never silently
	// merge distinct charged lines into one last-write-wins record.
	const frequencies = new Map<string, number>();
	for (const item of items) {
		if (item.productId) {
			frequencies.set(
				item.productId,
				(frequencies.get(item.productId) ?? 0) + 1,
			);
		}
	}
	return items
		.filter(
			(item) =>
				item.productId &&
				(item.sourceLineId || frequencies.get(item.productId) === 1),
		)
		.map((item) => buildOrderItemRecord(orderId, item));
}

// ─── Nutrition ─────────────────────────────────────────────────────────────

function isBlockedPage(html: string): boolean {
	return /(?:validateCaptcha|captchacharacters|Sorry, we just need to make sure|<title>[^<]*(?:robot|captcha|blocked|denied)[^<]*<\/title>)/i.test(
		html,
	);
}

function hasProductPageEvidence(html: string): boolean {
	return /"@type"\s*:\s*"Product"|itemtype=["'][^"']*schema\.org\/Product|data-testid=["']product-detail/i.test(
		html,
	);
}

/** An ASIN or product URL the site says does not exist. That is an answer
 *  about the product ("no page"), not a failure to answer. */
const isGone = (status: number | null) => status === 404 || status === 410;

/** Most Whole Foods search tiles visited for one product. */
const MAX_WHOLE_FOODS_TILES = 8;

/** A binding that says nothing usable becomes a page-read failure whose cause
 *  tells a conflicting identity from a missing one. */
const unusable = (cause: BindingCause): PageReadFailure => ({
	status: "error",
	cause: isUnbound(cause) ? "identity_unbound" : "identity_conflict",
});

/** Look up one ordered product's nutrition in the owner's own sources: the
 *  Amazon product page, then the Whole Foods product pages found by searching
 *  the product's name. A page is bound to the request by `binding.ts` before
 *  anything on it is used, and only the BOUND value (the product's name,
 *  barcode and own panels) is used. The result is `NutritionLookup`: an
 *  accepted observation, or a status and cause with no facts. The caller
 *  writes a row for an accepted observation only. Whether an observation may
 *  be emitted is `nutrition-acceptance.ts`'s decision. */
async function lookupNutritionForProduct(
	page: Page,
	name: string,
	productId = "B012345678",
	options: {
		/** Tiles already read for this product on earlier runs. */
		tileOffset?: number;
		/** Reports the offset a later run should continue from, or null
		 *  when the product is resolved or its results have ended. */
		onTileResume?: (nextOffset: number | null) => void;
	} = {},
): Promise<NutritionLookup> {
	const tileOffset = options.tileOffset ?? 0;
	const query = normalizeName(name).base;
	const requested = {
		asin: productId,
		name,
		boundGtin: null as string | null,
		boundGtinVia: null as Via | null,
	};
	// The GTIN a BOUND Amazon observation supplied, and what bound it. Only
	// this binds a Whole Foods tile by barcode; a GTIN read from a tile never
	// becomes one, however that tile was bound.
	let amazonGtin: { gtin: string; via: Via } | null = null;
	// One answer per source read (see `SourceAnswer`). They alone say why
	// there is no row.
	const answers: SourceAnswer[] = [];
	const unable = (failure: PageReadFailure) => {
		answers.push({ kind: "unknown", failure });
	};
	const absent = (proof: AbsenceProof) => {
		answers.push({ kind: "proven_absent", proof });
	};
	const matched = (facts: AcceptedNutrition): NutritionLookup => ({
		status: "matched",
		facts,
	});
	/** Use a bound product: its first emittable panel, or else answer what
	 *  the page showed. Some core rows of this product are a partial read; a
	 *  panel whose owner is unresolved, or a page not recognised as a product
	 *  page, proves nothing; only a recognised page with no panel at all
	 *  proves absence. */
	const take = (
		product: BoundProduct,
		recognised: boolean,
	): AcceptedNutrition | null => {
		const accepted = selectNutrition(product.panels);
		if (accepted) return accepted;
		if (product.panels.some((panel) => panel.coreStated.length > 0)) {
			answers.push({ kind: "panel" });
		} else if (product.unresolvedPanels > 0) {
			unable({ status: "error", cause: "panel_unresolved" });
		} else if (!(recognised || product.panels.length > 0)) {
			unable({ status: "error", cause: "unrecognized_page" });
		} else {
			absent("page_without_panel");
		}
		return null;
	};
	/** Read one Whole Foods tile into one answer. Its failure is this tile's:
	 *  the walk goes on to the next tile. */
	const readTile = async (
		productUrl: string,
	): Promise<AcceptedNutrition | null> => {
		try {
			const status = await navigateAndSettle(page, productUrl, undefined, true);
			const html = await page.content();
			if (isBlockedPage(html)) {
				unable({ status: "blocked", cause: "robot_check" });
				return null;
			}
			const finalUrl = page.url();
			if (!onSourceSite("wholefoods", finalUrl)) {
				unable(unusable("untrusted_origin"));
			} else if (isGone(status)) {
				absent("gone");
			} else if (status !== null && status >= 400) {
				unable({ status: "error", cause: "http_error" });
			} else {
				const binding = bindProduct(
					{
						...requested,
						boundGtin: amazonGtin?.gtin ?? null,
						boundGtinVia: amazonGtin?.via ?? null,
					},
					{
						source: "wholefoods",
						obs: readWholeFoodsProductPage(html),
						finalUrl,
					},
				);
				if (binding.kind === "UNKNOWN") {
					unable(unusable(binding.cause));
				} else if (binding.kind === "OTHER") {
					absent("other_product");
				} else {
					return take(binding.product, hasProductPageEvidence(html));
				}
			}
		} catch {
			unable({ status: "error", cause: "navigation_failed" });
		}
		return null;
	};
	try {
		const status = await navigateAndSettle(
			page,
			`https://www.amazon.com/dp/${encodeURIComponent(productId)}`,
			undefined,
			true,
		);
		const amazonHtml = await page.content();
		if (isBlockedPage(amazonHtml)) {
			return { status: "blocked", cause: "robot_check" };
		} else if (!onSourceSite("amazon", page.url())) {
			unable(unusable("untrusted_origin"));
		} else if (isGone(status)) {
			absent("gone");
		} else if (status !== null && status >= 400) {
			unable({ status: "error", cause: "http_error" });
		} else {
			const read = readAmazonProductPage(amazonHtml, page.url());
			const binding = bindProduct(requested, {
				source: "amazon",
				obs: read.observation,
			});
			if (binding.kind !== "BOUND") {
				// Another ASIN, or no ASIN, or another origin: nothing on this
				// page, not even a UPC, may be taken.
				unable(
					unusable(
						binding.kind === "UNKNOWN" ? binding.cause : "no_identity_evidence",
					),
				);
			} else {
				const { product } = binding;
				if (product.gtin) {
					amazonGtin = { gtin: product.gtin, via: binding.via };
				}
				const direct = take(
					product,
					product.gtin !== null || read.hasProductTitle,
				);
				if (direct) {
					options.onTileResume?.(null);
					return matched(direct);
				}
			}
		}
	} catch {
		unable({ status: "error", cause: "navigation_failed" });
	}
	try {
		if (query.length >= 3) {
			const searchStatus = await navigateAndSettle(
				page,
				`${WHOLE_FOODS_ORIGIN}/search?text=${encodeURIComponent(query)}`,
				undefined,
				true,
			);
			const searchHtml = await page.content();
			if (isBlockedPage(searchHtml)) {
				return { status: "blocked", cause: "robot_check" };
			} else if (!onSourceSite("wholefoods", page.url())) {
				// A search that ended anywhere else is not the source's answer:
				// neither its links nor its "no results" text are evidence.
				unable(unusable("untrusted_origin"));
			} else if (searchStatus !== null && searchStatus >= 400) {
				unable({ status: "error", cause: "http_error" });
			} else {
				const search = readWholeFoodsSearchPage(searchHtml);
				// Continue past the tiles earlier runs already read, so a
				// product whose panel sits beyond one run's tile budget is
				// reached on a later run instead of never.
				const visited = search.urls.slice(
					tileOffset,
					tileOffset + MAX_WHOLE_FOODS_TILES,
				);
				for (const productUrl of visited) {
					const accepted = await readTile(productUrl);
					if (answers.some((answer) => answer.kind === "unknown" && answer.failure.status === "blocked"))
						return { status: "blocked", cause: "robot_check" };
					if (accepted) {
						options.onTileResume?.(null);
						return matched(accepted);
					}
				}
				if (search.urls.length > tileOffset + visited.length) {
					// The walk stopped at its budget: the results it did not read
					// may hold this product's panel. Save where to continue;
					// the lookup is still reported incomplete.
					options.onTileResume?.(tileOffset + visited.length);
					unable({ status: "error", cause: "search_incomplete" });
				} else if (search.urls.length > 0) {
					// Every result has now been read: nothing to resume.
					options.onTileResume?.(null);
				} else if (search.urls.length === 0) {
					if (
						search.showsEmptyState &&
						onSourceSite("wholefoods_search", page.url())
					) {
						absent("visible_empty_search");
					} else {
						// Neither tiles nor a rendered no-results message on the
						// search page: not a search page we know.
						unable({ status: "error", cause: "unrecognized_page" });
					}
				}
			}
		}
	} catch {
		unable({ status: "error", cause: "navigation_failed" });
	}
	return noMatch(answers);
}

/** The nutrition row of an accepted observation: the facts a source panel
 *  states, keyed by the ordered product. Only an accepted observation has a
 *  row; a product whose panel could not be read has none. */
function buildNutritionRecord(
	productId: string,
	name: string,
	facts: AcceptedNutrition,
): NutritionRecord {
	return {
		added_sugar_g: facts.addedSugarG,
		allergens: facts.allergens,
		calcium_mg: facts.calciumMg,
		calories: facts.calories,
		carbs_g: facts.carbsG,
		category: facts.category,
		cholesterol_mg: facts.cholesterolMg,
		confidence: facts.confidence,
		fat_g: facts.fatG,
		fiber_g: facts.fiberG,
		highlights: facts.highlights,
		id: productId,
		ingredients: facts.ingredients,
		iron_mg: facts.ironMg,
		name,
		potassium_mg: facts.potassiumMg,
		product_id: productId,
		protein_g: facts.proteinG,
		raw_nutrition_text: facts.rawNutritionText,
		saturated_fat_g: facts.saturatedFatG,
		serving_size: facts.servingSize,
		servings_per_container: facts.servingsPerContainer,
		sodium_mg: facts.sodiumMg,
		source: facts.source,
		sugar_g: facts.sugarG,
		trans_fat_g: facts.transFatG,
		type: "https://schema.org/NutritionInformation",
		upc: facts.upc,
		vitamin_d_mcg: facts.vitaminDMcg,
	};
}

type NutritionDebt = [productId: string, tries: number, lastDay: number];
const NUTRITION_DEBT_LIMIT = 500;
const NUTRITION_RETRY_LIMIT = 20;

function nutritionDebts(state: unknown): Map<string, NutritionDebt> {
	const value = state && typeof state === "object"
		? (state as { owed_products?: unknown }).owed_products : undefined;
	const result = new Map<string, NutritionDebt>();
	if (!Array.isArray(value)) return result;
	for (const row of value) {
		if (result.size >= NUTRITION_DEBT_LIMIT) break;
		if (Array.isArray(row) && row.length === 3 &&
			typeof row[0] === "string" && /^[A-Z0-9]{10}$/.test(row[0]) &&
			Number.isSafeInteger(row[1]) && row[1] >= 1 &&
			Number.isSafeInteger(row[2]) && row[2] >= 0) {
			result.set(row[0], [row[0], row[1], row[2]]);
		}
	}
	return result;
}

function nutritionPlan(
	products: ReadonlyMap<string, string>,
	debt: ReadonlyMap<string, NutritionDebt>,
	day: number,
	alreadyRead: (id: string) => boolean,
): string[] {
	const owed = [...debt.values()]
		.filter(([id, tries, last]) => products.has(id) && (tries < 8 || day - last >= 30))
		.sort((a, b) => a[1] - b[1] || a[2] - b[2] || a[0].localeCompare(b[0]))
		.slice(0, NUTRITION_RETRY_LIMIT)
		.map(([id]) => id);
	return [...owed, ...[...products.keys()].filter((id) => !debt.has(id) && !alreadyRead(id))];
}

type ConfirmedOrderValues = {
	fingerprint: string;
	order_date: string;
	item_count: number | null;
	total_cents: number | null;
	status?: string | null;
};

function recentConfirmedOrders(value: unknown, nowMs: number): Record<string, ConfirmedOrderValues> {
	const raw = value && typeof value === "object"
		? (value as Record<string, unknown>).confirmed_order_values : undefined;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const kept: Array<[string, ConfirmedOrderValues]> = [];
	for (const [id, candidate] of Object.entries(raw)) {
		if (!candidate || typeof candidate !== "object") continue;
		const v = candidate as Record<string, unknown>;
		const date = typeof v.order_date === "string" ? Date.parse(v.order_date) : NaN;
		if (!Number.isFinite(date) || date < nowMs - 60 * 86400000 || date > nowMs + 86400000 ||
			typeof v.fingerprint !== "string" ||
			!(v.item_count === null || (typeof v.item_count === "number" && Number.isSafeInteger(v.item_count) && v.item_count >= 0)) ||
			!(v.total_cents === null || (typeof v.total_cents === "number" && Number.isSafeInteger(v.total_cents)))) continue;
		kept.push([id, { fingerprint: v.fingerprint, order_date: v.order_date as string,
			item_count: v.item_count as number | null, total_cents: v.total_cents as number | null,
			...(typeof v.status === "string" || v.status === null ? { status: v.status } : {}) }]);
	}
	return Object.fromEntries(kept);
}

function matchingConfirmedOrder(
	values: Record<string, ConfirmedOrderValues>,
	id: string,
	priorFingerprint: string | undefined,
): ConfirmedOrderValues | undefined {
	const candidate = values[id];
	return priorFingerprint !== undefined && candidate?.fingerprint === priorFingerprint
		? candidate : undefined;
}

/** The prior opaque fingerprint proves a legacy status only by an exact
 * whole-record match. Unknown counts or a changed date cannot be reversed. */
export function legacyOrderObservation(
	orderRecord: OrderRecord,
	priorFingerprint: string | undefined,
	expectedItemCount: OrderStub["expectedItemCount"],
): ConfirmedOrderValues | undefined {
	if (!priorFingerprint || orderRecord.order_date === null) return undefined;
	const counts = [...new Set([orderRecord.item_count, null, expectedItemCount])];
	const statuses = [...new Set([orderRecord.status, "On its way", "Delivered"])];
	for (const status of statuses) {
		for (const count of counts) {
			if (!(count === null || (typeof count === "number" && Number.isSafeInteger(count) && count >= 0))) continue;
			const candidate = { ...orderRecord, status, item_count: count, total_cents: null };
			if (recordFingerprint(candidate) === priorFingerprint) {
				return { fingerprint: priorFingerprint, order_date: orderRecord.order_date,
					item_count: null, total_cents: null, status };
			}
		}
	}
	return undefined;
}

/** What `collectOrderStubs` could not prove. */
interface OrderCollectionOutcome {
	confirmedOrderValues: Record<string, ConfirmedOrderValues>;
	/** Orders whose detail item list matched neither search count, or held an
	 *  item that cannot be saved. The readable items and new order (with an
	 *  unknown `item_count`) are emitted; a prior order is kept unchanged. No end was
	 *  observed, so `order_items` and `nutrition` are not complete. */
	unverifiedCountOrders: number;
	/** Prior orders kept because this read could not confirm their item count. */
	preservedCountOrders: number;
	/** The nutrition position and coverage to save if the order list and every
	 *  item list are proven. Null when nutrition was not asked for, or a product
	 *  page could not be read, which is already reported. */
	nutrition: {
		/** Read, without a panel, or reported as not read. A robot check leaves out the rest. */
		attempted: string[];
		considered: number;
		cursor: { fingerprints: Record<string, string>; owed_products: NutritionDebt[]; tile_offsets: Record<string, number> };
		read: string[];
		absent: string[];
	} | null;
	/** The first detail page that gave no readable evidence or was not the
	 *  requested order's (a redirect to another order), with how many orders
	 *  were skipped for either reason. Their records are missing, so no stream
	 *  may finish. The remaining orders were still read. */
	unreadable: { count: number; first: OrderEnumerationUnprovenError } | null;
}

/** Parse one order-detail page and require the source's own evidence of its
 *  contents. Throws an unproven-enumeration error when the page shows no
 *  item or cancellation evidence, or an empty item list with no rendered
 *  cancellation marker (the one statement that explains an order with no
 *  items). */
function readOrderDetail(html: string): OrderDetail {
	if (!hasOrderDetailEvidence(html)) {
		throw new OrderEnumerationUnprovenError(
			"Whole Foods order detail has no item or cancellation evidence",
		);
	}
	let detail: OrderDetail;
	try {
		detail = parseOrderDetailDom(html);
	} catch (error) {
		// A row the source rendered malformed is this order's failure, not the
		// run's: later orders are still read.
		if (error instanceof OrderDetailUnreadableError) {
			throw new OrderEnumerationUnprovenError(error.message, { cause: error });
		}
		throw error;
	}
	if (detail.items.length === 0 && !isCancelledOrderDetail(html)) {
		throw new OrderEnumerationUnprovenError(
			"Whole Foods order detail rendered no items and no cancellation evidence",
		);
	}
	return isCancelledOrderDetail(html)
		? { ...detail, status: "Cancelled" }
		: detail;
}

export function openOrderStreamFingerprintCursor(
	stream: "orders" | "nutrition",
	state: unknown,
	isRecordSelected: BrowserCollectContext["isRecordSelected"],
) {
	return openFingerprintCursor(state, {
		isRecordSelected: (record) => isRecordSelected?.(stream, record) ?? true,
	});
}

/** Fetch, verify and emit every discovered order. Auth failures still end the
 *  run. A detail that is unreadable or not the requested order's is skipped
 *  and counted as unreadable. A detail whose item count cannot be reconciled
 *  with the search count is counted as unverified: what it shows is emitted,
 *  without an item count. Either way the rest are still read, and the caller
 *  reports the order-derived streams as failed. */
async function collectOrderStubs({
	emit,
	emitRecord,
	itemNotRead,
	detailGaps = [],
	refreshKnown = false,
	isRecordSelected = () => true,
	ordersCursor,
	nowMs = Date.now(),
	page,
	progress,
	stubs,
	state,
	wantsItems,
	wantsNutrition,
	wantsOrders,
}: {
	emit: BrowserCollectContext["emit"];
	emitRecord: BrowserCollectContext["emitRecord"];
	itemNotRead?: BrowserCollectContext["itemNotRead"];
	detailGaps?: BrowserCollectContext["detailGaps"] | undefined;
	refreshKnown?: boolean;
	isRecordSelected?: BrowserCollectContext["isRecordSelected"] | undefined;
	ordersCursor: ReturnType<typeof openFingerprintCursor>;
	nowMs?: number;
	page: Page;
	progress: BrowserCollectContext["progress"];
	state: BrowserCollectContext["state"];
	stubs: readonly OrderStub[];
	wantsItems: boolean;
	wantsNutrition: boolean;
	wantsOrders: boolean;
}): Promise<OrderCollectionOutcome> {
	const confirmedOrderValues = recentConfirmedOrders(state.orders, nowMs);
	let nutritionStopped = false;
	let unverifiedCountOrders = 0;
	let preservedCountOrders = 0;
	let unreadable = null as OrderCollectionOutcome["unreadable"];
	// Every source-backed item is considered once per run. Only a product whose
	// panel was read gets a nutrition row; the others are counted here, with
	// the cause, for the run log.
	const nutritionProducts = new Map<string, string>();
	const consideredProductIds = new Set<string>();
	const readProductIds: string[] = [];
	const absentProductIds: string[] = [];
	const unreadCauses = new Map<string, number>();
	const reportedDebt = new Set<string>();
	const reportNutritionDebt = async (id: string) => {
		reportedDebt.add(id);
		if (itemNotRead) await itemNotRead({
			stream: "nutrition", recordKey: id, reason: "temporary_unavailable",
			locator: { kind: "record" },
			message: "A product's nutrition panel could not be read.",
			otherwise: { reason: NUTRITION_UNREAD_REASON, recovery_hint: { action: "retry_by_runtime", retryable: true } },
		});
		else await emit({
			type: "SKIP_RESULT", stream: "nutrition", reason: NUTRITION_UNREAD_REASON,
			message: "The nutrition panel of 1 product(s) could not be read; they have no nutrition row.",
			recovery_hint: { action: "retry_by_runtime", retryable: true },
		});
	};
	const owed = nutritionDebts(state.nutrition);
	const day = Math.floor(nowMs / 86400000);
	const nutritionCoverage = {
		blocked: 0,
		found: 0,
		error: 0,
		notFound: 0,
	};
	const nutritionCursor = wantsNutrition
		? openOrderStreamFingerprintCursor(
				"nutrition",
				state.nutrition,
				isRecordSelected,
			)
		: null;
	const tileOffsets = parseTileOffsets(state.nutrition);

	let processed = 0;
	for (const stub of stubs) {
		let detail: OrderDetail;
		try {
			await navigateOrderPage(
				page,
				stub.orderUrl,
				// Confirmed live (2026-09-22, against a real order-detail page):
				// [data-component="purchasedItemsRightGrid"] is the real per-item
				// container; [data-component="cancelled"] covers a cancelled order,
				// which never renders purchasedItemsRightGrid. In-store orders
				// (`/fopo/order-details`, live 2026-09-29) render #f3_food_ItemList.
				ORDER_DETAIL_READY_SELECTOR,
			);
			const html = await page.content();
			if (isBlockedPage(html) || /<form[^>]*name=["']signIn["']/i.test(html)) {
				throw new Error(
					`Whole Foods order ${stub.orderId} detail was blocked or signed out`,
				);
			}
			// The page must be the requested order's before any of its rows,
			// dates or cancellation status are read as that order's.
			if (
				bindOrder(
					{ orderId: stub.orderId },
					readOrderObservation(page.url(), html),
				).kind !== "BOUND"
			) {
				throw new OrderEnumerationUnprovenError(
					"Whole Foods order detail was not the requested order",
				);
			}
			detail = readOrderDetail(html);
		} catch (error) {
			if (!(error instanceof OrderEnumerationUnprovenError)) {
				throw error;
			}
			// One unreadable detail must not strand the orders after it: skip
			// it, deliver the rest, and report the failure at the end.
			unreadable = {
				count: (unreadable?.count ?? 0) + 1,
				first: unreadable?.first ?? error,
			};
			await emit({
				type: "PROGRESS",
				stream: "orders",
				message: "Could not read the items of an order",
			});
			await politeDelay(POLITE_DELAY_MS);
			continue;
		}
		const itemsWithoutAsin = detail.items.filter(
			(item) => !item.productId,
		).length;
		if (itemsWithoutAsin > 0) {
			connectorDiagnostic("wholefoods", "order_item_asin_missing", {
				reason: ORDER_ITEM_ASIN_MISSING_REASON,
				count: itemsWithoutAsin,
				stream: "order_items",
			});
			await emit({
				type: "PROGRESS",
				stream: "orders",
				message: `${itemsWithoutAsin} order item(s) had no product ID and were left out`,
			});
		}
		const itemRecords = buildOrderItemRecords(stub.orderId, detail.items);
		const repeatedItems =
			detail.items.length - itemsWithoutAsin - itemRecords.length;
		if (repeatedItems > 0) {
			await emit({
				type: "PROGRESS",
				stream: "orders",
				message: `${repeatedItems} order item(s) list the same product as another line and were left out`,
			});
		}
		// A cancelled order with no items is the source's own statement that
		// it has none; everything else needs a count that agrees with search.
		const orderDetailsVerified = !(
			itemRecords.length !== detail.items.length ||
			(detail.items.length > 0 && !orderDetailCountsMatch(stub, detail.items))
		);
		if (!orderDetailsVerified) {
			unverifiedCountOrders += 1;
			connectorDiagnostic("wholefoods", "order_item_count_unverified", {
				reason: ORDER_ITEM_COUNT_UNVERIFIED_REASON,
				search_count: stub.expectedItemCount,
				detail_rows: detail.items.length,
				detail_units: orderDetailUnitCount(detail.items),
			});
			await emit({
				type: "PROGRESS",
				stream: "orders",
				message: "Could not confirm the item count for an order",
			});
		}

		if (wantsOrders) {
			const orderRecord = buildOrderRecord(
				stub,
				detail.orderDateRaw,
				detail.items,
				detail.status ?? null,
			);
			const priorFingerprint = ordersCursor.priorFingerprint(stub.orderId);
			const priorValues = matchingConfirmedOrder(confirmedOrderValues, stub.orderId, priorFingerprint);
			// An opaque legacy hash cannot prove which field changed. Recover
			// prior status/date only when the complete candidate hash agrees.
			const previous = priorValues ?? (!orderDetailsVerified
				? legacyOrderObservation(orderRecord, priorFingerprint, stub.expectedItemCount) : undefined);
			if (!orderDetailsVerified) {
				orderRecord.item_count = priorValues?.item_count ?? null;
				orderRecord.total_cents = priorValues?.total_cents ?? null;
			}
			const changed = previous !== undefined && (
				(previous.status !== undefined && orderRecord.status !== null && previous.status !== orderRecord.status) ||
				(orderRecord.order_date !== null && previous.order_date !== orderRecord.order_date)
			);
			// With no proof of changed status/date, keep an old unknown-count row.
			if (!orderDetailsVerified && priorFingerprint !== undefined &&
				(!previous || (!priorValues && !changed) ||
				(priorValues?.item_count === null && !changed) ||
				orderRecord.status === null || orderRecord.order_date === null)) {
				preservedCountOrders += 1;
				if (previous && !priorValues && isRecordSelected("orders", orderRecord))
					confirmedOrderValues[stub.orderId] = previous;
			} else if (isRecordSelected("orders", orderRecord)) {
				const valid = validateRecord("orders", orderRecord).ok;
				if (valid && ordersCursor.shouldEmit(orderRecord)) await emitRecord("orders", orderRecord);
				const fingerprint = recordFingerprint(orderRecord);
				if (valid && typeof orderRecord.order_date === "string" &&
					Number.isFinite(Date.parse(orderRecord.order_date))) {
					confirmedOrderValues[stub.orderId] = { fingerprint,
						order_date: orderRecord.order_date, item_count: orderRecord.item_count,
						total_cents: orderRecord.total_cents, status: orderRecord.status };
				}
			}
		}

		if (wantsItems) {
			for (const itemRecord of itemRecords) {
				await emitRecord("order_items", itemRecord);
			}
		}

		if (wantsNutrition && nutritionCursor) {
			for (const item of detail.items) {
				if (item.productId && !nutritionProducts.has(item.productId) &&
					isRecordSelected("nutrition", { id: item.productId, product_id: item.productId })) {
					nutritionProducts.set(item.productId, item.name);
				}
			}
		}

		processed += 1;
		await progress(`Processed order ${processed}/${stubs.length}`, {
			count: processed,
			stream: "orders",
			total: stubs.length,
		});
		await politeDelay(POLITE_DELAY_MS);
	}

	if (wantsNutrition && nutritionCursor) {
		// Only products from currently bound, selected order items may be read.
		const knownGap = (id: string) => detailGaps.some((g) => g.stream === "nutrition" && String(g.record_key) === id);
		const priorRead = (id: string) => !refreshKnown && !knownGap(id) &&
			nutritionCursor.priorFingerprint(id) !== undefined;
		for (const id of nutritionProducts.keys()) {
			consideredProductIds.add(id);
			if (priorRead(id) && !owed.has(id)) readProductIds.push(id);
		}
		for (const id of nutritionPlan(nutritionProducts, owed, day, priorRead)) {
			const outcome = await lookupNutritionForProduct(page, nutritionProducts.get(id)!, id, {
				tileOffset: tileOffsets[id] ?? 0,
				onTileResume: (offset) => {
					if (offset === null) delete tileOffsets[id];
					else tileOffsets[id] = offset;
				},
			});
			if (outcome.status === "blocked") {
				nutritionStopped = true;
				nutritionCoverage.blocked += 1;
				unreadCauses.set("robot_check", 1);
				if (!itemNotRead) await emit({
					type: "SKIP_RESULT", stream: "nutrition", reason: NUTRITION_UNREAD_REASON,
					message: "Nutrition lookups stopped at a robot check.",
					recovery_hint: { action: "retry_by_runtime", retryable: true },
				});
				break; // Never continue lookups after a challenge, or count it as an attempt.
			}
			const record = outcome.status === "matched"
				? buildNutritionRecord(id, nutritionProducts.get(id)!, outcome.facts) : null;
			if (record && validateRecord("nutrition", record).ok && isRecordSelected("nutrition", record)) {
				const changed = nutritionCursor.shouldEmit(record);
				if (changed || owed.has(id) || detailGaps.some((g) => g.stream === "nutrition" && String(g.record_key) === id))
					await emitRecord("nutrition", record);
				nutritionCoverage.found += 1;
				readProductIds.push(id);
				owed.delete(id);
				for (const gap of detailGaps) {
					if (gap.stream === "nutrition" && String(gap.record_key) === id)
						await emit({ type: "DETAIL_GAP_RECOVERED", stream: "nutrition", gap_id: gap.gap_id, reference_only: true });
				}
			} else if (outcome.status === "not_found" && !owed.has(id)) {
				nutritionCoverage.notFound += 1;
				absentProductIds.push(id);
			} else {
				nutritionCoverage.error += 1;
				const previous = owed.get(id);
				if (previous || owed.size < NUTRITION_DEBT_LIMIT)
					owed.set(id, [id, Math.min(Number.MAX_SAFE_INTEGER, (previous?.[1] ?? 0) + 1), day]);
				const cause = outcome.status === "matched" ? "invalid_record" : outcome.cause;
				unreadCauses.set(cause, (unreadCauses.get(cause) ?? 0) + 1);
				await reportNutritionDebt(id);
			}
			await progress("Looked up nutrition for a product", { stream: "nutrition" });
			await politeDelay(POLITE_DELAY_MS);
		}
		// A dated or budget-deferred debt remains due; reassert only existing
		// gaps, not items never attempted after a challenge.
		for (const id of owed.keys()) {
			if (nutritionProducts.has(id) && !reportedDebt.has(id))
				await reportNutritionDebt(id);
		}
	}

	if (unverifiedCountOrders > 0) {
		connectorDiagnostic("wholefoods", "order_item_counts_unverified_summary", {
			reason: ORDER_ITEM_COUNT_UNVERIFIED_REASON,
			unverified: unverifiedCountOrders,
			total: stubs.length,
		});
		await progress(
			`Item counts could not be checked for ${unverifiedCountOrders} of ${stubs.length} Whole Foods orders`,
			{
				count: unverifiedCountOrders,
				stream: "orders",
				total: stubs.length,
			},
		);
	}
	let nutrition: OrderCollectionOutcome["nutrition"] = null;
	if (wantsNutrition && nutritionCursor) {
		const unread = consideredProductIds.size - readProductIds.length - absentProductIds.length;
		connectorDiagnostic("wholefoods", "nutrition_lookup_coverage", {
			products: consideredProductIds.size,
			read: readProductIds.length,
			no_panel: nutritionCoverage.notFound,
			unread,
			failed: nutritionCoverage.error,
			blocked: nutritionCoverage.blocked,
			...Object.fromEntries([...unreadCauses].map(([cause, count]) => [`unread_${cause}`, count])),
		});
		await progress(
			`Looked up nutrition for ${consideredProductIds.size} products (${nutritionCoverage.notFound} not found, ${unread} could not be read)`,
			{
				count: readProductIds.length,
				stream: "nutrition",
				total: consideredProductIds.size,
			},
		);
		// Without itemNotRead a product that was not read went out as a plain skip,
		// and the host keeps the old position: this run then sends none.
		if (itemNotRead || unread === 0) nutrition = {
			attempted: [...consideredProductIds].filter((id) =>
				readProductIds.includes(id) || absentProductIds.includes(id) || reportedDebt.has(id)),
			considered: consideredProductIds.size,
			cursor: { fingerprints: nutritionCursor.toState(), owed_products: [...owed.values()], tile_offsets: tileOffsets },
			read: readProductIds,
			absent: absentProductIds,
		};
		// Unattempted products after a challenge remain unmarked. The coverage
		// below is partial even if no product failed before the challenge.
		if (nutritionStopped) await progress("Nutrition lookups stopped at a robot check", { stream: "nutrition" });
	}
	return { nutrition, unreadable, unverifiedCountOrders, preservedCountOrders, confirmedOrderValues: recentConfirmedOrders({ confirmed_order_values: confirmedOrderValues }, nowMs) };
}

/** Streams whose completeness depends on the order enumeration. */
const ORDER_DERIVED_STREAMS = ["orders", "order_items", "nutrition"] as const;

/** Save the position and coverage of each requested stream after the source
 *  proved the end of the order list and every order was read. An item count
 *  that could not be reconciled is evidence that an item list is incomplete:
 *  it holds back the items and what is read from them, not the orders. */
async function finishOrderStreams(
	{ emit, requested }: Pick<BrowserCollectContext, "emit" | "requested">,
	stubs: readonly OrderStub[],
	outcome: OrderCollectionOutcome,
	ordersCursor: ReturnType<typeof openFingerprintCursor>,
): Promise<void> {
	const orderIds = stubs.map((stub) => stub.orderId);
	if (requested.has("orders")) {
		await emit({
			type: "STATE",
			stream: "orders",
			cursor: { fingerprints: ordersCursor.toState(),
				...(Object.keys(outcome.confirmedOrderValues).length > 0
					? { confirmed_order_values: outcome.confirmedOrderValues } : {}),
			},
		});
		await emitDetailCoverage(
			{ emit },
			{
				stream: "orders",
				stateStream: "orders",
				requiredKeys: [],
				hydratedKeys: [],
				considered: orderIds.length,
				covered: orderIds.length - outcome.preservedCountOrders,
			},
		);
	}
	if (outcome.unverifiedCountOrders > 0) {
		for (const stream of ["order_items", "nutrition"]) {
			if (!requested.has(stream)) continue;
			await emit({
				type: "SKIP_RESULT",
				stream,
				reason: "inventory_not_proven_complete",
				message: `Whole Foods order detail item counts could not be reconciled with the search counts for ${outcome.unverifiedCountOrders} of ${stubs.length} orders; the item lists have no end evidence`,
				recovery_hint: { action: "retry_by_runtime", retryable: true },
			});
		}
		return;
	}
	if (requested.has("order_items")) {
		await emitDetailCoverage(
			{ emit },
			{
				stream: "order_items",
				stateStream: "orders",
				requiredKeys: orderIds,
				hydratedKeys: orderIds,
				considered: orderIds.length,
				covered: orderIds.length,
			},
		);
	}
	if (outcome.nutrition) {
		const { absent, attempted, considered, cursor, read } = outcome.nutrition;
		await emit({ type: "STATE", stream: "nutrition", cursor });
		await emitDetailCoverage(
			{ emit },
			{
				stream: "nutrition",
				stateStream: "nutrition",
				requiredKeys: attempted,
				// The own pages of an absent product were read and show no nutrition
				// panel. The server saves the position only when every key is read.
				hydratedKeys: [...read, ...absent],
				considered,
				covered: read.length + absent.length,
			},
		);
	}
}

/** Discover and collect orders. When the source does not prove the end of the
 *  list, or a page could not be read, report each requested order-derived
 *  stream instead of letting any of them finish. */
async function collectOrders(
	ctx: Pick<
		BrowserCollectContext,
		"emit" | "emitRecord" | "page" | "progress" | "requested" | "state"
	> & {
		itemNotRead?: BrowserCollectContext["itemNotRead"];
		detailGaps?: BrowserCollectContext["detailGaps"] | undefined;
		collectionMode?: BrowserCollectContext["collectionMode"] | undefined;
		isRecordSelected?: BrowserCollectContext["isRecordSelected"] | undefined;
		reportStreamFailure:
			| BrowserCollectContext["reportStreamFailure"]
			| undefined;
	},
): Promise<void> {
	const { requested, reportStreamFailure } = ctx;
	const ordersCursor = openOrderStreamFingerprintCursor(
		"orders",
		ctx.state.orders,
		ctx.isRecordSelected,
	);
	const priorResume = parseSearchResume(ctx.state.orders);
	// Orders seen before make an empty list a contradiction, not a proof.
	const sawOrdersBefore =
		ordersCursor.size() > 0 || Boolean(priorResume?.boundary_order_id);
	let searchReachedEnd = false;
	try {
		const { listEnd, stubs } = await discoverOrderStubs(
			ctx.page,
			ctx.progress,
			{
				resume: priorResume,
			},
		);
		if (listEnd.proof === "empty_state" && sawOrdersBefore) {
			throw noOrderListEnd(
				"Whole Foods showed no orders, but earlier runs saw orders in this account",
			);
		}
		searchReachedEnd = true;
		await ctx.progress(`Found ${stubs.length} Whole Foods order(s)`, {
			count: stubs.length,
			stream: "orders",
		});
		const outcome = await collectOrderStubs({
			emit: ctx.emit,
			emitRecord: ctx.emitRecord,
			itemNotRead: ctx.itemNotRead,
			detailGaps: ctx.detailGaps,
			refreshKnown: ctx.collectionMode === "full_refresh",
			isRecordSelected: ctx.isRecordSelected,
			ordersCursor,
			page: ctx.page,
			progress: ctx.progress,
			state: ctx.state,
			stubs,
			wantsItems: requested.has("order_items"),
			wantsNutrition: requested.has("nutrition"),
			wantsOrders: requested.has("orders"),
		});
		if (outcome.unreadable) {
			throw new OrderEnumerationUnprovenError(
				`${outcome.unreadable.first.message} (${outcome.unreadable.count} of ${stubs.length} orders)`,
			);
		}
		await finishOrderStreams(ctx, stubs, outcome, ordersCursor);
	} catch (error) {
		if (
			!(error instanceof OrderEnumerationUnprovenError) ||
			!reportStreamFailure
		) {
			throw error;
		}
		// Orders read before the list became unproven are real: deliver them
		// (no finishing STATE) so a capped or interrupted walk keeps its reads.
		// A navigation or readiness failure while delivering them must still
		// reach the stream-failure reporting below, so it is held until then.
		let deliveryError: unknown = null;
		let confirmedOrderValues = recentConfirmedOrders(ctx.state.orders, Date.now());
		if (error.partialStubs.length > 0) {
			try {
				const partial = await deliverPartialStubs(
					ctx,
					error.partialStubs,
					ordersCursor,
				);
				confirmedOrderValues = partial.confirmedOrderValues;
				deliveryError = partial.unreadable?.first ?? null;
			} catch (caught) {
				deliveryError = caught;
			}
		}
		const message =
			deliveryError instanceof OrderEnumerationUnprovenError
				? `${error.message}; ${deliveryError.message}`
				: error.message;
		const orderDates = error.partialStubs
			.map((stub) => parseOrderDateIso(stub.orderDateRaw))
			.filter((date) => date !== null)
			.sort();
		for (const stream of ORDER_DERIVED_STREAMS) {
			if (!requested.has(stream)) continue;
			// A page that could not be read is a failed read (Collection Profile
			// 5.5). Only a clean read has a list end to report.
			if (error.listEnd === null || deliveryError !== null) {
				await reportStreamFailure(stream, message, { retryable: true });
				continue;
			}
			const skip = unprovenListSkip(error.listEnd, {
				message,
				oldestRecordAt:
					// Nutrition facts carry no date.
					stream === "nutrition" ? null : (orderDates[0] ?? null),
				stream,
			});
			if (skip) await ctx.emit(skip);
		}
		if (error.searchResume) {
			// Preserve the last observed boundary for compatibility. It is not
			// permission to skip pages, and the streams are still incomplete.
			await ctx.emit({
				type: "STATE",
				stream: "orders",
				cursor: {
					fingerprints: ordersCursor.toState(),
					...(Object.keys(confirmedOrderValues).length > 0
						? { confirmed_order_values: confirmedOrderValues } : {}),
					search_resume: error.searchResume,
				},
			});
		} else if (priorResume && searchReachedEnd) {
			// The current walk reached the source's own end after reading from
			// the head. The old positional marker is no longer needed.
			await ctx.emit({
				type: "STATE",
				stream: "orders",
				cursor: {
					fingerprints: ordersCursor.toState(),
					...(Object.keys(confirmedOrderValues).length > 0
						? { confirmed_order_values: confirmedOrderValues } : {}),
					search_resume: null,
				},
			});
		}
		// A signed-out or blocked page is not an enumeration verdict: after the
		// streams are reported, it still ends the run as the error it is.
		if (
			deliveryError !== null &&
			!(deliveryError instanceof OrderEnumerationUnprovenError)
		) {
			throw deliveryError;
		}
	}
}

/** Collect the orders read before the list became unproven, without any
 *  finishing STATE. An order whose detail cannot be read is skipped inside
 *  `collectOrderStubs`, so one bad page does not strand the others; the caller
 *  reports every requested stream as failed. */
async function deliverPartialStubs(
	ctx: Parameters<typeof collectOrders>[0],
	stubs: readonly OrderStub[],
	ordersCursor: ReturnType<typeof openFingerprintCursor>,
): Promise<OrderCollectionOutcome> {
	return collectOrderStubs({
		emit: ctx.emit,
		emitRecord: ctx.emitRecord,
		itemNotRead: ctx.itemNotRead,
		detailGaps: ctx.detailGaps,
		refreshKnown: ctx.collectionMode === "full_refresh",
		isRecordSelected: ctx.isRecordSelected,
		ordersCursor,
		page: ctx.page,
		progress: ctx.progress,
		state: ctx.state,
		stubs,
		wantsItems: ctx.requested.has("order_items"),
		wantsNutrition: ctx.requested.has("nutrition"),
		wantsOrders: ctx.requested.has("orders"),
	});
}

// ─── Main ────────────────────────────────────────────────────────────────

async function collectRequested(ctx: BrowserCollectContext): Promise<void> {
	const { emitRecord, page, reportStreamFailure, requested } = ctx;
	if (requested.has("profile")) {
		await collectProfile(page, emitRecord, reportStreamFailure);
	}
	if (ORDER_DERIVED_STREAMS.some((stream) => requested.has(stream))) {
		await collectOrders({ ...ctx, reportStreamFailure });
	}
}

// Guarded so `import "./index.ts"` in tests doesn't spin up the runtime and
// block the Node event loop on stdin. Only fires when this module IS the
// process entry point.
if (isMainModule(import.meta.url)) {
	runConnector({
		// Dedicated persistent profile (shared session story: this profile is
		// expected to already be signed into amazon.com — see the manifest and
		// docs/migration/connector-cutover/CONTRACTS.md D8).
		browser: { profileName: "wholefoods" },
		name: "wholefoods",
		async probeSession({ context }): Promise<boolean> {
			const cookies = await context.cookies("https://www.amazon.com/");
			return cookies.some(
				(c) => /session|at-main/.test(c.name) && Boolean(c.value),
			);
		},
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
			// wholefoods declares no AMAZON_USERNAME/AMAZON_PASSWORD credential of
			// its own (no other connector reads another connector's declared
			// secret name — see AGENTS.md "a connector never imports another
			// connector"). `ensureAmazonSession` internally calls
			// `resolveLoginCredentials`, which correctly reports these as absent
			// for this connection, and falls back to its owner-mediated
			// manual-login handoff — the expected path: this connector's browser
			// profile is provisioned already signed into amazon.com (see manifest
			// `display.detail` and the lane brief).
			await ensureAmazonSession({
				assist,
				...(capture ? { capture } : {}),
				checkpoint,
				completeAssistance,
				context,
				credentials,
				onCredentialSubmit,
				page,
				sendInteraction,
			});
		},
		validateRecord,
		collect: collectRequested,
	});
}

// Exported for tests — kept free of the isMainModule guard so integration
// tests can call them directly without spawning a subprocess/browser.
export {
	buildNutritionRecord,
	buildOrderItemRecord,
	buildOrderRecord,
	collectOrderStubs,
	collectOrders,
	collectProfile,
	collectRequested,
	discoverOrderStubs,
	lookupNutritionForProduct,
	orderDetailCountsMatch,
	matchingConfirmedOrder,
	recentConfirmedOrders,
	nutritionDebts,
	nutritionPlan,
};
