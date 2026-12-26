// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Shop serves order history on shop.com from a JSON endpoint, not an Apollo
 * cache. These tests drive the reshaping of that endpoint's replies and the
 * paging reader with synthetic replies shaped like the live ones
 * (`deliveriesOrdersList.{nodes, pageInfo}`), and prove what may and may not
 * claim a complete history.
 */

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { collectShopify, shopRunDeadline } from "./index.ts";
import {
	createOrderHistoryApiReader as createBothListsReader,
	type FetchOrderHistoryPage,
	type OrderHistoryApiReply,
	orderHistoryPagesToCache,
	readOrderHistoryConnection,
} from "./order-history-api.ts";
import {
	canonicalShopUrl,
	extractOrdersWithCoverage,
	hasNextOrdersPage,
	hasOrderCountMismatch,
	hasVerifiedOrdersEnd,
} from "./parsers.ts";

const ORDER_A = "11111111-aaaa-4aaa-8aaa-111111111111";
test("Shop display URLs preserve the path, query and fragment across domains", () => {
	assert.equal(
		canonicalShopUrl("https://shop.com/example?view=compact#section"),
		"https://shop.app/example?view=compact#section",
	);
});

test("Shop display normalization leaves a non-URL label unchanged", () => {
	assert.equal(canonicalShopUrl("example-label"), "example-label");
});

const ORDER_B = "22222222-bbbb-4bbb-8bbb-222222222222";
const ORDER_C = "33333333-cccc-4ccc-8ccc-333333333333";

function orderNode(
	id: string,
	overrides: Record<string, unknown> = {},
): Record<string, unknown> {
	return {
		__typename: "Order",
		id,
		createdAt: "2026-01-15T10:00:00Z",
		displayStatus: "paid",
		effectiveTotalPrice: {
			__typename: "MoneyV2",
			amount: "0.0",
			currencyCode: "USD",
		},
		totalPriceAfterOfferApplied: null,
		totalItemCount: 1,
		shop: { __typename: "Shop", name: "Example Shop" },
		lineItems: {
			__typename: "LineItemConnection",
			nodes: [{ __typename: "LineItem", productTitle: "Example Item" }],
		},
		...overrides,
	};
}

function reply(
	nodes: unknown[],
	pageInfo: { hasNextPage: boolean; endCursor?: string | null },
	extra: Record<string, unknown> = {},
): OrderHistoryApiReply {
	return {
		status: 200,
		body: {
			deliveriesOrdersList: {
				__typename: "DeliveriesOrdersListConnection",
				nodes,
				pageInfo: { __typename: "PageInfo", endCursor: null, ...pageInfo },
				...extra,
			},
			accounts: [],
		},
	};
}

/** The real reader for an account whose archived list is empty. */
function createOrderHistoryApiReader({
	fetchPage,
	...options
}: Parameters<typeof createBothListsReader>[0]) {
	return createBothListsReader({
		...options,
		fetchPage: (request) =>
			request.archived
				? Promise.resolve(reply([], { hasNextPage: false }))
				: fetchPage(request),
	});
}

function pagesOf(...replies: OrderHistoryApiReply[]) {
	let after: string | null = null;
	return replies.map((entry) => {
		const connection = readOrderHistoryConnection(entry);
		assert.ok(connection, "fixture reply must be readable");
		const page = { after, archived: false, connection };
		after =
			typeof connection.pageInfo.endCursor === "string"
				? connection.pageInfo.endCursor
				: null;
		return page;
	});
}

test("one order with a terminal pageInfo is read and proves the end of the list", () => {
	const cache = orderHistoryPagesToCache(
		pagesOf(reply([orderNode(ORDER_A)], { hasNextPage: false })),
	);
	const coverage = extractOrdersWithCoverage(cache);
	assert.deepEqual(
		coverage.orders.map((order) => [
			order.id,
			order.totalCents,
			order.currency,
			order.merchantName,
		]),
		[[ORDER_A, 0, "USD", "Example Shop"]],
	);
	assert.deepEqual(coverage.orders[0]?.lineItemTitles, ["Example Item"]);
	assert.equal(coverage.discardedRows, 0);
	assert.equal(hasVerifiedOrdersEnd(cache), true);
	assert.equal(hasNextOrdersPage(cache), false);
});

test("order coverage rejects an impossible source calendar date but keeps a leap day with an offset", () => {
	const impossible = orderNode(ORDER_A, { createdAt: "2026-02-29T10:00:00Z" });
	const leapDay = "2028-02-29T23:30:00-08:00";
	const valid = orderNode(ORDER_B, { createdAt: leapDay });
	const cache = orderHistoryPagesToCache(
		pagesOf(reply([impossible, valid], { hasNextPage: false })),
	);
	const coverage = extractOrdersWithCoverage(cache);

	assert.equal(coverage.discardedRows, 1);
	assert.deepEqual(
		coverage.orders.map((order) => [order.id, order.placedAt]),
		[[ORDER_B, leapDay]],
	);
});

