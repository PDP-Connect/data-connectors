// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import type { EmittedMessage } from "@pdpp/connector-protocol";
import type { Page } from "playwright";
import {
	type BrowserCollectContext,
	itemNotRead,
	type StreamFailureOptions,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	type EmittedRecord,
	makeRecordingEmit,
	skipPoliteDelays,
} from "../../packages/polyfill-connectors/src/test-harness.ts";
import { collectProfile, hebConnector } from "./index.ts";
import { parseCurrencyCents, parseDetailQuantity } from "./parsers.ts";
import { validateRecord } from "./schemas.ts";

test("detail quantity prefers the structured actual amount when both labels exist", () => {
	assert.equal(parseDetailQuantity("Quantity: 4\nQty: 1.25 of 4"), 1.25);
});

test("currency conversion distinguishes missing prices from zero and accepts grouped amounts", () => {
	assert.equal(parseCurrencyCents("Unavailable"), null);
	assert.equal(parseCurrencyCents("$0.00"), 0);
	assert.equal(parseCurrencyCents("$2 345.60"), 234_560);
});

// Pacing pauses are anti-bot courtesy that these tests do not assert on, so
// they fire on the next tick instead of sleeping.
after(skipPoliteDelays());

const FIXTURES_DIR = join(
	dirname(fileURLToPath(import.meta.url)),
	"__fixtures__",
);

const EMITTED_AT = "2026-10-05T12:00:00.000Z";

test("profile navigation failure does not expose browser diagnostics", async () => {
	const diagnostic = "Navigation failed: profile-fixture@example.invalid";
	const page = {
		goto: async () => {
			throw new Error(diagnostic);
		},
	} as unknown as Page;
	const messages: EmittedMessage[] = [];
	await collectProfile(page, {
		emit: async (message) => {
			messages.push(message);
		},
		emitRecord: async () => {
			throw new Error("unexpected record");
		},
		emittedAt: EMITTED_AT,
		reportStreamFailure: async () => {
			throw new Error("unexpected failure");
		},
		waitForHydration: async () => {
			throw new Error("unexpected hydration");
		},
	});
	assert.deepEqual(messages, [
		{
			type: "SKIP_RESULT",
			stream: "profile",
			reason: "profile_navigation_failed",
			recovery_hint: { action: "retry_by_runtime", retryable: true },
			message: "H-E-B profile page navigation failed.",
		},
	]);
});

function fixture(name: string): string {
	return readFileSync(join(FIXTURES_DIR, name), "utf8");
}

function onePageOrdersList(): string {
	return fixture("orders-list.html").replace(
		/<li><a data-qe-id="paginationListNum" aria-current="false" href="\/my-account\/your-orders\?page=2">2<\/a><\/li>\s*<li><a data-qe-id="paginationListNum" aria-current="false" href="\/my-account\/your-orders\?page=3">3<\/a><\/li>/,
		"",
	);
}

/** One page whose every order declares a single item, matching the one
 *  Widget row the detail stub renders. */
function singleItemOrdersList(): string {
	return onePageOrdersList().replace(
		/<!-- -->\d+<!-- --> <!-- -->items/g,
		"<!-- -->1<!-- --> <!-- -->items",
	);
}

function findMessages<T extends EmittedMessage["type"]>(
	messages: readonly EmittedMessage[],
	type: T,
): Extract<EmittedMessage, { type: T }>[] {
	return messages.filter(
		(message): message is Extract<EmittedMessage, { type: T }> =>
			message.type === type,
	);
}

const WIDGET_ROW = {
	html: '<li data-qe-id="itemRow" data-index="0"><a data-qe-id="itemRowDetailsName" href="/product-detail/widget/500">Widget</a></li>',
	key: "position:data-index=0",
	unitCount: 1,
};

function makeCollectPage(routes: {
	detailHtml?: string;
	failProductNavigation?: boolean;
	listHtml: string;
	profileHtml?: string;
	responseSucceeded?: boolean;
	/** Overrides `listHtml` per `?page=N`, for multi-page order history. */
	listHtmlForPage?: (pageNum: number) => string;
	productHtml?: string;
	/** Collects every URL the page is sent to, in order. */
	visits?: string[];
}): Page {
	let currentUrl = "about:blank";
	let currentHtml = routes.listHtml;
	return new Proxy(
		{},
		{
			get(_target, prop): unknown {
				if (prop === "goto") {
					return (url: string): Promise<unknown> => {
						routes.visits?.push(url);
						if (
							routes.failProductNavigation &&
							url.includes("/product-detail/")
						) {
							return Promise.reject(new Error("net::ERR_CONNECTION_RESET"));
						}
						currentUrl = url;
						if (url.includes("/my-account/order-history/")) {
							currentHtml = routes.detailHtml ?? "";
						} else if (url.includes("/product-detail/")) {
							currentHtml =
								routes.productHtml ??
								"<main><div><h3>Nutrition Facts</h3><ul><li>Calories 0</li></ul></div></main>";
						} else if (url.includes("/my-account/your-orders")) {
							const requestedPage = /page=(\d+)/.exec(url)?.[1];
							currentHtml =
								routes.listHtmlForPage?.(
									requestedPage ? Number(requestedPage) : 1,
								) ?? routes.listHtml;
						} else {
							currentHtml = routes.profileHtml ?? "";
						}
						return Promise.resolve({
							ok: () => routes.responseSucceeded ?? true,
						});
					};
				}
				if (prop === "waitForSelector") {
					return (): Promise<null> =>
						Promise.reject(new Error("selector timeout"));
				}
				if (prop === "waitForTimeout") {
					return (): Promise<void> => Promise.resolve();
				}
				if (prop === "content") {
					return (): Promise<string> => Promise.resolve(currentHtml);
				}
				if (prop === "url") {
					return (): string => currentUrl;
				}
				if (prop === "evaluate") {
					return (): Promise<unknown> => {
						const rows = currentHtml.includes('data-qe-id="itemRowDetailsName"')
							? [WIDGET_ROW]
							: [];
						return Promise.resolve({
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
						});
					};
				}
				throw new Error(`unexpected page.${String(prop)} in collect test stub`);
			},
		},
	) as Page;
}

