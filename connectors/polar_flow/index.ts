#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Polar Flow's browser-session profile. The owner signs in to flow.polar.com by hand in the
 * runtime's browser (Polar's sign-in lives on auth.polar.com: e-mail and password, no captcha or
 * second factor on the form as of November 2026). Collection then reads the JSON the web app itself
 * loads, from inside a flow.polar.com page, with the page's cookies: the profile, the training
 * history, each session's analysis summary and its heart rate samples (from the analysis details,
 * cut down to the heart rate series inside the page), the 24/7 activity timeline, the sleep report
 * (served from sleep-api.flow.polar.com, which allows the flow.polar.com origin with credentials)
 * and Nightly Recharge. No credential reaches this code, and the session cookie never leaves the
 * page. Every request is a read; the one POST (`/api/training/history`) is how the web app itself
 * lists sessions.
 *
 * Reachability: exempt from the unauthenticated reachability probe. Every endpoint here answers
 * 401 without the owner's session; there is no public endpoint to probe.
 */

import { isMainModule } from "@pdpp/connector-protocol";
import type { Page } from "playwright";
import { manualBrowserLogin } from "../../packages/polyfill-connectors/src/browser-handoff.ts";
import {
	type BrowserCollectContext,
	type EnsureSessionArgs,
	politeDelay,
	type RecordData,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { moreToCome } from "../../packages/polyfill-connectors/src/more-to-come.ts";
import {
	activityDays,
	type Built,
	dailyActivityRecord,
	type HeartRateSeries,
	heartRateSamples,
	isDay,
	localTime,
	nightlyRechargeRecord,
	nightlyRows,
	parseTrainingRow,
	parseTrainingSummary,
	profileRecord,
	recordedHeartRate,
	rowDate,
	sleepRecord,
	sleepRows,
	trainingHistoryRows,
	trainingSessionRecord,
	userId,
	utcOffset,
	type Window,
} from "./parsers.ts";
import {
	STREAMS,
	type Stream,
	type TrainingHistoryRow,
	type TrainingSummaryResponse,
	validateRecord,
} from "./schemas.ts";

export { STREAMS };
export const ORIGIN = "https://flow.polar.com";
export const SLEEP_ORIGIN = "https://sleep-api.flow.polar.com";
export const SIGN_IN_ORIGIN = "https://auth.polar.com";
/** The diary: signed in, the web app; signed out, Flow sends the page to its landing page. */
export const APP_URL = `${ORIGIN}/diary`;
/** Flow's sign-in entry: its button goes on to auth.polar.com and back. */
export const LOGIN_URL = `${ORIGIN}/login`;
/** The owner's profile: cheap, authenticated JSON, 401 signed out; gives the user id and UTC offset. */
export const PROBE_PATH = "/api/account/users/current/user";

type RangeStream = Exclude<Stream, "profile">;

/**
 * The oldest day a stream walks back to. 2011-01-01 is the connector's assumption for Polar
 * Flow's launch: no account history is expected before it, so the walk stops there rather than
 * asking Polar for empty years without end. A grant starting later stops at the grant instead.
 */
export const HISTORY_FLOOR = "2011-01-01";

/**
 * Per stream: the days one request covers, the recent days a first run reads before it starts on
 * older history, the days re-read each run, and the windows one run may read in all.
 */
export interface StreamPlan {
	windowDays: number;
	recentDays: number;
	overlapDays: number;
	maxWindowsPerRun: number;
}
/**
 * Days can reach Polar Flow late, when a device that stored them syncs. Each run reads this many
 * days before its position again to find them. It is a margin, not a known limit: Polar's watch
 * manuals give no number of days. 21 is the largest number it publishes for any device (Polar
 * Active: "There is room for 21 days in the diary",
 * https://support.polar.com/e_manuals/Active/Polar_Active_user_manual_English/ch03.html; the Loop
 * manual says 12). One more day covers the day that was under way at the last run.
 */
const OVERLAP_DAYS = 21 + 1;
export const PLANS: Record<RangeStream, StreamPlan> = {
	// The web app's training list asks for a month at a time.
	training_sessions: {
		windowDays: 31,
		recentDays: 730,
		overlapDays: OVERLAP_DAYS,
		maxWindowsPerRun: 40,
	},
	// loadFour answers [day-2, day+1]: four days per request.
	daily_activity: {
		windowDays: 4,
		recentDays: 90,
		overlapDays: OVERLAP_DAYS,
		maxWindowsPerRun: 100,
	},
	// The sleep report answers 30 to 365 days per request.
	sleep: {
		windowDays: 365,
		recentDays: 365,
		overlapDays: OVERLAP_DAYS,
		maxWindowsPerRun: 5,
	},
	nightly_recharge: {
		windowDays: 28,
		recentDays: 365,
		overlapDays: OVERLAP_DAYS,
		maxWindowsPerRun: 20,
	},
};
/** The sleep report refuses a window shorter than this many days (from to `to`). */
export const SLEEP_MIN_SPAN_DAYS = 30;
/** loadFour's downsampling cap; Flow's own UI sends 200, and very small values answer 500. */
export const MAX_SAMPLE_COUNT = 200;

export interface Pacing {
	requestDelayMs: number;
	maxRetryAfterMs: number;
	sleep: (ms: number) => Promise<void>;
	/** How long one run may spend reading heart rate samples; past it, sessions ship without them. */
	heartRateBudgetMs?: number;
	now?: () => number;
}
export const PACING: Pacing = {
	requestDelayMs: 1000,
	maxRetryAfterMs: 60_000,
	sleep: politeDelay,
};
/** One run's heart rate work is bounded; owed sessions are retried from checkpoint. */
export const HEART_RATE_BUDGET_MS = 4 * 60_000;
const RATE_LIMIT_RETRIES = 2;
const RATE_LIMIT_FALLBACK_MS = 30_000;
const DAY_MS = 86_400_000;

// ── Requests: GETs and the training-history POST, none carrying a credential ──
export interface PolarRequest {
	/** A flow.polar.com path, or a full sleep-api.flow.polar.com URL. */
	url: string;
	method: "GET" | "POST";
	body?: string;
	/**
	 * "heart_rate": the page keeps only the session id, each exercise's start time and its
	 * HEART_RATE series from a 200 JSON answer, and hands over that. The rest of the analysis
	 * details (GPS fixes, the other series: about 500 KB for an hour) never leaves the page.
	 */
	pick?: "heart_rate";
}

export const addDays = (day: string, n: number): string =>
	new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS)
		.toISOString()
		.slice(0, 10);

/** The web app's training list: a POST with the owner's id and an inclusive day range. */
export function trainingHistoryRequest(
	user: number,
	window: Window,
): PolarRequest {
	return {
		url: "/api/training/history",
		method: "POST",
		body: JSON.stringify({
			userId: user,
			fromDate: window.from,
			toDate: window.to,
		}),
	};
}

