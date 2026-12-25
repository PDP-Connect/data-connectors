// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Integration tests for the DoorDash connector's `collect()` layer.
 *
 * No live DoorDash account exists for this lane (see connectors/doordash/
 * index.ts header). These tests don't spin up a real browser — they build a
 * fake Playwright `Page` whose `goto`/`evaluate` no-op and whose
 * `waitForResponse` is driven by `collectOrderNodes`'s injectable
 * `nextResponse`/`scrollFn` hooks, then drive `collectAllStreams`
 * through `makeRecordingEmit(validateRecord)` — the same harness Reddit's
 * integration suite uses. Every emitted record passes through the real Zod
 * schema the runtime applies in production.
 *
 * What these prove (per the cut-doordash proof gate, item 3): START-shaped
 * scope filtering, RECORD emission for requested streams only, order/item
 * splitting per the capability-map field_map, and SKIP_RESULT on an empty
 * observed response. They do NOT prove field-shape correctness against a
 * real DoorDash response — that needs a live capture (pending).
 */

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import type { Page } from "playwright";
import { setConnectorDiagnosticSink } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import type { BrowserCollectContext } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { makeRecordingEmit } from "../../packages/polyfill-connectors/src/test-harness.ts";
import {
	collectAllStreams,
	collectOrderNodes,
	listenForOrders,
	type OrdersResponse,
} from "./index.ts";
import { validateRecord } from "./schemas.ts";
import type { DoorDashOrderNode } from "./types.ts";

const EMITTED_AT = "2026-09-22T00:00:00.000Z";

function makeOrderNode(
	id: string,
	overrides: Partial<DoorDashOrderNode> = {},
): DoorDashOrderNode {
	return {
		orderUuid: id,
		createdAt: "2026-08-01T18:22:05.000Z",
		store: { name: "Tatsu-ya Ramen" },
		deliveryStatus: "delivered",
		subtotal: { unitAmount: 2895 },
		tax: { unitAmount: 239 },
		tip: { unitAmount: 500 },
		deliveryFee: { unitAmount: 399 },
		serviceFee: { unitAmount: 290 },
		totalCharged: { unitAmount: 4323 },
		deliveryAddress: { printableAddress: "123 Main St, Austin, TX 78701" },
		orderItems: [
			{ name: "Tonkotsu Original", quantity: 1, price: { unitAmount: 1495 } },
		],
		...overrides,
	};
}

function graphqlEnvelope(nodes: (DoorDashOrderNode | null)[]) {
	return { data: { consumer: { ordersWithDetails: { orders: nodes } } } };
}

/** Minimal fake Page: goto/evaluate no-op. Not used directly by
 *  collectOrderNodes when scrollFn/nextResponse are injected, but
 *  collectAllStreams's ctx.page type requires a Page-shaped value. */
function fakePage(): Page {
	return {
		evaluate: async () => undefined,
		goto: async () => null,
		on: () => undefined,
		off: () => undefined,
	} as unknown as Page;
}

function makeCtx(
	harness: ReturnType<typeof makeRecordingEmit>,
	requestedStreams: string[],
	page: Page,
): BrowserCollectContext {
	const requested = new Map(requestedStreams.map((s) => [s, { name: s }]));
	return {
		assist: async (): Promise<never> => {
			throw new Error("mock assist not implemented");
		},
		capture: null,
		completeAssistance: async () => undefined,
		context: {} as never,
		credentials: {},
		detailGaps: [],
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		emittedAt: EMITTED_AT,
		page,
		progress: async () => undefined,
		requestDetailGapPage: async (): Promise<readonly never[]> => [],
		requested,
		scope: { streams: requestedStreams.map((name) => ({ name })) },
		sendInteraction: async (): Promise<never> => {
			throw new Error("mock sendInteraction not implemented");
		},
		state: {},
	};
}

// ─── collectOrderNodes: pagination shape ─────────────────────────────────

test("collectOrderNodes: single page ends complete on an explicit empty page", async () => {
	const page = fakePage();
	const firstBody = graphqlEnvelope([
		makeOrderNode("order-1"),
		makeOrderNode("order-2"),
	]);
	let waitCalls = 0;
	const result = await collectOrderNodes({
		page,
		delay: async () => undefined,
		scrollFn: async () => undefined,
		nextResponse: async (action) => {
			waitCalls += 1;
			await action();
			return waitCalls === 1
				? { kind: "body", body: firstBody }
				: { kind: "body", body: graphqlEnvelope([]) };
		},
	});
	assert.equal(result.nodes.length, 2);
	assert.equal(result.incompletePage, null);
	assert.equal(
		waitCalls,
		2,
		"one initial load + one scroll that returned the empty terminal page",
	);
});

