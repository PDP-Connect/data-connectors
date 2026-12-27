// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test, { after } from "node:test";
import { skipPoliteDelays } from "../../packages/polyfill-connectors/src/test-harness.ts";
import { hebConnector } from "./index.ts";
import { readFileSync } from "node:fs";

after(skipPoliteDelays());

const EMITTED_AT = "2026-12-27T12:00:00.000Z";

type Row = { id: string; date: string; total: string; status?: string };

// The repository's hand-scrubbed live-structure fixture supplies the real
// structured row shape; replace only values with invented examples.
const fixtureHtml = readFileSync(
	new URL("./__fixtures__/orders-list-nextdata.html", import.meta.url),
	"utf8",
);
const fixtureData = JSON.parse(
	fixtureHtml.match(
		/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/,
	)![1]!,
);
const structuredTemplate = fixtureData.props.pageProps.orders[0];

function listPage(
	rows: Row[],
	page: number,
	lastPage: number,
	structured: boolean | ReadonlySet<string>,
	emptyStructuredFields = false,
): string {
	const cards = rows
		.map(
			(row) =>
				`<div data-qe-id="orderDetailsCard"><a href="/my-account/order-history/${row.id}"><p>${row.date} ${row.total}, 1 items</p><p>Status: ${row.status ?? "Delivered"}</p><p>Curbside at Example</p></a></div>`,
		)
		.join("");
	const links = Array.from({ length: lastPage }, (_, i) => i + 1)
		.map(
			(n) =>
				`<a aria-current="${n === page}" href="/my-account/your-orders?page=${n}">${n}</a>`,
		)
		.join("");
	const pageProps: Record<string, unknown> = {
		errorMessage: null,
		page,
		pages: Array.from({ length: lastPage }, (_, i) => ({
			to: `?page=${i + 1}`,
		})),
	};
	if (structured) {
		pageProps.orders = rows
			.filter((row) => structured === true || structured.has(row.id))
			.map((row) => ({
				...structuredTemplate,
				orderId: row.id,
				status: emptyStructuredFields ? null : "PAYMENT_RECEIPTED",
				orderStatusMessageShort: row.status ?? "Delivered",
				orderChangesOverview: {
					unfulfilledCount: emptyStructuredFields ? null : 0,
				},
				store: { name: emptyStructuredFields ? null : "Example Store" },
				orderTimeslot: emptyStructuredFields
					? null
					: {
							startDateTime: "2026-12-20T15:00:00.000Z",
							endDateTime: "2026-12-20T16:00:00.000Z",
						},
			}));
	}
	const data = JSON.stringify({ props: { pageProps } });
	return `<html><body><main>${cards}<nav aria-label="Pagination Navigation">${links}</nav><script id="__NEXT_DATA__" type="application/json">${data}</script></main></body></html>`;
}

/** Run one orders-only sync against invented list pages. Records are
 *  upserted into `stored` by id, as the host stores them; the saved
 *  position from a STATE message is returned for the next sync. */
async function syncOrders(
	pages: Map<number, string>,
	stored: Map<string, Record<string, unknown>>,
	state: Record<string, unknown> = {},
	emitted: string[] = [],
): Promise<Record<string, unknown>> {
	let url = "about:blank";
	let html = "";
	const page = {
		content: async () => html,
		url: () => url,
		waitForSelector: async () => null,
		waitForTimeout: async () => {},
		goto: async (target: string) => {
			url = target;
			const num = Number(new URL(target).searchParams.get("page"));
			html = pages.get(num) ?? "";
			return { ok: () => true };
		},
	};
	let cursor: Record<string, unknown> = state;
	const streams = [{ name: "orders" }];
	await hebConnector.collect({
		page,
		scope: { streams },
		state: { orders: state },
		detailGaps: [],
		emittedAt: EMITTED_AT,
		collectionMode: "incremental",
		progress: async () => {},
		sendInteraction: async () => {
			throw new Error("unexpected interaction");
		},
		emit: async (message: Record<string, unknown>) => {
			if (message.type === "STATE" && message.stream === "orders") {
				cursor = message.cursor as Record<string, unknown>;
			}
		},
		emitRecord: async (stream: string, data: Record<string, unknown>) => {
			if (stream === "orders") {
				stored.set(String(data.id), data);
				emitted.push(String(data.id));
			}
		},
	} as unknown as Parameters<typeof hebConnector.collect>[0]);
	return cursor;
}

test("a DOM-only list answer does not erase fields the structured answer supplied", async () => {
	const row = { id: "HEB1000000001", date: "Dec 20, 2026", total: "$10.00" };
	const stored = new Map<string, Record<string, unknown>>();
	const state = await syncOrders(
		new Map([[1, listPage([row], 1, 1, true)]]),
		stored,
	);
	assert.equal(stored.get(row.id)?.store_name, "Example Store");

	// The same card on a later sync whose page carries no structured
	// orders array (the documented DOM fallback).
	await syncOrders(new Map([[1, listPage([row], 1, 1, false)]]), stored, state);

	const order = stored.get(row.id);
	assert.equal(order?.store_name, "Example Store", "store name is kept");
	assert.equal(order?.status_code, "PAYMENT_RECEIPTED");
	assert.equal(order?.timeslot_start, "2026-12-20T15:00:00.000Z");
	assert.equal(order?.unfulfilled_count, 0);
});

