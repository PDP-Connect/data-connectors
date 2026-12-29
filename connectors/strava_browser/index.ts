#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP Strava browser connector (v0.1.2).
 *
 * The browser-session profile of the Strava source. `strava` stays the
 * account-export profile; both declare the same source, streams and record
 * contracts, so a reader cannot tell which profile collected an activity
 * except by `freshness` ("live" here, "snapshot" there).
 *
 * Collection runs in the owner's own signed-in strava.com session and reads
 * the JSON behind "My Activities", each activity's detail HTML, and the
 * heartrate stream used by its page. The list is
 * `GET /athlete/training_activities?page=N&per_page=20`, newest first. There
 * is no credential in this code and no credential form: the owner signs in in
 * the browser.
 *
 * The first run inventories the full activity list and emits each summary.
 * Later runs discover new activities at the front of the list, read on when
 * Strava's own total says more of it changed, and backfill
 * the resumable detail queue at MAX_DETAILS_PER_RUN per run, oldest owed
 * first. The stream stays incomplete while any details are still owed.
 *
 * Stream: activities.
 */

import { isMainModule } from "@pdpp/connector-protocol";
import type { Page } from "playwright";
import { manualBrowserLogin } from "../../packages/polyfill-connectors/src/browser-handoff.ts";
import { connectorDiagnostic } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import type {
	BrowserCollectContext,
	EnsureSessionArgs,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	createConnectorFailure,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { openFingerprintCursor } from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import { moreToCome } from "../../packages/polyfill-connectors/src/more-to-come.ts";
import { notedMissing } from "../../packages/polyfill-connectors/src/noted-missing.ts";
import { isOutsideTimeRange } from "../../packages/polyfill-connectors/src/time-range.ts";
import {
	activityGearId,
	parseActivityCalories,
	parseGearNames,
	parseHeartRateStream,
} from "./details.ts";
import {
	activityModelId,
	buildActivityRecord,
	parseTrainingActivitiesPage,
	startInstant,
} from "./parsers.ts";
import { validateRecord } from "./schemas.ts";

const ORIGIN = "https://www.strava.com";
export const TRAINING_URL = `${ORIGIN}/athlete/training`;
export const LOGIN_URL = `${ORIGIN}/login`;
const PROBE_URL = `${ORIGIN}/athlete/training_activities?page=1&per_page=1`;
/** Without X-Requested-With, strava.com answers the list URL with HTML. */
const LIST_HEADERS = {
	Accept: "application/json, text/javascript",
	"X-Requested-With": "XMLHttpRequest",
};
const ACTIVITIES_STREAM = "activities";
const PER_PAGE = 20;
/** Per-run detail budget, not a cap: activities past it stay owed in the
 * cursor and later runs fetch them, so a bounded run (detail pages are
 * fetched one at a time with pauses, and Strava rate limits are retried
 * below) never loses the rest. */
export const MAX_DETAILS_PER_RUN = 100;
export const PAGE_DELAY_MS = 1000;
export const ACTIVITY_DELAY_MS = 1500;
const RATE_LIMIT_RETRIES = 2;
const RATE_LIMIT_DELAY_MS = 30_000;
/**
 * A list read that never got an answer (the fetch failed, the page was off
 * strava.com, or the evaluate itself threw) is tried this many more times.
 * On the mobile PageShim host the page is often still settling right after
 * sign-in, or the app was in the background for a moment, and the fetch
 * fails with "Load failed" or "Failed to fetch"; the next try succeeds.
 */
const TRANSIENT_RETRIES = 2;
export const TRANSIENT_RETRY_DELAY_MS = 3000;
/**
 * The in-page list fetch gives up before the PageShim bridge's 30 s per-call
 * timeout, so a slow answer comes back as a network_error the walk can retry
 * instead of a bridge timeout that ends the run.
 */
const LIST_FETCH_TIMEOUT_MS = 25_000;
const GEAR_LIST_DELAY_MS = 1000;

/** The coverage reasons a browser run can end on; the others are export-only. */
type CoverageReason =
	| "collection_interrupted"
	| "covered_in_full"
	| "nothing_in_range"
	| "records_unreadable"
	| "sign_in_required"
	| "source_limit_reached"
	| "source_unreadable";

/** The SKIP_RESULT reason for each coverage reason a run can end on. */
const SKIP_REASON: Record<CoverageReason, string> = {
	collection_interrupted: "collection_interrupted",
	covered_in_full: "covered_in_full",
	nothing_in_range: "nothing_in_range",
	records_unreadable: "records_unreadable",
	sign_in_required: "sign_in_required",
	source_limit_reached: "source_limit_reached",
	source_unreadable: "source_unreadable",
};

/**
 * The part of the collect context this connector uses. Structural, so the
 * desktop runtime and the PageShim runtime (which has no collection mode and
 * no cursor store) both satisfy it.
 */
export interface StravaCollectContext {
	collectionMode?: BrowserCollectContext["collectionMode"];
	replacesLists?: BrowserCollectContext["replacesLists"];
	emit: BrowserCollectContext["emit"];
	emitRecord: BrowserCollectContext["emitRecord"];
	isRecordSelected?: BrowserCollectContext["isRecordSelected"];
	page: Pick<Page, "context" | "evaluate" | "goto">;
	requested: BrowserCollectContext["requested"];
	/** Both runtimes supply it; only hand-built test contexts omit it. */
	reportStreamFailure?: BrowserCollectContext["reportStreamFailure"];
	state: Record<string, unknown>;
}

export interface StravaCollectOptions {
	/**
	 * Detail pages fetched per run. 0 means the host collects summaries only, so
	 * it owes no details to a later run and reports none.
	 */
	maxDetails?: number;
	pageDelayMs?: number;
	activityDelayMs?: number;
	rateLimitDelayMs?: number;
	/** Base delay before retrying a list read that got no answer. */
	transientRetryDelayMs?: number;
	/**
	 * Throw when the activity list walk stops early after listing some
	 * activities, instead of emitting that prefix. Set by hosts that store
	 * each run's `{ activities }` payload as the newest whole version: there,
	 * a prefix replaces the full list.
	 */
	failRunOnIncompleteList?: boolean;
}

const MAX_DETAIL_ATTEMPTS = 3;
/** The whole list is read again after this long: a run's first pages show no
 * edit further back, and no older activity that took a deleted one's place. */
const LIST_WALK_EVERY_MS = 30 * 86_400_000;

/** True for a time at most `LIST_WALK_EVERY_MS` away, so a wrong clock cannot
 * put the next walk off for longer. */
const isRecentWalk = (at: unknown): boolean =>
	typeof at === "string" &&
	Math.abs(Date.now() - Date.parse(at)) < LIST_WALK_EVERY_MS;

function chooseDetails(
	owed: string[],
	fresh: string[],
	limit: number,
): string[] {
	if (owed.length + fresh.length <= limit) return [...fresh, ...owed];
	// Reserve room for new activities when old debt could fill the run.
	const newCount = Math.min(fresh.length, Math.ceil(limit / 2));
	const oldCount = Math.min(owed.length, limit - newCount);
	return [
		...fresh.slice(0, newCount),
		...owed.slice(0, limit - newCount),
		...fresh.slice(newCount, limit - oldCount),
	];
}

interface ActivitiesState {
	/** IDs whose summary records are already in the Desktop snapshot. */
	known_ids?: string[];
	/** Summary records still waiting for their detail fields, oldest first. */
	pending_detail_ids?: string[];
	/** Marks pending_detail_ids as oldest-first; absent means a legacy
	 * newest-first queue (or, with no queue at all, a pre-queue cursor). */
	pending_detail_order?: "oldest_first";
	detail_attempts?: Array<[string, number]>;
	unavailable_detail_ids?: string[];
	/** Known rows held through a detail-enabled refresh; never send a poorer fallback. */
	refresh_preserve_detail_ids?: string[];
	/** Last attempt of an unavailable detail. */
	unavailable_retried_at?: Array<[string, string]>;
	/** Set after a complete initial inventory; detail work starts next run. */
	list_complete?: boolean;
	/** Strava's own count when the list was last known whole. Absent while a row in it is unreadable, so every run reads the whole list until it is not. */
	list_total?: number;
	/** When the last read of the whole list began. */
	list_walked_at?: string;
	/** A read of the whole list still owed: every page before `page` was read
	 * since `started_at`, when Strava counted `total` activities. */
	list_walk?: { page: number; started_at: string; total: number };
	/** By how many a read from page 1 last ended short of Strava's total. */
	list_gap?: number;
	/** The list row of each known activity, as last saved: a changed one is saved again. */
	fingerprints?: Record<string, string>;
	/** Earliest requested full-date represented by known_ids, when range-limited. */
	requested_since?: string | null;
	/** Exclusive end of the last requested date window, when bounded. */
	requested_until?: string | null;
}

/**
 * What a list read returns. It never throws: a throw from the evaluate itself
 * (a PageShim bridge timeout, a page that navigated away mid-call) and
 * PageShim's null for an evaluate that failed in the page both become a
 * network_error.
 */
type ListResponse =
	| { kind: "wrong_origin"; origin: string }
	| { kind: "network_error"; message: string }
	| {
			kind: "response";
			status: number;
			url: string;
			contentType: string;
			body: string;
	  };

const delay = (ms: number): Promise<void> =>
	ms <= 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, ms));

