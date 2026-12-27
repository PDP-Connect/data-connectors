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

function listHtml(
	source: readonly Order[],
	pageNum: number,
	structured?: (order: Order) => Record<string, unknown>,
): string {
	const last = Math.ceil(source.length / PAGE_SIZE);
	const numbers = Array.from({ length: last }, (_, i) => i + 1);
	const cards = source
		.slice((pageNum - 1) * PAGE_SIZE, pageNum * PAGE_SIZE)
		.map(
			({ day, id, total }) =>
				`<div data-qe-id="orderDetailsCard"><a href="/my-account/order-history/${id}"><p>${shown(day)} ${total}, 1 items</p><p>Status: Delivered</p><p>Curbside at Example</p></a></div>`,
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
				...(structured
					? {
							orders: source
								.slice((pageNum - 1) * PAGE_SIZE, pageNum * PAGE_SIZE)
								.map(structured),
						}
					: {}),
			},
		},
	});
	return `<html><body><main>${cards.join("")}<nav aria-label="Pagination Navigation">${links.join("")}</nav><script id="__NEXT_DATA__" type="application/json">${data}</script></main></body></html>`;
}

type Html = (source: readonly Order[], pageNum: number) => string;

/** One ordinary sync, `day` days after the first one. */
async function sync(
	source: readonly Order[],
	state: Position,
	day: number,
	broken?: "refused" | "signed out",
	brokenPages: { from?: number; to?: number } = {},
	html: Html = listHtml,
) {
	const pages: number[] = [];
	const sent: string[] = [];
	const skips: unknown[] = [];
	let position = state;
	let url = "";
	let shownHtml = "";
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
			content: () => Promise.resolve(shownHtml),
			goto: (target: string) => {
				const pageNum = Number(new URL(target).searchParams.get("page"));
				pages.push(pageNum);
				const { from = 5, to = Number.POSITIVE_INFINITY } = brokenPages;
				const breaks = broken !== undefined && pageNum >= from && pageNum <= to;
				url =
					breaks && broken === "signed out"
						? "https://www.heb.com/sign-in"
						: target;
				shownHtml = breaks ? "" : html(source, pageNum);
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
	source.map((order, i) =>
		i === index ? { ...order, total: "$7.50" } : order,
	);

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
		// It is tried once more. Then the pages after it get their turn.
		const third = await sync(source, second.position, 32, broken);
		assert.deepEqual(third.pages, [1, 2, 3, 4, 5, 6]);
		assert.deepEqual(third.skips, []);
		assert.equal(third.position.recheck?.page, 5);
		// A place that was saved before the page broke is still used.
		const recovered = await sync(refund(source, 9), second.position, 33);
		assert.deepEqual(recovered.pages, [1, 2, 3, 4, 5, 6]);
		assert.deepEqual(recovered.sent, ["10 $7.50"]);
	});
}

/** Syncs on days 31 to 40 and says what they read beyond page 3 and sent. */
async function month(source: readonly Order[], start: Position, ...rest: Rest) {
	let position = start;
	const sent: string[] = [];
	const older = new Set<number>();
	for (let day = 31; day <= 40; day += 1) {
		// biome-ignore lint/performance/noAwaitInLoops: each sync starts from the position before it
		const run = await sync(source, position, day, ...rest);
		position = run.position;
		sent.push(...run.sent);
		for (const pageNum of run.pages) if (pageNum > 3) older.add(pageNum);
	}
	return { older: [...older], position, sent };
}
type Rest = [
	broken?: "refused" | "signed out",
	brokenPages?: { from?: number; to?: number },
	html?: Html,
];

test("a page that never loads does not hide the pages after it", async () => {
	const source = orders(20);
	const first = await sync(source, {}, 0);
	const run = await month(refund(source, 19), first.position, "refused", {
		from: 5,
		to: 5,
	});
	assert.deepEqual(run.sent, ["20 $7.50"]);
	assert.deepEqual(run.older, [4, 5, 6, 7, 8, 9, 10]);
	assert.equal(run.position.recheck?.page, undefined);
	// Also when all older pages are refused, the month ends.
	const refused = await month(source, first.position, "refused");
	assert.equal(refused.position.recheck?.page, undefined);
	assert.deepEqual(refused.sent, []);
});

