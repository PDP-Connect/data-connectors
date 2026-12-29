// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Integration tests for the Amazon connector's `collect()` layer —
 * specifically the per-order emit orchestration.
 *
 * These tests DON'T spin up a browser. They construct a fake `EmitDeps`
 * backed by `makeRecordingEmit(validateRecord)` — so every emitted
 * record is run through the real zod schema the runtime applies in
 * production. A fixture that would SKIP_RESULT in prod fails the test
 * here rather than silently passing. Captures every (stream, data) pair
 * pushed through `emitRecord`, then asserts on the sequence: order
 * emitted before items, items in dedup+merge order, stream-scope
 * respected, cursor timing preserved.
 *
 * Imports directly from ./index.ts — `runConnector({...})` is guarded by
 * `isMainModule(import.meta.url)` so it only fires when index.ts is the
 * process entry point, not when a test imports it.
 *
 * Why bother: unit tests on pure parsers prove record *shapes* are
 * correct. Integration tests on emitOrderAndItems prove the invariants
 * that consumers actually observe: "emit parent record before children",
 * "scope.streams filters what flows without breaking sibling streams",
 * "the same order doesn't double-emit if the list and detail both
 * reference the same ASIN". Regressing any of these is a data-corruption
 * bug, and nothing else in the test suite catches it.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { EmittedMessage } from "@pdpp/connector-protocol";
import { parseHTML } from "linkedom";
import type { Page } from "playwright";
import {
	assertUserFacingProgress,
	setConnectorDiagnosticSink,
} from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import { manifestPath } from "../../packages/polyfill-connectors/src/connector-paths.ts";
import type { BrowserCollectContext } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	openFingerprintCursor,
	recordFingerprint,
} from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import {
	type EmittedRecord,
	makeRecordingEmit,
} from "../../packages/polyfill-connectors/src/test-harness.ts";
import {
	AMAZON_CHALLENGE_SELECTOR,
	AMAZON_CHALLENGE_TEXT_PATTERN,
	AMAZON_MID_WALK_STOP_RE,
	AMAZON_NO_ORDERS_TEXT_PATTERN,
	AMAZON_WALK_BUDGET_MS,
	AMAZON_WALK_PAGE_BUDGET,
	type AmazonRecoveryClass,
	applyYearCompletionState,
	buildOrderDetailGap,
	calendarYearOf,
	classifyAmazonDetailFailure,
	classifyDetailOutcome,
	classifyEmptyListPageDiagnostics,
	collectAmazonProfile,
	decodeHydrationEvidence,
	detailPaceMs,
	type EmitDeps,
	emitOrderAndItems,
	emitOrderItemsCoverage,
	emitOrdersCoverage,
	encodeHydrationEvidence,
	ITEM_PRICE_EPOCH,
	LIST_PAGE_READY_SELECTOR,
	LIST_PAGE_WAIT_MS,
	listSurfaceFingerprint,
	newOrderItemsCoverage,
	newOrdersCoverage,
	type OrderItemsCoverage,
	type OrdersCoverage,
	type OrdersStateShape,
	planIncrementalYears,
	priorOrdersEvidenceForYear,
	processListOrder,
	type RunFlags,
	readPageContentWithin,
	reasonForDetailFailure,
	recordDetailOutcome,
	recoverPendingOrderItemDetailGaps,
	recoverPendingOrderItemDetailGapsBeforeForwardRun,
	redactAmazonListPageDiagnostics,
	reopenYearsForItemPriceReplay,
	runYear,
	safeUrlPath,
	scrapeListPage,
	shouldEmitTrailingOrdersState,
	walkOrderYears,
	walkPagesSpent,
	walkTimeSpent,
	type YearsCursor,
} from "./index.ts";
import { buildOrderRecord, parseOrderDate } from "./parsers.ts";
import { validateRecord } from "./schemas.ts";
import type {
	DetailItem,
	ListPageDiagnostics,
	ListPageOrder,
	OrderDetail,
} from "./types.ts";

const AMAZON_MANIFEST_PATH = manifestPath("amazon");
const AMAZON_INDEX_PATH = fileURLToPath(new URL("./index.ts", import.meta.url));
const AMAZON_FOPO_DETAIL_FIXTURE = new URL(
	"./__fixtures__/order-detail-fopo-minimal.html",
	import.meta.url,
);
const AMAZON_UFPO_DETAIL_FIXTURE = new URL(
	"./__fixtures__/order-detail-ufpo-minimal.html",
	import.meta.url,
);
const AMAZON_UFF_DETAIL_FIXTURE = new URL(
	"./__fixtures__/order-detail-uff-card-minimal.html",
	import.meta.url,
);
const AMAZON_EMPTY_YEAR_FIXTURE = new URL(
	"./__fixtures__/orders-list-empty-year-with-carousel.html",
	import.meta.url,
);

interface RecordingDeps {
	deps: EmitDeps;
	emitted: EmittedRecord[];
	protocolMessages: EmittedMessage[];
}

/** Build an EmitDeps that records every emitRecord() call, validating
 *  each record against the connector's real zod schema (so a test that
 *  would silently emit drifted data in production now fails loudly).
 *  emit() is a no-op side-channel (emitOrderAndItems doesn't call emit()
 *  — only diagnostic paths do). capture is null since fixture capture is
 *  orthogonal to emit ordering. */
function makeRecordingDeps(overrides: Partial<EmitDeps> = {}): RecordingDeps {
	const harness = makeRecordingEmit(validateRecord);
	const deps: EmitDeps = {
		capture: null,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		emittedAt: "2026-04-22T12:00:00.000Z",
		progress: (): Promise<void> => Promise.resolve(),
		skipDetail: false,
		wantsItems: true,
		wantsOrders: true,
		...overrides,
	};
	return {
		deps,
		emitted: harness.emitted,
		protocolMessages: harness.protocolMessages,
	};
}

function makeListOrder(overrides: Partial<ListPageOrder> = {}): ListPageOrder {
	return {
		orderId: "111-1234567-8901234",
		orderDateRaw: "January 5, 2026",
		orderTotal: "$42.99",
		deliveryStatus: "Delivered",
		items: [
			{
				asin: "B01ABCDEFG",
				name: "Widget",
				url: "https://amazon.com/dp/B01ABCDEFG",
			},
		],
		...overrides,
	};
}

function makeDetailItem(overrides: Partial<DetailItem> = {}): DetailItem {
	return {
		asin: null,
		name: "Widget",
		url: null,
		unit_price: null,
		quantity: 1,
		seller: null,
		item_image_url: null,
		refund_status: null,
		...overrides,
	};
}

function makeDetail(overrides: Partial<OrderDetail> = {}): OrderDetail {
	return {
		grand_total: "$42.99",
		recipient_name: "Fake Name",
		shipping_address_summary: "123 Fake St",
		payment_method_summary: "Visa ending in 0000",
		status_detail: null,
		gift_order: false,
		digital_order: false,
		items: [
			makeDetailItem({
				asin: "B01ABCDEFG",
				name: "Widget",
				unit_price: "$39.99",
			}),
		],
		...overrides,
	};
}

/**
 * A minimal but real order-detail page that `parseOrderDetailDom` parses into a
 * non-null `OrderDetail`. The recipient/address/payment strings are synthetic
 * PII that the coverage projection must NOT carry — only the opaque order id
 * may cross into DETAIL_COVERAGE.
 */
function makeDetailHtml(): string {
	return `<!doctype html><html><body><div id="orderDetails">
    <div data-component="shippingAddress"><ul><li>Fake Name</li><li>123 Fake St</li></ul></div>
    <div data-component="viewPaymentPlanSummaryWidget">Visa ending in 0000</div>
    <div data-component="chargeSummary">Grand Total: $42.99</div>
    <div data-component="purchasedItemsRightGrid">
      <div data-component="itemTitle"><a href="/dp/B01ABCDEFG">Widget</a></div>
      <div data-component="unitPrice">$39.99 $39.99</div>
    </div>
  </div></body></html>`;
}

/** Detail page with no `#orderDetails` container → `parseOrderDetailDom`
 *  returns null: the same degraded-gap outcome a layout drift or non-detail
 *  redirect produces, but with no pRetry backoff so the test stays fast. */
const NO_DETAIL_HTML =
	"<!doctype html><html><body><div>no order details</div></body></html>";

/**
 * Drives `fetchOrderDetail` without a browser. `goto`/`waitForSelector` resolve,
 * and `content()` returns the supplied HTML. A hydrated stub passes
 * `makeDetailHtml()` (parses to a non-null OrderDetail); a degraded-gap stub
 * passes `NO_DETAIL_HTML`.
 */
function makeDetailPageStub(
	html: string,
	url = "https://www.amazon.com/gp/your-account/order-details?orderID=fixture",
): Page {
	// Single assertion through Proxy (matches NEVER_CALLED_PAGE), avoiding a
	// double-cast. Only the methods fetchOrderDetail touches are backed; any
	// other access throws so an unexpected page call is caught loudly.
	return new Proxy(
		{},
		{
			get(_target, prop): unknown {
				if (prop === "goto" || prop === "waitForSelector") {
					return (): Promise<null> => Promise.resolve(null);
				}
				if (prop === "content") {
					return (): Promise<string> => Promise.resolve(html);
				}
				if (prop === "url") {
					return (): string => url;
				}
				throw new Error(`unexpected page.${String(prop)} in detail stub`);
			},
		},
	) as Page;
}

// ─── Invariant 1: ordering (parent before children) ──────────────────────

test("emitOrderAndItems: emits 'orders' record BEFORE any 'order_items' records", async () => {
	const { deps, emitted } = makeRecordingDeps();
	const listOrder = makeListOrder();
	await emitOrderAndItems(deps, listOrder, makeDetail(), "2026-01-05");

	const orderIdx = emitted.findIndex((r) => r.stream === "orders");
	const firstItemIdx = emitted.findIndex((r) => r.stream === "order_items");
	assert.notEqual(orderIdx, -1, "expected an 'orders' record");
	assert.notEqual(
		firstItemIdx,
		-1,
		"expected at least one 'order_items' record",
	);
	assert.ok(
		orderIdx < firstItemIdx,
		"order record must precede item records in emit sequence",
	);
});

test("emitOrderAndItems: emits exactly one order record per call", async () => {
	const { deps, emitted } = makeRecordingDeps();
	await emitOrderAndItems(deps, makeListOrder(), makeDetail(), "2026-01-05");
	const orderRecords = emitted.filter((r) => r.stream === "orders");
	assert.equal(orderRecords.length, 1);
});

// ─── Invariant 2: merge order (list items first, then detail-only) ───────

test("emitOrderAndItems: items emit in mergeOrderItems order (list first, then detail-only appended)", async () => {
	const { deps, emitted } = makeRecordingDeps();
	// ASINs must be exactly 10 uppercase alphanumeric (schema/asinSchema);
	// currency strings must be $N.NN (schema/currencyStringSchema). The
	// original fixture used 11-char ASINs ("B01LIST0001") + cents-less
	// prices ("$10") which would have SKIP_RESULT'd in production — the
	// hand-rolled mock let them through silently.
	const listOrder = makeListOrder({
		items: [{ asin: "B01LIST000", name: "List Item", url: null }],
	});
	const detail = makeDetail({
		items: [
			makeDetailItem({
				asin: "B01LIST000",
				name: "List Item",
				unit_price: "$10.00",
			}),
			makeDetailItem({
				asin: "B02DETAIL0",
				name: "Detail-Only Item",
				unit_price: "$20.00",
			}),
		],
	});
	await emitOrderAndItems(deps, listOrder, detail, "2026-01-05");

	const itemRecords = emitted.filter((r) => r.stream === "order_items");
	assert.equal(itemRecords.length, 2, "expected list item + detail-only item");
	assert.equal(
		itemRecords[0]?.data.asin,
		"B01LIST000",
		"list-page item emitted first",
	);
	assert.equal(
		itemRecords[1]?.data.asin,
		"B02DETAIL0",
		"detail-only item appended after",
	);
});

// ─── Invariant 3: scope.streams filters cleanly ──────────────────────────

test("emitOrderAndItems: wantsOrders=false suppresses order records but not items", async () => {
	const { deps, emitted } = makeRecordingDeps({ wantsOrders: false });
	await emitOrderAndItems(deps, makeListOrder(), makeDetail(), "2026-01-05");
	assert.equal(emitted.filter((r) => r.stream === "orders").length, 0);
	assert.ok(emitted.filter((r) => r.stream === "order_items").length > 0);
});

test("emitOrderAndItems: wantsItems=false suppresses item records but not the order", async () => {
	const { deps, emitted } = makeRecordingDeps({ wantsItems: false });
	await emitOrderAndItems(deps, makeListOrder(), makeDetail(), "2026-01-05");
	assert.equal(emitted.filter((r) => r.stream === "order_items").length, 0);
	assert.equal(emitted.filter((r) => r.stream === "orders").length, 1);
});

test("emitOrderAndItems: both streams disabled → nothing emitted", async () => {
	const { deps, emitted } = makeRecordingDeps({
		wantsOrders: false,
		wantsItems: false,
	});
	await emitOrderAndItems(deps, makeListOrder(), makeDetail(), "2026-01-05");
	assert.equal(emitted.length, 0);
});

// ─── Invariant 4: detail-null fallback (skipDetail mode) ─────────────────

test("emitOrderAndItems: detail=null — still emits order record + list-page items only", async () => {
	const { deps, emitted } = makeRecordingDeps();
	const listOrder = makeListOrder({
		items: [
			{ asin: "B01ONE0000", name: "One", url: null },
			{ asin: "B02TWO0000", name: "Two", url: null },
		],
	});
	await emitOrderAndItems(deps, listOrder, null, "2026-01-05");

	const orderRecord = emitted.find((r) => r.stream === "orders");
	assert.ok(orderRecord);
	// List-page fields survive into the order record when detail is absent.
	assert.equal(orderRecord.data.delivery_status, "Delivered");

	const items = emitted.filter((r) => r.stream === "order_items");
	assert.equal(items.length, 2);
	assert.equal(items[0]?.data.asin, "B01ONE0000");
	assert.equal(items[1]?.data.asin, "B02TWO0000");
});

// ─── Invariant 5: item-level id stability (merge dedup + itemId) ─────────

test("emitOrderAndItems: duplicate ASINs across list+detail dedupe to one item record", async () => {
	const { deps, emitted } = makeRecordingDeps();
	const listOrder = makeListOrder({
		items: [
			{ asin: "B01DUPDUP0", name: "Dup", url: null },
			{ asin: "B01DUPDUP0", name: "Dup Again", url: null }, // same ASIN twice on list
		],
	});
	const detail = makeDetail({
		items: [
			makeDetailItem({ asin: "B01DUPDUP0", name: "Dup", unit_price: "$5.00" }),
		],
	});
	await emitOrderAndItems(deps, listOrder, detail, "2026-01-05");

	const items = emitted.filter((r) => r.stream === "order_items");
	assert.equal(
		items.length,
		1,
		"duplicate ASINs must collapse to one emitted item record",
	);
});

