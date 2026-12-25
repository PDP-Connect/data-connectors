// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * How the H-E-B order list may end (Collection Profile 5.5): complete only
 * when the page that was asked for says that it is the last one, "all we
 * could see" after a clean read without that, and a failed read for a page
 * that did not answer the question.
 *
 * All pages here are synthetic. Their shape follows the scrubbed page in
 * `__fixtures__/orders-list-nextdata.html`, which states its own page number
 * and the list of pages twice: in the page data and in the rendered links.
 * No saved page shows a history of one page, or the last page of a long one.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import type { EmittedMessage } from "@pdpp/connector-protocol/connector-runtime-protocol";
import type { Page } from "playwright";
import type {
	BrowserCollectContext,
	StreamFailureOptions,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	makeRecordingEmit,
	skipPoliteDelays,
} from "../../packages/polyfill-connectors/src/test-harness.ts";
import { hebConnector } from "./index.ts";
import { readOrderListPosition } from "./parsers.ts";
import { validateRecord } from "./schemas.ts";

after(skipPoliteDelays());

const A = "HEB1000000001";
const B = "HEB1000000002";
const C = "HEB1000000003";

const order = (id: string, date = "Mar 3, 2026") =>
	`<div data-qe-id="orderDetailsCard"><a href="/my-account/order-history/${id}">${date} $10.00, 1 items</a></div>`;
const numbers = (last: number) => Array.from({ length: last }, (_, i) => i + 1);
/** The rendered page links. H-E-B marks the current one. */
const links = (current: number, last: number) =>
	`<nav aria-label="Pagination Navigation">${numbers(last)
		.map(
			(n) =>
				`<a aria-current="${n === current}" href="/my-account/your-orders?page=${n}">${n}</a>`,
		)
		.join("")}</nav>`;
const pageData = (data: object) =>
	`<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { errorMessage: null, ...data } } })}</script>`;
const pages = (last: number) =>
	numbers(last).map((n) => ({ to: `?page=${n}` }));
const html = (...parts: string[]) =>
	`<html><body><main>${parts.join("")}</main></body></html>`;
/** A list page as H-E-B serves it, with both statements in agreement. */
const listPage = (current: number, last: number, ...orders: string[]) =>
	html(
		...orders,
		links(current, last),
		pageData({ page: current, pages: pages(last) }),
	);
const fixture = (name: string) =>
	readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url), "utf8");
const EMPTY = fixture("orders-empty-nextdata-synthetic.html");
const SIGN_IN =
	'<html><body><form><input type="password"></form></body></html>';

/** Answers for `?page=1`, `?page=2`, ... A number is an HTTP status. */
type Site = Array<string | number>;

function sitePage(site: Site, visits: string[]): Page {
	let content = "";
	let url = "about:blank";
	return {
		content: async () => content,
		goto: async (target: string) => {
			visits.push(target);
			url = target;
			const page = new URL(target).searchParams.get("page");
			// An order's own page: this site does not show its items.
			if (page === null) {
				content = html("Unavailable");
				return { ok: () => false };
			}
			const answer = site[Number(page) - 1];
			assert.notEqual(answer, undefined, `unexpected page: ${target}`);
			content = typeof answer === "string" ? answer : html("Unavailable");
			return { ok: () => typeof answer === "string" };
		},
		url: () => url,
		waitForSelector: async () => null,
		waitForTimeout: async () => {},
	} as unknown as Page;
}

