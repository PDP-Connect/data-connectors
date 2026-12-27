// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The monthly read of older H-E-B orders, on an invented site. */

import assert from "node:assert/strict";
import test, { after } from "node:test";
import { skipPoliteDelays } from "../../packages/polyfill-connectors/src/test-harness.ts";
import { hebConnector } from "./index.ts";

after(skipPoliteDelays());

const DAY_MS = 86_400_000;
const PAGE_SIZE = 2;
const START = Date.parse("2026-12-01T12:00:00Z");

interface Order {
	day: number;
	id: string;
	total: string;
}
interface Position {
	checkpoint?: string;
	read_to_end?: unknown;
	recheck?: { failed?: true; page?: number; since: string };
}

/** Order 1 is the newest. Each one is 20 days older than the one before. */
const orders = (count: number): Order[] =>
	Array.from({ length: count }, (_, i) => ({
		day: -20 * i,
		id: `HEB${1_000_000_001 + i}`,
		total: "$10.00",
	}));

const shown = (day: number): string =>
	new Date(START + day * DAY_MS).toLocaleDateString("en-US", {
		day: "numeric",
		month: "short",
		timeZone: "UTC",
		year: "numeric",
	});

function listHtml(source: readonly Order[], pageNum: number): string {
	const last = Math.ceil(source.length / PAGE_SIZE);
	const numbers = Array.from({ length: last }, (_, i) => i + 1);
	const cards = source
		.slice((pageNum - 1) * PAGE_SIZE, pageNum * PAGE_SIZE)
		.map(
			({ day, id, total }) =>
				`<div data-qe-id="orderDetailsCard"><a href="/my-account/order-history/${id}">${shown(day)} ${total}, 1 items\nStatus: Delivered</a></div>`,
		);
	const links = numbers.map(
		(n) =>
			`<a aria-current="${n === pageNum}" href="/my-account/your-orders?page=${n}">${n}</a>`,
	);
	const data = JSON.stringify({
		props: {
			pageProps: {
				errorMessage: null,
				page: pageNum,
				pages: numbers.map((n) => ({ to: `?page=${n}` })),
			},
		},
	});
	return `<html><body><main>${cards.join("")}<nav aria-label="Pagination Navigation">${links.join("")}</nav><script id="__NEXT_DATA__" type="application/json">${data}</script></main></body></html>`;
}

/** One ordinary sync, `day` days after the first one. */
async function sync(
	source: readonly Order[],
	state: Position,
	day: number,
	broken?: "refused" | "signed out",
	brokenFrom = 5,
) {
	const pages: number[] = [];
	const sent: string[] = [];
	const skips: unknown[] = [];
	let position = state;
	let url = "";
	let html = "";
	await hebConnector.collect({
		collectionMode: "incremental",
		detailGaps: [],
		emit: (message: { cursor: Position; stream: string; type: string }) => {
			if (message.type === "STATE") position = message.cursor;
			if (message.type === "SKIP_RESULT") skips.push(message);
			return Promise.resolve();
		},
		emitRecord: (_stream: string, { id, total }: Record<string, unknown>) => {
			sent.push(`${String(id).slice(-2)} ${String(total)}`);
			return Promise.resolve();
		},
		emittedAt: new Date(START + day * DAY_MS).toISOString(),
		page: {
			content: () => Promise.resolve(html),
			goto: (target: string) => {
				const pageNum = Number(new URL(target).searchParams.get("page"));
				pages.push(pageNum);
				const breaks = broken !== undefined && pageNum >= brokenFrom;
				url =
					breaks && broken === "signed out"
						? "https://www.heb.com/sign-in"
						: target;
				html = breaks ? "" : listHtml(source, pageNum);
				return Promise.resolve({ ok: () => broken !== "refused" || !breaks });
			},
			url: () => url,
			waitForSelector: () => Promise.resolve(null),
			waitForTimeout: () => Promise.resolve(),
		},
		progress: () => Promise.resolve(),
		scope: { streams: [{ name: "orders" }] },
		sendInteraction: () => Promise.reject(new Error("unexpected interaction")),
		state: { orders: state },
	} as unknown as Parameters<typeof hebConnector.collect>[0]);
	return { pages, position, sent, skips };
}

const refund = (source: readonly Order[], index: number): Order[] =>
	source.map((order, i) => (i === index ? { ...order, total: "$7.50" } : order));

test("a refund on an old order arrives a month after the whole list was read", async () => {
	const source = orders(20);
	const first = await sync(source, {}, 0);
	assert.equal(first.sent.length, 20);

	// Order 20 is on the last page. The ordinary sync reads three pages.
	const refunded = refund(source, 19);
	const soon = await sync(refunded, first.position, 29);
	assert.deepEqual(soon.pages, [1, 2, 3]);
	assert.deepEqual(soon.sent, []);

	const second = await sync(refunded, soon.position, 31);
	assert.deepEqual(second.pages, [1, 2, 3, 4, 5, 6]);
	assert.deepEqual(second.sent, []);
	const third = await sync(refunded, second.position, 32);
	assert.deepEqual(third.pages, [1, 2, 3, 6, 7, 8]);
	const fourth = await sync(refunded, third.position, 33);
	assert.deepEqual(fourth.pages, [1, 2, 3, 8, 9, 10]);
	assert.deepEqual(fourth.sent, ["20 $7.50"]);

	// The next month begins now, and the ordinary position never moved back.
	const later = await sync(refunded, fourth.position, 60);
	assert.deepEqual(later.pages, [1, 2, 3]);
	assert.deepEqual(later.sent, []);
	assert.equal(later.position.checkpoint, first.position.checkpoint);
	assert.deepEqual(later.position.read_to_end, first.position.read_to_end);
});

test("a position of an earlier version starts to count, and reads nothing more", async () => {
	const source = orders(20);
	const { recheck: _none, ...before } = (await sync(source, {}, 0)).position;
	const next = await sync(source, before, 100);
	assert.deepEqual(next.pages, [1, 2, 3]);
	assert.deepEqual(next.position.recheck, {
		since: new Date(START + 100 * DAY_MS).toISOString(),
	});
});

for (const broken of ["refused", "signed out"] as const) {
	test(`an older page that is ${broken} does not fail the sync`, async () => {
		const source = orders(20);
		const first = await sync(source, {}, 0);
		const second = await sync(source, first.position, 31, broken);
		assert.deepEqual(second.pages, [1, 2, 3, 4, 5]);
		assert.deepEqual(second.skips, []);
		assert.equal(second.position.recheck?.page, 4);
		// It is tried once more, and then again in a month.
		const third = await sync(source, second.position, 32, broken);
		assert.deepEqual(third.pages, [1, 2, 3, 4, 5]);
		assert.deepEqual(third.skips, []);
		const fourth = await sync(source, third.position, 33, broken);
		assert.deepEqual(fourth.pages, [1, 2, 3]);
		// A place that was saved before the page broke is still used.
		const recovered = await sync(refund(source, 9), second.position, 33);
		assert.deepEqual(recovered.pages, [1, 2, 3, 4, 5, 6]);
		assert.deepEqual(recovered.sent, ["10 $7.50"]);
	});
}
