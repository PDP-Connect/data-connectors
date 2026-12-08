// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	assertUserFacingProgress,
	setConnectorDiagnosticSink,
} from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import type {
	EmittedMessage,
	RecordData,
	StreamScope,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { RunBudget } from "../../packages/polyfill-connectors/src/run-budget.ts";
import type { EnsureSessionArgs } from "../../packages/polyfill-connectors/src/session-establish.ts";
import {
	collectStravaBrowser,
	ensureStravaSession,
	LOGIN_URL,
	probeStravaSession,
	type StravaCollectContext,
	TRAINING_URL,
} from "./index.ts";
import { parseTrainingActivitiesPage } from "./parsers.ts";
import { validateRecord } from "./schemas.ts";

/** Run `fn` with diagnostics captured; returns the lines written. */
async function captureDiagnostics(fn: () => Promise<void>): Promise<string[]> {
	const lines: string[] = [];
	setConnectorDiagnosticSink((line) => lines.push(line));
	try {
		await fn();
	} finally {
		setConnectorDiagnosticSink(undefined);
	}
	return lines;
}

/** Parse the first `[strava_browser-diagnostic] coverage {...}` line. */
function coverageOf(lines: string[]): Record<string, string | number> {
	const prefix = "[strava_browser-diagnostic] coverage ";
	const line = lines.find((candidate) => candidate.startsWith(prefix));
	assert.ok(line, "a coverage diagnostic line was written");
	return JSON.parse(line.slice(prefix.length));
}

const ORIGIN = "https://www.strava.com";
const fixture = (name: string) =>
	readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const PAGES: Record<string, string> = {
	"1": fixture("training-activities-page-1.json"),
	"2": fixture("training-activities-page-2.json"),
};
const ACTIVITY_DETAIL = fixture("activity-detail-synthetic.html");
const ACTIVITY_HEARTRATE = fixture("activity-heartrate-stream-synthetic.json");
const GEAR_BIKES = fixture("gear-bikes-synthetic.json");
const manifest = (dir: string) =>
	JSON.parse(
		readFileSync(new URL(`../${dir}/manifest.json`, import.meta.url), "utf8"),
	);

type Fetcher = (url: URL, init?: RequestInit) => Response | Promise<Response>;

const json = (body: string, status = 200) =>
	new Response(body, {
		status,
		headers: { "content-type": "application/json; charset=utf-8" },
	});

/** strava.com's list, served from the fixtures by page number. */
const listFetcher =
	(pages = PAGES, log: string[] = []): Fetcher =>
	(url, init) => {
		log.push(url.search);
		const headers = new Headers(init?.headers);
		assert.equal(headers.get("X-Requested-With"), "XMLHttpRequest");
		assert.equal(init?.credentials, "include");
		assert.equal(url.pathname, "/athlete/training_activities");
		const body = pages[url.searchParams.get("page") ?? ""];
		return json(body ?? '{"models":[],"page":9,"perPage":3,"total":5}');
	};

/** Synthetic fixture account large enough to cross the existing detail budget. */
function syntheticActivityPages(count: number): Record<string, string> {
	const perPage = 20;
	const pages: Record<string, string> = {};
	const newest = Date.parse("2026-09-29T12:00:00Z");
	for (let offset = 0; offset < count; offset += perPage) {
		const models = Array.from(
			{ length: Math.min(perPage, count - offset) },
			(_, index) => {
				const position = offset + index;
				return {
					id: 91000000000 + count - position,
					sport_type: "Run",
					start_time: new Date(newest - position * 60_000).toISOString(),
					distance_raw: 5000,
					moving_time_raw: 1800,
					elapsed_time_raw: 1900,
					elevation_gain_raw: 12,
				};
			},
		);
		const page = offset / perPage + 1;
		pages[String(page)] = JSON.stringify({
			models,
			page,
			perPage,
			total: count,
		});
	}
	return pages;
}

/**
 * Runs page.evaluate callbacks in this process against a fake strava.com:
 * `location` and `fetch` are swapped in for the duration of the test.
 */
async function withStrava<T>(
	fetcher: Fetcher,
	run: () => Promise<T>,
	origin = ORIGIN,
	gearBikes = GEAR_BIKES,
	detailStatus: (activityId: string) => number = () => 200,
	streamStatus: (activityId: string) => number = () => 200,
): Promise<T> {
	const savedFetch = globalThis.fetch;
	const savedLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
	const savedDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
	const savedPerformance = Object.getOwnPropertyDescriptor(
		globalThis,
		"performance",
	);
	Object.defineProperty(globalThis, "location", {
		configurable: true,
		value: { origin },
	});
	Object.defineProperty(globalThis, "document", {
		configurable: true,
		value: {
			querySelectorAll: () => [{ getAttribute: () => "/athletes/900001" }],
		},
	});
	Object.defineProperty(globalThis, "performance", {
		configurable: true,
		value: {
			getEntriesByType: () => [
				{ name: `${ORIGIN}/athletes/900001/gear/bikes` },
				{ name: `${ORIGIN}/athletes/900001/gear/shoes` },
			],
		},
	});
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(String(input), origin);
		if (/^\/activities\/\d+$/.test(url.pathname)) {
			const status = detailStatus(url.pathname.split("/").at(-1) ?? "");
			if (status !== 200) return new Response("", { status });
			return new Response(ACTIVITY_DETAIL, {
				headers: { "content-type": "text/html; charset=utf-8" },
			});
		}
		if (/^\/activities\/\d+\/streams$/.test(url.pathname)) {
			const status = streamStatus(url.pathname.split("/").at(-2) ?? "");
			if (status !== 200) return json("", status);
			return json(ACTIVITY_HEARTRATE);
		}
		if (/^\/athletes\/\d+\/gear\/bikes$/.test(url.pathname)) {
			return json(gearBikes);
		}
		if (/^\/athletes\/\d+\/gear\/shoes$/.test(url.pathname)) {
			return json("[]");
		}
		return fetcher(url, init);
	}) as typeof fetch;
	try {
		return await run();
	} finally {
		globalThis.fetch = savedFetch;
		if (savedLocation) {
			Object.defineProperty(globalThis, "location", savedLocation);
		} else {
			Reflect.deleteProperty(globalThis, "location");
		}
		if (savedDocument) {
			Object.defineProperty(globalThis, "document", savedDocument);
		} else {
			Reflect.deleteProperty(globalThis, "document");
		}
		if (savedPerformance) {
			Object.defineProperty(globalThis, "performance", savedPerformance);
		} else {
			Reflect.deleteProperty(globalThis, "performance");
		}
	}
}