function isJson(text: string): boolean {
	try {
		JSON.parse(text);
		return true;
	} catch {
		return false;
	}
}

/**
 * Whether the browser profile holds a signed-in strava.com session: asks for
 * the first list entry over the browser context's cookie jar. Signed in,
 * Strava answers 200 with JSON; signed out, 401. It never
 * navigates, so it is safe to run while the owner is part way through
 * signing in, including on another origin during single sign-on.
 */
export async function probeStravaSession(
	page: Pick<Page, "context">,
): Promise<boolean> {
	try {
		const response = await page.context().request.get(PROBE_URL, {
			headers: LIST_HEADERS,
			timeout: 15_000,
		});
		try {
			// Only whether the answer is the signed-in JSON. Whether Strava still
			// sends the list shape this connector reads is collection's question,
			// and it fails closed there; asking it here would send a signed-in
			// owner back to the login page when Strava changes its format.
			return response.status() === 200 && isJson(await response.text());
		} finally {
			await response.dispose();
		}
	} catch {
		return false;
	}
}

export async function ensureStravaSession(
	args: EnsureSessionArgs,
): Promise<void> {
	const { assist, capture, completeAssistance, page, sendInteraction } = args;
	if (await probeStravaSession(page)) {
		return;
	}
	await page.goto(LOGIN_URL, { waitUntil: "domcontentloaded" });
	const ready = await manualBrowserLogin({
		assist,
		capture,
		completeAssistance,
		isProbeSuccessful: (ok) => ok === true,
		message:
			"Sign in to Strava in the secure browser, then continue. Collection starts once the session is verified.",
		page,
		probe: () => probeStravaSession(page),
		readinessProbe: probeStravaSession,
		readinessProbeOnHandoffPage: true,
		sendInteraction,
		timeoutSeconds: 30 * 60,
	});
	if (!ready) {
		throw new Error("strava_session_dead");
	}
}

/** Put the page on strava.com, where the in-page fetch carries the session. */
async function ensureStravaOrigin(page: StravaCollectContext["page"]) {
	const origin = await page.evaluate(() => location.origin);
	if (origin !== ORIGIN) {
		await page.goto(TRAINING_URL, { waitUntil: "domcontentloaded" });
	}
}

async function fetchListPage(
	page: StravaCollectContext["page"],
	pageNumber: number,
): Promise<ListResponse> {
	let result: unknown;
	try {
		result = await evaluateListPage(page, pageNumber);
	} catch (error) {
		return {
			kind: "network_error",
			message: error instanceof Error ? error.message : String(error),
		};
	}
	// PageShim reports an evaluate that failed in the page as null.
	return (
		(result as ListResponse | null) ?? {
			kind: "network_error",
			message: "the page did not return a result",
		}
	);
}

function evaluateListPage(
	page: StravaCollectContext["page"],
	pageNumber: number,
) {
	return page.evaluate(
		async ({ headers, origin, pageNumber, perPage, timeoutMs }) => {
			if (location.origin !== origin) {
				return { kind: "wrong_origin", origin: location.origin };
			}
			const query = new URLSearchParams({
				keywords: "",
				new_activity_only: "false",
				page: String(pageNumber),
				per_page: String(perPage),
			});
			const controller = new AbortController();
			const timeout = setTimeout(() => controller.abort(), timeoutMs);
			try {
				const response = await fetch(`/athlete/training_activities?${query}`, {
					credentials: "include",
					headers,
					signal: controller.signal,
				});
				return {
					kind: "response",
					status: response.status,
					url: response.url,
					contentType: response.headers.get("content-type") ?? "",
					body: await response.text(),
				};
			} catch (error) {
				return {
					kind: "network_error",
					message: error instanceof Error ? error.message : String(error),
				};
			} finally {
				clearTimeout(timeout);
			}
		},
		{
			headers: LIST_HEADERS,
			origin: ORIGIN,
			pageNumber,
			perPage: PER_PAGE,
			timeoutMs: LIST_FETCH_TIMEOUT_MS,
		},
	);
}

/** Fetch only the detail document and the heartrate stream the page needs. */
async function fetchActivityResource(
	page: StravaCollectContext["page"],
	pathname: string,
	accept: string,
): Promise<ListResponse> {
	let result: unknown;
	try {
		result = await evaluateActivityResource(page, pathname, accept);
	} catch {
		return {
			kind: "network_error",
			message: "the browser bridge could not read an activity resource",
		};
	}
	return (
		(result as ListResponse | null) ?? {
			kind: "network_error",
			message: "the page did not return an activity detail result",
		}
	);
}

function evaluateActivityResource(
	page: StravaCollectContext["page"],
	pathname: string,
	accept: string,
) {
	return page.evaluate(
		async ({ accept, origin, pathname }) => {
			if (location.origin !== origin) {
				return { kind: "wrong_origin", origin: location.origin };
			}
			const controller = new AbortController();
			const timeout = setTimeout(() => controller.abort(), 30_000);
			try {
				const response = await fetch(pathname, {
					credentials: "include",
					headers: {
						Accept: accept,
						...(accept.includes("json")
							? { "X-Requested-With": "XMLHttpRequest" }
							: {}),
					},
					signal: controller.signal,
				});
				return {
					kind: "response",
					status: response.status,
					url: response.url,
					contentType: response.headers.get("content-type") ?? "",
					body: await response.text(),
				};
			} catch (error) {
				return {
					kind: "network_error",
					message: error instanceof Error ? error.message : String(error),
				};
			} finally {
				clearTimeout(timeout);
			}
		},
		{ accept, origin: ORIGIN, pathname },
	);
}