const row = { id: "HEB1000000001", date: "Dec 20, 2026", total: "$10.00" };
const other = { ...row, id: "HEB1000000002" };
const pages = (
	rows: Row[],
	structured: boolean | ReadonlySet<string>,
	empty = false,
) => new Map([[1, listPage(rows, 1, 1, structured, empty)]]);

test("a DOM correction emits with the previous structured fields", async () => {
	const stored = new Map<string, Record<string, unknown>>();
	const state = await syncOrders(pages([row], true), stored);
	const emitted: string[] = [];
	const next = await syncOrders(
		pages([{ ...row, total: "$7.50", status: "Refunded" }], false),
		stored,
		state,
		emitted,
	);
	assert.deepEqual(emitted, [row.id]);
	assert.equal(stored.get(row.id)?.total_cents, 750);
	assert.equal(stored.get(row.id)?.status, "Refunded");
	assert.equal(stored.get(row.id)?.store_name, "Example Store");
	// The code and the open count belonged to the status before.
	assert.equal(stored.get(row.id)?.status_code, null);
	assert.equal(stored.get(row.id)?.timeslot_end, "2026-12-20T16:00:00.000Z");
	assert.equal(stored.get(row.id)?.unfulfilled_count, null);
	emitted.length = 0;
	await syncOrders(
		pages([{ ...row, total: "$7.50", status: "Refunded" }], false),
		stored,
		next,
		emitted,
	);
	assert.deepEqual(emitted, []);
});

test("first DOM order is emitted, then enriched on a structured answer", async () => {
	const stored = new Map<string, Record<string, unknown>>();
	const state = await syncOrders(pages([row], false), stored);
	assert.equal(stored.get(row.id)?.store_name, null);
	const next = await syncOrders(
		pages([{ ...row, total: "$7.50" }], false),
		stored,
		state,
	);
	assert.equal(stored.get(row.id)?.total_cents, 750);
	await syncOrders(pages([row], true), stored, next);
	assert.equal(stored.get(row.id)?.store_name, "Example Store");
});
test("structured explicit null clears prior fields and stays cleared on fallback", async () => {
	const stored = new Map<string, Record<string, unknown>>();
	const state = await syncOrders(pages([row], true), stored);
	const next = await syncOrders(pages([row], true, true), stored, state);
	for (const key of [
		"status_code",
		"store_name",
		"timeslot_start",
		"timeslot_end",
		"unfulfilled_count",
	]) {
		assert.equal(stored.get(row.id)?.[key], null, key);
	}
	await syncOrders(pages([{ ...row, total: "$7.50" }], false), stored, next);
	assert.equal(stored.get(row.id)?.store_name, null);
	assert.equal(stored.get(row.id)?.total_cents, 750);
});
test("mixed structured/DOM page preserves fields per order", async () => {
	const stored = new Map<string, Record<string, unknown>>();
	const state = await syncOrders(pages([row, other], true), stored);
	await syncOrders(
		pages([{ ...row, total: "$7.50" }, other], new Set([other.id]), true),
		stored,
		state,
	);
	assert.equal(stored.get(row.id)?.store_name, "Example Store");
	assert.equal(stored.get(row.id)?.total_cents, 750);
	assert.equal(stored.get(other.id)?.store_name, null);
});
test("a position of an earlier version holds back no change, and the next structured answer fills the order", async () => {
	const stored = new Map<string, Record<string, unknown>>();
	const state = await syncOrders(pages([row], true), stored);
	const legacy = {
		checkpoint: state.checkpoint,
		fingerprints: state.fingerprints,
		read_to_end: state.read_to_end,
	};
	const refunded = { ...row, total: "$7.50", status: "Refunded" };
	const sent = await syncOrders(pages([refunded], false), stored, legacy);
	assert.equal(stored.get(row.id)?.total_cents, 750);
	assert.equal(stored.get(row.id)?.status, "Refunded");
	const enriched = await syncOrders(pages([refunded], true), stored, sent);
	assert.equal(stored.get(row.id)?.store_name, "Example Store");
	await syncOrders(pages([refunded], false), stored, enriched);
	assert.equal(stored.get(row.id)?.store_name, "Example Store");
});

test("legacy unchanged DOM hash seeds projection without sending the row again", async () => {
	const stored = new Map<string, Record<string, unknown>>();
	const state = await syncOrders(pages([row], false), stored);
	const legacy = {
		checkpoint: state.checkpoint,
		fingerprints: state.fingerprints,
		read_to_end: state.read_to_end,
	};
	const emitted: string[] = [];
	const next = await syncOrders(pages([row], false), stored, legacy, emitted);
	assert.deepEqual(emitted, []);
	await syncOrders(
		pages([{ ...row, total: "$7.50" }], false),
		stored,
		next,
		emitted,
	);
	assert.deepEqual(emitted, [row.id]);
	assert.equal(stored.get(row.id)?.total_cents, 750);
});