async function run(
	site: Site,
	overrides: Partial<BrowserCollectContext> = {},
	streams = ["orders"],
	/** The start date chosen for every stream. */
	since?: string,
) {
	const harness = makeRecordingEmit(validateRecord);
	const failedReads: Array<{ stream: string; reason: unknown }> = [];
	const visits: string[] = [];
	const chosen = streams.map((name) =>
		since ? { name, time_range: { since } } : { name },
	);
	let thrown: unknown = null;
	const realSetTimeout = globalThis.setTimeout;
	globalThis.setTimeout = ((callback: () => void) => {
		queueMicrotask(callback);
		return 0;
	}) as unknown as typeof setTimeout;
	try {
		await hebConnector.collect({
			context: {},
			detailGaps: [],
			emit: harness.emit,
			emitRecord: harness.emitRecord,
			emittedAt: "2026-12-24T00:00:00Z",
			page: sitePage(site, visits),
			progress: async () => {},
			recoveryOnly: false,
			reportStreamFailure: async (
				stream: string,
				_message: string,
				options?: StreamFailureOptions,
			) => {
				failedReads.push({
					stream,
					reason: options?.diagnostics?.source_reason,
				});
			},
			requestDetailGapPage: async () => [],
			requested: new Map(chosen.map((stream) => [stream.name, stream])),
			scope: { streams: chosen },
			sendInteraction: () => Promise.reject(new Error("not expected")),
			state: {},
			...overrides,
		} as unknown as BrowserCollectContext);
	} catch (error) {
		thrown = error;
	} finally {
		globalThis.setTimeout = realSetTimeout;
	}
	const messages = harness.protocolMessages as EmittedMessage[];
	const of = <T extends EmittedMessage["type"]>(type: T) =>
		messages.filter(
			(m): m is Extract<EmittedMessage, { type: T }> => m.type === type,
		);
	return {
		coverage: of("DETAIL_COVERAGE").map((m) => [
			m.stream,
			m.considered,
			m.covered,
		]),
		cursor: of("STATE").find((m) => m.stream === "orders")?.cursor as
			| Record<string, unknown>
			| undefined,
		failedReads,
		orderIds: harness.emitted
			.filter((r) => r.stream === "orders")
			.map((r) => r.data.id),
		/** Orders whose own page was opened for its items. */
		itemsAskedFor: new Set(
			visits
				.filter((v) => !v.includes("page="))
				.map((v) => new URL(v).pathname.split("/").at(-1)),
		),
		pagesRead: visits
			.filter((v) => v.includes("page="))
			.map((v) => Number(new URL(v).searchParams.get("page"))),
		saved: of("STATE").map((m) => m.stream),
		skips: of("SKIP_RESULT"),
		thrown,
	};
}

type Outcome = Awaited<ReturnType<typeof run>>;

function assertComplete(outcome: Outcome, orders: string[]): void {
	assert.equal(outcome.thrown, null);
	assert.deepEqual(outcome.failedReads, []);
	assert.deepEqual(outcome.skips, []);
	assert.deepEqual(outcome.orderIds, orders);
	assert.deepEqual(outcome.saved, ["orders"]);
	assert.deepEqual(outcome.cursor?.read_to_end, { orders: null });
	assert.deepEqual(outcome.coverage, [
		["orders", orders.length, orders.length],
	]);
}

function assertAllWeCouldSee(outcome: Outcome, oldest?: string): void {
	assert.equal(outcome.thrown, null);
	assert.deepEqual(outcome.failedReads, []);
	assert.deepEqual(outcome.saved, []);
	assert.deepEqual(outcome.coverage, []);
	assert.deepEqual(
		outcome.skips.map((s) => [
			s.stream,
			s.reason,
			s.recovery_hint,
			s.diagnostics,
		]),
		[
			[
				"orders",
				"inventory_not_proven_complete",
				{ action: "retry_by_runtime", retryable: true },
				{
					list_end: "no_end_signal",
					...(oldest ? { oldest_record_at: oldest } : {}),
				},
			],
		],
	);
}

function assertFailedRead(outcome: Outcome, reason: string): void {
	assert.equal(outcome.thrown, null);
	assert.deepEqual(outcome.failedReads, [{ stream: "orders", reason }]);
	assert.deepEqual(outcome.saved, []);
	assert.deepEqual(outcome.coverage, []);
	assert.deepEqual(
		outcome.skips.filter((s) => s.reason === "inventory_not_proven_complete"),
		[],
		"a failed read has no list end",
	);
}

const TWO_PAGES = [
	listPage(1, 2, order(A)),
	listPage(2, 2, order(B, "May 9, 2024")),
];

test("the last page of H-E-B's own list completes the orders", async () => {
	assertComplete(await run(TWO_PAGES), [A, B]);
});

