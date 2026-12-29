// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Layer 2: collectGarminBrowser through its seams. A fake page answers each in-page read with a
 * scripted PageFetch chosen by its path, by default from fake-garmin.ts over the fixtures; pacing
 * is zero and the clock fixed. Records go through makeRecordingEmit(validateRecord), as the
 * runtime's would.
 *
 * The fixture account's time zone is Pacific/Auckland: at NOW the owner's day is 21 September,
 * while it is still the 20th in UTC and in Sydney, the two zones these tests run under.
 */

import assert from "node:assert/strict";
import { recordFingerprint } from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import { test } from "node:test";
import { evaluateStreamCoherence } from "@pdpp/reference-contract/evidence";
import type {
	EmittedMessage,
	StreamScope,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	makeRecordingEmit,
	type RecordingEmit,
	savedPosition,
} from "../../packages/polyfill-connectors/src/test-harness.ts";
import {
	fixtureData,
	garminApi,
	type Answer as SiteAnswer,
	type SiteData,
} from "./fake-garmin.ts";
import {
	APP_URL,
	collectGarminBrowser,
	type GarminCollectContext,
	HISTORY_FLOOR,
	ORIGIN,
	type Pacing,
	type PageFetch,
	PROBE_PATH,
	STREAMS,
} from "./index.ts";
import { type Stream, validateRecord } from "./schemas.ts";

const NOW = new Date("2026-09-20T13:30:00.000Z");
/** The owner's day at NOW, in Pacific/Auckland. */
const TODAY = "2026-09-21";
/** Ninety days back to and including TODAY: where a first run's forward read starts. */
const FLOOR = "2026-06-24";
/**
 * A cursor whose full-history walk is done at FLOOR: seeded where a test is about something
 * else, so no history chunk is read. A first run does not save this: see FIRST_DAY/FIRST_RANGE.
 */
const FULL = { next_day: "2026-09-22", floor: FLOOR, history_exhausted: true };
/** A day stream after a first run: ninety forward days fill the cap, history deferred whole. */
/** Windows per run enough to walk every history chunk down to the 2008 floor in one run. */
const WALK_WINDOWS = 400;
const FIRST_DAY = { next_day: "2026-09-22", floor: FLOOR };
/**
 * A range stream after a first run that walked to the end: four forward windows, then every
 * empty 28-day history chunk below FLOOR down to 2008-01-01 (the helper's pacing allows it).
 */
const FIRST_RANGE = {
	next_day: "2026-09-22",
	floor: "2008-01-01",
	history_exhausted: true,
};
/** Every stream's cursor after a first run. */
const FIRST_STATES = {
	daily_summaries: FIRST_DAY,
	sleep: FIRST_RANGE,
	hrv: FIRST_RANGE,
	training_status: FIRST_DAY,
	activities: FIRST_RANGE,
	heart_rate: FIRST_DAY,
};
/** The day streams a first run defers (garmin_browser_history_deferred) once its ninety days are read. */
const DEFERRED = ["daily_summaries", "training_status", "heart_rate"] as const;
/** A first run's windows: 28 days each, the last cut at TODAY. */
const WINDOWS = [
	["2026-06-24", "2026-07-21"],
	["2026-07-22", "2026-08-18"],
	["2026-08-19", "2026-09-15"],
	["2026-09-16", "2026-09-21"],
];
/**
 * The windows a range stream re-reads on a run from FULL the same day: from four weeks before the
 * last run's day, TODAY, to TODAY.
 */
const AGAIN = [
	["2026-08-24", "2026-09-20"],
	[TODAY, TODAY],
] as const;
const IDS: Record<Stream, string[]> = {
	daily_summaries: ["2026-09-16"],
	sleep: ["2026-09-15", "2026-09-16"],
	hrv: ["2026-09-14", "2026-09-15", "2026-09-16"],
	training_status: ["2026-09-16"],
	activities: ["41000101", "41000102"],
	heart_rate: ["2026-09-16"],
};
const COUNTS = Object.fromEntries(
	STREAMS.map((stream) => [stream, IDS[stream].length]),
);

const SIGN_IN = { action: "refresh_credentials", retryable: false };
const RETRY = { action: "retry_by_runtime", retryable: true };
const UPGRADE = { action: "retry_on_connector_upgrade", retryable: false };

/** A retry span; one day when `to` is left out. */
const span = (from: string, to = from) => ({ from, to });

const addDays = (day: string, n: number): string =>
	new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000)
		.toISOString()
		.slice(0, 10);
/** Every day from `from` to `to`, both included. */
function daysFrom(from: string, to: string): string[] {
	const days: string[] = [];
	for (let day = from; day <= to; day = addDays(day, 1)) days.push(day);
	return days;
}

/**
 * The empty history chunks below `floor`, newest first, as [from, to] windows: whole 28-day
 * chunks down to the 2008-01-01 floor, the last cut to it.
 */
const historyWindows = (floor: string = FLOOR): Array<[string, string]> => {
	const windows: Array<[string, string]> = [];
	for (let to = addDays(floor, -1); to >= HISTORY_FLOOR; ) {
		const from = addDays(to, -27);
		windows.push([from < HISTORY_FLOOR ? HISTORY_FLOOR : from, to]);
		to = addDays(to, -28);
	}
	return windows;
};

// ── Garmin's answers ───────────────────────────────────────────────────────
type Answer = (path: string) => PageFetch;
const respond = ({ status, contentType, body }: SiteAnswer): PageFetch => ({
	kind: "response",
	status,
	contentType,
	retryAfter: null,
	body,
});
/** The fake account: by default, the fixtures. `change` edits it before each answer (garminApi). */
function site(
	edit: (data: SiteData) => void = () => {},
	change?: (data: SiteData, path: string) => void,
): Answer {
	const data = fixtureData();
	edit(data);
	const api = garminApi(data, change);
	return (path) => respond(api(path));
}
const response = (
	status: number,
	body = "",
	contentType = "text/plain",
	retryAfter: string | null = null,
): PageFetch => ({ kind: "response", status, contentType, retryAfter, body });
const json = (value: unknown): PageFetch =>
	response(200, JSON.stringify(value), "application/json");

/** `base`, except that paths `when` matches answer `answer`, the first `times` times they are read. */
function except(
	base: Answer,
	when: (path: string) => boolean,
	answer: PageFetch | ((path: string) => PageFetch),
	times = Number.POSITIVE_INFINITY,
): Answer {
	let used = 0;
	return (path) => {
		if (!when(path) || used >= times) return base(path);
		used += 1;
		return typeof answer === "function" ? answer(path) : answer;
	};
}

const DAILY = "/gc-api/usersummary-service/usersummary/daily?calendarDate=";
const TRAINING = "/gc-api/metrics-service/metrics/trainingstatus/daily/";
const SLEEP = "/gc-api/sleep-service/stats/sleep/daily/";
const HRV = "/gc-api/hrv-service/hrv/daily/";
const ACTIVITIES = "/gc-api/activitylist-service/activities/search/activities?";
const HEART_RATE = "/gc-api/wellness-service/wellness/dailyHeartRate?date=";
/** AGAIN's sleep and HRV reads. */
const SLEEP_AGAIN = AGAIN.map(([from, to]) => `${SLEEP}${from}/${to}`);
const HRV_AGAIN = AGAIN.map(([from, to]) => `${HRV}${from}/${to}`);
const PREFIX: Record<Stream, string> = {
	daily_summaries: DAILY,
	sleep: SLEEP,
	hrv: HRV,
	training_status: TRAINING,
	activities: ACTIVITIES,
	heart_rate: HEART_RATE,
};
/** The daily summaries' range read, which daily_summaries asks for before its days. */
const SUMMARY_RANGE = "/gc-api/usersummary-service/v2/dailysummaries?";
const streamOf = (path: string): string =>
	path === PROBE_PATH
		? "settings"
		: path.startsWith(SUMMARY_RANGE)
			? "daily_summaries"
			: (STREAMS.find((stream) => path.startsWith(PREFIX[stream])) ??
				"unknown");
const isStream =
	(stream: Stream) =>
	(path: string): boolean =>
		path.startsWith(PREFIX[stream]);
const isPath =
	(wanted: string) =>
	(path: string): boolean =>
		path === wanted;
/** The day a daily read asks for. */
const dayOf = (path: string): string => path.slice(path.length - 10);
/** The window a range read asks for, and for activities its offset and page size. */
function windowOf(path: string): {
	from: string;
	to: string;
	start?: number;
	limit?: number;
} {
	if (path.startsWith(ACTIVITIES)) {
		const query = new URLSearchParams(path.slice(ACTIVITIES.length));
		return {
			from: query.get("startDate") ?? "",
			to: query.get("endDate") ?? "",
			start: Number(query.get("start")),
			limit: Number(query.get("limit")),
		};
	}
	const [from = "", to = ""] = path.split("/").slice(-2);
	return { from, to };
}
/** A range read of `stream` whose window starts on `from`. */
const windowFrom =
	(stream: Stream, from: string) =>
	(path: string): boolean =>
		isStream(stream)(path) && windowOf(path).from === from;

// ── The fake page ──────────────────────────────────────────────────────────
interface Fake {
	page: GarminCollectContext["page"];
	/** Every in-page read's path, in order. */
	paths: string[];
	/** Every navigation. */
	visits: string[];
	/** Reads (by stream) and pauses, interleaved. */
	log: string[];
	/** Every evaluate argument, to check what crosses into the page. */
	args: Array<Record<string, unknown>>;
	sleep: (ms: number) => Promise<void>;
}

/**
 * connect.garmin.com, signed in. Off the app's origin (`startsOn`), every read answers
 * wrong_origin, as the in-page check does, until a goto lands on `landsOn` (by default the app).
 */
function fakeGarmin(
	answer: Answer = site(),
	options: { startsOn?: string; landsOn?: string } = {},
): Fake {
	const paths: string[] = [];
	const visits: string[] = [];
	const log: string[] = [];
	const args: Array<Record<string, unknown>> = [];
	let origin = options.startsOn ?? ORIGIN;
	const page = {
		goto: (url: string) => {
			visits.push(url);
			origin = options.landsOn ?? ORIGIN;
			return Promise.resolve(null);
		},
		evaluate: (
			_fn: unknown,
			arg: { path: string } & Record<string, unknown>,
		) => {
			args.push(arg);
			paths.push(arg.path);
			log.push(`read ${streamOf(arg.path)}`);
			if (origin !== ORIGIN)
				return Promise.resolve({ kind: "wrong_origin", origin });
			return Promise.resolve(answer(arg.path));
		},
	} as unknown as GarminCollectContext["page"];
	const sleep = (ms: number): Promise<void> => {
		log.push(`sleep ${ms}`);
		return Promise.resolve();
	};
	return { args, log, page, paths, sleep, visits };
}
const pathsOf = (fake: Fake, stream: Stream): string[] =>
	fake.paths.filter(isStream(stream));
const sleepsOf = (fake: Fake): string[] =>
	fake.log.filter((entry) => entry.startsWith("sleep"));

// ── Running and reading a collection ───────────────────────────────────────
type Range = { since?: string; until?: string };
interface RunOptions {
	mode?: "full_refresh" | "incremental";
	now?: Date;
	pacing?: Partial<Pacing>;
	ranges?: Partial<Record<Stream, Range>>;
	state?: Record<string, unknown>;
	streams?: readonly Stream[];
}
async function collect(
	fake: Fake,
	options: RunOptions = {},
): Promise<RecordingEmit> {
	const h = makeRecordingEmit(validateRecord);
	const requested = new Map<string, StreamScope>();
	for (const name of options.streams ?? STREAMS) {
		const range = options.ranges?.[name];
		requested.set(name, range ? { name, time_range: range } : { name });
	}
	await collectGarminBrowser(
		{
			collectionMode: options.mode ?? "incremental",
			emit: h.emit,
			emitRecord: h.emitRecord,
			page: fake.page,
			requested,
			state: options.state ?? {},
		},
		// A cap of 40 windows would stop a first run's history walk, now 240 chunks long, partway.
		{
			requestDelayMs: 0,
			sleep: fake.sleep,
			maxWindowsPerRun: WALK_WINDOWS,
			...options.pacing,
		},
		options.now ?? NOW,
	);
	const actual = savedPosition(h.protocolMessages,"activities") as {fingerprints?:Record<string,string>;activity_fingerprint_scope?:string}|undefined;
	if(actual) {
		const scope=recordFingerprint(requested.get("activities") as Record<string,unknown>);
		const prior=options.state?.activities as {fingerprints?:Record<string,string>;activity_fingerprint_scope?:string}|undefined;
		const expected={...(prior?.activity_fingerprint_scope===scope?prior.fingerprints:{})};
		for(const row of h.emitted) if(row.stream==="activities") expected[String(row.data.id)]=recordFingerprint(row.data);
		assert.deepEqual(actual.fingerprints??{},expected,"activity fingerprints exactly match delivered rows and their carried history");
		if(Object.keys(expected).length) assert.equal(actual.activity_fingerprint_scope,scope);
	}
	return h;
}

type Message<T extends EmittedMessage["type"]> = Extract<
	EmittedMessage,
	{ type: T }
>;
const messagesOf = <T extends EmittedMessage["type"]>(
	h: RecordingEmit,
	type: T,
): Array<Message<T>> =>
	h.protocolMessages.filter(
		(message): message is Message<T> => message.type === type,
	);
const idsOf = (h: RecordingEmit, stream: Stream): unknown[] =>
	h.emitted
		.filter((record) => record.stream === stream)
		.map((record) => record.data.id);
const countsOf = (h: RecordingEmit): Record<string, number> =>
	Object.fromEntries(
		STREAMS.map((stream) => [stream, idsOf(h, stream).length]),
	);
const progressOf = (h: RecordingEmit) =>
	messagesOf(h, "PROGRESS").map(({ stream, count }) => ({ stream, count }));
/** Each PROGRESS line's stream, count and words. */
const progressLines = (h: RecordingEmit) =>
	messagesOf(h, "PROGRESS").map(({ stream, count, message }) => ({
		stream,
		count,
		message,
	}));
const everyStream = <T>(
	value: T,
	streams: readonly Stream[] = STREAMS,
): Record<string, T> =>
	Object.fromEntries(streams.map((stream) => [stream, value]));

/**
 * The cursor each stream's next run starts from, by the app's rule (savedPosition), asserting there
 * is at most one STATE per stream.
 */
function statesOf(h: RecordingEmit): Record<string, unknown> {
	const states: Record<string, unknown> = {};
	for (const message of messagesOf(h, "STATE")) {
		assert.equal(
			Object.hasOwn(states, message.stream),
			false,
			`${message.stream}: one STATE`,
		);
		const kept = savedPosition(h.protocolMessages, message.stream);
		if (kept !== undefined) states[message.stream] = kept;
	}
	return states;
}
/** Existing day-position assertions are exact after excluding only the two
 * orthogonal new activity replay/fingerprint fields. The fixture asserts the
 * fingerprint map independently and reuses the whole raw state for resyncs. */
function dayStatesOf(h: RecordingEmit): Record<string,unknown> {
	const states=statesOf(h);
	if(states.activities) {
		const {fingerprints:_fingerprints,activity_replay:_replay,activity_fingerprint_scope:_scope,...day}=states.activities as Record<string,unknown>;
		states.activities=day;
	}
	return states;
}


/** One SKIP_RESULT per stream named, in stream order, each with this reason and hint. */
function assertSkips(
	h: RecordingEmit,
	reason: string,
	hint: object,
	streams: readonly Stream[] = STREAMS,
): void {
	const skips = messagesOf(h, "SKIP_RESULT");
	assert.deepEqual(
		skips.map((skip) => skip.stream),
		[...streams],
	);
	for (const skip of skips) {
		assert.equal(skip.reason, reason, skip.stream);
		assert.deepEqual(skip.recovery_hint, hint, skip.stream);
	}
}

/** Each SKIP_RESULT as [stream, reason], in order: for runs mixing a failure with deferrals. */
const skipPairs = (h: RecordingEmit): Array<[string, string]> =>
	messagesOf(h, "SKIP_RESULT").map(({ stream, reason }) => [stream, reason]);

/** No stream emits a record, a PROGRESS or a SKIP after its STATE. */
function assertStateLast(h: RecordingEmit): void {
	for (const stream of STREAMS) {
		const state = h.events.findIndex(
			(event) =>
				event.kind === "message" &&
				event.message.type === "STATE" &&
				event.message.stream === stream,
		);
		if (state < 0) continue;
		const last = h.events.findLastIndex((event) =>
			event.kind === "message"
				? event.message.type !== "STATE" &&
					"stream" in event.message &&
					event.message.stream === stream
				: event.stream === stream,
		);
		assert.ok(
			last < state,
			`${stream}: records, PROGRESS and SKIP before STATE`,
		);
	}
}

// ── First run ──────────────────────────────────────────────────────────────
test("collect: a first run emits every fixture record once; range streams walk their empty history chunks down to 2008, day streams defer history after ninety forward days", async () => {
	const fake = fakeGarmin();
	const h = await collect(fake);
	assert.deepEqual(countsOf(h), COUNTS);
	for (const stream of STREAMS)
		assert.deepEqual(idsOf(h, stream), IDS[stream], stream);
	assertSkips(h, "garmin_browser_history_deferred", RETRY, DEFERRED);
	assert.deepEqual(messagesOf(h, "PROGRESS"), []);
	assert.deepEqual(dayStatesOf(h), FIRST_STATES);
	assert.deepEqual(
		messagesOf(h, "STATE").map(({ stream }) => stream),
		[...STREAMS],
	);
	assertStateLast(h);
	for (const stream of STREAMS) {
		const last = h.events.findLastIndex(
			(event) => event.kind === "record" && event.stream === stream,
		);
		const state = h.events.findIndex(
			(event) =>
				event.kind === "message" &&
				event.message.type === "STATE" &&
				event.message.stream === stream,
		);
		assert.ok(last >= 0 && state > last, `${stream}: records, then STATE`);
	}
});