type TestContext = BrowserCollectContext & {
	emitted: EmittedRecord[];
	protocolMessages: EmittedMessage[];
	reportedStreamFailures: Extract<EmittedMessage, { type: "SKIP_RESULT" }>[];
};

function makeContext(
	streams: readonly string[],
	page: Page,
	overrides: Partial<BrowserCollectContext> = {},
): TestContext {
	const harness = makeRecordingEmit(validateRecord);
	const reportedStreamFailures: Extract<
		EmittedMessage,
		{ type: "SKIP_RESULT" }
	>[] = [];
	const ctx = {
		context: {},
		detailGaps: [],
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		emittedAt: EMITTED_AT,
		page,
		progress: (): Promise<void> => Promise.resolve(),
		emitted: harness.emitted,
		protocolMessages: harness.protocolMessages,
		collectionMode: "incremental",
		recoveryOnly: false,
		reportedStreamFailures,
		reportStreamFailure: async (
			stream: string,
			message: string,
			options: StreamFailureOptions = {},
		): Promise<void> => {
			// The same SKIP_RESULT the runtime's reportStreamFailure emits.
			const skip: Extract<EmittedMessage, { type: "SKIP_RESULT" }> = {
				type: "SKIP_RESULT",
				stream,
				reason: "stream_collection_failed",
				message,
				recovery_hint: options.recoveryHint ?? {
					action: "retry_by_runtime",
					retryable: options.retryable === true,
				},
				...(options.diagnostics === undefined
					? {}
					: { diagnostics: options.diagnostics }),
			};
			reportedStreamFailures.push(skip);
			await harness.emit(skip);
		},
		requestDetailGapPage: (): Promise<[]> => Promise.resolve([]),
		requested: new Map(streams.map((name) => [name, { name }])),
		scope: {
			streams: streams.map((name) => ({ name })),
		},
		sendInteraction: (): Promise<never> =>
			Promise.reject(new Error("sendInteraction should not be called")),
		state: {},
		...overrides,
	} satisfies Record<string, unknown> & {
		emitted: EmittedRecord[];
		protocolMessages: EmittedMessage[];
		reportedStreamFailures: Extract<EmittedMessage, { type: "SKIP_RESULT" }>[];
	};
	return ctx as unknown as TestContext;
}

function assertPartial(ctx: TestContext): void {
	assert.equal(findMessages(ctx.protocolMessages, "STATE").length, 0);
	assert.equal(findMessages(ctx.protocolMessages, "DETAIL_COVERAGE").length, 0);
	assert.equal(
		findMessages(ctx.protocolMessages, "DETAIL_GAP_RECOVERED").length,
		0,
	);
	const skips = findMessages(ctx.protocolMessages, "SKIP_RESULT").filter(
		(s) => s.reason === "inventory_not_proven_complete",
	);
	for (const stream of ctx.scope?.streams ?? []) {
		assert.ok(
			skips.some(
				(skip) =>
					skip.stream === stream.name &&
					typeof skip.recovery_hint === "object" &&
					skip.recovery_hint.action === "retry_by_runtime" &&
					skip.recovery_hint.retryable,
			),
			stream.name,
		);
	}
	assert.equal(
		ctx.reportedStreamFailures.length,
		0,
		"unproven inventory is a retryable skip, not a fabricated stream failure",
	);
}

test("collect: nutrition-only keeps owner-unbound empty-renderer results partial", async () => {
	const page = makeCollectPage({
		listHtml: fixture("orders-list-no-past-orders.html"),
	});
	const ctx = makeContext(["nutrition"], page);

	await hebConnector.collect(ctx);
	assertPartial(ctx);
});

test("collect: missing order-list evidence reports retryable inventory skip for requested dependent streams", async () => {
	const page = makeCollectPage({
		listHtml: "<html><body><main><h1>Your orders</h1></main></body></html>",
	});
	const ctx = makeContext(["orders", "order_items", "nutrition"], page);

	await assert.doesNotReject(
		() => hebConnector.collect(ctx),
		"unprovable enumeration must report stream failure instead of a generic thrown error",
	);

	assertPartial(ctx);
});

test("collect: nutrition detail coverage gaps report stream_collection_failed and do not emit nutrition STATE", async () => {
	const page = makeCollectPage({
		listHtml: onePageOrdersList(),
	});
	const ctx = makeContext(["order_items", "nutrition"], page, {
		detailGaps: [
			{
				gap_id: "gap_unrecoverable",
				record_key: "HEB0000000000",
				reference_only: true,
				status: "pending",
				stream: "order_items",
			},
		],
		recoveryOnly: true,
	});

	await hebConnector.collect(ctx);
	assertPartial(ctx);
});

