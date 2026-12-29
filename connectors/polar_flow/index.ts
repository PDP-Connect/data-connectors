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
	addDays,
	countTry,
	DayDebt,
	dayCount,
	daysWithin,
	isGivenUp,
	type OwedRead,
	type OwedSpan,
	REFUSALS_IN_A_ROW,
	readOwed,
	readTries,
	setApart,
	type Tries,
	withoutDays,
} from "../../packages/polyfill-connectors/src/owed-days.ts";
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

export { addDays, STREAMS };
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
/** How many days one run reads again for sessions still owed; apart from the calendar's windows. */
const SESSION_DAYS_PER_RUN = 20;
/** This many summaries unanswered one after another make it the window that failed. */
const SUMMARIES_IN_A_ROW = 3;
const RATE_LIMIT_RETRIES = 2;
const RATE_LIMIT_FALLBACK_MS = 30_000;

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

/**
 * The requests that answer a window, in the order they are tried. Flow answers more days than a
 * short window asks for, so one day it refuses takes its neighbours down; the second request
 * covers the same window with the other neighbours.
 */
function requestsFor(
	stream: Exclude<RangeStream, "training_sessions">,
	w: Window,
	today: string,
): PolarRequest[] {
	if (stream === "nightly_recharge") return [nightlyRequest(w)];
	if (stream === "daily_activity") {
		return [
			activityRequest(w, today),
			activityRequest({ from: addDays(w.to, -3), to: w.to }, today),
		];
	}
	const latest = addDays(today, -SLEEP_MIN_SPAN_DAYS);
	const from = w.from < latest ? w.from : latest;
	const to = addDays(from, SLEEP_MIN_SPAN_DAYS);
	return to < w.to
		? [sleepRequest(w)]
		: [sleepRequest(w), sleepRequest({ from, to })];
}