test("an answer that says less does not replace what is stored", async () => {
	const source = orders(20);
	const { position } = await sync(source, {}, 0);
	// The cards do not show the item count and the total any more.
	const noTotal: Html = (rows, pageNum) => {
		const html = listHtml(rows, pageNum);
		return pageNum > 3 ? html.replaceAll(" $10.00, 1 items", "") : html;
	};
	assert.deepEqual(
		(await month(source, position, undefined, {}, noTotal)).sent,
		[],
	);
	// A visible card alone cannot say all, and an old position cannot fill it.
	const { order_projections: _none, ...old } = position as Position & {
		order_projections: unknown;
	};
	assert.deepEqual((await month(refund(source, 9), old)).sent, []);
});

test("an order that is owed stays owed, and is not counted twice", async () => {
	const source = orders(20);
	const { position } = await sync(source, {}, 0);
	const debt = [{ id: "HEB1000000012", page: 6, phase: "sweep" }];
	const owed = { ...position, order_list_debt: debt };
	const plain = await sync(source, owed, 29);
	const rechecked = await sync(source, owed, 31);
	const { recheck: _a, ...before } = plain.position;
	const { recheck: _b, ...after } = rechecked.position;
	assert.deepEqual(after, before);
	assert.deepEqual(rechecked.sent, plain.sent);
});

/** What H-E-B's page data says of an order beside its visible card. */
const inFull = ({ day, id }: Order) => ({
	orderChangesOverview: { unfulfilledCount: 0 },
	orderId: id,
	orderStatusMessageShort: "Delivered",
	orderTimeslot: {
		endDateTime: new Date(START + day * DAY_MS + 3_600_000).toISOString(),
		startDateTime: new Date(START + day * DAY_MS).toISOString(),
	},
	status: "PAYMENT_RECEIPTED",
	store: { name: "Example Store" },
});
const fullHtml: Html = (rows, pageNum) => listHtml(rows, pageNum, inFull);

test("a refund arrives from full pages, also with an old position", async () => {
	const source = orders(20);
	const { position } = await sync(source, {}, 0, undefined, {}, fullHtml);
	const { order_projections: _none, ...old } = position as Position & {
		order_projections: unknown;
	};
	const refunded = refund(source, 11);
	assert.deepEqual(
		await Promise.all(
			[position, old].map(
				async (start) =>
					(await month(refunded, start, undefined, {}, fullHtml)).sent,
			),
		),
		[["12 $7.50"], ["12 $7.50"]],
	);
});

test("page data or a card with fewer fields does not blank a stored order", async () => {
	const source = orders(20);
	const { position } = await sync(source, {}, 0, undefined, {}, fullHtml);
	const refunded = refund(source, 11);
	const thin: Html = (rows, pageNum) =>
		listHtml(rows, pageNum, (order) => {
			const { orderId, orderTimeslot } = inFull(order);
			return pageNum > 3
				? {
						orderId,
						orderTimeslot: { startDateTime: orderTimeslot.startDateTime },
					}
				: inFull(order);
		});
	const noPlace: Html = (rows, pageNum) => {
		const html = fullHtml(rows, pageNum);
		return pageNum > 3
			? html.replaceAll("<p>Curbside at Example</p>", "")
			: html;
	};
	const sent = await Promise.all(
		[thin, noPlace].map(
			async (html) =>
				(await month(refunded, position, undefined, {}, html)).sent,
		),
	);
	assert.deepEqual(sent, [[], []]);
});

test("one failure of another page does not skip a page", async () => {
	const source = orders(20);
	const { position } = await sync(source, {}, 0);
	// Page 3 failed when the ordinary read ended at page 2.
	const start: Position = {
		...position,
		recheck: { failed: true, page: 2, since: new Date(START).toISOString() },
	};
	const once = await sync(source, start, 31, "refused", { from: 4, to: 4 });
	assert.deepEqual(once.pages, [1, 2, 3, 4]);
	assert.deepEqual(
		{ ...once.position.recheck },
		{ failed: true, page: 3, since: new Date(START).toISOString() },
	);
	assert.deepEqual(
		(await sync(source, once.position, 32)).pages,
		[1, 2, 3, 4, 5, 6],
	);
});