test("collect: unresolved prior detail gaps fail the nutrition coverage gate after a verified empty scan", async () => {
	const ctx = makeContext(
		["order_items", "nutrition"],
		makeCollectPage({ listHtml: fixture("orders-list-no-past-orders.html") }),
		{
			detailGaps: [
				{
					gap_id: "gap_unrecoverable",
					record_key: "HEB0000000000",
					reference_only: true,
					status: "pending",
					stream: "order_items",
				},
			],
		},
	);
	await hebConnector.collect(ctx);
	assertPartial(ctx);
});
test("collect: nutrition-only missing list evidence fails only the requested stream", async () => {
	const ctx = makeContext(
		["nutrition"],
		makeCollectPage({ listHtml: "<html><body></body></html>" }),
	);
	await assert.doesNotReject(
		() => hebConnector.collect(ctx),
		"unprovable enumeration must report stream failure instead of a generic thrown error",
	);
	assertPartial(ctx);
});

const WIDGET_DETAIL_HTML = `<html><body><main><ul>
  <li data-qe-id="itemRow">
    <a data-qe-id="itemRowDetailsName" href="/product-detail/widget/500">Widget</a>
    <span data-qe-id="checkoutItemPrice">$10.00</span>
    <span data-qe-id="orderItemQty">Qty: 1</span>
  </li>
</ul></main></body></html>`;

test("collect: nutrition-only with products emits nutrition records without STATE, no unrequested streams", async () => {
	const ctx = makeContext(
		["nutrition"],
		makeCollectPage({
			detailHtml: WIDGET_DETAIL_HTML,
			listHtml: singleItemOrdersList(),
		}),
	);

	await hebConnector.collect(ctx);
	assertPartial(ctx);
	assert.deepEqual(
		ctx.emitted.map((record) => record.stream),
		["nutrition"],
	);
});

for (const [label, field, amount, expected] of [
	["Calcium", "calcium_mg", "100 mg", 100],
	["Includes Added Sugars", "added_sugar_g", "0 g", 0],
	["Cholesterol", "cholesterol_mg", "5 mg", 5],
	["Saturated Fat", "saturated_fat_g", "1 g", 1],
	["Trans Fat", "trans_fat_g", "0 g", 0],
	["Iron", "iron_mg", "2 mg", 2],
	["Potassium", "potassium_mg", "50 mg", 50],
	["Vitamin D", "vitamin_d_mcg", "3 mcg", 3],
] as const) {
	test(`collect: ${label}-only nutrition survives without proving inventory complete`, async () => {
		const ctx = makeContext(
			["nutrition"],
			makeCollectPage({
				detailHtml: WIDGET_DETAIL_HTML,
				listHtml: singleItemOrdersList(),
				productHtml: `<main><div><h3>Nutrition Facts</h3><ul><li><span>${label}</span><ul><li>${amount}</li></ul></li></ul></div></main>`,
			}),
		);
		await hebConnector.collect(ctx);
		assertPartial(ctx);
		assert.deepEqual(
			ctx.emitted.map((record) => record.stream),
			["nutrition"],
		);
		const record = ctx.emitted[0] as {
			stream: string;
			data: Record<string, unknown>;
		};
		assert.equal(record.data[field], expected);
		assert.equal(record.data.source, "heb_product_page");
		assert.equal(record.data.calories, null);
	});
}

test("collect: a truly empty nutrition panel stays unemitted and retryable", async () => {
	const ctx = makeContext(
		["nutrition"],
		makeCollectPage({
			detailHtml: WIDGET_DETAIL_HTML,
			listHtml: singleItemOrdersList(),
			productHtml: "<main><div><h3>Nutrition Facts</h3><ul></ul></div></main>",
		}),
	);
	await hebConnector.collect(ctx);
	assertPartial(ctx);
	assert.equal(ctx.emitted.length, 0);
});

test("collect: a product page that fails to load is a failed nutrition read and withholds the completion STATE", async () => {
	const ctx = makeContext(
		["nutrition"],
		makeCollectPage({
			detailHtml: WIDGET_DETAIL_HTML,
			failProductNavigation: true,
			listHtml: singleItemOrdersList(),
		}),
	);

	await hebConnector.collect(ctx);
	assert.equal(findMessages(ctx.protocolMessages, "STATE").length, 0);
	assert.deepEqual(findMessages(ctx.protocolMessages, "SKIP_RESULT"), [
		{
			type: "SKIP_RESULT",
			stream: "nutrition",
			reason: "stream_collection_failed",
			message:
				"An H-E-B product page did not load, so its nutrition facts were not read.",
			recovery_hint: { action: "retry_by_runtime", retryable: true },
			diagnostics: { source_reason: "nutrition_navigation_failed" },
		},
		{
			// The order list itself is still unproven, so nutrition coverage is.
			type: "SKIP_RESULT",
			stream: "nutrition",
			reason: "inventory_not_proven_complete",
			recovery_hint: { action: "retry_by_runtime", retryable: true },
			message:
				"Valid H-E-B records were retained, but source evidence did not prove this inventory complete.",
		},
	]);
	assert.equal(ctx.reportedStreamFailures.length, 1);
});

