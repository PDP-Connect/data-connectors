// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * End-to-end collect()-layer tests, driven through a scripted `UberPageFetch`
 * (no real browser, no real network — parsers.test.ts / schemas.test.ts
 * cover pure-function coverage).
 *
 * The load-bearing assertion here is D5 as revised by capability-map.json's
 * `lead_decision_live`: a trips-only START must perform zero GetReceipt
 * calls. Receipts-only STARTs likewise make zero GetTrip calls.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { BrowserCollectContext } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { RunBudget } from "../../packages/polyfill-connectors/src/run-budget.ts";
import { makeRecordingEmit } from "../../packages/polyfill-connectors/src/test-harness.ts";
import {
	collectAllStreams as collectBothProfiles,
	fetchAllActivities,
	UBER_RETRYABLE_PATTERN,
	type UberPageFetch,
} from "./index.ts";
import { validateRecord } from "./schemas.ts";

const EMITTED_AT = "2026-09-22T00:00:00.000Z";
const NO_DELAY = (): Promise<void> => Promise.resolve();

function activitiesBody(
	activities: Array<Record<string, unknown>>,
	nextPageToken: string | null = null,
): string {
	return JSON.stringify({
		data: { activities: { past: { activities, nextPageToken } } },
	});
}

/** For the tests of one list: the business profile has no trips. */
const collectAllStreams: typeof collectBothProfiles = (
	ctx,
	fetchPath,
	...rest
) =>
	collectBothProfiles(
		ctx,
		async (name, query, vars) =>
			vars.profileType === "BUSINESS"
				? { status: 200, body: activitiesBody([]) }
				: fetchPath(name, query, vars),
		...rest,
	);

function getTripBody(
	trip: Record<string, unknown> | null,
	receipt: Record<string, unknown> | null = null,
): string {
	return JSON.stringify({ data: { getTrip: trip ? { trip, receipt } : null } });
}

function getReceiptBody(receiptDataHtml: string): string {
	return JSON.stringify({
		data: { getReceipt: { receiptData: receiptDataHtml } },
	});
}

/** Script one JSON response per matched operationName. GetTrip/GetReceipt calls are keyed per-tripUUID so each trip can return distinct detail. */
function makeScriptedFetch(script: {
	activitiesPages?: Array<{ status?: number; body: string }>;
	getReceipt?: Record<string, { status?: number; body: string }>;
	getTrip?: Record<string, { status?: number; body: string }>;
}): { calls: string[]; fetchPath: UberPageFetch } {
	const calls: string[] = [];
	let activitiesPageIndex = 0;
	const fetchPath: UberPageFetch = (operationName, _query, variables) => {
		if (operationName === "Activities") {
			calls.push("Activities");
			const pages = script.activitiesPages ?? [{ body: activitiesBody([]) }];
			const r = pages[Math.min(activitiesPageIndex, pages.length - 1)];
			activitiesPageIndex += 1;
			if (!r) {
				throw new Error("no scripted Activities response");
			}
			return Promise.resolve({ status: r.status ?? 200, body: r.body });
		}
		if (operationName === "GetTrip") {
			const tripUUID = variables.tripUUID as string;
			calls.push(`GetTrip:${tripUUID}`);
			const r = script.getTrip?.[tripUUID];
			if (!r) {
				throw new Error(`no scripted GetTrip response for ${tripUUID}`);
			}
			return Promise.resolve({ status: r.status ?? 200, body: r.body });
		}
		if (operationName === "GetReceipt") {
			const tripUUID = variables.tripUUID as string;
			calls.push(`GetReceipt:${tripUUID}`);
			const r = script.getReceipt?.[tripUUID];
			if (!r) {
				throw new Error(`no scripted GetReceipt response for ${tripUUID}`);
			}
			return Promise.resolve({ status: r.status ?? 200, body: r.body });
		}
		throw new Error(`no scripted response for operation ${operationName}`);
	};
	return { calls, fetchPath };
}

function makeCtx(requestedStreams: string[]): {
	ctx: BrowserCollectContext;
	emitted: ReturnType<typeof makeRecordingEmit>["emitted"];
	messages: ReturnType<typeof makeRecordingEmit>["protocolMessages"];
	events: ReturnType<typeof makeRecordingEmit>["events"];
} {
	const harness = makeRecordingEmit(validateRecord);
	const requested = new Map(requestedStreams.map((s) => [s, { name: s }]));
	const ctx = {
		assist: () => Promise.reject(new Error("not used")),
		capture: null,
		completeAssistance: () => Promise.resolve(),
		context: {} as BrowserCollectContext["context"],
		credentials: {},
		detailGaps: [],
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		emittedAt: EMITTED_AT,
		page: {} as BrowserCollectContext["page"],
		progress: () => Promise.resolve(),
		requestDetailGapPage: () => Promise.resolve([]),
		requested,
		scope: { streams: [] },
		sendInteraction: () => Promise.reject(new Error("not used")),
		state: {},
	} as BrowserCollectContext;
	return {
		ctx,
		emitted: harness.emitted,
		messages: harness.protocolMessages,
		events: harness.events,
	};
}

const RECEIPT_HTML = (fareTotal: string) =>
	`<span data-testid="fare_line_item_label_trip_fare" class="fare-breakdown-name">Trip fare</span><span data-testid="fare_line_item_amount_trip_fare" class="fare-breakdown-amount">${fareTotal}</span>`;

// ─── D5 (revised): trips-only START performs zero GetReceipt calls ─────────

test("collectAllStreams: a trips-only START never calls GetReceipt", async () => {
	const { fetchPath, calls } = makeScriptedFetch({
		activitiesPages: [
			{
				body: activitiesBody([{ uuid: "trip-1" }, { uuid: "trip-2" }]),
			},
		],
		getTrip: {
			"trip-1": { body: getTripBody({ status: "COMPLETED", fare: "$10.00" }) },
			"trip-2": { body: getTripBody({ status: "COMPLETED", fare: "$20.00" }) },
		},
	});
	const { ctx, emitted } = makeCtx(["trips"]);
	await collectAllStreams(ctx, fetchPath, NO_DELAY);

	assert.equal(emitted.length, 2);
	assert.ok(emitted.every((r) => r.stream === "trips"));
	assert.ok(
		calls.every((c) => !c.startsWith("GetReceipt")),
		`expected zero GetReceipt calls, got: ${calls.join(", ")}`,
	);
	// It DOES need GetTrip — trips' own fields are hydrated from GetTrip.
	assert.equal(calls.filter((c) => c.startsWith("GetTrip")).length, 2);
});

test("collectAllStreams: trips RECORD carries the GetTrip receipt's distance/duration display text", async () => {
	const { fetchPath } = makeScriptedFetch({
		activitiesPages: [{ body: activitiesBody([{ uuid: "trip-1" }]) }],
		getTrip: {
			"trip-1": {
				body: getTripBody(
					{ status: "COMPLETED", fare: "$10.00" },
					{ distance: "12.3", distanceLabel: "miles", duration: "25 minutes" },
				),
			},
		},
	});
	const { ctx, emitted } = makeCtx(["trips"]);
	await collectAllStreams(ctx, fetchPath, NO_DELAY);
	const trip = emitted.find((r) => r.stream === "trips");
	assert.equal(trip?.data.distance_display, "12.3 miles");
	assert.equal(trip?.data.duration_display, "25 minutes");
});

test("collectAllStreams: neither trips nor receipts requested fetches nothing", async () => {
	const { fetchPath, calls } = makeScriptedFetch({});
	const { ctx, emitted } = makeCtx(["some_other_stream"]);
	await collectAllStreams(ctx, fetchPath, NO_DELAY);
	assert.equal(emitted.length, 0);
	assert.deepEqual(calls, []);
});

// ─── receipts requested: one GetReceipt per trip in addition to GetTrip ────

test("collectAllStreams: receipts requested emits both streams from GetTrip + GetReceipt", async () => {
	const { fetchPath, calls } = makeScriptedFetch({
		activitiesPages: [
			{
				body: activitiesBody([{ uuid: "trip-1" }, { uuid: "trip-2" }]),
			},
		],
		getTrip: {
			"trip-1": { body: getTripBody({ status: "COMPLETED", fare: "$10.00" }) },
			"trip-2": { body: getTripBody({ status: "COMPLETED", fare: "$20.00" }) },
		},
		getReceipt: {
			"trip-1": { body: getReceiptBody(RECEIPT_HTML("$10.00")) },
			"trip-2": { body: getReceiptBody(RECEIPT_HTML("$20.00")) },
		},
	});
	const { ctx, emitted } = makeCtx(["trips", "receipts"]);
	await collectAllStreams(ctx, fetchPath, NO_DELAY);

	assert.equal(emitted.filter((r) => r.stream === "trips").length, 2);
	assert.equal(emitted.filter((r) => r.stream === "receipts").length, 2);
	assert.equal(calls.filter((c) => c.startsWith("GetTrip")).length, 2);
	assert.equal(calls.filter((c) => c.startsWith("GetReceipt")).length, 2);
});

test("collectAllStreams: receipts-only (trips not requested) fetches GetReceipt but not GetTrip, no trips RECORDs", async () => {
	const { fetchPath, calls } = makeScriptedFetch({
		activitiesPages: [{ body: activitiesBody([{ uuid: "trip-1" }]) }],
		getReceipt: { "trip-1": { body: getReceiptBody(RECEIPT_HTML("$10.00")) } },
	});
	const { ctx, emitted } = makeCtx(["receipts"]);
	await collectAllStreams(ctx, fetchPath, NO_DELAY);
	assert.equal(emitted.filter((r) => r.stream === "trips").length, 0);
	assert.equal(emitted.filter((r) => r.stream === "receipts").length, 1);
	assert.equal(calls.filter((c) => c.startsWith("GetTrip")).length, 0);
	assert.equal(calls.filter((c) => c.startsWith("GetReceipt")).length, 1);
});