test("runYear reports non-PII granular progress across list pages and order processing", () => {
	const src = readFileSync(AMAZON_INDEX_PATH, "utf8");
	const progressMessages = [
		/Amazon year \$\{year\}: scanning page \$\{pageNumber\}/,
		/Amazon year \$\{year\}: no more orders after \$\{position\.orders_seen\} seen/,
		/Amazon year \$\{year\}: page \$\{pageNumber\} found \$\{orders\.length\} orders/,
		/Amazon year \$\{year\}: processing order \$\{index \+ 1\}\/\$\{orders\.length\} on page \$\{pageNumber\}/,
	];
	for (const message of progressMessages) {
		assert.match(src, message);
	}
	assert.match(src, /deps\.progress\([\s\S]*?\{ stream: "orders" \}/);
	assert.doesNotMatch(src, /processing order \$\{o\.orderId\}/);
});

// ─── Unparseable-order-date drop evidence ─────────────────────────────────

// processListOrder with skipDetail:true never touches `page` for a parseable
// date, and for an unparseable date it returns false before any page access.
// A throwing stand-in proves we never reach the browser on the drop path.
const NEVER_CALLED_PAGE = new Proxy(
	{},
	{
		get(): never {
			throw new Error("page must not be touched in this test");
		},
	},
) as Page;

function makeRunFlags(): RunFlags {
	return {
		detailAttempts: 0,
		detailCaptured: false,
		failedDetailCaptured: false,
		repairAttempted: false,
		sessionRepairRequired: false,
		temporaryDetailFailures: 0,
	};
}

test("processListOrder: unparseable order date returns false (dropped) and emits no records", async () => {
	const { deps, emitted } = makeRecordingDeps({ skipDetail: true });
	const dropped = await processListOrder(
		NEVER_CALLED_PAGE,
		deps,
		makeRunFlags(),
		makeListOrder({ orderDateRaw: "not a real date" }),
	);
	assert.equal(dropped, false);
	assert.equal(emitted.length, 0, "a dropped order must emit no records");
});

test("processListOrder: empty/null order date is also a drop", async () => {
	const { deps, emitted } = makeRecordingDeps({ skipDetail: true });
	for (const raw of [null, ""]) {
		const dropped = await processListOrder(
			NEVER_CALLED_PAGE,
			deps,
			makeRunFlags(),
			makeListOrder({ orderDateRaw: raw }),
		);
		assert.equal(dropped, false);
	}
	assert.equal(emitted.length, 0);
});

test("processListOrder: parseable order date returns true and emits the order", async () => {
	const { deps, emitted } = makeRecordingDeps({ skipDetail: true });
	const processed = await processListOrder(
		NEVER_CALLED_PAGE,
		deps,
		makeRunFlags(),
		makeListOrder({ orderDateRaw: "January 5, 2026" }),
	);
	assert.equal(processed, true);
	assert.ok(
		emitted.some((r) => r.stream === "orders"),
		"a processed order must emit an 'orders' record",
	);
});

test("an old year retries unchanged unread rows three completed readings, remembers the gap, and leaves it alone", async () => {
	const newYearsState: YearsCursor = {};
	const progress = (() =>
		Promise.resolve()) as unknown as BrowserCollectContext["progress"];
	for (let sync = 1; sync <= 3; sync += 1) {
		await applyYearCompletionState({
			emittedAt: "2026-06-01T12:00:00.000Z",
			newYearsState,
			prior: newYearsState["2024"],
			progress,
			truncated: false,
			unparseableDateCount: 1,
			year: 2024,
			yearOrderCount: 12,
		});
		assert.equal(newYearsState["2024"]?.frozen, sync === 3);
	}
	assert.equal(newYearsState["2024"]?.undated_given_up, 1);
	assert.equal(newYearsState["2024"]?.undated_rows, undefined);
	assert.ok(
		!planIncrementalYears([2024], newYearsState, 2026).planned.includes(2024),
	);
});

test("collect path withholds orders and order_items coverage after an early stop or truncated year", () => {
	const src = readFileSync(AMAZON_INDEX_PATH, "utf8");
	assert.match(src, /let yearSweepFinished = true;/);
	assert.match(
		src,
		/yearSweepFinished = false;\s*\/\/ Not frozen and not marked read to the end/,
		"a recognized mid-walk stop must clear the flag",
	);
	assert.match(src, /if \(truncated\) yearSweepFinished = false;/);
	assert.match(
		src,
		/if \(yearSweepFinished && orderItemsCoverage && !itemsMissingSaid\)/,
	);
	assert.match(src, /if \(yearSweepFinished && ordersCoverage\)/);
});

test("amazon manifest: successful runs have a bounded freshness window", () => {
	// The bounded window is what this test is for: without
	// `maximum_staleness_seconds`, freshness is `unknown` and a successful run
	// cannot project `current`.
	//
	// The mode assertion moved from a hard-coded "manual" to the connector's
	// own declared facts. Amazon declares `background_safe: true` — the
	// browser session persists after the owner's first login — and mode is now
	// DERIVED from that (see reference-implementation/runtime/
	// refresh-mode-derivation.ts). Pinning "manual" here contradicted the
	// manifest's own background-safety claim.
	const manifest = JSON.parse(readFileSync(AMAZON_MANIFEST_PATH, "utf8")) as {
		capabilities?: {
			refresh_policy?: {
				background_safe?: boolean;
				interaction_posture?: string;
				maximum_staleness_seconds?: number;
				recommended_mode?: string;
			};
		};
	};
	const policy = manifest.capabilities?.refresh_policy;
	assert.equal(policy?.maximum_staleness_seconds, 86_400);
	// Amazon's first login is owner-present, and the session then persists.
	assert.equal(policy?.interaction_posture, "otp_likely");
	assert.equal(policy?.background_safe, true);
	assert.equal(policy?.recommended_mode, "automatic");
});

// ─── Empty list-page classification ──────────────────────────────────────

function makeEmptyPageDiagnostics(
	overrides: Partial<ListPageDiagnostics> = {},
): ListPageDiagnostics {
	return {
		any_card: 0,
		any_order_header: 0,
		body_preview: "",
		captcha: "false",
		no_orders_text: "false",
		order_cards: 0,
		sign_in_form: false,
		title: "Your Orders",
		url: "https://www.amazon.com/your-orders/orders?timeFilter=year-2024&startIndex=0",
		...overrides,
	};
}

test("classifyEmptyListPageDiagnostics: captcha/sign-in pages abort cursor advancement", () => {
	assert.deepEqual(
		classifyEmptyListPageDiagnostics(
			makeEmptyPageDiagnostics({ captcha: "true" }),
			0,
		),
		{
			action: "abort",
			reason: "source_auth_or_challenge",
		},
	);
	assert.deepEqual(
		classifyEmptyListPageDiagnostics(
			makeEmptyPageDiagnostics({ sign_in_form: true }),
			0,
		),
		{
			action: "abort",
			reason: "source_auth_or_challenge",
		},
	);
});

test("classifyEmptyListPageDiagnostics: selector drift aborts cursor advancement", () => {
	assert.deepEqual(
		classifyEmptyListPageDiagnostics(
			makeEmptyPageDiagnostics({ any_order_header: 2 }),
			0,
		),
		{
			action: "abort",
			reason: "selector_drift",
		},
	);
});

test("classifyEmptyListPageDiagnostics: only proven terminal empty pages advance the cursor", () => {
	assert.deepEqual(
		classifyEmptyListPageDiagnostics(
			makeEmptyPageDiagnostics({ no_orders_text: "true" }),
			0,
		),
		{
			action: "terminal",
			reason: "no_orders_text",
		},
	);
	assert.deepEqual(
		classifyEmptyListPageDiagnostics(makeEmptyPageDiagnostics(), 10),
		{
			action: "abort",
			reason: "empty_later_page_without_end_signal",
		},
	);
	assert.deepEqual(
		classifyEmptyListPageDiagnostics(makeEmptyPageDiagnostics(), 10, {
			hasPriorOrders: false,
			listEndSeen: true,
		}),
		{
			action: "terminal",
			reason: "pagination_exhausted",
		},
	);
	assert.deepEqual(
		classifyEmptyListPageDiagnostics(makeEmptyPageDiagnostics(), 0),
		{
			action: "abort",
			reason: "empty_first_page_without_terminal_signal",
		},
	);
});

test("classifyEmptyListPageDiagnostics: current empty-year copy is terminal despite buy-again carousel sentinel", () => {
	const html = readFileSync(AMAZON_EMPTY_YEAR_FIXTURE, "utf8");
	const visibleText = html.replace(/<[^>]+>/g, " ");
	const noOrdersRe = new RegExp(AMAZON_NO_ORDERS_TEXT_PATTERN, "i");

	assert.match(visibleText, noOrdersRe);
	assert.deepEqual(
		classifyEmptyListPageDiagnostics(
			makeEmptyPageDiagnostics({
				any_card: 1,
				no_orders_text: noOrdersRe.test(visibleText).toString(),
				order_cards: 1,
			}),
			0,
		),
		{
			action: "terminal",
			reason: "no_orders_text",
		},
	);
});

test("empty-year page whose Buy it again carousel names a Robot product is not a challenge", () => {
	// Live 2026-11-19 (amazon.ca): the run walked ~33 orders back through the
	// years, reached a year with no orders, and failed as
	// source_auth_or_challenge because the old detector matched the bare word
	// "robot" anywhere on the page. Product names must not read as a challenge.
	const carousel = readFileSync(AMAZON_EMPTY_YEAR_FIXTURE, "utf8").replace(
		"</body>",
		'<div class="a-carousel"><a>iRobot Roomba Combo j5+ Robot Vacuum</a><a>CAPTCHA Card Game</a></div></body>',
	);
	const { document } = parseHTML(carousel);
	const text = document.body?.textContent ?? "";
	assert.match(text, /robot/i);
	assert.equal(document.querySelector(AMAZON_CHALLENGE_SELECTOR), null);
	assert.doesNotMatch(text, new RegExp(AMAZON_CHALLENGE_TEXT_PATTERN, "i"));
	assert.match(text, new RegExp(AMAZON_NO_ORDERS_TEXT_PATTERN, "i"));
	assert.deepEqual(
		classifyEmptyListPageDiagnostics(
			makeEmptyPageDiagnostics({ captcha: "false", no_orders_text: "true" }),
			0,
		),
		{ action: "terminal", reason: "no_orders_text" },
	);
});

test("a stop part way through the order walk keeps the orders already read", () => {
	// Live 2026-11-19 (amazon.ca), twice: 32 orders read, then a list page came
	// back as sign-in or challenge and the run failed with none of them.
	for (const code of [
		"amazon_empty_list_page_source_auth_or_challenge",
		"amazon_empty_list_page_empty_first_page_without_terminal_signal",
		"amazon_empty_list_page_empty_later_page_without_end_signal",
		"amazon_empty_list_page_selector_drift",
		"amazon_list_page_navigation_failed",
		"amazon_list_page_readiness_timeout",
	]) {
		assert.match(code, AMAZON_MID_WALK_STOP_RE, code);
	}
	// A contradiction with stored history is still a hard failure.
	assert.doesNotMatch(
		"amazon_empty_list_page_amazon_empty_history_after_prior_orders",
		AMAZON_MID_WALK_STOP_RE,
	);
	assert.doesNotMatch(
		"amazon_empty_list_page_renderer_diagnostics_failed",
		AMAZON_MID_WALK_STOP_RE,
	);
});

test("order-detail pages are paced 1.5 to 3 seconds apart", () => {
	assert.equal(
		detailPaceMs(() => 0),
		1500,
	);
	assert.equal(
		detailPaceMs(() => 0.999),
		2998,
	);
});

test("the walk stops at its own time budget, detail pages earlier, and keeps the orders read", () => {
	const flags = { walkDeadlineAt: 1_000_000 };
	assert.equal(walkTimeSpent(flags, 0, 999_999), false);
	assert.equal(walkTimeSpent(flags, 0, 1_000_000), true);
	assert.equal(walkTimeSpent(flags, 60_000, 940_000), true);
	assert.equal(walkTimeSpent(flags, 60_000, 939_999), false);
	assert.equal(walkTimeSpent({}, 0, Number.MAX_SAFE_INTEGER), false);
	assert.match("amazon_walk_time_budget", AMAZON_MID_WALK_STOP_RE);
	// Sign-in (several minutes for a code) plus the walk stays under the host's 14 minute ceiling.
	assert(AMAZON_WALK_BUDGET_MS <= 2 * 60_000);
});

test("the walk stops at its list-page budget, whatever the clock says, and keeps the orders read", async () => {
	// A replay feeds the recorded clock values in call order, and sign-in
	// polling reads the clock a speed-dependent number of times, so a wall
	// clock budget stopped a replay on another page than the recording. The
	// page budget stops on the same page every time.
	const html = readFileSync(
		new URL(
			"./__fixtures__/orders-list-returns-real-shape.html",
			import.meta.url,
		),
		"utf8",
	);
	const starts: string[] = [];
	const page = Object.assign(makeListPageStub(html), {
		goto: (url: string): Promise<null> => {
			starts.push(new URL(url).searchParams.get("startIndex") ?? "");
			return Promise.resolve(null);
		},
	});
	const { deps, emitted } = makeRecordingDeps({ skipDetail: true });
	const flags: RunFlags = {
		...makeRunFlags(),
		listPagesRead: 0,
		maxListPages: 3,
		// Time to spare: the page budget, not the clock, ends a normal walk.
		walkDeadlineAt: Number.MAX_SAFE_INTEGER,
	};
	await assert.rejects(
		runYear(page, deps, flags, 2026),
		/^Error: amazon_walk_page_budget$/,
	);
	assert.deepEqual(starts, ["0", "10", "20"]);
	assert.equal(flags.listPagesRead, 3);
	assert.equal(
		emitted.filter((r) => r.stream === "orders").length,
		7, // The stub shows one page at every place: each order is sent once.
		"the orders on the pages read are emitted before the stop",
	);
	// The next year opens no page once the budget is spent.
	await assert.rejects(
		runYear(page, deps, flags, 2025),
		/amazon_walk_page_budget/,
	);
	assert.equal(starts.length, 3);
	assert.match("amazon_walk_page_budget", AMAZON_MID_WALK_STOP_RE);
	assert.equal(walkPagesSpent({ listPagesRead: 19, maxListPages: 20 }), false);
	assert.equal(walkPagesSpent({ listPagesRead: 20, maxListPages: 20 }), true);
	assert.equal(walkPagesSpent({}), false);
	// collect() sets it for every run; 20 pages read at least what the 30 s
	// wall-clock budget read live (15 to 18 pages on amazon.ca).
	assert.equal(AMAZON_WALK_PAGE_BUDGET, 20);
	assert.match(
		readFileSync(AMAZON_INDEX_PATH, "utf8"),
		/listPagesRead: 0,\s*maxListPages: AMAZON_WALK_PAGE_BUDGET,/,
	);
});

interface BadPages {
	end?: string;
	failedRead?: string;
	headerOnly?: string;
	undated?: string[];
	withoutId?: string[];
}

/** A fake Your Orders history: `pages[year]` list pages of two orders each,
 *  then an empty page. Serves whatever `startIndex` the walk asks for. The
 *  orders in `bad.undated` show a date that cannot be read, those in
 *  `bad.withoutId` no order number, and reading the page `bad.failedRead`
 *  ("2023@10") takes too long. The page `bad.headerOnly` never shows its
 *  orders. A year ends on a page that says "0 orders"; with `bad.end`, on one
 *  that says nothing, and every page with orders carries that text. */
function makeOrderHistoryPage(
	pages: Record<number, number>,
	bad: BadPages = {},
): {
	page: Page;
	fetched: string[];
} {
	return makeOrderListPage(
		(year, pageNo) =>
			pageNo < (pages[year] ?? 0)
				? [orderIdFor(year, pageNo, 1), orderIdFor(year, pageNo, 2)]
				: [],
		bad,
	);
}

/** Amazon's order list, with the order numbers that each page shows now. */
function makeOrderListPage(
	idsOn: (year: number, pageNo: number) => string[],
	bad: BadPages = {},
): {
	page: Page;
	fetched: string[];
} {
	const fetched: string[] = [];
	let html = "";
	const card = (id: string, year: number, pageNo: number): string =>
		`<div class="order-card js-order-card"><ul>` +
		`<li class="order-header__header-list-item"><span class="a-color-secondary a-text-caps">Order placed</span><span>${bad.undated?.includes(id) ? "sometime" : `March ${String((pageNo % 28) + 1)}, ${String(year)}`}</span></li>` +
		`<li class="order-header__header-list-item"><span class="a-color-secondary a-text-caps">Total</span><span>$10.00</span></li>` +
		(bad.withoutId?.includes(id)
			? ""
			: `<li><div class="yohtmlc-order-id"><span class="a-text-caps">Order #</span><span>${id}</span></div></li>`) +
		`</ul></div>`;
	const page = Object.assign({} as Page, {
		content: (): Promise<string> =>
			fetched.at(-1) === bad.failedRead
				? Promise.reject(new Error("page_content_timeout after 10000ms"))
				: Promise.resolve(html),
		evaluate: (): Promise<ListPageDiagnostics> =>
			Promise.resolve(
				makeEmptyPageDiagnostics({
					no_orders_text: String(
						bad.end === undefined &&
							!fetched.at(-1)?.endsWith("@0") &&
							fetched.at(-1) !== bad.headerOnly,
					),
				}),
			),
		goto: (url: string): Promise<null> => {
			const params = new URL(url).searchParams;
			const year = Number(params.get("timeFilter")?.replace("year-", ""));
			const startIndex = Number(params.get("startIndex"));
			fetched.push(`${String(year)}@${String(startIndex)}`);
			const pageNo = startIndex / 10;
			const ids = fetched.at(-1) === bad.headerOnly ? [] : idsOn(year, pageNo);
			html = `<html><body><div id="ordersContainer">${ids
				.map((id) => card(id, year, pageNo))
				.join("")}</div>${ids.length > 0 ? (bad.end ?? "") : ""}</body></html>`;
			return Promise.resolve(null);
		},
		locator: (): { first: () => { waitFor: () => Promise<null> } } => ({
			first: () => ({ waitFor: (): Promise<null> => Promise.resolve(null) }),
		}),
	});
	return { page, fetched };
}

function orderIdFor(year: number, pageNo: number, i: number): string {
	return `${String(year - 1900)}-${String(pageNo).padStart(7, "0")}-${String(i).padStart(7, "0")}`;
}

/** One run of the year walk as collect() does it, from the prior STATE. */
async function runOrdersWalk(
	page: Page,
	prior: OrdersStateShape,
	maxListPages: number,
	overrides: Partial<EmitDeps> = {},
): Promise<{
	messages: EmittedMessage[];
	orderIds: string[];
	skips: Extract<EmittedMessage, { type: "SKIP_RESULT" }>[];
	state: OrdersStateShape | undefined;
}> {
	const { deps, emitted, protocolMessages } = makeRecordingDeps({
		collectionMode: "incremental",
		emittedAt: "2026-06-01T12:00:00.000Z",
		skipDetail: true,
		wantsItems: false,
		...overrides,
	});
	const currentYear = calendarYearOf(deps.emittedAt);
	const years = planIncrementalYears(
		[0, 1, 2, 3].map((ago) => currentYear - ago),
		prior.years ?? {},
		currentYear,
	).planned;
	await walkOrderYears(
		page,
		deps,
		{ ...makeRunFlags(), listPagesRead: 0, maxListPages },
		years,
		{
			years: prior.years ?? {},
			...(prior.resume ? { resume: prior.resume } : {}),
		},
		(walked) => ({ ...walked }),
	);
	const states = protocolMessages.filter((m) => m.type === "STATE");
	const last = states.at(-1) as { cursor?: OrdersStateShape } | undefined;
	return {
		messages: protocolMessages,
		orderIds: emitted
			.filter((r) => r.stream === "orders")
			.map((r) => String(r.data.id)),
		skips: protocolMessages.filter((m) => m.type === "SKIP_RESULT"),
		state: last?.cursor,
	};
}

for (const [startDate, sent] of [
	["2026-03-01", 4],
	["2026-05-01", 0],
] as const) {
	test(`a long history is read to its end when the start date ${startDate} leaves ${sent} orders to send`, async () => {
		// The older orders are read and not sent. A run that sends nothing new
		// must still save how far it read, and not fail.
		const pages = { 2026: 2, 2025: 6, 2024: 2, 2023: 1 };
		const { page, fetched } = makeOrderHistoryPage(pages);
		const everyPage = Object.entries(pages).flatMap(([year, n]) =>
			Array.from({ length: n }, (_, pageNo) => `${year}@${pageNo * 10}`),
		);
		const stored = new Set<string>();
		let sentBefore = new Map<string, string>();
		let state: OrdersStateShape = {};
		for (let run = 0; run < 12; run += 1) {
			const ordersFingerprintCursor = openFingerprintCursor(undefined, {
				excludeFromFingerprint: ["fetched_at"],
				priorFingerprints: sentBefore,
			});
			const result = await runOrdersWalk(page, state, 4, {
				isRecordSelected: (_stream, record) =>
					String(record.order_date) >= startDate,
				ordersFingerprintCursor,
			});
			for (const id of result.orderIds) stored.add(id);
			sentBefore = new Map(Object.entries(ordersFingerprintCursor.toState()));
			assert.ok(
				run === 0 || result.orderIds.length === 0,
				"after the first run there is nothing new",
			);
			// DataConnect saves the position only when every skip of the stream
			// carries a continuation.
			if (result.skips.every((skip) => skip.continuation !== undefined)) {
				state = result.state ?? state;
			}
		}
		assert.equal(stored.size, sent);
		assert.deepEqual(
			everyPage.filter((listed) => !fetched.includes(listed)),
			[],
		);
		assert.deepEqual(state.resume ?? {}, {});
		for (const year of Object.keys(pages)) {
			assert.ok(state.years?.[year]?.last_scraped, year);
		}
	});
}

for (const frozen of [false, true]) {
	test(`last year's orders are read again at every sync in January${frozen ? ", also when an earlier version froze the year" : ""}`, async () => {
		const { page, fetched } = makeOrderHistoryPage({ 2027: 1, 2026: 2 });
		const read = {
			frozen: false,
			last_scraped: "2026-12-20T12:00:00.000Z",
			order_count: 0,
		};
		let state: OrdersStateShape = {
			years: {
				"2026": { ...read, frozen, order_count: 4 },
				"2025": { ...read, frozen: true },
				"2024": { ...read, frozen: true },
			},
		};
		for (const day of ["2027-01-02", "2027-01-09", "2027-01-16"]) {
			fetched.length = 0;
			const { orderIds, state: saved } = await runOrdersWalk(page, state, 20, {
				emittedAt: `${day}T12:00:00.000Z`,
			});
			assert.ok(orderIds.includes(orderIdFor(2026, 1, 2)), day);
			assert.ok(
				!fetched.some((listed) => /^202[45]@/.test(listed)),
				"the years before last year stay closed",
			);
			state = saved ?? state;
			assert.equal(state.years?.["2026"]?.frozen, false, day);
		}
	});
}

test("a year an earlier version froze before its returns were in is read once more", async () => {
	const { page, fetched } = makeOrderHistoryPage({
		2026: 1,
		2025: 1,
		2024: 1,
		2023: 1,
	});
	const read = {
		frozen: false,
		last_scraped: "2026-06-01T12:00:00.000Z",
		order_count: 2,
	};
	const first = await runOrdersWalk(
		page,
		{
			years: {
				"2026": read,
				"2025": read,
				"2024": {
					...read,
					frozen: true,
					last_scraped: "2025-01-10T12:00:00.000Z",
				},
				"2023": { ...read, frozen: true },
			},
		},
		20,
	);
	assert.ok(first.orderIds.includes(orderIdFor(2024, 0, 1)));
	assert.ok(!fetched.includes("2023@0"));
	fetched.length = 0;
	await runOrdersWalk(page, first.state ?? {}, 20);
	assert.ok(fetched.includes("2025@0"));
	assert.ok(!fetched.includes("2024@0"));
});

test("a walk cut short by the page budget resumes next run and reaches every older year", async () => {
	// 2026 and 2025 together need more list pages than one run may open. Every
	// run re-reads the current and previous year, so without saved progress
	// each run stops at the same place and 2024 and 2023 are never read.
	const pages: Record<number, number> = { 2026: 2, 2025: 6, 2024: 2, 2023: 1 };
	const { page, fetched } = makeOrderHistoryPage(pages);
	const everyOrder = new Set<string>();
	for (const [year, n] of Object.entries(pages)) {
		for (let p = 0; p < n; p += 1) {
			everyOrder.add(orderIdFor(Number(year), p, 1));
			everyOrder.add(orderIdFor(Number(year), p, 2));
		}
	}
	const seen = new Set<string>();
	let state: OrdersStateShape = {};
	const statesByRun: OrdersStateShape[] = [];
	for (let run = 0; run < 12; run += 1) {
		const result = await runOrdersWalk(page, state, 4);
		const resumeOf = (from: OrdersStateShape) => JSON.stringify(from.resume);
		for (const skip of result.skips) {
			// More to come only when the next run starts at another place.
			assert.equal(
				skip.continuation !== undefined,
				resumeOf(result.state ?? {}) !== resumeOf(state),
				`run ${String(run)}`,
			);
			assert.equal(
				skip.reason,
				skip.continuation ? "order_history_deferred" : "amazon_stopped_early",
			);
		}
		assert.equal(
			new Set(result.orderIds).size,
			result.orderIds.length,
			"no order twice in one run",
		);
		for (const id of result.orderIds) seen.add(id);
		state = result.state ?? state;
		statesByRun.push(state);
		// A year cut short is never recorded as read to the end.
		for (const [year, ys] of Object.entries(state.years ?? {})) {
			if (ys?.last_scraped) {
				assert.equal(ys.order_count, 2 * (pages[Number(year)] ?? 0), year);
			}
		}
	}
	assert.equal(
		[...everyOrder].filter((id) => !seen.has(id)).length,
		0,
		`every order is read within 12 runs; list pages opened: ${fetched.join(" ")}`,
	);
	// The first run stopped inside 2025: 2025 is not marked read to the end.
	assert.equal(statesByRun[0]?.years?.["2025"], undefined);
	// Every year ends up read to the end, with nothing left to resume.
	for (const year of ["2026", "2025", "2024", "2023"]) {
		assert.ok(state.years?.[year]?.last_scraped, year);
	}
	assert.deepEqual(state.resume ?? {}, {});
	// Same history, same runs: the same pages in the same order.
	const again = makeOrderHistoryPage(pages);
	let replayState: OrdersStateShape = {};
	for (let run = 0; run < statesByRun.length; run += 1) {
		replayState =
			(await runOrdersWalk(again.page, replayState, 4)).state ?? replayState;
		assert.deepEqual(replayState, statesByRun[run], `run ${String(run)}`);
	}
	assert.deepEqual(again.fetched, fetched);
});

test("a place saved by an earlier version, without order numbers, is continued", async () => {
	const inYear = (year: number, n: number): string[] =>
		Array.from({ length: n }, (_, i) =>
			orderIdFor(year, Math.floor(i / 10), i % 10),
		);
	const lists: Record<number, string[]> = {
		2026: inYear(2026, 3),
		2025: inYear(2025, 45),
		2024: inYear(2024, 3),
		2023: inYear(2023, 3),
	};
	const { page } = makeOrderListPage((year, pageNo) =>
		(lists[year] ?? []).slice(pageNo * 10, pageNo * 10 + 10),
	);
	// As version 0.2.45 saved it.
	const saved: OrdersStateShape = JSON.parse(
		'{"years":{},"resume":{"2025":{"orders_seen":4,"start_index":20,"undated_rows":0}}}',
	);
	// The first sync stops part way again: 2026 takes two pages, 2025 one.
	const first = await runOrdersWalk(page, saved, 3);
	assert.deepEqual(
		first.orderIds.filter((id) => lists[2025]?.includes(id)),
		lists[2025]?.slice(20, 30),
	);
	assert.deepEqual(first.state?.resume?.["2025"], {
		last_order_ids: lists[2025]?.slice(20, 30),
		orders_seen: 14,
		start_index: 30,
		undated_rows: 0,
		// This walk asks for orders only, and the saved place says so.
		without: ["order_items"],
	});
	const second = await runOrdersWalk(page, first.state ?? {}, 20);
	assert.deepEqual(
		second.orderIds.filter((id) => lists[2025]?.includes(id)),
		lists[2025]?.slice(30),
	);
	assert.ok(second.state?.years?.["2025"]?.last_scraped);
	assert.deepEqual(second.state?.resume ?? {}, {});
});

// The list pages go by position. What a person archives (or takes back out of
// the archive) between two syncs moves every order after it.
test("orders that move between two syncs of a long year are all read", {
	concurrency: true,
}, async (t) => {
	const inYear = (year: number, n: number): string[] =>
		Array.from({ length: n }, (_, i) =>
			orderIdFor(year, Math.floor(i / 10), i % 10),
		);
	const later = orderIdFor(2023, 900, 1);
	const cases: {
		name: string;
		change: (year: string[]) => void;
		/** An order whose card shows no order number. */
		withoutId?: string;
	}[] = [
		{ name: "nothing moved", change: () => undefined },
		{ name: "one order archived", change: (year) => year.splice(2, 1) },
		{
			name: "the last order that was read archived",
			change: (year) => year.splice(29, 1),
		},
		{
			name: "more than a page of orders archived",
			change: (year) => year.splice(5, 13),
		},
		{
			name: "one order back from the archive",
			change: (year) => year.splice(5, 0, later),
		},
		{
			name: "an order without a number moves to a page that was read",
			change: (year) => year.splice(2, 1),
			withoutId: orderIdFor(2023, 3, 0),
		},
	];
	await Promise.all(
		cases.map(({ name, change, withoutId }) =>
			t.test(name, async () => {
				const lists: Record<number, string[]> = {
					2026: inYear(2026, 3),
					2025: inYear(2025, 3),
					2024: inYear(2024, 3),
					2023: inYear(2023, 65),
				};
				const { page } = makeOrderListPage(
					(year, pageNo) =>
						(lists[year] ?? []).slice(pageNo * 10, pageNo * 10 + 10),
					withoutId ? { withoutId: [withoutId] } : {},
				);
				const stored = new Set<string>();
				let state: OrdersStateShape = {};
				let changed = false;
				for (let run = 0; run < 8; run += 1) {
					const result = await runOrdersWalk(page, state, 9);
					for (const id of result.orderIds) stored.add(id);
					// DataConnect saves the position only when every skip of the
					// stream carries a continuation.
					if (result.skips.every((skip) => skip.continuation !== undefined)) {
						state = result.state ?? state;
					}
					if (!changed && state.resume?.["2023"]) {
						// Three full pages of 2023 were read.
						assert.equal(state.resume["2023"].start_index, 30);
						change(lists[2023] ?? []);
						changed = true;
					}
				}
				assert.ok(changed);
				assert.deepEqual(
					Object.values(lists)
						.flat()
						.filter((id) => !stored.has(id)),
					withoutId ? [withoutId] : [],
				);
				if (withoutId) {
					// The person is told, and the year is read again in a month.
					assert.equal(state.years?.["2023"]?.undated_given_up, 1);
				} else {
					assert.deepEqual(state.resume ?? {}, {});
					assert.ok(state.years?.["2023"]?.last_scraped);
				}
			}),
		),
	);
});

test("new orders do not make the first read of a long current year start over", async () => {
	const orderId = (year: number, i: number): string =>
		orderIdFor(year, Math.floor(i / 10), i % 10);
	const lists: Record<number, string[]> = {
		2026: Array.from({ length: 155 }, (_, i) => orderId(2026, i)),
		2025: [orderId(2025, 0)],
		2024: [orderId(2024, 0)],
		2023: [orderId(2023, 0)],
	};
	const { page } = makeOrderListPage((year, pageNo) =>
		(lists[year] ?? []).slice(pageNo * 10, pageNo * 10 + 10),
	);
	const stored = new Set<string>();
	let state: OrdersStateShape = {};
	for (let run = 0; run < 5; run += 1) {
		const result = await runOrdersWalk(page, state, 7);
		for (const id of result.orderIds) stored.add(id);
		if (result.skips.every((skip) => skip.continuation !== undefined)) {
			state = result.state ?? state;
		}
		if (run < 4) lists[2026]?.unshift(orderId(2026, 900 + run));
	}
	assert.deepEqual(
		Object.values(lists)
			.flat()
			.filter((id) => !stored.has(id)),
		[],
	);
});

// Side by side, because each walk waits between list pages.
test("one order that cannot be read does not stop the older years", {
	concurrency: true,
}, async (t) => {
	const cases = [
		{
			name: "in a year shorter than one run",
			pages: { 2026: 2, 2025: 6, 2024: 2, 2023: 1 },
			bad: "undated",
			unread: orderIdFor(2026, 0, 1),
			year: "2026",
		},
		{
			// Three pages and the empty page after them are the whole budget.
			name: "in a year that takes a whole run",
			pages: { 2026: 3, 2025: 3, 2024: 2, 2023: 1 },
			bad: "undated",
			unread: orderIdFor(2026, 2, 2),
			year: "2026",
		},
		{
			name: "in an older year longer than one run",
			pages: { 2026: 1, 2025: 1, 2024: 6, 2023: 2 },
			bad: "undated",
			unread: orderIdFor(2024, 1, 1),
			year: "2024",
		},
		{
			name: "without an order number, in an older year longer than one run",
			pages: { 2026: 1, 2025: 1, 2024: 6, 2023: 2 },
			bad: "withoutId",
			unread: orderIdFor(2024, 1, 1),
			year: "2024",
		},
	];
	await Promise.all(
		cases.map(({ name, pages, bad, unread, year }) =>
			t.test(name, async () => {
				const { page, fetched } = makeOrderHistoryPage(pages, {
					[bad]: [unread],
				});
				const expected = Object.entries(pages).flatMap(([y, n]) =>
					Array.from({ length: n }, (_, p) => [
						orderIdFor(Number(y), p, 1),
						orderIdFor(Number(y), p, 2),
					]).flat(),
				);
				const stored = new Set<string>();
				let state: OrdersStateShape = {};
				const run = async (from: Page, maxListPages: number) => {
					const result = await runOrdersWalk(from, state, maxListPages);
					for (const id of result.orderIds) stored.add(id);
					// DataConnect saves the position only when every skip of the
					// stream carries a continuation.
					if (result.skips.every((skip) => skip.continuation !== undefined)) {
						state = result.state ?? state;
					}
				};
				for (let i = 0; i < 12 && stored.size < expected.length - 1; i += 1) {
					await run(page, 4);
				}
				assert.deepEqual(
					expected.filter((id) => !stored.has(id)),
					[unread],
					`list pages opened: ${fetched.join(" ")}`,
				);
				// The year is not complete, so a later parser can read the order.
				const { undated_syncs: tries, ...saved } = state.years?.[year] ?? {};
				assert.equal(tries, year === "2024" ? 1 : undefined);
				assert.deepEqual(saved, {
					order_count:
						2 * (Object.entries(pages).find(([y]) => y === year)?.[1] ?? 0),
					frozen: false,
					last_scraped: "",
					tried_at: "2026-06-01T12:00:00.000Z",
					undated_rows: 1,
					// The walk asks for orders only.
					without: ["order_items"],
				});
				await run(makeOrderHistoryPage(pages).page, 20);
				assert.ok(stored.has(unread));
				assert.ok(state.years?.[year]?.last_scraped);
				assert.equal(state.years?.[year]?.undated_rows, undefined);
			}),
		),
	);
});

/** Runs the walk like DataConnect: a run's position is saved only when every
 *  skip of the stream carries a continuation. */
function makeOrdersSync(): {
	run: (
		page: Page,
		maxListPages: number,
		emittedAt?: string,
	) => ReturnType<typeof runOrdersWalk>;
	stored: Set<string>;
	state: () => OrdersStateShape;
} {
	const stored = new Set<string>();
	let state: OrdersStateShape = {};
	return {
		run: async (page, maxListPages, emittedAt) => {
			const result = await runOrdersWalk(
				page,
				state,
				maxListPages,
				emittedAt ? { emittedAt } : {},
			);
			for (const id of result.orderIds) stored.add(id);
			if (result.skips.every((skip) => skip.continuation !== undefined)) {
				state = result.state ?? state;
			}
			return result;
		},
		stored,
		state: () => state,
	};
}

// Side by side, because each walk waits between list pages.
test("walks over orders and pages that cannot be read", {
	concurrency: true,
}, async (t) => {
	const cases: Promise<void>[] = [];
	cases.push(
		t.test(
			"an order page that cannot be read does not end its year",
			async () => {
				const pages = { 2026: 1, 2025: 1, 2024: 1, 2023: 3 };
				const sync = makeOrdersSync();
				const { skips } = await sync.run(
					makeOrderHistoryPage(pages, { failedRead: "2023@10" }).page,
					20,
				);
				assert.deepEqual(
					skips.map((skip) => skip.reason),
					["list_page_read_failed", "amazon_stopped_early"],
				);
				// The next sync, with the page readable again, gets the rest of the year.
				await sync.run(makeOrderHistoryPage(pages).page, 20);
				assert.ok(sync.stored.has(orderIdFor(2023, 2, 2)));
				assert.equal(sync.state().years?.["2023"]?.order_count, 6);
			},
		),
	);

	cases.push(
		t.test(
			"an order page that never shows its orders does not end its year",
			async () => {
				const pages = { 2026: 1, 2025: 1, 2024: 1, 2023: 3 };
				const sync = makeOrdersSync();
				const { skips, state } = await sync.run(
					makeOrderHistoryPage(pages, { headerOnly: "2023@10" }).page,
					20,
				);
				assert.deepEqual(
					skips.map((skip) => skip.reason),
					["amazon_stopped_early"],
				);
				assert.equal(state?.years?.["2023"], undefined, "not marked read");
				await sync.run(makeOrderHistoryPage(pages).page, 20);
				assert.ok(sync.stored.has(orderIdFor(2023, 2, 2)));
				assert.equal(sync.state().years?.["2023"]?.order_count, 6);
			},
		),
	);

	for (const [sign, end, reasons] of [
		[
			"Amazon's own count is reached",
			'<span class="num-orders">2 orders</span>',
			[],
		],
		[
			'"Next" is switched off',
			'<ul class="a-pagination"><li class="a-disabled a-last">Next</li></ul>',
			[],
		],
		[
			"Amazon counts more orders",
			'<span class="num-orders">3 orders</span><ul class="a-pagination"><li class="a-last"><a href="#">Next</a></li></ul>',
			["amazon_stopped_early"],
		],
	] as const) {
		cases.push(
			t.test(`an empty page after the orders of a year: ${sign}`, async () => {
				const { skips } = await makeOrdersSync().run(
					makeOrderHistoryPage({ 2026: 1, 2025: 1, 2024: 1, 2023: 1 }, { end })
						.page,
					20,
				);
				assert.deepEqual(
					skips.map((skip) => skip.reason),
					reasons,
				);
			}),
		);
	}

	cases.push(
		t.test(
			"a later page whose orders cannot be read is not the end of its year",
			async () => {
				const pages = { 2026: 1, 2025: 1, 2024: 1, 2023: 3 };
				const sync = makeOrdersSync();
				await sync.run(
					makeOrderHistoryPage(pages, {
						withoutId: [orderIdFor(2023, 1, 1), orderIdFor(2023, 1, 2)],
					}).page,
					20,
				);
				assert.ok(sync.stored.has(orderIdFor(2023, 2, 2)), "the page after it");
				assert.equal(sync.state().years?.["2023"]?.last_scraped, "");
				assert.equal(sync.state().years?.["2023"]?.undated_rows, 2);
				await sync.run(makeOrderHistoryPage(pages).page, 20);
				assert.equal(sync.stored.size, 12);
				assert.ok(sync.state().years?.["2023"]?.last_scraped);
			},
		),
	);

	cases.push(
		t.test(
			"a first page full of orders and none readable stops as a changed page",
			async () => {
				const card = `<div class="order-card js-order-card" data-csa-c-slot-id="amzn1.yourorders.order-card.x"></div>`;
				const page = makeListPageStub(
					`<html><body><div id="ordersContainer">${card.repeat(10)}</div></body></html>`,
				);
				await assert.rejects(
					runOrdersWalk(page, {}, 20),
					/amazon_empty_list_page_selector_drift/,
				);
			},
		),
	);

	for (const bad of ["undated", "withoutId"] as const) {
		cases.push(
			t.test(
				`every old year with an order that cannot be read (${bad}) is tried again in the end`,
				async () => {
					// 2026 and 2025 alone use half of each run's 4 pages, and 2024 and
					// 2023 each take more than the other half.
					const pages = { 2026: 3, 2025: 3, 2024: 3, 2023: 3 };
					const both = [orderIdFor(2024, 0, 1), orderIdFor(2023, 2, 1)];
					const sync = makeOrdersSync();
					const broken = makeOrderHistoryPage(pages, { [bad]: both });
					for (let i = 0; i < 12 && sync.stored.size < 22; i += 1) {
						await sync.run(broken.page, 4);
					}
					assert.equal(sync.stored.size, 22, "every readable order is stored");
					// The order in 2023 can be read from now on; the one in 2024 never.
					const { page, fetched } = makeOrderHistoryPage(pages, {
						[bad]: [both[0] ?? ""],
					});
					for (let i = 0; i < 8; i += 1) {
						const { skips } = await sync.run(page, 4);
						assert.deepEqual(skips, [], "a retry leaves nothing to report");
					}
					assert.ok(
						sync.stored.has(both[1] ?? ""),
						`list pages opened: ${fetched.join(" ")}`,
					);
					assert.ok(sync.state().years?.["2023"]?.last_scraped);
					const old = sync.state().years?.["2024"];
					assert.equal(old?.undated_given_up ?? old?.undated_rows, 1);
				},
			),
		);
	}

	cases.push(
		t.test(
			"an order that cannot be read, in a year that was complete, is still tried when the year is old",
			async () => {
				const pages = { 2026: 1, 2025: 1, 2024: 1, 2023: 1 };
				const sync = makeOrdersSync();
				await sync.run(makeOrderHistoryPage(pages).page, 20);
				assert.ok(sync.state().years?.["2026"]?.last_scraped);
				const late = orderIdFor(2026, 0, 1);
				await sync.run(
					makeOrderHistoryPage(pages, { undated: [late] }).page,
					20,
				);
				sync.stored.delete(late);
				// Two years later 2026 is an old year.
				await sync.run(
					makeOrderHistoryPage({ ...pages, 2028: 1, 2027: 1 }).page,
					20,
					"2028-06-01T12:00:00.000Z",
				);
				assert.ok(sync.stored.has(late));
			},
		),
	);

	// More pages than runYear opens for one year in one run (PAGE_LIMIT). The
	// page budget of a run is smaller, and it saves the place inside the year.
	for (const long of [2026, 2024]) {
		cases.push(
			t.test(
				`a year of 55 order pages (${long}) is read to its end over several syncs`,
				async () => {
					const pages = { 2026: 1, 2025: 1, 2024: 1, 2023: 1, [long]: 55 };
					const { page } = makeOrderHistoryPage(pages);
					const sync = makeOrdersSync();
					for (let i = 0; i < 4; i += 1) {
						const { skips } = await sync.run(page, AMAZON_WALK_PAGE_BUDGET);
						assert.ok(
							skips.every((skip) => skip.continuation),
							`sync ${i}`,
						);
					}
					assert.equal(sync.stored.size, 2 * (55 + 3));
					assert.equal(sync.state().years?.[String(long)]?.order_count, 110);
					assert.deepEqual(sync.state().resume ?? {}, {});
				},
			),
		);
	}

	cases.push(
		t.test(
			"a re-read of recent years cut by the page budget saves its state",
			async () => {
				const pages = { 2026: 6, 2025: 1, 2024: 1, 2023: 1 };
				const sync = makeOrdersSync();
				await sync.run(makeOrderHistoryPage(pages).page, 20);
				const { skips, messages } = await sync.run(
					makeOrderHistoryPage(pages).page,
					4,
				);
				assert.deepEqual(
					skips,
					[],
					"every order is stored: nothing is missing",
				);
				assert.ok(messages.some((message) => message.type === "STATE"));
			},
		),
	);

	await Promise.all(cases);
});

test("year state uses the run's clock: the run's own year is never frozen", async () => {
	const newYearsState: YearsCursor = {};
	await applyYearCompletionState({
		emittedAt: "2025-12-31T12:00:00.000Z",
		newYearsState,
		prior: {
			frozen: false,
			last_scraped: "2025-06-01T00:00:00.000Z",
			order_count: 40,
		},
		progress: (() =>
			Promise.resolve()) as unknown as BrowserCollectContext["progress"],
		truncated: false,
		unparseableDateCount: 0,
		year: 2025,
		yearOrderCount: 40,
	});
	assert.deepEqual(newYearsState["2025"], {
		order_count: 40,
		frozen: false,
		last_scraped: "2025-12-31T12:00:00.000Z",
	});
	assert.equal(calendarYearOf("2026-07-01T12:00:00.000Z"), 2026);
	// No fresh clock read may reach STATE or year planning.
	const code = readFileSync(AMAZON_INDEX_PATH, "utf8")
		.split("\n")
		.filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line))
		.join("\n");
	assert.doesNotMatch(code, /nowIso\(\)|new Date\(\)/);
});