test("collect: a failure that is not an enumeration-end problem keeps its own failure meaning", async () => {
	const ctx = makeContext(
		["nutrition"],
		makeCollectPage({
			detailHtml: WIDGET_DETAIL_HTML,
			listHtml: singleItemOrdersList(),
		}),
		{
			progress: (): Promise<void> => Promise.reject(new Error("boom")),
		},
	);

	await assert.rejects(() => hebConnector.collect(ctx), /boom/);
	assert.equal(ctx.reportedStreamFailures.length, 0);
});

/** One order per page, `maxPage` pages advertised in H-E-B's pagination nav.
 *  `dateForPage` supplies each order's date text. */
function pagedOrdersList(
	pageNum: number,
	maxPage: number,
	dateForPage: (pageNum: number) => string,
): string {
	const nav = `<nav aria-label="Pagination"><a href="?page=1">1</a><a href="?page=${maxPage}">${maxPage}</a></nav>`;
	const id = `HEB${String(2_000_000_000 + pageNum)}`;
	return `<html><body><main>
      <a href="/my-account/order-history/${id}">${dateForPage(pageNum)} $10.00, 1 items</a>
      ${nav}
    </main></body></html>`;
}

/** Make every `setTimeout` fire on the next microtask so a many-page walk does
 *  not wait out its polite delays. Returns the restore function. */
function collapseTimers(): () => void {
	const original = globalThis.setTimeout;
	globalThis.setTimeout = ((callback: () => void) => {
		queueMicrotask(callback);
		return 0;
	}) as unknown as typeof setTimeout;
	return () => {
		globalThis.setTimeout = original;
	};
}

const PENDING_ORDER_ITEMS_GAP = {
	gap_id: "gap_pending_items",
	record_key: "HEB0000000000",
	reference_only: true,
	status: "pending",
	stream: "order_items",
} as const;

test("collect: nutrition-only run does not complete over a pending order_items gap", async () => {
	const ctx = makeContext(
		["nutrition"],
		makeCollectPage({ listHtml: fixture("orders-list-no-past-orders.html") }),
		{ detailGaps: [PENDING_ORDER_ITEMS_GAP] },
	);

	await hebConnector.collect(ctx);
	assertPartial(ctx);
});

test("collect: nutrition-only run still needs source evidence when only another stream's gap is pending", async () => {
	const ctx = makeContext(
		["nutrition"],
		makeCollectPage({ listHtml: fixture("orders-list-no-past-orders.html") }),
		{
			detailGaps: [{ ...PENDING_ORDER_ITEMS_GAP, stream: "orders" }],
		},
	);

	await hebConnector.collect(ctx);
	assertPartial(ctx);
});

test("collect: nutrition remains partial when the last advertised page is also older than the resume boundary", async () => {
	const dateForPage = (pageNum: number): string =>
		pageNum === 1 ? "Jul 1, 2026" : "Jan 5, 2026";
	const ctx = makeContext(
		["nutrition"],
		makeCollectPage({
			detailHtml: WIDGET_DETAIL_HTML,
			listHtml: "",
			listHtmlForPage: (pageNum) => pagedOrdersList(pageNum, 2, dateForPage),
		}),
		// The checkpoint a previous healthy run of this account emitted.
		{
			state: {
				orders: { checkpoint: "2026-07-01", read_to_end: { nutrition: null } },
			},
		},
	);

	await hebConnector.collect(ctx);
	assertPartial(ctx);
});

test("collect: nutrition still fails when the resume boundary stops the walk before the last page", async () => {
	const dateForPage = (pageNum: number): string =>
		pageNum === 1 ? "Jul 1, 2026" : "Jan 5, 2026";
	const ctx = makeContext(
		["nutrition"],
		makeCollectPage({
			detailHtml: WIDGET_DETAIL_HTML,
			listHtml: "",
			listHtmlForPage: (pageNum) => pagedOrdersList(pageNum, 3, dateForPage),
		}),
		{
			state: {
				orders: { checkpoint: "2026-07-01", read_to_end: { nutrition: null } },
			},
		},
	);

	await hebConnector.collect(ctx);
	assertPartial(ctx);
});

test("collect: a full refresh ignores the resume boundary and reads the whole order history", async () => {
	const dateForPage = (pageNum: number): string =>
		pageNum === 1 ? "Jul 1, 2026" : "Jan 5, 2026";
	const pagesRead = new Set<number>();
	const restoreTimers = collapseTimers();
	try {
		const ctx = makeContext(
			["nutrition"],
			makeCollectPage({
				detailHtml: WIDGET_DETAIL_HTML,
				listHtml: "",
				listHtmlForPage: (pageNum) => {
					pagesRead.add(pageNum);
					return pagedOrdersList(pageNum, 3, dateForPage);
				},
			}),
			{
				collectionMode: "full_refresh",
				state: {
					orders: {
						checkpoint: "2026-07-01",
						read_to_end: { nutrition: null },
					},
				},
			},
		);

		await hebConnector.collect(ctx);

		assert.deepEqual(
			[...pagesRead],
			[1, 2, 3],
			"the history that stops an incremental run at page 2 is read to its last page",
		);
		assert.equal(ctx.reportedStreamFailures.length, 0);
	} finally {
		restoreTimers();
	}
});