export function trainingSummaryRequest(id: number): PolarRequest {
	return { url: `/api/training/analysis/${id}/summary`, method: "GET" };
}

/** The analysis page's chart data: per-exercise series at 1 Hz; only heart rate is kept. */
export function trainingDetailsRequest(id: number): PolarRequest {
	return {
		url: `/api/training/analysis/${id}/details`,
		method: "GET",
		pick: "heart_rate",
	};
}

/**
 * loadFour answers [day-2, day+1]: asked for the window's third day, it answers the window. The
 * day asked is never past `today`, as the web app never asks for one; [today-2, today+1] still
 * covers a short last window that ends today.
 */
export function activityRequest(window: Window, today?: string): PolarRequest {
	const third = addDays(window.from, 2);
	const day = today !== undefined && third > today ? today : third;
	return {
		url: `/api/activity-timeline/loadFour?day=${day}&maxSampleCount=${MAX_SAMPLE_COUNT}`,
		method: "GET",
	};
}

/** Widened back to the report's 30-day floor when the window is shorter; rows outside it are dropped. */
export function sleepRequest(window: Window): PolarRequest {
	const floor = addDays(window.to, -SLEEP_MIN_SPAN_DAYS);
	const from = window.from < floor ? window.from : floor;
	return {
		url: `${SLEEP_ORIGIN}/api/sleep/report?from=${from}&to=${window.to}`,
		method: "GET",
	};
}

export function nightlyRequest(window: Window): PolarRequest {
	return {
		url: `/api/nightly-recovery/${window.from}/${window.to}`,
		method: "GET",
	};
}

// ── In-page fetch: self-contained, origin-checked, bounded, never throws ──
export type PageFetch =
	| { kind: "wrong_origin"; origin: string }
	| { kind: "network_error"; message: string }
	| {
			kind: "response";
			status: number;
			contentType: string;
			retryAfter: string | null;
			body: string;
	  };