test("collectOrderNodes: dedupes overlapping orderUuid across pages", async () => {
	const page = fakePage();
	const pageBodies = [
		graphqlEnvelope([makeOrderNode("order-1"), makeOrderNode("order-2")]),
		// Scroll refetch overlaps order-2, adds order-3.
		graphqlEnvelope([makeOrderNode("order-2"), makeOrderNode("order-3")]),
		graphqlEnvelope([]),
	];
	let call = 0;
	const result = await collectOrderNodes({
		page,
		delay: async () => undefined,
		scrollFn: async () => undefined,
		nextResponse: async (action) => {
			await action();
			const body = pageBodies[call];
			call += 1;
			return { kind: "body", body };
		},
	});
	assert.deepEqual(
		result.nodes.map((n) => n.orderUuid),
		["order-1", "order-2", "order-3"],
	);
	assert.equal(result.incompletePage, null);
});

test("collectOrderNodes: walks 45 unique pages before an observed empty result", async () => {
	const page = fakePage();
	let call = 0;
	const result = await collectOrderNodes({
		page,
		delay: async () => undefined,
		scrollFn: async () => undefined,
		nextResponse: async (action) => {
			await action();
			call += 1;
			// Every page (including the ceiling page) returns exactly one NEW
			// order, so the ceiling — not an empty page — is what stops the walk.
			return {
				kind: "body",
				body: graphqlEnvelope(
					call <= 45 ? [makeOrderNode(`order-${call}`)] : [],
				),
			};
		},
	});
	assert.equal(result.incompletePage, null);
	assert.equal(result.nodes.length, 45);
});

test("collectOrderNodes: no response observed at all returns zero nodes, incomplete", async () => {
	const page = fakePage();
	const result = await collectOrderNodes({
		page,
		delay: async () => undefined,
		scrollFn: async () => undefined,
		nextResponse: async (action) => {
			await action();
			return { kind: "none" };
		},
	});
	assert.equal(result.nodes.length, 0);
	assert.equal(result.truncated, true);
	assert.equal(result.incompletePage, 0);
	assert.equal(result.boundaryOrderId, null);
});

async function walkResponses(responses: OrdersResponse[]) {
	let calls = 0,
		scrolls = 0;
	const result = await collectOrderNodes({
		page: fakePage(),
		delay: async () => undefined,
		scrollFn: async () => {
			scrolls += 1;
		},
		nextResponse: async (action) => {
			await action();
			return responses[calls++] ?? { kind: "none" };
		},
	});
	return { result, calls, scrolls };
}
const responseWith = (...ids: string[]): OrdersResponse => ({
	kind: "body",
	body: graphqlEnvelope(ids.map((id) => makeOrderNode(id))),
});

test("collectOrderNodes: unreadable scroll truncates instead of certifying history", async () => {
	const { result, calls } = await walkResponses([
		responseWith("synthetic-1"),
		{ kind: "unreadable" },
		responseWith("unreachable"),
	]);
	assert.deepEqual(
		result.nodes.map((node) => node.orderUuid),
		["synthetic-1"],
	);
	assert.equal(result.truncated, true);
	assert.equal(calls, 2);
});

test("collectOrderNodes: isolated duplicate pages do not stop or accumulate across new orders", async () => {
	const { result, calls, scrolls } = await walkResponses([
		responseWith("synthetic-1"),
		responseWith("synthetic-1"),
		responseWith("synthetic-2"),
		responseWith("synthetic-2"),
		responseWith("synthetic-3"),
		responseWith(),
	]);
	assert.deepEqual(
		result.nodes.map((node) => node.orderUuid),
		["synthetic-1", "synthetic-2", "synthetic-3"],
	);
	assert.equal(result.incompletePage, null);
	assert.equal(calls, 6);
	assert.equal(scrolls, 5);
});

test("collectOrderNodes: two consecutive zero-add pages do not end the walk", async () => {
	const { result } = await walkResponses([
		responseWith("synthetic-1"),
		responseWith("synthetic-1"),
		responseWith("synthetic-1"),
		responseWith("older"),
		responseWith(),
	]);
	assert.deepEqual(
		result.nodes.map((node) => node.orderUuid),
		["synthetic-1", "older"],
	);
	assert.equal(result.truncated, false);
});