test("stop diagnostics keep the URL path only, ids masked", () => {
	assert.equal(
		safeUrlPath(
			"https://www.amazon.ca/ap/signin?openid.return_to=x&email=a%40b.c",
		),
		"/ap/signin",
	);
	assert.equal(
		safeUrlPath(
			"https://www.amazon.ca/gp/your-account/order-details/702-1234567-1234567",
		),
		"/gp/your-account/order-details/:id",
	);
	assert.equal(safeUrlPath("not a url"), "");
});

test("Amazon's own challenge pages still read as a challenge", () => {
	const textRe = new RegExp(AMAZON_CHALLENGE_TEXT_PATTERN, "i");
	const pages = [
		'<form action="/errors/validateCaptcha"><h4>Enter the characters you see below</h4><p>Sorry, we just need to make sure you\'re not a robot.</p><input id="captchacharacters" name="field-keywords"></form>',
		'<form class="cvf-widget-form cvf-widget-form-captcha"><input name="cvf_captcha_input"></form>',
		"<div><awswaf-captcha></awswaf-captcha></div>",
	];
	for (const html of pages) {
		const { document } = parseHTML(`<html><body>${html}</body></html>`);
		assert.notEqual(
			document.querySelector(AMAZON_CHALLENGE_SELECTOR),
			null,
			html,
		);
	}
	assert.match("Enter the characters you see below", textRe);
	assert.match("We have detected unusual traffic from your network", textRe);
	assert.match("Sorry, we just need to make sure you're not a robot.", textRe);
});

test("Amazon empty-page diagnostics retain structural facts but redact page text, title, and URL", () => {
	const redacted = redactAmazonListPageDiagnostics(
		makeEmptyPageDiagnostics({
			body_preview: "RECIPIENT NAME 123 Main Street",
			title: "Orders for Recipient Name",
			url: "https://www.amazon.com/your-orders?account=private",
		}),
	);

	assert.deepEqual(redacted, {
		...makeEmptyPageDiagnostics(),
		body_preview: "",
		title: "",
		url: "",
	});
	assert.doesNotMatch(
		JSON.stringify(redacted),
		/RECIPIENT|123 Main Street|amazon\.com|private/,
	);
});

test("scrapeListPage: a failed list navigation cannot reuse the prior page as a successful page", async () => {
	const staleListHtml = readFileSync(
		new URL("./__fixtures__/orders-list-minimal.html", import.meta.url),
		"utf8",
	);
	const messages: EmittedMessage[] = [];
	const page = Object.assign({} as Page, {
		content: (): Promise<string> => Promise.resolve(staleListHtml),
		goto: (): Promise<null> =>
			Promise.reject(new Error("net::ERR_CONNECTION_RESET")),
		locator: (): { first: () => { waitFor: () => Promise<null> } } => ({
			first: () => ({ waitFor: (): Promise<null> => Promise.resolve(null) }),
		}),
	});

	await assert.rejects(
		scrapeListPage(page, null, 2026, 10, (message) => {
			messages.push(message);
			return Promise.resolve();
		}),
		/amazon_list_page_navigation_failed/,
	);

	const skip = messages.find((message) => message.type === "SKIP_RESULT");
	assert.ok(skip, "navigation failure must produce a durable diagnostic");
	assert.equal(skip?.reason, "list_page_navigation_failed");
	assert.doesNotMatch(JSON.stringify(messages), /orders-list-minimal|B0/);
});

test("scrapeListPage: list readiness timeout is bounded and explained before parsing", async () => {
	const staleListHtml = readFileSync(
		new URL("./__fixtures__/orders-list-minimal.html", import.meta.url),
		"utf8",
	);
	const messages: EmittedMessage[] = [];
	const page = Object.assign({} as Page, {
		content: (): Promise<string> => Promise.resolve(staleListHtml),
		goto: (): Promise<null> => Promise.resolve(null),
		locator: (): { first: () => { waitFor: () => Promise<never> } } => ({
			first: () => ({
				waitFor: (): Promise<never> =>
					Promise.reject(new Error("locator timed out")),
			}),
		}),
	});

	await assert.rejects(
		scrapeListPage(page, null, 2026, 0, (message) => {
			messages.push(message);
			return Promise.resolve();
		}),
		/amazon_list_page_readiness_timeout/,
	);

	const skip = messages.find((message) => message.type === "SKIP_RESULT");
	assert.ok(skip, "readiness timeout must produce a durable diagnostic");
	assert.equal(skip?.reason, "list_page_readiness_timeout");
	assert.deepEqual(skip?.diagnostics, {
		start_index: 0,
		timeout_ms: LIST_PAGE_WAIT_MS,
		year: 2026,
	});
	assert.equal(LIST_PAGE_WAIT_MS, 25_000);
	for (const selector of [
		"#yourOrdersHeader",
		'[data-component="orderCardList"]',
		"#orderTypeMenuContainer",
	]) {
		assert.ok(
			LIST_PAGE_READY_SELECTOR.includes(selector),
			`LIST_PAGE_READY_SELECTOR must include ${selector} to stay aligned with AMAZON_SESSION_READY_SELECTOR`,
		);
	}
});

test("scrapeListPage accepts the signed-in current empty-orders shell without cards", async () => {
	const html =
		'<div class="your-orders-content-container"><input id="searchOrdersInput"><p>No orders found</p></div>';
	let readinessSelector = "";
	const page = Object.assign({} as Page, {
		content: (): Promise<string> => Promise.resolve(html),
		goto: (): Promise<null> => Promise.resolve(null),
		locator: (selector: string) => ({
			first: () => ({
				waitFor: (options: { timeout: number }) => {
					readinessSelector = selector;
					assert.equal(options.timeout, LIST_PAGE_WAIT_MS);
					assert.match(selector, /your-orders-content-container/);
					assert.match(selector, /searchOrdersInput/);
					return Promise.resolve();
				},
			}),
		}),
		evaluate: (): Promise<ListPageDiagnostics> =>
			Promise.resolve(makeEmptyPageDiagnostics({ no_orders_text: "true" })),
	});
	const { orders } = await scrapeListPage(page, null, 2024, 0, () =>
		Promise.resolve(),
	);
	assert.deepEqual(orders, []);
	assert.notEqual(readinessSelector, "");
});

test("scrapeListPage: a card with no parseable order id is counted beside a card that survives", async () => {
	// One card has a normal `.yohtmlc-order-id`; the other (modeling a
	// never-shipped/cancelled order rendering under a variant Amazon uses for
	// that order type) has none. The caller gets the count, and no plain
	// SKIP_RESULT: that would hold back the saved position of a long history.
	const html = readFileSync(
		new URL(
			"./__fixtures__/orders-list-one-card-missing-order-id.html",
			import.meta.url,
		),
		"utf8",
	);
	const messages: EmittedMessage[] = [];
	const page = Object.assign({} as Page, {
		content: (): Promise<string> => Promise.resolve(html),
		goto: (): Promise<null> => Promise.resolve(null),
		locator: (): { first: () => { waitFor: () => Promise<null> } } => ({
			first: () => ({ waitFor: (): Promise<null> => Promise.resolve(null) }),
		}),
	});

	const { orders, unreadableCards } = await scrapeListPage(
		page,
		null,
		2024,
		0,
		(message) => {
			messages.push(message);
			return Promise.resolve();
		},
	);

	assert.equal(
		orders.length,
		1,
		"only the card with a parseable order id survives",
	);
	assert.equal(orders[0]?.orderId, "111-2222222-3333333");

	assert.equal(unreadableCards, 1);
	assert.deepEqual(messages, []);
});

test("scrapeListPage: a page-2 renderer diagnostic failure aborts without STATE or coverage", async () => {
	const messages: EmittedMessage[] = [];
	const page = Object.assign({} as Page, {
		content: (): Promise<string> =>
			Promise.resolve("<html><body></body></html>"),
		evaluate: (): Promise<never> =>
			Promise.reject(new Error("private renderer URL and owner label")),
		goto: (): Promise<null> => Promise.resolve(null),
		locator: (): { first: () => { waitFor: () => Promise<null> } } => ({
			first: () => ({ waitFor: (): Promise<null> => Promise.resolve(null) }),
		}),
	});

	await assert.rejects(
		scrapeListPage(page, null, 2026, 10, (message) => {
			messages.push(message);
			return Promise.resolve();
		}),
		/amazon_empty_list_page_renderer_diagnostics_failed/,
	);

	const skip = messages.find((message) => message.type === "SKIP_RESULT");
	assert.ok(skip, "renderer failure must produce a structural diagnostic");
	assert.equal(skip?.reason, "renderer_diagnostics_failed");
	assert.deepEqual(skip?.diagnostics, { error_class: "Error" });
	assert.equal(
		messages.some(
			(message) =>
				message.type === "STATE" || message.type === "DETAIL_COVERAGE",
		),
		false,
		"renderer failure must not emit durable progress or coverage",
	);
	assert.doesNotMatch(
		JSON.stringify(messages),
		/private renderer|owner label|amazon\.com/,
	);
});

// ─── Proven-empty regression guard (prior-orders evidence) ────────────────
//
// A YEAR that has already yielded orders must never be able to complete a run
// as "proven empty". Amazon's own year-scoped empty copy is trustworthy for a
// year the owner did not shop; for a year we have already measured, the same
// page is a contradiction, not a result.
//
// The evidence is PER-YEAR, unlike H-E-B's account-wide checkpoint, because
// Amazon is year-partitioned: an account with thousands of orders legitimately
// renders "Looks like you didn't place an order in 2015." for an unshopped
// year, and that year must keep reporting empty forever.

const RESOLVED_EMPTY_YEAR_DIAG = (): ListPageDiagnostics =>
	makeEmptyPageDiagnostics({ no_orders_text: "true" });

/**
 * A Page stub serving Amazon's real captured empty-year list page. `content()`
 * feeds the DOM parser (which finds no order cards, the trigger for the
 * empty-page branch) and `evaluate()` returns diagnostics derived from the
 * SAME fixture text, so `no_orders_text` is decided by Amazon's own copy
 * rather than asserted by the test.
 */
function makeEmptyYearPageStub(): Page {
	const html = readFileSync(AMAZON_EMPTY_YEAR_FIXTURE, "utf8");
	const visibleText = html.replace(/<[^>]+>/g, " ");
	return Object.assign({} as Page, {
		content: (): Promise<string> => Promise.resolve(html),
		evaluate: (): Promise<ListPageDiagnostics> =>
			Promise.resolve(
				makeEmptyPageDiagnostics({
					no_orders_text: new RegExp(AMAZON_NO_ORDERS_TEXT_PATTERN, "i")
						.test(visibleText)
						.toString(),
				}),
			),
		goto: (): Promise<null> => Promise.resolve(null),
		locator: (): { first: () => { waitFor: () => Promise<null> } } => ({
			first: () => ({ waitFor: (): Promise<null> => Promise.resolve(null) }),
		}),
		screenshot: (): Promise<null> => Promise.resolve(null),
	});
}

test("classifyEmptyListPageDiagnostics: source-reported empty for a year with NO prior orders stays proven-empty", () => {
	// Preserves existing behavior. A year the owner did not shop is the case
	// where zero coverage is an honest measurement.
	assert.deepEqual(
		classifyEmptyListPageDiagnostics(RESOLVED_EMPTY_YEAR_DIAG(), 0, {
			hasPriorOrders: false,
		}),
		{
			action: "terminal",
			reason: "no_orders_text",
		},
	);
});