test("the saved page shape completes when its own list ends at that page", async () => {
	const cut = (name: string) =>
		fixture(name)
			.replace(/(<nav[^>]*>[\s\S]*?<li>[\s\S]*?<\/li>)[\s\S]*?(<\/ul>)/, "$1$2")
			.replace(/"pages":\s*\[[\s\S]*?\]/, '"pages":[{"to":"?page=1"}]');
	const outcome = await run([cut("orders-list.html")]);
	assert.equal(outcome.orderIds.length, 3);
	assertComplete(outcome, outcome.orderIds as string[]);
	// This page also holds one malformed row, so only its position is read here.
	assert.deepEqual(readOrderListPosition(cut("orders-list-nextdata.html")), {
		currentPages: [1, 1],
		lastPage: 1,
		reportsError: false,
	});
});

test("a list that names later pages only when asked is read to its real end", async () => {
	const outcome = await run([
		listPage(1, 2, order(A)),
		listPage(2, 3, order(B)),
		listPage(3, 3, order(C)),
	]);
	assertComplete(outcome, [A, B, C]);
	assert.deepEqual(outcome.pagesRead, [1, 2, 3]);
});

test("one page without page numbers is all we could see", async () => {
	assertAllWeCouldSee(
		await run([html(order(A), order(B, "May 9, 2024"))]),
		"2024-05-09",
	);
	assertAllWeCouldSee(
		await run([html(order(A), pageData({ page: 1, pages: [] }))]),
		"2026-03-03",
	);
});

test("page numbers that go missing part way prove nothing", async () => {
	const outcome = await run([listPage(1, 3, order(A)), html(order(B))]);
	assertAllWeCouldSee(outcome, "2026-03-03");
	assert.deepEqual(outcome.orderIds, [A, B]);
});

test("page numbers that contradict each other prove nothing", async () => {
	for (const contradiction of [
		// The page data ends at page 1; the rendered links go on.
		html(order(A), links(1, 2), pageData({ page: 1, pages: pages(1) })),
		// Rendered links without a readable number.
		html(
			order(A),
			'<nav aria-label="Pagination"><a href="?page=next">Next</a></nav>',
		),
		// A list that does not say which page this is.
		html(order(A), pageData({ pages: pages(1) })),
	])
		assertAllWeCouldSee(await run([contradiction]), "2026-03-03");
	assertAllWeCouldSee(
		await run([
			listPage(1, 2, order(A)),
			// Page 2 of a list that now ends at page 1.
			html(order(B), pageData({ pages: pages(1) })),
		]),
		"2026-03-03",
	);
});

test("an empty page after the first page does not end the list", async () => {
	assertAllWeCouldSee(
		await run([listPage(1, 2, order(A)), html(pageData({ pages: pages(1) }))]),
		"2026-03-03",
	);
});

test("H-E-B's empty message completes an account that never had orders", async () => {
	assertComplete(await run([EMPTY]), []);
});

test("a list that shrinks to empty is not complete", async () => {
	assertAllWeCouldSee(
		await run([EMPTY], {
			state: {
				orders: {
					checkpoint: new Date().toISOString().slice(0, 10),
					read_to_end: { orders: null },
				},
			},
		}),
	);
});

test("a page other than the one asked for is a failed read", async () => {
	for (const wrongPage of [
		html(order(B), pageData({ page: 1, pages: pages(2) })),
		html(order(B), links(1, 2)),
	]) {
		const outcome = await run([listPage(1, 2, order(A)), wrongPage]);
		assertFailedRead(outcome, "list_page_not_the_one_requested");
		assert.deepEqual(outcome.orderIds, [A]);
	}
});

test("a repeated page is a failed read; one order seen twice is not", async () => {
	assertFailedRead(
		await run([listPage(1, 2, order(A)), listPage(2, 2, order(A))]),
		"list_page_repeated",
	);
	assertComplete(
		await run([listPage(1, 2, order(A)), listPage(2, 2, order(A), order(B))]),
		[A, B],
	);
});

