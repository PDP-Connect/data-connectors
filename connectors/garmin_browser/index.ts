#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Garmin Connect's browser-session profile. The owner signs in to connect.garmin.com by hand in
 * the runtime's browser; collection then reads the JSON the web app itself loads, from inside that
 * page, with the page's cookies and the request token the page carries. No credential reaches this
 * code, and the token never leaves the page. Every request is a read: nothing is ever written.
 */

import { isMainModule } from "@pdpp/connector-protocol";
import type { Page } from "playwright";
import { manualBrowserLogin } from "../../packages/polyfill-connectors/src/browser-handoff.ts";
import {
	type BrowserCollectContext,
	buildDetailCoverageMessage,
	type EnsureSessionArgs,
	politeDelay,
	type RecordData,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { openFingerprintCursor, recordFingerprint, type FingerprintCursor } from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import { moreToCome } from "../../packages/polyfill-connectors/src/more-to-come.ts";
import {
	isOutsideTimeRange,
	parseIsoInstant,
} from "../../packages/polyfill-connectors/src/time-range.ts";
import {
	activityId,
	type Built,
	type DayStream,
	dailySummary,
	dayRecord,
	isDay,
	type RangeStream,
	rowRecord,
	siteTimeZone,
	summaryRangeDays,
	type Window,
	windowRows,
} from "./parsers.ts";
import { STREAMS, type Stream, validateRecord } from "./schemas.ts";

export { STREAMS };
export const ORIGIN = "https://connect.garmin.com";
/** The web app. Signed out, Garmin sends the page from here to its sign-in host. */
export const APP_URL = `${ORIGIN}/app/`;
export const LOGIN_URL = APP_URL;
export const SIGN_IN_ORIGIN = "https://sso.garmin.com";
/** The owner's settings: cheap, authenticated JSON, and where their time zone comes from. */
export const PROBE_PATH = "/gc-api/userprofile-service/userprofile/settings";
/**
 * A first run's forward read, or a run whose grant has no start, begins this many days back.
 * It is not a cap on history: the history walk below then reads older chunks until Garmin
 * reaches HISTORY_FLOOR, across as many paced runs as that takes.
 */
export const INITIAL_DAYS = 90;
/**
 * A daily stream reads again at least as many days as the watch can store, so days that reach
 * Garmin Connect late are still read. Garmin: "Your device stores up to 14 days of activity
 * tracking and heart rate monitoring data"
 * (https://www8.garmin.com/manuals/webhelp/vivoactive4_4S/EN-US/GUID-EF643552-007C-4BDB-9EAF-B872E2FCCE84.html).
 * The cursor is the day after the last run's: hence one more day.
 */
export const OVERLAP_DAYS = 14 + 1;
/** The widest window Garmin's sleep range accepts (29 days answers 400); HRV and activities read the same. */
export const WINDOW_DAYS = 28;
/**
 * A range stream re-reads from four weeks before the last run's day, so a night or an activity
 * that reaches Garmin up to four weeks after its day, even just after a run, is still read. The
 * cursor is the day after that run's: hence a window and a day.
 */
export const RANGE_OVERLAP_DAYS = WINDOW_DAYS + 1;
/** One history chunk: the widest window Garmin accepts, read newest chunk first below the floor. */
export const HISTORY_CHUNK_DAYS = WINDOW_DAYS;
/**
 * The history walk ends at this day: Garmin Connect launched in 2008, so nothing is older. The
 * walk does not stop early on empty chunks, since an owner who took a long break from their
 * watch (an injury, a year without it) has older records past any run of empty chunks. This
 * connector reads no account-creation or earliest-activity date from Garmin, so the floor is
 * the platform's launch year, as the coros_browser and whoop_browser connectors do.
 */
export const HISTORY_FLOOR = "2008-01-01";
/** The days before its cursor each stream reads again every run. */
export const OVERLAP: Record<Stream, number> = {
	daily_summaries: OVERLAP_DAYS,
	sleep: RANGE_OVERLAP_DAYS,
	hrv: RANGE_OVERLAP_DAYS,
	training_status: OVERLAP_DAYS,
	activities: RANGE_OVERLAP_DAYS,
	heart_rate: OVERLAP_DAYS,
};
/** The activities one request asks for, a size Garmin honours. An answer this full may have left some out. */
export const PAGE_SIZE = 100;
const RATE_LIMIT_RETRIES = 2;
/** Without a Retry-After that reads as seconds or an HTTP date, wait this long. */
const RATE_LIMIT_FALLBACK_MS = 30_000;
const DAY_MS = 86_400_000;

/**
 * Each stream's consent and range field: the start instant where the record has one, else its day.
 * The manifest declares the same fields, and the runtime filters on the manifest's.
 */
export const TIME_RANGE_FIELD: Record<Stream, "date" | "start_at"> = {
	daily_summaries: "date",
	sleep: "start_at",
	hrv: "date",
	training_status: "date",
	activities: "start_at",
	heart_rate: "date",
};

/**
 * The streams that report DETAIL_COVERAGE once their reading completes: the days the run read
 * (considered) and those that read cleanly, a record or a day Garmin holds nothing for (covered).
 * An unreadable day is considered but not covered, and the retry list keeps it for the next run.
 */
export const COVERAGE_STREAMS: ReadonlySet<Stream> = new Set(["heart_rate"]);

export interface Pacing {
	maxDaysPerRun: number;
	/**
	 * How many requests one window may take while its activities are read in halves or one-day pages; past it the
	 * stream fails as unreadable. A WINDOW_DAYS window halved all the way to single days takes
	 * 2 × 28 − 1 = 55.
	 */
	maxRequestsPerWindow: number;
	maxRetryAfterMs: number;
	/**
	 * How many kept days (DayCursor.retry) a day stream may read again in one run and find still
	 * unreadable before it stops reading them; kept days that now read cost only maxDaysPerRun.
	 */
	maxRetryDaysPerRun: number;
	/** The same for a range stream's kept windows, within maxWindowsPerRun. */
	maxRetryWindowsPerRun: number;
	maxWindowsPerRun: number;
	requestDelayMs: number;
	sleep: (ms: number) => Promise<void>;
}
export const PACING: Pacing = {
	maxDaysPerRun: 90,
	maxRequestsPerWindow: 64,
	maxRetryAfterMs: 60_000,
	// A week of days, or one window, still unreadable: drift that lasts costs each run little, a
	// backlog that now reads clears at the run's full pace, and successive runs still go round a
	// full list of kept days.
	maxRetryDaysPerRun: 7,
	maxRetryWindowsPerRun: 1,
	maxWindowsPerRun: 40,
	requestDelayMs: 1000,
	sleep: politeDelay,
};

// ── Paths: every one a GET, none carrying the owner's handle ──────────────
export function dayPath(stream: DayStream, day: string): string {
	if (stream === "daily_summaries") {
		return `/gc-api/usersummary-service/usersummary/daily?calendarDate=${day}`;
	}
	if (stream === "heart_rate") {
		return `/gc-api/wellness-service/wellness/dailyHeartRate?date=${day}`;
	}
	return `/gc-api/metrics-service/metrics/trainingstatus/daily/${day}`;
}

/** Many days' summaries in one request, as Garmin's Personal API documents it. */
export function summaryRangePath(window: Window): string {
	return `/gc-api/usersummary-service/v2/dailysummaries?startDate=${window.from}&endDate=${window.to}`;
}

/** First row of each window or piece, except continuation pages of a saturated single day. */
export function windowPath(stream: RangeStream, window: Window, start = 0): string {
	const { from, to } = window;
	if (stream === "sleep") {
		return `/gc-api/sleep-service/stats/sleep/daily/${from}/${to}`;
	}
	if (stream === "hrv") return `/gc-api/hrv-service/hrv/daily/${from}/${to}`;
	return `/gc-api/activitylist-service/activities/search/activities?startDate=${from}&endDate=${to}&start=${start}&limit=${PAGE_SIZE}`;
}

// ── In-page fetch: self-contained, origin-checked, bounded, never throws ──
export type PageFetch =
	| { kind: "wrong_origin"; origin: string }
	| { kind: "no_token" }
	| { kind: "network_error"; message: string }
	| {
			kind: "response";
			status: number;
			contentType: string;
			retryAfter: string | null;
			body: string;
	  };

/** Reads a same-origin API path with the page's cookies and its CSRF token, read and sent here and never returned. */
export async function pageFetch(
	page: Pick<Page, "evaluate">,
	path: string,
): Promise<PageFetch> {
	try {
		const result = await page.evaluate(
			async ({ origin, path }) => {
				if (location.origin !== origin) {
					return { kind: "wrong_origin", origin: location.origin };
				}
				// The web app's own request token: on /app/ pages, and only while signed in.
				const token = document
					.querySelector('meta[name="csrf-token"]')
					?.getAttribute("content");
				if (!token) return { kind: "no_token" };
				const controller = new AbortController();
				const timer = setTimeout(() => controller.abort(), 30_000);
				try {
					const res = await fetch(path, {
						credentials: "include",
						headers: {
							accept: "application/json",
							"connect-csrf-token": token,
						},
						signal: controller.signal,
					});
					return {
						kind: "response",
						status: res.status,
						contentType: res.headers.get("content-type") ?? "",
						retryAfter: res.headers.get("retry-after"),
						body: await res.text(),
					};
				} catch (error) {
					return {
						kind: "network_error",
						message: error instanceof Error ? error.name : "fetch_failed",
					};
				} finally {
					clearTimeout(timer);
				}
			},
			{ origin: ORIGIN, path },
		);
		// PageShim answers a throw with null.
		return (
			(result as PageFetch | null) ?? {
				kind: "network_error",
				message: "no_result",
			}
		);
	} catch {
		// A navigation raced the evaluate.
		return { kind: "network_error", message: "evaluate_failed" };
	}
}

/** A run's first read: off the app (about:blank, the sign-in host, a page without the token), go to it once and read again. Never page.url(): PageShim's facade lacks it. */
async function readOnOrigin(
	page: Pick<Page, "evaluate" | "goto">,
	path: string,
): Promise<PageFetch> {
	const first = await pageFetch(page, path);
	if (first.kind !== "wrong_origin" && first.kind !== "no_token") return first;
	await page
		.goto(APP_URL, { waitUntil: "domcontentloaded", timeout: 30_000 })
		.catch((): undefined => undefined);
	return pageFetch(page, path);
}

const isLive = (r: PageFetch): boolean =>
	r.kind === "response" && r.status === 200 && /json/i.test(r.contentType);

// ── Probes and sign-in ─────────────────────────────────────────────────────
/** Readiness: never navigates, because it polls the page the owner is typing into. */
export async function probeOnPage(
	page: Pick<Page, "evaluate">,
): Promise<boolean> {
	return isLive(await pageFetch(page, PROBE_PATH));
}

/**
 * The runtime's first probe: may navigate, because nobody is on the page yet. An API that answers
 * but is unavailable (429, 5xx) is not a signed-out owner: the run goes on to collection, which
 * reports it as an interruption to retry, rather than asking the owner to sign in.
 */
export async function probeSession(
	page: Pick<Page, "evaluate" | "goto">,
): Promise<boolean> {
	const r = await readOnOrigin(page, PROBE_PATH);
	return (
		isLive(r) ||
		(r.kind === "response" && (r.status === 429 || r.status >= 500))
	);
}

/** How long to let a stale session come back on the freshly loaded app before asking the owner to sign in. */
export interface Settle {
	attempts: number;
	intervalMs: number;
	sleep: (ms: number) => Promise<void>;
}
/** Three reads of at most 30 s each and two pauses: inside the 120 s establish watchdog. */
export const SIGN_IN_SETTLE: Settle = {
	attempts: 3,
	intervalMs: 1500,
	sleep: politeDelay,
};

/**
 * Signed out, or holding a session the app must renew: open the app, which sends a signed-out
 * owner on to Garmin's sign-in host. The page is read a few times without navigating, in case
 * loading the app renewed the session, and only then is the owner asked to sign in.
 */
export function makeEnsureSession(
	settle: Settle = SIGN_IN_SETTLE,
): (args: EnsureSessionArgs) => Promise<void> {
	return async (args) => {
		const {
			assist,
			capture,
			checkpoint,
			completeAssistance,
			page,
			sendInteraction,
		} = args;
		// The establish watchdog fails a run after 120 s without a checkpoint.
		await checkpoint("sign-in-page");
		await page.goto(LOGIN_URL, {
			waitUntil: "domcontentloaded",
			timeout: 60_000,
		});
		await checkpoint("sign-in-settle");
		for (let attempt = 1; attempt <= settle.attempts; attempt += 1) {
			if (await probeOnPage(page)) return;
			// Between reads, never after the last: the owner is waiting to be asked.
			if (attempt < settle.attempts) await settle.sleep(settle.intervalMs);
		}
		await checkpoint("sign-in-handoff");
		const ready = await manualBrowserLogin({
			assist,
			capture,
			completeAssistance,
			page,
			sendInteraction,
			isProbeSuccessful: (ok) => ok === true,
			message:
				"Sign in to Garmin Connect in the secure browser. The import continues on its own once you are signed in.",
			probe: async () => isLive(await readOnOrigin(page, PROBE_PATH)),
			readinessProbe: probeOnPage,
			// The fifth of five streamed options; without all five the owner gets a Continue button.
			readinessProbeOnHandoffPage: true,
			// Without it the watchdog ends the sign-in after about six minutes.
			timeoutSeconds: 30 * 60,
		});
		if (!ready) throw new Error("garmin_browser_session_dead");
	};
}

export const ensureSession = makeEnsureSession();

// ── Classification (Node side) ─────────────────────────────────────────────
type Reason =
	| "collection_interrupted"
	| "sign_in_required"
	| "source_unreadable";
/** A bare object literal, so the reason scan resolves SKIP_REASON[x]. */
const SKIP_REASON: Record<Reason, string> = {
	collection_interrupted: "collection_interrupted",
	sign_in_required: "sign_in_required",
	source_unreadable: "source_unreadable",
};
/** A `function`, so the recovery-hint scan reads its literals. */
function hintFor(reason: Reason): { action: string; retryable: boolean } {
	if (reason === "sign_in_required") {
		return { action: "refresh_credentials", retryable: false };
	}
	if (reason === "source_unreadable") {
		return { action: "retry_on_connector_upgrade", retryable: false };
	}
	return { action: "retry_by_runtime", retryable: true };
}
type Failure = {
	ok: false;
	reason: Reason;
	message: string;
	/** A 429: how long to wait before reading again. */
	retryAfterMs?: number;
	/** A 403: a fresh load of the app, which renews the page's token, may cure it. */
	refresh?: true;
};
/** `json` is null for a 204, Garmin's answer for no data. */
type Outcome = { ok: true; json: unknown } | Failure;

const signIn = (message: string): Failure => ({
	ok: false,
	reason: "sign_in_required",
	message,
});

/** Delta seconds, or an IMF-fixdate HTTP date. */
function retryAfterMs(header: string | null, now: number): number {
	const value = header?.trim() ?? "";
	// Date.parse alone would read "1.5" as a day in 2001.
	const seconds = /^\d+$/.test(value)
		? Number(value)
		: /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(
					value,
				)
			? (Date.parse(value) - now) / 1000
			: Number.NaN;
	return Number.isFinite(seconds)
		? Math.max(0, seconds * 1000)
		: RATE_LIMIT_FALLBACK_MS;
}

export function classify(r: PageFetch, now = Date.now()): Outcome {
	if (r.kind === "wrong_origin") {
		return r.origin === SIGN_IN_ORIGIN
			? signIn("Garmin asked for sign-in.")
			: {
					ok: false,
					reason: "collection_interrupted",
					message: "Not read (wrong_origin).",
				};
	}
	if (r.kind === "no_token") {
		return signIn("The Garmin Connect page held no session token.");
	}
	if (r.kind === "network_error") {
		return {
			ok: false,
			reason: "collection_interrupted",
			message: "Not read (network_error).",
		};
	}
	if (r.status === 401) return signIn("Garmin asked for sign-in (HTTP 401).");
	if (r.status === 403) {
		return {
			...signIn("Garmin refused the session (HTTP 403)."),
			refresh: true,
		};
	}
	if (r.status === 429) {
		return {
			ok: false,
			reason: "collection_interrupted",
			message: "Rate limited (HTTP 429).",
			retryAfterMs: retryAfterMs(r.retryAfter, now),
		};
	}
	if (r.status >= 500) {
		return {
			ok: false,
			reason: "collection_interrupted",
			message: `HTTP ${r.status}.`,
		};
	}
	if (r.status === 204) return { ok: true, json: null };
	if (r.status === 200 && /json/i.test(r.contentType)) {
		try {
			return { ok: true, json: JSON.parse(r.body) as unknown };
		} catch {
			// Falls through to unreadable.
		}
	}
	return {
		ok: false,
		reason: "source_unreadable",
		message: `HTTP ${r.status} (${r.contentType || "no type"}), not the JSON expected.`,
	};
}

/** What one run remembers across its reads. */
interface Run {
	/** The one reload of the app a 403 may cost per run has been spent. */
	refreshed: boolean;
}

/**
 * One read, classified. A 403 reloads the app once per run and repeats the read: the page's token
 * may have gone stale. A 429 waits Retry-After at most twice, while it is within maxRetryAfterMs.
 */
async function fetchJson(
	page: Pick<Page, "evaluate" | "goto">,
	path: string,
	p: Pacing,
	run: Run,
	read: typeof readOnOrigin = pageFetch,
): Promise<Outcome> {
	for (let waits = 0; ; ) {
		const outcome = classify(await read(page, path));
		if (outcome.ok) return outcome;
		if (outcome.refresh && !run.refreshed) {
			run.refreshed = true;
			await page
				.goto(APP_URL, { waitUntil: "domcontentloaded", timeout: 30_000 })
				.catch((): undefined => undefined);
			continue;
		}
		if (
			outcome.retryAfterMs === undefined ||
			waits >= RATE_LIMIT_RETRIES ||
			outcome.retryAfterMs > p.maxRetryAfterMs
		) {
			return outcome;
		}
		waits += 1;
		await p.sleep(outcome.retryAfterMs);
	}
}

// ── Days and cursors ───────────────────────────────────────────────────────
/**
 * Owner-local days, YYYY-MM-DD: `next_day` is the first not yet read, `floor` where the contiguous
 * read cleanly: later runs read them again until they do. With none, the key is absent.
 * `retry_next` is the kept day the next run starts
 * reading again from, round to the oldest: present only when a run stopped before reading every
 * kept day again. `since_at` and `until_at`, for a stream consented by instant, are the grant
 * instants its days are complete for: on the days from `floor` up to `next_day`, every record that
 * starts inside them has been delivered, or its day is kept in `retry`. Each is absent for an open
 * end.
 * `history` is the full-history walk below the floor: `to` is the last day of the next chunk to
 * read, `next` the first day of that chunk not yet read when a run stopped part way through it
 * (the floor and `to` move only when the chunk is whole); absent before the walk starts. Empty chunks do not end it. `history_exhausted` says the
 * walk reached HISTORY_FLOOR, so the stream holds all the history Garmin can: later runs read only the forward overlap and new days. A cursor saved before the walk existed
 * has neither, so its next open-grant run starts the walk below its floor.
 * `backfill.until_at` is the earliest until the history below the floor was read under, absent
 * while every such read was open. `reread`, for a stream consented by day, is the first day of a
 * re-read a grant's start cut short: a later grant that reaches it reads on from there.
 */
/** Round-robin older activity reading. Each turn holds an exact unread span,
 * including a smaller next piece if Garmin returned a full page. */
interface ActivityReplay {
	turn: number;
	recent?: string;
	year?: string;
	deep?: string;
	deep_done?: true;
	/** `tries` counts the requests for this piece that gave no answer to use. */
	pending?: Window & { days: number; tries?: number; again?: true };
	/** Windows of the single pass that gave no answer, read again in its turns. */
	deep_failed?: Window[];
}
export interface DayCursor {
	next_day?: string;
	floor?: string;
	since_at?: string;
	until_at?: string;
	reread?: string;
	backfill?: { since: string; next_day: string; until_at?: string };
	history?: { to: string; next?: string };
	history_exhausted?: true;
	retry?: Window[];
	retry_next?: string;
	activity_replay?: ActivityReplay;
}
/** Days a run reads: on from the cursor, back before its floor, or again from `retry`. */
type Segment =
	| { kind: "forward"; from: string; to: string; since: string }
	| {
			kind: "backfill";
			from: string;
			to: string;
			since: string;
			until_at?: string;
	  }
	| {
			kind: "history";
			from: string;
			to: string;
			/** The chunk's first day, when `from` resumes part way through it. */
			chunk?: string;
	  }
	| { kind: "retry"; from: string; to: string };
/**
 * A grant in days: `since` inclusive, `until` exclusive. A stream consented by instant also carries
 * the grant's instants, and how many days past a record's UTC start day Garmin may file it under.
 */
export interface DayRange {
	since?: string | undefined;
	until?: string | undefined;
	since_at?: string | undefined;
	until_at?: string | undefined;
	filed_after?: number;
}
type Range = { since?: string; until?: string };

export const addDays = (day: string, n: number): string =>
	new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS)
		.toISOString()
		.slice(0, 10);