test("classifyEmptyListPageDiagnostics: the prior-orders argument defaults to absent, so callers cannot silently opt in", () => {
	assert.deepEqual(
		classifyEmptyListPageDiagnostics(RESOLVED_EMPTY_YEAR_DIAG(), 0),
		{
			action: "terminal",
			reason: "no_orders_text",
		},
	);
});

test("classifyEmptyListPageDiagnostics: source-reported empty for a year WITH prior orders aborts instead of proving zero", () => {
	// The defect this guard closes: without it, this exact input returned
	// {action:"terminal", reason:"no_orders_text"}, letting a year holding
	// hundreds of stored orders advance its cursor on a fabricated proven-zero.
	assert.deepEqual(
		classifyEmptyListPageDiagnostics(RESOLVED_EMPTY_YEAR_DIAG(), 0, {
			hasPriorOrders: true,
		}),
		{
			action: "abort",
			reason: "amazon_empty_history_after_prior_orders",
		},
	);
});

test("classifyEmptyListPageDiagnostics: a legitimately empty year on an account with orders in OTHER years stays terminal", () => {
	// THE year-partition requirement, driven through Amazon's real 2015
	// empty-year capture. `priorOrdersEvidenceForYear` scopes evidence to the
	// year being scraped, so 2015 carries `hasPriorOrders: false` even though
	// 2024 and 2026 hold orders. Account-wide evidence would abort this year on
	// every run forever and break the incremental year sweep.
	const yearsState = {
		"2024": {
			frozen: true,
			last_scraped: "2026-08-01T00:00:00.000Z",
			order_count: 312,
		},
		"2026": {
			frozen: false,
			last_scraped: "2026-08-01T00:00:00.000Z",
			order_count: 44,
		},
	};
	const html = readFileSync(AMAZON_EMPTY_YEAR_FIXTURE, "utf8");
	const visibleText = html.replace(/<[^>]+>/g, " ");
	const noOrdersRe = new RegExp(AMAZON_NO_ORDERS_TEXT_PATTERN, "i");
	assert.match(
		visibleText,
		noOrdersRe,
		"the fixture must still carry Amazon's year-scoped empty copy",
	);

	assert.deepEqual(priorOrdersEvidenceForYear(yearsState, 2015), {
		hasPriorOrders: false,
	});
	assert.deepEqual(
		classifyEmptyListPageDiagnostics(
			makeEmptyPageDiagnostics({
				any_card: 1,
				no_orders_text: "true",
				order_cards: 1,
			}),
			0,
			priorOrdersEvidenceForYear(yearsState, 2015),
		),
		{ action: "terminal", reason: "no_orders_text" },
		"an unshopped year must stay proven-empty on an account with orders elsewhere",
	);

	// Same account, same run, a year that DID yield orders: opposite verdict.
	assert.deepEqual(priorOrdersEvidenceForYear(yearsState, 2024), {
		hasPriorOrders: true,
	});
	assert.deepEqual(
		classifyEmptyListPageDiagnostics(
			RESOLVED_EMPTY_YEAR_DIAG(),
			0,
			priorOrdersEvidenceForYear(yearsState, 2024),
		),
		{ action: "abort", reason: "amazon_empty_history_after_prior_orders" },
	);
});

test("classifyEmptyListPageDiagnostics: an auth/challenge page keeps its own reason even when the year has prior orders", () => {
	// Ordering guard, upper half. The auth check stays ABOVE the new branch:
	// when a challenge is actually established, that is the more specific and
	// more actionable diagnosis, and it must not be relabelled.
	const authOverrides: Partial<ListPageDiagnostics>[] = [
		{ captcha: "true" },
		{ sign_in_form: true },
	];
	for (const override of authOverrides) {
		assert.deepEqual(
			classifyEmptyListPageDiagnostics(
				makeEmptyPageDiagnostics({ no_orders_text: "true", ...override }),
				0,
				{
					hasPriorOrders: true,
				},
			),
			{ action: "abort", reason: "source_auth_or_challenge" },
		);
	}
});

test("classifyEmptyListPageDiagnostics: selector drift keeps its own reason even when the year has prior orders", () => {
	// Ordering guard, middle. Real markup change stays diagnosable as drift.
	assert.deepEqual(
		classifyEmptyListPageDiagnostics(
			makeEmptyPageDiagnostics({ any_order_header: 2, no_orders_text: "true" }),
			0,
			{
				hasPriorOrders: true,
			},
		),
		{ action: "abort", reason: "selector_drift" },
	);
});

test("classifyEmptyListPageDiagnostics: prior orders do not relabel a page that never claimed to be empty", () => {
	// Ordering guard, lower half. The new branch is gated on `no_orders_text`,
	// so the existing terminal/abort verdicts for pages that make no empty claim
	// are untouched — the guard adds a failure mode, it does not swallow others.
	assert.deepEqual(
		classifyEmptyListPageDiagnostics(makeEmptyPageDiagnostics(), 10, {
			hasPriorOrders: true,
		}),
		{
			action: "abort",
			reason: "empty_later_page_without_end_signal",
		},
	);
	assert.deepEqual(
		classifyEmptyListPageDiagnostics(makeEmptyPageDiagnostics(), 0, {
			hasPriorOrders: true,
		}),
		{
			action: "abort",
			reason: "empty_first_page_without_terminal_signal",
		},
	);
});

test("classifyEmptyListPageDiagnostics: a later empty page in a year that just yielded orders is ordinary exhaustion", () => {
	// The guard is scoped to startIndex === 0 because only the FIRST page of a
	// year claims the year is empty. Amazon can serve its empty-state copy on a
	// trailing page; the rows before it were collected on THIS run, so this is
	// pagination exhaustion, not a contradiction. Without the startIndex scope,
	// every incremental run over a year with prior orders would abort on its
	// last page — the guard would break the connector for exactly the accounts
	// it exists to protect.
	assert.deepEqual(
		classifyEmptyListPageDiagnostics(RESOLVED_EMPTY_YEAR_DIAG(), 10, {
			hasPriorOrders: true,
		}),
		{
			action: "terminal",
			reason: "no_orders_text",
		},
	);
});

test("priorOrdersEvidenceForYear: a prior year order_count > 0 is what arms the guard", () => {
	// Pins the year-state-to-evidence link that collect() depends on. Without
	// this test, hardcoding `hasPriorOrders: false` in collect() would disarm
	// the guard for every connection while every other test still passed.
	const yearsState = {
		"2019": {
			frozen: true,
			last_scraped: "2026-08-01T00:00:00.000Z",
			order_count: 0,
		},
		"2024": {
			frozen: true,
			last_scraped: "2026-08-01T00:00:00.000Z",
			order_count: 312,
		},
	};
	assert.deepEqual(priorOrdersEvidenceForYear(yearsState, 2024), {
		hasPriorOrders: true,
	});
	// A year scraped and found genuinely empty commits `order_count: 0`. It must
	// stay free to report empty again — this is the year-partition case that
	// makes count, not cursor existence, the right evidence.
	assert.deepEqual(priorOrdersEvidenceForYear(yearsState, 2019), {
		hasPriorOrders: false,
	});
	// A never-scraped year has no cursor at all.
	assert.deepEqual(priorOrdersEvidenceForYear(yearsState, 2015), {
		hasPriorOrders: false,
	});
});

test("scrapeListPage: Amazon's empty-year page aborts when this year already yielded orders", async () => {
	// Integration half, through the same live empty-year capture the
	// proven-empty test uses. Same page, same markup, opposite verdict — the
	// only difference is that this year has a prior non-zero order count.
	const messages: EmittedMessage[] = [];
	const page = makeEmptyYearPageStub();

	await assert.rejects(
		scrapeListPage(
			page,
			null,
			2024,
			0,
			(message) => {
				messages.push(message);
				return Promise.resolve();
			},
			{ hasPriorOrders: true },
		),
		/amazon_empty_list_page_amazon_empty_history_after_prior_orders/,
		"a year with prior orders cannot be proven empty by a page render",
	);

	// The failure must be legible to the owner, and must not blame anything the
	// page does not establish.
	const skip = messages.find(
		(message) =>
			message.type === "SKIP_RESULT" &&
			message.reason === "amazon_empty_history_after_prior_orders",
	) as { diagnostics: Record<string, unknown>; message: string } | undefined;
	assert.ok(skip, "the abort must surface a SKIP_RESULT the owner can read");
	assert.match(skip.message, /orders were previously collected/);
	assert.match(skip.message, /retained and untouched/);
	assert.doesNotMatch(
		skip.message,
		/selector|drift/i,
		"selector drift is not established and must not be blamed",
	);
	assert.doesNotMatch(
		skip.message,
		/block|bot|captcha/i,
		"a bot block is not established and must not be blamed",
	);
	assert.equal(skip.diagnostics.has_prior_orders, true);
	assert.equal(skip.diagnostics.year, 2024);

	// Nothing may be recorded, no cursor advanced, no coverage claimed. The
	// connector protocol has no delete or tombstone message, so proving it
	// emitted no RECORD and no STATE proves the stored copy and the prior year
	// cursor are both untouched.
	assert.deepEqual(
		[...new Set(messages.map((message) => message.type))].sort(),
		["SKIP_RESULT"],
		"the abort's only durable output is the owner-facing SKIP_RESULT",
	);
});

test("scrapeListPage: the same empty-year page still succeeds as proven-empty for a year with no prior orders", async () => {
	// The preservation half of the pair above: identical page, no prior orders,
	// no throw, no diagnostic. A first-ever run on a genuinely empty year is
	// unaffected by the guard.
	const messages: EmittedMessage[] = [];
	const { orders } = await scrapeListPage(
		makeEmptyYearPageStub(),
		null,
		2015,
		0,
		(message) => {
			messages.push(message);
			return Promise.resolve();
		},
	);

	assert.deepEqual(
		orders,
		[],
		"an empty year yields no orders and does not throw",
	);
	assert.equal(
		messages.some((message) => message.type === "SKIP_RESULT"),
		false,
		"a proven-empty year emits no skip diagnostic",
	);
});

// ─── planIncrementalYears ─────────────────────────────────────────────────

test("planIncrementalYears: no prior state → all discovered years planned (initial backfill)", () => {
	const years = [2026, 2025, 2024, 2023, 2022, 2010, 2005];
	const { planned, skipped } = planIncrementalYears(years, {}, 2026);
	assert.deepEqual(planned, years);
	assert.equal(skipped.length, 0);
});

test("planIncrementalYears: with prior state, current and previous year always planned", () => {
	const yearsState = {
		"2025": {
			frozen: false,
			last_scraped: "2026-01-01T00:00:00.000Z",
			order_count: 5,
		},
		"2024": {
			frozen: false,
			last_scraped: "2026-01-01T00:00:00.000Z",
			order_count: 10,
		},
		"2020": {
			frozen: true,
			last_scraped: "2026-01-01T00:00:00.000Z",
			order_count: 3,
		},
	};
	const years = [2026, 2025, 2024, 2023, 2020];
	const { planned } = planIncrementalYears(years, yearsState, 2026);
	assert.ok(planned.includes(2026), "current year must be planned");
	assert.ok(planned.includes(2025), "previous year must be planned");
});

test("planIncrementalYears: historical years with prior last_scraped are skipped", () => {
	const yearsState = {
		"2025": {
			frozen: false,
			last_scraped: "2026-01-01T00:00:00.000Z",
			order_count: 5,
		},
		"2024": {
			frozen: false,
			last_scraped: "2025-06-01T00:00:00.000Z",
			order_count: 12,
		},
		"2023": {
			frozen: false,
			last_scraped: "2025-06-01T00:00:00.000Z",
			order_count: 8,
		},
		"2010": {
			frozen: false,
			last_scraped: "2025-01-01T00:00:00.000Z",
			order_count: 2,
		},
	};
	const years = [2026, 2025, 2024, 2023, 2010];
	const { planned, skipped } = planIncrementalYears(years, yearsState, 2026);
	// Only current (2026) and previous (2025) should be planned
	assert.deepEqual(planned, [2026, 2025]);
	// 2024, 2023, 2010 have prior last_scraped and are ≥2 years old
	assert.equal(skipped.length, 3);
	assert.ok(skipped.some((s) => s.year === 2024));
	assert.ok(skipped.some((s) => s.year === 2023));
	assert.ok(skipped.some((s) => s.year === 2010));
});

test("planIncrementalYears: an old year that ends on a full page is read once more, until it is frozen", () => {
	const year = (order_count: number, frozen = false) => ({
		frozen,
		last_scraped: "2025-06-01T00:00:00.000Z",
		order_count,
	});
	const { planned } = planIncrementalYears(
		[2026, 2025, 2024, 2023, 2022, 2021],
		{ 2024: year(20), 2023: year(20, true), 2022: year(0), 2021: year(21) },
		2026,
	);
	assert.deepEqual(planned, [2026, 2025, 2024]);
});

test("planIncrementalYears: newly-discovered historical year (no prior state) is still planned", () => {
	// Scenario: user adds a new Amazon account with orders going back to 2015,
	// but only 2025/2026 have been scraped so far. 2015 has no prior state.
	const yearsState = {
		"2025": {
			frozen: false,
			last_scraped: "2026-01-01T00:00:00.000Z",
			order_count: 5,
		},
	};
	const years = [2026, 2025, 2015];
	const { planned } = planIncrementalYears(years, yearsState, 2026);
	assert.ok(
		planned.includes(2015),
		"newly-discovered year with no prior state must be included",
	);
});

test("planIncrementalYears: full refresh (no prior state) plans all discovered years", () => {
	// Simulates a forced full refresh where state is reset/null.
	const years = [2026, 2025, 2024, 2023, 2015, 2005];
	const { planned, skipped } = planIncrementalYears(years, {}, 2026);
	assert.deepEqual(
		planned,
		years,
		"full refresh with empty state must plan all years",
	);
	assert.equal(skipped.length, 0);
});

test("planIncrementalYears: legacy state shape (flat years object) treated as prior state", () => {
	// Legacy state may store years without last_scraped (order_count=0 first-pass).
	// Only entries WITH last_scraped should trigger skip.
	const yearsState = {
		"2024": {
			frozen: false,
			last_scraped: "2025-12-01T00:00:00.000Z",
			order_count: 3,
		},
		"2023": { frozen: false, order_count: 0, last_scraped: "" }, // empty last_scraped = no proof of scrape
	};
	const years = [2026, 2025, 2024, 2023];
	const { planned } = planIncrementalYears(years, yearsState, 2026);
	// 2024 has a real last_scraped → skip it. 2023 has empty string → falsy → treat as not scraped
	assert.ok(planned.includes(2026));
	assert.ok(planned.includes(2025));
	assert.ok(
		!planned.includes(2024),
		"2024 with real last_scraped should be skipped",
	);
	assert.ok(
		planned.includes(2023),
		"2023 with empty last_scraped treated as not-yet-scraped",
	);
});

// ─── Trailing orders STATE persistence when the year loop emits nothing ─────
//
// A run asked for particular years can get only frozen ones, so it can have
// `years.length > 0` and reach no STATE emit. A guard keyed on `years.length === 0` misses this case; `collect()` tracks
// whether the loop actually emitted STATE instead (`ordersStateEmitted`),
// which `shouldEmitTrailingOrdersState` decides on.

test("shouldEmitTrailingOrdersState: fires when every planned year was frozen (loop ran, never emitted) and known-hydrated proof exists", () => {
	// Reproduces the precondition directly: planIncrementalYears plans both
	// years (so years.length > 0, the old years.length===0 guard would NOT
	// fire), but both are already frozen, so collect()'s loop would `continue`
	// on every iteration and never set ordersStateEmitted.
	const yearsState = {
		"2025": {
			frozen: true,
			last_scraped: "2026-01-01T00:00:00.000Z",
			order_count: 5,
		},
		"2026": {
			frozen: true,
			last_scraped: "2026-07-01T00:00:00.000Z",
			order_count: 2,
		},
	};
	const { planned } = planIncrementalYears([2026, 2025], yearsState, 2026);
	assert.ok(
		planned.length > 0,
		"both years are still planned even though frozen (precondition: years.length > 0)",
	);

	const ordersStateEmitted = false; // every planned year was frozen; the loop never reached its STATE emit
	const hydratedOrders = new Map([["ord-1", "fp-1"]]); // recovery pass (or a carried-forward map) has durable progress
	assert.equal(
		shouldEmitTrailingOrdersState(ordersStateEmitted, hydratedOrders),
		true,
		"recovery-pass progress must still reach a STATE emit even though the year loop ran (years.length > 0) but froze out",
	);
});

test("shouldEmitTrailingOrdersState: does not fire when the loop already emitted STATE", () => {
	assert.equal(
		shouldEmitTrailingOrdersState(true, new Map([["ord-1", "fp-1"]])),
		false,
		"no redundant trailing emit when the loop's own STATE emit already carried the same progress forward",
	);
});

test("shouldEmitTrailingOrdersState: does not fire when there is no known-hydrated progress to persist", () => {
	assert.equal(
		shouldEmitTrailingOrdersState(false, new Map()),
		false,
		"nothing to carry forward — a trailing emit here would just repeat the year cursors for no reason",
	);
});

// ─── Progress signal invariants ───────────────────────────────────────────