test("a cursor chain from the first page to a terminal page proves the end", () => {
	const cache = orderHistoryPagesToCache(
		pagesOf(
			reply([orderNode(ORDER_A), orderNode(ORDER_B)], {
				hasNextPage: true,
				endCursor: "cursor-1",
			}),
			reply([orderNode(ORDER_C)], { hasNextPage: false }),
		),
	);
	assert.deepEqual(
		extractOrdersWithCoverage(cache).orders.map((order) => order.id),
		[ORDER_A, ORDER_B, ORDER_C],
	);
	assert.equal(hasVerifiedOrdersEnd(cache), true);
});

test("pages that still advertise a next page do not prove the end", () => {
	const cache = orderHistoryPagesToCache(
		pagesOf(
			reply([orderNode(ORDER_A)], { hasNextPage: true, endCursor: "cursor-1" }),
		),
	);
	assert.equal(extractOrdersWithCoverage(cache).orders.length, 1);
	assert.equal(hasNextOrdersPage(cache), true);
	assert.equal(hasVerifiedOrdersEnd(cache), false);
});

test("a stated total that differs from the orders read is a mismatch, not proof", () => {
	const cache = orderHistoryPagesToCache(
		pagesOf(
			reply([orderNode(ORDER_A)], { hasNextPage: false }, { totalCount: 2 }),
		),
	);
	assert.equal(extractOrdersWithCoverage(cache).orders.length, 1);
	assert.equal(hasOrderCountMismatch(cache), true);
});

test("a stated total equal to the orders read is not a mismatch", () => {
	const cache = orderHistoryPagesToCache(
		pagesOf(
			reply([orderNode(ORDER_A)], { hasNextPage: false }, { totalCount: 1 }),
		),
	);
	assert.equal(hasOrderCountMismatch(cache), false);
	assert.equal(hasVerifiedOrdersEnd(cache), true);
});

test("a delivery node contributes the order it belongs to, and a node with no order identity is an unreadable row", () => {
	const cache = orderHistoryPagesToCache(
		pagesOf(
			reply(
				[
					{
						__typename: "Delivery",
						id: "delivery-1",
						order: orderNode(ORDER_A),
					},
					{ __typename: "Delivery", id: "delivery-2", order: null },
					{ __typename: "Order" },
				],
				{ hasNextPage: false },
			),
		),
	);
	const coverage = extractOrdersWithCoverage(cache);
	assert.deepEqual(
		coverage.orders.map((order) => order.id),
		[ORDER_A],
	);
	assert.equal(coverage.unidentifiedRows.length, 2);
	assert.equal(coverage.discoveredRows, 3);
});

test("a delivery that repeats an order keeps the fields an earlier node supplied", () => {
	const cache = orderHistoryPagesToCache(
		pagesOf(
			reply(
				[
					orderNode(ORDER_A),
					{ __typename: "Delivery", id: "delivery-1", order: { id: ORDER_A } },
				],
				{ hasNextPage: false },
			),
		),
	);
	assert.deepEqual(
		extractOrdersWithCoverage(cache).orders.map((order) => order.merchantName),
		["Example Shop"],
	);
});

test("an order whose fields Shop did not return is withheld, not emitted half-read", () => {
	const { totalItemCount: _omitted, ...partial } = orderNode(ORDER_A);
	const coverage = extractOrdersWithCoverage(
		orderHistoryPagesToCache(pagesOf(reply([partial], { hasNextPage: false }))),
	);
	assert.equal(coverage.orders.length, 0);
	assert.equal(coverage.discardedRows, 1);
});

test("only a 200 reply with a readable connection and no error is a usable page", () => {
	const nodes = [orderNode(ORDER_A)];
	assert.ok(readOrderHistoryConnection(reply(nodes, { hasNextPage: false })));
	assert.equal(
		readOrderHistoryConnection({
			status: 401,
			body: { error: "UNAUTHORIZED" },
		}),
		null,
	);
	assert.equal(
		readOrderHistoryConnection({
			status: 200,
			body: { error: "UNAUTHORIZED" },
		}),
		null,
	);
	assert.equal(readOrderHistoryConnection({ status: 500, body: null }), null);
	assert.equal(readOrderHistoryConnection({ status: 0, body: null }), null);
	assert.equal(
		readOrderHistoryConnection({
			status: 200,
			body: { deliveriesOrdersList: { nodes } },
		}),
		null,
	);
	assert.equal(
		readOrderHistoryConnection({
			status: 200,
			body: {
				deliveriesOrdersList: { nodes, pageInfo: { hasNextPage: "no" } },
			},
		}),
		null,
	);
});

