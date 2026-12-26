// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * How the Whole Foods order list may end (Collection Profile 5.5): complete
 * only on Amazon's own proof, "all we could see" after a clean read without
 * one, and a failed read for a page that did not answer the question.
 *
 * All pages here are synthetic. Their shape follows the public, scrubbed
 * order-search pages of the `amazon-orders` project: a search of several
 * pages renders a disabled "Next" on the last one; a search that fits on one
 * page renders no page controls at all; both state "N orders matching ...".
 */

import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { EmittedMessage } from "@pdpp/connector-protocol/connector-runtime-protocol";
import type { Page } from "playwright";
import {
	makeRecordingEmit,
	skipPoliteDelays,
} from "../../packages/polyfill-connectors/src/test-harness.ts";
import { collectOrders } from "./index.ts";
import { validateRecord } from "./schemas.ts";

after(skipPoliteDelays());

const A = "111-1111111-1111111";
const B = "222-2222222-2222222";
const ALL = ["orders", "order_items", "nutrition"];

const DISABLED_NEXT = '<li class="a-disabled a-last">Next</li>';
const nextLink = (page: number) =>
	`<li class="a-last"><a href="?page=${page}">Next</a></li>`;
const pagination = (selected: number | null, next: string) =>
	`<ul class="a-pagination">${selected === null ? "" : `<li class="a-selected"><a href="?page=${selected}">${selected}</a></li>`}${next}</ul>`;

const row = (orderId: string, date: string, asin = "B012345678") =>
	`<div class="a-fixed-left-grid"><div class="a-row"><a title="View order details" href="/your-orders/order-details?orderID=${orderId}">View order details</a><span>Ordered on ${date}</span></div><a href="/dp/${asin}">item</a></div>`;
const ROW_A = row(A, "March 3, 2026");
const ROW_B = row(B, "May 9, 2024");
const ROW_WITHOUT_ORDER_ID = ROW_B.replace(`?orderID=${B}`, "");

const summary = (orders: number) =>
	`<p class="hzsearch-results-summary" role="heading">${orders} order${orders === 1 ? "" : "s"} matching "Whole Foods Market"</p>`;
const searchPage = (...parts: string[]) =>
	`<html><body><div class="hzsearch-content-container">${parts.join("")}</div></body></html>`;
const EMPTY_STATE =
	'<html><body><div class="your-orders-content-container">No orders</div></body></html>';
const SIGN_IN = '<html><body><form name="signIn"></form></body></html>';

const detail = (orderId: string, items = 1) =>
	`<html><body><div id="progress-tracker-refresh-data" data-orderid="${orderId}"></div>${Array.from(
		{ length: items },
		(_, i) =>
			`<div data-component="purchasedItemsRightGrid"><a href="/dp/B01234567${8 - i}">Organic Bananas</a><span>Qty: 1</span></div>`,
	).join("")}</body></html>`;

const PRODUCT_WITH_PANEL =
	'<html><body><input type="hidden" id="ASIN" value="B012345678"><h1 id="title"><span id="productTitle">Organic Bananas</span></h1><div id="nic-nutrition-facts">Nutrition Facts Calories 150 Total Fat 8g Total Carbohydrate 37g Protein 3g</div></body></html>';

interface Site {
	details?: (orderId: string) => string;
	product?: string;
	/** Answers for `?page=1`, `?page=2`, ... A number is an HTTP status. */
	search: Array<string | number>;
}

function sitePage(
	{ details = detail, product = PRODUCT_WITH_PANEL, search }: Site,
	pagesRead: number[],
): Page {
	let html = "";
	let url = "";
	return {
		content: async () => html,
		goto: async (target: string) => {
			url = target;
			const { pathname, searchParams } = new URL(target);
			if (pathname.includes("order-details")) {
				html = details(searchParams.get("orderID") ?? "");
				return null;
			}
			if (!pathname.includes("your-orders/search")) {
				html = product;
				return null;
			}
			const pageNum = Number(searchParams.get("page") ?? "1");
			pagesRead.push(pageNum);
			const answer = search[pageNum - 1];
			assert.notEqual(answer, undefined, `unexpected page: ${target}`);
			if (typeof answer === "number") {
				html = "<html><body>Something went wrong</body></html>";
				return { ok: () => false, status: () => answer };
			}
			html = answer ?? "";
			return null;
		},
		locator: () => ({ first: () => ({ waitFor: async () => {} }) }),
		url: () => url,
	} as unknown as Page;
}