const ORDERS_QUERY_URL =
	"https://www.doordash.com/graphql/getConsumerOrdersWithDetails";

/** The page parts the orders walk uses. Each wait serves the next response. */
function servePage(
	next: () => { ok: () => boolean; json: () => Promise<unknown> } | undefined,
	onRequest?: (listener: (request: unknown) => void) => void,
): Page {
	const listeners = new Set<(response: unknown) => void>();
	return {
		evaluate: async () => undefined,
		goto: async () => null,
		on: (event: string, listener: (message: unknown) => void) => {
			if (event === "response") listeners.add(listener);
			else onRequest?.(listener);
		},
		off: (_event: string, listener: (message: unknown) => void) => {
			listeners.delete(listener);
		},
		waitForResponse: async () => {
			const response = next();
			if (!response) throw new Error("synthetic timeout");
			for (const listener of listeners)
				listener({ ...response, url: () => ORDERS_QUERY_URL });
			return response;
		},
	} as unknown as Page;
}

function capturePage(
	bodies: ("none" | "unreadable" | { body: unknown })[],
	onRequest?: (listener: (request: unknown) => void) => void,
): Page {
	let call = 0;
	return servePage(() => {
		const next = bodies[call++] ?? "none";
		if (next === "none") return undefined;
		return {
			ok: () => true,
			json: async () => {
				if (next === "unreadable")
					throw new SyntaxError("synthetic non-JSON response");
				return next.body;
			},
		};
	}, onRequest);
}

test("listenForOrders distinguishes absence from unreadable JSON", async () => {
	assert.deepEqual(
		await listenForOrders(capturePage(["none"])).next(async () => undefined),
		{ kind: "none" },
	);
	assert.deepEqual(
		await listenForOrders(capturePage(["unreadable"])).next(
			async () => undefined,
		),
		{
			kind: "unreadable",
		},
	);
	assert.deepEqual(
		await listenForOrders(capturePage([{ body: null }])).next(
			async () => undefined,
		),
		{
			kind: "body",
			body: null,
		},
	);
});

test("collectAllStreams: unreadable scroll emits incomplete-history signal for both streams", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const page = capturePage([
		{ body: graphqlEnvelope([makeOrderNode("synthetic-1")]) },
		"unreadable",
	]);
	await collectAllStreams(
		makeCtx(harness, ["orders", "order_items"], page),
		async () => undefined,
	);
	assert.equal(
		harness.emitted.filter((record) => record.stream === "orders").length,
		1,
	);
	assert.deepEqual(
		harness.protocolMessages
			.filter((message) => message.type === "SKIP_RESULT")
			.map((message) => [message.stream, message.reason]),
		[
			["orders", "doordash_orders_response_unreadable"],
			["order_items", "doordash_orders_response_unreadable"],
		],
	);
	assert.equal(
		harness.protocolMessages.some((message) => message.type === "STATE"),
		false,
	);
});

for (const failure of ["timeout", "503"] as const) {
	test(`collectAllStreams: first orders request fails with ${failure} and scrolling sends no request`, async () => {
		const harness = makeRecordingEmit(validateRecord);
		let observeRequest: ((request: unknown) => void) | undefined;
		let waitCount = 0;
		const page = {
			...servePage(
				() =>
					waitCount++ === 0 && failure === "503"
						? { ok: () => false, json: async () => undefined }
						: undefined,
				(listener) => {
					observeRequest = listener;
				},
			),
			goto: async () => observeRequest?.({ url: () => ORDERS_QUERY_URL }),
		} as unknown as Page;
		await collectAllStreams(
			makeCtx(harness, ["orders"], page),
			async () => undefined,
		);
		assert.equal(harness.emitted.length, 0);
		assert.deepEqual(
			harness.protocolMessages
				.filter((message) => message.type === "SKIP_RESULT")
				.map(({ reason, recovery_hint, diagnostics }) => ({
					reason,
					recovery_hint,
					diagnostics,
				})),
			[
				{
					reason: "doordash_orders_response_unreadable",
					recovery_hint: { action: "retry_by_runtime", retryable: true },
					diagnostics: {
						page_index: 0,
						total_seen: 0,
						boundary_order_id: null,
					},
				},
			],
		);
		assert.equal(
			harness.protocolMessages.some((message) => message.type === "STATE"),
			false,
		);
	});
}