function fakePage(opts: { signedIn?: () => boolean; visits?: string[] } = {}) {
	const visits = opts.visits ?? [];
	return {
		goto: async (url: string) => {
			visits.push(url);
			return null;
		},
		evaluate: async (fn: (arg: unknown) => unknown, arg: unknown) => fn(arg),
		context: () => ({
			request: {
				get: async (
					url: string,
					init?: { headers?: Record<string, string> },
				) => {
					// strava.com answers the list URL with HTML unless asked as XHR.
					assert.equal(init?.headers?.["X-Requested-With"], "XMLHttpRequest");
					const u = new URL(url);
					assert.equal(
						u.origin + u.pathname,
						`${ORIGIN}/athlete/training_activities`,
					);
					const signedIn = opts.signedIn?.() === true;
					return {
						status: () => (signedIn ? 200 : 401),
						text: async () =>
							signedIn ? (PAGES["1"] as string) : '{"message":"Unauthorized"}',
						dispose: async () => {},
					};
				},
			},
		}),
	} as unknown as StravaCollectContext["page"];
}

function harness(
	names: string[],
	state: Record<string, unknown> = {},
	timeRange?: { since?: string; until?: string },
	collectionMode?: "full_refresh" | "incremental",
) {
	const messages: EmittedMessage[] = [];
	const records: Array<{ stream: string; data: RecordData }> = [];
	const ctx: StravaCollectContext = {
		collectionMode,
		page: fakePage(),
		state,
		requested: new Map(
			names.map((name) => [
				name,
				{
					name,
					...(timeRange ? { time_range: timeRange } : {}),
				} as StreamScope,
			]),
		),
		emit: async (message: EmittedMessage) => {
			messages.push(message);
		},
		emitRecord: async (stream: string, data: RecordData) => {
			const parsed = validateRecord(stream, data);
			assert.equal(parsed.ok, true, JSON.stringify(parsed));
			records.push({ stream, data });
		},
	};
	const of = (stream: string) =>
		records.filter((r) => r.stream === stream).map((r) => r.data);
	const cursor = () =>
		(messages.find((m) => m.type === "STATE") as { cursor: unknown }).cursor;
	const skips = () => messages.filter((m) => m.type === "SKIP_RESULT");
	return { ctx, messages, of, cursor, skips };
}

const FAST = {
	pageDelayMs: 0,
	activityDelayMs: 0,
	rateLimitDelayMs: 0,
	transientRetryDelayMs: 0,
};
const BOTH = ["activities"];

test("training page parser accepts an explicitly empty inventory", () => {
	assert.deepEqual(
		parseTrainingActivitiesPage('{"models":[],"total":0,"perPage":25}'),
		{ ok: true, models: [], perPage: 25, total: 0 },
	);
});

test("training page parser rejects unusable pagination metadata even with an empty list", () => {
	for (const [total, perPage] of [
		[0, 0],
		[0.5, 25],
	]) {
		assert.deepEqual(
			parseTrainingActivitiesPage(
				JSON.stringify({ models: [], total, perPage }),
			),
			{
				ok: false,
				message: "The activity list had no usable total or perPage.",
			},
		);
	}
});

test("a short nonfinal page does not complete the Strava inventory", async () => {
	const models = JSON.parse(syntheticActivityPages(3)["1"] as string).models;
	const page = (n: number, rows: unknown[]) =>
		JSON.stringify({ models: rows, page: n, perPage: 20, total: 3 });
	const h = harness(BOTH);
	const log: string[] = [];
	await withStrava(
		listFetcher(
			{ "1": page(1, models.slice(0, 1)), "2": page(2, models) },
			log,
		),
		() => collectStravaBrowser(h.ctx, FAST),
	);
	assert.equal(log.length, 2);
	assert.equal(h.of("activities").length, 3);
	assert.equal((h.cursor() as { list_complete: boolean }).list_complete, true);
});

test("one duplicate-only page does not hide later Strava activities", async () => {
	const models = JSON.parse(syntheticActivityPages(5)["1"] as string).models;
	const h = harness(BOTH);
	const log: string[] = [];
	const page = (n: number, rows: unknown[]) =>
		JSON.stringify({ models: rows, page: n, perPage: 3, total: 5 });
	await withStrava(
		listFetcher(
			{
				"1": page(1, models.slice(0, 2)),
				"2": page(2, models.slice(0, 2).reverse()),
				"3": page(3, models.slice(2)),
			},
			log,
		),
		() => collectStravaBrowser(h.ctx, FAST),
	);
	assert.equal(log.length, 3);
	assert.equal(h.of("activities").length, 5);
	assert.equal(h.skips().length, 0);
	assert.equal((h.cursor() as { list_complete: boolean }).list_complete, true);
});

test("a reordered page without new Strava IDs retries without checkpointing", async () => {
	const models = JSON.parse(syntheticActivityPages(2)["1"] as string).models;
	const h = harness(BOTH);
	const log: string[] = [];
	const page = (n: number, rows: unknown[]) =>
		JSON.stringify({ models: rows, page: n, perPage: 2, total: 5 });
	await withStrava(
		listFetcher(
			{
				"1": page(1, models),
				"2": page(2, [...models].reverse()),
				"3": page(3, models),
			},
			log,
		),
		() => collectStravaBrowser(h.ctx, FAST),
	);
	assert.equal(log.length, 3);
	assert.equal(h.of("activities").length, 2);
	assert.equal(h.skips()[0]?.reason, "collection_interrupted");
	const hint = h.skips()[0]?.recovery_hint;
	assert.equal(typeof hint === "object" && hint.retryable, true);
	assert.ok(!h.messages.some((message) => message.type === "STATE"));
});