test("collectAllStreams: a GetTrip failure leaves the trip unhydrated (trips DETAIL_COVERAGE covered < considered)", async () => {
	const { fetchPath } = makeScriptedFetch({
		activitiesPages: [
			{ body: activitiesBody([{ uuid: "trip-1" }, { uuid: "trip-2" }]) },
		],
		getTrip: {
			"trip-1": { body: getTripBody({ status: "COMPLETED" }) },
			// trip-2 has no scripted GetTrip response -> fetchGetTrip throws,
			// tripRecord is never called for it, an honest unhydrated key.
		},
	});
	const { ctx, messages } = makeCtx(["trips"]);
	await collectAllStreams(ctx, fetchPath, NO_DELAY);

	const coverage = messages.find(
		(m) => m.type === "DETAIL_COVERAGE" && m.stream === "trips",
	);
	assert.ok(coverage && coverage.type === "DETAIL_COVERAGE");
	assert.equal(coverage.state_stream, "trips");
	assert.equal(coverage.considered, 2);
	assert.equal(coverage.covered, 1);
	assert.deepEqual([...coverage.required_keys].sort(), ["trip-1", "trip-2"]);
	assert.deepEqual(coverage.hydrated_keys, ["trip-1"]);
});

for (const stream of ["trips", "receipts"] as const) {
	for (const [collectionMode, skips] of [
		["full_refresh", [[stream, "trips_detail_deferred"]]],
		// An incremental sync removes nothing, so it has nothing to protect.
		["incremental", []],
	] as const) {
		test(`${stream}: Uber answers for one trip without its data, ${collectionMode}`, async () => {
			const trip = { body: getTripBody({ status: "COMPLETED" }) };
			const receipt = { body: getReceiptBody(RECEIPT_HTML("$18.42")) };
			const { fetchPath } = makeScriptedFetch({
				activitiesPages: [
					{ body: activitiesBody([{ uuid: "trip-1" }, { uuid: "trip-2" }]) },
				],
				getTrip: { "trip-1": { body: getTripBody(null) }, "trip-2": trip },
				getReceipt: {
					"trip-1": { body: getReceiptBody("") },
					"trip-2": receipt,
				},
			});
			const { ctx, emitted, messages } = makeCtx([stream]);
			await collectAllStreams({ ...ctx, collectionMode }, fetchPath, NO_DELAY);
			assert.deepEqual(
				emitted.map(({ data }) => data.id),
				["trip-2"],
			);
			assert.deepEqual(
				messages.flatMap((m) =>
					m.type === "SKIP_RESULT" ? [[m.stream, m.reason]] : [],
				),
				skips,
			);
		});
	}
}

test("collectAllStreams: receipts never constructs a DETAIL_COVERAGE of its own (state_stream-declared, fleet guard)", async () => {
	const { fetchPath } = makeScriptedFetch({
		activitiesPages: [{ body: activitiesBody([{ uuid: "trip-1" }]) }],
		getTrip: { "trip-1": { body: getTripBody({ status: "COMPLETED" }) } },
		getReceipt: { "trip-1": { body: getReceiptBody(RECEIPT_HTML("$10.00")) } },
	});
	const { ctx, messages } = makeCtx(["trips", "receipts"]);
	await collectAllStreams(ctx, fetchPath, NO_DELAY);
	const receiptsCoverage = messages.find(
		(m) => m.type === "DETAIL_COVERAGE" && m.stream === "receipts",
	);
	assert.equal(receiptsCoverage, undefined);
});

test("collectAllStreams: a GetReceipt failure is non-fatal — no receipts record is fabricated", async () => {
	const { fetchPath } = makeScriptedFetch({
		activitiesPages: [{ body: activitiesBody([{ uuid: "trip-1" }]) }],
		getTrip: {
			"trip-1": { body: getTripBody({ status: "COMPLETED", fare: "$10.00" }) },
		},
		// No scripted GetReceipt response for trip-1 -> throws internally,
		// caught as non-fatal; receiptRecord sees an empty fareBreakdown and
		// returns null (no fabricated all-null record).
	});
	const { ctx, emitted } = makeCtx(["trips", "receipts"]);
	await collectAllStreams(ctx, fetchPath, NO_DELAY);
	assert.equal(emitted.filter((r) => r.stream === "receipts").length, 0);
	assert.equal(emitted.filter((r) => r.stream === "trips").length, 1);
});

test("collectAllStreams: trips DETAIL_COVERAGE is self-mapped (state_stream === trips)", async () => {
	const { fetchPath } = makeScriptedFetch({
		activitiesPages: [{ body: activitiesBody([{ uuid: "trip-1" }]) }],
		getTrip: { "trip-1": { body: getTripBody({ status: "COMPLETED" }) } },
	});
	const { ctx, messages } = makeCtx(["trips"]);
	await collectAllStreams(ctx, fetchPath, NO_DELAY);
	const coverage = messages.find(
		(m) => m.type === "DETAIL_COVERAGE" && m.stream === "trips",
	);
	assert.ok(coverage && coverage.type === "DETAIL_COVERAGE");
	assert.equal(coverage.state_stream, "trips");
	assert.equal(coverage.considered, 1);
	assert.equal(coverage.covered, 1);
});

test("a mixed Activities page reports the identityless row", async () => {
	const { fetchPath } = makeScriptedFetch({
		activitiesPages: [
			{ body: activitiesBody([{ title: "no id" }, { uuid: "trip-1" }]) },
		],
		getTrip: { "trip-1": { body: getTripBody({ status: "COMPLETED" }) } },
	});
	const { ctx, emitted, messages } = makeCtx(["trips"]);
	await collectAllStreams(ctx, fetchPath, NO_DELAY);
	assert.equal(emitted.length, 1);
	const coverage = messages.find(
		(m) => m.type === "DETAIL_COVERAGE" && m.stream === "trips",
	);
	assert.ok(coverage && coverage.type === "DETAIL_COVERAGE");
	assert.equal(
		coverage.considered,
		2,
		"the identityless row is considered but not covered",
	);
	const note = messages.find(
		(m) => m.type === "SKIP_RESULT" && m.reason === "trips_source_incomplete",
	);
	assert.ok(note && note.type === "SKIP_RESULT");
	assert.match(note.message, /1 activity rows without trip IDs/u);
	assert.deepEqual(note.diagnostics, { identityless_rows: 1 });
	assert.equal(coverage.covered, 1);
	assert.deepEqual(coverage.required_keys, ["trip-1"]);
	assert.deepEqual(
		emitted.map((record) => record.data.id),
		["trip-1"],
	);
	assert.deepEqual(coverage.hydrated_keys, ["trip-1"]);
});

// ─── Real pagination (nextPageToken) ────────────────────────────────────────

test("collectAllStreams: walks multiple Activities pages via nextPageToken until it stops", async () => {
	const { fetchPath, calls } = makeScriptedFetch({
		activitiesPages: [
			{ body: activitiesBody([{ uuid: "trip-1" }], "token-1") },
			{ body: activitiesBody([{ uuid: "trip-2" }], "token-2") },
			{ body: activitiesBody([], null) },
		],
		getTrip: {
			"trip-1": { body: getTripBody({ status: "COMPLETED" }) },
			"trip-2": { body: getTripBody({ status: "COMPLETED" }) },
		},
	});
	const { ctx, emitted } = makeCtx(["trips"]);
	await collectAllStreams(ctx, fetchPath, NO_DELAY);
	assert.equal(emitted.length, 2);
	assert.equal(calls.filter((c) => c === "Activities").length, 3);
});

test("collectAllStreams: a page with no nextPageToken stops even with a full page of new ids", async () => {
	const { fetchPath, calls } = makeScriptedFetch({
		activitiesPages: [{ body: activitiesBody([{ uuid: "trip-1" }], null) }],
		getTrip: { "trip-1": { body: getTripBody({ status: "COMPLETED" }) } },
	});
	const { ctx, emitted } = makeCtx(["trips"]);
	await collectAllStreams(ctx, fetchPath, NO_DELAY);
	assert.equal(emitted.length, 1);
	assert.equal(calls.filter((c) => c === "Activities").length, 1);
});

test("fetchAllActivities: duplicate-only pages with fresh continuations retain later trips", async () => {
	const { fetchPath, calls } = makeScriptedFetch({
		activitiesPages: [
			{ body: activitiesBody([{ uuid: "trip-a" }], "t1") },
			{ body: activitiesBody([{ uuid: "trip-a" }], "t2") },
			{ body: activitiesBody([{ uuid: "trip-b" }], null) },
		],
	});
	const delays: number[] = [];
	const result = await fetchAllActivities(fetchPath, async (ms) => {
		delays.push(ms);
	});
	assert.deepEqual(result, {
		activities: [{ uuid: "trip-a" }, { uuid: "trip-b" }],
		truncated: false,
		incomplete: false,
		headIds: ["trip-a"],
	});
	assert.deepEqual(calls, ["Activities", "Activities", "Activities"]);
	assert.equal(delays.length, 2);
});

test("fetchAllActivities: duplicate terminal page without continuation is exhausted", async () => {
	const { fetchPath, calls } = makeScriptedFetch({
		activitiesPages: [
			{ body: activitiesBody([{ uuid: "trip-a" }], "t1") },
			{ body: activitiesBody([{ uuid: "trip-a" }], null) },
		],
	});
	assert.deepEqual(await fetchAllActivities(fetchPath, NO_DELAY), {
		activities: [{ uuid: "trip-a" }],
		truncated: false,
		incomplete: false,
		headIds: ["trip-a"],
	});
	assert.deepEqual(calls, ["Activities", "Activities"]);
});

for (const continuations of [
	["t1", "t1"],
	["t1", "t2", "t1"],
]) {
	test(`fetchAllActivities: retains the prefix and truncates a cursor loop ${continuations.join("/")}`, async () => {
		const activities = continuations.map((_, i) => ({ uuid: `trip-${i}` }));
		const { fetchPath, calls } = makeScriptedFetch({
			activitiesPages: continuations.map((continuation, i) => ({
				body: activitiesBody([{ uuid: `trip-${i}` }], continuation),
			})),
		});
		const delays: number[] = [];
		const result = await fetchAllActivities(fetchPath, async (ms) => {
			delays.push(ms);
		});
		assert.deepEqual(result, {
			activities,
			truncated: false,
			incomplete: true,
			headIds: ["trip-0"],
		});
		assert.deepEqual(
			calls,
			continuations.map(() => "Activities"),
		);
		assert.equal(delays.length, continuations.length - 1);
	});
}