test("a nested partial or malformed error field cannot prove an empty history", () => {
	const terminal = { hasNextPage: false };
	assert.ok(
		readOrderHistoryConnection(
			reply([], terminal, { errors: [], partial: false }),
		),
	);
	for (const extra of [
		{ partial: true },
		{ errors: { message: "synthetic failure" } },
	]) {
		assert.equal(readOrderHistoryConnection(reply([], terminal, extra)), null);
	}
});

test("a terminal page with missing or non-array nodes is not an empty result", () => {
	const terminal = { hasNextPage: false };
	assert.ok(readOrderHistoryConnection(reply([], terminal)));
	for (const nodes of [undefined, null, {}]) {
		assert.equal(
			readOrderHistoryConnection(reply([], terminal, { nodes })),
			null,
		);
	}
});

test("the reader pages from the first page by cursor and stops at the terminal page", async () => {
	const requests: Array<{ after: string | null; pageSize: number }> = [];
	const replies = new Map<string | null, OrderHistoryApiReply>([
		[
			null,
			reply([orderNode(ORDER_A)], { hasNextPage: true, endCursor: "cursor-1" }),
		],
		["cursor-1", reply([orderNode(ORDER_B)], { hasNextPage: false })],
	]);
	const reader = createOrderHistoryApiReader({
		fetchPage: async (request) => {
			requests.push(request);
			return replies.get(request.after) ?? { status: 500, body: null };
		},
	});
	const cache = await reader.read();
	assert.ok(cache);
	assert.deepEqual(requests, [
		{ after: null, archived: false, pageSize: 10 },
		{ after: "cursor-1", archived: false, pageSize: 10 },
	]);
	assert.equal(hasVerifiedOrdersEnd(cache), true);
	await reader.read();
	assert.equal(requests.length, 2, "a finished walk is not re-fetched");
});

test("the reader returns what it has when its time box is spent and continues on the next read", async () => {
	let clock = 0;
	const reader = createOrderHistoryApiReader({
		readBudgetMs: 100,
		now: () => clock,
		fetchPage: async ({ after }) => {
			clock += 60;
			const index = after === null ? 0 : Number(after.replace("cursor-", ""));
			return reply(
				[orderNode(`order-${String(index)}`)],
				index >= 3
					? { hasNextPage: false }
					: { hasNextPage: true, endCursor: `cursor-${String(index + 1)}` },
			);
		},
	});
	const first = await reader.read();
	assert.ok(first);
	assert.equal(extractOrdersWithCoverage(first).orders.length, 2);
	assert.equal(hasVerifiedOrdersEnd(first), false);
	clock += 1_000;
	const second = await reader.read();
	assert.ok(second);
	assert.equal(extractOrdersWithCoverage(second).orders.length, 4);
	assert.equal(hasVerifiedOrdersEnd(second), true, "both lists reached their ends");
	const third = await reader.read();
	assert.ok(third);
	assert.equal(extractOrdersWithCoverage(third).orders.length, 4);
	assert.equal(hasVerifiedOrdersEnd(third), true);
});

test("a failed later page leaves the history unproven but keeps the orders read", async () => {
	const reader = createOrderHistoryApiReader({
		fetchPage: async ({ after }) =>
			after === null
				? reply([orderNode(ORDER_A)], {
						hasNextPage: true,
						endCursor: "cursor-1",
					})
				: { status: 500, body: null },
	});
	const cache = await reader.read();
	assert.ok(cache);
	assert.equal(extractOrdersWithCoverage(cache).orders.length, 1);
	assert.equal(hasVerifiedOrdersEnd(cache), false);
	assert.equal(hasNextOrdersPage(cache), true);
});

test("the reader gives up on an endpoint that never returns a usable first page", async () => {
	let calls = 0;
	const reader = createOrderHistoryApiReader({
		fetchPage: async () => {
			calls += 1;
			return { status: 401, body: { error: "UNAUTHORIZED" } };
		},
	});
	const attempts = [
		await reader.read(),
		await reader.read(),
		await reader.read(),
		await reader.read(),
		await reader.read(),
	];
	assert.deepEqual(attempts, [null, null, null, null, null]);
	assert.equal(calls, 3);
});

test("a page that says more exist but repeats its cursor ends the walk unproven", async () => {
	let calls = 0;
	const reader = createOrderHistoryApiReader({
		fetchPage: async () => {
			calls += 1;
			return reply([orderNode(`order-${String(calls)}`)], {
				hasNextPage: true,
				endCursor: "cursor-1",
			});
		},
	});
	const cache = await reader.read();
	assert.ok(cache);
	assert.equal(calls, 2);
	assert.equal(hasVerifiedOrdersEnd(cache), false);
});