/** The owner's calendar day at `now` in their time zone; an unknown zone falls back to UTC, which the overlap covers. */
export function localDay(now: Date, timeZone: string | undefined): string {
	const options = {
		timeZone: timeZone ?? "UTC",
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	} as const;
	try {
		return new Intl.DateTimeFormat("en-CA", options).format(now);
	} catch {
		return now.toISOString().slice(0, 10);
	}
}

/** How many days a span covers, both ends included. */
const spanDays = ({ from, to }: Window): number =>
	(Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS +
	1;

/** `spans` without the days of `cut`. */
function subtract(spans: readonly Window[], cut: Window): Window[] {
	return spans.flatMap((span) => {
		if (span.to < cut.from || span.from > cut.to) return [span];
		const left = span.from < cut.from;
		const right = span.to > cut.to;
		return [
			...(left ? [{ from: span.from, to: addDays(cut.from, -1) }] : []),
			...(right ? [{ from: addDays(cut.to, 1), to: span.to }] : []),
		];
	});
}

/** Sorts retry spans and merges spans that overlap or touch, without dropping days. */
export function normaliseRetry(spans: readonly Window[]): {
	retry: Window[];
	dropped: number;
} {
	const retry: Window[] = [];
	const sorted = spans.toSorted((a, b) =>
		a.from < b.from ? -1 : a.from > b.from ? 1 : 0,
	);
	for (const { from, to } of sorted) {
		const last = retry.at(-1);
		if (last && from <= addDays(last.to, 1)) {
			if (to > last.to) last.to = to;
		} else {
			retry.push({ from, to });
		}
	}
	return { retry, dropped: 0 };
}

/** `spans` from the first day at or after `day` on, then round from the oldest to the day before it. */
function rotate(spans: readonly Window[], day: string | undefined): Window[] {
	if (day === undefined) return [...spans];
	const before = addDays(day, -1);
	return [
		...spans.flatMap(({ from, to }) =>
			to >= day ? [{ from: from > day ? from : day, to }] : [],
		),
		...spans.flatMap(({ from, to }) =>
			from <= before ? [{ from, to: to < before ? to : before }] : [],
		),
	];
}

/** A saved retry span, kept only when both its days parse and it runs forward. */
function readSpan(value: unknown): Window[] {
	if (typeof value !== "object" || value === null) return [];
	const { from, to } = value as Record<string, unknown>;
	return isDay(from) && isDay(to) && from <= to ? [{ from, to }] : [];
}

/**
 * A saved cursor, kept only where its days and its grant's instants parse and agree: anything else
 * starts afresh, but a bad retry span is dropped alone, and `retry_next` is kept only beside a
 * retry list. An instant that does not parse is not dropped alone: read as an open end, it would
 * claim every record past it delivered, so the cursor starts afresh, keeping only its retry list.
 */
export function readCursor(value: unknown): DayCursor {
	if (typeof value !== "object" || value === null) return {};
	const {
		next_day,
		floor,
		since_at,
		until_at,
		reread,
		backfill,
		history,
		history_exhausted,
		retry,
		retry_next,
		activity_replay,
	} = value as Record<string, unknown>;
	if (!isDay(next_day) || !isDay(floor) || floor > next_day) return {};
	const kept: DayCursor = {};
	const spans = Array.isArray(retry) ? retry.flatMap(readSpan) : [];
	const list = normaliseRetry(spans).retry;
	if (list.length > 0) {
		kept.retry = list;
		if (isDay(retry_next)) kept.retry_next = retry_next;
	}
	const edges = [since_at, until_at];
	if (edges.some((at) => at !== undefined && parseIsoInstant(at) === null)) {
		return kept;
	}
	const cursor: DayCursor = { next_day, floor, ...kept };
	if (typeof activity_replay === "object" && activity_replay !== null) {
		const { turn, recent, year, deep, deep_done, deep_failed, pending } = activity_replay as Record<string, unknown>;
		if (typeof turn === "number" && Number.isInteger(turn) && turn >= 0 && turn < 4) {
			cursor.activity_replay = { turn };
			if(deep_done===true) cursor.activity_replay.deep_done=true;
			const failed=Array.isArray(deep_failed)?deep_failed.flatMap(readSpan):[];
			if(failed.length>0) cursor.activity_replay.deep_failed=failed;
			for (const [tier, day] of [["recent", recent], ["year", year], ["deep", deep]] as const)
				if (isDay(day)) cursor.activity_replay[tier] = day;
			if (typeof pending === "object" && pending !== null) {
				const { from, to, days, tries, again } = pending as Record<string, unknown>;
				if (isDay(from) && isDay(to) && from <= to && spanDays({from,to}) <= WINDOW_DAYS &&
					typeof days === "number" && Number.isInteger(days) && days >= 1 && days <= WINDOW_DAYS)
					cursor.activity_replay.pending = { from, to, days, ...(tries === 1 ? { tries } : {}), ...(again === true ? { again } : {}) };
			}
		}
	}
	if (typeof since_at === "string") cursor.since_at = since_at;
	if (typeof until_at === "string") cursor.until_at = until_at;
	if (isDay(reread) && floor <= reread && reread < next_day) {
		cursor.reread = reread;
	}
	if (typeof backfill === "object" && backfill !== null) {
		const {
			since,
			next_day: resume,
			until_at: read,
		} = backfill as Record<string, unknown>;
		// An until that does not parse could claim the history whole past it: it is read again.
		if (
			isDay(since) &&
			isDay(resume) &&
			since <= resume &&
			resume <= floor &&
			(read === undefined || parseIsoInstant(read) !== null)
		) {
			cursor.backfill = { since, next_day: resume };
			if (typeof read === "string") cursor.backfill.until_at = read;
		}
	}
	if (history_exhausted === true) {
		cursor.history_exhausted = true;
	} else if (typeof history === "object" && history !== null) {
		// A cursor saved when empty chunks ended the walk also carries `empty`: it is ignored.
		const { to, next } = history as Record<string, unknown>;
		if (isDay(to) && to < floor && to >= HISTORY_FLOOR) {
			cursor.history = { to };
			// A resume point inside the chunk that ends at `to`; anywhere else, the chunk reads whole.
			if (isDay(next) && next > historyChunkStart(to) && next <= to) {
				cursor.history.next = next;
			}
		}
	}
	return cursor;
}

const instant = (value: unknown): number | null => {
	if (typeof value !== "string") return null;
	const ms = Date.parse(value);
	return Number.isFinite(ms) ? ms : null;
};
const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const dayPrefix = (value: string | undefined): string | undefined => {
	const day = value?.slice(0, 10);
	return isDay(day) ? day : undefined;
};

/**
 * For a stream consented by instant, the most days past a record's UTC start day Garmin files it
 * under, an owner-local day. An activity is filed under the day it started, at most a day on in
 * UTC+14. A night is filed under the day the owner woke: in UTC+14, two days on for a night from
 * 23:00Z (13:00 local) that ends after 10:00Z; a third day on would take a night of about 34 hours.
 * Either can also lie a day before its UTC start day.
 */
const FILED_AFTER: Record<"sleep" | "activities", number> = {
	sleep: 2,
	activities: 1,
};

/** Whether instant `a` lies before instant `b`, at the runtime's precision. */
const isBefore = (a: string, b: string): boolean =>
	isOutsideTimeRange({ since: b }, a);

/**
 * The last day a record starting before `at` can be filed under: the UTC day of the last
 * millisecond before it, plus `after`. Date.parse keeps milliseconds only, so of an `at` with more
 * digits the millisecond it keeps is itself before `at`.
 */
function lastFiledBefore(at: string, after: number): string {
	const ms = Date.parse(at);
	return addDays(
		utcDay(isBefore(new Date(ms).toISOString(), at) ? ms : ms - 1),
		after,
	);
}

/**
 * The days a bound at `at` can hold a record back on: from the day before its UTC day, where a
 * record starting at it can be filed, to the last day a record starting before it can be.
 */
function heldBy(at: string, after: number): Window {
	return {
		from: addDays(utcDay(Date.parse(at)), -1),
		to: lastFiledBefore(at, after),
	};
}

const intersects = (a: Window, b: Window): boolean =>
	a.from <= b.to && b.from <= a.to;

/**
 * The days a stream's grant lets it read. A stream consented by day reads the grant's days, as the
 * runtime filters them. One consented by instant reads from the day before the grant's first UTC
 * day to the last day a record starting inside it can be filed under (FILED_AFTER), and keeps only
 * what starts inside the grant (inRange).
 */
export function grantDays(stream: Stream, range: Range | undefined): DayRange {
	if (TIME_RANGE_FIELD[stream] === "date") {
		return { since: dayPrefix(range?.since), until: dayPrefix(range?.until) };
	}
	const after = FILED_AFTER[stream as keyof typeof FILED_AFTER];
	const since = instant(range?.since);
	const until = instant(range?.until) === null ? undefined : range?.until;
	const end =
		until === undefined ? undefined : addDays(lastFiledBefore(until, after), 1);
	return {
		since: since === null ? undefined : addDays(utcDay(since), -1),
		// An end past the last day RFC 3339 can write bounds no day read; the cursor keeps the instant.
		until: end !== undefined && isDay(end) ? end : undefined,
		since_at: since === null ? undefined : range?.since,
		until_at: until,
		filed_after: after,
	};
}

/**
 * Whether a record's start lies in its stream's grant, by the runtime's own comparison, every
 * fractional digit included: the connector emits nothing the runtime would withhold, so no record
 * at or after `until` holds back the run's checkpoints, and drops nothing the runtime would keep.
 */
export function inRange(startAt: unknown, range: Range | undefined): boolean {
	return !isOutsideTimeRange(range ?? {}, startAt);
}

/**
 * Readies a saved cursor for a grant that reaches past the grant instants its days are complete
 * for, at either end, to the instant. A record starting at t is filed from the day before t's UTC
 * day to FILED_AFTER days past it, so the days after the last one a record starting before
 * `since_at` can be filed under, and before the first one a record starting at or after `until_at`
 * can be, hold only records that start inside the cursor's grant: delivered, or their days kept in
 * `retry`. The days outside those are read again: the floor rises to the first of them, so the
 * history below it is read from the new grant's start, and `next_day` falls back to the last of
 * them, so the forward read goes on from there. History read part way is read again: all of it for
 * an earlier start, and from the day before an until's UTC day for a grant reaching past that
 * until, the cursor's or the one the history was read under.
 */
function widen(cursor: DayCursor, grant: DayRange): void {
	const { since_at, until_at } = cursor;
	const within = (day: string): string => {
		const floor = cursor.floor as string;
		const next = cursor.next_day as string;
		return day < floor ? floor : day > next ? next : day;
	};
	const earlier =
		since_at !== undefined &&
		(grant.since_at === undefined || isBefore(grant.since_at, since_at));
	const later =
		until_at !== undefined &&
		(grant.until_at === undefined || isBefore(until_at, grant.until_at));
	if (earlier) {
		const after = grant.filed_after ?? 0;
		cursor.floor = within(addDays(lastFiledBefore(since_at, after), 1));
	}
	if (later) {
		const edge = addDays(utcDay(Date.parse(until_at)), -1);
		cursor.next_day = within(edge);
		cutHistory(cursor, edge);
	}
	// History read under an until this grant reaches past is whole only before that until's edge.
	const read = cursor.backfill?.until_at;
	if (
		read !== undefined &&
		(grant.until_at === undefined || isBefore(read, grant.until_at))
	) {
		cutHistory(cursor, addDays(utcDay(Date.parse(read)), -1));
		if (cursor.backfill) delete cursor.backfill.until_at;
	}
	if (earlier) delete cursor.backfill;
	// A grant reaching past the instants the history walk read under can hold records the walk
	// missed: an earlier start raises the floor over it, and a later until whose edge lies below
	// the floor reaches into the walked days. Either restarts the walk below the floor. A later
	// until whose edge is at or above the floor holds nothing back below it, so the walk stands.
	const untilEdge =
		until_at === undefined
			? undefined
			: addDays(utcDay(Date.parse(until_at)), -1);
	const readEdge =
		read === undefined ? undefined : addDays(utcDay(Date.parse(read)), -1);
	if (
		earlier ||
		(later &&
			untilEdge !== undefined &&
			untilEdge < (cursor.floor as string)) ||
		(read !== undefined &&
			(grant.until_at === undefined || isBefore(read, grant.until_at)) &&
			readEdge !== undefined &&
			readEdge < (cursor.floor as string))
	) {
		delete cursor.history;
		delete cursor.history_exhausted;
	}
}

/** Cuts the history read so far back to `edge`, the first day it may lack a record on; none is left when that is where it began. */
function cutHistory(cursor: DayCursor, edge: string): void {
	const saved = cursor.backfill;
	if (!saved || saved.next_day <= edge) return;
	if (edge <= saved.since) delete cursor.backfill;
	else saved.next_day = edge;
}

/**
 * Where the grant is narrower than the cursor's at an edge, its run holds nothing back there unless
 * it reads a day that edge can hold a record back on: planning none, the cursor keeps its wider
 * bound, so a later wider grant need not read again what it already holds. `claim` is the cursor's
 * instants before this run.
 */
function keepWider(
	cursor: DayCursor,
	claim: { since_at?: string | undefined; until_at?: string | undefined },
	grant: DayRange,
	segments: readonly Segment[],
): void {
	const narrower = {
		since_at:
			grant.since_at !== undefined &&
			(claim.since_at === undefined ||
				isBefore(claim.since_at, grant.since_at)),
		until_at:
			grant.until_at !== undefined &&
			(claim.until_at === undefined ||
				isBefore(grant.until_at, claim.until_at)),
	};
	for (const edge of ["since_at", "until_at"] as const) {
		const at = grant[edge];
		if (!narrower[edge] || at === undefined) continue;
		const held = heldBy(at, grant.filed_after ?? 0);
		// At the until, mark() keeps those days on the retry list, so kept days read again there hold
		// back nothing the wider until does not still keep; and history that cannot reach the floor in
		// this run keeps its own until (`backfill.until_at`), so its days join the cursor's only once
		// a later run reads them under the until then.
		const floorEnd = addDays(cursor.floor as string, -1);
		const holds = (segment: Segment): boolean =>
			// A history chunk reads walked days under this grant's until, so it holds the wider
			// bound back wherever it lies; without this the next run would widen and restart it.
			(edge === "until_at" && segment.kind === "history") ||
			(intersects(segment, held) &&
				!(
					edge === "until_at" &&
					(segment.kind === "retry" ||
						(segment.kind === "backfill" && segment.to < floorEnd))
				));
		if (segments.some(holds)) continue;
		const wider = claim[edge];
		if (wider === undefined) delete cursor[edge];
		else cursor[edge] = wider;
	}
}

/**
 * Pure: the days this run reads, the `overlap` days before the cursor among them, the cursor it
 * starts from, and the days its grant's until can hold records back on.
 */
export function planDays(
	prev: DayCursor,
	today: string,
	grant: DayRange,
	fullRefresh: boolean,
	overlap: number,
): {
	cursor: DayCursor;
	segments: Segment[];
	held: Window[];
	/** The history walk is owed days this grant's until keeps it from reaching: a run proves no coverage. */
	historyHeld?: true;
} {
	const { since, until } = grant;
	const last = until && addDays(until, -1) < today ? addDays(until, -1) : today;
	const tomorrow = addDays(today, 1);
	// Restart on full_refresh, on a first run, when the grant starts past the cursor, and when the
	// cursor's floor lies past the owner's today.
	const fresh =
		fullRefresh ||
		!prev.next_day ||
		!prev.floor ||
		prev.floor > tomorrow ||
		(since !== undefined && since > prev.next_day);
	// A grant that ends before the default start holds no day of it: starting there would read
	// nothing, so the read starts at the grant's end and the history below it is the grant's days.
	const defaultStart = addDays(today, 1 - INITIAL_DAYS);
	const start =
		since ??
		(until !== undefined && until < defaultStart ? until : defaultStart);
	const cursor: DayCursor = fresh
		? { next_day: start, floor: start }
		: structuredClone(prev);
	// A restart forgets where reading stood, never which days still read badly, nor where reading
	// them again stopped.
	if (fresh && prev.retry) {
		cursor.retry = structuredClone(prev.retry);
		if (prev.retry_next) cursor.retry_next = prev.retry_next;
	}
	// A cursor saved under a clock ahead of the owner's reads on from their today.
	if (!fresh && (cursor.next_day as string) > tomorrow)
		cursor.next_day = tomorrow;
	const claim = { since_at: cursor.since_at, until_at: cursor.until_at };
	if (!fresh) widen(cursor, grant);
	if (grant.since_at === undefined) delete cursor.since_at;
	else cursor.since_at = grant.since_at;
	if (grant.until_at === undefined) delete cursor.until_at;
	else cursor.until_at = grant.until_at;
	const floor = cursor.floor as string;
	const segments: Segment[] = [];
	let historyHeld = false;
	let from = fresh ? floor : addDays(cursor.next_day as string, -overlap);
	// A re-read a narrower start cut short goes on from where it was cut, once a grant reaches it.
	const owed = cursor.reread;
	// readCursor keeps it at or above the floor, and a day-keyed stream's floor only falls.
	if (owed !== undefined && owed >= from) delete cursor.reread;
	else if (owed !== undefined && !(since && since > owed)) from = owed;
	if (from < floor) from = floor;
	// Never read outside the grant. A start that cuts the re-read short leaves the days below it owed
	// a read, for a stream consented by day: one consented by instant reads them again when a later
	// grant reaches past its start (widen). An earlier owed day stays.
	if (since && since > from) {
		if (!fresh && grant.since_at === undefined) cursor.reread ??= from;
		from = since;
	}
	if (from <= last) {
		// Past next_day only when the grant starts past it: the days between hold nothing of the
		// grant, and its start, read here, becomes the cursor's.
		if ((cursor.next_day as string) < from) cursor.next_day = from;
		segments.push({ kind: "forward", from, to: last, since: floor });
	}
	if (!fresh && since !== undefined && start < floor) {
		// History before the floor, back to the grant's start: its own
		// cursor, so the forward read keeps its place. Where it stopped holds for a later start too.
		const saved = cursor.backfill;
		let resume =
			saved && saved.since <= start && saved.next_day > start
				? saved.next_day
				: start;
		const to = addDays(floor, -1) < last ? addDays(floor, -1) : last;
		// History near the cursor reads again, as the forward read does, from `overlap` days before
		// next_day, for records that reach Garmin late: whether the grant's until stops it short of
		// the floor or not.
		const reach = addDays(cursor.next_day as string, -overlap);
		if (resume > reach) resume = reach < start ? start : reach;
		if (resume <= to) {
			segments.push({
				kind: "backfill",
				from: resume,
				to,
				since: start,
				...(grant.until_at === undefined ? {} : { until_at: grant.until_at }),
			});
		}
	}
	if (since === undefined && !cursor.history_exhausted) {
		// The full-history walk: one chunk below the floor, newest first. The walks append the
		// next older chunk as each completes, until the chunk that starts at HISTORY_FLOOR.
		// A grant's start bounds history instead (the backfill above, never exhausted), and a
		// grant's until that cuts the next chunk short defers the walk to a wider grant rather
		// than dropping the floor over days it did not read. The walk replaces any backfill a
		// since-bounded grant left: its chunks re-read that ground newest first.
		delete cursor.backfill;
		const floorEnd = addDays(floor, -1);
		const saved = cursor.history?.to;
		const to = saved !== undefined && saved < floorEnd ? saved : floorEnd;
		if (to < HISTORY_FLOOR) {
			// A floor already at HISTORY_FLOOR has nothing older to walk.
			cursor.history_exhausted = true;
			delete cursor.history;
		} else if (to <= last) {
			const chunk = historyChunkStart(to);
			// A chunk a run left part way resumes at its first unread day.
			const resume =
				cursor.history?.to === to ? cursor.history.next : undefined;
			const from =
				resume !== undefined && resume > chunk && resume <= to ? resume : chunk;
			segments.push({
				kind: "history",
				from,
				to,
				...(from === chunk ? {} : { chunk }),
			});
		} else {
			historyHeld = true;
		}
	}
	// Last, the days to read again: inside the grant, not read above, and from where the last run
	// stopped reading them, round to the oldest, so that none waits behind days that never read. A
	// span outside the grant stays saved.
	let again = (cursor.retry ?? []).flatMap(({ from, to }) => {
		const first = since && since > from ? since : from;
		const end = to < last ? to : last;
		return first <= end ? [{ from: first, to: end }] : [];
	});
	for (const segment of segments) again = subtract(again, segment);
	for (const span of rotate(again, cursor.retry_next)) {
		segments.push({ kind: "retry", ...span });
	}
	if (!fresh) keepWider(cursor, claim, grant, segments);
	// At the until only: next_day moves on past those days, so they are read again and let go. At a
	// start that moves on they would fall below the grant, where nothing reads them again.
	const held =
		grant.until_at === undefined
			? []
			: [heldBy(grant.until_at, grant.filed_after ?? 0)];
	return {
		cursor,
		segments,
		held,
		...(historyHeld ? { historyHeld: true as const } : {}),
	};
}

/**
 * Records how a day or window read in full went: one with an unreadable record joins the retry
 * list, a clean one leaves it, except on the days the grant's until holds records back on (`held`),
 * where a record after it is neither delivered nor counted, so a kept one may still not read. The
 * list stays raw while the run reads: `settle` puts it in its one form, cap included, once at the
 * end, so a day read again is never let go twice.
 */
function mark(
	cursor: DayCursor,
	span: Window,
	keep: boolean,
	held: readonly Window[],
): void {
	const spans = cursor.retry ?? [];
	if (keep) {
		cursor.retry = [...spans, span];
		return;
	}
	const read = held.reduce(
		(parts, days) => parts.flatMap((part) => subtract([part], days)),
		[span],
	);
	cursor.retry = read.reduce((list, part) => subtract(list, part), spans);
}

/** Normalises the retry list once a stream's reading is done. No unreadable day is discarded. */
function settle(cursor: DayCursor): number {
	const { retry, dropped } = normaliseRetry(cursor.retry ?? []);
	if (retry.length > 0) {
		cursor.retry = retry;
	} else {
		delete cursor.retry;
		delete cursor.retry_next;
	}
	return dropped;
}

/** Moves the cursor past a day read in full; past a day read again, it moves only `retry_next`. */
function advance(cursor: DayCursor, segment: Segment, day: string): void {
	if (segment.kind === "retry") {
		cursor.retry_next = addDays(day, 1);
		return;
	}
	// A history chunk moves the floor only when it completes whole (finishHistoryChunk): a
	// chunk cut short by pacing or a failure keeps the first day it has not read.
	if (segment.kind === "history") {
		cursor.history = { to: segment.to, next: addDays(day, 1) };
		return;
	}
	if (segment.kind === "forward") {
		// Only a contiguous read moves either.
		if (day === cursor.reread) cursor.reread = addDays(day, 1);
		if (day === cursor.next_day) cursor.next_day = addDays(day, 1);
		if (
			cursor.reread !== undefined &&
			cursor.reread >= (cursor.next_day as string)
		) {
			delete cursor.reread;
		}
	} else if (day === addDays(cursor.floor as string, -1)) {
		cursor.floor = segment.since;
		delete cursor.backfill;
	} else {
		// widen has dropped a saved until this grant reaches past, so the grant's is the earliest.
		cursor.backfill = { since: segment.since, next_day: addDays(day, 1) };
		if (segment.until_at !== undefined) {
			cursor.backfill.until_at = segment.until_at;
		}
	}
}

/** The first day of the chunk ending on `to`: a whole chunk, cut at HISTORY_FLOOR. */
function historyChunkStart(to: string): string {
	const start = addDays(to, 1 - HISTORY_CHUNK_DAYS);
	return start < HISTORY_FLOOR ? HISTORY_FLOOR : start;
}

/**
 * A history chunk read in full (from its first day, or from the resume point of a cut run): the floor drops to its first day, and the next older chunk is
 * returned to read in the same run while pacing lasts. The chunk that starts at HISTORY_FLOOR
 * exhausts the walk, empty or not, and no chunk follows. A chunk that fails or is deferred never reaches here, so its days are
 * read again and the stream stays incomplete and retryable.
 */
function finishHistoryChunk(
	cursor: DayCursor,
	segment: Extract<Segment, { kind: "history" }>,
): Segment | null {
	const start = segment.chunk ?? segment.from;
	cursor.floor = start;
	if (start <= HISTORY_FLOOR) {
		cursor.history_exhausted = true;
		delete cursor.history;
		return null;
	}
	const to = addDays(start, -1);
	cursor.history = { to };
	return { kind: "history", from: historyChunkStart(to), to };
}

// ── Collect ────────────────────────────────────────────────────────────────
/** Structural, so the desktop runtime and test fakes both satisfy it. */
export type GarminCollectContext = Pick<
	BrowserCollectContext,
	"collectionMode" | "emit" | "emitRecord" | "isRecordSelected" | "requested" | "state"
> & { page: Pick<Page, "evaluate" | "goto"> };

/** Emits only a clean record: the runtime answers a failing one, or one with an unmodelled enum value, with a hint-less skip of the whole stream. */
async function emitClean(
	ctx: GarminCollectContext,
	stream: Stream,
	record: RecordData,
): Promise<boolean> {
	const check = validateRecord(stream, record);
	if (!check.ok || check.anomalies?.length) return false;
	await ctx.emitRecord(stream, record);
	return true;
}

/**
 * Emits what a day or row built, when it is clean and, for a stream consented by instant, starts
 * inside the grant. Answers whether it counts as unreadable: outside the grant is neither emitted
 * nor counted, and neither is a day Garmin holds nothing for.
 */
async function deliver(
	ctx: GarminCollectContext,
	stream: Stream,
	built: Built,
	range: Range | undefined,
): Promise<boolean> {
	if (built.kind === "empty") return false;
	const startAt =
		built.kind === "record" ? built.record.start_at : built.startAt;
	if (
		TIME_RANGE_FIELD[stream] === "start_at" &&
		startAt !== undefined &&
		!inRange(startAt, range)
	) {
		return false;
	}
	if (built.kind === "unreadable") return true;
	return !(await emitClean(ctx, stream, built.record));
}

/**
 * What a stream's reading came to. `progressed` counts days (or windows) read in full; `retried`,
 * those of them read again that still did not read cleanly. `days`, for a day stream, counts the
 * days whose answer was read, and `unreadable` the records (for a day stream, days) that did not
 * read cleanly. `complete`, for a day stream, says it read every day it planned, kept days too.
 */
interface Walk {
	failure: Failure | null;
	deferred: boolean;
	progressed: number;
	/** Of `progressed`, those with every record readable. */
	clean: number;
	retried: number;
	unreadable: number;
	days: number;
	complete: boolean;
}
const walkFrom = (failure: Failure | null = null): Walk => ({
	failure,
	deferred: false,
	progressed: 0,
	clean: 0,
	retried: 0,
	unreadable: 0,
	days: 0,
	complete: false,
});

/**
 * Whether the run has no read left for the next day or window of `segment`. Days the cursor has
 * yet to pass defer the stream to the next run. Kept days never do, so drift that lasts is never a
 * skip (#245): they stay saved, and the next run reads them again from where this one stopped.
 */
function spent(
	walk: Walk,
	segment: Segment,
	max: number,
	maxRetry: number,
): boolean {
	const again = segment.kind === "retry";
	if (walk.progressed < max && !(again && walk.retried >= maxRetry)) {
		return false;
	}
	walk.deferred = !again;
	return true;
}

/** Counts a day or window read in full: one read again counts toward the retry cap only when it still does not read cleanly. */
function tally(walk: Walk, segment: Segment, keep: boolean): void {
	walk.progressed += 1;
	if (!keep) walk.clean += 1;
	if (segment.kind === "retry" && keep) walk.retried += 1;
}

interface StreamRun {
	ctx: GarminCollectContext;
	p: Pacing;
	run: Run;
	range: Range | undefined;
	plan: ReturnType<typeof planDays>;
	/** The owner's day at the run's start, in the site's time zone. */
	today: string;
}

/**
 * The days a range may stand in for, in the walk's order: forward and backfill days before the
 * owner's today, at most maxDaysPerRun. Kept days, whose own reads did not read cleanly, and today,
 * which Garmin is still filling, are always read on their own.
 */
function rangeCandidates(s: StreamRun): string[] {
	const days = new Set<string>();
	let read = 0;
	for (const segment of s.plan.segments) {
		for (let day = segment.from; day <= segment.to; day = addDays(day, 1)) {
			if (read >= s.p.maxDaysPerRun) return [...days];
			read += 1;
			if (segment.kind !== "retry" && day < s.today) days.add(day);
		}
	}
	return [...days];
}

/** The fewest windows of at most WINDOW_DAYS that hold every day, each from a day held to the last held day it reaches. */
function rangeWindows(days: readonly string[]): Window[] {
	const windows: Window[] = [];
	for (const day of [...days].sort()) {
		const last = windows.at(-1);
		if (last && day <= addDays(last.from, WINDOW_DAYS - 1)) last.to = day;
		else windows.push({ from: day, to: day });
	}
	return windows;
}

/** A daily summary's six metrics. */
const METRICS = [
	"steps",
	"resting_heart_rate_bpm",
	"min_heart_rate_bpm",
	"average_stress_level",
	"body_battery_high",
	"body_battery_low",
] as const;
const holds = (built: Built, metric: (typeof METRICS)[number]): boolean =>
	built.kind === "record" && built.record[metric] !== null;
/** How many of a record's six metrics hold a value. */
const filled = (built: Built): number =>
	METRICS.filter((metric) => holds(built, metric)).length;

/**
 * The days that check a range, each read on its own: for each metric, the newest day the range
 * holds it for, so every metric the range stands in for is seen equal once; in each window, its
 * newest day; of all the days, the oldest with the fewest metrics, so a range that holds a value
 * where the day's own summary holds none shows too; the oldest day; and per metric the oldest day
 * the range holds without it, so a range that stops carrying a metric before some day shows.
 * Chosen from the range alone, they cannot find a day the range answers wrongly while it answers
 * the checked days right.
 */
function checkDays(
	windows: readonly Window[],
	fromRange: ReadonlyMap<string, { built: Built }>,
): string[] {
	const days = [...fromRange.keys()].sort();
	const score = (day: string): number =>
		filled(fromRange.get(day)?.built ?? { kind: "empty" });
	const checks = METRICS.flatMap((metric) =>
		days
			.filter((day) =>
				holds(fromRange.get(day)?.built ?? { kind: "empty" }, metric),
			)
			.slice(-1),
	);
	checks.push(
		...windows.flatMap((window) =>
			days.filter((day) => day >= window.from && day <= window.to).slice(-1),
		),
	);
	const fewest = Math.min(...days.map(score));
	checks.push(...days.filter((day) => score(day) === fewest).slice(0, 1));
	// A range that stops carrying a metric before some day shows on its oldest day, and on the
	// oldest day it holds without each metric.
	checks.push(...days.slice(0, 1));
	checks.push(
		...METRICS.flatMap((metric) =>
			days
				.filter(
					(day) =>
						!holds(fromRange.get(day)?.built ?? { kind: "empty" }, metric),
				)
				.slice(0, 1),
		),
	);
	return [...new Set(checks)];
}

const sameBuilt = (a: Built, b: Built): boolean =>
	a.kind === b.kind &&
	(a.kind !== "record" ||
		(b.kind === "record" &&
			JSON.stringify(a.record) === JSON.stringify(b.record)));

/** A window's range read pays for itself, and for its check, only when it stands in for more days than that. */
const RANGE_PAYS = 3;

/**
 * Daily summaries the walk need not ask for one by one, by day: the JSON a day's own read would
 * answer, for days the range holds a record for. Read from `v2/dailysummaries` in windows, newest
 * first. Garmin documents that path for its Personal API; the web app was not seen to load it, so:
 *
 * - The range only ever stands in for a day it holds a record for (summaryRangeDays): every other
 *   day is read on its own, so a range that answers too little loses nothing.
 * - The range is trusted only once every day of checkDays builds from its own read exactly what it
 *   builds from the range.
 * - A refusal, a 429 (without waiting it out), an answer in another shape, a day that differs, or a
 *   check read that fails drops the range, and every day is read on its own, as without it.
 * - The newest window must hold each of the six metrics on some day: a metric the range never
 *   carries, because it names it otherwise or the watch does not measure it, is a metric no check
 *   can prove, so the range is dropped and every day is read on its own.
 * - The windows stop at the first that stands in for fewer than RANGE_PAYS days, so an owner who
 *   seldom wears the watch pays a few reads more than day by day: the windows read before the
 *   stop. A watch that never measures one of the six metrics pays one read more on every run.
 *
 * A range read never reloads the app and never stops the stream: what a day's own read meets is
 * the walk's to handle.
 */
async function summaryDays(s: StreamRun): Promise<Map<string, unknown>> {
	const { ctx, p, run } = s;
	const none = new Map<string, unknown>();
	const days = rangeCandidates(s);
	const windows = rangeWindows(days).reverse();
	if (days.length < windows.length * RANGE_PAYS + 1) return none;
	const wanted = new Set(days);
	const fromRange = new Map<string, { json: unknown; built: Built }>();
	const read: Window[] = [];
	// A 429 drops the range at once: the walk's own reads wait it out.
	const once: Pacing = { ...p, maxRetryAfterMs: -1 };
	for (const window of windows) {
		await p.sleep(p.requestDelayMs);
		const outcome = await fetchJson(ctx.page, summaryRangePath(window), once, {
			refreshed: true,
		});
		if (!outcome.ok) return none;
		const answer = summaryRangeDays(outcome.json, window);
		if (!answer) return none;
		read.push(window);
		let standsIn = 0;
		for (const [day, json] of answer) {
			const built = dailySummary(day, json);
			// A day that does not build a record from the range is read on its own.
			if (wanted.has(day) && built.kind === "record") {
				fromRange.set(day, { json, built });
				standsIn += 1;
			}
		}
		if (
			read.length === 1 &&
			!METRICS.every((metric) =>
				[...fromRange.values()].some(({ built }) => holds(built, metric)),
			)
		) {
			return none;
		}
		if (standsIn < RANGE_PAYS) break;
	}
	const checks = checkDays(read, fromRange);
	const known = new Map<string, unknown>();
	for (const day of checks) {
		await p.sleep(p.requestDelayMs);
		const outcome = await fetchJson(
			ctx.page,
			dayPath("daily_summaries", day),
			p,
			run,
		);
		// What the checks read so far stays read; the walk reads every other day on its own.
		if (!outcome.ok) return known;
		known.set(day, outcome.json);
		const own: Built =
			outcome.json === null
				? { kind: "empty" }
				: dailySummary(day, outcome.json);
		const range = fromRange.get(day);
		if (!range || !sameBuilt(own, range.built)) return known;
	}
	for (const [day, { json }] of fromRange) {
		if (!known.has(day)) known.set(day, json);
	}
	return known;
}

/** One request per day, each segment oldest first, at most maxDaysPerRun; kept days until maxRetryDaysPerRun of them still do not read. */
async function walkDays(s: StreamRun, stream: DayStream): Promise<Walk> {
	const { ctx, p, run, plan } = s;
	const walk = walkFrom();
	const known =
		stream === "daily_summaries"
			? await summaryDays(s)
			: new Map<string, unknown>();
	for (let i = 0; i < plan.segments.length; i += 1) {
		const segment = plan.segments[i] as Segment;
		for (let day = segment.from; day <= segment.to; day = addDays(day, 1)) {
			if (spent(walk, segment, p.maxDaysPerRun, p.maxRetryDaysPerRun)) {
				return walk;
			}
			let outcome: Outcome;
			if (known.has(day)) {
				// Read already, by the range or a check.
				outcome = { ok: true, json: known.get(day) };
				known.delete(day);
			} else {
				// Before each request, never after a stream's last.
				await p.sleep(p.requestDelayMs);
				outcome = await fetchJson(ctx.page, dayPath(stream, day), p, run);
			}
			if (!outcome.ok) {
				walk.failure = outcome;
				return walk;
			}
			walk.days += 1;
			const built: Built =
				outcome.json === null
					? { kind: "empty" }
					: dayRecord(stream, day, outcome.json);
			const unreadable = await deliver(ctx, stream, built, s.range);
			if (unreadable) walk.unreadable += 1;
			tally(walk, segment, unreadable);
			// An unreadable day advances too: PROGRESS counts it, and the retry list keeps it.
			mark(plan.cursor, { from: day, to: day }, unreadable, plan.held);
			advance(plan.cursor, segment, day);
		}
		if (segment.kind === "history") {
			const next = finishHistoryChunk(plan.cursor, segment);
			if (next) plan.segments.splice(i + 1, 0, next);
		}
	}
	// Every kept day was read again: the next run starts from the oldest.
	delete plan.cursor.retry_next;
	walk.complete = true;
	return walk;
}

/** A span cut by day into its older and newer halves; of an odd number of days, the newer holds one more. */
function halves(span: Window): [Window, Window] {
	const end = addDays(span.from, Math.floor(spanDays(span) / 2) - 1);
	return [
		{ from: span.from, to: end },
		{ from: addDays(end, 1), to: span.to },
	];
}

const unreadableWindow = (message: string): Failure => ({
	ok: false,
	reason: "source_unreadable",
	message,
});

type WindowPage = { rows: unknown[] } | { failure: Failure };

/**
 * A saturated day cannot be split further. Buffer the offset walk before
 * delivering any of this day: a repeated id means rows shifted (or an offset
 * was ignored), so discard the attempt and restart this same day once.
 * A short/empty page terminates the observed walk. With no snapshot token,
 * a shift that leaves no overlapping ids cannot be detected by offset reads.
 */
async function readActivityDay(
	first: unknown[],
	fetchPage: (start: number) => Promise<WindowPage>,
): Promise<WindowPage> {
	let page = first;
	for (let attempt = 0; attempt < 2; attempt += 1) {
		const seen = new Set<string>();
		const rows: unknown[] = [];
		for (let offset = 0; ; offset += PAGE_SIZE) {
			let newIds = 0;
			let repeated = false;
			for (const row of page) {
				const id = row !== null && typeof row === "object" && "activityId" in row
					? activityId(row.activityId)
					: null;
				// An invalid id is still a row: the existing parser counts it
				// unreadable. It cannot prove that a full page made progress.
				if (id === null) continue;
				if (seen.has(id)) {
					repeated = true;
					break;
				}
				seen.add(id);
				newIds += 1;
			}
			if (repeated || page.length > PAGE_SIZE || (page.length === PAGE_SIZE && newIds === 0)) break;
			rows.push(...page);
			if (page.length < PAGE_SIZE) return { rows };
			const next = await fetchPage(offset + PAGE_SIZE);
			if ("failure" in next) return next;
			page = next.rows;
		}
		if (attempt === 0) {
			const retry = await fetchPage(0);
			if ("failure" in retry) return retry;
			page = retry.rows;
		}
	}
	return { failure: unreadableWindow("One day's activity pages did not settle after a restart.") };
}

/**
 * One window's rows, delivered piece by piece as each answer arrives. Sleep and HRV answer a window
 * in one request. Activities come newest first, at most PAGE_SIZE to a request: an answer that full
 * may have left some out, so none of it is delivered, and its piece is read again as two halves by
 * day, older first. Full single days are walked by offset with a shared request budget; only a
 * settled day is delivered. An activity synced into a piece after its read can be read by the next
 * run, which re-reads from four weeks before this run's day (RANGE_OVERLAP_DAYS).
 */
async function readWindow(
	s: StreamRun,
	stream: RangeStream,
	window: Window,
): Promise<{ failure: Failure | null; unreadable: number; rows: number }> {
	const { ctx, p, run } = s;
	let unreadable = 0;
	let delivered = 0;
	let requests = 0;
	const fetchPiece = async (piece: Window, start = 0, pagingDay = false): Promise<WindowPage> => {
		if (requests >= p.maxRequestsPerWindow) {
			return { failure: unreadableWindow(pagingDay
				? "Reading one day of activities reached the request limit for this window."
				: "Reading a window of activities took more requests than one window is allowed.") };
		}
		requests += 1;
		await p.sleep(p.requestDelayMs);
		const outcome = await fetchJson(ctx.page, windowPath(stream, piece, start), p, run);
		if (!outcome.ok) return { failure: outcome };
		const rows = windowRows(stream, outcome.json);
		return rows === null
			? { failure: unreadableWindow("A window's answer was not in the shape expected.") }
			: { rows };
	};
	/** The pieces still to read, the next one first. */
	const pieces: Window[] = [window];
	while (pieces.length > 0) {
		const piece = pieces.shift() as Window;
		const result = await fetchPiece(piece);
		if ("failure" in result) return { failure: result.failure, unreadable, rows: delivered };
		let { rows } = result;
		if (stream === "activities" && rows.length >= PAGE_SIZE) {
			if (piece.from !== piece.to) {
				pieces.unshift(...halves(piece));
				continue;
			}
			const day = await readActivityDay(rows, start => fetchPiece(piece, start, true));
			if ("failure" in day) return { failure: day.failure, unreadable, rows: delivered };
			rows = day.rows;
		}
		delivered += rows.length;
		for (const row of rows) {
			// Held to the piece asked for: a row dated outside it is unreadable.
			const built = rowRecord(stream, row, piece);
			if (await deliver(ctx, stream, built, s.range)) unreadable += 1;
		}
	}
	return { failure: null, unreadable, rows: delivered };
}

/**
 * Windows of up to WINDOW_DAYS, each segment oldest first, at most maxWindowsPerRun; kept windows
 * until maxRetryWindowsPerRun of them still do not read cleanly. A window read in full, every piece
 * of it, moves the cursor over each of its days, and with any row unreadable joins the retry list
 * whole.
 */
async function walkWindows(s: StreamRun, stream: RangeStream): Promise<Walk> {
	const { p, plan } = s;
	const walk = walkFrom();
	for (let i = 0; i < plan.segments.length; i += 1) {
		const segment = plan.segments[i] as Segment;
		for (let from = segment.from; from <= segment.to; ) {
			if (spent(walk, segment, p.maxWindowsPerRun, p.maxRetryWindowsPerRun)) {
				return walk;
			}
			const end = addDays(from, WINDOW_DAYS - 1);
			const window = { from, to: end < segment.to ? end : segment.to };
			const read = await readWindow(s, stream, window);
			walk.unreadable += read.unreadable;
			if (read.failure) {
				walk.failure = read.failure;
				return walk;
			}
			const keep = read.unreadable > 0;
			tally(walk, segment, keep);
			mark(plan.cursor, window, keep, plan.held);
			for (let day = window.from; day <= window.to; day = addDays(day, 1)) {
				advance(plan.cursor, segment, day);
			}
			from = addDays(window.to, 1);
		}
		if (segment.kind === "history") {
			const next = finishHistoryChunk(plan.cursor, segment);
			if (next) plan.segments.splice(i + 1, 0, next);
		}
	}
	// Every kept window was read again: the next run starts from the oldest.
	delete plan.cursor.retry_next;
	walk.complete = true;
	return walk;
}

// Half the turns are recent (the three older four-week windows); one
// quarter revisit the rest of the last year, one quarter a single pass
// through the deeper years. Once deep is done, only the last year repeats.
const REPLAY_TURNS = ["recent","year","recent","deep"] as const;
const earlierDay = (a: string, b: string) => a < b ? a : b;
const laterDay = (a: string, b: string) => a > b ? a : b;

/** One optional request, after all regular streams. Record only successful
 * pieces; failed reads neither fail the regular stream nor advance the round.
 * No retry/reload or pagination in this lane: even a full page costs one GET. */
async function replayActivities(s: StreamRun, grant: DayRange): Promise<void> {
	const {ctx,p,plan,today} = s;
	const forward = plan.segments.find(segment=>segment.kind==="forward");
	if(!forward) return;
	const lower = laterDay(HISTORY_FLOOR, grant.since ?? HISTORY_FLOOR);
	const upper = earlierDay(addDays(forward.from,-1), grant.until ? addDays(grant.until,-1) : today);
	if(upper < lower) return;
	const round = plan.cursor.activity_replay ?? { turn:0 };
	// A pending piece must still lie within the current grant and older than
	// the normal window, even when the person's time window changed.
	if(round.pending) {
		const from=laterDay(round.pending.from,lower), to=earlierDay(round.pending.to,upper);
		if(from>to) delete round.pending;
		else round.pending={...round.pending,from,to};
	}
	for(let i=0; !round.pending && i<REPLAY_TURNS.length; i++) {
		const tier=REPLAY_TURNS[round.turn]!;
		if(tier==="deep"&&round.deep_done) {
			const [failed,...rest]=round.deep_failed??[];
			if(failed) {
				round.pending={...failed,days:WINDOW_DAYS,again:true};
				if(rest.length>0) round.deep_failed=rest;
				else delete round.deep_failed;
				break;
			}
			round.turn=(round.turn+1)%REPLAY_TURNS.length;
			continue;
		}
		const tierLower=tier==="recent"?addDays(today,-112):tier==="year"?addDays(today,-364):HISTORY_FLOOR;
		const tierUpper=tier==="recent"?upper:tier==="year"?addDays(today,-113):addDays(today,-365);
		const first=laterDay(lower,tierLower), last=earlierDay(upper,tierUpper);
		if(first>last) {
			round.turn=(round.turn+1)%REPLAY_TURNS.length;
			continue;
		}
		const saved=round[tier];
		const to=saved!==undefined&&saved>=first?earlierDay(saved,last):last;
		round.pending={from:laterDay(first,addDays(to,1-WINDOW_DAYS)),to,days:WINDOW_DAYS};
	}
	if(!round.pending) return;
	// Persist the pending span before interpreting the response; an unread
	// window is retried at the same place on the next ordinary run.
	plan.cursor.activity_replay=round;
	const pending=round.pending;
	const tries=(pending.tries??0)+1;
	const piece={from:laterDay(pending.from,addDays(pending.to,1-pending.days)),to:pending.to};
	// A kept window that was read again here and is settled now: do not read it
	// twice in one sync. One that stays kept must not hold the round.
	if(plan.segments.some(segment=>intersects(segment,piece))&&
		!plan.cursor.retry?.some(span=>intersects(span,piece))) return;
	await p.sleep(p.requestDelayMs);
	const answer=classify(await pageFetch(ctx.page,windowPath("activities",piece)));
	if(!answer.ok&&stopsRequests(answer)) return;
	const rows=answer.ok?windowRows("activities",answer.json):null;
	if(rows!==null&&rows.length>=PAGE_SIZE&&piece.from<piece.to) {
		// A full answer may omit rows. Shrink the next request and retain the
		// whole unread remainder.
		pending.days=Math.max(1,Math.floor(spanDays(piece)/2));
		return;
	}
	// The same place is tried twice. After that, and at a single day that holds
	// more than one page, the round goes on: a place that never answers must not
	// hide the late activities of all others. The next round comes back to it, and
	// the single pass through the deeper years remembers it.
	pending.tries=tries;
	if(rows===null&&tries<2) return;
	const remember=()=>{
		if(REPLAY_TURNS[round.turn]==="deep") round.deep_failed=[...(round.deep_failed??[]),piece];
	};
	if(rows===null) remember();
	// A row that cannot be read must not hold the round at this window either.
	// The single pass through the deeper years remembers its place too, or the
	// activity would never be asked for again.
	try {
		let unreadable=false;
		for(const row of rows??[])
			if(await deliver(ctx,"activities",rowRecord("activities",row,piece),s.range)) unreadable=true;
		if(unreadable) remember();
	} catch(error) {
		if(tries>=2) {
			remember();
			goOn(round,pending,piece,lower);
		}
		throw error;
	}
	goOn(round,pending,piece,lower);
}

/** Moves the round to the place below `piece`. */
function goOn(round: ActivityReplay, pending: Window & { again?: true }, piece: Window, lower: string): void {
	const next=addDays(piece.from,-1);
	if(next>=pending.from) {
		round.pending={from:pending.from,to:next,days:WINDOW_DAYS,...(pending.again?{again:true}:{})};
		return;
	}
	const tier=REPLAY_TURNS[round.turn]!;
	if(pending.again) {
		// Read again after the single pass, which stays done.
	} else if(tier==="deep"&&next<lower) {
		round.deep_done=true;
		delete round.deep;
	} else round[tier]=next;
	round.turn=(round.turn+1)%REPLAY_TURNS.length;
	delete round.pending;
}

/** Garmin wants a new sign-in or fewer requests: no optional request then. */
const stopsRequests = (failure: Failure): boolean =>
	failure.reason === "sign_in_required" || "retryAfterMs" in failure;

const isDayStream = (stream: Stream): stream is DayStream =>
	stream === "daily_summaries" ||
	stream === "training_status" ||
	stream === "heart_rate";

/**
 * Reads each requested stream in turn, from one page that stays on the app. The settings read
 * comes first, the only read that may navigate, and gives the owner's today. Each stream ends with
 * its counts (records unreadable, days let go), any skip and its cursor; a lost sign-in skips every
 * stream after it.
 */
export async function collectGarminBrowser(
	ctx: GarminCollectContext,
	pacing: Partial<Pacing> = {},
	now = new Date(),
): Promise<void> {
	const p = { ...PACING, ...pacing };
	const streams = STREAMS.filter((stream) => ctx.requested.has(stream));
	if (streams.length === 0) return;
	const run: Run = { refreshed: false };
	const settings = await fetchJson(ctx.page, PROBE_PATH, p, run, readOnOrigin);
	const today = localDay(
		now,
		settings.ok ? siteTimeZone(settings.json) : undefined,
	);
	// A failure every later stream shares.
	let stop: Failure | null = settings.ok ? null : settings;
	let activityState: ((replay:boolean)=>Promise<void>) | undefined;
	let noMoreRequests = stop !== null;
	const readStreams = async () => { for (const stream of streams) {
		const range = ctx.requested.get(stream)?.time_range;
		const grant=grantDays(stream,range);
		const prior=readCursor(ctx.state[stream]);
		// Fingerprints describe a delivery under this selection, not authority
		// to omit fields/records under a different one. Re-emit ordinary reads
		// on a changed selection, just as before the rolling round.
		const fingerprintScope=stream==="activities"?recordFingerprint({...ctx.requested.get(stream)}):undefined;
		const oldScope=(ctx.state[stream] as {activity_fingerprint_scope?:unknown}|undefined)?.activity_fingerprint_scope;
		const scopeChanged=typeof oldScope==="string"&&oldScope!==fingerprintScope;
		const fingerprints: FingerprintCursor|undefined = stream==="activities"
			? openFingerprintCursor(oldScope===fingerprintScope?ctx.state[stream]:undefined,{
				collectionMode:ctx.collectionMode,
				isRecordSelected:record=>ctx.isRecordSelected?.("activities",record)!==false,
			}):undefined;
		const streamCtx:GarminCollectContext=fingerprints?{...ctx,emitRecord:async(name,record,options)=>{
			if(fingerprints.shouldEmit(record)) await ctx.emitRecord(name,record,options);
		}}:ctx;
		const plan = planDays(
			prior,
			today,
			grant,
			ctx.collectionMode === "full_refresh",
			OVERLAP[stream],
		);
		if(stream==="activities"&&scopeChanged) delete plan.cursor.activity_replay;
		const s: StreamRun = { ctx:streamCtx, p, run, range, plan, today };
		const walk: Walk = stop
			? walkFrom(stop)
			: isDayStream(stream)
				? await walkDays(s, stream)
				: await walkWindows(s, stream);
		const dropped = settle(plan.cursor);
		// Counts, never an id, a date or a value.
		if (walk.unreadable > 0) {
			await ctx.emit({
				type: "PROGRESS",
				stream,
				count: walk.unreadable,
				message: `${walk.unreadable} record(s) unreadable.`,
			});
		}
		if (dropped > 0) {
			await ctx.emit({
				type: "PROGRESS",
				stream,
				count: dropped,
				message: `${dropped} day(s) of unreadable records could not be kept for another try.`,
			});
		}
		// Only after the stream read every day it planned, and none of the history walk is held out of
		// reach by the grant's until: a failed, deferred or capped read proves no boundary.
		if (COVERAGE_STREAMS.has(stream) && walk.complete && !plan.historyHeld) {
			await ctx.emit(
				buildDetailCoverageMessage({
					stream,
					stateStream: stream,
					requiredKeys: [],
					hydratedKeys: [],
					considered: walk.days,
					covered: walk.days - walk.unreadable,
				}),
			);
		}
		const saved = walk.progressed > 0 || !walk.failure;
		if (walk.failure) {
			const { reason, message } = walk.failure;
			await ctx.emit({
				type: "SKIP_RESULT",
				stream,
				reason: SKIP_REASON[reason],
				recovery_hint: hintFor(reason),
				message,
				// The saved cursor still names every day not read. Without this word the app would
				// drop it, and read the same days again on every run.
				...(saved
					? {
							continuation: {
								boundary: "days",
								considered: walk.clean + 1,
								covered: walk.clean,
								owner: "runtime" as const,
								remaining: true as const,
								slice_start: 0,
								slice_end: walk.clean,
							},
						}
					: {}),
			});
		} else if (walk.deferred) {
			await ctx.emit(
				moreToCome({
					stream,
					reason: "garmin_browser_history_deferred",
					message:
						"Read as much as one run allows; the next run continues from the saved day.",
					boundary: "days",
					positionSaved: true,
					read: walk.clean,
				}),
			);
		}
		if (saved) {
			const delivered=()=>fingerprints?.size()?{fingerprints:fingerprints.toState()}:{};
			const save=(known=delivered())=>ctx.emit({type:"STATE",stream,cursor:{...plan.cursor,
				...(fingerprints?{activity_fingerprint_scope:fingerprintScope,...known}:{}),
			}});
			// A bounded grant has no history_exhausted marker; its completed
			// forward/backfill walk is equivalent for the days it contains.
			const boundedComplete=grant.since!==undefined&&prior.floor!==undefined&&prior.next_day!==undefined&&
				prior.floor<=grant.since&&prior.next_day>=earlierDay(today,grant.until??today)&&
				plan.cursor.floor!==undefined&&plan.cursor.floor<=grant.since;
			const previouslyComplete=prior.history_exhausted===true&&plan.cursor.history_exhausted===true||boundedComplete;
			if(stream==="activities"&&ctx.collectionMode!=="full_refresh"&&!scopeChanged&&previouslyComplete&&walk.complete&&
				!walk.failure&&!walk.deferred&&!plan.historyHeld) {
				// No activity extra request can consume another stream's ordinary
				// budget; save the single activity STATE after its optional read.
				activityState=async(replay)=>{
					// If a record of the optional read is not taken, the position still
					// names what the ordinary read delivered, and counts the try.
					const known=structuredClone(delivered());
					try {
						if(replay&&!noMoreRequests) await replayActivities(s,grant);
					} catch(error) {
						await save(known);
						throw error;
					}
					await save();
				};
			} else await save();
		}
		if (walk.failure&&stopsRequests(walk.failure)) noMoreRequests=true;
		if (walk.failure?.reason === "sign_in_required") stop = walk.failure;
	}
	};
	try {
		await readStreams();
	} catch (error) {
		// Another stream stopped the sync: what the activities read is still saved.
		await activityState?.(false).catch((): undefined => undefined);
		throw error;
	}
	await activityState?.(true);
}

if (isMainModule(import.meta.url)) {
	runConnector({
		name: "garmin_browser",
		validateRecord,
		// = connector_key (authoring.md, Naming): the runtime keys the host-browser variable by it.
		browser: { profileName: "garmin-browser" },
		probeSession: ({ page }) => probeSession(page),
		probeSessionIsAuthoritative: true,
		ensureSession,
		collect: (ctx: BrowserCollectContext) => collectGarminBrowser(ctx),
	});
}