test("fetchAllActivities: fresh duplicate-only continuations follow the provider token past 200 pages", async () => {
	const { fetchPath, calls } = makeScriptedFetch({
		activitiesPages: Array.from({ length: 205 }, (_, i) => ({
			body: activitiesBody(
				[{ uuid: "trip-a" }],
				i < 204 ? `fresh-${i}` : undefined,
			),
		})),
	});
	const delays: number[] = [];
	const result = await fetchAllActivities(fetchPath, async (ms) => {
		delays.push(ms);
	});
	assert.deepEqual(result, {
		activities: [{ uuid: "trip-a" }],
		truncated: false,
		incomplete: false,
		headIds: ["trip-a"],
	});
	assert.equal(calls.length, 205);
	assert.equal(delays.length, 204);
});

// ─── Records-before-DETAIL_COVERAGE ordering ────────────────────────────────

test("collectAllStreams: records emit before DETAIL_COVERAGE for trips", async () => {
	const { fetchPath } = makeScriptedFetch({
		activitiesPages: [{ body: activitiesBody([{ uuid: "trip-1" }]) }],
		getTrip: { "trip-1": { body: getTripBody({ status: "COMPLETED" }) } },
	});
	const { ctx, events } = makeCtx(["trips"]);
	await collectAllStreams(ctx, fetchPath, NO_DELAY);
	const lastRecordIdx = events.reduce(
		(acc, e, i) => (e.kind === "record" ? i : acc),
		-1,
	);
	const coverageIdx = events.findIndex(
		(e) => e.kind === "message" && e.message.type === "DETAIL_COVERAGE",
	);
	assert.ok(lastRecordIdx !== -1);
	assert.ok(coverageIdx !== -1);
	assert.ok(
		coverageIdx > lastRecordIdx,
		"DETAIL_COVERAGE must land after the last RECORD",
	);
});

test("collectAllStreams: a complete first walk needs no continuation STATE", async () => {
	const { fetchPath } = makeScriptedFetch({
		activitiesPages: [{ body: activitiesBody([{ uuid: "trip-1" }]) }],
		getTrip: { "trip-1": { body: getTripBody({ status: "COMPLETED" }) } },
	});
	const { ctx, messages } = makeCtx(["trips"]);
	await collectAllStreams(ctx, fetchPath, NO_DELAY);
	assert.equal(
		messages.some((m) => m.type === "STATE"),
		false,
		"a first walk that reaches the end needs no cursor",
	);
});

// ─── No raw fetch anywhere in the collect path ──────────────────────────────

test("collectAllStreams: never calls globalThis.fetch — every read goes through the injected page-fetch seam", async () => {
	const original = globalThis.fetch;
	let called = false;
	globalThis.fetch = ((...args: Parameters<typeof fetch>) => {
		called = true;
		return original(...args);
	}) as typeof globalThis.fetch;
	try {
		const { fetchPath } = makeScriptedFetch({
			activitiesPages: [{ body: activitiesBody([]) }],
		});
		const { ctx } = makeCtx(["trips", "receipts"]);
		await collectAllStreams(ctx, fetchPath, NO_DELAY);
		assert.equal(
			called,
			false,
			"collectAllStreams must never call globalThis.fetch directly",
		);
	} finally {
		globalThis.fetch = original;
	}
});

test("fetchAllActivities: keeps partial GraphQL data and continues to the last page", async () => {
	const good = JSON.parse(activitiesBody([{ uuid: "trip-a" }], "fresh-token"));
	const { fetchPath, calls } = makeScriptedFetch({
		activitiesPages: [
			{
				body: JSON.stringify({
					...good,
					errors: [{ message: "a field is temporarily unavailable" }],
				}),
			},
			{ body: activitiesBody([{ uuid: "trip-b" }]) },
		],
	});
	assert.deepEqual(await fetchAllActivities(fetchPath, NO_DELAY), {
		activities: [{ uuid: "trip-a" }, { uuid: "trip-b" }],
		truncated: false,
		incomplete: true,
		headIds: ["trip-a"],
	});
	assert.deepEqual(calls, ["Activities", "Activities"]);
});

test("fetchAllActivities: HTTP 200 GraphQL failures reject instead of certifying empty history", async () => {
	const { fetchPath, calls } = makeScriptedFetch({
		activitiesPages: [
			{
				body: JSON.stringify({
					errors: [{ message: "temporarily unavailable" }],
					data: null,
				}),
			},
		],
	});
	await assert.rejects(fetchAllActivities(fetchPath, NO_DELAY), {
		message:
			"uber_graphql_error [endpoint Activities]: temporarily unavailable",
	});
	assert.deepEqual(calls, ["Activities"]);
	assert.equal(
		UBER_RETRYABLE_PATTERN.test("uber_graphql_error [endpoint Activities]"),
		false,
	);
	assert.equal(
		UBER_RETRYABLE_PATTERN.test("uber_http_503 [endpoint Activities]"),
		false,
	);
});

[{ data: null }, {}, { errors: [{ message: "failed" }], data: {} }].forEach(
	(body) => {
		test(`fetchAllActivities: rejects failed envelope ${JSON.stringify(body)}`, async () => {
			const { fetchPath } = makeScriptedFetch({
				activitiesPages: [{ body: JSON.stringify(body) }],
			});
			await assert.rejects(
				fetchAllActivities(fetchPath, NO_DELAY),
				/uber_graphql_error/,
			);
		});
	},
);

[
	{},
	{ activities: null },
	{ activities: {} },
	{ activities: { past: null } },
	{ activities: { past: {} } },
	{ activities: { past: { activities: {} } } },
	{ activities: [] },
	{ activities: "invalid" },
	{ activities: { past: [] } },
	{ activities: { past: "invalid" } },
	{ activities: { past: { activities: "invalid" } } },
].forEach((data) => {
	test(`fetchAllActivities: rejects malformed Activities data ${JSON.stringify(data)}`, async () => {
		const { fetchPath } = makeScriptedFetch({
			activitiesPages: [{ body: JSON.stringify({ data }) }],
		});
		await assert.rejects(fetchAllActivities(fetchPath, NO_DELAY), {
			message:
				"uber_graphql_error [endpoint Activities]: Malformed Activities data",
		});
	});
});

[
	{ activities: { past: { activities: [] } } },
	{ activities: { past: { activities: null } } },
].forEach((data) => {
	test(`fetchAllActivities: preserves empty history ${JSON.stringify(data)}`, async () => {
		const { fetchPath } = makeScriptedFetch({
			activitiesPages: [{ body: JSON.stringify({ data }) }],
		});
		assert.deepEqual(await fetchAllActivities(fetchPath, NO_DELAY), {
			activities: [],
			truncated: false,
			incomplete: false,
			headIds: [],
		});
	});
});

[
	{
		name: "errors without data",
		bodies: [JSON.stringify({ errors: [{ message: "unavailable" }] })],
	},
	{
		name: "missing Activities containers",
		bodies: [JSON.stringify({ data: {} })],
	},
].forEach(({ name, bodies }) => {
	test(`collectAllStreams: ${name} refuses before records, state, coverage or detail reads`, async () => {
		const { fetchPath, calls } = makeScriptedFetch({
			activitiesPages: bodies.map((body) => ({ body })),
		});
		const { ctx, emitted, messages } = makeCtx(["trips", "receipts"]);
		await assert.rejects(
			collectAllStreams(ctx, fetchPath, NO_DELAY),
			/uber_graphql_error/,
		);
		assert.deepEqual(emitted, []);
		assert.deepEqual(messages, []);
		assert.deepEqual(
			calls,
			bodies.map(() => "Activities"),
		);
	});
});

test("collectAllStreams: a genuinely empty feed emits zero-key coverage", async () => {
	const { fetchPath, calls } = makeScriptedFetch({
		activitiesPages: [{ body: activitiesBody([]) }],
	});
	const { ctx, emitted, messages } = makeCtx(["trips", "receipts"]);
	await collectAllStreams(ctx, fetchPath, NO_DELAY);
	assert.deepEqual(emitted, []);
	assert.deepEqual(calls, ["Activities"]);
	assert.equal(messages.length, 1);
	const coverage = messages[0];
	assert.ok(coverage && coverage.type === "DETAIL_COVERAGE");
	assert.equal(coverage.stream, "trips");
	assert.equal(coverage.state_stream, "trips");
	assert.equal(coverage.considered, 0);
	assert.equal(coverage.covered, 0);
	assert.deepEqual(coverage.required_keys, []);
	assert.deepEqual(coverage.hydrated_keys, []);
});

test("collectAllStreams: a partial GraphQL page keeps its trips and reports a retryable incomplete skip", async () => {
	const good = JSON.parse(activitiesBody([{ uuid: "trip-1" }]));
	const { fetchPath } = makeScriptedFetch({
		activitiesPages: [
			{
				body: JSON.stringify({
					...good,
					errors: [{ message: "a field is temporarily unavailable" }],
				}),
			},
		],
		getTrip: { "trip-1": { body: getTripBody({ status: "COMPLETED" }) } },
	});
	const { ctx, emitted, messages } = makeCtx(["trips"]);
	await collectAllStreams(ctx, fetchPath, NO_DELAY);
	assert.equal(emitted.length, 1);
	const skips = messages.filter((message) => message.type === "SKIP_RESULT");
	assert.deepEqual(
		skips.map((skip) => [skip.reason, skip.recovery_hint]),
		[
			[
				"trips_source_incomplete",
				{ action: "retry_by_runtime", retryable: true },
			],
		],
	);
});