async function collectOverPageCeiling(streams: readonly string[]) {
	const dateForPage = (pageNum: number): string => {
		const day = 60 - pageNum;
		return day > 30 ? `Jul ${day - 30}, 2026` : `Jun ${day}, 2026`;
	};
	const restoreTimers = collapseTimers();
	try {
		const ctx = makeContext(
			streams,
			makeCollectPage({
				detailHtml: WIDGET_DETAIL_HTML,
				listHtml: "",
				listHtmlForPage: (pageNum) => pagedOrdersList(pageNum, 51, dateForPage),
			}),
		);
		await hebConnector.collect(ctx);
		return ctx;
	} finally {
		restoreTimers();
	}
}

test("collect: an items-only run truncated at the page ceiling fails order_items instead of finishing silently", async () => {
	const ctx = await collectOverPageCeiling(["order_items"]);
	assertPartial(ctx);
	assert.ok(
		ctx.emitted.some((record) => record.stream === "order_items"),
		"valid upserts survive a page ceiling",
	);
});

test("collect: an orders-only run truncated at the page ceiling fails orders and emits no orders STATE", async () => {
	const ctx = await collectOverPageCeiling(["orders"]);
	assertPartial(ctx);
	assert.ok(
		ctx.emitted.some((record) => record.stream === "orders"),
		"valid upserts survive a page ceiling",
	);
});

test("collect: orders and order_items both fail when the page ceiling cuts the walk", async () => {
	const ctx = await collectOverPageCeiling(["orders", "order_items"]);
	assertPartial(ctx);
	assert.ok(
		ctx.emitted.some((record) => record.stream === "orders"),
		"valid upserts survive a page ceiling",
	);
});

/** `count` pending order_items gaps for orders that are not on the list page.
 *  H-E-B's order page carries no completeness signal, so a hydrated order
 *  stays a gap and a backlog like this one only grows. */
function backlogGaps(count: number): BrowserCollectContext["detailGaps"] {
	return Array.from({ length: count }, (_, index) => {
		const orderId = `HEB${String(3_000_000_000 + index)}`;
		return {
			detail_locator: {
				kind: "heb.order_detail",
				order_id: orderId,
				order_date: "2026-06-01",
			},
			gap_id: `gap_${orderId}`,
			record_key: orderId,
			reference_only: true,
			status: "pending",
			stream: "order_items",
		} as const;
	});
}

const LISTED_ORDER_IDS = ["HEB1029384600", "HEB1029384700", "HEB1029384756"];

async function collectOverBacklog(count: number): Promise<{
	ctx: TestContext;
	fetchedBacklog: number;
	fetchedListed: string[];
}> {
	const visits: string[] = [];
	const ctx = makeContext(
		["orders", "order_items"],
		makeCollectPage({
			detailHtml: WIDGET_DETAIL_HTML,
			listHtml: singleItemOrdersList(),
			visits,
		}),
		{ detailGaps: backlogGaps(count) },
	);
	const restoreTimers = collapseTimers();
	try {
		await hebConnector.collect(ctx);
	} finally {
		restoreTimers();
	}
	const fetched = visits
		.filter((url) => url.includes("/my-account/order-history/"))
		.map((url) => url.slice(url.lastIndexOf("/") + 1));
	return {
		ctx,
		fetchedBacklog: fetched.filter((id) => !LISTED_ORDER_IDS.includes(id))
			.length,
		fetchedListed: fetched.filter((id) => LISTED_ORDER_IDS.includes(id)),
	};
}

/** The list named its last page, so the orders are complete; the items of the
 *  orders are not. */
function assertOnlyOrdersComplete(ctx: TestContext): void {
	assert.deepEqual(
		findMessages(ctx.protocolMessages, "STATE").map((m) => m.stream),
		["orders"],
	);
	const unproven = findMessages(ctx.protocolMessages, "SKIP_RESULT")
		.filter((s) => s.reason === "inventory_not_proven_complete")
		.map((s) => s.stream);
	assert.deepEqual([...new Set(unproven)], ["order_items"]);
	assert.equal(ctx.reportedStreamFailures.length, 0);
}

test("collect: a backlog of unprovable order_items gaps does not starve the scan for new orders", async () => {
	const { ctx, fetchedBacklog, fetchedListed } = await collectOverBacklog(100);

	assertOnlyOrdersComplete(ctx);
	assert.ok(
		ctx.emitted.some((record) => record.stream === "orders"),
		"the order list was scanned for new orders",
	);
	assert.deepEqual([...fetchedListed].sort(), LISTED_ORDER_IDS);
	assert.equal(fetchedBacklog, 50, "the old-gap pass took half the budget");
});

test("collect: a backlog within the old-gap share is retried in full alongside the scan", async () => {
	const { ctx, fetchedBacklog, fetchedListed } = await collectOverBacklog(50);

	assertOnlyOrdersComplete(ctx);
	assert.ok(ctx.emitted.some((record) => record.stream === "orders"));
	assert.deepEqual([...fetchedListed].sort(), LISTED_ORDER_IDS);
	assert.equal(fetchedBacklog, 50);
});

test("recorded source shape: profile emits all account fields and addresses", async () => {
	const page = makeCollectPage({
		listHtml: "",
		profileHtml: fixture("profile-nextdata-synthetic.html"),
	});
	const ctx = makeContext(["profile"], page);
	await hebConnector.collect(ctx);
	assert.equal(ctx.emitted.length, 1);
	assert.equal(ctx.emitted[0]?.stream, "profile");
	assert.deepEqual(ctx.emitted[0]?.data, {
		id: "profile",
		name: "Example Shopper",
		email: "shopper@example.invalid",
		phone: "2025550100",
		delivery_addresses: [
			{
				address: "123 Example Street, Example City, TX 00000",
				label: "Home",
				is_primary: false,
			},
		],
	});
	assert.equal(findMessages(ctx.protocolMessages, "SKIP_RESULT").length, 0);
});