test("collectAllStreams: malformed list members hold order coverage partial", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const malformedAndReadable = {
		data: {
			consumer: {
				orders: [{ store: null }, makeOrderNode("readable-order")],
			},
		},
	};
	await collectAllStreams(
		makeCtx(
			harness,
			["orders"],
			capturePage([{ body: malformedAndReadable }, "none"]),
		),
		async () => undefined,
	);

	const coverage = harness.protocolMessages.find(
		(message) =>
			message.type === "DETAIL_COVERAGE" && message.stream === "orders",
	);
	assert.ok(coverage, "orders emits a self-coverage message");
	assert.equal(coverage.type, "DETAIL_COVERAGE");
	if (coverage.type !== "DETAIL_COVERAGE") return;
	assert.equal(coverage.considered, 2);
	assert.equal(coverage.covered, 1);
});

test("collectAllStreams: order_items only, one unreadable order row holds item coverage partial", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const malformedWithItems = {
		data: {
			consumer: {
				orders: [
					{
						store: null,
						orderItems: [{ id: "item-1", name: "Burrito", quantity: 1 }],
					},
				],
			},
		},
	};
	await collectAllStreams(
		makeCtx(
			harness,
			["order_items"],
			capturePage([{ body: malformedWithItems }, "none"]),
		),
		async () => undefined,
	);

	assert.equal(harness.emitted.length, 0);
	const coverage = harness.protocolMessages.find(
		(message) =>
			message.type === "DETAIL_COVERAGE" && message.stream === "order_items",
	);
	assert.ok(coverage, "order_items emits a self-coverage message");
	if (coverage?.type !== "DETAIL_COVERAGE") return;
	assert.ok(
		(coverage.considered ?? 0) > (coverage.covered ?? 0),
		"an unreadable order must leave item coverage partial, never 0 of 0",
	);
	assert.deepEqual(
		harness.protocolMessages
			.filter((message) => message.type === "SKIP_RESULT")
			.map((message) => [message.stream, message.reason]),
		[["order_items", "doordash_orders_response_unreadable"]],
		"an app keeps the items it stored",
	);
});

// ─── collectAllStreams: scope filtering + RECORD/split behavior ─────────

/** The whole sync, on a page that serves `nodes` and then the end of the list. */
async function runCollectAllStreamsWithNodes(
	nodes: DoorDashOrderNode[],
	requestedStreams: string[],
): Promise<ReturnType<typeof makeRecordingEmit>> {
	const harness = makeRecordingEmit(validateRecord);
	let served = false;
	const page = servePage(() => ({
		ok: () => true,
		json: async () => {
			if (served) return graphqlEnvelope([]);
			served = true;
			return graphqlEnvelope(nodes);
		},
	}));
	const ctx = makeCtx(harness, requestedStreams, page);
	await collectAllStreams(ctx, async () => undefined);
	return harness;
}

test("collectAllStreams: requesting only 'orders' emits orders and no order_items", async () => {
	const harness = await runCollectAllStreamsWithNodes(
		[makeOrderNode("order-1")],
		["orders"],
	);
	assert.deepEqual(
		harness.emitted.map((r) => r.stream),
		["orders"],
	);
});

test("collectAllStreams: requesting only 'order_items' emits order_items and no orders", async () => {
	const harness = await runCollectAllStreamsWithNodes(
		[makeOrderNode("order-1")],
		["order_items"],
	);
	assert.deepEqual(
		harness.emitted.map((r) => r.stream),
		["order_items"],
	);
});

test("collectAllStreams: requesting both streams splits one order node into one order + N items (D3 split)", async () => {
	const harness = await runCollectAllStreamsWithNodes(
		[
			makeOrderNode("order-1", {
				orderItems: [
					{
						name: "Tonkotsu Original",
						quantity: 1,
						price: { unitAmount: 1495 },
					},
					{ name: "Gyoza", quantity: 2, price: { unitAmount: 600 } },
				],
			}),
		],
		["orders", "order_items"],
	);
	const orders = harness.emitted.filter((r) => r.stream === "orders");
	const items = harness.emitted.filter((r) => r.stream === "order_items");
	assert.equal(orders.length, 1);
	assert.equal(items.length, 2);
	assert.equal(orders[0]?.data.id, "order-1");
	for (const item of items) {
		assert.equal(item.data.order_id, "order-1");
	}
	assert.equal(harness.skipped.length, 0);
});