[
	{
		name: "errors without data",
		body: JSON.stringify({ errors: [{ message: "temporarily unavailable" }] }),
	},
	{
		name: "a missing Activities container",
		body: JSON.stringify({ data: {} }),
	},
	{ name: "an empty body", body: "" },
	{ name: "truncated JSON", body: '{"data":' },
].forEach(({ name, body }) => {
	test(`collectAllStreams: a later page with ${name} keeps the good prefix and reports a retryable skip`, async () => {
		const { fetchPath, calls } = makeScriptedFetch({
			activitiesPages: [
				{ body: activitiesBody([{ uuid: "good-trip" }], "page-2") },
				{ body },
			],
			getTrip: { "good-trip": { body: getTripBody({ status: "COMPLETED" }) } },
			getReceipt: {
				"good-trip": { body: getReceiptBody(RECEIPT_HTML("$10.00")) },
			},
		});
		const { ctx, emitted, messages } = makeCtx(["trips", "receipts"]);
		await collectAllStreams(ctx, fetchPath, NO_DELAY);
		assert.deepEqual(calls, [
			"Activities",
			"GetTrip:good-trip",
			"GetReceipt:good-trip",
			"Activities",
		]);
		assert.deepEqual(
			emitted.map((record) => record.stream),
			["trips", "receipts"],
		);
		assert.deepEqual(
			messages
				.filter((message) => message.type === "SKIP_RESULT")
				.map((skip) => [skip.stream, skip.reason, skip.recovery_hint]),
			["trips", "receipts"].map((stream) => [
				stream,
				"trips_page_deferred",
				{ action: "retry_by_runtime", retryable: true },
			]),
		);
	});
});

const activitiesWithInvalidCursor = (token: unknown) =>
	JSON.stringify({
		data: { activities: { past: { activities: [], nextPageToken: token } } },
	});

[
	{ name: "HTTP 503", status: 503, body: "" },
	{ name: "rejected transport", rejects: true, body: "" },
	{ name: "malformed continuation", body: activitiesWithInvalidCursor(0) },
].forEach(({ name, status, rejects, body }) => {
	test(
		"collectAllStreams: later " +
			name +
			" keeps the prefix and emits a retryable gap",
		async () => {
			const { fetchPath, calls } = makeScriptedFetch({
				activitiesPages: [
					{ body: activitiesBody([{ uuid: "good-trip" }], "page-2") },
					{ ...(status === undefined ? {} : { status }), body },
				],
				getTrip: {
					"good-trip": { body: getTripBody({ status: "COMPLETED" }) },
				},
				getReceipt: {
					"good-trip": { body: getReceiptBody(RECEIPT_HTML("$10.00")) },
				},
			});
			let pages = 0;
			const fetch: UberPageFetch = (operation, query, variables) => {
				if (operation === "Activities" && ++pages === 2 && rejects) {
					return Promise.reject(new Error("uber_transport_error fixture"));
				}
				return fetchPath(operation, query, variables);
			};
			const { ctx, emitted, messages } = makeCtx(["trips", "receipts"]);
			await collectAllStreams(ctx, fetch, NO_DELAY);
			assert.equal(pages, 2);
			assert.ok(calls.includes("GetTrip:good-trip"));
			assert.deepEqual(
				emitted.map((item) => item.stream),
				["trips", "receipts"],
			);
			assert.deepEqual(
				messages
					.filter((item) => item.type === "SKIP_RESULT")
					.map((item) => [item.stream, item.reason, item.recovery_hint]),
				["trips", "receipts"].map((stream) => [
					stream,
					"trips_page_deferred",
					{ action: "retry_by_runtime", retryable: true },
				]),
			);
		},
	);
});

[
	{ status: 401, prefix: "uber_session_expired" },
	{ status: 403, prefix: "uber_session_expired" },
	{ status: 429, prefix: "uber_rate_limited" },
].forEach(({ status, prefix }) => {
	test(`collectAllStreams: Activities HTTP ${status} on the first page ends the sync`, async () => {
		const { fetchPath, calls } = makeScriptedFetch({
			activitiesPages: [{ status, body: "" }],
		});
		const { ctx, emitted, messages } = makeCtx(["trips"]);
		await assert.rejects(collectAllStreams(ctx, fetchPath, NO_DELAY), {
			message: `${prefix} [endpoint Activities]`,
		});
		assert.deepEqual(calls, Array(status === 429 ? 3 : 1).fill("Activities"));
		assert.deepEqual(emitted, []);
		assert.deepEqual(messages, []);
	});
});

[
	{ status: 503, body: "", prefix: /uber_http_503 \[endpoint Activities\]/ },
	{
		body: activitiesWithInvalidCursor(0),
		prefix: /uber_graphql_error .* malformed continuation/i,
	},
	{
		body: activitiesWithInvalidCursor({ fixture: true }),
		prefix: /uber_graphql_error .* malformed continuation/i,
	},
].forEach(({ status, body, prefix }) => {
	test(
		"collectAllStreams: rejects unusable first Activities response: " +
			(status ?? body),
		async () => {
			const { fetchPath, calls } = makeScriptedFetch({
				activitiesPages: [
					{ ...(status === undefined ? {} : { status }), body },
				],
			});
			const { ctx, emitted, messages } = makeCtx(["trips"]);
			await assert.rejects(collectAllStreams(ctx, fetchPath, NO_DELAY), prefix);
			assert.deepEqual(calls, ["Activities"]);
			assert.deepEqual(emitted, []);
			assert.deepEqual(messages, []);
		},
	);
});

test("collectAllStreams: truncated JSON on the first page refuses before emitting anything", async () => {
	const { fetchPath, calls } = makeScriptedFetch({
		activitiesPages: [{ body: '{"data":' }],
	});
	const { ctx, emitted, messages } = makeCtx(["trips", "receipts"]);
	await assert.rejects(
		collectAllStreams(ctx, fetchPath, NO_DELAY),
		/uber_graphql_error .* malformed JSON/i,
	);
	assert.deepEqual(calls, ["Activities"]);
	assert.deepEqual(emitted, []);
	assert.deepEqual(messages, []);
});

[
	{
		name: "a partial page",
		pages: [
			{
				body: JSON.stringify({
					...JSON.parse(activitiesBody([{ uuid: "trip-1" }])),
					errors: [{ message: "a field is temporarily unavailable" }],
				}),
			},
		],
		reason: "trips_source_incomplete",
		tripIds: ["trip-1"],
		fetched: ["trip-1"],
	},
	{
		name: "an incomplete provider response after 200 pages",
		pages: Array.from({ length: 200 }, (_, i) => ({
			body: activitiesBody([{ uuid: "trip-1" }], `fresh-${i}`),
		})),
		reason: "trips_source_incomplete",
		tripIds: ["trip-1"],
		fetched: ["trip-1"],
	},
	{
		name: "over 200 receipts without a local detail ceiling",
		pages: [
			{
				body: activitiesBody(
					Array.from({ length: 201 }, (_, i) => ({ uuid: `trip-${i}` })),
				),
			},
		],
		reason: null,
		tripIds: Array.from({ length: 201 }, (_, i) => `trip-${i}`),
		fetched: Array.from({ length: 201 }, (_, i) => `trip-${i}`),
	},
].forEach(({ name, pages, reason, tripIds, fetched }) => {
	test(`collectAllStreams: a receipts-only run reports ${name} on receipts`, async () => {
		const { fetchPath, calls } = makeScriptedFetch({
			activitiesPages: pages,
			getReceipt: Object.fromEntries(
				tripIds.map((id) => [
					id,
					{ body: getReceiptBody(RECEIPT_HTML("$10.00")) },
				]),
			),
		});
		const { ctx, messages } = makeCtx(["receipts"]);
		await collectAllStreams(ctx, fetchPath, NO_DELAY);
		assert.equal(
			calls.some((call) => call.startsWith("GetTrip")),
			false,
		);
		assert.deepEqual(
			calls.filter((call) => call.startsWith("GetReceipt")),
			fetched.map((id) => `GetReceipt:${id}`),
		);
		assert.deepEqual(
			messages
				.filter((message) => message.type === "SKIP_RESULT")
				.map((skip) => [skip.stream, skip.reason]),
			reason === null ? [] : [["receipts", reason]],
		);
		assert.equal(
			messages.some(
				(message) =>
					message.type === "STATE" || message.type === "DETAIL_COVERAGE",
			),
			false,
		);
	});
});

test("collectAllStreams: id-less-only activity history refuses without emitting", async () => {
	const { fetchPath, calls } = makeScriptedFetch({
		activitiesPages: [{ body: activitiesBody([{ title: "no id" }]) }],
	});
	const { ctx, emitted, messages } = makeCtx(["trips", "receipts"]);
	await assert.rejects(collectAllStreams(ctx, fetchPath, NO_DELAY), {
		message:
			"uber_graphql_error [endpoint Activities]: no activity carried a trip id",
	});
	assert.deepEqual(calls, ["Activities"]);
	assert.deepEqual(emitted, []);
	assert.deepEqual(messages, []);
});

const detailFailureFetch = (
	operation: string,
	status: number,
	transport: boolean,
) => {
	const { fetchPath, calls } = makeScriptedFetch({
		activitiesPages: [
			{ body: activitiesBody([{ uuid: "trip-1" }, { uuid: "trip-2" }]) },
		],
		getTrip: {
			"trip-1": {
				status: operation === "GetTrip" ? status : 200,
				body: getTripBody({ status: "COMPLETED" }),
			},
			"trip-2": { body: getTripBody({ status: "COMPLETED" }) },
		},
		getReceipt: {
			"trip-1": {
				status: operation === "GetReceipt" ? status : 200,
				body: getReceiptBody(RECEIPT_HTML("$10.00")),
			},
			"trip-2": { body: getReceiptBody(RECEIPT_HTML("$20.00")) },
		},
	});
	const scripted: UberPageFetch = async (name, query, variables) => {
		const response = await fetchPath(name, query, variables);
		if (transport && name === operation) {
			throw new Error(
				`uber_transport_error [endpoint ${name}]: synthetic offline`,
			);
		}
		return response;
	};
	return { calls, scripted };
};

