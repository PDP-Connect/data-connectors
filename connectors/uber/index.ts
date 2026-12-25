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
import { redactTransportDetail } from "@pdpp/connector-protocol/http-retry";
import type { Page } from "playwright";
import { ensureUberSession } from "../../packages/polyfill-connectors/src/auto-login/uber.ts";
import {
	type BrowserCollectContext,
	buildDetailCoverageMessage,
	politeDelay,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import type { RunBudget } from "../../packages/polyfill-connectors/src/run-budget.ts";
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
const GRAPHQL_PATH = "/graphql";
/** Uber's own default page size for the Activities feed, observed live. */
const ACTIVITIES_PAGE_SIZE = 5;
const PAGE_DELAY_MS = 500;
const DETAIL_DELAY_MS = 500;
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
	status: number;
}

/** Read Uber's GraphQL endpoint through the live page's own session cookie. No Authorization header, no device id, no custom User-Agent. */
export type UberPageFetch = (
	operationName: string,
	query: string,
	variables: Record<string, unknown>,
) => Promise<UberFetchResult>;

type UberFetchOutcome =
	| { kind: "response"; body: string; status: number }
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
	if (!page.url().startsWith(RIDERS_ORIGIN)) {
		throw new Error(
			`uber_transport_error [origin navigation]: navigation did not land on ${RIDERS_ORIGIN} (landed on ${page.url()})`,
		);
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
		return { status: outcome.status, body: outcome.body };
	};
}

function assertUberOk(
	status: number,
	body: string,
	operationName: string,
): void {
	if (status === 401 || (status === 403 && operationName === "Activities")) {
		throw new Error(`uber_session_expired [endpoint ${operationName}]`);
	}
	if (status === 429) {
		throw new Error(`uber_rate_limited [endpoint ${operationName}]`);
	}
	if (status < 200 || status >= 300) {
		throw new Error(
			`uber_http_${String(status)} [endpoint ${operationName}]: ${redactTransportDetail(body).slice(0, 200)}`,
		);
	}
}