test("collectAllStreams: field mapping matches the capability-map field_map", async () => {
	const harness = await runCollectAllStreamsWithNodes(
		[makeOrderNode("order-42")],
		["orders", "order_items"],
	);
	const order = harness.emitted.find((r) => r.stream === "orders");
	assert.ok(order);
	assert.equal(order.data.id, "order-42");
	assert.equal(order.data.restaurant_name, "Tatsu-ya Ramen");
	assert.equal(order.data.order_date, "2026-08-01T18:22:05.000Z");
	assert.equal(order.data.total_cents, 4323);
	assert.equal(order.data.status, "delivered");
	assert.equal(order.data.delivery_address, "123 Main St, Austin, TX 78701");
	assert.equal(order.data.item_count, 1);

	const item = harness.emitted.find((r) => r.stream === "order_items");
	assert.ok(item);
	assert.equal(item.data.name, "Tonkotsu Original");
	assert.equal(item.data.quantity, 1);
	assert.equal(item.data.unit_price_cents, 1495);
});

test("collectAllStreams: neither stream requested performs no work and emits nothing", async () => {
	const harness = await runCollectAllStreamsWithNodes(
		[makeOrderNode("order-1")],
		[],
	);
	assert.equal(harness.emitted.length, 0);
	assert.equal(harness.protocolMessages.length, 0);
});

test("collectAllStreams: zero observed orders reports SKIP_RESULT doordash_orders_response_not_observed for requested streams", async () => {
	const harness = await runCollectAllStreamsWithNodes(
		[],
		["orders", "order_items"],
	);
	assert.equal(harness.emitted.length, 0);
	const skipReasons = harness.protocolMessages
		.filter((m) => m.type === "SKIP_RESULT")
		.map((m) => (m as { reason: string }).reason);
	assert.ok(skipReasons.includes("doordash_orders_response_not_observed"));
	for (const m of harness.protocolMessages) {
		if (m.type !== "SKIP_RESULT") continue;
		assert.deepEqual(
			(m as { recovery_hint?: unknown }).recovery_hint,
			{ action: "retry_on_connector_upgrade", retryable: false },
			"drift or an account with no orders looks the same on every run",
		);
	}
});

test("collectAllStreams: never emits a STATE message (full refresh only, no incremental cursor)", async () => {
	const harness = await runCollectAllStreamsWithNodes(
		[makeOrderNode("order-1")],
		["orders", "order_items"],
	);
	const stateMessages = harness.protocolMessages.filter(
		(m) => m.type === "STATE",
	);
	assert.equal(stateMessages.length, 0);
});

test("collectAllStreams: an order without an ID gives no RECORD and skips the streams it is missing from", async () => {
	const diagnostics: string[] = [];
	setConnectorDiagnosticSink((line) => diagnostics.push(line));
	let harness: Awaited<ReturnType<typeof runCollectAllStreamsWithNodes>>;
	try {
		harness = await runCollectAllStreamsWithNodes(
			[makeOrderNode("order-1", { orderUuid: null }), makeOrderNode("order-2")],
			["orders", "order_items"],
		);
	} finally {
		setConnectorDiagnosticSink(undefined);
	}
	assert.deepEqual(diagnostics, [
		'[doordash-diagnostic] shape_check_failed {"stream":"orders","reason":"order node missing orderUuid"}',
		'[doordash-diagnostic] shape_check_failed {"stream":"order_items","reason":"order node missing orderUuid"}',
	]);
	// The readable order is still saved.
	assert.deepEqual(
		harness.emitted
			.filter((record) => record.stream === "orders")
			.map((record) => record.data.id),
		["order-2"],
	);
	// A full read replaces the stored rows of every stream that is not skipped,
	// so without these an app would drop the order and items it had.
	assert.deepEqual(
		harness.protocolMessages
			.filter((message) => message.type === "SKIP_RESULT")
			.map(({ stream, reason, recovery_hint }) => ({
				stream,
				reason,
				recovery_hint,
			})),
		["orders", "order_items"].map((stream) => ({
			stream,
			reason: "doordash_orders_response_unreadable",
			recovery_hint: { action: "retry_by_runtime", retryable: true },
		})),
	);
});