[
	{ operation: "GetTrip", status: 429, transport: false, attempts: 3 },
	{ operation: "GetReceipt", status: 429, transport: false, attempts: 3 },
	{ operation: "GetTrip", status: 200, transport: true, attempts: 1 },
	{ operation: "GetReceipt", status: 200, transport: true, attempts: 1 },
	{ operation: "GetTrip", status: 403, transport: false, attempts: 1 },
	{ operation: "GetReceipt", status: 403, transport: false, attempts: 1 },
].forEach(({ operation, status, transport, attempts }) => {
	const failure = transport
		? "a dropped request"
		: status === 429
			? "a rate limit past its retries"
			: `a trip-level HTTP ${status}`;
	test(`collectAllStreams: ${operation} with ${failure} stops only its detail stream`, async () => {
		const { calls, scripted } = detailFailureFetch(
			operation,
			status,
			transport,
		);
		const { ctx, emitted, messages } = makeCtx(["trips", "receipts"]);
		await collectAllStreams(ctx, scripted, NO_DELAY);
		const failedCalls = Array(attempts).fill(`${operation}:trip-1`);
		assert.deepEqual(
			calls,
			operation === "GetTrip"
				? [
						"Activities",
						...failedCalls,
						"GetReceipt:trip-1",
						"GetReceipt:trip-2",
					]
				: ["Activities", "GetTrip:trip-1", ...failedCalls, "GetTrip:trip-2"],
			"only the healthy stream continues",
		);
		assert.deepEqual(
			emitted.map(({ stream, data }) => [stream, data.id]),
			["trip-1", "trip-2"].map((id) => [
				operation === "GetTrip" ? "receipts" : "trips",
				id,
			]),
		);
		assert.deepEqual(
			messages
				.filter((message) => message.type === "SKIP_RESULT")
				.map((skip) => [skip.stream, skip.reason, skip.recovery_hint]),
			[
				[
					operation === "GetTrip" ? "trips" : "receipts",
					"trips_detail_deferred",
					{ action: "retry_by_runtime", retryable: true },
				],
			],
		);
		const coverage = messages.find(
			(message) => message.type === "DETAIL_COVERAGE",
		);
		assert.ok(coverage && coverage.type === "DETAIL_COVERAGE");
		assert.equal(coverage.considered, 2);
		assert.equal(coverage.covered, operation === "GetTrip" ? 0 : 2);
		assert.ok(messages.every((m) => m.type !== "STATE"));
	});
});

test("collectAllStreams: a 401 before any record stops both streams and rethrows", async () => {
	const { calls, scripted } = detailFailureFetch("GetTrip", 401, false);
	const { ctx, emitted } = makeCtx(["trips", "receipts"]);
	await assert.rejects(
		collectAllStreams(ctx, scripted, NO_DELAY),
		/uber_session_expired/,
	);
	assert.deepEqual(calls, ["Activities", "GetTrip:trip-1"]);
	assert.deepEqual(emitted, []);
});

test("collectAllStreams: a 401 after a record preserves it and reports remaining work", async () => {
	const { calls, scripted } = detailFailureFetch("GetReceipt", 401, false);
	const { ctx, emitted, messages } = makeCtx(["trips", "receipts"]);
	await collectAllStreams(ctx, scripted, NO_DELAY);
	assert.deepEqual(calls, [
		"Activities",
		"GetTrip:trip-1",
		"GetReceipt:trip-1",
	]);
	assert.deepEqual(
		emitted.map(({ stream, data }) => [stream, data.id]),
		[["trips", "trip-1"]],
	);
	assert.deepEqual(
		messages.filter((m) => m.type === "SKIP_RESULT").map((m) => m.stream),
		["trips", "receipts"],
	);
	assert.ok(messages.every((m) => m.type !== "STATE"));
});

for (const [failed, status, body] of [
	["GetTrip", 500, "synthetic failure"],
	["GetReceipt", 200, "not JSON"],
] as const) {
	test(`collectAllStreams: ${failed} response failure reports only its stream gap`, async () => {
		const { scripted, calls } = detailFailureFetch(failed, 200, false);
		const { ctx, emitted, messages } = makeCtx(["trips", "receipts"]);
		await collectAllStreams(
			ctx,
			async (operation, query, vars) => {
				const good = await scripted(operation, query, vars);
				return operation === failed && vars.tripUUID === "trip-1"
					? { status, body }
					: good;
			},
			NO_DELAY,
		);
		const healthy = failed === "GetTrip" ? "receipts" : "trips";
		const affected = failed === "GetTrip" ? "trips" : "receipts";
		assert.deepEqual(
			emitted.map(({ stream, data }) => [stream, data.id]),
			[
				[healthy, "trip-1"],
				["trips", "trip-2"],
				["receipts", "trip-2"],
			],
		);
		assert.equal(calls.length, 5);
		assert.deepEqual(
			messages.flatMap((m) =>
				m.type === "DETAIL_GAP" ? [[m.stream, m.record_key, m.reason]] : [],
			),
			[[affected, "trip-1", "temporary_unavailable"]],
		);
		assert.ok(messages.every((m) => m.type !== "SKIP_RESULT"));
		assert.ok(messages.every((m) => m.type !== "STATE"));
	});
}

test("collectAllStreams: a rate-limited GetTrip is retried and hydrates the trip", async () => {
	const { fetchPath } = makeScriptedFetch({
		activitiesPages: [{ body: activitiesBody([{ uuid: "trip-1" }]) }],
		getTrip: { "trip-1": { body: getTripBody({ status: "COMPLETED" }) } },
	});
	let attempts = 0;
	const scripted: UberPageFetch = (name, query, variables) => {
		if (name === "GetTrip" && ++attempts === 1) {
			return Promise.resolve({ status: 429, body: "fixture rate limit" });
		}
		return fetchPath(name, query, variables);
	};
	const delays: number[] = [];
	const { ctx, emitted } = makeCtx(["trips"]);
	await collectAllStreams(ctx, scripted, async (ms) => {
		delays.push(ms);
	});
	assert.equal(attempts, 2);
	assert.equal(delays.length, 1);
	assert.ok((delays[0] ?? 0) > 0);
	assert.equal(emitted.length, 1);
	assert.equal(emitted[0]?.stream, "trips");
});

test("collectAllStreams: GetReceipt recovers on attempt three with growing waits", async () => {
	const { fetchPath } = makeScriptedFetch({
		activitiesPages: [{ body: activitiesBody([{ uuid: "trip-1" }]) }],
		getReceipt: { "trip-1": { body: getReceiptBody(RECEIPT_HTML("$10.00")) } },
	});
	let attempts = 0;
	const waits: number[] = [];
	const scripted: UberPageFetch = (name, query, variables) => {
		if (name === "GetReceipt" && ++attempts < 3) {
			return Promise.resolve({ status: 429, body: "fixture rate limit" });
		}
		return fetchPath(name, query, variables);
	};
	const { ctx, emitted } = makeCtx(["receipts"]);
	await collectAllStreams(ctx, scripted, async (ms) => {
		waits.push(ms);
	});
	assert.equal(attempts, 3);
	assert.equal(waits.length, 2);
	assert.ok((waits[0] ?? 0) > 0);
	assert.ok((waits[1] ?? 0) > (waits[0] ?? 0));
	assert.deepEqual(
		emitted.map((record) => record.stream),
		["receipts"],
	);
});

test("collectAllStreams: GetTrip HTTP 404 remains a per-trip coverage gap", async () => {
	const { fetchPath, calls } = makeScriptedFetch({
		activitiesPages: [
			{ body: activitiesBody([{ uuid: "trip-1" }, { uuid: "trip-2" }]) },
		],
		getTrip: {
			"trip-1": { status: 404, body: "not found" },
			"trip-2": { body: getTripBody({ status: "COMPLETED" }) },
		},
	});
	const { ctx, emitted, messages } = makeCtx(["trips"]);
	await collectAllStreams(ctx, fetchPath, NO_DELAY);
	assert.deepEqual(calls, ["Activities", "GetTrip:trip-1", "GetTrip:trip-2"]);
	assert.equal(emitted.length, 1);
	const coverage = messages.find(
		(message) => message.type === "DETAIL_COVERAGE",
	);
	assert.ok(coverage && coverage.type === "DETAIL_COVERAGE");
	assert.equal(coverage.considered, 2);
	assert.equal(coverage.covered, 1);
	assert.deepEqual(coverage.hydrated_keys, ["trip-2"]);
});

const unreadReceipts = (
	messages: ReturnType<typeof makeCtx>["messages"],
): unknown[] =>
	messages.flatMap((m) =>
		m.type === "DETAIL_GAP" && m.stream === "receipts" ? [m.record_key] : [],
	);

test("an HTTP 500 and malformed JSON on GetReceipt are kept to be read again", async () => {
	const { fetchPath } = makeScriptedFetch({
		activitiesPages: [
			{ body: activitiesBody([{ uuid: "trip-1" }, { uuid: "trip-2" }]) },
		],
		getReceipt: {
			"trip-1": { status: 500, body: "boom" },
			"trip-2": { body: "{not json" },
		},
	});
	const { ctx, messages } = makeCtx(["receipts"]);
	await collectAllStreams(ctx, fetchPath, NO_DELAY);
	assert.deepEqual(unreadReceipts(messages), ["trip-1", "trip-2"]);
});