test("auth-challenge PROGRESS signal: emitted with stream=orders tag on sign-in/CAPTCHA detection", () => {
	const src = readFileSync(AMAZON_INDEX_PATH, "utf8");
	// The PROGRESS emit must exist and reference stream: "orders" so the dashboard
	// can route the signal to the right stream column.
	assert.match(
		src,
		/type:\s*"PROGRESS"[\s\S]{0,200}stream:\s*"orders"[\s\S]{0,200}sign-in or CAPTCHA challenge detected/,
	);
	// The challenge message must not interpolate any order ID or user-identifying field.
	assert.doesNotMatch(src, /sign-in or CAPTCHA.*\$\{.*orderId/);
	assert.doesNotMatch(src, /sign-in or CAPTCHA.*\$\{.*recipient_name/);
});

test("PROGRESS messages do not interpolate Amazon order PII (recipient name, address, payment)", () => {
	const src = readFileSync(AMAZON_INDEX_PATH, "utf8");
	// Scan all PROGRESS message template literals for banned field references.
	// SKIP_RESULT messages may carry opaque IDs (order numbers) for diagnostics,
	// but PROGRESS messages are operator-visible and must stay PII-free.
	const progressBlocks = src.matchAll(
		/type:\s*"PROGRESS"[\s\S]{0,500}?(?=type:|$)/g,
	);
	const banned =
		/\b(?:recipient_name|shipping_address|payment_method|detail\.gift_order|r\.name|order\.name)\b/;
	for (const block of progressBlocks) {
		assert.doesNotMatch(
			block[0],
			banned,
			`PROGRESS block leaks PII: ${block[0].slice(0, 120)}`,
		);
	}
});

// ─── order_items detail coverage evidence ─────────────────────────────────
//
// Amazon enumerates the full per-year order list BEFORE hydrating any order
// detail page, so the processed-order set is a real "considered" denominator.
// The order_items stream is enriched by the detail page; a detail fetch that
// returns null still emits the list-page items but loses the detail
// enrichment — a degraded gap, not silence. These tests pin that the
// DETAIL_COVERAGE projection reports that honestly (denominator, hydrated
// numerator, gap set, policy-skip set) using the shared emitDetailCoverage
// helper, and that no per-order PII beyond the opaque order id crosses in.

type DetailCoverage = Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }>;
type DetailGap = Extract<EmittedMessage, { type: "DETAIL_GAP" }>;

function findDetailCoverage(
	messages: EmittedMessage[],
): DetailCoverage | undefined {
	return messages.find(
		(m): m is DetailCoverage => m.type === "DETAIL_COVERAGE",
	);
}

function findDetailGaps(messages: EmittedMessage[]): DetailGap[] {
	return messages.filter((m): m is DetailGap => m.type === "DETAIL_GAP");
}

test("classifyDetailOutcome: skipDetail→unaccounted, null→gap, detail→hydrated", () => {
	assert.equal(
		classifyDetailOutcome(true, null),
		"unaccounted",
		"policy-skip unaccounted",
	);
	assert.equal(
		classifyDetailOutcome(true, makeDetail()),
		"unaccounted",
		"policy-skip unaccounted even with detail",
	);
	assert.equal(classifyDetailOutcome(false, null), "gap", "null/failed is gap");
	assert.equal(
		classifyDetailOutcome(false, makeDetail()),
		"hydrated",
		"parsed detail hydrates",
	);
});

test("reasonForDetailFailure: maps precise Amazon detail failures to redacted retry reasons", () => {
	assert.equal(
		reasonForDetailFailure("navigation_retry_exhausted"),
		"retry_exhausted",
	);
	assert.equal(
		reasonForDetailFailure("redirected_non_detail"),
		"temporary_unavailable",
	);
	assert.equal(
		reasonForDetailFailure("parse_missing"),
		"temporary_unavailable",
	);
	assert.equal(reasonForDetailFailure("deferred_budget"), "retry_exhausted");
	assert.equal(
		reasonForDetailFailure("session_repair_required"),
		"temporary_unavailable",
	);
});

test("classifyAmazonDetailFailure: maps each failure kind to its connector-neutral recovery class", () => {
	// The planned per-run cap / retry budget is a resumable blast-radius stop,
	// not source pressure.
	assert.equal(
		classifyAmazonDetailFailure("deferred_budget"),
		"run_cap_deferred",
	);
	// A dead authenticated session is the owner's to fix; retrying is busywork.
	assert.equal(
		classifyAmazonDetailFailure("session_repair_required"),
		"owner_repair_required",
	);
	// Transient DOM/navigation misses made no progress this attempt but stay
	// retryable — the runtime, not the connector, decides when repeated
	// no-progress becomes a durable connector defect.
	const transient: Parameters<typeof classifyAmazonDetailFailure>[0][] = [
		"navigation_retry_exhausted",
		"parse_missing",
		"redirected_non_detail",
	];
	for (const kind of transient) {
		assert.equal(
			classifyAmazonDetailFailure(kind),
			"transient_no_progress",
			`${kind} is transient no-progress`,
		);
	}
});

test("classifyAmazonDetailFailure: planned cap and owner repair are never transient", () => {
	// Guards the design-D4 separation: a planned cap and an owner-repair signal
	// must not collapse into the transient bucket that the runtime keeps retrying.
	const planned: AmazonRecoveryClass =
		classifyAmazonDetailFailure("deferred_budget");
	const ownerRepair: AmazonRecoveryClass = classifyAmazonDetailFailure(
		"session_repair_required",
	);
	assert.notEqual(planned, "transient_no_progress");
	assert.notEqual(ownerRepair, "transient_no_progress");
	assert.notEqual(planned, ownerRepair);
});

test("readPageContentWithin fails bounded when the renderer stops answering", async () => {
	const page = {
		content: (): Promise<string> => new Promise(() => undefined),
	};

	await assert.rejects(
		() => readPageContentWithin(page, 5),
		/page_content_timeout after 5ms/,
	);
});

test("recordDetailOutcome: every recorded order joins required; outcome picks hydrated or gap", () => {
	const coverage = newOrderItemsCoverage();
	recordDetailOutcome(coverage, "ord-hydrated", "hydrated");
	recordDetailOutcome(coverage, "ord-gap", "gap");

	assert.deepEqual(
		coverage.required,
		["ord-hydrated", "ord-gap"],
		"required is the denominator",
	);
	assert.deepEqual(coverage.hydrated, ["ord-hydrated"]);
	assert.deepEqual(coverage.gap, ["ord-gap"]);
});

test("recordDetailOutcome: an order that Amazon lists twice counts once, with its best outcome", () => {
	const coverage = newOrderItemsCoverage();
	const listed = [
		["saved-twice", "hydrated", "hydrated"],
		["saved-then-failed", "hydrated", "gap"],
		["saved-then-not-read", "hydrated", "unaccounted"],
		["failed-then-saved", "gap", "hydrated"],
		["failed-twice", "gap", "gap"],
		["not-read-twice", "unaccounted", "unaccounted"],
	] as const;
	for (const [orderId, first] of listed) {
		recordDetailOutcome(coverage, orderId, first);
	}
	for (const [orderId, , second] of listed) {
		recordDetailOutcome(coverage, orderId, second);
	}

	assert.deepEqual(
		coverage.required,
		listed.map(([orderId]) => orderId),
	);
	assert.deepEqual(coverage.hydrated, [
		"saved-twice",
		"saved-then-failed",
		"saved-then-not-read",
		"failed-then-saved",
	]);
	assert.deepEqual(coverage.gap, ["failed-twice"]);
});

test("emitOrderItemsCoverage: a fully hydrated run emits required=hydrated, no gap_keys", async () => {
	const { deps, protocolMessages } = makeRecordingDeps();
	const coverage: OrderItemsCoverage = {
		required: ["a", "b"],
		hydrated: ["a", "b"],
		gap: [],
	};
	await emitOrderItemsCoverage(deps, coverage);

	const msg = findDetailCoverage(protocolMessages);
	assert.ok(msg, "expected a DETAIL_COVERAGE message");
	assert.equal(msg.type, "DETAIL_COVERAGE");
	assert.equal(msg.reference_only, true);
	assert.equal(
		msg.stream,
		"order_items",
		"coverage describes the detail-enriched stream",
	);
	assert.equal(
		msg.state_stream,
		"orders",
		"coverage is anchored by the list/parent stream cursor",
	);
	assert.deepEqual(msg.required_keys, ["a", "b"]);
	assert.deepEqual(msg.hydrated_keys, ["a", "b"]);
	assert.equal(msg.considered, 2, "the run considered both orders");
	assert.equal(msg.covered, 2, "hydrated orders are counted as covered");
	// Empty optional sets are omitted by the shared builder — a clean run carries
	// no gap/skip noise.
	assert.equal(msg.gap_keys, undefined);
	assert.equal(msg.optional_skip_keys, undefined);
});

test("emitOrderItemsCoverage: a partial run reports gap_keys distinct from hydrated", async () => {
	const { deps, protocolMessages } = makeRecordingDeps();
	const coverage: OrderItemsCoverage = {
		required: ["a", "b", "c"],
		hydrated: ["a"],
		gap: ["b", "c"],
	};
	await emitOrderItemsCoverage(deps, coverage);

	const msg = findDetailCoverage(protocolMessages);
	assert.ok(msg);
	assert.deepEqual(msg.required_keys, ["a", "b", "c"]);
	assert.deepEqual(msg.hydrated_keys, ["a"]);
	assert.deepEqual(
		msg.gap_keys,
		["b", "c"],
		"degraded detail fetches surface as a real gap",
	);
	assert.equal(msg.optional_skip_keys, undefined);
});

test("emitOrderItemsCoverage: a steady-state run with zero required orders still emits considered 0 / covered 0", async () => {
	const { deps, protocolMessages } = makeRecordingDeps();
	// The caller (`collect()`) only reaches emitOrderItemsCoverage after the
	// year sweep runs to completion without throwing, so an empty
	// OrderItemsCoverage here always means "the sweep completed and swept zero
	// orders across every in-scope year" — a real, measured zero denominator,
	// not "the sweep never ran." Suppressing this would leave the stream
	// permanently unmeasured on an account with no in-scope years.
	await emitOrderItemsCoverage(deps, newOrderItemsCoverage());

	const msg = findDetailCoverage(protocolMessages);
	assert.ok(msg, "a zero-required run still emits DETAIL_COVERAGE");
	assert.equal(msg.stream, "order_items");
	assert.equal(msg.state_stream, "orders");
	assert.deepEqual(msg.required_keys, []);
	assert.deepEqual(msg.hydrated_keys, []);
	assert.equal(msg.considered, 0);
	assert.equal(msg.covered, 0);
	assert.equal(msg.gap_keys, undefined);
	assert.equal(msg.optional_skip_keys, undefined);
});

// ─── orders list-stream coverage evidence ──────────────────────────────────
//
// The manifest declares `orders` coverage_strategy: checkpoint_window, but
// prior to this fix the connector never emitted DETAIL_COVERAGE for the
// `orders` stream itself — only for `order_items` (the detail child). A run
// scoped to `orders` only (wantsItems: false) left the orders list stream
// permanently unmeasured at the connector-level projection even though real
// orders were being collected. These tests pin the fix: emitOrderAndItems
// records `orders` considered/covered independent of whether order_items is
// in scope, and emitOrdersCoverage reports it via the same self-referential
// emitDetailCoverage shape USAA/GitHub use for bare list streams.

function findAllDetailCoverage(messages: EmittedMessage[]): DetailCoverage[] {
	return messages.filter(
		(m): m is DetailCoverage => m.type === "DETAIL_COVERAGE",
	);
}

test("emitOrdersCoverage: reports considered/covered self-referentially on the orders stream", async () => {
	const { deps, protocolMessages } = makeRecordingDeps();
	const coverage: OrdersCoverage = {
		considered: ["a", "b"],
		covered: ["a", "b"],
		dateDropped: [],
	};
	await emitOrdersCoverage(deps, coverage);

	const msg = findDetailCoverage(protocolMessages);
	assert.ok(msg, "expected a DETAIL_COVERAGE message");
	assert.equal(
		msg.stream,
		"orders",
		"orders reports on itself — no separate detail-hydration phase",
	);
	assert.equal(msg.state_stream, "orders");
	assert.deepEqual(msg.required_keys, []);
	assert.deepEqual(msg.hydrated_keys, []);
	assert.equal(msg.considered, 2);
	assert.equal(msg.covered, 2);
});

test("emitOrdersCoverage: a steady-state run with zero considered orders still emits considered 0 / covered 0", async () => {
	const { deps, protocolMessages } = makeRecordingDeps();
	await emitOrdersCoverage(deps, newOrdersCoverage());

	const msg = findDetailCoverage(protocolMessages);
	assert.ok(msg, "a zero-considered run still emits DETAIL_COVERAGE");
	assert.equal(msg.stream, "orders");
	assert.equal(msg.considered, 0);
	assert.equal(msg.covered, 0);
});

test("emitOrderAndItems: records an order as considered+covered in ordersCoverage on a normal emit", async () => {
	const coverage = newOrdersCoverage();
	const { deps } = makeRecordingDeps({ ordersCoverage: coverage });
	await emitOrderAndItems(
		deps,
		makeListOrder({ orderId: "ord-1" }),
		null,
		"2026-01-05",
	);

	assert.deepEqual(coverage.considered, ["ord-1"]);
	assert.deepEqual(coverage.covered, ["ord-1"]);
	assert.deepEqual(coverage.dateDropped, []);
});

test("emitOrderAndItems: records orders coverage even when order_items is out of scope (wantsItems: false)", async () => {
	const coverage = newOrdersCoverage();
	const { deps, emitted } = makeRecordingDeps({
		ordersCoverage: coverage,
		wantsItems: false,
		wantsOrders: true,
	});
	await emitOrderAndItems(
		deps,
		makeListOrder({ orderId: "ord-1" }),
		null,
		"2026-01-05",
	);

	assert.deepEqual(
		coverage.considered,
		["ord-1"],
		"orders coverage does not depend on order_items scope",
	);
	assert.deepEqual(coverage.covered, ["ord-1"]);
	assert.ok(
		emitted.some((r) => r.stream === "orders"),
		"the orders record itself still emits",
	);
	assert.ok(
		!emitted.some((r) => r.stream === "order_items"),
		"order_items stays out of scope",
	);
});

test("emitOrderAndItems: a fingerprint-suppressed re-scrape still counts as covered (a real accounting decision)", async () => {
	const coverage = newOrdersCoverage();
	const listOrder = makeListOrder({ orderId: "ord-1" });
	// Prime a real FingerprintCursor with the exact record emitOrderAndItems
	// will build next, so shouldEmit() honestly reports "unchanged" — not a
	// fake stub.
	const orderRecord = buildOrderRecord(
		listOrder,
		null,
		"2026-01-05",
		"2026-04-22T12:00:00.000Z",
	);
	const ordersFingerprintCursor = openFingerprintCursor(
		{
			fingerprints: { "ord-1": recordFingerprint(orderRecord, ["fetched_at"]) },
		},
		{ excludeFromFingerprint: ["fetched_at"] },
	);
	const { deps, emitted } = makeRecordingDeps({
		ordersCoverage: coverage,
		ordersFingerprintCursor,
	});
	await emitOrderAndItems(deps, listOrder, null, "2026-01-05");

	assert.deepEqual(coverage.considered, ["ord-1"]);
	assert.deepEqual(
		coverage.covered,
		["ord-1"],
		"a suppressed re-scrape is still a real accounting decision",
	);
	assert.ok(
		!emitted.some((r) => r.stream === "orders"),
		"the fingerprint suppressed the actual emit",
	);
});

test("emitOrderAndItems: nothing recorded in ordersCoverage when orders is out of scope (wantsOrders: false)", async () => {
	const coverage = newOrdersCoverage();
	const { deps } = makeRecordingDeps({
		ordersCoverage: coverage,
		wantsOrders: false,
		wantsItems: true,
	});
	await emitOrderAndItems(
		deps,
		makeListOrder({ orderId: "ord-1" }),
		null,
		"2026-01-05",
	);

	assert.deepEqual(
		coverage.considered,
		[],
		"orders out of scope means no orders-coverage accounting at all",
	);
	assert.deepEqual(coverage.covered, []);
});

test("processListOrder: an unparseable order date is considered but not covered in ordersCoverage", async () => {
	const ordersCoverage = newOrdersCoverage();
	const { deps } = makeRecordingDeps({ ordersCoverage });
	const listOrder = makeListOrder({
		orderId: "ord-bad-date",
		orderDateRaw: "not a real date",
	});

	await processListOrder(NEVER_CALLED_PAGE, deps, makeRunFlags(), listOrder);

	assert.deepEqual(
		ordersCoverage.considered,
		["ord-bad-date"],
		"the list scan still enumerated this order",
	);
	assert.deepEqual(
		ordersCoverage.covered,
		[],
		"no accounting decision was made for its orders record",
	);
	assert.deepEqual(ordersCoverage.dateDropped, ["ord-bad-date"]);
});

test("processListOrder: an already-hydrated-and-unchanged order still counts as considered+covered", async () => {
	const ordersCoverage = newOrdersCoverage();
	const listOrder = makeListOrder({ orderId: "ord-1" });
	const orderDate = parseOrderDate(listOrder.orderDateRaw) as string;
	const fingerprint = listSurfaceFingerprint(
		listOrder,
		orderDate,
		"2026-04-22T12:00:00.000Z",
	);
	const hydratedOrders = new Map([["ord-1", fingerprint]]);
	const { deps } = makeRecordingDeps({
		ordersCoverage,
		hydratedOrders,
		wantsItems: true,
	});

	const handled = await processListOrder(
		NEVER_CALLED_PAGE,
		deps,
		makeRunFlags(),
		listOrder,
	);

	assert.equal(handled, true);
	assert.deepEqual(ordersCoverage.considered, ["ord-1"]);
	assert.deepEqual(
		ordersCoverage.covered,
		["ord-1"],
		"an unchanged already-hydrated order is still covered",
	);
});

test("collect(): orders scoped alone (order_items out of scope) still emits an orders DETAIL_COVERAGE", async () => {
	// Regression guard for the real production gap: a run requesting only
	// `orders` (no order_items) must still measure and report orders coverage.
	// Exercises the exact emit sequence collect() drives: emitOrderAndItems
	// (which populates ordersCoverage) followed by emitOrdersCoverage.
	const ordersCoverage = newOrdersCoverage();
	const { deps, protocolMessages } = makeRecordingDeps({
		ordersCoverage,
		wantsItems: false,
		wantsOrders: true,
	});

	await emitOrderAndItems(
		deps,
		makeListOrder({ orderId: "ord-1" }),
		null,
		"2026-01-05",
	);
	await emitOrderAndItems(
		deps,
		makeListOrder({ orderId: "ord-2" }),
		null,
		"2026-01-06",
	);
	await emitOrdersCoverage(deps, ordersCoverage);

	const coverageMessages = findAllDetailCoverage(protocolMessages);
	const ordersMsg = coverageMessages.find((m) => m.stream === "orders");
	assert.ok(
		ordersMsg,
		"orders-scoped-only run must still emit an orders DETAIL_COVERAGE",
	);
	assert.equal(ordersMsg?.considered, 2);
	assert.equal(ordersMsg?.covered, 2);
	assert.ok(
		!coverageMessages.some((m) => m.stream === "order_items"),
		"order_items coverage is out of scope and must not appear",
	);
});

test("processListOrder: a hydrated detail records the order id in required + hydrated", async () => {
	const coverage = newOrderItemsCoverage();
	const { deps, protocolMessages } = makeRecordingDeps({
		orderItemsCoverage: coverage,
	});
	// A fake detail page so fetchOrderDetail-equivalent succeeds. We drive
	// processListOrder through a page stub that returns a parseable detail DOM.
	const page = makeDetailPageStub(makeDetailHtml());
	await processListOrder(
		page,
		deps,
		makeRunFlags(),
		makeListOrder({ orderId: "ord-1" }),
	);

	assert.deepEqual(coverage.required, ["ord-1"]);
	assert.deepEqual(
		coverage.hydrated,
		["ord-1"],
		"a parsed detail counts as hydrated",
	);
	assert.deepEqual(coverage.gap, []);
	// A hydration is not a gap — it must emit no DETAIL_GAP.
	assert.equal(
		findDetailGaps(protocolMessages).length,
		0,
		"a hydrated detail emits no DETAIL_GAP",
	);
});

// ─── Already-hydrated orders skip repeat detail fetches ─────────────────────
//
// The current year is never frozen (orders are ongoing), so
// processListOrder re-lists every order on every run. Without a durable
// known-hydrated proof it would re-attempt detail hydration for every
// listed order every run, including ones already covered, exhausting the
// per-run detail budget on repeat work before reaching genuinely new
// orders. `hydratedOrders` (persisted in the `orders` STATE cursor) maps
// each known-hydrated order id to the LIST-SURFACE fingerprint observed at
// hydration time (see `listSurfaceFingerprint`) — proof is "hydrated AND
// the list surface has not moved since", not permanent. A list-row change
// (delivery status, a return becoming visible) invalidates the entry and
// forces a full re-hydration.

function orderDateFor(listOrder: ListPageOrder): string {
	const orderDate = parseOrderDate(listOrder.orderDateRaw);
	if (!orderDate) {
		throw new Error("test fixture must have a parseable orderDateRaw");
	}
	return orderDate;
}

test("processListOrder: an already-hydrated, UNCHANGED order emits nothing on either stream and never touches the browser", async () => {
	const coverage = newOrderItemsCoverage();
	const listOrder = makeListOrder({ orderId: "ord-known" });
	const orderDate = orderDateFor(listOrder);
	const emittedAt = "2026-04-22T12:00:00.000Z";
	const priorFingerprint = listSurfaceFingerprint(
		listOrder,
		orderDate,
		emittedAt,
	);
	const hydratedOrders = new Map([["ord-known", priorFingerprint]]);
	const { deps, emitted, protocolMessages } = makeRecordingDeps({
		emittedAt,
		orderItemsCoverage: coverage,
		hydratedOrders,
	});

	// NEVER_CALLED_PAGE proves the detail fetch is genuinely skipped, not just
	// returning a null/degraded result.
	await processListOrder(NEVER_CALLED_PAGE, deps, makeRunFlags(), listOrder);

	assert.deepEqual(coverage.required, ["ord-known"]);
	assert.deepEqual(
		coverage.hydrated,
		["ord-known"],
		"an already-hydrated, unchanged order counts as hydrated, not a gap",
	);
	assert.deepEqual(coverage.gap, []);
	assert.equal(
		findDetailGaps(protocolMessages).length,
		0,
		"an already-hydrated order emits no DETAIL_GAP",
	);
	assert.deepEqual(
		emitted,
		[],
		"neither `orders` nor `order_items` is re-emitted for an already-hydrated, unchanged order — re-emitting `orders` " +
			"here with detail:null would silently downgrade the durable enriched record (recipient/payment/status_detail nulled)",
	);
	assert.deepEqual(
		[...hydratedOrders.entries()],
		[["ord-known", priorFingerprint]],
		"the known-hydrated map is unchanged, not double-added or invalidated",
	);
});

test("processListOrder: a CHANGED list row invalidates the known-hydrated entry and fully re-hydrates both streams", async () => {
	const coverage = newOrderItemsCoverage();
	const emittedAt = "2026-04-22T12:00:00.000Z";
	const priorListOrder = makeListOrder({
		orderId: "ord-changed",
		deliveryStatus: "Shipped",
	});
	const priorOrderDate = orderDateFor(priorListOrder);
	const staleFingerprint = listSurfaceFingerprint(
		priorListOrder,
		priorOrderDate,
		emittedAt,
	);
	const hydratedOrders = new Map([["ord-changed", staleFingerprint]]);
	const { deps, emitted } = makeRecordingDeps({
		emittedAt,
		orderItemsCoverage: coverage,
		hydratedOrders,
	});

	// The list row's delivery status moved since hydration — the list surface
	// fingerprint no longer matches the stored proof.
	const changedListOrder = makeListOrder({
		orderId: "ord-changed",
		deliveryStatus: "Delivered",
	});
	const page = makeDetailPageStub(makeDetailHtml());
	await processListOrder(page, deps, makeRunFlags(), changedListOrder);

	assert.deepEqual(
		coverage.hydrated,
		["ord-changed"],
		"a real re-hydration still counts as hydrated",
	);
	assert.deepEqual(coverage.gap, []);
	assert.ok(
		emitted.some((r) => r.stream === "orders" && r.data.id === "ord-changed"),
		"the enriched `orders` record is re-emitted on a list-surface change",
	);
	assert.ok(
		emitted.some((r) => r.stream === "order_items"),
		"order_items is re-emitted (refreshed) on a list-surface change",
	);
	const newFingerprint = hydratedOrders.get("ord-changed");
	assert.ok(newFingerprint, "the entry is re-established after re-hydration");
	assert.notEqual(
		newFingerprint,
		staleFingerprint,
		"the refreshed entry carries the NEW list-surface fingerprint, not the stale one",
	);
});

test("processListOrder: a genuinely new detail hydration adds the order id to hydratedOrders, keyed to the observed list fingerprint", async () => {
	const coverage = newOrderItemsCoverage();
	const hydratedOrders = new Map<string, string>();
	const emittedAt = "2026-04-22T12:00:00.000Z";
	const { deps } = makeRecordingDeps({
		emittedAt,
		orderItemsCoverage: coverage,
		hydratedOrders,
	});
	const page = makeDetailPageStub(makeDetailHtml());
	const listOrder = makeListOrder({ orderId: "ord-new" });

	await processListOrder(page, deps, makeRunFlags(), listOrder);

	assert.deepEqual(coverage.hydrated, ["ord-new"]);
	const expectedFingerprint = listSurfaceFingerprint(
		listOrder,
		orderDateFor(listOrder),
		emittedAt,
	);
	assert.equal(
		hydratedOrders.get("ord-new"),
		encodeHydrationEvidence(expectedFingerprint),
		"a real hydration this run joins the durable known-hydrated map, keyed to the list surface observed THIS run",
	);
});

test("processListOrder: a degraded (gap) detail attempt does NOT add the order id to hydratedOrders", async () => {
	const coverage = newOrderItemsCoverage();
	const hydratedOrders = new Map<string, string>();
	const { deps } = makeRecordingDeps({
		orderItemsCoverage: coverage,
		hydratedOrders,
	});
	const page = makeDetailPageStub(NO_DETAIL_HTML);

	await processListOrder(
		page,
		deps,
		makeRunFlags(),
		makeListOrder({ orderId: "ord-gap" }),
	);

	assert.deepEqual(coverage.gap, ["ord-gap"]);
	assert.ok(
		!hydratedOrders.has("ord-gap"),
		"a degraded detail attempt must not be marked known-hydrated — it must remain reachable for recovery/retry",
	);
});

test("processListOrder: wantsItems=false does not mark durable known-hydrated proof, even on a real hydration", async () => {
	// An orders-only scoped run may still legitimately fetch detail (to
	// enrich the `orders` record), but the known-hydrated map's honest
	// meaning is "order_items durably emitted" — marking it here would let a
	// LATER item-scoped run skip an order that never actually got its
	// order_items recorded (a false-green: coverage would read "hydrated"
	// with zero item records and no durable gap to recover from).
	const coverage = newOrderItemsCoverage();
	const hydratedOrders = new Map<string, string>();
	const { deps } = makeRecordingDeps({
		orderItemsCoverage: coverage,
		hydratedOrders,
		wantsItems: false,
		wantsOrders: true,
	});
	const page = makeDetailPageStub(makeDetailHtml());

	await processListOrder(
		page,
		deps,
		makeRunFlags(),
		makeListOrder({ orderId: "ord-orders-only" }),
	);

	assert.equal(
		hydratedOrders.size,
		0,
		"a wantsItems=false run must never mark an order known-hydrated, regardless of whether detail was fetched",
	);
});

// One detail page a run, spent before the walk reaches the order under test.
const spentDetailBudget = (): RunFlags => ({
	...makeRunFlags(),
	changedOrderDetailPages: 5,
	detailAttempts: 6,
	maxDetailAttempts: 6,
});

test("processListOrder: a stored order whose page is not read this time is not sent again from its card", async () => {
	const hydratedOrders = new Map<string, string>();
	const page = makeDetailPageStub(makeDetailHtml());
	const shipped = makeListOrder({ deliveryStatus: "Shipped" });
	const delivered = makeListOrder({ deliveryStatus: "Delivered" });
	await processListOrder(
		page,
		makeRecordingDeps({ hydratedOrders }).deps,
		makeRunFlags(),
		shipped,
	);
	const evidence = hydratedOrders.get(shipped.orderId);
	assert.ok(evidence);

	const coverage = newOrderItemsCoverage();
	const ordersCoverage = newOrdersCoverage();
	const later = makeRecordingDeps({
		hydratedOrders,
		orderItemsCoverage: coverage,
		ordersCoverage,
	});
	assert.equal(
		await processListOrder(
			NEVER_CALLED_PAGE,
			later.deps,
			spentDetailBudget(),
			delivered,
		),
		true,
	);
	assert.deepEqual(
		later.emitted,
		[],
		"the card alone would blank the stored recipient, seller and prices",
	);
	assert.equal(hydratedOrders.get(shipped.orderId), evidence);
	assert.deepEqual(coverage.gap, [shipped.orderId]);
	assert.equal(findDetailGaps(later.protocolMessages).length, 1);
	assert.deepEqual(ordersCoverage.covered, [shipped.orderId]);

	// The page fails to load as an order: the same.
	const failed = makeRecordingDeps({ hydratedOrders });
	await processListOrder(
		makeDetailPageStub(NO_DETAIL_HTML),
		failed.deps,
		makeRunFlags(),
		delivered,
	);
	assert.deepEqual(failed.emitted, []);

	// The run that reads the page saves the change with every detail.
	const last = makeRecordingDeps({ hydratedOrders });
	await processListOrder(page, last.deps, makeRunFlags(), delivered);
	const order = last.emitted.find((r) => r.stream === "orders")?.data;
	assert.equal(order?.delivery_status, "Delivered");
	assert.equal(order?.recipient_name, "Fake Name");
	assert.notEqual(hydratedOrders.get(shipped.orderId), evidence);
});

test("processListOrder: an orders-only sync does not blank or read again an order it saved", async () => {
	const enrichedOrders = new Map<string, string>();
	const scope = { enrichedOrders, wantsItems: false };
	const page = makeDetailPageStub(makeDetailHtml());
	const shipped = makeListOrder({ deliveryStatus: "Shipped" });
	await processListOrder(
		page,
		makeRecordingDeps(scope).deps,
		makeRunFlags(),
		shipped,
	);
	const unchanged = makeRecordingDeps(scope);
	await processListOrder(
		NEVER_CALLED_PAGE,
		unchanged.deps,
		makeRunFlags(),
		shipped,
	);
	assert.deepEqual(unchanged.emitted, []);
	const changed = makeRecordingDeps(scope);
	await processListOrder(
		NEVER_CALLED_PAGE,
		changed.deps,
		spentDetailBudget(),
		makeListOrder({ deliveryStatus: "Delivered" }),
	);
	assert.deepEqual(changed.emitted, []);
});

test("processListOrder: changed orders do not wait behind the one page for a new order", async () => {
	const hydratedOrders = new Map<string, string>();
	const page = makeDetailPageStub(makeDetailHtml());
	const ids = Array.from(
		{ length: 7 },
		(_, i) => `111-0000000-000000${String(i)}`,
	);
	for (const orderId of ids) {
		await processListOrder(
			page,
			makeRecordingDeps({ hydratedOrders }).deps,
			makeRunFlags(),
			makeListOrder({ orderId, deliveryStatus: "Shipped" }),
		);
	}
	const flags: RunFlags = { ...makeRunFlags(), maxDetailAttempts: 1 };
	const { deps, emitted } = makeRecordingDeps({ hydratedOrders });
	const newOrder = makeListOrder({ orderId: "111-0000000-0000009" });
	await processListOrder(page, deps, flags, newOrder);
	for (const orderId of ids) {
		await processListOrder(page, deps, flags, makeListOrder({ orderId }));
	}
	assert.deepEqual(
		emitted.filter((r) => r.stream === "orders").map((r) => r.data.id),
		[newOrder.orderId, ...ids.slice(0, 5)],
	);
	assert.equal(flags.detailAttempts, 6);
});

test("an order that lists one product twice is saved with the whole quantity, once", async () => {
	const line = (asin: string, quantity: number, seller: string): string =>
		`<div class="a-fixed-left-grid"><div data-component="purchasedItemsLeftGrid"><div class="od-item-view-qty"><span>${String(quantity)}</span></div></div>` +
		`<div data-component="purchasedItemsRightGrid"><div data-component="itemTitle"><a href="/dp/${asin}">Widget ${asin}</a></div>` +
		`<div data-component="orderedMerchant">Sold by: ${seller}</div><div data-component="unitPrice">$5.00 $5.00</div></div></div>`;
	const html = `<html><body><div id="orderDetails">${line("B000000001", 1, "Shop A")}${line("B000000001", 2, "Shop B")}${line("B000000002", 1, "Shop A")}</div></body></html>`;
	const hydratedOrders = new Map<string, string>();
	const { deps, emitted, protocolMessages } = makeRecordingDeps({
		hydratedOrders,
	});
	const listOrder = makeListOrder({ items: [] });
	await processListOrder(
		makeDetailPageStub(html),
		deps,
		makeRunFlags(),
		listOrder,
	);
	const items = emitted.filter((r) => r.stream === "order_items");
	assert.deepEqual(
		items.map(({ data }) => [
			data.asin,
			data.quantity,
			data.unit_price,
			data.line_total,
			data.line_total_cents,
			data.seller,
		]),
		[
			["B000000001", 3, "$5.00", "$15.00", 1500, null],
			["B000000002", 1, "$5.00", "$5.00", 500, "Shop A"],
		],
	);
	assert.equal(findItemCountShortfalls(protocolMessages).length, 0);
	assert.ok(
		hydratedOrders.has(listOrder.orderId),
		"the order is finished, so the next run does not open it again",
	);
});

test("a changed order page leaves no picture of itself behind", async () => {
	const labels: string[] = [];
	const page = Object.assign(
		makeListPageStub(
			'<html><body><div id="ordersContainer"></div></body></html>',
		),
		{
			evaluate: (): Promise<ListPageDiagnostics> =>
				Promise.resolve(makeEmptyPageDiagnostics({ any_order_header: 2 })),
			screenshot: (): Promise<never> => {
				labels.push("screenshot");
				return Promise.reject(new Error("no screenshot"));
			},
		},
	);
	const messages: EmittedMessage[] = [];
	const emit = (message: EmittedMessage): Promise<void> => {
		messages.push(message);
		return Promise.resolve();
	};
	await assert.rejects(
		scrapeListPage(page, null, 2024, 10, emit),
		/amazon_empty_list_page_selector_drift/,
	);
	assert.equal(labels.length, 0);
	assert.doesNotMatch(JSON.stringify(messages), /\/tmp|Screenshot/);
	// The opt-in fixture capture still keeps the page.
	const capture = {
		captureDom: (_page: Page, label: string): Promise<void> => {
			labels.push(label);
			return Promise.resolve();
		},
	} as unknown as NonNullable<EmitDeps["capture"]>;
	await assert.rejects(scrapeListPage(page, capture, 2024, 10, emit));
	assert.deepEqual(labels, ["orders-list-drift-2024-10"]);
});

test("processListOrder: the already-hydrated skip frees per-run detail budget for a genuinely new order (tail convergence)", async () => {
	// Reproduces the live shape at small scale: a per-run budget that would be
	// exhausted by re-fetching N already-hydrated, unchanged orders now
	// reaches a NEW order instead, because the unchanged ones are skipped
	// entirely.
	const coverage = newOrderItemsCoverage();
	const emittedAt = "2026-04-22T12:00:00.000Z";
	const oldOrder1 = makeListOrder({ orderId: "ord-old-1" });
	const oldOrder2 = makeListOrder({ orderId: "ord-old-2" });
	const hydratedOrders = new Map([
		[
			"ord-old-1",
			listSurfaceFingerprint(oldOrder1, orderDateFor(oldOrder1), emittedAt),
		],
		[
			"ord-old-2",
			listSurfaceFingerprint(oldOrder2, orderDateFor(oldOrder2), emittedAt),
		],
	]);
	const { deps } = makeRecordingDeps({
		emittedAt,
		orderItemsCoverage: coverage,
		hydratedOrders,
	});
	// A budget that would have been fully consumed by the two already-hydrated
	// orders alone under the pre-fix always-refetch behavior.
	const flags = { ...makeRunFlags(), detailAttempts: 0 };
	const budgetCeiling = 2;

	// ord-old-1 / ord-old-2 are already known-hydrated and unchanged:
	// NEVER_CALLED_PAGE proves neither touches the browser, so
	// `flags.detailAttempts` stays 0.
	await processListOrder(NEVER_CALLED_PAGE, deps, flags, oldOrder1);
	await processListOrder(NEVER_CALLED_PAGE, deps, flags, oldOrder2);
	assert.equal(
		flags.detailAttempts,
		0,
		"already-hydrated, unchanged orders consume zero detail-attempt budget",
	);
	assert.ok(
		flags.detailAttempts < budgetCeiling,
		"budget remains available for a genuinely new order",
	);

	// A genuinely new order now gets a real detail attempt using the budget
	// that would otherwise have been wasted re-fetching ord-old-1/ord-old-2.
	const page = makeDetailPageStub(makeDetailHtml());
	await processListOrder(
		page,
		deps,
		flags,
		makeListOrder({ orderId: "ord-new-reaches-budget" }),
	);

	assert.deepEqual(
		coverage.hydrated.sort((a, b) => a.localeCompare(b)),
		["ord-new-reaches-budget", "ord-old-1", "ord-old-2"].sort((a, b) =>
			a.localeCompare(b),
		),
	);
	assert.deepEqual(
		coverage.gap,
		[],
		"no order in this run is left as a gap — budget was not wasted on repeat work",
	);
});

test("processListOrder: fopo Whole Foods detail URL hydrates instead of becoming a gap", async () => {
	const coverage = newOrderItemsCoverage();
	const { deps, emitted, protocolMessages } = makeRecordingDeps({
		orderItemsCoverage: coverage,
	});
	const html = readFileSync(AMAZON_FOPO_DETAIL_FIXTURE, "utf8");
	const page = makeDetailPageStub(
		html,
		"https://www.amazon.com/fopo/order-details/ref=ppx_hzod_rd_dt_b_fresh_fopo_rd?_encoding=UTF8&orderID=fixture",
	);

	await processListOrder(
		page,
		deps,
		makeRunFlags(),
		makeListOrder({ orderId: "ord-fopo-1" }),
	);

	assert.deepEqual(coverage.required, ["ord-fopo-1"]);
	assert.deepEqual(coverage.hydrated, ["ord-fopo-1"]);
	assert.deepEqual(coverage.gap, []);
	assert.equal(
		findDetailGaps(protocolMessages).length,
		0,
		"fopo detail pages must not emit degraded detail gaps",
	);
	assert.ok(
		emitted.some(
			(r) => r.stream === "order_items" && r.data.asin === "B01FOPO001",
		),
		"fopo detail items enrich emitted order_items",
	);
});

test("processListOrder: ufpo grocery detail URL hydrates instead of becoming a gap", async () => {
	const coverage = newOrderItemsCoverage();
	const { deps, emitted, protocolMessages } = makeRecordingDeps({
		orderItemsCoverage: coverage,
	});
	const html = readFileSync(AMAZON_UFPO_DETAIL_FIXTURE, "utf8");
	const page = makeDetailPageStub(
		html,
		"https://www.amazon.com/uff/your-account/order-details/ref=ppx_hzod_rd_dt_b_fresh_uff_rd?orderID=fixture",
	);

	await processListOrder(
		page,
		deps,
		makeRunFlags(),
		makeListOrder({ orderId: "ord-ufpo-1" }),
	);

	assert.deepEqual(coverage.required, ["ord-ufpo-1"]);
	assert.deepEqual(coverage.hydrated, ["ord-ufpo-1"]);
	assert.deepEqual(coverage.gap, []);
	assert.equal(
		findDetailGaps(protocolMessages).length,
		0,
		"ufpo detail pages must not emit degraded detail gaps",
	);
	assert.ok(
		emitted.some(
			(r) => r.stream === "order_items" && r.data.asin === "B02UFPO002",
		),
		"ufpo grocery detail items enrich emitted order_items",
	);
});

test("processListOrder: uff order-card detail URL hydrates instead of becoming a gap", async () => {
	const coverage = newOrderItemsCoverage();
	const { deps, emitted, protocolMessages } = makeRecordingDeps({
		orderItemsCoverage: coverage,
	});
	const html = readFileSync(AMAZON_UFF_DETAIL_FIXTURE, "utf8");
	const page = makeDetailPageStub(
		html,
		"https://www.amazon.com/uff/your-account/order-details/ref=ppx_hzod_rd_dt_b_fresh_uff_rd?orderID=fixture",
	);

	await processListOrder(
		page,
		deps,
		makeRunFlags(),
		makeListOrder({ orderId: "ord-uff-1" }),
	);

	assert.deepEqual(coverage.required, ["ord-uff-1"]);
	assert.deepEqual(coverage.hydrated, ["ord-uff-1"]);
	assert.deepEqual(coverage.gap, []);
	assert.equal(
		findDetailGaps(protocolMessages).length,
		0,
		"uff detail pages must not emit degraded detail gaps",
	);
	assert.ok(
		emitted.some(
			(r) => r.stream === "order_items" && r.data.asin === "B02HIJKLMN",
		),
		"uff order-card detail items enrich emitted order_items",
	);
});

test("processListOrder: a null detail (attempted, degraded) records a gap, not a hydration", async () => {
	const coverage = newOrderItemsCoverage();
	const { deps, emitted, protocolMessages } = makeRecordingDeps({
		orderItemsCoverage: coverage,
	});
	// The detail page renders without an #orderDetails container, so
	// parseOrderDetailDom returns null — the same degraded outcome a layout
	// drift or non-detail redirect produces. The list-page items still emit.
	const page = makeDetailPageStub(NO_DETAIL_HTML);
	await processListOrder(
		page,
		deps,
		makeRunFlags(),
		makeListOrder({ orderId: "ord-2" }),
	);

	assert.deepEqual(coverage.required, ["ord-2"]);
	assert.deepEqual(
		coverage.gap,
		["ord-2"],
		"an attempted-but-failed detail is a degraded gap",
	);
	assert.deepEqual(coverage.hydrated, []);
	// A gap does not suppress collection: list-page items still flow.
	assert.ok(
		emitted.some((r) => r.stream === "order_items"),
		"list-page items emit even when detail enrichment degrades",
	);
	// The degraded gap MUST be backed by a durable pending DETAIL_GAP, or the
	// run's DETAIL_COVERAGE.gap_key has no durable gap and the run fails at
	// state-commit.
	const gaps = findDetailGaps(protocolMessages);
	assert.equal(
		gaps.length,
		1,
		"exactly one pending DETAIL_GAP per degraded order",
	);
	assert.equal(
		gaps[0]?.record_key,
		"ord-2",
		"the DETAIL_GAP record_key is the gap order id",
	);
	assert.equal(
		gaps[0]?.stream,
		"order_items",
		"the DETAIL_GAP is on the coverage stream",
	);
	assert.equal(
		gaps[0]?.reason,
		"temporary_unavailable",
		"parse-missing detail stays retryable but precise",
	);
	assert.equal(
		gaps[0]?.detail_locator.order_date,
		"2026-01-05",
		"future recovery needs the parsed order date",
	);
});

test("processListOrder: first failed detail captures one failed-detail checkpoint when capture is enabled", async () => {
	const coverage = newOrderItemsCoverage();
	const labels: string[] = [];
	const { deps, protocolMessages } = makeRecordingDeps({
		capture: {
			baseDir: "/tmp/pdpp-test-capture",
			captureDom: (_page, label): Promise<void> => {
				labels.push(label);
				return Promise.resolve();
			},
			captureHttp: (): void => undefined,
			finalize: (): void => undefined,
			keepOnSuccess: true,
			markSucceeded: (): void => undefined,
			recordRecord: (): void => undefined,
			hasRegisteredSecrets: (): boolean => false,
			registerSecrets: (): void => undefined,
			runId: "test-run",
		},
		orderItemsCoverage: coverage,
	});
	const flags = makeRunFlags();
	const page = makeDetailPageStub(NO_DETAIL_HTML);

	await processListOrder(
		page,
		deps,
		flags,
		makeListOrder({ orderId: "ord-fail-capture-1" }),
	);
	await processListOrder(
		page,
		deps,
		flags,
		makeListOrder({ orderId: "ord-fail-capture-2" }),
	);

	assert.deepEqual(
		labels,
		["order-detail-failed-parse_missing"],
		"failed-detail fixture capture is bounded once",
	);
	assert.equal(flags.failedDetailCaptured, true);
	assert.equal(
		findDetailGaps(protocolMessages).length,
		2,
		"capture does not suppress durable gap reporting",
	);
});

test("processListOrder: parse-missing detail failures do not trip source-pressure deferral", async () => {
	const coverage = newOrderItemsCoverage();
	const { deps, protocolMessages } = makeRecordingDeps({
		orderItemsCoverage: coverage,
	});
	const flags = makeRunFlags();
	const page = makeDetailPageStub(NO_DETAIL_HTML);

	await processListOrder(
		page,
		deps,
		flags,
		makeListOrder({ orderId: "ord-parse-1" }),
	);
	await processListOrder(
		page,
		deps,
		flags,
		makeListOrder({ orderId: "ord-parse-2" }),
	);
	await processListOrder(
		page,
		deps,
		flags,
		makeListOrder({ orderId: "ord-parse-3" }),
	);
	await processListOrder(
		page,
		deps,
		flags,
		makeListOrder({ orderId: "ord-parse-4" }),
	);

	const gaps = findDetailGaps(protocolMessages);
	assert.deepEqual(coverage.gap, [
		"ord-parse-1",
		"ord-parse-2",
		"ord-parse-3",
		"ord-parse-4",
	]);
	assert.deepEqual(
		gaps.map((gap) => [gap.record_key, gap.reason]),
		[
			["ord-parse-1", "temporary_unavailable"],
			["ord-parse-2", "temporary_unavailable"],
			["ord-parse-3", "temporary_unavailable"],
			["ord-parse-4", "temporary_unavailable"],
		],
		"layout/parser drift stays retryable but does not become source pressure",
	);
	assert.equal(
		flags.temporaryDetailFailures,
		0,
		"parse-missing details do not count as source-pressure failures",
	);
});

test("processListOrder: repeated retry-exhausted detail failures defer later details as non-pressure gaps", async () => {
	const coverage = newOrderItemsCoverage();
	const { deps, protocolMessages } = makeRecordingDeps({
		orderItemsCoverage: coverage,
	});
	const flags = { ...makeRunFlags(), temporaryDetailFailures: 3 };

	await processListOrder(
		NEVER_CALLED_PAGE,
		deps,
		flags,
		makeListOrder({ orderId: "ord-deferred-4" }),
	);

	assert.deepEqual(coverage.gap, ["ord-deferred-4"]);
	const gaps = findDetailGaps(protocolMessages);
	assert.deepEqual(
		gaps.map((gap) => [gap.record_key, gap.reason]),
		[["ord-deferred-4", "retry_exhausted"]],
		"connector-local detail budget defers the next detail without arming source-pressure cooldown",
	);
	assert.equal(gaps[0]?.last_error?.class, "run_cap_deferred");
	assert.equal(
		flags.temporaryDetailFailures,
		3,
		"deferred gaps do not keep ratcheting the temporary failure count",
	);
});

test("processListOrder: total detail-attempt budget defers later details without touching the page", async () => {
	const coverage = newOrderItemsCoverage();
	const { deps, protocolMessages } = makeRecordingDeps({
		orderItemsCoverage: coverage,
	});
	const flags = { ...makeRunFlags(), detailAttempts: 999 };

	await processListOrder(
		NEVER_CALLED_PAGE,
		deps,
		flags,
		makeListOrder({ orderId: "ord-attempt-budget" }),
	);

	assert.deepEqual(coverage.gap, ["ord-attempt-budget"]);
	const gaps = findDetailGaps(protocolMessages);
	assert.deepEqual(
		gaps.map((gap) => [gap.record_key, gap.reason, gap.last_error?.class]),
		[["ord-attempt-budget", "retry_exhausted", "run_cap_deferred"]],
		"total detail budget uses a non-source-pressure retryable gap",
	);
	assert.equal(
		flags.detailAttempts,
		999,
		"budget-deferred gaps do not touch the browser or increment attempts",
	);
});

// ─── Owner-repair: detail redirect to sign-in ────────────────────────────────

// A detail request that Amazon bounces to /ap/signin means the authenticated
// session is dead. `SIGNIN_URL` matches SIGNIN_URL_RE and not DETAIL_URL_RE.
const SIGNIN_REDIRECT_URL =
	"https://www.amazon.com/ap/signin?openid.return_to=order-details";

test("processListOrder: a detail redirect to sign-in latches owner-repair and gaps stay owner-repair, not transient", async () => {
	const coverage = newOrderItemsCoverage();
	const { deps, protocolMessages } = makeRecordingDeps({
		orderItemsCoverage: coverage,
	});
	const flags = makeRunFlags();
	const page = makeDetailPageStub(NO_DETAIL_HTML, SIGNIN_REDIRECT_URL);

	await processListOrder(
		page,
		deps,
		flags,
		makeListOrder({ orderId: "ord-signin-1" }),
	);

	assert.equal(
		flags.sessionRepairRequired,
		true,
		"a sign-in redirect latches the run into owner-repair",
	);
	assert.equal(
		flags.temporaryDetailFailures,
		0,
		"a dead session is not a transient no-progress failure and must not ratchet that budget",
	);
	const gaps = findDetailGaps(protocolMessages);
	assert.equal(
		gaps.length,
		1,
		"the degraded order still carries a durable pending gap",
	);
	assert.equal(gaps[0]?.record_key, "ord-signin-1");
	assert.equal(
		gaps[0]?.last_error?.class,
		"owner_repair_required",
		"the gap carries the owner-repair class so the runtime/UI route it to reconnect, not endless retry",
	);
});

test("processListOrder: once the session is dead, later orders defer without touching the browser (no retry busywork)", async () => {
	const coverage = newOrderItemsCoverage();
	const { deps, protocolMessages } = makeRecordingDeps({
		orderItemsCoverage: coverage,
	});
	// Session already latched dead: the next detail attempt must not touch the
	// page at all (NEVER_CALLED_PAGE throws on any access).
	const flags = { ...makeRunFlags(), sessionRepairRequired: true };

	await processListOrder(
		NEVER_CALLED_PAGE,
		deps,
		flags,
		makeListOrder({ orderId: "ord-after-signin" }),
	);

	assert.deepEqual(
		coverage.gap,
		["ord-after-signin"],
		"the order is still recorded as a degraded gap",
	);
	const gaps = findDetailGaps(protocolMessages);
	assert.deepEqual(
		gaps.map((gap) => [gap.record_key, gap.reason, gap.last_error?.class]),
		[["ord-after-signin", "temporary_unavailable", "owner_repair_required"]],
		"post-session-death orders defer as owner-repair instead of hammering sign-in once per order",
	);
	assert.equal(
		flags.detailAttempts,
		0,
		"an owner-repair deferral never touches the browser or spends the budget",
	);
});

test("recoverPendingOrderItemDetailGaps: a sign-in redirect during recovery stops draining and re-defers as owner-repair", async () => {
	const { deps, emitted, protocolMessages } = makeRecordingDeps();
	const flags = makeRunFlags();
	const firstId = "111-1234567-8901234";
	const secondId = "111-1234567-8901235";
	// The recovery page stub always redirects to sign-in, so the FIRST gap trips
	// owner-repair; the SECOND gap in the same page must then defer without a
	// second browser touch.
	const result = await recoverPendingOrderItemDetailGaps(
		makeDetailPageStub(NO_DETAIL_HTML, SIGNIN_REDIRECT_URL),
		{
			capture: null,
			detailGaps: [firstId, secondId].map((orderId, i) => ({
				detail_locator: {
					kind: "amazon.order_detail",
					order_date: "2026-01-05",
					order_id: orderId,
				},
				gap_id: `gap_signin_${i}`,
				record_key: orderId,
				reference_only: true,
				status: "pending",
				stream: "order_items",
			})),
			emit: deps.emit,
			emitRecord: deps.emitRecord,
		},
		flags,
	);

	assert.equal(result.recovered, 0, "a dead session recovers nothing");
	assert.equal(
		result.stoppedWithPending,
		true,
		"recovery stops with the gaps still queued for the owner to unblock",
	);
	assert.equal(flags.sessionRepairRequired, true);
	assert.equal(
		emitted.length,
		0,
		"no order_items are emitted from a dead session",
	);
	const gaps = findDetailGaps(protocolMessages);
	assert.deepEqual(
		gaps.map((gap) => [gap.record_key, gap.last_error?.class]),
		[
			[firstId, "owner_repair_required"],
			[secondId, "owner_repair_required"],
		],
		"both gaps re-defer as owner-repair; the second never touched the browser",
	);
});

test("recoverPendingOrderItemDetailGaps: parse-missing recovery re-defers as transient no-progress", async () => {
	const { deps, emitted, protocolMessages } = makeRecordingDeps();
	const flags = makeRunFlags();
	const orderId = "111-1234567-8901299";
	const result = await recoverPendingOrderItemDetailGaps(
		makeDetailPageStub(NO_DETAIL_HTML),
		{
			capture: null,
			detailGaps: [
				{
					detail_locator: {
						kind: "amazon.order_detail",
						order_date: "2026-01-05",
						order_id: orderId,
					},
					gap_id: "gap_parse_missing_1",
					record_key: orderId,
					reference_only: true,
					status: "pending",
					stream: "order_items",
				},
			],
			emit: deps.emit,
			emitRecord: deps.emitRecord,
		},
		flags,
	);

	assert.deepEqual(result, { recovered: 0, stoppedWithPending: true });
	assert.equal(
		emitted.length,
		0,
		"no order_items are emitted from a failed detail fixture",
	);
	const gaps = findDetailGaps(protocolMessages);
	assert.deepEqual(
		gaps.map((gap) => [gap.record_key, gap.reason, gap.last_error?.class]),
		[[orderId, "temporary_unavailable", "transient_no_progress"]],
		"Amazon fixture no-progress stays connector-neutral so the runtime can escalate repeated failure",
	);
});

test("recoverPendingOrderItemDetailGaps: hydrates future Amazon order-item gaps and marks recovered", async () => {
	const { deps, emitted, protocolMessages } = makeRecordingDeps();
	const flags = makeRunFlags();
	const orderId = "111-1234567-8901234";
	const result = await recoverPendingOrderItemDetailGaps(
		makeDetailPageStub(makeDetailHtml()),
		{
			capture: null,
			detailGaps: [
				{
					detail_locator: {
						kind: "amazon.order_detail",
						order_date: "2026-01-05",
						order_id: orderId,
					},
					gap_id: "gap_recover_1",
					record_key: orderId,
					reference_only: true,
					status: "pending",
					stream: "order_items",
				},
			],
			emit: deps.emit,
			emitRecord: deps.emitRecord,
		},
		flags,
	);

	assert.deepEqual(result, { recovered: 1, stoppedWithPending: false });
	assert.ok(
		emitted.some(
			(record) =>
				record.stream === "order_items" && record.data.order_id === orderId,
		),
		"recovered detail emits order_items records",
	);
	assert.deepEqual(
		protocolMessages.find((message) => message.type === "DETAIL_GAP_RECOVERED"),
		{
			type: "DETAIL_GAP_RECOVERED",
			reference_only: true,
			gap_id: "gap_recover_1",
			stream: "order_items",
			record_key: orderId,
		},
	);
});

for (const excluded of [true, false]) {
	test(`recovery: ${excluded ? "unselected items settle" : "selected unaccepted items remain pending"}`, async () => {
		const { deps, protocolMessages } = makeRecordingDeps();
		const orderId = "111-1234567-8901234";
		let attempted = 0;
		const result = await recoverPendingOrderItemDetailGaps(
			makeDetailPageStub(makeDetailHtml()),
			{
				capture: null,
				detailGaps: [
					{
						detail_locator: {
							kind: "amazon.order_detail",
							order_date: "2026-01-05",
							order_id: orderId,
						},
						gap_id: "gap_selection",
						record_key: orderId,
						reference_only: true,
						status: "pending",
						stream: "order_items",
					},
				],
				emit: deps.emit,
				emitRecord: async () => {
					attempted += 1;
				},
				isRecordSelected: () => !excluded,
			},
			makeRunFlags(),
		);
		assert.equal(attempted > 0, !excluded);
		assert.deepEqual(result, {
			recovered: excluded ? 1 : 0,
			stoppedWithPending: !excluded,
		});
		assert.equal(
			protocolMessages.some((m) => m.type === "DETAIL_GAP_RECOVERED"),
			excluded,
		);
	});
}

test("recovery: an order whose item is always refused does not take the turn of the others", async () => {
	const refused = "111-1234567-0000001";
	const healthy = [2, 3, 4].map((n) => `111-1234567-000000${n}`);
	/** Runs the syncs as the server does: every waiting order, fewest tries first,
	 *  then the one tried longest ago. Returns what each sync stored. */
	const runSyncs = async (syncs: number, ordersPerSync?: number) => {
		let clock = 0;
		const waiting = new Map(
			[refused, ...healthy].map((id) => [id, { tries: 0, lastTry: clock++ }]),
		);
		const stored: string[][] = [];
		for (let sync = 0; sync < syncs; sync += 1) {
			const { deps, protocolMessages } = makeRecordingDeps();
			const storedNow = new Set<string>();
			await recoverPendingOrderItemDetailGaps(
				makeDetailPageStub(makeDetailHtml()),
				{
					capture: null,
					detailGaps: [...waiting]
						.sort(([, a], [, b]) => a.tries - b.tries || a.lastTry - b.lastTry)
						.map(([orderId]) => ({
							detail_locator: {
								kind: "amazon.order_detail",
								order_date: "2026-01-05",
								order_id: orderId,
							},
							gap_id: `gap_${orderId}`,
							record_key: orderId,
							reference_only: true,
							status: "pending",
							stream: "order_items",
						})),
					emit: deps.emit,
					emitRecord: async (_stream, record, options) => {
						if (record.order_id === refused) return;
						await options?.beforeEmit?.();
						storedNow.add(String(record.order_id));
					},
				},
				{
					...makeRunFlags(),
					...(ordersPerSync === undefined
						? {}
						: { maxDetailAttempts: ordersPerSync }),
				},
			);
			for (const message of protocolMessages) {
				if (message.type === "DETAIL_GAP") {
					const order = waiting.get(String(message.record_key));
					if (order) {
						order.tries += 1;
						order.lastTry = clock++;
					}
				}
				if (message.type === "DETAIL_GAP_RECOVERED")
					waiting.delete(String(message.record_key));
			}
			stored.push([...storedNow]);
		}
		assert.deepEqual([...waiting.keys()], [refused], "it stays owed");
		return stored;
	};

	assert.deepEqual(await runSyncs(1), [healthy]);
	// Two orders per sync: the refused one takes a place once, not every time.
	assert.deepEqual(await runSyncs(2, 2), [
		healthy.slice(0, 1),
		healthy.slice(1),
	]);
});

test("recoverPendingOrderItemDetailGaps: without the order's saved list card, a recovered gap does NOT mark durable known-hydrated proof", async () => {
	// Without a saved card (item-backlog.test.ts covers orders that have one),
	// the recovery path only has the gap locator's order id/date, not the
	// full list-page row (delivery status, list total, list item count) that
	// `listSurfaceFingerprint` needs. Marking known-hydrated here without a
	// real fingerprint would either always mismatch on the next forward walk
	// (useless) or fabricate a proof the connector cannot actually stand
	// behind. The next forward walk that lists this order establishes the
	// proof normally, with a real fingerprint — recovered orders are a
	// bounded, already-gapped set, so this costs at most one ordinary
	// re-fetch, not the unbounded repeat-work the fingerprint fix targets.
	const { deps } = makeRecordingDeps();
	const flags = makeRunFlags();
	const orderId = "111-1234567-8901234";

	const result = await recoverPendingOrderItemDetailGaps(
		makeDetailPageStub(makeDetailHtml()),
		{
			capture: null,
			detailGaps: [
				{
					detail_locator: {
						kind: "amazon.order_detail",
						order_date: "2026-01-05",
						order_id: orderId,
					},
					gap_id: "gap_recover_hyd",
					record_key: orderId,
					reference_only: true,
					status: "pending",
					stream: "order_items",
				},
			],
			emit: deps.emit,
			emitRecord: deps.emitRecord,
		},
		flags,
	);

	assert.equal(result.recovered, 1);
	assert.equal(
		(deps as { hydratedOrders?: Map<string, string> }).hydratedOrders,
		undefined,
		"no saved list card: nothing to fingerprint, so no durable proof",
	);
});

test("recoverPendingOrderItemDetailGaps: keeps paging recovered gaps until pending work is empty", async () => {
	const { deps, protocolMessages } = makeRecordingDeps();
	const pageRequests: number[] = [];
	const secondOrderId = "111-1234567-8901235";
	const pages: BrowserCollectContext["detailGaps"][] = [
		[
			{
				detail_locator: {
					kind: "amazon.order_detail",
					order_date: "2026-01-06",
					order_id: secondOrderId,
				},
				gap_id: "gap_recover_2",
				record_key: secondOrderId,
				reference_only: true,
				status: "pending",
				stream: "order_items",
			},
		],
		[],
	];

	const result = await recoverPendingOrderItemDetailGaps(
		makeDetailPageStub(makeDetailHtml()),
		{
			capture: null,
			detailGaps: [
				{
					detail_locator: {
						kind: "amazon.order_detail",
						order_date: "2026-01-05",
						order_id: "111-1234567-8901234",
					},
					gap_id: "gap_recover_1",
					record_key: "111-1234567-8901234",
					reference_only: true,
					status: "pending",
					stream: "order_items",
				},
			],
			emit: deps.emit,
			emitRecord: deps.emitRecord,
			requestDetailGapPage: () => {
				pageRequests.push(pageRequests.length + 1);
				return Promise.resolve(pages.shift() ?? []);
			},
		},
		makeRunFlags(),
	);

	assert.deepEqual(result, { recovered: 2, stoppedWithPending: false });
	assert.deepEqual(
		pageRequests,
		[1, 2],
		"recovery keeps requesting pages until pending work is empty",
	);
	assert.deepEqual(
		protocolMessages
			.filter((message) => message.type === "DETAIL_GAP_RECOVERED")
			.map((message) => message.record_key),
		["111-1234567-8901234", secondOrderId],
	);
});

test("recoverPendingOrderItemDetailGaps: under-specified legacy gaps are left pending, not corrupted", async () => {
	const { deps, emitted, protocolMessages } = makeRecordingDeps();
	const result = await recoverPendingOrderItemDetailGaps(
		NEVER_CALLED_PAGE,
		{
			capture: null,
			detailGaps: [
				{
					detail_locator: {
						kind: "amazon.order_detail",
						order_id: "legacy-gap-no-date",
					},
					gap_id: "gap_legacy",
					record_key: "legacy-gap-no-date",
					reference_only: true,
					status: "pending",
					stream: "order_items",
				},
			],
			emit: deps.emit,
			emitRecord: deps.emitRecord,
		},
		makeRunFlags(),
	);

	assert.deepEqual(result, { recovered: 0, stoppedWithPending: true });
	assert.equal(
		emitted.length,
		0,
		"missing order_date cannot emit valid order_items",
	);
	assert.equal(
		protocolMessages.length,
		0,
		"legacy gap remains durable instead of being falsely recovered",
	);
});

test("recoverPendingOrderItemDetailGapsBeforeForwardRun: no order_items scope skips recovery and permits forward walk", async () => {
	const { deps } = makeRecordingDeps();
	const result = await recoverPendingOrderItemDetailGapsBeforeForwardRun(
		NEVER_CALLED_PAGE,
		{
			capture: null,
			detailGaps: [
				{
					detail_locator: {
						kind: "amazon.order_detail",
						order_date: "2026-01-05",
						order_id: "111-1234567-8901234",
					},
					gap_id: "gap_recover_1",
					record_key: "111-1234567-8901234",
					reference_only: true,
					status: "pending",
					stream: "order_items",
				},
			],
			emit: deps.emit,
			emitRecord: deps.emitRecord,
		},
		makeRunFlags(),
		{ wantsItems: false },
	);

	assert.deepEqual(result, {
		recovered: 0,
		stoppedWithPending: false,
		suppressForward: false,
	});
});

test("recoverPendingOrderItemDetailGapsBeforeForwardRun: zero-budget legacy stop still permits forward walk", async () => {
	const { deps } = makeRecordingDeps();
	const result = await recoverPendingOrderItemDetailGapsBeforeForwardRun(
		NEVER_CALLED_PAGE,
		{
			capture: null,
			detailGaps: [
				{
					detail_locator: {
						kind: "amazon.order_detail",
						order_id: "legacy-gap-no-date",
					},
					gap_id: "gap_legacy",
					record_key: "legacy-gap-no-date",
					reference_only: true,
					status: "pending",
					stream: "order_items",
				},
			],
			emit: deps.emit,
			emitRecord: deps.emitRecord,
		},
		makeRunFlags(),
		{ wantsItems: true },
	);

	assert.deepEqual(result, {
		recovered: 0,
		stoppedWithPending: true,
		suppressForward: false,
	});
});

test("recoverPendingOrderItemDetailGapsBeforeForwardRun: a spent detail budget still walks the order list (only recovery-only skips it)", async () => {
	const { deps } = makeRecordingDeps();
	const orderId = "111-1234567-8901234";
	const result = await recoverPendingOrderItemDetailGapsBeforeForwardRun(
		NEVER_CALLED_PAGE,
		{
			capture: null,
			detailGaps: [
				{
					detail_locator: {
						kind: "amazon.order_detail",
						order_date: "2026-01-05",
						order_id: orderId,
					},
					gap_id: "gap_deferred",
					record_key: orderId,
					reference_only: true,
					status: "pending",
					stream: "order_items",
				},
			],
			emit: deps.emit,
			emitRecord: deps.emitRecord,
		},
		{ ...makeRunFlags(), detailAttempts: 200 },
		{ wantsItems: true },
	);

	assert.deepEqual(result, {
		recovered: 0,
		stoppedWithPending: true,
		suppressForward: false,
	});
});

test("recoverPendingOrderItemDetailGapsBeforeForwardRun: recovery-only suppresses forward walk after clean drain", async () => {
	const { deps, emitted, protocolMessages } = makeRecordingDeps();
	const orderId = "111-1234567-8901234";
	const result = await recoverPendingOrderItemDetailGapsBeforeForwardRun(
		makeDetailPageStub(makeDetailHtml()),
		{
			capture: null,
			detailGaps: [
				{
					detail_locator: {
						kind: "amazon.order_detail",
						order_date: "2026-01-05",
						order_id: orderId,
					},
					gap_id: "gap_recover_1",
					record_key: orderId,
					reference_only: true,
					status: "pending",
					stream: "order_items",
				},
			],
			emit: deps.emit,
			emitRecord: deps.emitRecord,
		},
		makeRunFlags(),
		{ recoveryOnly: true, wantsItems: true },
	);

	assert.deepEqual(result, {
		recovered: 1,
		stoppedWithPending: false,
		suppressForward: true,
	});
	assert.ok(
		emitted.some(
			(record) =>
				record.stream === "order_items" && record.data.order_id === orderId,
		),
	);
	assert.ok(
		protocolMessages.some((message) => message.type === "DETAIL_GAP_RECOVERED"),
	);
});

test("processListOrder: skipDetail records as unaccounted (required but no outcome), never touches page", async () => {
	const coverage = newOrderItemsCoverage();
	const { deps } = makeRecordingDeps({
		orderItemsCoverage: coverage,
		skipDetail: true,
	});
	await processListOrder(
		NEVER_CALLED_PAGE,
		deps,
		makeRunFlags(),
		makeListOrder({ orderId: "ord-3" }),
	);

	// Unaccounted: required but absent from hydrated and gap (per spec: required key w/o outcome defers checkpoint)
	assert.deepEqual(
		coverage.required,
		["ord-3"],
		"PDPP_AMAZON_SKIP_DETAIL: required",
	);
	assert.deepEqual(coverage.gap, [], "no gap (no retry evidence)");
	assert.deepEqual(coverage.hydrated, [], "not hydrated");
});

test("processListOrder: an unparseable order date is never counted toward order-item coverage", async () => {
	const coverage = newOrderItemsCoverage();
	const { deps } = makeRecordingDeps({
		orderItemsCoverage: coverage,
		skipDetail: true,
	});
	const processed = await processListOrder(
		NEVER_CALLED_PAGE,
		deps,
		makeRunFlags(),
		makeListOrder({ orderId: "ord-bad", orderDateRaw: "not a real date" }),
	);
	assert.equal(
		processed,
		false,
		"an unparseable row is dropped before the detail lane",
	);
	assert.deepEqual(
		coverage.required,
		[],
		"a dropped row never enters the denominator",
	);
});

test("DETAIL_COVERAGE for order_items carries only opaque order ids, never recipient/address PII", async () => {
	// The coverage key sets are order ids; recipient/address/payment fields must
	// never appear in the emitted projection. Drive a hydrated order through and
	// assert the serialized message contains the order id and none of the PII the
	// detail page also exposes.
	const coverage = newOrderItemsCoverage();
	const { deps, protocolMessages } = makeRecordingDeps({
		orderItemsCoverage: coverage,
	});
	const page = makeDetailPageStub(makeDetailHtml());
	await processListOrder(
		page,
		deps,
		makeRunFlags(),
		makeListOrder({ orderId: "111-SECRET-0001" }),
	);
	await emitOrderItemsCoverage(deps, coverage);

	const msg = findDetailCoverage(protocolMessages);
	assert.ok(msg);
	assert.ok(
		msg.required_keys.includes("111-SECRET-0001"),
		"the opaque order id is the only key",
	);
	const serialized = JSON.stringify(msg);
	assert.doesNotMatch(
		serialized,
		/Fake Name|123 Fake St|Visa ending/,
		"no recipient/address/payment in coverage",
	);
});

// ─── pending DETAIL_GAP backing for coverage gap_keys ─────────────────────
//
// The runtime treats DETAIL_COVERAGE.gap_keys as a projection only: a
// `required` key is satisfied at state-commit by a hydration, an optional skip,
// or a *durable pending DETAIL_GAP* with a matching record_key
// (assertDetailCoverageSatisfiedBeforeCommit). So an otherwise-successful run
// that degraded any order detail fails at commit unless every gap_key is backed
// by a pending DETAIL_GAP. These tests pin that backing, its emission order
// (gaps before the run-level coverage), the reference-only redacted shape, and
// that policy skips / hydrations emit no gap. The polyfill-runtime spec
// ("partially hydrated run carries gap_keys matching emitted DETAIL_GAPs")
// makes this a contract, not just an implementation detail.

test("buildOrderDetailGap: redacted reference-only pending gap on order_items, keyed by the opaque order id", () => {
	const gap = buildOrderDetailGap("111-7654321-0000001");
	assert.equal(gap.type, "DETAIL_GAP");
	assert.equal(
		gap.stream,
		"order_items",
		"the gap is on the same stream the coverage describes",
	);
	assert.equal(gap.parent_stream, "orders", "the list/parent stream is orders");
	assert.equal(
		gap.record_key,
		"111-7654321-0000001",
		"record_key is the opaque order id",
	);
	assert.equal(gap.status, "pending", "a fresh gap is pending recovery");
	assert.equal(
		gap.retryable,
		true,
		"a degraded detail fetch is retryable next run",
	);
	assert.equal(
		gap.reference_only,
		true,
		"DETAIL_GAP is a reference-only projection",
	);
	assert.equal(
		gap.reason,
		"temporary_unavailable",
		"null-detail paths are mixed → temporary, not retry_exhausted",
	);
	assert.equal(
		gap.detail_locator.kind,
		"amazon.order_detail",
		"stable redacted locator kind",
	);
	assert.equal(
		gap.detail_locator.order_id,
		"111-7654321-0000001",
		"locator carries only the opaque order id",
	);
});

test("buildOrderDetailGap: serialized gap carries only the opaque order id, no recipient/address/payment/item text", () => {
	const gap = buildOrderDetailGap("111-SECRET-0002");
	const serialized = JSON.stringify(gap);
	assert.match(serialized, /111-SECRET-0002/, "the opaque order id is present");
	// None of the PII the order-detail page exposes may ride along on the gap.
	assert.doesNotMatch(
		serialized,
		/Fake Name|123 Fake St|Visa ending|Widget|Detail-Only Item/,
		"no recipient/address/payment/item title or text in the DETAIL_GAP",
	);
});

test("every coverage gap_key is backed by exactly one pending DETAIL_GAP with the same record_key", async () => {
	const coverage = newOrderItemsCoverage();
	const { deps, protocolMessages } = makeRecordingDeps({
		orderItemsCoverage: coverage,
	});
	// Two degraded orders (null detail) and one hydrated order in the same run.
	const gapPage = makeDetailPageStub(NO_DETAIL_HTML);
	const hydratedPage = makeDetailPageStub(makeDetailHtml());
	await processListOrder(
		gapPage,
		deps,
		makeRunFlags(),
		makeListOrder({ orderId: "ord-gap-1" }),
	);
	await processListOrder(
		hydratedPage,
		deps,
		makeRunFlags(),
		makeListOrder({ orderId: "ord-ok-1" }),
	);
	await processListOrder(
		gapPage,
		deps,
		makeRunFlags(),
		makeListOrder({ orderId: "ord-gap-2" }),
	);
	await emitOrderItemsCoverage(deps, coverage);

	const cov = findDetailCoverage(protocolMessages);
	assert.ok(cov, "expected a run-level DETAIL_COVERAGE");
	assert.deepEqual(
		cov.gap_keys,
		["ord-gap-1", "ord-gap-2"],
		"coverage reports both degraded orders as gaps",
	);
	assert.deepEqual(
		cov.hydrated_keys,
		["ord-ok-1"],
		"the hydrated order is not a gap",
	);
	assert.equal(cov.considered, 3, "all three orders were considered");
	assert.equal(cov.covered, 1, "only the hydrated order counted as covered");

	const gaps = findDetailGaps(protocolMessages);
	const gapKeys = gaps.map((g) => g.record_key);
	// The runtime's assertDetailCoverageSatisfiedBeforeCommit matches gap.stream
	// === coverage.stream and gap.record_key against required_keys: every gap_key
	// must have a same-stream pending DETAIL_GAP carrying that record_key.
	const coverageStream = cov.stream;
	for (const key of cov.gap_keys ?? []) {
		const backing: DetailGap[] = gaps.filter(
			(g) =>
				g.record_key === key &&
				g.stream === coverageStream &&
				g.status === "pending",
		);
		assert.equal(
			backing.length,
			1,
			`gap_key ${key} must be backed by exactly one pending DETAIL_GAP on ${coverageStream}`,
		);
	}
	assert.deepEqual(
		gapKeys,
		["ord-gap-1", "ord-gap-2"],
		"no DETAIL_GAP for the hydrated order; one per degraded order",
	);
});

test("DETAIL_GAP messages emit before the run-level DETAIL_COVERAGE (commit-gate ordering)", async () => {
	const coverage = newOrderItemsCoverage();
	const { deps, protocolMessages } = makeRecordingDeps({
		orderItemsCoverage: coverage,
	});
	const gapPage = makeDetailPageStub(NO_DETAIL_HTML);
	await processListOrder(
		gapPage,
		deps,
		makeRunFlags(),
		makeListOrder({ orderId: "ord-gap-early" }),
	);
	await emitOrderItemsCoverage(deps, coverage);

	const gapIdx = protocolMessages.findIndex((m) => m.type === "DETAIL_GAP");
	const covIdx = protocolMessages.findIndex(
		(m) => m.type === "DETAIL_COVERAGE",
	);
	assert.notEqual(gapIdx, -1, "expected a DETAIL_GAP");
	assert.notEqual(covIdx, -1, "expected a DETAIL_COVERAGE");
	assert.ok(
		gapIdx < covIdx,
		"the pending DETAIL_GAP must precede the run-level DETAIL_COVERAGE",
	);
});

test("a fully hydrated run emits zero DETAIL_GAP messages", async () => {
	const coverage = newOrderItemsCoverage();
	const { deps, protocolMessages } = makeRecordingDeps({
		orderItemsCoverage: coverage,
	});
	const hydratedPage = makeDetailPageStub(makeDetailHtml());
	await processListOrder(
		hydratedPage,
		deps,
		makeRunFlags(),
		makeListOrder({ orderId: "ord-ok-a" }),
	);
	await processListOrder(
		hydratedPage,
		deps,
		makeRunFlags(),
		makeListOrder({ orderId: "ord-ok-b" }),
	);
	await emitOrderItemsCoverage(deps, coverage);

	assert.equal(
		findDetailGaps(protocolMessages).length,
		0,
		"no degraded detail → no DETAIL_GAP",
	);
	const cov = findDetailCoverage(protocolMessages);
	assert.ok(cov);
	assert.equal(
		cov.gap_keys,
		undefined,
		"a clean run carries no gap_keys either",
	);
});

test("discriminator: policy-deferred (unaccounted) vs attempted-failed (gap) differ in outcome set", async () => {
	// Policy-deferred: required but not in gap (unaccounted: checkpoint withheld)
	const deferred = newOrderItemsCoverage();
	const { deps: deferredDeps } = makeRecordingDeps({
		orderItemsCoverage: deferred,
		skipDetail: true,
	});
	await processListOrder(
		NEVER_CALLED_PAGE,
		deferredDeps,
		makeRunFlags(),
		makeListOrder({ orderId: "deferred-1" }),
	);
	assert.deepEqual(
		deferred.required,
		["deferred-1"],
		"policy-deferred: required",
	);
	assert.deepEqual(deferred.gap, [], "policy-deferred: not in gap");

	// Attempted-but-failed: required + gap, backed by DETAIL_GAP for recovery
	const failed = newOrderItemsCoverage();
	const { deps: failedDeps, protocolMessages: failedMsgs } = makeRecordingDeps({
		orderItemsCoverage: failed,
	});
	const failedPage = makeDetailPageStub(NO_DETAIL_HTML); // detail page will fail
	await processListOrder(
		failedPage,
		failedDeps,
		makeRunFlags(),
		makeListOrder({ orderId: "failed-1" }),
	);
	assert.deepEqual(failed.required, ["failed-1"], "attempted: required");
	assert.deepEqual(failed.gap, ["failed-1"], "attempted-failed: in gap");
	assert.ok(
		findDetailGaps(failedMsgs).some((g) => g.record_key === "failed-1"),
		"gap backed by DETAIL_GAP",
	);
});

test("policy-skipped run (PDPP_AMAZON_SKIP_DETAIL): unaccounted required defers checkpoint", async () => {
	const coverage = newOrderItemsCoverage();
	const { deps, protocolMessages } = makeRecordingDeps({
		orderItemsCoverage: coverage,
		skipDetail: true,
	});
	await processListOrder(
		NEVER_CALLED_PAGE,
		deps,
		makeRunFlags(),
		makeListOrder({ orderId: "ord-skip-a" }),
	);
	await processListOrder(
		NEVER_CALLED_PAGE,
		deps,
		makeRunFlags(),
		makeListOrder({ orderId: "ord-skip-b" }),
	);
	await emitOrderItemsCoverage(deps, coverage);

	assert.equal(
		findDetailGaps(protocolMessages).length,
		0,
		"unaccounted emit no DETAIL_GAP",
	);
	const cov = findDetailCoverage(protocolMessages);
	assert.ok(cov);
	// Per spec: unaccounted required keys (in required but absent from hydrated/gap/optional) defer the checkpoint
	assert.deepEqual(
		cov.required_keys,
		["ord-skip-a", "ord-skip-b"],
		"policy-deferred: required",
	);
	assert.equal(
		cov.gap_keys,
		undefined,
		"no gap_keys (unaccounted, not attempted)",
	);
	assert.equal(cov.optional_skip_keys, undefined);
	assert.equal(cov.considered, 2, "both orders considered");
	assert.equal(
		cov.covered,
		0,
		"zero covered (unaccounted required defers checkpoint)",
	);
});

test("a run with zero considered orders still emits a zero-required DETAIL_COVERAGE, but no DETAIL_GAP", async () => {
	const coverage = newOrderItemsCoverage();
	const { deps, protocolMessages } = makeRecordingDeps({
		orderItemsCoverage: coverage,
	});
	// No order processed: the accumulator is empty, but the year sweep still
	// ran to completion (this call site is only reached after it does), so the
	// zero denominator was genuinely measured and must be reported.
	await emitOrderItemsCoverage(deps, coverage);
	const cov = findDetailCoverage(protocolMessages);
	assert.ok(cov, "a swept-to-zero run still emits DETAIL_COVERAGE");
	assert.equal(cov.considered, 0);
	assert.equal(cov.covered, 0);
	assert.deepEqual(cov.required_keys, []);
	assert.deepEqual(cov.hydrated_keys, []);
	assert.equal(
		findDetailGaps(protocolMessages).length,
		0,
		"zero considered orders produce no gaps",
	);
});

// ─── item_count reconciliation ──────────────────────────────────────────

/**
 * `item_count` is not a provider assertion — Amazon never states a count in any
 * markup this connector reads. The number is a count of item elements parsed
 * from two surfaces, so the only reconcilable claim is the detail page's own
 * item list: every item that page showed must survive into a record. A merged
 * list SHORTER than the detail list means an item was seen and then lost.
 */
function findItemCountShortfalls(
	protocolMessages: readonly unknown[],
): Record<string, unknown>[] {
	return protocolMessages.filter(
		(m) =>
			(m as { type?: string; message?: string }).type === "PROGRESS" &&
			(m as { message?: string }).message?.startsWith("An order lists "),
	) as Record<string, unknown>[];
}

test("emitOrderAndItems: every detail-page item becoming a record reports no shortfall", async () => {
	const { deps, protocolMessages, emitted } = makeRecordingDeps();
	const detail = makeDetail({
		items: [
			makeDetailItem({ asin: "B000000001", name: "Widget A" }),
			makeDetailItem({ asin: "B000000002", name: "Widget B" }),
		],
	});
	await emitOrderAndItems(
		deps,
		makeListOrder({ items: [] }),
		detail,
		"2026-01-05",
	);

	assert.equal(emitted.filter((r) => r.stream === "order_items").length, 2);
	assert.equal(
		findItemCountShortfalls(protocolMessages).length,
		0,
		"a complete order must not report a gap",
	);
});

test("emitOrderAndItems: a detail item that never becomes a record reports a diagnostic without skipping order_items", async () => {
	// Two detail items collapse to one record because they carry the same
	// identity, so one of the items the page showed us is not in the database.
	// Before this check that loss was silent.
	const { deps, protocolMessages, emitted } = makeRecordingDeps();
	const detail = makeDetail({
		items: [
			makeDetailItem({ asin: "B000000001", name: "Widget A" }),
			makeDetailItem({ asin: "B000000001", name: "Widget A" }),
		],
	});
	const diagnosticLines: string[] = [];
	setConnectorDiagnosticSink((line) => diagnosticLines.push(line));
	try {
		await emitOrderAndItems(
			deps,
			makeListOrder({ items: [] }),
			detail,
			"2026-01-05",
		);
	} finally {
		setConnectorDiagnosticSink(undefined);
	}
	assert.deepEqual(diagnosticLines, [
		'[amazon-diagnostic] item_count_shortfall {"declared_items":2,"emitted_items":1}',
	]);
	assertUserFacingProgress(protocolMessages);

	const emittedItems = emitted.filter((r) => r.stream === "order_items").length;
	const shortfalls = findItemCountShortfalls(protocolMessages);
	assert.equal(emittedItems, 1, "the two detail rows collapsed to one record");
	assert.equal(shortfalls.length, 1, "the lost item must be surfaced");
	assert.equal(shortfalls[0]?.stream, "order_items");
	assert.equal(
		shortfalls[0]?.message,
		"An order lists 2 items but we could only save 1",
	);
	assert.equal(
		protocolMessages.filter(
			(m) => (m as { type?: string }).type === "SKIP_RESULT",
		).length,
		0,
		"a per-order issue must not mark the whole order_items stream skipped",
	);
});

test("emitOrderAndItems: no detail page means no denominator and no fabricated shortfall", async () => {
	// A 3+ item order whose list card collapsed its titles reaches here with an
	// empty list and no detail. Counting the list card as the denominator would
	// invent a gap on every such order.
	const { deps, protocolMessages } = makeRecordingDeps();
	await emitOrderAndItems(
		deps,
		makeListOrder({ items: [] }),
		null,
		"2026-01-05",
	);

	assert.equal(
		findItemCountShortfalls(protocolMessages).length,
		0,
		"an unfetched detail page is an unknown, not a proven shortfall",
	);
});

test("emitOrderAndItems: the denominator is the detail page, never the list card", async () => {
	// Pins WHICH surface supplies the claim. The list card here shows two items
	// that dedupe to one record — a merge outcome, not a loss, because the list
	// card is not an authority on how many items an order has. Only the detail
	// page's own item list is a claim worth holding the connector to; falling
	// back to the list card manufactures a gap out of ordinary deduplication.
	const { deps, protocolMessages, emitted } = makeRecordingDeps();
	const listOrder = makeListOrder({
		items: [
			{ asin: "B000000001", name: "Widget A", url: null },
			{ asin: "B000000001", name: "Widget A", url: null },
		],
	});
	await emitOrderAndItems(deps, listOrder, null, "2026-01-05");

	assert.equal(
		emitted.filter((r) => r.stream === "order_items").length,
		1,
		"the duplicate list rows collapse",
	);
	assert.equal(
		findItemCountShortfalls(protocolMessages).length,
		0,
		"the list card is not a provider claim, so its count must not become a denominator",
	);
});

test("emitOrderAndItems: items out of scope suppress the reconciliation entirely", async () => {
	const { deps, protocolMessages } = makeRecordingDeps({ wantsItems: false });
	const detail = makeDetail({
		items: [
			makeDetailItem({ asin: "B000000001" }),
			makeDetailItem({ asin: "B000000001" }),
		],
	});
	await emitOrderAndItems(
		deps,
		makeListOrder({ items: [] }),
		detail,
		"2026-01-05",
	);

	assert.equal(
		findItemCountShortfalls(protocolMessages).length,
		0,
		"a stream nobody asked for cannot report a gap against records it never tried to emit",
	);
});

// ─── Page-ceiling honesty (PAGE_LIMIT) ────────────────────────────────────
//
// `runYear` has two exits: the year genuinely ran out of orders
// (`orders.length === 0`) and the `PAGE_LIMIT` blast-radius ceiling. Only the
// first one means "this year is complete". Conflating them is uniquely
// dangerous on Amazon because year state feeds a freeze-once-stable policy:
// a capped prefix reproduces the SAME order_count every run, so `stableCount`
// goes true on the next run and a past year is frozen — and `collect()` skips
// frozen years entirely, making the untraversed tail unreachable forever.

test("applyYearCompletionState: a page-ceiling-truncated year is never recorded, so it can never freeze", async () => {
	const newYearsState: YearsCursor = {};
	const progressCalls: string[] = [];
	const progress = ((message: string): Promise<void> => {
		progressCalls.push(message);
		return Promise.resolve();
	}) as unknown as BrowserCollectContext["progress"];

	// The second run of a truncated year: prior state holds the SAME capped
	// count this run produced. That equality is exactly what `stableCount`
	// tests, so an unguarded implementation freezes the year here.
	const diagnosticLines: string[] = [];
	setConnectorDiagnosticSink((line) => diagnosticLines.push(line));
	try {
		await applyYearCompletionState({
			emittedAt: "2026-06-01T12:00:00.000Z",
			newYearsState,
			prior: {
				frozen: false,
				last_scraped: "2026-01-01T00:00:00.000Z",
				order_count: 500,
			},
			progress,
			truncated: true,
			unparseableDateCount: 0,
			year: 2024,
			yearOrderCount: 500,
		});
	} finally {
		setConnectorDiagnosticSink(undefined);
	}
	assert.equal(diagnosticLines.length, 1);
	assert.match(
		diagnosticLines[0] ?? "",
		/^\[amazon-diagnostic\] year_cursor_not_advanced \{"year":2024,"reason":"page_limit","page_limit":\d+,"orders_seen":500\}$/,
	);
	assertUserFacingProgress(
		progressCalls.map((message) => ({ type: "PROGRESS", message })),
	);

	assert.deepEqual(
		newYearsState,
		{},
		"a truncated year must not be written to year state at all — writing it is what lets the " +
			"freeze-once-stable policy mark a partially-scanned past year complete forever",
	);
	assert.ok(
		progressCalls.some((m) =>
			m.includes(
				"stopped after 50 pages of orders; some orders from this year were not read",
			),
		),
		`the owner must be told the year stopped early; got ${JSON.stringify(progressCalls)}`,
	);
});

test("applyYearCompletionState: an honest (untruncated) stable past year still freezes", async () => {
	// The guard against over-correcting: freeze-once-stable is a real
	// optimization and must survive for years that genuinely completed.
	const newYearsState: YearsCursor = {};
	const progress = ((): Promise<void> =>
		Promise.resolve()) as unknown as BrowserCollectContext["progress"];

	await applyYearCompletionState({
		emittedAt: "2026-06-01T12:00:00.000Z",
		newYearsState,
		prior: {
			frozen: false,
			last_scraped: "2026-01-01T00:00:00.000Z",
			order_count: 312,
		},
		progress,
		truncated: false,
		unparseableDateCount: 0,
		year: 2024,
		yearOrderCount: 312,
	});

	const recorded = newYearsState["2024"] as
		| { frozen: boolean; last_scraped: string; order_count: number }
		| undefined;
	assert.equal(recorded?.order_count, 312, "an honest year is still recorded");
	assert.equal(
		recorded?.last_scraped,
		"2026-06-01T12:00:00.000Z",
		"last_scraped is the run's clock, so a replay writes the same STATE",
	);
	assert.equal(
		recorded?.frozen,
		true,
		"an honest, stable, past year still freezes — the optimization is preserved",
	);
});

// ─── Current-year forward walk (multi-page) ───────────────────────────────
//
// A 2026-08-23 report claimed a live run against a year holding many more
// orders than were stored recorded collection_facts of
// covered:2/considered:2 and committed the checkpoint anyway, contradicting a
// captured page (`orders-list-current-year-ten-orders.html`, structurally
// modeled on a real 2026 capture whose PII has been replaced) that the
// connector's own `parseOrdersListDom` parses into 10 valid orders.
//
// This drives `scrapeListPage` the same way `runYear`'s forward loop does:
// page 1 (startIndex=0) returns the ten orders, page 2 (startIndex=10) is the
// natural end of pagination (no more cards). If the walk logic itself were
// the defect, this test would see fewer than 10 orders from page 1, or would
// need something other than genuine pagination exhaustion to stop. It does
// not: `scrapeListPage` and the loop shape in `runYear` both faithfully
// surface every order the page contains.

const AMAZON_CURRENT_YEAR_TEN_ORDERS_FIXTURE = new URL(
	"./__fixtures__/orders-list-current-year-ten-orders.html",
	import.meta.url,
);

function makeListPageStub(html: string): Page {
	return Object.assign({} as Page, {
		content: (): Promise<string> => Promise.resolve(html),
		goto: (): Promise<null> => Promise.resolve(null),
		locator: (): { first: () => { waitFor: () => Promise<null> } } => ({
			first: () => ({ waitFor: (): Promise<null> => Promise.resolve(null) }),
		}),
	});
}

test("scrapeListPage: a current-year page with ten orders yields all ten, not a truncated subset", async () => {
	const html = readFileSync(AMAZON_CURRENT_YEAR_TEN_ORDERS_FIXTURE, "utf8");
	const messages: EmittedMessage[] = [];
	const { orders } = await scrapeListPage(
		makeListPageStub(html),
		null,
		2026,
		0,
		(message) => {
			messages.push(message);
			return Promise.resolve();
		},
	);

	assert.equal(
		orders.length,
		10,
		"every order card on the page must be walked, not just the first two",
	);
	assert.deepEqual(
		orders.map((o) => o.orderId),
		[
			"111-0000001-0000001",
			"111-0000002-0000002",
			"111-0000003-0000003",
			"111-0000004-0000004",
			"111-0000005-0000005",
			"111-0000006-0000006",
			"111-0000007-0000007",
			"111-0000008-0000008",
			"111-0000009-0000009",
			"111-0000010-0000010",
		],
	);
	assert.equal(
		messages.some((message) => message.type === "SKIP_RESULT"),
		false,
		"a fully-parseable page must not report any diagnostic loss",
	);
});

test("scrapeListPage: the forward walk's natural stopping page (no more cards) is ordinary pagination exhaustion, not a truncation", async () => {
	// Models what `runYear` calls next after the ten-order page above: the
	// SAME year at startIndex=10, where Amazon's own list genuinely has no
	// more orders and says "0 orders". It must be a silent end — never the
	// `amazon_empty_history_after_prior_orders` guard, which is scoped to
	// `startIndex === 0` only (a later page coming back empty is ordinary
	// exhaustion of a year that plainly did yield orders this run, not a claim
	// that the year is empty). This pins that boundary so a future change to
	// this walk cannot reopen the hole 6f9143f58 closed.
	const emptyHtml =
		'<html><body><span class="num-orders">0 orders</span><div id="ordersContainer"></div></body></html>';
	const messages: EmittedMessage[] = [];
	const page = Object.assign({} as Page, {
		content: (): Promise<string> => Promise.resolve(emptyHtml),
		evaluate: (): Promise<ListPageDiagnostics> =>
			Promise.resolve(
				makeEmptyPageDiagnostics({
					order_cards: 0,
					any_card: 0,
					any_order_header: 0,
					no_orders_text: "true",
				}),
			),
		goto: (): Promise<null> => Promise.resolve(null),
		locator: (): { first: () => { waitFor: () => Promise<null> } } => ({
			first: () => ({ waitFor: (): Promise<null> => Promise.resolve(null) }),
		}),
	});

	const { orders } = await scrapeListPage(
		page,
		null,
		2026,
		10,
		(message) => {
			messages.push(message);
			return Promise.resolve();
		},
		{ hasPriorOrders: true },
	);

	assert.deepEqual(orders, [], "pagination exhaustion yields no orders");
	assert.deepEqual(
		messages,
		[],
		"ordinary pagination exhaustion is a silent, expected terminal state",
	);
});

// ─── collectAmazonProfile ────────────────────────────────────────────────

test("collectAmazonProfile: emits a profile record parsed from the current page and reports full coverage", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const page = {
		content: (): Promise<string> =>
			Promise.resolve(
				'<html><body><div id="nav-link-accountList"><span class="nav-line-1">Hello, Jane Doe</span></div><div id="nav-prime-menu">Your Prime</div></body></html>',
			),
	};

	await collectAmazonProfile(page, {
		emit: harness.emit,
		emitRecord: harness.emitRecord,
	});

	assert.deepEqual(harness.emitted, [
		{
			stream: "profile",
			data: {
				id: "me",
				name: "Jane Doe",
				is_prime: true,
				postal_code: null,
				store: "amazon.com",
			},
		},
	]);
	const coverage = harness.protocolMessages.find(
		(m) => m.type === "DETAIL_COVERAGE",
	);
	assert.ok(coverage);
	if (coverage?.type === "DETAIL_COVERAGE") {
		assert.equal(coverage.considered, 1);
		assert.equal(coverage.covered, 1);
	}
});