test("recorded source shape: first-page empty history completes all dependent streams", async () => {
	const page = makeCollectPage({
		listHtml: fixture("orders-empty-nextdata-synthetic.html"),
	});
	const ctx = makeContext(["orders", "order_items", "nutrition"], page);
	await hebConnector.collect(ctx);
	assert.equal(ctx.emitted.length, 0);
	assert.equal(findMessages(ctx.protocolMessages, "SKIP_RESULT").length, 0);
	assert.deepEqual(
		findMessages(ctx.protocolMessages, "STATE")
			.map((m) => m.stream)
			.sort(),
		// The orders position is saved again once nutrition was read.
		["nutrition", "orders", "orders"],
	);
	assert.deepEqual(
		findMessages(ctx.protocolMessages, "DETAIL_COVERAGE")
			.map((m) => m.stream)
			.sort(),
		["order_items", "orders"],
	);
});

test("recorded source shape: empty first page with a remaining page stays partial", async () => {
	const html = fixture("orders-empty-nextdata-synthetic.html").replace(
		'"pages":[]',
		'"pages":[1,2]',
	);
	const ctx = makeContext(
		["orders", "order_items", "nutrition"],
		makeCollectPage({ listHtml: html }),
	);
	await hebConnector.collect(ctx);
	assertPartial(ctx);
});

test("recorded source shape: failed HTTP response cannot complete profile or empty history", async () => {
	const page = makeCollectPage({
		listHtml: fixture("orders-empty-nextdata-synthetic.html"),
		profileHtml: fixture("profile-nextdata-synthetic.html"),
		responseSucceeded: false,
	});
	const ctx = makeContext(
		["profile", "orders", "order_items", "nutrition"],
		page,
	);
	await hebConnector.collect(ctx);
	assert.equal(ctx.emitted.length, 0);
	// Every page answered with a failed HTTP response: each stream is a
	// failed read, not an unproven enumeration, and nothing is checkpointed.
	assert.equal(findMessages(ctx.protocolMessages, "STATE").length, 0);
	assert.equal(findMessages(ctx.protocolMessages, "DETAIL_COVERAGE").length, 0);
	assert.deepEqual(causeSkips(ctx), []);
	assert.deepEqual(
		ctx.reportedStreamFailures.map((skip) => skip.stream),
		["profile", "orders", "order_items", "nutrition"],
	);
});

test("recorded source shape: recent prior orders prevent empty-history completion", async () => {
	const ctx = makeContext(
		["orders", "order_items", "nutrition"],
		makeCollectPage({
			listHtml: fixture("orders-empty-nextdata-synthetic.html"),
		}),
		{
			state: { orders: { checkpoint: new Date().toISOString().slice(0, 10) } },
		},
	);
	await hebConnector.collect(ctx);
	assertPartial(ctx);
});

/** Two syncs of one account. The first lists orders without page numbers, so
 *  no `orders` position is saved, and the host keeps each
 *  order's unfinished items. The second gets H-E-B's empty page. `orderDate`
 *  replaces the fixture's fixed dates so the test does not age. */
async function collectEmptyPageAfterListedOrders(
	orderDate: string | undefined,
): Promise<TestContext> {
	const streams = ["orders", "order_items", "nutrition"];
	const first = makeContext(
		streams,
		makeCollectPage({
			detailHtml: WIDGET_DETAIL_HTML,
			listHtml: singleItemOrdersList().replace(/<nav[\s\S]*?<\/nav>/, ""),
		}),
	);
	const restoreTimers = collapseTimers();
	try {
		await hebConnector.collect(first);
	} finally {
		restoreTimers();
	}
	assert.equal(findMessages(first.protocolMessages, "STATE").length, 0);
	const gaps = findMessages(first.protocolMessages, "DETAIL_GAP");
	assert.equal(gaps.length, LISTED_ORDER_IDS.length);
	const second = makeContext(
		streams,
		makeCollectPage({
			detailHtml: WIDGET_DETAIL_HTML,
			listHtml: fixture("orders-empty-nextdata-synthetic.html"),
		}),
		{
			detailGaps: gaps.map((gap, index) => {
				const { order_date: _fixtureDate, ...locator } =
					gap.detail_locator as Record<string, unknown>;
				return {
					detail_locator: {
						...locator,
						...(orderDate === undefined ? {} : { order_date: orderDate }),
					},
					gap_id: `gap_${index}`,
					record_key: gap.record_key ?? null,
					reference_only: true,
					status: "pending",
					stream: "order_items",
				} as const;
			}) as BrowserCollectContext["detailGaps"],
		},
	);
	await hebConnector.collect(second);
	return second;
}

test("collect: an empty page after a sync that listed orders is not a proven empty history", async () => {
	assertPartial(
		await collectEmptyPageAfterListedOrders(
			new Date().toISOString().slice(0, 10),
		),
	);
});

test("collect: an earlier order of unknown age still contradicts an empty page", async () => {
	assertPartial(await collectEmptyPageAfterListedOrders(undefined));
});