for (const first of [{ kind: "none" }, { kind: "unreadable" }] as const) {
	test(
		"DoorDash keeps the first gap when the " +
			first.kind +
			" initial response precedes older orders",
		async () => {
			const { result } = await walkResponses([
				first,
				responseWith("older-order"),
				{ kind: "body", body: { errors: [{ message: "synthetic" }] } },
			]);
			assert.deepEqual(
				result.nodes.map((n) => n.orderUuid),
				["older-order"],
			);
			assert.equal(result.incompletePage, 0);
		},
	);
}
test("DoorDash GraphQL error after valid orders is not an empty terminal page", async () => {
	const { result } = await walkResponses([
		responseWith("earlier"),
		{ kind: "body", body: { errors: [{ message: "synthetic" }] } },
	]);
	assert.equal(result.incompletePage, 1);
});
for (const errorPage of [0, 1]) {
	test(`DoorDash preserves usable GraphQL rows at gap ${errorPage} without a checkpoint`, async () => {
		const harness = makeRecordingEmit(validateRecord);
		const pages = ["newer", "older"].map((id, index) => ({
			body: {
				...graphqlEnvelope(
					index === errorPage ? [null, makeOrderNode(id)] : [makeOrderNode(id)],
				),
				...(index === errorPage
					? { errors: [{ message: "synthetic partial failure" }] }
					: {}),
			},
		}));
		await collectAllStreams(
			makeCtx(harness, ["orders", "order_items"], capturePage(pages)),
			async () => undefined,
		);
		assert.deepEqual(
			harness.emitted
				.filter((record) => record.stream === "orders")
				.map(({ data }) => data.id),
			["newer", "older"],
		);
		assert.deepEqual(
			harness.protocolMessages
				.filter((message) => message.type === "SKIP_RESULT")
				.map(({ stream, reason, recovery_hint, diagnostics }) => ({
					stream,
					reason,
					recovery_hint,
					diagnostics,
				})),
			["orders", "order_items"].map((stream) => ({
				stream,
				reason: "doordash_orders_response_unreadable",
				recovery_hint: { action: "retry_by_runtime", retryable: true },
				diagnostics: {
					page_index: errorPage,
					total_seen: 2,
					boundary_order_id: "older",
				},
			})),
		);
		assert.equal(
			harness.protocolMessages.some((message) => message.type === "STATE"),
			false,
		);
	});
}

test("an unrecognized successful page stays incomplete after an explicit empty page", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const streams = ["orders", "order_items"] as const;
	const page = capturePage([
		{ body: graphqlEnvelope([makeOrderNode("visible")]) },
		{ body: { data: { unexpected: [] } } },
		{ body: graphqlEnvelope([]) },
	]);
	await collectAllStreams(
		makeCtx(harness, [...streams], page),
		async () => undefined,
	);
	assert.deepEqual(
		harness.emitted
			.filter((row) => row.stream === "orders")
			.map((row) => row.data.id),
		["visible"],
	);
	assert.deepEqual(
		harness.protocolMessages
			.filter((message) => message.type === "SKIP_RESULT")
			.map(({ stream, reason, diagnostics }) => [
				stream,
				reason,
				(diagnostics as { page_index?: number } | undefined)?.page_index,
			]),
		streams.map((stream) => [stream, "doordash_orders_response_unreadable", 1]),
	);
	assert.equal(
		harness.protocolMessages.some((message) => message.type === "STATE"),
		false,
	);
});

test("DoorDash does not read a failed HTTP response as empty JSON", async () => {
	const page = servePage(() => ({
		ok: () => false,
		json: async () => graphqlEnvelope([]),
	}));
	assert.deepEqual(await listenForOrders(page).next(async () => undefined), {
		kind: "unreadable",
	});
});

test("a scroll that sends an orders request without a response leaves history incomplete", async () => {
	let observeRequest: ((request: unknown) => void) | undefined;
	const page = capturePage(
		[
			{ body: graphqlEnvelope([makeOrderNode("newer")]) },
			{ body: graphqlEnvelope([makeOrderNode("older")]) },
			"none",
		],
		(listener) => {
			observeRequest = listener;
		},
	);
	let scroll = 0;
	const result = await collectOrderNodes({
		page,
		delay: async () => undefined,
		scrollFn: async () => {
			if (++scroll === 2) {
				observeRequest?.({ url: () => ORDERS_QUERY_URL });
			}
		},
	});
	assert.equal(result.nodes.length, 2);
	assert.equal(result.incompletePage, 2);
});