test("collectAmazonProfile: a page-read failure emits SKIP_RESULT with zero coverage, not a thrown error", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const page = {
		content: (): Promise<string> => Promise.reject(new Error("boom")),
	};

	await collectAmazonProfile(page, {
		emit: harness.emit,
		emitRecord: harness.emitRecord,
	});

	assert.equal(harness.emitted.length, 0);
	const skip = harness.protocolMessages.find((m) => m.type === "SKIP_RESULT");
	assert.ok(skip);
	if (skip?.type === "SKIP_RESULT") {
		assert.equal(skip.stream, "profile");
		assert.equal(skip.reason, "profile_page_read_failed");
	}
	const coverage = harness.protocolMessages.find(
		(m) => m.type === "DETAIL_COVERAGE",
	);
	assert.ok(coverage);
	if (coverage?.type === "DETAIL_COVERAGE") {
		assert.equal(coverage.considered, 1);
		assert.equal(coverage.covered, 0);
	}
});

// ── Item prices: re-reading orders hydrated before the price fields ─────
//
// Before item prices were corrected, the Whole Foods in-store ("fopo") and
// grocery ("ufpo") detail pages produced wrong unit prices and counts. State
// does not say which page shape an order came from, so an order hydrated
// before the change is re-read once only when its list card reads as Whole
// Foods or grocery; ordinary orders keep their evidence.

