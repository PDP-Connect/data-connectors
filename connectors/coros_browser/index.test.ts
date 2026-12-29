// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { savedPosition } from "../../packages/polyfill-connectors/src/test-harness.ts";
import { type Answer, coded, corosApi, fixtureData } from "./fake-coros.ts";
import {
	activitiesPath,
	addDays,
	type CorosCollectContext,
	classify,
	collectCorosBrowser,
	type DayCursor,
	dayDetailPath,
	OVERLAP_DAYS,
	type PageFetch,
	pageFetch,
	planDays,
	probeSession,
	readCursor,
	schedulePath,
	windowsOf,
} from "./index.ts";
import type { Stream } from "./schemas.ts";

const NOW = new Date("2026-11-10T18:00:00.000Z");
const TODAY = "2026-11-10";
/** The fixture account. */
const ACCOUNT = "472000000000000101";
const FAST = { requestDelayMs: 0, refreshSettleMs: 0, sleep: async () => {} };

const response = (answer: Answer, region = 1): PageFetch => ({
	kind: "response",
	retryAfter: null,
	region,
	...answer,
});

/** A signed-in Training Hub page whose every read the fake API answers, recording the paths read. */
function fakePage(api: (path: string) => Answer) {
	const paths: string[] = [];
	const gotos: string[] = [];
	const page = {
		goto: async (url: string) => {
			gotos.push(url);
			return null;
		},
		evaluate: async (_fn: unknown, arg: { path: string }) => {
			paths.push(arg.path);
			return response(api(arg.path));
		},
	} as unknown as CorosCollectContext["page"];
	return { page, paths, gotos };
}

type Scope = { since?: string; until?: string };
function context(
	page: CorosCollectContext["page"],
	streams: Partial<Record<Stream, Scope | undefined>>,
	state: Record<string, unknown> = {},
) {
	const messages: EmittedMessage[] = [];
	const records: Array<{ stream: string; data: Record<string, unknown> }> = [];
	const ctx: CorosCollectContext = {
		page,
		state,
		collectionMode: "incremental",
		requested: new Map(
			Object.entries(streams).map(([name, time_range]) => [
				name,
				time_range ? { name, time_range } : { name },
			]),
		) as CorosCollectContext["requested"],
		emit: async (m) => {
			messages.push(m);
		},
		emitRecord: async (stream, data) => {
			records.push({ stream, data });
		},
	};
	return { ctx, messages, records };
}

const idsOf = (
	records: Array<{ stream: string; data: Record<string, unknown> }>,
	stream: Stream,
): string[] =>
	records.filter((r) => r.stream === stream).map((r) => String(r.data.id));
/** The positions the desktop app keeps of a run: none beside a plain skip. */
const statesOf = (messages: EmittedMessage[]): Record<string, unknown> =>
	Object.fromEntries(
		Object.keys(EVERY)
			.map((stream) => [stream, savedPosition(messages, stream)])
			.filter(([, position]) => position !== undefined),
	);
const RETRY_LATER = [
	"collection_interrupted",
	{ action: "retry_by_runtime", retryable: true },
];
const skipsOf = (messages: EmittedMessage[]) =>
	messages.flatMap((m) =>
		m.type === "SKIP_RESULT" ? [[m.stream, m.reason, m.recovery_hint]] : [],
	);

// ── Classification ─────────────────────────────────────────────────────────
test("classify: COROS's envelope, its expired and invalid sessions, and plain HTTP failures", () => {
	const okAnswer = classify(
		response({
			status: 200,
			contentType: "application/json",
			body: JSON.stringify({ result: "0000", data: { userId: "1" } }),
		}),
	);
	assert.deepEqual(okAnswer, { ok: true, data: { userId: "1" }, region: 1 });
	const expired = classify(response(coded("1019")));
	assert.equal(expired.ok === false && expired.reason, "sign_in_required");
	assert.equal(expired.ok === false && expired.refresh, true);
	const invalid = classify(response(coded("ACCESS_TOKEN_IS_INVALID")));
	assert.equal(invalid.ok === false && invalid.reason, "sign_in_required");
	assert.equal(invalid.ok === false && invalid.refresh, undefined);
	const other = classify(response(coded("5025")));
	assert.equal(other.ok === false && other.reason, "source_unreadable");
	assert.match(other.ok === false ? other.message : "", /5025/);
	const signedOut = classify({ kind: "no_token" });
	assert.equal(signedOut.ok === false && signedOut.reason, "sign_in_required");
	const limited = classify({
		kind: "response",
		status: 429,
		contentType: "",
		body: "",
		retryAfter: "7",
		region: 1,
	});
	assert.equal(limited.ok === false && limited.retryAfterMs, 7000);
	const down = classify(
		response({ status: 502, contentType: "text/html", body: "" }),
	);
	assert.equal(down.ok === false && down.reason, "collection_interrupted");
	const html = classify(
		response({
			status: 200,
			contentType: "text/html",
			body: "<!doctype html>",
		}),
	);
	assert.equal(html.ok === false && html.reason, "source_unreadable");
	const region = classify({ kind: "no_region" });
	assert.equal(region.ok === false && region.reason, "source_unreadable");
});

// ── The in-page fetch, run against a stubbed page ──────────────────────────
type Globals = Record<"location" | "document" | "window" | "fetch", unknown>;
async function inPage<T>(globals: Globals, run: () => Promise<T>): Promise<T> {
	const saved = new Map<string, PropertyDescriptor | undefined>();
	for (const [key, value] of Object.entries(globals)) {
		saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, {
			value,
			configurable: true,
			writable: true,
		});
	}
	try {
		return await run();
	} finally {
		for (const [key, descriptor] of saved) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	}
}
/**
 * A page whose evaluate runs the connector's own in-page function from its source, as a browser
 * does: outside this module, so a helper tsx adds here (`__name`) is not in scope.
 */
const evaluatingPage = {
	evaluate: async (
		fn: (arg: unknown) => unknown,
		arg: unknown,
		_options?: unknown,
		isolatedContext = true,
	) =>
		// As in Patchright: the app's variables are only in the page's own world.
		new Function(
			"arg",
			`${isolatedContext ? "const window = {};" : ""} return (${String(fn)})(arg);`,
		)(arg) as unknown,
} as unknown as CorosCollectContext["page"];

test("pageFetch: the in-page function is self-contained, with no tsx __name helper", async () => {
	const sources: string[] = [];
	await pageFetch(
		{
			evaluate: async (fn: unknown) => {
				sources.push(String(fn));
				return { kind: "no_token" };
			},
		} as unknown as CorosCollectContext["page"],
		"/account/query",
	);
	assert.equal(sources.length, 1);
	assert.doesNotMatch(sources[0] ?? "", /__name/);
});