test("a duplicate-only intermediate page with a fresh cursor links to new orders", async () => {
	const calls: Array<string | null> = [];
	const responses = [
		reply([orderNode(ORDER_A)], { hasNextPage: true, endCursor: "cursor-1" }),
		reply([orderNode(ORDER_A)], { hasNextPage: true, endCursor: "cursor-2" }),
		reply([orderNode(ORDER_B)], { hasNextPage: false }),
	];
	const reader = createOrderHistoryApiReader({
		now: () => 0,
		fetchPage: async ({ after }) => {
			calls.push(after);
			const response = responses.shift();
			assert.ok(response);
			return response;
		},
	});
	const cache = await reader.read();
	assert.ok(cache);
	assert.deepEqual(calls, [null, "cursor-1", "cursor-2"]);
	assert.deepEqual(
		extractOrdersWithCoverage(cache).orders.map(({ id }) => id),
		[ORDER_A, ORDER_B],
	);
	assert.equal(hasVerifiedOrdersEnd(cache), true);
});

test("repeated overlap cannot keep following fresh cursors indefinitely", async () => {
	const calls: Array<string | null> = [];
	const reader = createOrderHistoryApiReader({
		now: () => 0,
		fetchPage: async ({ after }) => {
			calls.push(after);
			assert.ok(calls.length <= 4, "overlap must be bounded");
			return reply([orderNode(ORDER_A)], {
				hasNextPage: true,
				endCursor: `cursor-${calls.length}`,
			});
		},
	});
	const cache = await reader.read();
	assert.ok(cache);
	assert.deepEqual(calls, [null, "cursor-1", "cursor-2", "cursor-3"]);
	assert.equal(hasVerifiedOrdersEnd(cache), false);
	await reader.read();
	assert.equal(calls.length, 4);
});

test("the reader resets its failure counter after a usable continuation", async () => {
	const calls: Array<string | null> = [];
	const responses: OrderHistoryApiReply[] = [
		{ status: 503, body: null },
		{ status: 503, body: null },
		reply([orderNode(ORDER_A)], { hasNextPage: true, endCursor: "next-page" }),
		{ status: 503, body: null },
		{ status: 503, body: null },
		reply([orderNode(ORDER_B)], { hasNextPage: false }),
	];
	const reader = createOrderHistoryApiReader({
		now: () => 0,
		fetchPage: async ({ after }) => {
			calls.push(after);
			const response = responses.shift();
			assert.ok(response);
			return response;
		},
	});
	assert.equal(await reader.read(), null);
	assert.equal(await reader.read(), null);
	assert.ok(await reader.read());
	assert.ok(await reader.read());
	const final = await reader.read();
	assert.ok(final);
	assert.deepEqual(
		extractOrdersWithCoverage(final).orders.map(({ id }) => id),
		[ORDER_A, ORDER_B],
	);
	assert.equal(hasVerifiedOrdersEnd(final), true);
	assert.deepEqual(calls, [
		null,
		null,
		null,
		"next-page",
		"next-page",
		"next-page",
	]);
});

test("a nonterminal page without a continuation cursor cannot prove completeness", async () => {
	let calls = 0;
	const reader = createOrderHistoryApiReader({
		fetchPage: async () => {
			calls += 1;
			return reply([orderNode(ORDER_A)], {
				hasNextPage: true,
				endCursor: null,
			});
		},
	});
	const cache = await reader.read();
	assert.ok(cache);
	assert.equal(hasVerifiedOrdersEnd(cache), false);
	assert.deepEqual(
		extractOrdersWithCoverage(cache).orders.map(({ id }) => id),
		[ORDER_A],
	);
	assert.ok(await reader.read());
	assert.equal(calls, 1);
});

test("the page ceiling stops the walk with more pages still advertised", async () => {
	const reader = createOrderHistoryApiReader({
		maxPages: 2,
		fetchPage: async ({ after }) => {
			const index = after === null ? 0 : Number(after.replace("cursor-", ""));
			return reply([orderNode(`order-${String(index)}`)], {
				hasNextPage: true,
				endCursor: `cursor-${String(index + 1)}`,
			});
		},
	});
	const cache = await reader.read();
	assert.ok(cache);
	assert.equal(extractOrdersWithCoverage(cache).orders.length, 2);
	assert.equal(hasNextOrdersPage(cache), true);
	assert.equal(hasVerifiedOrdersEnd(cache), false);
});

test("checking empty-history proof before a read neither fetches nor proves emptiness", async () => {
	let fetches = 0;
	const reader = createOrderHistoryApiReader({
		fetchPage: async () => {
			fetches += 1;
			return reply([], { hasNextPage: false });
		},
	});
	assert.equal(await reader.provesEmptyHistory(), false);
	assert.equal(fetches, 0);
	await reader.read();
	assert.equal(await reader.provesEmptyHistory(), true);
	assert.equal(fetches, 1);
});

