// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Layer 2: collectWhoopBrowser through its seams. A fake page answers each in-page read with a
 * scripted PageFetch chosen by its path; pacing is zero and the clock fixed. Records go through
 * makeRecordingEmit(validateRecord), as the runtime's would.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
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
	API_BASE,
	beganBy,
	collectWhoopBrowser,
	HISTORY_FALLBACK,
	ORIGIN,
	OVERLAP_DAYS,
	type Pacing,
	type PageFetch,
	PROBE_PATH,
	STREAMS,
	type WhoopCollectContext,
	WINDOW_DAYS,
} from "./index.ts";
import { parseRange, toInstant } from "./parsers.ts";
import { type Stream, validateRecord } from "./schemas.ts";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const NOW = new Date("2026-09-20T12:00:00.000Z");
const fixture = (name: string): string =>
	readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const BOOTSTRAP = fixture("bootstrap.json");
const CYCLES = fixture("cycles-details.json");
/** The fixture account's created_at less a day for its time zone: where a first walk starts. */
const FLOOR = Date.parse("2026-08-01T09:30:00.000Z") - DAY;
/** Where a first walk's first window ends. */
const W1_END = FLOOR + WINDOW_DAYS * DAY;
const FIXTURE_CYCLE_IDS = ["1000000101", "1000000102", "1000000103"];
const uuid = (n: number): string =>
	`00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const iso = (ms: number): string => new Date(ms).toISOString();
const cursorAt = (floor: number, through: number | Date) => ({
	v: 2,
	floor: iso(floor),
	through: iso(typeof through === "number" ? through : through.getTime()),
});

const SIGN_IN = { action: "refresh_credentials", retryable: false };
const RETRY = { action: "retry_by_runtime", retryable: true };
const UPGRADE = { action: "retry_on_connector_upgrade", retryable: false };

// ── WHOOP's answers ────────────────────────────────────────────────────────
const response = (
	status: number,
	body = "",
	contentType = "application/json; charset=utf-8",
	retryAfter: string | null = null,
): PageFetch => ({
	kind: "response",
	status,
	url: `${API_BASE}/`,
	contentType,
	retryAfter,
	body,
});
const ok = (body: string): PageFetch => response(200, body);
const json = (value: unknown): PageFetch => ok(JSON.stringify(value));

const CYCLES_PATH = "/core-details-bff/v0/cycles/details";
const isCycles = (path: string): boolean => path.startsWith(`${CYCLES_PATH}?`);

interface CyclesRequest {
	end: number;
	limit: number;
	params: URLSearchParams;
	start: number;
}
function requestOf(path: string): CyclesRequest {
	const url = new URL(path, API_BASE);
	assert.equal(url.pathname, CYCLES_PATH);
	return {
		start: Date.parse(url.searchParams.get("startTime") ?? ""),
		end: Date.parse(url.searchParams.get("endTime") ?? ""),
		limit: Number(url.searchParams.get("limit")),
		params: url.searchParams,
	};
}

/** Answers one read; `cyclesBefore` counts the cycles reads already made. */
type Answer = (path: string, cyclesBefore: number) => PageFetch;

/** Every read answers its fixture, whatever the window, as WHOOP does for a window it holds nothing for. */
const fixtures =
	(cycles = CYCLES, bootstrap = BOOTSTRAP): Answer =>
	(path) =>
		ok(path === PROBE_PATH ? bootstrap : cycles);

interface Held {
	element: unknown;
	start: number;
}
/**
 * WHOOP answering by a cycle's start: the cycles that start in the requested range, oldest first,
 * cut at the limit. Which rule this endpoint follows is unverified; serveOverlap answers by overlap.
 */
const serve =
	(held: Held[], bootstrap = BOOTSTRAP): Answer =>
	(path) => {
		if (path === PROBE_PATH) {
			return ok(bootstrap);
		}
		const { start, end, limit } = requestOf(path);
		const records = held
			.filter((h) => h.start >= start && h.start < end)
			.sort((a, b) => a.start - b.start)
			.slice(0, limit)
			.map((h) => h.element);
		return json({ records });
	};

/** A held cycle's end, or null while it is under way. */
const endOf = (h: Held): number | null => {
	const during = String((h.element as { cycle: Obj }).cycle.during);
	const upper = /,\s*'([^']+)'/.exec(during)?.[1];
	return upper ? Date.parse(upper) : null;
};
/**
 * WHOOP answering by overlap, as its public API documents /v2/cycle: the cycles that start before
 * the requested range ends and end after it begins, one under way ending at `now`.
 */
const serveOverlap =
	(held: Held[], now = NOW): Answer =>
	(path) => {
		if (path === PROBE_PATH) {
			return ok(BOOTSTRAP);
		}
		const { start, end, limit } = requestOf(path);
		const records = held
			.filter((h) => h.start < end && (endOf(h) ?? now.getTime()) > start)
			.sort((a, b) => a.start - b.start)
			.slice(0, limit)
			.map((h) => h.element);
		return json({ records });
	};

/** A scored cycle with no recovery, sleep or workout. */
function cycleAt(
	id: number,
	start: number,
	cycle: Record<string, unknown> = {},
): Held {
	return {
		start,
		element: {
			cycle: {
				id,
				user_id: 41001,
				during: `['${iso(start)}','${iso(start + 20 * HOUR)}')`,
				days: `['${iso(start).slice(0, 10)}','${iso(start + DAY).slice(0, 10)}')`,
				timezone_offset: "+1000",
				scaled_strain: 8.5,
				day_kilojoules: 8000,
				day_avg_heart_rate: 60,
				day_max_heart_rate: 140,
				updated_at: "2026-09-19T00:00:00.000+0000",
				...cycle,
			},
			recovery: null,
			sleeps: [],
		},
	};
}

type Obj = Record<string, unknown>;
interface Element {
	cycle: Obj;
	recovery: Obj | null;
	sleeps: Obj[];
	workouts?: Obj[];
}
/** A fresh, editable copy of the fixture's elements. */
const elements = (): Element[] =>
	(JSON.parse(CYCLES) as { records: Element[] }).records;
const startOf = (element: Element): number =>
	Date.parse(/^\['([^']+)'/.exec(String(element.cycle.during))?.[1] ?? "");
const nth = <T>(items: readonly T[], index: number): T => {
	const item = items[index];
	assert.ok(item !== undefined, `item ${index}`);
	return item;
};

const MINUTE = 60_000;
const span = (start: number, minutes: number): string =>
	`['${iso(start)}','${iso(start + minutes * MINUTE)}')`;
/** The fixture's first sleep (or its nap), as activity `n`, half an hour from `start`. */
const sleepAt = (n: number, start: number, nap = false): Obj => ({
	...nth(nth(elements(), 0).sleeps, nap ? 1 : 0),
	activity_id: uuid(n),
	during: span(start, 30),
});
/** The fixture's workout, as activity `n`, three quarters of an hour from `start`. */
const workoutAt = (n: number, start: number): Obj => ({
	...nth(nth(elements(), 0).workouts ?? [], 0),
	activity_id: uuid(n),
	during: span(start, 45),
});
/** A held cycle with these parts (sleeps, workouts, recovery) in place of its own. */
const holding = (held: Held, parts: Partial<Element>): Held => ({
	...held,
	element: { ...(held.element as Element), ...parts },
});

interface Bootstrap {
	account: Obj;
	profile: Obj;
	user: Obj;
}
function bootstrapWith(edit: (bootstrap: Bootstrap) => void): string {
	const bootstrap = JSON.parse(BOOTSTRAP) as Bootstrap;
	edit(bootstrap);
	return JSON.stringify(bootstrap);
}

// ── The fake page ──────────────────────────────────────────────────────────
interface Fake {
	/** Reads and pauses, interleaved. */
	log: string[];
	page: WhoopCollectContext["page"];
	/** Every in-page read's path, in order. */
	paths: string[];
	sleep: (ms: number) => Promise<void>;
	/** Every navigation. */
	visits: string[];
	/** Every evaluate argument, to check what crosses into the page. */
	args: Array<Record<string, unknown>>;
}

/**
 * app.whoop.com, signed in. With `landsOn`, the page starts on about:blank and `goto` takes it to
 * that origin; off the app's origin, every read answers wrong_origin, as the in-page check does.
 */
function fakeWhoop(answer: Answer, landsOn?: string): Fake {
	const paths: string[] = [];
	const visits: string[] = [];
	const log: string[] = [];
	const args: Array<Record<string, unknown>> = [];
	let origin = landsOn === undefined ? ORIGIN : "null";
	const page = {
		goto: (url: string) => {
			visits.push(url);
			if (landsOn !== undefined) {
				origin = landsOn;
			}
			return Promise.resolve(null);
		},
		evaluate: (
			_fn: unknown,
			arg: { path: string } & Record<string, unknown>,
		) => {
			const before = paths.filter(isCycles).length;
			args.push(arg);
			paths.push(arg.path);
			log.push(arg.path === PROBE_PATH ? "read bootstrap" : "read cycles");
			if (origin !== ORIGIN) {
				return Promise.resolve({ kind: "wrong_origin", origin });
			}
			return Promise.resolve(answer(arg.path, before));
		},
	} as unknown as WhoopCollectContext["page"];
	const sleep = (ms: number): Promise<void> => {
		log.push(`sleep ${ms}`);
		return Promise.resolve();
	};
	return { args, log, page, paths, sleep, visits };
}
const cyclesRequests = (fake: Fake): CyclesRequest[] =>
	fake.paths.filter(isCycles).map(requestOf);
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
	await collectWhoopBrowser(
		{
			collectionMode: options.mode ?? "incremental",
			emit: h.emit,
			emitRecord: h.emitRecord,
			page: fake.page,
			requested,
			state: options.state ?? {},
		},
		{ requestDelayMs: 0, sleep: fake.sleep, ...options.pacing },
		options.now ?? NOW,
	);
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
const recordsOf = (h: RecordingEmit, stream: Stream) =>
	h.emitted
		.filter((record) => record.stream === stream)
		.map((record) => record.data);
const idsOf = (h: RecordingEmit, stream: Stream): unknown[] =>
	recordsOf(h, stream).map((record) => record.id);
const countsOf = (h: RecordingEmit): Record<string, number> =>
	Object.fromEntries(
		STREAMS.map((stream) => [stream, recordsOf(h, stream).length]),
	);
const progressOf = (h: RecordingEmit) =>
	messagesOf(h, "PROGRESS").map(({ stream, count }) => ({ stream, count }));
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

/** Each stream's STATE cursor without its hint for the next run's walk and the activities it watches, which have their own tests. */
function cursorsOf(h: RecordingEmit): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(statesOf(h)).map(([stream, cursor]) => {
			const { under_way: _, watched: __, ...rest } = cursor as Record<string, unknown>;
			return [stream, rest];
		}),
	);
}

/** One SKIP_RESULT per stream, in stream order, each with this reason and hint. */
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

/** No stream emits a record, a PROGRESS or a SKIP after its STATE. */
function assertStateLast(h: RecordingEmit): void {
	for (const stream of STREAMS) {
		const state = h.events.findIndex(
			(event) =>
				event.kind === "message" &&
				event.message.type === "STATE" &&
				event.message.stream === stream,
		);
		if (state < 0) {
			continue;
		}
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
test("collect: a first run emits each fixture record once, though every window answers the whole fixture", async () => {
	const fake = fakeWhoop(fixtures());
	const h = await collect(fake);

	assert.deepEqual(h.skipped, []);
	assert.equal(
		cyclesRequests(fake).length,
		2,
		"two windows, each answered with all three cycles",
	);
	assert.deepEqual(countsOf(h), {
		cycles: 3,
		recoveries: 1,
		sleeps: 3,
		workouts: 1,
	});
	assert.deepEqual(idsOf(h, "cycles"), FIXTURE_CYCLE_IDS);
	assert.deepEqual(idsOf(h, "recoveries"), ["1000000101"]);
	assert.deepEqual(idsOf(h, "sleeps"), [uuid(101), uuid(102), uuid(103)]);
	assert.deepEqual(idsOf(h, "workouts"), [uuid(201)]);
	assert.deepEqual(messagesOf(h, "SKIP_RESULT"), []);
	assert.deepEqual(messagesOf(h, "PROGRESS"), []);
	assert.deepEqual(cursorsOf(h), everyStream(cursorAt(FLOOR, NOW)));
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

test("collect: reads the app's bootstrap once, then cycles windows that tile the walk with a day's padding", async () => {
	const fake = fakeWhoop(fixtures());
	await collect(fake);

	assert.equal(fake.paths[0], PROBE_PATH);
	assert.equal(fake.paths.filter((path) => path === PROBE_PATH).length, 1);
	assert.ok(
		fake.paths.slice(1).every(isCycles),
		"every later read is a cycles window",
	);
	assert.deepEqual(fake.visits, [], "on the app already: no navigation");
	for (const arg of fake.args) {
		assert.deepEqual(Object.keys(arg).sort(), ["apiBase", "origin", "path"]);
		assert.equal(arg.origin, ORIGIN);
		assert.equal(arg.apiBase, API_BASE);
	}

	const requests = cyclesRequests(fake);
	const instant = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
	for (const { params, start, end, limit } of requests) {
		assert.deepEqual(
			[...params.keys()],
			["apiVersion", "id", "startTime", "endTime", "limit"],
		);
		assert.equal(params.get("apiVersion"), "7");
		assert.equal(params.get("id"), "41001");
		assert.match(params.get("startTime") ?? "", instant);
		assert.match(params.get("endTime") ?? "", instant);
		assert.ok(
			Number.isInteger(limit) && limit > 0 && limit <= 200,
			`limit ${limit}`,
		);
		// Twice the days requested, padding included (spec §4, step 3).
		assert.equal(limit, Math.min(200, 2 * Math.ceil((end - start) / DAY)));
		assert.ok(
			end - start <= (WINDOW_DAYS + 2) * DAY,
			"at most thirty days plus a day each side",
		);
	}
	assert.equal(
		nth(requests, 0).start,
		FLOOR - DAY,
		"the account's start, less the day's pad",
	);
	for (let i = 1; i < requests.length; i += 1) {
		assert.equal(
			nth(requests, i).start + DAY,
			nth(requests, i - 1).end - DAY,
			`window ${i} starts where ${i - 1} ended`,
		);
	}
	assert.equal(
		nth(requests, requests.length - 1).end,
		NOW.getTime() + DAY,
		"the last window ends at now",
	);
	for (const path of fake.paths) {
		assert.doesNotMatch(path, /token|bearer|authori[sz]ation/i);
	}
});

test("collect: pauses before each window read, never before the bootstrap or after the last read", async () => {
	const fake = fakeWhoop(fixtures());
	await collect(fake, { pacing: { requestDelayMs: 5 } });
	assert.deepEqual(fake.log, [
		"read bootstrap",
		"sleep 5",
		"read cycles",
		"sleep 5",
		"read cycles",
	]);
});

test("collect: an account summary without created_at walks from WHOOP's earliest history", async () => {
	const bootstrap = bootstrapWith((b) => {
		b.account.created_at = undefined;
		b.user.created_at = undefined;
	});
	const fake = fakeWhoop(fixtures(CYCLES, bootstrap));
	const h = await collect(fake);
	const requests = cyclesRequests(fake);
	const fallback = Date.parse(HISTORY_FALLBACK);
	assert.equal(nth(requests, 0).start, fallback - DAY);
	assert.equal(
		requests.length,
		Math.ceil((NOW.getTime() - fallback) / (WINDOW_DAYS * DAY)),
	);
	assert.deepEqual(messagesOf(h, "SKIP_RESULT"), [], "fits one run");
	assert.deepEqual(cursorsOf(h), everyStream(cursorAt(fallback, NOW)));
	assert.deepEqual(idsOf(h, "cycles"), FIXTURE_CYCLE_IDS);
});

test("collect: takes the account's start from user.created_at and the user id from account.user_id when the first choices are absent", async () => {
	const bootstrap = bootstrapWith((b) => {
		b.account.created_at = undefined;
		b.user.created_at = "2026-08-11T00:00:00.000Z";
		b.user.id = undefined;
	});
	const fake = fakeWhoop(fixtures(CYCLES, bootstrap));
	const h = await collect(fake);
	const first = nth(cyclesRequests(fake), 0);
	assert.equal(first.start, Date.parse("2026-08-11T00:00:00.000Z") - 2 * DAY);
	assert.equal(first.params.get("id"), "41001");
	assert.deepEqual(countsOf(h), {
		cycles: 3,
		recoveries: 1,
		sleeps: 3,
		workouts: 1,
	});
});

// ── Scope ──────────────────────────────────────────────────────────────────
test("collect: only the requested stream is emitted and checkpointed", async () => {
	const fake = fakeWhoop(fixtures());
	const h = await collect(fake, { streams: ["sleeps"] });
	assert.deepEqual(h.skipped, []);
	assert.deepEqual(
		new Set(h.emitted.map((record) => record.stream)),
		new Set(["sleeps"]),
	);
	assert.deepEqual(idsOf(h, "sleeps"), [uuid(101), uuid(102), uuid(103)]);
	assert.deepEqual(cursorsOf(h), { sleeps: cursorAt(FLOOR, NOW) });
	assert.deepEqual(messagesOf(h, "SKIP_RESULT"), []);
	assert.deepEqual(messagesOf(h, "PROGRESS"), []);
});

test("collect: with no stream requested, reads, pauses and emits nothing", async () => {
	const fake = fakeWhoop(fixtures());
	const h = await collect(fake, { streams: [] });
	assert.deepEqual(fake.log, []);
	assert.deepEqual(fake.visits, []);
	assert.deepEqual(h.events, []);
});

// ── Fail closed ────────────────────────────────────────────────────────────
interface Failure {
	answer: PageFetch;
	hint: object;
	label: string;
	reason: string;
}

const BOOTSTRAP_FAILURES: Failure[] = [
	{
		label: "401 with WHOOP's plain-text body under a JSON type",
		answer: response(401, "Authorization was not valid"),
		reason: "sign_in_required",
		hint: SIGN_IN,
	},
	{
		label: "403",
		answer: response(403, "<html></html>", "text/html"),
		reason: "sign_in_required",
		hint: SIGN_IN,
	},
	{
		label: "500",
		answer: response(500, "{}"),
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
		label: "404",
		answer: response(404, "{}"),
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
		answer: ok("{not json"),
		reason: "source_unreadable",
		hint: UPGRADE,
	},
	{
		label: "a 200 of the wrong shape",
		answer: json({ foo: 1 }),
		reason: "source_unreadable",
		hint: UPGRADE,
	},
	{
		label: "user ids that disagree",
		answer: ok(
			bootstrapWith((b) => {
				b.profile.user_id = 41_002;
			}),
		),
		reason: "source_unreadable",
		hint: UPGRADE,
	},
	{
		label: "a user id sent as a string",
		answer: ok(
			bootstrapWith((b) => {
				b.user.id = "41001";
			}),
		),
		reason: "source_unreadable",
		hint: UPGRADE,
	},
];

for (const failure of BOOTSTRAP_FAILURES) {
	test(`collect: a bootstrap answering ${failure.label} skips every stream (${failure.reason}) and saves no cursor`, async () => {
		const fake = fakeWhoop((path) =>
			path === PROBE_PATH ? failure.answer : assert.fail(`read ${path}`),
		);
		const h = await collect(fake);
		assert.deepEqual(fake.paths, [PROBE_PATH], "no cycles read");
		assert.deepEqual(fake.visits, []);
		assertSkips(h, failure.reason, failure.hint);
		assert.deepEqual(h.emitted, []);
		assert.deepEqual(messagesOf(h, "STATE"), []);
		assert.deepEqual(messagesOf(h, "PROGRESS"), []);
	});
}

test("collect: a bootstrap still rate limited after two 60 s waits skips every stream and saves no cursor", async () => {
	const fake = fakeWhoop(() => response(429));
	const h = await collect(fake);
	assert.deepEqual(fake.paths, [PROBE_PATH, PROBE_PATH, PROBE_PATH]);
	assert.deepEqual(sleepsOf(fake), ["sleep 60000", "sleep 60000"]);
	assertSkips(h, "collection_interrupted", RETRY);
	assert.deepEqual(messagesOf(h, "STATE"), []);
});

/** Two cycles in the first window and one in the second. */
const TWO_WINDOWS = [
	cycleAt(1_000_000_201, FLOOR + 2 * DAY),
	cycleAt(1_000_000_202, FLOOR + 10 * DAY),
	cycleAt(1_000_000_203, W1_END + 10 * DAY),
];
/** Serves TWO_WINDOWS, but answers every read of the second window with `answer`. */
const failingSecondWindow = (answer: PageFetch): Answer => {
	const good = serve(TWO_WINDOWS);
	return (path, before) =>
		isCycles(path) && requestOf(path).start >= W1_END - DAY
			? answer
			: good(path, before);
};

test("collect: a window still rate limited after two 60 s waits skips every stream, the cursor at the last whole window", async () => {
	const fake = fakeWhoop(failingSecondWindow(response(429)));
	const h = await collect(fake);
	assert.deepEqual(
		cyclesRequests(fake).map((request) => request.start),
		[FLOOR - DAY, W1_END - DAY, W1_END - DAY, W1_END - DAY],
		"one read and two retries of the second window",
	);
	assert.deepEqual(sleepsOf(fake), [
		"sleep 0",
		"sleep 0",
		"sleep 60000",
		"sleep 60000",
	]);
	assert.deepEqual(idsOf(h, "cycles"), ["1000000201", "1000000202"]);
	assertSkips(h, "collection_interrupted", RETRY);
	assert.deepEqual(
		cursorsOf(h),
		everyStream(cursorAt(FLOOR, W1_END)),
		"not now",
	);
	assertStateLast(h);
});

const WINDOW_FAILURES: Failure[] = [
	{
		label: "401",
		answer: response(401, "Authorization was not valid"),
		reason: "sign_in_required",
		hint: SIGN_IN,
	},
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
		label: "a page gone to WHOOP's sign-in host",
		answer: { kind: "wrong_origin", origin: "https://id.whoop.com" },
		reason: "sign_in_required",
		hint: SIGN_IN,
	},
	{
		label: "a page gone off the app elsewhere",
		answer: { kind: "wrong_origin", origin: "https://www.whoop.com" },
		reason: "collection_interrupted",
		hint: RETRY,
	},
	{
		label: "a 200 HTML page",
		answer: response(200, "<!doctype html>", "text/html; charset=utf-8"),
		reason: "source_unreadable",
		hint: UPGRADE,
	},
	{
		label: "a 200 JSON object with no records",
		answer: json({ foo: 1 }),
		reason: "source_unreadable",
		hint: UPGRADE,
	},
	{
		label: "records that are not a list",
		answer: json({ records: {} }),
		reason: "source_unreadable",
		hint: UPGRADE,
	},
];

for (const failure of WINDOW_FAILURES) {
	test(`collect: a later window answering ${failure.label} skips every stream (${failure.reason}), the cursor at the last whole window`, async () => {
		const fake = fakeWhoop(failingSecondWindow(failure.answer));
		const h = await collect(fake);
		assert.equal(cyclesRequests(fake).length, 2, "no retry");
		assert.deepEqual(fake.visits, [], "only the bootstrap may navigate");
		assert.deepEqual(idsOf(h, "cycles"), ["1000000201", "1000000202"]);
		assertSkips(h, failure.reason, failure.hint);
		assert.deepEqual(cursorsOf(h), everyStream(cursorAt(FLOOR, W1_END)));
		assertStateLast(h);
	});
}

test("collect: a first window that fails saves no cursor", async () => {
	const fake = fakeWhoop((path) =>
		path === PROBE_PATH ? ok(BOOTSTRAP) : response(503),
	);
	const h = await collect(fake);
	assert.equal(cyclesRequests(fake).length, 1);
	assertSkips(h, "collection_interrupted", RETRY);
	assert.deepEqual(h.emitted, []);
	assert.deepEqual(messagesOf(h, "STATE"), []);
});

test("collect: a read a navigation dropped is made again after a pause, with no skip", async () => {
	// A saved sign-in: WHOOP renews the session as the app loads, and the first reads land mid-navigation.
	let dropped = 0;
	const fake = fakeWhoop((path, before) => {
		if (isCycles(path) && dropped < 2) {
			dropped += 1;
			return {
				kind: "network_error",
				message: dropped === 1 ? "evaluate_failed" : "no_result",
			};
		}
		return fixtures()(path, before);
	});
	const h = await collect(fake);
	assert.equal(dropped, 2);
	assert.deepEqual(
		sleepsOf(fake).filter((entry) => entry !== "sleep 0"),
		["sleep 1500", "sleep 1500"],
	);
	assert.deepEqual(messagesOf(h, "SKIP_RESULT"), []);
	assert.deepEqual(countsOf(h), {
		cycles: 3,
		recoveries: 1,
		sleeps: 3,
		workouts: 1,
	});
});

test("collect: a read dropped by every retry is an interruption after three pauses", async () => {
	const fake = fakeWhoop((path, before) =>
		isCycles(path)
			? { kind: "network_error", message: "evaluate_failed" }
			: fixtures()(path, before),
	);
	const h = await collect(fake);
	assert.equal(cyclesRequests(fake).length, 4, "the first read and three more");
	assert.deepEqual(
		sleepsOf(fake).filter((entry) => entry !== "sleep 0"),
		["sleep 1500", "sleep 1500", "sleep 1500"],
	);
	assertSkips(h, "collection_interrupted", RETRY);
	assert.deepEqual(messagesOf(h, "STATE"), []);
});

test("collect: a fetch the page made and lost (a CORS or header failure) is not made again", async () => {
	const fake = fakeWhoop((path, before) =>
		isCycles(path)
			? { kind: "network_error", message: "TypeError" }
			: fixtures()(path, before),
	);
	const h = await collect(fake);
	assert.equal(cyclesRequests(fake).length, 1);
	assertSkips(h, "collection_interrupted", RETRY);
});

test("collect: a 429 that clears on retry costs one 60 s wait and no skip", async () => {
	const fake = fakeWhoop((path, before) =>
		isCycles(path) && before === 0 ? response(429) : fixtures()(path, before),
	);
	const h = await collect(fake);
	assert.deepEqual(
		sleepsOf(fake).filter((entry) => entry !== "sleep 0"),
		["sleep 60000"],
	);
	assert.deepEqual(messagesOf(h, "SKIP_RESULT"), []);
	assert.deepEqual(countsOf(h), {
		cycles: 3,
		recoveries: 1,
		sleeps: 3,
		workouts: 1,
	});
	assert.deepEqual(cursorsOf(h), everyStream(cursorAt(FLOOR, NOW)));
});

test("collect: a 429 waits the Retry-After seconds it carries", async () => {
	const fake = fakeWhoop((path, before) =>
		isCycles(path) && before === 0
			? response(429, "", "", "5")
			: fixtures()(path, before),
	);
	const h = await collect(fake);
	assert.deepEqual(
		sleepsOf(fake).filter((entry) => entry !== "sleep 0"),
		["sleep 5000"],
	);
	assert.deepEqual(messagesOf(h, "SKIP_RESULT"), []);
});

test("collect: a 429 whose Retry-After passes maxRetryAfterMs skips at once, without waiting", async () => {
	const fake = fakeWhoop((path, before) =>
		isCycles(path) ? response(429, "", "", "120") : fixtures()(path, before),
	);
	const h = await collect(fake);
	assert.equal(cyclesRequests(fake).length, 1);
	assert.deepEqual(
		sleepsOf(fake).filter((entry) => entry !== "sleep 0"),
		[],
	);
	assertSkips(h, "collection_interrupted", RETRY);
	assert.deepEqual(messagesOf(h, "STATE"), []);
});

test("collect: off the app, the bootstrap navigates to it once and reads again", async () => {
	const fake = fakeWhoop(fixtures(), ORIGIN);
	const h = await collect(fake);
	assert.deepEqual(fake.visits, [`${ORIGIN}/`]);
	assert.deepEqual(fake.paths.slice(0, 2), [PROBE_PATH, PROBE_PATH]);
	assert.deepEqual(countsOf(h), {
		cycles: 3,
		recoveries: 1,
		sleeps: 3,
		workouts: 1,
	});
	assert.deepEqual(cursorsOf(h), everyStream(cursorAt(FLOOR, NOW)));
});

test("collect: a bootstrap still off the app after one navigation skips every stream and saves no cursor", async () => {
	const fake = fakeWhoop(fixtures(), "https://www.whoop.com");
	const h = await collect(fake);
	assert.deepEqual(fake.visits, [`${ORIGIN}/`]);
	assert.deepEqual(fake.paths, [PROBE_PATH, PROBE_PATH]);
	assertSkips(h, "collection_interrupted", RETRY);
	assert.deepEqual(messagesOf(h, "STATE"), []);
});

test("collect: a bootstrap that lands on WHOOP's sign-in host asks the owner to sign in", async () => {
	const fake = fakeWhoop(fixtures(), "https://id.whoop.com");
	const h = await collect(fake);
	assert.deepEqual(fake.visits, [`${ORIGIN}/`]);
	assert.deepEqual(fake.paths, [PROBE_PATH, PROBE_PATH], "no cycles read");
	assertSkips(h, "sign_in_required", SIGN_IN);
	assert.deepEqual(h.emitted, []);
	assert.deepEqual(messagesOf(h, "STATE"), []);
});

// ── Drift ──────────────────────────────────────────────────────────────────
test("collect: a retyped strain or an unreadable sleep range costs that record alone, and its stream reads the window again", async () => {
	const records = elements();
	const first = nth(records, 0);
	first.cycle.scaled_strain = "12.4";
	nth(first.sleeps, 1).during = "2026-09-15 05:10 to 05:40";
	const fake = fakeWhoop(fixtures(JSON.stringify({ records })));
	const h = await collect(fake);

	assert.deepEqual(h.skipped, []);
	assert.deepEqual(idsOf(h, "cycles"), ["1000000102", "1000000103"]);
	assert.deepEqual(idsOf(h, "sleeps"), [uuid(101), uuid(103)]);
	assert.deepEqual(countsOf(h), {
		cycles: 2,
		recoveries: 1,
		sleeps: 2,
		workouts: 1,
	});
	assert.deepEqual(progressOf(h), [
		{ stream: "cycles", count: 1 },
		{ stream: "sleeps", count: 1 },
	]);
	assertSkips(h, "source_unreadable", UPGRADE, ["cycles", "sleeps"]);
	assert.deepEqual(
		cursorsOf(h),
		{
			...everyStream(cursorAt(FLOOR, NOW)),
			cycles: cursorAt(FLOOR, FLOOR + WINDOW_DAYS * DAY),
			sleeps: cursorAt(FLOOR, FLOOR + WINDOW_DAYS * DAY),
		},
		"only the streams that lost a record wait at its window",
	);
	assertStateLast(h);

	// WHOOP, or a later version of this connector, reads it: the next run delivers it, two months on.
	const later = new Date(NOW.getTime() + 60 * DAY);
	const h2 = await collect(fakeWhoop(fixtures()), {
		state: statesOf(h),
		now: later,
	});
	assert.deepEqual(messagesOf(h2, "SKIP_RESULT"), []);
	assert.deepEqual(idsOf(h2, "cycles"), FIXTURE_CYCLE_IDS);
	assert.deepEqual(idsOf(h2, "sleeps"), SLEEP_IDS);
	assert.deepEqual(cursorsOf(h2), everyStream(cursorAt(FLOOR, later)));
});

test("collect: a value outside its unit guard is counted unreadable and never reaches emitRecord", async () => {
	const records = elements();
	const first = nth(records, 0);
	first.cycle.scaled_strain = 25;
	const recovery = first.recovery;
	assert.ok(recovery);
	recovery.hrv_rmssd = 61.2; // milliseconds where WHOOP sends seconds
	const fake = fakeWhoop(fixtures(JSON.stringify({ records })));
	const h = await collect(fake);

	assert.deepEqual(
		h.skipped,
		[],
		"the runtime would skip the whole stream for one invalid record",
	);
	assert.deepEqual(countsOf(h), {
		cycles: 2,
		recoveries: 0,
		sleeps: 3,
		workouts: 1,
	});
	assert.deepEqual(progressOf(h), [
		{ stream: "cycles", count: 1 },
		{ stream: "recoveries", count: 1 },
	]);
	assertSkips(h, "source_unreadable", UPGRADE, ["cycles", "recoveries"]);
	for (const stream of ["cycles", "recoveries"]) {
		const { through } = statesOf(h)[stream] as { through: string };
		assert.ok(Date.parse(through) < NOW.getTime(), stream);
	}
	assert.equal(
		(statesOf(h).workouts as { through: string }).through,
		NOW.toISOString(),
	);
});

test("collect: an element whose cycle does not parse costs every record it holds", async () => {
	const records = elements();
	nth(records, 0).cycle.id = "1000000101"; // a string where WHOOP sends an integer
	const fake = fakeWhoop(
		serve(records.map((element) => ({ element, start: startOf(element) }))),
	);
	const h = await collect(fake);

	assert.deepEqual(idsOf(h, "cycles"), ["1000000102", "1000000103"]);
	assert.deepEqual(countsOf(h), {
		cycles: 2,
		recoveries: 0,
		sleeps: 1,
		workouts: 0,
	});
	assert.deepEqual(progressOf(h), [
		{ stream: "cycles", count: 1 },
		{ stream: "recoveries", count: 1 },
		{ stream: "sleeps", count: 2 },
		{ stream: "workouts", count: 1 },
	]);
	assertSkips(h, "source_unreadable", UPGRADE);
	assert.deepEqual(
		cursorsOf(h),
		everyStream(cursorAt(FLOOR, FLOOR + WINDOW_DAYS * DAY)),
	);
});

test("collect: an unreadable element that two padded windows both return is counted once", async () => {
	// Six hours before the first window's end: inside both windows' padded requests. Each window
	// also holds a readable cycle, so neither reads as a change of shape.
	const fake = fakeWhoop(
		serve([
			cycleAt(1_000_000_310, FLOOR + DAY),
			cycleAt(1_000_000_301, W1_END - 6 * HOUR, { during: "garbled" }),
			cycleAt(1_000_000_311, W1_END + 2 * DAY),
		]),
	);
	const h = await collect(fake);
	assert.equal(cyclesRequests(fake).length, 2, "both windows returned it");
	assert.deepEqual(progressOf(h), [{ stream: "cycles", count: 1 }]);
});

test("collect: two different unreadable elements are each counted, though one window returns both", async () => {
	const fake = fakeWhoop(
		serve([
			cycleAt(1_000_000_312, FLOOR + DAY),
			cycleAt(1_000_000_302, FLOOR + 2 * DAY, { during: "garbled" }),
			cycleAt(1_000_000_303, FLOOR + 3 * DAY, { during: "garbled" }),
		]),
	);
	const h = await collect(fake);
	assert.deepEqual(progressOf(h), [{ stream: "cycles", count: 2 }]);
});

test("collect: an element it cannot read is counted only for the records inside each stream's grant", async () => {
	const since = Date.parse("2026-09-14T00:00:00.000Z");
	const began = since - DAY;
	const fake = fakeWhoop(
		serve([
			holding(
				cycleAt(1_000_000_813, began, {
					id: "x",
					during: span(began, 30 * 60),
				}),
				{
					sleeps: [sleepAt(960, began)],
					workouts: [workoutAt(961, since + HOUR)],
				},
			),
			cycleAt(1_000_000_814, since + 6 * HOUR),
		]),
	);
	const h = await collect(fake, { ranges: everyStream({ since: iso(since) }) });
	// The cycle and its sleep start before the grant; the workout inside it.
	assert.deepEqual(progressOf(h), [{ stream: "workouts", count: 1 }]);
	assert.deepEqual(idsOf(h, "cycles"), ["1000000814"]);
});

/** Workouts granted from September 14, and a cycle under way from `began` whose id does not parse, holding these workouts. */
function unreadableUnderWay(began: number, workouts: number[]) {
	const since = Date.parse("2026-09-14T00:00:00.000Z");
	const held = [
		// Long before, and never read.
		cycleAt(1_000_000_811, Date.parse("2026-08-01T00:00:00.000Z")),
		holding(
			cycleAt(1_000_000_812, began, {
				id: "x",
				during: `['${iso(began)}',)`,
			}),
			{ workouts: workouts.map((at, i) => workoutAt(959 + i, at)) },
		),
	];
	return {
		held,
		since,
		ranges: { workouts: { since: iso(since) } },
		streams: ["workouts"] as const,
	};
}

test("collect: a step back that meets only cycles it cannot read, one holding a granted record, stops the run there", async () => {
	const { held, ranges, since, streams } = unreadableUnderWay(
		Date.parse("2026-09-10T00:00:00.000Z"),
		[Date.parse("2026-09-14T01:00:00.000Z")],
	);
	const fake = fakeWhoop(serve(held));
	const h = await collect(fake, { ranges, streams });
	assertSkips(h, "source_unreadable", UPGRADE, streams);
	assert.equal(cyclesRequests(fake).length, 2, "the walk's window, one back");
	assert.deepEqual(cursorsOf(h), { workouts: cursorAt(since, since) });
});

test("collect: a step back that meets only cycles it cannot read, holding nothing granted, ends there and the run goes on", async () => {
	const { held, ranges, since, streams } = unreadableUnderWay(
		Date.parse("2026-09-10T00:00:00.000Z"),
		[Date.parse("2026-09-11T01:00:00.000Z")],
	);
	const fake = fakeWhoop(serve(held));
	const h = await collect(fake, { ranges, streams });
	assert.deepEqual(messagesOf(h, "SKIP_RESULT"), []);
	assert.deepEqual(progressOf(h), [], "nothing inside the grant to count");
	assert.equal(cyclesRequests(fake).length, 2, "the walk's window, one back");
	assert.deepEqual(cursorsOf(h), { workouts: cursorAt(since, NOW) });
});

test("collect: a step back that meets an element it cannot place in time stops the run, whatever lies further back", async () => {
	const since = Date.parse("2026-09-14T00:00:00.000Z");
	const july = Date.parse("2026-07-01T00:00:00.000Z");
	const fake = fakeWhoop(
		serve([
			holding(cycleAt(1_000_000_821, july, { during: `['${iso(july)}',)` }), {
				workouts: [workoutAt(964, since + HOUR)],
			}),
			{
				start: Date.parse("2026-08-25T00:00:00.000Z"),
				element: { cycle: null, recovery: null, sleeps: [] },
			},
		]),
	);
	const streams = ["workouts"] as const;
	const h = await collect(fake, {
		ranges: { workouts: { since: iso(since) } },
		streams,
	});
	assertSkips(h, "source_unreadable", UPGRADE, streams);
	assert.deepEqual(idsOf(h, "workouts"), []);
});

/**
 * Sleeps unbounded and a day behind; workouts granted until August 25, delivered to it. Between
 * them, a cycle whose id does not parse runs August 17 to 30 alone, in the workouts' last days,
 * holding these parts; daily cycles with sleeps follow.
 */
function pastWeekUnreadable(parts: Partial<Element>) {
	const at = (day: string): number => Date.parse(`2026-08-${day}Z`);
	const daily = Array.from(
		{ length: 24 },
		(_, i) => at("30T00:00:00") + i * DAY,
	);
	const held = [
		cycleAt(1_000_000_830, at("05T00:00:00")),
		holding(
			cycleAt(1_000_000_831, at("17T00:00:00"), {
				id: "x",
				during: `['${iso(at("17T00:00:00"))}','${iso(at("30T00:00:00"))}')`,
			}),
			parts,
		),
		...daily.map((start, i) =>
			holding(cycleAt(1_000_002_000 + i, start), {
				sleeps: [sleepAt(600 + i, start + HOUR)],
			}),
		),
	];
	const until = at("25T00:00:00");
	return {
		held,
		newest: uuid(
			600 + daily.filter((start) => start + HOUR < NOW.getTime()).length - 1,
		),
		options: {
			streams: ["sleeps", "workouts"] as const,
			ranges: { workouts: { until: iso(until) } },
			state: {
				sleeps: cursorAt(FLOOR, NOW.getTime() - DAY),
				workouts: cursorAt(FLOOR, until),
			},
		},
	};
}

test("collect: an unreadable cycle alone in a past grant's last days passes when what it holds lies behind where each stream delivers", async () => {
	// The sleep is a month behind the sleeps cursor: delivered, if ever, by an earlier run.
	const { held, newest, options } = pastWeekUnreadable({
		sleeps: [sleepAt(970, Date.parse("2026-08-17T01:00:00.000Z"))],
	});
	const h = await collect(fakeWhoop(serve(held)), options);
	assert.deepEqual(messagesOf(h, "SKIP_RESULT"), []);
	assert.deepEqual(progressOf(h), [], "nothing this run delivers to count");
	assert.equal(idsOf(h, "sleeps").at(-1), newest);
});

test("collect: an unreadable cycle alone in a past grant's last days stops the run when it holds a record the second stream delivers", async () => {
	const { held, options } = pastWeekUnreadable({
		workouts: [workoutAt(971, Date.parse("2026-08-20T01:00:00.000Z"))],
	});
	const h = await collect(fakeWhoop(serve(held)), options);
	assertSkips(h, "source_unreadable", UPGRADE, options.streams);
	assert.deepEqual(idsOf(h, "sleeps"), []);
});

test("collect: an unreadable cycle under way stops the run when one of its records lies inside the grant, though another lies outside", async () => {
	const { held, ranges, streams } = unreadableUnderWay(
		Date.parse("2026-09-10T00:00:00.000Z"),
		[
			Date.parse("2026-09-11T01:00:00.000Z"),
			Date.parse("2026-09-14T01:00:00.000Z"),
		],
	);
	const h = await collect(fakeWhoop(serve(held)), { ranges, streams });
	assertSkips(h, "source_unreadable", UPGRADE, streams);
});

test("collect: a window of two unreadable cycles stops the run when one holds a granted record, though the other holds none", async () => {
	const since = Date.parse("2026-09-14T00:00:00.000Z");
	const sep = (day: string): number => Date.parse(`2026-09-${day}Z`);
	const fake = fakeWhoop(
		serve([
			cycleAt(1_000_000_811, Date.parse("2026-08-01T00:00:00.000Z")),
			holding(
				cycleAt(1_000_000_834, sep("09T00:00:00"), {
					id: "x",
					during: `['${iso(sep("09T00:00:00"))}','${iso(sep("10T00:00:00"))}')`,
				}),
				{ workouts: [workoutAt(973, sep("09T05:00:00"))] },
			),
			holding(
				cycleAt(1_000_000_835, sep("10T00:00:00"), {
					id: "x",
					during: `['${iso(sep("10T00:00:00"))}',)`,
				}),
				{ workouts: [workoutAt(974, since + HOUR)] },
			),
		]),
	);
	const streams = ["workouts"] as const;
	const h = await collect(fake, {
		ranges: { workouts: { since: iso(since) } },
		streams,
	});
	assertSkips(h, "source_unreadable", UPGRADE, streams);
});

test("collect: a walk window of only unreadable cycles, holding nothing granted, passes and the cursor moves on", async () => {
	const since = Date.parse("2026-09-14T00:00:00.000Z");
	const sep = (day: string): number => Date.parse(`2026-09-${day}Z`);
	const fake = fakeWhoop(
		serve([
			// In the walk's front pad, and found by its step back.
			cycleAt(1_000_000_836, sep("11T00:00:00")),
			cycleAt(1_000_000_837, sep("12T12:00:00"), {
				id: "x",
				during: `['${iso(sep("12T12:00:00"))}',)`,
			}),
		]),
	);
	const streams = ["workouts"] as const;
	const h = await collect(fake, {
		ranges: { workouts: { since: iso(since) } },
		streams,
	});
	assert.deepEqual(messagesOf(h, "SKIP_RESULT"), []);
	assert.deepEqual(cursorsOf(h), { workouts: cursorAt(since, NOW) });
});

test("a mixed granted window remains incomplete", async () => {
	const start = Date.parse("2026-09-14T00:00:00.000Z");
	const streams = ["cycles", "workouts"] as const;
	const ranges = {
		cycles: { since: iso(start) },
		workouts: { since: iso(start) },
	};
	const cycle = cycleAt(1_000_000_882, start + HOUR);
	const healthy = workoutAt(980, start + 2 * HOUR);
	const bad = { ...healthy, during: "malformed" };
	const run = (workout: typeof healthy) =>
		collect(fakeWhoop(serve([holding(cycle, { workouts: [workout] })])), {
			ranges,
			streams,
		});
	const partial = await run(bad);
	const partialState = statesOf(partial) as Record<string, { through: string }>;
	assert.ok(
		messagesOf(partial, "SKIP_RESULT").some(
			(entry) => entry.stream === "workouts",
		),
	);
	assert.ok(
		!messagesOf(partial, "SKIP_RESULT").some(
			(entry) => entry.stream === "cycles",
		),
	);
	assert.deepEqual(idsOf(partial, "cycles"), ["1000000882"]);
	assert.ok(partialState.workouts);
	assert.ok(partialState.cycles);
	assert.ok(Date.parse(partialState.workouts.through) <= start + 2 * HOUR);
	assert.equal(Date.parse(partialState.cycles.through), NOW.getTime());
	const control = await run(healthy);
	const controlState = statesOf(control) as Record<string, { through: string }>;
	assert.deepEqual(messagesOf(control, "SKIP_RESULT"), []);
	assert.ok(controlState.workouts);
	assert.equal(Date.parse(controlState.workouts.through), NOW.getTime());
});

test("collect: a granted record whose own start does not parse is counted, and an unreadable cycle holding one stops the run", async () => {
	const began = Date.parse("2026-09-10T00:00:00.000Z");
	const garbled = { ...workoutAt(975, began + HOUR), during: "garbled" };
	const streams = ["workouts"] as const;
	const ranges = { workouts: { since: "2026-09-14T00:00:00.000Z" } };
	const readable = await collect(
		fakeWhoop(
			serve([
				holding(
					cycleAt(1_000_000_838, began, { during: `['${iso(began)}',)` }),
					{
						workouts: [garbled],
					},
				),
			]),
		),
		{ ranges, streams },
	);
	assert.deepEqual(progressOf(readable), [{ stream: "workouts", count: 1 }]);
	const unreadable = await collect(
		fakeWhoop(
			serve([
				holding(
					cycleAt(1_000_000_838, began, {
						id: "x",
						during: `['${iso(began)}',)`,
					}),
					{ workouts: [garbled] },
				),
			]),
		),
		{ ranges, streams },
	);
	assertSkips(unreadable, "source_unreadable", UPGRADE, streams);
});

test("collect: an unreadable cycle alone in its window stops the run when it holds a record starting exactly where delivery starts", async () => {
	const since = Date.parse("2026-09-14T01:00:00.000Z");
	const began = Date.parse("2026-09-13T06:00:00.000Z");
	const fake = fakeWhoop(
		serve([
			cycleAt(1_000_000_844, Date.parse("2026-09-12T00:00:00.000Z")),
			holding(
				cycleAt(1_000_000_845, began, {
					id: "x",
					during: `['${iso(began)}',)`,
				}),
				{ workouts: [workoutAt(980, since)] },
			),
		]),
	);
	const streams = ["workouts"] as const;
	const h = await collect(fake, {
		ranges: { workouts: { since: iso(since) } },
		streams,
	});
	assertSkips(h, "source_unreadable", UPGRADE, streams);
});

test("collect: an unreadable cycle in a window's back pad is judged by the next window, whose readable cycle lets the run go on", async () => {
	// The first window runs from the account's start for thirty days; the unreadable cycle starts
	// six hours after it ends, and a readable one two days after.
	const edge = FLOOR + WINDOW_DAYS * DAY;
	const fake = fakeWhoop(
		serve([
			holding(
				cycleAt(1_000_000_846, edge + 6 * HOUR, {
					id: "x",
					during: `['${iso(edge + 6 * HOUR)}','${iso(edge + 2 * DAY)}')`,
				}),
				{ workouts: [workoutAt(981, edge + 12 * HOUR)] },
			),
			cycleAt(1_000_000_847, edge + 2 * DAY),
		]),
	);
	const streams = ["workouts"] as const;
	const h = await collect(fake, { streams });
	assertSkips(h, "source_unreadable", UPGRADE, streams);
	assert.deepEqual(progressOf(h), [{ stream: "workouts", count: 1 }]);
	assert.deepEqual(cursorsOf(h), { workouts: cursorAt(FLOOR, edge) });
});

// A readable neighbour in the walk's front pad or just before it: the run is judged on the
// unreadable cycle itself, under either answer rule.
for (const neighbour of [
	"2026-09-11T12:00:00.000Z",
	"2026-09-10T23:00:00.000Z",
]) {
	for (const [mode, answer] of [
		["by start", (held: Held[]) => serve(held)],
		["by overlap", (held: Held[]) => serveOverlap(held)],
	] as const) {
		test(`collect: an unreadable cycle holding a granted record stops the run with a readable neighbour starting ${neighbour}, answered ${mode}`, async () => {
			const began = Date.parse("2026-09-13T06:00:00.000Z");
			const held = [
				cycleAt(1_000_000_839, Date.parse(neighbour)),
				holding(
					cycleAt(1_000_000_840, began, {
						id: "x",
						during: `['${iso(began)}',)`,
					}),
					{
						workouts: [workoutAt(976, Date.parse("2026-09-14T01:00:00.000Z"))],
					},
				),
			];
			const streams = ["workouts"] as const;
			const h = await collect(fakeWhoop(answer(held)), {
				ranges: { workouts: { since: "2026-09-14T00:00:00.000Z" } },
				streams,
			});
			assertSkips(h, "source_unreadable", UPGRADE, streams);
		});
	}
}

// Where the walk starts (September 12) less its day's pad: a cycle starting at it is in the walk's
// first answer when WHOOP answers by start, one a millisecond earlier only in the step back's.
// Answered by overlap, the open cycle is in the walk's. Each is stopped the same way.
for (const [label, began] of [
	["at the walk's front pad", "2026-09-11T00:00:00.000Z"],
	["a millisecond before it", "2026-09-10T23:59:59.999Z"],
] as const) {
	for (const [mode, answer] of [
		["by start", (held: Held[]) => serve(held)],
		["by overlap", (held: Held[]) => serveOverlap(held)],
	] as const) {
		test(`collect: an unreadable cycle under way that holds a granted record stops the run, begun ${label}, answered ${mode}`, async () => {
			const { held, ranges, streams } = unreadableUnderWay(Date.parse(began), [
				Date.parse("2026-09-14T01:00:00.000Z"),
			]);
			const h = await collect(fakeWhoop(answer(held)), { ranges, streams });
			assertSkips(h, "source_unreadable", UPGRADE, streams);
			assert.deepEqual(idsOf(h, "workouts"), []);
		});
	}
}

test("collect: a window whose every cycle is unreadable stops the walk there, every stream skipped and no cursor moved", async () => {
	// WHOOP changing the shape of every cycle (here, ids sent as strings) must not move the cursor
	// past history the connector could not read.
	const fake = fakeWhoop(
		serve([
			cycleAt(1_000_000_320, FLOOR + DAY, { id: "1000000320" }),
			cycleAt(1_000_000_321, FLOOR + 2 * DAY, { id: "1000000321" }),
		]),
	);
	const h = await collect(fake);
	assert.equal(
		cyclesRequests(fake).length,
		1,
		"the walk stopped at the first window",
	);
	assert.deepEqual(h.emitted, []);
	assertSkips(h, "source_unreadable", UPGRADE);
	assert.deepEqual(
		cursorsOf(h),
		{},
		"a first window that fails saves no cursor",
	);
});

test("collect: a later window whose every cycle is unreadable keeps each cursor at the last whole window", async () => {
	const fake = fakeWhoop(
		serve([
			cycleAt(1_000_000_322, FLOOR + DAY),
			cycleAt(1_000_000_323, W1_END + DAY, { during: "garbled" }),
		]),
	);
	const h = await collect(fake);
	assert.deepEqual(idsOf(h, "cycles"), ["1000000322"]);
	assertSkips(h, "source_unreadable", UPGRADE);
	assert.deepEqual(cursorsOf(h), everyStream(cursorAt(FLOOR, W1_END)));
});

test("collect: a requested stream whose records were all readable gets no PROGRESS", async () => {
	const records = elements();
	nth(nth(records, 0).sleeps, 0).during = "garbled";
	const h = await collect(fakeWhoop(fixtures(JSON.stringify({ records }))), {
		streams: ["cycles", "sleeps"],
	});
	assert.deepEqual(progressOf(h), [{ stream: "sleeps", count: 1 }]);
});

// ── Messages ───────────────────────────────────────────────────────────────
test("collect: PROGRESS and SKIP messages carry counts and statuses, never an id, a value or a date", async () => {
	const drifted = elements();
	nth(drifted, 0).cycle.scaled_strain = "12.4";
	nth(nth(drifted, 0).sleeps, 1).during = "['2026-09-15T05:10:00.000Z'";
	const alwaysFull: Answer = (path) => {
		if (path === PROBE_PATH) {
			return ok(BOOTSTRAP);
		}
		const { start, limit } = requestOf(path);
		return json({
			records: Array.from(
				{ length: limit },
				(_, i) => cycleAt(1_000_000_600 + i, start + DAY + i * 60_000).element,
			),
		});
	};
	const scenarios: Array<{ answer: Answer; pacing?: Partial<Pacing> }> = [
		{ answer: fixtures(JSON.stringify({ records: drifted })) },
		{ answer: () => response(401, "Authorization was not valid") },
		{
			answer: () =>
				ok(bootstrapWith((b) => Object.assign(b.profile, { user_id: 41_002 }))),
		},
		{ answer: failingSecondWindow(response(429)) },
		{
			answer: failingSecondWindow(
				response(200, "<!doctype html>", "text/html; charset=utf-8"),
			),
		},
		{ answer: failingSecondWindow(json({ foo: 1 })) },
		{
			answer: failingSecondWindow({
				kind: "network_error",
				message: "AbortError",
			}),
		},
		{
			answer: failingSecondWindow({
				kind: "wrong_origin",
				origin: "https://id.whoop.com",
			}),
		},
		{ answer: alwaysFull },
		{ answer: fixtures(), pacing: { maxWindowsPerRun: 1 } },
	];
	const runs = await Promise.all(
		scenarios.map(({ answer, pacing }) =>
			collect(fakeWhoop(answer), pacing ? { pacing } : {}),
		),
	);
	const texts = runs.flatMap((h) => [
		...messagesOf(h, "PROGRESS").map((m) => m.message),
		...messagesOf(h, "SKIP_RESULT").map((m) => m.message),
	]);
	assert.ok(
		runs.every(
			(h) =>
				messagesOf(h, "PROGRESS").length + messagesOf(h, "SKIP_RESULT").length >
				0,
		),
		"every scenario says something",
	);
	for (const text of texts) {
		assert.doesNotMatch(text, /\d{4}-\d{2}-\d{2}/, text);
		assert.doesNotMatch(text, /\d{5,}/, text);
		assert.doesNotMatch(text, /[0-9a-f]{8}-[0-9a-f]{4}-/i, text);
		assert.doesNotMatch(text, /fixture|token|whoop\.com/i, text);
	}
});

// ── Cursors ────────────────────────────────────────────────────────────────
const LATER = new Date(NOW.getTime() + 2 * DAY);
const SINCE = "2026-09-01T00:00:00.000Z";
/** How far before where a run starts delivering its walk starts, for the cycle under way there. */
const REACH = 2 * DAY;
/** Where a run resumed from a cursor through NOW starts its walk: the overlap and the reach before it. */
const RESUMED = NOW.getTime() - OVERLAP_DAYS * DAY - REACH;

test("collect: a run from the last STATE re-reads the overlap, then moves through to now", async () => {
	const first = await collect(fakeWhoop(fixtures()));
	const fake = fakeWhoop(fixtures());
	// No cycle had begun by the overlap before NOW: the first run found so, and says where.
	assert.deepEqual(
		(statesOf(first).cycles as { under_way?: unknown }).under_way,
		{ at: iso(NOW.getTime() - OVERLAP_DAYS * DAY), began: null },
	);
	const h = await collect(fake, { state: statesOf(first), now: LATER });
	assert.deepEqual(
		cyclesRequests(fake).map(({ start, end }) => [start, end]),
		[
			// Through, less the overlap, the reach and the pad.
			[RESUMED - DAY, LATER.getTime() + DAY],
			// One window back, where a cycle synced late would be; then the hint says none.
			[RESUMED - WINDOW_DAYS * DAY - DAY, RESUMED + DAY],
		],
	);
	assert.deepEqual(
		cursorsOf(h),
		everyStream(cursorAt(FLOOR, LATER)),
		"floor kept, through moved",
	);
	assert.deepEqual(
		idsOf(h, "cycles"),
		FIXTURE_CYCLE_IDS,
		"the overlap's cycles, re-read for late syncs and scoring",
	);
});

test("collect: two weeks of cycles a strap stored while out of reach are delivered once it syncs", async () => {
	// A cycle a day; the run at NOW sees none of the fourteen days before it.
	const day = (n: number): Held =>
		cycleAt(1_000_000_900 - n, NOW.getTime() - n * DAY);
	const synced = Array.from({ length: 6 }, (_, i) => day(20 - i));
	const stored = Array.from({ length: 15 }, (_, i) => day(14 - i));
	const first = await collect(fakeWhoop(serve(synced)));
	const h = await collect(fakeWhoop(serve([...synced, ...stored])), {
		state: statesOf(first),
		now: LATER,
	});
	const ids = new Set(idsOf(h, "cycles"));
	assert.deepEqual(
		Array.from({ length: 15 }, (_, i) => String(1_000_000_886 + i)).filter(
			(id) => !ids.has(id),
		),
		[],
	);
});

/** A strap left off for forty-eight days: the cycle stays open until the next sleep it records. */
const ABANDONED = NOW.getTime() - 48 * DAY;
const OPEN_CYCLE = cycleAt(1_000_000_801, ABANDONED, {
	during: `['${iso(ABANDONED)}',)`,
	days: `['${iso(ABANDONED).slice(0, 10)}',)`,
	scaled_strain: null,
});
const CLOSED_CYCLE = cycleAt(1_000_000_801, ABANDONED, {
	during: `['${iso(ABANDONED)}','${iso(NOW.getTime() + DAY)}')`,
	updated_at: "2026-09-21T13:00:00.000+0000",
});

test("collect: a cycle under way since before the overlap is re-read once it closes, one window back and then where the last walk found it began", async () => {
	const first = await collect(fakeWhoop(serve([OPEN_CYCLE])));
	assert.equal(nth(recordsOf(first, "cycles"), 0).end_at, null);
	assert.deepEqual(cursorsOf(first), everyStream(cursorAt(FLOOR, NOW)));
	assert.deepEqual(
		(statesOf(first).cycles as { under_way?: unknown }).under_way,
		{ at: iso(NOW.getTime() - OVERLAP_DAYS * DAY), began: iso(ABANDONED) },
	);

	const fake = fakeWhoop(serve([CLOSED_CYCLE]));
	const h = await collect(fake, { state: statesOf(first), now: LATER });
	assert.deepEqual(
		cyclesRequests(fake).map(({ start, end }) => [start, end]),
		[
			[RESUMED - DAY, LATER.getTime() + DAY],
			[RESUMED - WINDOW_DAYS * DAY - DAY, RESUMED + DAY],
			// ABANDONED lies just past the first window back: the next, to the account's start.
			[FLOOR - DAY, RESUMED - WINDOW_DAYS * DAY + DAY],
		],
	);
	assert.deepEqual(
		recordsOf(h, "cycles").map((record) => record.end_at),
		[iso(NOW.getTime() + DAY)],
	);
	assert.deepEqual(cursorsOf(h), everyStream(cursorAt(FLOOR, LATER)));
});

test("collect: with no hint, a cycle under way since before the overlap is re-read once it closes, stepping back a window at a time to its start", async () => {
	const fake = fakeWhoop(serve([CLOSED_CYCLE]));
	const h = await collect(fake, {
		state: everyStream(cursorAt(FLOOR, NOW)),
		now: LATER,
	});
	assert.deepEqual(
		cyclesRequests(fake).map(({ start, end }) => [start, end]),
		[
			[RESUMED - DAY, LATER.getTime() + DAY],
			// No cycle starts in the walk's first window by the overlap's start: back from the walk's.
			[RESUMED - WINDOW_DAYS * DAY - DAY, RESUMED + DAY],
			// Then to the account's start, where the cycle under way began.
			[FLOOR - DAY, RESUMED - WINDOW_DAYS * DAY + DAY],
		],
	);
	assert.deepEqual(
		recordsOf(h, "cycles").map((record) => record.end_at),
		[iso(NOW.getTime() + DAY)],
	);
	assert.deepEqual(cursorsOf(h), everyStream(cursorAt(FLOOR, LATER)));
});

test("collect: a grant starting inside a cycle that began weeks earlier steps back for it, however long ago that was", async () => {
	const since = Date.parse("2026-09-15T00:00:00.000Z");
	const began = since - 45 * DAY;
	const fake = fakeWhoop(
		serve([
			holding(
				cycleAt(1_000_000_802, began, {
					during: `['${iso(began)}','${iso(since + DAY)}')`,
				}),
				{ workouts: [workoutAt(952, since + HOUR)] },
			),
		]),
	);
	const h = await collect(fake, {
		ranges: { workouts: { since: iso(since) } },
		streams: ["workouts"],
	});
	assert.deepEqual(h.skipped, []);
	assert.deepEqual(idsOf(h, "workouts"), [uuid(952)]);
	assert.equal(
		cyclesRequests(fake).length,
		3,
		"the walk's window and two back",
	);
	assert.deepEqual(cursorsOf(h), { workouts: cursorAt(since, NOW) });
});

/**
 * The review's first case: the strap off from September 10, so one cycle runs from then; a
 * workout on the 14th, inside a workouts grant from then.
 */
function strapOff(workouts: Obj[] = []) {
	const began = Date.parse("2026-09-10T00:00:00.000Z");
	const since = Date.parse("2026-09-14T00:00:00.000Z");
	const held = [
		holding(cycleAt(1_000_000_803, began, { during: `['${iso(began)}',)` }), {
			workouts: [workoutAt(953, since + HOUR), ...workouts],
		}),
	];
	return {
		held,
		since,
		ranges: { workouts: { since: iso(since) } },
		streams: ["workouts"] as const,
	};
}

test("collect: a grant starting inside a cycle under way for days keeps its workouts, on a first run and on the next", async () => {
	const { held, ranges, since, streams } = strapOff();
	const first = await collect(fakeWhoop(serve(held)), { ranges, streams });
	assert.deepEqual(first.skipped, []);
	assert.deepEqual(idsOf(first, "workouts"), [uuid(953)], "first run");
	assert.deepEqual(cursorsOf(first), { workouts: cursorAt(since, NOW) });
	// The strap is still off; a workout logged by hand since lands in the same cycle.
	const later = strapOff([workoutAt(954, NOW.getTime() + HOUR)]);
	const h = await collect(fakeWhoop(serve(later.held)), {
		ranges,
		streams,
		state: statesOf(first),
		now: LATER,
	});
	assert.deepEqual(idsOf(h, "workouts"), [uuid(953), uuid(954)], "next run");
	assert.deepEqual(cursorsOf(h), { workouts: cursorAt(since, LATER) });
});

test("collect: a step back that fails skips the run with its cursor unmoved", async () => {
	const { held, ranges, since, streams } = strapOff();
	const fake = fakeWhoop((path, before) =>
		isCycles(path) && before === 1 ? response(503) : serve(held)(path, before),
	);
	const h = await collect(fake, { ranges, streams });
	assertSkips(h, "collection_interrupted", RETRY, streams);
	assert.deepEqual(idsOf(h, "workouts"), []);
	assert.deepEqual(cursorsOf(h), { workouts: cursorAt(since, since) });
	assert.deepEqual(fake.visits, [], "a step back reads the page it is on");
});

test("collect: a step back reads the page it is on: one that has left the app is an interruption, not a navigation", async () => {
	const { held, ranges, since, streams } = strapOff();
	const fake = fakeWhoop((path, before) =>
		isCycles(path) && before === 1
			? { kind: "wrong_origin", origin: "https://www.whoop.com" }
			: serve(held)(path, before),
	);
	const h = await collect(fake, { ranges, streams });
	assert.deepEqual(fake.visits, []);
	assertSkips(h, "collection_interrupted", RETRY, streams);
	assert.deepEqual(cursorsOf(h), { workouts: cursorAt(since, since) });
});

/**
 * The review's second case: a cycle from August 5 to 25 holds a workout at 2026-08-21T01:00Z,
 * after a workouts grant's end on August 20.
 */
function august() {
	const began = Date.parse("2026-08-05T00:00:00.000Z");
	const closed = Date.parse("2026-08-25T00:00:00.000Z");
	const held = [
		holding(
			cycleAt(1_000_000_804, began, {
				during: `['${iso(began)}','${iso(closed)}')`,
			}),
			{ workouts: [workoutAt(955, Date.parse("2026-08-21T01:00:00.000Z"))] },
		),
		cycleAt(1_000_000_805, closed),
	];
	return { held, until: Date.parse("2026-08-20T00:00:00.000Z") };
}

test("collect: lifting a grant's end delivers a workout after the old end, in a closed cycle that began weeks before", async () => {
	const { held, until } = august();
	const streams = ["workouts"] as const;
	const first = await collect(fakeWhoop(serve(held)), {
		ranges: { workouts: { until: iso(until) } },
		streams,
	});
	assert.deepEqual(idsOf(first, "workouts"), [], "after the grant's end");
	assert.deepEqual(cursorsOf(first), { workouts: cursorAt(FLOOR, until) });
	const h = await collect(fakeWhoop(serve(held)), {
		state: statesOf(first),
		streams,
	});
	assert.deepEqual(idsOf(h, "workouts"), [uuid(955)]);
	assert.deepEqual(cursorsOf(h), { workouts: cursorAt(FLOOR, NOW) });
});

test("collect: answered by overlap rather than by start, both of the review's cases deliver the same records, each once", async () => {
	const runs = async (answer: (held: Held[], now: Date) => Answer) => {
		const { held, ranges, streams } = strapOff();
		const first = await collect(fakeWhoop(answer(held, NOW)), {
			ranges,
			streams,
		});
		const later = strapOff([workoutAt(954, NOW.getTime() + HOUR)]).held;
		const next = await collect(fakeWhoop(answer(later, LATER)), {
			ranges,
			streams,
			state: statesOf(first),
			now: LATER,
		});
		const lift = august();
		const ended = await collect(fakeWhoop(answer(lift.held, NOW)), {
			ranges: { workouts: { until: iso(lift.until) } },
			streams,
		});
		const lifted = await collect(fakeWhoop(answer(lift.held, NOW)), {
			state: statesOf(ended),
			streams,
		});
		return [first, next, ended, lifted].map((h) => idsOf(h, "workouts"));
	};
	const byStart = await runs((held) => serve(held));
	assert.deepEqual(byStart, [
		[uuid(953)],
		[uuid(953), uuid(954)],
		[],
		[uuid(955)],
	]);
	assert.deepEqual(await runs(serveOverlap), byStart);
});

test("collect: a grant whose end moved back into the past re-reads the overlap before that end, its cursor held there", async () => {
	const fake = fakeWhoop(fixtures());
	const until = NOW.getTime() - 20 * DAY;
	const h = await collect(fake, {
		now: LATER,
		state: everyStream(cursorAt(FLOOR, NOW)),
		ranges: everyStream({ until: iso(until) }),
	});
	assert.deepEqual(
		cyclesRequests(fake).map(({ start, end }) => [start, end]),
		[
			[until - OVERLAP_DAYS * DAY - REACH - DAY, until + DAY],
			// No cycle starts in it: one window back, to the account's start.
			[FLOOR - DAY, until - OVERLAP_DAYS * DAY - REACH + DAY],
		],
	);
	assert.deepEqual(cursorsOf(h), everyStream(cursorAt(FLOOR, until)));
});

test("collect: a grant that ended a week before the next run re-reads its last days then, so a recovery WHOOP scored after the end is delivered", async () => {
	const until = Date.parse("2026-10-10T12:00:00.000Z");
	const began = Date.parse("2026-10-10T02:00:00.000Z");
	const recovery = nth(elements(), 0).recovery;
	assert.ok(recovery);
	const cycle = (scored: boolean): Held =>
		holding(cycleAt(1_000_000_818, began), {
			recovery: scored ? { ...recovery } : null,
		});
	const streams = ["recoveries"] as const;
	const ranges = { recoveries: { until: iso(until) } };
	const first = await collect(fakeWhoop(serve([cycle(false)])), {
		streams,
		ranges,
		now: new Date("2026-10-10T13:00:00.000Z"),
	});
	assert.deepEqual(idsOf(first, "recoveries"), []);
	assert.deepEqual(cursorsOf(first), { recoveries: cursorAt(FLOOR, until) });
	const h = await collect(fakeWhoop(serve([cycle(true)])), {
		streams,
		ranges,
		state: statesOf(first),
		now: new Date("2026-10-18T13:00:00.000Z"),
	});
	assert.deepEqual(idsOf(h, "recoveries"), ["1000000818"]);
});

test("collect: a cycle under way at a past grant's end is delivered closed once it closes", async () => {
	const until = Date.parse("2026-10-01T00:00:00.000Z");
	const began = Date.parse("2026-09-20T02:00:00.000Z");
	const closed = Date.parse("2026-10-15T02:00:00.000Z");
	const streams = ["cycles"] as const;
	const ranges = { cycles: { until: iso(until) } };
	const first = await collect(
		fakeWhoop(
			serve([cycleAt(1_000_000_819, began, { during: `['${iso(began)}',)` })]),
		),
		{ streams, ranges, now: new Date("2026-10-02T00:00:00.000Z") },
	);
	assert.deepEqual(
		recordsOf(first, "cycles").map((record) => record.end_at),
		[null],
	);
	const h = await collect(
		fakeWhoop(
			serve([
				cycleAt(1_000_000_819, began, {
					during: `['${iso(began)}','${iso(closed)}')`,
				}),
				cycleAt(1_000_000_820, closed),
			]),
		),
		{
			streams,
			ranges,
			state: statesOf(first),
			now: new Date("2026-10-20T00:00:00.000Z"),
		},
	);
	assert.deepEqual(
		recordsOf(h, "cycles").map((record) => record.end_at),
		[iso(closed)],
	);
});

test("collect: full_refresh ignores the saved cursor and walks from the account's start", async () => {
	const first = await collect(fakeWhoop(fixtures()));
	const fake = fakeWhoop(fixtures());
	const h = await collect(fake, {
		state: statesOf(first),
		now: LATER,
		mode: "full_refresh",
	});
	const requests = cyclesRequests(fake);
	assert.equal(nth(requests, 0).start, FLOOR - DAY);
	assert.equal(requests.length, 2);
	assert.deepEqual(cursorsOf(h), everyStream(cursorAt(FLOOR, LATER)));
});

test("collect: a stream with no cursor of its own sends the walk back to the account's start", async () => {
	const first = await collect(fakeWhoop(fixtures()));
	const fake = fakeWhoop(fixtures());
	const h = await collect(fake, {
		streams: ["cycles", "workouts"],
		state: { cycles: statesOf(first).cycles },
	});
	assert.equal(nth(cyclesRequests(fake), 0).start, FLOOR - DAY);
	assert.deepEqual(
		cursorsOf(h),
		everyStream(cursorAt(FLOOR, NOW), ["cycles", "workouts"]),
	);
	assert.deepEqual(idsOf(h, "workouts"), [uuid(201)]);
});

for (const [label, cursor] of [
	["through before floor", cursorAt(NOW.getTime(), FLOOR)],
	["through not an instant", { v: 2, floor: iso(FLOOR), through: "yesterday" }],
	["no shape version", { floor: iso(FLOOR), through: iso(NOW.getTime()) }],
	["no object at all", "2026-09-20"],
] as const) {
	test(`collect: a saved cursor with ${label} counts as none`, async () => {
		const fake = fakeWhoop(fixtures());
		const h = await collect(fake, { state: everyStream(cursor) });
		assert.equal(nth(cyclesRequests(fake), 0).start, FLOOR - DAY);
		assert.deepEqual(cursorsOf(h), everyStream(cursorAt(FLOOR, NOW)));
	});
}

test("collect: the least advanced stream's cursor sets where the overlap starts", async () => {
	const behind = NOW.getTime() - 20 * DAY;
	const fake = fakeWhoop(fixtures());
	const h = await collect(fake, {
		state: {
			...everyStream(cursorAt(FLOOR, NOW)),
			sleeps: cursorAt(FLOOR, behind),
		},
		now: LATER,
	});
	assert.equal(
		nth(cyclesRequests(fake), 0).start,
		behind - OVERLAP_DAYS * DAY - REACH - DAY,
	);
	assert.deepEqual(cursorsOf(h), everyStream(cursorAt(FLOOR, LATER)));
});

test("collect: a grant starting after the account starts the walk two days before it, and the cursor's floor at it", async () => {
	const fake = fakeWhoop(fixtures());
	const h = await collect(fake, { ranges: everyStream({ since: SINCE }) });
	const requests = cyclesRequests(fake);
	assert.equal(
		nth(requests, 0).start,
		Date.parse(SINCE) - REACH - DAY,
		"the reach, less the day's pad",
	);
	// The fixture holds no cycle before September 14: one window back reaches the account's start.
	assert.equal(requests.length, 2);
	assert.equal(nth(requests, 1).start, FLOOR - DAY);
	assert.deepEqual(cursorsOf(h), everyStream(cursorAt(Date.parse(SINCE), NOW)));
	assert.deepEqual(idsOf(h, "cycles"), FIXTURE_CYCLE_IDS);
});

test("collect: a grant starting within two days of the account's start walks from the account's start; the floor is the grant's", async () => {
	const since = FLOOR + DAY; // the account's created_at
	const fake = fakeWhoop(fixtures());
	const h = await collect(fake, { ranges: everyStream({ since: iso(since) }) });
	assert.equal(nth(cyclesRequests(fake), 0).start, FLOOR - DAY);
	assert.deepEqual(cursorsOf(h), everyStream(cursorAt(since, NOW)));
});

test("collect: a cycle that began a day before the grant gives the nap and workout it holds inside it, and nothing before", async () => {
	const since = Date.parse(SINCE);
	const began = since - DAY;
	const recovery = nth(elements(), 0).recovery;
	assert.ok(recovery);
	const fake = fakeWhoop(
		serve([
			holding(cycleAt(1_000_000_901, began, { during: span(began, 32 * 60) }), {
				recovery: { ...recovery, activity_id: uuid(931) },
				sleeps: [sleepAt(931, began), sleepAt(932, since + 2 * HOUR, true)],
				workouts: [workoutAt(933, since + 4 * HOUR)],
			}),
		]),
	);
	const h = await collect(fake, { ranges: everyStream({ since: SINCE }) });
	assert.equal(nth(cyclesRequests(fake), 0).start, since - REACH - DAY);
	assert.deepEqual(h.skipped, []);
	assert.deepEqual(countsOf(h), {
		cycles: 0,
		recoveries: 0,
		sleeps: 1,
		workouts: 1,
	});
	assert.deepEqual(idsOf(h, "sleeps"), [uuid(932)]);
	assert.deepEqual(idsOf(h, "workouts"), [uuid(933)]);
	assert.deepEqual(messagesOf(h, "PROGRESS"), [], "held out, not unreadable");
	assert.deepEqual(cursorsOf(h), everyStream(cursorAt(since, NOW)));
});

test("collect: each record is held to its own stream's start, to the instant: a sleep an hour before it is neither emitted nor counted, one at it is", async () => {
	const since = Date.parse(SINCE);
	const early = { since: iso(since - 5 * DAY) };
	const began = since - HOUR;
	const fake = fakeWhoop(
		serve([
			holding(cycleAt(1_000_000_911, began), {
				sleeps: [sleepAt(941, began), sleepAt(942, since, true)],
				workouts: [workoutAt(943, since - 30 * MINUTE)],
			}),
		]),
	);
	const h = await collect(fake, {
		ranges: {
			cycles: early,
			recoveries: early,
			sleeps: { since: SINCE },
			workouts: early,
		},
	});
	assert.deepEqual(h.skipped, []);
	assert.deepEqual(idsOf(h, "cycles"), ["1000000911"], "inside its own grant");
	assert.deepEqual(
		idsOf(h, "sleeps"),
		[uuid(942)],
		"at since kept; an hour before held out",
	);
	assert.deepEqual(
		idsOf(h, "workouts"),
		[uuid(943)],
		"before the sleeps' start, inside its own",
	);
	assert.deepEqual(messagesOf(h, "PROGRESS"), []);
	assert.deepEqual(messagesOf(h, "SKIP_RESULT"), []);
});

test("collect: a grant's end is exclusive, to the instant: a nap starting at it is neither emitted nor counted", async () => {
	const until = Date.parse("2026-09-18T00:00:00.000Z");
	const began = until - 2 * HOUR;
	const fake = fakeWhoop(
		serve([
			holding(cycleAt(1_000_000_921, began), {
				sleeps: [sleepAt(951, began), sleepAt(952, until, true)],
				workouts: [workoutAt(953, until - MINUTE)],
			}),
		]),
	);
	const h = await collect(fake, { ranges: everyStream({ until: iso(until) }) });
	assert.deepEqual(h.skipped, []);
	assert.deepEqual(idsOf(h, "cycles"), ["1000000921"]);
	assert.deepEqual(idsOf(h, "sleeps"), [uuid(951)]);
	assert.deepEqual(idsOf(h, "workouts"), [uuid(953)], "a minute before");
	assert.deepEqual(messagesOf(h, "PROGRESS"), []);
	assert.deepEqual(cursorsOf(h), everyStream(cursorAt(FLOOR, until)));
});

test("collect: one stream granted without a start walks every stream from the account's start; the granted one's cursor starts at its own grant", async () => {
	const fake = fakeWhoop(fixtures());
	const h = await collect(fake, { ranges: { sleeps: { since: SINCE } } });
	assert.equal(nth(cyclesRequests(fake), 0).start, FLOOR - DAY);
	assert.deepEqual(cursorsOf(h), {
		...everyStream(cursorAt(FLOOR, NOW)),
		sleeps: cursorAt(Date.parse(SINCE), NOW),
	});
});

test("collect: a stream whose grant later reaches further back reads that history then, though the other streams' cursors are current", async () => {
	// Run 1 reads every cycle but holds sleeps to the grant; their cursor must not claim the rest.
	const first = await collect(fakeWhoop(fixtures()), {
		ranges: { sleeps: { since: SINCE } },
	});
	const fake = fakeWhoop(fixtures());
	const h = await collect(fake, { state: statesOf(first), now: LATER });
	assert.equal(
		nth(cyclesRequests(fake), 0).start,
		FLOOR - DAY,
		"back to the account's start, for sleeps",
	);
	assert.deepEqual((statesOf(h).sleeps as { floor: string }).floor, iso(FLOOR));
});

test("collect: on a young account, a grant widened back reads what it adds, though both grants' walks start at the account's start", async () => {
	const created = FLOOR + DAY;
	const nap = created + 6 * HOUR;
	const held = [
		holding(cycleAt(1_000_000_941, created + HOUR), {
			sleeps: [sleepAt(961, nap, true)],
		}),
	];
	const streams = ["sleeps"] as const;
	const grant = (since: number) => ({ sleeps: { since: iso(since) } });
	const first = await collect(fakeWhoop(serve(held)), {
		ranges: grant(created + DAY),
		streams,
	});
	assert.equal(idsOf(first, "sleeps").length, 0, "the nap is before the grant");
	assert.deepEqual(cursorsOf(first), { sleeps: cursorAt(created + DAY, NOW) });
	const fake = fakeWhoop(serve(held));
	const h = await collect(fake, {
		ranges: grant(created),
		streams,
		state: statesOf(first),
		now: LATER,
	});
	assert.equal(nth(cyclesRequests(fake), 0).start, FLOOR - DAY, "afresh");
	assert.deepEqual(idsOf(h, "sleeps"), [uuid(961)]);
	assert.deepEqual(cursorsOf(h), { sleeps: cursorAt(created, LATER) });
});

test("collect: a grant whose end moves back holds the cursor to it, so lifting the end reads on from there", async () => {
	const first = await collect(fakeWhoop(fixtures()));
	const until = Date.parse("2026-09-15T00:00:00.000Z");
	const narrowed = await collect(fakeWhoop(fixtures()), {
		ranges: everyStream({ until: iso(until) }),
		state: statesOf(first),
		now: LATER,
	});
	assert.deepEqual(cursorsOf(narrowed), everyStream(cursorAt(FLOOR, until)));
	const fake = fakeWhoop(fixtures());
	await collect(fake, { state: statesOf(narrowed), now: LATER });
	assert.equal(
		nth(cyclesRequests(fake), 0).start,
		until - OVERLAP_DAYS * DAY - REACH - DAY,
		"the overlap and the reach before the grant's old end, less the day's pad",
	);
});

// ── A bound narrowed, then widened or dropped ──────────────────────────────
/** The fixture's sleeps: the main sleep (Sep 14), the nap (Sep 15, 05:10Z) and the open sleep (Sep 16). */
const SLEEP_IDS = [uuid(101), uuid(102), uuid(103)];
/** An account begun a day before the fixture's first cycle: a walk from up to two days before its start starts at the account's. */
const YOUNG_BOOTSTRAP = bootstrapWith((b) => {
	b.account.created_at = "2026-09-14T06:00:00.000Z";
	b.user.created_at = "2026-09-14T06:00:00.000Z";
});
/** Runs on sleeps alone, each from the last one's STATE, at a time well past the overlap. */
async function sleepsRun(
	range: Range | undefined,
	now: Date,
	state: Record<string, unknown> = {},
	bootstrap = BOOTSTRAP,
): Promise<RecordingEmit> {
	return collect(fakeWhoop(fixtures(CYCLES, bootstrap)), {
		streams: ["sleeps"],
		ranges: range ? { sleeps: range } : {},
		now,
		state,
	});
}

// Dropped, on the young account: the walk started at the account's start before and after.
for (const [label, widened, bootstrap] of [
	["widened back", { since: "2026-09-14T00:00:00.000Z" }, BOOTSTRAP],
	["dropped", undefined, YOUNG_BOOTSTRAP],
] as const) {
	test(`collect: a since narrowed to a later day, then ${label}, delivers again what the narrowing held out`, async () => {
		const run = (range: Range | undefined, now: Date, state = {}) =>
			sleepsRun(range, now, state, bootstrap);
		const first = await run({ since: "2026-09-14T00:00:00.000Z" }, NOW);
		assert.deepEqual(idsOf(first, "sleeps"), SLEEP_IDS);
		// The next day at 06:00Z: the main sleep and the nap, at 05:10Z, are held out.
		const since = Date.parse("2026-09-15T06:00:00.000Z");
		const later = new Date(NOW.getTime() + 21 * DAY);
		const narrowed = await run({ since: iso(since) }, later, statesOf(first));
		assert.deepEqual(idsOf(narrowed, "sleeps"), [uuid(103)]);
		assert.deepEqual(cursorsOf(narrowed), { sleeps: cursorAt(since, later) });
		const h = await run(
			widened,
			new Date(later.getTime() + 7 * DAY),
			statesOf(narrowed),
		);
		assert.deepEqual(idsOf(h, "sleeps"), SLEEP_IDS);
	});
}

for (const [label, widened] of [
	["widened back", { until: "2026-10-05T00:00:00.000Z" }],
	["dropped", undefined],
] as const) {
	test(`collect: an until narrowed to an earlier day, then ${label}, delivers again what the narrowing held out`, async () => {
		const first = await sleepsRun(
			{ until: "2026-10-05T00:00:00.000Z" },
			new Date("2026-10-06T00:00:00.000Z"),
		);
		assert.deepEqual(idsOf(first, "sleeps"), SLEEP_IDS);
		// Before the nap's day: the cursor is held to it, though this run reads nothing.
		const until = Date.parse("2026-09-15T00:00:00.000Z");
		const narrowed = await sleepsRun(
			{ until: iso(until) },
			new Date("2026-10-10T00:00:00.000Z"),
			statesOf(first),
		);
		assert.deepEqual(cursorsOf(narrowed), { sleeps: cursorAt(FLOOR, until) });
		const h = await sleepsRun(
			widened,
			new Date("2026-10-20T00:00:00.000Z"),
			statesOf(narrowed),
		);
		assert.deepEqual(idsOf(h, "sleeps"), SLEEP_IDS);
	});
}

/** Three weeks past the fixture's last cycle: the overlap before a cursor through then holds none of its records. */
const OCT_10 = new Date("2026-10-10T00:00:00.000Z");
const OCT_12 = new Date("2026-10-12T00:00:00.000Z");

test("collect: an until moved before the cursor's floor holds the cursor at the floor, and lifting it delivers again from there", async () => {
	const since = Date.parse(SINCE);
	const first = await sleepsRun({ since: SINCE }, OCT_10);
	const empty = await sleepsRun(
		{ since: SINCE, until: "2026-08-01T00:00:00.000Z" },
		OCT_12,
		statesOf(first),
	);
	assert.deepEqual(idsOf(empty, "sleeps"), []);
	assert.deepEqual(cursorsOf(empty), { sleeps: cursorAt(since, since) });
	const h = await sleepsRun({ since: SINCE }, OCT_12, statesOf(empty));
	assert.deepEqual(idsOf(h, "sleeps"), SLEEP_IDS);
	assert.deepEqual(cursorsOf(h), { sleeps: cursorAt(since, OCT_12) });
});

test("collect: a stream whose grant's end is later lifted reads on from where that end left its cursor", async () => {
	const until = Date.parse("2026-08-20T00:00:00.000Z");
	const first = await collect(fakeWhoop(fixtures()), {
		ranges: { sleeps: { until: iso(until) }, workouts: { until: iso(until) } },
	});
	assert.equal(
		(statesOf(first).sleeps as { through: string }).through,
		iso(until),
	);
	const fake = fakeWhoop(fixtures());
	const h = await collect(fake, { state: statesOf(first), now: LATER });
	assert.equal(
		nth(cyclesRequests(fake), 0).start,
		until - OVERLAP_DAYS * DAY - REACH - DAY,
		"the overlap and the reach before the sleeps cursor, less the day's pad",
	);
	assert.deepEqual(idsOf(h, "sleeps"), [uuid(101), uuid(102), uuid(103)]);
});

test("collect: an unreadable record before its stream's grant is neither emitted nor counted", async () => {
	const since = Date.parse(SINCE);
	const fake = fakeWhoop(
		serve([
			cycleAt(1_000_000_330, since - DAY, { scaled_strain: "8.5" }),
			cycleAt(1_000_000_331, since + DAY),
		]),
	);
	const h = await collect(fake, { ranges: { cycles: { since: SINCE } } });
	assert.deepEqual(idsOf(h, "cycles"), ["1000000331"]);
	assert.deepEqual(progressOf(h), []);
});

test("collect: a grant starting before the account walks from the account's start", async () => {
	const fake = fakeWhoop(fixtures());
	const h = await collect(fake, {
		ranges: everyStream({ since: "2020-01-01T00:00:00.000Z" }),
	});
	assert.equal(nth(cyclesRequests(fake), 0).start, FLOOR - DAY);
	assert.deepEqual(cursorsOf(h), everyStream(cursorAt(FLOOR, NOW)));
});

test("collect: a grant ending in the past ends the walk, and the cursor, there", async () => {
	const until = Date.parse("2026-09-15T00:00:00.000Z");
	const fake = fakeWhoop(fixtures());
	const h = await collect(fake, { ranges: everyStream({ until: iso(until) }) });
	const requests = cyclesRequests(fake);
	assert.equal(nth(requests, requests.length - 1).end, until + DAY);
	assert.deepEqual(
		idsOf(h, "cycles"),
		["1000000101"],
		"only the cycle that starts before until",
	);
	assert.deepEqual(
		idsOf(h, "sleeps"),
		[uuid(101)],
		"that cycle's nap, after until, held out",
	);
	assert.deepEqual(idsOf(h, "workouts"), [uuid(201)]);
	assert.deepEqual(messagesOf(h, "PROGRESS"), []);
	assert.deepEqual(cursorsOf(h), everyStream(cursorAt(FLOOR, until)));
});

// ── The per-run cap ────────────────────────────────────────────────────────
const LONG_BOOTSTRAP = bootstrapWith((b) => {
	b.account.created_at = "2025-01-01T00:00:00.000Z";
	b.user.created_at = "2025-01-01T00:00:00.000Z";
});
const LONG_FLOOR = Date.parse("2024-12-31T00:00:00.000Z");

// ── The cycle under way, carried to the next run ───────────────────────────
test("collect: a hint speaks for the instants from its cycle's start to its at, and for none after", () => {
	const began = NOW.getTime() - 10 * DAY;
	const hint = { at: iso(NOW.getTime()), began: iso(began) };
	assert.equal(beganBy(hint, NOW.getTime()), began);
	assert.equal(beganBy(hint, began), began);
	assert.equal(beganBy(hint, NOW.getTime() + 1), undefined, "after its at");
	assert.equal(beganBy(hint, began - 1), undefined, "before its cycle");
	const none = { at: hint.at, began: null };
	assert.equal(beganBy(none, NOW.getTime()), null);
	assert.equal(beganBy(none, NOW.getTime() + 1), undefined, "after its at");
	assert.equal(beganBy(undefined, NOW.getTime()), undefined);
});

const hintOf = (h: RecordingEmit, stream: Stream): unknown =>
	(statesOf(h)[stream] as { under_way?: unknown }).under_way;
/** A first run's windows over the long account: from its start to NOW. */
const LONG_WINDOWS = Math.ceil(
	(NOW.getTime() - LONG_FLOOR) / (WINDOW_DAYS * DAY),
);

test("collect: a strap left off for a year costs each later run two windows for the cycle under way: one back, and the one where the last walk found it began", async () => {
	const began = NOW.getTime() - 365 * DAY;
	const held = [
		holding(cycleAt(1_000_000_807, began, { during: `['${iso(began)}',)` }), {
			workouts: [workoutAt(957, NOW.getTime() - 3 * DAY)],
		}),
	];
	const streams = ["workouts"] as const;
	let state: Record<string, unknown> = {};
	const requests: number[] = [];
	for (const now of [NOW, LATER, new Date(LATER.getTime() + DAY)]) {
		const fake = fakeWhoop(serve(held, LONG_BOOTSTRAP));
		const h = await collect(fake, { streams, state, now });
		assert.deepEqual(idsOf(h, "workouts"), [uuid(957)], iso(now.getTime()));
		assert.deepEqual(hintOf(h, "workouts"), {
			at: iso(now.getTime() - OVERLAP_DAYS * DAY),
			began: iso(began),
		});
		requests.push(cyclesRequests(fake).length);
		state = statesOf(h);
	}
	assert.deepEqual(requests, [LONG_WINDOWS, 3, 3]);
	// Without the hint, a later run steps back a window at a time over the year.
	const fake = fakeWhoop(serve(held, LONG_BOOTSTRAP));
	await collect(fake, {
		streams,
		state: { workouts: cursorAt(LONG_FLOOR, NOW) },
		now: LATER,
	});
	assert.equal(
		cyclesRequests(fake).length,
		1 + Math.ceil((RESUMED - began) / (WINDOW_DAYS * DAY)),
	);
});

test("collect: an account with no cycles is walked back to its start once; later runs read their overlap and one window back", async () => {
	let state: Record<string, unknown> = {};
	const requests: number[] = [];
	for (const now of [NOW, LATER, new Date(LATER.getTime() + DAY)]) {
		const fake = fakeWhoop(serve([], LONG_BOOTSTRAP));
		const h = await collect(fake, { streams: ["sleeps"], state, now });
		assert.deepEqual(messagesOf(h, "SKIP_RESULT"), []);
		assert.deepEqual(hintOf(h, "sleeps"), {
			at: iso(now.getTime() - OVERLAP_DAYS * DAY),
			began: null,
		});
		requests.push(cyclesRequests(fake).length);
		state = statesOf(h);
	}
	assert.deepEqual(requests, [LONG_WINDOWS, 2, 2]);
});

test("collect: a cycle synced late, after the hint's start and before the walk's, is read from the window before the walk", async () => {
	// The strap off from June 1, then worn offline from September 24: one cycle from September 25 to 30,
	// synced on October 14, a day after a run that found the June cycle still under way.
	const june = Date.parse("2026-06-01T00:00:00.000Z");
	const at = (day: string): number => Date.parse(`2026-${day}Z`);
	const streams = ["workouts"] as const;
	const before = [
		cycleAt(1_000_000_815, june, { during: `['${iso(june)}',)` }),
	];
	const first = await collect(fakeWhoop(serve(before, LONG_BOOTSTRAP)), {
		streams,
		now: new Date(at("10-13T12:00:00")),
	});
	assert.deepEqual(hintOf(first, "workouts"), {
		at: iso(at("09-28T12:00:00")),
		began: iso(june),
	});
	const synced = [
		cycleAt(1_000_000_815, june, {
			during: `['${iso(june)}','${iso(at("09-25T00:00:00"))}')`,
		}),
		holding(
			cycleAt(1_000_000_816, at("09-25T00:00:00"), {
				during: `['${iso(at("09-25T00:00:00"))}','${iso(at("09-30T00:00:00"))}')`,
			}),
			{
				workouts: [
					workoutAt(962, at("09-27T02:00:00")),
					workoutAt(963, at("09-29T02:00:00")),
				],
			},
		),
		cycleAt(1_000_000_817, at("09-30T00:00:00"), {
			during: `['${iso(at("09-30T00:00:00"))}',)`,
		}),
	];
	const h = await collect(fakeWhoop(serve(synced, LONG_BOOTSTRAP)), {
		streams,
		state: statesOf(first),
		now: new Date(at("10-14T12:00:00")),
	});
	assert.deepEqual(idsOf(h, "workouts"), [uuid(962), uuid(963)]);
});

test("collect: a hint whose window holds no cycle steps back from where it said the cycle began", async () => {
	const began = NOW.getTime() - 200 * DAY;
	const wrong = NOW.getTime() - 100 * DAY;
	const fake = fakeWhoop(
		serve(
			[
				holding(
					cycleAt(1_000_000_808, began, { during: `['${iso(began)}',)` }),
					{
						workouts: [workoutAt(958, NOW.getTime() - 3 * DAY)],
					},
				),
			],
			LONG_BOOTSTRAP,
		),
	);
	const at = iso(NOW.getTime() - OVERLAP_DAYS * DAY);
	const h = await collect(fake, {
		streams: ["workouts"],
		state: {
			workouts: {
				...cursorAt(LONG_FLOOR, NOW),
				under_way: { at, began: iso(wrong) },
			},
		},
		now: LATER,
	});
	assert.deepEqual(idsOf(h, "workouts"), [uuid(958)]);
	assert.equal(
		nth(cyclesRequests(fake), 2).start,
		wrong - DAY,
		"after one window back, its window",
	);
	assert.deepEqual(hintOf(h, "workouts"), {
		at: iso(LATER.getTime() - OVERLAP_DAYS * DAY),
		began: iso(began),
	});
});

test("collect: a walk that meets an element it cannot read saves no hint: that element may be the cycle under way", async () => {
	const h = await collect(
		fakeWhoop(
			serve([
				cycleAt(1_000_000_809, NOW.getTime() - 20 * DAY, { id: "x" }),
				cycleAt(1_000_000_810, NOW.getTime() - 19 * DAY),
			]),
		),
		{ streams: ["cycles"] },
	);
	assert.deepEqual(progressOf(h), [{ stream: "cycles", count: 1 }]);
	assert.equal(hintOf(h, "cycles"), undefined);
});

test("collect: a stream whose grant ended long ago reads only its last days, a stretch of its own, so an unbounded stream keeps moving", async () => {
	// A cycle a day, each with a sleep, from twenty days before NOW to three after.
	const days = Array.from({ length: 24 }, (_, i) => i - 20);
	const held = days.map((i) =>
		holding(cycleAt(1_000_001_000 + i + 20, NOW.getTime() + i * DAY), {
			sleeps: [sleepAt(500 + i + 20, NOW.getTime() + i * DAY + HOUR)],
		}),
	);
	const sleepOf = (i: number): string => uuid(500 + i + 20);
	const streams = ["cycles", "sleeps"] as const;
	const until = Date.parse("2025-02-01T00:00:00.000Z");
	const ranges = { cycles: { until: iso(until) } };
	// One window a run: the past grant's re-read is not held to it, so it starves no stretch.
	const pacing = { maxWindowsPerRun: 1 };
	let state: Record<string, unknown> = everyStream(
		cursorAt(LONG_FLOOR, NOW),
		streams,
	);
	for (const [run, now, newest] of [
		[1, LATER, 1],
		[2, new Date(LATER.getTime() + DAY), 2],
	] as const) {
		const fake = fakeWhoop(serve(held, LONG_BOOTSTRAP));
		const h = await collect(fake, { ranges, streams, pacing, state, now });
		// The cycles grant's last days and one window back from it (none begins in it), then the
		// sleeps' last days: the years between are not read.
		assert.equal(cyclesRequests(fake).length, 3, `run ${run}`);
		assert.deepEqual(messagesOf(h, "SKIP_RESULT"), [], `run ${run}`);
		assert.equal(idsOf(h, "sleeps").at(-1), sleepOf(newest), `run ${run}`);
		assert.deepEqual(idsOf(h, "cycles"), [], `run ${run}`);
		assert.deepEqual(cursorsOf(h), {
			cycles: cursorAt(LONG_FLOOR, until),
			sleeps: cursorAt(LONG_FLOOR, now),
		});
		state = statesOf(h);
	}
});

test("collect: past grants chained into an unbounded stream's read still walk apart, so at one window a run it moves every run", async () => {
	// Sleeps, recoveries and workouts ended weeks ago, delivered to their ends, their last days
	// overlapping each other and the cycles stream's read; a cycle a day throughout.
	const day = (n: number): number => NOW.getTime() + n * DAY;
	const held = Array.from({ length: 64 }, (_, i) =>
		cycleAt(1_000_003_000 + i, day(i - 60)),
	);
	const until = { sleeps: day(-40), recoveries: day(-32), workouts: day(-24) };
	let state: Record<string, unknown> = {
		cycles: cursorAt(day(-31), day(-12)),
		sleeps: cursorAt(LONG_FLOOR, until.sleeps),
		recoveries: cursorAt(LONG_FLOOR, until.recoveries),
		workouts: cursorAt(LONG_FLOOR, until.workouts),
	};
	for (const now of [NOW, new Date(day(1)), new Date(day(2))]) {
		const h = await collect(fakeWhoop(serve(held, LONG_BOOTSTRAP)), {
			ranges: {
				cycles: { since: iso(day(-31)) },
				sleeps: { until: iso(until.sleeps) },
				recoveries: { until: iso(until.recoveries) },
				workouts: { until: iso(until.workouts) },
			},
			pacing: { maxWindowsPerRun: 1 },
			state,
			now,
		});
		assert.deepEqual(messagesOf(h, "SKIP_RESULT"), [], iso(now.getTime()));
		assert.deepEqual(
			(cursorsOf(h) as Record<string, unknown>).cycles,
			cursorAt(day(-31), now),
		);
		state = statesOf(h);
	}
});

test("collect: a stretch two streams share delivers from the earlier one, reading the cycle under way there", async () => {
	const sep = (day: string): number => Date.parse(`2026-09-${day}Z`);
	const fake = fakeWhoop(
		serve([
			holding(
				cycleAt(1_000_000_841, sep("10T00:00:00"), {
					during: `['${iso(sep("10T00:00:00"))}','${iso(sep("16T00:00:00"))}')`,
				}),
				{ workouts: [workoutAt(977, sep("14T01:00:00"))] },
			),
			cycleAt(1_000_000_842, sep("16T00:00:00"), {
				during: `['${iso(sep("16T00:00:00"))}',)`,
			}),
		]),
	);
	const h = await collect(fake, {
		streams: ["sleeps", "workouts"],
		ranges: {
			sleeps: { since: iso(sep("17T00:00:00")) },
			workouts: { since: iso(sep("14T00:00:00")) },
		},
	});
	assert.deepEqual(idsOf(h, "workouts"), [uuid(977)]);
});

test("collect: a stretch that holds a shorter grant runs to the longer one's end", async () => {
	// Both start afresh at the account's start; the workouts grant ends ten days in.
	const until = FLOOR + 11 * DAY;
	const h = await collect(fakeWhoop(fixtures()), {
		streams: ["cycles", "workouts"],
		ranges: { workouts: { until: iso(until) } },
	});
	assert.deepEqual(idsOf(h, "cycles"), FIXTURE_CYCLE_IDS);
	assert.deepEqual(cursorsOf(h), {
		cycles: cursorAt(FLOOR, NOW),
		workouts: cursorAt(FLOOR, until),
	});
});

test("collect: a cycle two stretches read in one run is emitted once", async () => {
	// The cycles and workouts grants ended September 5; a strap left off from September 3 holds
	// both their last days and the sleeps' delivery point.
	const sep = (day: string): number => Date.parse(`2026-09-${day}Z`);
	const until = sep("05T00:00:00");
	const fake = fakeWhoop(
		serve([
			holding(
				cycleAt(1_000_000_843, sep("03T00:00:00"), {
					during: `['${iso(sep("03T00:00:00"))}',)`,
				}),
				{
					sleeps: [sleepAt(978, sep("03T01:00:00"))],
					workouts: [workoutAt(979, sep("04T01:00:00"))],
				},
			),
		]),
	);
	const h = await collect(fake, {
		streams: ["cycles", "sleeps", "workouts"],
		ranges: { cycles: { until: iso(until) }, workouts: { until: iso(until) } },
		state: {
			cycles: cursorAt(FLOOR, until),
			sleeps: cursorAt(FLOOR, NOW),
			workouts: cursorAt(FLOOR, until),
		},
		now: LATER,
	});
	assert.deepEqual(idsOf(h, "cycles"), ["1000000843"]);
	assert.deepEqual(idsOf(h, "sleeps"), [uuid(978)]);
	assert.deepEqual(idsOf(h, "workouts"), [uuid(979)]);
});

test("collect: a walk past maxWindowsPerRun stops after that many windows, and the next run continues", async () => {
	const pacing = { maxWindowsPerRun: 2 };
	const fake = fakeWhoop(fixtures(CYCLES, LONG_BOOTSTRAP));
	const h = await collect(fake, { pacing });
	const through = LONG_FLOOR + 2 * WINDOW_DAYS * DAY;
	assert.deepEqual(
		cyclesRequests(fake).map((request) => request.start),
		[LONG_FLOOR - DAY, LONG_FLOOR + WINDOW_DAYS * DAY - DAY],
	);
	assertSkips(h, "whoop_browser_history_deferred", RETRY);
	assert.deepEqual(cursorsOf(h), everyStream(cursorAt(LONG_FLOOR, through)));
	assertStateLast(h);

	const next = fakeWhoop(fixtures(CYCLES, LONG_BOOTSTRAP));
	const h2 = await collect(next, { pacing, state: statesOf(h) });
	const resume = through - OVERLAP_DAYS * DAY - REACH;
	// The first run found no cycle had begun by where this one delivers from: one window back
	// confirms it, and uses the run's second window.
	assert.deepEqual(
		cyclesRequests(next).map((request) => request.start),
		[resume - DAY, resume - WINDOW_DAYS * DAY - DAY],
	);
	assertSkips(h2, "whoop_browser_history_deferred", RETRY);
	assert.deepEqual(
		cursorsOf(h2),
		everyStream(cursorAt(LONG_FLOOR, resume + WINDOW_DAYS * DAY)),
	);
});

test("collect: a walk that fits maxWindowsPerRun exactly is not deferred", async () => {
	const fake = fakeWhoop(fixtures());
	const h = await collect(fake, { pacing: { maxWindowsPerRun: 2 } });
	assert.equal(cyclesRequests(fake).length, 2);
	assert.deepEqual(messagesOf(h, "SKIP_RESULT"), []);
	assert.deepEqual(cursorsOf(h), everyStream(cursorAt(FLOOR, NOW)));
});

test("collect: a step back is not cut short by maxWindowsPerRun: the run delivers the window it began, then stops", async () => {
	const began = Date.parse("2026-07-01T00:00:00.000Z");
	const since = Date.parse("2026-07-10T00:00:00.000Z");
	const fake = fakeWhoop(
		serve(
			[
				holding(
					cycleAt(1_000_000_806, began, { during: `['${iso(began)}',)` }),
					{
						workouts: [workoutAt(956, since + HOUR)],
					},
				),
			],
			LONG_BOOTSTRAP,
		),
	);
	const streams = ["workouts"] as const;
	const h = await collect(fake, {
		ranges: { workouts: { since: iso(since) } },
		streams,
		pacing: { maxWindowsPerRun: 1 },
	});
	const start = since - REACH;
	assert.deepEqual(
		cyclesRequests(fake).map((request) => request.start),
		[start - DAY, start - WINDOW_DAYS * DAY - DAY],
	);
	assert.deepEqual(idsOf(h, "workouts"), [uuid(956)]);
	assertSkips(h, "whoop_browser_history_deferred", RETRY, streams);
	assert.deepEqual(cursorsOf(h), {
		workouts: cursorAt(since, start + WINDOW_DAYS * DAY),
	});
});

test("collect: a since moved back a long way, past the account's start, delivers what it adds, though both walks started at the account's start", async () => {
	const since = Date.parse("2026-09-15T06:00:00.000Z");
	const first = await sleepsRun(
		{ since: iso(since) },
		OCT_10,
		{},
		YOUNG_BOOTSTRAP,
	);
	assert.deepEqual(idsOf(first, "sleeps"), [uuid(103)]);
	assert.deepEqual(cursorsOf(first), { sleeps: cursorAt(since, OCT_10) });
	const h = await sleepsRun(
		{ since: "2020-01-01T00:00:00.000Z" },
		OCT_12,
		statesOf(first),
		YOUNG_BOOTSTRAP,
	);
	assert.deepEqual(idsOf(h, "sleeps"), SLEEP_IDS);
	const young = Date.parse("2026-09-13T06:00:00.000Z");
	assert.deepEqual(cursorsOf(h), { sleeps: cursorAt(young, OCT_12) });
});

test("collect: a since widened back further than one run's windows is delivered over later runs, each moving the cursor on", async () => {
	const pacing = { maxWindowsPerRun: 2 };
	const streams = ["sleeps"] as const;
	let state = statesOf(
		await collect(fakeWhoop(fixtures(CYCLES, LONG_BOOTSTRAP)), {
			streams,
			ranges: { sleeps: { since: SINCE } },
		}),
	);
	const delivered = new Set<unknown>();
	let through = Number.NEGATIVE_INFINITY;
	for (let run = 1; ; run += 1) {
		assert.ok(run <= 60, "the backfill ends");
		// The grant's start dropped: back to the account's start, two windows a run.
		const h = await collect(fakeWhoop(fixtures(CYCLES, LONG_BOOTSTRAP)), {
			streams,
			pacing,
			state,
			now: LATER,
		});
		for (const id of idsOf(h, "sleeps")) delivered.add(id);
		const cursor = statesOf(h).sleeps as { floor: string; through: string };
		assert.equal(cursor.floor, iso(LONG_FLOOR), `run ${run}`);
		assert.ok(Date.parse(cursor.through) > through, `run ${run} moves on`);
		through = Date.parse(cursor.through);
		state = statesOf(h);
		if (messagesOf(h, "SKIP_RESULT").length === 0) break;
		assertSkips(h, "whoop_browser_history_deferred", RETRY, streams);
	}
	assert.equal(through, LATER.getTime());
	assert.deepEqual([...delivered], SLEEP_IDS);
});

// ── Truncation ─────────────────────────────────────────────────────────────
test("collect: a window answered with as many cycles as asked for, some from inside it, halves and reads again", async () => {
	// One cycle inside the first window; 63 just past it, inside its padded request.
	const inside = cycleAt(1_000_000_400, FLOOR + HOUR);
	const past = Array.from({ length: 63 }, (_, i) =>
		cycleAt(1_000_000_401 + i, W1_END + HOUR + i * 60_000),
	);
	const fake = fakeWhoop(serve([inside, ...past]));
	const h = await collect(fake);
	const requests = cyclesRequests(fake);
	const full = nth(requests, 0);
	const half = nth(requests, 1);

	assert.equal(full.limit, 64);
	assert.equal(half.start, full.start, "the same start");
	assert.ok(half.end < full.end, "an earlier end");
	assert.equal(half.end, FLOOR + (WINDOW_DAYS / 2) * DAY + DAY);
	assert.equal(half.limit, 2 * (WINDOW_DAYS / 2 + 2));
	assert.equal(
		nth(requests, 2).start,
		FLOOR + (WINDOW_DAYS / 2) * DAY - DAY,
		"the walk goes on from the halved end",
	);
	assert.equal(requests.length, 4);
	assert.deepEqual(
		fake.log.filter((entry) => entry !== "read cycles" && entry !== "sleep 0"),
		["read bootstrap"],
	);
	assert.equal(sleepsOf(fake).length, 4, "a pause before each cycles read");

	const ids = idsOf(h, "cycles");
	assert.equal(ids.length, 64);
	assert.equal(new Set(ids).size, 64, "each cycle once");
	assert.deepEqual(messagesOf(h, "SKIP_RESULT"), []);
	assert.deepEqual(messagesOf(h, "PROGRESS"), []);
	assert.deepEqual(cursorsOf(h), everyStream(cursorAt(FLOOR, NOW)));
});

test("collect: a window answered with as many cycles as asked for, none from inside it, is not halved", async () => {
	// WHOOP's reply to a window it holds nothing for: its newest cycles (spec §4, source A).
	const newest = Array.from(
		{ length: 64 },
		(_, i) =>
			cycleAt(1_000_000_500 + i, NOW.getTime() - 3 * DAY + i * 60_000).element,
	);
	const fake = fakeWhoop((path, before) =>
		isCycles(path) && before === 0
			? json({ records: newest })
			: fixtures()(path, before),
	);
	const h = await collect(fake);
	const requests = cyclesRequests(fake);
	assert.equal(
		nth(requests, 0).limit,
		newest.length,
		"the answer fills the limit",
	);
	assert.deepEqual(
		requests.map((request) => request.start),
		[FLOOR - DAY, W1_END - DAY],
	);
	assert.deepEqual(idsOf(h, "cycles"), FIXTURE_CYCLE_IDS);
	assert.deepEqual(
		messagesOf(h, "PROGRESS"),
		[],
		"out-of-window cycles are not unreadable",
	);
	assert.deepEqual(messagesOf(h, "SKIP_RESULT"), []);
});

test("collect: a window still full at a day skips every stream as unreadable and saves no cursor", async () => {
	const fake = fakeWhoop((path) => {
		if (path === PROBE_PATH) {
			return ok(BOOTSTRAP);
		}
		const { start, limit } = requestOf(path);
		return json({
			records: Array.from(
				{ length: limit },
				(_, i) => cycleAt(1_000_000_600 + i, start + DAY + i * 60_000).element,
			),
		});
	});
	const h = await collect(fake);
	const requests = cyclesRequests(fake);
	assert.ok(requests.length > 2);
	for (let i = 1; i < requests.length; i += 1) {
		assert.equal(nth(requests, i).start, FLOOR - DAY);
		assert.ok(
			nth(requests, i).end < nth(requests, i - 1).end,
			"each read shorter than the last",
		);
	}
	const last = nth(requests, requests.length - 1);
	assert.ok(last.end - last.start - 2 * DAY <= DAY, "down to a day");
	assertSkips(h, "source_unreadable", UPGRADE);
	assert.deepEqual(h.emitted, []);
	assert.deepEqual(messagesOf(h, "STATE"), []);
});

// ── Window assignment and dedupe ───────────────────────────────────────────
const REVISED = "2026-09-16T00:00:00.000+0000";
for (const { label, copy, first, strain } of [
	{
		label: "a later updated_at, after",
		copy: { updated_at: REVISED },
		first: false,
		strain: 15.5,
	},
	{
		label: "a later updated_at, before",
		copy: { updated_at: REVISED },
		first: true,
		strain: 15.5,
	},
	{ label: "the same updated_at, after", copy: {}, first: false, strain: 15.5 },
	{
		label: "no updated_at, after",
		copy: { updated_at: undefined },
		first: false,
		strain: 12.4,
	},
]) {
	test(`collect: a cycle answered twice in one window is emitted once (copy with ${label})`, async () => {
		const records = elements();
		const original = nth(records, 0);
		const twin = structuredClone(original);
		Object.assign(twin.cycle, { scaled_strain: 15.5 }, copy);
		records.splice(first ? 0 : 1, 0, twin);
		const h = await collect(fakeWhoop(fixtures(JSON.stringify({ records }))));
		assert.deepEqual(idsOf(h, "cycles"), FIXTURE_CYCLE_IDS);
		assert.equal(nth(recordsOf(h, "cycles"), 0).strain, strain);
		assert.deepEqual(
			countsOf(h),
			{ cycles: 3, recoveries: 1, sleeps: 3, workouts: 1 },
			"the copy's sleeps not doubled",
		);
		assert.deepEqual(messagesOf(h, "PROGRESS"), []);
	});
}

test("collect: a cycle outside a window is dropped there without a count, and one near an edge is kept once", async () => {
	const fake = fakeWhoop(
		serve([
			cycleAt(1_000_000_701, FLOOR - 12 * HOUR), // before the account: only in the first request's pad
			cycleAt(1_000_000_702, W1_END - 6 * HOUR), // first window, and the second request's pad
			cycleAt(1_000_000_703, W1_END + 6 * HOUR), // second window, and the first request's pad
			cycleAt(1_000_000_704, NOW.getTime() + 6 * HOUR), // after now: only in the last request's pad
		]),
	);
	const h = await collect(fake);
	assert.deepEqual(idsOf(h, "cycles"), ["1000000702", "1000000703"]);
	assert.deepEqual(messagesOf(h, "PROGRESS"), []);
	assert.deepEqual(messagesOf(h, "SKIP_RESULT"), []);
	assert.deepEqual(cursorsOf(h), everyStream(cursorAt(FLOOR, NOW)));
});

test("parseRange rejects extra bounds but preserves an explicitly unbounded end", () => {
	assert.equal(parseRange("[sample,extra,unexpected)"), null);
	assert.deepEqual(parseRange("[sample,infinity)"), {
		lower: "sample",
		upper: null,
	});
});

test("toInstant rejects impossible calendar days instead of rolling them forward", () => {
	assert.equal(toInstant("2025-02-29T12:00:00Z"), null);
	assert.equal(toInstant("2024-02-29T12:00:00Z"), "2024-02-29T12:00:00.000Z");
});