test("all unreadable activity rows can reach the provider total without a second page", async () => {
	const h = harness(BOTH);
	const listPages: string[] = [];
	await withStrava(
		(url) => {
			const page = url.searchParams.get("page") ?? "";
			listPages.push(page);
			// Bound the negative control, rather than letting the old loop hang.
			if (page !== "1") return json("{}", 503);
			return json(
				JSON.stringify({
					models: [{ id: 1 }, { id: 2, start_time: "yesterday" }],
					page: 1,
					perPage: 20,
					total: 2,
				}),
			);
		},
		() =>
			collectStravaBrowser(h.ctx, { ...FAST, failRunOnIncompleteList: true }),
	);
	assert.deepEqual(listPages, ["1"]);
	assert.deepEqual(h.of("activities"), []);
	assert.equal(h.skips()[0]?.reason, "records_unreadable");
	assert.ok(!h.messages.some((message) => message.type === "STATE"));
});

test("an all-unidentifiable activity page cannot loop or replace the saved list", async () => {
	const h = harness(BOTH);
	const listPages: string[] = [];
	await assert.rejects(
		() =>
			withStrava(
				(url) => {
					const page = url.searchParams.get("page") ?? "";
					listPages.push(page);
					if (page !== "1") return json("{}", 503);
					return json(
						JSON.stringify({
							models: [{}, {}],
							page: 1,
							perPage: 20,
							total: 3,
						}),
					);
				},
				() =>
					collectStravaBrowser(h.ctx, {
						...FAST,
						failRunOnIncompleteList: true,
					}),
			),
		/without new usable activity identifiers/,
	);
	assert.deepEqual(listPages, ["1"]);
	assert.deepEqual(h.of("activities"), []);
	assert.ok(!h.messages.some((message) => message.type === "STATE"));
});

test("a PageShim list failure after one good page still emits no prefix or state", async () => {
	const h = harness(BOTH);
	let listReads = 0;
	await assert.rejects(
		() =>
			withStrava(
				() =>
					++listReads === 1 ? json(PAGES["1"] as string) : json("{}", 503),
				() =>
					collectStravaBrowser(h.ctx, {
						...FAST,
						failRunOnIncompleteList: true,
					}),
			),
		/HTTP 503/,
	);
	assert.equal(listReads, 2);
	assert.deepEqual(h.of("activities"), []);
	assert.ok(!h.messages.some((message) => message.type === "STATE"));
});

test("an empty page below the distinct advertised count leaves a retryable gap without a checkpoint", async () => {
	const models = JSON.parse(syntheticActivityPages(4)["1"] as string).models;
	const page = (n: number, rows: unknown[]) =>
		JSON.stringify({ models: rows, page: n, perPage: 2, total: 4 });
	const h = harness(BOTH);
	await withStrava(
		listFetcher({
			"1": page(1, models.slice(0, 2)),
			"2": page(2, [models[2]]),
			"3": page(3, []),
		}),
		() => collectStravaBrowser(h.ctx, FAST),
	);
	assert.equal(h.of("activities").length, 3);
	assert.ok(!h.messages.some((message) => message.type === "STATE"));
	assert.ok(
		h
			.skips()
			.some(
				(skip) =>
					skip.reason === "collection_interrupted" &&
					typeof skip.recovery_hint === "object" &&
					skip.recovery_hint.retryable === true,
			),
	);
});

test("a list that adds a row per page and raises its total with it ends at the run budget as retryable and unproven", async () => {
	let tick = 0;
	let reads = 0;
	const h = harness(BOTH);
	await withStrava(
		(url) => {
			reads += 1;
			tick += 1;
			const n = Number(url.searchParams.get("page"));
			return json(
				JSON.stringify({
					models: [
						{
							id: 92000000000 + n,
							sport_type: "Run",
							start_time: new Date(
								Date.parse("2026-09-29T12:00:00Z") - n * 60_000,
							).toISOString(),
							distance_raw: 5000,
							moving_time_raw: 1800,
							elapsed_time_raw: 1900,
							elevation_gain_raw: 12,
						},
					],
					page: n,
					perPage: 1,
					total: n + 1,
				}),
			);
		},
		() =>
			collectStravaBrowser(h.ctx, {
				...FAST,
				budget: new RunBudget({ maxWallClockMs: 40, now: () => tick }),
			}),
	);
	assert.equal(reads, 40);
	assert.equal(h.of("activities").length, 40);
	assert.ok(
		h
			.skips()
			.some(
				(skip) =>
					skip.reason === "collection_interrupted" &&
					typeof skip.recovery_hint === "object" &&
					skip.recovery_hint.retryable === true,
			),
	);
	// The checkpoint names the page to go on from and claims no inventory.
	const state = h.cursor() as {
		list_complete: boolean;
		list_resume?: { page: number };
	};
	assert.equal(state.list_complete, false);
	assert.equal(state.list_resume?.page, 40);
});

for (const phase of ["detail evaluate", "gear navigation"] as const) {
	test(`a rejected Strava ${phase} emits a retryable skip and keeps detail work`, async () => {
		const initial = harness(BOTH);
		await withStrava(listFetcher(), () =>
			collectStravaBrowser(initial.ctx, FAST),
		);
		const h = harness(BOTH, { activities: initial.cursor() });
		const page = fakePage();
		const evaluate = page.evaluate.bind(page);
		const goto = page.goto.bind(page);
		h.ctx.page = {
			...page,
			evaluate: (fn: unknown, arg: unknown) => {
				if (
					phase === "detail evaluate" &&
					typeof (arg as { pathname?: unknown } | undefined)?.pathname ===
						"string"
				) {
					return Promise.reject(new Error("fixture bridge timed out"));
				}
				return (evaluate as (fn: unknown, arg: unknown) => Promise<unknown>)(
					fn,
					arg,
				);
			},
			goto: (url: string, opts: unknown) => {
				if (phase === "gear navigation" && url.endsWith("/settings/gear")) {
					return Promise.reject(new Error("fixture bridge timed out"));
				}
				return (goto as (url: string, opts: unknown) => Promise<unknown>)(
					url,
					opts,
				);
			},
		} as unknown as StravaCollectContext["page"];
		await withStrava(listFetcher(), () => collectStravaBrowser(h.ctx, FAST));
		const cursor = h.cursor() as {
			pending_detail_ids: string[];
			list_complete: boolean;
		};
		assert.equal(cursor.list_complete, true);
		assert.ok(cursor.pending_detail_ids.includes("90000000005"));
		assert.ok(
			h
				.skips()
				.some(
					(skip) =>
						skip.reason === "collection_interrupted" &&
						typeof skip.recovery_hint === "object" &&
						skip.recovery_hint.retryable === true,
				),
		);
	});
}