test("a budgeted Uber sync resumes at the next unread page, then clears the position", async () => {
	let elapsed = 0;
	const pageTokens: unknown[] = [];
	const fetchPath: UberPageFetch = async (name, _query, vars) => {
		if (name === "Activities") {
			pageTokens.push(vars.nextPageToken);
			return {
				status: 200,
				body: vars.nextPageToken
					? activitiesBody([{ uuid: "older" }])
					: activitiesBody([{ uuid: "newer" }], "page-2"),
			};
		}
		elapsed += 10;
		return { status: 200, body: getTripBody({ status: "COMPLETED" }) };
	};
	const first = makeCtx(["trips"]);
	const budget = (maxWallClockMs = 10): RunBudget =>
		new RunBudget({ maxWallClockMs, now: () => elapsed });
	await collectAllStreams(first.ctx, fetchPath, NO_DELAY, budget());
	assert.deepEqual(
		first.emitted.map(({ data }) => data.id),
		["newer"],
	);
	const checkpoint = first.messages.find((message) => message.type === "STATE");
	assert.ok(checkpoint && checkpoint.type === "STATE");
	assert.deepEqual(checkpoint.cursor, {
		next_page_token: "page-2",
		streams: "trips",
		fresh_ids: ["newer"],
	});
	assert.deepEqual(
		first.messages.flatMap((m) =>
			m.type === "SKIP_RESULT" ? [[m.reason, m.recovery_hint]] : [],
		),
		[
			[
				"trips_run_budget_deferred",
				{ action: "retry_by_runtime", retryable: true },
			],
		],
	);
	const second = makeCtx(["trips"]);
	elapsed = 0;
	await collectAllStreams(
		{ ...second.ctx, state: { trips: checkpoint.cursor } },
		fetchPath,
		NO_DELAY,
		budget(15),
	);
	// Fresh first: the head page is re-read, its hydrated trip is skipped,
	// then the backlog page runs.
	assert.deepEqual(
		second.emitted.map(({ data }) => data.id),
		["older"],
	);
	assert.deepEqual(pageTokens, [undefined, undefined, "page-2"]);
	const reset = second.messages.find((m) => m.type === "STATE");
	assert.ok(reset && reset.type === "STATE");
	assert.deepEqual(reset.cursor, {});
	assert.ok(second.messages.every((m) => m.type !== "SKIP_RESULT"));
	const third = makeCtx(["trips"]);
	await collectAllStreams(
		{ ...third.ctx, state: { trips: reset.cursor } },
		fetchPath,
		NO_DELAY,
		budget(),
	);
	assert.deepEqual(
		third.emitted.map(({ data }) => data.id),
		["newer"],
	);
});

test("an Uber receipts-only budget stop saves an in-scope continuation", async () => {
	let elapsed = 0;
	const fetchPath: UberPageFetch = async (name, _query, variables) => {
		if (name === "Activities") {
			return {
				status: 200,
				body: variables.nextPageToken
					? activitiesBody([{ uuid: "older" }])
					: activitiesBody([{ uuid: "newer" }], "next"),
			};
		}
		assert.equal(name, "GetReceipt");
		elapsed += 10;
		return { status: 200, body: getReceiptBody(RECEIPT_HTML("$10.00")) };
	};
	const first = makeCtx(["receipts"]);
	const budget = (): RunBudget =>
		new RunBudget({ maxWallClockMs: 10, now: () => elapsed });
	await collectAllStreams(first.ctx, fetchPath, NO_DELAY, budget());
	const position = first.messages.find((m) => m.type === "STATE");
	assert.ok(position && position.type === "STATE");
	assert.equal(position.stream, "receipts");
	assert.deepEqual(position.cursor, {
		next_page_token: "next",
		streams: "receipts",
		fresh_ids: ["newer"],
	});
	const second = makeCtx(["receipts"]);
	elapsed = 0;
	await collectAllStreams(
		{ ...second.ctx, state: { receipts: position.cursor } },
		fetchPath,
		NO_DELAY,
		budget(),
	);
	// The head trip was hydrated last run, so only the backlog emits.
	assert.deepEqual(
		second.emitted.map(({ data }) => data.id),
		["older"],
	);
});

test("an Uber sync reads the head first, and a rejected saved token continues from the head continuation", async () => {
	let elapsed = 0;
	let rejectSaved = false;
	const pageTokens: unknown[] = [];
	const fetchPath: UberPageFetch = async (name, _query, vars) => {
		if (name === "Activities") {
			pageTokens.push(vars.nextPageToken);
			if (vars.nextPageToken === "token-a" && rejectSaved) {
				return { status: 400, body: "unknown page token" };
			}
			if (vars.nextPageToken === "token-fresh") {
				return { status: 200, body: activitiesBody([{ uuid: "older" }]) };
			}
			return {
				status: 200,
				body: activitiesBody(
					[{ uuid: rejectSaved ? "newest" : "newer" }],
					rejectSaved ? "token-fresh" : "token-a",
				),
			};
		}
		elapsed += 10;
		return { status: 200, body: getTripBody({ status: "COMPLETED" }) };
	};
	const budget = (): RunBudget =>
		new RunBudget({ maxWallClockMs: 10, now: () => elapsed });

	const first = makeCtx(["trips"]);
	await collectAllStreams(first.ctx, fetchPath, NO_DELAY, budget());
	const saved = first.messages.find((m) => m.type === "STATE");
	assert.ok(saved && saved.type === "STATE");
	assert.deepEqual(saved.cursor, {
		next_page_token: "token-a",
		streams: "trips",
		fresh_ids: ["newer"],
	});

	rejectSaved = true;
	pageTokens.length = 0;
	elapsed = 0;
	const second = makeCtx(["trips"]);
	// A larger budget: head trip, the rejected backlog token, then the
	// head continuation's page all run in this sync.
	await collectAllStreams(
		{ ...second.ctx, state: { trips: saved.cursor } },
		fetchPath,
		NO_DELAY,
		new RunBudget({ maxWallClockMs: 25, now: () => elapsed }),
	);
	assert.deepEqual(pageTokens, [undefined, "token-a", "token-fresh"]);
	assert.deepEqual(
		second.emitted.map(({ data }) => data.id),
		["newest", "older"],
	);
	const replaced = second.messages.find((m) => m.type === "STATE");
	assert.ok(replaced && replaced.type === "STATE");
	assert.deepEqual(replaced.cursor, {});
});

test("an Uber sync does not restart when the saved token meets an auth or throttling answer", async () => {
	for (const status of [401, 403, 429]) {
		const fetchPath: UberPageFetch = async () => ({ status, body: "no" });
		const run = makeCtx(["trips"]);
		await assert.rejects(
			collectAllStreams(
				{
					...run.ctx,
					state: { trips: { next_page_token: "token-a", streams: "trips" } },
				},
				fetchPath,
				NO_DELAY,
			),
			/uber_(session_expired|rate_limited)/,
		);
	}
});

test("fresh trips first: budget+1 trips across two runs, head not repeated, backlog not lost", async () => {
	let elapsed = 0;
	const pageTokens: Array<string | undefined> = [];
	const fetchPath: UberPageFetch = async (name, _query, vars) => {
		if (name === "Activities") {
			pageTokens.push(vars.nextPageToken as string | undefined);
			return {
				status: 200,
				body: vars.nextPageToken
					? activitiesBody([{ uuid: "older" }])
					: activitiesBody([{ uuid: "newer" }], "page-2"),
			};
		}
		elapsed += 10;
		return { status: 200, body: getTripBody({ status: "COMPLETED" }) };
	};
	const budget = (maxWallClockMs = 10): RunBudget =>
		new RunBudget({ maxWallClockMs, now: () => elapsed });
	const first = makeCtx(["trips"]);
	await collectAllStreams(first.ctx, fetchPath, NO_DELAY, budget());
	assert.deepEqual(
		first.emitted.map(({ data }) => data.id),
		["newer"],
	);
	const checkpoint = first.messages.find((m) => m.type === "STATE");
	assert.ok(checkpoint && checkpoint.type === "STATE");
	assert.deepEqual(checkpoint.cursor, {
		next_page_token: "page-2",
		streams: "trips",
		fresh_ids: ["newer"],
	});
	const second = makeCtx(["trips"]);
	elapsed = 0;
	await collectAllStreams(
		{ ...second.ctx, state: { trips: checkpoint.cursor } },
		fetchPath,
		NO_DELAY,
		budget(15),
	);
	assert.deepEqual(
		second.emitted.map(({ data }) => data.id),
		["older"],
	);
	assert.deepEqual(pageTokens, [undefined, undefined, "page-2"]);
	const reset = second.messages.find((m) => m.type === "STATE");
	assert.ok(reset && reset.type === "STATE");
	assert.deepEqual(reset.cursor, {});
});

test("fresh trips first: a trip inserted at the top is copied and a shifted trip is not duplicated", async () => {
	let elapsed = 0;
	let inserted = false;
	const pageTokens: Array<string | undefined> = [];
	const fetchPath: UberPageFetch = async (name, _query, vars) => {
		if (name === "Activities") {
			pageTokens.push(vars.nextPageToken as string | undefined);
			if (vars.nextPageToken) {
				// The deleted trip is simply absent from the backlog page.
				return {
					status: 200,
					body: activitiesBody([{ uuid: "backlog" }]),
				};
			}
			return {
				status: 200,
				body: inserted
					? activitiesBody(
							[{ uuid: "inserted" }, { uuid: "shifted" }],
							"page-2",
						)
					: activitiesBody([{ uuid: "shifted" }], "page-2"),
			};
		}
		elapsed += 10;
		return { status: 200, body: getTripBody({ status: "COMPLETED" }) };
	};
	const first = makeCtx(["trips"]);
	await collectAllStreams(
		first.ctx,
		fetchPath,
		NO_DELAY,
		new RunBudget({ maxWallClockMs: 10, now: () => elapsed }),
	);
	const checkpoint = first.messages.find((m) => m.type === "STATE");
	assert.ok(checkpoint && checkpoint.type === "STATE");
	assert.deepEqual(checkpoint.cursor, {
		next_page_token: "page-2",
		streams: "trips",
		fresh_ids: ["shifted"],
	});
	inserted = true;
	pageTokens.length = 0;
	elapsed = 0;
	const second = makeCtx(["trips"]);
	await collectAllStreams(
		{ ...second.ctx, state: { trips: checkpoint.cursor } },
		fetchPath,
		NO_DELAY,
		new RunBudget({ maxWallClockMs: 100, now: () => elapsed }),
	);
	assert.deepEqual(
		second.emitted.map(({ data }) => data.id),
		["inserted", "backlog"],
	);
	assert.deepEqual(pageTokens, [undefined, "page-2"]);
	const reset = second.messages.find((m) => m.type === "STATE");
	assert.ok(reset && reset.type === "STATE");
	assert.deepEqual(reset.cursor, {});
});

