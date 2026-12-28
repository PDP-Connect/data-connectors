#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * COROS Training Hub's browser-session profile. The owner signs in to t.coros.com by hand in the
 * runtime's browser; collection then reads the JSON the web app itself loads, from inside that
 * page, with the access token the app keeps in its own cookie. No credential reaches this code,
 * and the token never leaves the page. Every request is a read: nothing is ever written.
 *
 * Training Hub talks to one of four regional API hosts (teamapi, teameuapi, teamcnapi,
 * teamsgapi.coros.com); the page's region cookie picks it, as it does for the app.
 *
 * Reachability probe: permanently exempt. Every endpoint needs the owner's signed-in session.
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
import { isOutsideTimeRange } from "../../packages/polyfill-connectors/src/time-range.ts";
import {
	accountId,
	activityPage,
	activityRecord,
	dailyRecord,
	dayList,
	LOGIN_EXPIRED,
	plannedRecords,
	profileRecord,
	queryDay,
	REGIONS,
	readEnvelope,
	regionKey,
	schedule,
	TOKEN_INVALID,
} from "./parsers.ts";
import { STREAMS, type Stream, validateRecord } from "./schemas.ts";

export { STREAMS };
export const ORIGIN = "https://t.coros.com";
/** The web app. Signed out, it sends the page on to /login on the same origin. */
export const APP_URL = `${ORIGIN}/`;
export const LOGIN_URL = `${ORIGIN}/login`;
/** The cookies Training Hub keeps its access token and region id in (REGIONCONFIG, production). */
export const TOKEN_COOKIE = "CPL-coros-token";
export const REGION_COOKIE = "CPL-coros-region";
/** The owner's account: cheap, authenticated, and the run's first read. */
export const PROBE_PATH = "/account/query";
export const DASHBOARD_PATH = "/dashboard/query";
/** The activity list's largest page size in the web app. */
export const PAGE_SIZE = 50;
/** Before COROS sold its first watch: the floor of a first read without a grant start. */
export const HISTORY_FLOOR = "2016-01-01";
/** Planned workouts: every run reads this far ahead of today, and all the way back. */
export const PLAN_AHEAD_DAYS = 28;
/** Days per request, per stream. Activities are also paged inside a window. */
export const WINDOW_DAYS: Record<DayStream, number> = {
	activities: 180,
	daily_metrics: 28,
	planned_workouts: 28,
};
/**
 * Days before its cursor a stream reads again every run: a watch syncs days later what it stored,
 * COROS scores days after the fact, and a plan's future days are always re-read because they
 * change. COROS publishes hours of workouts a watch holds, not days of daily data, so activities
 * take four weeks before the last run, and daily metrics the one request of 28 days that ends with
 * it: both longer than any maker of such devices publishes (Polar's 21 days is the most). The
 * cursor stands two days past the run that saved it.
 */
export const OVERLAP_DAYS: Record<DayStream, number> = {
	activities: 28 + 2,
	daily_metrics: WINDOW_DAYS.daily_metrics,
	planned_workouts: PLAN_AHEAD_DAYS + 7,
};
const RATE_LIMIT_RETRIES = 2;
const RATE_LIMIT_FALLBACK_MS = 30_000;
const DAY_MS = 86_400_000;

export type DayStream = Exclude<Stream, "profile">;

/** Each stream's consent and range field, as the manifest declares it. */
export const TIME_RANGE_FIELD: Record<DayStream, "date" | "start_at"> = {
	activities: "start_at",
	daily_metrics: "date",
	planned_workouts: "date",
};

export interface Pacing {
	/** Requests one run may make across every stream; past it, the run stops and the next resumes. */
	maxRequestsPerRun: number;
	maxRetryAfterMs: number;
	requestDelayMs: number;
	/** How long to wait after reloading the app for it to renew an expired token. */
	refreshSettleMs: number;
	sleep: (ms: number) => Promise<void>;
}
export const PACING: Pacing = {
	maxRequestsPerRun: 400,
	maxRetryAfterMs: 60_000,
	requestDelayMs: 1000,
	refreshSettleMs: 3000,
	sleep: politeDelay,
};

// ── In-page fetch: self-contained, origin-checked, bounded, never throws ──
export type PageFetch =
	| { kind: "wrong_origin"; origin: string }
	| { kind: "no_token" }
	| { kind: "no_region" }
	| { kind: "network_error"; message: string }
	| {
			kind: "response";
			status: number;
			contentType: string;
			retryAfter: string | null;
			body: string;
			region: number;
	  };

/**
 * Run a page function where the app's own variables exist. Patchright runs
 * `evaluate` in an isolated world by default: it shares the document and the
 * cookies, but `window.__INITIAL_STATE__` is undefined there. The phone
 * host ignores the extra arguments.
 */
function evaluateInMainWorld<R, A>(
	page: Pick<Page, "evaluate">,
	fn: (arg: A) => R | Promise<R>,
	arg: A,
): Promise<R> {
	// Patchright's fourth `evaluate` argument is `isolatedContext`.
	return Reflect.apply(page.evaluate, page, [fn, arg, undefined, false]);
}

/**
 * Reads an API path on the account's regional host, with the token from the app's cookie, read
 * and sent here and never returned. The function runs from its own source in the page, so it
 * declares no named function: tsx would wrap one in a `__name` helper that only exists here. The region comes from the app's region cookie, else from the
 * app's own initial state, as Training Hub's getRegionConfig picks it.
 */