function classifyActivityResponse(
	response: ListResponse,
	expectedContentType: "html" | "json",
	label: string,
): PageOutcome {
	if (response.kind === "wrong_origin" || response.kind === "network_error") {
		return {
			ok: false,
			reason: "collection_interrupted",
			message:
				response.kind === "wrong_origin"
					? `The browser left strava.com while reading ${label}.`
					: `Strava could not be reached while reading ${label}.`,
		};
	}
	let onLogin = false;
	try {
		onLogin = new URL(response.url).pathname.startsWith("/login");
	} catch {
		// A missing response URL is not itself a sign-in failure.
	}
	if (response.status === 401 || response.status === 403 || onLogin) {
		return {
			ok: false,
			reason: "sign_in_required",
			message: `Strava asked for sign-in while reading ${label}.`,
		};
	}
	if (response.status === 429 || response.status >= 500) {
		return {
			ok: false,
			reason: "collection_interrupted",
			rateLimited: response.status === 429,
			message: `Strava answered ${label} with HTTP ${response.status}; the run stopped to respect the rate limit or server error.`,
		};
	}
	const hasExpectedType =
		expectedContentType === "html"
			? /html/i.test(response.contentType)
			: /json/i.test(response.contentType);
	if (response.status !== 200 || !hasExpectedType) {
		return {
			ok: false,
			reason: "source_unreadable",
			message: `Strava answered ${label} with HTTP ${response.status} (${response.contentType || "no content type"}), not the expected ${expectedContentType}.`,
		};
	}
	return { ok: true, body: response.body };
}

/**
 * The activity's heart-rate summary from its stream. An activity without
 * recorded streams (a manual entry) answers 404: that is no heart-rate data,
 * not an unreadable source, so the detail is complete with null heart rate.
 */
async function fetchActivityHeartRate(
	page: StravaCollectContext["page"],
	activityId: string,
): Promise<
	{ ok: true; average: number | null; maximum: number | null } | Unread
> {
	const query = new URLSearchParams();
	query.append("stream_types[]", "heartrate");
	const response = await fetchActivityResource(
		page,
		`/activities/${encodeURIComponent(activityId)}/streams?${query}`,
		"application/json, text/javascript",
	);
	if (response.kind === "response" && response.status === 404) {
		return { ok: true, average: null, maximum: null };
	}
	const stream = classifyActivityResponse(
		response,
		"json",
		"activity heartrate stream",
	);
	if (!stream.ok) return stream;
	const heartRate = parseHeartRateStream(stream.body);
	if (!heartRate) {
		return {
			ok: false,
			reason: "source_unreadable",
			message: "Strava returned an unknown activity heartrate stream shape.",
		};
	}
	return { ok: true, ...heartRate };
}

async function fetchActivityRecordFields(
	page: StravaCollectContext["page"],
	model: unknown,
	activityId: string,
	resolveGearName: (gearId: string) => Promise<GearResolution>,
	lastAttempt: boolean,
): Promise<
	| {
			ok: true;
			gearReason?: string;
			/** The gear lists were not read, so the gear is unknown, not absent. */
			gearUnread?: boolean;
			fields: {
				average_heartrate: number | null;
				max_heartrate: number | null;
				calories_kcal: number | null;
				gear: string | null;
			};
	  }
	| (Unread & { gearReason?: string })
> {
	const gearId = activityGearId(model);
	const gear = gearId ? await resolveGearName(gearId) : { name: null };
	if (gear.reason === "gear_bridge_interrupted") {
		return {
			ok: false,
			reason: "collection_interrupted",
			message: "Strava could not be reached while reading gear settings.",
		};
	}
	// Saved without its gear, an activity would count as finished and lose it
	// for good: it waits for a run that reads the lists, up to its last attempt.
	if (gear.unread && !lastAttempt) {
		return {
			ok: false,
			reason: "source_unreadable",
			message: "Strava's gear lists could not be read.",
			...(gear.reason ? { gearReason: gear.reason } : {}),
		};
	}
	const detail = classifyActivityResponse(
		await fetchActivityResource(
			page,
			`/activities/${encodeURIComponent(activityId)}`,
			"text/html",
		),
		"html",
		"activity detail",
	);
	if (!detail.ok) return detail;
	const heartRate = await fetchActivityHeartRate(page, activityId);
	if (!heartRate.ok) return heartRate;
	return {
		ok: true,
		...(gear.reason ? { gearReason: gear.reason } : {}),
		...(gear.unread ? { gearUnread: true } : {}),
		fields: {
			average_heartrate: heartRate.average,
			max_heartrate: heartRate.maximum,
			calories_kcal: parseActivityCalories(detail.body),
			gear: gear.name,
		},
	};
}

type GearResolution = {
	name: string | null;
	reason?: string;
	unread?: boolean;
};

type GearLookup =
	| { ok: true; names: Map<string, string> }
	| { ok: false; reason: string };

/** Observe the gear settings JSON routes and read both owner gear lists. */
async function fetchGearNames(
	page: StravaCollectContext["page"],
): Promise<GearLookup> {
	try {
		await page.goto(`${ORIGIN}/settings/gear`, {
			waitUntil: "domcontentloaded",
		});
	} catch {
		return { ok: false, reason: "gear_bridge_interrupted" };
	}
	const readPaths = () =>
		page.evaluate(() => {
			const found = new Set<string>();
			for (const entry of performance.getEntriesByType("resource")) {
				try {
					const path = new URL(entry.name).pathname;
					if (/^\/athletes\/\d+\/gear\/(?:bikes|shoes)$/.test(path)) {
						found.add(path);
					}
				} catch {
					// Ignore non-URL performance entries.
				}
			}
			return [...found];
		});
	const categories = new Map<string, string>();
	for (let attempt = 0; attempt < 20; attempt += 1) {
		let paths: Awaited<ReturnType<typeof readPaths>>;
		try {
			paths = await readPaths();
		} catch {
			return { ok: false, reason: "gear_bridge_interrupted" };
		}
		for (const path of paths ?? []) {
			const match = /^\/athletes\/\d+\/gear\/(bikes|shoes)$/.exec(path);
			if (match?.[1]) categories.set(match[1], path);
		}
		if (categories.has("bikes") && categories.has("shoes")) break;
		await delay(500);
	}
	if (!categories.has("bikes") || !categories.has("shoes")) {
		return { ok: false, reason: "gear_lists_unavailable" };
	}
	const names = new Map<string, string>();
	for (const category of ["bikes", "shoes"] as const) {
		if (category === "shoes") await delay(GEAR_LIST_DELAY_MS);
		const response = classifyActivityResponse(
			await fetchActivityResource(
				page,
				categories.get(category) as string,
				"application/json, text/javascript",
			),
			"json",
			"gear list",
		);
		if (!response.ok) return { ok: false, reason: `gear_${response.reason}` };
		const parsed = parseGearNames(response.body);
		if (!parsed) return { ok: false, reason: "gear_list_unreadable" };
		for (const [id, name] of parsed) names.set(id, name);
	}
	return { ok: true, names };
}

/** `rateLimited`: Strava refused every request for now, not this one. */
type Unread = {
	ok: false;
	reason: CoverageReason;
	message: string;
	rateLimited?: boolean;
};

type PageOutcome = { ok: true; body: string } | Unread;