const WHOLE_FOODS_CARD = {
	deliveryStatus: "Purchased at Whole Foods Market",
	items: [
		{
			asin: "B01FOPO001",
			name: "Fictional Market Apples",
			url: "https://www.amazon.com/dp/B01FOPO001",
		},
	],
};

test("processListOrder: an order hydrated before item prices were corrected, from a Whole Foods card, is read once more into its existing ids", async () => {
	const listOrder = makeListOrder({
		orderId: "ord-fopo-old",
		...WHOLE_FOODS_CARD,
	});
	const emittedAt = "2026-04-22T12:00:00.000Z";
	const legacyEvidence = listSurfaceFingerprint(
		listOrder,
		orderDateFor(listOrder),
		emittedAt,
	);
	const hydratedOrders = new Map([["ord-fopo-old", legacyEvidence]]);
	const coverage = newOrderItemsCoverage();
	const { deps, emitted } = makeRecordingDeps({
		emittedAt,
		hydratedOrders,
		orderItemsCoverage: coverage,
	});
	const page = makeDetailPageStub(
		readFileSync(AMAZON_FOPO_DETAIL_FIXTURE, "utf8"),
		"https://www.amazon.com/fopo/order-details/ref=ppx_hzod_rd_dt_b_fresh_fopo_rd?_encoding=UTF8&orderID=fixture",
	);

	await processListOrder(page, deps, makeRunFlags(), listOrder);

	const apples = emitted.find(
		(r) => r.stream === "order_items" && r.data.asin === "B01FOPO001",
	);
	assert.ok(apples, "the order is read again");
	assert.equal(
		apples.data.id,
		"ord-fopo-old|B01FOPO001",
		"into its existing id",
	);
	assert.equal(apples.data.quantity, 1);
	assert.equal(apples.data.weight_quantity, 1.5);
	assert.equal(apples.data.unit_price, null);
	assert.deepEqual(coverage.hydrated, ["ord-fopo-old"]);

	// Hydrated under the current parser now: the next run leaves it alone.
	const second = makeRecordingDeps({
		emittedAt,
		hydratedOrders,
		orderItemsCoverage: newOrderItemsCoverage(),
	});
	await processListOrder(
		NEVER_CALLED_PAGE,
		second.deps,
		makeRunFlags(),
		listOrder,
	);
	assert.deepEqual(second.emitted, []);
});