test("shares the strava source and its stream names", () => {
	// The contract identity is asserted against the published declaration in
	// packages/connector-installer-core/source-declaration.test.mjs.
	const file = manifest("strava");
	const browser = manifest("strava_browser");
	assert.equal(browser.source.id, file.source.id);
	assert.equal(browser.connector_key, "strava-browser");
	assert.ok(browser.connector_id.endsWith(`/${browser.connector_key}`));
	assert.equal(browser.setup, undefined);
	assert.deepEqual(
		browser.streams.map((s: { name: string }) => s.name),
		file.streams.map((s: { name: string }) => s.name),
	);
});

test("incremental discovery emits new summaries and stops at a known boundary", async () => {
	const log: string[] = [];
	const h = harness(BOTH, {
		activities: {
			known_ids: ["90000000003", "90000000002", "90000000001"],
			pending_detail_ids: [],
			list_complete: true,
			requested_since: null,
		},
	});
	await withStrava(listFetcher(PAGES, log), () =>
		collectStravaBrowser(h.ctx, FAST),
	);
	assert.equal(log.length, 1);
	assert.deepEqual(
		[...new Set(h.of("activities").map((a) => a.id))],
		["90000000005", "90000000004"],
	);
	assert.deepEqual(h.cursor(), {
		known_ids: [
			"90000000003",
			"90000000002",
			"90000000001",
			"90000000005",
			"90000000004",
		],
		pending_detail_ids: [],
		list_complete: true,
		requested_since: null,
	});
});

test("a full refresh ignores the cursor", async () => {
	const h = harness(
		["activities"],
		{
			activities: {
				known_ids: ["90000000001"],
				pending_detail_ids: [],
				list_complete: false,
			},
		},
		undefined,
		"full_refresh",
	);
	await withStrava(listFetcher(), () => collectStravaBrowser(h.ctx, FAST));
	assert.equal(h.of("activities").length, 5);
});

test("activity records include heart-rate summary and calories from detail resources", async () => {
	const initial = harness(BOTH);
	await withStrava(listFetcher(), () =>
		collectStravaBrowser(initial.ctx, FAST),
	);
	const h = harness(BOTH, { activities: initial.cursor() });
	await withStrava(listFetcher(), () => collectStravaBrowser(h.ctx, FAST));
	const newest = h
		.of("activities")
		.find((record) => record.id === "90000000005");
	assert.deepEqual(
		{
			average_heartrate: newest?.average_heartrate,
			max_heartrate: newest?.max_heartrate,
			calories_kcal: newest?.calories_kcal,
			gear: newest?.gear,
		},
		{
			average_heartrate: 81.2,
			max_heartrate: 90,
			calories_kcal: 42,
			gear: "Synthetic Test Bike",
		},
	);
});

test("unmatched gear ids keep activities and report reason and count through diagnostics", async () => {
	const initial = harness(BOTH);
	await withStrava(listFetcher(), () =>
		collectStravaBrowser(initial.ctx, FAST),
	);
	const h = harness(BOTH, { activities: initial.cursor() });
	const lines = await captureDiagnostics(() =>
		withStrava(
			listFetcher(),
			() => collectStravaBrowser(h.ctx, FAST),
			ORIGIN,
			"[]",
		),
	);
	assert.equal(h.of("activities").length, 5);
	assert.equal(
		h.of("activities").every((record) => record.gear === null),
		true,
	);
	assert.equal(h.skips().length, 0);
	const coverage = coverageOf(lines);
	assert.equal(coverage.gear_name_unresolved, 1);
	assert.equal(coverage.gear_name_reasons, "gear_id_unmatched:1");
	assertUserFacingProgress(h.messages);
});

test("detail work resumes from the pending queue without repeating summaries", async () => {
	const initial = harness(BOTH);
	await withStrava(listFetcher(), () =>
		collectStravaBrowser(initial.ctx, FAST),
	);
	const first = harness(BOTH, { activities: initial.cursor() });
	await withStrava(listFetcher(), () =>
		collectStravaBrowser(first.ctx, { ...FAST, maxDetails: 2 }),
	);
	assert.deepEqual(
		first.of("activities").map((record) => record.id),
		["90000000005", "90000000004"],
	);
	assert.equal(first.skips().length, 0);
	assert.deepEqual(
		(first.cursor() as { pending_detail_ids: string[] }).pending_detail_ids,
		["90000000003", "90000000002", "90000000001"],
	);

	const second = harness(BOTH, {
		activities: first.cursor() as Record<string, unknown>,
	});
	await withStrava(listFetcher(), () =>
		collectStravaBrowser(second.ctx, { ...FAST, maxDetails: 10 }),
	);
	assert.deepEqual(
		second.of("activities").map((record) => record.id),
		["90000000003", "90000000002", "90000000001"],
	);
});

test("a failed activity detail stays queued while later details continue", async () => {
	const initial = harness(BOTH);
	await withStrava(listFetcher(), () =>
		collectStravaBrowser(initial.ctx, FAST),
	);
	const firstPending = (initial.cursor() as { pending_detail_ids: string[] })
		.pending_detail_ids[0];
	const h = harness(BOTH, { activities: initial.cursor() });
	await withStrava(
		listFetcher(),
		() => collectStravaBrowser(h.ctx, FAST),
		ORIGIN,
		GEAR_BIKES,
		(id) => (id === firstPending ? 404 : 200),
	);
	assert.equal(h.of("activities").length, 4);
	assert.deepEqual(
		(h.cursor() as { pending_detail_ids: string[] }).pending_detail_ids,
		[firstPending],
	);
});