test("collect: an empty page is expected once every earlier order is past H-E-B's retention", async () => {
	const ctx = await collectEmptyPageAfterListedOrders("2020-01-15");
	assert.deepEqual(
		findMessages(ctx.protocolMessages, "STATE").map((m) => m.stream),
		// Saved again once nutrition was read.
		["orders", "orders"],
	);
});

test("collect: an order card that fails its check is reported without its content", async () => {
	const privateText = "123 Example Street, Example City, TX 00000";
	const bad = "HEB1029384756", good = "HEB1029384757";
	const ctx = makeContext(
		["orders"],
		makeCollectPage({
			listHtml: `<html><body><main><nav aria-label="Pagination Navigation"><a aria-current="true" href="?page=1">1</a></nav><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(
				{
					props: {
						pageProps: {
							page: 1, pages: [{ to: "?page=1" }],
							orders: [
								{ orderId: bad, store: { name: privateText.repeat(8) } },
								{ orderId: good, orderTimeslot: { startDateTime: "2026-03-03T12:00:00Z" } },
							],
						},
					},
				},
			)}</script></main></body></html>`,
		}),
	);
	ctx.itemNotRead = async (item) => ctx.emit(itemNotRead(item, new Set(["temporary_unavailable"])));
	await hebConnector.collect(ctx);
	const gap = findMessages(ctx.protocolMessages, "DETAIL_GAP").find(
		(message) => message.stream === "orders" && message.record_key === bad,
	);
	assert.ok(gap, JSON.stringify(ctx.protocolMessages));
	assert.doesNotMatch(JSON.stringify(ctx.protocolMessages), /Example Street|Example City/);
	assert.deepEqual(ctx.emitted.filter(({ stream }) => stream === "orders").map(({ data }) => data.id), [good]);
	assert.equal(findMessages(ctx.protocolMessages, "SKIP_RESULT").length, 0);
	const coverage = findMessages(ctx.protocolMessages, "DETAIL_COVERAGE").find((message) => message.stream === "orders");
	assert.equal(coverage?.considered, 2);
	assert.equal(coverage?.covered, 1);
	const cursor = findMessages(ctx.protocolMessages, "STATE").find((message) => message.stream === "orders")?.cursor as Record<string, unknown>;
	assert.equal(cursor?.checkpoint, "2026-03-03");
	assert.deepEqual(cursor?.read_to_end, {});
	assert.deepEqual(cursor?.order_list_debt, [{ id: bad, page: 1, phase: "hint" }]);
});

test("recorded source shape: rendered continuation contradicts empty server payload", async () => {
	const html = fixture("orders-empty-nextdata-synthetic.html").replace(
		"</main>",
		'<nav aria-label="Pagination"><a href="?page=1">1</a><a href="?page=2">2</a></nav></main>',
	);
	const ctx = makeContext(
		["orders", "order_items", "nutrition"],
		makeCollectPage({ listHtml: html }),
	);
	await hebConnector.collect(ctx);
	assertPartial(ctx);
});

test("recorded source shape: empty history does not resolve pending item gaps", async () => {
	const ctx = makeContext(
		["orders", "order_items", "nutrition"],
		makeCollectPage({
			listHtml: fixture("orders-empty-nextdata-synthetic.html"),
		}),
		{ detailGaps: [PENDING_ORDER_ITEMS_GAP] },
	);
	await hebConnector.collect(ctx);
	assert.equal(
		findMessages(ctx.protocolMessages, "DETAIL_GAP_RECOVERED").length,
		0,
	);
	assert.equal(
		findMessages(ctx.protocolMessages, "STATE").some(
			(m) => m.stream === "nutrition",
		),
		false,
	);
	assert.equal(
		findMessages(ctx.protocolMessages, "DETAIL_COVERAGE").some(
			(m) => m.stream === "order_items",
		),
		false,
	);
});

for (const rel of ["next nofollow", "nofollow next"]) {
	test(`recorded source shape: multi-token ${rel} continuation stays partial`, async () => {
		const html = fixture("orders-empty-nextdata-synthetic.html").replace(
			"</main>",
			`<a rel="${rel}" href="?cursor=next-batch">Next</a></main>`,
		);
		const ctx = makeContext(
			["orders", "order_items", "nutrition"],
			makeCollectPage({ listHtml: html }),
		);
		await hebConnector.collect(ctx);
		assertPartial(ctx);
	});
}

// A sign-in page, an Incapsula block or a page that did not load is not an
// unproven enumeration (Collection Profile 5.5). A session wall ends the run
// with ensureSession's `heb_session_required`; a failed read is a reported
// stream failure with the connector's own hint.
const INCAPSULA_BLOCK_HTML =
	'<html><body>{ "incidentId" : "0-0", "hostName" : "www.heb.com", "errorCode" : "15" }</body></html>';

const ORDER_STREAMS = ["orders", "order_items", "nutrition"] as const;

function causeSkips(ctx: TestContext): string[] {
	return findMessages(ctx.protocolMessages, "SKIP_RESULT")
		.filter((skip) => skip.reason === "inventory_not_proven_complete")
		.map((skip) => skip.stream);
}