test("orders that DoorDash loads between two scrolls are read", async () => {
	const events = new EventEmitter();
	const send = (...ids: string[]) =>
		events.emit("response", {
			url: () => ORDERS_QUERY_URL,
			ok: () => true,
			json: async () => graphqlEnvelope(ids.map((id) => makeOrderNode(id))),
		});
	const page = {
		goto: async () => void send("newest"),
		on: (name: string, listener: () => void) => events.on(name, listener),
		off: (name: string, listener: () => void) => events.off(name, listener),
		waitForResponse: () =>
			new Promise((resolve) => events.once("response", resolve)),
	} as unknown as Page;
	let pauses = 0;
	let scrolls = 0;
	const result = await collectOrderNodes({
		page,
		// The page loads two more pages by itself during the first pause.
		delay: async () => {
			pauses += 1;
			if (pauses === 1) {
				send("older");
				send("oldest");
			}
		},
		scrollFn: async () => {
			scrolls += 1;
			if (scrolls === 1) send("second");
			else send();
		},
	});
	assert.deepEqual(
		result.nodes.map((node) => node.orderUuid),
		["newest", "second", "older", "oldest"],
	);
	assert.equal(result.truncated, false);
	assert.equal(events.listenerCount("response"), 0);
});

// ─── Slow or repeated pages never end history ────────────────────────────

const itemNames = (nodes: DoorDashOrderNode[]) =>
	nodes.flatMap((node) =>
		(node.orderItems ?? []).map((item) => `${node.orderUuid}:${item.name}`),
	);

test("first idle scroll response does not drop older orders", async () => {
	const { result } = await walkResponses([
		responseWith("newest"),
		{ kind: "none" },
		responseWith("older"),
		responseWith(),
	]);
	assert.deepEqual(
		result.nodes.map((node) => node.orderUuid),
		["newest", "older"],
	);
	assert.deepEqual(itemNames(result.nodes), [
		"newest:Tonkotsu Original",
		"older:Tonkotsu Original",
	]);
	assert.equal(result.truncated, false);
	assert.equal(result.incompletePage, null);
});

test("two repeated pages then a valid next page keeps every order", async () => {
	const { result } = await walkResponses([
		responseWith("newest"),
		responseWith("newest"),
		responseWith("newest"),
		responseWith("older"),
		responseWith(),
	]);
	assert.deepEqual(
		result.nodes.map((node) => node.orderUuid),
		["newest", "older"],
	);
	assert.deepEqual(itemNames(result.nodes), [
		"newest:Tonkotsu Original",
		"older:Tonkotsu Original",
	]);
	assert.equal(result.truncated, false);
});

test("a delayed valid page after idle scrolls is still read", async () => {
	const { result } = await walkResponses([
		responseWith("newest"),
		{ kind: "none" },
		{ kind: "none" },
		responseWith("older"),
		responseWith(),
	]);
	assert.deepEqual(
		result.nodes.map((node) => node.orderUuid),
		["newest", "older"],
	);
	assert.equal(result.truncated, false);
	assert.equal(result.boundaryOrderId, "older");
});

test("explicit empty terminal page turns a partial walk complete", async () => {
	const partial = await walkResponses([
		responseWith("newest", "middle"),
		{ kind: "none" },
		{ kind: "none" },
		{ kind: "none" },
		{ kind: "none" },
		{ kind: "none" },
		responseWith("unreached"),
	]);
	assert.deepEqual(
		partial.result.nodes.map((node) => node.orderUuid),
		["newest", "middle"],
	);
	assert.equal(partial.result.truncated, true);
	assert.equal(partial.result.boundaryOrderId, "middle");

	// The next sync re-reads from the newest orders, passes the saved
	// boundary, and only the explicit empty page certifies completion.
	const resumed = await walkResponses([
		responseWith("newest", "middle"),
		responseWith("oldest"),
		responseWith(),
	]);
	assert.deepEqual(
		resumed.result.nodes.map((node) => node.orderUuid),
		["newest", "middle", "oldest"],
	);
	assert.deepEqual(itemNames(resumed.result.nodes), [
		"newest:Tonkotsu Original",
		"middle:Tonkotsu Original",
		"oldest:Tonkotsu Original",
	]);
	assert.equal(resumed.result.truncated, false);
	assert.equal(resumed.result.incompletePage, null);
});