/** Whether a day can be asked for without the days before it, so that a refusal is its own. */
function standsAlone(stream: RangeStream, day: string, today: string): boolean {
	if (stream === "sleep") return day <= addDays(today, -SLEEP_MIN_SPAN_DAYS);
	return stream !== "daily_activity" || day <= addDays(today, -2);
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
 * streams that need the id as unreadable instead of sending a signed-in owner to a sign-in that can never pass.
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
/** A session sent whole. Polar had no analysis, or no samples, for it when the flag says so. */
type SentSession = SessionDay & { no_summary?: true; no_samples?: true };
/** The parts of a session that a run has sent, when it could not send the session whole. */
type SentParts = { with_summary?: true; with_samples?: true };
/**
 * A session whose samples or summary are still owed. `saved`: an earlier run sent it whole. That
 * one, and one sent in part, is not sent again with less.
 */
type SessionDebt = SessionDay & Tries & SentParts & { saved?: true };

export interface DayCursor {
	next_day?: string;
	floor?: string;
	history_day?: string;
	history_floor?: string;
	heart_rate_version?: 1;
	heart_rate_pending?: SessionDebt[];
	/** Days the position has passed without having them (packages/polyfill-connectors/src/owed-days.ts). */
	owed?: OwedSpan[];
	/** Training sessions sent whole, of the days the next run reads again. */
	sent?: SentSession[];
	/** Training days an earlier position had read and this one has not, or not again. */
	covered?: Window[];
}
/** A cursor a run reads from: both recent days set. */
export type Cursor = DayCursor & { next_day: string; floor: string };

function sessionDays<T extends SessionDay>(
	value: unknown,
	rest: (item: Partial<T>) => Omit<T, "id" | "day">,
): T[] {
	if (!Array.isArray(value)) return [];
	const unique = new Map<number, T>();
	for (const item of value as Array<Partial<T> | null>) {
		if (
			!item ||
			typeof item !== "object" ||
			typeof item.id !== "number" ||
			!Number.isSafeInteger(item.id) ||
			item.id < 1 ||
			!isDay(item.day)
		)
			continue;
		const { id, day } = item;
		unique.set(id, { id, day, ...rest(item) } as T);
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
		heart_rate_version,
		heart_rate_pending,
		owed,
		sent,
		covered,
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
	if (heart_rate_version === 1) cursor.heart_rate_version = 1;
	if (Array.isArray(heart_rate_pending))
		cursor.heart_rate_pending = sessionDays<SessionDebt>(
			heart_rate_pending,
			(item) => ({
				...readTries(item),
				...(item.saved === true ? { saved: true } : {}),
				...(item.with_summary === true ? { with_summary: true } : {}),
				...(item.with_samples === true ? { with_samples: true } : {}),
			}),
		);
	if (Array.isArray(sent))
		cursor.sent = sessionDays<SentSession>(sent, (item) => ({
			...(item.no_summary === true ? { no_summary: true } : {}),
			...(item.no_samples === true ? { no_samples: true } : {}),
		}));
	const debt = readOwed(owed);
	if (debt.length > 0) cursor.owed = debt;
	const before = readOwed(covered).map(({ from, to }) => ({ from, to }));
	if (before.length > 0) cursor.covered = before;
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

/**
 * The days the position says were read whole: all it has passed but the owed ones. On an owed day
 * a record may never have been sent, so its sessions are remembered by id (rememberSessions).
 */
function readDays(cursor: DayCursor): Window[] {
	const { next_day, floor, history_day, history_floor } = cursor;
	const passed: Window[] = [];
	if (floor !== undefined && next_day !== undefined && floor < next_day)
		passed.push({ from: floor, to: addDays(next_day, -1) });
	if (
		history_floor !== undefined &&
		history_day !== undefined &&
		history_floor < history_day
	)
		passed.push({ from: history_floor, to: addDays(history_day, -1) });
	return passed.flatMap((span) => withoutDays(span, cursor.owed ?? []));
}

const holds = (spans: readonly Window[] | undefined, day: string): boolean =>
	spans?.some((span) => span.from <= day && day <= span.to) === true;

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

/**
 * Pure: the cursor this run starts from and the stretches of days it reads, newest stretch
 * first so the newest data is read on every run even while older history is still walking back.
 * The recent stretch reads from `next_day` to today or the grant's `until`. After it come the
 * `overlapDays` before `next_day` (Polar scores days late and devices sync late), without the days
 * still owed: those are asked for on their own (DayDebt), so that a day Polar refuses does not
 * take the late nights around it down on every run. The history stretch walks
 * oldest first from `history_day` towards `floor`, back to HISTORY_FLOOR or the grant's `since`,
 * whichever is later; empty windows are read like any other, so a quiet stretch of years never
 * stops the walk. A first run, a full refresh, a grant starting past the cursor, or a cursor
 * ahead of the owner's today starts afresh: the last `recentDays` of the granted range as the
 * recent stretch, everything older as history. A grant that ends before `floor` goes on with the
 * history stretch, without moving the recent cursor back.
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
		for (const w of withoutDays({ from, to }, setApart(cursor.owed ?? [])))
			segments.push({ kind: "again", ...w });
	}
	if (cursor.history_day !== undefined) {
		const historyTo =
			addDays(cursor.floor, -1) < last ? addDays(cursor.floor, -1) : last;
		const from =
			cursor.history_day > historyFloor ? cursor.history_day : historyFloor;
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

interface WindowRead {
	/** Why the window was not read to its end, if it was not. */
	failure: Failure | null;
	/** The records that could not be read: the day of each, or null when it names none. */
	unreadable: Array<string | null>;
	/** Those of them that the answer left out altogether. */
	absent?: string[];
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
	/** The sessions still owed, by id. One given up stays while its day is read again. */
	sessionDebt: Map<number, SessionDebt>;
	/** Sessions this run is done with: a window read again in halves does not send them twice. */
	visited: Set<number>;
	/** Sessions not sent, or not whole, in this run; and those of them it stops asking for. */
	sessionsMissed: Set<number>;
	sessionsGivenUp: Set<number>;
	grant: DayRange;
	/** The position before this run, and the sessions sent whole that it remembers. */
	before: DayCursor;
	sent: Map<number, SentSession>;
}

/**
 * Whether an earlier run sent this session whole. The position remembers the sessions of the days
 * every run reads again; for older days, and a position from before it did, a day that was read
 * counts as sent.
 */
function sentBefore(run: Run, id: number, day: string): boolean {
	const debt = run.sessionDebt.get(id);
	if (debt) return debt.saved === true;
	if (run.sent.has(id) || holds(run.before.covered, day)) return true;
	const { sent, next_day, floor } = run.before;
	const remembered =
		sent !== undefined &&
		next_day !== undefined &&
		floor !== undefined &&
		day >= readAgainFrom({ next_day, floor });
	return !remembered && holds(readDays(run.before), day);
}

/** A session not sent, or sent without a part: it is asked for again, until it had its tries. */
function missSession(
	run: Run,
	session: SessionDay,
	saved: boolean,
	issue?: string,
): void {
	const debt = run.sessionDebt.get(session.id);
	if (debt && isGivenUp(debt)) return;
	if (issue) run.issues.training_sessions.add(issue);
	run.sessionsMissed.add(session.id);
	const now = countTry<SessionDebt>(
		{ ...(debt ?? session), ...(saved ? { saved: true } : {}) },
		run.today,
	);
	if (isGivenUp(now)) run.sessionsGivenUp.add(session.id);
	run.sessionDebt.set(session.id, now);
}

/** Notes on a session still owed what a run has sent of it. */
function noteParts(
	run: Run,
	id: number,
	summary: TrainingSummaryResponse | null,
	samples: HeartRateSeries[] | null,
): void {
	const debt = run.sessionDebt.get(id);
	if (!debt) return;
	run.sessionDebt.set(id, {
		...debt,
		...(summary ? { with_summary: true } : {}),
		...(samples ? { with_samples: true } : {}),
	});
}

/** Issue keys: a part in a shape the connector cannot read, and a part Polar did not serve. */
const SUMMARY_SHAPE = "(analysis summary)";
const SUMMARY_UNANSWERED = "(analysis summary unanswered)";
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
 * no run has sent whole ships without them, one that was sent stays as it was saved, and either
 * way the session is owed (missSession).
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

/**
 * One window of training history, each session's analysis summary and heart rate read after it.
 * A part Polar does not give is the session's own debt and stops nothing. Several summaries
 * unanswered in a row are the window's failure: it is then asked for in halves.
 */
async function readTraining(
	run: Run,
	w: Window,
	only?: ReadonlySet<number>,
): Promise<WindowRead & { listed: ReadonlySet<number> }> {
	const { ctx, p } = run;
	const unreadable: Array<string | null> = [];
	const listed = new Set<number>();
	const failed = (failure: Failure) => ({ failure, unreadable, listed });
	await p.sleep(p.requestDelayMs);
	const list = await fetchJson(
		ctx.page,
		trainingHistoryRequest(run.user, w),
		p,
	);
	if (!list.ok) return failed(list);
	const rows = trainingHistoryRows(list.json);
	if (rows === null) return failed(unreadableAnswer());
	const ordered: TrainingHistoryRow[] = [];
	for (const raw of rows) {
		const row = parseTrainingRow(raw);
		if (row !== null && localTime(row.startDate) !== null) {
			ordered.push(row);
			continue;
		}
		const day = dayPrefix((raw as { startDate?: unknown } | null)?.startDate);
		if (day !== undefined && !within(day, w)) continue;
		run.issues.training_sessions.add("(source row)");
		unreadable.push(day ?? null);
	}
	const isPending = (row: TrainingHistoryRow) => run.sessionDebt.has(row.id);
	// Keep source order within each group, but give new sessions this run's budget first.
	if (!only)
		ordered.sort((a, b) => Number(isPending(a)) - Number(isPending(b)));
	let unanswered = 0;
	for (const row of ordered) {
		// Held to the window asked for: a row dated outside it is left to its own window.
		const day = localTime(row.startDate)?.slice(0, 10) ?? null;
		if (!within(day, w)) continue;
		listed.add(row.id);
		if ((only && !only.has(row.id)) || run.visited.has(row.id)) continue;
		await p.sleep(p.requestDelayMs);
		const detail = await fetchJson(
			ctx.page,
			trainingSummaryRequest(row.id),
			p,
			{
				notFoundIsEmpty: true,
			},
		);
		if (!detail.ok && stopsStream(detail)) return failed(detail);
		const read = detail.ok ? parseTrainingSummary(detail.json) : null;
		// One about another session is not this session's: it stays owed.
		const summary = read?.id === row.id ? read : null;
		let missing: string | undefined;
		if (!detail.ok && detail.reason !== "source_unreadable") {
			missing = SUMMARY_UNANSWERED;
			unanswered += 1;
			if (unanswered >= SUMMARIES_IN_A_ROW && w.from < w.to)
				return failed(detail);
		} else {
			unanswered = 0;
			if (!detail.ok || (detail.json !== null && summary === null))
				missing = SUMMARY_SHAPE;
		}
		const session = { id: row.id, day };
		const saved = sentBefore(run, row.id, day);
		const earlier = run.sent.get(row.id);
		if (saved && !earlier) run.sent.set(row.id, session);
		const parts: SentParts = saved ? {} : (run.sessionDebt.get(row.id) ?? {});
		// Sent with the list fields only, it would empty what an earlier sync saved.
		if (missing && (saved || parts.with_summary)) {
			missSession(run, session, saved, missing);
			run.visited.add(row.id);
			continue;
		}
		const hr = await readHeartRate(
			run,
			row,
			summary && summary.id === row.id ? summary : null,
		);
		if (hr.deferred) {
			// No time left for samples: the session stays owed. One no run has sent goes out without
			// them now; one that was sent stays as it was saved.
			const debt = run.sessionDebt.get(row.id);
			if (!debt || !isGivenUp(debt))
				run.sessionDebt.set(row.id, {
					...(debt ?? session),
					...(saved ? { saved: true } : {}),
				});
			if (
				saved ||
				parts.with_samples ||
				(parts.with_summary && summary === null)
			)
				continue;
			run.visited.add(row.id);
			const undelivered = await deliver(
				ctx,
				"training_sessions",
				trainingSessionRecord(row, summary, null),
				run.issues.training_sessions,
			);
			if (undelivered) missSession(run, session, false);
			else noteParts(run, row.id, summary, null);
			continue;
		}
		if (hr.failure) return failed(hr.failure);
		run.visited.add(row.id);
		if (hr.missing) {
			missSession(run, session, saved, hr.missing);
			if (saved || parts.with_samples) continue;
		}
		if (missing) missSession(run, session, saved, missing);
		const whole = !missing && !hr.missing;
		const without = {
			...(summary === null ? { no_summary: true as const } : {}),
			...(hr.samples === null && recordedHeartRate(row, summary)
				? { no_samples: true as const }
				: {}),
		};
		// Polar no longer has a part it gave before: the saved session keeps it.
		if (
			saved &&
			((without.no_summary && !earlier?.no_summary) ||
				(without.no_samples && !earlier?.no_samples))
		) {
			run.sessionDebt.delete(row.id);
			continue;
		}
		if (
			(parts.with_summary && summary === null) ||
			(parts.with_samples && hr.samples === null)
		) {
			// Still owed when the other part failed too; else the saved session has all there is.
			if (whole) {
				run.sessionDebt.delete(row.id);
				run.sent.set(row.id, session);
			}
			continue;
		}
		const undelivered = await deliver(
			ctx,
			"training_sessions",
			trainingSessionRecord(row, summary, hr.samples),
			run.issues.training_sessions,
		);
		if (undelivered) missSession(run, session, saved);
		else if (whole) {
			run.sessionDebt.delete(row.id);
			run.sent.set(row.id, { ...session, ...without });
		} else noteParts(run, row.id, summary, hr.samples);
	}
	return { failure: null, unreadable, listed };
}

/** The days this grant may ask for, up to the owner's today. */
function grantSpan({ grant: { since, until }, today }: Run): Window {
	const last = until === undefined ? today : addDays(until, -1);
	return { from: since ?? HISTORY_FLOOR, to: last < today ? last : today };
}

/** The sessions still owed that this grant may ask for. */
const owedSessions = (run: Run): SessionDebt[] =>
	[...run.sessionDebt.values()].filter(
		(debt) => !isGivenUp(debt) && holds([grantSpan(run)], debt.day),
	);

/** Asks again for the sessions still owed, those with the fewest tries first. */
async function payOwedSessions(run: Run, walk: Walk): Promise<void> {
	const byDay = new Map<string, Set<number>>();
	const waiting = owedSessions(run)
		.filter(({ id }) => !run.visited.has(id))
		.sort(
			(a, b) => (a.tries ?? 0) - (b.tries ?? 0) || (a.day < b.day ? -1 : 1),
		);
	for (const { id, day } of waiting)
		byDay.set(day, (byDay.get(day) ?? new Set<number>()).add(id));
	for (const [day, ids] of [...byDay].slice(0, SESSION_DAYS_PER_RUN)) {
		if ((run.p.now ?? Date.now)() >= run.heartRateDeadline) return;
		const read = await readTraining(run, { from: day, to: day }, ids);
		if (read.failure && stopsStream(read.failure)) {
			walk.failure = read.failure;
			return;
		}
		if (!read.failure) walk.progressed += 1;
		for (const id of ids) {
			if (read.listed.has(id)) continue;
			// A list read whole that no longer holds the session: Polar deleted or moved it.
			if (!read.failure && read.unreadable.length === 0)
				run.sessionDebt.delete(id);
			else missSession(run, { id, day }, false);
		}
	}
}

/** The records of one answer, each with the day it is for, or null for a day that does not read. */
function entriesOf(
	stream: Exclude<RangeStream, "training_sessions">,
	json: unknown,
): Array<{ day: string | null; built: () => Built }> | null {
	if (stream === "daily_activity") {
		const days = activityDays(json);
		return days === null
			? null
			: Object.entries(days)
					.sort(([a], [b]) => (a < b ? -1 : 1))
					.map(([day, value]) => ({
						day: isDay(day) ? day : null,
						built: () => dailyActivityRecord(day, value),
					}));
	}
	const sleep = stream === "sleep";
	const rows = sleep ? sleepRows(json) : nightlyRows(json);
	return rows === null
		? null
		: rows.map((row) => ({
				day: rowDate(row),
				built: () => (sleep ? sleepRecord(row) : nightlyRechargeRecord(row)),
			}));
}

async function readDailyRows(
	run: Run,
	w: Window & { read?: true },
	stream: Exclude<RangeStream, "training_sessions">,
): Promise<WindowRead> {
	const { ctx, p } = run;
	const tried = new Set<string>();
	let failure: Failure | null = null;
	for (const request of requestsFor(stream, w, run.today)) {
		if (tried.has(request.url)) continue;
		tried.add(request.url);
		await p.sleep(p.requestDelayMs);
		const outcome = await fetchJson(ctx.page, request, p, {
			notFoundIsEmpty: stream === "nightly_recharge" ? "not_html" : false,
		});
		if (outcome.ok && outcome.json === null && outcome.status === 404)
			return { failure: null, unreadable: [] };
		const entries = outcome.ok ? entriesOf(stream, outcome.json) : null;
		if (entries === null) {
			const failed = outcome.ok ? unreadableAnswer() : outcome;
			if (stopsStream(failed)) return { failure: failed, unreadable: [] };
			failure ??= failed;
			continue;
		}
		const unreadable: Array<string | null> = [];
		for (const { day, built } of entries) {
			if (day === null) {
				run.issues[stream].add("(row date)");
				unreadable.push(null);
				continue;
			}
			if (!within(day, w)) continue;
			if (await deliver(ctx, stream, built(), run.issues[stream]))
				unreadable.push(day);
		}
		// loadFour answers every day of its window, a day with nothing on it too.
		// An empty single-day answer also leaves out the entire requested day.
		const absent: string[] = [];
		const given = new Set(entries.map((entry) => entry.day));
		if (
			stream === "daily_activity" &&
			(w.read || w.from === w.to || entries.some(({ day }) => day !== null && within(day, w)))
		) {
			for (let day = w.from; day <= w.to; day = addDays(day, 1)) {
				if (given.has(day)) continue;
				run.issues[stream].add("(missing day)");
				unreadable.push(day);
				absent.push(day);
			}
		}
		return { failure: null, unreadable, absent };
	}
	return { failure, unreadable: [] };
}

interface Walk {
	/** What ended the walk early: a lost sign-in, a rate limit, or no answer at all. */
	failure: Failure | null;
	deferred: boolean;
	/** The windows read, and the first refusal among those that were not. */
	progressed: number;
	refusal: Failure | null;
	refusedInARow: number;
	/** How many records could not be read: those that name their day, and those that do not. */
	unreadable: number;
	undated: number;
	/** The days counted in `unreadable` that Polar's answer left out. */
	absent: Set<string>;
	debt: DayDebt;
}

/** Whether a failure would meet the next request too: a lost sign-in, or a rate limit. */
const stopsStream = (failure: Failure): boolean =>
	failure.reason === "sign_in_required" || failure.retryAfterMs !== undefined;

/** Reads one window and says what came of it. */
async function readWindow(
	run: Run,
	stream: RangeStream,
	w: Window,
	walk: Walk,
): Promise<OwedRead> {
	const { failure, unreadable, absent } =
		stream === "training_sessions"
			? await readTraining(run, w)
			: await readDailyRows(run, w, stream);
	if (failure && stopsStream(failure)) {
		walk.failure = failure;
		return { outcome: "stopped" };
	}
	if (failure) {
		walk.refusal ??= failure;
		walk.refusedInARow += 1;
		return {
			outcome: "refused",
			counts: standsAlone(stream, w.from, run.today),
		};
	}
	walk.progressed += 1;
	walk.refusedInARow = 0;
	const missed = unreadable.filter(
		(day) => day === null || !walk.debt.isGivenUpOn(day),
	);
	const days = missed.filter((day) => day !== null).sort();
	walk.unreadable += days.length;
	walk.undated += missed.length - days.length;
	for (const day of absent ?? [])
		if (!walk.debt.isGivenUpOn(day)) walk.absent.add(day);
	const [from] = days;
	const to = days.at(-1);
	return {
		outcome: "read",
		unreadable: from && to ? { from, to } : undefined,
	};
}

/**
 * Reads a stream's stretches in order, each oldest first, at most maxWindowsPerRun windows in
 * all; windows past that are deferred, so the stream stays incomplete until the history walk
 * reaches its floor. The position passes every window that was asked for: what Polar refused in it,
 * and what could not be read, is owed (DayDebt) and asked for again before the walk goes on into
 * older history. Only a lost sign-in, a rate limit and Polar refusing everything end the walk.
 */
async function walkStream(
	run: Run,
	stream: RangeStream,
	cursor: Cursor,
	segments: DaySegment[],
	walk: Walk,
): Promise<void> {
	const plan = PLANS[stream];
	const list = segments.flatMap(({ kind, from, to }) =>
		windows(from, to, plan.windowDays).map((w) => ({ kind, w })),
	);
	const unread = new Set(
		list.filter(({ kind }) => kind === "again").map(({ w }) => w),
	);
	const outage = () => walk.refusedInARow >= REFUSALS_IN_A_ROW;
	const payDebts = async () => {
		await walk.debt.pay(grantSpan(run), plan.windowDays, (span) =>
			readWindow(run, stream, span, walk),
		);
		if (!walk.failure && stream === "training_sessions")
			await payOwedSessions(run, walk);
		// Days Polar has refused for long do not keep the older history from its turn.
		if (walk.progressed > 0) walk.refusedInARow = 0;
	};
	let paid = false;
	let asked = 0;
	for (const { kind, w } of list) {
		if (kind === "history" && !paid) {
			paid = true;
			await payDebts();
		}
		if (walk.failure || outage()) break;
		if (asked >= plan.maxWindowsPerRun) {
			walk.deferred = true;
			break;
		}
		asked += 1;
		const answer = await readWindow(run, stream, w, walk);
		if (answer.outcome === "stopped") break;
		unread.delete(w);
		if (answer.outcome === "refused") walk.debt.refused(w, answer.counts);
		else if (answer.unreadable) walk.debt.unreadable(answer.unreadable);
		if (kind === "recent") {
			if (w.from <= cursor.next_day && w.to >= cursor.next_day)
				cursor.next_day = addDays(w.to, 1);
		} else if (
			kind === "history" &&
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
	if (!paid && !walk.failure && !outage()) await payDebts();
	for (const w of unread) walk.debt.add(w);
	if (walk.progressed === 0) walk.failure ??= walk.refusal;
	const owed = walk.debt.owed(readAgainFrom(cursor));
	if (owed.length > 0) cursor.owed = owed;
	else delete cursor.owed;
}

const FULL_REFRESH = "A full refresh asks for them again.";

/** What of a stream is missing, in the owner's words; empty when nothing is. */
function missingText(run: Run, stream: Stream, walk: Walk, cursor: Cursor) {
	const text: string[] = [];
	const asked = (cursor.owed ?? []).flatMap((span) =>
		span.read || isGivenUp(span)
			? []
			: (daysWithin(span, grantSpan(run)) ?? []),
	);
	const count = (spans: readonly Window[]) =>
		spans.reduce((sum, span) => sum + dayCount(span), 0);
	if (asked.length > 0)
		text.push(
			`Polar did not give ${count(asked)} day(s); the next syncs ask for them again, and the other days are saved.`,
		);
	const days = count(walk.debt.gaveUp.filter((span) => !span.read));
	if (days > 0)
		text.push(
			`Polar refused ${days} day(s) on three different days, so they are no longer asked for. ${FULL_REFRESH}`,
		);
	const gone = [...walk.absent].filter((day) =>
		walk.debt.isGivenUpOn(day),
	).length;
	if (walk.absent.size > gone)
		text.push(
			`Polar left ${walk.absent.size - gone} day(s) out of its answer; the next syncs ask for them again.`,
		);
	if (gone > 0)
		text.push(
			`Polar has nothing for ${gone} day(s), asked for on three different days, so they are no longer asked for. ${FULL_REFRESH}`,
		);
	const misshapen = walk.unreadable - walk.absent.size;
	if (misshapen > 0)
		text.push(
			`${misshapen} record(s) were not in the shape expected and were not saved in full; ${
				walk.debt.gaveUp.some((span) => span.read)
					? `some were asked for on three different days and are now skipped. ${FULL_REFRESH}`
					: "their days are read again on the next sync."
			}`,
		);
	if (walk.undated > 0)
		text.push(
			`${walk.undated} record(s) were not in the shape expected and name no day, so they were left out. A full refresh reads them again.`,
		);
	if (stream !== "training_sessions") return text;
	const givenUp = run.sessionsGivenUp.size;
	const missed = run.sessionsMissed.size - givenUp;
	if (missed > 0)
		text.push(
			`Polar did not give all of ${missed} training session(s); the next syncs ask for them again.`,
		);
	if (givenUp > 0)
		text.push(
			`${givenUp} training session(s) were asked for on three different days and stay without what Polar did not give. ${FULL_REFRESH}`,
		);
	return text;
}

/**
 * Reports a stream: one SKIP_RESULT when it is not whole (what ended the walk first, then what is
 * missing, then the per-run cap), so a run that dropped records never reads as a clean success.
 * Diagnostics name the fields that did not validate, never their values.
 */
async function finish(
	run: Run,
	stream: Stream,
	walk: Walk,
	cursor: Cursor | null,
): Promise<void> {
	const { ctx } = run;
	const issues = run.issues[stream];
	const saved = walk.progressed > 0 || !walk.failure ? cursor : null;
	const missing = saved ? missingText(run, stream, walk, saved) : [];
	const unreadable =
		walk.unreadable +
		walk.undated +
		(stream === "training_sessions" ? run.sessionsMissed.size : 0);
	if (unreadable > 0) {
		await ctx.emit({
			type: "PROGRESS",
			stream,
			count: unreadable,
			message: `${unreadable} record(s) unreadable.`,
		});
	}
	const waiting = stream === "training_sessions" ? owedSessions(run).length : 0;
	const part = {
		// The position names every day still to read, the ones that failed too. The host drops a
		// position sent beside a skip that does not say so.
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
	};
	if (walk.failure) {
		await ctx.emit({
			type: "SKIP_RESULT",
			stream,
			reason: SKIP_REASON[walk.failure.reason],
			recovery_hint: hintFor(walk.failure.reason),
			message: [walk.failure.message, ...missing].join(" "),
			...part,
		});
	} else if (missing.length > 0) {
		// "_deferred" with this hint is what the phone keeps a position for. Without the position it
		// would neither pass these days nor count their tries.
		await ctx.emit({
			type: "SKIP_RESULT",
			stream,
			reason: "polar_flow_days_deferred",
			recovery_hint: { action: "retry_by_runtime", retryable: true },
			message: missing.join(" "),
			...part,
		});
	} else if (walk.deferred || waiting > 0) {
		await ctx.emit(
			moreToCome({
				stream,
				boundary: "days",
				read: walk.progressed,
				positionSaved: true,
				reason:
					stream === "training_sessions"
						? "polar_flow_heart_rate_deferred"
						: "polar_flow_history_deferred",
				message:
					stream === "training_sessions"
						? [
								waiting > 0
									? `${waiting} workout(s) still wait for heart rate samples; the workouts are saved, and the next syncs add the samples.`
									: "",
								walk.deferred
									? "Polar Flow will continue collecting training history on a later sync."
									: "",
							]
								.filter(Boolean)
								.join(" ")
						: "Read as much Polar Flow history as one sync allows; the next sync continues from there.",
			}),
		);
	}
	if (saved) {
		await ctx.emit({ type: "STATE", stream, cursor: { ...saved } });
	}
}

/** What the training position remembers about sessions, for the runs after this one. */
function rememberSessions(run: Run, cursor: Cursor): void {
	const from = readAgainFrom(cursor);
	const read = readDays(cursor);
	cursor.sent = [...run.sent.values()].filter(
		({ day }) => day >= from || !holds(read, day),
	);
	const covered = joined([
		...(run.before.covered ?? []),
		...readDays(run.before),
	]).flatMap((span) => withoutDays(span, read));
	if (covered.length > 0) cursor.covered = covered;
	else delete cursor.covered;
	const owed = [...run.sessionDebt.values()].filter(
		(debt) => !isGivenUp(debt) || debt.day >= from,
	);
	if (owed.length > 0) cursor.heart_rate_pending = owed;
	else delete cursor.heart_rate_pending;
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
	let stop: Failure | null = me.ok ? null : me;
	// Only the profile and the training history need the user id.
	const noUser = me.ok && user === null ? unreadableAnswer() : null;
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
		sessionDebt: new Map(),
		visited: new Set(),
		sessionsMissed: new Set(),
		sessionsGivenUp: new Set(),
		grant: {},
		before: {},
		sent: new Map(),
	};
	for (const stream of streams) {
		const start = (owed: OwedSpan[] = []): Walk => ({
			failure:
				stop ??
				(stream === "profile" || stream === "training_sessions"
					? noUser
					: null),
			deferred: false,
			progressed: 0,
			refusal: null,
			refusedInARow: 0,
			unreadable: 0,
			undated: 0,
			absent: new Set<string>(),
			debt: new DayDebt(owed, today),
		});
		if (stream === "profile") {
			const walk = start();
			if (!walk.failure && me.ok) {
				const undelivered = await deliver(
					ctx,
					"profile",
					profileRecord(me.json),
					issues.profile,
				);
				if (undelivered) {
					walk.unreadable = 1;
					walk.failure = unreadableAnswer();
				}
			}
			await finish(run, stream, walk, null);
			continue;
		}
		const prev = readCursor(ctx.state[stream]);
		run.grant = grantDays(ctx.requested.get(stream)?.time_range);
		if (stream === "training_sessions") {
			run.before = prev;
			run.sent = new Map((prev.sent ?? []).map((entry) => [entry.id, entry]));
			run.sessionDebt = new Map(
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
		const { cursor, segments } = planDays(
			prev,
			today,
			run.grant,
			ctx.collectionMode === "full_refresh" || rescanTraining,
			PLANS[stream],
		);
		const walk = start(cursor.owed);
		if (!walk.failure) await walkStream(run, stream, cursor, segments, walk);
		let saved = cursor;
		if (stream === "training_sessions") {
			await reportHeartRate(run);
			if (
				rescanTraining &&
				segments.length === 0 &&
				prev.floor !== undefined &&
				prev.next_day !== undefined
			) {
				// Nothing to read under this grant: the rescan is still to come.
				saved = { ...prev, floor: prev.floor, next_day: prev.next_day };
			} else {
				saved.heart_rate_version = 1;
			}
			rememberSessions(run, saved);
		}
		await finish(run, stream, walk, saved);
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