/** Classify one list response. Anything not plainly the JSON list fails. */
function classify(response: ListResponse): PageOutcome {
	if (response.kind === "wrong_origin") {
		return {
			ok: false,
			reason: "collection_interrupted",
			message: `The browser left strava.com (now on ${response.origin}).`,
		};
	}
	if (response.kind === "network_error") {
		return {
			ok: false,
			reason: "collection_interrupted",
			message: `Strava could not be reached: ${response.message}`,
		};
	}
	const onLogin = (() => {
		try {
			return new URL(response.url).pathname.startsWith("/login");
		} catch {
			return false;
		}
	})();
	if (response.status === 401 || response.status === 403 || onLogin) {
		return {
			ok: false,
			reason: "sign_in_required",
			message: "Strava asked for sign-in while reading the activity list.",
		};
	}
	if (response.status === 429 || response.status >= 500) {
		return {
			ok: false,
			reason: "collection_interrupted",
			message: `Strava answered the activity list with HTTP ${response.status}.`,
		};
	}
	if (response.status !== 200 || !/json/i.test(response.contentType)) {
		return {
			ok: false,
			reason: "source_unreadable",
			message: `Strava answered the activity list with HTTP ${response.status} (${response.contentType || "no content type"}), not the JSON list.`,
		};
	}
	return { ok: true, body: response.body };
}

async function fetchPageWithRetry(
	ctx: StravaCollectContext,
	pageNumber: number,
	rateLimitDelayMs: number,
	transientRetryDelayMs: number,
): Promise<PageOutcome> {
	let rateLimitAttempts = 0;
	let transientAttempts = 0;
	while (true) {
		const response = await fetchListPage(ctx.page, pageNumber);
		const rateLimited = response.kind === "response" && response.status === 429;
		if (rateLimited && rateLimitAttempts < RATE_LIMIT_RETRIES) {
			rateLimitAttempts += 1;
			await ctx.emit({
				type: "PROGRESS",
				stream: ACTIVITIES_STREAM,
				message: `Strava asked us to slow down; waiting before page ${pageNumber} again.`,
			});
			await delay(rateLimitDelayMs * rateLimitAttempts);
			continue;
		}
		// No answer at all: the fetch failed, the page left strava.com, or the
		// evaluate threw. Wait, put the page back on strava.com, and ask again.
		// An answer Strava gave (a status, a body) is never retried here.
		const unanswered = response.kind !== "response";
		if (unanswered && transientAttempts < TRANSIENT_RETRIES) {
			transientAttempts += 1;
			await ctx.emit({
				type: "PROGRESS",
				stream: ACTIVITIES_STREAM,
				message: `Strava did not answer page ${pageNumber}; trying again.`,
			});
			await delay(transientRetryDelayMs * transientAttempts);
			try {
				await ensureStravaOrigin(ctx.page);
			} catch {
				// The next read reports where the page is.
			}
			continue;
		}
		return classify(response);
	}
}

const earlier = (a: string | null, b: string): string =>
	a !== null && a < b ? a : b;

const later = (a: string | null, b: string | null): string | null =>
	!a ? b : !b ? a : a > b ? a : b;

