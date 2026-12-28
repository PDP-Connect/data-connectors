#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP Uber Connector (v0.4.0)
 *
 * Streams (D5 as revised by capability-map.json's `lead_decision_live`,
 * docs/migration/connector-cutover/CONTRACTS.md):
 *   - trips: one RECORD per Uber trip, hydrated from `GetTrip` (status,
 *     requested_at, completed_at, pickup/dropoff addresses, product_type,
 *     driver, distance, duration, fare_total). The Activities list feed
 *     carries only a trip UUID — see parsers.ts's module doc. `trips` does
 *     its own hydration, so it is self-mapped, and it emits its own
 *     DETAIL_COVERAGE. Uber lists the personal and the business profile's
 *     trips separately, so each run walks both lists. It starts at the top,
 *     or resumes an unfinished walk from the saved profile and Uber's own
 *     page token. The position is cleared at the end of both lists so the
 *     next sync picks up new trips and changes to old ones.
 *   - receipts: 1:1 per-trip detail (`fare_breakdown`, `currency`, receipt
 *     totals), fetched from GetReceipt only, in the same per-trip loop.
 *     A receipts-only sync saves its continuation under receipts, so a
 *     grant that excludes trips can still finish the history.
 *   - A trips-only START (receipts absent from `requested`) makes ZERO
 *     GetReceipt calls — proven in integration.test.ts. It still calls
 *     GetTrip, because trips' own fields are hydrated from GetTrip.
 *
 * Architecture: same browser-session JSON-read pattern already proven by
 * `venmo`/`reddit` in this repo — an isolated persistent Patchright profile
 * (`browser: { profileName: "uber" }`), a `page.evaluate(fetch)` read under
 * the live session cookie (no synthetic device id, no custom User-Agent),
 * and pure parsers (parsers.ts) separated from the fetch/pagination loop.
 * `collect()` navigates to riders.uber.com/trips before its first fetch
 * (mirrors venmo's `establishVenmoCollectOrigin`) — `ensureSession`'s probe
 * only proves a live cookie exists, it does not land the page anywhere a
 * same-origin `fetch` can run from.
 *
 * LIVE EVIDENCE (2026-09-22, real account capture — see the connector
 * cutover report): `operationName: "Activities"` / `"GetTrip"` /
 * `"GetReceipt"`, `/graphql`, and the `nextPageToken` cursor are all
 * confirmed correct. The request MUST carry `x-csrf-token: x` (a static
 * literal, not derived from any cookie) and
 * `x-uber-rv-session-type: desktop_session`, and `accept: (wildcard)` — a
 * request missing the CSRF header gets a 403 with body `"Missing csrf token."`
 * before it ever reaches GraphQL. `GetReceipt`'s `receiptData` is a full
 * HTML email-receipt document, not structured JSON; the itemized fare
 * breakdown is parsed from it via `data-testid="fare_line_item_*"`
 * structural attributes (parsers.ts's `parseFareBreakdown`) — never a
 * text-regex over rendered content (authoring guide §2).
 *
 * `ensureSession` is a manual-only handoff; no password or OTP is ever
 * submitted by this connector — see src/auto-login/uber.ts's doc for why.
 *
 * CHANGES
 *   v0.4.0 (2026-09-22) — D5 revised per lead_decision_live: trips is now
 *     hydrated per-trip from GetTrip (previously list-level-only, all
 *     detail fields null); receipts is now GetReceipt-only (fare_breakdown,
 *     currency, totals) and declared `state_stream: "trips"` instead of
 *     `parent_streams: ["trips"]`, since it has no independent hydration
 *     lane — both streams' detail is fetched in the same per-trip loop.
 *   v0.3.0 (2026-09-22) — live-verified: real Activities/GetTrip/GetReceipt
 *     shapes, real pagination (nextPageToken), real CSRF/session-type
 *     headers, collect() now navigates before fetching (fixes a real
 *     uber_transport_error observed on the first live run — see the report).
 *   v0.2.0 (2026-09-22) — real trips + receipts collection wired from
 *     unverified/inferred shapes (previously a session-probe-only scaffold).
 *   v0.1.0 — scaffold (manifest + probeSession only).
 */

import { isMainModule } from "@pdpp/connector-protocol";
import {
	parseRetryAfterMs,
	redactTransportDetail,
} from "@pdpp/connector-protocol/http-retry";
import type { Page } from "playwright";
import { ensureUberSession } from "../../packages/polyfill-connectors/src/auto-login/uber.ts";
import {
	type BrowserCollectContext,
	buildDetailCoverageMessage,
	emitDetailGap,
	politeDelay,
	type RecordData,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { RunBudget } from "../../packages/polyfill-connectors/src/run-budget.ts";
import { startRunWallClockBudget } from "../../packages/polyfill-connectors/src/run-wall-clock-budget.ts";
import {
	activityCostNothing,
	activityTripId,
	parseFareBreakdown,
	receiptRecord,
	tripRecord,
} from "./parsers.ts";
import { validateRecord } from "./schemas.ts";
import type {
	UberActivitiesResponse,
	UberActivity,
	UberGetReceiptResponse,
	UberGetTripResponse,
	UberGetTripResult,
} from "./types.ts";

const RIDERS_ORIGIN = "https://riders.uber.com";
const TRIPS_URL = `${RIDERS_ORIGIN}/trips`;
/** Where Uber sends a browser that is signed out. */
const SIGN_IN_HOSTS = new Set(["auth.uber.com", "login.uber.com"]);
const GRAPHQL_PATH = "/graphql";
/** Uber's own default page size for the Activities feed, observed live. */
const ACTIVITIES_PAGE_SIZE = 5;
const PAGE_DELAY_MS = 500;
const DETAIL_DELAY_MS = 500;
/** Waits after HTTP 429, unless Uber's Retry-After asks for longer. */
const RATE_LIMIT_WAITS_MS = [5000, 30_000];
/** Uber asks for a longer wait than this: stop, and go on in the next sync. */
const MAX_RATE_LIMIT_WAIT_MS = 120_000;
/** Trips that an earlier sync could not read, tried again before the walk. */
const MAX_GAP_RETRIES = 20;
// Bound each fetch, including the response body, within the budget reserve.
const FETCH_TIMEOUT_MS = 10_000;

const ACTIVITIES_QUERY = `query Activities($cityID: Int, $endTimeMs: Float, $includePast: Boolean = true, $includeUpcoming: Boolean = true, $limit: Int = 5, $nextPageToken: String, $orderTypes: [RVWebCommonActivityOrderType!] = [RIDES, TRAVEL], $profileType: RVWebCommonActivityProfileType = PERSONAL, $startTimeMs: Float) {
  activities(cityID: $cityID) {
    cityID
    past(
      endTimeMs: $endTimeMs
      limit: $limit
      nextPageToken: $nextPageToken
      orderTypes: $orderTypes
      profileType: $profileType
      startTimeMs: $startTimeMs
    ) @include(if: $includePast) {
      activities {
        ...RVWebCommonActivityFragment
        __typename
      }
      nextPageToken
      __typename
    }
    upcoming @include(if: $includeUpcoming) {
      activities {
        ...RVWebCommonActivityFragment
        __typename
      }
      __typename
    }
    __typename
  }
}

fragment RVWebCommonActivityFragment on RVWebCommonActivity {
  buttons {
    isDefault
    startEnhancerIcon
    text
    url
    __typename
  }
  cardURL
  description
  subtitle
  title
  uuid
  __typename
}
`;

const GET_TRIP_QUERY = `query GetTrip($tripUUID: String!) {
  getTrip(tripUUID: $tripUUID) {
    trip {
      beginTripTime
      cityID
      countryID
      driver
      dropoffTime
      fare
      isSurgeTrip
      jobUUID
      status
      uuid
      vehicleDisplayName
      vehicleViewID
      waypoints
      __typename
    }
    receipt {
      distance
      distanceLabel
      duration
      vehicleType
      __typename
    }
    __typename
  }
}
`;

const GET_RECEIPT_QUERY = `query GetReceipt($tripUUID: String!, $timestamp: String) {
  getReceipt(tripUUID: $tripUUID, timestamp: $timestamp) {
    receiptData
    __typename
  }
}
`;

/**
 * Every transport fault this connector throws is wrapped in one of these two
 * named errors before it can reach the runtime's retryablePattern check —
 * mirrors venmo's VENMO_RETRYABLE_PATTERN precedent (see that file's doc for
 * why an exact-name pattern is safer than a bare-vocabulary wildcard).
 */
export const UBER_RETRYABLE_PATTERN = /uber_rate_limited|uber_transport_error/i;

interface UberFetchResult {
	body: string;
	/** The Retry-After header, on HTTP 429. */
	retryAfter?: string | null;
	status: number;
}

class UberRateLimitedError extends Error {
	readonly retryAfterMs: number;
	constructor(operationName: string, retryAfter: string | null | undefined) {
		super(`uber_rate_limited [endpoint ${operationName}]`);
		this.retryAfterMs = parseRetryAfterMs(retryAfter) ?? 0;
	}
}

/** Read Uber's GraphQL endpoint through the live page's own session cookie. No Authorization header, no device id, no custom User-Agent. */
export type UberPageFetch = (
	operationName: string,
	query: string,
	variables: Record<string, unknown>,
) => Promise<UberFetchResult>;

type UberFetchOutcome =
	| ({ kind: "response" } & UberFetchResult)
	| { kind: "transport_error"; message: string };

/**
 * `collect()`'s own navigation to establish the riders.uber.com origin
 * before the first credentialed fetch — `ensureSession`'s cookie probe
 * proves a session exists, it does not land the page anywhere a same-origin
 * `fetch` can run from (the page starts at `about:blank`). Mirrors venmo's
 * `establishVenmoCollectOrigin`. Fixes a real `uber_transport_error
 * [endpoint /graphql]: Failed to fetch` observed on the first live run of
 * this connector (2026-09-22) — see the connector cutover report.
 */
export async function establishUberCollectOrigin(page: Page): Promise<void> {
	try {
		await page.goto(TRIPS_URL, {
			waitUntil: "domcontentloaded",
			timeout: 30_000,
		});
	} catch (err) {
		throw new Error(
			`uber_transport_error [origin navigation]: ${redactTransportDetail(err instanceof Error ? err.message : String(err))}`,
			{ cause: err },
		);
	}
	if (onSignInPage(page)) {
		throw new Error("uber_session_expired [origin navigation]");
	}
	if (!page.url().startsWith(RIDERS_ORIGIN)) {
		throw new Error(
			`uber_transport_error [origin navigation]: navigation did not land on ${RIDERS_ORIGIN} (landed on ${page.url()})`,
		);
	}
}

function onSignInPage(page: Page): boolean {
	return SIGN_IN_HOSTS.has(new URL(page.url()).hostname);
}

/**
 * Whether Uber still accepts this browser's session. The session cookie stays
 * in the browser when Uber ends the session on its side, so only Uber's answer
 * counts: the trips page must not lead to the sign-in page, and one small list
 * request must not be refused.
 */
export async function isUberSessionLive(
	page: Page,
	fetchPath: UberPageFetch = makePageFetch(page),
): Promise<boolean> {
	try {
		await establishUberCollectOrigin(page);
		const { status } = await fetchPath("Activities", ACTIVITIES_QUERY, {
			includePast: true,
			includeUpcoming: false,
			limit: 1,
			orderTypes: ["RIDES", "TRAVEL"],
			profileType: "PERSONAL",
		});
		return status !== 401 && status !== 403;
	} catch (error) {
		// The page can also move to the sign-in page during the request.
		if (onSignInPage(page)) return false;
		throw error;
	}
}

function makePageFetch(page: Page): UberPageFetch {
	return async (operationName, query, variables) => {
		let outcome: UberFetchOutcome;
		try {
			outcome = (await page.evaluate(
				async ({ fetchUrl, body, timeoutMs }) => {
					try {
						const res = await fetch(fetchUrl, {
							credentials: "include",
							signal: AbortSignal.timeout(timeoutMs),
							headers: {
								accept: "*/*",
								"content-type": "application/json",
								"x-csrf-token": "x",
								"x-uber-rv-session-type": "desktop_session",
							},
							method: "POST",
							body,
						});
						return {
							kind: "response" as const,
							status: res.status,
							retryAfter: res.headers.get("retry-after"),
							body: await res.text(),
						};
					} catch (err) {
						return {
							kind: "transport_error" as const,
							message: err instanceof Error ? err.message : String(err),
						};
					}
				},
				{
					fetchUrl: RIDERS_ORIGIN + GRAPHQL_PATH,
					timeoutMs: FETCH_TIMEOUT_MS,
					body: JSON.stringify({ operationName, query, variables }),
				},
			)) as UberFetchOutcome;
		} catch (err) {
			outcome = {
				kind: "transport_error",
				message: err instanceof Error ? err.message : String(err),
			};
		}
		if (outcome.kind === "transport_error") {
			throw new Error(
				`uber_transport_error [endpoint ${operationName}]: ${redactTransportDetail(outcome.message)}`,
			);
		}
		return outcome;
	};
}

function assertUberOk(
	{ status, body, retryAfter }: UberFetchResult,
	operationName: string,
): void {
	if (status === 401 || (status === 403 && operationName === "Activities")) {
		throw new Error(`uber_session_expired [endpoint ${operationName}]`);
	}
	if (status === 429) {
		throw new UberRateLimitedError(operationName, retryAfter);
	}
	if (status < 200 || status >= 300) {
		throw new Error(
			`uber_http_${String(status)} [endpoint ${operationName}]: ${redactTransportDetail(body).slice(0, 200)}`,
		);
	}
}

/** Wait and ask again after HTTP 429, twice at most and within the run's time. */
async function retryRateLimited<T>(
	run: () => Promise<T>,
	delay: (ms: number) => Promise<void>,
	budget: RunBudget,
): Promise<T> {
	for (const wait of RATE_LIMIT_WAITS_MS) {
		try {
			return await run();
		} catch (error) {
			if (!(error instanceof UberRateLimitedError)) throw error;
			const ms = Math.max(wait, error.retryAfterMs);
			if (ms > MAX_RATE_LIMIT_WAIT_MS || ms >= budget.remainingWallClockMs()) {
				throw error;
			}
			await delay(ms);
		}
	}
	return await run();
}

function isSessionExpired(error: unknown): boolean {
	return (
		error instanceof Error && error.message.startsWith("uber_session_expired ")
	);
}

/**
 * Exhausted rate limits, transport errors and endpoint refusals stop only
 * the affected detail stream. A 401 explicitly ends the session instead.
 */
function stopsDetailStream(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error);
	return /^(uber_rate_limited|uber_transport_error|uber_http_403) /.test(
		message,
	);
}

/** The two profiles a person pays for. Uber lists the trips of one at a time. */
type UberProfile = "BUSINESS" | "PERSONAL";

/**
 * Fetch one profile's Activities GraphQL feed page by page via the real
 * `nextPageToken` cursor (live-verified 2026-09-22). Dedupes by trip id
 * across pages defensively; Uber's own feed has not been observed to repeat
 * an id across pages, but a same-run dedupe costs nothing and guards
 * against a partial-overlap page boundary.
 */
export async function fetchAllActivities(
	fetchPath: UberPageFetch,
	delay: (ms: number) => Promise<void> = politeDelay,
	options: {
		startToken?: string;
		visitPage?: (
			activities: UberActivity[],
			hasMorePages: boolean,
			/** The token that reads this page again; none for the newest page. */
			pageToken: string | undefined,
			/** Actual page token (different during the head probe). */
			actualToken?: string,
		) => Promise<"continue" | "budget" | "stop">;
		budget?: RunBudget;
		/** The page of `startToken` could not be read in the last sync either. */
		startPageFailed?: boolean;
		/** Head-page trip ids already hydrated by an earlier sync in this cycle. */
		skipHeadIds?: ReadonlySet<string>;
		/** Details completed on the exact saved non-head page. */
		skipPageIds?: ReadonlySet<string>;
		/**
		 * Trips from which on, down to the page of `startToken`, everything was
		 * read before. Only below one of these may the walk jump to that page.
		 */
		knownIds?: ReadonlySet<string>;
		profile?: UberProfile;
	} = {},
): Promise<{
	activities: UberActivity[];
	truncated: boolean;
	/** Why a later page is missing: Uber refused it (signed out, or too many
	 *  requests), or it could not be read. `resumeToken` asks for it again. */
	laterPage?: "refused" | "failed";
	incomplete: boolean;
	identityless?: number;
	resumeToken?: string;
	/** Trip ids on the first (newest) page read this run. */
	headIds: string[];
}> {
	const {
		startToken,
		visitPage,
		budget = new RunBudget(),
		startPageFailed = false,
		skipHeadIds,
		skipPageIds,
		knownIds = skipHeadIds,
		profile = "PERSONAL",
	} = options;
	const seenContinuations = new Set(startToken ? [startToken] : []);
	let resumeToken: string | undefined;
	let truncated = false;
	let laterPage: "refused" | "failed" | undefined;
	let incomplete = false;
	const all: UberActivity[] = [];
	const seenIds = new Set<string>();
	let rawItemsSeen = 0;
	let identityless = 0;
	// Fresh trips first: with a saved backlog position, reserve one bounded
	// head read (the newest page, no token) before continuing the backlog,
	// so new trips never wait behind older receipt work. The head page's
	// own continuation is kept only as the restart point if the saved
	// backlog token turns out to be dead.
	let headPending = startToken !== undefined;
	// With more new trips than one page holds, the newest page has no known
	// trip. The walk then goes down page by page until it meets one.
	let aboveKnown = headPending;
	let headNextToken: string | undefined;
	let firstPage = true;
	let headIds: string[] = [];
	let nextPageToken = headPending ? undefined : startToken;
	let savedTokenRestarted = false;
	/** The token of the page being read. The head read must not lose the backlog. */
	const thisPage = (): string | undefined =>
		headPending ? startToken : nextPageToken;
	const stopForBudget = (): false => {
		truncated = true;
		resumeToken = thisPage();
		return false;
	};
	/** Continue below the newest page instead of at the saved token. */
	const restart = (): boolean => {
		savedTokenRestarted = true;
		nextPageToken = headNextToken;
		if (!nextPageToken) return false;
		seenContinuations.clear();
		seenContinuations.add(nextPageToken);
		return true;
	};
	const atSavedPage = (): boolean =>
		startToken !== undefined &&
		nextPageToken === startToken &&
		!savedTokenRestarted;
	// The trips already copied stay, and the next sync asks for this page again.
	// A saved page that fails in two syncs running is given up: the walk starts
	// again below the newest page, so that new trips do not wait behind it.
	const laterPageFailed = (): boolean => {
		if (startPageFailed && atSavedPage()) return restart();
		incomplete = true;
		laterPage = "failed";
		resumeToken = thisPage();
		return false;
	};
	const fetchPage = async (): Promise<boolean> => {
		if (budget.shouldStop()) return stopForBudget();
		let reply: UberFetchResult;
		try {
			reply = await retryRateLimited(
				async () => {
					const answer = await fetchPath("Activities", ACTIVITIES_QUERY, {
						includePast: true,
						includeUpcoming: false,
						limit: ACTIVITIES_PAGE_SIZE,
						orderTypes: ["RIDES", "TRAVEL"],
						profileType: profile,
						...(nextPageToken ? { nextPageToken } : {}),
					});
					if ([401, 403, 429].includes(answer.status)) {
						assertUberOk(answer, "Activities");
					}
					return answer;
				},
				delay,
				budget,
			);
		} catch (error) {
			if (all.length === 0) throw error;
			const message = error instanceof Error ? error.message : String(error);
			if (!/^uber_(session_expired|rate_limited)/.test(message)) {
				return laterPageFailed();
			}
			laterPage = "refused";
			resumeToken = thisPage();
			return false;
		}
		const { status, body } = reply;
		// A saved token that Uber explicitly rejects (HTTP 400) can never work
		// again.
		if (status === 400 && atSavedPage()) return restart();
		if (all.length > 0 && (status < 200 || status >= 300)) {
			return laterPageFailed();
		}
		assertUberOk(reply, "Activities");
		let parsed:
			| (UberActivitiesResponse & { errors?: { message?: unknown }[] })
			| null;
		try {
			parsed = JSON.parse(body);
		} catch (error) {
			if (!(error instanceof SyntaxError)) throw error;
			// A bad later page does not invalidate the usable prefix.
			if (all.length > 0) return laterPageFailed();
			throw new Error(
				"uber_graphql_error [endpoint Activities]: malformed JSON",
			);
		}
		const hasErrors = Array.isArray(parsed?.errors) && parsed.errors.length > 0;
		if (parsed?.data == null) {
			// The usable prefix is still evidence; its coverage is incomplete.
			if (all.length > 0) return laterPageFailed();
			const message = Array.isArray(parsed?.errors)
				? parsed.errors[0]?.message
				: undefined;
			const detail =
				typeof message === "string" ? message : "Missing Activities data";
			throw new Error(
				`uber_graphql_error [endpoint Activities]: ${redactTransportDetail(detail).slice(0, 200)}`,
			);
		}
		const activities = parsed.data.activities;
		const past = activities?.past;
		if (
			typeof activities !== "object" ||
			activities === null ||
			Array.isArray(activities) ||
			typeof past !== "object" ||
			past === null ||
			Array.isArray(past) ||
			(past.activities !== null && !Array.isArray(past.activities)) ||
			(hasErrors && !Array.isArray(past.activities))
		) {
			if (all.length > 0) return laterPageFailed();
			throw new Error(
				"uber_graphql_error [endpoint Activities]: Malformed Activities data",
			);
		}
		const token: unknown = past.nextPageToken;
		if (token != null && (typeof token !== "string" || token.length === 0)) {
			if (all.length > 0) return laterPageFailed();
			throw new Error(
				"uber_graphql_error [endpoint Activities]: malformed continuation token",
			);
		}
		incomplete ||= hasErrors;
		const page = past.activities ?? [];
		const pageStart = all.length;
		const pageIds: string[] = [];
		for (const activity of page) {
			rawItemsSeen += 1;
			const id = activityTripId(activity);
			if (!id) {
				identityless += 1;
				incomplete = true;
			} else if (!seenIds.has(id)) {
				seenIds.add(id);
				all.push(activity);
				pageIds.push(id);
			}
		}
		const wasFirstPage = firstPage;
		if (firstPage) {
			firstPage = false;
			headIds = pageIds;
		}
		// Head trips hydrated by an earlier sync in this cycle are not
		// hydrated again; that is what lets the backlog make progress even
		// when a full head page would consume the whole run budget. They
		// stay in seenIds, so a boundary shift cannot duplicate them.
		const alreadyRead = wasFirstPage || aboveKnown ? skipHeadIds : atSavedPage() ? skipPageIds : undefined;
		const toVisit = alreadyRead ? all.slice(pageStart).filter((activity) => {
			const id = activityTripId(activity);
			return !id || !alreadyRead.has(id);
		}) : all.slice(pageStart);
		const outcome = await visitPage?.(toVisit, token != null, thisPage(), nextPageToken);
		// Replay this page if its details were only partly hydrated.
		if (outcome === "budget") return stopForBudget();
		if (outcome === "stop") return false;
		// At the end of the list the backlog was read on the way.
		if (token == null) {
			return false;
		}
		if (headPending) {
			headPending = false;
			headNextToken = token;
		}
		if (
			aboveKnown &&
			(token === startToken || pageIds.some((id) => knownIds?.has(id)))
		) {
			aboveKnown = false;
			seenContinuations.add(token);
			nextPageToken = startToken;
			await delay(PAGE_DELAY_MS);
			return true;
		}
		// Duplicate records do not prove exhaustion; only cursor progress does.
		if (seenContinuations.has(token)) {
			incomplete = true;
			return false;
		}
		seenContinuations.add(token);
		nextPageToken = token;
		await delay(PAGE_DELAY_MS);
		return true;
	};
	// Each Activities page supplies the provider token for the next request.
	let hasMore = true;
	while (hasMore) {
		hasMore = await fetchPage();
	}
	if (rawItemsSeen > 0 && seenIds.size === 0) {
		throw new Error(
			"uber_graphql_error [endpoint Activities]: no activity carried a trip id",
		);
	}
	return {
		activities: all,
		truncated,
		...(laterPage ? { laterPage } : {}),
		incomplete,
		headIds,
		...(resumeToken ? { resumeToken } : {}),
		...(identityless > 0 ? { identityless } : {}),
	};
}

/** One trip's raw GetTrip result, kept as-is so the caller decides how to turn it into a trips RECORD. */
async function fetchGetTrip(
	fetchPath: UberPageFetch,
	tripId: string,
): Promise<UberGetTripResult | undefined> {
	const reply = await fetchPath("GetTrip", GET_TRIP_QUERY, {
		tripUUID: tripId,
	});
	assertUberOk(reply, "GetTrip");
	const parsed = JSON.parse(reply.body) as UberGetTripResponse;
	return parsed.data?.getTrip;
}

/** One trip's fare-breakdown lines from GetReceipt. An empty array is the honest "not hydrated" signal `receiptRecord` treats as absent evidence. */
async function fetchFareBreakdown(
	fetchPath: UberPageFetch,
	tripId: string,
): Promise<ReturnType<typeof parseFareBreakdown>> {
	const reply = await fetchPath("GetReceipt", GET_RECEIPT_QUERY, {
		tripUUID: tripId,
		timestamp: "",
	});
	assertUberOk(reply, "GetReceipt");
	const parsed = JSON.parse(reply.body) as UberGetReceiptResponse;
	return parseFareBreakdown(parsed.data?.getReceipt?.receiptData);
}

/**
 * Exported for integration tests — the full collect() body against an
 * injected page fetch. Hydrates each Activities page before advancing:
 * `trips`
 * from `GetTrip`, `receipts` from `GetReceipt`. The dependency this D5
 * revision requires: a trips-only grant (receipts absent from `requested`)
 * must perform zero GetReceipt calls.
 */
export async function collectAllStreams(
	ctx: BrowserCollectContext,
	fetchPath: UberPageFetch,
	delay: (ms: number) => Promise<void> = politeDelay,
	budget: RunBudget = startRunWallClockBudget(),
): Promise<void> {
	const { emit, emitRecord, requested } = ctx;
	const wantTrips = requested.has("trips");
	const wantReceipts = requested.has("receipts");

	if (!wantTrips && !wantReceipts) {
		return;
	}

	// Resume only for the same stream selection. Adding receipts mid-walk
	// must start at the top so they are collected for the newer trips as well.
	const streams =
		wantTrips && wantReceipts ? "both" : wantTrips ? "trips" : "receipts";
	const checkpointStream = wantTrips ? "trips" : "receipts";
	const state = ctx.state[checkpointStream];
	const cursor =
		typeof state === "object" && state !== null
			? (state as Record<string, unknown>)
			: undefined;
	const tripRange = requested.get("trips")?.time_range;
	const tripRangeKey = tripRange ? JSON.stringify([tripRange.since ?? null, tripRange.until ?? null]) : undefined;
	const resumes =
		ctx.collectionMode !== "full_refresh" && cursor?.streams === streams &&
		cursor.trip_time_range === tripRangeKey;
	const startToken =
		resumes && typeof cursor.next_page_token === "string"
			? cursor.next_page_token
			: undefined;
	// A sync starts with the profile the last one stopped in, so that a time
	// limit cannot keep it in the same profile every time.
	const startProfile: UberProfile =
		resumes && cursor.profile === "BUSINESS" ? "BUSINESS" : "PERSONAL";
	const otherProfile: UberProfile = startProfile === "PERSONAL" ? "BUSINESS" : "PERSONAL";
	// Older checkpoints do not claim that the other profile finished this round.
	const finishedProfiles = new Set<UberProfile>(resumes && cursor.other_profile_done === true ? [otherProfile] : []);
	const skipPageIds = new Set<string>(resumes && Array.isArray(cursor?.page_ids)
		? cursor.page_ids.filter((id): id is string => typeof id === "string") : []);
	const skipHeadIds = new Set<string>(
		resumes && Array.isArray(cursor?.fresh_ids)
			? cursor.fresh_ids.filter((id): id is string => typeof id === "string")
			: [],
	);
	const knownIds: ReadonlySet<string> =
		resumes && Array.isArray(cursor?.known_ids)
			? new Set(
					cursor.known_ids.filter((id): id is string => typeof id === "string"),
				)
			: skipHeadIds;
	// Trip ids fully hydrated for every requested stream this run.
	const completedIds = new Set<string>();
	const doneTrips = new Set<string>();
	const doneReceipts = new Set<string>();
	const visitedIds = new Set<string>();
	const tripsListed = new Set<string>();
	const tripsHydrated = new Set<string>();
	const tripsUnread = new Set<string>();
	let tripsGap = false;
	let receiptsGap = false;
	let tripsPaused = false;
	let receiptsPaused = false;
	let saved = false;
	let sessionExpired = false;
	const nothingLeftToAsk = (): boolean =>
		sessionExpired ||
		((!wantTrips || tripsPaused) && (!wantReceipts || receiptsPaused));

	// Trips and receipts that an earlier sync could not read.
	const pendingGaps = (ctx.detailGaps ?? []).filter((gap) =>
		requested.has(gap.stream),
	);
	const emitDetail = async (
		stream: "trips" | "receipts",
		tripId: string,
		record: RecordData,
	): Promise<void> => {
		await emitRecord(stream, record);
		saved = true;
		if (!validateRecord(stream, record).ok || ctx.isRecordSelected?.(stream, record) === false) return;
		for (const gap of pendingGaps) {
			if (gap.stream !== stream || String(gap.record_key) !== tripId) continue;
			await emit({
				type: "DETAIL_GAP_RECOVERED",
				reference_only: true,
				gap_id: gap.gap_id,
				...(gap.lease_id ? { lease_id: gap.lease_id } : {}),
				stream,
				record_key: tripId,
			});
		}
	};
	// One trip or receipt that cannot be read. The host keeps it and hands it to
	// a later sync, so it does not hold back the position in the list.
	const emitUnread = (
		stream: "trips" | "receipts",
		tripId: string,
		error: { class: string; message: string },
	): Promise<void> =>
		emitDetailGap(ctx, {
			stream,
			recordKey: tripId,
			reason: "temporary_unavailable",
			locator: { kind: "uber.trip", trip_id: tripId },
			error,
		});
	const datesLimited = Boolean(requested.get("trips")?.time_range);

	/** Copy one trip and its receipt. A refused request pauses its stream. */
	const readTrip = async (
		tripId: string,
		want: { trips: boolean; receipts: boolean; free: boolean },
	): Promise<void> => {
		const tripDone = !want.trips || doneTrips.has(tripId);
		const receiptDone = !want.receipts || doneReceipts.has(tripId);
		if (want.trips) tripsListed.add(tripId);
		if (!tripDone && !tripsPaused) {
			let failure = "uber_trip_missing";
			let record: RecordData | null = null;
			try {
				const getTrip = await retryRateLimited(
					() => fetchGetTrip(fetchPath, tripId),
					delay,
					budget,
				);
				record = getTrip
					? tripRecord(tripId, getTrip.trip, getTrip.receipt)
					: null;
			} catch (error) {
				if (isSessionExpired(error)) {
					if (!saved) throw error;
					sessionExpired = true;
					tripsGap = true;
					receiptsGap ||= wantReceipts;
					return;
				}
				tripsPaused = stopsDetailStream(error);
				tripsGap ||= tripsPaused;
				failure = "uber_trip_unreadable";
			}
			// The host drops a trip without a date from a sync with dates.
			if (record && datesLimited && record.requested_at === null) {
				record = null;
				failure = "uber_trip_undated";
			}
			if (record) {
				await emitDetail("trips", tripId, record);
				tripsHydrated.add(tripId);
				if (validateRecord("trips", record).ok) doneTrips.add(tripId);
			} else if (!tripsPaused) {
				tripsUnread.add(tripId);
				await emitUnread("trips", tripId, {
					class: failure,
					message:
						failure === "uber_trip_undated"
							? "Uber gave no start time for this trip, so it cannot be placed in the chosen dates"
							: "Uber did not return this trip",
				});
			}
		}
		if (!receiptDone && !receiptsPaused) {
			let receipt: RecordData | null = null;
			try {
				receipt = receiptRecord(
					tripId,
					await retryRateLimited(
						() => fetchFareBreakdown(fetchPath, tripId),
						delay,
						budget,
					),
				);
			} catch (error) {
				if (isSessionExpired(error)) {
					if (!saved) throw error;
					sessionExpired = true;
					receiptsGap = true;
					tripsGap ||= wantTrips;
					return;
				}
				receiptsPaused = stopsDetailStream(error);
				receiptsGap ||= receiptsPaused;
			}
			if (receipt) {
				await emitDetail("receipts", tripId, receipt);
				if (validateRecord("receipts", receipt).ok) doneReceipts.add(tripId);
			} else if (!(receiptsPaused || want.free)) {
				await emitUnread("receipts", tripId, {
					class: "uber_receipt_unreadable",
					message: "Uber did not return a receipt with a fare for this trip",
				});
			}
		}
		if ((!wantTrips || doneTrips.has(tripId)) && (!wantReceipts || doneReceipts.has(tripId))) completedIds.add(tripId);
	};

	for (const id of new Set(pendingGaps.map((gap) => gap.record_key))) {
		if (visitedIds.size >= MAX_GAP_RETRIES) break;
		if (id == null || budget.shouldStop() || nothingLeftToAsk()) continue;
		const pending = (stream: string): boolean =>
			pendingGaps.some((gap) => gap.stream === stream && gap.record_key === id);
		visitedIds.add(String(id));
		await readTrip(String(id), {
			trips: pending("trips"),
			receipts: pending("receipts"),
			free: false,
		});
		await delay(DETAIL_DELAY_MS);
	}
	if (ctx.recoveryOnly) return;
	// The list can hold these trips too, with another stream to read.
	visitedIds.clear();

	interface Position {
		profile: UberProfile;
		token: string | undefined;
	}
	const detailPaused = (): boolean =>
		sessionExpired || tripsPaused || receiptsPaused;
	// The first page that a requested stream did not finish. Refused before the
	// list was read: the place where this sync started.
	let unfinishedAt: Position | undefined = detailPaused()
		? { profile: startProfile, token: startToken }
		: undefined;
	/** Whether every trip of a profile's newest page had its turn. */
	const headDone: Partial<Record<UberProfile, boolean>> = {};
	// Only one partial non-head page can be deferred by the budget. Its
	// completed IDs are usable only with that profile and exact page token.
	let pageProgress: { profile: UberProfile; token: string; ids: Set<string> } | undefined;
	const hydratePage = async (
		profile: UberProfile,
		pageToken: string | undefined,
		activities: UberActivity[],
		actualToken?: string,
	): Promise<"continue" | "budget" | "stop"> => {
		const trips: { id: string; free: boolean }[] = [];
		for (const activity of activities) {
			const id = activityTripId(activity);
			// A trip listed under both profiles is read once.
			if (!id || visitedIds.has(id)) continue;
			visitedIds.add(id);
			trips.push({ id, free: activityCostNothing(activity) });
		}
		if (wantTrips) for (const { id } of trips) tripsListed.add(id);
		const pageIds = new Set<string>(profile === startProfile && actualToken && actualToken === startToken ? skipPageIds : []);
		for (const [index, { id, free }] of trips.entries()) {
			if (budget.shouldStop()) {
				if (actualToken) pageProgress = { profile, token: actualToken, ids: pageIds };
				headDone[profile] ??= false;
				return "budget";
			}
			if (nothingLeftToAsk()) break;
			if (index > 0) await delay(DETAIL_DELAY_MS);
			await readTrip(id, { trips: wantTrips, receipts: wantReceipts, free });
			if (completedIds.has(id)) pageIds.add(id);
		}
		if (detailPaused()) {
			if (actualToken) pageProgress = { profile, token: actualToken, ids: pageIds };
			unfinishedAt ??= { profile, token: pageToken };
		}
		headDone[profile] ??= !detailPaused();
		return nothingLeftToAsk() ? "stop" : "continue";
	};
	let incomplete = false;
	let identityless = 0;
	let businessUnread = false;
	let truncated = false;
	let stoppedAt: Position | undefined;
	let stoppedPageFailed = false;
	const headIds: Partial<Record<UberProfile, string[]>> = {};
	const profiles: UberProfile[] =
		startProfile === "BUSINESS"
			? ["BUSINESS", "PERSONAL"]
			: ["PERSONAL", "BUSINESS"];
	for (const profile of profiles) {
		if (finishedProfiles.has(profile)) continue;
		if (nothingLeftToAsk()) break;
		let walk: Awaited<ReturnType<typeof fetchAllActivities>>;
		try {
			walk = await fetchAllActivities(fetchPath, delay, {
				...(profile === startProfile && resumes
					? {
							...(startToken ? { startToken } : {}),
							skipHeadIds,
							skipPageIds,
							knownIds,
							startPageFailed: cursor?.page_failed === true,
						}
					: {}),
				visitPage: (activities, _hasMorePages, pageToken, actualToken) =>
					hydratePage(profile, pageToken, activities, actualToken),
				budget,
				profile,
			});
		} catch (error) {
			// What Uber answers for an account without a business profile is not
			// known, so its refusal must not cost the personal trips.
			if (
				profile === "PERSONAL" ||
				!(
					error instanceof Error &&
					error.message.includes("[endpoint Activities]")
				)
			) {
				throw error;
			}
			businessUnread = true;
			continue;
		}
		headIds[profile] = walk.headIds;
		identityless += walk.identityless ?? 0;
		// A page that failed after others is reported as such in both lists.
		if (profile === "BUSINESS" && walk.laterPage !== "failed") {
			businessUnread = walk.incomplete;
		} else {
			incomplete ||= walk.incomplete;
		}
		if (walk.laterPage === "refused") {
			tripsGap ||= wantTrips;
			receiptsGap ||= wantReceipts;
		}
		if (!stoppedAt && (walk.truncated || walk.laterPage)) {
			stoppedAt = { profile, token: walk.resumeToken };
			stoppedPageFailed = walk.laterPage === "failed";
		}
		truncated ||= walk.truncated;
		if (!walk.truncated && !walk.laterPage && !walk.incomplete && !detailPaused()) finishedProfiles.add(profile);
		if (walk.truncated || walk.laterPage === "refused") break;
	}

	// Where the next sync goes on. Both lists read to the end: at the top again,
	// which also asks again for everything that was not readable this time.
	const position = unfinishedAt ?? stoppedAt;
	const pageFailed = !unfinishedAt && stoppedPageFailed;
	const hadPosition = Boolean(cursor?.next_page_token || cursor?.profile || cursor?.other_profile_done ||
		(Array.isArray(cursor?.fresh_ids) && cursor.fresh_ids.length));
	const head = position ? headIds[position.profile] : undefined;
	const freshHead = head?.length
		? head.filter(id => completedIds.has(id) || skipHeadIds.has(id))
		: position?.profile === startProfile ? [...skipHeadIds] : [];
	// Below a trip of a finished newest page nothing is missing down to the saved
	// page. An unfinished one proves nothing, so the trips known before stay.
	const known =
		position && headDone[position.profile]
			? (head ?? [])
			: position?.profile === startProfile
				? [...knownIds]
				: [];
	const partialIds = position?.token && pageProgress?.profile === position.profile && pageProgress.token === position.token
		? [...pageProgress.ids]
		: position?.token && position.profile === startProfile && position.token === startToken
			? [...skipPageIds] : [];
	const otherDone = position && finishedProfiles.has(position.profile === "PERSONAL" ? "BUSINESS" : "PERSONAL");
	const knownDiffers =
		known.length !== freshHead.length ||
		known.some((id) => !freshHead.includes(id));
	// A budget may interrupt the first page before there is any next token.
	// Persist positively completed head rows so that replay can reach the rest.
	const advancedHead = freshHead.some(id => !skipHeadIds.has(id));
	const moved = position
		? position.token !== undefined || position.profile !== startProfile || (truncated && advancedHead)
		: hadPosition;

	// DataConnect drops the position of a stream for every skip that does not say
	// that the next sync goes on from it.
	// Only completed details justify newly saved head progress.
	const continuedRead = position && !position.token && truncated
		? completedIds.size : visitedIds.size;
	const nextSync = moved
		? {
				continuation: {
					boundary: "trip_list",
					considered: continuedRead,
					covered: continuedRead,
					owner: "runtime" as const,
					remaining: true as const,
					slice_start: 0,
					slice_end: continuedRead,
				},
			}
		: {};
	// Both streams depend on the Activities list; detail gaps are independent.
	const emitStoppedShortSkips = async (
		stream: "trips" | "receipts",
	): Promise<void> => {
		if (incomplete) {
			await emit({
				type: "SKIP_RESULT",
				stream,
				reason: stoppedPageFailed
					? "trips_page_deferred"
					: "trips_source_incomplete",
				message:
					identityless > 0
						? `Uber returned ${identityless} activity rows without trip IDs; trip history is incomplete`
						: "Uber answered part of the trip history with errors or repeated a page; the next run reads it again",
				recovery_hint: { action: "retry_by_runtime", retryable: true },
				...nextSync,
				...(identityless > 0
					? { diagnostics: { identityless_rows: identityless } }
					: {}),
			});
		}
		if (businessUnread) {
			await emit({
				type: "SKIP_RESULT",
				stream,
				// A retryable omission beside a changed checkpoint must let
				// the phone keep that checkpoint, including an empty end.
				reason: moved ? "business_trips_deferred" : "business_trips_unread",
				message:
					"Uber did not give the full list of trips on a business profile. If you have no business profile, nothing is missing.",
				recovery_hint: { action: "retry_by_runtime", retryable: true },
				...nextSync,
			});
		}
		if (stream === "trips" ? tripsGap : receiptsGap) {
			await emit({
				type: "SKIP_RESULT",
				stream,
				reason: "trips_detail_deferred",
				message:
					"Uber did not return all detail records for this stream; the next run tries again",
				recovery_hint: { action: "retry_by_runtime", retryable: true },
				...nextSync,
			});
		}
	};

	if (wantTrips) {
		await emitStoppedShortSkips("trips");
		// Trips behind a saved position belong to the next sync, not to this one.
		const required = [...tripsListed].filter(
			(id) => !moved || tripsHydrated.has(id) || tripsUnread.has(id),
		);
		await emit(
			buildDetailCoverageMessage({
				stream: "trips",
				stateStream: "trips",
				requiredKeys: required,
				hydratedKeys: [...tripsHydrated],
				gapKeys: [...tripsUnread].filter((id) => !tripsHydrated.has(id)),
				considered: required.length + identityless,
				covered: tripsHydrated.size,
			}),
		);
	}
	if (wantReceipts) {
		await emitStoppedShortSkips("receipts");
	}
	if (truncated) {
		for (const stream of [
			...(wantTrips ? (["trips"] as const) : []),
			...(wantReceipts ? (["receipts"] as const) : []),
		]) {
			await emit({
				type: "SKIP_RESULT",
				stream,
				reason: "trips_run_budget_deferred",
				message:
					"This sync reached its time limit. Sync again to continue reading older Uber trips.",
				recovery_hint: { action: "retry_by_runtime", retryable: true },
				...nextSync,
			});
		}
	}
	// The position is the first page that is not copied in full. fresh_ids
	// carries only head trips proven hydrated (this run or an earlier one in the
	// cycle).
	if (moved) {
		// freshHead includes only previously or presently completed head IDs.
		await emit({
			type: "STATE",
			stream: checkpointStream,
			cursor:
				position && (position.token || position.profile === "BUSINESS" || freshHead.length || otherDone)
					? {
							...(position.profile === "BUSINESS"
								? { profile: position.profile }
								: {}),
							...(position.token ? { next_page_token: position.token } : {}),
							...(partialIds.length ? { page_ids: partialIds } : {}),
							...(otherDone ? { other_profile_done: true } : {}),
							...(position.token || freshHead.length ? { fresh_ids: freshHead } : {}),
							...(position.token && knownDiffers ? { known_ids: known } : {}),
							...(tripRangeKey !== undefined ? { trip_time_range: tripRangeKey } : {}),
							...(pageFailed ? { page_failed: true } : {}),
							streams,
						}
					: {},
		});
	}
}

if (isMainModule(import.meta.url)) {
	const budget = startRunWallClockBudget();
	runConnector({
		name: "uber",
		validateRecord,
		retryablePattern: UBER_RETRYABLE_PATTERN,
		browser: { profileName: "uber" },
		async ensureSession({ page, sendInteraction }): Promise<void> {
			await ensureUberSession({
				isLive: () => isUberSessionLive(page),
				page,
				sendInteraction,
			});
		},
		async collect(ctx: BrowserCollectContext): Promise<void> {
			await establishUberCollectOrigin(ctx.page);
			const fetchPath = makePageFetch(ctx.page);
			await collectAllStreams(ctx, fetchPath, politeDelay, budget);
		},
	});
}