test("processListOrder: an ordinary order hydrated before item prices were corrected is not read again", async () => {
	const listOrder = makeListOrder({ orderId: "ord-regular-old" });
	const emittedAt = "2026-04-22T12:00:00.000Z";
	const hydratedOrders = new Map([
		[
			"ord-regular-old",
			listSurfaceFingerprint(listOrder, orderDateFor(listOrder), emittedAt),
		],
	]);
	const { deps, emitted } = makeRecordingDeps({
		emittedAt,
		hydratedOrders,
		orderItemsCoverage: newOrderItemsCoverage(),
	});
	await processListOrder(NEVER_CALLED_PAGE, deps, makeRunFlags(), listOrder);
	assert.deepEqual(emitted, []);
});

test("reopenYearsForItemPriceReplay: an old frozen year is listed again once, and only while older evidence exists", () => {
	const years = {
		"2019": {
			frozen: true,
			last_scraped: "2024-01-01T00:00:00Z",
			order_count: 12,
		},
		"2024": {
			frozen: false,
			last_scraped: "2026-12-01T00:00:00Z",
			order_count: 3,
		},
	};
	const older = new Map([["ord-1", "fp-old"]]);
	const reopened = reopenYearsForItemPriceReplay(years, older, undefined);
	assert.deepEqual(reopened.reopened.sort(), [2019, 2024]);
	assert.equal(reopened.years["2019"]?.frozen, false);
	assert.equal(reopened.years["2019"]?.last_scraped, "");
	assert.equal(
		reopened.years["2019"]?.order_count,
		12,
		"the count that proves the year has orders is kept",
	);
	// a cursor already under the current epoch is left alone
	assert.deepEqual(
		reopenYearsForItemPriceReplay(years, older, ITEM_PRICE_EPOCH).reopened,
		[],
	);
	// no older evidence at all: nothing to replay
	const current = new Map([["ord-1", encodeHydrationEvidence("fp")]]);
	assert.deepEqual(
		reopenYearsForItemPriceReplay(years, current, undefined).reopened,
		[],
	);
	assert.deepEqual(decodeHydrationEvidence(encodeHydrationEvidence("fp")), {
		currentEpoch: true,
		fingerprint: "fp",
	});
});
