// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The in-page read, run from its source as the browser runs it, against a fake flow.polar.com;
 * `classify`; the request builders; the cursor plan; and the collector end to end over the
 * synthetic fixtures. Expected values are written out here, not imported from index.ts, so a wrong
 * constant there fails a test. No test waits a real pause: each passes an instant sleep.
 */

import assert from "node:assert/strict";
import test from "node:test";
import type { Page } from "playwright";
import type {
	BrowserCollectContext,
	EmittedMessage,
	EnsureSessionArgs,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { watchConnectorRun } from "../../packages/polyfill-connectors/src/held-position.ts";
import { dayCount } from "../../packages/polyfill-connectors/src/owed-days.ts";
import { savedPosition } from "../../packages/polyfill-connectors/src/test-harness.ts";
import { fixtureData, polarApi, type SiteData } from "./fake-polar.ts";
import {
	activityRequest,
	addDays,
	classify,
	collectPolarFlow,
	grantDays,
	localDay,
	makeEnsureSession,
	nightlyRequest,
	type PageFetch,
	PLANS,
	type PolarCollectContext,
	pageFetch,
	planDays,
	probeSession,
	readCursor,
	sleepRequest,
	trainingDetailsRequest,
	trainingHistoryRequest,
	trainingSummaryRequest,
	windows,
} from "./index.ts";

const FLOW = "https://flow.polar.com";
const NOW = new Date("2026-11-05T21:30:00.000Z"); // 23:30 at +02:00, still 5 November
const instant = async (): Promise<void> => {};

/** Runs a page.evaluate callback from its source, as the browser would. */
const inPage = (fn: unknown, arg?: unknown): Promise<unknown> =>
	Promise.resolve(
		new Function(`return (${String(fn)})`)()(
			arg === undefined ? undefined : JSON.parse(JSON.stringify(arg)),
		),
	);

interface Site {
	url: string;
	signedIn: boolean;
	data: SiteData;
	/** Overrides the fake's answer for one request; return undefined to fall through. */
	override?: (url: string, init: RequestInit) => Response | undefined;
	fetches: Array<{ url: string; init: RequestInit }>;
	gotos: string[];
}

function site(overrides: Partial<Site> = {}): Site {
	return {
		url: `${FLOW}/diary`,
		signedIn: true,
		data: fixtureData(),
		fetches: [],
		gotos: [],
		...overrides,
	};
}

const SWAPPED = ["location", "fetch"] as const;

async function inSite<T>(s: Site, run: () => Promise<T>): Promise<T> {
	const saved = SWAPPED.map(
		(name) =>
			[name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
	);
	Object.defineProperty(globalThis, "location", {
		configurable: true,
		value: { href: s.url, origin: new URL(s.url).origin },
	});
	const api = polarApi(s.data);
	Object.defineProperty(globalThis, "fetch", {
		configurable: true,
		writable: true,
		value: async (input: unknown, init: RequestInit = {}) => {
			const url = String(input);
			s.fetches.push({ url, init });
			const forced = s.override?.(url, init);
			if (forced) return forced;
			const a = api(url, init, s.signedIn);
			return new Response(a.body === "" ? null : a.body, {
				status: a.status,
				headers: a.contentType ? { "content-type": a.contentType } : {},
			});
		},
	});
	try {
		return await run();
	} finally {
		for (const [name, descriptor] of saved) {
			if (descriptor) Object.defineProperty(globalThis, name, descriptor);
			else Reflect.deleteProperty(globalThis, name);
		}
	}
}

function pageOn(s: Site): Page {
	return {
		evaluate: (fn: unknown, arg?: unknown) => inSite(s, () => inPage(fn, arg)),
		goto: async (target: string) => {
			s.gotos.push(target);
			s.url = target;
			return null;
		},
	} as unknown as Page;
}

interface Emitted {
	records: Array<{ stream: string; data: Record<string, unknown> }>;
	messages: Array<Record<string, unknown>>;
}

function context(
	s: Site,
	streams: string[],
	state: Record<string, unknown> = {},
	ranges: Record<string, { since?: string; until?: string }> = {},
	mode: "incremental" | "full_refresh" = "incremental",
): { ctx: PolarCollectContext; out: Emitted } {
	const out: Emitted = { records: [], messages: [] };
	const watch = watchConnectorRun();
	const requested = new Map(
		streams.map((name) => [
			name,
			{ name, ...(ranges[name] ? { time_range: ranges[name] } : {}) },
		]),
	);
	const ctx = {
		collectionMode: mode,
		requested,
		state,
		page: pageOn(s),
		emit: async (msg: Record<string, unknown>) => {
			watch(msg as unknown as EmittedMessage);
			out.messages.push(msg);
		},
		emitRecord: async (stream: string, data: Record<string, unknown>) => {
			out.records.push({ stream, data });
		},
	} as unknown as PolarCollectContext;
	return { ctx, out };
}

const ALL = [
	"profile",
	"training_sessions",
	"daily_activity",
	"sleep",
	"nightly_recharge",
];
const recordsOf = (out: Emitted, stream: string) =>
	out.records.filter((r) => r.stream === stream).map((r) => r.data);
/** What the host keeps for the next run, not what the run sent. */
const stateOf = (out: Emitted, stream: string, before?: unknown) =>
	savedPosition(out.messages, stream, before);
const skipsOf = (out: Emitted) =>
	out.messages.filter((m) => m.type === "SKIP_RESULT");
/** The fixture's two sessions as a saved position names them. */
const RECORDED = { id: 8349588454, day: "2026-11-03" };
const MANUAL = { id: 8351200017, day: "2026-11-05" };

// ── In-page fetch ──────────────────────────────────────────────────────────
test("pageFetch sends the page's cookies and X-Requested-With from a flow.polar.com page", async () => {
	const s = site();
	const r = await pageFetch(pageOn(s), {
		url: "/api/account/users/current/user",
		method: "GET",
	});
	assert.equal(r.kind, "response");
	assert.ok(r.kind === "response" && r.status === 200);
	const [call] = s.fetches;
	assert.ok(call && call.url === "/api/account/users/current/user");
	assert.equal(call.init.credentials, "include");
	assert.equal(
		new Headers(call.init.headers).get("x-requested-with"),
		"XMLHttpRequest",
	);
});

test("pageFetch posts the training history as JSON", async () => {
	const s = site();
	const r = await pageFetch(
		pageOn(s),
		trainingHistoryRequest(11111111, { from: "2026-11-01", to: "2026-11-30" }),
	);
	assert.ok(r.kind === "response" && r.status === 200);
	const [call] = s.fetches;
	assert.ok(call && call.url === "/api/training/history");
	assert.equal(call.init.method, "POST");
	assert.equal(
		new Headers(call.init.headers).get("content-type"),
		"application/json",
	);
	assert.deepEqual(JSON.parse(String(call.init.body)), {
		userId: 11111111,
		fromDate: "2026-11-01",
		toDate: "2026-11-30",
	});
	assert.equal(JSON.parse(r.body).length, 2);
});

test("pageFetch refuses to read off flow.polar.com and never fetches there", async () => {
	const s = site({ url: "https://auth.polar.com/login" });
	const r = await pageFetch(pageOn(s), { url: "/api/x", method: "GET" });
	assert.deepEqual(r, {
		kind: "wrong_origin",
		origin: "https://auth.polar.com",
	});
	assert.equal(s.fetches.length, 0);
});

test("pageFetch turns a throwing evaluate into a network error", async () => {
	const page = {
		evaluate: async () => {
			throw new Error("Execution context was destroyed");
		},
	} as unknown as Page;
	assert.deepEqual(await pageFetch(page, { url: "/api/x", method: "GET" }), {
		kind: "network_error",
		message: "evaluate_failed",
	});
});

// ── Classification ─────────────────────────────────────────────────────────
const resp = (
	status: number,
	body = "",
	contentType = "application/json",
	retryAfter: string | null = null,
): PageFetch => ({ kind: "response", status, contentType, retryAfter, body });

test("classify maps Flow's answers to outcomes", () => {
	assert.equal(classify(resp(200, "[1]")).ok, true);
	const signIn = classify(resp(401, '{"error":"NotAuthenticated"}'));
	assert.ok(!signIn.ok && signIn.reason === "sign_in_required");
	const refused = classify(resp(403));
	assert.ok(!refused.ok && refused.reason === "sign_in_required");
	const limited = classify(resp(429, "", "text/plain", "7"), false, 0);
	assert.ok(
		!limited.ok &&
			limited.reason === "collection_interrupted" &&
			limited.retryAfterMs === 7000,
	);
	const down = classify(resp(503));
	assert.ok(!down.ok && down.reason === "collection_interrupted");
	const moved = classify(resp(404, "<html>", "text/html"));
	assert.ok(!moved.ok && moved.reason === "source_unreadable");
	assert.deepEqual(classify(resp(404, ""), true), {
		ok: true,
		json: null,
		status: 404,
	});
	const html = classify(resp(200, "<html>", "text/html"));
	assert.ok(!html.ok && html.reason === "source_unreadable");
	const auth = classify({
		kind: "wrong_origin",
		origin: "https://auth.polar.com",
	});
	assert.ok(!auth.ok && auth.reason === "sign_in_required");
	const elsewhere = classify({ kind: "wrong_origin", origin: "about:blank" });
	assert.ok(!elsewhere.ok && elsewhere.reason === "collection_interrupted");
});

// ── Requests ───────────────────────────────────────────────────────────────
test("loadFour is asked for the window's third day, which answers the window", () => {
	const r = activityRequest({ from: "2026-11-03", to: "2026-11-06" });
	assert.equal(
		r.url,
		"/api/activity-timeline/loadFour?day=2026-11-05&maxSampleCount=200",
	);
	assert.equal(r.method, "GET");
	// A short last window is never asked past today.
	assert.equal(
		activityRequest({ from: "2026-11-05", to: "2026-11-05" }, "2026-11-05").url,
		"/api/activity-timeline/loadFour?day=2026-11-05&maxSampleCount=200",
	);
});

test("no loadFour request asks for a day after the owner's today", async () => {
	const s = site();
	const { ctx } = context(
		s,
		["daily_activity"],
		{},
		{
			daily_activity: { since: "2026-10-20" },
		},
	);
	await collectPolarFlow(ctx, { sleep: instant }, NOW);
	const days = s.fetches
		.filter((f) => f.url.startsWith("/api/activity-timeline/loadFour"))
		.map((f) => new URL(f.url, FLOW).searchParams.get("day") ?? "");
	assert.ok(days.length > 0);
	assert.ok(
		days.every((day) => day <= "2026-11-05"),
		days.join(","),
	);
});

test("the sleep report is widened back to its 30-day floor, and goes to the sleep host", () => {
	assert.equal(
		sleepRequest({ from: "2026-11-01", to: "2026-11-05" }).url,
		"https://sleep-api.flow.polar.com/api/sleep/report?from=2026-10-06&to=2026-11-05",
	);
	assert.equal(
		sleepRequest({ from: "2025-11-06", to: "2026-11-05" }).url,
		"https://sleep-api.flow.polar.com/api/sleep/report?from=2025-11-06&to=2026-11-05",
	);
});

test("Nightly Recharge and session summaries use the web app's paths", () => {
	assert.equal(
		nightlyRequest({ from: "2026-10-01", to: "2026-10-28" }).url,
		"/api/nightly-recovery/2026-10-01/2026-10-28",
	);
	assert.equal(
		trainingSummaryRequest(8349588454).url,
		"/api/training/analysis/8349588454/summary",
	);
	assert.deepEqual(trainingDetailsRequest(8349588454), {
		url: "/api/training/analysis/8349588454/details",
		method: "GET",
		pick: "heart_rate",
	});
});

test("the page hands over only the heart rate of a session's details: no GPS, no other series", async () => {
	const s = site();
	const r = await pageFetch(pageOn(s), trainingDetailsRequest(8349588454));
	assert.ok(r.kind === "response" && r.status === 200);
	const body = JSON.parse(r.body) as Record<string, unknown>;
	assert.deepEqual(Object.keys(body).sort(), ["exercises", "id", "samples"]);
	assert.equal(r.body.includes("latitude"), false);
	assert.equal(r.body.includes("SPEED"), false);
	assert.equal(r.body.includes("HEART_RATE"), true);
	assert.deepEqual(body.exercises, {
		"8379162593": { startTime: "2026-11-03T07:12:09" },
	});
	// A non-JSON answer is handed over untouched, for classify to refuse.
	const moved = site({
		override: (url) =>
			url.endsWith("/details")
				? new Response("<html>moved</html>", {
						status: 200,
						headers: { "content-type": "text/html" },
					})
				: undefined,
	});
	const m = await pageFetch(pageOn(moved), trainingDetailsRequest(8349588454));
	assert.ok(m.kind === "response" && m.body === "<html>moved</html>");
});

test("details that fail ship the session without samples and leave it owed; a 404 is no samples", async () => {
	const failing = site({
		override: (url) =>
			url.endsWith("/details")
				? new Response("upstream", { status: 502 })
				: undefined,
	});
	const a = context(
		failing,
		["training_sessions"],
		{},
		{ training_sessions: { since: "2026-11-01" } },
	);
	await collectPolarFlow(a.ctx, { sleep: instant }, NOW);
	const rows = recordsOf(a.out, "training_sessions");
	assert.equal(rows.length, 2);
	assert.equal(rows[0]?.max_heart_rate_bpm, 176);
	assert.equal(rows[0]?.heart_rate_samples, null);
	const [skip] = skipsOf(a.out);
	assert.equal(skip?.reason, "polar_flow_days_deferred");
	assert.deepEqual(
		(skip?.diagnostics as { fields: string[] } | undefined)?.fields,
		["(heart rate samples unanswered)"],
	);
	const position = readCursor(stateOf(a.out, "training_sessions"));
	assert.equal(position.next_day, "2026-11-06");
	assert.deepEqual(position.heart_rate_pending, [
		{ ...RECORDED, tries: 1, tried: "2026-11-05", with_summary: true },
	]);

	const data = fixtureData();
	data.details = {};
	const b = context(
		site({ data }),
		["training_sessions"],
		{},
		{ training_sessions: { since: "2026-11-01" } },
	);
	await collectPolarFlow(b.ctx, { sleep: instant }, NOW);
	assert.deepEqual(skipsOf(b.out), []);
	assert.equal(
		recordsOf(b.out, "training_sessions")[0]?.heart_rate_samples,
		null,
	);
});

test("details in a shape the connector cannot read ship a new session without samples, are reported, and stay owed", async () => {
	const s = site({
		override: (url) =>
			url.endsWith("/details")
				? new Response(JSON.stringify({ id: 1, samples: [] }), {
						status: 200,
						headers: { "content-type": "application/json" },
					})
				: undefined,
	});
	const { ctx, out } = context(
		s,
		["training_sessions"],
		{},
		{ training_sessions: { since: "2026-11-01" } },
	);
	await collectPolarFlow(ctx, { sleep: instant }, NOW);
	const rows = recordsOf(out, "training_sessions");
	assert.equal(rows.length, 2);
	assert.equal(rows[0]?.heart_rate_samples, null);
	assert.deepEqual(
		skipsOf(out).map((m) => [m.reason, m.diagnostics]),
		[
			[
				"polar_flow_days_deferred",
				{ unreadable: 1, fields: ["(heart rate samples)"] },
			],
		],
	);
	assert.deepEqual(
		readCursor(stateOf(out, "training_sessions")).heart_rate_pending,
		[{ ...RECORDED, tries: 1, tried: "2026-11-05", with_summary: true }],
	);
	assert.ok(
		out.messages.some(
			(m) =>
				m.type === "PROGRESS" &&
				String(m.message).includes("not in the shape expected"),
		),
	);
});

test("a heart-rate budget stop saves older debt and the next run emits its samples once", async () => {
	const firstSite = site();
	const ranges = { training_sessions: { since: "2026-11-01" } };
	const first = context(firstSite, ["training_sessions"], {}, ranges);
	await collectPolarFlow(
		first.ctx,
		{ sleep: instant, heartRateBudgetMs: 0 },
		NOW,
	);
	const saved = stateOf(first.out, "training_sessions") as
		| { heart_rate_pending?: Array<{ id: number; day: string }> }
		| undefined;
	assert.equal(saved?.heart_rate_pending?.length, 1);
	assert.equal(
		firstSite.fetches.filter((f) => f.url.endsWith("/details")).length,
		0,
	);
	const [unsampled] = recordsOf(first.out, "training_sessions").filter(
		(row) => row.id === "8349588454",
	);
	assert.equal(unsampled?.max_heart_rate_bpm, 176, "a new workout is saved");
	assert.equal(unsampled?.heart_rate_samples, null, "its samples follow");
	assert.equal(
		skipsOf(first.out).find(
			(m) => m.reason === "polar_flow_heart_rate_deferred",
		)?.type,
		"SKIP_RESULT",
	);

	const secondSite = site();
	const second = context(
		secondSite,
		["training_sessions"],
		{ training_sessions: saved },
		ranges,
	);
	await collectPolarFlow(
		second.ctx,
		{ sleep: instant },
		new Date("2027-02-03T12:00:00.000Z"),
	);
	const record = recordsOf(second.out, "training_sessions").filter(
		(row) => row.id === "8349588454",
	);
	assert.equal(record.length, 1);
	assert.ok(Array.isArray(record[0]?.heart_rate_samples));
	assert.equal(
		secondSite.fetches.filter((f) => f.url.endsWith("/details")).length,
		1,
	);
	assert.equal(
		skipsOf(second.out).some(
			(m) => m.reason === "polar_flow_heart_rate_deferred",
		),
		false,
	);
});

test("a first sync saves all of 402 workouts, those the heart-rate time did not reach without their samples", async () => {
	const data = fixtureData();
	for (let i = 0; i < 400; i += 1)
		addDay(
			data,
			"training_sessions",
			addDays("2026-11-04", -Math.floor(i * 1.8)),
			7100000000 + i,
		);
	const sync = (state: unknown, now: string) => {
		let clock = 0;
		const s = site({
			data,
			override: () => {
				clock += 500;
				return undefined;
			},
		});
		return training(s, state, now, {
			sleep: async (ms) => {
				clock += ms;
			},
			now: () => clock,
		});
	};
	const idsOf = (rows: Array<Record<string, unknown>>, whole: boolean) =>
		rows
			.filter((row) => Array.isArray(row.heart_rate_samples) === whole)
			.map((row) => row.id);

	const first = await sync(undefined, NOW.toISOString());
	assert.equal(new Set(first.rows.map((row) => row.id)).size, 402);
	assert.equal(first.rows.length, 402, "each workout once");
	const whole = new Set(idsOf(first.rows, true));
	// All but the manual entry recorded heart rate.
	const waiting = 401 - whole.size;
	assert.ok(whole.size > 0 && waiting > 0);
	assert.equal(first.position?.heart_rate_pending?.length, waiting);
	assert.equal(first.skips.length, 1);
	assert.match(
		String(first.skips[0]?.message),
		new RegExp(
			`${waiting} workout\\(s\\) still wait for heart rate samples`,
			"u",
		),
	);

	const second = await sync(first.position, "2026-11-06T12:00:00Z");
	assert.ok((second.position?.heart_rate_pending?.length ?? 0) < waiting);
	assert.deepEqual(
		idsOf(second.rows, false).filter((id) => whole.has(id)),
		[],
		"no saved samples are emptied",
	);
});

test("a legacy partial history walk replays its older heart-rate prefix", async () => {
	const legacy = {
		next_day: "2027-02-04",
		floor: "2027-01-30",
		history_day: "2026-11-15",
		history_floor: "2026-10-01",
	};
	const s = site();
	const { ctx, out } = context(
		s,
		["training_sessions"],
		{ training_sessions: legacy },
		{
			training_sessions: { since: "2026-10-01" },
		},
	);
	await collectPolarFlow(
		ctx,
		{ sleep: instant },
		new Date("2027-02-03T12:00:00Z"),
	);
	const old = recordsOf(out, "training_sessions").find(
		(r) => r.id === "8349588454",
	);
	assert.ok(Array.isArray(old?.heart_rate_samples));
	assert.equal(
		readCursor(stateOf(out, "training_sessions")).heart_rate_version,
		1,
	);
});

test("a combined training calendar and sample stop saves progress for the next sync", async () => {
	const firstSite = site();
	const first = context(firstSite, ["training_sessions"]);
	await collectPolarFlow(
		first.ctx,
		{ sleep: instant, heartRateBudgetMs: 0 },
		NOW,
	);
	assert.equal(
		firstSite.fetches.filter((f) => f.url === "/api/training/history").length,
		40,
	);
	const saved = readCursor(stateOf(first.out, "training_sessions"));
	assert.ok(saved.history_day && saved.history_day > "2011-01-01");
	assert.deepEqual(saved.heart_rate_pending, [
		{ id: 8349588454, day: "2026-11-03", with_summary: true },
	]);
	assert.deepEqual(
		skipsOf(first.out).map((m) => [m.reason, m.recovery_hint]),
		[
			[
				"polar_flow_heart_rate_deferred",
				{ action: "retry_by_runtime", retryable: true },
			],
		],
	);

	const second = context(site(), ["training_sessions"], {
		training_sessions: saved,
	});
	await collectPolarFlow(
		second.ctx,
		{ sleep: instant },
		new Date("2027-02-03T12:00:00Z"),
	);
	const next = readCursor(stateOf(second.out, "training_sessions"));
	assert.ok(next.history_day && next.history_day > saved.history_day);
	assert.equal(next.heart_rate_pending, undefined);
	const old = recordsOf(second.out, "training_sessions").find(
		(r) => r.id === "8349588454",
	);
	assert.ok(Array.isArray(old?.heart_rate_samples));
	assert.deepEqual(
		skipsOf(second.out).map((m) => m.reason),
		["polar_flow_heart_rate_deferred"],
	);
});

test("sessions more than 90 days old still get their recorded heart rate samples", async () => {
	const s = site();
	const { ctx, out } = context(
		s,
		["training_sessions"],
		{},
		{ training_sessions: { since: "2026-11-01" } },
	);
	// 2027-02-03 makes the fixture's November sessions 90+ days old.
	await collectPolarFlow(
		ctx,
		{ sleep: instant },
		new Date("2027-02-03T12:00:00.000Z"),
	);
	const rows = recordsOf(out, "training_sessions");
	assert.equal(rows.length, 2);
	assert.ok(Array.isArray(rows[0]?.heart_rate_samples));
	assert.equal(s.fetches.filter((f) => f.url.endsWith("/details")).length, 1);
});

test("an empty details answer is a session without samples, not a bad shape", async () => {
	const s = site({
		override: (url) =>
			url.endsWith("/details")
				? new Response("null", {
						status: 200,
						headers: { "content-type": "application/json" },
					})
				: undefined,
	});
	const { ctx, out } = context(
		s,
		["training_sessions"],
		{},
		{ training_sessions: { since: "2026-11-01" } },
	);
	await collectPolarFlow(ctx, { sleep: instant }, NOW);
	assert.equal(
		recordsOf(out, "training_sessions")[0]?.heart_rate_samples,
		null,
	);
	assert.deepEqual(skipsOf(out), []);
	assert.ok(
		!out.messages.some(
			(m) =>
				m.type === "PROGRESS" &&
				String(m.message).includes("not in the shape expected"),
		),
	);
});

test("a lost sign-in on the details stops the stream as sign_in_required", async () => {
	const s = site({
		override: (url) =>
			url.endsWith("/details")
				? new Response(JSON.stringify({ error: "NotAuthenticated" }), {
						status: 401,
						headers: { "content-type": "application/json" },
					})
				: undefined,
	});
	const { ctx, out } = context(
		s,
		["training_sessions"],
		{},
		{ training_sessions: { since: "2026-11-01" } },
	);
	await collectPolarFlow(ctx, { sleep: instant }, NOW);
	assert.equal(recordsOf(out, "training_sessions").length, 0);
	assert.equal(skipsOf(out)[0]?.reason, "sign_in_required");
});

test("windows cut a span oldest first, the last one short", () => {
	assert.deepEqual(windows("2026-11-01", "2026-11-10", 4), [
		{ from: "2026-11-01", to: "2026-11-04" },
		{ from: "2026-11-05", to: "2026-11-08" },
		{ from: "2026-11-09", to: "2026-11-10" },
	]);
	assert.deepEqual(windows("2026-11-02", "2026-11-01", 4), []);
});

// ── Days and cursors ───────────────────────────────────────────────────────
const PLAN = {
	windowDays: 4,
	recentDays: 90,
	overlapDays: 3,
	maxWindowsPerRun: 100,
};

test("localDay reads the owner's UTC offset", () => {
	assert.equal(localDay(NOW, "+02:00"), "2026-11-05");
	assert.equal(
		localDay(new Date("2026-11-05T22:30:00Z"), "+02:00"),
		"2026-11-06",
	);
	assert.equal(
		localDay(new Date("2026-11-06T02:00:00Z"), "-05:00"),
		"2026-11-05",
	);
	assert.equal(localDay(new Date("2026-11-05T23:59:00Z"), null), "2026-11-05");
});

test("localDay ignores UTC offsets with out-of-range components", () => {
	const now = new Date("2026-11-05T22:30:00Z");
	for (const value of ["+05:99", "+99:00", "+14:60", "-99:00", null]) {
		assert.equal(localDay(now, value), "2026-11-05", String(value));
	}
	assert.equal(localDay(now, "+02:00"), "2026-11-06");
	assert.equal(localDay(now, "+14:00"), "2026-11-06");
	assert.equal(localDay(now, "+00:00"), "2026-11-05");
	assert.equal(localDay(now, "-05:00"), "2026-11-05");
});

test("an offset beyond +14:00 falls back to UTC", () => {
	const noon = new Date("2026-01-01T12:00:00Z");
	assert.equal(localDay(noon, "+15:00"), "2026-01-01");
	assert.equal(localDay(noon, "+14:01"), "2026-01-01");
	assert.equal(localDay(noon, "+14:00"), "2026-01-02");
	const morning = new Date("2026-01-01T11:59:00Z");
	assert.equal(localDay(morning, "-12:01"), "2026-01-01");
	assert.equal(localDay(morning, "-12:00"), "2025-12-31");
	assert.equal(
		localDay(new Date("2026-01-01T18:30:00Z"), "+05:45"),
		"2026-01-02",
	);
});

test("a first run reads the recent days first, then walks history back to 2011", () => {
	const p = planDays({}, "2026-11-05", {}, false, PLAN);
	assert.deepEqual(p, {
		cursor: {
			next_day: "2026-08-08",
			floor: "2026-08-08",
			history_day: "2011-01-01",
			history_floor: "2011-01-01",
		},
		segments: [
			{ kind: "recent", from: "2026-08-08", to: "2026-11-05" },
			{ kind: "history", from: "2011-01-01", to: "2026-08-07" },
		],
	});
});

test("a later run reads the new days, then overlapDays before them again, then resumes the history walk", () => {
	const p = planDays(
		{
			next_day: "2026-11-01",
			floor: "2026-08-08",
			history_day: "2015-06-01",
			history_floor: "2011-01-01",
		},
		"2026-11-05",
		{},
		false,
		PLAN,
	);
	assert.deepEqual(p.segments, [
		{ kind: "recent", from: "2026-11-01", to: "2026-11-05" },
		{ kind: "again", from: "2026-10-29", to: "2026-10-31" },
		{ kind: "history", from: "2015-06-01", to: "2026-08-07" },
	]);
	assert.equal(p.cursor.history_day, "2015-06-01");
});

test("a cursor saved before the full-history walk starts the walk from its floor", () => {
	const p = planDays(
		{ next_day: "2026-11-01", floor: "2026-08-08" },
		"2026-11-05",
		{},
		false,
		PLAN,
	);
	assert.deepEqual(p.segments.at(-1), {
		kind: "history",
		from: "2011-01-01",
		to: "2026-08-07",
	});
});

test("a grant starting before the floor walks back to the grant, not past it", () => {
	const prev = { next_day: "2026-11-01", floor: "2026-08-08" };
	const p = planDays(prev, "2026-11-05", { since: "2026-01-01" }, false, PLAN);
	assert.deepEqual(p.segments, [
		{ kind: "recent", from: "2026-11-01", to: "2026-11-05" },
		{ kind: "again", from: "2026-10-29", to: "2026-10-31" },
		{ kind: "history", from: "2026-01-01", to: "2026-08-07" },
	]);
	assert.equal(p.cursor.floor, "2026-08-08");
	// A full refresh and a cursor in the future read the recent days afresh, then history.
	assert.equal(
		planDays(prev, "2026-11-05", {}, true, PLAN).segments[0]?.from,
		"2026-08-08",
	);
	assert.equal(
		planDays(
			{ next_day: "2027-01-01", floor: "2026-12-30" },
			"2026-11-05",
			{},
			false,
			PLAN,
		).segments[0]?.from,
		"2026-08-08",
	);
});

test("a grant's until ends the read the day before it, older days included", () => {
	const p = planDays(
		{},
		"2026-11-05",
		grantDays({ since: "2026-10-01T00:00:00Z", until: "2026-10-15" }),
		false,
		PLAN,
	);
	assert.deepEqual(p.segments, [
		{ kind: "recent", from: "2026-10-01", to: "2026-10-14" },
	]);
	// A grant ending before the floor reads its granted older days and leaves the
	// recent cursor where it was.
	const older = planDays(
		{ next_day: "2026-11-06", floor: "2026-11-04" },
		"2026-11-05",
		{ since: "2026-11-01", until: "2026-11-04" },
		false,
		PLAN,
	);
	assert.deepEqual(older.segments, [
		{ kind: "history", from: "2026-11-01", to: "2026-11-03" },
	]);
	assert.equal(older.cursor.next_day, "2026-11-06");
	assert.equal(older.cursor.floor, "2026-11-04");
});

test("readCursor keeps only a cursor whose days parse and run forward", () => {
	assert.deepEqual(
		readCursor({ next_day: "2026-11-01", floor: "2026-10-01" }),
		{
			next_day: "2026-11-01",
			floor: "2026-10-01",
		},
	);
	assert.deepEqual(
		readCursor({ next_day: "2026-10-01", floor: "2026-11-01" }),
		{},
	);
	assert.deepEqual(
		readCursor({ next_day: "2026-02-30", floor: "2026-01-01" }),
		{},
	);
	assert.deepEqual(readCursor("nope"), {});
	assert.deepEqual(
		readCursor({
			next_day: "2026-11-01",
			floor: "2026-10-01",
			history_day: "2015-01-01",
			history_floor: "2011-01-01",
		}),
		{
			next_day: "2026-11-01",
			floor: "2026-10-01",
			history_day: "2015-01-01",
			history_floor: "2011-01-01",
		},
	);
	// History days that do not run forward to the floor are dropped, not trusted.
	assert.deepEqual(
		readCursor({
			next_day: "2026-11-01",
			floor: "2026-10-01",
			history_day: "2026-10-01",
			history_floor: "2011-01-01",
		}),
		{ next_day: "2026-11-01", floor: "2026-10-01" },
	);
});

// ── Collect ────────────────────────────────────────────────────────────────
test("collects every stream from the fixtures, with a cursor at the owner's tomorrow", async () => {
	const s = site();
	const { ctx, out } = context(s, ALL);
	await collectPolarFlow(ctx, { sleep: instant }, NOW);
	// The newest days ship on the first run, but the walk back to 2011 takes more
	// than one run, so every range stream says it is not complete yet.
	assert.deepEqual(
		skipsOf(out).map((m) => [m.stream, m.reason]),
		ALL.slice(1).map((stream) => [
			stream,
			stream === "training_sessions"
				? "polar_flow_heart_rate_deferred"
				: "polar_flow_history_deferred",
		]),
	);

	const [profile] = recordsOf(out, "profile");
	assert.equal(profile?.id, "11111111");
	assert.equal(profile?.birthday, "1990-04-07");
	assert.equal(profile?.utc_offset, "+02:00");
	assert.equal("email" in (profile ?? {}), false);

	const sessions = recordsOf(out, "training_sessions");
	assert.deepEqual(
		sessions.map((r) => [r.id, r.start_time_local, r.max_heart_rate_bpm]),
		[
			["8349588454", "2026-11-03T07:12:09", 176],
			["8351200017", "2026-11-05T18:30:00", null],
		],
	);
	assert.equal(sessions[0]?.duration_s, 2735);
	assert.equal(sessions[0]?.device_name, "Polar Pacer Pro");
	assert.equal(sessions[0]?.note, null);
	assert.equal(sessions[1]?.average_heart_rate_bpm, null);
	// The recorded run carries its per-second heart rate; the manual entry none, and its details
	// were never asked for.
	const series = (
		sessions[0]?.heart_rate_samples as
			| Array<{ interval_s: number; bpm: Array<number | null> }>
			| undefined
	)?.[0];
	assert.equal(series?.interval_s, 1);
	assert.equal(series?.bpm.length, 32);
	assert.equal(sessions[1]?.heart_rate_samples, null);
	assert.deepEqual(
		s.fetches.filter((f) => f.url.endsWith("/details")).map((f) => f.url),
		["/api/training/analysis/8349588454/details"],
	);

	assert.deepEqual(
		recordsOf(out, "daily_activity").map((r) => [r.date, r.steps]),
		[
			["2026-11-03", 12408],
			["2026-11-04", 6611],
		],
	);
	assert.deepEqual(
		recordsOf(out, "sleep").map((r) => [r.date, r.sleep_score]),
		[
			["2026-11-03", 78.4213],
			["2026-11-04", null],
		],
	);
	assert.deepEqual(
		recordsOf(out, "nightly_recharge").map((r) => [
			r.date,
			r.nightly_recharge_status,
			r.ans_charge,
		]),
		[
			["2026-11-03", 4, 2.7],
			["2026-11-04", 2, null],
		],
	);
	for (const stream of ALL.slice(1)) {
		const state = stateOf(out, stream) as
			| { next_day?: string; history_day?: string }
			| undefined;
		assert.equal(state?.next_day, "2026-11-06", stream);
		assert.ok(
			state?.history_day !== undefined && state.history_day > "2011-01-01",
			stream,
		);
	}
	// The profile read is the only one that may navigate; on the app already, none did.
	assert.deepEqual(s.gotos, []);
	// Every sleep request goes to the sleep host with a span the report accepts.
	for (const f of s.fetches.filter((x) =>
		x.url.includes("/api/sleep/report"),
	)) {
		assert.ok(f.url.startsWith("https://sleep-api.flow.polar.com/"));
	}
});

test("a later run reads the new day first, then from overlap days before the saved cursor", async () => {
	const s = site();
	const { ctx } = context(
		s,
		["daily_activity"],
		{ daily_activity: { next_day: "2026-11-05", floor: "2026-08-08" } },
		{ daily_activity: { since: "2026-08-08" } },
	);
	await collectPolarFlow(ctx, { sleep: instant }, NOW);
	const days = s.fetches
		.filter((f) => f.url.startsWith("/api/activity-timeline/loadFour"))
		.map((f) => new URL(f.url, FLOW).searchParams.get("day"));
	// Today, then 2026-10-14 (next_day - 22) to yesterday, four days a window, each asked for its
	// third day.
	assert.deepEqual(days, [
		"2026-11-05",
		"2026-10-16",
		"2026-10-20",
		"2026-10-24",
		"2026-10-28",
		"2026-11-01",
		"2026-11-05",
	]);
});

test("days a device kept for 21 days and sent late are read by the next run, in every stream", () => {
	// Daily runs kept moving the cursor over empty days until the device synced on 11-05.
	const oldestStored = addDays("2026-11-05", -21);
	for (const plan of Object.values(PLANS)) {
		const { segments } = planDays(
			{ next_day: "2026-11-05", floor: "2011-01-01" },
			"2026-11-05",
			{},
			false,
			plan,
		);
		const again = segments.find((segment) => segment.kind === "again");
		assert.ok(again && again.from <= oldestStored, `from ${again?.from}`);
		assert.equal(again.to, "2026-11-04");
	}
});

test("signed out: every stream is skipped as sign_in_required, with no cursor", async () => {
	const s = site({ signedIn: false });
	const { ctx, out } = context(s, ALL);
	await collectPolarFlow(ctx, { sleep: instant }, NOW);
	assert.equal(out.records.length, 0);
	const skips = skipsOf(out);
	assert.deepEqual(
		skips.map((m) => [m.stream, m.reason]),
		ALL.map((stream) => [stream, "sign_in_required"]),
	);
	assert.equal(out.messages.filter((m) => m.type === "STATE").length, 0);
});

test("off flow.polar.com, the first read goes to the app once", async () => {
	const s = site({ url: "about:blank" });
	const { ctx, out } = context(s, ["profile"]);
	await collectPolarFlow(ctx, { sleep: instant }, NOW);
	assert.deepEqual(s.gotos, ["https://flow.polar.com/diary"]);
	assert.equal(recordsOf(out, "profile").length, 1);
});

test("an unreadable session is owed by its day, reported, and the rest still ships", async () => {
	for (const corrupt of [
		(row: Record<string, unknown>) => {
			row.startDate = "2026-11-03 7:12"; // the time does not read, its day does
		},
		(row: Record<string, unknown>) => {
			row.duration = "45 min";
		},
	]) {
		const data = fixtureData();
		const bad = data.training[0];
		assert.ok(bad);
		corrupt(bad);
		const s = site({ data });
		const { ctx, out } = context(
			s,
			["training_sessions"],
			{},
			{
				training_sessions: { since: "2026-10-01" },
			},
		);
		await collectPolarFlow(ctx, { sleep: instant }, NOW);
		assert.equal(recordsOf(out, "training_sessions").length, 1);
		const progress = out.messages.find((m) => m.type === "PROGRESS");
		assert.equal(progress?.count, 1);
		assert.deepEqual(stateOf(out, "training_sessions"), {
			next_day: "2026-11-06",
			floor: "2026-10-01",
			heart_rate_version: 1,
			owed: [
				{
					from: "2026-11-03",
					to: "2026-11-03",
					tries: 1,
					tried: "2026-11-05",
					read: true,
				},
			],
			sent: [MANUAL],
		});
		// Not a clean success: the stream says records were dropped, naming fields, not values.
		const [skip] = skipsOf(out);
		assert.equal(skip?.reason, "polar_flow_days_deferred");
		const diagnostics = skip?.diagnostics as
			| { unreadable: number; fields: string[] }
			| undefined;
		assert.ok(diagnostics);
		assert.equal(diagnostics.unreadable, 1);
		assert.ok(diagnostics.fields.length > 0);
		assert.equal(JSON.stringify(skip).includes("45 min"), false);
	}
});

test("an unreadable record is asked for on three days, given up once, and stops nothing", async () => {
	const data = fixtureData();
	const bad = data.training[0];
	assert.ok(bad);
	bad.duration = "45 min";
	let state: unknown;
	const messages: string[] = [];
	for (const day of ["05", "05", "06", "07", "08", "09"]) {
		const { ctx, out } = context(
			site({ data }),
			["training_sessions"],
			{ training_sessions: state },
			{ training_sessions: { since: "2026-10-01" } },
		);
		await collectPolarFlow(
			ctx,
			{ sleep: instant },
			new Date(`2026-11-${day}T12:00:00Z`),
		);
		state = stateOf(out, "training_sessions", state);
		assert.equal(readCursor(state).next_day, addDays(`2026-11-${day}`, 1));
		assert.equal(recordsOf(out, "training_sessions").length, 1);
		messages.push(String(skipsOf(out)[0]?.message));
	}
	// Two syncs on one day are one try.
	for (const message of messages.slice(0, 3))
		assert.match(message, /read again on the next sync/u);
	assert.match(messages[3] ?? "", /now skipped\. A full refresh/u);
	assert.doesNotMatch(messages[3] ?? "", /next sync/u);
	assert.deepEqual(messages.slice(4), ["undefined", "undefined"]);
});

test("a hold an earlier version saved is gone after the next run", async () => {
	const { ctx, out } = context(
		site(),
		["training_sessions"],
		{
			training_sessions: {
				next_day: "2026-11-01",
				floor: "2026-10-01",
				held_at: "2026-11-01",
			},
		},
		{ training_sessions: { since: "2026-10-01" } },
	);
	await collectPolarFlow(ctx, { sleep: instant }, NOW);
	assert.deepEqual(stateOf(out, "training_sessions"), {
		next_day: "2026-11-06",
		floor: "2026-10-01",
		heart_rate_version: 1,
		sent: [RECORDED, MANUAL],
	});
	assert.deepEqual(skipsOf(out), []);
});

test("a summary that is not the JSON expected ships the list fields but counts as unreadable", async () => {
	const s = site({
		override: (url) =>
			url.includes("/api/training/analysis/")
				? new Response("<html>moved</html>", {
						status: 200,
						headers: { "content-type": "text/html" },
					})
				: undefined,
	});
	const { ctx, out } = context(
		s,
		["training_sessions"],
		{},
		{ training_sessions: { since: "2026-11-01" } },
	);
	await collectPolarFlow(ctx, { sleep: instant }, NOW);
	const rows = recordsOf(out, "training_sessions");
	assert.equal(rows.length, 2);
	assert.equal(rows[0]?.max_heart_rate_bpm, null);
	const [skip] = skipsOf(out);
	assert.equal(skip?.reason, "polar_flow_days_deferred");
	assert.deepEqual(
		(skip?.diagnostics as { fields: string[] } | undefined)?.fields,
		["(analysis summary)", "(heart rate samples unanswered)"],
	);
	assert.deepEqual(
		readCursor(stateOf(out, "training_sessions")).heart_rate_pending,
		[RECORDED, MANUAL].map((session) => ({
			...session,
			tries: 1,
			tried: "2026-11-05",
		})),
	);
});

test("an unreadable activity day is reported, not a silent success", async () => {
	const data = fixtureData();
	const day = data.activity["2026-11-03"] as {
		dataPanelData: Record<string, unknown>;
	};
	day.dataPanelData.stepCount = -5;
	const { ctx, out } = context(
		site({ data }),
		["daily_activity"],
		{},
		{ daily_activity: { since: "2026-11-01" } },
	);
	await collectPolarFlow(ctx, { sleep: instant }, NOW);
	const [skip] = skipsOf(out);
	assert.equal(skip?.reason, "polar_flow_days_deferred");
	assert.deepEqual(
		(skip?.diagnostics as { fields: string[] } | undefined)?.fields,
		["steps"],
	);
});

test("a Nightly Recharge 404 page is a moved endpoint; a bare 404 is an empty range", async () => {
	const moved = site({
		override: (url) =>
			url.startsWith("/api/nightly-recovery/")
				? new Response("<!doctype html><title>Not Found</title>", {
						status: 404,
						headers: { "content-type": "text/html; charset=UTF-8" },
					})
				: undefined,
	});
	const a = context(
		moved,
		["nightly_recharge"],
		{},
		{
			nightly_recharge: { since: "2026-11-01" },
		},
	);
	await collectPolarFlow(a.ctx, { sleep: instant }, NOW);
	assert.equal(skipsOf(a.out)[0]?.reason, "source_unreadable");
	assert.equal(stateOf(a.out, "nightly_recharge"), undefined);

	const data = fixtureData();
	data.nightly = [];
	const b = context(
		site({ data }),
		["nightly_recharge"],
		{},
		{
			nightly_recharge: { since: "2026-11-01" },
		},
	);
	await collectPolarFlow(b.ctx, { sleep: instant }, NOW);
	assert.deepEqual(skipsOf(b.out), []);
	assert.deepEqual(stateOf(b.out, "nightly_recharge"), {
		next_day: "2026-11-06",
		floor: "2026-11-01",
	});
});

test("a session whose summary 404s keeps its list fields, the summary's null", async () => {
	const data = fixtureData();
	data.summaries = {};
	const s = site({ data });
	const { ctx, out } = context(
		s,
		["training_sessions"],
		{},
		{
			training_sessions: { since: "2026-11-01" },
		},
	);
	await collectPolarFlow(ctx, { sleep: instant }, NOW);
	const [run] = recordsOf(out, "training_sessions");
	assert.equal(run?.average_heart_rate_bpm, 151);
	assert.equal(run?.max_heart_rate_bpm, null);
	assert.equal(run?.end_time_local, null);
	assert.ok(
		s.fetches.some(
			(f) => f.url === "/api/training/analysis/8349588454/summary",
		),
	);
});

test("an account with a recent week of data finishes in one run when the grant starts a month back, and not without a grant", async () => {
	const streams = [
		"training_sessions",
		"daily_activity",
		"sleep",
		"nightly_recharge",
	];
	// No grant: the walk runs from 2011 and spends each stream's window budget on
	// years that hold nothing (Polar shows no account start), so it stops partway.
	const open = context(site(), streams);
	await collectPolarFlow(open.ctx, { sleep: instant }, NOW);
	assert.ok(
		skipsOf(open.out).some(
			(skip) => skip.reason === "polar_flow_history_deferred",
		),
	);
	// A grant that starts a month back reads the whole week in one run.
	const since = "2026-10-06";
	const granted = context(
		site(),
		streams,
		{},
		Object.fromEntries(streams.map((stream) => [stream, { since }])),
	);
	await collectPolarFlow(granted.ctx, { sleep: instant }, NOW);
	assert.deepEqual(skipsOf(granted.out), []);
	assert.deepEqual(
		streams.map((stream) => recordsOf(granted.out, stream).length),
		[2, 2, 2, 2],
	);
});

test("a run that reaches its window limit says so and saves where it stopped", async () => {
	const s = site();
	const { ctx, out } = context(
		s,
		["daily_activity"],
		{},
		{
			daily_activity: { since: "2025-01-01" },
		},
	);
	await collectPolarFlow(ctx, { sleep: instant }, NOW);
	const [skip] = skipsOf(out);
	assert.equal(skip?.reason, "polar_flow_history_deferred");
	// The newest 90 days first (23 windows of 4 days), then 77 history windows of
	// 4 days from 2025-01-01: the walk resumes at 2025-11-05 next run.
	assert.deepEqual(stateOf(out, "daily_activity"), {
		next_day: "2026-11-06",
		floor: "2026-08-08",
		history_day: "2025-11-05",
		history_floor: "2025-01-01",
	});
});

test("a 429 waits Retry-After and reads again", async () => {
	let limited = 0;
	const waits: number[] = [];
	const s = site({
		override: (url) => {
			if (url.startsWith("/api/nightly-recovery/") && limited === 0) {
				limited += 1;
				return new Response("", {
					status: 429,
					headers: { "retry-after": "2" },
				});
			}
			return undefined;
		},
	});
	const { ctx, out } = context(
		s,
		["nightly_recharge"],
		{},
		{
			nightly_recharge: { since: "2026-11-01" },
		},
	);
	await collectPolarFlow(
		ctx,
		{
			sleep: async (ms) => {
				waits.push(ms);
			},
		},
		NOW,
	);
	assert.ok(waits.includes(2000));
	assert.equal(recordsOf(out, "nightly_recharge").length, 2);
	assert.deepEqual(skipsOf(out), []);
});

test("a sleep answer that is not a list stops the stream as unreadable, without moving its cursor", async () => {
	const s = site({
		override: (url) =>
			url.includes("/api/sleep/report")
				? new Response('{"nights":[]}', {
						status: 200,
						headers: { "content-type": "application/json" },
					})
				: undefined,
	});
	const { ctx, out } = context(s, ["sleep"]);
	await collectPolarFlow(ctx, { sleep: instant }, NOW);
	const [skip] = skipsOf(out);
	assert.equal(skip?.reason, "source_unreadable");
	assert.equal(stateOf(out, "sleep"), undefined);
});

test("empty history windows do not stop the walk, and it joins the recent read", async () => {
	const s = site();
	const { ctx, out } = context(
		s,
		["daily_activity"],
		{
			daily_activity: {
				next_day: "2026-11-06",
				floor: "2026-11-01",
				history_day: "2026-09-01",
				history_floor: "2026-09-01",
			},
		},
		{ daily_activity: { since: "2026-09-01" } },
	);
	await collectPolarFlow(ctx, { sleep: instant }, NOW);
	assert.deepEqual(skipsOf(out), []);
	// September and October hold no fixture days; the walk reads through them and
	// the cursor becomes one contiguous read from 2026-09-01.
	assert.deepEqual(stateOf(out, "daily_activity"), {
		next_day: "2026-11-06",
		floor: "2026-09-01",
	});
});

test("a grant ending before the floor reads its older days without moving the recent cursor back", async () => {
	const s = site();
	const { ctx, out } = context(
		s,
		["training_sessions"],
		{ training_sessions: { next_day: "2026-11-06", floor: "2026-11-04" } },
		{ training_sessions: { since: "2026-11-01", until: "2026-11-04" } },
	);
	await collectPolarFlow(ctx, { sleep: instant }, NOW);
	assert.deepEqual(
		recordsOf(out, "training_sessions").map((r) => r.id),
		["8349588454"],
	);
	assert.deepEqual(stateOf(out, "training_sessions"), {
		next_day: "2026-11-06",
		floor: "2026-11-01",
		heart_rate_version: 1,
		sent: [RECORDED],
	});
});

test("a run cut at its window limit continues next run, and a new day arriving between runs is still read", async () => {
	const s = site();
	const ranges = { daily_activity: { since: "2025-01-01" } };
	const first = context(s, ["daily_activity"], {}, ranges);
	await collectPolarFlow(first.ctx, { sleep: instant }, NOW);
	const saved = stateOf(first.out, "daily_activity");
	assert.equal((saved as { history_day?: string }).history_day, "2025-11-05");
	const day = (d: string) => ({
		...(s.data.activity["2026-11-05"] as Record<string, unknown>),
		d,
	});
	// A day inside the history not yet read, and the newest day, both arrive between runs.
	s.data.activity["2025-12-02"] = day("2025-12-02");
	s.data.activity["2026-11-06"] = day("2026-11-06");
	s.fetches.length = 0;
	const second = context(
		s,
		["daily_activity"],
		{ daily_activity: saved },
		ranges,
	);
	await collectPolarFlow(second.ctx, { sleep: instant }, NOW);
	const asked = s.fetches
		.map((f) => /[?&]day=(\d{4}-\d{2}-\d{2})/.exec(f.url)?.[1])
		.filter((d): d is string => d !== undefined)
		.sort();
	// The walk resumes where it stopped: nothing before 2025-11-03 is asked again.
	assert.ok(asked.length > 0);
	assert.ok(asked[0] !== undefined && asked[0] >= "2025-11-03");
	assert.ok(asked.some((d) => d >= "2025-12-01" && d <= "2025-12-05"));
	assert.ok(asked.some((d) => d >= "2026-11-05"));
	// And it still moves on: the next window of history has been read.
	const next = stateOf(second.out, "daily_activity") as {
		history_day?: string;
	};
	assert.ok((next.history_day ?? "9999") > "2025-11-05");
});

test("a grant starting after the day a saved walk reached is not stuck behind it", () => {
	const p = planDays(
		{
			next_day: "2026-11-01",
			floor: "2026-08-08",
			history_day: "2020-01-01",
			history_floor: "2011-01-01",
		},
		"2026-11-05",
		{ since: "2023-01-01" },
		false,
		PLAN,
	);
	assert.equal(p.cursor.history_day, "2023-01-01");
	assert.deepEqual(p.segments.at(-1), {
		kind: "history",
		from: "2023-01-01",
		to: "2026-08-07",
	});
});

// ── Days and sessions read again ───────────────────────────────────────────
const answer = (body: string, status = 200): Response =>
	new Response(body, {
		status,
		headers: { "content-type": "application/json" },
	});
const OTHER_SHAPE = JSON.stringify({ id: 1, samples: [] });
const readOnce = {
	next_day: "2026-11-06",
	floor: "2011-01-01",
	heart_rate_version: 1,
};
const training = async (
	s: Site,
	state: unknown,
	now: string,
	pacing: Parameters<typeof collectPolarFlow>[1] = {},
	mode: "incremental" | "full_refresh" = "incremental",
	since = "2011-01-01",
) => {
	const { ctx, out } = context(
		s,
		["training_sessions"],
		state === undefined ? {} : { training_sessions: state },
		{ training_sessions: { since } },
		mode,
	);
	await collectPolarFlow(ctx, { sleep: instant, ...pacing }, new Date(now));
	return {
		out,
		rows: recordsOf(out, "training_sessions"),
		skips: skipsOf(out),
		position: stateOf(out, "training_sessions", state) as
			| ReturnType<typeof readCursor>
			| undefined,
	};
};
const sampled = (rows: Array<Record<string, unknown>>) =>
	rows.map((r) => [r.id, Array.isArray(r.heart_rate_samples)]);

test("a saved session 18 days old whose samples fail on a re-read is not sent again without them", async () => {
	for (const [what, body, status] of [
		["unanswered", "upstream", 502],
		["another shape", OTHER_SHAPE, 200],
	] as const) {
		for (const position of [
			readOnce,
			{ ...readOnce, sent: [RECORDED, MANUAL] },
		]) {
			const s = site({
				override: (url) =>
					url.endsWith("/details") ? answer(body, status) : undefined,
			});
			const r = await training(s, position, "2026-11-21T12:00:00Z");
			// The manual entry recorded no heart rate, so there is nothing to lose in sending it.
			assert.deepEqual(sampled(r.rows), [[String(MANUAL.id), false]], what);
			assert.equal(r.skips[0]?.reason, "polar_flow_days_deferred", what);
			assert.equal(r.position?.next_day, "2026-11-22", what);
			assert.deepEqual(r.position?.sent, [RECORDED, MANUAL], what);
		}
	}
});

test("a saved session whose summary is unreadable on a re-read is not sent again with less", async () => {
	const s = site({
		override: (url) =>
			url.endsWith("/summary") ? answer("<html>moved</html>") : undefined,
	});
	const r = await training(s, readOnce, "2026-11-21T12:00:00Z");
	assert.deepEqual(r.rows, []);
	assert.equal(r.skips[0]?.reason, "polar_flow_days_deferred");
});

test("a full refresh does not empty the samples a sync before it saved", async () => {
	const s = site({
		override: (url) =>
			url.endsWith("/details") ? answer("upstream", 502) : undefined,
	});
	const r = await training(
		s,
		readOnce,
		"2026-11-21T12:00:00Z",
		{},
		"full_refresh",
		"2026-10-01",
	);
	assert.deepEqual(sampled(r.rows), [[String(MANUAL.id), false]]);
	assert.equal(r.skips[0]?.reason, "polar_flow_days_deferred");
});

for (const [first, second, failing, pacing] of [
	["summary", "samples", "/details", {}],
	["summary", "samples not reached", "/details", { heartRateBudgetMs: 0 }],
	["samples", "summary", "/summary", {}],
] as const) {
	test(`a session saved with its ${first} (${second} still owed) does not lose them when they fail later`, async () => {
		const failingPart = (part: string) =>
			site({
				override: (url) =>
					url.endsWith(part) ? answer("upstream", 502) : undefined,
			});
		const own = (rows: Array<Record<string, unknown>>) =>
			rows
				.filter((row) => row.id === String(RECORDED.id))
				.map((row) => [
					row.max_heart_rate_bpm,
					Array.isArray(row.heart_rate_samples),
				]);
		const one = await training(
			failingPart(failing),
			undefined,
			NOW.toISOString(),
			pacing,
		);
		const saved = own(one.rows);
		assert.deepEqual(saved, [
			failing === "/details" ? [176, false] : [null, true],
		]);
		const other = failing === "/details" ? "/summary" : "/details";
		const two = await training(
			failingPart(other),
			one.position,
			"2026-11-06T12:00:00Z",
		);
		assert.deepEqual(own(two.rows), [], "not sent again with less");
		const three = await training(
			failingPart(other),
			two.position,
			"2026-11-07T12:00:00Z",
			{ heartRateBudgetMs: 0 },
		);
		assert.deepEqual(own(three.rows), [], "nor when the time is used up");
		const four = await training(site(), three.position, "2026-11-08T12:00:00Z");
		assert.deepEqual(own(four.rows), [[176, true]]);
		assert.equal(four.position?.heart_rate_pending, undefined);
	});
}

test("a session that reaches Polar after its day was read is saved even when its samples fail", async () => {
	const data = fixtureData();
	const late = data.training.splice(0, 1);
	const first = await training(
		site({ data }),
		undefined,
		NOW.toISOString(),
		{},
		"incremental",
		"2026-10-01",
	);
	assert.deepEqual(first.position?.sent, [MANUAL]);
	data.training.unshift(...late);
	const s = site({
		data,
		override: (url) =>
			url.endsWith("/details") ? answer("upstream", 502) : undefined,
	});
	const second = await training(s, first.position, "2026-11-06T12:00:00Z");
	assert.deepEqual(sampled(second.rows), [
		[String(RECORDED.id), false],
		[String(MANUAL.id), false],
	]);
	// Never saved whole, so its samples are still taken once Polar serves them.
	const third = await training(
		site({ data }),
		second.position,
		"2026-11-07T12:00:00Z",
	);
	assert.deepEqual(sampled(third.rows), [
		[String(MANUAL.id), false],
		[String(RECORDED.id), true],
	]);
});

test("a session sent whole beside an unreadable one is not emptied by the next read", async () => {
	const data = fixtureData();
	const manual = data.training[1];
	assert.ok(manual);
	manual.duration = "45 min";
	const first = await training(
		site({ data }),
		undefined,
		NOW.toISOString(),
		{},
		"incremental",
		"2026-10-01",
	);
	assert.equal(first.position?.next_day, "2026-11-06");
	assert.deepEqual(sampled(first.rows), [[String(RECORDED.id), true]]);
	const s = site({
		data,
		override: (url) =>
			url.endsWith("/details") ? answer("upstream", 502) : undefined,
	});
	const second = await training(s, first.position, "2026-11-06T12:00:00Z");
	assert.deepEqual(second.rows, []);
});

test("a workout 50 days old that could not be read once arrives with the next sync, also without a summary", async () => {
	const old = {
		...fixtureData().training[0],
		id: 8360000002,
		startDate: "2026-09-16 08:00:00.000",
		hrAvg: 0,
	};
	const once = (row: Record<string, unknown>) => {
		const data = fixtureData();
		data.training = [row];
		data.summaries = {};
		data.details = {};
		return site({ data });
	};
	const first = await training(
		once({ ...old, id: null }),
		undefined,
		NOW.toISOString(),
	);
	assert.deepEqual(first.rows, []);
	const second = await training(
		once(old),
		first.position,
		"2026-11-06T12:00:00Z",
	);
	assert.deepEqual(
		second.rows.map((row) => row.id),
		[String(old.id)],
	);
});

test("a saved session the heart-rate time did not reach keeps its samples when the next read fails", async () => {
	const first = await training(site(), readOnce, "2026-11-10T12:00:00Z", {
		heartRateBudgetMs: 0,
	});
	assert.deepEqual(first.position?.heart_rate_pending, [
		{ ...RECORDED, saved: true },
	]);
	const s = site({
		override: (url) =>
			url.endsWith("/details") ? answer(OTHER_SHAPE) : undefined,
	});
	const second = await training(s, first.position, "2026-12-20T12:00:00Z");
	assert.deepEqual(sampled(second.rows), [[String(MANUAL.id), false]]);
	assert.equal(second.skips[0]?.reason, "polar_flow_days_deferred");
});

test("the heart-rate time goes to new sessions before the ones read again", async () => {
	const data = fixtureData();
	const [recorded] = data.training;
	assert.ok(recorded);
	const added = {
		...recorded,
		id: 8360000001,
		startDate: "2026-11-12T07:00:00",
	};
	data.training.push(added);
	const s = site({ data });
	await training(s, readOnce, "2026-11-12T12:00:00Z");
	const asked = s.fetches
		.map((f) => /analysis\/(\d+)\/summary/.exec(f.url)?.[1])
		.filter((id) => id !== undefined);
	assert.deepEqual(asked, [
		"8360000001",
		String(RECORDED.id),
		String(MANUAL.id),
	]);
});

/** Refuses each request for days that end by 2026-11-02, in the way each stream asks. */
const refusesOldDays = (
	url: string,
	init: RequestInit,
): Response | undefined => {
	const day =
		/loadFour\?day=([\d-]{10})/.exec(url)?.[1] ??
		/report\?.*to=([\d-]{10})/.exec(url)?.[1] ??
		/nightly-recovery\/[\d-]{10}\/([\d-]{10})/.exec(url)?.[1] ??
		(url === "/api/training/history"
			? (JSON.parse(String(init.body)) as { toDate: string }).toDate
			: undefined);
	return day !== undefined && day <= "2026-11-02"
		? answer("no", 500)
		: undefined;
};

test("old days Polar refuses do not keep the new days out, in any stream", async () => {
	for (const stream of ALL.slice(1)) {
		const { ctx, out } = context(
			site({ override: refusesOldDays }),
			[stream],
			{
				[stream]: {
					next_day: "2026-11-03",
					floor: "2011-01-01",
					heart_rate_version: 1,
				},
			},
			{ [stream]: { since: "2011-01-01" } },
		);
		await collectPolarFlow(ctx, { sleep: instant }, NOW);
		assert.equal(recordsOf(out, stream).length, 2, stream);
		const position = readCursor(stateOf(out, stream));
		assert.equal(position.next_day, "2026-11-06", stream);
		// The sleep report can be asked for the same days from their start, which this fake serves.
		if (stream === "sleep") {
			assert.equal(position.owed, undefined);
			continue;
		}
		const owed = (position.owed ?? []).reduce(
			(sum, span) => sum + dayCount(span),
			0,
		);
		assert.ok(owed >= 16, `${stream}: ${owed}`);
		const [skip] = skipsOf(out);
		assert.equal(skip?.reason, "polar_flow_days_deferred", stream);
		assert.ok(String(skip?.message).includes(`did not give ${owed} day(s)`));
	}
});

/** Refuses every request whose answer would hold `bad`, as Polar answers each stream. */
const refusesDay =
	(...bad: string[]) =>
	(url: string, init: RequestInit): Response | undefined => {
		const asked = new URL(url, FLOW);
		const body =
			asked.pathname === "/api/training/history"
				? (JSON.parse(String(init.body)) as Record<string, string>)
				: undefined;
		const day = asked.searchParams.get("day");
		const nightly = /nightly-recovery\/([\d-]{10})\/([\d-]{10})/.exec(url);
		const from =
			body?.fromDate ??
			(day ? addDays(day, -2) : undefined) ??
			nightly?.[1] ??
			asked.searchParams.get("from");
		const to =
			body?.toDate ??
			(day ? addDays(day, 1) : undefined) ??
			nightly?.[2] ??
			asked.searchParams.get("to");
		return from && to && bad.some((d) => from <= d && d <= to)
			? answer("no", 500)
			: undefined;
	};

/** The fixture's record of a stream, on another day. */
function addDay(data: SiteData, stream: string, day: string, id = 0): void {
	if (stream === "training_sessions") {
		data.training.push({
			...data.training[0],
			id,
			startDate: `${day}T07:12:09`,
		});
		for (const part of [data.summaries, data.details])
			part[id] = { ...(part[RECORDED.id] as object), id };
	} else if (stream === "daily_activity") {
		data.activity[day] = data.activity["2026-11-03"];
	} else if (stream === "sleep") {
		data.sleep.push({ ...data.sleep[0], date: day });
	} else data.nightly.push({ ...data.nightly[0], date: day });
}
const dayOf = (row: Record<string, unknown>): string =>
	String(row.start_time_local ?? row.date).slice(0, 10);

test("a day Polar always refuses keeps no other day out, and is given up after three days, in any stream", async () => {
	for (const stream of ALL.slice(1)) {
		// One refused day among the days every run reads again, one deep in the history.
		for (const bad of ["2026-09-20", "2013-06-10"]) {
			const data = fixtureData();
			const wanted = [addDays(bad, -1), addDays(bad, 1), "2012-02-02"];
			for (const [i, day] of wanted.entries())
				addDay(data, stream, day, 7000000001 + i);
			const got = new Set<string>();
			const said: string[] = [];
			let state: unknown;
			for (let i = 0; i < 40; i += 1) {
				const now = addDays("2026-09-22", i);
				// A night that reaches Polar late, beside the refused day.
				if (i === 12) {
					addDay(data, stream, "2026-09-23", 7000000009);
					wanted.push("2026-09-23");
				}
				const { ctx, out } = context(
					site({ data, override: refusesDay(bad) }),
					[stream],
					{ [stream]: state },
				);
				await collectPolarFlow(
					ctx,
					{ sleep: instant },
					new Date(`${now}T12:00:00Z`),
				);
				for (const row of recordsOf(out, stream)) got.add(dayOf(row));
				state = stateOf(out, stream, state);
				// The sleep report covers 30 nights at least: a refused one takes the newest with it
				// until it is older than that.
				if (stream !== "sleep" || now > addDays(bad, 31))
					assert.equal(readCursor(state).next_day, addDays(now, 1), stream);
				for (const skip of skipsOf(out)) said.push(String(skip.message));
			}
			for (const day of wanted)
				assert.ok(got.has(day), `${stream} ${bad}: ${day} never arrived`);
			assert.equal(readCursor(state).floor, "2011-01-01", stream);
			assert.equal(readCursor(state).owed, undefined, stream);
			assert.equal(
				said.filter((text) => /refused 1 day\(s\) on three/u.test(text)).length,
				1,
				`${stream} ${bad}: ${said.join(" | ")}`,
			);
		}
	}
});

test("refused days stay owed after they leave the days every run reads, and are read once served", async () => {
	const run = async (s: Site, state: unknown, now: string) => {
		const { ctx, out } = context(
			s,
			["daily_activity"],
			{ daily_activity: state },
			{ daily_activity: { since: "2011-01-01" } },
		);
		await collectPolarFlow(ctx, { sleep: instant }, new Date(now));
		return { out, position: readCursor(stateOf(out, "daily_activity", state)) };
	};
	const refused = () => site({ override: refusesDay("2026-11-03") });
	const first = await run(
		refused(),
		{ next_day: "2026-11-05", floor: "2011-01-01" },
		NOW.toISOString(),
	);
	const owed = { from: "2026-11-03", to: "2026-11-03" };
	assert.deepEqual(first.position.owed, [
		{ ...owed, tries: 1, tried: "2026-11-05" },
		// Polar answers four days at once, so today and yesterday came with the refused day.
		{ from: "2026-11-04", to: "2026-11-04" },
		{ from: "2026-11-05", to: "2026-11-05" },
	]);
	// A month on, the day is far behind the 22 days read again.
	const second = await run(refused(), first.position, "2026-12-05T12:00:00Z");
	assert.deepEqual(second.position.owed, [
		{ ...owed, tries: 2, tried: "2026-12-05" },
	]);
	const third = await run(site(), second.position, "2026-12-06T12:00:00Z");
	assert.deepEqual(
		recordsOf(third.out, "daily_activity").map((r) => r.date),
		["2026-11-03"],
	);
	assert.equal(third.position.owed, undefined);
	assert.deepEqual(skipsOf(third.out), []);
});

test("when Polar refuses everything, the run stops after a few requests and saves no position", async () => {
	for (const stream of ALL.slice(1)) {
		const s = site({
			override: (url) =>
				url.includes("/current/user") ? undefined : answer("down", 503),
		});
		const state = { next_day: "2026-11-03", floor: "2024-01-01" };
		const { ctx, out } = context(s, [stream], { [stream]: state });
		await collectPolarFlow(ctx, { sleep: instant }, NOW);
		assert.deepEqual(stateOf(out, stream, state), state, stream);
		assert.equal(skipsOf(out)[0]?.reason, "collection_interrupted", stream);
		assert.ok(s.fetches.length <= 20, `${stream}: ${s.fetches.length}`);
	}
});

/** The position the published version saves. */
const PUBLISHED = { next_day: "2026-11-02", floor: "2024-11-01" };

test("after the update, a session whose samples never answer does not keep the years before it out", async () => {
	const data = fixtureData();
	addDay(data, "training_sessions", "2015-06-01", 7000000001);
	let state: unknown = PUBLISHED;
	const ids = new Set<unknown>();
	const messages: string[] = [];
	for (let day = 5; day <= 12; day += 1) {
		const r = await training(
			site({
				data,
				override: (url) =>
					url.includes(`${RECORDED.id}/details`)
						? answer("upstream", 500)
						: undefined,
			}),
			state,
			`2026-11-${String(day).padStart(2, "0")}T12:00:00Z`,
		);
		for (const row of r.rows) ids.add(row.id);
		messages.push(r.skips.map((skip) => String(skip.message)).join(" "));
		state = r.position;
	}
	assert.ok(ids.has("7000000001"));
	assert.equal(readCursor(state).floor, "2011-01-01");
	// Three days of tries, said once, then quiet.
	assert.equal(
		messages.filter((text) => /asked for on three different days/u.test(text))
			.length,
		1,
	);
	assert.equal(messages.at(-1), "");
});

test("a full refresh over several syncs never empties a saved session it has not reached yet", async () => {
	const data = fixtureData();
	addDay(data, "training_sessions", "2020-06-01", 7000000002);
	let state: unknown = { ...readOnce, sent: [] };
	let refused = 0;
	for (let i = 0; i < 7; i += 1) {
		const r = await training(
			site({
				data,
				override: (url) => {
					if (i === 0 || !url.includes("7000000002/details")) return;
					refused += 1;
					return answer("upstream", 500);
				},
			}),
			state,
			`2026-11-${String(5 + i).padStart(2, "0")}T21:30:00Z`,
			{},
			i === 0 ? "full_refresh" : "incremental",
		);
		state = r.position;
		assert.ok(!r.rows.some((row) => row.id === "7000000002"), `run ${i + 1}`);
	}
	assert.ok(refused > 0);
	assert.equal(readCursor(state).covered, undefined);
});

test("a saved session keeps what Polar no longer has for it", async () => {
	const first = await training(site(), undefined, NOW.toISOString());
	const gone = (part: string) =>
		site({
			override: (url) =>
				url.includes(`${RECORDED.id}/`) && url.endsWith(part)
					? answer("", 404)
					: undefined,
		});
	for (const part of ["summary", "details", ""]) {
		const r = await training(
			gone(part),
			first.position,
			"2026-11-06T12:00:00Z",
		);
		assert.ok(
			!r.rows.some((row) => row.id === String(RECORDED.id)),
			part || "both",
		);
	}
	// One Polar never had an analysis for still takes a new name from the list.
	const bare = await training(gone(""), undefined, NOW.toISOString());
	const again = await training(gone(""), bare.position, "2026-11-06T12:00:00Z");
	assert.ok(again.rows.some((row) => row.id === String(RECORDED.id)));
});

test("an owed session Polar has deleted is forgotten, and owed sessions never use up the history's turn", async () => {
	const deleted = await training(
		site(),
		{
			...readOnce,
			sent: [],
			heart_rate_pending: [{ id: 999, day: "2020-01-01" }],
		},
		NOW.toISOString(),
	);
	assert.equal(deleted.position?.heart_rate_pending, undefined);
	assert.deepEqual(deleted.skips, []);

	const data = fixtureData();
	const pending = Array.from({ length: 40 }, (_, i) => ({
		id: 6000000000 + i,
		day: addDays("2024-01-01", i),
	}));
	for (const { id, day } of pending) addDay(data, "training_sessions", day, id);
	const { position } = await training(
		site({
			data,
			override: (url) =>
				/\/60000000\d\d\/details/.test(url) ? answer("no", 500) : undefined,
		}),
		{
			...readOnce,
			floor: "2024-03-01",
			history_day: "2011-01-01",
			history_floor: "2011-01-01",
			sent: [],
			heart_rate_pending: pending,
		},
		NOW.toISOString(),
	);
	assert.ok(String(position?.history_day) > "2013-01-01");
});

test("owed days that reach over the start of the granted range are asked for inside it", async () => {
	const s = site();
	const { ctx, out } = context(
		s,
		["nightly_recharge"],
		{
			nightly_recharge: {
				next_day: "2026-11-06",
				floor: "2011-01-01",
				owed: [{ from: "2026-03-01", to: "2026-03-28" }],
			},
		},
		{ nightly_recharge: { since: "2026-03-10" } },
	);
	await collectPolarFlow(ctx, { sleep: instant }, NOW);
	assert.ok(s.fetches.some((f) => f.url.endsWith("/2026-03-10/2026-03-28")));
	assert.deepEqual(readCursor(stateOf(out, "nightly_recharge")).owed, [
		{ from: "2026-03-01", to: "2026-03-09" },
	]);
});

test("a grant that ends before the recent days goes on with the history where it stopped", async () => {
	let state: unknown = {
		next_day: "2026-11-06",
		floor: "2024-11-01",
		history_day: "2016-01-01",
		history_floor: "2011-01-01",
	};
	const reached: Array<string | undefined> = [];
	for (let i = 0; i < 2; i += 1) {
		const { ctx, out } = context(
			site(),
			["daily_activity"],
			{ daily_activity: state },
			{ daily_activity: { until: "2023-01-01" } },
		);
		await collectPolarFlow(ctx, { sleep: instant }, NOW);
		state = stateOf(out, "daily_activity", state);
		reached.push(readCursor(state).history_day);
	}
	assert.deepEqual(reached, ["2017-02-04", "2018-03-11"]);
});

test("a history longer than one run allows is read to its first day by the runs after it", async () => {
	for (const mode of ["incremental", "full_refresh"] as const) {
		for (const stream of ALL.slice(1) as Array<keyof typeof PLANS>) {
			const s = site();
			// A full refresh is asked for once, on a position that was already finished.
			let state: unknown =
				mode === "full_refresh"
					? { next_day: "2026-11-05", floor: "2011-01-01", sent: [] }
					: undefined;
			let runs = 0;
			let skips = 1;
			while (skips > 0) {
				runs += 1;
				assert.ok(runs <= 20, `${stream} ${mode}: still not finished`);
				const { ctx, out } = context(
					s,
					[stream],
					{ [stream]: state },
					{},
					runs === 1 ? mode : "incremental",
				);
				await collectPolarFlow(ctx, { sleep: instant }, NOW);
				state = stateOf(out, stream, state);
				skips = skipsOf(out).length;
			}
			assert.ok(runs > 1, stream);
			assert.equal(readCursor(state).floor, "2011-01-01");
			assert.equal(readCursor(state).history_day, undefined);
			if (stream !== "sleep") continue;
			const asked = s.fetches
				.map((f) => new URL(f.url, FLOW).searchParams.get("from") ?? "")
				.map((day) => day.slice(0, 4));
			for (let year = 2011; year <= 2025; year += 1)
				assert.ok(asked.includes(String(year)), `${mode}: ${year} never read`);
		}
	}
});

test("a lost sign-in or a rate limit on old days stops the stream", async () => {
	for (const status of [401, 429]) {
		const s = site({
			override: (url, init) =>
				refusesOldDays(url, init) ? answer("{}", status) : undefined,
		});
		const { ctx, out } = context(
			s,
			["nightly_recharge"],
			{
				nightly_recharge: {
					next_day: "2026-11-03",
					floor: "2026-08-01",
					history_day: "2026-06-01",
					history_floor: "2026-06-01",
				},
			},
			{ nightly_recharge: { since: "2026-06-01" } },
		);
		await collectPolarFlow(ctx, { sleep: instant }, NOW);
		assert.equal(recordsOf(out, "nightly_recharge").length, 2);
		assert.equal(skipsOf(out).length, 1);
		assert.ok(!s.fetches.some((f) => f.url.includes("/2026-06-01/")));
	}
});

test("readCursor keeps the days still owed and the sessions sent, and drops damaged ones", () => {
	const kept = {
		...readOnce,
		owed: [{ from: "2026-10-01", to: "2026-10-04" }],
		sent: [{ ...RECORDED, no_samples: true }],
		heart_rate_pending: [
			{ ...MANUAL, tries: 2, tried: "2026-11-04", saved: true },
		],
		covered: [{ from: "2012-01-01", to: "2013-01-01" }],
	};
	assert.deepEqual(readCursor(kept), kept);
	assert.deepEqual(
		readCursor({
			...readOnce,
			owed: [null, { from: "2026-10-04", to: "2026-10-01" }],
			sent: [null, { id: "x", day: "2026-10-01" }],
		}),
		{ ...readOnce, sent: [] },
	);
});

// ── Probes and sign-in ─────────────────────────────────────────────────────
test("probeSession: signed in is live, signed out is not, an outage is not a sign-out", async () => {
	assert.equal(await probeSession(pageOn(site())), true);
	assert.equal(await probeSession(pageOn(site({ signedIn: false }))), false);
	const down = site({
		override: () => new Response("", { status: 503 }),
	});
	assert.equal(await probeSession(pageOn(down)), true);
});

test("a profile answer in an unknown shape is a live session that collection reports unreadable", async () => {
	const s = site({
		override: (url) =>
			url === "/api/account/users/current/user"
				? new Response('{"account":{"uid":"abc"}}', {
						status: 200,
						headers: { "content-type": "application/json" },
					})
				: undefined,
	});
	assert.equal(await probeSession(pageOn(s)), true);
	const { ctx, out } = context(s, ["profile", "training_sessions"]);
	await collectPolarFlow(ctx, { sleep: instant }, NOW);
	const skips = skipsOf(out);
	assert.deepEqual(
		skips.map((skip) => skip.reason),
		["source_unreadable", "source_unreadable"],
	);
	assert.equal(out.records.length, 0);
});

test("ensureSession returns without a handoff when the session is already there", async () => {
	const s = site({ url: "about:blank" });
	const checkpoints: string[] = [];
	const args = {
		page: pageOn(s),
		checkpoint: async (label: string) => {
			checkpoints.push(label);
		},
	} as unknown as EnsureSessionArgs;
	await makeEnsureSession({ attempts: 2, intervalMs: 0, sleep: instant })(args);
	assert.deepEqual(s.gotos, ["https://flow.polar.com/login"]);
	assert.deepEqual(checkpoints, ["sign-in-page", "sign-in-settle"]);
});

test("the runtime context type stays structurally compatible", () => {
	const typed: (ctx: BrowserCollectContext) => Promise<void> = (ctx) =>
		collectPolarFlow(ctx);
	assert.equal(typeof typed, "function");
});

test("a profile without a user id stops only the streams that need the id", async () => {
	const profile = fixtureData().user as {
		user: Record<string, unknown>;
		localizationInfo: Record<string, unknown>;
	};
	const { id: _id, ...user } = profile.user;
	const noId = (info: Record<string, unknown> | null) =>
		site({
			override: (url) =>
				url === "/api/account/users/current/user"
					? new Response(
							JSON.stringify({ ...profile, user, localizationInfo: info }),
							{ headers: { "content-type": "application/json" } },
						)
					: undefined,
		});
	const whole = context(site(), ALL);
	await collectPolarFlow(whole.ctx, { sleep: instant }, NOW);
	const held = { training_sessions: stateOf(whole.out, "training_sessions") };

	const s = noId(profile.localizationInfo);
	const { ctx, out } = context(s, ALL, held);
	await collectPolarFlow(ctx, { sleep: instant }, NOW);
	for (const stream of ["sleep", "daily_activity", "nightly_recharge"]) {
		assert.ok(recordsOf(out, stream).length > 0, stream);
		assert.deepEqual(recordsOf(out, stream), recordsOf(whole.out, stream));
	}
	// The others only defer older history, as they do on any first sync.
	assert.deepEqual(
		skipsOf(out)
			.filter((skip) => skip.reason !== "polar_flow_history_deferred")
			.map((skip) => [skip.stream, skip.reason]),
		[
			["profile", "source_unreadable"],
			["training_sessions", "source_unreadable"],
		],
	);
	assert.equal(recordsOf(out, "profile").length, 0);
	assert.equal(recordsOf(out, "training_sessions").length, 0);
	assert.deepEqual(
		stateOf(out, "training_sessions", held.training_sessions),
		held.training_sessions,
	);
	assert.ok(
		!s.fetches.some((f) => f.url === "/api/training/history"),
		"training history asked without a user id",
	);

	// 22:30 UTC on 5 November is already 6 November at +02:00.
	const late = new Date("2026-11-05T22:30:00.000Z");
	const lastDay = async (info: Record<string, unknown> | null) => {
		const s = noId(info);
		await collectPolarFlow(context(s, ["sleep"]).ctx, { sleep: instant }, late);
		return s.fetches
			.map((f) => new URL(f.url, FLOW).searchParams.get("to"))
			.filter((to) => to !== null)
			.sort()
			.at(-1);
	};
	assert.equal(await lastDay(profile.localizationInfo), "2026-11-06");
	assert.equal(await lastDay(null), "2026-11-05");
});

test("a day Polar leaves out of an activity answer is asked for again", async () => {
	const data = fixtureData();
	const shown = ["2026-11-01", "2026-11-02", "2026-11-04", "2026-11-05"];
	const s = site({
		data,
		override: (url) =>
			url.startsWith("/api/activity-timeline/loadFour")
				? new Response(
						JSON.stringify(
							Object.fromEntries(
								shown.map((day) => [day, data.activity["2026-11-04"]]),
							),
						),
						{
							status: 200,
							headers: { "content-type": "application/json" },
						},
					)
				: undefined,
	});
	const { ctx, out } = context(
		s,
		["daily_activity"],
		{},
		{ daily_activity: { since: "2026-11-01" } },
	);
	await collectPolarFlow(ctx, { sleep: instant }, NOW);
	assert.equal(skipsOf(out)[0]?.reason, "polar_flow_days_deferred");
});

test("a day Polar never gives is asked for on three days, then said once and closed", async () => {
	const data = fixtureData();
	let state: unknown;
	const messages: string[] = [];
	const owed: unknown[] = [];
	for (const day of ["05", "05", "06", "07", "08", "09"]) {
		const s = site({
			data,
			override: (url) => {
				if (!url.startsWith("/api/activity-timeline/loadFour"))
					return undefined;
				// On the 6th the answer about the owed day holds no day at all.
				const given =
					day === "06"
						? []
						: ["01", "02", "04", "05", "06", "07", "08", "09"].map(
								(d) => [`2026-11-${d}`, data.activity["2026-11-04"]],
							);
				return new Response(JSON.stringify(Object.fromEntries(given)), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			},
		});
		const { ctx, out } = context(
			s,
			["daily_activity"],
			{ daily_activity: state },
			{ daily_activity: { since: "2026-11-01" } },
		);
		await collectPolarFlow(
			ctx,
			{ sleep: instant },
			new Date(`2026-11-${day}T21:30:00Z`),
		);
		state = stateOf(out, "daily_activity", state);
		messages.push(String(skipsOf(out)[0]?.message));
		owed.push((state as { owed?: unknown }).owed);
	}
	for (const message of messages.slice(0, 2))
		assert.match(message, /left 1 day\(s\) out .* ask for them again/u);
	// The empty answer on the 6th also omits the new day itself.
	assert.match(messages[2] ?? "", /left 2 day\(s\) out .* ask for them again/u);
	assert.match(messages[3] ?? "", /has nothing for 1 day\(s\).*A full refresh/u);
	assert.doesNotMatch(messages.join(" "), /not in the shape expected/u);
	assert.deepEqual(messages.slice(4), ["undefined", "undefined"]);
	assert.deepEqual(owed[2], [
		{
			from: "2026-11-03",
			to: "2026-11-03",
			tries: 2,
			tried: "2026-11-06",
			read: true,
		},
		{ from: "2026-11-06", to: "2026-11-06", tries: 1, tried: "2026-11-06", read: true },
	]);
});

test("a summary about another session leaves the session owed", async () => {
	const data = fixtureData();
	data.summaries["8349588454"] = data.summaries["8351200017"];
	const { ctx, out } = context(
		site({ data }),
		["training_sessions"],
		{},
		{ training_sessions: { since: "2026-11-01" } },
	);
	await collectPolarFlow(ctx, { sleep: instant }, NOW);
	assert.equal(recordsOf(out, "training_sessions").length, 2);
	assert.equal(skipsOf(out)[0]?.reason, "polar_flow_days_deferred");
});

test("the only day missing from an activity window is owed even for an empty answer", async () => {
	const s = site({
		data: fixtureData(),
		override: (url) => url.startsWith("/api/activity-timeline/loadFour")
			? Response.json({})
			: undefined,
	});
	const { ctx, out } = context(s, ["daily_activity"], {}, {
		daily_activity: { since: "2026-11-03", until: "2026-11-04" },
	});
	await collectPolarFlow(ctx, { sleep: instant }, NOW);
	assert.equal(skipsOf(out)[0]?.reason, "polar_flow_days_deferred");
	assert.match(String(skipsOf(out)[0]?.message), /left 1 day/);
});