test("reading a terminal cache again retains the completed snapshot without another fetch", async () => {
	let fetches = 0;
	const reader = createOrderHistoryApiReader({
		fetchPage: async () => {
			fetches += 1;
			return reply([orderNode(ORDER_A)], { hasNextPage: false });
		},
	});
	const first = await reader.read();
	const second = await reader.read();
	assert.ok(first && second);
	assert.deepEqual(second, first);
	assert.equal(hasVerifiedOrdersEnd(second), true);
	assert.equal(fetches, 1);
});

test("only an empty terminal first page that states no other total proves an empty history", async () => {
	const proves = async (first: OrderHistoryApiReply): Promise<boolean> => {
		const reader = createOrderHistoryApiReader({
			fetchPage: async () => first,
		});
		await reader.read();
		return reader.provesEmptyHistory();
	};
	assert.equal(await proves(reply([], { hasNextPage: false })), true);
	assert.equal(
		await proves(reply([], { hasNextPage: false }, { totalCount: 0 })),
		true,
	);
	assert.equal(
		await proves(reply([], { hasNextPage: false }, { totalCount: 3 })),
		false,
	);
	assert.equal(
		await proves(reply([], { hasNextPage: true, endCursor: "cursor-1" })),
		false,
	);
	assert.equal(
		await proves(reply([orderNode(ORDER_A)], { hasNextPage: false })),
		false,
	);
	assert.equal(
		await proves({ status: 401, body: { error: "UNAUTHORIZED" } }),
		false,
	);
});

test("every API page and terminal cache read stays bound to the originating document", async () => {
	for (const phase of [
		"during_fetch",
		"between_pages",
		"cached_terminal",
		"cached_empty",
	] as const) {
		let navigation = "nav-1";
		let fetches = 0;
		const reader = createOrderHistoryApiReader({
			readPageIdentity: async () => ({
				url: "https://shop.com/account/order-history",
				navigation,
			}),
			readBudgetMs: phase === "between_pages" ? 0 : 1_500,
			fetchPage: async () => {
				fetches += 1;
				if (phase === "during_fetch") navigation = "nav-2";
				return reply(
					phase === "cached_empty" ? [] : [orderNode(ORDER_A)],
					phase === "between_pages"
						? { hasNextPage: true, endCursor: "cursor-1" }
						: { hasNextPage: false },
				);
			},
		});
		const first = await reader.read();
		if (phase === "during_fetch") assert.equal(first, null);
		else assert.ok(first);
		navigation = "nav-2";
		assert.equal(
			await reader.provesEmptyHistory(),
			false,
			"empty proof checks its source before reuse",
		);
		assert.equal(await reader.read(), null, phase);
		assert.equal(await reader.provesEmptyHistory(), false);
		assert.equal(
			fetches,
			1,
			"a changed document must not fetch the old cursor",
		);
		navigation = "nav-1";
		assert.equal(await reader.read(), null, "rejected readers stay rejected");
	}
});

test("HTTP 200 error and partial envelopes cannot add nodes or close a valid earlier page", async () => {
	for (const envelope of [
		{ error: "POST_NOT_SUPPORTED" },
		{ errors: [{ message: "partial failure" }] },
		{ partial: true },
	]) {
		const terminal = reply([orderNode(ORDER_B)], { hasNextPage: false });
		const invalid = {
			status: 200,
			body: { ...(terminal.body as Record<string, unknown>), ...envelope },
		};
		assert.equal(readOrderHistoryConnection(invalid), null);
		const reader = createOrderHistoryApiReader({
			fetchPage: async ({ after }) =>
				after === null
					? reply([orderNode(ORDER_A)], {
							hasNextPage: true,
							endCursor: "cursor-1",
						})
					: invalid,
		});
		for (let attempt = 0; attempt < 4; attempt += 1) {
			const cache = await reader.read();
			assert.ok(cache);
			assert.deepEqual(
				extractOrdersWithCoverage(cache).orders.map((order) => order.id),
				[ORDER_A],
			);
			assert.equal(hasVerifiedOrdersEnd(cache), false);
		}
	}
});

test("explicitly empty error annotations do not invalidate a complete reply", () => {
	const nodes = [orderNode(ORDER_A)];
	const pageInfo = { hasNextPage: false, endCursor: null };
	const absentError = { error: null, errors: [], partial: false };
	const decoded = readOrderHistoryConnection({
		status: 200,
		body: {
			...absentError,
			deliveriesOrdersList: { nodes, pageInfo, ...absentError },
		},
	});
	assert.deepEqual(decoded?.nodes, nodes);
	assert.deepEqual(decoded?.pageInfo, pageInfo);
});