export async function collectStravaBrowser(
	ctx: StravaCollectContext,
	options: StravaCollectOptions = {},
): Promise<void> {
	if (!ctx.requested.has(ACTIVITIES_STREAM)) {
		return;
	}
	const maxDetails = options.maxDetails ?? MAX_DETAILS_PER_RUN;
	const pageDelayMs = options.pageDelayMs ?? PAGE_DELAY_MS;
	const activityDelayMs = options.activityDelayMs ?? ACTIVITY_DELAY_MS;
	const rateLimitDelayMs = options.rateLimitDelayMs ?? RATE_LIMIT_DELAY_MS;
	const transientRetryDelayMs =
		options.transientRetryDelayMs ?? TRANSIENT_RETRY_DELAY_MS;
	const fullRefresh = ctx.collectionMode === "full_refresh";
	const protectRefresh = fullRefresh && maxDetails > 0 && !ctx.replacesLists;
	const stored =
		(ctx.state[ACTIVITIES_STREAM] as ActivitiesState | undefined) ?? {};
	const timeRange = ctx.requested.get(ACTIVITIES_STREAM)?.time_range;
	const rangeSince = timeRange?.since ?? null;
	const rangeUntil = timeRange?.until ?? null;
	const priorKnownIds = new Set(
		Array.isArray(stored.known_ids)
			? stored.known_ids.filter((id): id is string => typeof id === "string")
			: [],
	);
	const refreshPreserve = new Set(
		Array.isArray(stored.refresh_preserve_detail_ids)
			? stored.refresh_preserve_detail_ids.filter((id) => priorKnownIds.has(id))
			: [],
	);
	const storedPendingIds = Array.isArray(stored.pending_detail_ids)
		? stored.pending_detail_ids.filter(
				(id): id is string => typeof id === "string",
			)
		: null;
	// Oldest owed first. A legacy queue was stored newest first, so reverse
	// it once; a cursor from before the queue existed has no queue at all,
	// and its known summaries may never have had details, so owe them all
	// (known_ids was stored newest first). An explicit empty queue owes none.
	const priorPendingIds =
		storedPendingIds === null
			? [...priorKnownIds].reverse()
			: stored.pending_detail_order === "oldest_first"
				? storedPendingIds
				: [...storedPendingIds].reverse();
	const debt = new Set(priorPendingIds);
	const unavailable = new Set(
		Array.isArray(stored.unavailable_detail_ids)
			? stored.unavailable_detail_ids.filter((id) => typeof id === "string")
			: [],
	);
	const unavailableRetriedAt = new Map<string, string>();
	for (const entry of Array.isArray(stored.unavailable_retried_at) ? stored.unavailable_retried_at : []) {
		if (Array.isArray(entry) && typeof entry[0] === "string" && unavailable.has(entry[0]) && typeof entry[1] === "string" && Number.isFinite(Date.parse(entry[1]))) {
			unavailableRetriedAt.set(entry[0], entry[1]);
		}
	}
	const retryCounts = new Map<string, number>();
	for (const entry of Array.isArray(stored.detail_attempts)
		? stored.detail_attempts
		: []) {
		if (
			Array.isArray(entry) &&
			typeof entry[0] === "string" &&
			debt.has(entry[0]) &&
			Number.isInteger(entry[1]) &&
			entry[1] > 0 &&
			entry[1] < MAX_DETAIL_ATTEMPTS
		)
			retryCounts.set(entry[0], entry[1]);
	}
	// A full refresh owes the details that earlier runs gave up on once more, all
	// of them. Each gets one try: what fails again is given up again, and what
	// this run has no room for waits in the queue for the next one.
	const givenUpBefore = new Set(fullRefresh ? unavailable : []);
	for (const id of givenUpBefore) {
		debt.add(id);
		unavailable.delete(id);
		retryCounts.set(id, MAX_DETAIL_ATTEMPTS - 1);
	}
	const backlog = [...debt].filter((id) => !unavailable.has(id));
	// Healthy debt goes first, except in a full refresh: there the details on
	// their last try (the given-up ones above, and any a refresh had no room
	// for) go first among the owed, or a healthy queue larger than the owed
	// share fills it and the refresh never reaches them.
	const orderedBacklog = [...backlog].sort((a, b) => {
		if (fullRefresh) {
			const lastTry = (id: string): boolean =>
				(retryCounts.get(id) ?? 0) >= MAX_DETAIL_ATTEMPTS - 1;
			if (lastTry(a) !== lastTry(b)) return lastTry(a) ? -1 : 1;
		}
		return (retryCounts.get(a) ?? 0) - (retryCounts.get(b) ?? 0);
	});
	const freshIds = (entries: typeof listed): string[] =>
		entries
			.map(({ record }) => record.id)
			.reverse()
			.filter((id) => !debt.has(id) && !unavailable.has(id));
	const sinceExpanded =
		stored.requested_since != null &&
		// True when the new since is an earlier day than the stored one. A
		// cursor from 0.1.18 or earlier stored an instant, which is not a
		// full-date; it counts as expanded, so the run re-walks the full list
		// once.
		(rangeSince == null ||
			isOutsideTimeRange(
				{ since: stored.requested_since },
				rangeSince,
				"date",
			));
	const untilExpanded =
		stored.requested_until != null &&
		(rangeUntil == null ||
			(rangeUntil !== stored.requested_until &&
				isOutsideTimeRange({ until: stored.requested_until }, rangeUntil, "date")));
	const rangeExpanded = sinceExpanded || untilExpanded;
	const fullListWalk =
		fullRefresh || stored.list_complete !== true || rangeExpanded;
	const wasInventoryComplete = stored.list_complete === true;
	const rows = openFingerprintCursor(stored);

	try {
		await ensureStravaOrigin(ctx.page);
	} catch {
		// The first list read reports where the page is, and retries.
	}

	const startedAt = new Date().toISOString();
	let pageNumber = 1;
	let pagesRead = 0;
	let emitted = 0;
	let detailAttempts = 0;
	let detailsUpdated = 0;
	let detailsDeferred = 0;
	let unreadable = 0;
	let unidentified = 0;
	let unplaced = 0;
	/** The owner chose some activities, and a new one is not among them. */
	let leftOut = false;
	let earliest: string | null = null;
	let latest: string | null = null;
	let consecutiveNoProgress = 0;
	let advertisedTotal = 0;
	const sourceIds = new Set<string>();
	const unreadableSourceIds = new Set<string>();
	type Stop = { reason: CoverageReason; message: string };
	let failure = null as Stop | null;
	/** Why the list could not be read past the pages that show what is new. */
	let interrupted = null as Stop | null;
	let knownReached = false;
	let reachedEnd = false;
	let resumed = false;
	const stopList = (stop: Stop): void => {
		if (knownReached) interrupted = stop;
		else failure = stop;
	};
	let gearLookupPromise: Promise<GearLookup> | null = null;
	const modelsById = new Map<string, unknown>();
	const listed: Array<{
		model: unknown;
		record: NonNullable<ReturnType<typeof buildActivityRecord>>;
	}> = [];
	const newlyListed: typeof listed = [];
	/** New or changed since it was last saved: its details are owed. */
	const toDetail: typeof listed = [];
	/** Edited in Strava since they were last saved. */
	const changed = new Set<string>();
	const savedIds = new Set<string>();
	const gearUnresolvedReasons: Record<string, number> = {};
	const resolveGearName = async (gearId: string): Promise<GearResolution> => {
		gearLookupPromise ??= fetchGearNames(ctx.page);
		const lookup = await gearLookupPromise;
		if (!lookup.ok) {
			return { name: null, reason: lookup.reason, unread: true };
		}
		const name = lookup.names.get(gearId);
		return name ? { name } : { name: null, reason: "gear_id_unmatched" };
	};

	/** How many of the listed activities the pages read so far account for. */
	const listPosition = (onPage: number): number =>
		resumed
			? (pageNumber - 1) * PER_PAGE + onPage
			: sourceIds.size + unreadableSourceIds.size;
	/**
	 * A whole read drops the details owed for what it did not show, and shows a
	 * known activity it did not list as gone. An app that keeps no saved place
	 * replaces its list with whatever was read. Such a read is believed only when
	 * page 1 gives the same total again, so that one mistaken answer cannot do it.
	 */
	const confirmEnd = async (): Promise<void> => {
		const missing = [
			...debt,
			...unavailable,
			...refreshPreserve,
			...priorKnownIds,
		].some((id) => !sourceIds.has(id) && !unreadableSourceIds.has(id));
		// With `failRunOnIncompleteList` there is no saved place to compare with.
		if (resumed || unidentified > 0) return;
		if (!missing && !options.failRunOnIncompleteList) return;
		await delay(pageDelayMs);
		const outcome = await fetchPageWithRetry(
			ctx,
			1,
			rateLimitDelayMs,
			transientRetryDelayMs,
		);
		const again = outcome.ok
			? parseTrainingActivitiesPage(outcome.body)
			: null;
		if (again?.ok && again.total === advertisedTotal) return;
		reachedEnd = false;
		stopList(
			outcome.ok
				? {
						reason: "collection_interrupted",
						message:
							"Strava did not report the same number of activities a second time.",
					}
				: outcome,
		);
	};
	/** The list ended before the pages read account for it: a page was missed. */
	let endedShort = false;
	let shortBy: number | undefined;
	/** The same gap as the last read from the top: the total is the odd one. */
	let gapKnown = false;
	/** Reads on until `enough`, the end of the list or a page it cannot read. */
	const readList = async (enough: () => boolean): Promise<void> => {
		while (true) {
			if (pagesRead > 0) {
				await delay(pageDelayMs);
			}
			const outcome = await fetchPageWithRetry(
				ctx,
				pageNumber,
				rateLimitDelayMs,
				transientRetryDelayMs,
			);
			if (!outcome.ok) {
				stopList(outcome);
				return;
			}
			const parsed = parseTrainingActivitiesPage(outcome.body);
			if (!parsed.ok) {
				stopList({ reason: "source_unreadable", message: parsed.message });
				return;
			}
			pagesRead += 1;
			advertisedTotal = Math.max(advertisedTotal, parsed.total);
			if (parsed.models.length === 0) {
				reachedEnd = listPosition(0) >= advertisedTotal;
				if (!reachedEnd) {
					// Accepted, not complete: nothing unlisted counts as deleted. An
					// app that replaces its list keeps the notice, so it only adds.
					const gap = advertisedTotal - listPosition(0);
					if (!(resumed || ctx.replacesLists) && gap === stored.list_gap) {
						gapKnown = true;
						return;
					}
					endedShort = true;
					if (!resumed) shortBy = gap;
					stopList({
						reason: "collection_interrupted",
						message:
							"Strava ended the activity list before all reported activities were read.",
					});
					return;
				}
				return confirmEnd();
			}
			const records = parsed.models.map((model) => ({
				model,
				record: buildActivityRecord(model),
			}));
			const previousTraversedCount = sourceIds.size + unreadableSourceIds.size;
			let pageHasKnown = false;
			for (const { model, record } of records) {
				if (!record) {
					unreadable += 1;
					const id = activityModelId(model);
					if (id === null) unidentified += 1;
					else if (!sourceIds.has(id)) unreadableSourceIds.add(id);
					continue;
				}
				// Count source IDs before consent filtering; never use an excluded row as the known boundary.
				if (sourceIds.has(record.id)) continue;
				sourceIds.add(record.id);
				unreadableSourceIds.delete(record.id);
				// The runtime's rule for the consent field start_date_local, applied
				// here too so the coverage record describes the records the run keeps.
				// An activity with no local day cannot be placed in the range.
				if (timeRange && record.start_date_local === null) {
					unplaced += 1;
					continue;
				}
				const inRequestedRange =
					!timeRange ||
					!isOutsideTimeRange(timeRange, record.start_date_local, "date");
				if (!inRequestedRange) {
					continue;
				}
				if (ctx.isRecordSelected?.(ACTIVITIES_STREAM, { ...record }) === false) {
					if (!priorKnownIds.has(record.id)) leftOut = true;
					continue;
				}
				modelsById.set(record.id, model);
				listed.push({ model, record });
				const rowChanged = rows.shouldEmit({
					...record,
					gear_id: activityGearId(model),
				});
				if (!priorKnownIds.has(record.id)) {
					newlyListed.push({ model, record });
					toDetail.push({ model, record });
					continue;
				}
				pageHasKnown = true;
				if (protectRefresh) refreshPreserve.add(record.id);
				// Without a prior row there is nothing to compare: it is the baseline.
				if (rowChanged && rows.priorFingerprint(record.id) !== undefined) {
					toDetail.push({ model, record });
					changed.add(record.id);
					// Still owed, it keeps its count of failed tries.
					if (!debt.has(record.id)) unavailable.delete(record.id);
				}
			}
			// A malformed row with a trusted ID can occupy a list position but
			// cannot prove coverage. One overlapping page can add no new IDs.
			const traversedCount = sourceIds.size + unreadableSourceIds.size;
			if (traversedCount === previousTraversedCount) {
				consecutiveNoProgress += 1;
				if (traversedCount === 0 || consecutiveNoProgress >= 2) {
					stopList({
						reason: "collection_interrupted",
						message:
							traversedCount === 0
								? "Strava returned an activity page without new usable activity identifiers."
								: "Strava returned consecutive activity pages without new usable activity identifiers.",
					});
					return;
				}
				// A duplicate page is not evidence of reaching an incremental boundary.
				pageNumber += 1;
				continue;
			}
			consecutiveNoProgress = 0;
			await ctx.emit({
				type: "PROGRESS",
				stream: ACTIVITIES_STREAM,
				message: `Strava activity list page ${pageNumber} read`,
				count: listed.length,
				...(parsed.total > 0 ? { total: parsed.total } : {}),
			});
			knownReached ||= !fullListWalk && pageHasKnown;
			reachedEnd = listPosition(parsed.models.length) >= advertisedTotal;
			if (reachedEnd) return confirmEnd();
			if (enough()) return;
			pageNumber += 1;
		}
	};

	// First the pages that show what is new, and those with the details owed.
	await readList(
		() =>
			knownReached &&
			(!wasInventoryComplete ||
				chooseDetails(
					orderedBacklog.filter((id) => !sourceIds.has(id) || modelsById.has(id)),
					freshIds(toDetail),
					maxDetails,
				).every((id) => modelsById.has(id) || unreadableSourceIds.has(id))),
	);
	const listFailed = failure !== null;
	if (interrupted?.reason === "sign_in_required") failure = interrupted;
	// The rest of the list is owed when the last whole read is too old or was
	// stopped, or when the total did not grow by the new activities alone: one
	// was added further back, or removed.
	const walkDue =
		stored.list_walk !== undefined || !isRecentWalk(stored.list_walked_at);
	const totalFits = (): boolean =>
		advertisedTotal === (stored.list_total ?? 0) + newlyListed.length;
	let walkOwed =
		!(reachedEnd || gapKnown || listFailed) &&
		(interrupted !== null || walkDue || !totalFits());
	// New activities push the others to later pages, so the saved page still
	// follows the ones read. After any other change the walk starts again.
	const resume =
		!rangeExpanded &&
		stored.list_walk &&
		isRecentWalk(stored.list_walk.started_at) &&
		stored.list_walk.total + newlyListed.length === advertisedTotal
			? stored.list_walk
			: null;

	// Also when nothing was listed: a streaming host would otherwise store an
	// empty `{ activities }` for a list it could not read (sign-in, HTML, a new
	// shape), and the run would look like an account with no activities. The
	// code tells the host which failure it was.
	if (failure && options.failRunOnIncompleteList) {
		throw createConnectorFailure(failure.reason, failure.message, {
			retryable: failure.reason === "collection_interrupted",
		});
	}

	// A changed activity is saved once, with its details: its summary alone would
	// blank the details already saved. A host that reads no details has none.
	let summaryRecords = 0;
	const saveSummaries = async (entries: typeof listed): Promise<void> => {
		for (const { record } of entries) {
			await ctx.emitRecord(ACTIVITIES_STREAM, { ...record });
			savedIds.add(record.id);
			summaryRecords += 1;
			emitted += 1;
			const instant = startInstant(record);
			earliest = earlier(earliest, instant);
			latest = later(latest, instant);
		}
	};
	await saveSummaries(
		fullRefresh && !protectRefresh ? listed : maxDetails > 0 ? newlyListed : toDetail,
	);

	const completedDetails = new Set<string>();
	let newlyUnavailable = 0;
	const defer = (id: string) => {
		detailsDeferred += 1;
		if (unavailable.has(id)) {
			unavailableRetriedAt.set(id, startedAt);
			return;
		}
		const attempts = (retryCounts.get(id) ?? 0) + 1;
		if (attempts < MAX_DETAIL_ATTEMPTS) {
			retryCounts.set(id, attempts);
		} else {
			retryCounts.delete(id);
			unavailable.add(id);
			unavailableRetriedAt.set(id, startedAt);
			if (!givenUpBefore.has(id)) newlyUnavailable += 1;
		}
	};
	const saveDetails = async (ids: string[]): Promise<void> => {
		for (const id of ids) {
			const model = modelsById.get(id);
			if (model === undefined) {
				// Its row cannot be read, or lies outside the requested range.
				if (unreadableSourceIds.has(id)) defer(id);
				continue;
			}
			if (detailAttempts > 0) await delay(activityDelayMs);
			const detail = await fetchActivityRecordFields(
				ctx.page,
				model,
				id,
				resolveGearName,
				// An edited one has its gear saved: null would take its place.
				!changed.has(id) &&
					!refreshPreserve.has(id) &&
					(retryCounts.get(id) ?? 0) + 1 >= MAX_DETAIL_ATTEMPTS,
			);
			detailAttempts += 1;
			if (detail.gearReason) {
				gearUnresolvedReasons[detail.gearReason] =
					(gearUnresolvedReasons[detail.gearReason] ?? 0) + 1;
			}
			if (!detail.ok) {
				if (detail.reason === "sign_in_required") {
					failure = detail;
					break;
				}
				// A rate limit says nothing about this activity: not a try.
				if (!detail.rateLimited) defer(id);
				if (detail.reason === "collection_interrupted") {
					failure = detail;
					break;
				}
				continue;
			}
			const record = buildActivityRecord(model);
			if (!record) continue;
			await ctx.emitRecord(ACTIVITIES_STREAM, { ...record, ...detail.fields });
			savedIds.add(id);
			if (detail.gearUnread) {
				defer(id);
			} else {
				completedDetails.add(id);
				refreshPreserve.delete(id);
				retryCounts.delete(id);
				unavailable.delete(id);
				unavailableRetriedAt.delete(id);
			}
			detailsUpdated += 1;
			emitted += 1;
			const instant = startInstant(record);
			earliest = earlier(earliest, instant);
			latest = later(latest, instant);
		}
	};
	// The initial inventory run only emits summaries. Start detail work after
	// Desktop has committed that complete inventory and its queue checkpoint.
	const canBackfill = wasInventoryComplete && maxDetails > 0;
	if (canBackfill && !failure) {
		await saveDetails(
			chooseDetails(
				// Only records seen in the requested range get a detail turn. One whose
				// row cannot be read uses up its tries, so it is not waited for forever.
				orderedBacklog.filter(
					(id) => modelsById.has(id) || unreadableSourceIds.has(id),
				),
				freshIds(fullRefresh ? listed : toDetail),
				maxDetails,
			),
		);
	}
	// What is new is saved. Now the rest of the list, from the page the last run
	// reached.
	if (walkOwed && !interrupted && !failure) {
		const next = pageNumber + 1;
		pageNumber = Math.max(next, resume?.page ?? next);
		resumed = pageNumber > next;
		const foundBefore = newlyListed.length;
		const owedBefore = toDetail.length;
		await readList(() => !walkDue && totalFits());
		const stop = interrupted as Stop | null;
		const found = toDetail.slice(owedBefore);
		await saveSummaries(
			maxDetails > 0 ? newlyListed.slice(foundBefore) : found,
		);
		if (stop === null) {
			walkOwed = false;
			if (canBackfill) {
				await saveDetails(
					chooseDetails([], freshIds(found), maxDetails - detailAttempts),
				);
			}
		} else if (stop.reason === "sign_in_required") {
			failure = stop;
		}
	}
	// Retry one old refusal only when ordinary work left room and its current
	// list row is in scope. Legacy refusals wait a full interval first.
	if (canBackfill && !failure && detailAttempts < maxDetails) {
		for (const id of unavailable) {
			if (modelsById.has(id) && !unavailableRetriedAt.has(id)) unavailableRetriedAt.set(id, startedAt);
		}
		const due = [...unavailable]
			.filter((id) => modelsById.has(id) && !isRecentWalk(unavailableRetriedAt.get(id)))
			.sort((a, b) => (unavailableRetriedAt.get(a) ?? "").localeCompare(unavailableRetriedAt.get(b) ?? ""))[0];
		if (due !== undefined) {
			// A real missed detail updates the time in defer(); a rate limit does not.
			await saveDetails([due]);
		}
	}
	// The saved position is right as far as it goes when every row on the pages
	// read has an id: the rest of the list is owed, and noted. A row Strava gave
	// an id is accounted for, and reported when unreadable; a list of nothing but
	// unreadable rows is a changed shape, not a read list.
	const positionKnown =
		!listFailed &&
		unidentified === 0 &&
		(unreadable === 0 || sourceIds.size > 0) &&
		unplaced === 0;
	const listComplete = positionKnown && !walkOwed;
	const knownIds = new Set(priorKnownIds);
	for (const { record } of listed) knownIds.add(record.id);
	// Which page was missed is not known, so the next walk starts from the top.
	const walkPage = endedShort
		? 1
		: Math.max(
				interrupted ? pageNumber : pageNumber + 1,
				resume?.page ?? 0,
			);
	// Deleted in Strava since: its details will never come. A wrong answer can
	// repeat within one sync, so owed details, also those that wait for a later
	// retry, are dropped only when the sync before ended with this total too. A
	// sync that saves no total cannot wait.
	const unconfirmed =
		unreadable === 0 &&
		!leftOut &&
		(stored.list_total === undefined || !totalFits());
	const held = new Set<string>();
	if (reachedEnd && !resumed && unidentified === 0) {
		for (const id of [...debt, ...unavailable, ...refreshPreserve]) {
			if (sourceIds.has(id) || unreadableSourceIds.has(id)) continue;
			if (unconfirmed && (debt.has(id) || unavailable.has(id))) {
				held.add(id);
				continue;
			}
			debt.delete(id);
			unavailable.delete(id);
			refreshPreserve.delete(id);
			retryCounts.delete(id);
		}
	}
	// Keep cursor order for old readers; attempts let healthy debt go first.
	const pendingIds = [
		...backlog.filter((id) => debt.has(id)),
		...freshIds(fullRefresh ? listed : toDetail),
	].filter((id) => !completedDetails.has(id) && !unavailable.has(id));
	// Keep other ranges' debt in state, but do not count it as work in this run.
	const mightBeInRange = (id: string) => modelsById.has(id) || !sourceIds.has(id);
	const pendingInRange = pendingIds.filter(mightBeInRange);
	const unavailableInRange = [...unavailable].filter(mightBeInRange);

	const unreadableMessage = `${unreadable} ${unreadable === 1 ? "activity" : "activities"} in the Strava list had no usable id, start time or local start day.`;
	// The position sent below still lists what is owed here. Without this, the app
	// drops that position, and the next run starts again from the one before it.
	const stillListed = positionKnown
		? {
				continuation: {
					boundary: "activities",
					considered: listed.length + 1,
					covered: listed.length,
					owner: "runtime" as const,
					remaining: true as const,
					slice_start: 0,
					slice_end: listed.length,
				},
			}
		: {};
	// Details a later run will fetch come first: only that skip keeps the saved
	// position on every host. A host that reads no details leaves none to one.
	const deferred = maxDetails > 0 && (pendingInRange.length > 0 || walkOwed);
	if (failure || (unreadable > 0 && !deferred)) {
		await ctx.emit({
			type: "SKIP_RESULT",
			stream: ACTIVITIES_STREAM,
			reason: SKIP_REASON[failure?.reason ?? "records_unreadable"],
			...(failure?.reason === "collection_interrupted"
				? { recovery_hint: { action: "retry_by_runtime", retryable: true } }
				: {}),
			message: failure?.message ?? unreadableMessage,
			diagnostics: {
				pages_read: pagesRead,
				unreadable,
				details_updated: detailsUpdated,
				details_pending: pendingInRange.length,
				details_unavailable: unavailableInRange.length,
				...(newlyUnavailable > 0
					? { details_newly_unavailable: newlyUnavailable }
					: {}),
				...(Object.keys(gearUnresolvedReasons).length > 0
					? {
							gear_name_unresolved: Object.values(gearUnresolvedReasons).reduce(
								(sum, count) => sum + count,
								0,
							),
							gear_name_reasons: gearUnresolvedReasons,
						}
					: {}),
			},
			...stillListed,
		});
	} else if (
		held.size > 0 &&
		held.size === pendingInRange.length + unavailableInRange.length
	) {
		// Nothing but held details is owed: an app that drops its saved place
		// beside a notice must still save this total.
		for (const message of notedMissing({
			ctx,
			considered: listed.length + held.size,
			covered: listed.length,
			message:
				"Strava no longer lists some activities whose details are still owed. The next sync checks again.",
			reason: "strava_browser_details_deferred",
			stream: ACTIVITIES_STREAM,
			notedInState: true,
		})) {
			await ctx.emit(message);
		}
	} else if (deferred) {
		// Owed details that a later run will fetch are a deferred skip: the phone
		// host keeps a skipped stream's cursor only for a `_deferred` reason with a
		// retry-by-runtime hint and no uncovered counts. Details given up on after
		// MAX_DETAIL_ATTEMPTS, with nothing left to fetch, are not a later run's work.
		const owedMessages = [
			...(pendingInRange.length > 0
				? ["Some Strava activity details still need to be collected."]
				: []),
			...(walkOwed
				? [
						`The older part of your Strava list still has to be checked for changes; the next run goes on from page ${walkPage}.${interrupted ? ` ${interrupted.message}` : ""}`,
					]
				: []),
			...(unreadable > 0 ? [unreadableMessage] : []),
		];
		const owedReason =
			pendingInRange.length > 0
				? "strava_browser_details_deferred"
				: "strava_browser_list_deferred";
		const diagnostics = {
			...(unreadable > 0 ? { unreadable } : {}),
			details_pending: pendingInRange.length,
			details_unavailable: unavailableInRange.length,
			...(newlyUnavailable > 0
				? { details_newly_unavailable: newlyUnavailable }
				: {}),
		};
		// Nothing failed: only this run's own page or detail limit left work.
		const stoppedAtOwnLimit =
			positionKnown &&
			!interrupted &&
			unreadable === 0 &&
			detailsDeferred === 0 &&
			unavailableInRange.length === 0;
		await ctx.emit(
			stoppedAtOwnLimit
				? moreToCome({
						stream: ACTIVITIES_STREAM,
						reason: owedReason,
						message: owedMessages.join(" "),
						boundary: "activities",
						positionSaved: true,
						read: listed.length,
						diagnostics,
					})
				: {
						type: "SKIP_RESULT",
						stream: ACTIVITIES_STREAM,
						reason: owedReason,
						recovery_hint: { action: "retry_by_runtime", retryable: true },
						message: owedMessages.join(" "),
						diagnostics,
						...stillListed,
					},
		);
	} else if (maxDetails > 0 && unavailableInRange.length > 0) {
		// A selected row with a recorded retry time is still owed. Keep the
		// position only when the list gives evidence for every such row.
		const retryOwed =
			positionKnown &&
			unavailableInRange.every(
				(id) =>
					held.has(id) || (modelsById.has(id) && unavailableRetriedAt.has(id)),
			);
		await ctx.emit({
			type: "SKIP_RESULT",
			stream: ACTIVITIES_STREAM,
			reason: retryOwed
				? "strava_browser_details_deferred"
				: "records_unreadable",
			message: retryOwed
				? "Some Strava activity details could not be collected. A later run can retry them after the waiting period if it has room."
				: "Some Strava activity details could not be collected.",
			...(retryOwed
				? { recovery_hint: { action: "retry_by_runtime", retryable: true } }
				: {}),
			diagnostics: {
				details_pending: 0,
				details_unavailable: unavailableInRange.length,
				...(newlyUnavailable > 0
					? { details_newly_unavailable: newlyUnavailable }
					: {}),
			},
			...stillListed,
		});
	}

	if (unplaced > 0) {
		// The range's contents cannot be proven: these activities may be in it.
		const message = `${unplaced} Strava ${unplaced === 1 ? "activity has" : "activities have"} no local start day, so ${unplaced === 1 ? "it" : "they"} cannot be placed in the requested time range and ${unplaced === 1 ? "was" : "were"} not saved.`;
		await ctx.reportStreamFailure?.(ACTIVITIES_STREAM, message);
	}

	// Details still owed are unfinished collection, however complete the
	// list walk was: never report complete while the queue is non-empty.
	const coveragePartial =
		!listComplete ||
		unreadable > 0 ||
		Boolean(failure) ||
		pendingInRange.length > 0 ||
		unavailableInRange.length > 0;
	// An incomplete widening has not earned the new coverage boundary.
	const requestedSince =
		sinceExpanded && !listComplete
			? (stored.requested_since ?? null)
			: rangeSince;
	const requestedUntil = untilExpanded && !listComplete ? stored.requested_until : rangeUntil;
	const cursor: ActivitiesState = {
		known_ids: [...knownIds],
		pending_detail_ids: pendingIds,
		pending_detail_order: "oldest_first",
		...(refreshPreserve.size > 0 ? { refresh_preserve_detail_ids: [...refreshPreserve] } : {}),
		...(retryCounts.size > 0 ? { detail_attempts: [...retryCounts] } : {}),
		...(unavailable.size > 0
			? { unavailable_detail_ids: [...unavailable], unavailable_retried_at: [...unavailableRetriedAt].filter(([id]) => unavailable.has(id)) }
			: {}),
		list_complete: true,
		// Without a total, the next sync reads the whole list again.
		...(unreadable > 0 || leftOut
			? {}
			: !walkOwed
				? { list_total: advertisedTotal }
				: stored.list_total === undefined
					? {}
					: { list_total: stored.list_total + newlyListed.length }),
		...(!reachedEnd && (shortBy ?? stored.list_gap) !== undefined
			? { list_gap: shortBy ?? stored.list_gap }
			: {}),
		// While something is held, the next sync reads the whole list again: a
		// read of page 1 alone cannot confirm that it is gone.
		...(held.size > 0
			? {}
			: reachedEnd || gapKnown
				? { list_walked_at: resumed && resume ? resume.started_at : startedAt }
				: stored.list_walked_at
					? { list_walked_at: stored.list_walked_at }
					: {}),
		...(walkOwed
			? {
					list_walk: {
						page: walkPage,
						started_at: resume?.started_at ?? startedAt,
						total: advertisedTotal,
					},
				}
			: {}),
		// An edit not saved yet keeps its old row, so the next run sees it again.
		fingerprints: {
			...rows.toState(),
			...Object.fromEntries(
				[...changed]
					.filter((id) => !savedIds.has(id))
					.map((id) => [id, rows.priorFingerprint(id) ?? ""]),
			),
		},
		requested_since: requestedSince,
		...(rangeUntil !== null || stored.requested_until !== undefined ? { requested_until: requestedUntil } : {}),
	};
	const requestedFrom = timeRange?.since ?? "none";
	const requestedTo = timeRange?.until ?? "none";
	const coverageStatus = coveragePartial
		? "partial"
		: listed.length === 0
			? "empty"
			: "complete";
	const gearUnresolved = Object.values(gearUnresolvedReasons).reduce(
		(sum, count) => sum + count,
		0,
	);
	connectorDiagnostic("strava_browser", "coverage", {
		stream: ACTIVITIES_STREAM,
		status: coverageStatus,
		pages_read: pagesRead,
		unreadable,
		summary_records: summaryRecords,
		details_updated: detailsUpdated,
		details_deferred: detailsDeferred,
		details_pending: pendingInRange.length,
		window_requested_from: requestedFrom,
		window_requested_to: requestedTo,
		window_covered_from: earliest ?? "none",
		window_covered_to: latest ?? "none",
		...(Object.keys(gearUnresolvedReasons).length > 0
			? {
					gear_name_unresolved: gearUnresolved,
					gear_name_reasons: Object.entries(gearUnresolvedReasons)
						.map(([reason, count]) => `${reason}:${count}`)
						.join(","),
				}
			: {}),
	});
	await ctx.emit({
		type: "PROGRESS",
		stream: ACTIVITIES_STREAM,
		count: emitted,
		message:
			pendingInRange.length > 0
				? `Finished reading Strava activities: ${emitted} saved. Some activity details still need to be collected.`
				: unavailableInRange.length > 0
					? `Finished reading Strava activities: ${emitted} saved. Some activity details could not be collected.`
					: walkOwed
						? `Finished reading Strava activities: ${emitted} saved. The older part of the list still has to be checked for changes.`
						: `Finished reading Strava activities: ${emitted} saved`,
	});
	// A list that shows not even what is new keeps the prior cursor. Otherwise
	// owed details and an owed walk are checkpointed for the next run.
	if (positionKnown) {
		await ctx.emit({ type: "STATE", stream: ACTIVITIES_STREAM, cursor });
	}
}

if (isMainModule(import.meta.url)) {
	runConnector({
		name: "strava_browser",
		validateRecord,
		browser: { profileName: "strava_browser" },
		ensureSession: ensureStravaSession,
		probeSession: ({ page }) => probeStravaSession(page),
		probeSessionIsAuthoritative: true,
		collect: (ctx: BrowserCollectContext) => collectStravaBrowser(ctx),
	});
}