test("an activity without a heart-rate stream (404) is saved with null heart rate, not re-queued", async () => {
	const initial = harness(BOTH);
	await withStrava(listFetcher(), () =>
		collectStravaBrowser(initial.ctx, FAST),
	);
	const manual = (initial.cursor() as { pending_detail_ids: string[] })
		.pending_detail_ids[0];
	const h = harness(BOTH, { activities: initial.cursor() });
	await withStrava(
		listFetcher(),
		() => collectStravaBrowser(h.ctx, FAST),
		ORIGIN,
		GEAR_BIKES,
		() => 200,
		(id) => (id === manual ? 404 : 200),
	);
	assert.equal(h.of("activities").length, 5);
	const record = h.of("activities").find((r) => r.id === manual);
	assert.equal(record?.average_heartrate, null);
	assert.equal(record?.max_heartrate, null);
	assert.notEqual(record?.calories_kcal, undefined);
	assert.deepEqual(
		(h.cursor() as { pending_detail_ids: string[] }).pending_detail_ids,
		[],
	);
	assert.equal(h.skips().length, 0);
});

test("a heart-rate stream error other than 404 keeps the activity queued", async () => {
	const initial = harness(BOTH);
	await withStrava(listFetcher(), () =>
		collectStravaBrowser(initial.ctx, FAST),
	);
	const failing = (initial.cursor() as { pending_detail_ids: string[] })
		.pending_detail_ids[0];
	const h = harness(BOTH, { activities: initial.cursor() });
	await withStrava(
		listFetcher(),
		() => collectStravaBrowser(h.ctx, FAST),
		ORIGIN,
		GEAR_BIKES,
		() => 200,
		(id) => (id === failing ? 400 : 200),
	);
	assert.equal(h.of("activities").length, 4);
	assert.deepEqual(
		(h.cursor() as { pending_detail_ids: string[] }).pending_detail_ids,
		[failing],
	);
});

test("an interrupted detail run checkpoints pending work for the next run", async () => {
	const initial = harness(BOTH);
	await withStrava(listFetcher(), () =>
		collectStravaBrowser(initial.ctx, FAST),
	);
	const queued = (initial.cursor() as { pending_detail_ids: string[] })
		.pending_detail_ids;
	const interrupted = harness(BOTH, { activities: initial.cursor() });
	await withStrava(
		listFetcher(),
		() => collectStravaBrowser(interrupted.ctx, FAST),
		ORIGIN,
		GEAR_BIKES,
		() => 500,
	);
	assert.equal(interrupted.of("activities").length, 0);
	assert.deepEqual(interrupted.skips()[0]?.reason, "collection_interrupted");
	assert.deepEqual(
		(interrupted.cursor() as { pending_detail_ids: string[] })
			.pending_detail_ids,
		queued,
	);

	const resumed = harness(BOTH, { activities: interrupted.cursor() });
	await withStrava(listFetcher(), () =>
		collectStravaBrowser(resumed.ctx, FAST),
	);
	assert.equal(resumed.of("activities").length, 5);
	assert.deepEqual(
		(resumed.cursor() as { pending_detail_ids: string[] }).pending_detail_ids,
		[],
	);
});

test("details completed before an interruption are stored while the remainder resumes", async () => {
	const initial = harness(BOTH);
	await withStrava(listFetcher(), () =>
		collectStravaBrowser(initial.ctx, FAST),
	);
	const interrupted = harness(BOTH, { activities: initial.cursor() });
	let requests = 0;
	await withStrava(
		listFetcher(),
		() => collectStravaBrowser(interrupted.ctx, FAST),
		ORIGIN,
		GEAR_BIKES,
		() => (++requests === 3 ? 500 : 200),
	);
	assert.equal(interrupted.of("activities").length, 2);
	const remaining = (interrupted.cursor() as { pending_detail_ids: string[] })
		.pending_detail_ids;
	assert.equal(remaining.length, 3);

	const resumed = harness(BOTH, { activities: interrupted.cursor() });
	await withStrava(listFetcher(), () =>
		collectStravaBrowser(resumed.ctx, FAST),
	);
	assert.equal(resumed.of("activities").length, 3);
	assert.deepEqual(
		(resumed.cursor() as { pending_detail_ids: string[] }).pending_detail_ids,
		[],
	);
});

test("a new activity arriving during backfill emits its summary and joins the queue", async () => {
	const initial = harness(BOTH);
	await withStrava(listFetcher(), () =>
		collectStravaBrowser(initial.ctx, FAST),
	);
	const pageOne = JSON.parse(PAGES["1"] as string) as {
		models: Array<Record<string, unknown>>;
		perPage: number;
		total: number;
	};
	pageOne.models.unshift({
		...pageOne.models[0],
		id: 90000000006,
		id_str: "90000000006",
		start_time: "2026-09-21T13:30:00+0000",
	});
	pageOne.total = 6;
	const pageTwo = JSON.parse(PAGES["2"] as string) as { total: number };
	pageTwo.total = 6;
	const h = harness(BOTH, { activities: initial.cursor() });
	await withStrava(
		listFetcher({ "1": JSON.stringify(pageOne), "2": JSON.stringify(pageTwo) }),
		() => collectStravaBrowser(h.ctx, FAST),
	);
	const newActivity = h
		.of("activities")
		.filter((record) => record.id === "90000000006");
	assert.equal(newActivity.length, 2);
	assert.equal(newActivity[0]?.average_heartrate, null);
	assert.equal(newActivity[1]?.average_heartrate, 81.2);
	assert.ok(
		!(
			h.cursor() as { pending_detail_ids: string[] }
		).pending_detail_ids.includes("90000000006"),
	);
});