test("numeric and string order IDs normalize to the same cache entity", () => {
	const cache = orderHistoryPagesToCache([
		{
			after: null,
			archived: false,
			connection: {
				nodes: [
					orderNode("42", { id: 42 }),
					{ __typename: "Delivery", order: { id: "42" } },
				],
				pageInfo: { hasNextPage: false },
			},
		},
	]);
	assert.deepEqual(
		Object.keys(cache).filter((key) => key.startsWith("Order:")),
		["Order:42"],
	);
	assert.equal(
		(cache["Order:42"] as Record<string, unknown>).createdAt,
		"2026-01-15T10:00:00Z",
	);
	assert.equal(
		(cache["Order:42"] as Record<string, unknown>).displayStatus,
		"paid",
	);
});

test("Shop HTTP 0 that outlasts three reads does not stop the reader from recovering", async () => {
	let calls = 0;
	const reader = createOrderHistoryApiReader({
		fetchPage: async ({ after }) => {
			calls += 1;
			if (calls <= 3) return { status: 0, body: null };
			return after === null
				? reply([orderNode(ORDER_A)], { hasNextPage: false })
				: { status: 500, body: null };
		},
	});
	assert.equal(await reader.read(), null);
	assert.equal(await reader.read(), null);
	assert.equal(await reader.read(), null);
	const cache = await reader.read();
	assert.ok(cache);
	assert.equal(extractOrdersWithCoverage(cache).orders.length, 1);
	assert.equal(hasVerifiedOrdersEnd(cache), true);
});

test("Shop HTTP 429 that outlasts three reads does not stop the reader from recovering", async () => {
	let calls = 0;
	const reader = createOrderHistoryApiReader({
		fetchPage: async ({ after }) => {
			calls += 1;
			if (calls <= 3) return { status: 429, body: null };
			return after === null
				? reply([orderNode(ORDER_A)], { hasNextPage: false })
				: { status: 500, body: null };
		},
	});
	assert.equal(await reader.read(), null);
	assert.equal(await reader.read(), null);
	assert.equal(await reader.read(), null);
	const cache = await reader.read();
	assert.ok(cache);
	assert.equal(extractOrdersWithCoverage(cache).orders.length, 1);
	assert.equal(hasVerifiedOrdersEnd(cache), true);
});

test("Shop HTTP 503 that outlasts three reads does not stop the reader from recovering", async () => {
	let calls = 0;
	const reader = createOrderHistoryApiReader({
		fetchPage: async ({ after }) => {
			calls += 1;
			if (calls <= 3) return { status: 503, body: null };
			return after === null
				? reply([orderNode(ORDER_A)], { hasNextPage: false })
				: { status: 500, body: null };
		},
	});
	assert.equal(await reader.read(), null);
	assert.equal(await reader.read(), null);
	assert.equal(await reader.read(), null);
	const cache = await reader.read();
	assert.ok(cache);
	assert.equal(extractOrdersWithCoverage(cache).orders.length, 1);
	assert.equal(hasVerifiedOrdersEnd(cache), true);
});

/** Answers each list by its own cursor; anything else is a refused request. */
function twoLists(lists: {
	current: Record<string, OrderHistoryApiReply>;
	archived: Record<string, OrderHistoryApiReply>;
}): { fetchPage: FetchOrderHistoryPage; requests: string[] } {
	const requests: string[] = [];
	return {
		requests,
		fetchPage: ({ after, archived }) => {
			const list = archived ? "archived" : "current";
			requests.push(`${list} ${after ?? "first"}`);
			return Promise.resolve(
				lists[list][after ?? "first"] ?? { status: 400, body: null },
			);
		},
	};
}

test("archived orders are read from Shop's second list, page by page", async () => {
	const { fetchPage, requests } = twoLists({
		current: { first: reply([orderNode(ORDER_A)], { hasNextPage: false }) },
		archived: {
			first: reply([orderNode(ORDER_B)], {
				hasNextPage: true,
				endCursor: "old-1",
			}),
			"old-1": reply([orderNode(ORDER_C)], { hasNextPage: false }),
		},
	});
	const cache = await createBothListsReader({ fetchPage }).read();
	assert.ok(cache);
	assert.deepEqual(requests, [
		"current first",
		"archived first",
		"archived old-1",
	]);
	assert.deepEqual(
		extractOrdersWithCoverage(cache).orders.map((order) => order.id),
		[ORDER_A, ORDER_B, ORDER_C],
	);
	assert.equal(hasVerifiedOrdersEnd(cache), true);
	assert.equal(hasNextOrdersPage(cache), false);
});

