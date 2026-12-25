// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	createOrderHistoryApiReader,
	type OrderHistoryApiReply,
} from "./order-history-api.ts";

const order = (id: string) => ({ __typename: "Order", id });
const A = "11111111-aaaa-4aaa-8aaa-111111111111";
const B = "22222222-bbbb-4bbb-8bbb-222222222222";
function page(ids: string[], hasNextPage: boolean): OrderHistoryApiReply {
	return {
		status: 200,
		body: {
			deliveriesOrdersList: {
				nodes: ids.map(order),
				pageInfo: { hasNextPage, endCursor: hasNextPage ? "cursor-1" : null },
			},
		},
	};
}

test("a repeated short terminal page does not certify a complete order history", async () => {
	const replies = [page([A], true), page([A], false), page([A, B], false)];
	const afters: (string | null)[] = [];
	const reader = createOrderHistoryApiReader({
		fetchPage: async ({ after, archived }) => {
			if (archived) return page([], false);
			afters.push(after);
			const reply = replies.shift();
			assert.ok(reply);
			return reply;
		},
	});
	const currentPages = (root: object) =>
		Object.keys(root).filter((key) => !key.includes("archived")).length;
	const cache = await reader.read();
	assert.ok(cache?.ROOT_QUERY);
	assert.equal(currentPages(cache.ROOT_QUERY), 1);
	assert.deepEqual(afters, [null, "cursor-1"]);
	const later = await reader.read();
	assert.ok(later?.ROOT_QUERY);
	assert.equal(currentPages(later.ROOT_QUERY), 2);
	assert.deepEqual(afters, [null, "cursor-1", "cursor-1"]);
});

test("a genuinely empty first terminal page still proves empty history", async () => {
	const reader = createOrderHistoryApiReader({
		fetchPage: async () => page([], false),
	});
	assert.ok(await reader.read());
	assert.equal(await reader.provesEmptyHistory(), true);
});
