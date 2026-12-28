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
import { watchConnectorRun } from "../../packages/polyfill-connectors/src/held-position.ts";
import type { EnsureSessionArgs } from "../../packages/polyfill-connectors/src/session-establish.ts";
import { savedPosition } from "../../packages/polyfill-connectors/src/test-harness.ts";
import { HOSTS } from "../_conformance/host-model/hosts.ts";
import { type SyncPlan, runSyncs } from "../_conformance/host-model/run-syncs.ts";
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
	const oldest = Date.parse("2026-09-22T12:00:00Z");
	for (let offset = 0; offset < count; offset += perPage) {
		const models = Array.from(
			{ length: Math.min(perPage, count - offset) },
			(_, index) => {
				const position = offset + index;
				return {
					id: 91000000000 + count - position,
					sport_type: "Run",
					start_time: new Date(
						oldest + (count - position) * 60_000,
					).toISOString(),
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
	const watch = watchConnectorRun();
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
			watch(message);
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
	/** The position the desktop app keeps after this run. */
	const cursor = () => savedPosition(messages, "activities", state.activities);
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
	assert.deepEqual(
		h.skips().map((skip) => skip.reason),
		["strava_browser_details_deferred"],
	);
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
	// Page 1 again: with no saved place, every end of the list is read twice.
	assert.deepEqual(listPages, ["1", "1"]);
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
			list_total: 3,
			list_walked_at: new Date().toISOString(),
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
	const { fingerprints, list_walked_at, ...cursor } = h.cursor() as {
		fingerprints: Record<string, string>;
		list_walked_at: string;
	};
	assert.ok(Date.now() - Date.parse(list_walked_at) < 60_000);
	assert.deepEqual(Object.keys(fingerprints).sort(), [
		"90000000003",
		"90000000004",
		"90000000005",
	]);
	assert.deepEqual(cursor, {
		known_ids: [
			"90000000003",
			"90000000002",
			"90000000001",
			"90000000005",
			"90000000004",
		],
		pending_detail_ids: [],
		pending_detail_order: "oldest_first",
		list_complete: true,
		list_total: 5,
		requested_since: null,
	});
});

/** The synthetic list with its rows changed, newest first, twenty a page. */
function editedPages(
	count: number,
	edit: (models: Array<Record<string, unknown>>) => void,
): Record<string, string> {
	const models = Object.values(syntheticActivityPages(count)).flatMap(
		(page) =>
			(JSON.parse(page) as { models: Array<Record<string, unknown>> }).models,
	);
	edit(models);
	const pages: Record<string, string> = {};
	for (let offset = 0; offset < models.length; offset += 20) {
		const page = offset / 20 + 1;
		pages[String(page)] = JSON.stringify({
			models: models.slice(offset, offset + 20),
			page,
			perPage: 20,
			total: models.length,
		});
	}
	return pages;
}

/** Runs until nothing is owed; the state after the last run. */
async function settle(
	pages: Record<string, string>,
	state?: unknown,
): Promise<unknown> {
	let cursor = state;
	for (let run = 0; run < 3; run += 1) {
		const h = harness(BOTH, cursor ? { activities: cursor } : {});
		await withStrava(listFetcher(pages), () =>
			collectStravaBrowser(h.ctx, FAST),
		);
		cursor = h.cursor();
	}
	return cursor;
}

test("an older activity added behind known ones is found, and the next run stops at the first page again", async () => {
	const state = await settle(syntheticActivityPages(60));
	const added = editedPages(60, (models) => {
		models.splice(45, 0, {
			...models[45],
			id: 95000000001,
			start_time: "2026-09-22T12:15:30Z",
		});
	});
	const log: string[] = [];
	const h = harness(BOTH, { activities: state });
	await withStrava(listFetcher(added, log), () =>
		collectStravaBrowser(h.ctx, FAST),
	);
	assert.deepEqual(
		[...new Set(h.of("activities").map((record) => record.id))],
		["95000000001"],
	);
	assert.equal(log.length, 3, "on until every one Strava counts is known");
	const next: string[] = [];
	const h2 = harness(BOTH, { activities: h.cursor() });
	await withStrava(listFetcher(added, next), () =>
		collectStravaBrowser(h2.ctx, FAST),
	);
	assert.equal(next.length, 1);
	assert.deepEqual(h2.of("activities"), []);
});

test("an activity deleted in Strava costs one walk of the whole list, not one every run", async () => {
	const state = await settle(syntheticActivityPages(60));
	const fewer = editedPages(60, (models) => {
		models.splice(45, 1);
	});
	const requests: number[] = [];
	let cursor = state;
	for (let run = 0; run < 2; run += 1) {
		const log: string[] = [];
		const h = harness(BOTH, { activities: cursor });
		await withStrava(listFetcher(fewer, log), () =>
			collectStravaBrowser(h.ctx, FAST),
		);
		requests.push(log.length);
		cursor = h.cursor();
	}
	// The first run reads page 1 once more, for the activity it no longer lists.
	assert.deepEqual(requests, [4, 1]);
});

test("an activity edited in Strava is saved again with its details", async () => {
	const state = await settle(syntheticActivityPages(60));
	const edited = editedPages(60, (models) => {
		models[3] = { ...models[3], sport_type: "Hike", distance_raw: 7000 };
	});
	const h = harness(BOTH, { activities: state });
	await withStrava(listFetcher(edited), () =>
		collectStravaBrowser(h.ctx, FAST),
	);
	const rows = h.of("activities");
	assert.equal(rows.length, 1);
	assert.equal(rows[0]?.id, "91000000057");
	assert.equal(rows[0]?.distance_m, 7000);
	assert.notEqual(rows[0]?.average_heartrate, null, "never without details");
	const again = harness(BOTH, { activities: h.cursor() });
	await withStrava(listFetcher(edited), () =>
		collectStravaBrowser(again.ctx, FAST),
	);
	assert.deepEqual(again.of("activities"), []);
});

/** The position as it would be this many days later. */
function daysLater(cursor: unknown, days: number): unknown {
	const state = cursor as { list_walked_at: string };
	const at = Date.parse(state.list_walked_at) - days * 86_400_000;
	return { ...state, list_walked_at: new Date(at).toISOString() };
}

test("an older activity that took a deleted one's place is found when the last whole read is a month old", async () => {
	const state = await settle(syntheticActivityPages(60));
	const replaced = editedPages(60, (models) => {
		models[45] = {
			...models[45],
			id: 95000000001,
			start_time: "2026-09-22T12:15:30Z",
		};
	});
	const run = async (cursor: unknown) => {
		const log: string[] = [];
		const h = harness(BOTH, { activities: cursor });
		await withStrava(listFetcher(replaced, log), () =>
			collectStravaBrowser(h.ctx, FAST),
		);
		return { h, pages: log.length };
	};
	const soon = await run(state);
	assert.deepEqual([soon.pages, soon.h.of("activities")], [1, []]);
	const later = await run(daysLater(soon.h.cursor(), 31));
	assert.deepEqual(
		[...new Set(later.h.of("activities").map((record) => record.id))],
		["95000000001"],
	);
	assert.equal(later.pages, 4);
	const next = await run(later.h.cursor());
	assert.deepEqual([next.pages, next.h.of("activities")], [1, []]);
});

test("a page Strava refuses holds back only the rest of the list, which goes on from there", async () => {
	const {
		list_total: _total,
		list_walked_at: _at,
		...old
	} = (await settle(syntheticActivityPages(140))) as Record<string, unknown>;
	// Two new ones on top; the old position has no total, so the whole list is owed.
	const pages = syntheticActivityPages(142);
	const run = async (cursor: unknown, refused: boolean) => {
		const log: number[] = [];
		const h = harness(BOTH, { activities: cursor });
		const list = listFetcher(pages);
		await withStrava(
			(url, init) => {
				const page = Number(url.searchParams.get("page"));
				if (log.at(-1) !== page) log.push(page);
				return refused && page === 6 ? json("", 429) : list(url, init);
			},
			() => collectStravaBrowser(h.ctx, FAST),
		);
		return { h, log };
	};
	const first = await run(old, true);
	const details = first.h
		.of("activities")
		.filter((record) => record.average_heartrate !== null)
		.map((record) => record.id);
	assert.deepEqual(details, ["91000000141", "91000000142"]);
	assert.deepEqual(first.log, [1, 2, 3, 4, 5, 6]);
	const skip = first.h.skips()[0] as { reason: string; message: string };
	assert.equal(skip.reason, "strava_browser_list_deferred");
	assert.match(skip.message, /goes on from page 6.*HTTP 429/);

	const second = await run(first.h.cursor(), true);
	assert.deepEqual(second.log, [1, 6], "no page is read twice");
	assert.deepEqual(second.h.of("activities"), []);

	const third = await run(second.h.cursor(), false);
	assert.deepEqual(third.log, [1, 6, 7, 8]);
	const { list_walk, list_total } = third.h.cursor() as {
		list_walk?: unknown;
		list_total: number;
	};
	assert.deepEqual([list_walk, list_total], [undefined, 142]);
	assert.deepEqual(third.h.skips(), []);
});

test("a walk of the whole list finds an edit far back, and starts again when an activity went meanwhile", async () => {
	const state = await settle(syntheticActivityPages(140));
	const walk = {
		...(daysLater(state, 31) as object),
		list_walk: {
			page: 6,
			started_at: new Date().toISOString(),
			total: 140,
		},
	};
	const run = async (count: number) => {
		const log: number[] = [];
		const h = harness(BOTH, { activities: walk });
		const pages = editedPages(140, (models) => {
			models[139] = { ...models[139], sport_type: "Hike" };
			models.splice(50, 140 - count);
		});
		await withStrava(
			(url, init) => {
				log.push(Number(url.searchParams.get("page")));
				return listFetcher(pages)(url, init);
			},
			() => collectStravaBrowser(h.ctx, FAST),
		);
		assert.deepEqual(
			h.of("activities").map((record) => record.id),
			["91000000001"],
		);
		return log;
	};
	assert.deepEqual(await run(140), [1, 6, 7]);
	assert.deepEqual(await run(139), [1, 2, 3, 4, 5, 6, 7, 1]);
});

test("a page missed in a walk of the whole list is read by the next run", async () => {
	const state = await settle(syntheticActivityPages(140));
	const run = async (cursor: unknown, pages: Record<string, string>) => {
		const log: number[] = [];
		const h = harness(BOTH, { activities: cursor });
		await withStrava(
			(url, init) => {
				log.push(Number(url.searchParams.get("page")));
				return listFetcher(pages)(url, init);
			},
			() => collectStravaBrowser(h.ctx, FAST),
		);
		return { log, h };
	};
	const good = syntheticActivityPages(140);
	const repeated = await run(daysLater(state, 31), {
		...good,
		"3": good["2"] as string,
	});
	assert.equal(repeated.h.skips().length > 0, true);
	const next = await run(repeated.h.cursor(), good);
	assert.ok(next.log.includes(3), `pages read: ${next.log.join(",")}`);
});

test("a total that is always one too high is accepted after a second read from the top", async () => {
	const settled = (await settle(syntheticActivityPages(140))) as Record<
		string,
		unknown
	>;
	// One too many on every page, as when Strava counts an activity it never lists.
	const pages = Object.fromEntries(
		Object.entries(syntheticActivityPages(140)).map(([n, body]) => [
			n,
			JSON.stringify({ ...JSON.parse(body), total: 141 }),
		]),
	);
	pages["8"] = '{"models":[],"page":8,"perPage":20,"total":141}';
	const run = async (cursor: unknown) => {
		const log: number[] = [];
		const h = harness(BOTH, { activities: cursor });
		await withStrava(
			(url, init) => {
				log.push(Number(url.searchParams.get("page")));
				return listFetcher(pages)(url, init);
			},
			() => collectStravaBrowser(h.ctx, FAST),
		);
		return { log, h, cursor: h.cursor() as Record<string, unknown> };
	};
	const first = await run(daysLater(settled, 31));
	assert.equal(first.h.skips().length, 1);
	const second = await run(first.cursor);
	assert.deepEqual(second.h.skips(), []);
	assert.equal(second.cursor.list_walk, undefined);
	const third = await run(second.cursor);
	assert.deepEqual(third.log, [1]);
	assert.deepEqual(third.h.skips(), []);
	assert.equal((third.cursor.known_ids as string[]).length, 140);
});

test("an edit whose details fail three times is not lost, and never saved without its details or gear", async () => {
	const state = await settle(syntheticActivityPages(60));
	const pages = editedPages(60, (models) => {
		models[3] = { ...models[3], distance_raw: 7000, bike_id: 987654 };
	});
	for (const [bikes, status] of [
		[GEAR_BIKES, 404],
		["{}", 200],
	] as const) {
		let cursor = state;
		for (let attempt = 0; attempt < 4; attempt += 1) {
			const failed = harness(BOTH, { activities: cursor });
			await withStrava(
				listFetcher(pages),
				() => collectStravaBrowser(failed.ctx, FAST),
				ORIGIN,
				bikes,
				() => status,
			);
			assert.deepEqual(failed.of("activities"), []);
			assert.equal(failed.skips().length, 1, "said in every run");
			cursor = failed.cursor();
		}
		const read = harness(BOTH, { activities: cursor });
		await withStrava(listFetcher(pages), () =>
			collectStravaBrowser(read.ctx, FAST),
		);
		const rows = read.of("activities");
		assert.deepEqual(
			rows.map((row) => [row.id, row.distance_m, row.gear]),
			[["91000000057", 7000, "Synthetic Test Bike"]],
		);
		assert.notEqual(rows[0]?.average_heartrate, null);
	}
});

test("an activity whose gear list could not be read waits for a run that reads it", async () => {
	const initial = harness(BOTH);
	await withStrava(listFetcher(), () =>
		collectStravaBrowser(initial.ctx, FAST),
	);
	const run = async (state: unknown, bikes: string) => {
		const h = harness(BOTH, { activities: state });
		await withStrava(
			listFetcher(),
			() => collectStravaBrowser(h.ctx, FAST),
			ORIGIN,
			bikes,
		);
		return h;
	};
	const failed = await run(initial.cursor(), "{}");
	const saved = new Set(failed.of("activities").map((record) => record.id));
	assert.equal(saved.size, 4, "the one with gear waits");
	const { pending_detail_ids: owed } = failed.cursor() as {
		pending_detail_ids: string[];
	};
	assert.equal(owed.length, 1);
	const read = await run(failed.cursor(), GEAR_BIKES);
	assert.deepEqual(
		read.of("activities").map((record) => record.id),
		owed,
	);
	assert.notEqual(read.of("activities")[0]?.gear, null);

	// Lists that stay unreadable: saved without gear on the third try, and said so.
	const second = await run(failed.cursor(), "{}");
	assert.deepEqual(second.of("activities"), []);
	const third = await run(second.cursor(), "{}");
	assert.equal(third.of("activities")[0]?.gear, null);
	assert.notEqual(third.of("activities")[0]?.average_heartrate, null);
	assert.equal(
		(third.skips()[0] as { message?: string }).message,
		"Some Strava activity details could not be collected. A later run can retry them after the waiting period if it has room.",
	);
	assert.equal(third.skips()[0]?.reason, "strava_browser_details_deferred");
});

test("one activity without a start time does not hold back the details of the others", async () => {
	const pages = editedPages(21, (models) => {
		models[20] = { id: models[20]?.id, sport_type: "Run" };
	});
	const first = harness(BOTH);
	await withStrava(listFetcher(pages), () =>
		collectStravaBrowser(first.ctx, FAST),
	);
	assert.match(
		(first.skips()[0] as { message: string }).message,
		/1 activity in the Strava list had no usable id/,
	);
	const h = harness(BOTH, { activities: first.cursor() });
	await withStrava(listFetcher(pages), () => collectStravaBrowser(h.ctx, FAST));
	assert.equal(h.of("activities").length, 20);
	assert.ok(h.of("activities").every((row) => row.average_heartrate !== null));
	assert.equal(h.skips()[0]?.reason, "records_unreadable");
	// Readable again: found, though its page lies behind known ones.
	const healed = harness(BOTH, { activities: h.cursor() });
	await withStrava(listFetcher(syntheticActivityPages(21)), () =>
		collectStravaBrowser(healed.ctx, FAST),
	);
	assert.deepEqual(
		[...new Set(healed.of("activities").map((record) => record.id))],
		["91000000001"],
	);
});

test("a host that collects summaries only still reports an activity it could not read", async () => {
	const pages = editedPages(30, (models) => {
		models[5] = { id: models[5]?.id, sport_type: "Run" };
	});
	const h = harness(BOTH);
	await withStrava(listFetcher(pages), () =>
		collectStravaBrowser(h.ctx, {
			...FAST,
			failRunOnIncompleteList: true,
			maxDetails: 0,
		}),
	);
	assert.equal(h.of("activities").length, 29);
	assert.deepEqual(
		h.skips().map((skip) => skip.reason),
		["records_unreadable"],
	);
});

test("syncs that Strava rate-limits do not use up an activity's tries", async () => {
	const sync = async (state: unknown, status: number) => {
		const h = harness(BOTH, state ? { activities: state } : {});
		await withStrava(
			listFetcher(syntheticActivityPages(1)),
			() => collectStravaBrowser(h.ctx, FAST),
			ORIGIN,
			GEAR_BIKES,
			() => status,
		);
		return h;
	};
	const first = await sync(undefined, 200);
	const second = await sync(first.cursor(), 429);
	const third = await sync(second.cursor(), 429);
	const fourth = await sync(third.cursor(), 429);
	assert.equal(fourth.skips()[0]?.reason, "collection_interrupted");
	const last = await sync(fourth.cursor(), 200);
	assert.equal(last.of("activities").length, 1);
	assert.deepEqual(last.skips(), []);
});

test("an activity deleted while its details are owed is waited for one sync", async () => {
	const first = harness(BOTH);
	await withStrava(listFetcher(syntheticActivityPages(25)), () =>
		collectStravaBrowser(first.ctx, FAST),
	);
	const pages = editedPages(25, (models) => {
		models.splice(3, 1);
	});
	const h = harness(BOTH, { activities: first.cursor() }, undefined, "incremental");
	await withStrava(listFetcher(pages), () => collectStravaBrowser(h.ctx, FAST));
	assert.equal(h.of("activities").length, 24);
	assert.equal(owed(h.cursor()).length, 1);
	const next = harness(BOTH, { activities: h.cursor() }, undefined, "incremental");
	await withStrava(listFetcher(pages), () => collectStravaBrowser(next.ctx, FAST));
	assert.deepEqual(next.skips(), []);
	assert.deepEqual(owed(next.cursor()), []);
});

test("a summary-only full refresh ignores the cursor", async () => {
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
	await withStrava(listFetcher(), () => collectStravaBrowser(h.ctx, { ...FAST, maxDetails: 0 }));
	assert.equal(h.of("activities").length, 5);
});

test("full refresh of known activities never sends a shorter row and ordinary runs finish the debt", async () => {
	const initial = harness(BOTH);
	await withStrava(listFetcher(), () => collectStravaBrowser(initial.ctx, FAST));
	const rich = harness(BOTH, { activities: initial.cursor() });
	await withStrava(listFetcher(), () => collectStravaBrowser(rich.ctx, FAST));
	const saved = new Map(rich.of("activities").map((record) => [record.id, record]));
	assert.equal(saved.size, 5);
	const refreshed = harness(BOTH, { activities: rich.cursor() }, undefined, "full_refresh");
	await withStrava(listFetcher(), () => collectStravaBrowser(refreshed.ctx, { ...FAST, maxDetails: 1 }));
	const resent = new Set<unknown>();
	const check = (h: ReturnType<typeof harness>) => {
		for (const record of h.of("activities")) {
			assert.equal(record.average_heartrate, saved.get(record.id)?.average_heartrate);
			assert.equal(record.calories_kcal, saved.get(record.id)?.calories_kcal);
			assert.equal(record.gear, saved.get(record.id)?.gear);
			assert.ok(!resent.has(record.id), "a known activity is not emitted twice");
			resent.add(record.id);
		}
	};
	check(refreshed);
	assert.equal(resent.size, 1);
	let cursor = refreshed.cursor();
	for (let i = 0; i < 4; i++) {
		const ordinary = harness(BOTH, { activities: cursor });
		await withStrava(listFetcher(), () => collectStravaBrowser(ordinary.ctx, { ...FAST, maxDetails: 1 }));
		check(ordinary);
		cursor = ordinary.cursor();
	}
	assert.equal(resent.size, saved.size);
	assert.deepEqual((cursor as { pending_detail_ids: string[] }).pending_detail_ids, []);
	const quiet = harness(BOTH, { activities: cursor });
	await withStrava(listFetcher(), () => collectStravaBrowser(quiet.ctx, FAST));
	assert.equal(quiet.of("activities").length, 0);
});

test("a previously given-up known detail that cannot read gear never overwrites it on refresh or later retry", async () => {
	const initial = harness(BOTH);
	await withStrava(listFetcher(), () => collectStravaBrowser(initial.ctx, FAST));
	const rich = harness(BOTH, { activities: initial.cursor() });
	await withStrava(listFetcher(), () => collectStravaBrowser(rich.ctx, FAST));
	const id = "90000000005";
	const before = {
		...(rich.cursor() as Record<string, unknown>),
		unavailable_detail_ids: [id],
		unavailable_retried_at: [[id, new Date().toISOString()]],
	};
	const refresh = harness(BOTH, { activities: before }, undefined, "full_refresh");
	await withStrava(listFetcher(), () => collectStravaBrowser(refresh.ctx, FAST), ORIGIN, "{}");
	assert.equal(refresh.of("activities").some((row) => row.id === id), false);
	const cursor = refresh.cursor() as Record<string, unknown>;
	assert.ok((cursor.unavailable_detail_ids as string[]).includes(id));
	assert.ok((cursor.refresh_preserve_detail_ids as string[]).includes(id));
	const retry = harness(BOTH, { activities: {
		...cursor, unavailable_retried_at: [[id, new Date(Date.now() - 31 * 86400000).toISOString()]],
	} });
	await withStrava(listFetcher(), () => collectStravaBrowser(retry.ctx, FAST), ORIGIN, "{}");
	assert.equal(retry.of("activities").some((row) => row.id === id), false);
	const repeated = harness(BOTH, { activities: retry.cursor() }, undefined, "full_refresh");
	await withStrava(listFetcher(), () => collectStravaBrowser(repeated.ctx, { ...FAST, maxDetails: 1 }), ORIGIN, "{}");
	assert.equal(repeated.of("activities").some((row) => row.id === id), false);
	assert.ok(repeated.of("activities").every((row) => row.average_heartrate !== null));
});

test("refresh rate limit queues known full records while a new row can be saved", async () => {
	const initial = harness(BOTH);
	await withStrava(listFetcher(), () => collectStravaBrowser(initial.ctx, FAST));
	const rich = harness(BOTH, { activities: initial.cursor() });
	await withStrava(listFetcher(), () => collectStravaBrowser(rich.ctx, FAST));
	const fresh = "90000000005";
	const state = rich.cursor() as { known_ids: string[]; pending_detail_ids: string[] };
	const refresh = harness(BOTH, { activities: {
		...state, known_ids: state.known_ids.filter((id) => id !== fresh),
	} }, undefined, "full_refresh");
	await withStrava(listFetcher(), () => collectStravaBrowser(refresh.ctx, { ...FAST, maxDetails: 1 }), ORIGIN, GEAR_BIKES, () => 429);
	assert.deepEqual(refresh.of("activities").map((row) => row.id), [fresh]);
	const pending = (refresh.cursor() as { pending_detail_ids: string[] }).pending_detail_ids;
	assert.equal(pending.length, 5);
	const resumed = harness(BOTH, { activities: refresh.cursor() });
	await withStrava(listFetcher(), () => collectStravaBrowser(resumed.ctx, FAST));
	assert.equal(resumed.of("activities").length, 5);
	assert.ok(resumed.of("activities").every((row) => row.average_heartrate !== null));
});

test("a replacing host still receives every summary on full refresh", async () => {
	const initial = harness(BOTH);
	await withStrava(listFetcher(), () => collectStravaBrowser(initial.ctx, FAST));
	const refresh = harness(BOTH, { activities: initial.cursor() }, undefined, "full_refresh");
	refresh.ctx.replacesLists = true;
	await withStrava(listFetcher(), () => collectStravaBrowser(refresh.ctx, { ...FAST, maxDetails: 1 }));
	assert.equal(new Set(refresh.of("activities").map((row) => row.id)).size, 5);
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
	// Oldest owed first: the two oldest activities get details first.
	assert.deepEqual(
		first.of("activities").map((record) => record.id),
		["90000000001", "90000000002"],
	);
	assert.deepEqual(
		first.skips().map((skip) => skip.reason),
		["strava_browser_details_deferred"],
	);
	assert.deepEqual(
		(first.cursor() as { pending_detail_ids: string[] }).pending_detail_ids,
		["90000000003", "90000000004", "90000000005"],
	);

	const second = harness(BOTH, {
		activities: first.cursor() as Record<string, unknown>,
	});
	await withStrava(listFetcher(), () =>
		collectStravaBrowser(second.ctx, { ...FAST, maxDetails: 10 }),
	);
	assert.deepEqual(
		second.of("activities").map((record) => record.id),
		["90000000003", "90000000004", "90000000005"],
	);
});

test("a completed inventory with owed details emits partial coverage and a cursor", async () => {
	const h = harness(BOTH);
	await withStrava(listFetcher(), () => collectStravaBrowser(h.ctx, FAST));
	assert.equal(h.skips().length, 1);
	assert.equal(h.skips()[0]?.reason, "strava_browser_details_deferred");
	// PageShim keeps the cursor only for a `_deferred` skip hinted retry_by_runtime.
	assert.deepEqual(h.skips()[0]?.recovery_hint, {
		action: "retry_by_runtime",
		retryable: true,
	});
	assert.equal(
		Object.keys(
			(
				h.messages.find((m) => m.type === "SKIP_RESULT") as {
					diagnostics?: object;
				}
			).diagnostics ?? {},
		).some((key) => key === "considered" || key === "covered"),
		false,
	);
	assert.equal(
		(h.cursor() as { pending_detail_ids: string[] }).pending_detail_ids.length,
		5,
	);
});

test("a host that collects summaries only reports no skip for details it never fetches", async () => {
	const h = harness(BOTH);
	await withStrava(listFetcher(), () =>
		collectStravaBrowser(h.ctx, { ...FAST, maxDetails: 0 }),
	);
	assert.equal(h.of("activities").length, 5);
	assert.deepEqual(h.skips(), []);
	assert.equal((h.cursor() as { list_complete: boolean }).list_complete, true);
});

test("detail attempts advance past permanent failures and eventually stop retrying them", async () => {
	const id = (n: number) => String(91000000000 + n);
	const ids = Array.from({ length: 101 }, (_, i) => id(i + 1));
	let state: unknown = {
		known_ids: ids,
		pending_detail_ids: ids,
		pending_detail_order: "oldest_first",
		list_complete: true,
	};
	const attempts = new Map<string, number>();
	let savedTail = false;
	for (let run = 0; run < 6; run += 1) {
		const h = harness(BOTH, { activities: state });
		await withStrava(
			listFetcher(syntheticActivityPages(101)),
			() => collectStravaBrowser(h.ctx, FAST),
			ORIGIN,
			GEAR_BIKES,
			(key) => {
				attempts.set(key, (attempts.get(key) ?? 0) + 1);
				return key === id(101) ? 200 : 404;
			},
		);
		savedTail ||= h.of("activities").some((row) => row.id === id(101));
		state = h.cursor();
	}
	assert.equal(savedTail, true);
	assert.equal(attempts.get(id(1)), 3);
	assert.equal(attempts.get(id(101)), 1);
	assert.equal(
		(state as { unavailable_detail_ids: string[] }).unavailable_detail_ids
			.length,
		100,
	);
});

test("new details get a turn even when old debt fills the detail budget", async () => {
	const id = (n: number) => String(91000000000 + n);
	const ids = Array.from({ length: 100 }, (_, i) => id(i + 1));
	const h = harness(BOTH, {
		activities: {
			known_ids: ids,
			pending_detail_ids: ids,
			pending_detail_order: "oldest_first",
			list_complete: true,
		},
	});
	const detailFetches: string[] = [];
	await withStrava(
		listFetcher(syntheticActivityPages(101)),
		() => collectStravaBrowser(h.ctx, FAST),
		ORIGIN,
		GEAR_BIKES,
		(key) => {
			detailFetches.push(key);
			return 200;
		},
	);
	assert.ok(detailFetches.includes(id(101)));
	assert.ok(detailFetches.includes(id(1)));
	assert.equal(detailFetches.length, 100);
});

test("101 activities finish their details across two runs, oldest owed first, with a new activity between", async () => {
	const id = (n: number) => String(91000000000 + n);
	// A completed inventory of 101 summaries, all still owed details.
	const first = harness(BOTH, {
		activities: {
			known_ids: Array.from({ length: 101 }, (_, i) => id(101 - i)),
			pending_detail_ids: Array.from({ length: 101 }, (_, i) => id(i + 1)),
			pending_detail_order: "oldest_first",
			list_complete: true,
			requested_since: null,
		},
	});
	const firstLines = await captureDiagnostics(() =>
		withStrava(listFetcher(syntheticActivityPages(101)), () =>
			collectStravaBrowser(first.ctx, FAST),
		),
	);
	const firstDetailIds = first.of("activities").map((record) => record.id);
	assert.deepEqual(
		firstDetailIds,
		Array.from({ length: 100 }, (_, i) => id(i + 1)),
	);
	assert.deepEqual(
		(first.cursor() as { pending_detail_ids: string[] }).pending_detail_ids,
		[id(101)],
	);
	const firstCoverage = coverageOf(firstLines);
	assert.equal(firstCoverage.status, "partial");
	assert.equal(firstCoverage.details_pending, 1);

	// New details get a turn first, then the oldest still owed.
	const second = harness(BOTH, { activities: first.cursor() });
	const secondLines = await captureDiagnostics(() =>
		withStrava(listFetcher(syntheticActivityPages(102)), () =>
			collectStravaBrowser(second.ctx, FAST),
		),
	);
	assert.deepEqual(
		second.of("activities").map((record) => record.id),
		[id(102), id(102), id(101)],
	);
	assert.deepEqual(
		(second.cursor() as { pending_detail_ids: string[] }).pending_detail_ids,
		[],
	);
	assert.equal(coverageOf(secondLines).status, "complete");
	// No repeats and no gaps across the cut between runs.
	assert.equal(new Set([...firstDetailIds, id(101)]).size, 101);
});

test("an old cursor with no detail queue backfills its known activities oldest first", async () => {
	const h = harness(BOTH, {
		activities: {
			known_ids: [
				"90000000005",
				"90000000004",
				"90000000003",
				"90000000002",
				"90000000001",
			],
			list_complete: true,
			requested_since: null,
		},
	});
	await withStrava(listFetcher(), () => collectStravaBrowser(h.ctx, FAST));
	assert.deepEqual(
		h.of("activities").map((record) => record.id),
		["90000000001", "90000000002", "90000000003", "90000000004", "90000000005"],
	);
	assert.deepEqual(
		(h.cursor() as { pending_detail_ids: string[] }).pending_detail_ids,
		[],
	);
});

test("a legacy newest-first detail queue is taken oldest first", async () => {
	const h = harness(BOTH, {
		activities: {
			known_ids: [
				"90000000005",
				"90000000004",
				"90000000003",
				"90000000002",
				"90000000001",
			],
			pending_detail_ids: [
				"90000000005",
				"90000000004",
				"90000000003",
				"90000000002",
				"90000000001",
			],
			list_complete: true,
			requested_since: null,
		},
	});
	await withStrava(listFetcher(), () => collectStravaBrowser(h.ctx, FAST));
	assert.deepEqual(
		h.of("activities").map((record) => record.id),
		["90000000001", "90000000002", "90000000003", "90000000004", "90000000005"],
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

test("a run with details still owed reports partial, redacted coverage and requested time bounds", async () => {
	const h = harness(
		["activities"],
		{},
		{ since: "2026-09-01", until: "2026-10-01" },
	);
	const lines = await captureDiagnostics(() =>
		withStrava(listFetcher(), () => collectStravaBrowser(h.ctx, FAST)),
	);
	const coverage = coverageOf(lines);
	// The inventory summaries are saved but their details are still owed.
	assert.equal(coverage.status, "partial");
	assert.equal(coverage.details_pending, 5);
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

test("a narrow detail run spends its turn only on an activity in range", async () => {
	const initial = harness(BOTH);
	await withStrava(listFetcher(), () => collectStravaBrowser(initial.ctx, FAST));
	const state = { ...(initial.cursor() as Record<string, unknown>), pending_detail_ids: ["90000000002", "90000000003"], pending_detail_order: "oldest_first" };
	const narrow = harness(BOTH, { activities: state }, { since: "2026-09-16", until: "2026-09-17" });
	const turns: string[] = [];
	await withStrava(listFetcher(), () => collectStravaBrowser(narrow.ctx, { ...FAST, maxDetails: 1 }), ORIGIN, GEAR_BIKES, (id) => { turns.push(id); return 200; });
	assert.deepEqual(turns, ["90000000003"]);
	assert.deepEqual((narrow.cursor() as { pending_detail_ids: string[] }).pending_detail_ids, ["90000000002"]);
});

test("an old unavailable detail uses only a spare turn after its retry interval", async () => {
	const initial = harness(BOTH);
	await withStrava(listFetcher(), () => collectStravaBrowser(initial.ctx, FAST));
	const state = { ...(initial.cursor() as Record<string, unknown>), pending_detail_ids: ["90000000002"], pending_detail_order: "oldest_first", unavailable_detail_ids: ["90000000003"], unavailable_retried_at: [["90000000003", new Date(Date.now() - 31 * 86_400_000).toISOString()]] };
	const turns: string[] = [];
	const run = async (state: unknown) => {
		const h = harness(BOTH, { activities: state });
		await withStrava(listFetcher(), () => collectStravaBrowser(h.ctx, { ...FAST, maxDetails: 1 }), ORIGIN, GEAR_BIKES, (id) => { turns.push(id); return 200; });
		return h.cursor();
	};
	const first = await run(state);
	assert.deepEqual(turns, ["90000000002"]);
	const second = await run(first);
	assert.deepEqual(turns, ["90000000002", "90000000003"]);
	assert.ok(!((second as { unavailable_detail_ids?: string[] }).unavailable_detail_ids ?? []).includes("90000000003"));
});

/** Seven activities, five of which earlier runs gave up on today. */
const GIVEN_UP = [1, 2, 3, 4, 5].map((n) => String(91000000000 + n));
async function refreshGivenUp(
	state: unknown,
	mode: "full_refresh" | "incremental",
	maxDetails: number,
	status: (id: string) => number,
) {
	const h = harness(BOTH, { activities: state }, undefined, mode);
	const turns: string[] = [];
	await withStrava(
		listFetcher(syntheticActivityPages(7)),
		() => collectStravaBrowser(h.ctx, { ...FAST, maxDetails }),
		ORIGIN,
		GEAR_BIKES,
		(id) => {
			turns.push(id);
			return status(id);
		},
	);
	const cursor = h.cursor() as {
		pending_detail_ids: string[];
		unavailable_detail_ids?: string[];
	};
	return {
		cursor,
		again: turns.filter((id) => GIVEN_UP.includes(id)).sort(),
		pending: cursor.pending_detail_ids.filter((id) => GIVEN_UP.includes(id)).sort(),
		givenUp: [...(cursor.unavailable_detail_ids ?? [])].sort(),
	};
}
async function givenUpState(): Promise<Record<string, unknown>> {
	const first = harness(BOTH);
	await withStrava(listFetcher(syntheticActivityPages(7)), () =>
		collectStravaBrowser(first.ctx, FAST),
	);
	const now = new Date().toISOString();
	return {
		...(first.cursor() as Record<string, unknown>),
		pending_detail_ids: [],
		unavailable_detail_ids: GIVEN_UP,
		unavailable_retried_at: GIVEN_UP.map((id) => [id, now]),
	};
}

test("a full refresh tries every detail again that earlier runs gave up on", async () => {
	const state = await givenUpState();
	const ordinary = await refreshGivenUp(state, "incremental", 100, () => 200);
	assert.deepEqual(ordinary.again, []);
	assert.deepEqual(ordinary.givenUp, GIVEN_UP);
	const refreshed = await refreshGivenUp(state, "full_refresh", 100, () => 200);
	assert.deepEqual(refreshed.again, GIVEN_UP);
	assert.deepEqual([refreshed.pending, refreshed.givenUp], [[], []]);
	// One that fails again is given up again after this one try.
	const [broken = ""] = GIVEN_UP;
	const failing = await refreshGivenUp(state, "full_refresh", 100, (id) =>
		id === broken ? 404 : 200,
	);
	assert.deepEqual([failing.pending, failing.givenUp], [[], [broken]]);
	const after = await refreshGivenUp(failing.cursor, "incremental", 100, () => 200);
	assert.deepEqual(after.again, []);
});

test("a full refresh without room for every given-up detail leaves the rest to the next sync", async () => {
	const refreshed = await refreshGivenUp(await givenUpState(), "full_refresh", 4, () => 404);
	assert.equal(refreshed.again.length, 2);
	assert.deepEqual(refreshed.givenUp, refreshed.again);
	assert.deepEqual([...refreshed.pending, ...refreshed.givenUp].sort(), GIVEN_UP);
	const next = await refreshGivenUp(refreshed.cursor, "incremental", 100, () => 200);
	assert.deepEqual(next.again, refreshed.pending);
	assert.deepEqual(next.givenUp, refreshed.givenUp);
});

test("a rate-limited retry does not restart the old refusal interval", async () => {
	const initial = harness(BOTH);
	await withStrava(listFetcher(), () => collectStravaBrowser(initial.ctx, FAST));
	const id = "90000000003";
	const old = new Date(Date.now() - 31 * 86_400_000).toISOString();
	const state = {
		...(initial.cursor() as Record<string, unknown>),
		pending_detail_ids: [],
		unavailable_detail_ids: [id],
		unavailable_retried_at: [[id, old]],
	};
	const h = harness(BOTH, { activities: state });
	const turns: string[] = [];
	await withStrava(listFetcher(), () => collectStravaBrowser(h.ctx, { ...FAST, maxDetails: 1 }), ORIGIN, GEAR_BIKES,
		(activityId) => { turns.push(activityId); return 429; });
	assert.deepEqual(turns, [id]);
	const sent = h.messages.find((message) => message.type === "STATE");
	assert.ok(sent?.type === "STATE");
	assert.deepEqual((sent.cursor as { unavailable_retried_at: unknown }).unavailable_retried_at, [[id, old]]);
});

test("an upper-date expansion walks the list instead of trusting a scoped total", async () => {
	const first = harness(BOTH, {}, { until: "2026-09-17" });
	await withStrava(listFetcher(), () => collectStravaBrowser(first.ctx, { ...FAST, maxDetails: 0 }));
	const sent = first.messages.find((message) => message.type === "STATE");
	assert.ok(sent?.type === "STATE");
	const cursor = sent.cursor as { requested_until: string };
	assert.equal(cursor.requested_until, "2026-09-17");
	const pages: string[] = [];
	const next = harness(BOTH, { activities: sent.cursor });
	await withStrava(listFetcher(PAGES, pages), () => collectStravaBrowser(next.ctx, { ...FAST, maxDetails: 0 }));
	assert.equal(pages.length, 2);
	const restored = new Set([...first.of("activities"), ...next.of("activities")].map(record => record.id));
	assert.equal(restored.size, 5);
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
					known_ids: ["90000000005", "90000000004", "90000000003"],
					pending_detail_ids: [],
					list_complete: true,
					list_total: 5,
					list_walked_at: new Date().toISOString(),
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

test("an owed activity whose row cannot be read is not waited for in every sync", async () => {
	const pages = syntheticActivityPages(60);
	const first = harness(["activities"]);
	await withStrava(listFetcher(pages), () =>
		collectStravaBrowser(first.ctx, FAST),
	);
	const owed = "91000000059";
	let state: unknown = {
		...(first.cursor() as Record<string, unknown>),
		pending_detail_ids: [owed],
	};
	const head = JSON.parse(pages["1"] as string) as {
		models: Record<string, unknown>[];
	};
	for (const model of head.models)
		if (String(model.id) === owed) delete model.start_time;
	const damaged = { ...pages, "1": JSON.stringify(head) };
	const pagesRead: number[] = [];
	for (let sync = 0; sync < 4; sync += 1) {
		const log: string[] = [];
		const h = harness(["activities"], { activities: state });
		await withStrava(listFetcher(damaged, log), () =>
			collectStravaBrowser(h.ctx, FAST),
		);
		state = h.cursor();
		pagesRead.push(log.length);
	}
	const last = state as {
		pending_detail_ids: string[];
		unavailable_detail_ids?: string[];
	};
	assert.deepEqual(last.pending_detail_ids, []);
	assert.deepEqual(last.unavailable_detail_ids, [owed]);
	assert.equal(pagesRead[0], 1, JSON.stringify(pagesRead));
});

test("a sync of chosen activities does not hide the others from the next sync", async () => {
	const pages = syntheticActivityPages(60);
	const head = new Set(
		(JSON.parse(pages["1"] as string) as { models: { id: number }[] }).models.map(
			({ id }) => String(id),
		),
	);
	const narrow = harness(["activities"]);
	narrow.ctx.isRecordSelected = (_stream, data) => head.has(String(data.id));
	await withStrava(listFetcher(pages), () =>
		collectStravaBrowser(narrow.ctx, FAST),
	);
	const next = harness(["activities"], { activities: narrow.cursor() });
	await withStrava(listFetcher(pages), () =>
		collectStravaBrowser(next.ctx, FAST),
	);
	const stored = new Set(next.of("activities").map((row) => String(row.id)));
	assert.equal([...stored].filter((id) => !head.has(id)).length, 40);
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
	assert.deepEqual(
		h.skips().map((skip) => skip.reason),
		["strava_browser_details_deferred"],
	);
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
	assert.deepEqual(
		h.skips().map((skip) => skip.reason),
		["strava_browser_details_deferred"],
	);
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

for (const host of HOSTS.filter(({ name }) => name !== "desktop")) {
	test(`an unreadable detail stays owed without losing the place on ${host.name}`, async () => {
		const unavailable = "91000000001";
		const source = [unavailable, "91000000002", "91000000003"];
		let count = 3;
		const report = await runSyncs({
			host,
			manifest: manifest("strava_browser") as SyncPlan["manifest"],
			streams: BOTH,
			validateRecord,
			collect: (ctx) =>
				withStrava(
					listFetcher(syntheticActivityPages(count)),
					() => collectStravaBrowser({ ...ctx, page: fakePage() }, { ...FAST, maxDetails: 3 }),
					ORIGIN,
					GEAR_BIKES,
					(id) => (id === unavailable ? 404 : 200),
				),
			rows: () => ({ activities: source }),
			changes: {
				5: () => {
					count += 1;
					source.push("91000000004");
				},
			},
			maxSyncs: 6,
		});
		const last = report.syncs.at(-1)!;
		assert.equal(last.stored.activities, 4);
		assert.ok(report.syncs.every((sync) => !sync.complete.includes("activities")));
		const state = last.positions.activities as {
			known_ids: string[];
			unavailable_detail_ids?: string[];
			unavailable_retried_at?: Array<[string, string]>;
		};
		assert.ok(state.known_ids.includes("91000000004"));
		assert.deepEqual(state.unavailable_detail_ids, [unavailable]);
		assert.ok(state.unavailable_retried_at?.some(([id, time]) => id === unavailable && Number.isFinite(Date.parse(time))));
	});
}

test("a full refresh tries given-up details even when healthy debt fills the owed share", async () => {
	const count = 250;
	const ids = Array.from({ length: count }, (_, i) => String(91000000001 + i));
	const givenUp = ids.slice(0, 5);
	const state = {
		known_ids: ids,
		pending_detail_ids: ids.slice(5, 205),
		pending_detail_order: "oldest_first",
		unavailable_detail_ids: givenUp,
		unavailable_retried_at: givenUp.map((id) => [id, new Date().toISOString()]),
		list_complete: true,
		list_total: count,
		list_walked_at: new Date().toISOString(),
	};
	const h = harness(BOTH, { activities: state }, undefined, "full_refresh");
	const turns: string[] = [];
	await withStrava(listFetcher(syntheticActivityPages(count)), () =>
		collectStravaBrowser(h.ctx, FAST), ORIGIN, GEAR_BIKES,
		(id) => { turns.push(id); return 200; });
	assert.deepEqual(turns.filter((id) => givenUp.includes(id)).sort(), givenUp);
});

/** strava.com answering page 1 wrongly once, then as `pages` says. */
const wrongOnce = (
	pages: Record<string, string>,
	wrong: string,
	log: string[] = [],
): Fetcher => {
	let answered = false;
	return (url, init) => {
		const real = listFetcher(pages, log)(url, init);
		if (answered || url.searchParams.get("page") !== "1") return real;
		answered = true;
		return json(wrong);
	};
};
const owed = (cursor: unknown): string[] =>
	(cursor as { pending_detail_ids: string[] }).pending_detail_ids;

test("one mistaken empty or short list page does not wipe the owed details", async () => {
	const pages = syntheticActivityPages(45);
	const first = harness(BOTH);
	await withStrava(listFetcher(pages), () =>
		collectStravaBrowser(first.ctx, FAST),
	);
	assert.equal(owed(first.cursor()).length, 45);
	const page1 = JSON.parse(pages["1"] as string);
	for (const wrong of [
		{ ...page1, models: [], total: 0 },
		{ ...page1, total: 20 },
	]) {
		const h = harness(BOTH, { activities: first.cursor() });
		await withStrava(wrongOnce(pages, JSON.stringify(wrong)), () =>
			collectStravaBrowser(h.ctx, { ...FAST, maxDetails: 1 }),
		);
		assert.ok(owed(h.cursor()).length >= 44, `total ${wrong.total}`);
		assert.notEqual(h.skips().length, 0, "not shown as complete");
	}
});

const NO_ACTIVITIES = { "1": '{"models":[],"page":1,"perPage":20,"total":0}' };

test("a list that really is empty now drops the owed details one sync later", async () => {
	const first = harness(BOTH);
	await withStrava(listFetcher(syntheticActivityPages(5)), () =>
		collectStravaBrowser(first.ctx, FAST),
	);
	const log: string[] = [];
	const second = harness(BOTH, { activities: first.cursor() }, undefined, "incremental");
	await withStrava(listFetcher(NO_ACTIVITIES, log), () =>
		collectStravaBrowser(second.ctx, FAST),
	);
	assert.equal(log.length, 2);
	assert.equal(owed(second.cursor()).length, 5);
	assert.deepEqual(second.skips(), []);
	assert.deepEqual(
		second.messages.flatMap((m) =>
			m.type === "DETAIL_COVERAGE" ? [[m.considered, m.covered]] : []),
		[[5, 0]],
	);
	const third = harness(BOTH, { activities: second.cursor() }, undefined, "incremental");
	await withStrava(listFetcher(NO_ACTIVITIES), () =>
		collectStravaBrowser(third.ctx, FAST),
	);
	assert.deepEqual(owed(third.cursor()), []);
	assert.equal(third.messages.filter((m) => m.type === "DETAIL_COVERAGE").length, 0);
});

test("the same wrong answer twice within one sync does not wipe the owed details", async () => {
	const pages = syntheticActivityPages(45);
	const first = harness(BOTH);
	await withStrava(listFetcher(pages), () =>
		collectStravaBrowser(first.ctx, FAST),
	);
	const short = JSON.stringify({ ...JSON.parse(pages["1"] as string), total: 20 });
	for (const wrong of [NO_ACTIVITIES, { "1": short }]) {
		const second = harness(BOTH, { activities: first.cursor() }, undefined, "incremental");
		await withStrava(listFetcher(wrong), () =>
			collectStravaBrowser(second.ctx, { ...FAST, maxDetails: 1 }),
		);
		assert.ok(owed(second.cursor()).length >= 44);
		const third = harness(BOTH, { activities: second.cursor() }, undefined, "incremental");
		await withStrava(listFetcher(pages), () =>
			collectStravaBrowser(third.ctx, { ...FAST, maxDetails: 1 }),
		);
		assert.ok(owed(third.cursor()).length >= 43);
	}
});

test("the same wrong answer twice keeps the details that wait for a later retry", async () => {
	const pages = syntheticActivityPages(45);
	const first = harness(BOTH);
	await withStrava(listFetcher(pages), () =>
		collectStravaBrowser(first.ctx, FAST),
	);
	const all = (first.cursor() as { known_ids: string[] }).known_ids;
	const short = JSON.stringify({
		...JSON.parse(pages["1"] as string),
		total: 20,
	});
	const onPageOne = (
		JSON.parse(short) as { models: Array<{ id: number }> }
	).models.map((model) => String(model.id));
	const listed = all.find((id) => onPageOne.includes(id)) as string;
	const gone = all.find((id) => !onPageOne.includes(id)) as string;
	// Each was given up a moment ago, so neither is due for another try.
	// Held ids alone are counted as short; beside a listed one they are a skip.
	const cases: Array<[Record<string, string>, string[], unknown[][]]> = [
		[NO_ACTIVITIES, [gone], [[1, 0]]],
		[{ "1": short }, [gone, listed], [["strava_browser_details_deferred", 2]]],
	];
	for (const [wrong, waiting, said] of cases) {
		const settled = {
			...(first.cursor() as object),
			pending_detail_ids: [],
			unavailable_detail_ids: waiting,
			unavailable_retried_at: waiting.map((id) => [
				id,
				new Date().toISOString(),
			]),
		};
		const second = harness(
			BOTH,
			{ activities: settled },
			undefined,
			"incremental",
		);
		await withStrava(listFetcher(wrong), () =>
			collectStravaBrowser(second.ctx, FAST),
		);
		assert.deepEqual(
			(second.cursor() as { unavailable_detail_ids?: string[] })
				.unavailable_detail_ids,
			waiting,
		);
		assert.deepEqual(
			second.messages.flatMap<unknown[]>((m) =>
				m.type === "DETAIL_COVERAGE"
					? [[m.considered, m.covered]]
					: m.type === "SKIP_RESULT"
						? [
								[
									m.reason,
									(m.diagnostics as { details_unavailable: number })
										.details_unavailable,
								],
							]
						: [],
			),
			said,
		);
	}
});

test("a given-up activity deleted in Strava is dropped by the next sync, which reads the whole list", async () => {
	const pages = syntheticActivityPages(45);
	const first = harness(BOTH);
	await withStrava(listFetcher(pages), () =>
		collectStravaBrowser(first.ctx, FAST),
	);
	const last = JSON.parse(pages["3"] as string);
	const gone = String(last.models.pop().id);
	const now = Object.fromEntries(
		Object.entries({ ...pages, "3": JSON.stringify(last) }).map(
			([page, body]) => [
				page,
				JSON.stringify({ ...JSON.parse(body), total: 44 }),
			],
		),
	);
	let stored: unknown = {
		...(first.cursor() as object),
		unavailable_detail_ids: [gone],
		unavailable_retried_at: [[gone, new Date().toISOString()]],
	};
	const sync = async () => {
		const log: string[] = [];
		const run = harness(BOTH, { activities: stored }, undefined, "incremental");
		await withStrava(listFetcher(now, log), () =>
			collectStravaBrowser(run.ctx, FAST),
		);
		stored = run.cursor();
		return {
			pages: log.length,
			waiting:
				(stored as { unavailable_detail_ids?: string[] })
					.unavailable_detail_ids ?? [],
			said: run.messages.filter(
				(m) => m.type === "SKIP_RESULT" || m.type === "DETAIL_COVERAGE",
			).length,
		};
	};
	assert.deepEqual(await sync(), { pages: 4, waiting: [gone], said: 1 });
	assert.deepEqual(await sync(), { pages: 4, waiting: [], said: 0 });
	assert.deepEqual(await sync(), { pages: 1, waiting: [], said: 0 });
});

test("one wrong empty answer is not shown as an account without its known activities", async () => {
	const pages = syntheticActivityPages(5);
	const first = harness(BOTH);
	await withStrava(listFetcher(pages), () =>
		collectStravaBrowser(first.ctx, FAST),
	);
	const settled = { ...(first.cursor() as object), pending_detail_ids: [] };
	const second = harness(BOTH, { activities: settled }, undefined, "incremental");
	await withStrava(wrongOnce(pages, NO_ACTIVITIES["1"]), () =>
		collectStravaBrowser(second.ctx, FAST),
	);
	assert.notEqual(second.skips().length, 0);
	assert.deepEqual(second.cursor(), settled);
	const third = harness(BOTH, { activities: second.cursor() }, undefined, "incremental");
	await withStrava(listFetcher(pages), () =>
		collectStravaBrowser(third.ctx, FAST),
	);
	assert.deepEqual(third.skips(), []);
});

test("an app that keeps no saved place does not take one wrong answer for the whole list", async () => {
	const pages = syntheticActivityPages(45);
	const phone = { ...FAST, maxDetails: 0, failRunOnIncompleteList: true };
	const short = JSON.stringify({ ...JSON.parse(pages["1"] as string), total: 20 });
	for (const wrong of [NO_ACTIVITIES["1"], short]) {
		const h = harness(BOTH);
		await assert.rejects(
			withStrava(wrongOnce(pages, wrong), () =>
				collectStravaBrowser(h.ctx, phone)),
		);
	}
	const next = harness(BOTH);
	await withStrava(listFetcher(pages), () =>
		collectStravaBrowser(next.ctx, phone),
	);
	assert.equal(next.of("activities").length, 45);
	// A person without activities: the second reading agrees.
	const log: string[] = [];
	const none = harness(BOTH);
	await withStrava(listFetcher(NO_ACTIVITIES, log), () =>
		collectStravaBrowser(none.ctx, phone),
	);
	assert.equal(log.length, 2);
	assert.deepEqual(none.skips(), []);
});

test("an app that replaces its list does not take one empty answer for an emptied account", async () => {
	const pages = syntheticActivityPages(5);
	const first = harness(BOTH);
	await withStrava(listFetcher(pages), () =>
		collectStravaBrowser(first.ctx, FAST),
	);
	// Every detail has been fetched: nothing is owed.
	const settled = { ...(first.cursor() as object), pending_detail_ids: [] };
	const refresh = harness(BOTH, { activities: settled }, undefined, "full_refresh");
	refresh.ctx.replacesLists = true;
	await withStrava(
		wrongOnce(pages, '{"models":[],"page":1,"perPage":20,"total":0}'),
		() => collectStravaBrowser(refresh.ctx, FAST),
	);
	assert.notEqual(refresh.skips().length, 0, "not shown as a complete empty list");
});

test("a list that ends early and then comes empty twice costs no owed details and no endless reading", async () => {
	const good = syntheticActivityPages(45);
	// One too many on every page, so the list ends before its total.
	const oneHigh = Object.fromEntries(
		Object.entries(good).map(([n, body]) => [
			n,
			JSON.stringify({ ...JSON.parse(body), total: 46 }),
		]),
	);
	oneHigh["4"] = '{"models":[],"page":4,"perPage":20,"total":46}';
	const first = harness(BOTH);
	await withStrava(listFetcher(good), () =>
		collectStravaBrowser(first.ctx, { ...FAST, maxDetails: 1 }),
	);
	let cursor = daysLater(first.cursor(), 31);
	const seen: Array<[string, number, boolean]> = [];
	const syncs = [oneHigh, oneHigh, NO_ACTIVITIES, oneHigh, oneHigh, oneHigh, oneHigh];
	for (const pages of syncs) {
		const log: string[] = [];
		const h = harness(BOTH, { activities: cursor }, undefined, "incremental");
		await withStrava(listFetcher(pages, log), () =>
			collectStravaBrowser(h.ctx, { ...FAST, maxDetails: 1 }),
		);
		cursor = h.cursor();
		seen.push([
			log.map((query) => new URLSearchParams(query).get("page")).join(""),
			owed(cursor).length,
			h.skips().some((skip) => String(skip.message).includes("ended the activity list")),
		]);
	}
	// Pages read, details still owed (one is fetched per sync), missed-page notice.
	assert.deepEqual(seen, [
		["1234", 44, true],
		["1234", 43, false], // short by the same again: normal from here on
		["11", 43, false], // empty twice: nothing fetched, nothing dropped
		["1234", 42, true], // the list is back: read whole once more
		["1234", 41, false],
		["123", 40, false],
		["12", 39, false], // only as far as the next owed detail
	]);
});