test("a long current list gets three turns before archived across read time boxes", async () => {
	const { fetchPage, requests } = twoLists({
		current: {
			first: reply([orderNode(ORDER_A)], { hasNextPage: true, endCursor: "current-1" }),
			"current-1": reply([orderNode(ORDER_B)], { hasNextPage: true, endCursor: "current-2" }),
			"current-2": reply([orderNode("current-tail")], { hasNextPage: false }),
		},
		archived: {
			first: reply([orderNode(ORDER_C)], { hasNextPage: false }),
		},
	});
	const reader = createBothListsReader({ fetchPage, readBudgetMs: 0, now: () => 0 });
	const first = await reader.read();
	assert.ok(first);
	assert.equal(hasVerifiedOrdersEnd(first), false);
	const second = await reader.read();
	assert.ok(second);
	assert.deepEqual(requests, ["current first", "current current-1"]);
	assert.equal(hasVerifiedOrdersEnd(second), false);
	const third = await reader.read();
	assert.ok(third);
	assert.equal(hasVerifiedOrdersEnd(third), false);
	const last = await reader.read();
	assert.ok(last);
	assert.equal(hasVerifiedOrdersEnd(last), true);
	assert.deepEqual(requests, ["current first", "current current-1", "current current-2", "archived first"]);
	assert.ok(extractOrdersWithCoverage(last).orders.some(({ id }) => id === ORDER_C));
});

test("a failing archived page leaves the current list able to advance", async () => {
	const { fetchPage, requests } = twoLists({
		current: {
			first: reply([orderNode(ORDER_A)], { hasNextPage: true, endCursor: "current-1" }),
			"current-1": reply([orderNode(ORDER_B)], { hasNextPage: true, endCursor: "current-2" }),
			"current-2": reply([orderNode("current-third")], { hasNextPage: true, endCursor: "current-3" }),
			"current-3": reply([orderNode("current-fourth")], { hasNextPage: false }),
		},
		archived: {},
	});
	const reader = createBothListsReader({ fetchPage, readBudgetMs: 0, now: () => 0 });
	assert.ok(await reader.read());
	assert.ok(await reader.read());
	assert.ok(await reader.read());
	assert.ok(await reader.read());
	const afterFailure = await reader.read();
	assert.ok(afterFailure);
	assert.deepEqual(requests, ["current first", "current current-1", "current current-2", "archived first", "current current-3"]);
	assert.equal(extractOrdersWithCoverage(afterFailure).orders.length, 4);
	assert.equal(hasVerifiedOrdersEnd(afterFailure), false);
});

test("a history whose archived list cannot be read is not complete", async () => {
	const { fetchPage } = twoLists({
		current: { first: reply([orderNode(ORDER_A)], { hasNextPage: false }) },
		archived: {},
	});
	const cache = await createBothListsReader({ fetchPage }).read();
	assert.ok(cache);
	assert.equal(extractOrdersWithCoverage(cache).orders.length, 1);
	assert.equal(hasVerifiedOrdersEnd(cache), false);
	assert.equal(hasNextOrdersPage(cache), true);
});

test("an account is empty only when both lists are", async () => {
	const empty = reply([], { hasNextPage: false });
	for (const [archived, expected] of [
		[{ first: empty }, true],
		[{ first: reply([orderNode(ORDER_A)], { hasNextPage: false }) }, false],
		[{}, false],
	] as const) {
		const { fetchPage } = twoLists({ current: { first: empty }, archived });
		const reader = createBothListsReader({ fetchPage });
		await reader.read();
		assert.equal(await reader.provesEmptyHistory(), expected);
	}
});

test("a stated total is compared with the orders of its own list", async () => {
	for (const [total, mismatch] of [
		[1, false],
		[2, true],
	] as const) {
		const { fetchPage } = twoLists({
			current: {
				first: reply(
					[orderNode(ORDER_A), orderNode(ORDER_B)],
					{ hasNextPage: false },
					{ totalCount: 2 },
				),
			},
			archived: {
				first: reply(
					[orderNode(ORDER_C)],
					{ hasNextPage: false },
					{ totalCount: total },
				),
			},
		});
		const cache = await createBothListsReader({ fetchPage }).read();
		assert.ok(cache);
		assert.equal(hasOrderCountMismatch(cache), mismatch);
	}
});

/**
 * One sync of the current and archived orders on a clock that only pages and
 * waits move: Shop takes 0.6 seconds for a page, and the sync has 90 seconds
 * unless the caller gives it `minutes`.
 */