test("pageFetch: reads the token and region cookies, calls the region's host with the app's headers, returns no token", async () => {
	const calls: Array<{ url: string; init: RequestInit }> = [];
	const result = await inPage(
		{
			location: { origin: "https://t.coros.com" },
			document: {
				cookie: "_ga=1; CPL-coros-token=tok%3Den; CPL-coros-region=3",
			},
			window: { __INITIAL_STATE__: '{"regionId":1}' },
			fetch: async (url: string, init: RequestInit) => {
				calls.push({ url, init });
				return new Response(JSON.stringify({ result: "0000", data: {} }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			},
		},
		() => pageFetch(evaluatingPage, "/account/query"),
	);
	assert.equal(calls.length, 1);
	assert.ok(calls[0]?.url.startsWith("https://teameuapi.coros.com/"));
	assert.ok(calls[0]?.url.endsWith("/account/query"));
	const headers = calls[0]?.init.headers as Record<string, string>;
	assert.equal(headers.accessToken, "tok=en");
	assert.equal(calls[0]?.init.credentials, "include");
	assert.equal(result.kind, "response");
	assert.equal(result.kind === "response" && result.region, 3);
	assert.equal(
		JSON.stringify(result).includes("tok"),
		false,
		"the token never leaves the page",
	);
});

test("pageFetch: without a region cookie the app's initial state picks the host; signed out it reads nothing", async () => {
	const urls: string[] = [];
	const fetch = async (url: string) => {
		urls.push(url);
		return new Response("{}", { status: 200 });
	};
	await inPage(
		{
			location: { origin: "https://t.coros.com" },
			document: { cookie: "CPL-coros-token=abc" },
			window: { __INITIAL_STATE__: { regionId: 4 } },
			fetch,
		},
		() => pageFetch(evaluatingPage, "/dashboard/query"),
	);
	assert.ok(urls[0]?.startsWith("https://teamsgapi.coros.com/"));
	const signedOut = await inPage(
		{
			location: { origin: "https://t.coros.com" },
			document: { cookie: "CPL-coros-region=1" },
			window: {},
			fetch,
		},
		() => pageFetch(evaluatingPage, "/account/query"),
	);
	assert.deepEqual(signedOut, { kind: "no_token" });
	const elsewhere = await inPage(
		{
			location: { origin: "https://www.coros.com" },
			document: { cookie: "" },
			window: {},
			fetch,
		},
		() => pageFetch(evaluatingPage, "/account/query"),
	);
	assert.deepEqual(elsewhere, {
		kind: "wrong_origin",
		origin: "https://www.coros.com",
	});
	assert.equal(urls.length, 1);
});

test("probeSession: off the app it opens Training Hub once and reads again", async () => {
	let calls = 0;
	const gotos: string[] = [];
	const page = {
		goto: async (url: string) => {
			gotos.push(url);
			return null;
		},
		evaluate: async () => {
			calls += 1;
			return calls === 1
				? { kind: "wrong_origin", origin: "about:blank" }
				: response(corosApi()("/account/query"));
		},
	} as unknown as CorosCollectContext["page"];
	assert.equal(await probeSession(page), true);
	assert.deepEqual(gotos, ["https://t.coros.com/"]);
});

// ── Days and cursors ───────────────────────────────────────────────────────
test("planDays: first runs, resumed runs with overlap, grants that move", () => {
	const activitiesPlan = planDays("activities", null, undefined, false, TODAY);
	assert.equal(activitiesPlan.from, "2016-01-01");
	assert.equal(activitiesPlan.to, "2026-11-11");
	assert.equal(activitiesPlan.floor, "2016-01-01");
	// Daily metrics and planned workouts read their newest days first, then walk history
	// windows newest-to-oldest all the way to the floor.
	const dailyPlan = planDays("daily_metrics", null, undefined, false, TODAY);
	assert.equal(dailyPlan.from, "2026-10-15");
	assert.equal(dailyPlan.to, "2026-11-11");
	assert.equal(dailyPlan.floor, "2016-01-01");
	assert.equal(dailyPlan.history_from, "2026-10-15");
	assert.deepEqual(dailyPlan.windows.slice(0, 2), [
		{ from: "2026-10-15", to: "2026-11-11", kind: "recent" },
		{ from: "2026-09-17", to: "2026-10-14", kind: "history" },
	]);
	assert.equal(dailyPlan.windows.at(-1)?.from, "2016-01-01");
	const plannedPlan = planDays(
		"planned_workouts",
		null,
		undefined,
		false,
		TODAY,
	);
	assert.equal(plannedPlan.from, "2026-11-03");
	assert.equal(plannedPlan.to, "2026-12-08");
	assert.equal(plannedPlan.floor, "2016-01-01");
	assert.equal(plannedPlan.history_from, "2026-11-03");
	assert.deepEqual(plannedPlan.windows.slice(0, 3), [
		{ from: "2026-11-03", to: "2026-11-30", kind: "recent" },
		{ from: "2026-12-01", to: "2026-12-08", kind: "recent" },
		{ from: "2026-10-06", to: "2026-11-02", kind: "history" },
	]);
	assert.equal(plannedPlan.windows.at(-1)?.from, "2016-01-01");
	const cursor: DayCursor = {
		v: 2,
		floor: "2016-01-01",
		history_from: "2016-01-01",
		next_day: "2026-11-01",
	};
	const resumed = planDays("activities", cursor, undefined, false, TODAY);
	assert.equal(resumed.from, addDays("2026-11-01", -OVERLAP_DAYS.activities));
	assert.equal(resumed.to, "2026-11-11");
	assert.equal(resumed.floor, "2016-01-01");
	assert.equal(resumed.kept, "2026-11-01");
	// full_refresh reads from the start again.
	assert.equal(
		planDays("activities", cursor, undefined, true, TODAY).from,
		"2016-01-01",
	);
	// A date stream reads exactly the days that the grant allows.
	const granted = planDays(
		"daily_metrics",
		null,
		{ since: "2026-10-01T00:00:00Z", until: "2026-10-15" },
		false,
		TODAY,
	);
	assert.equal(granted.floor, "2026-10-01");
	assert.equal(granted.to, "2026-10-14");
	assert.equal(granted.windows.at(-1)?.from, "2026-10-01");
	// An activity's grant end is an instant; the owner's local day may run a day past it.
	assert.equal(
		planDays(
			"activities",
			null,
			{ until: "2026-10-15T00:00:00Z" },
			false,
			TODAY,
		).to,
		"2026-10-16",
	);
	// A grant that drops its start reads again from the stream's initial day, not from a floor
	// an earlier grant start raised.
	const raised: DayCursor = {
		v: 2,
		floor: "2026-09-30",
		history_from: "2026-09-30",
		next_day: "2026-11-01",
	};
	const raisedPlan = planDays("activities", raised, undefined, false, TODAY);
	assert.equal(raisedPlan.from, "2016-01-01");
	assert.equal(raisedPlan.floor, "2016-01-01");
	// A grant reaching back past what was delivered walks history down to its start.
	const late: DayCursor = {
		v: 2,
		floor: "2026-10-01",
		history_from: "2026-10-01",
		next_day: "2026-11-01",
	};
	const latePlan = planDays(
		"daily_metrics",
		late,
		{ since: "2026-09-01" },
		false,
		TODAY,
	);
	assert.equal(latePlan.floor, "2026-09-01");
	assert.equal(latePlan.history_from, "2026-10-01");
	assert.equal(latePlan.windows.at(-1)?.from, "2026-09-01");
});

test("readCursor keeps only a cursor of its own shape", () => {
	// A version 1 cursor migrates: what it delivered starts at its floor.
	assert.deepEqual(
		readCursor({ v: 1, floor: "2026-01-01", next_day: "2026-02-01" }, "activities"),
		{
			v: 2,
			floor: "2026-01-01",
			history_from: "2026-01-01",
			next_day: "2026-02-01",
		},
	);
	assert.deepEqual(
		readCursor({
			v: 2,
			floor: "2016-01-01",
			history_from: "2026-01-01",
			next_day: "2026-02-01",
		}, "activities"),
		{
			v: 2,
			floor: "2016-01-01",
			history_from: "2026-01-01",
			next_day: "2026-02-01",
		},
	);
	assert.equal(
		readCursor({
			v: 2,
			floor: "2026-01-01",
			history_from: "2025-01-01",
			next_day: "2026-02-01",
		}, "activities"),
		null,
	);
	assert.equal(
		readCursor({ v: 3, floor: "2026-01-01", next_day: "2026-02-01" }, "activities"),
		null,
	);
	assert.equal(
		readCursor({ v: 1, floor: "2026-03-01", next_day: "2026-02-01" }, "activities"),
		null,
	);
	assert.equal(
		readCursor({ v: 1, floor: "2026-02-30", next_day: "2026-03-01" }, "activities"),
		null,
	);
	assert.equal(readCursor("x", "activities"), null);
	// The day before an old start date was read and refused: it is not delivered, nor owed.
	assert.deepEqual(
		readCursor(
			{
				v: 2,
				floor: "2026-09-30",
				history_from: "2026-10-20",
				next_day: "2026-11-12",
				history_debt: [
					{ from: "2026-09-30", to: "2026-09-30" },
					{ from: "2026-09-30", to: "2026-10-04" },
				],
			},
			"daily_metrics",
		),
		{
			v: 3,
			floor: "2026-10-01",
			history_from: "2026-10-20",
			next_day: "2026-11-12",
			history_debt: [{ from: "2026-10-01", to: "2026-10-04" }],
		},
	);
});

test("windowsOf covers the days once, oldest first", () => {
	assert.deepEqual(windowsOf("2026-01-01", "2026-01-10", 4), [
		{ from: "2026-01-01", to: "2026-01-04" },
		{ from: "2026-01-05", to: "2026-01-08" },
		{ from: "2026-01-09", to: "2026-01-10" },
	]);
	assert.deepEqual(windowsOf("2026-01-02", "2026-01-01", 4), []);
});

test("paths name COROS's own query parameters", () => {
	const window = { from: "2026-11-01", to: "2026-11-28" };
	assert.equal(
		activitiesPath(window, 2),
		"/activity/query?size=50&pageNumber=2&startDay=20261101&endDay=20261128",
	);
	assert.equal(
		dayDetailPath(window),
		"/analyse/dayDetail/query?startDay=20261101&endDay=20261128",
	);
	assert.equal(
		schedulePath(window),
		"/training/schedule/query?startDate=20261101&endDate=20261128",
	);
});

// ── Collect ────────────────────────────────────────────────────────────────
const EVERY = {
	profile: undefined,
	activities: undefined,
	daily_metrics: undefined,
	planned_workouts: undefined,
};

test("collect: a first run delivers every stream and a cursor for each day stream", async () => {
	const { page, paths } = fakePage(corosApi());
	const { ctx, messages, records } = context(page, EVERY);
	await collectCorosBrowser(ctx, FAST, NOW);
	assert.deepEqual(idsOf(records, "profile"), ["472000000000000101"]);
	assert.deepEqual(idsOf(records, "activities"), [
		"476000000000000201",
		"476000000000000203",
		"476000000000000202",
	]);
	assert.deepEqual(idsOf(records, "daily_metrics"), [
		"2026-11-07",
		"2026-11-08",
		"2026-11-09",
	]);
	assert.deepEqual(idsOf(records, "planned_workouts"), [
		"2026-11-08::3",
		"2026-11-12::4",
	]);
	assert.deepEqual(skipsOf(messages), []);
	assert.deepEqual(statesOf(messages), {
		activities: {
			v: 2,
			floor: "2016-01-01",
			history_from: "2016-01-01",
			next_day: "2026-11-12",
			account: ACCOUNT,
		},
		daily_metrics: {
			v: 3,
			floor: "2016-01-01",
			history_from: "2016-01-01",
			next_day: "2026-11-12",
			last_whole_walk: TODAY,
			account: ACCOUNT,
		},
		planned_workouts: {
			v: 3,
			floor: "2016-01-01",
			history_from: "2016-01-01",
			next_day: "2026-12-09",
			account: ACCOUNT,
			planned: { [ACCOUNT]: ["2026-11-08::3", "2026-11-12::4"] },
		},
	});
	assert.equal(paths[0], "/account/query");
	// Only the five read endpoints, never a write.
	assert.ok(
		paths.every(
			(p) =>
				p === "/account/query" ||
				p === "/dashboard/query" ||
				p.startsWith("/activity/query?") ||
				p.startsWith("/analyse/dayDetail/query?") ||
				p.startsWith("/training/schedule/query?"),
		),
	);
	assert.ok(paths.some((p) => p.startsWith("/activity/query")));
	assert.ok(paths.some((p) => p.startsWith("/analyse/dayDetail/query")));
	assert.ok(paths.some((p) => p.startsWith("/training/schedule/query")));
});

test("collect: a resumed run reads from the overlap before its cursor only", async () => {
	const { page, paths } = fakePage(corosApi());
	const state = {
		activities: { v: 1, floor: "2016-01-01", next_day: "2026-11-09" },
	};
	const { ctx, records } = context(page, { activities: undefined }, state);
	await collectCorosBrowser(ctx, FAST, NOW);
	assert.deepEqual(
		paths.filter((p) => p.startsWith("/activity/query")),
		["/activity/query?size=50&pageNumber=1&startDay=20261010&endDay=20261111"],
	);
	// The strength session on 20 October is before the overlap.
	assert.deepEqual(idsOf(records, "activities"), [
		"476000000000000203",
		"476000000000000202",
		"476000000000000201",
	]);
});

test("collect: a full page of activities reads the next page of the window", async () => {
	const data = fixtureData();
	const base = data.activities[1] as Record<string, unknown>;
	data.activities = Array.from({ length: 51 }, (_, i) => ({
		...base,
		labelId: `47600000000000${String(1000 + i)}`,
		startTime: 1794151800 - i * 60,
	}));
	const { page, paths } = fakePage(corosApi(data));
	const state = {
		activities: { v: 1, floor: "2016-01-01", next_day: "2026-11-09" },
	};
	const { ctx, records } = context(page, { activities: undefined }, state);
	await collectCorosBrowser(ctx, FAST, NOW);
	assert.equal(idsOf(records, "activities").length, 51);
	assert.ok(paths.some((p) => p.includes("pageNumber=2")));
});

test("collect: a page count COROS does not give: a full page still reads the next page", async () => {
	const data = fixtureData();
	const base = data.activities[1] as Record<string, unknown>;
	data.activities = Array.from({ length: 51 }, (_, i) => ({
		...base,
		labelId: `47600000000000${String(1000 + i)}`,
		startTime: 1794151800 - i * 60,
	}));
	const api = corosApi(data);
	const { page, paths } = fakePage((path) => {
		const answer = api(path);
		if (!path.startsWith("/activity/query")) return answer;
		const body = JSON.parse(answer.body) as { data: Record<string, unknown> };
		delete body.data.totalPage;
		return { ...answer, body: JSON.stringify(body) };
	});
	const state = {
		activities: { v: 1, floor: "2016-01-01", next_day: "2026-11-09" },
	};
	const { ctx, records } = context(page, { activities: undefined }, state);
	await collectCorosBrowser(ctx, FAST, NOW);
	assert.equal(idsOf(records, "activities").length, 51);
	assert.ok(paths.some((p) => p.includes("pageNumber=2")));
});

test("collect: a server that caps the page below the size asked still reads every page it counts", async () => {
	const data = fixtureData();
	const base = data.activities[1] as Record<string, unknown>;
	data.activities = Array.from({ length: 45 }, (_, i) => ({
		...base,
		labelId: `47600000000000${String(1000 + i)}`,
		startTime: 1794151800 - i * 60,
	}));
	const api = corosApi(data);
	// Pages of 20, whatever size was asked.
	const { page, paths } = fakePage((path) => {
		if (!path.startsWith("/activity/query")) return api(path);
		const pageNumber = Number(
			new URL(path, "https://x").searchParams.get("pageNumber"),
		);
		const capped = api(path.replace("size=50", "size=20"));
		const body = JSON.parse(capped.body) as { data: Record<string, unknown> };
		body.data.pageNumber = pageNumber;
		return { ...capped, body: JSON.stringify(body) };
	});
	const state = {
		activities: { v: 1, floor: "2016-01-01", next_day: "2026-11-09" },
	};
	const { ctx, records } = context(page, { activities: undefined }, state);
	await collectCorosBrowser(ctx, FAST, NOW);
	assert.equal(idsOf(records, "activities").length, 45);
	assert.equal(paths.filter((p) => p.startsWith("/activity/query")).length, 3);
});

test("collect: activities at or after the grant's end are left out and the cursor stops before them", async () => {
	const { page } = fakePage(corosApi());
	const { ctx, messages, records } = context(page, {
		activities: { until: "2026-11-09T00:00:00Z" },
	});
	await collectCorosBrowser(ctx, FAST, NOW);
	// 203 starts 2026-11-09T01:10Z, after the end; 202 and 201 before it.
	assert.deepEqual(idsOf(records, "activities"), [
		"476000000000000201",
		"476000000000000202",
	]);
	assert.deepEqual(skipsOf(messages), []);
	// The cursor is saved, and only up to the local day of the first activity left out.
	assert.deepEqual(statesOf(messages), {
		activities: {
			v: 2,
			floor: "2016-01-01",
			history_from: "2016-01-01",
			next_day: "2026-11-08",
			account: ACCOUNT,
		},
	});
});

test("collect: a dashboard COROS answers with an unknown code still emits the profile, heart rate empty", async () => {
	const { page } = fakePage(
		corosApi(fixtureData(), (_data, path) =>
			path.startsWith("/dashboard/query") ? coded("9999") : undefined,
		),
	);
	const { ctx, messages, records } = context(page, { profile: undefined });
	await collectCorosBrowser(ctx, FAST, NOW);
	assert.deepEqual(idsOf(records, "profile"), ["472000000000000101"]);
	const profile = records.find((r) => r.stream === "profile")?.data;
	assert.equal(profile?.resting_heart_rate_bpm, null);
	assert.deepEqual(skipsOf(messages), []);
});

test("collect: a dashboard outage skips the profile rather than emptying its heart rate", async () => {
	const { page } = fakePage(
		corosApi(fixtureData(), (_data, path) =>
			path.startsWith("/dashboard/query")
				? { status: 503, contentType: "text/html", body: "" }
				: undefined,
		),
	);
	const { ctx, messages, records } = context(page, { profile: undefined });
	await collectCorosBrowser(ctx, FAST, NOW);
	assert.deepEqual(idsOf(records, "profile"), []);
	assert.deepEqual(skipsOf(messages)[0]?.slice(0, 2), [
		"profile",
		"collection_interrupted",
	]);
});

test("collect: a sign-in that is still expired after the one reload stops with sign_in_required", async () => {
	const { page, gotos } = fakePage(
		corosApi(fixtureData(), (_data, path) =>
			path.startsWith("/dashboard/query") ? coded("1019") : undefined,
		),
	);
	const { ctx, messages, records } = context(page, { profile: undefined });
	await collectCorosBrowser(ctx, FAST, NOW);
	assert.deepEqual(gotos, ["https://t.coros.com/"]);
	assert.deepEqual(idsOf(records, "profile"), []);
	assert.deepEqual(skipsOf(messages)[0]?.slice(0, 2), [
		"profile",
		"sign_in_required",
	]);
});

test("collect: an expired session reloads the app once and goes on", async () => {
	let expired = 1;
	const { page, gotos } = fakePage(
		corosApi(fixtureData(), (_data, path) => {
			if (path.startsWith("/dashboard/query") && expired > 0) {
				expired -= 1;
				return coded("1019");
			}
			return undefined;
		}),
	);
	const { ctx, messages, records } = context(page, { profile: undefined });
	await collectCorosBrowser(ctx, FAST, NOW);
	assert.deepEqual(gotos, ["https://t.coros.com/"]);
	assert.deepEqual(idsOf(records, "profile"), ["472000000000000101"]);
	assert.deepEqual(skipsOf(messages), []);
});

test("collect: a lost session stops every stream with sign_in_required and keeps cursors", async () => {
	const { page } = fakePage(() => coded("ACCESS_TOKEN_IS_INVALID"));
	const state = {
		daily_metrics: { v: 1, floor: "2026-05-14", next_day: "2026-11-01" },
	};
	const { ctx, messages, records } = context(page, EVERY, state);
	await collectCorosBrowser(ctx, FAST, NOW);
	assert.equal(records.length, 0);
	const skips = skipsOf(messages);
	assert.equal(skips.length, 4);
	for (const [, reason, hint] of skips) {
		assert.equal(reason, "sign_in_required");
		assert.deepEqual(hint, { action: "refresh_credentials", retryable: false });
	}
	assert.deepEqual(statesOf(messages), {});
});

test("collect: an outage partway keeps what was read and moves the cursor only over it", async () => {
	const { page } = fakePage(
		corosApi(fixtureData(), (_data, path) =>
			path.includes("startDay=20261012")
				? { status: 503, contentType: "text/html", body: "" }
				: undefined,
		),
	);
	const { ctx, messages, records } = context(page, {
		daily_metrics: { since: "2026-10-12" },
	});
	await collectCorosBrowser(ctx, FAST, NOW);
	// The newest window (15 October to 11 November) is read first; the history window
	// below it (12 to 14 October) fails, so the walk resumes at 15 October.
	assert.deepEqual(idsOf(records, "daily_metrics"), [
		"2026-11-07",
		"2026-11-08",
		"2026-11-09",
	]);
	assert.deepEqual(skipsOf(messages), [
		[
			"daily_metrics",
			"collection_interrupted",
			{ action: "retry_by_runtime", retryable: true },
		],
	]);
	assert.deepEqual(statesOf(messages), {
		daily_metrics: {
			v: 3,
			floor: "2026-10-12",
			history_from: "2026-10-15",
			next_day: "2026-11-12",
			account: ACCOUNT,
		},
	});
});

const SHAPE_CHANGED = [
	"source_unreadable",
	{ action: "retry_on_connector_upgrade", retryable: false },
];

test("collect: a window whose every row is bad skips and keeps the cursor before it", async () => {
	const data = fixtureData();
	data.days = [{ happenDay: "20261108.5" }, { happenDay: "20261109.5" }];
	const { page } = fakePage(corosApi(data));
	const { ctx, messages, records } = context(page, {
		daily_metrics: undefined,
	});
	await collectCorosBrowser(ctx, FAST, NOW);
	assert.equal(records.length, 0);
	assert.deepEqual(skipsOf(messages), [["daily_metrics", ...SHAPE_CHANGED]]);
	assert.ok(messages.some((m) => m.type === "PROGRESS" && m.count === 2));
	// The bad rows sit in the newest window, read first: nothing advances past it.
	assert.deepEqual(statesOf(messages), {});
});

test("collect: a renamed activity id field skips activities and keeps that history to reread", async () => {
	const data = fixtureData();
	data.activities = data.activities.map((row) => {
		const { labelId, ...rest } = row as Record<string, unknown>;
		return { ...rest, labelID: labelId };
	});
	const { page } = fakePage(corosApi(data));
	const { ctx, messages, records } = context(page, { activities: undefined });
	await collectCorosBrowser(ctx, FAST, NOW);
	assert.deepEqual(idsOf(records, "activities"), []);
	assert.deepEqual(skipsOf(messages), [["activities", ...SHAPE_CHANGED]]);
	const cursor = statesOf(messages).activities as { next_day: string };
	assert.ok(cursor.next_day < "2026-11-01", cursor.next_day);
});

test("collect: one unreadable row among good ones is said, and its window is owed, while the walk goes on", async () => {
	const data = fixtureData();
	const base = data.activities[1] as Record<string, unknown>;
	data.activities.push({ ...base, labelId: "476000000000000299", avgHr: 900 });
	const { page } = fakePage(corosApi(data));
	const { ctx, messages, records } = context(page, { activities: undefined });
	await collectCorosBrowser(ctx, FAST, NOW);
	assert.equal(idsOf(records, "activities").length, 3);
	const progress = messages.find((m) => m.type === "PROGRESS");
	assert.equal(progress?.type === "PROGRESS" && progress.count, 1);
	assert.deepEqual(skipsOf(messages), [["activities", ...RETRY_LATER]]);
	assert.deepEqual(statesOf(messages).activities, {
		v: 2,
		floor: "2016-01-01",
		history_from: "2016-01-01",
		next_day: "2026-11-12",
		account: ACCOUNT,
		history_debt: [{ from: "2026-11-04", to: "2026-11-11" }],
	});
});

test("collect: the next sync rereads a corrected row and owes nothing", async () => {
	const data = fixtureData();
	const activity = data.activities[1] as Record<string, unknown>;
	const id = "476000000000000299";
	data.activities.push({ ...activity, labelId: id, avgHr: 900 });
	const { page } = fakePage(corosApi(data));
	const first = context(page, { activities: undefined });
	await collectCorosBrowser(first.ctx, FAST, NOW);
	assert.ok(!idsOf(first.records, "activities").includes(id));
	assert.ok(first.messages.some((m) => m.type === "PROGRESS" && m.count === 1));
	const saved = statesOf(first.messages);
	assert.deepEqual(saved.activities, {
		v: 2,
		floor: "2016-01-01",
		history_from: "2016-01-01",
		next_day: "2026-11-12",
		account: ACCOUNT,
		history_debt: [{ from: "2026-11-04", to: "2026-11-11" }],
	});

	data.activities[data.activities.length - 1] = { ...activity, labelId: id };
	const second = context(page, { activities: undefined }, saved);
	await collectCorosBrowser(second.ctx, FAST, new Date("2026-11-11T18:00:00Z"));
	assert.ok(idsOf(second.records, "activities").includes(id));
	assert.ok(
		!second.messages.some((m) => m.type === "PROGRESS" && m.count === 1),
	);
	assert.deepEqual(skipsOf(second.messages), []);
	assert.equal(
		(statesOf(second.messages).activities as DayCursor).history_debt,
		undefined,
	);
});

test("collect: an unreadable activity is found once readable, months after the overlap passed it", async () => {
	const data = fixtureData();
	const activity = data.activities[1] as Record<string, unknown>;
	const id = "476000000000000299";
	data.activities.push({ ...activity, labelId: id, avgHr: 900 });
	const { page } = fakePage(corosApi(data));
	let state: Record<string, unknown> = {};
	for (const now of [
		"2026-11-10T18:00:00Z",
		"2026-11-11T18:00:00Z",
		"2027-02-11T18:00:00Z",
	]) {
		const run = context(page, { activities: undefined }, state);
		await collectCorosBrowser(run.ctx, FAST, new Date(now));
		assert.deepEqual(skipsOf(run.messages), [["activities", ...RETRY_LATER]]);
		state = statesOf(run.messages);
		const { history_debt } = state.activities as DayCursor;
		assert.equal(history_debt?.length, 1, `${now}: one window, not one a run`);
	}
	data.activities[data.activities.length - 1] = { ...activity, labelId: id };
	const last = context(page, { activities: undefined }, state);
	await collectCorosBrowser(last.ctx, FAST, new Date("2027-02-12T18:00:00Z"));
	assert.ok(idsOf(last.records, "activities").includes(id));
	assert.deepEqual(skipsOf(last.messages), []);
});

test("collect: a planned workout moved to another day, or taken off the calendar, is deleted under its old day", async () => {
	const data = fixtureData();
	const { page } = fakePage(corosApi(data));
	const first = context(page, { planned_workouts: undefined });
	await collectCorosBrowser(first.ctx, FAST, NOW);
	assert.deepEqual(
		(statesOf(first.messages).planned_workouts as DayCursor).planned,
		{ [ACCOUNT]: ["2026-11-08::3", "2026-11-12::4"] },
	);
	const deletes = (run: typeof first) =>
		run.records.filter((r) => r.data.deleted === true).map((r) => r.data);
	assert.deepEqual(deletes(first), []);

	// One moved a day, the other removed.
	data.schedule.entities = data.schedule.entities.flatMap((row) => {
		const entity = row as Record<string, unknown>;
		if (String(entity.happenDay) === "20261112") return [];
		return String(entity.happenDay) === "20261108"
			? [{ ...entity, happenDay: 20261109 }]
			: [entity];
	});
	const second = context(
		page,
		{ planned_workouts: undefined },
		statesOf(first.messages),
	);
	await collectCorosBrowser(second.ctx, FAST, NOW);
	assert.ok(
		idsOf(second.records, "planned_workouts").includes("2026-11-09::3"),
	);
	assert.deepEqual(deletes(second), [], "one read may have been cut short");
	assert.ok(
		progressOf(second).includes(
			"COROS no longer lists 2 planned workout(s) saved before. They stay until a sync on a later day does not find them either.",
		),
	);
	const third = context(
		page,
		{ planned_workouts: undefined },
		statesOf(second.messages),
	);
	await collectCorosBrowser(third.ctx, FAST, onDay(addDays(TODAY, 1)));
	assert.deepEqual(deletes(third), [
		{ id: "2026-11-08::3", date: "2026-11-08", deleted: true },
		{ id: "2026-11-12::4", date: "2026-11-12", deleted: true },
	]);
	const fourth = context(
		page,
		{ planned_workouts: undefined },
		statesOf(third.messages),
	);
	await collectCorosBrowser(fourth.ctx, FAST, onDay(addDays(TODAY, 2)));
	assert.deepEqual(deletes(fourth), []);
});

test("collect: days with an unreadable calendar row delete nothing", async () => {
	const data = fixtureData();
	const { page } = fakePage(corosApi(data));
	const first = context(page, { planned_workouts: undefined });
	await collectCorosBrowser(first.ctx, FAST, NOW);
	data.schedule.entities = data.schedule.entities.map((row) =>
		String((row as Record<string, unknown>).happenDay) === "20261108"
			? { ...(row as Record<string, unknown>), idInPlan: null }
			: row,
	);
	const second = context(
		page,
		{ planned_workouts: undefined },
		statesOf(first.messages),
	);
	await collectCorosBrowser(second.ctx, FAST, NOW);
	assert.ok(!second.records.some((r) => r.data.deleted === true));
	assert.ok(
		(statesOf(second.messages).planned_workouts as DayCursor).planned?.[
			ACCOUNT
		]?.includes("2026-11-08::3"),
	);
});

/** A calendar entry and the workout it points at, as the fixture's one on 12 November. */
function plannedOn(
	data: ReturnType<typeof fixtureData>,
	day: string,
	inPlan: number,
) {
	const row = data.schedule.entities.at(-1) as Record<string, unknown>;
	return {
		...row,
		happenDay: Number(day.replaceAll("-", "")),
		idInPlan: inPlan,
	};
}
const PLANNED = { planned_workouts: undefined };
const deletedIds = (run: ReturnType<typeof context>) =>
	run.records.filter((r) => r.data.deleted === true).map((r) => r.data.id);
const onDay = (day: string) => new Date(`${day}T18:00:00.000Z`);
const progressOf = (run: ReturnType<typeof context>) =>
	run.messages.flatMap((m) => (m.type === "PROGRESS" ? [m.message] : []));

/** A first run over the fixture calendar, then one per answer or change, each on its own day. */
async function plannedRuns(
	steps: Array<{
		day?: string;
		change?: (data: ReturnType<typeof fixtureData>) => void;
		answer?: (path: string) => Answer | undefined;
	}>,
) {
	const data = fixtureData();
	let answer: (path: string) => Answer | undefined = () => undefined;
	const { page, paths } = fakePage(
		corosApi(data, (_data, path) => answer(path)),
	);
	const runs: Array<ReturnType<typeof context>> = [];
	let state: Record<string, unknown> = {};
	for (const [n, step] of ([{}, ...steps] as typeof steps).entries()) {
		step.change?.(data);
		answer = step.answer ?? (() => undefined);
		const run = context(page, PLANNED, state);
		await collectCorosBrowser(
			run.ctx,
			FAST,
			onDay(step.day ?? addDays(TODAY, n)),
		);
		state = { ...state, ...statesOf(run.messages) };
		runs.push(run);
	}
	return { runs, state, paths };
}
const calendarAnswer = (body: unknown) => (path: string) =>
	path.startsWith("/training/schedule/query")
		? {
				status: 200,
				contentType: "application/json",
				body: JSON.stringify({ result: "0000", message: "OK", data: body }),
			}
		: undefined;

for (const [name, body, said] of [
	[
		"renames the list of entries",
		{ entries: fixtureData().schedule.entities, programs: [{ idInPlan: 3 }] },
		"skip",
	],
	["nulls the list of entries", { entities: null, programs: [{}] }, "skip"],
	["holds nothing at all", {}, "progress"],
] as const) {
	test(`collect: a calendar answer that ${name} deletes no planned workout and says so`, async () => {
		const { runs } = await plannedRuns([
			{ answer: calendarAnswer(body) },
			{ change: (data) => void data.schedule.entities.shift() },
			{},
		]);
		const [, changed, next, last] = runs;
		assert.ok(changed && next && last);
		assert.deepEqual(deletedIds(changed), []);
		if (said === "skip") {
			assert.equal(skipsOf(changed.messages).length, 1);
		} else {
			assert.deepEqual(progressOf(changed), [
				"COROS answered with an empty training calendar. 2 planned workout(s) saved before were kept.",
			]);
		}
		// The ids were kept: once the calendar is itself again, what left it is deleted.
		assert.deepEqual(deletedIds(next), []);
		assert.deepEqual(deletedIds(last), ["2026-11-08::3"]);
	});
}

test("collect: a calendar cut to fewer rows deletes nothing unless the next read lacks the same workout", async () => {
	const full = fixtureData().schedule.entities;
	const cut = (data: ReturnType<typeof fixtureData>) => {
		data.schedule.entities = full.slice(0, 1);
	};
	const whole = (data: ReturnType<typeof fixtureData>) => {
		data.schedule.entities = full;
	};
	const { runs } = await plannedRuns([
		{ change: cut },
		{ change: whole },
		{ change: cut },
		{},
	]);
	assert.deepEqual(runs.slice(0, 4).flatMap(deletedIds), []);
	assert.deepEqual(deletedIds(runs[4] as (typeof runs)[0]), ["2026-11-12::4"]);
});

test("collect: a planned workout found again by a sync that did not finish counts as found", async () => {
	const full = fixtureData().schedule.entities;
	const { runs } = await plannedRuns([
		{
			day: TODAY,
			change: (data) => void data.schedule.entities.splice(1),
		},
		{
			day: TODAY,
			change: (data) => void data.schedule.entities.push(...full.slice(1)),
			answer: (path) =>
				path.includes("startDate=20261201")
					? { status: 503, contentType: "text/html", body: "" }
					: undefined,
		},
		{ change: (data) => void data.schedule.entities.splice(1) },
		{},
	]);
	const [, , found, missing, missingTwice] = runs;
	assert.ok(found && missing && missingTwice);
	assert.ok(idsOf(found.records, "planned_workouts").includes("2026-11-12::4"));
	assert.equal(skipsOf(found.messages).length, 1);
	assert.deepEqual(deletedIds(missing), []);
	assert.deepEqual(deletedIds(missingTwice), ["2026-11-12::4"]);
});

test("collect: planned workouts kept from an empty calendar are checked once it lists one, weeks later", async () => {
	const { runs, state } = await plannedRuns([
		{ change: (data) => void data.schedule.entities.splice(0) },
		{ day: "2026-12-25" },
		{
			day: "2027-02-20",
			change: (data) =>
				void data.schedule.entities.push(
					plannedOn(fixtureData(), "2027-02-22", 9),
				),
		},
		{ day: "2027-02-21" },
	]);
	assert.deepEqual(runs.slice(0, 4).flatMap(deletedIds), []);
	assert.deepEqual(deletedIds(runs[4] as (typeof runs)[0]), [
		"2026-11-08::3",
		"2026-11-12::4",
	]);
	assert.deepEqual(
		Object.values((state.planned_workouts as DayCursor).planned ?? {}),
		[["2027-02-22::9"]],
	);
});

test("collect: another COROS account neither deletes the first one's planned workouts nor takes over its position", async () => {
	const first = fixtureData().account as Record<string, unknown>;
	const { runs, paths, state } = await plannedRuns([
		{
			change: (data) => {
				data.account = { ...first, userId: "472000000000000999" };
				data.schedule.entities = [plannedOn(data, "2026-11-14", 7)];
			},
		},
		{
			change: (data) => {
				data.account = first;
				data.schedule.entities = [plannedOn(data, "2026-11-12", 4)];
			},
		},
		{},
	]);
	assert.deepEqual(runs.slice(0, 3).flatMap(deletedIds), []);
	// The second account's own past is read down to the floor, and so is the first one's again.
	assert.equal(paths.filter((p) => p.includes("startDate=20160101")).length, 3);
	// Back in the first account, only its own workout that left the calendar is deleted.
	assert.deepEqual(deletedIds(runs[3] as (typeof runs)[0]), ["2026-11-08::3"]);
	assert.deepEqual((state.planned_workouts as DayCursor).planned, {
		[ACCOUNT]: ["2026-11-12::4"],
		"472000000000000999": ["2026-11-14::7"],
	});
});

test("collect: a planned workout that another COROS account still has is not deleted", async () => {
	const first = fixtureData().account as Record<string, unknown>;
	const full = fixtureData().schedule.entities;
	const as =
		(user: "first" | "second", rows: unknown[]) =>
		(data: ReturnType<typeof fixtureData>) => {
			data.account =
				user === "first" ? first : { ...first, userId: "472000000000000999" };
			data.schedule.entities = [...rows] as typeof full;
		};
	const later = plannedOn(fixtureData(), "2027-01-02", 9);
	const { runs } = await plannedRuns([
		{ change: as("second", full) },
		// Long enough for the second account's sync to read other days only.
		{ day: "2026-12-30", change: as("second", [later]) },
		{ day: "2026-12-31", change: as("second", [later]) },
		{ day: "2027-01-01", change: as("first", [full[0], later]) },
		{ day: "2027-01-02" },
		{ day: "2027-01-03" },
	]);
	// The second account's read on 30 December no longer listed it, nor did the next one.
	assert.deepEqual(runs.map(deletedIds), [[], [], [], [], [], [], []]);

	const near = await plannedRuns([
		{ change: as("second", full) },
		{ change: as("first", full.slice(0, 1)) },
		{},
		{ change: as("second", full.slice(0, 1)) },
		{},
	]);
	// Deleted only when the last account that had it no longer lists it either.
	assert.deepEqual(near.runs.map(deletedIds), [
		[],
		[],
		[],
		[],
		[],
		["2026-11-12::4"],
	]);
});

test("collect: two syncs on one day do not delete a planned workout", async () => {
	const { runs } = await plannedRuns([
		{ change: (data) => void data.schedule.entities.splice(1) },
		{ day: addDays(TODAY, 1) },
		{ day: addDays(TODAY, 2) },
	]);
	assert.deepEqual(runs.map(deletedIds), [[], [], [], ["2026-11-12::4"]]);
});

test("collect: a planned workout just before a narrower grant is deleted once the grant covers it", async () => {
	const data = fixtureData();
	const { page } = fakePage(corosApi(data));
	let state: Record<string, unknown> = {};
	const sync = async (n: number, scope?: Scope) => {
		const run = context(page, { planned_workouts: scope }, state);
		await collectCorosBrowser(run.ctx, FAST, onDay(addDays(TODAY, n)));
		state = { ...state, ...statesOf(run.messages) };
		return deletedIds(run);
	};
	await sync(0);
	data.schedule.entities.shift();
	const narrow = { since: "2026-11-09" };
	assert.deepEqual(await sync(1, narrow), []);
	assert.deepEqual(await sync(2, narrow), []);
	assert.deepEqual(await sync(3), []);
	assert.deepEqual(await sync(4), ["2026-11-08::3"]);
});

for (const pause of [1, 7, 8, 12, 20, 35, 90]) {
	test(`collect: planned workouts moved or added during ${pause} days without a sync are found`, async () => {
		const { runs } = await plannedRuns([
			{
				day: addDays(TODAY, pause),
				change: (data) => {
					data.schedule.entities = [
						data.schedule.entities[0],
						plannedOn(data, "2026-11-13", 8),
						plannedOn(data, "2026-11-14", 4),
					];
				},
			},
			// The calendar in use holds an entry in the days read: an empty one deletes nothing.
			{
				day: addDays(TODAY, pause + 1),
				change: (data) =>
					void data.schedule.entities.push(
						plannedOn(data, addDays(TODAY, pause + 2), 9),
					),
			},
		]);
		const after = runs[1] as (typeof runs)[0];
		assert.deepEqual(deletedIds(after), []);
		assert.deepEqual(deletedIds(runs[2] as (typeof runs)[0]), [
			"2026-11-12::4",
		]);
		for (const id of ["2026-11-13::8", "2026-11-14::4"])
			assert.ok(idsOf(after.records, "planned_workouts").includes(id));
		assert.deepEqual(skipsOf(after.messages), []);
	});
}

test("collect: daily metrics a watch synced late are found however long the next run waits", async () => {
	for (const next of ["2026-11-13", "2026-11-20", "2026-11-30", "2026-12-08"]) {
		const data = fixtureData();
		const template = data.days[0] as Record<string, unknown>;
		const { page } = fakePage(corosApi(data));
		const first = context(page, { daily_metrics: undefined });
		await collectCorosBrowser(first.ctx, FAST, NOW);
		// Offline from 22 October to 11 November; the app last ran on the 10th.
		const late = Array.from({ length: 21 }, (_, i) => addDays("2026-10-22", i));
		data.days = late.map((day) => ({
			...template,
			happenDay: Number(day.replaceAll("-", "")),
		}));
		const second = context(
			page,
			{ daily_metrics: undefined },
			statesOf(first.messages),
		);
		await collectCorosBrowser(second.ctx, FAST, onDay(next));
		assert.deepEqual(idsOf(second.records, "daily_metrics").sort(), late, next);
	}
});

test("collect: a moved workout keeps its old day until the days it moved to are read", async () => {
	const move = (data: ReturnType<typeof fixtureData>) => {
		data.schedule.entities = [
			data.schedule.entities[0],
			plannedOn(data, "2026-12-05", 4),
		];
	};
	const { runs } = await plannedRuns([
		{
			day: TODAY,
			change: move,
			// The second of the two newest windows, 1 to 8 December, does not load.
			answer: (path) =>
				path.includes("startDate=20261201")
					? { status: 503, contentType: "text/html", body: "" }
					: undefined,
		},
		{},
		{},
	]);
	assert.deepEqual(runs.slice(0, 3).flatMap(deletedIds), []);
	const last = runs[3] as (typeof runs)[0];
	assert.deepEqual(deletedIds(last), ["2026-11-12::4"]);
	assert.ok(
		idsOf((runs[2] as (typeof runs)[0]).records, "planned_workouts").includes(
			"2026-12-05::4",
		),
	);
});

test("collect: a workout moved beside an unreadable row is deleted under its old day once the row reads, weeks later", async () => {
	const { runs } = await plannedRuns([
		{
			change: (data) => {
				data.schedule.entities = [
					{ ...(data.schedule.entities[0] as object), idInPlan: null },
					plannedOn(data, "2026-11-14", 4),
				];
			},
		},
		{ day: "2026-12-20" },
		{
			day: "2027-01-20",
			change: (data) => {
				data.schedule.entities[0] = plannedOn(data, "2026-11-08", 3);
			},
		},
		{
			day: "2027-01-21",
			change: (data) =>
				void data.schedule.entities.push(plannedOn(data, "2027-01-22", 9)),
		},
	]);
	assert.deepEqual(runs.slice(0, 4).flatMap(deletedIds), []);
	assert.deepEqual(deletedIds(runs[4] as (typeof runs)[0]), ["2026-11-12::4"]);
	assert.deepEqual(skipsOf((runs[3] as (typeof runs)[0]).messages), []);
});

test("collect: the request budget stops the run with source_limit_reached", async () => {
	const { page } = fakePage(corosApi());
	const { ctx, messages } = context(page, EVERY);
	await collectCorosBrowser(ctx, { ...FAST, maxRequestsPerRun: 5 }, NOW);
	const skips = skipsOf(messages);
	assert.ok(skips.some(([, reason]) => reason === "source_limit_reached"));
	assert.deepEqual(skips.at(-1)?.slice(0, 2), [
		"planned_workouts",
		"source_limit_reached",
	]);
});

test("collect: retries an empty nonterminal page once without advancing the cursor", async () => {
	const data = fixtureData();
	const base = data.activities[1] as Record<string, unknown>;
	data.activities = Array.from({ length: 111 }, (_, i) => ({
		...base,
		labelId: `47600000000000${String(1000 + i)}`,
		startTime: 1794151800 - i * 60,
	}));
	data.emptyActivityPage = 2;
	const { page, paths } = fakePage(corosApi(data));
	const saved = {
		v: 2,
		floor: "2016-01-01",
		history_from: "2016-01-01",
		next_day: "2026-11-09",
	};
	const { ctx, messages, records } = context(
		page,
		{ activities: undefined },
		{ activities: saved },
	);
	await collectCorosBrowser(ctx, FAST, NOW);
	assert.equal(paths.filter((p) => p.includes("pageNumber=2")).length, 2);
	assert.ok(
		skipsOf(messages).some(
			([stream, reason]) =>
				stream === "activities" && reason === "collection_interrupted",
		),
	);
	assert.deepEqual(idsOf(records, "activities"), []);
	assert.deepEqual(statesOf(messages).activities, {
		...saved,
		account: ACCOUNT,
	});
});

test("collect: a shorter total on the retry cannot hide a later activity page", async () => {
	const data = fixtureData();
	const base = data.activities[1] as Record<string, unknown>;
	data.activities = Array.from({ length: 111 }, (_, i) => ({
		...base,
		labelId: `47600000000000${String(1000 + i)}`,
		startTime: 1794151800 - i * 60,
	}));
	let pageTwoReads = 0;
	const api = corosApi(data, (_data, path) => {
		const url = new URL(path, "https://teamapi.coros.com");
		if (
			url.pathname !== "/activity/query" ||
			url.searchParams.get("pageNumber") !== "2"
		)
			return;
		pageTwoReads += 1;
		return {
			status: 200,
			contentType: "application/json",
			body: JSON.stringify({
				result: "0000",
				data: {
					pageNumber: 2,
					totalPage: pageTwoReads === 1 ? 3 : 2,
					dataList: pageTwoReads === 1 ? [] : data.activities.slice(50, 100),
				},
			}),
		};
	});
	const { page, paths } = fakePage(api);
	const saved = { v: 1, floor: "2016-01-01", next_day: "2026-11-09" };
	const { ctx, records, messages } = context(
		page,
		{ activities: undefined },
		{ activities: saved },
	);
	await collectCorosBrowser(ctx, FAST, NOW);
	assert.equal(pageTwoReads, 2);
	assert.ok(paths.some((path) => path.includes("pageNumber=3")));
	assert.equal(idsOf(records, "activities").length, 111);
	assert.deepEqual(skipsOf(messages), []);
});

for (const totalPage of [2, 1, undefined]) {
	test(`collect: an advertised empty final page with total ${String(totalPage)} retries and holds progress`, async () => {
		const data = fixtureData();
		const base = data.activities[1] as Record<string, unknown>;
		data.activities = Array.from({ length: 51 }, (_, i) => ({
			...base,
			labelId: `47600000000000${String(1000 + i)}`,
			startTime: 1794151800 - i * 60,
		}));
		const api = corosApi(data, (_data, path) => {
			if (
				!path.startsWith("/activity/query?") ||
				!path.includes("pageNumber=2")
			)
				return;
			return {
				status: 200,
				contentType: "application/json",
				body: JSON.stringify({
					result: "0000",
					data: { pageNumber: 2, totalPage, dataList: [] },
				}),
			};
		});
		const { page, paths } = fakePage(api);
		const saved = {
			v: 2,
			floor: "2016-01-01",
			history_from: "2016-01-01",
			next_day: "2026-11-09",
		};
		const { ctx, messages, records } = context(
			page,
			{ activities: undefined },
			{ activities: saved },
		);
		await collectCorosBrowser(ctx, FAST, NOW);
		assert.equal(
			paths.filter((path) => path.includes("pageNumber=2")).length,
			2,
			String(totalPage),
		);
		assert.deepEqual(skipsOf(messages), [
			[
				"activities",
				"collection_interrupted",
				{ action: "retry_by_runtime", retryable: true },
			],
		]);
		assert.deepEqual(idsOf(records, "activities"), []);
		assert.deepEqual(statesOf(messages).activities, {
			...saved,
			account: ACCOUNT,
		});
	});
}

for (const [rowCount, omitTotal] of [
	[0, false],
	[0, true],
	[50, true],
] as const) {
	test(`collect: unadvertised empty page with ${rowCount} rows and omitted total=${omitTotal} is terminal`, async () => {
		const data = fixtureData();
		const base = data.activities[1] as Record<string, unknown>;
		data.activities = Array.from({ length: rowCount }, (_, i) => ({
			...base,
			labelId: `47600000000000${String(1000 + i)}`,
			startTime: 1794151800 - i * 60,
		}));
		const api = corosApi(data);
		const { page, paths } = fakePage((path) => {
			const answer = api(path);
			if (!omitTotal || !path.startsWith("/activity/query?")) return answer;
			const body = JSON.parse(answer.body) as { data: Record<string, unknown> };
			delete body.data.totalPage;
			return { ...answer, body: JSON.stringify(body) };
		});
		const { ctx, messages, records } = context(
			page,
			{ activities: undefined },
			{ activities: { v: 1, floor: "2016-01-01", next_day: "2026-11-09" } },
		);
		await collectCorosBrowser(ctx, FAST, NOW);
		assert.equal(
			paths.filter((path) => path.startsWith("/activity/query?")).length,
			rowCount === 0 ? 1 : 2,
		);
		assert.deepEqual(skipsOf(messages), []);
		assert.equal(idsOf(records, "activities").length, rowCount);
		assert.deepEqual(statesOf(messages).activities, {
			v: 2,
			floor: "2016-01-01",
			history_from: "2016-01-01",
			next_day: "2026-11-12",
			account: ACCOUNT,
		});
	});
}

test("collect: a cut daily-metrics history walk reads newest first, skips, and resumes", async () => {
	const { page, paths } = fakePage(corosApi());
	const first = context(page, { daily_metrics: undefined });
	// The account probe, the newest window and two empty history windows fit the budget;
	// the next history window is cut.
	await collectCorosBrowser(first.ctx, { ...FAST, maxRequestsPerRun: 4 }, NOW);
	assert.deepEqual(
		paths.filter((p) => p.startsWith("/analyse/dayDetail/query")),
		[
			"/analyse/dayDetail/query?startDay=20261015&endDay=20261111",
			"/analyse/dayDetail/query?startDay=20260917&endDay=20261014",
			"/analyse/dayDetail/query?startDay=20260820&endDay=20260916",
		],
	);
	// The newest days were delivered even though the history walk is incomplete, and the
	// empty history windows advanced it instead of stopping it.
	assert.deepEqual(idsOf(first.records, "daily_metrics"), [
		"2026-11-07",
		"2026-11-08",
		"2026-11-09",
	]);
	assert.deepEqual(skipsOf(first.messages), [
		[
			"daily_metrics",
			"coros_browser_history_deferred",
			{ action: "retry_by_runtime", retryable: true },
		],
	]);
	assert.deepEqual(statesOf(first.messages).daily_metrics, {
		v: 3,
		floor: "2016-01-01",
		history_from: "2026-08-20",
		next_day: "2026-11-12",
		account: ACCOUNT,
	});
	// The next run reads the newest window again, then resumes at the first unread day
	// (19 August 2026) and walks the empty years down to the floor.
	const second = context(
		page,
		{ daily_metrics: undefined },
		statesOf(first.messages),
	);
	const before = paths.length;
	await collectCorosBrowser(second.ctx, FAST, NOW);
	const resumed = paths
		.slice(before)
		.filter((p) => p.startsWith("/analyse/dayDetail/query"));
	assert.equal(
		resumed[0],
		"/analyse/dayDetail/query?startDay=20261015&endDay=20261111",
	);
	assert.equal(
		resumed[1],
		"/analyse/dayDetail/query?startDay=20260723&endDay=20260819",
	);
	assert.ok(resumed.some((p) => p.includes("startDay=20160101")));
	assert.deepEqual(skipsOf(second.messages), []);
	assert.deepEqual(statesOf(second.messages).daily_metrics, {
		v: 3,
		floor: "2016-01-01",
		history_from: "2016-01-01",
		next_day: "2026-11-12",
		last_whole_walk: TODAY,
		account: ACCOUNT,
	});
});

for (const [stream, maxRequestsPerRun] of [
	["activities", 10],
	["daily_metrics", 40],
	["planned_workouts", 40],
] as const) {
	test(`collect: a ${stream} history longer than one run allows is read to its first day by the runs after it`, async () => {
		const { page, paths } = fakePage(corosApi());
		let state: Record<string, unknown> = {};
		const reasons: unknown[] = [];
		for (let runs = 0; runs < 10; runs += 1) {
			const run = context(page, { [stream]: undefined }, state);
			await collectCorosBrowser(run.ctx, { ...FAST, maxRequestsPerRun }, NOW);
			state = { ...state, ...statesOf(run.messages) };
			const skips = skipsOf(run.messages);
			if (skips.length === 0) break;
			reasons.push(...skips.map(([, reason]) => reason));
		}
		assert.ok(reasons.length > 0 && reasons.length < 10, `${reasons.length}`);
		// The phone app keeps the position only for a reason with this ending.
		assert.ok(reasons.every((r) => r === "coros_browser_history_deferred"));
		const saved = state[stream] as DayCursor;
		assert.equal(saved.history_from, "2016-01-01");
		assert.ok(saved.next_day >= "2026-11-12");
		assert.ok(paths.some((path) => path.includes("20160101")));
	});
}

test("collect: a failed history window resumes at its first unread day", async () => {
	const { page, paths } = fakePage(
		corosApi(fixtureData(), (_data, path) =>
			path.includes("startDay=20260820")
				? { status: 503, contentType: "text/html", body: "" }
				: undefined,
		),
	);
	const first = context(page, { daily_metrics: undefined });
	await collectCorosBrowser(first.ctx, FAST, NOW);
	assert.deepEqual(idsOf(first.records, "daily_metrics"), [
		"2026-11-07",
		"2026-11-08",
		"2026-11-09",
	]);
	assert.deepEqual(skipsOf(first.messages), [
		[
			"daily_metrics",
			"collection_interrupted",
			{ action: "retry_by_runtime", retryable: true },
		],
	]);
	assert.deepEqual(statesOf(first.messages).daily_metrics, {
		v: 3,
		floor: "2016-01-01",
		history_from: "2026-09-17",
		next_day: "2026-11-12",
		account: ACCOUNT,
	});
	const second = context(
		page,
		{ daily_metrics: undefined },
		statesOf(first.messages),
	);
	const before = paths.length;
	await collectCorosBrowser(second.ctx, { ...FAST, maxRequestsPerRun: 3 }, NOW);
	assert.deepEqual(
		paths.slice(before).filter((p) => p.startsWith("/analyse/dayDetail/query")),
		[
			"/analyse/dayDetail/query?startDay=20261015&endDay=20261111",
			"/analyse/dayDetail/query?startDay=20260820&endDay=20260916",
		],
	);
});

/** One good day and one unreadable day inside the same older window (20 Aug to 16 Sep 2026). */
function oldWindowWithBadRow() {
	const data = fixtureData();
	const template = data.days[0] as Record<string, unknown>;
	data.days.push(
		{ ...template, happenDay: "20260901" },
		{ ...template, happenDay: "20260902.5" },
	);
	return data;
}

const savedDaily = (messages: Parameters<typeof statesOf>[0]) =>
	statesOf(messages).daily_metrics as DayCursor;
const owedSeptember = { from: "2026-08-20", to: "2026-09-16" };

test("collect: one malformed history read is owed and repaired on the next run", async () => {
	const data = oldWindowWithBadRow();
	const { page } = fakePage(corosApi(data));
	const first = context(page, { daily_metrics: undefined });
	await collectCorosBrowser(first.ctx, FAST, NOW);
	assert.ok(idsOf(first.records, "daily_metrics").includes("2026-09-01"));
	assert.equal(skipsOf(first.messages)[0]?.[1], "collection_interrupted");
	assert.deepEqual(savedDaily(first.messages).history_debt, [owedSeptember]);
	assert.equal(savedDaily(first.messages).history_from, "2016-01-01");

	const template = data.days[0] as Record<string, unknown>;
	data.days[data.days.length - 1] = { ...template, happenDay: "20260902" };
	const second = context(
		page,
		{ daily_metrics: undefined },
		statesOf(first.messages),
	);
	await collectCorosBrowser(second.ctx, FAST, NOW);
	assert.ok(idsOf(second.records, "daily_metrics").includes("2026-09-02"));
	assert.deepEqual(skipsOf(second.messages), []);
	assert.equal(savedDaily(second.messages).history_debt, undefined);
});

test("collect: a second malformed history read cannot retire the debt", async () => {
	const data = oldWindowWithBadRow();
	const { page } = fakePage(corosApi(data));
	const first = context(page, { daily_metrics: undefined });
	await collectCorosBrowser(first.ctx, FAST, NOW);
	const second = context(
		page,
		{ daily_metrics: undefined },
		statesOf(first.messages),
	);
	await collectCorosBrowser(second.ctx, FAST, NOW);
	assert.equal(skipsOf(second.messages)[0]?.[1], "collection_interrupted");
	assert.deepEqual(savedDaily(second.messages).history_debt, [owedSeptember]);

	data.days[data.days.length - 1] = {
		...(data.days[0] as Record<string, unknown>),
		happenDay: "20260902",
	};
	const third = context(
		page,
		{ daily_metrics: undefined },
		statesOf(second.messages),
	);
	await collectCorosBrowser(third.ctx, FAST, NOW);
	assert.ok(idsOf(third.records, "daily_metrics").includes("2026-09-02"));
	assert.deepEqual(skipsOf(third.messages), []);
	assert.equal(savedDaily(third.messages).history_debt, undefined);
});

test("collect: independent bad history windows, including the floor, remain owed", async () => {
	const data = oldWindowWithBadRow();
	data.days.push({
		...(data.days[0] as Record<string, unknown>),
		happenDay: "20160101.5",
	});
	const { page } = fakePage(corosApi(data));
	const first = context(page, { daily_metrics: undefined });
	await collectCorosBrowser(first.ctx, FAST, NOW);
	const saved = savedDaily(first.messages);
	assert.equal(saved.history_from, "2016-01-01");
	assert.deepEqual(
		saved.history_debt?.map((w) => w.from),
		[owedSeptember.from, "2016-01-01"],
	);
	assert.equal(skipsOf(first.messages)[0]?.[1], "collection_interrupted");
	data.days[data.days.length - 2] = {
		...(data.days[0] as Record<string, unknown>),
		happenDay: "20260902",
	};
	const second = context(
		page,
		{ daily_metrics: undefined },
		statesOf(first.messages),
	);
	await collectCorosBrowser(second.ctx, FAST, NOW);
	assert.deepEqual(
		savedDaily(second.messages).history_debt?.map((w) => w.from),
		["2016-01-01"],
	);
	assert.equal(skipsOf(second.messages)[0]?.[1], "collection_interrupted");
});

test("collect: budget cuts and recent rereads do not retire debt", async () => {
	const data = oldWindowWithBadRow();
	const { page } = fakePage(corosApi(data));
	const state = {
		daily_metrics: {
			v: 2,
			floor: "2016-01-01",
			history_from: "2016-01-01",
			next_day: "2026-11-12",
			history_debt: [owedSeptember],
		},
	};
	const first = context(page, { daily_metrics: undefined }, state);
	await collectCorosBrowser(first.ctx, { ...FAST, maxRequestsPerRun: 2 }, NOW);
	assert.deepEqual(savedDaily(first.messages).history_debt, [owedSeptember]);
	assert.equal(skipsOf(first.messages)[0]?.[1], "source_limit_reached");
});

test("collect: v1 migration starts without debt and can add an owed history window", async () => {
	const v1 = { v: 1, floor: "2026-09-17", next_day: "2026-11-12" };
	assert.equal(readCursor(v1, "daily_metrics")?.history_debt, undefined);
	const { page } = fakePage(corosApi(oldWindowWithBadRow()));
	const first = context(
		page,
		{ daily_metrics: undefined },
		{ daily_metrics: v1 },
	);
	await collectCorosBrowser(first.ctx, FAST, NOW);
	assert.deepEqual(savedDaily(first.messages).history_debt, [
		{ from: "2026-08-21", to: "2026-09-17" },
	]);
});

test("collect: planned workouts walk the full past plan history", async () => {
	const { page, paths } = fakePage(corosApi());
	const { ctx, messages, records } = context(page, {
		planned_workouts: undefined,
	});
	await collectCorosBrowser(ctx, FAST, NOW);
	assert.ok(
		paths.some(
			(p) =>
				p.startsWith("/training/schedule/query") &&
				p.includes("startDate=20160101"),
		),
	);
	assert.deepEqual(idsOf(records, "planned_workouts"), [
		"2026-11-08::3",
		"2026-11-12::4",
	]);
	assert.deepEqual(skipsOf(messages), []);
	assert.deepEqual(statesOf(messages).planned_workouts, {
		v: 3,
		floor: "2016-01-01",
		history_from: "2016-01-01",
		next_day: "2026-12-09",
		account: ACCOUNT,
		planned: { [ACCOUNT]: ["2026-11-08::3", "2026-11-12::4"] },
	});
});

test("collect: a version 1 daily-metrics cursor backfills below its old floor", async () => {
	const { page, paths } = fakePage(corosApi());
	const state = {
		daily_metrics: { v: 1, floor: "2026-05-14", next_day: "2026-11-12" },
	};
	const { ctx, messages } = context(page, { daily_metrics: undefined }, state);
	await collectCorosBrowser(ctx, { ...FAST, maxRequestsPerRun: 3 }, NOW);
	assert.deepEqual(
		paths.filter((p) => p.startsWith("/analyse/dayDetail/query")),
		[
			"/analyse/dayDetail/query?startDay=20261015&endDay=20261111",
			"/analyse/dayDetail/query?startDay=20260417&endDay=20260514",
		],
	);
	assert.deepEqual(statesOf(messages).daily_metrics, {
		v: 3,
		floor: "2016-01-01",
		history_from: "2026-04-17",
		next_day: "2026-11-12",
		account: ACCOUNT,
	});
});

test("collect: a new day arriving between two cut runs is read, and the history walk still resumes", async () => {
	const data = fixtureData();
	const { page, paths } = fakePage(corosApi(data));
	const first = context(page, { daily_metrics: undefined });
	await collectCorosBrowser(first.ctx, { ...FAST, maxRequestsPerRun: 4 }, NOW);
	assert.equal(
		(statesOf(first.messages).daily_metrics as { history_from: string })
			.history_from,
		"2026-08-20",
	);
	data.days.push({ ...(data.days[0] as object), happenDay: 20261110, rhr: 49 });
	const second = context(
		page,
		{ daily_metrics: undefined },
		statesOf(first.messages),
	);
	const before = paths.length;
	await collectCorosBrowser(second.ctx, { ...FAST, maxRequestsPerRun: 4 }, NOW);
	const resumed = paths
		.slice(before)
		.filter((p) => p.startsWith("/analyse/dayDetail/query"));
	// The newest window first (it holds the new day), then history from the first unread day.
	assert.equal(
		resumed[0],
		"/analyse/dayDetail/query?startDay=20261015&endDay=20261111",
	);
	assert.ok(idsOf(second.records, "daily_metrics").includes("2026-11-10"));
	assert.equal(
		resumed[1],
		"/analyse/dayDetail/query?startDay=20260723&endDay=20260819",
	);
	assert.ok(
		(statesOf(second.messages).daily_metrics as { history_from: string })
			.history_from < "2026-08-20",
	);
});

async function plannedReadsAhead(saved: Record<string, unknown>) {
	const { page, paths } = fakePage(corosApi());
	const { ctx, records } = context(
		page,
		{ planned_workouts: undefined },
		{ planned_workouts: saved },
	);
	await collectCorosBrowser(ctx, FAST, NOW);
	const asked = paths.filter((p) => p.startsWith("/training/schedule/query"));
	assert.ok(asked.some((p) => p.includes("endDate=20261208")));
	assert.ok(idsOf(records, "planned_workouts").includes("2026-11-12::4"));
}

test("collect: planned workouts still read four weeks ahead on every run, with a v1 cursor", async () => {
	await plannedReadsAhead({
		v: 1,
		floor: "2026-10-13",
		next_day: "2026-12-09",
	});
});

test("collect: planned workouts still read four weeks ahead on every run, with a finished v2 cursor", async () => {
	await plannedReadsAhead({
		v: 2,
		floor: "2016-01-01",
		history_from: "2016-01-01",
		next_day: "2026-12-09",
	});
});

for (const [name, wrong, ids, activityReads, skips] of [
	["one wrong empty answer is read again", [0], 3, 2, 0],
	["a list that answers short twice stays owed and is said", [0, 1], 0, 2, 1],
	["a healthy list is read once", [], 3, 1, 0],
] as const) {
	test(`collect: fewer rows than COROS counts: ${name}`, async () => {
		const data = fixtureData();
		const base = data.activities[1] as Record<string, unknown>;
		data.activities = Array.from({ length: 3 }, (_, i) => ({
			...base,
			labelId: `47600000000000${String(1000 + i)}`,
		}));
		let reads = 0;
		const { page, paths } = fakePage(
			corosApi(data, (_data, path) => {
				if (!path.startsWith("/activity/query?")) return;
				const read = reads++;
				if (!(wrong as readonly number[]).includes(read)) return;
				return {
					status: 200,
					contentType: "application/json",
					body: JSON.stringify({
						result: "0000",
						data: { count: 3, pageNumber: 1, totalPage: 0, dataList: [] },
					}),
				};
			}),
		);
		const { ctx, records, messages } = context(
			page,
			{ activities: undefined },
			{ activities: { v: 1, floor: "2016-01-01", next_day: "2026-11-09" } },
		);
		await collectCorosBrowser(ctx, FAST, NOW);
		assert.equal(idsOf(records, "activities").length, ids);
		assert.equal(skipsOf(messages).length, skips);
		const saved = messages.flatMap((m) =>
			m.type === "STATE" ? [m.cursor as { history_debt?: unknown[] }] : []);
		assert.equal(saved.at(-1)?.history_debt?.length ?? 0, skips, "the days are read again");
		assert.equal(
			paths.filter((path) => path.startsWith("/activity/query?")).length,
			activityReads,
		);
	});
}

/** Two syncs of four activities: the first gets the given answers in turn. */
async function answersThenSteady(
	answers: ReadonlyArray<
		readonly [count: number | undefined, from: number, to: number]
	>,
) {
	const data = fixtureData();
	const base = data.activities[1] as Record<string, unknown>;
	const rows = Array.from({ length: 4 }, (_, i) => ({
		...base,
		labelId: `47600000000000${String(1000 + i)}`,
	}));
	data.activities = rows;
	let unsteady = true;
	let reads = 0;
	const { page } = fakePage(
		corosApi(data, (_data, path) => {
			const answer = answers[reads % answers.length];
			if (!unsteady || !answer || !path.startsWith("/activity/query?")) return;
			reads += 1;
			const [count, from, to] = answer;
			return {
				status: 200,
				contentType: "application/json",
				body: JSON.stringify({
					result: "0000",
					data: {
						count,
						pageNumber: 1,
						totalPage: 1,
						dataList: rows.slice(from, to),
					},
				}),
			};
		}),
	);
	let position: unknown = { v: 1, floor: "2016-01-01", next_day: "2026-11-09" };
	const sync = async () => {
		const run = context(page, { activities: undefined }, { activities: position });
		await collectCorosBrowser(run.ctx, FAST, NOW);
		position = run.messages
			.flatMap((m) => (m.type === "STATE" ? [m.cursor] : []))
			.at(-1);
		return {
			ids: idsOf(run.records, "activities").length,
			said: skipsOf(run.messages).length,
			owed: (position as { history_debt?: unknown[] }).history_debt?.length ?? 0,
		};
	};
	const first = await sync();
	unsteady = false;
	return [first, await sync()];
}

for (const [name, answers, ids] of [
	[
		"some rows, then none and a count of none",
		[
			[4, 0, 2],
			[0, 0, 0],
		],
		2,
	],
	[
		"no rows, then none and a count of none",
		[
			[4, 0, 0],
			[0, 0, 0],
		],
		0,
	],
	[
		"some rows, then a whole answer that lacks one of them",
		[
			[4, 0, 2],
			[1, 2, 3],
		],
		3,
	],
] as const) {
	test(`collect: ${name}, keeps the period owed`, async () => {
		assert.deepEqual(await answersThenSteady(answers), [
			{ ids, said: 1, owed: 1 },
			{ ids: 4, said: 0, owed: 0 },
		]);
	});
}

test("collect: the same rows again without a count keep the period owed", async () => {
	assert.deepEqual(
		await answersThenSteady([
			[4, 0, 2],
			[undefined, 0, 2],
		]),
		[
			{ ids: 2, said: 1, owed: 1 },
			{ ids: 4, said: 0, owed: 0 },
		],
	);
});

test("collect: two short answers that together hold every counted activity complete the period", async () => {
	const [first] = await answersThenSteady([
		[4, 0, 3],
		[4, 1, 4],
	]);
	assert.deepEqual(first, { ids: 4, said: 0, owed: 0 });
});

test("collect: two short answers that differ: the rows of both are kept and the days stay owed", async () => {
	const data = fixtureData();
	const base = data.activities[1] as Record<string, unknown>;
	const rows = Array.from({ length: 4 }, (_, i) => ({
		...base,
		labelId: `47600000000000${String(1000 + i)}`,
	}));
	data.activities = rows;
	// COROS counts 4 and gives another two of them each time.
	let unsteady = true;
	let reads = 0;
	const { page } = fakePage(
		corosApi(data, (_data, path) => {
			if (!unsteady || !path.startsWith("/activity/query?")) return;
			const dataList = reads++ % 2 === 0 ? rows.slice(0, 2) : rows.slice(1, 3);
			return {
				status: 200,
				contentType: "application/json",
				body: JSON.stringify({
					result: "0000",
					data: { count: 4, pageNumber: 1, totalPage: 1, dataList },
				}),
			};
		}),
	);
	let position: unknown = { v: 1, floor: "2016-01-01", next_day: "2026-11-09" };
	const sync = async () => {
		const run = context(page, { activities: undefined }, { activities: position });
		await collectCorosBrowser(run.ctx, FAST, NOW);
		position = run.messages
			.flatMap((m) => (m.type === "STATE" ? [m.cursor] : []))
			.at(-1);
		return {
			ids: idsOf(run.records, "activities").length,
			said: skipsOf(run.messages).length,
			owed: (position as { history_debt?: unknown[] }).history_debt?.length ?? 0,
		};
	};
	for (let i = 0; i < 2; i += 1)
		assert.deepEqual(await sync(), { ids: 3, said: 1, owed: 1 });
	unsteady = false;
	assert.deepEqual(await sync(), { ids: 4, said: 0, owed: 0 });
});