type Skip = Extract<EmittedMessage, { type: "SKIP_RESULT" }>;

async function run(site: Site, streams = ALL, state: object = {}) {
	const harness = makeRecordingEmit(validateRecord);
	const failedReads: string[] = [];
	const pagesRead: number[] = [];
	let thrown: unknown = null;
	try {
		await collectOrders({
			emit: harness.emit,
			emitRecord: harness.emitRecord,
			page: sitePage(site, pagesRead),
			progress: async () => {},
			reportStreamFailure: async (stream) => {
				failedReads.push(stream);
			},
			requested: new Map(streams.map((stream) => [stream, {}])) as never,
			state: state as never,
		});
	} catch (error) {
		thrown = error;
	}
	const messages = harness.protocolMessages as EmittedMessage[];
	const of = <T extends EmittedMessage["type"]>(type: T) =>
		messages.filter(
			(m): m is Extract<EmittedMessage, { type: T }> => m.type === type,
		);
	return {
		coverage: of("DETAIL_COVERAGE"),
		failedReads,
		orderIds: harness.emitted
			.filter((r) => r.stream === "orders")
			.map((r) => r.data.id),
		pagesRead,
		/** Streams that saved a position: the runtime's "this one finished". */
		saved: of("STATE").map((m) => m.stream),
		skips: of("SKIP_RESULT") as Skip[],
		states: of("STATE"),
		thrown,
	};
}

type Outcome = Awaited<ReturnType<typeof run>>;

function assertFailedRead(outcome: Outcome, streams = ALL): void {
	assert.equal(outcome.thrown, null);
	assert.deepEqual(outcome.failedReads, streams);
	assertNothingFinished(outcome);
	assert.deepEqual(outcome.skips, [], "a failed read has no list end");
}

function assertNothingFinished(outcome: Outcome): void {
	assert.deepEqual(outcome.saved, []);
	assert.deepEqual(outcome.coverage, []);
}

function assertAllWeCouldSee(outcome: Outcome, oldest?: string): void {
	assert.equal(outcome.thrown, null);
	assert.deepEqual(outcome.failedReads, []);
	assertNothingFinished(outcome);
	assert.deepEqual(
		outcome.skips.map((s) => [s.stream, s.reason, s.diagnostics]),
		ALL.map((stream) => [
			stream,
			"inventory_not_proven_complete",
			{
				list_end: "no_end_signal",
				// Nutrition facts carry no date.
				...(oldest && stream !== "nutrition"
					? { oldest_record_at: oldest }
					: {}),
			},
		]),
	);
	for (const skip of outcome.skips) {
		assert.deepEqual(skip.recovery_hint, {
			action: "retry_by_runtime",
			retryable: true,
		});
	}
}

const TWO_PAGES = [
	searchPage(summary(2), ROW_A, pagination(1, nextLink(2))),
	searchPage(summary(2), ROW_B, pagination(2, DISABLED_NEXT)),
];

test("a disabled Next on the last page completes the orders and their items", async () => {
	const outcome = await run({ search: TWO_PAGES }, ["orders", "order_items"]);
	assert.equal(outcome.thrown, null);
	assert.deepEqual(outcome.failedReads, []);
	assert.deepEqual(outcome.skips, []);
	assert.deepEqual(outcome.orderIds, [A, B]);
	assert.deepEqual(outcome.saved, ["orders"]);
	assert.deepEqual(
		Object.keys(
			(outcome.states[0]?.cursor as { fingerprints: object }).fingerprints,
		),
		[A, B],
	);
	assert.deepEqual(
		outcome.coverage.map((m) => [
			m.stream,
			m.required_keys,
			m.hydrated_keys,
			m.considered,
			m.covered,
		]),
		[
			["orders", [], [], 2, 2],
			["order_items", [A, B], [A, B], 2, 2],
		],
	);
});

test("a disabled Next proves the end when Amazon states no total", async () => {
	const outcome = await run(
		{ search: [searchPage(ROW_A, pagination(1, DISABLED_NEXT))] },
		["orders"],
	);
	assert.deepEqual(outcome.skips, []);
	assert.deepEqual(outcome.saved, ["orders"]);
});