test("fresh trips first: a receipt failure ends the walk, and the next sync reads that receipt", async () => {
	let elapsed = 0;
	let phase = 1;
	const fetchPath: UberPageFetch = async (name, _query, vars) => {
		if (name === "Activities") {
			if (vars.nextPageToken) {
				return {
					status: 200,
					body: activitiesBody([{ uuid: "older" }]),
				};
			}
			return {
				status: 200,
				body:
					phase === 1
						? activitiesBody([{ uuid: "newer" }], "page-2")
						: activitiesBody([{ uuid: "fresh" }, { uuid: "newer" }], "page-2"),
			};
		}
		elapsed += 10;
		if (name === "GetReceipt") {
			if (vars.tripUUID === "fresh") {
				return { status: 500, body: "boom" };
			}
			return {
				status: 200,
				body: getReceiptBody(RECEIPT_HTML("$10.00")),
			};
		}
		return { status: 200, body: getTripBody({ status: "COMPLETED" }) };
	};
	const first = makeCtx(["trips", "receipts"]);
	await collectAllStreams(
		first.ctx,
		fetchPath,
		NO_DELAY,
		new RunBudget({ maxWallClockMs: 20, now: () => elapsed }),
	);
	const checkpoint = first.messages.find((m) => m.type === "STATE");
	assert.ok(checkpoint && checkpoint.type === "STATE");
	assert.deepEqual(checkpoint.cursor, {
		next_page_token: "page-2",
		streams: "both",
		fresh_ids: ["newer"],
	});
	phase = 2;
	elapsed = 0;
	const second = makeCtx(["trips", "receipts"]);
	await collectAllStreams(
		{ ...second.ctx, state: { trips: checkpoint.cursor } },
		fetchPath,
		NO_DELAY,
		new RunBudget({ maxWallClockMs: 1000, now: () => elapsed }),
	);
	assert.deepEqual(
		second.emitted
			.filter((r) => r.stream === "trips")
			.map(({ data }) => data.id),
		["fresh", "older"],
	);
	assert.deepEqual(
		second.emitted
			.filter((r) => r.stream === "receipts")
			.map(({ data }) => data.id),
		["older"],
	);
	// The walk is done, and the failed receipt is kept to be read again.
	assert.deepEqual(savedCursor(second.messages), {});
	assert.deepEqual(unreadReceipts(second.messages), ["fresh"]);
});

// ─── Personal and business profiles ────────────────────────────────────────

/** One list per profile; a page token is "<n>", the page's index. */
function profileFetch(
	pages: { BUSINESS?: string[][] | "error"; PERSONAL: string[][] },
	onDetail: () => void = () => undefined,
): { asked: string[]; fetchPath: UberPageFetch } {
	const asked: string[] = [];
	const fetchPath: UberPageFetch = async (name, _query, vars) => {
		if (name !== "Activities") {
			onDetail();
			return { status: 200, body: getTripBody({ status: "COMPLETED" }) };
		}
		const profile = vars.profileType as "BUSINESS" | "PERSONAL";
		const index = Number(vars.nextPageToken ?? 0);
		asked.push(`${profile}:${String(index)}`);
		const list = pages[profile] ?? [[]];
		if (list === "error") {
			return {
				status: 200,
				body: JSON.stringify({ data: null, errors: [{ message: "no" }] }),
			};
		}
		return {
			status: 200,
			body: activitiesBody(
				(list[index] ?? []).map((uuid) => ({ uuid })),
				index + 1 < list.length ? String(index + 1) : null,
			),
		};
	};
	return { asked, fetchPath };
}

const savedCursor = (
	messages: ReturnType<typeof makeCtx>["messages"],
): unknown => messages.find((m) => m.type === "STATE")?.cursor;

test("trips on the business profile are copied too", async () => {
	const { fetchPath, asked } = profileFetch({
		PERSONAL: [["home-1", "both"]],
		BUSINESS: [["work-1", "both"], ["work-2"]],
	});
	const { ctx, emitted, messages } = makeCtx(["trips"]);
	await collectBothProfiles(ctx, fetchPath, NO_DELAY);
	assert.deepEqual(asked, ["PERSONAL:0", "BUSINESS:0", "BUSINESS:1"]);
	assert.deepEqual(
		emitted.map(({ data }) => data.id),
		["home-1", "both", "work-1", "work-2"],
	);
	const coverage = messages.find((m) => m.type === "DETAIL_COVERAGE");
	assert.equal(coverage?.considered, 4);
	assert.equal(coverage?.covered, 4);
	assert.ok(messages.every((m) => m.type !== "SKIP_RESULT"));
});

test("time-limited syncs reach the end of both profiles", async () => {
	let elapsed = 0;
	const { fetchPath, asked } = profileFetch(
		{ PERSONAL: [["home-1"], ["home-2"]], BUSINESS: [["work-1"], ["work-2"]] },
		() => {
			elapsed += 10;
		},
	);
	let state: Record<string, unknown> = {};
	const copied: unknown[][] = [];
	const cursors: unknown[] = [];
	for (let run = 0; run < 4; run += 1) {
		elapsed = 0;
		const { ctx, emitted, messages } = makeCtx(["trips"]);
		await collectBothProfiles(
			{ ...ctx, state },
			fetchPath,
			NO_DELAY,
			new RunBudget({ maxWallClockMs: 10, now: () => elapsed }),
		);
		copied.push(emitted.map(({ data }) => data.id));
		cursors.push(savedCursor(messages));
		state = { trips: savedCursor(messages) ?? state.trips };
	}
	assert.deepEqual(copied, [["home-1"], ["home-2"], ["work-1"], ["work-2"]]);
	assert.deepEqual(cursors, [
		{ next_page_token: "1", streams: "trips", fresh_ids: ["home-1"] },
		{ profile: "BUSINESS", streams: "trips" },
		{
			profile: "BUSINESS",
			next_page_token: "1",
			streams: "trips",
			fresh_ids: ["work-1"],
		},
		// The business list is done; the next sync starts with the personal one.
		{},
	]);
	assert.equal(asked.at(-1), "BUSINESS:1");
});

test("a business list that Uber refuses is reported and does not hold back the personal one", async () => {
	let elapsed = 0;
	const { fetchPath } = profileFetch(
		{ PERSONAL: [["home-1"], ["home-2"]], BUSINESS: "error" },
		() => {
			elapsed += 10;
		},
	);
	const budget = (maxWallClockMs: number): RunBudget =>
		new RunBudget({ maxWallClockMs, now: () => elapsed });

	const whole = makeCtx(["trips"]);
	await collectBothProfiles(whole.ctx, fetchPath, NO_DELAY, budget(1000));
	assert.deepEqual(
		whole.emitted.map(({ data }) => data.id),
		["home-1", "home-2"],
	);
	const coverage = whole.messages.find((m) => m.type === "DETAIL_COVERAGE");
	assert.equal(coverage?.covered, 2);
	assert.deepEqual(
		whole.messages.flatMap((m) =>
			m.type === "SKIP_RESULT" ? [[m.stream, m.reason]] : [],
		),
		[["trips", "business_trips_unread"]],
	);

	// Resuming at the business list: it fails, the personal walk still advances.
	elapsed = 0;
	const resumed = makeCtx(["trips"]);
	await collectBothProfiles(
		{
			...resumed.ctx,
			state: { trips: { profile: "BUSINESS", streams: "trips" } },
		},
		fetchPath,
		NO_DELAY,
		budget(10),
	);
	assert.deepEqual(savedCursor(resumed.messages), {
		next_page_token: "1",
		streams: "trips",
		fresh_ids: ["home-1"],
	});
});

// ─── Receipts that Uber answers without a readable fare ────────────────────

test("an answered receipt without fare lines is reported, except for a trip that cost nothing", async () => {
	const { fetchPath } = makeScriptedFetch({
		activitiesPages: [
			{
				body: activitiesBody([
					{ uuid: "errors", description: "$18.64" },
					{ uuid: "new-layout", description: "$18.64" },
					{ uuid: "canceled", description: "$0.00 • Canceled" },
					{ uuid: "good", description: "$10.00" },
				]),
			},
		],
		getReceipt: {
			errors: {
				body: JSON.stringify({ data: null, errors: [{ message: "no" }] }),
			},
			"new-layout": { body: getReceiptBody("<p>Total $18.64</p>") },
			canceled: { body: JSON.stringify({ data: { getReceipt: null } }) },
			good: { body: getReceiptBody(RECEIPT_HTML("$10.00")) },
		},
	});
	const { ctx, emitted, messages } = makeCtx(["receipts"]);
	await collectAllStreams(ctx, fetchPath, NO_DELAY);
	assert.deepEqual(
		emitted.map(({ data }) => data.id),
		["good"],
	);
	assert.deepEqual(unreadReceipts(messages), ["errors", "new-layout"]);
});

test("an unreadable receipt does not stop the walk from reaching older trips", async () => {
	let elapsed = 0;
	const fetchPath: UberPageFetch = async (name, _query, vars) => {
		if (name === "Activities") {
			return {
				status: 200,
				body: vars.nextPageToken
					? activitiesBody([{ uuid: "older" }])
					: activitiesBody([{ uuid: "newer" }], "page-2"),
			};
		}
		elapsed += 10;
		return { status: 200, body: getReceiptBody("<p>New layout</p>") };
	};
	const { ctx, messages } = makeCtx(["receipts"]);
	await collectAllStreams(
		ctx,
		fetchPath,
		NO_DELAY,
		new RunBudget({ maxWallClockMs: 10, now: () => elapsed }),
	);
	assert.deepEqual(savedCursor(messages), {
		next_page_token: "page-2",
		streams: "receipts",
		fresh_ids: [],
	});
});

// ─── What a stopped or partly failing sync keeps ───────────────────────────

/**
 * One personal list. A page token is "page-<n>", with a suffix once Uber gives
 * out other tokens. `refuse` answers a request differently.
 */