test("an order that cannot be read is a failed read; the other orders are kept", async () => {
	const unknown = await run([listPage(1, 1, order(A),
		'<a href="/my-account/order-history/">Mar 3, 2026 $10.00, 1 items</a>')]);
	assertFailedRead(unknown, "order_row_unreadable");
	assert.deepEqual(unknown.orderIds, [A]);

	const gaps: unknown[] = [];
	const known = await run([listPage(1, 1, order(A), order(B, "Date unavailable"))], {
		itemNotRead: async (item) => { gaps.push(item); },
	});
	assert.equal(known.thrown, null);
	assert.deepEqual(known.failedReads, []);
	assert.deepEqual(known.orderIds, [A]);
	assert.deepEqual(known.saved, ["orders"]);
	assert.deepEqual(known.coverage, [["orders", 2, 1]]);
	assert.deepEqual(known.cursor?.read_to_end, {});
	assert.deepEqual(known.cursor?.enumerated_to_end, { orders: null });
	assert.equal(known.cursor?.checkpoint, "2026-03-03");
	assert.equal(gaps.length, 1);
	assert.equal((gaps[0] as { recordKey: string }).recordKey, B);
	const retried = await run([listPage(1, 1, order(A), order(B))], {
		state: { orders: known.cursor },
	});
	assert.deepEqual(retried.orderIds, [B]);
	assert.deepEqual(retried.cursor?.read_to_end, { orders: null });
});

test("an owed older order is recovered with one extra list page, not a full replay", async () => {
	const pages = (date: string) => [
		listPage(1, 3, order(A, "Dec 20, 2026")),
		listPage(2, 3, order(C, "May 9, 2024")),
		listPage(3, 3, order(B, date)),
	];
	const gaps: Parameters<NonNullable<BrowserCollectContext["itemNotRead"]>>[0][] = [];
	const first = await run(pages("Date unavailable"), { itemNotRead: async (item) => { gaps.push(item); } });
	assert.equal(first.cursor?.checkpoint, "2026-12-20");
	assert.deepEqual(first.cursor?.enumerated_to_end, { orders: null });
	assert.deepEqual(first.pagesRead, [1, 2, 3]);
	assert.deepEqual(first.cursor?.order_list_debt, [{ id: B, page: 3, phase: "hint" }]);
	const recovered = await run(pages("May 8, 2024"), {
		state: { orders: first.cursor },
		itemNotRead: async () => {},
		detailGaps: [{ stream: "orders", status: "pending", gap_id: "fictional-gap",
			record_key: B, reference_only: true, detail_locator: gaps[0]?.locator }],
	});
	assert.deepEqual(recovered.pagesRead, [3, 1, 2]);
	assert.deepEqual(recovered.orderIds, [B]);
	assert.equal(recovered.cursor?.order_list_debt, undefined);
	assert.deepEqual(recovered.cursor?.read_to_end, { orders: null });

	// The gap report survives a stop before the first cursor is saved.
	const interrupted = await run(pages("May 8, 2024"), {
		state: {},
		itemNotRead: async () => {},
		detailGaps: [{ stream: "orders", status: "pending", gap_id: "fictional-gap",
			record_key: B, reference_only: true, detail_locator: gaps[0]?.locator }],
	});
	assert.deepEqual(interrupted.pagesRead, [3, 1, 2, 3]);
	assert.equal(interrupted.orderIds.filter((id) => id === B).length, 1);
	assert.equal(interrupted.cursor?.order_list_debt, undefined);
});

test("a record outside the selected order IDs is neither owed nor covered", async () => {
	const gaps: unknown[] = [];
	const result = await run([listPage(1, 1, order(A), order(B, "Date unavailable"))], {
		itemNotRead: async (item) => { gaps.push(item); },
		isRecordSelected: (_stream, data) => data.id === A,
	});
	assert.deepEqual(gaps, []);
	assert.deepEqual(result.orderIds, [A]);
	assert.deepEqual(result.coverage, [["orders", 1, 1]]);
	assert.equal(result.cursor?.order_list_debt, undefined);
});

test("H-E-B's own error message is a failed read; the orders shown are kept", async () => {
	const outcome = await run([
		html(
			order(A),
			links(1, 1),
			pageData({ errorMessage: "Unavailable", page: 1, pages: pages(1) }),
		),
	]);
	assertFailedRead(outcome, "list_page_reported_error");
	assert.deepEqual(outcome.orderIds, [A]);
});

test("an error page part way is a failed read and keeps earlier orders", async () => {
	const outcome = await run([listPage(1, 2, order(A)), 503]);
	assertFailedRead(outcome, "navigation_failed");
	assert.deepEqual(outcome.orderIds, [A]);
});