test("one page without controls is complete when Amazon's own total was read", async () => {
	const outcome = await run(
		{ search: [searchPage(summary(2), ROW_A, ROW_B)] },
		["orders", "order_items"],
	);
	assert.deepEqual(outcome.failedReads, []);
	assert.deepEqual(outcome.skips, []);
	assert.deepEqual(outcome.saved, ["orders"]);
});

test("one page without controls or a total is all we could see", async () => {
	assertAllWeCouldSee(
		await run({ search: [searchPage(ROW_A, ROW_B)] }),
		"2024-05-09",
	);
});

test("a disabled Next does not complete a list shorter or longer than Amazon's total", async () => {
	for (const total of [1, 3]) {
		assertAllWeCouldSee(
			await run({
				search: [
					searchPage(
						summary(total),
						ROW_A,
						ROW_B,
						pagination(1, DISABLED_NEXT),
					),
				],
			}),
			"2024-05-09",
		);
	}
});

test("a disabled Next on a page that does not say which page it is proves nothing", async () => {
	assertAllWeCouldSee(
		await run({
			search: [searchPage(ROW_A, pagination(null, DISABLED_NEXT))],
		}),
		"2026-03-03",
	);
});

test("Amazon's empty message completes an account that never had orders", async () => {
	const outcome = await run({ search: [EMPTY_STATE] });
	assert.deepEqual(outcome.failedReads, []);
	assert.deepEqual(outcome.skips, []);
	assert.deepEqual(outcome.saved, ["orders", "nutrition"]);
	assert.deepEqual(
		outcome.coverage.map((m) => [m.stream, m.considered, m.covered]),
		[
			["orders", 0, 0],
			["order_items", 0, 0],
			["nutrition", 0, 0],
		],
	);
});

test("Amazon's zero count for one period is all we could see", async () => {
	assertAllWeCouldSee(
		await run({
			search: [
				'<html><body><div class="your-orders-content-container"><span class="num-orders">0 orders</span> placed in 2026</div></body></html>',
			],
		}),
	);
});

test("an empty message after earlier runs saw orders proves nothing", async () => {
	for (const orders of [
		{ fingerprints: { [A]: "seen" } },
		{ search_resume: { boundary_order_id: A, next_page: 2 } },
	]) {
		assertAllWeCouldSee(await run({ search: [EMPTY_STATE] }, ALL, { orders }));
	}
});

test("an empty message after the first page does not end the list", async () => {
	assertAllWeCouldSee(
		await run({
			search: [searchPage(ROW_A, pagination(1, nextLink(2))), EMPTY_STATE],
		}),
		"2026-03-03",
	);
});