function uberAccount(pages: string[][]) {
	const calls: string[] = [];
	const tokens = { suffix: "" };
	const refuse = new Map<string, Awaited<ReturnType<UberPageFetch>>>();
	let elapsed = 0;
	const fetchPath: UberPageFetch = async (name, _query, vars) => {
		const list = name === "Activities";
		const token = (vars.nextPageToken as string | undefined) ?? "page-1";
		const call = list ? token : `${name}:${vars.tripUUID as string}`;
		calls.push(call);
		if (!list) elapsed += 10;
		const refused = refuse.get(call);
		if (refused) return refused;
		if (name === "GetTrip") {
			return { status: 200, body: getTripBody({ status: "COMPLETED" }) };
		}
		if (name === "GetReceipt") {
			return { status: 200, body: getReceiptBody(RECEIPT_HTML("$10.00")) };
		}
		const page = Number.parseInt(token.slice("page-".length), 10);
		return {
			status: 200,
			body: activitiesBody(
				(pages[page - 1] ?? []).map((uuid) => ({ uuid })),
				page < pages.length ? `page-${String(page + 1)}${tokens.suffix}` : null,
			),
		};
	};
	const budget = (details = 1000): RunBudget => {
		elapsed = 0;
		return new RunBudget({
			maxWallClockMs: details * 10,
			now: () => elapsed,
		});
	};
	return { budget, calls, fetchPath, refuse, tokens };
}

/**
 * Syncs one after the other, with DataConnect's rule for a saved position: it
 * is dropped when a stream reports a skip without a continuation, or when a
 * required trip is neither copied nor kept as unread. (data-connect,
 * runtime/checkpoint-commit-decision.ts.) Unread trips come back in `detailGaps`.
 */
function dataConnect(
	streams: string[],
	account: ReturnType<typeof uberAccount>,
) {
	const [stateStream = "trips"] = streams;
	const unread = new Map<string, { stream: string; record_key: string }>();
	const copied: string[] = [];
	let state: Record<string, unknown> = {};
	const sync = async (
		options: {
			details?: number;
			delay?: (ms: number) => Promise<void>;
			ctx?: Partial<BrowserCollectContext>;
		} = {},
	) => {
		const { ctx, emitted, messages } = makeCtx(streams);
		account.calls.length = 0;
		await collectAllStreams(
			{
				...ctx,
				state,
				detailGaps: [...unread].map(([gap_id, gap]) => ({
					...gap,
					gap_id,
				})) as unknown as BrowserCollectContext["detailGaps"],
				...options.ctx,
			},
			account.fetchPath,
			options.delay ?? NO_DELAY,
			account.budget(options.details),
		);
		for (const m of messages) {
			if (m.type === "DETAIL_GAP") {
				const key = String(m.record_key);
				unread.set(`${m.stream}:${key}`, { stream: m.stream, record_key: key });
			}
			if (m.type === "DETAIL_GAP_RECOVERED") unread.delete(m.gap_id);
		}
		const dropped = messages.some(
			(m) =>
				(m.type === "SKIP_RESULT" &&
					!m.continuation &&
					m.stream === stateStream) ||
				(m.type === "DETAIL_COVERAGE" &&
					m.required_keys.some(
						(key) =>
							!m.hydrated_keys.includes(key) &&
							!unread.has(`${m.stream}:${String(key)}`),
					)),
		);
		const next = messages.find((m) => m.type === "STATE");
		if (next?.type === "STATE" && !dropped) {
			state = { [stateStream]: next.cursor };
		}
		const ids = emitted.map(({ stream, data }) =>
			streams.length > 1 ? `${stream}:${String(data.id)}` : String(data.id),
		);
		copied.push(...ids);
		return { ids, messages };
	};
	return {
		copied,
		position: () => state[stateStream],
		sync,
		unread: () => [...unread.keys()].sort(),
	};
}

for (const [stream, operation] of [
	["trips", "GetTrip"],
	["receipts", "GetReceipt"],
] as const) {
	test(`${stream}: one that Uber does not return costs only itself, and a later sync copies it`, async () => {
		const account = uberAccount([["a", "broken"], ["b"], ["c"]]);
		account.refuse.set(`${operation}:broken`, { status: 500, body: "boom" });
		const host = dataConnect([stream], account);
		for (let run = 0; run < 4; run += 1) await host.sync({ details: 3 });
		assert.deepEqual(
			["a", "b", "c"].filter((id) => !host.copied.includes(id)),
			[],
			"the older ones are reached",
		);
		assert.deepEqual(host.unread(), [`${stream}:broken`]);

		account.refuse.clear();
		const { ids } = await host.sync({ details: 3 });
		assert.equal(ids[0], "broken");
		assert.deepEqual(host.unread(), []);
	});

	test(`${stream}: too many requests keeps what is copied, and the next sync goes on there`, async () => {
		const account = uberAccount([["a"], ["b"], ["c"]]);
		account.refuse.set(`${operation}:b`, { status: 429, body: "" });
		const host = dataConnect([stream], account);
		const { ids } = await host.sync();
		assert.deepEqual(ids, ["a"]);
		assert.deepEqual(host.position(), {
			next_page_token: "page-2",
			streams: stream,
			fresh_ids: ["a"],
		});
		account.refuse.clear();
		assert.deepEqual((await host.sync()).ids, ["b", "c"]);
		assert.deepEqual(host.position(), {});
	});
}

for (const [name, status] of [
	["a server error", 503],
	["too many requests", 429],
	["an ended session", 401],
	["a refusal", 403],
] as const) {
	test(`${name} on a later page of the list keeps the place of that page`, async () => {
		const account = uberAccount([["a"], ["b"], ["c"]]);
		account.refuse.set("page-3", { status, body: "" });
		const host = dataConnect(["trips", "receipts"], account);
		await host.sync();
		assert.deepEqual(host.position(), {
			next_page_token: "page-3",
			streams: "both",
			fresh_ids: ["a"],
			...(status === 503 ? { page_failed: true } : {}),
		});
		account.refuse.clear();
		assert.deepEqual((await host.sync()).ids, ["trips:c", "receipts:c"]);
		assert.deepEqual(host.position(), {});
	});
}

test("when only the receipts are refused, the trips go on and the refused receipts are read next time", async () => {
	const account = uberAccount([["a"], ["b"], ["c"]]);
	account.refuse.set("GetReceipt:b", { status: 429, body: "" });
	const host = dataConnect(["trips", "receipts"], account);
	assert.deepEqual((await host.sync()).ids, [
		"trips:a",
		"receipts:a",
		"trips:b",
		"trips:c",
	]);
	account.refuse.clear();
	const { ids } = await host.sync();
	assert.deepEqual(
		ids.filter((id) => id.startsWith("receipts")),
		["receipts:b", "receipts:c"],
	);
});

test("a saved place that fails in two syncs running is given up, and the walk starts again", async () => {
	const account = uberAccount([["a"], ["b"], ["c"]]);
	account.refuse.set("page-2", { status: 500, body: "" });
	const host = dataConnect(["trips"], account);
	await host.sync();
	assert.deepEqual(host.copied, ["a"]);
	account.tokens.suffix = "-new";
	assert.deepEqual((await host.sync()).ids, ["b", "c"]);
	assert.deepEqual(account.calls, [
		"page-1",
		"page-2",
		"page-2-new",
		"GetTrip:b",
		"page-3-new",
		"GetTrip:c",
	]);
	assert.deepEqual(host.position(), {});
});

test("a refusal while unread trips are tried again keeps the position", async () => {
	const account = uberAccount([["broken"], ["b"], ["c"]]);
	account.refuse.set("GetTrip:broken", { status: 404, body: "" });
	const host = dataConnect(["trips"], account);
	await host.sync({ details: 2 });
	const position = host.position();
	assert.deepEqual(position, {
		next_page_token: "page-3",
		streams: "trips",
		fresh_ids: [],
	});
	account.refuse.set("GetTrip:broken", { status: 429, body: "" });
	await host.sync({ details: 100_000 });
	assert.deepEqual(account.calls, Array(3).fill("GetTrip:broken"));
	assert.deepEqual(host.position(), position);
	assert.deepEqual(host.unread(), ["trips:broken"]);
});

test("a sync that only recovers reads the unread trips and not the list", async () => {
	const account = uberAccount([["broken", "a"]]);
	account.refuse.set("GetTrip:broken", { status: 404, body: "" });
	const host = dataConnect(["trips"], account);
	await host.sync();
	account.refuse.clear();
	const { ids } = await host.sync({ ctx: { recoveryOnly: true } });
	assert.deepEqual(account.calls, ["GetTrip:broken"]);
	assert.deepEqual(ids, ["broken"]);
	assert.deepEqual(host.unread(), []);
});

test("too many requests: Uber's Retry-After is kept, and a wait that is too long ends the sync", async () => {
	for (const [retryAfter, waits] of [
		[null, [5000, 30_000]],
		["45", [45_000, 45_000]],
		["600", []],
	] as const) {
		const account = uberAccount([["a"], ["b"]]);
		account.refuse.set("page-2", { status: 429, body: "", retryAfter });
		const host = dataConnect(["trips"], account);
		const waited: number[] = [];
		await host.sync({
			details: 100_000,
			delay: async (ms) => {
				if (ms >= 5000) waited.push(ms);
			},
		});
		assert.deepEqual(waited, waits);
		assert.deepEqual(host.copied, ["a"]);
	}
});

test("a sync for chosen dates reports a trip without a date instead of counting it as copied", async () => {
	const account = uberAccount([["undated"]]);
	const host = dataConnect(["trips"], account);
	const time_range = { since: "2026-01-01T00:00:00Z" };
	const { messages } = await host.sync({
		ctx: { requested: new Map([["trips", { name: "trips", time_range }]]) },
	});
	const coverage = messages.find((m) => m.type === "DETAIL_COVERAGE");
	assert.equal(coverage?.considered, 1);
	assert.equal(coverage?.covered, 0);
	assert.deepEqual(host.unread(), ["trips:undated"]);
	// Without dates the same trip is copied.
	assert.deepEqual((await host.sync()).ids.at(-1), "undated");
});