async function timedSync(
	current: string[],
	archivedOrders: string[],
	minutes?: number,
) {
	mock.timers.enable({ apis: ["Date"], now: 0 });
	try {
		const messages: EmittedMessage[] = [];
		const ids: string[] = [];
		const pass = (ms: number): Promise<void> => {
			mock.timers.tick(ms);
			return Promise.resolve();
		};
		const reader = createBothListsReader({
			fetchPage: async ({ after, archived, pageSize }) => {
				await pass(600);
				const list = archived ? archivedOrders : current;
				const start = Number(after ?? 0);
				const end = start + pageSize;
				return reply(
					list.slice(start, end).map((id) => orderNode(id)),
					end < list.length
						? { hasNextPage: true, endCursor: String(end) }
						: { hasNextPage: false },
				);
			},
		});
		await collectShopify({
			emit: (message) => {
				messages.push(message);
				return Promise.resolve();
			},
			emitRecord: (_stream, record) => {
				ids.push(String(record.id));
				return Promise.resolve();
			},
			evidenceWait: pass,
			progress: () => Promise.resolve(),
			...(minutes === undefined
				? {}
				: {
						runDeadlineAt: shopRunDeadline({
							remainingWallClockMs: () => minutes * 60_000,
						}),
					}),
			readCache: () => reader.read(),
			requested: new Map([["orders", { name: "orders" }]]),
			scroll: () => Promise.resolve(),
			state: {},
			wait: pass,
		});
		return { elapsed: Date.now(), ids: new Set(ids), messages };
	} finally {
		mock.timers.reset();
	}
}

const orderIds = (prefix: string, count: number): string[] =>
	Array.from({ length: count }, (_, index) => `${prefix}-${String(index)}`);

test("a history too long for one sync keeps every order that was read", async () => {
	const current = orderIds("current", 600);
	const archivedOrders = orderIds("archived", 600);
	for (const list of [current, ["new", ...current]]) {
		const { elapsed, ids, messages } = await timedSync(list, archivedOrders);
		assert.ok(ids.has(list[0]!), "newest current order arrives");
		const currentRead = list.filter((id) => ids.has(id)).length;
		const archivedRead = archivedOrders.filter((id) => ids.has(id)).length;
		assert.ok(currentRead > 0 && archivedRead > 0);
		assert.ok(currentRead < list.length || archivedRead < archivedOrders.length);
		assert.ok(currentRead >= archivedRead, "current orders get priority without starving archived");
		assert.ok(elapsed < 90_000);
		assert.deepEqual(
			messages.flatMap((message) =>
				message.type === "SKIP_RESULT" ? [message.reason] : [],
			),
			["inventory_not_proven_complete"],
		);
		assert.equal(
			messages.some((message) => message.type === "STATE"),
			false,
		);
	}
});

test("a run takes the hosted app's time, so the same long history arrives whole", async () => {
	const current = orderIds("current", 600);
	const archivedOrders = orderIds("archived", 600);
	const { elapsed, ids, messages } = await timedSync(current, archivedOrders, 18);
	assert.deepEqual([...ids].sort(), [...current, ...archivedOrders].sort());
	assert.ok(elapsed > 90_000, "90 seconds are not enough for it");
	assert.ok(messages.some((message) => message.type === "STATE"));
	assert.ok(!messages.some((message) => message.type === "SKIP_RESULT"));
});

test("a run keeps at least 90 seconds when sign-in used the time", () => {
	const before = Date.now();
	const deadline = shopRunDeadline({ remainingWallClockMs: () => 0 });
	assert.ok(deadline - before >= 90_000);
});

test("current and archived orders that fit in one sync end complete", async () => {
	const { ids, messages } = await timedSync(
		orderIds("current", 100),
		orderIds("archived", 100),
	);
	assert.equal(ids.size, 200);
	assert.equal(
		messages.some((message) => message.type === "SKIP_RESULT"),
		false,
	);
});

test("two fictional 400-order lists keep their bounded turns across read boxes", async () => {
	const requests: boolean[] = [];
	const current = orderIds("fake-current", 400);
	const archivedOrders = orderIds("fake-archived", 400);
	const reader = createBothListsReader({
		maxPages: 80,
		readBudgetMs: 0,
		now: () => 0,
		fetchPage: async ({ archived, after, pageSize }) => {
			requests.push(archived);
			const source = archived ? archivedOrders : current;
			const start = Number(after ?? 0);
			const end = start + pageSize;
			return reply(source.slice(start, end).map((id) => orderNode(id)),
				end < source.length
					? { hasNextPage: true, endCursor: String(end) }
					: { hasNextPage: false });
		},
	});
	let cache = await reader.read();
	for (let i = 1; i < 80; i += 1) cache = await reader.read();
	assert.ok(cache);
	assert.equal(requests.length, 80);
	assert.deepEqual(requests.slice(0, 8), [false, false, false, true, false, false, false, true]);
	assert.equal(extractOrdersWithCoverage(cache).orders.length, 800);
	assert.equal(hasVerifiedOrdersEnd(cache), true);
	await reader.read();
	assert.equal(requests.length, 80, "completed lists are not read again in this reader");
});