test("a page that is still loading is a failed read, whatever its end looks like", async () => {
	const busy = (html: string) =>
		html.replace(/<div class="/, '<div aria-busy="true" class="');
	assertFailedRead(await run({ search: [busy(EMPTY_STATE)] }));
	const ended = await run({
		search: [busy(searchPage(summary(1), ROW_A, pagination(1, DISABLED_NEXT)))],
	});
	assertFailedRead(ended);
	assert.deepEqual(ended.orderIds, [A], "the rows it did show are kept");
});

test("a sign-in page part way ends the run and finishes nothing", async () => {
	const outcome = await run({ search: [TWO_PAGES[0] ?? "", SIGN_IN] });
	assert.match(String(outcome.thrown), /blocked or signed out/);
	assertNothingFinished(outcome);
	assert.deepEqual(outcome.skips, []);
});

test("an error page or a blank page is a failed read and keeps earlier orders", async () => {
	for (const second of [503, "<html><body></body></html>"]) {
		const outcome = await run({ search: [TWO_PAGES[0] ?? "", second] });
		assertFailedRead(outcome);
		assert.deepEqual(outcome.orderIds, [A]);
	}
});

test("a repeated page or a page other than the one asked for is a failed read", async () => {
	const first = TWO_PAGES[0] ?? "";
	const sameRows = searchPage(ROW_A, pagination(2, DISABLED_NEXT));
	const skippedAhead = searchPage(ROW_B, pagination(3, DISABLED_NEXT));
	for (const second of [first, sameRows, skippedAhead]) {
		assertFailedRead(await run({ search: [first, second] }));
	}
});

test("a row without a readable order number is a failed read; the other orders are kept", async () => {
	const outcome = await run({
		search: [
			searchPage(
				summary(1),
				ROW_WITHOUT_ORDER_ID,
				ROW_A,
				pagination(1, DISABLED_NEXT),
			),
		],
	});
	assertFailedRead(outcome);
	assert.deepEqual(outcome.orderIds, [A]);
});

test("an order page that cannot be read is a failed read for every order stream", async () => {
	const outcome = await run({
		details: (id) => (id === A ? "<html><body></body></html>" : detail(id)),
		search: TWO_PAGES,
	});
	assertFailedRead(outcome);
	assert.deepEqual(outcome.orderIds, [B]);
});

test("a doubtful item count holds back the items, not the orders", async () => {
	const outcome = await run({
		details: (id) => detail(id, id === A ? 2 : 1),
		search: TWO_PAGES,
	});
	assert.deepEqual(outcome.failedReads, []);
	assert.deepEqual(outcome.saved, ["orders"]);
	assert.deepEqual(
		outcome.coverage.map((m) => m.stream),
		["orders"],
	);
	const unproven = outcome.skips.filter(
		(s) => s.reason === "inventory_not_proven_complete",
	);
	assert.deepEqual(
		unproven.map((s) => s.stream),
		["order_items", "nutrition"],
	);
	for (const skip of unproven) {
		assert.equal(
			(skip.diagnostics as { list_end?: string } | undefined)?.list_end,
			undefined,
			"the order list did end; the two item counts disagree",
		);
	}
});

test("nutrition finishes when every ordered product was read, and not otherwise", async () => {
	const read = await run({ search: TWO_PAGES });
	assert.deepEqual(read.skips, []);
	assert.deepEqual(read.saved, ["orders", "nutrition"]);
	assert.deepEqual(
		read.coverage.map((m) => [m.stream, m.considered, m.covered]),
		[
			["orders", 2, 2],
			["order_items", 2, 2],
			["nutrition", 1, 1],
		],
	);

	const unread = await run({ product: "", search: TWO_PAGES });
	assert.deepEqual(unread.saved, ["orders", "nutrition"], "the position names it");
	assert.deepEqual(
		unread.skips.map((s) => [s.stream, s.reason]),
		[["nutrition", "wholefoods_nutrition_deferred"]],
	);
});

test("the second sync of an unchanged list sends no order again and still completes", async () => {
	const first = await run({ search: TWO_PAGES }, ["orders"]);
	const second = await run({ search: TWO_PAGES }, ["orders"], {
		orders: first.states[0]?.cursor as object,
	});
	assert.deepEqual(second.orderIds, []);
	assert.deepEqual(second.saved, ["orders"]);
	assert.deepEqual(
		second.coverage.map((m) => [m.considered, m.covered]),
		[[2, 2]],
	);
});

const C = "333-3333333-3333333";
const ROW_C = row(C, "May 8, 2024");

test("a list whose total changes during the read is all we could see", async () => {
	const outcome = await run({
		search: [
			searchPage(summary(3), ROW_A, pagination(1, nextLink(2))),
			// One order left the list, and the next one moved to page 1.
			searchPage(summary(2), ROW_C, pagination(2, DISABLED_NEXT)),
		],
	});
	assertAllWeCouldSee(outcome, "2024-05-08");
	assert.deepEqual(outcome.orderIds, [A, C]);
});

test("pages that can go on for ever are a failed read", async () => {
	const unreadable = searchPage(
		ROW_WITHOUT_ORDER_ID,
		pagination(null, nextLink(2)),
	);
	const byTurns = [ROW_A, ROW_B].map((orderRow) =>
		searchPage(orderRow, pagination(null, nextLink(2))),
	);
	for (const pages of [[unreadable], byTurns]) {
		// More pages than the read may ask for; the site fails after them.
		const search = Array.from(
			{ length: 6 },
			(_, index) => pages[index % pages.length] ?? "",
		);
		const outcome = await run({ search });
		assertFailedRead(outcome);
		// It stops at the first page that shows nothing new.
		assert.equal(outcome.pagesRead.length, pages.length === 1 ? 1 : 3);
	}
});