test("a complete run reports redacted coverage and requested time bounds", async () => {
	const h = harness(
		["activities"],
		{},
		{ since: "2026-09-01", until: "2026-10-01" },
	);
	const lines = await captureDiagnostics(() =>
		withStrava(listFetcher(), () => collectStravaBrowser(h.ctx, FAST)),
	);
	const coverage = coverageOf(lines);
	assert.equal(coverage.status, "complete");
	assert.equal(coverage.pages_read, 2);
	assert.equal(coverage.unreadable, 0);
	assert.equal(coverage.window_requested_from, "2026-09-01");
	assert.equal(coverage.window_requested_to, "2026-10-01");
	assert.match(String(coverage.window_covered_from), /^2026-09-01T19:00:00Z/);
	assert.equal(coverage.window_covered_to, "2026-09-20T13:30:00Z");
	assert.doesNotMatch(lines.join("\n"), /9000000000/);

	const summary = h.messages.find(
		(message): message is Extract<EmittedMessage, { type: "PROGRESS" }> =>
			message.type === "PROGRESS" &&
			message.message.startsWith("Finished reading Strava activities"),
	);
	assert.ok(summary, "a closing plain-English summary is shown to the owner");
	assert.match(
		summary.message,
		/^Finished reading Strava activities: \d+ saved/,
	);
	assertUserFacingProgress(h.messages);
});

test("time bounds compare local calendar days, the start_date_local consent field", async () => {
	// Activity 3 starts at 23:45 UTC on 15 September, which is 00:45 on
	// 16 September on the athlete's clock.
	const ids = (h: ReturnType<typeof harness>) =>
		h.of("activities").map((record) => record.id);
	const since = harness(["activities"], {}, { since: "2026-09-16" });
	await withStrava(listFetcher(), () => collectStravaBrowser(since.ctx, FAST));
	assert.ok(
		ids(since).includes("90000000003"),
		"an activity on the since day, local time, is kept",
	);
	assert.ok(!ids(since).includes("90000000002"), "an earlier day is dropped");
	const until = harness(["activities"], {}, { until: "2026-09-16" });
	await withStrava(listFetcher(), () => collectStravaBrowser(until.ctx, FAST));
	assert.ok(
		!ids(until).includes("90000000003"),
		"until is exclusive: the local 16 September activity is dropped",
	);
	assert.ok(ids(until).includes("90000000002"));
});

test("a bounded run reports activities with no local day instead of completing", async () => {
	const page = JSON.parse(PAGES["2"] as string) as {
		models: Array<Record<string, unknown>>;
	};
	// Without start_date_local_raw the start is UTC and the local day unknown.
	delete page.models[0]?.start_date_local_raw;
	const reported: string[] = [];
	const h = harness(["activities"], {}, { since: "2026-09-01" });
	h.ctx.reportStreamFailure = async (stream, message) => {
		reported.push(`${stream}: ${message}`);
	};
	await withStrava(listFetcher({ ...PAGES, "2": JSON.stringify(page) }), () =>
		collectStravaBrowser(h.ctx, FAST),
	);
	assert.ok(!h.of("activities").some((record) => record.id === "90000000002"));
	assert.equal(h.of("activities").length, 4);
	assert.deepEqual(reported, [
		"activities: 1 Strava activity has no local start day, so it cannot be placed in the requested time range and was not saved.",
	]);
});

test("a since moved one day earlier re-walks the full list", async () => {
	const walk = async (requestedSince: string) => {
		const log: string[] = [];
		const h = harness(
			BOTH,
			{
				activities: {
					known_ids: ["90000000005", "90000000004"],
					pending_detail_ids: [],
					list_complete: true,
					requested_since: requestedSince,
				},
			},
			{ since: "2026-09-01" },
		);
		await withStrava(listFetcher(PAGES, log), () =>
			collectStravaBrowser(h.ctx, FAST),
		);
		return log.length;
	};
	assert.equal(await walk("2026-09-02"), 2, "both list pages are read again");
	// A cursor written before start_date_local was the consent field holds an instant.
	assert.equal(await walk("2026-09-01T00:00:00Z"), 2);
	assert.equal(await walk("2026-09-01"), 1, "an unchanged since stops early");
});

test("an interrupted widening keeps the prior since and retries the full list", async () => {
	const priorSince = "2026-09-02";
	const range = { since: "2026-09-01" };
	const widened = harness(
		BOTH,
		{
			activities: {
				known_ids: ["90000000005", "90000000004"],
				pending_detail_ids: [],
				list_complete: true,
				requested_since: priorSince,
			},
		},
		range,
	);
	await withStrava(
		() => {
			throw new TypeError("Failed to fetch");
		},
		() => collectStravaBrowser(widened.ctx, FAST),
	);
	assert.ok(!widened.messages.some((message) => message.type === "STATE"));
	assert.equal(widened.skips().length, 1);

	const log: string[] = [];
	const retried = harness(BOTH, widened.ctx.state, range);
	await withStrava(listFetcher(PAGES, log), () =>
		collectStravaBrowser(retried.ctx, FAST),
	);
	assert.equal(log.length, 2);
	assert.equal(
		(retried.cursor() as { requested_since: string | null }).requested_since,
		range.since,
	);
});

for (const issue of ["unreadable", "unplaced"] as const) {
	test(`a widened list with an ${issue} activity keeps the prior boundary`, async () => {
		const page = JSON.parse(PAGES["2"] as string) as {
			models: Array<Record<string, unknown>>;
		};
		if (issue === "unreadable") {
			page.models.push({});
		} else {
			delete page.models[0]?.start_date_local_raw;
		}
		const priorSince = "2026-09-02";
		const log: string[] = [];
		const h = harness(
			["activities"],
			{
				activities: {
					known_ids: ["90000000005", "90000000004"],
					pending_detail_ids: [],
					list_complete: true,
					requested_since: priorSince,
				},
			},
			{ since: "2026-09-01" },
		);
		const lines = await captureDiagnostics(() =>
			withStrava(
				listFetcher({ ...PAGES, "2": JSON.stringify(page) }, log),
				() => collectStravaBrowser(h.ctx, FAST),
			),
		);
		assert.equal(log.length, 2);
		const coverage = coverageOf(lines);
		assert.equal(coverage.status, "partial");
		assert.equal(coverage.unreadable, issue === "unreadable" ? 1 : 0);
		assert.ok(!h.messages.some((message) => message.type === "STATE"));
	});
}