test("a sign-in page part way ends the run and finishes nothing", async () => {
	const outcome = await run([listPage(1, 2, order(A)), SIGN_IN]);
	assert.match(String(outcome.thrown), /heb_session_required/);
	assert.deepEqual(outcome.saved, []);
	assert.deepEqual(outcome.coverage, []);
});

const OLD = "Jan 5, 2024";
const THREE_PAGES = [
	listPage(1, 3, order(A)),
	listPage(2, 3, order(B, OLD)),
	listPage(3, 3, order(C, OLD)),
];

test("a later sync joins the orders of a proven earlier read and completes", async () => {
	const first = await run(THREE_PAGES);
	assertComplete(first, [A, B, C]);
	const second = await run(THREE_PAGES, { state: { orders: first.cursor } });
	assertComplete({ ...second, coverage: [["orders", 0, 0]] }, []);
	assert.deepEqual(second.coverage, [["orders", 2, 2]]);
	assert.deepEqual(second.pagesRead, [1, 2]);
	assert.deepEqual(second.cursor, first.cursor);
});

test("a position without proof of its read is not joined: the whole list is read", async () => {
	const outcome = await run(THREE_PAGES, {
		state: { orders: { checkpoint: "2026-03-03" } },
	});
	assertComplete(outcome, [A, B, C]);
	assert.deepEqual(outcome.pagesRead, [1, 2, 3]);
});

test("an order withheld by the date range arrives once the range includes it", async () => {
	const site = [listPage(1, 1, order(A))];
	const before = await run(site, {
		emitRecord: async () => {},
		isRecordSelected: () => false,
	});
	assertComplete({ ...before, coverage: [["orders", 0, 0]] }, []);
	const after = await run(site, {
		isRecordSelected: () => true,
		state: { orders: before.cursor },
	});
	assertComplete(after, [A]);
});

/** Like the runtime, withholds the orders before `since`. */
const from = (since: string) => {
	const isRecordSelected = (_stream: string, data: Record<string, unknown>) =>
		String(data.order_date) >= since;
	return { isRecordSelected };
};

test("older orders arrive after the start date is moved back or removed", async () => {
	const site = [
		listPage(1, 3, order(A)),
		listPage(2, 3, order(B, OLD)),
		listPage(3, 3, order(C, "Jan 2, 2024")),
	];
	const recent = await run(site, from("2026-01-01"), ["orders"], "2026-01-01");
	assert.deepEqual(recent.pagesRead, [1, 2, 3]);
	const state = { orders: recent.cursor };

	// The same or a later start date asks for nothing new: stop early.
	for (const since of ["2026-01-01", "2026-02-01T00:00:00Z"]) {
		const same = await run(site, { state }, ["orders"], since);
		assert.deepEqual(same.pagesRead, [1, 2]);
	}
	const earlier = await run(
		site,
		{ ...from("2024-01-03"), state },
		["orders"],
		"2024-01-03",
	);
	assert.deepEqual(earlier.pagesRead, [1, 2, 3]);
	const all = await run(site, { state });
	assert.deepEqual(all.pagesRead, [1, 2, 3]);
	assert.ok([B, C].every((id) => all.orderIds.includes(id)));
	assert.deepEqual(all.cursor?.read_to_end, { orders: null });
});

test("items that are switched on later are read for the older orders too", async () => {
	const orders = await run(THREE_PAGES);
	const items = await run(THREE_PAGES, { state: { orders: orders.cursor } }, [
		"orders",
		"order_items",
	]);
	assert.deepEqual(
		[A, B, C].filter((id) => !items.itemsAskedFor.has(id)),
		[],
	);
});

test("a list that gets shorter during the read is all we could see", async () => {
	assertAllWeCouldSee(
		await run([listPage(1, 3, order(A)), listPage(2, 2, order(B, OLD))]),
		"2024-01-05",
	);
});

test("an account without orders completes its items too", async () => {
	const outcome = await run([EMPTY], {}, ["orders", "order_items"]);
	assert.deepEqual(outcome.saved, ["orders"]);
	assert.deepEqual(outcome.coverage, [
		["orders", 0, 0],
		["order_items", 0, 0],
	]);
});