export async function pageFetch(
	page: Pick<Page, "evaluate">,
	path: string,
): Promise<PageFetch> {
	try {
		const result = await evaluateInMainWorld(
			page,
			async ({ origin, path, tokenCookie, regionCookie, hosts }) => {
				if (location.origin !== origin) {
					return { kind: "wrong_origin", origin: location.origin };
				}
				// No named function in here: tsx wraps one in a `__name` helper the page lacks.
				const cookies: Record<string, string | null> = {};
				for (const raw of document.cookie.split(";")) {
					const part = raw.trim();
					const at = part.indexOf("=");
					if (at <= 0) continue;
					const name = part.slice(0, at);
					if (name !== tokenCookie && name !== regionCookie) continue;
					if (name in cookies) continue;
					try {
						cookies[name] = decodeURIComponent(part.slice(at + 1));
					} catch {
						cookies[name] = null;
					}
				}
				const token = cookies[tokenCookie];
				if (!token) return { kind: "no_token" };
				let region = Number(cookies[regionCookie]);
				if (!hosts[String(region)]) {
					try {
						const state = (window as unknown as { __INITIAL_STATE__?: unknown })
							.__INITIAL_STATE__;
						const parsed =
							typeof state === "string" ? JSON.parse(state) : state;
						region = Number(
							(parsed as { regionId?: unknown } | null)?.regionId,
						);
					} catch {
						region = Number.NaN;
					}
				}
				const host = hosts[String(region)];
				if (!host) return { kind: "no_region" };
				const controller = new AbortController();
				const timer = setTimeout(() => controller.abort(), 30_000);
				try {
					const res = await fetch(`${host}${path}`, {
						credentials: "include",
						headers: {
							accept: "application/json",
							accessToken: token,
							YFHeader: JSON.stringify({ language: "en-US" }),
						},
						signal: controller.signal,
					});
					return {
						kind: "response",
						status: res.status,
						contentType: res.headers.get("content-type") ?? "",
						retryAfter: res.headers.get("retry-after"),
						body: await res.text(),
						region,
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
			{
				origin: ORIGIN,
				path,
				tokenCookie: TOKEN_COOKIE,
				regionCookie: REGION_COOKIE,
				hosts: Object.fromEntries(
					Object.entries(REGIONS).map(([id, { api }]) => [id, api]),
				) as Record<string, string>,
			},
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

/** A run's first read: off the app (about:blank, another origin), go to it once and read again. Never page.url(): PageShim's facade lacks it. */
async function readOnOrigin(
	page: Pick<Page, "evaluate" | "goto">,
	path: string,
): Promise<PageFetch> {
	const first = await pageFetch(page, path);
	if (first.kind !== "wrong_origin") return first;
	await page
		.goto(APP_URL, { waitUntil: "domcontentloaded", timeout: 30_000 })
		.catch((): undefined => undefined);
	return pageFetch(page, path);
}

// ── Classification (Node side) ─────────────────────────────────────────────
type Reason =
	| "collection_interrupted"
	| "sign_in_required"
	| "source_limit_reached"
	| "source_unreadable";
/** A bare object literal, so the reason scan resolves SKIP_REASON[x]. */
const SKIP_REASON: Record<Reason, string> = {
	collection_interrupted: "collection_interrupted",
	sign_in_required: "sign_in_required",
	source_limit_reached: "source_limit_reached",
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
	/** COROS's "login expired": a fresh load of the app, which renews the token, may cure it. */
	refresh?: true;
};
export type Outcome = { ok: true; data: unknown; region: number } | Failure;

const signIn = (message: string): Failure => ({
	ok: false,
	reason: "sign_in_required",
	message,
});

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
	if (r.kind === "wrong_origin" || r.kind === "network_error") {
		return {
			ok: false,
			reason: "collection_interrupted",
			message: `Not read (${r.kind}).`,
		};
	}
	if (r.kind === "no_token") {
		return signIn("The Training Hub page held no session token.");
	}
	if (r.kind === "no_region") {
		return {
			ok: false,
			reason: "source_unreadable",
			message: "The Training Hub page named no region this connector knows.",
		};
	}
	if (r.status === 401 || r.status === 403) {
		return signIn(`COROS asked for sign-in (HTTP ${r.status}).`);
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
	let json: unknown;
	try {
		json = r.status === 200 ? (JSON.parse(r.body) as unknown) : undefined;
	} catch {
		json = undefined;
	}
	const envelope = readEnvelope(json);
	if (envelope.kind === "ok") {
		return { ok: true, data: envelope.data, region: r.region };
	}
	if (envelope.kind === "error") {
		if (envelope.result === LOGIN_EXPIRED) {
			return { ...signIn("COROS said the sign-in expired."), refresh: true };
		}
		if (envelope.result === TOKEN_INVALID) {
			return signIn("COROS refused the session token.");
		}
		// A code, never a message: COROS's messages are localised and may echo input.
		return {
			ok: false,
			reason: "source_unreadable",
			message: `COROS answered result code ${envelope.result.slice(0, 40)}.`,
		};
	}
	return {
		ok: false,
		reason: "source_unreadable",
		message: `HTTP ${r.status} (${r.contentType || "no type"}), not the COROS JSON expected.`,
	};
}

const isLive = (r: PageFetch): boolean => classify(r).ok;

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

/** How long to let the freshly loaded app renew an expired token before asking the owner to sign in. */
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
 * Signed out, or holding a token the app must renew: open the app, which renews a token it can
 * and sends a signed-out owner on to /login. The page is read a few times without navigating,
 * and only then is the owner asked to sign in, on COROS's own page.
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
		await page.goto(APP_URL, {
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
				"Sign in to COROS Training Hub in the secure browser. The import continues on its own once you are signed in.",
			probe: async () => isLive(await readOnOrigin(page, PROBE_PATH)),
			readinessProbe: probeOnPage,
			// The fifth of five streamed options; without all five the owner gets a Continue button.
			readinessProbeOnHandoffPage: true,
			// Without it the watchdog ends the sign-in after about six minutes.
			timeoutSeconds: 30 * 60,
		});
		if (!ready) throw new Error("coros_browser_session_dead");
	};
}

export const ensureSession = makeEnsureSession();

// ── Reads ──────────────────────────────────────────────────────────────────
/** What one run remembers across its reads. */
interface Run {
	/** The one reload of the app a "login expired" may cost per run has been spent. */
	refreshed: boolean;
	requests: number;
}

const LIMIT: Failure = {
	ok: false,
	reason: "source_limit_reached",
	message: "This run made as many requests as one run allows.",
};

/**
 * One read, classified and paced. "Login expired" reloads the app once per run, so the app renews
 * its token, and repeats the read. A 429 waits Retry-After at most twice, while it is within
 * maxRetryAfterMs.
 */
async function fetchData(
	page: Pick<Page, "evaluate" | "goto">,
	path: string,
	p: Pacing,
	run: Run,
	read: typeof readOnOrigin = pageFetch,
): Promise<Outcome> {
	for (let waits = 0; ; ) {
		if (run.requests >= p.maxRequestsPerRun) return LIMIT;
		// Before each request, never after the last.
		if (run.requests > 0) await p.sleep(p.requestDelayMs);
		run.requests += 1;
		const outcome = classify(await read(page, path));
		if (outcome.ok) return outcome;
		if (outcome.refresh && !run.refreshed) {
			run.refreshed = true;
			await page
				.goto(APP_URL, { waitUntil: "domcontentloaded", timeout: 30_000 })
				.catch((): undefined => undefined);
			await p.sleep(p.refreshSettleMs);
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
const CURSOR_VERSION = 2;
const DATE_CURSOR_VERSION = 3;
const DAILY_HISTORY_RECHECK_DAYS = 30;
/**
 * One cursor per day stream: every record whose day lies in [history_from, next_day) has been
 * delivered under the stream's grant, and `floor` is how far back delivery must still reach.
 * Daily metrics and planned workouts walk `history_from` down to `floor` over as many runs as
 * the request budget needs; until it reaches `floor` the stream is incomplete. Days are
 * YYYY-MM-DD; `v` is the cursor's shape.
 */
export interface DayCursor {
	v: typeof CURSOR_VERSION | typeof DATE_CURSOR_VERSION;
	floor: string;
	history_from: string;
	next_day: string;
	/** Daily metrics: date the last complete walk finished, not when it began. */
	last_whole_walk?: string;
	/** The backward walk reached its floor, but still has unfinished work. */
	whole_walk_pending?: true;
	/** Windows whose rows were not all readable, though the walk moved past them. */
	history_debt?: HistoryDebt[];
	/** The COROS user the position is of. Absent from a position saved before it was kept. */
	account?: string;
	/**
	 * Planned workouts only: per COROS user, the ids saved from the days the next run reads again,
	 * and older ones no run could check yet, or another user's list still holds.
	 */
	planned?: Record<string, string[]>;
	/** Of the last account's `planned`: the ids the last whole read no longer listed, and since what day. */
	planned_missing?: Record<string, string>;
}
type HistoryDebt = { from: string; to: string };
type Range = { since?: string; until?: string };

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const isDay = (value: unknown): value is string =>
	typeof value === "string" && DAY_RE.test(value) && utcDay(value) === value;

export const addDays = (day: string, n: number): string =>
	new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS)
		.toISOString()
		.slice(0, 10);

const utcDay = (value: string | undefined): string | undefined => {
	if (value === undefined) return undefined;
	const ms = Date.parse(value);
	return Number.isFinite(ms)
		? new Date(ms).toISOString().slice(0, 10)
		: undefined;
};

/**
 * A saved cursor, kept only when its shape and days parse and agree: anything else starts
 * afresh. A version 1 cursor delivered [floor, next_day), so it migrates with that floor as
 * its history_from and the walk then continues below it.
 */
export function readCursor(
	value: unknown,
	stream: DayStream,
): DayCursor | null {
	// Up to version 2, a date stream's cursor also counted the day before the grant's start.
	const migrate = (cursor: DayCursor): DayCursor => {
		if (stream === "activities" || cursor.v === DATE_CURSOR_VERSION) return cursor;
		const start =
			cursor.floor === HISTORY_FLOOR ? cursor.floor : addDays(cursor.floor, 1);
		const floor = start < cursor.next_day ? start : cursor.next_day;
		return {
			...cursor,
			v: DATE_CURSOR_VERSION,
			floor,
			history_from: cursor.history_from < floor ? floor : cursor.history_from,
			...(cursor.history_debt && {
				history_debt: cursor.history_debt.flatMap(({ from, to }) =>
					to < floor ? [] : [{ from: from < floor ? floor : from, to }],
				),
			}),
		};
	};
	if (typeof value !== "object" || value === null) return null;
	const { v, floor, history_from, next_day } = value as Record<string, unknown>;
	if (!isDay(floor) || !isDay(next_day) || floor > next_day) return null;
	if (v === 1) {
		return migrate({ v: CURSOR_VERSION, floor, history_from: floor, next_day });
	}
	if (
		(v !== CURSOR_VERSION && (stream === "activities" || v !== DATE_CURSOR_VERSION)) ||
		!isDay(history_from)
	) return null;
	if (history_from < floor || history_from > next_day) return null;
	const { account, history_debt, planned, planned_missing, retry, last_whole_walk, whole_walk_pending } =
		value as Record<string, unknown>;
	if (history_debt !== undefined && !Array.isArray(history_debt)) return null;
	const windows = [
		...(history_debt ?? []),
		...(retry === undefined ? [] : [retry]),
	];
	const debt = new Map<string, HistoryDebt>();
	for (const window of windows) {
		if (!window || typeof window !== "object") return null;
		const { from, to } = window as Record<string, unknown>;
		if (!isDay(from) || !isDay(to) || from > to) return null;
		debt.set(debtKey({ from, to }), { from, to });
	}
	return migrate({
		v,
		floor,
		history_from,
		next_day,
		...(stream === "daily_metrics" && isDay(last_whole_walk) ? { last_whole_walk } : {}),
		...(stream === "daily_metrics" && whole_walk_pending === true ? { whole_walk_pending: true as const } : {}),
		...(debt.size > 0 ? { history_debt: [...debt.values()] } : {}),
		...(typeof account === "string" ? { account } : {}),
		...(planned && typeof planned === "object" && !Array.isArray(planned)
			? {
					planned: Object.fromEntries(
						Object.entries(planned).map(([user, ids]) => [
							user,
							Array.isArray(ids)
								? ids.filter((id) => typeof id === "string")
								: [],
						]),
					),
				}
			: {}),
		...(planned_missing &&
		typeof planned_missing === "object" &&
		!Array.isArray(planned_missing)
			? {
					planned_missing: Object.fromEntries(
						Object.entries(planned_missing).filter(([, day]) => isDay(day)),
					),
				}
			: {}),
	});
}

const debtKey = ({ from, to }: HistoryDebt): string => `${from}/${to}`;

/** One window of a plan, and which part of the delivered interval reading it extends. */
export interface PlanWindow {
	from: string;
	to: string;
	kind: "forward" | "recent" | "gap" | "history";
}

/** The days one stream reads this run, in read order, and the floor its cursor will carry. */
export interface DayPlan {
	from: string;
	to: string;
	floor: string;
	/** The cursor's next_day before this run, when this run builds on it. */
	kept?: string;
	/** Oldest day already delivered before this run's history windows, when it builds on one. */
	history_from: string;
	/** This run starts or extends a whole daily history walk. */
	wholeWalk?: true;
	windows: PlanWindow[];
}
/**
 * The first and last day that one stream may read. A date stream has no slack: a day that the
 * grant excludes can be read but not stored, and the cursor would then count it as delivered.
 * Activities are instants, so theirs get a day each side for the owner's time zone.
 */
function allowedDays(stream: DayStream, range: Range | undefined, today: string) {
	const since = utcDay(range?.since);
	const until = utcDay(range?.until);
	const horizon =
		stream === "planned_workouts"
			? addDays(today, PLAN_AHEAD_DAYS)
			: // Today in UTC+14.
				addDays(today, 1);
	const last = until === undefined ? undefined
		: addDays(until, stream === "activities" ? 1 : -1);
	return {
		floor: since === undefined ? HISTORY_FLOOR
			: stream === "activities" ? addDays(since, -1) : since,
		to: last !== undefined && last < horizon ? last : horizon,
	};
}

/**
 * Pure: one stream's plan, inside `allowedDays`. Without a grant start every stream's floor is
 * HISTORY_FLOOR. Activities walk forward from the floor (or from
 * the overlap before their cursor). Daily metrics and planned workouts read their newest days
 * first, then any gap since their cursor, then history windows newest-to-oldest below what an
 * earlier run already delivered, down to the floor: a run cut short by the request budget or a
 * failure leaves the cursor at the first unread day, empty windows advance it like any other,
 * and the next run reads the newest days again before resuming the walk. The schedule endpoint
 * takes the same start/end window query as the others and nothing in this connector shows COROS
 * limiting how far back it serves, so planned workouts walk back the same way.
 */
export function planDays(
	stream: DayStream,
	previous: DayCursor | null,
	range: Range | undefined,
	fullRefresh: boolean,
	today: string,
): DayPlan {
	const { floor, to } = allowedDays(stream, range, today);
	if (stream === "activities") {
		if (
			previous &&
			!fullRefresh &&
			floor >= previous.floor &&
			floor <= previous.next_day
		) {
			const resume = addDays(previous.next_day, -OVERLAP_DAYS[stream]);
			const from = resume > floor ? resume : floor;
			return {
				from,
				to,
				floor,
				kept: previous.next_day,
				history_from: floor,
				windows: windowsOf(from, to, WINDOW_DAYS[stream]).map((w) => ({
					...w,
					kind: "forward" as const,
				})),
			};
		}
		return {
			from: floor,
			to,
			floor,
			history_from: floor,
			windows: windowsOf(floor, to, WINDOW_DAYS[stream]).map((w) => ({
				...w,
				kind: "forward" as const,
			})),
		};
	}
	const size = WINDOW_DAYS[stream];
	// The newest days, read every run before any history: the last window for daily metrics,
	// the past week through the planned horizon for planned workouts.
	const recentFrom =
		to < floor
			? floor
			: stream === "planned_workouts" && to >= today
				? addDays(today, -7) > floor
					? addDays(today, -7)
					: floor
				: addDays(to, -(size - 1)) > floor
					? addDays(to, -(size - 1))
					: floor;
	const end = addDays(to, 1);
	const usable =
		previous &&
		!fullRefresh &&
		previous.next_day >= floor &&
		previous.history_from <= addDays(to, 1)
			? { ...previous, next_day: previous.next_day < end ? previous.next_day : end }
			: null;
	const overlapFrom = usable && addDays(usable.next_day, -OVERLAP_DAYS[stream]);
	// A completed legacy position has no date, so its first monthly recheck is due.
	// An unfinished backward walk already has a saved place: do not restart it.
	const monthlyDue =
		stream === "daily_metrics" &&
		usable &&
		usable.history_from <= floor &&
		!usable.whole_walk_pending &&
		(!usable.last_whole_walk ||
			usable.last_whole_walk <= addDays(today, -DAILY_HISTORY_RECHECK_DAYS));
	// Reuse the ordinary gap windows first, then walk backward below them.
	// A pause must not make the days since the previous run wait behind history.
	const historyFrom = monthlyDue
		? overlapFrom && overlapFrom < recentFrom
			? overlapFrom > floor
				? overlapFrom
				: floor
			: recentFrom
		: usable
			? usable.history_from > floor
				? usable.history_from
				: floor
			: recentFrom;
	const wholeWalk =
		stream === "daily_metrics" &&
		(!usable || monthlyDue || usable.history_from > floor || usable.whole_walk_pending);
	const windows: PlanWindow[] = windowsOf(recentFrom, to, size).map((w) => ({
		...w,
		kind: "recent" as const,
	}));
	if (overlapFrom && overlapFrom < recentFrom) {
		// The overlap counts from the last run, not from today: after a pause its days lie before
		// the newest window. Read after the newest, oldest first, so the cursor only advances over
		// them contiguously.
		const gapFrom = overlapFrom > historyFrom ? overlapFrom : historyFrom;
		windows.push(
			...windowsOf(gapFrom, addDays(recentFrom, -1), size).map((w) => ({
				...w,
				kind: "gap" as const,
			})),
		);
	}
	for (
		let end = addDays(historyFrom, -1);
		end >= floor;
		end = addDays(end, -size)
	) {
		const from = addDays(end, -(size - 1));
		windows.push({
			from: from > floor ? from : floor,
			to: end,
			kind: "history",
		});
	}
	return {
		from: windows[0]?.from ?? floor,
		to,
		floor,
		...(usable ? { kept: usable.next_day } : {}),
		history_from: historyFrom,
		...(wholeWalk ? { wholeWalk: true as const } : {}),
		windows,
	};
}

/** Consecutive windows of at most `size` days covering [from, to], oldest first. */
export function windowsOf(
	from: string,
	to: string,
	size: number,
): Array<{ from: string; to: string }> {
	const windows: Array<{ from: string; to: string }> = [];
	for (let at = from; at <= to; at = addDays(at, size)) {
		const end = addDays(at, size - 1);
		windows.push({ from: at, to: end < to ? end : to });
	}
	return windows;
}

export const activitiesPath = (
	window: { from: string; to: string },
	pageNumber: number,
): string =>
	`/activity/query?size=${PAGE_SIZE}&pageNumber=${pageNumber}&startDay=${queryDay(window.from)}&endDay=${queryDay(window.to)}`;
export const dayDetailPath = (window: { from: string; to: string }): string =>
	`/analyse/dayDetail/query?startDay=${queryDay(window.from)}&endDay=${queryDay(window.to)}`;
export const schedulePath = (window: { from: string; to: string }): string =>
	`/training/schedule/query?startDate=${queryDay(window.from)}&endDate=${queryDay(window.to)}`;

// ── Collect ────────────────────────────────────────────────────────────────
/** Structural, so the desktop runtime and test fakes both satisfy it. */
export type CorosCollectContext = Pick<
	BrowserCollectContext,
	"collectionMode" | "emit" | "emitRecord" | "requested" | "state"
> & { page: Pick<Page, "evaluate" | "goto"> };

const SHAPELESS = (what: string): Failure => ({
	ok: false,
	reason: "source_unreadable",
	message: `${what} was not in the shape expected.`,
});

/** Built records of one window, or why the window could not be read. */
type WindowRead = { ok: true; built: Array<RecordData | null>; short?: true } | Failure;

/** Every record of one window: activities page by page, the others in one request. */
async function readWindow(
	ctx: CorosCollectContext,
	stream: DayStream,
	window: { from: string; to: string },
	p: Pacing,
	run: Run,
): Promise<WindowRead> {
	if (stream === "daily_metrics") {
		const outcome = await fetchData(ctx.page, dayDetailPath(window), p, run);
		if (!outcome.ok) return outcome;
		const rows = dayList(outcome.data);
		if (rows === null) return SHAPELESS("A day-detail answer");
		// COROS may answer a few days either side; each day is the window's that holds it.
		const built = rows
			.map(dailyRecord)
			.filter(
				(record) =>
					record === null ||
					(String(record.date) >= window.from &&
						String(record.date) <= window.to),
			);
		return { ok: true, built };
	}
	if (stream === "planned_workouts") {
		const outcome = await fetchData(ctx.page, schedulePath(window), p, run);
		if (!outcome.ok) return outcome;
		const value = schedule(outcome.data);
		if (value === null) return SHAPELESS("A training-schedule answer");
		const built = plannedRecords(value)
			.map((r) => (r.ok ? r.record : null))
			.filter(
				(record) =>
					record === null ||
					(String(record.date) >= window.from &&
						String(record.date) <= window.to),
			);
		return { ok: true, built };
	}
	const first = await readActivities(ctx, window, p, run);
	if (!first.ok || first.listed.size >= first.count) return first;
	// COROS counts more activities than its pages gave: read the window once
	// more. An empty answer, or one without a count, never cancels the first.
	const second = await readActivities(ctx, window, p, run);
	if (!second.ok) return second;
	const byActivity = ({ listed }: typeof first) =>
		new Map([...listed].map(([row, record]) => [record?.id ?? row, record]));
	// The activities of both are taken, each once in its later form. The days
	// stay owed unless the two together hold all that COROS counted.
	const both = new Map([...byActivity(first), ...byActivity(second)]);
	const built = [...both.values()];
	return both.size >= Math.max(first.count, second.count)
		? { ok: true, built }
		: { ok: true, built, short: true };
}

async function readActivities(
	ctx: CorosCollectContext,
	window: { from: string; to: string },
	p: Pacing,
	run: Run,
): Promise<
	| {
			ok: true;
			built: Array<RecordData | null>;
			/** Each different row the pages gave, with its record. */
			listed: Map<string, RecordData | null>;
			count: number;
	  }
	| Failure
> {
	const built: Array<RecordData | null> = [];
	const listedRows = new Map<string, RecordData | null>();
	let count = 0;
	const done = () => ({ ok: true as const, built, listed: listedRows, count });
	let advertisedTotalPage: number | null = null;
	let populatedTotalPage = 0;
	for (let pageNumber = 1; ; pageNumber += 1) {
		const path = activitiesPath(window, pageNumber);
		const outcome = await fetchData(ctx.page, path, p, run);
		if (!outcome.ok) return outcome;
		let listed = activityPage(outcome.data);
		if (listed === null) return SHAPELESS("An activity-list answer");
		// A reread can report a smaller or missing total. Keep evidence that
		// a later page exists so the window cannot finish before reading it.
		if (listed.totalPage !== null) {
			advertisedTotalPage = Math.max(
				advertisedTotalPage ?? 0,
				listed.totalPage,
			);
		}
		if (
			listed.rows.length === 0 &&
			advertisedTotalPage !== null &&
			(pageNumber < advertisedTotalPage || pageNumber <= populatedTotalPage)
		) {
			// Retry an expected page, including the last page advertised by a populated answer.
			// An unadvertised empty page can still end an empty or exact-multiple window.
			const reread = await fetchData(ctx.page, path, p, run);
			if (!reread.ok) return reread;
			listed = activityPage(reread.data);
			if (listed === null) return SHAPELESS("An activity-list answer");
			if (listed.totalPage !== null) {
				advertisedTotalPage = Math.max(advertisedTotalPage, listed.totalPage);
			}
			if (listed.rows.length === 0) {
				return {
					ok: false,
					reason: "collection_interrupted",
					message:
						"COROS returned an empty activity page where records were expected. Sync again to complete this period.",
				};
			}
		}
		built.push(...listed.rows.map(activityRecord));
		for (const row of listed.rows)
			listedRows.set(JSON.stringify(row), activityRecord(row));
		count = Math.max(count, listed.count ?? 0);
		if (listed.rows.length === 0) return done();
		if (listed.totalPage !== null)
			populatedTotalPage = Math.max(populatedTotalPage, listed.totalPage);
		if (advertisedTotalPage !== null) {
			if (pageNumber >= advertisedTotalPage) return done();
		} else if (listed.rows.length < PAGE_SIZE) {
			return done();
		}
	}
}

/** Emits only a clean record: one that fails its schema is counted unreadable instead. */
async function emitClean(
	ctx: CorosCollectContext,
	stream: Stream,
	record: RecordData,
): Promise<boolean> {
	const check = validateRecord(stream, record);
	if (!check.ok || check.anomalies?.length) return false;
	await ctx.emitRecord(stream, record);
	return true;
}

/**
 * `saved` is how many records this run read, when its position is saved and still lists the days
 * not read or not readable. Without that word the app drops the position, and those days with it.
 */
async function finishStream(
	ctx: CorosCollectContext,
	stream: Stream,
	unreadable: number,
	failure: Failure | null,
	saved: number | null = null,
): Promise<void> {
	if (unreadable > 0) {
		// A count, never an id or a value.
		await ctx.emit({
			type: "PROGRESS",
			stream,
			count: unreadable,
			message: `${unreadable} record(s) unreadable.`,
		});
	}
	if (failure) {
		await ctx.emit({
			type: "SKIP_RESULT",
			stream,
			reason: SKIP_REASON[failure.reason],
			recovery_hint: hintFor(failure.reason),
			message: failure.message,
			...(saved === null
				? {}
				: {
						continuation: {
							boundary: "days",
							considered: saved + 1,
							covered: saved,
							owner: "runtime" as const,
							remaining: true as const,
							slice_start: 0,
							slice_end: saved,
						},
					}),
		});
	}
}

/** One day stream: its planned windows in order, then its cursor over what it read. */
async function collectDays(
	ctx: CorosCollectContext,
	stream: DayStream,
	p: Pacing,
	run: Run,
	today: string,
	account: string | null,
): Promise<Failure | null> {
	const range = ctx.requested.get(stream)?.time_range;
	const stored = readCursor(ctx.state[stream], stream);
	// Another COROS user's position says nothing about what this one's days hold.
	const previousCursor =
		stored?.account !== undefined &&
		account !== null &&
		stored.account !== account
			? null
			: stored;
	const owner = account ?? stored?.account;
	const plan = planDays(
		stream,
		previousCursor,
		range,
		ctx.collectionMode === "full_refresh",
		today,
	);
	// No allowed calendar days: leave the previously saved position and debt intact.
	if (stream !== "activities" && plan.floor > plan.to) return null;
	// Activities read a day past the grant's end for the owner's time zone. Those that start at or
	// after it are left out here rather than handed to the runtime to withhold, which would keep
	// every cursor of the run from saving; the cursor stops at the first such day instead.
	const untilMs =
		stream === "activities" && range?.until !== undefined
			? Date.parse(range.until)
			: Number.NaN;
	let beyond: string | null = null;
	let unreadable = 0;
	let failure: Failure | null = null;
	let readTo: string | null = null;
	let historyFrom = plan.history_from;
	let nextDay = plan.kept;
	// A scoped re-read may not prove the rest of an old window. Only plan a
	// saved window when this run can read it whole; retain all other debt. One
	// longer than a request is owed, and read, in pieces.
	const readable = (w: HistoryDebt): boolean =>
		w.from >= plan.floor && w.to <= plan.to;
	const debt = new Map<string, HistoryDebt>(
		(ctx.collectionMode !== "full_refresh"
			? (previousCursor?.history_debt ?? [])
			: []
		)
			.flatMap((w) =>
				readable(w) ? windowsOf(w.from, w.to, WINDOW_DAYS[stream]) : [w],
			)
			.map((w) => [debtKey(w), w]),
	);
	/**
	 * Owes a window with an unreadable row. The newest days are read again from a later day each
	 * run, so a window joins the owed ones it overlaps instead of adding one a run.
	 */
	const owe = ({ from, to }: HistoryDebt): void => {
		const joined = { from, to };
		for (const [key, owed] of debt) {
			if (owed.from > to || owed.to < from) continue;
			debt.delete(key);
			if (owed.from < joined.from) joined.from = owed.from;
			if (owed.to > joined.to) joined.to = owed.to;
		}
		debt.set(debtKey(joined), joined);
	};
	const historyKeys = new Set(
		plan.windows.filter((w) => w.kind === "history").map(debtKey),
	);
	// A workout's id holds its day, so one moved to another day, or taken off the calendar, leaves
	// its old id behind.
	const saved = new Set(
		stream === "planned_workouts" && account !== null
			? stored?.planned?.[account]
			: [],
	);
	// Two COROS users can have a workout under the same id, which is one record here.
	const othersHold = new Set(
		Object.entries(stored?.planned ?? {}).flatMap(([user, ids]) =>
			user === account ? [] : ids,
		),
	);
	const holds = (w: HistoryDebt, id: string): boolean =>
		id.slice(0, 10) >= w.from && id.slice(0, 10) <= w.to;
	const owed = [...debt.values()].filter(
		(w) => readable(w) && !historyKeys.has(debtKey(w)),
	);
	// Days older than this run reads, whose saved ids no run could check yet.
	const unchecked = [...saved]
		.filter(
			(id) =>
				holds({ from: plan.floor, to: plan.to }, id) &&
				!othersHold.has(id) &&
				!plan.windows.some((w) => holds(w, id)) &&
				!owed.some((w) => holds(w, id)),
		)
		.map((id) => id.slice(0, 10))
		.sort();
	const retries = [
		...owed,
		...windowsOf(
			unchecked[0] ?? plan.to,
			unchecked.at(-1) ?? addDays(plan.to, -1),
			WINDOW_DAYS[stream],
		),
	].map((w) => ({ ...w, kind: "debt" as const }));
	const windows = [
		...plan.windows.filter((w) => w.kind !== "history"),
		...retries,
		...plan.windows.filter((w) => w.kind === "history"),
	];
	const recentFrom = plan.windows.find((w) => w.kind === "recent")?.from;
	const gapPending = plan.windows.some((w) => w.kind === "gap");
	const seen = new Set<string>();
	/** The windows read through with every row readable. */
	const whole = new Set<HistoryDebt>();
	let advanced = false;
	for (const window of windows) {
		const read = await readWindow(ctx, stream, window, p, run);
		if (!read.ok) {
			failure = read;
			break;
		}
		// Bad rows among readable ones are counted and passed, so one row cannot pin the cursor;
		// their window is owed, and read again every run. A window whose every row is bad looks like a changed
		// shape rather than a bad row, so it stops here and keeps the cursor before it.
		let readableRows = 0;
		const unreadableBefore = unreadable;
		for (const record of read.built) {
			if (record === null) {
				unreadable += 1;
				continue;
			}
			readableRows += 1;
			if (Number.isFinite(untilMs)) {
				const startMs = Date.parse(String(record.start_at));
				if (Number.isFinite(startMs) && startMs >= untilMs) {
					const day =
						typeof record.start_date === "string"
							? record.start_date
							: String(record.start_at).slice(0, 10);
					if (beyond === null || day < beyond) beyond = day;
					continue;
				}
			}
			const id = String(record.id);
			if (seen.has(id)) continue;
			if (await emitClean(ctx, stream, record)) seen.add(id);
			else {
				unreadable += 1;
				readableRows -= 1;
			}
		}
		if (unreadable === unreadableBefore) whole.add(window);
		// Rows COROS counts and did not give are owed like unreadable ones.
		const incomplete = unreadable > unreadableBefore || read.short === true;
		if (window.kind === "history" || window.kind === "debt") {
			if (incomplete) owe(window);
			else debt.delete(debtKey(window));
			if (window.kind === "history") historyFrom = window.from;
			advanced = true;
			continue;
		}
		if (read.built.length > 0 && readableRows === 0) {
			failure = SHAPELESS(`Every ${stream} row of one window`);
			break;
		}
		if (incomplete) owe(window);
		// The last gap window meets the newest days, already read this run.
		const through = addDays(
			window.kind === "gap" && addDays(window.to, 1) === recentFrom
				? plan.to
				: window.to,
			1,
		);
		if (
			(window.kind === "gap" || !gapPending) &&
			(nextDay === undefined || through > nextDay)
		) {
			nextDay = through;
		}
		readTo = window.to;
		advanced = true;
	}
	// An owed window is read again on every run by itself: it must not hold back the date of a
	// walk that reached every other day, or one row COROS never repairs ends the monthly recheck.
	const walkCut = failure !== null;
	if (debt.size > 0 && failure === null) {
		failure = {
			ok: false,
			reason: "collection_interrupted",
			message:
				"Some COROS records could not be read. The next run reads their days again.",
		};
	}
	// An id COROS no longer lists is deleted only once every newer day, where a moved workout would
	// be, was read whole, and only if the calendar listed anything: COROS leaves the lists out of an
	// empty calendar's answer, so a changed answer looks just like one. COROS gives no total either,
	// so one read may be cut short: the id must be missing from whole reads on two days, with none
	// between that lists it. The app takes no delete dated outside the range asked for.
	const oldest = [...saved].sort()[0]?.slice(0, 10) ?? "";
	const provable =
		seen.size > 0 && windows.every((w) => whole.has(w) || w.to < oldest);
	const checked = (id: string): boolean =>
		provable &&
		[...whole].some((w) => holds(w, id)) &&
		!(range && isOutsideTimeRange(range, id.slice(0, 10), "date"));
	const missedBefore =
		(stored?.account === account ? stored?.planned_missing : undefined) ?? {};
	const missing = [...saved].filter((id) => checked(id) && !seen.has(id));
	const gone = missing.filter((id) => (missedBefore[id] ?? today) < today);
	const missingOnce = Object.fromEntries(
		[...saved]
			.filter(
				(id) =>
					!seen.has(id) &&
					!gone.includes(id) &&
					(missing.includes(id) || missedBefore[id] !== undefined),
			)
			.map((id) => [id, missedBefore[id] ?? today]),
	);
	for (const id of gone) {
		// The record is the other user's as well: only this one's claim to it ends.
		if (othersHold.has(id)) continue;
		await ctx.emitRecord(stream, { id, date: id.slice(0, 10), deleted: true });
	}
	if (missing.length > gone.length) {
		await ctx.emit({
			type: "PROGRESS",
			stream,
			count: missing.length - gone.length,
			message: `COROS no longer lists ${missing.length - gone.length} planned workout(s) saved before. They stay until a sync on a later day does not find them either.`,
		});
	}
	if (saved.size > 0 && seen.size === 0 && failure === null) {
		await ctx.emit({
			type: "PROGRESS",
			stream,
			count: saved.size,
			message: `COROS answered with an empty training calendar. ${saved.size} planned workout(s) saved before were kept.`,
		});
	}
	let cursor: DayCursor | null = null;
	if (stream !== "activities") {
		// A failure above already skipped the stream, so it stays incomplete until a later
		// run walks history_from down to the floor; the cursor names the first unread day.
		if (nextDay !== undefined) {
			// The next run reads its overlap again; an older id is kept only until a run checked it.
			const rereadFrom = addDays(nextDay, -OVERLAP_DAYS[stream]);
			const planned = [...new Set([...saved, ...seen])].filter(
				(id) =>
					!gone.includes(id) &&
					(id >= rereadFrom ||
						missingOnce[id] !== undefined ||
						othersHold.has(id) ||
						(saved.has(id) && !checked(id))),
			);
			const finishedWalk =
				plan.wholeWalk &&
				historyFrom <= plan.floor &&
				nextDay >= addDays(plan.to, 1) &&
				!walkCut;
			const lastWalk = finishedWalk
				? today
				: ctx.collectionMode !== "full_refresh"
					? previousCursor?.last_whole_walk
					: undefined;
			cursor = {
				v: DATE_CURSOR_VERSION,
				floor: plan.floor,
				history_from: historyFrom,
				next_day: nextDay,
				...(stream === "daily_metrics" && lastWalk ? { last_whole_walk: lastWalk } : {}),
				// At the floor the position alone no longer distinguishes an unfinished walk
				// from a completed legacy one. Keep that distinction until a run is not cut.
				...(stream === "daily_metrics" && plan.wholeWalk && !finishedWalk && historyFrom <= plan.floor
					? { whole_walk_pending: true as const } : {}),
				...(debt.size > 0 ? { history_debt: [...debt.values()] } : {}),
				...(owner !== undefined ? { account: owner } : {}),
				...(stream === "planned_workouts" && account !== null
					? {
							planned: { ...stored?.planned, [account]: planned },
							...(Object.keys(missingOnce).length > 0
								? { planned_missing: missingOnce }
								: {}),
						}
					: {
							...(stored?.planned ? { planned: stored.planned } : {}),
							...(stored?.planned_missing
								? { planned_missing: stored.planned_missing }
								: {}),
						}),
			};
		}
	} else {
		// The cursor moves only over days read through; a run that read none keeps the old one.
		const readThrough = readTo === null ? undefined : addDays(readTo, 1);
		const reached =
			readThrough !== undefined && beyond !== null && beyond < readThrough
				? beyond
				: readThrough;
		const next =
			plan.kept !== undefined && (reached === undefined || plan.kept > reached)
				? plan.kept
				: reached;
		if (next !== undefined) {
			cursor = {
				v: CURSOR_VERSION,
				floor: plan.floor,
				history_from: plan.floor,
				next_day: next,
				...(debt.size > 0 ? { history_debt: [...debt.values()] } : {}),
				...(owner !== undefined ? { account: owner } : {}),
			};
		}
	}
	if (cursor) await ctx.emit({ type: "STATE", stream, cursor });
	const read = cursor ? seen.size : null;
	if (
		read !== null &&
		advanced &&
		failure?.reason === "source_limit_reached" &&
		debt.size === 0
	) {
		await ctx.emit(
			moreToCome({
				stream,
				reason: "coros_browser_history_deferred",
				message:
					"This run read as much COROS history as one run allows. The next sync continues from there.",
				boundary: "days",
				positionSaved: true,
				read,
			}),
		);
	} else {
		await finishStream(ctx, stream, unreadable, failure, read);
	}
	return failure;
}

/**
 * Reads the account first (the only read that may navigate), then each requested stream in turn.
 * A stream that fails reports why and leaves the others to run, except a lost session, which
 * stops every stream after it.
 */
export async function collectCorosBrowser(
	ctx: CorosCollectContext,
	pacing: Partial<Pacing> = {},
	now = new Date(),
): Promise<void> {
	const p = { ...PACING, ...pacing };
	const streams = STREAMS.filter((stream) => ctx.requested.has(stream));
	if (streams.length === 0) return;
	const run: Run = { refreshed: false, requests: 0 };
	// COROS's days are the owner's; UTC's today, with a day's slack in planDays, covers every zone.
	const today = now.toISOString().slice(0, 10);

	const account = await fetchData(ctx.page, PROBE_PATH, p, run, readOnOrigin);
	let stop: Failure | null = account.ok ? null : account;
	const user = account.ok ? accountId(account.data) : null;
	for (const stream of streams) {
		if (stop) {
			await finishStream(ctx, stream, 0, stop);
			continue;
		}
		let failure: Failure | null;
		if (stream === "profile") {
			failure = await collectProfile(ctx, account, p, run);
		} else {
			failure = await collectDays(ctx, stream, p, run, today, user);
		}
		if (
			failure &&
			(failure.reason === "sign_in_required" ||
				failure.reason === "source_limit_reached")
		) {
			stop = failure;
		}
	}
}

async function collectProfile(
	ctx: CorosCollectContext,
	account: Outcome,
	p: Pacing,
	run: Run,
): Promise<Failure | null> {
	if (!account.ok) return account;
	const region = regionKey(account.region);
	if (region === null) return SHAPELESS("The account's region");
	const dashboard = await fetchData(ctx.page, DASHBOARD_PATH, p, run);
	// A dashboard COROS answered in a shape or with a code this connector does not read only
	// leaves the heart-rate fields null, since the account itself was read. Anything that may pass
	// (an outage, a rate limit) or that stops the run skips the stream, so a retry can fill them
	// rather than a record with them emptied.
	if (!dashboard.ok && dashboard.reason !== "source_unreadable") {
		await finishStream(ctx, "profile", 0, dashboard);
		return dashboard;
	}
	let failure: Failure | null = null;
	let unreadable = 0;
	const record = profileRecord(
		account.data,
		dashboard.ok ? dashboard.data : null,
		region,
	);
	if (record === null) failure = SHAPELESS("The account answer");
	else if (!(await emitClean(ctx, "profile", record))) unreadable = 1;
	if (!dashboard.ok && failure === null) {
		await ctx.emit({
			type: "PROGRESS",
			stream: "profile",
			message:
				"The dashboard could not be read; heart-rate fields are left empty.",
		});
	}
	await finishStream(ctx, "profile", unreadable, failure);
	return failure;
}

if (isMainModule(import.meta.url)) {
	runConnector({
		name: "coros_browser",
		validateRecord,
		isTombstone: (stream, data) =>
			stream === "planned_workouts" && data.deleted === true,
		// = connector_key (authoring.md, Naming): the runtime keys the host-browser variable by it.
		browser: { profileName: "coros-browser" },
		probeSession: ({ page }) => probeSession(page),
		probeSessionIsAuthoritative: true,
		ensureSession,
		collect: (ctx: BrowserCollectContext) => collectCorosBrowser(ctx),
	});
}