test("a first scan with an unreadable activity does not save list_complete", async () => {
	for (const unreadable of [true, false]) {
		const pages = syntheticActivityPages(21);
		if (unreadable) {
			const older = JSON.parse(pages["2"] as string) as {
				models: Array<{ id?: number }>;
			};
			delete older.models[0]?.id;
			pages["2"] = JSON.stringify(older);
		}
		const h = harness(["activities"]);
		const requests: string[] = [];
		await withStrava(listFetcher(pages, requests), () =>
			collectStravaBrowser(h.ctx, FAST),
		);
		if (unreadable) {
			assert.equal(requests.length, 3);
			assert.ok(!h.messages.some((message) => message.type === "STATE"));
		} else {
			assert.equal(requests.length, 2);
			assert.equal(
				(h.cursor() as { list_complete: boolean }).list_complete,
				true,
			);
		}
		assert.equal(h.of("activities").length, unreadable ? 20 : 21);
	}
});

test("an unreadable row marks the run summary partial", async () => {
	const page = JSON.parse(PAGES["1"] as string) as { models: unknown[] };
	page.models.push({});
	const h = harness(["activities"]);
	const lines = await captureDiagnostics(() =>
		withStrava(listFetcher({ ...PAGES, "1": JSON.stringify(page) }), () =>
			collectStravaBrowser(h.ctx, FAST),
		),
	);
	const coverage = coverageOf(lines);
	assert.equal(coverage.status, "partial");
	assert.equal(coverage.unreadable, 1);
});

test("off strava.com, collection navigates to the training page first", async () => {
	const visits: string[] = [];
	const h = harness(["activities"]);
	h.ctx.page = fakePage({ visits });
	// location stays on another origin, so the fetch refuses to run there.
	await withStrava(
		() => json(PAGES["1"] as string),
		() => collectStravaBrowser(h.ctx, FAST),
		"https://example.com",
	);
	// Once before the walk, then before each of the two retries.
	assert.deepEqual(visits, [TRAINING_URL, TRAINING_URL, TRAINING_URL]);
	assert.equal(h.of("activities").length, 0);
	assert.equal(h.skips()[0]?.reason, "collection_interrupted");
});

test("a list read that fails in transport is retried, and the walk completes", async () => {
	// Mobile WebViews report a fetch cut off by a navigation or by the app
	// going to the background as "Load failed" (WebKit) or "Failed to fetch".
	const log: string[] = [];
	const serve = listFetcher(PAGES, log);
	let failures = 0;
	const h = harness(["activities"]);
	await withStrava(
		(url, init) => {
			if (url.searchParams.get("page") === "1" && failures < 2) {
				failures += 1;
				throw new TypeError("Load failed");
			}
			return serve(url, init);
		},
		() => collectStravaBrowser(h.ctx, FAST),
	);
	assert.equal(failures, 2);
	assert.equal(h.of("activities").length, 5);
	assert.deepEqual(h.skips(), []);
	assert.equal((h.cursor() as { list_complete: boolean }).list_complete, true);
});

test("an evaluate that throws (a PageShim bridge timeout) is retried like a failed fetch", async () => {
	const h = harness(["activities"]);
	const page = h.ctx.page as unknown as {
		evaluate: (fn: (arg: unknown) => unknown, arg: unknown) => unknown;
	};
	const evaluate = page.evaluate;
	let thrown = 0;
	page.evaluate = async (fn, arg) => {
		const isListRead =
			typeof arg === "object" && arg !== null && "pageNumber" in arg;
		if (isListRead && thrown === 0) {
			thrown += 1;
			throw new Error("PageShim bridge call evaluate timed out after 30000ms");
		}
		return evaluate(fn, arg);
	};
	await withStrava(listFetcher(), () => collectStravaBrowser(h.ctx, FAST));
	assert.equal(thrown, 1);
	assert.equal(h.of("activities").length, 5);
	assert.deepEqual(h.skips(), []);
});

test("a list read that never gets an answer fails as collection_interrupted, not a raw error", async () => {
	const h = harness(["activities"]);
	let reads = 0;
	await assert.rejects(
		withStrava(
			() => {
				reads += 1;
				throw new TypeError("Failed to fetch");
			},
			() =>
				collectStravaBrowser(h.ctx, {
					...FAST,
					failRunOnIncompleteList: true,
				}),
		),
		(error: unknown) => {
			assert.match(String((error as Error).message), /Failed to fetch/);
			assert.equal(
				(error as { code?: string; reason?: string }).code ??
					(error as { reason?: string }).reason,
				"collection_interrupted",
			);
			return true;
		},
	);
	assert.equal(reads, 3, "the first read and two retries");
	assert.equal(h.of("activities").length, 0);
});

test("an answer Strava gave is not retried as a transport failure", async () => {
	const h = harness(["activities"]);
	let reads = 0;
	await withStrava(
		() => {
			reads += 1;
			return new Response("<html>busy</html>", {
				status: 503,
				headers: { "content-type": "text/html" },
			});
		},
		() => collectStravaBrowser(h.ctx, FAST),
	);
	assert.equal(reads, 1);
	assert.equal(h.skips()[0]?.reason, "collection_interrupted");
});

test("the session probe reads the signed-in athlete meta tag", async () => {
	assert.equal(
		await probeStravaSession(fakePage({ signedIn: () => true })),
		true,
	);
	assert.equal(
		await probeStravaSession(fakePage({ signedIn: () => false })),
		false,
	);
});

test("a live session needs no sign-in", async () => {
	const visits: string[] = [];
	await ensureStravaSession(
		Object.assign(Object.create(null) as EnsureSessionArgs, {
			page: fakePage({ signedIn: () => true, visits }),
			assist: async () => {
				throw new Error("unexpected assistance");
			},
		}),
	);
	assert.deepEqual(visits, []);
});