test("collect: reads settings once, then each day of the daily streams and 28-day windows of the range streams, every path a handle-free GET under /gc-api", async () => {
	const fake = fakeGarmin();
	await collect(fake);
	assert.equal(fake.paths[0], PROBE_PATH);
	assert.equal(fake.paths.filter((path) => path === PROBE_PATH).length, 1);
	assert.deepEqual(fake.visits, [], "on the app already: no navigation");
	const days = daysFrom(FLOOR, TODAY);
	assert.equal(days.length, 90);
	assert.deepEqual(
		pathsOf(fake, "daily_summaries"),
		days.map((day) => `${DAILY}${day}`),
	);
	assert.deepEqual(
		pathsOf(fake, "training_status"),
		days.map((day) => `${TRAINING}${day}`),
	);
	assert.deepEqual(
		pathsOf(fake, "heart_rate"),
		days.map((day) => `${HEART_RATE}${day}`),
	);
	// Forward windows, then the empty history chunks below the floor, down to 2008.
	const windows = [...WINDOWS, ...historyWindows()];
	assert.deepEqual(
		pathsOf(fake, "sleep"),
		windows.map(([from, to]) => `${SLEEP}${from}/${to}`),
	);
	assert.deepEqual(
		pathsOf(fake, "hrv"),
		windows.map(([from, to]) => `${HRV}${from}/${to}`),
	);
	assert.deepEqual(
		pathsOf(fake, "activities"),
		windows.map(
			([from, to]) =>
				`${ACTIVITIES}startDate=${from}&endDate=${to}&start=0&limit=100`,
		),
	);
	// The fixtures' site does not answer the summaries' range: one read of it, the newest
	// window before today, then every day.
	assert.deepEqual(
		fake.paths.filter((path) => path.startsWith(SUMMARY_RANGE)),
		[`${SUMMARY_RANGE}startDate=2026-09-16&endDate=2026-09-20`],
	);
	const walked = WINDOWS.length + historyWindows().length;
	assert.equal(
		fake.paths.length,
		1 + 1 + 90 + walked + walked + 90 + walked + 90,
	);
	// Streams one after another, in manifest order.
	const order = fake.paths
		.map(streamOf)
		.filter((name, i, all) => name !== all[i - 1]);
	assert.deepEqual(order, ["settings", ...STREAMS]);
	for (const path of fake.paths) {
		assert.match(path, /^\/gc-api\//);
		assert.doesNotMatch(path, /fixture-owner|displayName|epoch\/request/i);
	}
	for (const arg of fake.args) {
		assert.deepEqual(Object.keys(arg).toSorted(), ["origin", "path"]);
		assert.equal(arg.origin, ORIGIN);
	}
	for (const [from, to] of windows) {
		const span =
			(Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) /
				86_400_000 +
			1;
		assert.ok(span <= 28, `${from}..${to}`);
	}
});

test("collect: pauses before each read after the first, never after the last", async () => {
	const fake = fakeGarmin();
	await collect(fake, { pacing: { requestDelayMs: 5 } });
	assert.equal(fake.log[0], "read settings");
	assert.equal(fake.log.at(-1), "read heart_rate");
	for (let i = 1; i < fake.log.length; i += 1) {
		const pair = [fake.log[i - 1], fake.log[i]];
		assert.ok(
			pair[0]?.startsWith("read") !== pair[1]?.startsWith("read"),
			`reads and pauses alternate at ${i}: ${pair.join(", ")}`,
		);
	}
	assert.ok(sleepsOf(fake).every((entry) => entry === "sleep 5"));
	assert.equal(sleepsOf(fake).length, fake.paths.length - 1);
});

// ── Scope ──────────────────────────────────────────────────────────────────
test("collect: only the requested stream is read, emitted and checkpointed", async () => {
	const fake = fakeGarmin();
	const h = await collect(fake, { streams: ["sleep"] });
	assert.deepEqual(
		new Set(fake.paths.map(streamOf)),
		new Set(["settings", "sleep"]),
	);
	assert.deepEqual(
		new Set(h.emitted.map((record) => record.stream)),
		new Set(["sleep"]),
	);
	assert.deepEqual(idsOf(h, "sleep"), IDS.sleep);
	assert.deepEqual(dayStatesOf(h), { sleep: FIRST_RANGE });
	for (const message of h.protocolMessages) {
		assert.equal("stream" in message ? message.stream : "sleep", "sleep");
	}
});

test("collect: with no stream requested, reads, pauses and emits nothing", async () => {
	const fake = fakeGarmin();
	const h = await collect(fake, { streams: [] });
	assert.deepEqual(fake.log, []);
	assert.deepEqual(fake.visits, []);
	assert.deepEqual(h.events, []);
});

// ── The owner's today ──────────────────────────────────────────────────────
/** Still the 20th in UTC; already the 21st in Sydney and in Kiritimati. */
const LATE = new Date("2026-09-20T23:30:00.000Z");

test("collect: the last day read is the owner's today in the site's time zone, whatever the process's zone", async () => {
	const cases: Array<[string, unknown, Date, string]> = [
		// UTC and Sydney still on the 20th, Auckland on the 21st.
		["Auckland", "Pacific/Auckland", NOW, "2026-09-21"],
		["Sydney", "Australia/Sydney", NOW, "2026-09-20"],
		// Sydney on the 21st, Los Angeles still on the 20th.
		["Los Angeles", "America/Los_Angeles", LATE, "2026-09-20"],
		["Sydney, late", "Australia/Sydney", LATE, "2026-09-21"],
	];
	for (const [label, timeZone, now, today] of cases) {
		const fake = fakeGarmin(
			site((data) => {
				data.settings = { displayName: "fixture-owner", timeZone };
			}),
		);
		const h = await collect(fake, { now, streams: ["daily_summaries"] });
		const days = pathsOf(fake, "daily_summaries").map(dayOf);
		assert.equal(days.at(-1), today, label);
		assert.equal(days[0], addDays(today, -89), label);
		assert.deepEqual(
			dayStatesOf(h),
			{
				daily_summaries: {
					next_day: addDays(today, 1),
					floor: addDays(today, -89),
				},
			},
			label,
		);
	}
});

test("collect: with no zone, or one Intl does not know, the owner's today is the UTC day, not the process's", async () => {
	// A process a day ahead of UTC at LATE, whatever zone the suite runs under; Node applies it at once.
	const saved = process.env.TZ;
	process.env.TZ = "Pacific/Kiritimati";
	try {
		const zones = [undefined, "Mars/Olympus_Mons"];
		const runs = await Promise.all(
			zones.map(async (timeZone) => {
				const fake = fakeGarmin(
					site((data) => {
						data.settings = { displayName: "fixture-owner", timeZone };
					}),
				);
				const h = await collect(fake, {
					now: LATE,
					streams: ["daily_summaries"],
				});
				return { days: pathsOf(fake, "daily_summaries").map(dayOf), h };
			}),
		);
		for (const [i, { days, h }] of runs.entries()) {
			const label = String(zones[i]);
			assert.equal(days.at(-1), "2026-09-20", label);
			assert.deepEqual(
				dayStatesOf(h),
				{ daily_summaries: { next_day: "2026-09-21", floor: "2026-06-23" } },
				label,
			);
		}
	} finally {
		if (saved === undefined) Reflect.deleteProperty(process.env, "TZ");
		else process.env.TZ = saved;
	}
});

// ── Fail closed: the settings read ─────────────────────────────────────────
interface Failure {
	answer: PageFetch;
	hint: object;
	label: string;
	reason: string;
	/** Reads of settings, the refresh's included. */
	reads?: number;
}
const SETTINGS_FAILURES: Failure[] = [
	{
		label: "401",
		answer: response(401),
		reason: "sign_in_required",
		hint: SIGN_IN,
	},
	{
		label: "403, even after reloading the app",
		answer: response(403),
		reason: "sign_in_required",
		hint: SIGN_IN,
		reads: 2,
	},
	{
		label: "500",
		answer: response(500, "<html></html>", "text/html"),
		reason: "collection_interrupted",
		hint: RETRY,
	},
	{
		label: "a network error",
		answer: { kind: "network_error", message: "TypeError" },
		reason: "collection_interrupted",
		hint: RETRY,
	},
	{
		label: "a 404 page",
		answer: response(404, "<html></html>", "text/html"),
		reason: "source_unreadable",
		hint: UPGRADE,
	},
	{
		label: "a 400",
		answer: response(
			400,
			'{"message":"bad","error":"BadRequest"}',
			"application/json",
		),
		reason: "source_unreadable",
		hint: UPGRADE,
	},
	{
		label: "a 200 HTML page",
		answer: response(200, "<!doctype html>", "text/html; charset=utf-8"),
		reason: "source_unreadable",
		hint: UPGRADE,
	},
	{
		label: "a 200 that does not parse",
		answer: response(200, "{not json", "application/json"),
		reason: "source_unreadable",
		hint: UPGRADE,
	},
];

for (const failure of SETTINGS_FAILURES) {
	test(`collect: settings answering ${failure.label} skips every stream (${failure.reason}) and saves no cursor`, async () => {
		const fake = fakeGarmin((path) =>
			path === PROBE_PATH ? failure.answer : assert.fail(`read ${path}`),
		);
		const h = await collect(fake);
		assert.deepEqual(
			fake.paths,
			Array(failure.reads ?? 1).fill(PROBE_PATH),
			"no stream read",
		);
		assert.deepEqual(fake.visits, failure.reads === 2 ? [APP_URL] : []);
		assertSkips(h, failure.reason, failure.hint);
		assert.deepEqual(h.emitted, []);
		assert.deepEqual(messagesOf(h, "STATE"), []);
		assert.deepEqual(messagesOf(h, "PROGRESS"), []);
	});
}

test("collect: settings still rate limited after two 30 s waits skips every stream and saves no cursor", async () => {
	const fake = fakeGarmin(() => response(429));
	const h = await collect(fake);
	assert.deepEqual(fake.paths, [PROBE_PATH, PROBE_PATH, PROBE_PATH]);
	assert.deepEqual(sleepsOf(fake), ["sleep 30000", "sleep 30000"]);
	assertSkips(h, "collection_interrupted", RETRY);
	assert.deepEqual(messagesOf(h, "STATE"), []);
});

test("collect: off the app, the settings read goes to the app once and reads again; nothing else navigates", async () => {
	const fake = fakeGarmin(site(), { startsOn: "null" });
	const h = await collect(fake);
	assert.deepEqual(fake.paths.slice(0, 2), [PROBE_PATH, PROBE_PATH]);
	assert.deepEqual(fake.visits, [APP_URL]);
	assert.deepEqual(countsOf(h), COUNTS);
	assertSkips(h, "garmin_browser_history_deferred", RETRY, DEFERRED);
});

for (const [label, startsOn] of [
	["Garmin's sign-in host", "https://sso.garmin.com"],
	["about:blank", "null"],
] as const) {
	test(`collect: a settings read still on ${label} after one navigation skips every stream`, async () => {
		const fake = fakeGarmin(site(), { startsOn, landsOn: startsOn });
		const h = await collect(fake);
		assert.deepEqual(fake.visits, [APP_URL]);
		assert.deepEqual(fake.paths, [PROBE_PATH, PROBE_PATH]);
		const sso = startsOn.startsWith("https://sso.");
		assertSkips(
			h,
			sso ? "sign_in_required" : "collection_interrupted",
			sso ? SIGN_IN : RETRY,
		);
		assert.deepEqual(messagesOf(h, "STATE"), []);
	});
}

test("collect: an app page with no token, even after one navigation, asks the owner to sign in", async () => {
	const fake = fakeGarmin(() => ({ kind: "no_token" }));
	const h = await collect(fake);
	assert.deepEqual(fake.visits, [APP_URL]);
	assertSkips(h, "sign_in_required", SIGN_IN);
});

// ── Fail closed: during a stream ───────────────────────────────────────────
const STREAM_FAILURES: Array<{
	label: string;
	answer: PageFetch;
	reason: string;
	hint: object;
}> = [
	{
		label: "500",
		answer: response(500),
		reason: "collection_interrupted",
		hint: RETRY,
	},
	{
		label: "a network error",
		answer: { kind: "network_error", message: "AbortError" },
		reason: "collection_interrupted",
		hint: RETRY,
	},
	{
		label: "another origin",
		answer: { kind: "wrong_origin", origin: "https://www.garmin.com" },
		reason: "collection_interrupted",
		hint: RETRY,
	},
	{
		label: "a 404 page",
		answer: response(404, "<html></html>", "text/html"),
		reason: "source_unreadable",
		hint: UPGRADE,
	},
	{
		label: "a 200 HTML page",
		answer: response(200, "<html></html>", "text/html"),
		reason: "source_unreadable",
		hint: UPGRADE,
	},
];

for (const failure of STREAM_FAILURES) {
	test(`collect: a later day answering ${failure.label} skips that stream alone, its cursor at the day before`, async () => {
		const fake = fakeGarmin(
			except(site(), isPath(`${DAILY}2026-09-18`), failure.answer),
		);
		const h = await collect(fake);
		// The failure, then the day streams deferring their history.
		assert.deepEqual(skipPairs(h), [
			["daily_summaries", failure.reason],
			["training_status", "garmin_browser_history_deferred"],
			["heart_rate", "garmin_browser_history_deferred"],
		]);
		assert.deepEqual(
			idsOf(h, "daily_summaries"),
			IDS.daily_summaries,
			"the day before the failure kept",
		);
		assert.equal(
			pathsOf(fake, "daily_summaries").at(-1),
			`${DAILY}2026-09-18`,
			"no day read after it",
		);
		assert.deepEqual(dayStatesOf(h), {
			...FIRST_STATES,
			daily_summaries: { next_day: "2026-09-18", floor: FLOOR },
		});
		for (const stream of STREAMS.slice(1))
			assert.deepEqual(idsOf(h, stream), IDS[stream], stream);
		assertStateLast(h);
	});
}

test("collect: a stream whose first read fails saves no cursor, and the next stream goes on", async () => {
	const fake = fakeGarmin(except(site(), isStream("hrv"), response(503)));
	const h = await collect(fake);
	assert.deepEqual(skipPairs(h), [
		["daily_summaries", "garmin_browser_history_deferred"],
		["hrv", "collection_interrupted"],
		["training_status", "garmin_browser_history_deferred"],
		["heart_rate", "garmin_browser_history_deferred"],
	]);
	assert.equal(pathsOf(fake, "hrv").length, 1);
	const states = dayStatesOf(h);
	assert.equal(Object.hasOwn(states, "hrv"), false);
	const { hrv: _failed, ...rest } = FIRST_STATES;
	assert.deepEqual(states, rest);
});

test("collect: sign-in lost partway skips that stream and every later one with refresh_credentials, reading nothing more", async () => {
	const fake = fakeGarmin(
		except(site(), isPath(`${TRAINING}2026-09-17`), response(401)),
	);
	const h = await collect(fake);
	assert.deepEqual(skipPairs(h), [
		["daily_summaries", "garmin_browser_history_deferred"],
		["training_status", "sign_in_required"],
		["activities", "sign_in_required"],
		["heart_rate", "sign_in_required"],
	]);
	assert.deepEqual(
		[...pathsOf(fake, "activities"), ...pathsOf(fake, "heart_rate")],
		[],
		"nothing read after the sign-in was lost",
	);
	assert.equal(fake.paths.at(-1), `${TRAINING}2026-09-17`);
	assert.deepEqual(idsOf(h, "training_status"), IDS.training_status);
	assert.deepEqual(dayStatesOf(h), {
		daily_summaries: FIRST_DAY,
		sleep: FIRST_RANGE,
		hrv: FIRST_RANGE,
		training_status: { next_day: "2026-09-17", floor: FLOOR },
	});
	assert.deepEqual(countsOf(h), { ...COUNTS, activities: 0, heart_rate: 0 });
});

test("collect: a range read that lands on Garmin's sign-in host skips it and every later stream", async () => {
	const fake = fakeGarmin(
		except(site(), windowFrom("sleep", "2026-07-22"), {
			kind: "wrong_origin",
			origin: "https://sso.garmin.com",
		}),
	);
	const h = await collect(fake);
	assert.deepEqual(skipPairs(h), [
		["daily_summaries", "garmin_browser_history_deferred"],
		["sleep", "sign_in_required"],
		["hrv", "sign_in_required"],
		["training_status", "sign_in_required"],
		["activities", "sign_in_required"],
		["heart_rate", "sign_in_required"],
	]);
	assert.deepEqual(dayStatesOf(h), {
		daily_summaries: FIRST_DAY,
		sleep: { next_day: "2026-07-22", floor: FLOOR },
	});
	assert.equal(fake.paths.at(-1), `${SLEEP}2026-07-22/2026-08-18`);
});

// ── The 403 refresh ────────────────────────────────────────────────────────
test("collect: a 403 reloads the app once and repeats the same read, which then succeeds: no sign-in skip", async () => {
	const failing = isPath(`${DAILY}2026-09-16`);
	const fake = fakeGarmin(except(site(), failing, response(403), 1));
	const h = await collect(fake);
	assert.deepEqual(fake.visits, [APP_URL]);
	assert.deepEqual(
		fake.paths.filter(failing).length,
		2,
		"the same read, repeated",
	);
	assertSkips(h, "garmin_browser_history_deferred", RETRY, DEFERRED);
	assert.deepEqual(countsOf(h), COUNTS);
	assert.deepEqual(dayStatesOf(h), FIRST_STATES);
	// The reload comes between the two reads of that day.
	const at = fake.paths.findIndex(failing);
	assert.equal(fake.paths[at + 1], `${DAILY}2026-09-16`);
});

test("collect: a 403 that the reload does not cure asks the owner to sign in, without a second reload", async () => {
	const failing = isPath(`${DAILY}2026-09-16`);
	const fake = fakeGarmin(except(site(), failing, response(403)));
	const h = await collect(fake);
	assert.deepEqual(fake.visits, [APP_URL]);
	assert.equal(fake.paths.filter(failing).length, 2);
	assertSkips(h, "sign_in_required", SIGN_IN);
	assert.deepEqual(dayStatesOf(h), {
		daily_summaries: { next_day: "2026-09-16", floor: FLOOR },
	});
});

test("collect: the reload is spent once per run: a second 403 later asks for sign-in at once", async () => {
	const fake = fakeGarmin(
		except(
			except(site(), isPath(`${DAILY}2026-09-16`), response(403), 1),
			windowFrom("hrv", "2026-07-22"),
			response(403),
		),
	);
	const h = await collect(fake);
	assert.deepEqual(fake.visits, [APP_URL], "one reload in the run");
	assert.equal(
		fake.paths.filter(windowFrom("hrv", "2026-07-22")).length,
		1,
		"not repeated",
	);
	assert.deepEqual(skipPairs(h), [
		["daily_summaries", "garmin_browser_history_deferred"],
		["hrv", "sign_in_required"],
		["training_status", "sign_in_required"],
		["activities", "sign_in_required"],
		["heart_rate", "sign_in_required"],
	]);
	assert.deepEqual(dayStatesOf(h), {
		daily_summaries: FIRST_DAY,
		sleep: FIRST_RANGE,
		hrv: { next_day: "2026-07-22", floor: FLOOR },
	});
});

// ── Rate limits ────────────────────────────────────────────────────────────
test("collect: a 429 that clears on retry costs one wait and no failure skip", async () => {
	const fake = fakeGarmin(
		except(site(), isPath(`${DAILY}2026-09-16`), response(429), 1),
	);
	const h = await collect(fake);
	assert.deepEqual(
		sleepsOf(fake).filter((entry) => entry !== "sleep 0"),
		["sleep 30000"],
	);
	assertSkips(h, "garmin_browser_history_deferred", RETRY, DEFERRED);
	assert.deepEqual(countsOf(h), COUNTS);
});

test("collect: a 429 waits the Retry-After it carries", async () => {
	// HTTP dates are read against the wall clock at the 429: classify's own tests cover them.
	const fake = fakeGarmin(
		except(
			site(),
			isPath(`${DAILY}2026-09-16`),
			response(429, "", "text/plain", "7"),
			1,
		),
	);
	await collect(fake, { streams: ["daily_summaries"] });
	assert.deepEqual(
		sleepsOf(fake).filter((entry) => entry !== "sleep 0"),
		["sleep 7000"],
	);
});

test("collect: a 429 whose Retry-After passes maxRetryAfterMs skips at once, without waiting, the cursor at the day before", async () => {
	const fake = fakeGarmin(
		except(
			site(),
			isPath(`${DAILY}2026-09-16`),
			response(429, "", "text/plain", "120"),
		),
	);
	const h = await collect(fake, { streams: ["daily_summaries"] });
	assert.deepEqual(
		sleepsOf(fake).filter((entry) => entry !== "sleep 0"),
		[],
	);
	assertSkips(h, "collection_interrupted", RETRY, ["daily_summaries"]);
	assert.deepEqual(dayStatesOf(h), {
		daily_summaries: { next_day: "2026-09-16", floor: FLOOR },
	});
});

test("collect: a day still rate limited after two waits skips its stream, and the next stream goes on", async () => {
	const fake = fakeGarmin(
		except(site(), isPath(`${DAILY}2026-09-16`), response(429)),
	);
	const h = await collect(fake);
	assert.deepEqual(
		sleepsOf(fake).filter((entry) => entry !== "sleep 0"),
		["sleep 30000", "sleep 30000"],
	);
	assert.deepEqual(skipPairs(h), [
		["daily_summaries", "collection_interrupted"],
		["training_status", "garmin_browser_history_deferred"],
		["heart_rate", "garmin_browser_history_deferred"],
	]);
	assert.deepEqual(idsOf(h, "sleep"), IDS.sleep);
});

// ── Drift: counted, never emitted, never a skip ────────────────────────────
test("collect: a retyped metric costs that day alone, counted in PROGRESS; the cursor moves past it, and the day is kept to read again", async () => {
	const fake = fakeGarmin(
		site((data) => {
			(data.daily["2026-09-16"] as Record<string, unknown>).totalSteps = "8432";
		}),
	);
	const h = await collect(fake);
	assert.deepEqual(progressOf(h), [{ stream: "daily_summaries", count: 1 }]);
	assert.deepEqual(idsOf(h, "daily_summaries"), []);
	assertSkips(h, "garmin_browser_history_deferred", RETRY, DEFERRED);
	assert.deepEqual(dayStatesOf(h), {
		...FIRST_STATES,
		daily_summaries: { ...FIRST_DAY, retry: [span("2026-09-16")] },
	});
	assertStateLast(h);
});

test("collect: a day that does not read, then a later day that fails: the record is still counted, the stream skips, and the cursor stops before the failure with the day kept", async () => {
	const fake = fakeGarmin(
		except(
			site((data) => summaryOn(data, "2026-09-16", "8432")),
			isPath(`${DAILY}2026-09-18`),
			response(500),
		),
	);
	const h = await collect(fake, { streams: ["daily_summaries"] });
	assert.deepEqual(progressOf(h), [{ stream: "daily_summaries", count: 1 }]);
	assertSkips(h, "collection_interrupted", RETRY, ["daily_summaries"]);
	assert.deepEqual(idsOf(h, "daily_summaries"), []);
	assert.deepEqual(dayStatesOf(h), {
		daily_summaries: {
			next_day: "2026-09-18",
			floor: FLOOR,
			retry: [span("2026-09-16")],
		},
	});
	assertStateLast(h);
});

test("collect: a value outside its unit guard is counted unreadable and never reaches emitRecord", async () => {
	const fake = fakeGarmin(
		site((data) => {
			(data.daily["2026-09-16"] as Record<string, unknown>).restingHeartRate =
				400;
			(data.hrv[1] as Record<string, unknown>).lastNightAvg = 47_000;
		}),
	);
	const h = await collect(fake);
	assertSkips(h, "garmin_browser_history_deferred", RETRY, DEFERRED);
	assert.deepEqual(progressOf(h), [
		{ stream: "daily_summaries", count: 1 },
		{ stream: "hrv", count: 1 },
	]);
	assert.deepEqual(idsOf(h, "hrv"), ["2026-09-14", "2026-09-16"]);
});

test("collect: a summary dated another day is counted; an all-null day and a 204 day are not", async () => {
	const fake = fakeGarmin(
		except(
			site((data) => {
				(data.daily["2026-09-16"] as Record<string, unknown>).calendarDate =
					"2026-09-15";
			}),
			isPath(`${DAILY}2026-09-10`),
			response(204, "", ""),
		),
	);
	const h = await collect(fake, { streams: ["daily_summaries"] });
	assert.deepEqual(progressOf(h), [{ stream: "daily_summaries", count: 1 }]);
	assert.deepEqual(dayStatesOf(h), {
		daily_summaries: { ...FIRST_DAY, retry: [span("2026-09-16")] },
	});
});

test("collect: a night of the wrong shape, or dated outside its window, is counted; the other night ships", async () => {
	const fake = fakeGarmin(
		except(
			site((data) => {
				(
					(data.sleep[0] as Record<string, unknown>).values as Record<
						string,
						unknown
					>
				).deepTime = "5400";
			}),
			windowFrom("sleep", "2026-09-16"),
			(path) => {
				const real = site()(path);
				const body = JSON.parse(
					real.kind === "response" ? real.body : "{}",
				) as { individualStats: unknown[] };
				return json({
					overallStats: {},
					individualStats: [
						...body.individualStats,
						{
							...(body.individualStats[0] as object),
							calendarDate: "2026-09-30",
						},
					],
				});
			},
		),
	);
	const h = await collect(fake, { streams: ["sleep"] });
	assert.deepEqual(idsOf(h, "sleep"), ["2026-09-16"]);
	assert.deepEqual(progressOf(h), [{ stream: "sleep", count: 2 }]);
	// Both windows with an unreadable night are kept whole to read again; they touch, so they merge.
	assert.deepEqual(dayStatesOf(h), {
		sleep: { ...FIRST_RANGE, retry: [span("2026-08-19", TODAY)] },
	});
});

test("collect: a night or an activity whose start does not parse is counted unreadable, with or without a grant", async () => {
	// No start to hold against the grant, so it is counted rather than taken for outside it.
	const drifted = (): Answer =>
		site((data) => {
			(
				(data.sleep[0] as Record<string, unknown>).values as Record<
					string,
					unknown
				>
			).gmtSleepStartTimeInMillis = "1789389600000";
			(data.activities[0] as Record<string, unknown>).startTimeGMT =
				"2026-09-15T19:15:00Z";
		});
	const streams = ["sleep", "activities"] as const;
	const since = "2026-09-01T00:00:00.000Z";
	const runs = await Promise.all([
		collect(fakeGarmin(drifted()), { streams }),
		collect(fakeGarmin(drifted()), {
			streams,
			ranges: { sleep: { since }, activities: { since } },
		}),
	]);
	for (const h of runs) {
		assert.deepEqual(progressOf(h), [
			{ stream: "sleep", count: 1 },
			{ stream: "activities", count: 1 },
		]);
		assert.deepEqual(idsOf(h, "sleep"), ["2026-09-16"]);
		assert.deepEqual(idsOf(h, "activities"), ["41000101"]);
	}
});

for (const [stream, envelope] of [
	["sleep", { overallStats: {}, individualStats: {} }],
	["hrv", { hrvSummaries: null }],
	["activities", { activities: [] }],
] as const) {
	test(`collect: a ${stream} window whose envelope is not Garmin's skips the stream as unreadable, the cursor at the window before`, async () => {
		const fake = fakeGarmin(
			except(site(), windowFrom(stream, "2026-08-19"), json(envelope)),
		);
		const h = await collect(fake);
		assert.deepEqual(
			skipPairs(h).filter(
				([, reason]) => reason !== "garmin_browser_history_deferred",
			),
			[[stream, "source_unreadable"]],
		);
		assert.deepEqual(
			skipPairs(h)
				.filter(([, reason]) => reason === "garmin_browser_history_deferred")
				.map(([name]) => name),
			[...DEFERRED],
		);
		assert.deepEqual(dayStatesOf(h)[stream], {
			next_day: "2026-08-19",
			floor: FLOOR,
		});
		assert.equal(pathsOf(fake, stream).length, 3, "no window read after it");
		for (const other of STREAMS.filter((name) => name !== stream)) {
			assert.deepEqual(idsOf(h, other), IDS[other], other);
		}
	});
}

test("collect: HRV answering 204 for every window is no nights: no record, no count, and the cursor moves", async () => {
	const fake = fakeGarmin(
		site((data) => {
			data.hrv = [];
		}),
	);
	const h = await collect(fake, { streams: ["hrv"] });
	assert.deepEqual(h.emitted, []);
	assert.deepEqual(messagesOf(h, "PROGRESS"), []);
	assert.deepEqual(dayStatesOf(h), { hrv: FIRST_RANGE });
});

// ── Activities: one request a piece, halved while an answer is full ───────
/**
 * `count` activities (at most 360) on local `day`, newest first, a minute apart from 06:00, their
 * ids `first` up; the account is in Pacific/Auckland, so each started the UTC day before.
 */
function manyActivities(
	count: number,
	day = "2026-09-17",
	first = 41_200_000,
): Array<Record<string, unknown>> {
	const base =
		(fixtureData().activities as Array<Record<string, unknown>>)[0] ?? {};
	return Array.from({ length: count }, (_, i) => {
		const minute = count - 1 - i;
		const hh = 6 + Math.floor(minute / 60);
		const mm = String(minute % 60).padStart(2, "0");
		return {
			...base,
			activityId: first + minute,
			startTimeLocal: `${day} ${String(hh).padStart(2, "0")}:${mm}:00`,
			startTimeGMT: `${addDays(day, -1)} ${hh + 12}:${mm}:00`,
		};
	});
}
/**
 * `count` activities dealt one to each of the `days` local days from `from` in turn, so the first
 * `count % days` days hold one more; newest first, each day's ids from `first` + 1000 × its index.
 */
function spread(
	count: number,
	from: string,
	days: number,
	first = 41_300_000,
): Array<Record<string, unknown>> {
	return Array.from({ length: days }, (_, i) => days - 1 - i).flatMap((d) =>
		manyActivities(
			Math.floor(count / days) + (d < count % days ? 1 : 0),
			addDays(from, d),
			first + d * 1000,
		),
	);
}
const idOf = (row: Record<string, unknown>): string => String(row.activityId);
/** The ids of the `rows` whose local day lies from `from` to `to`, in Garmin's order, newest first. */
const idsIn = (
	rows: ReadonlyArray<Record<string, unknown>>,
	from: string,
	to: string,
): string[] =>
	rows
		.filter((row) => {
			const day = String(row.startTimeLocal).slice(0, 10);
			return day >= from && day <= to;
		})
		.map(idOf);
/** A copy of `rows` whose newest activity on local `day` has a start that does not parse, and its id. */
function unreadableOn(
	rows: ReadonlyArray<Record<string, unknown>>,
	day: string,
): { rows: Array<Record<string, unknown>>; bad: string } {
	const copy = structuredClone(rows) as Array<Record<string, unknown>>;
	const row = copy.find((r) => String(r.startTimeLocal).startsWith(day));
	assert.ok(row, `an activity on ${day}`);
	row.startTimeGMT = `${day}T19:15:00Z`;
	return { rows: copy, bad: idOf(row) };
}
/** Garmin's list as it holds it, newest first. */
const newestFirst = (
	rows: ReadonlyArray<Record<string, unknown>>,
): Array<Record<string, unknown>> =>
	rows.toSorted((a, b) =>
		String(b.startTimeLocal).localeCompare(String(a.startTimeLocal)),
	);
/** The newest activity on local `day`: one a watch syncs late. */
const syncedOn = (day: string, id = 41_299_999): Record<string, unknown> => ({
	...(manyActivities(1, day)[0] as Record<string, unknown>),
	activityId: id,
	startTimeLocal: `${day} 21:00:00`,
	startTimeGMT: `${day} 09:00:00`,
});
/** Edits the account, once, just before the first read `when` matches. */
function once(
	when: (path: string) => boolean,
	edit: (data: SiteData) => void,
): (data: SiteData, path: string) => void {
	let done = false;
	return (data, path) => {
		if (done || !when(path)) return;
		done = true;
		edit(data);
	};
}

/** Each activities read as [from, to], in order, asserting that every one asks from the first row for 100. */
function piecesOf(fake: Fake): Array<[string, string]> {
	return pathsOf(fake, "activities").map((path) => {
		const { from, to } = windowOf(path);
		assert.equal(
			path,
			`${ACTIVITIES}startDate=${from}&endDate=${to}&start=0&limit=100`,
		);
		return [from, to];
	});
}
/** The pieces read that hold no other piece read: those whose answer was complete. */
const leavesOf = (
	pieces: ReadonlyArray<readonly [string, string]>,
): Array<readonly [string, string]> =>
	pieces.filter(
		([from, to]) =>
			!pieces.some(
				([f, t]) => f >= from && t <= to && (f !== from || t !== to),
			),
	);

/**
 * A cursor whose next window is 9 to 21 September: thirteen days, an odd number. Its floor lies
 * inside the ninety days a first run reads forward, as after a grant that dropped its start, so
 * the full-history walk below it is read after the window: empty chunks to 2008, no activity
 * lying there, and the walk exhausted at the 2008-01-01 floor.
 */
const ODD = { next_day: "2026-09-09", floor: "2026-09-09" };
const ODD_DONE = {
	next_day: "2026-09-22",
	floor: "2008-01-01",
	history_exhausted: true,
};
/** The history chunks below ODD's floor, in the windows read after it. */
const ODD_HISTORY = historyWindows(ODD.floor);
const WHOLE = ["2026-09-09", TODAY] as const;
const OLDER = ["2026-09-09", "2026-09-14"] as const;
const NEWER = ["2026-09-15", TODAY] as const;

for (const [count, pieces] of [
	[99, [WHOLE]],
	[100, [WHOLE, OLDER, NEWER]],
	[101, [WHOLE, OLDER, NEWER]],
	// The older six days hold 94, the newer seven 105.
	[
		199,
		[WHOLE, OLDER, NEWER, ["2026-09-15", "2026-09-17"], ["2026-09-18", TODAY]],
	],
	// The older six days hold 117, the newer seven 133.
	[
		250,
		[
			WHOLE,
			OLDER,
			["2026-09-09", "2026-09-11"],
			["2026-09-12", "2026-09-14"],
			NEWER,
			["2026-09-15", "2026-09-17"],
			["2026-09-18", TODAY],
		],
	],
] as const) {
	test(`collect: ${count} activities over thirteen days: one request a piece from the first row, halved by day while an answer is full, the older half first, nothing of a full answer shipped, and every activity once`, async () => {
		const rows = spread(count, WHOLE[0], 13);
		const fake = fakeGarmin(
			site((data) => {
				data.activities = rows;
			}),
		);
		const h = await collect(fake, {
			state: { activities: ODD },
			streams: ["activities"],
		});
		assert.deepEqual(piecesOf(fake), [...pieces, ...ODD_HISTORY]);
		// The oldest piece first, each newest first, as Garmin answered it.
		assert.deepEqual(
			idsOf(h, "activities"),
			leavesOf(pieces).flatMap(([from, to]) => idsIn(rows, from, to)),
		);
		assert.equal(new Set(idsOf(h, "activities")).size, count);
		assert.deepEqual(messagesOf(h, "PROGRESS"), []);
		assert.deepEqual(messagesOf(h, "SKIP_RESULT"), []);
		assert.deepEqual(dayStatesOf(h), { activities: ODD_DONE });
	});
}

test("collect: every request of a halved window, its full answers included, comes after its own pause", async () => {
	const fake = fakeGarmin(
		site((data) => {
			data.activities = spread(250, WHOLE[0], 13);
		}),
	);
	await collect(fake, {
		state: { activities: ODD },
		streams: ["activities"],
		pacing: { requestDelayMs: 5 },
	});
	assert.deepEqual(fake.log, [
		"read settings",
		// Seven pieces of the window, then the history chunks below its floor, down to 2008.
		...Array.from({ length: 7 + historyWindows(ODD.floor).length }, () => [
			"sleep 5",
			"read activities",
		]).flat(),
	]);
});

test("collect: an activity synced and another deleted between two requests of one window, its count unchanged: each piece ships as its own answer held it, nothing of the full answer ships, and the next run's four-week re-read ships what the first missed", async () => {
	// Six a day from 25 August to 15 September: 132, more than one request returns.
	const rows = spread(132, "2026-08-25", 22);
	const window = ["2026-08-19", "2026-09-15"] as const;
	const older = ["2026-08-19", "2026-09-01"] as const;
	const newer = ["2026-09-02", "2026-09-15"] as const;
	// Synced into the older half once it has been read; deleted from the newer before it is.
	const synced = syncedOn("2026-08-28");
	const gone = rows.find((row) =>
		String(row.startTimeLocal).startsWith("2026-09-14"),
	) as Record<string, unknown>;
	assert.ok(
		idsIn(rows, ...window)
			.slice(0, 100)
			.includes(idOf(gone)),
		"the deleted activity is in the window's full answer",
	);
	const after = newestFirst([...rows.filter((row) => row !== gone), synced]);
	const fake = fakeGarmin(
		site(
			(data) => {
				data.activities = structuredClone(rows);
			},
			once(windowFrom("activities", newer[0]), (data) => {
				data.activities = structuredClone(after);
			}),
		),
	);
	const first = await collect(fake, { streams: ["activities"] });
	assert.deepEqual(piecesOf(fake), [
		[FLOOR, "2026-07-21"],
		["2026-07-22", "2026-08-18"],
		window,
		older,
		newer,
		["2026-09-16", TODAY],
		...historyWindows(),
	]);
	assert.deepEqual(idsOf(first, "activities"), [
		...idsIn(rows, ...older),
		...idsIn(after, ...newer),
	]);
	assert.equal(idsOf(first, "activities").includes(idOf(gone)), false);
	assert.equal(idsOf(first, "activities").includes(idOf(synced)), false);
	assert.deepEqual(messagesOf(first, "PROGRESS"), []);
	assert.deepEqual(messagesOf(first, "SKIP_RESULT"), []);
	assert.deepEqual(dayStatesOf(first), { activities: FIRST_RANGE });
	// The list holds still now; the window lies inside the next run's re-read, from four weeks
	// before the first run's day.
	const fake2 = fakeGarmin(
		site((data) => {
			data.activities = structuredClone(after);
		}),
	);
	const second = await collect(fake2, {
		state: statesOf(first),
		streams: ["activities"],
	});
	assert.deepEqual(piecesOf(fake2), [
		["2026-08-24", "2026-09-20"],
		["2026-08-24", "2026-09-06"],
		["2026-09-07", "2026-09-20"],
		[TODAY, TODAY],
		["2026-07-27","2026-08-23"],
	]);
	assert.deepEqual(idsOf(second, "activities"),[idOf(synced)],"unchanged previously delivered activities do not resend");
	assert.ok(idsOf(second, "activities").includes(idOf(synced)));
	assert.deepEqual(messagesOf(second, "SKIP_RESULT"), []);
	assert.deepEqual(dayStatesOf(second), { activities: FIRST_RANGE });
	const shipped = new Set([
		...idsOf(first, "activities"),
		...idsOf(second, "activities"),
	]);
	for (const row of after) assert.ok(shipped.has(idOf(row)), idOf(row));
});

// One forward window containing exactly one local day. No older replay is needed for this fixture.
const ONE_DAY = { next_day: TODAY, floor: TODAY };
const activityOffset = (path: string): number => Number(new URL(path, ORIGIN).searchParams.get("start"));
const oneDayActivity = (path: string): boolean => path.startsWith(ACTIVITIES) &&
	windowOf(path).from === TODAY && windowOf(path).to === TODAY;
const oneDayOffsets = (fake: Fake): number[] => pathsOf(fake, "activities").filter(oneDayActivity).map(activityOffset);

for (const [count, offsets] of [[100, [0, 100]], [101, [0, 100]], [250, [0, 100, 200]]] as const) {
	test(`collect: single-day offset paging reads ${count} activities once, including the terminal short or empty page`, async () => {
		const rows = manyActivities(count, TODAY);
		const fake = fakeGarmin(site(data => { data.activities = rows; }));
		const h = await collect(fake, { streams: ["activities"], state: { activities: ONE_DAY },
			pacing: { maxWindowsPerRun: 1, requestDelayMs: 5 } });
		assert.deepEqual(oneDayOffsets(fake), [...offsets]);
		assert.deepEqual(idsOf(h, "activities"), rows.map(idOf));
		assert.equal(new Set(idsOf(h, "activities")).size, count);
		assert.deepEqual(messagesOf(h, "SKIP_RESULT").map(m => m.reason), ["garmin_browser_history_deferred"]);
		assert.deepEqual(fake.log, ["read settings", ...offsets.flatMap(() => ["sleep 5", "read activities"])]);
	});
}

test("collect: single-day offset paging restarts a shifted page once and delivers only the settled day", async () => {
	const rows = manyActivities(150, TODAY);
	const inserted = syncedOn(TODAY);
	const after = [inserted, ...rows];
	const fake = fakeGarmin(site(data => { data.activities = rows; },
		once(path => oneDayActivity(path) && activityOffset(path) === 100, data => { data.activities = after; })));
	const h = await collect(fake, { streams: ["activities"], state: { activities: ONE_DAY }, pacing: { maxWindowsPerRun: 1 } });
	assert.deepEqual(oneDayOffsets(fake), [0, 100, 0, 100]);
	assert.deepEqual(idsOf(h, "activities"), after.map(idOf));
	assert.deepEqual(messagesOf(h, "SKIP_RESULT").map(m => m.reason), ["garmin_browser_history_deferred"]);
});

test("collect: single-day offset paging stops after a second overlapping page without shipping the unsettled day", async () => {
	const rows = manyActivities(150, TODAY);
	let shifted = 0;
	const fake = fakeGarmin(site(data => { data.activities = rows; }, (data, path) => {
		if (oneDayActivity(path) && activityOffset(path) === 100) {
			data.activities = [syncedOn(TODAY, 41_299_990 + shifted++), ...data.activities];
		}
	}));
	const h = await collect(fake, { streams: ["activities"], state: { activities: ONE_DAY }, pacing: { maxWindowsPerRun: 1 } });
	assert.deepEqual(oneDayOffsets(fake), [0, 100, 0, 100]);
	assert.deepEqual(idsOf(h, "activities"), []);
	assertSkips(h, "source_unreadable", UPGRADE, ["activities"]);
});

test("collect: single-day offset paging rejects a repeated full page after one restart", async () => {
	const rows = manyActivities(150, TODAY);
	const base = site(data => { data.activities = rows; });
	const fake = fakeGarmin(path => oneDayActivity(path) && activityOffset(path) === 100 ? json(rows.slice(0, 100)) : base(path));
	const h = await collect(fake, { streams: ["activities"], state: { activities: ONE_DAY }, pacing: { maxWindowsPerRun: 1 } });
	assert.deepEqual(oneDayOffsets(fake), [0, 100, 0, 100]);
	assert.deepEqual(idsOf(h, "activities"), []);
	assertSkips(h, "source_unreadable", UPGRADE, ["activities"]);
});

test("collect: single-day offset paging cannot make progress on a full page with no readable ids", async () => {
	const rows = manyActivities(100, TODAY).map(row => ({ ...row, activityId: null }));
	const fake = fakeGarmin(site(data => { data.activities = rows; }));
	const h = await collect(fake, { streams: ["activities"], state: { activities: ONE_DAY }, pacing: { maxWindowsPerRun: 1 } });
	assert.deepEqual(oneDayOffsets(fake), [0, 0]);
	assert.deepEqual(idsOf(h, "activities"), []);
	assertSkips(h, "source_unreadable", UPGRADE, ["activities"]);
});

test("collect: single-day offset paging charges the restart against the same request budget", async () => {
	const rows = manyActivities(150, TODAY);
	const base = site(data => { data.activities = rows; });
	const fake = fakeGarmin(path => oneDayActivity(path) && activityOffset(path) === 100 ? json(rows.slice(0, 100)) : base(path));
	const h = await collect(fake, { streams: ["activities"], state: { activities: ONE_DAY },
		pacing: { maxWindowsPerRun: 1, maxRequestsPerWindow: 3 } });
	assert.deepEqual(oneDayOffsets(fake), [0, 100, 0]);
	assert.deepEqual(idsOf(h, "activities"), []);
	assertSkips(h, "source_unreadable", UPGRADE, ["activities"]);
	assert.equal(messagesOf(h, "SKIP_RESULT")[0]?.message, "Reading one day of activities reached the request limit for this window.");
});

test("collect: single-day offset paging shares the window request budget and does not ship an unfinished day", async () => {
	const rows = manyActivities(250, TODAY);
	const fake = fakeGarmin(site(data => { data.activities = rows; }));
	const h = await collect(fake, { streams: ["activities"], state: { activities: ONE_DAY },
		pacing: { maxWindowsPerRun: 1, maxRequestsPerWindow: 2 } });
	assert.deepEqual(oneDayOffsets(fake), [0, 100]);
	assert.deepEqual(idsOf(h, "activities"), []);
	assertSkips(h, "source_unreadable", UPGRADE, ["activities"]);
	assert.equal(messagesOf(h, "SKIP_RESULT")[0]?.message, "Reading one day of activities reached the request limit for this window.");
});

test("collect: a single day whose pages never settle skips as unreadable, while earlier pieces still ship or are counted", async () => {
	// Of three activities on 25 July, the newest does not read.
	const early = unreadableOn(
		manyActivities(3, "2026-07-25", 41_100_000),
		"2026-07-25",
	);
	const dense = manyActivities(100, "2026-08-01");
	const base = site(data => { data.activities = [...dense, ...early.rows]; });
	const fake = fakeGarmin(path => path.startsWith(ACTIVITIES)
		&& windowOf(path).from === "2026-08-01" && windowOf(path).to === "2026-08-01"
		&& activityOffset(path) === 100 ? json(dense) : base(path));
	const h = await collect(fake, { streams: ["activities"] });
	assert.deepEqual(pathsOf(fake, "activities").filter(path => activityOffset(path) === 0).map(path => {
		const {from,to} = windowOf(path); return [from,to];
	}), [
		[FLOOR, "2026-07-21"],
		["2026-07-22", "2026-08-18"],
		["2026-07-22", "2026-08-04"],
		["2026-07-22", "2026-07-28"],
		["2026-07-29", "2026-08-04"],
		["2026-07-29", "2026-07-31"],
		["2026-08-01", "2026-08-04"],
		["2026-08-01", "2026-08-02"],
		["2026-08-01", "2026-08-01"],
		["2026-08-01", "2026-08-01"],
	]);
	assert.deepEqual(pathsOf(fake, "activities").filter(path => windowOf(path).from === "2026-08-01" && windowOf(path).to === "2026-08-01").map(activityOffset), [0,100,0,100]);
	assertSkips(h, "source_unreadable", UPGRADE, ["activities"]);
	assert.deepEqual(
		messagesOf(h, "SKIP_RESULT").map(({ message }) => message),
		["One day's activity pages did not settle after a restart."],
	);
	assert.deepEqual(
		idsOf(h, "activities"),
		early.rows.map(idOf).filter((id) => id !== early.bad),
	);
	assert.deepEqual(progressOf(h), [{ stream: "activities", count: 1 }]);
	assert.deepEqual(dayStatesOf(h), {
		activities: { next_day: "2026-07-22", floor: FLOOR },
	});
});

test("collect: a window that needs more than maxRequestsPerWindow requests skips activities as unreadable and is not passed, what its completed pieces could not read counted; one that needs exactly that many is read in full", async () => {
	// A 10 September activity that does not read: in the full answer of 9 to 14 September, then in
	// the complete one of 9 to 11 September, which alone counts it.
	const { rows, bad } = unreadableOn(spread(250, WHOLE[0], 13), "2026-09-10");
	const [over, exact] = await Promise.all(
		[6, 7].map(async (max) => {
			const fake = fakeGarmin(
				site((data) => {
					data.activities = structuredClone(rows);
				}),
			);
			const h = await collect(fake, {
				state: { activities: ODD },
				streams: ["activities"],
				pacing: { maxRequestsPerWindow: max },
			});
			return { fake, h };
		}),
	);
	assert.ok(over && exact);
	const shipped = (h: RecordingEmit, leaves: ReadonlyArray<[string, string]>) =>
		assert.deepEqual(
			idsOf(h, "activities"),
			leaves
				.flatMap(([from, to]) => idsIn(rows, from, to))
				.filter((id) => id !== bad),
		);
	assert.deepEqual(piecesOf(over.fake), [
		WHOLE,
		OLDER,
		["2026-09-09", "2026-09-11"],
		["2026-09-12", "2026-09-14"],
		NEWER,
		["2026-09-15", "2026-09-17"],
	]);
	assertSkips(over.h, "source_unreadable", UPGRADE, ["activities"]);
	shipped(over.h, [
		["2026-09-09", "2026-09-11"],
		["2026-09-12", "2026-09-14"],
		["2026-09-15", "2026-09-17"],
	]);
	assert.deepEqual(progressOf(over.h), [{ stream: "activities", count: 1 }]);
	assert.deepEqual(
		messagesOf(over.h, "STATE"),
		[],
		"the window never completed",
	);
	assert.equal(
		pathsOf(exact.fake, "activities").length,
		7 + ODD_HISTORY.length,
	);
	assert.deepEqual(messagesOf(exact.h, "SKIP_RESULT"), []);
	assert.equal(idsOf(exact.h, "activities").length, 249);
	assert.deepEqual(progressOf(exact.h), [{ stream: "activities", count: 1 }]);
	assert.deepEqual(dayStatesOf(exact.h), {
		activities: { ...ODD_DONE, retry: [span(...WHOLE)] },
	});
});

test("collect: a row a piece's answer holds from outside that piece is counted unreadable and keeps the window, while its own piece ships it once", async () => {
	const rows = spread(150, WHOLE[0], 13);
	const stray = rows.find((row) =>
		String(row.startTimeLocal).startsWith("2026-09-20"),
	);
	const answer = site((data) => {
		data.activities = rows;
	});
	const fake = fakeGarmin(
		except(
			answer,
			(path) =>
				isStream("activities")(path) &&
				windowOf(path).from === OLDER[0] &&
				windowOf(path).to === OLDER[1],
			(path) => {
				const real = answer(path);
				const held = JSON.parse(
					real.kind === "response" ? real.body : "[]",
				) as unknown[];
				return json([stray, ...held]);
			},
		),
	);
	const h = await collect(fake, {
		state: { activities: ODD },
		streams: ["activities"],
	});
	assert.deepEqual(piecesOf(fake), [WHOLE, OLDER, NEWER, ...ODD_HISTORY]);
	assert.deepEqual(idsOf(h, "activities"), [
		...idsIn(rows, ...OLDER),
		...idsIn(rows, ...NEWER),
	]);
	assert.deepEqual(progressOf(h), [{ stream: "activities", count: 1 }]);
	assert.deepEqual(messagesOf(h, "SKIP_RESULT"), []);
	assert.deepEqual(dayStatesOf(h), {
		activities: { ...ODD_DONE, retry: [span(...WHOLE)] },
	});
});

test("collect: an activity that does not read inside a full answer is counted once, by the piece that ships its day, not again for each answer halving read it in", async () => {
	// 20 September lies in the full answer of the whole window, then in the newer half's.
	const { rows, bad } = unreadableOn(spread(150, WHOLE[0], 13), "2026-09-20");
	const fake = fakeGarmin(
		site((data) => {
			data.activities = rows;
		}),
	);
	const h = await collect(fake, {
		state: { activities: ODD },
		streams: ["activities"],
	});
	assert.deepEqual(piecesOf(fake), [WHOLE, OLDER, NEWER, ...ODD_HISTORY]);
	assert.deepEqual(
		idsOf(h, "activities"),
		[...idsIn(rows, ...OLDER), ...idsIn(rows, ...NEWER)].filter(
			(id) => id !== bad,
		),
	);
	assert.deepEqual(progressOf(h), [{ stream: "activities", count: 1 }]);
	assert.deepEqual(messagesOf(h, "SKIP_RESULT"), []);
	assert.deepEqual(dayStatesOf(h), {
		activities: { ...ODD_DONE, retry: [span(...WHOLE)] },
	});
});

test("collect: two records that do not read in one window, one answer, are counted as two, not as one window", async () => {
	const fake = fakeGarmin(
		site((data) => {
			for (const night of data.sleep as Array<Record<string, unknown>>)
				(night.values as Record<string, unknown>).deepTime = "5400";
			for (const row of data.activities as Array<Record<string, unknown>>)
				row.startTimeGMT = "2026-09-15T19:15:00Z";
		}),
	);
	const streams = ["sleep", "activities"] as const;
	const h = await collect(fake, {
		state: everyStream(ODD, streams),
		streams,
	});
	assert.deepEqual(pathsOf(fake, "sleep"), [
		`${SLEEP}${WHOLE[0]}/${TODAY}`,
		...ODD_HISTORY.map(([from, to]) => `${SLEEP}${from}/${to}`),
	]);
	assert.deepEqual(piecesOf(fake), [WHOLE, ...ODD_HISTORY]);
	assert.deepEqual(countsOf(h), everyStream(0));
	assert.deepEqual(progressLines(h), [
		{ stream: "sleep", count: 2, message: "2 record(s) unreadable." },
		{ stream: "activities", count: 2, message: "2 record(s) unreadable." },
	]);
	assert.deepEqual(messagesOf(h, "SKIP_RESULT"), []);
	assert.deepEqual(
		dayStatesOf(h),
		everyStream({ ...ODD_DONE, retry: [span(...WHOLE)] }, streams),
	);
});

test("collect: a kept activities window is read again with the same halving, and let go once every piece reads cleanly", async () => {
	const kept = span("2026-07-01", "2026-07-28");
	const rows = spread(150, kept.from, 28);
	const fake = fakeGarmin(
		site((data) => {
			data.activities = rows;
		}),
	);
	const h = await collect(fake, {
		state: { activities: { ...FULL, retry: [kept] } },
		streams: ["activities"],
	});
	assert.deepEqual(piecesOf(fake), [
		...AGAIN,
		[kept.from, kept.to],
		["2026-07-01", "2026-07-14"],
		["2026-07-15", "2026-07-28"],
	]);
	assert.deepEqual(idsOf(h, "activities"), [
		...idsIn(rows, "2026-07-01", "2026-07-14"),
		...idsIn(rows, "2026-07-15", "2026-07-28"),
	]);
	assert.equal(new Set(idsOf(h, "activities")).size, 150);
	assert.deepEqual(messagesOf(h, "PROGRESS"), []);
	assert.deepEqual(messagesOf(h, "SKIP_RESULT"), []);
	assert.deepEqual(dayStatesOf(h), { activities: FULL });
});

/**
 * The last run's day was 19 August, so the re-read starts four weeks before it, on 22 July. The
 * window after that, 19 August to 15 September, holds 150 activities, so it halves once, into
 * 19 August to 1 September and 2 to 15 September; a kept span waits after the forward read.
 */
const AHEAD = {
	next_day: "2026-08-20",
	floor: FLOOR,
	history_exhausted: true,
	retry: [span("2026-07-01", "2026-07-05")],
};
const AHEAD_ROWS = spread(150, "2026-08-19", 28);
const AHEAD_NEWER = windowFrom("activities", "2026-09-02");
const ahead = (rows = AHEAD_ROWS): Answer =>
	site((data) => {
		data.activities = structuredClone(rows);
	});
/** AHEAD_ROWS with a 20 August activity, in the older half, that does not read. */
const AHEAD_DRIFT = unreadableOn(AHEAD_ROWS, "2026-08-20");

for (const failure of [
	{
		label: "a 403 the reload does not cure",
		answer: response(403),
		reason: "sign_in_required",
		hint: SIGN_IN,
		reads: 2,
		visits: [APP_URL],
	},
	{
		label: "a 429 still there after two waits",
		answer: response(429),
		reason: "collection_interrupted",
		hint: RETRY,
		reads: 3,
		visits: [],
	},
	{
		label: "a 500",
		answer: response(500),
		reason: "collection_interrupted",
		hint: RETRY,
		reads: 1,
		visits: [],
	},
	{
		label: "a network error",
		answer: { kind: "network_error", message: "AbortError" } as PageFetch,
		reason: "collection_interrupted",
		hint: RETRY,
		reads: 1,
		visits: [],
	},
]) {
	test(`collect: the newer half of a halved window answering ${failure.label} skips activities, the window not passed and the kept days intact, though the older half has shipped and what it could not read is counted`, async () => {
		const fake = fakeGarmin(
			except(ahead(AHEAD_DRIFT.rows), AHEAD_NEWER, failure.answer),
		);
		const h = await collect(fake, {
			state: { activities: AHEAD },
			streams: ["activities"],
		});
		const reads = pathsOf(fake, "activities");
		assert.equal(reads.filter(AHEAD_NEWER).length, failure.reads);
		assert.ok(AHEAD_NEWER(fake.paths.at(-1) ?? ""), "nothing read after it");
		assert.deepEqual(fake.visits, failure.visits);
		assertSkips(h, failure.reason, failure.hint, ["activities"]);
		assert.deepEqual(
			idsOf(h, "activities"),
			idsIn(AHEAD_DRIFT.rows, "2026-08-19", "2026-09-01").filter(
				(id) => id !== AHEAD_DRIFT.bad,
			),
		);
		assert.deepEqual(progressOf(h), [{ stream: "activities", count: 1 }]);
		assert.deepEqual(dayStatesOf(h), { activities: AHEAD });
	});
}

for (const [label, answer, visits, waits] of [
	["a 403 that one reload of the app cures", response(403), [APP_URL], []],
	["a 429 that clears after one wait", response(429), [], ["sleep 30000"]],
] as const) {
	test(`collect: the newer half of a halved window answering ${label} is read again, the same request, and the run goes on to the kept days`, async () => {
		const fake = fakeGarmin(except(ahead(), AHEAD_NEWER, answer, 1));
		const h = await collect(fake, {
			state: { activities: AHEAD },
			streams: ["activities"],
		});
		assert.deepEqual(piecesOf(fake), [
			["2026-07-22", "2026-08-18"],
			["2026-08-19", "2026-09-15"],
			["2026-08-19", "2026-09-01"],
			["2026-09-02", "2026-09-15"],
			["2026-09-02", "2026-09-15"],
			["2026-09-16", TODAY],
			["2026-07-01", "2026-07-05"],
		]);
		assert.deepEqual(fake.visits, visits);
		assert.deepEqual(
			sleepsOf(fake).filter((entry) => entry !== "sleep 0"),
			waits,
		);
		assert.deepEqual(messagesOf(h, "SKIP_RESULT"), []);
		assert.deepEqual(
			idsOf(h, "activities").toSorted(),
			AHEAD_ROWS.map(idOf).toSorted(),
		);
		assert.deepEqual(dayStatesOf(h), { activities: FULL });
	});
}

// ── Cursors ────────────────────────────────────────────────────────────────
const LATER = new Date(NOW.getTime() + 2 * 86_400_000);

/**
 * What a run two days after a first run reads: each daily stream from fifteen days before its cursor,
 * each range stream from four weeks before the first run's day, 21 September; then on to its today.
 */
const REREAD = {
	days: daysFrom("2026-09-07", "2026-09-23"),
	windows: [
		["2026-08-24", "2026-09-20"],
		["2026-09-21", "2026-09-23"],
	],
};
/** The days and windows each stream read, by stream. */
function readsOf(fake: Fake): Record<Stream, unknown> {
	return {
		daily_summaries: pathsOf(fake, "daily_summaries").map(dayOf),
		sleep: pathsOf(fake, "sleep").map((path) => {
			const { from, to } = windowOf(path);
			return [from, to];
		}),
		hrv: pathsOf(fake, "hrv").map((path) => {
			const { from, to } = windowOf(path);
			return [from, to];
		}),
		training_status: pathsOf(fake, "training_status").map(dayOf),
		activities: piecesOf(fake),
		heart_rate: pathsOf(fake, "heart_rate").map(dayOf),
	};
}

test("collect: a run from a history-exhausted STATE re-reads the last fifteen days of each daily stream and each range stream from four weeks before the last run's day, then reads on to the owner's today", async () => {
	const fake = fakeGarmin();
	const h = await collect(fake, { state: everyStream(FULL), now: LATER });
	assert.deepEqual(readsOf(fake), {
		daily_summaries: REREAD.days,
		sleep: REREAD.windows,
		hrv: REREAD.windows,
		training_status: REREAD.days,
		activities: [...REREAD.windows,["2026-07-27","2026-08-23"]],
		heart_rate: REREAD.days,
	});
	assert.deepEqual(
		dayStatesOf(h),
		everyStream({ ...FULL, next_day: "2026-09-24" }),
	);
	// What the overlap holds comes again; mutable_state replaces it by id.
	assert.deepEqual(idsOf(h, "daily_summaries"), IDS.daily_summaries);
	assert.deepEqual(idsOf(h, "sleep"), IDS.sleep);
	assert.deepEqual(idsOf(h, "hrv"), IDS.hrv);
	// One window: the ride, then the run, newest first.
	assert.deepEqual(idsOf(h, "activities"), ["41000102", "41000101"]);
});

test("collect: a night, an HRV night and an activity that reach Garmin 20 days late are read by the next run's four-week re-read; a daily summary 20 days late is not, past the fifteen days its stream re-reads", async () => {
	/** Twenty days before the owner's day at LATER, 23 September. */
	const late = "2026-09-03";
	const fake = fakeGarmin(
		site((data) => {
			nightOn(data, late);
			data.hrv.unshift({ ...(data.hrv[0] as object), calendarDate: late });
			data.activities.push(syncedOn(late, 41_000_050));
			summaryOn(data, late);
		}),
	);
	const h = await collect(fake, { state: everyStream(FULL), now: LATER });
	assert.deepEqual(readsOf(fake), {
		daily_summaries: REREAD.days,
		sleep: REREAD.windows,
		hrv: REREAD.windows,
		training_status: REREAD.days,
		activities: [...REREAD.windows,["2026-07-27","2026-08-23"]],
		heart_rate: REREAD.days,
	});
	assert.deepEqual(idsOf(h, "sleep"), [late, ...IDS.sleep]);
	assert.deepEqual(idsOf(h, "hrv"), [late, ...IDS.hrv]);
	assert.deepEqual(idsOf(h, "activities"), [
		"41000102",
		"41000101",
		"41000050",
	]);
	// The documented limit: a daily stream looks back fifteen days, so the late summary is never read.
	assert.deepEqual(idsOf(h, "daily_summaries"), IDS.daily_summaries);
	assert.deepEqual(messagesOf(h, "PROGRESS"), []);
	assert.deepEqual(messagesOf(h, "SKIP_RESULT"), []);
	assert.deepEqual(
		dayStatesOf(h),
		everyStream({ ...FULL, next_day: "2026-09-24" }),
	);
});

test("collect: days a watch kept for 14 days and sent late are read by the next run, in every stream", async () => {
	// Daily runs moved every cursor to the 22nd over empty days; the watch then sent the 14 days it kept.
	const oldest = "2026-09-08";
	const fake = fakeGarmin(site((data) => summaryOn(data, oldest)));
	const h = await collect(fake, { state: everyStream(FULL) });
	for (const stream of [
		"daily_summaries",
		"training_status",
		"heart_rate",
	] as const) {
		assert.ok(pathsOf(fake, stream).map(dayOf).includes(oldest), stream);
	}
	assert.ok(idsOf(h, "daily_summaries").includes(oldest));
});

test("collect: a night, an HRV night and an activity that reach Garmin four weeks after their day, just after a run, are read by the next run, which re-reads from four weeks before the last run's day; the older activity is caught by replay while older sleep and HRV stay outside their overlap", async () => {
	/** Four weeks before the first run's day, 21 September; and the day before. */
	const late = "2026-08-24";
	const older = "2026-08-23";
	// Synced after the first run; the next run comes the day after it.
	const fake = fakeGarmin(
		site((data) => {
			for (const day of [late, older]) {
				nightOn(data, day);
				data.hrv.unshift({ ...(data.hrv[0] as object), calendarDate: day });
			}
			data.activities.push(
				syncedOn(late, 41_000_050),
				syncedOn(older, 41_000_049),
			);
		}),
	);
	const h = await collect(fake, {
		state: everyStream(FULL),
		now: new Date(NOW.getTime() + 86_400_000),
	});
	const days = daysFrom("2026-09-07", "2026-09-22");
	const windows = [
		[late, "2026-09-20"],
		["2026-09-21", "2026-09-22"],
	];
	assert.deepEqual(readsOf(fake), {
		daily_summaries: days,
		sleep: windows,
		hrv: windows,
		training_status: days,
		activities: [...windows,["2026-07-27","2026-08-23"]],
		heart_rate: days,
	});
	assert.deepEqual(idsOf(h, "sleep"), [late, ...IDS.sleep]);
	assert.deepEqual(idsOf(h, "hrv"), [late, ...IDS.hrv]);
	assert.deepEqual(idsOf(h, "activities"), [
		"41000102",
		"41000101",
		"41000050",
		"41000049",
	]);
	assert.deepEqual(messagesOf(h, "PROGRESS"), []);
	assert.deepEqual(messagesOf(h, "SKIP_RESULT"), []);
	assert.deepEqual(
		dayStatesOf(h),
		everyStream({ ...FULL, next_day: "2026-09-23" }),
	);
});

test("collect: full_refresh ignores the saved cursor, reads ninety days forward again, defers day-stream history and exhausts range-stream history", async () => {
	const fake = fakeGarmin();
	const h = await collect(fake, {
		state: everyStream(FULL),
		now: LATER,
		mode: "full_refresh",
	});
	assert.deepEqual(
		pathsOf(fake, "daily_summaries").map(dayOf),
		daysFrom("2026-06-26", "2026-09-23"),
	);
	assertSkips(h, "garmin_browser_history_deferred", RETRY, DEFERRED);
	assert.deepEqual(dayStatesOf(h), {
		daily_summaries: { next_day: "2026-09-24", floor: "2026-06-26" },
		sleep: {
			next_day: "2026-09-24",
			floor: "2008-01-01",
			history_exhausted: true,
		},
		hrv: {
			next_day: "2026-09-24",
			floor: "2008-01-01",
			history_exhausted: true,
		},
		training_status: { next_day: "2026-09-24", floor: "2026-06-26" },
		activities: {
			next_day: "2026-09-24",
			floor: "2008-01-01",
			history_exhausted: true,
		},
		heart_rate: { next_day: "2026-09-24", floor: "2026-06-26" },
	});
	assert.deepEqual(countsOf(h), COUNTS);
});

for (const [label, cursor] of [
	["no days", {}],
	["days that do not parse", { next_day: "soon", floor: "2026-06-24" }],
	[
		"a floor after the next day",
		{ next_day: "2026-06-24", floor: "2026-09-22" },
	],
	["a string", "2026-09-22"],
	["null", null],
] as const) {
	test(`collect: a saved cursor with ${label} starts afresh instead of failing`, async () => {
		const fake = fakeGarmin();
		const h = await collect(fake, {
			state: everyStream(cursor),
			streams: ["daily_summaries", "sleep"],
		});
		assert.equal(pathsOf(fake, "daily_summaries").length, 90);
		assert.deepEqual(dayStatesOf(h), {
			daily_summaries: FIRST_DAY,
			sleep: FIRST_RANGE,
		});
	});
}

test("collect: a grant reaching back past the floor reads that history on its own cursor, after the overlap", async () => {
	const fake = fakeGarmin();
	const h = await collect(fake, {
		state: { daily_summaries: FULL },
		streams: ["daily_summaries"],
		ranges: { daily_summaries: { since: "2026-05-01T00:00:00.000Z" } },
	});
	assert.deepEqual(pathsOf(fake, "daily_summaries").map(dayOf), [
		...daysFrom("2026-09-07", TODAY),
		...daysFrom("2026-05-01", "2026-06-23"),
	]);
	assert.deepEqual(dayStatesOf(h), {
		daily_summaries: {
			next_day: "2026-09-22",
			floor: "2026-05-01",
			history_exhausted: true,
		},
	});
});

test("collect: history cut short by maxDaysPerRun keeps its place, and the next run carries on from it", async () => {
	const grant = { daily_summaries: { since: "2026-05-01T00:00:00.000Z" } };
	const first = await collect(fakeGarmin(), {
		state: { daily_summaries: FULL },
		streams: ["daily_summaries"],
		ranges: grant,
		pacing: { maxDaysPerRun: 28 },
	});
	const cut = {
		next_day: "2026-09-22",
		floor: FLOOR,
		history_exhausted: true,
		backfill: { since: "2026-05-01", next_day: "2026-05-14" },
	};
	assert.deepEqual(dayStatesOf(first), { daily_summaries: cut });
	assertSkips(first, "garmin_browser_history_deferred", RETRY, [
		"daily_summaries",
	]);
	const fake = fakeGarmin();
	const h = await collect(fake, {
		state: { daily_summaries: cut },
		streams: ["daily_summaries"],
		ranges: grant,
		pacing: { maxDaysPerRun: 28 },
	});
	assert.deepEqual(pathsOf(fake, "daily_summaries").map(dayOf), [
		...daysFrom("2026-09-07", TODAY),
		...daysFrom("2026-05-14", "2026-05-26"),
	]);
	assert.deepEqual(dayStatesOf(h), {
		daily_summaries: {
			...cut,
			backfill: { since: "2026-05-01", next_day: "2026-05-27" },
		},
	});
});

test("collect: a grant starting past the cursor restarts it there", async () => {
	const fake = fakeGarmin();
	const h = await collect(fake, {
		state: { daily_summaries: { next_day: "2026-08-01", floor: "2026-06-01" } },
		streams: ["daily_summaries"],
		ranges: { daily_summaries: { since: "2026-09-01T00:00:00.000Z" } },
	});
	assert.deepEqual(
		pathsOf(fake, "daily_summaries").map(dayOf),
		daysFrom("2026-09-01", TODAY),
	);
	assert.deepEqual(dayStatesOf(h), {
		daily_summaries: { next_day: "2026-09-22", floor: "2026-09-01" },
	});
});

test("collect: a range stream's history before its floor is read in its own windows", async () => {
	const fake = fakeGarmin();
	const h = await collect(fake, {
		state: { hrv: FULL },
		streams: ["hrv"],
		ranges: { hrv: { since: "2026-03-01T00:00:00.000Z" } },
	});
	assert.deepEqual(pathsOf(fake, "hrv"), [
		...HRV_AGAIN,
		`${HRV}2026-03-01/2026-03-28`,
		`${HRV}2026-03-29/2026-04-25`,
		`${HRV}2026-04-26/2026-05-23`,
		`${HRV}2026-05-24/2026-06-20`,
		`${HRV}2026-06-21/2026-06-23`,
	]);
	assert.deepEqual(dayStatesOf(h), {
		hrv: {
			next_day: "2026-09-22",
			floor: "2026-03-01",
			history_exhausted: true,
		},
	});
});

test("collect: range history of four weeks and a day ends on a one-day window, and the floor moves to the grant's start", async () => {
	const fake = fakeGarmin();
	const h = await collect(fake, {
		state: { hrv: FULL },
		streams: ["hrv"],
		ranges: { hrv: { since: "2026-05-26T00:00:00.000Z" } },
	});
	assert.deepEqual(pathsOf(fake, "hrv"), [
		...HRV_AGAIN,
		`${HRV}2026-05-26/2026-06-22`,
		`${HRV}2026-06-23/2026-06-23`,
	]);
	assert.deepEqual(messagesOf(h, "SKIP_RESULT"), []);
	assert.deepEqual(dayStatesOf(h), {
		hrv: {
			next_day: "2026-09-22",
			floor: "2026-05-26",
			history_exhausted: true,
		},
	});
});

// ── Per-run caps ───────────────────────────────────────────────────────────
test("collect: a daily stream past maxDaysPerRun stops there, defers the rest to the next run, and that run continues", async () => {
	const first = await collect(fakeGarmin(), {
		streams: ["daily_summaries"],
		pacing: { maxDaysPerRun: 20 },
	});
	assertSkips(first, "garmin_browser_history_deferred", RETRY, [
		"daily_summaries",
	]);
	assert.deepEqual(dayStatesOf(first), {
		daily_summaries: { next_day: "2026-07-14", floor: FLOOR },
	});
	const fake = fakeGarmin();
	await collect(fake, {
		state: statesOf(first),
		streams: ["daily_summaries"],
		pacing: { maxDaysPerRun: 20 },
	});
	assert.deepEqual(
		pathsOf(fake, "daily_summaries").map(dayOf),
		daysFrom("2026-06-29", "2026-07-18"),
	);
});

test("collect: a range stream past maxWindowsPerRun stops after that many windows and defers the rest", async () => {
	const fake = fakeGarmin();
	const h = await collect(fake, {
		streams: ["sleep"],
		pacing: { maxWindowsPerRun: 2 },
	});
	assert.equal(pathsOf(fake, "sleep").length, 2);
	assertSkips(h, "garmin_browser_history_deferred", RETRY, ["sleep"]);
	assert.deepEqual(dayStatesOf(h), {
		sleep: { next_day: "2026-08-19", floor: FLOOR },
	});
});

test("collect: a run that fits the forward caps exactly still defers its history, day and range alike", async () => {
	const h = await collect(fakeGarmin(), {
		pacing: { maxDaysPerRun: 90, maxWindowsPerRun: 4 },
	});
	assertSkips(h, "garmin_browser_history_deferred", RETRY, STREAMS);
	assert.deepEqual(dayStatesOf(h), everyStream(FIRST_DAY));
});

// ── Grants ─────────────────────────────────────────────────────────────────
test("collect: a stream consented by day reads only its grant's days, until exclusive", async () => {
	const fake = fakeGarmin();
	const h = await collect(fake, {
		streams: ["daily_summaries", "hrv"],
		ranges: {
			daily_summaries: {
				since: "2026-09-15T00:00:00.000Z",
				until: "2026-09-17T00:00:00.000Z",
			},
			hrv: { since: "2026-09-15T00:00:00.000Z" },
		},
	});
	assert.deepEqual(pathsOf(fake, "daily_summaries").map(dayOf), [
		"2026-09-15",
		"2026-09-16",
	]);
	assert.deepEqual(pathsOf(fake, "hrv"), [`${HRV}2026-09-15/2026-09-21`]);
	assert.deepEqual(idsOf(h, "hrv"), ["2026-09-15", "2026-09-16"]);
	assert.deepEqual(dayStatesOf(h), {
		daily_summaries: { next_day: "2026-09-17", floor: "2026-09-15" },
		hrv: { next_day: "2026-09-22", floor: "2026-09-15" },
	});
});

const BY_DAY = ["daily_summaries", "hrv"] as const;
/** The same grant for both streams consented by day. */
const byDay = (range: Range): Partial<Record<Stream, Range>> => ({
	daily_summaries: range,
	hrv: range,
});

test("collect: a one-day grant reads that day and no other", async () => {
	const fake = fakeGarmin();
	const h = await collect(fake, {
		streams: BY_DAY,
		ranges: byDay({
			since: "2026-09-16T00:00:00.000Z",
			until: "2026-09-17T00:00:00.000Z",
		}),
	});
	assert.deepEqual(pathsOf(fake, "daily_summaries"), [`${DAILY}2026-09-16`]);
	assert.deepEqual(pathsOf(fake, "hrv"), [`${HRV}2026-09-16/2026-09-16`]);
	assert.deepEqual(idsOf(h, "daily_summaries"), ["2026-09-16"]);
	assert.deepEqual(idsOf(h, "hrv"), ["2026-09-16"]);
	assert.deepEqual(
		dayStatesOf(h),
		everyStream({ next_day: "2026-09-17", floor: "2026-09-16" }, BY_DAY),
	);
});

test("collect: a grant ending at the owner's today reads up to the day before it, never today", async () => {
	const fake = fakeGarmin();
	const h = await collect(fake, {
		streams: BY_DAY,
		ranges: byDay({
			since: "2026-09-15T00:00:00.000Z",
			until: `${TODAY}T00:00:00.000Z`,
		}),
	});
	assert.deepEqual(
		pathsOf(fake, "daily_summaries").map(dayOf),
		daysFrom("2026-09-15", "2026-09-20"),
	);
	assert.deepEqual(pathsOf(fake, "hrv"), [`${HRV}2026-09-15/2026-09-20`]);
	assert.deepEqual(
		dayStatesOf(h),
		everyStream({ next_day: TODAY, floor: "2026-09-15" }, BY_DAY),
	);
});

test("collect: history whose grant ends before the floor is read up to the grant's last day, never on to the floor", async () => {
	const fake = fakeGarmin();
	const h = await collect(fake, {
		state: everyStream(FULL, BY_DAY),
		streams: BY_DAY,
		ranges: byDay({
			since: "2026-05-01T00:00:00.000Z",
			until: "2026-06-01T00:00:00.000Z",
		}),
	});
	// Nothing forward: the overlap lies after the grant.
	assert.deepEqual(
		pathsOf(fake, "daily_summaries").map(dayOf),
		daysFrom("2026-05-01", "2026-05-31"),
	);
	assert.deepEqual(pathsOf(fake, "hrv"), [
		`${HRV}2026-05-01/2026-05-28`,
		`${HRV}2026-05-29/2026-05-31`,
	]);
	// The history before the floor stays open past the grant, for a wider grant to finish.
	assert.deepEqual(
		dayStatesOf(h),
		everyStream(
			{ ...FULL, backfill: { since: "2026-05-01", next_day: "2026-06-01" } },
			BY_DAY,
		),
	);
});

test("collect: a saved history cursor resuming before its own start is dropped, and the history restarts at the grant's start", async () => {
	const fake = fakeGarmin();
	const h = await collect(fake, {
		state: {
			daily_summaries: {
				...FULL,
				backfill: { since: "2026-06-10", next_day: "2026-06-01" },
			},
		},
		streams: ["daily_summaries"],
		ranges: { daily_summaries: { since: "2026-06-10T00:00:00.000Z" } },
	});
	assert.deepEqual(pathsOf(fake, "daily_summaries").map(dayOf), [
		...daysFrom("2026-09-07", TODAY),
		...daysFrom("2026-06-10", "2026-06-23"),
	]);
	assert.deepEqual(dayStatesOf(h), {
		daily_summaries: {
			next_day: "2026-09-22",
			floor: "2026-06-10",
			history_exhausted: true,
		},
	});
});

test("collect: a saved history cursor resuming past the floor is dropped, and the history restarts at the grant's start", async () => {
	const fake = fakeGarmin();
	const h = await collect(fake, {
		state: {
			daily_summaries: {
				...FULL,
				backfill: { since: "2026-06-10", next_day: "2026-07-01" },
			},
		},
		streams: ["daily_summaries"],
		ranges: { daily_summaries: { since: "2026-06-10T00:00:00.000Z" } },
	});
	assert.deepEqual(pathsOf(fake, "daily_summaries").map(dayOf), [
		...daysFrom("2026-09-07", TODAY),
		...daysFrom("2026-06-10", "2026-06-23"),
	]);
	assert.deepEqual(dayStatesOf(h), {
		daily_summaries: {
			next_day: "2026-09-22",
			floor: "2026-06-10",
			history_exhausted: true,
		},
	});
});

test("collect: a saved cursor whose re-read reaches back past its grant's start reads from that start, never before it", async () => {
	// Each grant starts after the floor and inside its stream's re-read: the week before the cursor
	// for a daily stream, from four weeks before the last run's day (24 August) for a range stream.
	const fake = fakeGarmin();
	const h = await collect(fake, {
		state: everyStream(FULL),
		ranges: {
			daily_summaries: { since: "2026-09-17T00:00:00.000Z" },
			sleep: { since: "2026-09-10T00:00:00.000Z" },
			hrv: { since: "2026-09-10T00:00:00.000Z" },
			training_status: { since: "2026-09-17T00:00:00.000Z" },
			activities: { since: "2026-09-10T00:00:00.000Z" },
			heart_rate: { since: "2026-09-17T00:00:00.000Z" },
		},
	});
	assert.deepEqual(
		pathsOf(fake, "daily_summaries").map(dayOf),
		daysFrom("2026-09-17", TODAY),
	);
	assert.deepEqual(
		pathsOf(fake, "training_status").map(dayOf),
		daysFrom("2026-09-17", TODAY),
	);
	assert.deepEqual(
		pathsOf(fake, "heart_rate").map(dayOf),
		daysFrom("2026-09-17", TODAY),
	);
	// Consented by day: from the grant's first day.
	assert.deepEqual(pathsOf(fake, "hrv"), [`${HRV}2026-09-10/${TODAY}`]);
	// Consented by instant: from the local day before the grant's first UTC day.
	assert.deepEqual(pathsOf(fake, "sleep"), [`${SLEEP}2026-09-09/${TODAY}`]);
	assert.deepEqual(piecesOf(fake), [["2026-09-09", TODAY]]);
	// The 16 September summary and training status lie before their grants; the rest inside.
	assert.deepEqual(countsOf(h), {
		...COUNTS,
		daily_summaries: 0,
		training_status: 0,
		heart_rate: 0,
	});
	assert.deepEqual(messagesOf(h, "PROGRESS"), []);
	assert.deepEqual(messagesOf(h, "SKIP_RESULT"), []);
	const since_at = "2026-09-10T00:00:00.000Z";
	// The days each daily stream's start cut off its re-read are owed a read.
	assert.deepEqual(dayStatesOf(h), {
		daily_summaries: { ...FULL, reread: "2026-09-07" },
		sleep: { ...FULL, since_at },
		hrv: { ...FULL, reread: "2026-08-24" },
		training_status: { ...FULL, reread: "2026-09-07" },
		activities: { ...FULL, since_at },
		heart_rate: { ...FULL, reread: "2026-09-07" },
	});
});

test("collect: sleep reads from the day before its grant to two days past its last UTC day, and keeps only the nights that start inside it, to the instant", async () => {
	const fake = fakeGarmin();
	const h = await collect(fake, {
		streams: ["sleep"],
		ranges: {
			sleep: {
				since: "2026-09-14T18:00:00.000Z",
				until: "2026-09-16T00:00:00.000Z",
			},
		},
	});
	assert.deepEqual(pathsOf(fake, "sleep"), [`${SLEEP}2026-09-13/2026-09-17`]);
	// The first night starts at 12:40Z on the 14th, before since; the second inside.
	assert.deepEqual(idsOf(h, "sleep"), ["2026-09-16"]);
	assert.deepEqual(
		messagesOf(h, "PROGRESS"),
		[],
		"outside the grant is not unreadable",
	);
	assert.deepEqual(dayStatesOf(h), {
		sleep: {
			next_day: "2026-09-18",
			floor: "2026-09-13",
			since_at: "2026-09-14T18:00:00.000Z",
			until_at: "2026-09-16T00:00:00.000Z",
		},
	});
});

test("collect: a night in UTC+14 is filed two days past its UTC start, and sleep reads that far past its grant's last UTC day", async () => {
	// From 23:00Z on the 14th, 13:00 on the 15th in Kiritimati, to 11:00Z on the 15th, 01:00 on the
	// 16th there: Garmin dates the night the 16th, the day the owner woke.
	const start = Date.parse("2026-09-14T23:00:00.000Z");
	const end = Date.parse("2026-09-15T11:00:00.000Z");
	const fake = fakeGarmin(
		site((data) => {
			data.settings = {
				displayName: "fixture-owner",
				timeZone: "Pacific/Kiritimati",
			};
			data.sleep = [
				{
					calendarDate: "2026-09-16",
					values: {
						totalSleepTimeInSeconds: 43_200,
						gmtSleepStartTimeInMillis: start,
						gmtSleepEndTimeInMillis: end,
						localSleepStartTimeInMillis: start + 14 * 3_600_000,
						localSleepEndTimeInMillis: end + 14 * 3_600_000,
					},
				},
			];
		}),
	);
	const h = await collect(fake, {
		streams: ["sleep"],
		ranges: {
			sleep: {
				since: "2026-09-14T23:00:00.000Z",
				until: "2026-09-15T00:00:00.000Z",
			},
		},
	});
	assert.deepEqual(pathsOf(fake, "sleep"), [`${SLEEP}2026-09-13/2026-09-16`]);
	assert.deepEqual(idsOf(h, "sleep"), ["2026-09-16"]);
	assert.deepEqual(messagesOf(h, "PROGRESS"), []);
});

test("collect: a night or an activity starting exactly at its grant's since is kept, and one a millisecond before it is not", async () => {
	// The first night starts at 12:40Z on the 14th, the run at 06:30Z on the 14th.
	const streams = ["sleep", "activities"] as const;
	const [at, after] = await Promise.all([
		collect(fakeGarmin(), {
			streams,
			ranges: {
				sleep: { since: "2026-09-14T12:40:00.000Z" },
				activities: { since: "2026-09-14T06:30:00.000Z" },
			},
		}),
		collect(fakeGarmin(), {
			streams,
			ranges: {
				sleep: { since: "2026-09-14T12:40:00.001Z" },
				activities: { since: "2026-09-14T06:30:00.001Z" },
			},
		}),
	]);
	assert.deepEqual(idsOf(at, "sleep"), ["2026-09-15", "2026-09-16"]);
	// One window: the answer lists the ride, then the run, newest first.
	assert.deepEqual(idsOf(at, "activities"), ["41000102", "41000101"]);
	assert.deepEqual(idsOf(after, "sleep"), ["2026-09-16"]);
	assert.deepEqual(idsOf(after, "activities"), ["41000102"]);
	for (const h of [at, after]) assert.deepEqual(messagesOf(h, "PROGRESS"), []);
});

test("collect: an activity on the local day after its grant's last UTC day is read when it starts before until", async () => {
	// The ride starts at 19:15Z on the 15th, on the 16th locally.
	for (const [until, ids] of [
		["2026-09-15T19:15:00.000Z", ["41000101"]],
		// One window: the answer lists the ride, then the run, newest first.
		["2026-09-15T19:15:00.001Z", ["41000102", "41000101"]],
	] as const) {
		const fake = fakeGarmin();
		const h = await collect(fake, {
			streams: ["activities"],
			ranges: { activities: { since: "2026-09-14T00:00:00.000Z", until } },
		});
		assert.deepEqual(pathsOf(fake, "activities").map(windowOf), [
			{ from: "2026-09-13", to: "2026-09-16", start: 0, limit: 100 },
		]);
		assert.deepEqual(idsOf(h, "activities"), [...ids], until);
		assert.deepEqual(messagesOf(h, "PROGRESS"), []);
	}
});

test("collect: an activity starting before since is neither emitted nor counted, even unreadable; one inside is counted", async () => {
	const fake = fakeGarmin(
		site((data) => {
			for (const row of data.activities as Array<Record<string, unknown>>)
				row.distance = "far";
		}),
	);
	const h = await collect(fake, {
		streams: ["activities"],
		ranges: { activities: { since: "2026-09-15T00:00:00.000Z" } },
	});
	assert.deepEqual(
		pathsOf(fake, "activities").map((path) => windowOf(path).from),
		["2026-09-14"],
	);
	assert.deepEqual(idsOf(h, "activities"), []);
	// The run (06:30Z on the 14th) is outside the grant; the ride is inside.
	assert.deepEqual(progressOf(h), [{ stream: "activities", count: 1 }]);
});

// ── A grant that widens ────────────────────────────────────────────────────
/** Six weeks on from NOW: the owner's day is 1 November, and a range stream's re-read reaches back to 4 October. */
const NOVEMBER = new Date("2026-10-31T13:30:00.000Z");
const DAY_MS = 86_400_000;
/** A grant's start: 18:00Z on the 14th, after the run (06:30Z) and before the ride (19:15Z on the 15th). */
const EVENING = "2026-09-14T18:00:00.000Z";
const MIDNIGHT = "2026-09-14T00:00:00.000Z";

/** One activities run at NOVEMBER under `range`, from `after`'s STATE when given. */
const activitiesRun = (
	range: Range,
	after?: RecordingEmit,
	fake: Fake = fakeGarmin(),
	options: RunOptions = {},
): Promise<RecordingEmit> =>
	collect(fake, {
		now: NOVEMBER,
		streams: ["activities"],
		ranges: { activities: range },
		state: after ? statesOf(after) : {},
		...options,
	});

/** A copy of the fixture's run (41000101) as activity `id`, starting at `gmt`, `local` on the owner's clock. */
function activityAt(
	data: SiteData,
	id: number,
	gmt: string,
	local: string,
	change: Record<string, unknown> = {},
): void {
	const run = (data.activities as Array<Record<string, unknown>>).find(
		(row) => row.activityId === 41000101,
	);
	data.activities.push({
		...run,
		activityId: id,
		startTimeGMT: gmt,
		startTimeLocal: local,
		...change,
	});
}

test("collect: a grant that starts earlier, inside the last grant's first day, reads again the days the last held records back on and ships what they hold", async () => {
	const first = await activitiesRun({ since: EVENING });
	assert.deepEqual(idsOf(first, "activities"), ["41000102"]);
	assert.deepEqual(dayStatesOf(first), {
		activities: {
			next_day: "2026-11-02",
			floor: "2026-09-13",
			since_at: EVENING,
		},
	});
	const fake = fakeGarmin();
	const second = await activitiesRun({ since: MIDNIGHT }, first, fake);
	assert.deepEqual(idsOf(second, "activities"), ["41000101"]);
	// The re-read from 4 October, then the history up to the last day a record starting before the
	// last grant can be filed under, the 15th, read from the day before the new grant's first UTC day.
	assert.deepEqual(piecesOf(fake), [
		["2026-10-04", "2026-10-31"],
		["2026-11-01", "2026-11-01"],
		["2026-09-13", "2026-09-15"],
	]);
	const read = {
		next_day: "2026-11-02",
		floor: "2026-09-13",
		since_at: MIDNIGHT,
	};
	assert.deepEqual(dayStatesOf(second), { activities: read });
	assert.deepEqual(messagesOf(second, "PROGRESS"), []);
	// The same grant again holds nothing more back: the unchanged re-read,
	// followed by exactly one older window entirely within that grant.
	const again = fakeGarmin();
	const third = await activitiesRun({ since: MIDNIGHT }, second, again);
	assert.deepEqual(piecesOf(again), [
		["2026-10-04", "2026-10-31"],
		["2026-11-01", "2026-11-01"],
		["2026-09-13", "2026-10-03"],
	]);
	assert.deepEqual(idsOf(third,"activities"),["41000102"],"only the record not yet delivered under this selection needs replay");
	assert.deepEqual(dayStatesOf(third), { activities: read });
});

test("collect: a grant narrowed to a later day, whose run reads no day it could hold a record back on, leaves the cursor's start as it was, and a grant widened again reads what the first held back", async () => {
	const first = await activitiesRun({ since: EVENING });
	// The re-read from 4 October reads nothing a start on the 17th holds back.
	const narrow = await activitiesRun(
		{ since: "2026-09-17T00:00:00.000Z" },
		first,
	);
	assert.deepEqual(idsOf(narrow, "activities"), []);
	assert.deepEqual(dayStatesOf(narrow), dayStatesOf(first));
	const fake = fakeGarmin();
	const wide = await activitiesRun({ since: MIDNIGHT }, narrow, fake);
	assert.deepEqual(piecesOf(fake).at(-1), ["2026-09-13", "2026-09-15"]);
	assert.deepEqual(idsOf(wide, "activities"), ["41000101"]);
	assert.deepEqual(dayStatesOf(wide), {
		activities: {
			next_day: "2026-11-02",
			floor: "2026-09-13",
			since_at: MIDNIGHT,
		},
	});
});

test("collect: a grant narrowed to a later day whose run reads the days it holds records back on keeps its start, and a grant widened again reads everything it could have held back, so what the first held back ships too", async () => {
	// At NOW the re-read reaches back past the 17th.
	const options = { now: NOW };
	const first = await activitiesRun(
		{ since: EVENING },
		undefined,
		fakeGarmin(),
		options,
	);
	const since = "2026-09-17T00:00:00.000Z";
	const narrow = await activitiesRun({ since }, first, fakeGarmin(), options);
	assert.equal(
		(statesOf(narrow).activities as { since_at?: string }).since_at,
		since,
	);
	const fake = fakeGarmin();
	const wide = await activitiesRun({ since: MIDNIGHT }, narrow, fake, options);
	// From the day before the 14th to the last day a record starting before the 17th is filed under.
	assert.deepEqual(piecesOf(fake).at(-1), ["2026-09-13", "2026-09-17"]);
	assert.deepEqual(idsOf(wide, "activities").toSorted(), [
		"41000101",
		"41000102",
	]);
	assert.deepEqual(dayStatesOf(wide), {
		activities: {
			next_day: "2026-09-22",
			floor: "2026-09-13",
			since_at: MIDNIGHT,
		},
	});
});

test("collect: a narrower start whose run reads only a one-day history on the first day it holds records back on still sets the cursor's start, so a grant widened again ships what it held back", async () => {
	// 20:00Z on the 19th, the 20th on the owner's clock.
	const account = () =>
		fakeGarmin(
			site((data) => {
				activityAt(data, 7101, "2026-09-19 20:00:00", "2026-09-20 08:00:00");
			}),
		);
	const wide = { since: "2026-08-01T00:00:00.000Z" };
	const first = await activitiesRun(
		{ since: "2026-09-20T00:00:00.000Z" },
		undefined,
		account(),
	);
	// Raises the floor to the 21st, and stops before the history below it.
	const short = await activitiesRun(wide, first, account(), {
		pacing: { maxWindowsPerRun: 2 },
	});
	// Its history is the 20th alone.
	const since = "2026-09-21T00:00:00.000Z";
	const narrow = await activitiesRun({ since }, short, account());
	assert.equal(
		(statesOf(narrow).activities as { since_at?: string }).since_at,
		since,
	);
	const again = await activitiesRun(wide, narrow, account());
	assert.ok(idsOf(again, "activities").includes("7101"));
});

test("collect: a narrower start whose run resumes history on the last day it holds records back on still sets the cursor's start, so a grant widened again ships what it held back", async () => {
	// 20:00Z on 27 August, the 28th on the owner's clock.
	const account = () =>
		fakeGarmin(
			site((data) => {
				activityAt(data, 7201, "2026-08-27 20:00:00", "2026-08-28 08:00:00");
			}),
		);
	const wide = { since: "2026-08-01T00:00:00.000Z" };
	const first = await activitiesRun(
		{ since: "2026-09-20T00:00:00.000Z" },
		undefined,
		account(),
	);
	// Reads its history to the 27th and stops: saved from the 28th on.
	const short = await activitiesRun(wide, first, account(), {
		pacing: { maxWindowsPerRun: 3 },
	});
	assert.deepEqual(
		(statesOf(short).activities as { backfill?: unknown }).backfill,
		{ since: "2026-07-31", next_day: "2026-08-28" },
	);
	const since = "2026-08-28T00:00:00.000Z";
	const narrow = await activitiesRun({ since }, short, account());
	assert.equal(
		(statesOf(narrow).activities as { since_at?: string }).since_at,
		since,
	);
	const again = await activitiesRun(wide, narrow, account());
	assert.ok(idsOf(again, "activities").includes("7201"));
});

test("collect: a narrower until whose run reads only kept days near it leaves the cursor's open until, though a record there never reads", async () => {
	// 20:00Z on the 19th, the 20th on the owner's clock: inside the narrower grant, kept on every run.
	const account = () =>
		fakeGarmin(
			site((data) => {
				activityAt(data, 7501, "2026-09-19 20:00:00", "2026-09-20 08:00:00", {
					distance: "far",
				});
			}),
		);
	const open = { since: MIDNIGHT };
	const first = await activitiesRun(open, undefined, account());
	const narrow = await activitiesRun(
		{ since: MIDNIGHT, until: "2026-09-20T00:00:00.000Z" },
		first,
		account(),
	);
	assert.deepEqual(progressOf(narrow), [{ stream: "activities", count: 1 }]);
	assert.equal(
		Object.hasOwn(statesOf(narrow).activities as object, "until_at"),
		false,
	);
	// The open grant does not go back to the narrower until: its re-read, then the kept days.
	const fake = account();
	await activitiesRun(open, narrow, fake);
	assert.deepEqual(piecesOf(fake), [
		["2026-10-04", "2026-10-31"],
		["2026-11-01", "2026-11-01"],
		["2026-09-13", "2026-10-03"],
	]);
});

test("collect: history a grant's until stops short of the floor reads again from where the forward read's re-read starts, each run, so a record that reaches Garmin late still ships", async () => {
	// 06:00Z on 19 December, synced on 4 January.
	const late = (synced: boolean) =>
		fakeGarmin(
			site((data) => {
				data.activities = [];
				if (synced)
					activityAt(data, 7878, "2026-12-19 06:00:00", "2026-12-19 19:00:00");
			}),
		);
	const first = await activitiesRun(
		{ since: "2026-12-24T00:00:00.000Z" },
		undefined,
		late(false),
		{ now: new Date("2026-12-30T01:30:00.000Z") },
	);
	// Wholly below the floor that start leaves.
	const grant = {
		since: "2026-12-16T00:00:00.000Z",
		until: "2026-12-22T22:00:00.000Z",
	};
	const before = await activitiesRun(grant, first, late(false), {
		now: new Date("2027-01-02T01:30:00.000Z"),
	});
	const fake = late(true);
	const after = await activitiesRun(grant, before, fake, {
		now: new Date("2027-01-05T01:30:00.000Z"),
	});
	assert.deepEqual(piecesOf(fake), [["2026-12-15", "2026-12-23"]]);
	assert.deepEqual(idsOf(after, "activities"), ["7878"]);
});

test("collect: daily history an until stopped short of the floor reads its last week again once the until is gone, so a summary that reached Garmin late still ships", async () => {
	// 14:30 on the owner's clock.
	const at = (day: string) => new Date(`${day}T01:30:00.000Z`);
	const run = (
		range: Range,
		day: string,
		synced: boolean,
		after?: RecordingEmit,
	) =>
		collect(
			fakeGarmin(
				site((data) => {
					if (synced) summaryOn(data, "2026-12-19");
				}),
			),
			{
				now: at(day),
				streams: ["daily_summaries"],
				ranges: { daily_summaries: range },
				state: after ? statesOf(after) : {},
			},
		);
	const first = await run({ since: "2026-12-24" }, "2026-12-24", false);
	// History from 1 December, which its until stops at the 19th, short of the floor.
	const ended = { since: "2026-12-01", until: "2026-12-20" };
	const before = await run(ended, "2026-12-24", false, first);
	const last = await run(ended, "2026-12-25", false, before);
	// The summary for the 19th reaches Garmin after that run; then the until goes.
	const open = await run({ since: "2026-12-01" }, "2026-12-26", true, last);
	assert.ok(idsOf(open, "daily_summaries").includes("2026-12-19"));
});

test("collect: a grant starting earlier and ending far behind the cursor keeps its until with the history it read, so the open grant it alternates with does not go back to that until", async () => {
	const open = { since: "2026-05-01T00:00:00.000Z" };
	const until = "2026-03-01T00:00:00.000Z";
	const first = await activitiesRun(open);
	// History from the last day of 2024 up to the until, below the floor: it cannot reach the floor.
	const behind = await activitiesRun(
		{ since: "2025-01-01T00:00:00.000Z", until },
		first,
	);
	const saved = statesOf(behind).activities as {
		until_at?: string;
		backfill?: unknown;
	};
	assert.equal(saved.until_at, undefined);
	assert.deepEqual(saved.backfill, {
		since: "2024-12-31",
		next_day: "2026-03-02",
		until_at: until,
	});
	const fake = fakeGarmin();
	await activitiesRun(open, behind, fake);
	// The re-read, then the two days below the floor its own start reads.
	assert.deepEqual(piecesOf(fake), [
		["2026-10-04", "2026-10-31"],
		["2026-11-01", "2026-11-01"],
		["2026-04-30", "2026-05-01"],
	]);
});

test("collect: grants alternating on one cursor, one narrower at an edge whose held days lie behind the re-read, cost the wider one only its re-read", async () => {
	const wide = { since: MIDNIGHT };
	const cases = [
		{ since: MIDNIGHT, until: "2026-09-20T00:00:00.000Z" },
		{ since: "2026-09-20T00:00:00.000Z" },
	];
	await Promise.all(
		cases.map(async (narrower) => {
			const label = JSON.stringify(narrower);
			const first = await activitiesRun(wide);
			const narrow = await activitiesRun(narrower, first);
			assert.deepEqual(dayStatesOf(narrow), dayStatesOf(first), label);
			const fake = fakeGarmin();
			const again = await activitiesRun(wide, narrow, fake);
			assert.deepEqual(
				piecesOf(fake),
				[
					["2026-10-04", "2026-10-31"],
					["2026-11-01", "2026-11-01"],
				],
				label,
			);
			assert.deepEqual(dayStatesOf(again), dayStatesOf(first), label);
		}),
	);
});

test("collect: in Pago Pago, an activity filed the local day before its grant's first UTC day ships once a grant narrowed by a day widens again", async () => {
	// 06:30Z on the 14th is 19:30 on the 13th in UTC-11.
	const pagoPago = () =>
		fakeGarmin(
			site((data) => {
				data.settings = {
					displayName: "fixture-owner",
					timeZone: "Pacific/Pago_Pago",
				};
				data.activities = [];
				activityAt(
					data,
					41000301,
					"2026-09-14 06:30:00",
					"2026-09-13 19:30:00",
				);
			}),
		);
	const first = await activitiesRun({ since: EVENING }, undefined, pagoPago());
	const narrow = await activitiesRun(
		{ since: "2026-09-15T06:00:00.000Z" },
		first,
		pagoPago(),
	);
	const wide = await activitiesRun({ since: MIDNIGHT }, narrow, pagoPago());
	for (const h of [first, narrow]) assert.deepEqual(idsOf(h, "activities"), []);
	assert.deepEqual(idsOf(wide, "activities"), ["41000301"]);
});

test("collect: a grant whose until ends later, or not at all, reads again from the day before the last until's first UTC day, though that lies seven weeks behind the cursor", async () => {
	const first = await activitiesRun({ since: EVENING });
	// Reads the history from the 13th under an until that holds back the run (06:30Z) and the ride.
	const until = "2026-09-14T06:00:00.000Z";
	const ended = await activitiesRun({ since: MIDNIGHT, until }, first);
	assert.deepEqual(idsOf(ended, "activities"), []);
	assert.deepEqual(dayStatesOf(ended), {
		activities: {
			next_day: "2026-11-02",
			floor: "2026-09-13",
			since_at: MIDNIGHT,
			until_at: until,
		},
	});
	const fake = fakeGarmin();
	const open = await activitiesRun({ since: MIDNIGHT }, ended, fake);
	assert.deepEqual(piecesOf(fake), [
		["2026-09-13", "2026-10-10"],
		["2026-10-11", "2026-11-01"],
	]);
	assert.deepEqual(idsOf(open, "activities"), ["41000102", "41000101"]);
	assert.deepEqual(dayStatesOf(open), {
		activities: {
			next_day: "2026-11-02",
			floor: "2026-09-13",
			since_at: MIDNIGHT,
		},
	});
});

test("collect: history read under an until is read again from the day before the until's UTC day once the until ends later, not from where it stopped", async () => {
	// 15:00Z on 10 September, the 11th on the owner's clock: after the until below.
	const account = () =>
		fakeGarmin(
			site((data) => {
				activityAt(
					data,
					41000201,
					"2026-09-10 15:00:00",
					"2026-09-11 03:00:00",
				);
			}),
		);
	const since = "2026-09-01T00:00:00.000Z";
	const first = await activitiesRun(
		{ since: "2026-09-16T00:00:00.000Z" },
		undefined,
		account(),
	);
	const ended = await activitiesRun(
		{ since, until: "2026-09-10T12:00:00.000Z" },
		first,
		account(),
	);
	assert.deepEqual(idsOf(ended, "activities"), []);
	// The history from 31 August, read up to the 11th, is saved part read.
	assert.deepEqual(
		(statesOf(ended).activities as { backfill?: unknown }).backfill,
		{
			since: "2026-08-31",
			next_day: "2026-09-12",
			until_at: "2026-09-10T12:00:00.000Z",
		},
	);
	const fake = account();
	const open = await activitiesRun({ since }, ended, fake);
	assert.deepEqual(piecesOf(fake).at(-1), ["2026-09-09", "2026-09-16"]);
	assert.deepEqual(idsOf(open, "activities").toSorted(), [
		"41000101",
		"41000102",
		"41000201",
	]);
	assert.deepEqual(dayStatesOf(open), {
		activities: {
			next_day: "2026-11-02",
			floor: "2026-08-31",
			since_at: since,
		},
	});
});

test("collect: a grant whose until moves later every run keeps the history it read under the earlier until, so a start reaching back further than one run allows still completes", async () => {
	const on = (n: number) => new Date(NOVEMBER.getTime() + n * 86_400_000);
	const since = "2026-05-01T00:00:00.000Z";
	const account = () =>
		fakeGarmin(
			site((data) => {
				activityAt(
					data,
					41000501,
					"2026-07-01 06:00:00",
					"2026-07-01 18:00:00",
				);
			}),
		);
	// Each run's until is its own clock; three windows a run, two of them the re-read.
	const rolling = (n: number, after: RecordingEmit) =>
		activitiesRun({ since, until: on(n).toISOString() }, after, account(), {
			now: on(n),
			pacing: { maxWindowsPerRun: 3 },
		});
	const first = await activitiesRun(
		{ since: "2026-09-01T00:00:00.000Z" },
		undefined,
		account(),
	);
	const runs = [await rolling(0, first)];
	runs.push(await rolling(1, runs[0] as RecordingEmit));
	runs.push(await rolling(2, runs[1] as RecordingEmit));
	assert.deepEqual(
		runs.map((h) => idsOf(h, "activities")),
		[[], [], ["41000501"]],
	);
	assert.deepEqual(
		runs.map(
			(h) =>
				(statesOf(h).activities as { backfill?: { next_day: string } }).backfill
					?.next_day,
		),
		["2026-05-28", "2026-06-25", "2026-07-23"],
	);
});

test("collect: a grant that drops both its bounds walks history below its floor, past where the last until stopped, deferring the day stream and exhausting the range stream", async () => {
	const account = () =>
		fakeGarmin(
			site((data) => {
				activityAt(
					data,
					41000201,
					"2026-09-10 15:00:00",
					"2026-09-11 03:00:00",
				);
				activityAt(
					data,
					41000202,
					"2026-09-01 06:00:00",
					"2026-09-01 18:00:00",
				);
				summaryOn(data, "2026-09-01");
			}),
		);
	const streams = ["daily_summaries", "activities"] as const;
	const first = await collect(account(), {
		now: NOVEMBER,
		streams,
		ranges: {
			daily_summaries: { since: "2026-09-14", until: "2026-10-01" },
			activities: { since: EVENING, until: "2026-09-16T00:00:00.000Z" },
		},
	});
	assert.deepEqual(idsOf(first, "daily_summaries"), ["2026-09-16"]);
	assert.deepEqual(idsOf(first, "activities"), ["41000102"]);
	const fake = account();
	const open = await collect(fake, {
		now: NOVEMBER,
		streams,
		state: statesOf(first),
	});
	// The 16th is the oldest of the days re-read.
	assert.deepEqual(idsOf(open, "daily_summaries"), [
		"2026-09-16",
		"2026-09-01",
	]);
	assert.deepEqual(idsOf(open, "activities").toSorted(), [
		"41000101",
		"41000102",
		"41000201",
		"41000202",
	]);
	// Daily: the forward re-read, one whole history chunk below the 14 September floor
	// (17 August to 13 September, holding the 1 September summary), then the next chunk
	// cut by the cap, so the floor drops only to that chunk and the walk resumes below it.
	assert.equal(
		pathsOf(fake, "daily_summaries").map(dayOf).toSorted()[0],
		"2026-07-20",
	);
	assert.deepEqual(dayStatesOf(open), {
		daily_summaries: {
			next_day: "2026-11-02",
			floor: "2026-08-17",
			history: { to: "2026-08-16", next: "2026-08-04" },
		},
		// Activities: a chunk holding September's records, then empty chunks down to the floor.
		activities: {
			next_day: "2026-11-02",
			floor: "2008-01-01",
			history_exhausted: true,
		},
	});
});

test("collect: a grant that drops its start walks history below its floor, the days the last start held records back on included, to exhaustion", async () => {
	const first = await activitiesRun({ since: EVENING });
	const fake = fakeGarmin();
	const open = await activitiesRun({}, first, fake);
	assert.deepEqual(idsOf(open, "activities"), ["41000101"]);
	// The chunk below the raised floor holds the run; empty chunks follow it, down to the floor.
	assert.deepEqual(piecesOf(fake).at(-1)?.[0], "2008-01-01");
	assert.deepEqual(dayStatesOf(open), {
		activities: {
			next_day: "2026-11-02",
			floor: "2008-01-01",
			history_exhausted: true,
		},
	});
});

test("collect: an until narrowed and then widened again reads the run it held back, though the narrower grant read its kept window cleanly", async () => {
	const since = "2026-09-01T00:00:00.000Z";
	const later = "2026-12-01T00:00:00.000Z";
	// The run (06:30Z on the 14th) does not read on the first run, so its window is kept.
	const unreadable = fakeGarmin(
		site((data) => {
			for (const row of data.activities as Array<Record<string, unknown>>)
				if (row.activityId === 41000101) row.distance = "far";
		}),
	);
	const first = await activitiesRun(
		{ since, until: later },
		undefined,
		unreadable,
	);
	assert.deepEqual(idsOf(first, "activities"), ["41000102"]);
	assert.deepEqual(progressOf(first), [{ stream: "activities", count: 1 }]);
	// It reads now, but starts after this until.
	const narrow = await activitiesRun(
		{ since, until: "2026-09-14T06:00:00.000Z" },
		first,
	);
	assert.deepEqual(idsOf(narrow, "activities"), []);
	const wide = await activitiesRun(
		{ since, until: later },
		narrow,
		fakeGarmin(),
		{
			now: new Date("2027-01-14T13:30:00.000Z"),
		},
	);
	assert.deepEqual(idsOf(wide, "activities").toSorted(), [
		"41000101",
		"41000102",
	]);
});

test("collect: a widening the run cannot reach keeps its floor raised, and the next run reads the days below it", async () => {
	const first = await activitiesRun({ since: EVENING });
	// Two windows: the re-read from 4 October takes both.
	const short = await activitiesRun({ since: MIDNIGHT }, first, fakeGarmin(), {
		pacing: { maxWindowsPerRun: 2 },
	});
	assert.deepEqual(idsOf(short, "activities"), []);
	assertSkips(short, "garmin_browser_history_deferred", RETRY, ["activities"]);
	assert.deepEqual(dayStatesOf(short), {
		activities: {
			next_day: "2026-11-02",
			floor: "2026-09-16",
			since_at: MIDNIGHT,
		},
	});
	const next = await activitiesRun({ since: MIDNIGHT }, short);
	assert.deepEqual(idsOf(next, "activities"), ["41000101"]);
	assert.equal(
		(statesOf(next).activities as { floor: string }).floor,
		"2026-09-13",
	);
});

test("collect: days a widening reads again come before the kept days, so a full list of kept days that still do not read neither delays nor lets them go", async () => {
	// A year on: the kept days run from the 16th, the day after the last held back, for 366 days.
	const now = new Date("2027-09-30T13:30:00.000Z");
	const fake = fakeGarmin(
		site((data) => {
			activityAt(data, 41000401, "2026-10-20 06:00:00", "2026-10-20 19:00:00", {
				distance: "far",
			});
		}),
	);
	const h = await collect(fake, {
		now,
		streams: ["activities"],
		ranges: { activities: { since: MIDNIGHT } },
		state: {
			activities: {
				next_day: "2027-10-01",
				floor: "2026-09-13",
				since_at: EVENING,
				retry: [span("2026-09-16", "2027-09-16")],
				retry_next: "2026-10-14",
			},
		},
	});
	assert.deepEqual(idsOf(h, "activities"), ["41000101"]);
	// The kept window from 14 October still does not read, and the cap lets nothing go.
	assert.deepEqual(progressOf(h), [{ stream: "activities", count: 1 }]);
	assert.deepEqual(messagesOf(h, "SKIP_RESULT"), []);
	assert.deepEqual(dayStatesOf(h), {
		activities: {
			next_day: "2027-10-02",
			floor: "2026-09-13",
			since_at: MIDNIGHT,
			// The forward read let go the kept days it read cleanly.
			retry: [span("2026-09-16", "2027-09-01")],
			retry_next: "2026-11-11",
		},
	});
});

/**
 * Activity 7001, 06:00Z on 20 May, as an account where it does not read (first) and where it does:
 * its window is kept on a first run since 1 May.
 */
const MAY = () => {
	const account = (unreadable: boolean) =>
		fakeGarmin(
			site((data) => {
				activityAt(
					data,
					7001,
					"2026-05-20 06:00:00",
					"2026-05-20 18:00:00",
					unreadable ? { distance: "far" } : {},
				);
			}),
		);
	return { kept: () => account(true), reads: () => account(false) };
};

test("collect: a kept day older than ninety days that a narrower start reads cleanly is read again by a grant whose start reaches it and by a grant with no start walking history", async () => {
	const may = MAY();
	const first = await activitiesRun(
		{ since: "2026-05-01T00:00:00.000Z" },
		undefined,
		may.kept(),
	);
	assert.deepEqual(progressOf(first), [{ stream: "activities", count: 1 }]);
	// 7001 reads now, but starts a millisecond before this grant, which lets its days go.
	const narrow = await activitiesRun(
		{ since: "2026-05-20T06:00:00.001Z" },
		first,
		may.reads(),
	);
	assert.deepEqual(idsOf(narrow, "activities"), []);
	assert.deepEqual((statesOf(narrow).activities as { retry?: unknown }).retry, [
		span("2026-04-30", "2026-05-18"),
	]);
	// A grant with no start walks history below its floor and reaches 7001 that way.
	const [open, reaching] = await Promise.all([
		activitiesRun({}, narrow, may.reads()),
		activitiesRun({ since: "2026-05-01T00:00:00.000Z" }, narrow, may.reads()),
	]);
	assert.ok(idsOf(open, "activities").includes("7001"));
	assert.ok(idsOf(reaching, "activities").includes("7001"));
});

test("collect: under a start that rolls on with the clock, the kept days of a record that does not read do not pile up below it", async () => {
	// One activity a day from 1 August; the one on 20 October never reads.
	const account = () =>
		fakeGarmin(
			site((data) => {
				data.activities = [];
				for (let i = 120; i >= 0; i -= 1) {
					const gmt = Date.parse("2026-08-01T06:00:00.000Z") + i * DAY_MS;
					const clock = (ms: number) =>
						new Date(ms).toISOString().slice(0, 19).replace("T", " ");
					activityAt(
						data,
						74000 + i,
						clock(gmt),
						clock(gmt + 12 * 3_600_000),
						i === 80 ? { distance: "far" } : {},
					);
				}
			}),
		);
	const runs: RecordingEmit[] = [];
	// Daily runs, each since thirty days before its own clock.
	const rolling = async (n: number): Promise<void> => {
		const now = new Date(NOVEMBER.getTime() + n * DAY_MS);
		const since = new Date(now.getTime() - 30 * DAY_MS).toISOString();
		runs.push(await activitiesRun({ since }, runs.at(-1), account(), { now }));
		if (n < 19) await rolling(n + 1);
	};
	await rolling(0);
	const letGo = runs.flatMap((h) =>
		progressLines(h).filter(({ message }) =>
			message.includes("could not be kept"),
		),
	);
	assert.deepEqual(letGo, []);
	// What stays is the first run's day below every later grant.
	assert.deepEqual(
		(statesOf(runs.at(-1) as RecordingEmit).activities as { retry?: unknown })
			.retry,
		[span("2026-09-30")],
	);
});

test("collect: a kept day that a narrower until reads cleanly stays kept where that until holds records back, so a grant with no bounds still ships what did not read", async () => {
	const may = MAY();
	const first = await activitiesRun(
		{ since: "2026-05-01T00:00:00.000Z" },
		undefined,
		may.kept(),
	);
	// 7001 reads now, but starts after this until; the refresh forgets where reading stood.
	const ended = await activitiesRun(
		{ until: "2026-05-20T00:00:00.000Z" },
		first,
		may.reads(),
		{ mode: "full_refresh" },
	);
	assert.deepEqual(idsOf(ended, "activities"), []);
	assert.deepEqual((statesOf(ended).activities as { retry?: unknown }).retry, [
		span("2026-05-19", "2026-05-27"),
	]);
	const open = await activitiesRun({}, ended, may.reads());
	assert.ok(idsOf(open, "activities").includes("7001"));
});

test("collect: a daily stream whose re-read a narrower start cut short reads on from the cut once a grant reaches it again, so a summary that reached Garmin late still ships", async () => {
	// The summary for 20 October reaches Garmin on the 24th.
	const day = (synced: boolean) =>
		fakeGarmin(
			site((data) => {
				if (synced) summaryOn(data, "2026-10-20");
			}),
		);
	const run = (
		since: string,
		now: string,
		synced: boolean,
		after?: RecordingEmit,
	) =>
		collect(day(synced), {
			now: new Date(now),
			streams: ["daily_summaries"],
			ranges: { daily_summaries: { since } },
			state: after ? statesOf(after) : {},
		});
	const first = await run("2026-09-20", "2026-10-20T13:30:00.000Z", false);
	// The days it re-reads start on the 7th; its start cuts that at the 21st.
	const narrow = await run(
		"2026-10-21",
		"2026-10-26T13:30:00.000Z",
		true,
		first,
	);
	assert.equal(
		(statesOf(narrow).daily_summaries as { reread?: string }).reread,
		"2026-10-07",
	);
	const wide = await run(
		"2026-09-20",
		"2026-10-28T13:30:00.000Z",
		true,
		narrow,
	);
	assert.ok(idsOf(wide, "daily_summaries").includes("2026-10-20"));
	assert.deepEqual(dayStatesOf(wide), {
		daily_summaries: { next_day: "2026-10-30", floor: "2026-09-20" },
	});
});

// ── Days kept to read again ────────────────────────────────────────────────
/** Older than the overlap of every run here. */
const HISTORY = "2026-08-01";

/** The fixture's daily summary, moved to `day`; with `steps` retyped it does not read. */
function summaryOn(data: SiteData, day: string, steps: unknown = 8432): void {
	data.daily[day] = {
		...(data.daily["2026-09-16"] as object),
		calendarDate: day,
		totalSteps: steps,
	};
}

/** The fixture's first night, moved to the morning of `day`; with `deep` retyped it does not read. */
function nightOn(data: SiteData, day: string, deep: unknown = 5400): void {
	const [night] = data.sleep as Array<{ values: Record<string, number> }>;
	const values = night?.values ?? {};
	const shift =
		Date.parse(`${day}T00:00:00Z`) - Date.parse("2026-09-15T00:00:00Z");
	data.sleep.unshift({
		calendarDate: day,
		values: {
			...values,
			deepTime: deep,
			gmtSleepStartTimeInMillis:
				(values.gmtSleepStartTimeInMillis ?? 0) + shift,
			gmtSleepEndTimeInMillis: (values.gmtSleepEndTimeInMillis ?? 0) + shift,
		},
	});
}

test("collect: a past day whose summary did not read is kept in STATE; the next run reads it again, ships it and lets it go", async () => {
	const first = await collect(
		fakeGarmin(site((data) => summaryOn(data, HISTORY, "8432"))),
		{ streams: ["daily_summaries"] },
	);
	assert.deepEqual(progressOf(first), [
		{ stream: "daily_summaries", count: 1 },
	]);
	assertSkips(first, "garmin_browser_history_deferred", RETRY, [
		"daily_summaries",
	]);
	assert.deepEqual(dayStatesOf(first), {
		daily_summaries: { ...FIRST_DAY, retry: [span(HISTORY)] },
	});
	// Garmin answers the day cleanly now; seeded history-exhausted, so only the
	// overlap and the kept day are read.
	const fake = fakeGarmin(site((data) => summaryOn(data, HISTORY)));
	const h = await collect(fake, {
		state: { daily_summaries: { ...FULL, retry: [span(HISTORY)] } },
		streams: ["daily_summaries"],
		now: LATER,
	});
	assert.deepEqual(pathsOf(fake, "daily_summaries").map(dayOf), [
		...daysFrom("2026-09-07", "2026-09-23"),
		HISTORY,
	]);
	assert.deepEqual(idsOf(h, "daily_summaries"), ["2026-09-16", HISTORY]);
	assert.deepEqual(messagesOf(h, "PROGRESS"), []);
	assert.deepEqual(messagesOf(h, "SKIP_RESULT"), []);
	const { daily_summaries: cursor } = statesOf(h);
	assert.deepEqual(cursor, { ...FULL, next_day: "2026-09-24" });
	assert.equal(Object.hasOwn(cursor as object, "retry"), false);
});

test("collect: a past night that did not read keeps its whole window in STATE; the next run reads that window again and ships the night", async () => {
	const first = await collect(
		fakeGarmin(site((data) => nightOn(data, "2026-07-25", "5400"))),
		{ streams: ["sleep"] },
	);
	assert.deepEqual(progressOf(first), [{ stream: "sleep", count: 1 }]);
	assert.deepEqual(idsOf(first, "sleep"), IDS.sleep);
	assert.deepEqual(dayStatesOf(first), {
		sleep: { ...FIRST_RANGE, retry: [span("2026-07-22", "2026-08-18")] },
	});
	const fake = fakeGarmin(site((data) => nightOn(data, "2026-07-25")));
	const h = await collect(fake, {
		state: statesOf(first),
		streams: ["sleep"],
		now: LATER,
	});
	assert.deepEqual(pathsOf(fake, "sleep"), [
		`${SLEEP}2026-08-24/2026-09-20`,
		`${SLEEP}2026-09-21/2026-09-23`,
		`${SLEEP}2026-07-22/2026-08-18`,
	]);
	assert.deepEqual(idsOf(h, "sleep"), [...IDS.sleep, "2026-07-25"]);
	assert.deepEqual(messagesOf(h, "PROGRESS"), []);
	assert.deepEqual(messagesOf(h, "SKIP_RESULT"), []);
	assert.deepEqual(dayStatesOf(h), {
		sleep: { ...FIRST_RANGE, next_day: "2026-09-24" },
	});
});

test("collect: a day still unreadable on the next run is counted again and stays kept", async () => {
	const broken = (): Answer => site((data) => summaryOn(data, HISTORY, "8432"));
	await collect(fakeGarmin(broken()), {
		streams: ["daily_summaries"],
	});
	const fake = fakeGarmin(broken());
	const h = await collect(fake, {
		state: { daily_summaries: { ...FULL, retry: [span(HISTORY)] } },
		streams: ["daily_summaries"],
		now: LATER,
	});
	assert.equal(pathsOf(fake, "daily_summaries").map(dayOf).at(-1), HISTORY);
	assert.deepEqual(idsOf(h, "daily_summaries"), ["2026-09-16"]);
	assert.deepEqual(progressOf(h), [{ stream: "daily_summaries", count: 1 }]);
	assert.deepEqual(messagesOf(h, "SKIP_RESULT"), []);
	assert.deepEqual(dayStatesOf(h), {
		daily_summaries: {
			...FULL,
			next_day: "2026-09-24",
			retry: [span(HISTORY)],
		},
	});
});

test("collect: kept days inside the overlap are read once, by the overlap, which lets them go when they read cleanly", async () => {
	const fake = fakeGarmin();
	const h = await collect(fake, {
		state: {
			daily_summaries: { ...FULL, retry: [span("2026-09-02", "2026-09-17")] },
		},
		streams: ["daily_summaries"],
	});
	const days = pathsOf(fake, "daily_summaries").map(dayOf);
	assert.deepEqual(days, [
		...daysFrom("2026-09-07", TODAY),
		...daysFrom("2026-09-02", "2026-09-06"),
	]);
	assert.equal(new Set(days).size, days.length, "no day read twice");
	assert.deepEqual(dayStatesOf(h), { daily_summaries: FULL });
});

test("collect: a clean overlap window lets a kept night go, reading it once", async () => {
	const fake = fakeGarmin();
	const h = await collect(fake, {
		state: { sleep: { ...FULL, retry: [span("2026-09-16")] } },
		streams: ["sleep"],
	});
	assert.deepEqual(pathsOf(fake, "sleep"), SLEEP_AGAIN);
	assert.deepEqual(dayStatesOf(h), { sleep: FULL });
});

test("collect: a history day that does not read is kept, though the floor moves past it", async () => {
	const fake = fakeGarmin(
		site((data) => summaryOn(data, "2026-06-15", "8432")),
	);
	const h = await collect(fake, {
		state: { daily_summaries: FULL },
		streams: ["daily_summaries"],
		ranges: { daily_summaries: { since: "2026-06-10T00:00:00.000Z" } },
	});
	assert.deepEqual(pathsOf(fake, "daily_summaries").map(dayOf), [
		...daysFrom("2026-09-07", TODAY),
		...daysFrom("2026-06-10", "2026-06-23"),
	]);
	assert.deepEqual(progressOf(h), [{ stream: "daily_summaries", count: 1 }]);
	assert.deepEqual(messagesOf(h, "SKIP_RESULT"), []);
	assert.deepEqual(dayStatesOf(h), {
		daily_summaries: {
			next_day: "2026-09-22",
			floor: "2026-06-10",
			history_exhausted: true,
			retry: [span("2026-06-15")],
		},
	});
});

test("collect: a history window with a night that does not read is kept whole, though the floor moves past it", async () => {
	const fake = fakeGarmin(site((data) => nightOn(data, "2026-06-15", "5400")));
	const h = await collect(fake, {
		state: { sleep: FULL },
		streams: ["sleep"],
		ranges: { sleep: { since: "2026-06-10T00:00:00.000Z" } },
	});
	// A stream consented by instant reads a day before the grant's first.
	assert.deepEqual(pathsOf(fake, "sleep"), [
		...SLEEP_AGAIN,
		`${SLEEP}2026-06-09/2026-06-23`,
	]);
	assert.deepEqual(progressOf(h), [{ stream: "sleep", count: 1 }]);
	assert.deepEqual(messagesOf(h, "SKIP_RESULT"), []);
	assert.deepEqual(dayStatesOf(h), {
		sleep: {
			next_day: "2026-09-22",
			floor: "2026-06-09",
			history_exhausted: true,
			since_at: "2026-06-10T00:00:00.000Z",
			retry: [span("2026-06-09", "2026-06-23")],
		},
	});
});

test("collect: when the overlap lets the last kept day go and a later read then fails, where reading again stopped goes with the list", async () => {
	const fake = fakeGarmin(
		except(site(), isPath(`${DAILY}2026-09-18`), response(503)),
	);
	const h = await collect(fake, {
		state: {
			daily_summaries: {
				...FULL,
				retry: [span("2026-09-16")],
				retry_next: "2026-09-17",
			},
		},
		streams: ["daily_summaries"],
	});
	assert.deepEqual(idsOf(h, "daily_summaries"), ["2026-09-16"]);
	assertSkips(h, "collection_interrupted", RETRY, ["daily_summaries"]);
	assert.deepEqual(dayStatesOf(h), { daily_summaries: FULL });
});

test("collect: a kept day outside the grant is not read but stays kept; a span the grant cuts is read only inside it", async () => {
	const fake = fakeGarmin();
	const h = await collect(fake, {
		state: {
			daily_summaries: {
				...FULL,
				retry: [
					span("2026-07-01"),
					span("2026-08-30", "2026-09-02"),
					span("2026-09-18", "2026-09-20"),
				],
			},
		},
		streams: ["daily_summaries"],
		ranges: {
			daily_summaries: {
				since: "2026-09-01T00:00:00.000Z",
				until: "2026-09-19T00:00:00.000Z",
			},
		},
	});
	assert.deepEqual(pathsOf(fake, "daily_summaries").map(dayOf), [
		...daysFrom("2026-09-07", "2026-09-18"),
		"2026-09-01",
		"2026-09-02",
	]);
	assert.deepEqual(messagesOf(h, "SKIP_RESULT"), []);
	assert.deepEqual(dayStatesOf(h), {
		daily_summaries: {
			...FULL,
			retry: [
				span("2026-07-01"),
				span("2026-08-30", "2026-08-31"),
				span("2026-09-19", "2026-09-20"),
			],
		},
	});
});

test("collect: kept days are read after the forward days and the history, from the same maxDaysPerRun; those it leaves stay kept with no skip, and the next run reads them first", async () => {
	const grant = { daily_summaries: { since: "2026-06-20T00:00:00.000Z" } };
	const fake = fakeGarmin();
	const h = await collect(fake, {
		state: {
			daily_summaries: { ...FULL, retry: [span("2026-07-01", "2026-07-10")] },
		},
		streams: ["daily_summaries"],
		ranges: grant,
		pacing: { maxDaysPerRun: 22 },
	});
	assert.deepEqual(pathsOf(fake, "daily_summaries").map(dayOf), [
		...daysFrom("2026-09-07", TODAY),
		...daysFrom("2026-06-20", "2026-06-23"),
		...daysFrom("2026-07-01", "2026-07-03"),
	]);
	assert.deepEqual(messagesOf(h, "SKIP_RESULT"), []);
	assert.deepEqual(dayStatesOf(h), {
		daily_summaries: {
			next_day: "2026-09-22",
			floor: "2026-06-20",
			history_exhausted: true,
			retry: [span("2026-07-04", "2026-07-10")],
			retry_next: "2026-07-04",
		},
	});
	const next = fakeGarmin();
	const after = await collect(next, {
		state: statesOf(h),
		streams: ["daily_summaries"],
		ranges: grant,
		pacing: { maxDaysPerRun: 22 },
	});
	assert.deepEqual(pathsOf(next, "daily_summaries").map(dayOf), [
		...daysFrom("2026-09-07", TODAY),
		...daysFrom("2026-07-04", "2026-07-10"),
	]);
	assert.deepEqual(messagesOf(after, "SKIP_RESULT"), []);
	assert.deepEqual(dayStatesOf(after), {
		daily_summaries: {
			next_day: "2026-09-22",
			floor: "2026-06-20",
			history_exhausted: true,
		},
	});
});

test("collect: kept windows are read after the forward ones, from the same maxWindowsPerRun; those it leaves stay kept with no skip, and the next run reads them first", async () => {
	const fake = fakeGarmin();
	const h = await collect(fake, {
		state: { sleep: { ...FULL, retry: [span("2026-07-01", "2026-08-15")] } },
		streams: ["sleep"],
		// Two for the re-read, one for a kept window.
		pacing: { maxWindowsPerRun: 3, maxRetryWindowsPerRun: 5 },
	});
	assert.deepEqual(pathsOf(fake, "sleep"), [
		...SLEEP_AGAIN,
		`${SLEEP}2026-07-01/2026-07-28`,
	]);
	assert.deepEqual(messagesOf(h, "SKIP_RESULT"), []);
	assert.deepEqual(dayStatesOf(h), {
		sleep: {
			...FULL,
			retry: [span("2026-07-29", "2026-08-15")],
			retry_next: "2026-07-29",
		},
	});
	const next = fakeGarmin();
	const after = await collect(next, { state: statesOf(h), streams: ["sleep"] });
	assert.deepEqual(pathsOf(next, "sleep"), [
		...SLEEP_AGAIN,
		`${SLEEP}2026-07-29/2026-08-15`,
	]);
	assert.deepEqual(messagesOf(after, "SKIP_RESULT"), []);
	assert.deepEqual(dayStatesOf(after), { sleep: FULL });
});

test("collect: a run reads at most maxRetryDaysPerRun kept days again: with every summary retyped, each later run costs seven days more than the overlap, and never a skip", async () => {
	const retyped = (): Answer =>
		site((data) => {
			for (const day of daysFrom(FLOOR, "2026-09-23")) {
				summaryOn(data, day, "8432");
			}
		});
	const first = await collect(fakeGarmin(retyped()), {
		streams: ["daily_summaries"],
	});
	assert.deepEqual(progressOf(first), [
		{ stream: "daily_summaries", count: 90 },
	]);
	assertSkips(first, "garmin_browser_history_deferred", RETRY, [
		"daily_summaries",
	]);
	assert.deepEqual(dayStatesOf(first), {
		daily_summaries: { ...FIRST_DAY, retry: [span(FLOOR, TODAY)] },
	});
	const fake = fakeGarmin(retyped());
	const h = await collect(fake, {
		state: { daily_summaries: { ...FULL, retry: [span(FLOOR, TODAY)] } },
		streams: ["daily_summaries"],
		now: LATER,
	});
	assert.deepEqual(pathsOf(fake, "daily_summaries").map(dayOf), [
		...daysFrom("2026-09-07", "2026-09-23"),
		...daysFrom(FLOOR, "2026-06-30"),
	]);
	assert.deepEqual(progressOf(h), [{ stream: "daily_summaries", count: 24 }]);
	assert.deepEqual(messagesOf(h, "SKIP_RESULT"), []);
	assert.deepEqual(dayStatesOf(h), {
		daily_summaries: {
			...FULL,
			next_day: "2026-09-24",
			retry: [span(FLOOR, "2026-09-23")],
			retry_next: "2026-07-01",
		},
	});
});

test("collect: kept days that now read cost only maxDaysPerRun; reading them again stops once maxRetryDaysPerRun of them still do not, with no skip", async () => {
	/** Kept days that still do not read. */
	const still = ["05", "10", "15", "20", "25", "28", "30", "31"].map(
		(day) => `2026-07-${day}`,
	);
	const fake = fakeGarmin(
		site((data) => {
			summaryOn(data, "2026-07-02");
			for (const day of still) summaryOn(data, day, "8432");
		}),
	);
	const h = await collect(fake, {
		state: {
			daily_summaries: { ...FULL, retry: [span("2026-07-01", "2026-07-31")] },
		},
		streams: ["daily_summaries"],
	});
	// Clean kept days do not count: the seventh still unreadable, the 30th, is the last read.
	assert.deepEqual(pathsOf(fake, "daily_summaries").map(dayOf), [
		...daysFrom("2026-09-07", TODAY),
		...daysFrom("2026-07-01", "2026-07-30"),
	]);
	assert.deepEqual(idsOf(h, "daily_summaries"), ["2026-09-16", "2026-07-02"]);
	assert.deepEqual(progressOf(h), [{ stream: "daily_summaries", count: 7 }]);
	assert.deepEqual(messagesOf(h, "SKIP_RESULT"), []);
	assert.deepEqual(dayStatesOf(h), {
		daily_summaries: {
			...FULL,
			retry: [
				...still.slice(0, 6).map((day) => span(day)),
				span("2026-07-30", "2026-07-31"),
			],
			retry_next: "2026-07-31",
		},
	});
});

test("collect: kept windows that now read cost only maxWindowsPerRun: a backlog that reads cleanly is read again whole in one run", async () => {
	const fake = fakeGarmin();
	const h = await collect(fake, {
		state: { sleep: { ...FULL, retry: [span("2026-02-01", "2026-07-30")] } },
		streams: ["sleep"],
	});
	assert.deepEqual(pathsOf(fake, "sleep"), [
		...SLEEP_AGAIN,
		`${SLEEP}2026-02-01/2026-02-28`,
		`${SLEEP}2026-03-01/2026-03-28`,
		`${SLEEP}2026-03-29/2026-04-25`,
		`${SLEEP}2026-04-26/2026-05-23`,
		`${SLEEP}2026-05-24/2026-06-20`,
		`${SLEEP}2026-06-21/2026-07-18`,
		`${SLEEP}2026-07-19/2026-07-30`,
	]);
	assert.deepEqual(messagesOf(h, "PROGRESS"), []);
	assert.deepEqual(messagesOf(h, "SKIP_RESULT"), []);
	assert.deepEqual(dayStatesOf(h), { sleep: FULL });
});

test("collect: with production pacing a range stream stops reading kept windows again once one still does not read", async () => {
	const fake = fakeGarmin(site((data) => nightOn(data, "2026-07-05", "5400")));
	const h = await collect(fake, {
		state: { sleep: { ...FULL, retry: [span("2026-07-01", "2026-08-15")] } },
		streams: ["sleep"],
	});
	assert.deepEqual(pathsOf(fake, "sleep"), [
		...SLEEP_AGAIN,
		`${SLEEP}2026-07-01/2026-07-28`,
	]);
	assert.deepEqual(progressOf(h), [{ stream: "sleep", count: 1 }]);
	assert.deepEqual(messagesOf(h, "SKIP_RESULT"), []);
	assert.deepEqual(dayStatesOf(h), {
		sleep: {
			...FULL,
			retry: [span("2026-07-01", "2026-08-15")],
			retry_next: "2026-07-29",
		},
	});
});

test("collect: kept days that never read do not starve the rest: each run reads again from where the last stopped, so a newer kept day that now reads ships within one round", async () => {
	const answer = site((data) => {
		for (const day of daysFrom("2026-07-01", "2026-07-20")) {
			summaryOn(data, day, "8432");
		}
		summaryOn(data, "2026-08-10");
	});
	const run = async (state: Record<string, unknown>) => {
		const fake = fakeGarmin(answer);
		const h = await collect(fake, { state, streams: ["daily_summaries"] });
		assert.deepEqual(messagesOf(h, "SKIP_RESULT"), []);
		return {
			again: pathsOf(fake, "daily_summaries").map(dayOf).slice(15),
			h,
		};
	};
	const bad = span("2026-07-01", "2026-07-20");
	const one = await run({
		daily_summaries: { ...FULL, retry: [bad, span("2026-08-10")] },
	});
	assert.deepEqual(one.again, daysFrom("2026-07-01", "2026-07-07"));
	assert.deepEqual(progressOf(one.h), [
		{ stream: "daily_summaries", count: 7 },
	]);
	assert.deepEqual(dayStatesOf(one.h), {
		daily_summaries: {
			...FULL,
			retry: [bad, span("2026-08-10")],
			retry_next: "2026-07-08",
		},
	});
	const two = await run(statesOf(one.h));
	assert.deepEqual(two.again, daysFrom("2026-07-08", "2026-07-14"));
	// The 10th of August reads, so it does not count: round to the oldest, the seventh still unreadable.
	const three = await run(statesOf(two.h));
	assert.deepEqual(three.again, [
		...daysFrom("2026-07-15", "2026-07-20"),
		"2026-08-10",
		"2026-07-01",
	]);
	assert.deepEqual(idsOf(three.h, "daily_summaries"), [
		"2026-09-16",
		"2026-08-10",
	]);
	assert.deepEqual(progressOf(three.h), [
		{ stream: "daily_summaries", count: 7 },
	]);
	assert.deepEqual(dayStatesOf(three.h), {
		daily_summaries: { ...FULL, retry: [bad], retry_next: "2026-07-02" },
	});
});

test("collect: a run whose history maxDaysPerRun cuts short defers as before, the kept days waiting unread beside the history cursor", async () => {
	const saved = {
		next_day: "2026-09-22",
		floor: FLOOR,
		backfill: { since: "2026-05-01", next_day: "2026-05-14" },
		retry: [span("2026-07-01", "2026-07-10")],
	};
	const fake = fakeGarmin();
	const h = await collect(fake, {
		state: { daily_summaries: saved },
		streams: ["daily_summaries"],
		ranges: { daily_summaries: { since: "2026-05-01T00:00:00.000Z" } },
		pacing: { maxDaysPerRun: 18 },
	});
	assert.deepEqual(pathsOf(fake, "daily_summaries").map(dayOf), [
		...daysFrom("2026-09-07", TODAY),
		...daysFrom("2026-05-14", "2026-05-16"),
	]);
	assertSkips(h, "garmin_browser_history_deferred", RETRY, ["daily_summaries"]);
	assert.deepEqual(dayStatesOf(h), {
		daily_summaries: {
			...saved,
			backfill: { since: "2026-05-01", next_day: "2026-05-17" },
		},
	});
});

test("collect: a long kept list keeps every day, and no PROGRESS line counts days let go", async () => {
	const fake = fakeGarmin(
		site((data) => {
			for (const day of daysFrom("2026-09-16", "2026-09-18")) {
				summaryOn(data, day, "8432");
			}
		}),
	);
	const h = await collect(fake, {
		// Two days short of a full list, outside the grant: kept, never read.
		state: {
			daily_summaries: { ...FULL, retry: [span("2025-06-03", "2026-06-01")] },
		},
		streams: ["daily_summaries"],
		ranges: { daily_summaries: { since: `${FLOOR}T00:00:00.000Z` } },
	});
	assert.deepEqual(
		pathsOf(fake, "daily_summaries").map(dayOf),
		daysFrom("2026-09-07", TODAY),
	);
	assert.deepEqual(progressLines(h), [
		{
			stream: "daily_summaries",
			count: 3,
			message: "3 record(s) unreadable.",
		},
	]);
	assert.deepEqual(messagesOf(h, "SKIP_RESULT"), []);
	assert.deepEqual(dayStatesOf(h), {
		daily_summaries: {
			...FULL,
			retry: [
				span("2025-06-03", "2026-06-01"),
				span("2026-09-16", "2026-09-18"),
			],
		},
	});
	assertStateLast(h);
});

test("collect: a range stream with a long kept list keeps every day as well", async () => {
	const fake = fakeGarmin(site((data) => nightOn(data, "2026-09-18", "5400")));
	const h = await collect(fake, {
		// A full list, outside the grant (whose first day is the floor): kept, never read.
		state: { sleep: { ...FULL, retry: [span("2025-06-01", "2026-06-01")] } },
		streams: ["sleep"],
		ranges: { sleep: { since: "2026-06-25T00:00:00.000Z" } },
	});
	assert.deepEqual(pathsOf(fake, "sleep"), SLEEP_AGAIN);
	assert.deepEqual(idsOf(h, "sleep"), IDS.sleep);
	assert.deepEqual(progressLines(h), [
		{ stream: "sleep", count: 1, message: "1 record(s) unreadable." },
	]);
	assert.deepEqual(messagesOf(h, "SKIP_RESULT"), []);
	assert.deepEqual(dayStatesOf(h), {
		sleep: {
			...FULL,
			retry: [
				span("2025-06-01", "2026-06-01"),
				span("2026-08-24", "2026-09-20"),
			],
		},
	});
	assertStateLast(h);
});

test("collect: a long kept list read again and still unreadable stays whole", async () => {
	const kept = span("2025-09-01", "2026-09-01");
	const fake = fakeGarmin(
		site((data) => {
			for (const day of [
				...daysFrom(kept.from, kept.to),
				...daysFrom("2026-09-07", TODAY),
			]) {
				summaryOn(data, day, "8432");
			}
		}),
	);
	const h = await collect(fake, {
		state: { daily_summaries: { ...FULL, retry: [kept] } },
		streams: ["daily_summaries"],
	});
	assert.deepEqual(pathsOf(fake, "daily_summaries").map(dayOf), [
		...daysFrom("2026-09-07", TODAY),
		...daysFrom("2025-09-01", "2025-09-07"),
	]);
	assert.deepEqual(progressLines(h), [
		{
			stream: "daily_summaries",
			count: 22,
			message: "22 record(s) unreadable.",
		},
	]);
	assert.deepEqual(messagesOf(h, "SKIP_RESULT"), []);
	assert.deepEqual(dayStatesOf(h), {
		daily_summaries: {
			...FULL,
			retry: [span("2025-09-01", "2026-09-01"), span("2026-09-07", TODAY)],
			retry_next: "2025-09-08",
		},
	});
});

test("collect: full_refresh keeps the days still to read again, and reads them after its forward days and history walk", async () => {
	const historyDays = daysFrom(HISTORY_FLOOR, "2026-06-25").length;
	const fake = fakeGarmin(
		site((data) => summaryOn(data, "2026-01-10", "8432")),
	);
	const h = await collect(fake, {
		state: { daily_summaries: { ...FULL, retry: [span("2026-01-10")] } },
		streams: ["daily_summaries"],
		now: LATER,
		mode: "full_refresh",
		// Ninety forward days, then every history day down to the 2008 floor, the chunk with the
		// unreadable kept day among them; one more day lets the kept day's retry read in last.
		pacing: { maxDaysPerRun: 90 + historyDays + 1 },
	});
	const days = pathsOf(fake, "daily_summaries").map(dayOf);
	assert.deepEqual(days.slice(0, 90), daysFrom("2026-06-26", "2026-09-23"));
	assert.equal(days.length, 90 + historyDays + 1);
	assert.equal(days.at(-1), "2026-01-10");
	// The unreadable kept day is counted twice: once when the history walk reaches it,
	// and once when its kept retry reads it again last; no record is emitted either time.
	assert.deepEqual(progressOf(h), [{ stream: "daily_summaries", count: 2 }]);
	assert.deepEqual(dayStatesOf(h), {
		daily_summaries: {
			next_day: "2026-09-24",
			floor: "2008-01-01",
			history_exhausted: true,
			retry: [span("2026-01-10")],
		},
	});
});

test("collect: a kept day whose read fails stays kept, and the stream skips as any failed read does", async () => {
	const fake = fakeGarmin(
		except(site(), isPath(`${DAILY}${HISTORY}`), response(503)),
	);
	const h = await collect(fake, {
		state: { daily_summaries: { ...FULL, retry: [span(HISTORY)] } },
		streams: ["daily_summaries"],
	});
	assert.equal(pathsOf(fake, "daily_summaries").at(-1), `${DAILY}${HISTORY}`);
	assertSkips(h, "collection_interrupted", RETRY, ["daily_summaries"]);
	assert.deepEqual(dayStatesOf(h), {
		daily_summaries: { ...FULL, retry: [span(HISTORY)] },
	});
});

test("collect: a kept window whose read fails stays kept, and the stream skips as any failed read does", async () => {
	const kept = span("2026-07-22", "2026-08-18");
	const fake = fakeGarmin(
		except(site(), windowFrom("sleep", kept.from), response(503)),
	);
	const h = await collect(fake, {
		state: { sleep: { ...FULL, retry: [kept] } },
		streams: ["sleep"],
	});
	assert.deepEqual(pathsOf(fake, "sleep"), [
		...SLEEP_AGAIN,
		`${SLEEP}${kept.from}/${kept.to}`,
	]);
	assertSkips(h, "collection_interrupted", RETRY, ["sleep"]);
	assert.deepEqual(dayStatesOf(h), { sleep: { ...FULL, retry: [kept] } });
});

test("collect: of a kept span two windows long, the window still unreadable is counted again and stays kept, and the one that now reads is let go", async () => {
	const fake = fakeGarmin(site((data) => nightOn(data, "2026-08-10", "5400")));
	const h = await collect(fake, {
		state: { sleep: { ...FULL, retry: [span("2026-07-01", "2026-08-15")] } },
		streams: ["sleep"],
		pacing: { maxRetryWindowsPerRun: 2 },
	});
	assert.deepEqual(pathsOf(fake, "sleep"), [
		...SLEEP_AGAIN,
		`${SLEEP}2026-07-01/2026-07-28`,
		`${SLEEP}2026-07-29/2026-08-15`,
	]);
	assert.deepEqual(idsOf(h, "sleep"), IDS.sleep);
	assert.deepEqual(progressOf(h), [{ stream: "sleep", count: 1 }]);
	assert.deepEqual(messagesOf(h, "SKIP_RESULT"), []);
	assert.deepEqual(dayStatesOf(h), {
		sleep: { ...FULL, retry: [span("2026-07-29", "2026-08-15")] },
	});
});

// ── Full history: acceptance ───────────────────────────────────────────────
test("collect: full history reaches a record older than ninety days over looped runs, then exhausts", async () => {
	// 15 January is more than ninety days before the owner's 21 September.
	const oldest = "2026-01-15";
	const account = () => fakeGarmin(site((data) => summaryOn(data, oldest)));
	let state: Record<string, unknown> = {};
	const shipped: unknown[] = [];
	let runs = 0;
	// Ninety days a run, so the walk down to the 2008 floor takes about a hundred runs.
	for (; runs < 150; runs += 1) {
		const h = await collect(account(), {
			state,
			streams: ["daily_summaries"],
		});
		shipped.push(...idsOf(h, "daily_summaries"));
		state = statesOf(h);
		if (messagesOf(h, "SKIP_RESULT").length === 0) break;
		assertSkips(h, "garmin_browser_history_deferred", RETRY, [
			"daily_summaries",
		]);
	}
	assert.ok(runs > 1 && runs < 150, `looped ${runs + 1} runs`);
	// The old record ships exactly once, however many runs the walk took.
	assert.equal(shipped.filter((id) => id === oldest).length, 1);
	// Empty chunks below it do not end the walk: it stops at the 2008 floor.
	assert.deepEqual(state, {
		daily_summaries: {
			next_day: "2026-09-22",
			floor: "2008-01-01",
			history_exhausted: true,
		},
	});
});

test("collect: history walks past an 18-month gap to older records, and ends exactly at the 2008 floor", async () => {
	// Newest night 15 July 2026 (inside the first run's forward read); the next older record is
	// 10 February 2024, after 29 empty months: far more than 13 empty chunks (364 days).
	const recent = "2026-07-15";
	const older = "2024-02-10";
	const account = () =>
		fakeGarmin(
			site((data) => {
				nightOn(data, recent);
				nightOn(data, older);
			}),
		);
	let state: Record<string, unknown> = {};
	const shipped: unknown[] = [];
	const windows: string[] = [];
	let runs = 0;
	for (; runs < 20; runs += 1) {
		const fake = account();
		const h = await collect(fake, {
			state,
			streams: ["sleep"],
			pacing: { maxWindowsPerRun: 40 },
		});
		shipped.push(...idsOf(h, "sleep"));
		windows.push(...pathsOf(fake, "sleep"));
		state = statesOf(h);
		if (messagesOf(h, "SKIP_RESULT").length === 0) break;
		assertSkips(h, "garmin_browser_history_deferred", RETRY, ["sleep"]);
	}
	assert.ok(runs > 1 && runs < 20, `looped ${runs + 1} runs`);
	assert.equal(shipped.filter((id) => id === older).length, 1);
	assert.equal(shipped.filter((id) => id === recent).length >= 1, true);
	// Empty chunks never end the walk: it stops only at the floor, whose first chunk is cut to it.
	const starts = windows.map((path) => path.slice(SLEEP.length).split("/")[0]);
	assert.equal(starts.toSorted()[0], "2008-01-01");
	assert.equal(
		windows.some((path) => path.includes("/2007-")),
		false,
	);
	assert.deepEqual(state, {
		sleep: {
			next_day: "2026-09-22",
			floor: "2008-01-01",
			history_exhausted: true,
		},
	});
});

test("collect: the history chunk that crosses 2008-01-01 is cut to it and exhausts the walk, even when empty", async () => {
	const walking = {
		next_day: "2026-09-22",
		floor: "2008-01-20",
		history: { to: "2008-01-19" },
	};
	const fake = fakeGarmin();
	const h = await collect(fake, {
		state: { sleep: walking },
		streams: ["sleep"],
	});
	assert.ok(pathsOf(fake, "sleep").includes(`${SLEEP}2008-01-01/2008-01-19`));
	assert.equal(
		pathsOf(fake, "sleep").some((path) => path.includes("2007")),
		false,
	);
	assert.deepEqual(dayStatesOf(h), {
		sleep: {
			next_day: "2026-09-22",
			floor: "2008-01-01",
			history_exhausted: true,
		},
	});
});

test("collect: a failed history chunk leaves the stream incomplete at the same floor, and the next run resumes and ships it", async () => {
	const night = "2026-05-01";
	const walking = {
		next_day: "2026-09-22",
		floor: "2026-05-27",
		history: { to: "2026-05-26" },
	};
	const account = () => site((data) => nightOn(data, night));
	const failed = await collect(
		fakeGarmin(
			except(account(), windowFrom("sleep", "2026-04-29"), response(503)),
		),
		{ state: { sleep: walking }, streams: ["sleep"] },
	);
	assertSkips(failed, "collection_interrupted", RETRY, ["sleep"]);
	assert.equal(idsOf(failed, "sleep").includes(night), false);
	// Incomplete and resumable: neither floor nor the walk's place moved.
	assert.deepEqual(dayStatesOf(failed), { sleep: walking });
	const fake = fakeGarmin(account());
	const resumed = await collect(fake, {
		state: statesOf(failed),
		streams: ["sleep"],
	});
	assert.deepEqual(messagesOf(resumed, "SKIP_RESULT"), []);
	assert.ok(idsOf(resumed, "sleep").includes(night));
	assert.ok(
		pathsOf(fake, "sleep").includes(`${SLEEP}2026-04-29/2026-05-26`),
		"the failed chunk is read again whole",
	);
	// The empty chunks below it follow, down to the 2008 floor, which exhausts the walk.
	assert.deepEqual(dayStatesOf(resumed), {
		sleep: {
			next_day: "2026-09-22",
			floor: "2008-01-01",
			history_exhausted: true,
		},
	});
});

test("collect: a run after history is exhausted reads only the overlap and new days", async () => {
	const fake = fakeGarmin();
	const h = await collect(fake, {
		state: { sleep: FIRST_RANGE },
		streams: ["sleep"],
		now: LATER,
	});
	assert.deepEqual(pathsOf(fake, "sleep"), [
		`${SLEEP}2026-08-24/2026-09-20`,
		`${SLEEP}2026-09-21/2026-09-23`,
	]);
	assert.deepEqual(messagesOf(h, "SKIP_RESULT"), []);
	assert.deepEqual(dayStatesOf(h), {
		sleep: { ...FIRST_RANGE, next_day: "2026-09-24" },
	});
});

// ── Messages ───────────────────────────────────────────────────────────────
test("collect: PROGRESS and SKIP messages carry counts and statuses, never an id, a date, a value or the handle", async () => {
	const drifted = site((data) => {
		(data.daily["2026-09-16"] as Record<string, unknown>).totalSteps = "8432";
		(data.activities[0] as Record<string, unknown>).distance = "25012.4";
		(
			(data.sleep[0] as Record<string, unknown>).values as Record<
				string,
				unknown
			>
		).sleepScore = "81";
	});
	const scenarios: Array<{ answer: Answer; pacing?: Partial<Pacing> }> = [
		{ answer: drifted },
		{ answer: () => response(401) },
		{ answer: () => response(403) },
		{ answer: () => ({ kind: "no_token" }) },
		{ answer: except(site(), isPath(`${DAILY}2026-09-18`), response(429)) },
		{
			answer: except(
				site(),
				isPath(`${DAILY}2026-09-18`),
				response(200, "<html>fixture-owner</html>", "text/html"),
			),
		},
		{
			answer: except(
				site(),
				isStream("sleep"),
				json({ individualStats: "fixture-owner" }),
			),
		},
		{
			answer: except(site(), isStream("hrv"), {
				kind: "network_error",
				message: "AbortError",
			}),
		},
		{
			answer: except(site(), isStream("activities"), {
				kind: "wrong_origin",
				origin: "https://sso.garmin.com",
			}),
		},
		{ answer: site(), pacing: { maxDaysPerRun: 3, maxWindowsPerRun: 1 } },
		{
			answer: site((data) => {
				data.activities = manyActivities(100);
			}),
		},
		{
			answer: site((data) => {
				data.activities = manyActivities(150);
			}),
			pacing: { maxRequestsPerWindow: 1 },
		},
	];
	const runs = await Promise.all(
		scenarios.map(({ answer, pacing }) =>
			collect(fakeGarmin(answer), pacing ? { pacing } : {}),
		),
	);
	assert.ok(
		runs.every(
			(h) =>
				messagesOf(h, "PROGRESS").length + messagesOf(h, "SKIP_RESULT").length >
				0,
		),
		"every scenario says something",
	);
	for (const h of runs) {
		for (const text of [
			...messagesOf(h, "PROGRESS").map((m) => m.message),
			...messagesOf(h, "SKIP_RESULT").map((m) => m.message),
		]) {
			assert.doesNotMatch(String(text), /\d{4}-\d{2}-\d{2}/, String(text));
			assert.doesNotMatch(String(text), /\d{5,}/, String(text));
			assert.doesNotMatch(
				String(text),
				/fixture|garmin\.com|8432|25012|csrf/i,
				String(text),
			);
		}
	}
});

// ── Daily summaries read over a range ───────────────────────────────────────
const RANGE = SUMMARY_RANGE;
const isRange = (path: string): boolean => path.startsWith(RANGE);
const rangePath = (from: string, to: string): string =>
	`${RANGE}startDate=${from}&endDate=${to}`;
const rangesOf = (fake: Fake): string[] => fake.paths.filter(isRange);
/** The account answers the range: Garmin's documented shape over the same days. */
const withRange = (data: SiteData): void => {
	data.summaryRange = true;
};
/** A daily-summaries-only run against `answer`: what it shipped, and what it read. */
async function summaries(
	answer: Answer,
	options: RunOptions = {},
): Promise<{ fake: Fake; h: RecordingEmit }> {
	const fake = fakeGarmin(answer);
	const h = await collect(fake, { streams: ["daily_summaries"], ...options });
	return { fake, h };
}
/** What a run shipped, for comparing two runs: records, PROGRESS, skips and STATE, in order. */
const shipped = (h: RecordingEmit) => ({
	records: h.emitted.map(({ stream, data }) => ({ stream, data })),
	progress: progressLines(h),
	skips: messagesOf(h, "SKIP_RESULT"),
	states: statesOf(h),
});
const SUMMARY = "2026-09-16";

test("collect: a first run of an owner who wears the watch every day reads daily summaries in four 28-day ranges, newest first, checks five days and reads today on its own, then ships what a day-by-day run ships", async () => {
	const dayByDay = await summaries(site(everyDay()));
	assert.equal(idsOf(dayByDay.h, "daily_summaries").length, 90);
	const ranged = await summaries(site(both(everyDay(), withRange)));
	assert.deepEqual(shipped(ranged.h), shipped(dayByDay.h));
	assert.deepEqual(dayStatesOf(ranged.h), { daily_summaries: FIRST_DAY });
	assert.deepEqual(
		rangesOf(ranged.fake),
		[
			["2026-09-16", "2026-09-20"],
			["2026-08-19", "2026-09-15"],
			["2026-07-22", "2026-08-18"],
			["2026-06-24", "2026-07-21"],
		].map(([from = "", to = ""]) => rangePath(from, to)),
	);
	// Each window's newest fullest day, then the oldest sparsest; then today, which no range stands in for.
	assert.deepEqual(pathsOf(ranged.fake, "daily_summaries").map(dayOf), [
		"2026-09-20",
		"2026-09-15",
		"2026-08-18",
		"2026-07-21",
		FLOOR,
		TODAY,
	]);
	assert.equal(ranged.fake.paths.length, 1 + 4 + 6);
	assert.equal(sleepsOf(ranged.fake).length, ranged.fake.paths.length - 1);
	assert.deepEqual(ranged.fake.visits, []);
});

test("collect: a web app that does not answer the range costs one read, then every day is read on its own as before", async () => {
	const dayByDay = await summaries(site(everyDay()));
	const { fake, h } = await summaries(site(everyDay()));
	assert.deepEqual(rangesOf(fake), [rangePath("2026-09-16", "2026-09-20")]);
	assert.deepEqual(
		pathsOf(fake, "daily_summaries"),
		daysFrom(FLOOR, TODAY).map((day) => `${DAILY}${day}`),
	);
	assert.deepEqual(shipped(h), shipped(dayByDay.h));
});

test("collect: a check day whose record differs from the day's own drops the range: every day is read on its own, and the day's own summary ships", async () => {
	const dayByDay = await summaries(site(everyDay()));
	const { fake, h } = await summaries(
		site((data) => {
			everyDay()(data);
			withRange(data);
			const own = data.daily["2026-09-20"] as Record<string, unknown>;
			data.rangeDaily = {
				"2026-09-20": {
					calendarDate: "2026-09-20",
					includesWellnessData: true,
					movement: { steps: { value: own.totalSteps } },
					heartRate: { minValue: 40, restingValue: own.restingHeartRate },
					stress: { avgLevel: own.averageStressLevel },
					bodyBattery: {
						minValue: own.bodyBatteryLowestValue,
						maxValue: own.bodyBatteryHighestValue,
					},
				},
			};
		}),
	);
	assert.deepEqual(shipped(h), shipped(dayByDay.h));
	assert.equal(rangesOf(fake).length, 4);
	const days = pathsOf(fake, "daily_summaries").map(dayOf);
	assert.deepEqual(days.toSorted(), daysFrom(FLOOR, TODAY));
	assert.equal(new Set(days).size, 90, "each day read once");
});

test("collect: a range answer refused or not in Garmin's shape drops the range, with no failure skip, no reload and no sign-in", async () => {
	const dayByDay = await summaries(site(everyDay()));
	for (const answer of [
		response(400, '{"message":"Invalid range"}', "application/json"),
		response(403),
		response(401),
		response(500),
		response(429, "", "text/plain", "1"),
		response(200, "<!doctype html>", "text/html"),
		json({ data: "none" }),
		json([{ calendarDate: SUMMARY }]),
		{ kind: "network_error", message: "TypeError" } as PageFetch,
	]) {
		const { fake, h } = await summaries(
			except(site(both(everyDay(), withRange)), isRange, answer),
		);
		const name = JSON.stringify(answer).slice(0, 60);
		assert.deepEqual(shipped(h), shipped(dayByDay.h), name);
		assert.deepEqual(fake.visits, [], `${name}: no reload`);
		assert.equal(rangesOf(fake).length, 1, `${name}: range reads`);
		assert.equal(new Set(pathsOf(fake, "daily_summaries")).size, 90, name);
	}
});

test("collect: a range dropped on a 403 leaves the run's one reload for the days that need it", async () => {
	const { fake, h } = await summaries(
		except(
			except(site(withRange), isRange, response(403)),
			isPath(`${DAILY}2026-07-01`),
			response(403),
			1,
		),
	);
	assert.deepEqual(fake.visits, [APP_URL]);
	assertSkips(h, "garmin_browser_history_deferred", RETRY, ["daily_summaries"]);
	assert.deepEqual(dayStatesOf(h), { daily_summaries: FIRST_DAY });
});

test("collect: a day the range leaves out, or holds in a shape that would not read, is read on its own; the rest come from the range", async () => {
	const dayByDay = await summaries(site(everyDay()));
	const { fake, h } = await summaries(
		site((data) => {
			everyDay()(data);
			withRange(data);
			data.rangeDaily = {
				"2026-08-01": undefined,
				[SUMMARY]: {
					calendarDate: SUMMARY,
					includesWellnessData: true,
					movement: { steps: { value: "8432" } },
				},
			};
		}),
	);
	assert.deepEqual(shipped(h), shipped(dayByDay.h));
	assert.equal(rangesOf(fake).length, 4);
	assert.deepEqual(pathsOf(fake, "daily_summaries").map(dayOf).toSorted(), [
		FLOOR,
		"2026-07-21",
		"2026-08-01",
		"2026-08-18",
		"2026-09-15",
		SUMMARY,
		"2026-09-20",
		TODAY,
	]);
});

test("collect: a check read that fails drops the range, and the days are read on their own as before", async () => {
	const dayByDay = await summaries(site(everyDay()));
	const { fake, h } = await summaries(
		except(
			site(both(everyDay(), withRange)),
			isPath(`${DAILY}2026-09-20`),
			response(500),
			1,
		),
	);
	assert.deepEqual(shipped(h), shipped(dayByDay.h));
	assert.equal(new Set(pathsOf(fake, "daily_summaries")).size, 90);
});

test("collect: a run from a history-exhausted STATE reads its overlap again in one range, today on its own", async () => {
	const account = both(everyDay(), withRange);
	const dayByDay = await summaries(site(everyDay()), {
		state: { daily_summaries: FULL },
	});
	const { fake, h } = await summaries(site(account), {
		state: { daily_summaries: FULL },
	});
	assert.deepEqual(shipped(h), shipped(dayByDay.h));
	assert.deepEqual(rangesOf(fake), [rangePath("2026-09-07", "2026-09-20")]);
	assert.deepEqual(pathsOf(fake, "daily_summaries").map(dayOf), [
		"2026-09-20",
		"2026-09-07",
		TODAY,
	]);
});

test("collect: a run of three days or fewer reads each day on its own and never asks for a range", async () => {
	for (const until of ["2026-09-02", "2026-09-04"]) {
		const { fake } = await summaries(site(withRange), {
			ranges: { daily_summaries: { since: "2026-09-01", until } },
		});
		assert.deepEqual(rangesOf(fake), [], until);
		assert.deepEqual(
			pathsOf(fake, "daily_summaries").map(dayOf),
			daysFrom("2026-09-01", addDays(until, -1)),
			until,
		);
	}
});

test("collect: a range that holds nothing for an older window where the days' own reads hold summaries drops the range: an owner who stopped wearing the watch loses no history", async () => {
	const lapsed = (data: SiteData): void => {
		const own = data.daily[SUMMARY] as Record<string, unknown>;
		data.daily = {
			"2026-07-20": { ...own, calendarDate: "2026-07-20" },
			"2026-07-21": { ...own, calendarDate: "2026-07-21" },
		};
	};
	const dayByDay = await summaries(site(lapsed));
	assert.deepEqual(idsOf(dayByDay.h, "daily_summaries"), [
		"2026-07-20",
		"2026-07-21",
	]);
	const { h } = await summaries(
		site((data) => {
			lapsed(data);
			withRange(data);
			// A range that answers every day as empty.
			data.rangeDaily = Object.fromEntries(
				daysFrom(FLOOR, TODAY).map((day) => [day, { calendarDate: day }]),
			);
		}),
	);
	assert.deepEqual(shipped(h), shipped(dayByDay.h));
});

// ── Range reads: what a sampled check cannot vouch for is read on its own ──
/** An owner who wears the watch every day: a full summary for each day from FLOOR to TODAY. */
const everyDay =
	(days: readonly string[] = daysFrom(FLOOR, TODAY)) =>
	(data: SiteData): void => {
		const own = data.daily[SUMMARY] as Record<string, unknown>;
		data.daily = {};
		days.forEach((day, i) => {
			data.daily[day] = {
				...own,
				calendarDate: day,
				totalSteps: 4000 + i,
				restingHeartRate: 48 + (i % 9),
			};
		});
	};
const both =
	(...edits: Array<(data: SiteData) => void>) =>
	(data: SiteData): void => {
		for (const edit of edits) edit(data);
	};

test("collect: a range that answers a day as empty never stands in for that day's own read: the summary on an unchecked day still ships", async () => {
	const onlyJuly10 = (data: SiteData): void => {
		const own = data.daily[SUMMARY] as Record<string, unknown>;
		data.daily = { "2026-07-10": { ...own, calendarDate: "2026-07-10" } };
	};
	const dayByDay = await summaries(site(onlyJuly10));
	assert.deepEqual(idsOf(dayByDay.h, "daily_summaries"), ["2026-07-10"]);
	for (const wellness of [undefined, true]) {
		const { h } = await summaries(
			site((data) => {
				onlyJuly10(data);
				withRange(data);
				// Every day answered with nothing, even marked as carrying wellness data.
				data.rangeDaily = Object.fromEntries(
					daysFrom(FLOOR, TODAY).map((day) => [
						day,
						{ calendarDate: day, includesWellnessData: wellness },
					]),
				);
			}),
		);
		assert.deepEqual(shipped(h), shipped(dayByDay.h), `wellness ${wellness}`);
	}
});

test("collect: a range that never carries one metric is caught on a completed day, though today holds only steps", async () => {
	const partialToday = (data: SiteData): void => {
		data.daily[TODAY] = { calendarDate: TODAY, totalSteps: 120 };
	};
	const account = both(everyDay(), partialToday);
	const dayByDay = await summaries(site(account));
	const { h } = await summaries(
		site((data) => {
			account(data);
			withRange(data);
			// The range names resting heart rate otherwise: it reads as absent on every day.
			data.rangeDaily = Object.fromEntries(
				daysFrom(FLOOR, TODAY).map((day) => {
					const own = data.daily[day] as Record<string, unknown>;
					return [
						day,
						{
							calendarDate: day,
							includesWellnessData: true,
							movement: { steps: { value: own.totalSteps } },
							heartRate: { minValue: own.minHeartRate ?? null },
							stress: { avgLevel: own.averageStressLevel ?? null },
							bodyBattery: {
								minValue: own.bodyBatteryLowestValue ?? null,
								maxValue: own.bodyBatteryHighestValue ?? null,
							},
						},
					];
				}),
			);
		}),
	);
	assert.deepEqual(shipped(h), shipped(dayByDay.h));
});

test("collect: a range that answers 0 steps for days the watch was not worn ships no record for them", async () => {
	const worn = daysFrom(FLOOR, "2026-08-22");
	const account = everyDay(worn);
	const dayByDay = await summaries(site(account));
	assert.equal(idsOf(dayByDay.h, "daily_summaries").length, worn.length);
	for (const wellness of [true, false]) {
		const { h } = await summaries(
			site((data) => {
				account(data);
				withRange(data);
				data.rangeDaily = Object.fromEntries(
					daysFrom("2026-08-23", TODAY).map((day) => [
						day,
						{
							calendarDate: day,
							includesWellnessData: wellness,
							movement: { steps: { value: 0 } },
						},
					]),
				);
			}),
		);
		assert.deepEqual(shipped(h), shipped(dayByDay.h), `wellness ${wellness}`);
	}
});

test("collect: a kept day is read on its own, never from the range: one still unreadable stays kept and counted", async () => {
	const kept = { ...FULL, retry: [span("2026-05-01", "2026-05-20")] };
	// Ten kept days still do not read on their own; the ten after them now do.
	const unreadable = (data: SiteData): void => {
		const own = data.daily[SUMMARY] as Record<string, unknown>;
		for (const day of daysFrom("2026-05-01", "2026-05-20")) {
			data.daily[day] = {
				...own,
				calendarDate: day,
				totalSteps: day <= "2026-05-10" ? "8432" : 8432,
			};
		}
	};
	// A day with steps alone, the sparsest the range holds, so the sparsest check reads it, not a kept day.
	const stepsOnly = (data: SiteData): void => {
		data.daily["2026-09-17"] = { calendarDate: "2026-09-17", totalSteps: 100 };
	};
	const account = both(everyDay(), unreadable, stepsOnly);
	const dayByDay = await summaries(site(account), {
		state: { daily_summaries: kept },
	});
	assert.ok(progressOf(dayByDay.h).length > 0, "the old read counts them");
	const { h } = await summaries(
		site((data) => {
			account(data);
			withRange(data);
			// Clean and full in the range, each day as its own summary would read once readable.
			data.rangeDaily = Object.fromEntries(
				daysFrom("2026-05-01", "2026-05-20").map((day) => {
					const own = data.daily[day] as Record<string, unknown>;
					return [
						day,
						{
							calendarDate: day,
							includesWellnessData: true,
							movement: { steps: { value: 8432 } },
							heartRate: {
								minValue: own.minHeartRate,
								restingValue: own.restingHeartRate,
							},
							stress: { avgLevel: own.averageStressLevel },
							bodyBattery: {
								minValue: own.bodyBatteryLowestValue,
								maxValue: own.bodyBatteryHighestValue,
							},
						},
					];
				}),
			);
		}),
		{ state: { daily_summaries: kept } },
	);
	assert.deepEqual(shipped(h), shipped(dayByDay.h));
});

test("collect: a rate-limited range is dropped at once, without waiting its Retry-After", async () => {
	const { fake, h } = await summaries(
		except(
			site(both(everyDay(), withRange)),
			isRange,
			response(429, "", "text/plain", "30"),
		),
	);
	assert.equal(rangesOf(fake).length, 1);
	assert.ok(!sleepsOf(fake).includes("sleep 30000"), "no Retry-After wait");
	assertSkips(h, "garmin_browser_history_deferred", RETRY, ["daily_summaries"]);
	assert.equal(new Set(pathsOf(fake, "daily_summaries")).size, 90);
});

test("collect: an account with too few summaries for the range to pay costs at most one range read more than day by day", async () => {
	const { fake, h } = await summaries(site(withRange));
	assert.equal(rangesOf(fake).length, 1);
	assert.equal(pathsOf(fake, "daily_summaries").length, 90);
	assert.deepEqual(idsOf(h, "daily_summaries"), [SUMMARY]);
});

test("collect: a metric only some days hold, which the range names otherwise, is caught on a day that holds it, not only on each window's newest day", async () => {
	// Body Battery on every seventh day only, never on a window's last day.
	const account = (data: SiteData): void => {
		everyDay()(data);
		daysFrom(FLOOR, TODAY).forEach((day, i) => {
			const own = data.daily[day] as Record<string, unknown>;
			if (i % 7 !== 3) {
				own.bodyBatteryHighestValue = null;
				own.bodyBatteryLowestValue = null;
			}
		});
	};
	const dayByDay = await summaries(site(account));
	const { h } = await summaries(
		site((data) => {
			account(data);
			withRange(data);
			// The range names Body Battery otherwise: absent on every day.
			data.rangeDaily = Object.fromEntries(
				daysFrom(FLOOR, TODAY).map((day) => {
					const own = data.daily[day] as Record<string, unknown>;
					return [
						day,
						{
							calendarDate: day,
							includesWellnessData: true,
							movement: { steps: { value: own.totalSteps } },
							heartRate: {
								minValue: own.minHeartRate,
								restingValue: own.restingHeartRate,
							},
							stress: { avgLevel: own.averageStressLevel },
						},
					];
				}),
			);
		}),
	);
	assert.deepEqual(shipped(h), shipped(dayByDay.h));
});

test("collect: a watch that never measures Body Battery costs one range read, then every day is read on its own", async () => {
	const noBattery = (data: SiteData): void => {
		everyDay()(data);
		for (const own of Object.values(data.daily) as Array<
			Record<string, unknown>
		>) {
			own.bodyBatteryHighestValue = null;
			own.bodyBatteryLowestValue = null;
		}
	};
	const dayByDay = await summaries(site(noBattery));
	const { fake, h } = await summaries(site(both(noBattery, withRange)));
	assert.deepEqual(shipped(h), shipped(dayByDay.h));
	assert.deepEqual(rangesOf(fake), [rangePath("2026-09-16", "2026-09-20")]);
	assert.equal(pathsOf(fake, "daily_summaries").length, 90);
});

test("collect: a range day answered as empty never stands in, though an older empty day agrees with its own read", async () => {
	const account = (data: SiteData): void => {
		everyDay()(data);
		delete data.daily["2026-07-08"];
	};
	const dayByDay = await summaries(site(account));
	const { h } = await summaries(
		site((data) => {
			account(data);
			withRange(data);
			data.rangeDaily = {
				"2026-07-08": {
					calendarDate: "2026-07-08",
					includesWellnessData: true,
				},
				"2026-07-10": {
					calendarDate: "2026-07-10",
					includesWellnessData: true,
				},
			};
		}),
	);
	assert.deepEqual(shipped(h), shipped(dayByDay.h));
});

test("collect: a metric the range answers wrongly on the days it holds, none of them a window's last, is caught on the newest day that holds it", async () => {
	const battery = (data: SiteData): void => {
		everyDay()(data);
		daysFrom(FLOOR, TODAY).forEach((day, i) => {
			const own = data.daily[day] as Record<string, unknown>;
			if (i % 7 !== 3) {
				own.bodyBatteryHighestValue = null;
				own.bodyBatteryLowestValue = null;
			}
		});
	};
	const dayByDay = await summaries(site(battery));
	const { h } = await summaries(
		site((data) => {
			battery(data);
			withRange(data);
			data.rangeDaily = Object.fromEntries(
				daysFrom(FLOOR, TODAY).map((day) => {
					const own = data.daily[day] as Record<string, unknown>;
					const high = own.bodyBatteryHighestValue;
					return [
						day,
						{
							calendarDate: day,
							includesWellnessData: true,
							movement: { steps: { value: own.totalSteps } },
							heartRate: {
								minValue: own.minHeartRate,
								restingValue: own.restingHeartRate,
							},
							stress: { avgLevel: own.averageStressLevel },
							bodyBattery: {
								minValue: own.bodyBatteryLowestValue,
								maxValue: typeof high === "number" ? high - 1 : null,
							},
						},
					];
				}),
			);
		}),
	);
	assert.deepEqual(shipped(h), shipped(dayByDay.h));
});

test("collect: a metric the range stops carrying before some day, which no window's last day crosses, is caught on the oldest day without it", async () => {
	const stepsOnlyDay = (data: SiteData): void => {
		data.daily["2026-07-05"] = { calendarDate: "2026-07-05", totalSteps: 100 };
	};
	const account = both(everyDay(), stepsOnlyDay);
	const dayByDay = await summaries(site(account));
	const { h } = await summaries(
		site((data) => {
			account(data);
			withRange(data);
			// Body Battery missing from the range from the third day to the end of the first week.
			data.rangeDaily = Object.fromEntries(
				daysFrom("2026-06-26", "2026-06-30").map((day) => {
					const own = data.daily[day] as Record<string, unknown>;
					return [
						day,
						{
							calendarDate: day,
							includesWellnessData: true,
							movement: { steps: { value: own.totalSteps } },
							heartRate: {
								minValue: own.minHeartRate,
								restingValue: own.restingHeartRate,
							},
							stress: { avgLevel: own.averageStressLevel },
						},
					];
				}),
			);
		}),
	);
	assert.deepEqual(shipped(h), shipped(dayByDay.h));
});

test("collect: a check read that fails keeps the check reads already made", async () => {
	const { fake, h } = await summaries(
		except(
			site(both(everyDay(), withRange)),
			isPath(`${DAILY}${FLOOR}`),
			response(500),
			1,
		),
	);
	assertSkips(h, "garmin_browser_history_deferred", RETRY, ["daily_summaries"]);
	// Four ranges, then the walk: every day once, the failed check's day twice.
	assert.equal(rangesOf(fake).length, 4);
	assert.equal(pathsOf(fake, "daily_summaries").length, 91);
});

test("collect: a range whose values drift on its oldest days, every metric present, is caught on its oldest day", async () => {
	// A genuine steps-only day, the sparsest, so the sparsest check reads it, not the oldest day.
	const account = (data: SiteData): void => {
		everyDay()(data);
		data.daily["2026-07-05"] = { calendarDate: "2026-07-05", totalSteps: 100 };
	};
	const dayByDay = await summaries(site(account));
	const { h } = await summaries(
		site((data) => {
			account(data);
			withRange(data);
			data.rangeDaily = Object.fromEntries(
				daysFrom(FLOOR, "2026-06-30").map((day) => {
					const own = data.daily[day] as Record<string, unknown>;
					return [
						day,
						{
							calendarDate: day,
							includesWellnessData: true,
							movement: { steps: { value: (own.totalSteps as number) + 1 } },
							heartRate: {
								minValue: own.minHeartRate,
								restingValue: own.restingHeartRate,
							},
							stress: { avgLevel: own.averageStressLevel },
							bodyBattery: {
								minValue: own.bodyBatteryLowestValue,
								maxValue: own.bodyBatteryHighestValue,
							},
						},
					];
				}),
			);
		}),
	);
	assert.deepEqual(shipped(h), shipped(dayByDay.h));
});

// ── heart_rate coverage ────────────────────────────────────────────────────
const HR_STRATEGY = { coverage_strategy: "checkpoint_window" } as const;
const coverageOf = (h: RecordingEmit) =>
	messagesOf(h, "DETAIL_COVERAGE").map(
		({ stream, state_stream, considered, covered }) => ({
			stream,
			state_stream,
			considered,
			covered,
		}),
	);
/** The shared oracle's verdict on heart_rate, from this run's messages, as the conformance gate derives it. */
function heartRateVerdict(h: RecordingEmit) {
	const coverage = messagesOf(h, "DETAIL_COVERAGE").filter(
		(m) => m.stream === "heart_rate",
	);
	const skip = messagesOf(h, "SKIP_RESULT").find(
		(m) => m.stream === "heart_rate",
	);
	return evaluateStreamCoherence(
		{
			checkpoint: messagesOf(h, "STATE").some((m) => m.stream === "heart_rate")
				? "committed"
				: null,
			collected: idsOf(h, "heart_rate").length,
			considered: coverage[0]?.considered ?? null,
			covered: coverage[0]?.covered ?? null,
			pending_detail_gaps: 0,
			skipped: skip ? { reason: skip.reason } : null,
		},
		HR_STRATEGY,
	);
}
/** Garmin's answer for a day the account holds no heart rate for, as a watch-less account was seen to get it. */
const emptyHeartRateDay = (day: string) => ({
	userProfilePK: 41001,
	calendarDate: day,
	startTimestampGMT: null,
	endTimestampGMT: null,
	startTimestampLocal: null,
	endTimestampLocal: null,
	maxHeartRate: null,
	minHeartRate: null,
	restingHeartRate: null,
	lastSevenDaysAvgRestingHeartRate: null,
	heartRateValueDescriptors: null,
	heartRateValues: null,
});

test("heart_rate coverage: a history-exhausted run reports every day it read as considered and covered, after its records and before its STATE, and no other stream reports coverage", async () => {
	const h = await collect(fakeGarmin(), { state: everyStream(FULL) });
	assert.deepEqual(coverageOf(h), [
		{
			stream: "heart_rate",
			state_stream: "heart_rate",
			considered: 15,
			covered: 15,
		},
	]);
	const at = h.events.findIndex(
		(event) =>
			event.kind === "message" && event.message.type === "DETAIL_COVERAGE",
	);
	const lastRecord = h.events.findLastIndex(
		(event) => event.kind === "record" && event.stream === "heart_rate",
	);
	const state = h.events.findIndex(
		(event) =>
			event.kind === "message" &&
			event.message.type === "STATE" &&
			event.message.stream === "heart_rate",
	);
	assert.ok(lastRecord < at && at < state);
	assert.deepEqual(heartRateVerdict(h), {
		proven: true,
		reason: "enumeration_boundary",
	});
});

test("heart_rate coverage: a watch-less account, every day answered with all heart rate fields null, is verified empty: no record, every day read covered", async () => {
	const fake = fakeGarmin(
		except(site(), isStream("heart_rate"), (path) =>
			json(emptyHeartRateDay(dayOf(path))),
		),
	);
	const h = await collect(fake, {
		state: { heart_rate: FULL },
		streams: ["heart_rate"],
	});
	assert.equal(pathsOf(fake, "heart_rate").length, 15);
	assert.deepEqual(idsOf(h, "heart_rate"), []);
	assert.deepEqual(messagesOf(h, "PROGRESS"), []);
	assert.deepEqual(coverageOf(h), [
		{
			stream: "heart_rate",
			state_stream: "heart_rate",
			considered: 15,
			covered: 15,
		},
	]);
	assert.deepEqual(dayStatesOf(h), { heart_rate: FULL });
	assert.deepEqual(heartRateVerdict(h), {
		proven: true,
		reason: "enumeration_boundary",
	});
});

test("heart_rate coverage: an unreadable day is considered but not covered, so the oracle reads a shortfall, and the retry list keeps the day", async () => {
	const bad = "2026-09-02";
	const fake = fakeGarmin(
		except(site(), isPath(`${HEART_RATE}${bad}`), () =>
			json({ ...emptyHeartRateDay(bad), restingHeartRate: "52" }),
		),
	);
	const h = await collect(fake, {
		state: { heart_rate: { ...FULL, retry: [span(bad)] } },
		streams: ["heart_rate"],
	});
	assert.deepEqual(coverageOf(h), [
		{
			stream: "heart_rate",
			state_stream: "heart_rate",
			considered: 16,
			covered: 15,
		},
	]);
	assert.deepEqual(dayStatesOf(h), {
		heart_rate: { ...FULL, retry: [span(bad)] },
	});
	assert.deepEqual(heartRateVerdict(h), {
		proven: false,
		reason: "boundary_shortfall",
	});
});

test("heart_rate coverage: a later run reports the days it read again", async () => {
	const fake = fakeGarmin();
	const h = await collect(fake, {
		state: { heart_rate: FULL },
		streams: ["heart_rate"],
	});
	const read = pathsOf(fake, "heart_rate").length;
	assert.ok(read > 0 && read < 90);
	assert.deepEqual(coverageOf(h), [
		{
			stream: "heart_rate",
			state_stream: "heart_rate",
			considered: read,
			covered: read,
		},
	]);
});

test("heart_rate coverage: a read that fails, one cut short by the per-run day limit, or one stopped by the retry cap reports no coverage", async () => {
	const failed = await collect(
		fakeGarmin(
			except(site(), isPath(`${HEART_RATE}2026-09-01`), response(500)),
		),
		{ streams: ["heart_rate"] },
	);
	assert.deepEqual(coverageOf(failed), []);
	assert.equal(heartRateVerdict(failed).proven, false);

	const deferred = await collect(fakeGarmin(), {
		streams: ["heart_rate"],
		pacing: { maxDaysPerRun: 20 },
	});
	assert.deepEqual(coverageOf(deferred), []);
	assert.equal(heartRateVerdict(deferred).proven, false);

	const kept = daysFrom("2026-08-01", "2026-08-10");
	const capped = await collect(
		fakeGarmin(
			except(
				site(),
				(path) => isStream("heart_rate")(path) && kept.includes(dayOf(path)),
				(path) =>
					json({ ...emptyHeartRateDay(dayOf(path)), restingHeartRate: "52" }),
			),
		),
		{
			state: {
				heart_rate: { ...FULL, retry: [span("2026-08-01", "2026-08-10")] },
			},
			streams: ["heart_rate"],
		},
	);
	assert.ok(messagesOf(capped, "STATE").length === 1);
	assert.deepEqual(coverageOf(capped), []);
});

// ── An until-only grant older than the default floor; a history chunk cut part way ──────────────
/** A heart-rate day dated `day`, with the fixture's values. */
const heartRateOn = (day: string): unknown => ({
	...(fixtureData().heartRate["2026-09-16"] as Record<string, unknown>),
	calendarDate: day,
});

test("collect: an until-only grant that ends before the default start reads the granted days and does not claim empty coverage", async () => {
	const fake = fakeGarmin(
		site((data) => {
			data.heartRate["2020-12-20"] = heartRateOn("2020-12-20");
		}),
	);
	const h = await collect(fake, {
		streams: ["heart_rate"],
		ranges: { heart_rate: { until: "2021-01-01T00:00:00.000Z" } },
	});
	const read = pathsOf(fake, "heart_rate").map(dayOf);
	assert.ok(read.length > 0, "the granted days are asked for");
	assert.ok(
		read.every((day) => day <= "2020-12-31"),
		"nothing past the grant's last day is read",
	);
	assert.ok(read.includes("2020-12-20"));
	assert.deepEqual(idsOf(h, "heart_rate"), ["2020-12-20"]);
	const coverage = messagesOf(h, "DETAIL_COVERAGE").filter(
		(message) => message.stream === "heart_rate",
	);
	assert.equal(
		coverage.some((message) => message.considered === 0),
		false,
		"no complete-empty coverage for days that were not read",
	);
	const state = statesOf(h).heart_rate as {
		next_day: string;
		floor: string;
	};
	assert.ok(state.floor < "2021-01-01", "the floor follows the history read");
	assert.ok(
		state.next_day >= state.floor,
		"the days above the grant stay unread, for a wider grant",
	);
});

test("collect: a range stream's until-only grant that ends before the default start reads the granted window", async () => {
	const fake = fakeGarmin();
	const h = await collect(fake, {
		streams: ["sleep"],
		ranges: { sleep: { until: "2021-01-01T00:00:00.000Z" } },
	});
	const windows = pathsOf(fake, "sleep");
	assert.ok(windows.length > 0, "the granted days are asked for");
	assert.ok(
		// A night that starts before the until can be filed a day after it.
		windows.every((path) => (path.split("/").at(-1) ?? "") <= "2021-01-02"),
		"nothing past the last day the grant's records can be filed under is read",
	);
	assert.equal(
		messagesOf(h, "DETAIL_COVERAGE").some((m) => m.considered === 0),
		false,
	);
});

/** A heart-rate cursor mid-way through its history walk, with the whole chunk below its floor still to read. */
const WALKING = { next_day: "2026-09-22", floor: FLOOR };
const CHUNK = daysFrom("2026-05-27", "2026-06-23");
/** The forward overlap a run reads first, to TODAY. */
const OVERLAP = daysFrom("2026-09-07", TODAY);

test("collect: a daily history chunk cut by pacing resumes at its first unread day, and the floor moves only when the chunk is whole", async () => {
	const pacing = { maxDaysPerRun: OVERLAP.length + 10 };
	const first = await collect(fakeGarmin(), {
		state: { heart_rate: WALKING },
		streams: ["heart_rate"],
		pacing,
	});
	assert.deepEqual(dayStatesOf(first).heart_rate, {
		...WALKING,
		history: { to: "2026-06-23", next: "2026-06-06" },
	});
	const second = fakeGarmin();
	const secondRun = await collect(second, {
		state: { heart_rate: statesOf(first).heart_rate },
		streams: ["heart_rate"],
		pacing,
	});
	assert.deepEqual(pathsOf(second, "heart_rate").map(dayOf), [
		...OVERLAP,
		...CHUNK.slice(10, 20),
	]);
	// A cut chunk never loops: a few runs reach its end, and only then does the floor move.
	let state = statesOf(secondRun).heart_rate;
	const seen = new Set(CHUNK.slice(0, 20));
	for (let run = 0; run < 3 && (state as { floor: string }).floor === FLOOR; ) {
		const fake = fakeGarmin();
		const h = await collect(fake, {
			state: { heart_rate: state },
			streams: ["heart_rate"],
			pacing,
		});
		for (const day of pathsOf(fake, "heart_rate").map(dayOf)) {
			if (day < FLOOR) {
				assert.equal(seen.has(day), false, `${day} is not read twice`);
				seen.add(day);
			}
		}
		state = statesOf(h).heart_rate;
		run += 1;
	}
	assert.equal((state as { floor: string }).floor, "2026-05-27");
	assert.equal(
		(state as { history?: { to: string } }).history?.to,
		"2026-05-26",
		"the walk goes on below the chunk",
	);
});

test("collect: a daily history chunk that fails on day N resumes at day N, not at the chunk's start", async () => {
	const failing = except(
		site(),
		(path) => path === `${HEART_RATE}2026-06-01`,
		response(500, "boom"),
	);
	const first = await collect(fakeGarmin(failing), {
		state: { heart_rate: WALKING },
		streams: ["heart_rate"],
	});
	assert.deepEqual(
		(statesOf(first).heart_rate as { history?: unknown }).history,
		{ to: "2026-06-23", next: "2026-06-01" },
	);
	const fake = fakeGarmin();
	await collect(fake, {
		state: { heart_rate: statesOf(first).heart_rate },
		streams: ["heart_rate"],
	});
	const history = pathsOf(fake, "heart_rate")
		.map(dayOf)
		.filter((day) => day < FLOOR);
	assert.equal(history[0], "2026-06-01");
	assert.equal(history.includes("2026-05-27"), false);
});