test("collect: an Incapsula block on the order list ends the run as heb_session_required", async () => {
	const ctx = makeContext(
		ORDER_STREAMS,
		makeCollectPage({ listHtml: INCAPSULA_BLOCK_HTML }),
	);
	await assert.rejects(
		() => hebConnector.collect(ctx),
		(error: unknown) => {
			assert.equal((error as Error).message, "heb_session_required");
			return true;
		},
	);
	assert.deepEqual(findMessages(ctx.protocolMessages, "SKIP_RESULT"), [
		{
			type: "SKIP_RESULT",
			stream: "orders",
			reason: "session_repair_required",
			recovery_hint: { action: "refresh_credentials", retryable: false },
			message:
				"H-E-B list page 1 redirected to sign-in or was blocked by Incapsula.",
		},
	]);
	assert.deepEqual(ctx.reportedStreamFailures, []);
	assert.equal(findMessages(ctx.protocolMessages, "STATE").length, 0);
});

test("collect: a failed order-list navigation is a failed read for every order stream", async () => {
	const ctx = makeContext(
		ORDER_STREAMS,
		makeCollectPage({
			listHtml: onePageOrdersList(),
			responseSucceeded: false,
		}),
	);
	await hebConnector.collect(ctx);
	assert.deepEqual(causeSkips(ctx), []);
	assert.deepEqual(
		ctx.reportedStreamFailures,
		ORDER_STREAMS.map((stream) => ({
			type: "SKIP_RESULT",
			stream,
			reason: "stream_collection_failed",
			message:
				"H-E-B list page 1: navigation failed; refusing to parse stale page content or advance the cursor.",
			recovery_hint: { action: "retry_by_runtime", retryable: true },
			diagnostics: { source_reason: "navigation_failed", error_class: "Error" },
		})),
	);
	assert.equal(findMessages(ctx.protocolMessages, "STATE").length, 0);
});

test("collect: an order list whose cards no longer match the parser is a failed read that needs a connector upgrade", async () => {
	const ctx = makeContext(
		["orders"],
		makeCollectPage({
			listHtml:
				'<html><body><main><div class="OrderCard_card__x1">An order</div></main></body></html>',
		}),
	);
	await hebConnector.collect(ctx);
	assert.deepEqual(causeSkips(ctx), []);
	assert.equal(ctx.reportedStreamFailures.length, 1);
	const [failure] = ctx.reportedStreamFailures;
	assert.equal(failure?.stream, "orders");
	assert.equal(
		failure?.message,
		"H-E-B list page 1: empty page is not a proven terminal page (selector_drift).",
	);
	assert.deepEqual(failure?.recovery_hint, {
		action: "retry_on_connector_upgrade",
		retryable: false,
	});
	assert.equal(
		(failure?.diagnostics as Record<string, unknown> | undefined)
			?.source_reason,
		"selector_drift",
	);
	assert.equal(
		findMessages(ctx.protocolMessages, "SKIP_RESULT").length,
		1,
		"one SKIP_RESULT for the stream",
	);
});

test("collect: a profile page that is not a readable account profile is a failed read", async () => {
	const ctx = makeContext(
		["profile"],
		makeCollectPage({
			listHtml: onePageOrdersList(),
			profileHtml: "<main><p>Name</p><p>Example Person</p></main>",
		}),
	);
	await hebConnector.collect(ctx);
	assert.deepEqual(causeSkips(ctx), []);
	assert.deepEqual(ctx.reportedStreamFailures, [
		{
			type: "SKIP_RESULT",
			stream: "profile",
			reason: "stream_collection_failed",
			message: "H-E-B profile page did not load as a readable account profile.",
			recovery_hint: { action: "retry_by_runtime", retryable: true },
			diagnostics: {
				response_succeeded: true,
				landed_on_profile: true,
				loading: false,
				record_parsed: false,
			},
		},
	]);
});

test("collect: an Incapsula block on a product page ends the run as heb_session_required", async () => {
	const ctx = makeContext(
		["nutrition"],
		makeCollectPage({
			detailHtml: WIDGET_DETAIL_HTML,
			listHtml: singleItemOrdersList(),
			productHtml: INCAPSULA_BLOCK_HTML,
		}),
	);
	await assert.rejects(
		() => hebConnector.collect(ctx),
		(error: unknown) => {
			assert.equal((error as Error).message, "heb_session_required");
			return true;
		},
	);
	assert.deepEqual(causeSkips(ctx), []);
	assert.deepEqual(ctx.reportedStreamFailures, []);
	assert.deepEqual(
		findMessages(ctx.protocolMessages, "SKIP_RESULT").map(
			(skip) => `${skip.stream}:${skip.reason}`,
		),
		["nutrition:session_repair_required"],
	);
});

test("explicit full refresh replays unchanged canonical order rows while ordinary run stays quiet", async () => {
	const restore=collapseTimers();
	try {
		const run=async(state:Record<string,unknown>={},collectionMode?:"incremental"|"full_refresh")=>{
			const ctx=makeContext(["orders"],makeCollectPage({listHtml:singleItemOrdersList()}),{state,collectionMode:collectionMode??"incremental"});
			await hebConnector.collect(ctx);
			return ctx;
		};
		const first=await run();
		assert.ok(first.emitted.length>0);
		const state=Object.fromEntries(first.protocolMessages.flatMap(m=>m.type==="STATE"?[[m.stream,m.cursor]]:[]));
		assert.ok(state.orders);
		assert.deepEqual((await run(state)).emitted,[]);
		assert.deepEqual((await run(state,"full_refresh")).emitted,first.emitted);
	}finally{restore();}
});