test("without a session, the owner signs in on the login page", async () => {
	let signedIn = false;
	const visits: string[] = [];
	const statuses: string[] = [];
	await ensureStravaSession(
		Object.assign(Object.create(null) as EnsureSessionArgs, {
			page: fakePage({ signedIn: () => signedIn, visits }),
			assist: async () => {
				signedIn = true;
				return "assist-1";
			},
			completeAssistance: async (_id: string, status: string) => {
				statuses.push(status);
			},
		}),
	);
	assert.deepEqual(visits, [LOGIN_URL]);
	assert.deepEqual(statuses, ["resolved"]);
});

test("the probe accepts any signed-in JSON, so a changed list fails in collection, not at sign-in", async () => {
	const page = {
		context: () => ({
			request: {
				get: async () => ({
					status: () => 200,
					text: async () => '{"activities":[]}',
					dispose: async () => {},
				}),
			},
		}),
	} as unknown as StravaCollectContext["page"];
	assert.equal(await probeStravaSession(page), true);
});

test("a first run emits the full 2,150-activity summary inventory", async () => {
	const pages = syntheticActivityPages(2150);
	const h = harness(BOTH);
	await withStrava(listFetcher(pages), () => collectStravaBrowser(h.ctx, FAST));
	assert.equal(h.of("activities").length, 2150);
	assert.equal(
		new Set(h.of("activities").map((record) => record.id)).size,
		2150,
	);
	assert.ok(
		h.of("activities").every((record) => record.average_heartrate === null),
	);
});

test("detail backfill updates the keyed inventory in batches of 100", async () => {
	let state: unknown = {};
	const stored = new Map<string, RecordData>();
	let firstCount = 0;
	for (let run = 0; run < 23; run += 1) {
		const h = harness(BOTH, { activities: state });
		await withStrava(listFetcher(syntheticActivityPages(2150)), () =>
			collectStravaBrowser(h.ctx, FAST),
		);
		const records = h.of("activities");
		if (run === 0) {
			firstCount = records.length;
			assert.equal(firstCount, 2150);
		} else {
			assert.equal(records.length, run < 22 ? 100 : 50);
		}
		for (const record of records) stored.set(String(record.id), record);
		state = h.cursor();
	}
	assert.equal(stored.size, 2150);
	assert.equal(firstCount, 2150);
	assert.ok(
		[...stored.values()].every((record) => record.average_heartrate === 81.2),
	);
});

test("two runs: the run budget ends run 1 after two pages, run 2 continues from the last page read and finishes the list", async () => {
	const pages = syntheticActivityPages(100);
	let tick = 0;
	const log1: string[] = [];
	const run1 = harness(BOTH);
	await withStrava(listFetcher(pages, log1), () => {
		tick = 0;
		return collectStravaBrowser(run1.ctx, {
			...FAST,
			budget: {
				shouldStop: () => {
					tick += 1;
					return tick > 2;
				},
			},
		});
	});
	// The budget is asked before each page request: it allows two.
	assert.equal(log1.length, 2, "run 1 read two pages");
	assert.equal(run1.of("activities").length, 40);
	assert.ok(
		run1.skips().some((skip) => skip.reason === "collection_interrupted"),
	);
	const state1 = run1.cursor() as {
		known_ids: string[];
		list_complete: boolean;
		list_resume?: { page: number; traversed_before: number };
	};
	assert.equal(state1.list_complete, false, "no inventory is claimed");
	assert.equal(state1.known_ids.length, 40);
	assert.equal(state1.list_resume?.page, 2);
	assert.equal(state1.list_resume?.traversed_before, 20);

	const log2: string[] = [];
	const run2 = harness(BOTH, { activities: state1 });
	await withStrava(listFetcher(pages, log2), () =>
		collectStravaBrowser(run2.ctx, FAST),
	);
	const pagesRead2 = log2.map((search) =>
		new URLSearchParams(search).get("page"),
	);
	assert.deepEqual(
		pagesRead2,
		["2", "3", "4", "5"],
		"run 2 starts at run 1's last page",
	);
	// Page 2 was read again, but its 20 activities are not saved twice.
	assert.equal(run2.of("activities").length, 60);
	const ids = [...run1.of("activities"), ...run2.of("activities")].map(
		(record) => record.id,
	);
	assert.equal(new Set(ids).size, 100);
	assert.deepEqual(run2.skips(), []);
	const state2 = run2.cursor() as {
		list_complete: boolean;
		known_ids: string[];
		list_resume?: unknown;
	};
	assert.equal(state2.list_complete, true);
	assert.equal(state2.known_ids.length, 100);
	assert.equal(state2.list_resume, undefined);
});

test("a saved walk is not continued when the list shrank, or for another range or mode", async () => {
	const pages = syntheticActivityPages(100);
	const saved = {
		known_ids: [],
		pending_detail_ids: [],
		list_complete: false,
		requested_since: null,
		list_resume: {
			page: 3,
			traversed_before: 40,
			unreadable_before: 0,
			unplaced_before: 0,
			total: 120,
			full_refresh: false,
			range_since: null,
			range_until: null,
		},
	};
	// The list now reports 100 where the walk saw 120: read it from the top.
	const shrunk: string[] = [];
	const h1 = harness(BOTH, { activities: saved });
	await withStrava(listFetcher(pages, shrunk), () =>
		collectStravaBrowser(h1.ctx, FAST),
	);
	assert.equal(new URLSearchParams(shrunk[0]).get("page"), "3");
	assert.equal(new URLSearchParams(shrunk[1]).get("page"), "1");
	assert.equal(h1.of("activities").length, 100);

	for (const [timeRange, mode] of [
		[{ since: "2026-09-01" }, "incremental"],
		[undefined, "full_refresh"],
	] as const) {
		const log: string[] = [];
		const h = harness(BOTH, { activities: saved }, timeRange, mode);
		await withStrava(listFetcher(pages, log), () =>
			collectStravaBrowser(h.ctx, FAST),
		);
		assert.equal(new URLSearchParams(log[0]).get("page"), "1");
	}
});