/** Only a detail request's explicit rate-limit response gets a bounded retry. */
async function retryTripDetail<T>(
	run: () => Promise<T>,
	delay: (ms: number) => Promise<void>,
): Promise<T> {
	for (let retry = 0; ; retry += 1) {
		try {
			return await run();
		} catch (error) {
			if (
				retry >= 2 ||
				!(error instanceof Error) ||
				!error.message.startsWith("uber_rate_limited [endpoint ")
			) {
				throw error;
			}
			await delay(DETAIL_DELAY_MS * 2 ** retry);
		}
	}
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
		) => Promise<"continue" | "budget" | "stop">;
		budget?: RunBudget;
		/** Head-page trip ids already hydrated by an earlier sync in this cycle. */
		skipHeadIds?: ReadonlySet<string>;
		profile?: UberProfile;
	} = {},
): Promise<{
	activities: UberActivity[];
	truncated: boolean;
	incomplete: boolean;
	identityless?: number;
	resumeToken?: string;
	/** Trip ids on the first (newest) page read this run. */
	headIds: string[];
}> {
	const {
		startToken,
		visitPage,
		budget,
		skipHeadIds,
		profile = "PERSONAL",
	} = options;
	const seenContinuations = new Set(startToken ? [startToken] : []);
	let resumeToken: string | undefined;
	let truncated = false;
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
	let headNextToken: string | undefined;
	let firstPage = true;
	let headIds: string[] = [];
	let nextPageToken = headPending ? undefined : startToken;
	let savedTokenRestarted = false;
	const stopForBudget = (): false => {
		truncated = true;
		// A budget stop during the head read must not lose the backlog.
		resumeToken = headPending ? startToken : nextPageToken;
		return false;
	};
	const fetchPage = async (): Promise<boolean> => {
		if (budget?.shouldStop()) return stopForBudget();
		let reply: Awaited<ReturnType<UberPageFetch>>;
		try {
			reply = await fetchPath("Activities", ACTIVITIES_QUERY, {
				includePast: true,
				includeUpcoming: false,
				limit: ACTIVITIES_PAGE_SIZE,
				orderTypes: ["RIDES", "TRAVEL"],
				profileType: profile,
				...(nextPageToken ? { nextPageToken } : {}),
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (
				all.length === 0 ||
				/^(uber_session_expired|uber_rate_limited)/.test(message)
			) {
				throw error;
			}
			incomplete = true;
			return false;
		}
		const { status, body } = reply;
		// A saved resume token that Uber explicitly rejects (HTTP 400, not an
		// auth or throttling answer) can never work again. Read from the first
		// page in this run so the sync position is replaced by one this run
		// verifies, instead of reusing the dead token forever.
		if (
			status === 400 &&
			startToken !== undefined &&
			nextPageToken === startToken &&
			!savedTokenRestarted
		) {
			savedTokenRestarted = true;
			// The head page was already read this run; continue from its
			// verified continuation rather than re-reading it.
			nextPageToken = headNextToken;
			if (!nextPageToken) return false;
			seenContinuations.clear();
			seenContinuations.add(nextPageToken);
			return true;
		}
		if (
			all.length > 0 &&
			status !== 401 &&
			status !== 403 &&
			status !== 429 &&
			(status < 200 || status >= 300)
		) {
			incomplete = true;
			return false;
		}
		assertUberOk(status, body, "Activities");
		let parsed:
			| (UberActivitiesResponse & { errors?: { message?: unknown }[] })
			| null;
		try {
			parsed = JSON.parse(body);
		} catch (error) {
			if (!(error instanceof SyntaxError)) throw error;
			// A bad later page does not invalidate the usable prefix.
			if (all.length > 0) {
				incomplete = true;
				return false;
			}
			throw new Error(
				"uber_graphql_error [endpoint Activities]: malformed JSON",
			);
		}
		const hasErrors = Array.isArray(parsed?.errors) && parsed.errors.length > 0;
		if (parsed?.data == null) {
			// The usable prefix is still evidence; its coverage is incomplete.
			if (all.length > 0) {
				incomplete = true;
				return false;
			}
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
			if (all.length > 0) {
				incomplete = true;
				return false;
			}
			throw new Error(
				"uber_graphql_error [endpoint Activities]: Malformed Activities data",
			);
		}
		const token: unknown = past.nextPageToken;
		if (token != null && (typeof token !== "string" || token.length === 0)) {
			if (all.length > 0) {
				incomplete = true;
				return false;
			}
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
		if (firstPage) {
			firstPage = false;
			headIds = pageIds;
		}
		// Head trips hydrated by an earlier sync in this cycle are not
		// hydrated again; that is what lets the backlog make progress even
		// when a full head page would consume the whole run budget. They
		// stay in seenIds, so a boundary shift cannot duplicate them.
		const toVisit =
			headPending && skipHeadIds
				? all.slice(pageStart).filter((activity) => {
						const id = activityTripId(activity);
						return !id || !skipHeadIds.has(id);
					})
				: all.slice(pageStart);
		const outcome = await visitPage?.(toVisit, token != null);
		// Replay this page if its details were only partly hydrated.
		if (outcome === "budget") return stopForBudget();
		if (outcome === "stop") return false;
		if (headPending) {
			headPending = false;
			// The whole list fit in the head page; the backlog is a subset.
			if (token == null) return false;
			headNextToken = token;
			seenContinuations.add(token);
			nextPageToken = startToken;
			await delay(PAGE_DELAY_MS);
			return true;
		}
		if (token == null) {
			return false;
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
	const { status, body } = await fetchPath("GetTrip", GET_TRIP_QUERY, {
		tripUUID: tripId,
	});
	assertUberOk(status, body, "GetTrip");
	const parsed = JSON.parse(body) as UberGetTripResponse;
	return parsed.data?.getTrip;
}

/** One trip's fare-breakdown lines from GetReceipt. An empty array is the honest "not hydrated" signal `receiptRecord` treats as absent evidence. */
async function fetchFareBreakdown(
	fetchPath: UberPageFetch,
	tripId: string,
): Promise<ReturnType<typeof parseFareBreakdown>> {
	const { status, body } = await fetchPath("GetReceipt", GET_RECEIPT_QUERY, {
		tripUUID: tripId,
		timestamp: "",
	});
	assertUberOk(status, body, "GetReceipt");
	const parsed = JSON.parse(body) as UberGetReceiptResponse;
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
	const resumes =
		ctx.collectionMode !== "full_refresh" && cursor?.streams === streams;
	const startToken =
		resumes && typeof cursor.next_page_token === "string"
			? cursor.next_page_token
			: undefined;
	// A sync starts with the profile the last one stopped in, so that a time
	// limit cannot keep it in the same profile every time.
	const startProfile: UberProfile =
		resumes && cursor.profile === "BUSINESS" ? "BUSINESS" : "PERSONAL";
	const skipHeadIds = new Set<string>(
		startToken && Array.isArray(cursor?.fresh_ids)
			? cursor.fresh_ids.filter((id): id is string => typeof id === "string")
			: [],
	);
	// Trip ids fully hydrated for every requested stream this run.
	const completedIds = new Set<string>();
	const visitedIds = new Set<string>();
	const tripsRequired: string[] = [];
	const tripsHydrated: string[] = [];
	let tripsGap = false;
	let receiptsGap = false;
	let tripsPaused = false;
	let receiptsPaused = false;
	let saved = false;
	let sessionExpired = false;
	let failedReceipts = 0;
	// Answered, but not readable. These do not hold the saved position: a new
	// Uber layout would otherwise keep every sync on the same page. A walk that
	// reached the end starts again at the newest trip and asks for them again.
	let unreadableReceipts = 0;
	let tripsUnattemptedForBudget = 0;
	const hydratePage = async (
		activities: UberActivity[],
		hasMorePages: boolean,
	): Promise<"continue" | "budget" | "stop"> => {
		const tripIds: string[] = [];
		const freeIds = new Set<string>();
		for (const activity of activities) {
			const id = activityTripId(activity);
			// A trip listed under both profiles is read once.
			if (!id || visitedIds.has(id)) continue;
			visitedIds.add(id);
			tripIds.push(id);
			if (activityCostNothing(activity)) freeIds.add(id);
		}
		if (wantTrips) tripsRequired.push(...tripIds);
		for (const [index, tripId] of tripIds.entries()) {
			if (budget.shouldStop()) {
				if (wantTrips) tripsUnattemptedForBudget = tripIds.length - index;
				return "budget";
			}
			let tripDone = !wantTrips;
			let receiptDone = !wantReceipts;
			let getTrip: UberGetTripResult | undefined;
			if (wantTrips && !tripsPaused) {
				try {
					getTrip = await retryTripDetail(
						() => fetchGetTrip(fetchPath, tripId),
						delay,
					);
				} catch (error) {
					tripsGap = true;
					if (
						error instanceof Error &&
						error.message.startsWith("uber_session_expired ")
					) {
						if (!saved) throw error;
						sessionExpired = true;
						receiptsGap ||= wantReceipts;
						break;
					}
					tripsPaused = stopsDetailStream(error);
					getTrip = undefined;
				}
				const record = getTrip
					? tripRecord(tripId, getTrip.trip, getTrip.receipt)
					: null;
				if (record) {
					await emitRecord("trips", record);
					tripsHydrated.push(tripId);
					tripDone = true;
					saved = true;
				} else if (ctx.collectionMode === "full_refresh") {
					// A full read replaces the stored trips unless the stream is skipped.
					tripsGap = true;
				}
			}

			if (wantReceipts && !receiptsPaused) {
				let fareBreakdown: ReturnType<typeof parseFareBreakdown> | undefined;
				try {
					fareBreakdown = await retryTripDetail(
						() => fetchFareBreakdown(fetchPath, tripId),
						delay,
					);
				} catch (error) {
					if (
						error instanceof Error &&
						error.message.startsWith("uber_session_expired ")
					) {
						if (!saved) throw error;
						sessionExpired = true;
						receiptsGap = true;
						tripsGap ||=
							wantTrips && (index < tripIds.length - 1 || hasMorePages);
						break;
					}
					receiptsPaused = stopsDetailStream(error);
					receiptsGap ||= receiptsPaused;
					if (!receiptsPaused) failedReceipts += 1;
				}
				const receipt = fareBreakdown && receiptRecord(tripId, fareBreakdown);
				// Uber answered, but with an error or without a fare we can read.
				if (receipt === null && !freeIds.has(tripId)) unreadableReceipts += 1;
				if (receipt) {
					await emitRecord("receipts", receipt);
					receiptDone = true;
					saved = true;
				}
			}
			if (tripDone && receiptDone) completedIds.add(tripId);

			const isLast = index === tripIds.length - 1;
			if (!(wantTrips && !tripsPaused) && !(wantReceipts && !receiptsPaused))
				break;
			if (!isLast) {
				await delay(DETAIL_DELAY_MS);
			}
		}
		return sessionExpired ? "stop" : "continue";
	};
	let incomplete = false;
	let identityless = 0;
	let businessUnread = false;
	let stoppedAt:
		| { headIds: string[]; profile: UberProfile; token?: string }
		| undefined;
	const profiles: UberProfile[] =
		startProfile === "BUSINESS"
			? ["BUSINESS", "PERSONAL"]
			: ["PERSONAL", "BUSINESS"];
	for (const profile of profiles) {
		let walk: Awaited<ReturnType<typeof fetchAllActivities>>;
		try {
			walk = await fetchAllActivities(fetchPath, delay, {
				...(startToken && profile === startProfile
					? { startToken, skipHeadIds }
					: {}),
				visitPage: hydratePage,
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
		identityless += walk.identityless ?? 0;
		if (profile === "BUSINESS") businessUnread = walk.incomplete;
		else incomplete = walk.incomplete;
		if (walk.truncated) {
			stoppedAt = {
				headIds: walk.headIds,
				profile,
				...(walk.resumeToken ? { token: walk.resumeToken } : {}),
			};
		}
		if (walk.truncated || sessionExpired) break;
	}
	const truncated = stoppedAt !== undefined;

	if (failedReceipts + unreadableReceipts > 0) {
		await emit({
			type: "SKIP_RESULT",
			stream: "receipts",
			reason: "receipt_hydration_failed",
			message: "Some Uber receipts could not be read. Run again to retry them.",
			recovery_hint: { action: "retry_by_runtime", retryable: true },
			diagnostics: { failed_count: failedReceipts + unreadableReceipts },
		});
	}

	// Both streams depend on the Activities list; detail gaps are independent.
	const emitStoppedShortSkips = async (
		stream: "trips" | "receipts",
	): Promise<void> => {
		if (incomplete) {
			await emit({
				type: "SKIP_RESULT",
				stream,
				reason: "trips_source_incomplete",
				recovery_hint: { action: "retry_by_runtime", retryable: true },
				message:
					identityless > 0
						? `Uber returned ${identityless} activity rows without trip IDs; trip history is incomplete`
						: "Uber answered part of the trip history with errors or repeated a page; the next run reads it again",
				...(identityless > 0
					? { diagnostics: { identityless_rows: identityless } }
					: {}),
			});
		}
		if (businessUnread) {
			await emit({
				type: "SKIP_RESULT",
				stream,
				reason: "business_trips_unread",
				recovery_hint: { action: "retry_by_runtime", retryable: true },
				message:
					"Uber did not give the full list of trips on a business profile. If you have no business profile, nothing is missing.",
			});
		}
		if (stream === "trips" ? tripsGap : receiptsGap) {
			await emit({
				type: "SKIP_RESULT",
				stream,
				reason: "trips_detail_interrupted",
				recovery_hint: { action: "retry_by_runtime", retryable: true },
				message:
					"Uber did not return all detail records for this stream; the next run tries again",
			});
		}
	};

	if (wantTrips) {
		await emitStoppedShortSkips("trips");
		await emit(
			buildDetailCoverageMessage({
				stream: "trips",
				stateStream: "trips",
				requiredKeys: tripsRequired,
				hydratedKeys: tripsHydrated,
				considered: tripsRequired.length + identityless,
				covered: tripsHydrated.length,
			}),
		);
	}
	if (wantReceipts) {
		await emitStoppedShortSkips("receipts");
	}
	if (truncated) {
		const emitBudgetSkip = (stream: string) =>
			emit({
				type: "SKIP_RESULT",
				stream,
				reason: "trips_run_budget_reached",
				message:
					"This sync reached its time limit. Sync again to continue reading older Uber trips.",
				recovery_hint: { action: "retry_by_runtime", retryable: true },
			});
		if (wantTrips) await emitBudgetSkip("trips");
		if (wantReceipts) await emitBudgetSkip("receipts");
	}
	// A budget stop has a verified boundary. Failed reads retry from the
	// incoming position. Reaching the end of both lists clears the position.
	// fresh_ids carries only head trips proven hydrated (this run or an
	// earlier one in the cycle); a gap anywhere above suppresses STATE
	// entirely, so the incoming position and its fresh_ids are retried.
	const hadPosition = Boolean(cursor?.next_page_token || cursor?.profile);
	const moved = stoppedAt
		? stoppedAt.token !== undefined || stoppedAt.profile !== startProfile
		: hadPosition && !(businessUnread && startProfile === "BUSINESS");
	if (
		moved &&
		!incomplete &&
		!tripsGap &&
		!receiptsGap &&
		failedReceipts === 0 &&
		tripsHydrated.length === tripsRequired.length - tripsUnattemptedForBudget
	) {
		await emit({
			type: "STATE",
			stream: checkpointStream,
			cursor:
				stoppedAt && (stoppedAt.token || stoppedAt.profile === "BUSINESS")
					? {
							...(stoppedAt.profile === "BUSINESS"
								? { profile: stoppedAt.profile }
								: {}),
							...(stoppedAt.token
								? {
										next_page_token: stoppedAt.token,
										fresh_ids: stoppedAt.headIds.length
											? stoppedAt.headIds.filter(
													(id) => completedIds.has(id) || skipHeadIds.has(id),
												)
											: [...skipHeadIds],
									}
								: {}),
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
		async ensureSession({ context, page, sendInteraction }): Promise<void> {
			await ensureUberSession({ context, page, sendInteraction });
		},
		async collect(ctx: BrowserCollectContext): Promise<void> {
			await establishUberCollectOrigin(ctx.page);
			const fetchPath = makePageFetch(ctx.page);
			await collectAllStreams(ctx, fetchPath, politeDelay, budget);
		},
	});
}