/** Reads one request from a flow.polar.com page with the page's cookies. */
export async function pageFetch(
	page: Pick<Page, "evaluate">,
	request: PolarRequest,
): Promise<PageFetch> {
	try {
		const result = await page.evaluate(
			async ({ origin, request }) => {
				if (location.origin !== origin) {
					return { kind: "wrong_origin", origin: location.origin };
				}
				const controller = new AbortController();
				const timer = setTimeout(() => controller.abort(), 30_000);
				const headers: Record<string, string> = {
					accept: "application/json",
					// Flow's CSRF guard and the sleep API both require it, as the web app sends it.
					"x-requested-with": "XMLHttpRequest",
				};
				if (request.body !== undefined) {
					headers["content-type"] = "application/json";
				}
				try {
					const res = await fetch(request.url, {
						method: request.method,
						credentials: "include",
						headers,
						body: request.body ?? null,
						signal: controller.signal,
					});
					let body = await res.text();
					if (request.pick === "heart_rate" && res.status === 200) {
						// No named helpers here: the function is serialised into the page, where a
						// bundler's name-keeping wrapper would not exist.
						try {
							const details = JSON.parse(body) as Record<
								string,
								unknown
							> | null;
							const picked: Record<string, unknown> = { id: details?.id };
							for (const [part, key] of [
								["exercises", "startTime"],
								["samples", "HEART_RATE"],
							] as const) {
								const value = details?.[part];
								// A map keeps only `key` of each entry; anything else passes as is,
								// for the boundary parse to refuse.
								picked[part] =
									typeof value === "object" &&
									value !== null &&
									!Array.isArray(value)
										? Object.fromEntries(
												Object.entries(value).map(([id, entry]) => [
													id,
													typeof entry === "object" && entry !== null
														? {
																[key]:
																	(entry as Record<string, unknown>)[key] ??
																	null,
															}
														: entry,
												]),
											)
										: value;
							}
							body = JSON.stringify(picked);
						} catch {
							// Not JSON: handed over as is, and classified as unreadable.
						}
					}
					return {
						kind: "response",
						status: res.status,
						contentType: res.headers.get("content-type") ?? "",
						retryAfter: res.headers.get("retry-after"),
						body,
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
			{ origin: ORIGIN, request },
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

/** A run's first read: off flow.polar.com (about:blank, auth.polar.com), go to the app once and read again. */
async function readOnOrigin(
	page: Pick<Page, "evaluate" | "goto">,
	request: PolarRequest,
): Promise<PageFetch> {
	const first = await pageFetch(page, request);
	if (first.kind !== "wrong_origin") return first;
	await page
		.goto(APP_URL, { waitUntil: "domcontentloaded", timeout: 30_000 })
		.catch((): undefined => undefined);
	return pageFetch(page, request);
}

const PROBE: PolarRequest = { url: PROBE_PATH, method: "GET" };

/**
 * A signed-in answer: 200 JSON from the profile API. A 401 or the landing page is not. Whether the
 * profile holds a usable user id is collection's question: a changed profile shape then fails the
 * run as unreadable instead of sending a signed-in owner to a sign-in that can never pass.
 */
function isLive(r: PageFetch): boolean {
	if (r.kind !== "response" || r.status !== 200 || !/json/i.test(r.contentType))
		return false;
	try {
		const json = JSON.parse(r.body) as unknown;
		return typeof json === "object" && json !== null;
	} catch {
		return false;
	}
}

// ── Probes and sign-in ─────────────────────────────────────────────────────
/** Readiness: never navigates, because it polls the page the owner is typing into. */
export async function probeOnPage(
	page: Pick<Page, "evaluate">,
): Promise<boolean> {
	return isLive(await pageFetch(page, PROBE));
}

/**
 * The runtime's first probe: may navigate, because nobody is on the page yet. An API that answers
 * but is unavailable (429, 5xx) is not a signed-out owner: the run goes on to collection, which
 * reports it as an interruption to retry, rather than asking the owner to sign in.
 */
export async function probeSession(
	page: Pick<Page, "evaluate" | "goto">,
): Promise<boolean> {
	const r = await readOnOrigin(page, PROBE);
	return (
		isLive(r) ||
		(r.kind === "response" && (r.status === 429 || r.status >= 500))
	);
}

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
 * Signed out: open Flow's sign-in page. The page is read a few times without navigating, in case
 * a remembered session comes back, and only then is the owner asked to sign in. The owner signs in
 * on auth.polar.com, which returns to flow.polar.com; readiness polls only from there.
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
		await checkpoint("sign-in-page");
		await page.goto(LOGIN_URL, {
			waitUntil: "domcontentloaded",
			timeout: 60_000,
		});
		await checkpoint("sign-in-settle");
		for (let attempt = 1; attempt <= settle.attempts; attempt += 1) {
			if (await probeOnPage(page)) return;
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
				"Sign in to Polar Flow in the secure browser. The import continues on its own once you are signed in.",
			probe: async () => isLive(await readOnOrigin(page, PROBE)),
			readinessProbe: probeOnPage,
			readinessProbeOnHandoffPage: true,
			timeoutSeconds: 30 * 60,
		});
		if (!ready) throw new Error("polar_flow_session_dead");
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
export type Failure = {
	ok: false;
	reason: Reason;
	message: string;
	retryAfterMs?: number;
};
/** `json` is null for Flow's 404 "nothing in this range" (Nightly Recharge). */
export type Outcome = { ok: true; json: unknown; status: number } | Failure;

const signIn = (message: string): Failure => ({
	ok: false,
	reason: "sign_in_required",
	message,
});

function retryAfterMs(header: string | null, now: number): number {
	const value = header?.trim() ?? "";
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

/**
 * One answer, classified. `notFoundIsEmpty` is for the reads where Flow answers 404 for a range or
 * a session it holds nothing for; elsewhere a 404 means the endpoint moved. "not_html" takes only
 * a bare 404 as empty: an HTML 404 page is the answer for a path Flow does not know.
 */
export type NotFound = boolean | "not_html";
export function classify(
	r: PageFetch,
	notFoundIsEmpty: NotFound = false,
	now = Date.now(),
): Outcome {
	if (r.kind === "wrong_origin") {
		return r.origin === SIGN_IN_ORIGIN
			? signIn("Polar Flow asked for sign-in.")
			: {
					ok: false,
					reason: "collection_interrupted",
					message: "Not read (wrong_origin).",
				};
	}
	if (r.kind === "network_error") {
		return {
			ok: false,
			reason: "collection_interrupted",
			message: "Not read (network_error).",
		};
	}
	if (r.status === 401)
		return signIn("Polar Flow asked for sign-in (HTTP 401).");
	if (r.status === 403)
		return signIn("Polar Flow refused the session (HTTP 403).");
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
	if (
		r.status === 404 &&
		(notFoundIsEmpty === true ||
			(notFoundIsEmpty === "not_html" && !/html/i.test(r.contentType)))
	) {
		return { ok: true, json: null, status: 404 };
	}
	if (r.status === 200 && /json/i.test(r.contentType)) {
		try {
			return { ok: true, json: JSON.parse(r.body) as unknown, status: 200 };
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

type Reader = (
	page: Pick<Page, "evaluate" | "goto">,
	request: PolarRequest,
) => Promise<PageFetch>;

/** One read, classified; a 429 waits Retry-After at most twice, while it is within maxRetryAfterMs. */
async function fetchJson(
	page: Pick<Page, "evaluate" | "goto">,
	request: PolarRequest,
	p: Pacing,
	options: { notFoundIsEmpty?: NotFound; read?: Reader } = {},
): Promise<Outcome> {
	const read = options.read ?? pageFetch;
	for (let waits = 0; ; waits += 1) {
		const outcome = classify(
			await read(page, request),
			options.notFoundIsEmpty ?? false,
		);
		if (outcome.ok) return outcome;
		if (
			outcome.retryAfterMs === undefined ||
			waits >= RATE_LIMIT_RETRIES ||
			outcome.retryAfterMs > p.maxRetryAfterMs
		) {
			return outcome;
		}
		await p.sleep(outcome.retryAfterMs);
	}
}

// ── Days and cursors ───────────────────────────────────────────────────────
/**
 * Owner-local days, YYYY-MM-DD: `next_day` is the first recent day not yet read in full, `floor`
 * where the contiguous recent read began. Days from `floor` up to `next_day` have been read with
 * every record in them delivered. While older history is still being walked back to
 * `history_floor`, `history_day` is the first of those older days not yet read in full; the days
 * from `history_floor` up to `history_day` have been read, and the gap from `history_day` to
 * `floor` has not. When the walk reaches `floor` the two reads join: `floor` becomes
 * `history_floor` and the history days go away. A cursor saved before the full-history walk has
 * no history days; planDays starts the walk from its `floor`.
 */
type SessionDay = { id: number; day: string };
/** `saved`: an earlier run sent this session whole, so it is not sent again without its samples. */
type HeartRateDebt = SessionDay & { saved?: true };

export interface DayCursor {
	next_day?: string;
	floor?: string;
	history_day?: string;
	history_floor?: string;
	/** The day a run left in place for an unreadable record; the next run retries it once. */
	heart_rate_version?: 1;
	heart_rate_pending?: HeartRateDebt[];
	held_at?: string;
	/** Windows read before that could not be read again, older than the days every run reads again. */
	owed?: Window[];
	/** Training sessions sent whole, of the days the next run reads again. */
	sent?: SessionDay[];
}
/** A cursor a run reads from: both recent days set. */
export interface Cursor {
	next_day: string;
	floor: string;
	history_day?: string;
	history_floor?: string;
	heart_rate_version?: 1;
	heart_rate_pending?: HeartRateDebt[];
	held_at?: string;
	/** Windows read before that could not be read again, older than the days every run reads again. */
	owed?: Window[];
	/** Training sessions sent whole, of the days the next run reads again. */
	sent?: SessionDay[];
}

function sessionDays(value: unknown[]): HeartRateDebt[] {
	const unique = new Map<number, HeartRateDebt>();
	for (const item of value as Array<Partial<HeartRateDebt> | null>) {
		if (
			!item ||
			typeof item !== "object" ||
			typeof item.id !== "number" ||
			!Number.isSafeInteger(item.id) ||
			item.id < 1 ||
			!isDay(item.day)
		)
			continue;
		const { id, day, saved } = item;
		unique.set(id, { id, day, ...(saved === true ? { saved } : {}) });
	}
	return [...unique.values()];
}

export function readCursor(value: unknown): DayCursor {
	if (typeof value !== "object" || value === null) return {};
	const {
		next_day,
		floor,
		history_day,
		history_floor,
		held_at,
		heart_rate_version,
		heart_rate_pending,
		owed,
		sent,
	} = value as Record<string, unknown>;
	if (!isDay(next_day) || !isDay(floor) || floor > next_day) return {};
	const cursor: DayCursor = { next_day, floor };
	if (
		isDay(history_day) &&
		isDay(history_floor) &&
		history_floor <= history_day &&
		history_day < floor
	) {
		cursor.history_day = history_day;
		cursor.history_floor = history_floor;
	}
	if (isDay(held_at)) cursor.held_at = held_at;
	if (heart_rate_version === 1) cursor.heart_rate_version = 1;
	if (Array.isArray(heart_rate_pending))
		cursor.heart_rate_pending = sessionDays(heart_rate_pending);
	if (Array.isArray(sent)) cursor.sent = sessionDays(sent);
	if (Array.isArray(owed)) {
		const valid = owed.filter(
			(w: Partial<Window> | null): w is Window =>
				isDay(w?.from) && isDay(w.to) && w.from <= w.to,
		);
		if (valid.length > 0)
			cursor.owed = valid.map(({ from, to }) => ({ from, to }));
	}
	return cursor;
}

/** A grant in days: `since` inclusive, `until` exclusive. */
export interface DayRange {
	since?: string | undefined;
	until?: string | undefined;
}

const dayPrefix = (value: unknown): string | undefined => {
	const day = typeof value === "string" ? value.slice(0, 10) : undefined;
	return isDay(day) ? day : undefined;
};

export function grantDays(
	range: { since?: string; until?: string } | undefined,
): DayRange {
	return { since: dayPrefix(range?.since), until: dayPrefix(range?.until) };
}

/** The owner's calendar day at `now`, at their UTC offset as Flow holds it; without one, UTC. */
export function localDay(now: Date, offset: string | null): string {
	const match = offset ? /^([+-])(\d{2}):(\d{2})$/.exec(offset) : null;
	const minutePart = Number(match?.[3]);
	const magnitude = Number(match?.[2]) * 60 + minutePart;
	const minutes =
		match && minutePart <= 59 && magnitude <= (match[1] === "-" ? 720 : 840)
			? (match[1] === "-" ? -1 : 1) * magnitude
			: 0;
	return new Date(now.getTime() + minutes * 60_000).toISOString().slice(0, 10);
}

/** One stretch of days a run reads, and which cursor day its windows move ("again" moves none). */
export interface DaySegment extends Window {
	kind: "recent" | "again" | "history";
}

/** The first day the next run reads again. Never before `floor`: older days are the history walk's. */
const readAgainFrom = (
	cursor: Pick<Cursor, "next_day" | "floor">,
	overlapDays = OVERLAP_DAYS,
): string => {
	const from = addDays(cursor.next_day, -overlapDays);
	return from < cursor.floor ? cursor.floor : from;
};

/** Whether the position says this day was read. */
const covers = (cursor: DayCursor, day: string): boolean =>
	(cursor.floor !== undefined &&
		cursor.next_day !== undefined &&
		day >= cursor.floor &&
		day < cursor.next_day) ||
	(cursor.history_floor !== undefined &&
		cursor.history_day !== undefined &&
		day >= cursor.history_floor &&
		day < cursor.history_day);

/** Stretches in day order, with those that meet or overlap made one. */
function joined(stretches: Window[]): Window[] {
	const out: Window[] = [];
	for (const { from, to } of [...stretches].sort((a, b) =>
		a.from < b.from ? -1 : 1,
	)) {
		const last = out.at(-1);
		if (last === undefined || from > addDays(last.to, 1))
			out.push({ from, to });
		else if (to > last.to) last.to = to;
	}
	return out;
}

const inGrant = (w: Window, since: string | undefined, last: string): boolean =>
	(since === undefined || w.from >= since) && w.to <= last;

/**
 * Pure: the cursor this run starts from and the stretches of days it reads, newest stretch
 * first so the newest data is read on every run even while older history is still walking back.
 * The recent stretch reads from `next_day` to today or the grant's `until`. After it, so that an
 * old day Polar refuses cannot keep a new one out, come the days read before: `overlapDays`
 * before `next_day` (Polar scores days late and devices sync late) and the days still owed from
 * runs that could not read them again. The history stretch walks
 * oldest first from `history_day` towards `floor`, back to HISTORY_FLOOR or the grant's `since`,
 * whichever is later; empty windows are read like any other, so a quiet stretch of years never
 * stops the walk. A first run, a full refresh, a grant starting past the cursor, or a cursor
 * ahead of the owner's today starts afresh: the last `recentDays` of the granted range as the
 * recent stretch, everything older as history. A grant that ends before `floor` reads its older
 * days as the history stretch, even ones already read, without moving the recent cursor back.
 */
export function planDays(
	prev: DayCursor,
	today: string,
	grant: DayRange,
	fullRefresh: boolean,
	plan: StreamPlan,
): { cursor: Cursor; segments: DaySegment[] } {
	const { since, until } = grant;
	const historyFloor =
		since !== undefined && since > HISTORY_FLOOR ? since : HISTORY_FLOOR;
	const last = until && addDays(until, -1) < today ? addDays(until, -1) : today;
	const tomorrow = addDays(today, 1);
	const { next_day: next, floor } = prev;
	const fresh =
		fullRefresh ||
		next === undefined ||
		floor === undefined ||
		floor > tomorrow ||
		(since !== undefined && since > next);
	let cursor: Cursor;
	if (fresh) {
		const recentFrom = addDays(last, 1 - plan.recentDays);
		const start = recentFrom > historyFloor ? recentFrom : historyFloor;
		cursor = { next_day: start, floor: start };
		if (historyFloor < start) {
			cursor.history_day = historyFloor;
			cursor.history_floor = historyFloor;
		}
	} else {
		cursor = {
			next_day: next > tomorrow ? tomorrow : next,
			floor,
			...(prev.owed !== undefined ? { owed: prev.owed } : {}),
			...(prev.history_day !== undefined && prev.history_floor !== undefined
				? {
						history_day: prev.history_day,
						history_floor: prev.history_floor,
					}
				: {}),
		};
		// Start the walk back when the grant (or no grant) asks for days before the recent read
		// began. A saved walk resumes at its `history_day`; it restarts only when the grant now
		// reaches before the walk's own floor, or begins after the day the walk had reached (those
		// earlier days are not asked for). A grant starting at or after `floor` asks for no older
		// days, so an unfinished walk is left saved for a later, wider run.
		if (historyFloor < floor) {
			if (
				cursor.history_day === undefined ||
				cursor.history_floor === undefined ||
				historyFloor < cursor.history_floor ||
				historyFloor > cursor.history_day
			) {
				cursor.history_day = historyFloor;
				cursor.history_floor = historyFloor;
			}
		}
	}
	const segments: DaySegment[] = [];
	if (last >= cursor.floor) {
		if (cursor.next_day <= last)
			segments.push({ kind: "recent", from: cursor.next_day, to: last });
		let from = readAgainFrom(cursor, plan.overlapDays);
		if (since !== undefined && from < since) from = since;
		const before = addDays(cursor.next_day, -1);
		const to = before < last ? before : last;
		const again = (cursor.owed ?? []).filter((w) => inGrant(w, since, last));
		if (from <= to) again.push({ from, to });
		for (const w of joined(again)) segments.push({ kind: "again", ...w });
	}
	if (cursor.history_day !== undefined) {
		const historyTo =
			addDays(cursor.floor, -1) < last ? addDays(cursor.floor, -1) : last;
		// A grant ending before `floor` re-reads its days from its own start; otherwise the
		// walk resumes where it stopped. Either way it never reads past the grant.
		const from =
			last < cursor.floor && historyFloor < cursor.history_day
				? historyFloor
				: cursor.history_day > historyFloor
					? cursor.history_day
					: historyFloor;
		if (from <= historyTo) {
			segments.push({ kind: "history", from, to: historyTo });
		}
	}
	return { cursor, segments };
}

/** The windows from `from` to `to`, oldest first, each at most `size` days. */
export function windows(from: string, to: string, size: number): Window[] {
	const out: Window[] = [];
	for (let start = from; start <= to; ) {
		const end = addDays(start, size - 1);
		out.push({ from: start, to: end < to ? end : to });
		start = addDays(end, 1);
	}
	return out;
}

// ── Collect ────────────────────────────────────────────────────────────────
/** Structural, so the desktop runtime and test fakes both satisfy it. */
export type PolarCollectContext = Pick<
	BrowserCollectContext,
	"collectionMode" | "emit" | "emitRecord" | "requested" | "state"
> & { page: Pick<Page, "evaluate" | "goto"> };

/**
 * Emits only a record that validates (vocabulary drift included, which the runtime keeps and
 * reports): the runtime answers a failing one with a skip of the whole stream. A failing record's
 * field paths, never its values, go to `issues` for the stream's skip diagnostics.
 */
async function emitClean(
	ctx: PolarCollectContext,
	stream: Stream,
	record: RecordData,
	issues: Set<string>,
): Promise<boolean> {
	const check = validateRecord(stream, record);
	if (!check.ok) {
		for (const issue of check.issues ?? [])
			issues.add(issue.path || "(record)");
		return false;
	}
	await ctx.emitRecord(stream, record);
	return true;
}

/** Emits what a row built. Answers whether it counts as unreadable; an empty row does not. */
async function deliver(
	ctx: PolarCollectContext,
	stream: Stream,
	built: Built,
	issues: Set<string>,
): Promise<boolean> {
	if (built.kind === "empty") return false;
	if (built.kind === "unreadable") {
		issues.add("(source row)");
		return true;
	}
	return !(await emitClean(ctx, stream, built.record, issues));
}

/** A record not sent, or not whole. `holds`: its window is worth one more read on the next run. */
interface Missed {
	day: string;
	holds: boolean;
}

interface WindowRead {
	failure: Failure | null;
	missed: Missed[];
}

const unreadableAnswer = (): Failure => ({
	ok: false,
	reason: "source_unreadable",
	message: "An answer was not in the shape expected.",
});

const within = (day: string | null, w: Window): day is string =>
	day !== null && day >= w.from && day <= w.to;

interface Run {
	ctx: PolarCollectContext;
	p: Pacing;
	user: number;
	today: string;
	/** Per stream: the field paths of records that did not validate, for the skip diagnostics. */
	issues: Record<Stream, Set<string>>;
	/** Heart rate reads stop at this time (HEART_RATE_BUDGET_MS from the run's start). */
	heartRateDeadline: number;
	heartRatePending: Map<number, HeartRateDebt>;
	heartRateVisited: Set<number>;
	heartRateGrant: DayRange;
	/** The position before this run, and the sessions sent whole that it remembers. */
	before: DayCursor;
	sent: Map<number, SessionDay>;
}

/**
 * Whether an earlier run sent this session whole. The position remembers the sessions of the days
 * every run reads again; for older days, and a position from before it did, a day that was read
 * counts as sent.
 */
function sentBefore(run: Run, id: number, day: string): boolean {
	const debt = run.heartRatePending.get(id);
	if (debt) return debt.saved === true;
	if (run.sent.has(id)) return true;
	const { sent, next_day, floor } = run.before;
	const remembered =
		sent !== undefined &&
		next_day !== undefined &&
		floor !== undefined &&
		day >= readAgainFrom({ next_day, floor });
	return !remembered && covers(run.before, day);
}

/** Issue keys: samples in a shape the connector cannot read, and samples Polar did not serve. */
const SAMPLES_SHAPE = "(heart rate samples)";
const SAMPLES_UNANSWERED = "(heart rate samples unanswered)";

interface SamplesRead {
	samples: HeartRateSeries[] | null;
	/** A lost sign-in or a rate limit, which stop the window as any other read's would. */
	failure: Failure | null;
	deferred?: true;
	/** Why there are no samples although the session recorded some. */
	missing?: typeof SAMPLES_SHAPE | typeof SAMPLES_UNANSWERED;
}

/**
 * A session's heart rate samples, read right after its summary, as the web app's analysis page
 * loads the two together (so without a pause of its own). Not asked for a session that recorded
 * no heart rate. A 404 is a session without details. Any other answer that does not give the
 * samples (an unexpected shape, a 5xx, a timeout on a very long session) is `missing`: a session
 * no run has sent whole ships without them, one that was sent stays as it was saved. An unanswered
 * read holds the window for one more read on the next run, and after that the hold is released
 * (walkStream), so one session's samples can never pin the stream.
 */
async function readHeartRate(
	run: Run,
	row: TrainingHistoryRow,
	summary: TrainingSummaryResponse | null,
): Promise<SamplesRead> {
	if (!recordedHeartRate(row, summary)) {
		return { samples: null, failure: null };
	}
	if ((run.p.now ?? Date.now)() >= run.heartRateDeadline) {
		return { samples: null, failure: null, deferred: true };
	}
	const detail = await fetchJson(
		run.ctx.page,
		trainingDetailsRequest(row.id),
		run.p,
		{ notFoundIsEmpty: true },
	);
	if (!detail.ok) {
		return stopsStream(detail)
			? { samples: null, failure: detail }
			: { samples: null, failure: null, missing: SAMPLES_UNANSWERED };
	}
	// An empty answer (a JSON null, which the in-page read turns into {}) is a session without
	// details, as a 404 is.
	if (
		detail.json === null ||
		(typeof detail.json === "object" &&
			!Array.isArray(detail.json) &&
			Object.keys(detail.json).length === 0)
	) {
		return { samples: null, failure: null };
	}
	const samples = heartRateSamples(detail.json, row.id);
	if (samples === "unreadable") {
		// A shape the connector cannot read is the connector's to fix: a re-read repeats it, so it
		// is reported but does not hold the cursor.
		return { samples: null, failure: null, missing: SAMPLES_SHAPE };
	}
	return { samples, failure: null };
}

/** Says why sessions that recorded heart rate have no samples from this run. */
async function reportHeartRate(run: Run): Promise<void> {
	if (run.issues.training_sessions.has(SAMPLES_SHAPE)) {
		await run.ctx.emit({
			type: "PROGRESS",
			stream: "training_sessions",
			message:
				"Some heart rate samples were not in the shape expected. New sessions were saved without them; sessions saved before were left as they are.",
			count: 0,
		});
	}
	if (run.issues.training_sessions.has(SAMPLES_UNANSWERED)) {
		await run.ctx.emit({
			type: "PROGRESS",
			stream: "training_sessions",
			message:
				"Polar did not answer for some heart rate samples. New sessions were saved without them; sessions saved before were left as they are.",
			count: 0,
		});
	}
}

/** One window of training history, each session's analysis summary and heart rate read after it. */
async function readTraining(
	run: Run,
	w: Window,
	only?: ReadonlySet<number>,
): Promise<WindowRead> {
	const { ctx, p } = run;
	await p.sleep(p.requestDelayMs);
	const list = await fetchJson(
		ctx.page,
		trainingHistoryRequest(run.user, w),
		p,
	);
	if (!list.ok) return { failure: list, missed: [] };
	const rows = trainingHistoryRows(list.json);
	if (rows === null) return { failure: unreadableAnswer(), missed: [] };
	const missed: Missed[] = [];
	const ordered = rows.map(parseTrainingRow);
	const isPending = (row: TrainingHistoryRow | null) =>
		row !== null && run.heartRatePending.has(row.id);
	// Keep source order within each group, but give new sessions this run's budget first.
	if (!only)
		ordered.sort((a, b) => Number(isPending(a)) - Number(isPending(b)));
	for (const row of ordered) {
		const start = row === null ? null : localTime(row.startDate);
		if (row === null || start === null) {
			run.issues.training_sessions.add("(source row)");
			missed.push({ day: w.from, holds: true });
			continue;
		}
		// Held to the window asked for: a row dated outside it is left to its own window.
		const day = start.slice(0, 10);
		if (
			!within(day, w) ||
			(only && !only.has(row.id)) ||
			run.heartRateVisited.has(row.id)
		)
			continue;
		await p.sleep(p.requestDelayMs);
		const detail = await fetchJson(
			ctx.page,
			trainingSummaryRequest(row.id),
			p,
			{
				notFoundIsEmpty: true,
			},
		);
		// A 404 (Flow serves no analysis for the session) keeps the list fields. A summary that is
		// not the JSON expected also ships the list fields, but counts as unreadable, so the window
		// is read again and the stream reports it. Anything else stops the window.
		if (!detail.ok && detail.reason !== "source_unreadable") {
			return { failure: detail, missed };
		}
		const savedWhole = sentBefore(run, row.id, day);
		if (savedWhole) run.sent.set(row.id, { id: row.id, day });
		const summary = detail.ok ? parseTrainingSummary(detail.json) : null;
		const summaryUnreadable =
			!detail.ok || (detail.json !== null && summary === null);
		if (summaryUnreadable) {
			run.issues.training_sessions.add("(analysis summary)");
			// Sent with the list fields only, it would empty what an earlier sync saved.
			if (savedWhole) {
				missed.push({ day, holds: true });
				continue;
			}
		}
		const hr = await readHeartRate(
			run,
			row,
			summary && summary.id === row.id ? summary : null,
		);
		if (hr.deferred) {
			// Do not replace samples an earlier sync saved with a null value.
			run.heartRatePending.set(row.id, {
				id: row.id,
				day,
				...(savedWhole ? { saved: true } : {}),
			});
			continue;
		}
		if (hr.failure) return { failure: hr.failure, missed };
		const holds = summaryUnreadable || hr.missing === SAMPLES_UNANSWERED;
		if (hr.missing) {
			run.issues.training_sessions.add(hr.missing);
			missed.push({ day, holds });
		} else if (summaryUnreadable) missed.push({ day, holds });
		const undelivered =
			!(hr.missing && savedWhole) &&
			(await deliver(
				ctx,
				"training_sessions",
				trainingSessionRecord(row, summary, hr.samples),
				run.issues.training_sessions,
			));
		if (undelivered) {
			if (!hr.missing && !summaryUnreadable) missed.push({ day, holds: true });
		} else if (!holds) {
			run.heartRateVisited.add(row.id);
			run.heartRatePending.delete(row.id);
			if (!hr.missing) run.sent.set(row.id, { id: row.id, day });
		}
	}
	return { failure: null, missed };
}
function inHeartRateGrant(run: Run, day: string): boolean {
	const { since, until } = run.heartRateGrant;
	return (
		day <= run.today &&
		(since === undefined || day >= since) &&
		(until === undefined || day < until)
	);
}

async function revisitHeartRate(
	run: Run,
	walk: Walk,
	maxWindows: number,
): Promise<Failure | null> {
	const byDay = new Map<string, Set<number>>();
	for (const { id, day } of run.heartRatePending.values()) {
		if (!inHeartRateGrant(run, day)) continue;
		const ids = byDay.get(day) ?? new Set<number>();
		ids.add(id);
		byDay.set(day, ids);
	}
	for (const [day, ids] of [...byDay.entries()].sort(([a], [b]) =>
		a.localeCompare(b),
	)) {
		if (
			walk.progressed >= maxWindows ||
			(run.p.now ?? Date.now)() >= run.heartRateDeadline
		)
			return null;
		const read = await readTraining(run, { from: day, to: day }, ids);
		walk.progressed += 1;
		for (const { day, holds } of read.missed)
			walk.missed.push({ day, holds, readAgain: holds });
		if (read.failure) return read.failure;
	}
	return null;
}

async function readActivity(run: Run, w: Window): Promise<WindowRead> {
	const { ctx, p } = run;
	await p.sleep(p.requestDelayMs);
	const outcome = await fetchJson(ctx.page, activityRequest(w, run.today), p);
	if (!outcome.ok) return { failure: outcome, missed: [] };
	const days = activityDays(outcome.json);
	if (days === null) return { failure: unreadableAnswer(), missed: [] };
	const missed: Missed[] = [];
	for (const [day, value] of Object.entries(days).sort(([a], [b]) =>
		a < b ? -1 : 1,
	)) {
		if (!isDay(day)) {
			run.issues.daily_activity.add("(day key)");
			missed.push({ day: w.from, holds: true });
			continue;
		}
		if (!within(day, w)) continue;
		if (
			await deliver(
				ctx,
				"daily_activity",
				dailyActivityRecord(day, value),
				run.issues.daily_activity,
			)
		) {
			missed.push({ day, holds: true });
		}
	}
	return { failure: null, missed };
}

async function readRows(
	run: Run,
	w: Window,
	stream: "sleep" | "nightly_recharge",
): Promise<WindowRead> {
	const { ctx, p } = run;
	await p.sleep(p.requestDelayMs);
	const sleep = stream === "sleep";
	const outcome = await fetchJson(
		ctx.page,
		sleep ? sleepRequest(w) : nightlyRequest(w),
		p,
		{ notFoundIsEmpty: sleep ? false : "not_html" },
	);
	if (!outcome.ok) return { failure: outcome, missed: [] };
	if (outcome.json === null) return { failure: null, missed: [] };
	const rows = sleep ? sleepRows(outcome.json) : nightlyRows(outcome.json);
	if (rows === null) return { failure: unreadableAnswer(), missed: [] };
	const missed: Missed[] = [];
	for (const row of rows) {
		const date = rowDate(row);
		if (date === null) {
			run.issues[stream].add("(row date)");
			missed.push({ day: w.from, holds: true });
			continue;
		}
		if (!within(date, w)) continue;
		const built = sleep ? sleepRecord(row) : nightlyRechargeRecord(row);
		if (await deliver(ctx, stream, built, run.issues[stream]))
			missed.push({ day: date, holds: true });
	}
	return { failure: null, missed };
}

function readWindow(
	run: Run,
	stream: RangeStream,
	w: Window,
): Promise<WindowRead> {
	if (stream === "training_sessions") return readTraining(run, w);
	if (stream === "daily_activity") return readActivity(run, w);
	return readRows(run, w, stream);
}

interface Walk {
	failure: Failure | null;
	deferred: boolean;
	progressed: number;
	/** The records not sent or not whole. `readAgain`: the position stays before them. */
	missed: Array<Missed & { readAgain: boolean }>;
	/** The windows of days read before that this run has not read again. */
	unread: Set<Window>;
	/** The cursor day an unreadable record held, for the one retry on the next run. */
	heldAt?: string;
}

/** How many of a walk's missed records lie in days the next run does not read again. */
function passedFor(walk: Walk, cursor: Cursor | null): number {
	if (cursor === null) return 0;
	const from = readAgainFrom(cursor);
	return walk.missed.filter(({ day, readAgain }) => !readAgain && day < from)
		.length;
}

/** Whether a failure would meet the next request too: a lost sign-in, or a rate limit. */
const stopsStream = (failure: Failure): boolean =>
	failure.reason === "sign_in_required" || failure.retryAfterMs !== undefined;

/**
 * Reads a stream's stretches in order, each oldest first, at most maxWindowsPerRun windows in
 * all; windows past that are deferred, so the stream stays incomplete until the history walk
 * reaches its floor. A cursor day moves only over a window actually read in full and contiguous
 * with it, until the first window holding an unreadable record in that stretch: from there that
 * stretch's day stays, so the next run reads the window again, while this run still delivers
 * what reads and the other stretch still moves. A hold is retried once: with the stretch's
 * release (the previous run held at this same day), an unreadable record no longer holds it, so
 * one record Polar keeps serving in a shape the connector cannot read does not pin the stream.
 * `held_at` records a hold for that. Days read before hold nothing and stop nothing: a window of
 * them that Polar refuses is reported and owed (`owed`), and the walk goes on, unless the sign-in
 * was lost or Polar asked to wait.
 */
async function walkStream(
	run: Run,
	stream: RangeStream,
	cursor: Cursor,
	segments: DaySegment[],
	release: { recent: boolean; history: boolean },
): Promise<Walk> {
	const plan = PLANS[stream];
	const walk: Walk = {
		failure: null,
		deferred: false,
		progressed: 0,
		missed: [],
		unread: new Set(),
	};
	const stretches = segments.map(({ kind, from, to }) => ({
		kind,
		list: windows(from, to, plan.windowDays),
	}));
	for (const { kind, list } of stretches)
		if (kind === "again") for (const w of list) walk.unread.add(w);
	const held = { recent: false, history: false };
	let returnedToPending = false;
	for (const segment of stretches) {
		if (
			stream === "training_sessions" &&
			segment.kind === "history" &&
			!returnedToPending
		) {
			const failure = await revisitHeartRate(run, walk, plan.maxWindowsPerRun);
			returnedToPending = true;
			if (failure) {
				walk.failure ??= failure;
				return walk;
			}
		}
		for (const w of segment.list) {
			if (walk.progressed >= plan.maxWindowsPerRun) {
				walk.deferred = true;
				return walk;
			}
			const read = await readWindow(run, stream, w);
			if (segment.kind === "again") {
				for (const record of read.missed)
					walk.missed.push({ ...record, readAgain: read.failure !== null });
				if (read.failure === null) {
					walk.progressed += 1;
					walk.unread.delete(w);
				} else if (stopsStream(read.failure)) {
					walk.failure ??= read.failure;
					return walk;
				} else {
					walk.failure ??= {
						...read.failure,
						message:
							"Your newest Polar days are saved. Some older days could not be read again; the next sync tries them again.",
					};
				}
				continue;
			}
			const holds = read.missed.some((record) => record.holds);
			if (holds && !release[segment.kind]) held[segment.kind] = true;
			for (const record of read.missed)
				walk.missed.push({
					...record,
					readAgain: held[segment.kind] || read.failure !== null,
				});
			if (read.failure) {
				walk.failure ??= read.failure;
				return walk;
			}
			walk.progressed += 1;
			if (held[segment.kind]) {
				const heldDay =
					segment.kind === "recent" ? cursor.next_day : cursor.history_day;
				if (heldDay !== undefined) walk.heldAt ??= heldDay;
				continue;
			}
			if (segment.kind === "recent") {
				if (w.from <= cursor.next_day && w.to >= cursor.next_day) {
					cursor.next_day = addDays(w.to, 1);
				}
			} else if (
				cursor.history_day !== undefined &&
				w.from <= cursor.history_day &&
				w.to >= cursor.history_day
			) {
				cursor.history_day = addDays(w.to, 1);
				if (cursor.history_day >= cursor.floor) {
					// The walk met the recent read: one contiguous read from the history floor.
					cursor.floor = cursor.history_floor ?? cursor.floor;
					delete cursor.history_day;
					delete cursor.history_floor;
				}
			}
		}
	}
	if (stream === "training_sessions" && !returnedToPending) {
		walk.failure ??= await revisitHeartRate(run, walk, plan.maxWindowsPerRun);
	}
	return walk;
}

/** After a walk: a hold remembers its day, anything else clears it. */
function markHold(cursor: Cursor, walk: Walk): void {
	if (walk.heldAt !== undefined) cursor.held_at = walk.heldAt;
	else delete cursor.held_at;
}

/** After a walk: the days not read again stay owed, as far as the next run would not reach them. */
function markOwed(cursor: Cursor, walk: Walk, segments: DaySegment[]): void {
	const from = readAgainFrom(cursor);
	const notAsked = (cursor.owed ?? []).filter(
		(w) =>
			!segments.some(
				(segment) =>
					segment.kind === "again" &&
					w.from >= segment.from &&
					w.to <= segment.to,
			),
	);
	const owed = joined([...notAsked, ...walk.unread])
		.filter((w) => w.from < from)
		.map((w) => (w.to < from ? w : { from: w.from, to: addDays(from, -1) }));
	if (owed.length > 0) cursor.owed = owed;
	else delete cursor.owed;
}

/**
 * Reports a stream: one SKIP_RESULT when it is not whole (a failure first, then unreadable
 * records, then the per-run cap), so a run that dropped records never reads as a clean success.
 * Diagnostics name the fields that did not validate, never their values.
 */
async function finish(
	ctx: PolarCollectContext,
	stream: Stream,
	walk: Walk,
	cursor: Cursor | null,
	issues: Set<string>,
	samplesPending = false,
): Promise<void> {
	const unreadable = walk.missed.length;
	const saved = walk.progressed > 0 || !walk.failure ? cursor : null;
	if (unreadable > 0) {
		await ctx.emit({
			type: "PROGRESS",
			stream,
			count: unreadable,
			message: `${unreadable} record(s) unreadable.`,
		});
	}
	const reason: Reason | null = walk.failure
		? walk.failure.reason
		: unreadable > 0
			? "source_unreadable"
			: null;
	if (reason) {
		const passed = passedFor(walk, cursor);
		const unreadableMessage = `${unreadable} record(s) were not in the shape expected and were not saved in full; ${
			passed === 0
				? "their days are read again on the next run."
				: `${passed} of them are now skipped. A full refresh reads them again.`
		}`;
		await ctx.emit({
			type: "SKIP_RESULT",
			stream,
			reason: SKIP_REASON[reason],
			recovery_hint: hintFor(reason),
			message: walk.failure?.message ?? unreadableMessage,
			// The position names every day still to read, the ones that failed too. The
			// host drops a position sent beside a skip that does not say so.
			...(saved
				? {
						continuation: {
							boundary: "days",
							considered: walk.progressed + 1,
							covered: walk.progressed,
							owner: "runtime" as const,
							remaining: true as const,
							slice_start: 0,
							slice_end: walk.progressed,
						},
					}
				: {}),
			...(issues.size > 0
				? {
						diagnostics: {
							unreadable,
							fields: [...issues].sort().slice(0, 20),
						},
					}
				: {}),
		});
	}
	if (!reason && (walk.deferred || samplesPending)) {
		await ctx.emit(
			moreToCome({
				stream,
				boundary: "days",
				read: walk.progressed,
				positionSaved: true,
				...(stream === "training_sessions"
					? {
							reason: "polar_flow_heart_rate_deferred",
							message: walk.deferred
								? "Polar Flow will continue collecting training history on a later sync."
								: "Polar Flow will collect the remaining heart rate samples on a later sync.",
						}
					: {
							reason: "polar_flow_history_deferred",
							message:
								"Read as much Polar Flow history as one sync allows; the next sync continues from there.",
						}),
			}),
		);
	}
	if (saved) {
		await ctx.emit({ type: "STATE", stream, cursor: { ...saved } });
	}
}

/**
 * Reads each requested stream in turn, from one flow.polar.com page. The profile read comes
 * first, the only read that may navigate: it gives the user id the training history needs and
 * the owner's UTC offset, hence their today. A lost sign-in skips every stream after it.
 */
export async function collectPolarFlow(
	ctx: PolarCollectContext,
	pacing: Partial<Pacing> = {},
	now = new Date(),
): Promise<void> {
	const p = { ...PACING, ...pacing };
	const streams = STREAMS.filter((stream) => ctx.requested.has(stream));
	if (streams.length === 0) return;
	const me = await fetchJson(ctx.page, PROBE, p, { read: readOnOrigin });
	const user = me.ok ? userId(me.json) : null;
	let stop: Failure | null = me.ok
		? user === null
			? unreadableAnswer()
			: null
		: me;
	const today = localDay(now, me.ok ? utcOffset(me.json) : null);
	const issues = Object.fromEntries(
		STREAMS.map((stream) => [stream, new Set<string>()]),
	) as Record<Stream, Set<string>>;
	const run: Run = {
		ctx,
		p,
		user: user ?? 0,
		today,
		issues,
		heartRateDeadline:
			(p.now ?? Date.now)() + (p.heartRateBudgetMs ?? HEART_RATE_BUDGET_MS),
		heartRatePending: new Map(),
		heartRateVisited: new Set(),
		heartRateGrant: {},
		before: {},
		sent: new Map(),
	};
	for (const stream of streams) {
		const empty: Walk = {
			failure: stop,
			deferred: false,
			progressed: 0,
			missed: [],
			unread: new Set(),
		};
		if (stream === "profile") {
			if (!stop && me.ok) {
				const undelivered = await deliver(
					ctx,
					"profile",
					profileRecord(me.json),
					issues.profile,
				);
				if (undelivered) {
					empty.missed.push({ day: today, holds: true, readAgain: true });
					empty.failure = unreadableAnswer();
				}
			}
			await finish(ctx, stream, empty, null, issues.profile);
			continue;
		}
		const prev = readCursor(ctx.state[stream]);
		const range = grantDays(ctx.requested.get(stream)?.time_range);
		if (stream === "training_sessions") {
			run.heartRateGrant = range;
			run.before = prev;
			run.sent = new Map((prev.sent ?? []).map((entry) => [entry.id, entry]));
			run.heartRatePending = new Map(
				(prev.heart_rate_pending ?? []).map((entry) => [entry.id, entry]),
			);
		}
		// Legacy cursors may have skipped samples in either their recent read or
		// the prefix of an unfinished history walk. Schedule both ranges again.
		const rescanTraining =
			stream === "training_sessions" &&
			prev.heart_rate_version === undefined &&
			prev.floor !== undefined &&
			(prev.history_day !== undefined || prev.floor < addDays(today, -89));
		const planned = planDays(
			prev,
			today,
			range,
			ctx.collectionMode === "full_refresh" || rescanTraining,
			PLANS[stream],
		);
		const release = {
			recent:
				prev.held_at !== undefined && prev.held_at === planned.cursor.next_day,
			history:
				prev.held_at !== undefined &&
				prev.held_at === planned.cursor.history_day,
		};
		const walk = stop
			? empty
			: await walkStream(
					run,
					stream,
					planned.cursor,
					planned.segments,
					release,
				);
		if (!stop) {
			markHold(planned.cursor, walk);
			markOwed(planned.cursor, walk, planned.segments);
		}
		let samplesPending = false;
		let saved = planned.cursor;
		if (stream === "training_sessions") {
			await reportHeartRate(run);
			const incompleteRescan =
				rescanTraining &&
				(walk.failure ||
					walk.missed.some(({ holds }) => holds) ||
					planned.segments.length === 0);
			if (
				incompleteRescan &&
				prev.floor !== undefined &&
				prev.next_day !== undefined
			) {
				// Keep the old position until the replacement schedule can be saved.
				saved = { ...prev, floor: prev.floor, next_day: prev.next_day };
			} else if (!incompleteRescan) {
				saved.heart_rate_version = 1;
			}
			// A position from before `sent` keeps its rule until the days read again were all read.
			if (
				prev.sent !== undefined ||
				prev.next_day === undefined ||
				(!walk.failure && walk.unread.size === 0)
			) {
				const from = readAgainFrom(saved);
				saved.sent = [...run.sent.values()].filter(
					({ day }) => day >= from || !covers(saved, day),
				);
			}
			const pending = [...run.heartRatePending.values()];
			if (pending.length > 0) saved.heart_rate_pending = pending;
			else delete saved.heart_rate_pending;
			samplesPending = pending.some(({ day }) => inHeartRateGrant(run, day));
		}
		await finish(ctx, stream, walk, saved, issues[stream], samplesPending);
		if (walk.failure?.reason === "sign_in_required") stop = walk.failure;
	}
}

if (isMainModule(import.meta.url)) {
	runConnector({
		name: "polar_flow",
		validateRecord,
		// = connector_key: the runtime keys the host-browser variable by it.
		browser: { profileName: "polar-flow" },
		probeSession: ({ page }) => probeSession(page),
		probeSessionIsAuthoritative: true,
		ensureSession,
		collect: (ctx: BrowserCollectContext) => collectPolarFlow(ctx),
	});
}
