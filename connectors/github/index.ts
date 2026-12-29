#!/usr/bin/env node

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP GitHub Connector (v0.2.1)
 *
 * Auth: Personal Access Token via GITHUB_PERSONAL_ACCESS_TOKEN env var.
 * Create at https://github.com/settings/tokens (fine-grained or classic).
 * Minimum scopes: read:user, public_repo (for public), repo (for private),
 *   gist (for gists), read:org (for organizations). `events`, `contributions`,
 *   and `pinned_repositories` need no extra scope beyond `read:user`.
 *
 * Streams: user, user_stats, repositories, starred, issues, pull_requests,
 * gists, events, contributions, pinned_repositories, organizations.
 * Incremental:
 *   - repositories: no cursor. A rename, an archive or newly granted access
 *     does not move any time GitHub can sort by, so the whole list is read
 *     every run and only the repositories that changed are emitted.
 *   - starred via starred_at
 *   - issues via `since` + updated_at
 *   - pull_requests via updated_at (search ordered desc)
 *   - gists via `since` + updated_at
 *   - events: no cursor. An event can appear up to six hours after it happened,
 *     so all that GitHub offers is read every run. GitHub.com's public events timeline returns at most 300
 *     events from the past 30 days; older history is not available from
 *     GitHub to any caller, not a connector gap.
 *   - contributions via date (daily counts, GraphQL `contributionsCollection`).
 *     Counts keep changing after the day, so the last 365 days are read again
 *     each run and only the days that changed are emitted.
 *   - pinned_repositories, organizations: no cursor. Both are small
 *     (pins capped at 6 by GitHub; org membership lists are typically small)
 *     current-state lists, fully re-fetched every run.
 *
 * Rate limit: 5000 req/hr (authenticated). We paginate 100 per page.
 * Rate-limit responses are retried through the shared governor; exhaustion keeps
 * the observed GitHub HTTP status and is surfaced as a retryable DONE failure.
 * `contributions` and `pinned_repositories` use the GraphQL v4 endpoint
 * (`/graphql`) instead of REST; both share the same governor and primary
 * rate-limit bucket as every REST call.
 *
 * `user.achievements` (nullable): no REST or GraphQL field exists for GitHub
 * achievement badges. Ported from legacy
 * `connectors/github/github-playwright.js:309-316`'s DOM scrape of the public
 * profile page (`.js-achievement-card img` / `a[href*="/achievements/"]
 * img`). One bounded, unauthenticated GET of `https://github.com/{login}` per
 * run (`fetchProfileAchievements`), outside the REST governor (different host,
 * no auth). A page that cannot be read keeps the last known badges (`null`
 * when none are known yet) and is reported; `[]` means the page was read and
 * has zero badges — the two are deliberately distinguished, never conflated.
 *
 * CHANGES
 *   v0.2.1 (2026-09-22) — added `user.achievements` (see above); no other
 *     field on `user`/`repositories`/`starred` changed.
 */

import { isMainModule } from "@pdpp/connector-protocol";
import { RetryExhaustedError } from "@pdpp/connector-protocol/http-retry";
import {
	buildCollectionRateProgress,
	buildPacingStateFields,
	type ConnectorHttpGovernor,
	createConnectorHttpGovernor,
	readPersistedPacingInterval,
} from "../../packages/polyfill-connectors/src/connector-http-governor.ts";
import {
	buildDetailCoverageMessage,
	type CollectContext,
	createConnectorFailure,
	type EmittedMessage,
	nowIso,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { openFingerprintCursor } from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import { moreToCome } from "../../packages/polyfill-connectors/src/more-to-come.ts";
import { notedMissing } from "../../packages/polyfill-connectors/src/noted-missing.ts";
import {
	keepsPlaceOfStoppedRun,
	NO_RUN_LIMIT,
} from "../../packages/polyfill-connectors/src/place-of-stopped-run.ts";
import { RetryBudget } from "../../packages/polyfill-connectors/src/provider-budget.ts";
import { githubPacingProfile } from "../../packages/polyfill-connectors/src/provider-profile.ts";
import type { RunBudget } from "../../packages/polyfill-connectors/src/run-budget.ts";
import { startRunWallClockBudget } from "../../packages/polyfill-connectors/src/run-wall-clock-budget.ts";
import {
	planRead,
	type ReadPlan,
} from "../../packages/polyfill-connectors/src/start-date.ts";
import type { ConsentTimeField } from "../../packages/polyfill-connectors/src/time-range.ts";
import {
	API_BASE as BASE,
	contributionDayRecord,
	eventRecord,
	flattenContributionDays,
	flattenPinnedRepositories,
	gistRecord,
	isAtOrAfterUntil,
	isBeforeSince,
	issueRecord,
	laterIso,
	organizationRecord,
	parseAchievementsHtml,
	parseNextLink,
	pinnedRepositoryRecord,
	pullRequestRecord,
	repoFullFromUrl,
	repoRecord,
	starredRecord,
	userRecord,
	userStatsRecord,
} from "./parsers.ts";
import { validateRecord } from "./schemas.ts";
import type {
	GhFetchOptions,
	GhResult,
	GitHubAchievement,
	GitHubEvent,
	GitHubGist,
	GitHubGraphQlResponse,
	GitHubIssue,
	GitHubOrgMembership,
	GitHubPullDetail,
	GitHubRepo,
	GitHubSearchResponse,
	GitHubStarredEntry,
	GitHubUser,
} from "./types.ts";

const USER_AGENT = "pdpp-connector-github/0.1";

// Single per-run provider send governor + retry layer. The factory yields the
// shared ADAPTIVE rate controller by default: slow-start discovery → AIMD
// accelerate-under-success → ceiling-bounded back-off, all automatic (Phase A
// collection-governor generalization). A run-shared retry budget enables real
// Retry-After retries without multiplying requests across every PR detail.
//
// The run owns this governor so its pacing, retry budget, and injected test
// effects cannot leak across concurrent collections. Warm-start restoration
// still reads the prior run's learned interval from durable state and seeds the
// same single governor before collection begins. The rate is persisted back onto
// the real `user` stream cursor at run end (see `collectUser`).
// §3 ProviderProfile: github declares its own AUDITED pacing ceiling (1000ms ≈
// 60 req/min, ~72% of the 5000/hr primary limit; WI-1b). NOT a borrow of
// ChatGPT's 250ms. See src/provider-profile.ts → githubPacingProfile and
// docs/research/per-connector-rate-profiles-2026-06-13.md for the derivation.

interface GithubHttpGovernorOptions {
	now?: () => number;
	restoredIntervalMs?: number;
	retrySleep?: (ms: number) => void | Promise<void>;
	sleep?: (ms: number) => void | Promise<void>;
}

export function createGithubHttpGovernor(
	options: GithubHttpGovernorOptions = {},
): ConnectorHttpGovernor {
	return createConnectorHttpGovernor({
		baseDelayMs: 60_000,
		maxDelayMs: 15 * 60_000,
		// GitHub's Retry-After/reset values are server-directed waits. The 15-minute
		// cap applies only to our exponential fallback, not an explicit server wait.
		maxRetryAfterMs: Number.POSITIVE_INFINITY,
		name: "github",
		maxAttempts: 4,
		profile: githubPacingProfile(),
		retryBudget: new RetryBudget({
			capacity: 8,
			// Three retry tokens make the four-attempt envelope reachable on a
			// cold request while the shared budget still bounds run-wide retry volume.
			initialTokens: 3,
			refillPerSuccess: 0.25,
		}),
		...(options.now === undefined ? {} : { now: options.now }),
		...(options.retrySleep === undefined
			? {}
			: { retrySleep: options.retrySleep }),
		...(options.sleep === undefined ? {} : { sleep: options.sleep }),
		...(options.restoredIntervalMs === undefined
			? {}
			: { restoredIntervalMs: options.restoredIntervalMs }),
	});
}

const DEFAULT_GITHUB_MAX_LIST_PAGES = 200;
let maxGithubListPages = DEFAULT_GITHUB_MAX_LIST_PAGES;

/** Runtime retry classification, including the governor's exhausted 5xx form. */
export const GITHUB_RETRYABLE_PATTERN =
	/github_malformed_response|rate(?:_| )limit(?:ed)?|ECONN|fetch failed|retryable status \d+/i;

/** Test-only cap injection; production keeps the bounded default. */
export function __setMaxGithubListPages(maxPages: number): void {
	if (!Number.isInteger(maxPages) || maxPages <= 0) {
		throw new Error("github_pagination_invalid_max_pages");
	}
	maxGithubListPages = maxPages;
}

/**
 * Re-seed the run governor warm-started from the prior run's learned rate,
 * read off the `user` stream cursor where the previous run persisted it (see
 * `collectUser`). A stale or absent value cold-starts at the discovery seed.
 */
function restoreGithubPacing(
	state: Record<string, unknown>,
): ConnectorHttpGovernor {
	const userCursor = state.user as Record<string, unknown> | undefined;
	const restoredIntervalMs = readPersistedPacingInterval(userCursor);
	return createGithubHttpGovernor(
		restoredIntervalMs === null ? {} : { restoredIntervalMs },
	);
}

interface ProgressExtra {
	count?: number;
	cursor_present?: boolean;
	item_count?: number;
	page_index?: number;
	phase?: string;
	rate_limit_pressure?: number;
	stream?: string;
	total?: number;
	total_seen?: number;
}

interface GhRawResponse {
	/** The access GitHub says this request needs, when it says so. */
	acceptedAccess: string | null;
	body: string;
	link: string | null;
	rateLimited: boolean;
	retryAfter?: string;
	status: number;
}

function isGithubBadCredentials(
	response: Pick<GhRawResponse, "body" | "status">,
): boolean {
	return (
		response.status === 401 ||
		(response.status === 403 && /\bbad credentials\b/i.test(response.body))
	);
}

function isGithubRateLimited(
	response: Pick<GhRawResponse, "body" | "status">,
	remaining: string | null,
	retryAfter: string | null,
): boolean {
	return (
		response.status === 429 ||
		(response.status === 403 &&
			!isGithubBadCredentials(response) &&
			(remaining === "0" ||
				retryAfter !== null ||
				/\bsecondary rate limit\b/i.test(response.body)))
	);
}

function githubRetryAfter(
	status: number,
	remaining: string | null,
	retryAfter: string | null,
	reset: string | null,
): string | undefined {
	if (retryAfter !== null) {
		return retryAfter;
	}
	// x-ratelimit-reset is authoritative only when the quota signal says the
	// primary bucket is empty. A secondary 403 with no Retry-After must use the
	// exponential fallback instead of waiting for an unrelated reset timestamp.
	if (status !== 429 && remaining !== "0") {
		return undefined;
	}
	if (reset === null || reset.trim() === "") {
		return undefined;
	}
	const resetSeconds = Number(reset);
	if (!Number.isFinite(resetSeconds)) {
		return undefined;
	}
	return String(Math.max(0, Math.ceil(resetSeconds - Date.now() / 1000)));
}

// Mark failures at the provider boundary. A collector's writer or progress error
// must not be mistaken for an unread provider response.
const unreadGithubResponses = new WeakSet<Error>();

function unreadGithubResponse(error: Error): Error {
	unreadGithubResponses.add(error);
	return error;
}

// One kind of data this token may not read, as opposed to a token GitHub
// rejects altogether.
const refusedGithubReads = new WeakMap<Error, GhRawResponse>();

function acceptedAccess(headers: Headers): string | null {
	return (
		headers.get("x-accepted-github-permissions") ||
		headers.get("x-accepted-oauth-scopes") ||
		null
	);
}

/**
 * A list also answers 200 when this token is not approved for a company that
 * uses its own sign-in. That company's items are then missing, and only this
 * header says so: `partial-results; organizations=21955855,20582480`.
 */
function noteCompaniesLeftOut(ctx: StreamCtx, headers: Headers): void {
	const ids = /^partial-results; *organizations=(.+)$/i.exec(
		headers.get("x-github-sso") ?? "",
	)?.[1];
	if (!ids) return;
	ctx.companiesLeftOut = Math.max(
		ctx.companiesLeftOut ?? 0,
		ids.split(",").length,
	);
}

function githubHttpError(raw: GhRawResponse): Error {
	const error = new Error(`github_http_${String(raw.status)}`);
	if (raw.status >= 500 && raw.status < 600) unreadGithubResponse(error);
	if (raw.status === 403 || raw.status === 404)
		refusedGithubReads.set(error, raw);
	return error;
}

// GraphQL refuses a read inside an HTTP 200 answer.
const GRAPHQL_REFUSALS = new Set(["FORBIDDEN", "INSUFFICIENT_SCOPES"]);

function parseGithubJson<T>(body: string): T {
	try {
		return JSON.parse(body) as T;
	} catch (error) {
		if (error instanceof SyntaxError) unreadGithubResponse(error);
		throw error;
	}
}

function malformedGithubResponse(message: string): Error {
	return unreadGithubResponse(
		createConnectorFailure("github_malformed_response", message, {
			retryable: true,
		}),
	);
}

async function gh<T>(
	ctx: StreamCtx,
	path: string,
	{ accept = "application/vnd.github+json" }: GhFetchOptions = {},
	extra?: ProgressExtra,
): Promise<GhResult<T>> {
	let raw: GhRawResponse;
	let lastResponse: GhRawResponse | undefined;
	try {
		const r = await ctx.httpGovernor.request<GhRawResponse, GhRawResponse>(
			async (): Promise<GhRawResponse> => {
				const res = await fetch(`${BASE}${path}`, {
					headers: {
						Authorization: `Bearer ${ctx.token}`,
						Accept: accept,
						"X-GitHub-Api-Version": "2022-11-28",
						"User-Agent": USER_AGENT,
					},
				});
				noteCompaniesLeftOut(ctx, res.headers);
				const response = {
					acceptedAccess: acceptedAccess(res.headers),
					body: await res.text().catch((): string => ""),
					link: res.headers.get("link"),
					status: res.status,
				};
				const rateLimited = isGithubRateLimited(
					response,
					res.headers.get("x-ratelimit-remaining"),
					res.headers.get("retry-after"),
				);
				const retryAfter = rateLimited
					? githubRetryAfter(
							response.status,
							res.headers.get("x-ratelimit-remaining"),
							res.headers.get("retry-after"),
							res.headers.get("x-ratelimit-reset"),
						)
					: undefined;
				lastResponse = {
					...response,
					rateLimited,
					...(retryAfter === undefined ? {} : { retryAfter }),
				};
				return lastResponse;
			},
			(resp) => ({
				// Map GitHub's 403-quota-exhausted onto 429 so the governor's
				// Retry-After honor and `github_rate_limited` terminal apply uniformly.
				status: resp.rateLimited ? 429 : resp.status,
				...(resp.retryAfter === undefined
					? {}
					: { headers: { "retry-after": resp.retryAfter } }),
				value: resp,
			}),
			{
				onRetry: async ({ delayMs, status }) => {
					if (status === 429) {
						await ctx.progress(
							`Rate limited by GitHub, retrying in ${String(Math.ceil(delayMs / 1000))}s`,
							{
								...extra,
								phase: "rate_limit",
								rate_limit_pressure: 1,
							},
						);
					}
				},
			},
		);
		raw = r.value;
	} catch (error) {
		if (error instanceof Error && error.message === "github_rate_limited") {
			throw new Error(
				`github_http_${String(lastResponse?.status ?? 429)}: GitHub rate limit exhausted after bounded retries`,
				{ cause: error },
			);
		}
		// Only a verified 5xx retry exhaustion is stream-local. Account-wide
		// rate limits above, auth, and other governor or writer errors still throw.
		if (error instanceof RetryExhaustedError) {
			const cause = error.originalCause;
			if (
				cause &&
				typeof cause === "object" &&
				"status" in cause &&
				typeof cause.status === "number" &&
				cause.status >= 500 &&
				cause.status < 600
			) {
				unreadGithubResponse(error);
			}
		}
		throw error;
	}
	if (isGithubBadCredentials(raw)) {
		throw new Error("github_auth_failed");
	}
	if (raw.status < 200 || raw.status >= 300) {
		throw githubHttpError(raw);
	}
	const data = parseGithubJson<T>(raw.body);
	const nextUrl = parseNextLink(raw.link);
	return { data, nextUrl };
}

const GITHUB_WEB_ORIGIN = "https://github.com";

/**
 * Achievement badges have no REST or GraphQL field (confirmed: GitHub's API
 * surfaces nothing under this name). Legacy
 * `connectors/github/github-playwright.js:309-316` scraped them from the
 * public profile page DOM instead. This is one bounded, unauthenticated GET
 * of `https://github.com/{login}` per run (the public profile page needs no
 * token) followed by the pure `parseAchievementsHtml`. "no page" is GitHub's
 * 404 for an account without a public profile: an answer, not a failed read.
 * "unread" is any other non-2xx response or a request failure.
 */
async function fetchProfileAchievements(
	login: string,
): Promise<GitHubAchievement[] | "no page" | "unread"> {
	try {
		const res = await fetch(
			`${GITHUB_WEB_ORIGIN}/${encodeURIComponent(login)}`,
			{ headers: { "User-Agent": USER_AGENT } },
		);
		if (res.status === 404) return "no page";
		return res.ok ? parseAchievementsHtml(await res.text()) : "unread";
	} catch {
		return "unread";
	}
}

const GRAPHQL_BASE = "https://api.github.com/graphql";

/**
 * GitHub GraphQL v4 request. Shares the same governor (pacing, retry budget,
 * rate-limit classification) as the REST `gh()` helper — GraphQL requests
 * count against the same primary rate limit bucket, so they must not bypass
 * the governor that paces REST calls. `errors` in a 200 response is a
 * GraphQL-level failure (e.g. a bad query) and is surfaced distinctly from a
 * transport-level HTTP failure.
 */
async function ghGraphQl<T>(
	ctx: StreamCtx,
	query: string,
	variables: Record<string, unknown>,
	extra?: ProgressExtra,
): Promise<T> {
	let raw: GhRawResponse;
	let lastResponse: GhRawResponse | undefined;
	try {
		const r = await ctx.httpGovernor.request<GhRawResponse, GhRawResponse>(
			async (): Promise<GhRawResponse> => {
				const res = await fetch(GRAPHQL_BASE, {
					method: "POST",
					headers: {
						Authorization: `Bearer ${ctx.token}`,
						Accept: "application/vnd.github+json",
						"Content-Type": "application/json",
						"X-GitHub-Api-Version": "2022-11-28",
						"User-Agent": USER_AGENT,
					},
					body: JSON.stringify({ query, variables }),
				});
				noteCompaniesLeftOut(ctx, res.headers);
				const response = {
					acceptedAccess: acceptedAccess(res.headers),
					body: await res.text().catch((): string => ""),
					link: null,
					status: res.status,
				};
				const rateLimited = isGithubRateLimited(
					response,
					res.headers.get("x-ratelimit-remaining"),
					res.headers.get("retry-after"),
				);
				const retryAfter = rateLimited
					? githubRetryAfter(
							response.status,
							res.headers.get("x-ratelimit-remaining"),
							res.headers.get("retry-after"),
							res.headers.get("x-ratelimit-reset"),
						)
					: undefined;
				lastResponse = {
					...response,
					rateLimited,
					...(retryAfter === undefined ? {} : { retryAfter }),
				};
				return lastResponse;
			},
			(resp) => ({
				status: resp.rateLimited ? 429 : resp.status,
				...(resp.retryAfter === undefined
					? {}
					: { headers: { "retry-after": resp.retryAfter } }),
				value: resp,
			}),
			{
				onRetry: async ({ delayMs, status }) => {
					if (status === 429) {
						await ctx.progress(
							`Rate limited by GitHub, retrying in ${String(Math.ceil(delayMs / 1000))}s`,
							{ ...extra, phase: "rate_limit", rate_limit_pressure: 1 },
						);
					}
				},
			},
		);
		raw = r.value;
	} catch (error) {
		if (error instanceof Error && error.message === "github_rate_limited") {
			throw new Error(
				`github_http_${String(lastResponse?.status ?? 429)}: GitHub rate limit exhausted after bounded retries`,
				{ cause: error },
			);
		}
		// Only a verified 5xx retry exhaustion is stream-local. Account-wide
		// rate limits above, auth, and other governor or writer errors still throw.
		if (error instanceof RetryExhaustedError) {
			const cause = error.originalCause;
			if (
				cause &&
				typeof cause === "object" &&
				"status" in cause &&
				typeof cause.status === "number" &&
				cause.status >= 500 &&
				cause.status < 600
			) {
				unreadGithubResponse(error);
			}
		}
		throw error;
	}
	if (isGithubBadCredentials(raw)) {
		throw new Error("github_auth_failed");
	}
	if (raw.status < 200 || raw.status >= 300) {
		throw githubHttpError(raw);
	}
	const parsed = parseGithubJson<GitHubGraphQlResponse>(raw.body);
	if (parsed.errors?.some(({ type }) => GRAPHQL_REFUSALS.has(type ?? ""))) {
		const error = new Error("github_graphql_refused");
		refusedGithubReads.set(error, raw);
		throw error;
	}
	if (parsed.errors && parsed.errors.length > 0) {
		throw malformedGithubResponse(
			`GitHub GraphQL request failed: ${parsed.errors.map((e) => e.message ?? e.type ?? "unknown error").join("; ")}`,
		);
	}
	return parsed as T;
}

function parseGithubListResponse<T>(data: unknown, stream: string): T[] {
	if (!Array.isArray(data)) {
		throw malformedGithubResponse(
			`GitHub ${stream} list returned a malformed 200 response; collection is incomplete`,
		);
	}
	return data as T[];
}

// ─── Stream collectors ──────────────────────────────────────────────────

export interface StreamCtx {
	/** Companies whose data GitHub left out of the stream that is being read. */
	companiesLeftOut?: number;
	/** The time of this sync. Used up, a long list ends at a place to go on from. */
	budget?: Pick<RunBudget, "shouldStop">;
	/** A list was left with a saved place, so a later sync goes on from there. */
	pausedAtPlace?: boolean;
	emit: (
		msg:
			| { type: "STATE"; stream: string; cursor: unknown }
			| Extract<EmittedMessage, { type: "PROGRESS" }>
			| Extract<EmittedMessage, { type: "SKIP_RESULT" }>
			| Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }>,
	) => Promise<void>;
	/** The app's own rules: see `notedMissing`. */
	collectionMode?: CollectContext["collectionMode"];
	replacesLists?: boolean;
	emitRecord: (stream: string, data: Record<string, unknown>) => Promise<void>;
	httpGovernor: ConnectorHttpGovernor;
	isRecordSelected?: CollectContext["isRecordSelected"];
	progress: (message: string, extra?: ProgressExtra) => Promise<void>;
	/** What was saved before a full refresh, which does not start from it. */
	savedBefore?: Record<string, unknown>;
	/** Pull requests whose details are still to be read. */
	unreadPulls?: Map<string, UnreadPull>;
	requested: Map<
		string,
		{ name?: string; time_range?: { since?: string; until?: string } }
	>;
	state: Record<string, unknown>;
	token: string;
	/**
	 * Warm-start carrier: when `collectUser` writes the `user` STATE cursor it
	 * records the cursor object here so `collect` can re-emit it at run end merged
	 * with the FINAL learned pacing interval — persisting the rate the controller
	 * settled on after the whole run, not the early-run rate. Undefined when `user`
	 * was not collected (warm-start simply does not persist this run).
	 */
	userCursor?: Record<string, unknown>;
}

type SavedPosition = Record<string, string | null | undefined>;

/** A pull request that GitHub listed while its details could not be read. */
interface UnreadPull {
	/** Its details failed in this sync too. */
	failedNow?: boolean;
	number: number;
	repo: string;
	/** An earlier sync sent it, so its title alone must not replace that. */
	sent: boolean;
}

/** Above this many, GitHub has a fault of its own, and the position waits. */
const UNREAD_PULLS_MAX = 100;

const pullKey = (repo: string, number: number): string =>
	`${repo}#${String(number)}`;

/** The pull requests that earlier syncs of the same account left to be read. */
function savedUnreadPulls(
	position: unknown,
	account: string,
): Map<string, UnreadPull> {
	const saved = (
		position as
			| { unread?: { account?: unknown; pulls?: unknown } }
			| null
			| undefined
	)?.unread;
	const pulls: unknown[] =
		saved?.account === account && Array.isArray(saved.pulls) ? saved.pulls : [];
	return new Map(
		pulls.flatMap((pull) => {
			const [repo, number, sent] = Array.isArray(pull) ? pull : [];
			return typeof repo === "string" && Number.isSafeInteger(number)
				? [[pullKey(repo, number), { repo, number, sent: sent !== false }]]
				: [];
		}),
	);
}

/** What goes beside the position, so that a later sync reads them. */
const unreadPullsNote = (
	account: string,
	unread: ReadonlyMap<string, UnreadPull>,
): object =>
	unread.size === 0
		? {}
		: {
				unread: {
					account,
					pulls: [...unread.values()].map(({ repo, number, sent }) => [
						repo,
						number,
						sent,
					]),
				},
			};

/** The stream's `planRead`, which also tells the person when it reads again. */
async function planStream(
	ctx: StreamCtx,
	stream: string,
	format?: ConsentTimeField["format"],
): Promise<ReadPlan<SavedPosition>> {
	const plan = planRead(
		ctx.state[stream] as SavedPosition | undefined,
		ctx.requested.get(stream)?.time_range?.since,
		format,
	);
	if (plan.readAgain) await ctx.progress(plan.readAgain, { stream });
	return plan;
}

async function failGithubPagination(
	ctx: StreamCtx,
	stream: string,
	kind: "page_cap" | "repeated_next",
	pageIndex: number,
): Promise<never> {
	const repeated = kind === "repeated_next";
	const reason = repeated
		? "github_pagination_repeated_next"
		: "github_pagination_cap_exceeded";
	const message = repeated
		? `GitHub ${stream} pagination returned a repeated next link after ${String(pageIndex)} page(s)`
		: `GitHub ${stream} pagination reached its ${String(maxGithubListPages)}-page safety cap with more pages remaining`;
	await ctx.emit({
		type: "SKIP_RESULT",
		stream,
		reason,
		message,
		diagnostics: repeated
			? { page_count: pageIndex }
			: { page_cap: maxGithubListPages, page_count: pageIndex },
		recovery_hint: { action: "retry_by_runtime", retryable: true },
	});
	throw createConnectorFailure("github_pagination_gap", message, {
		retryable: true,
	});
}

// The connector's own page limit, reached in a pull-request search. Unlike
// a repeated link this is not a fault: the read can go on from its place on
// a later sync, so no plain skip is sent for it. A plain skip would make
// the server keep the older position and lose the saved place.
class GithubPageCapError extends Error {
	readonly pageIndex: number;
	constructor(pageIndex: number) {
		super("github_pagination_cap_exceeded");
		this.pageIndex = pageIndex;
	}
}

// The time of this sync is used up. As with the page limit, a later sync goes
// on from the saved place.
class GithubTimeUpError extends Error {}

async function guardGithubPagination(
	ctx: StreamCtx,
	stream: string,
	path: string,
	pageIndex: number,
	visitedPaths: Set<string>,
	deferredCap = false,
): Promise<void> {
	if (visitedPaths.has(path)) {
		await failGithubPagination(ctx, stream, "repeated_next", pageIndex);
	}
	if (pageIndex >= maxGithubListPages) {
		if (deferredCap) throw new GithubPageCapError(pageIndex);
		await failGithubPagination(ctx, stream, "page_cap", pageIndex);
	}
	visitedPaths.add(path);
}

type ListResumeState = {
	head: string;
	scope: string;
	page: string;
	next: string;
	last: string;
	// The newest time in the list when the sweep began (see `finishedAt`).
	newest: string | null;
	// Reconciled streams only: distinct ids collected by the sweep so far,
	// and the full-page size, so the terminal page can verify the count
	// against the provider's own page geometry.
	seenIds?: string[];
	pageSize?: number;
};

function listItemId(id: unknown): string {
	return typeof id === "string" && id.length > 0
		? id
		: typeof id === "number" && Number.isSafeInteger(id)
			? String(id)
			: "";
}

function sameListEndpoint(
	head: string,
	candidate: unknown,
): candidate is string {
	if (
		typeof candidate !== "string" ||
		!candidate.startsWith("/") ||
		candidate.startsWith("//") ||
		candidate.includes("\\") ||
		candidate.includes("#")
	)
		return false;
	const a = new URL(head, BASE),
		b = new URL(candidate, BASE);
	// Repo, sort, direction, filters, date and per-page arguments are bound
	// to the same request; only GitHub's page coordinate can change.
	if (a.origin !== b.origin || a.pathname !== b.pathname) return false;
	const n = b.searchParams.get("page");
	if (n !== null && !/^[1-9]\d*$/.test(n)) return false;
	a.searchParams.delete("page");
	b.searchParams.delete("page");
	a.searchParams.sort();
	b.searchParams.sort();
	return a.search === b.search;
}

class ResumedGithubList {
	private phase: "scan" | "window";
	private seen = new Set<string>();
	private scanPages = 0;
	private lastPage: ListResumeState | null = null;
	private readonly prior: ListResumeState | null;
	private newest: string | null = null;
	private readonly reconcile: boolean;
	private allIds = new Set<string>();
	private pageSize = 0;
	private windowLookahead = false;
	readonly startPath: string;
	incomplete = false;

	private readonly ctx: StreamCtx;
	private readonly stream: string;
	private readonly head: string;

	constructor(
		ctx: StreamCtx,
		stream: string,
		head: string,
		reconcilePrefix = false,
	) {
		this.ctx = ctx;
		this.stream = stream;
		this.head = head;
		const g = ctx.requested.get(stream)?.time_range;
		this.scope = JSON.stringify([g?.since ?? null, g?.until ?? null]);
		const state = ctx.state[stream] as
			| { list_resume?: ListResumeState }
			| undefined;
		const candidate = state?.list_resume;
		this.reconcile = reconcilePrefix;
		const candidateUsable =
			candidate?.head === head &&
			candidate.scope === this.scope &&
			sameListEndpoint(head, candidate.page) &&
			sameListEndpoint(head, candidate.next) &&
			typeof candidate.last === "string" &&
			candidate.last.length > 0 &&
			candidate.newest !== undefined &&
			// A reconciled sweep can only carry forward a position whose
			// collected ids are recorded; older saved positions restart.
			(!reconcilePrefix ||
				(Array.isArray(candidate.seenIds) &&
					candidate.seenIds.length > 0 &&
					candidate.seenIds.every(
						(id) => typeof id === "string" && id.length > 0,
					) &&
					typeof candidate.pageSize === "number" &&
					candidate.pageSize > 0));
		this.prior = candidateUsable && candidate ? candidate : null;
		// Each bounded run re-reads the saved page, verifies its anchor, and
		// advances the window by up to the page cap. What changed in the pages
		// before it is read after the sweep, from `finishedAt`. A repository
		// has no such time: it can become visible anywhere in pushed-at order,
		// so a reconciled sweep only completes when the distinct ids collected
		// across every run match the total implied by the terminal page. A row that became visible
		// in the already-read prefix shifts the window and breaks that
		// count, which restarts the sweep from the head instead of
		// completing over it.
		this.phase = this.prior ? "window" : "scan";
		this.startPath = this.prior?.page ?? head;
		if (this.prior) {
			this.newest = this.prior.newest;
			this.allIds = new Set(this.prior.seenIds ?? []);
			this.pageSize = this.prior.pageSize ?? 0;
		}
	}
	private readonly scope: string;
	private read = 0;

	get resuming(): boolean {
		return this.prior !== null;
	}

	async canRead(path: string, pageIndex: number): Promise<boolean> {
		// The page walk follows whatever next link GitHub returns, as before.
		// A saved resume position is validated against the head endpoint
		// when it is loaded and when it is stored, so a link that does not
		// match is never saved as a resume point (the next run restarts at
		// the head instead).
		// Out of time, it still reads one page past its place, so that every sync
		// gets further.
		const timeIsUp =
			this.scanPages > 0 && this.ctx.budget?.shouldStop() === true;
		if (
			this.phase === "scan" &&
			(timeIsUp || this.scanPages >= maxGithubListPages)
		) {
			this.incomplete = true;
			return false;
		}
		if (this.seen.has(path)) {
			await failGithubPagination(
				this.ctx,
				this.stream,
				"repeated_next",
				pageIndex,
			);
		}
		this.seen.add(path);
		return true;
	}

	/**
	 * The time to save when the list was read to its end. A sweep over several
	 * runs saves the newest time from when it began: whatever changed after
	 * that may be in a page read before the change, so the next run reads it.
	 */
	finishedAt(latest: string | null | undefined): string | null | undefined {
		return this.prior ? this.newest : latest;
	}

	advance(
		page: string,
		next: string | null,
		ids: string[],
		newest: string | null = null,
	): string | null {
		const keys = ids.filter(Boolean);
		this.read += ids.length;
		if (page === this.head) this.newest = newest;
		if (this.reconcile) {
			if (next && this.pageSize === 0) this.pageSize = ids.length;
			for (const key of keys) this.allIds.add(key);
		}
		if (this.phase === "window" && this.prior) {
			if (!keys.includes(this.prior.last)) {
				// A shift can push the saved anchor across one page boundary.
				if (!this.windowLookahead && next) {
					this.windowLookahead = true;
					this.lastPage = this.prior;
					return next;
				}
				this.incomplete = true;
				this.lastPage = null;
				return null;
			}
			this.phase = "scan";
		} else {
			this.scanPages += 1;
		}
		if (this.reconcile && this.prior && !next) {
			const pageNumber = Number(
				new URL(page, BASE).searchParams.get("page") ?? 1,
			);
			const total =
				(pageNumber - 1) * (this.pageSize || ids.length) + ids.length;
			if (this.allIds.size !== total) {
				// The prefix changed under the sweep; restart from the head
				// on a later run rather than completing over the change.
				this.incomplete = true;
				this.lastPage = null;
				return null;
			}
		}
		const last = keys.at(-1);
		this.lastPage =
			next && last && sameListEndpoint(this.head, next)
				? {
						head: this.head,
						scope: this.scope,
						page,
						next,
						last,
						newest: this.newest,
						...(this.reconcile
							? {
									seenIds: [...this.allIds],
									pageSize: this.pageSize || ids.length,
								}
							: {}),
					}
				: null;
		return next;
	}

	async checkpoint(saved: object): Promise<boolean> {
		if (!this.incomplete) return false;
		const { list_resume: _previous, ...state } = saved as Record<
			string,
			unknown
		>;
		// Keep the completed watermark frozen until the last page is proved.
		// If the boundary vanished, omit it so the next run restarts safely.
		await this.ctx.emit({
			type: "STATE",
			stream: this.stream,
			cursor: {
				...state,
				...(this.lastPage ? { list_resume: this.lastPage } : {}),
			},
		});
		// A plain SKIP_RESULT would stop the server from saving this position,
		// and every sync would start from the older one again.
		if (this.lastPage) {
			this.ctx.pausedAtPlace = true;
			await this.ctx.emit(
				moreToCome({
					stream: this.stream,
					reason: "github_history_deferred",
					message: "Some GitHub history remains to be read on a later sync.",
					boundary: this.stream,
					positionSaved: true,
					read: this.read,
				}),
			);
		} else {
			await this.ctx.progress(
				"This GitHub list changed while it was being read; the next sync reads it from the start",
				{ stream: this.stream },
			);
		}
		return true;
	}
}

/**
 * Declare a list-stream coverage denominator for the Collection Report
 * (OpenSpec task 4.1). GitHub's list streams have no detail-hydration phase, so
 * this emits a DETAIL_COVERAGE whose `state_stream`/`stream` are the list stream
 * itself with EMPTY `required_keys`/`hydrated_keys` and an explicit `considered`
 * (and, when supplied, `covered`) count. Empty key sets mean the runtime's
 * pre-commit coverage gate has nothing to mark missing (it never blocks the
 * commit), and the only signal carried is the denominator(s) the terminal
 * collection-fact block reads.
 *
 * Honesty contract: `considered` is the number of items the run actually
 * EVALUATED against its boundary from the source (never the raw page size when
 * a page can contain unvisited items past an early stop) — NEVER the count it
 * chose to emit. `covered`, when supplied, is the number of those evaluated
 * items the run accounted for — emitted, or confirmed unchanged/out-of-window by
 * the same per-item comparison that decided not to emit it. It must be measured
 * at the same enumeration site, never aliased to `considered` or `collected`
 * blindly. When every evaluated item was accounted for, the stream reads
 * `complete` for that boundary on a steady-state run too (the honest verdict:
 * nothing evaluated was left unaccounted for); when the run evaluated an item
 * and could not account for it (e.g. a dropped malformed entry), omit it from
 * `covered` so `covered < considered` reads a real `partial`. A stream that
 * cannot know its full inventory for the run (e.g. a search-API cap truncation)
 * MUST NOT call this — it leaves `considered` unknown and relies on its
 * terminal-gap evidence instead.
 *
 * ── Why no provider-reported total is bound here ──────────────────────────
 *
 * GitHub exposes several tempting scalars. Each was measured against this
 * instance's live holdings and REJECTED. Do not bind them:
 *
 *   `public_repos` / `public_gists` (from `/user`, already stored on the
 *   `user_stats` record) measure a strict SUBSET, not this stream's boundary.
 *   Live: `public_repos: 94` against 575 held repositories — of which 355 are
 *   private and 465 belong to orgs, neither of which `public_repos` counts.
 *   `public_gists: 8` matched the 8 public gists exactly while 43 secret gists
 *   sat outside it. Binding either would assert a permanent ~6x false gap.
 *
 *   `Link: rel="last"` yields a PAGE count, so an item total only under the
 *   assumption that every page is full — which the last page never is. It also
 *   cannot survive the deletion semantics below.
 *
 *   `total_count` on `/search/issues` IS authoritative for its query, and is
 *   already consumed for cap-detection (see `PR_SEARCH_RESULT_CAP`). It is not
 *   promoted to the denominator because a search index is eventually
 *   consistent with the REST list this stream walks, so a benign index lag
 *   would read as coverage loss.
 *
 * The deeper constraint applies to ALL of them: PDPP deliberately RETAINS
 * records after the provider deletes them, and GitHub genuinely deletes repos,
 * issues and gists. A provider total therefore describes the surviving account
 * and is legitimately SMALLER than what we hold. Any two-way
 * `provider_total === held_count` check flags successful preservation as a
 * defect. A sound anchor here would have to be the three-way relation
 * `provider_total === live_holdings - known_tombstoned`, and this connector
 * declares no tombstones at all (no `isTombstone`), so the third term is
 * unavailable and the relation cannot be closed.
 *
 * A scalar also cannot distinguish missing from surplus from duplicated. If a
 * real anchor is wanted later, compare the provider's ID SET against the held
 * ID set — GitHub returns stable numeric ids on every one of these streams —
 * and tombstone the upstream-absent ids rather than counting them as loss.
 */
async function declareListConsidered(
	ctx: StreamCtx,
	stream: string,
	considered: number,
	covered?: number,
): Promise<void> {
	if (!Number.isInteger(considered) || considered < 0) {
		return;
	}
	if (ctx.companiesLeftOut) {
		// Without a coverage count the stream is not shown as complete. Not a
		// SKIP_RESULT: this lasts until the person acts, and a skip would stop
		// the server from saving the position, so all would be read every time.
		const one = ctx.companiesLeftOut === 1;
		await ctx.progress(
			`GitHub left out the data of ${one ? "a company" : `${String(ctx.companiesLeftOut)} companies`} that ${one ? "uses its" : "use their"} own sign-in. To include it, open your token on GitHub, choose "Configure SSO" and approve the token there`,
			{ stream },
		);
		return;
	}
	await ctx.emit(
		buildDetailCoverageMessage({
			stream,
			stateStream: stream,
			requiredKeys: [],
			hydratedKeys: [],
			considered,
			...(covered === undefined ? {} : { covered }),
		}),
	);
}

export async function collectUser(ctx: StreamCtx): Promise<void> {
	await ctx.progress("Fetching user profile", { stream: "user" });
	const { data: u } = await gh<GitHubUser>(ctx, "/user");

	if (ctx.requested.has("user")) {
		// Entity record: stable identity fields only. Gate on fingerprint so
		// re-fetches that find no profile changes do not create new entity versions.
		// `achievements` is a bounded, best-effort enrichment fetched separately
		// from `/user` (see fetchProfileAchievements) — merged onto the record
		// without touching userRecord()'s existing fields.
		const userState = ctx.state.user as
			| { achievements?: GitHubAchievement[] | null }
			| undefined;
		const page = await fetchProfileAchievements(u.login);
		const lastKnown = userState?.achievements;
		const achievements =
			page === "unread"
				? lastKnown
				: page === "no page"
					? (lastKnown ?? [])
					: page;
		if (page === "unread") {
			await ctx.emit({
				type: "SKIP_RESULT",
				stream: "user",
				reason: "github_achievements_not_read",
				message:
					"GitHub's profile page could not be read, so the achievement badges are the last known ones.",
				recovery_hint: { action: "retry_by_runtime", retryable: true },
			});
		}
		const entityRec = {
			...userRecord(u),
			achievements: achievements ?? null,
		};
		const userFpCursor = openFingerprintCursor(ctx.state.user, {
			excludeFromFingerprint: [],
			isRecordSelected: (record) =>
				ctx.isRecordSelected?.("user", record) ?? true,
		});
		// An older version sent the badges without saving them here. Until they
		// are read again, a profile without them must not replace that one.
		const badgesUnknown = userState !== undefined && achievements === undefined;
		if (!badgesUnknown && userFpCursor.shouldEmit(entityRec)) {
			await ctx.emitRecord("user", entityRec);
		}
		const userCursor: Record<string, unknown> = {
			fetched_at: nowIso(),
			fingerprints: userFpCursor.toState(),
			...(badgesUnknown ? {} : { achievements: entityRec.achievements }),
		};
		// Record the cursor so `collect` can re-emit it at run end with the final
		// learned pacing interval merged in (warm-start carrier).
		ctx.userCursor = userCursor;
		await ctx.emit({
			type: "STATE",
			stream: "user",
			cursor: userCursor,
		});
		// `user` is a `singleton_presence` stream (manifest: required): a committed
		// checkpoint with no coverage measurement reads `checkpoint_only`, never
		// `complete` (the contract explicitly rejects laundering a bare checkpoint
		// into proof — see coherence.ts). The `/user` fetch above already proved the
		// one entity this stream owns was reached; declare that boundary explicitly
		// so a steady-state run (fingerprint unchanged, nothing emitted) still reads
		// `complete` rather than `unknown`. Only reached after the fetch above
		// succeeded — never claim presence on a failed fetch.
		await declareListConsidered(ctx, "user", 1, 1);
	}

	// Stats record: sampled metrics keyed by {user_id}:{YYYY-MM-DD}.
	// The append key ensures idempotency within a calendar day.
	if (ctx.requested.has("user_stats")) {
		const observedOn = nowIso().slice(0, 10);
		await ctx.emitRecord("user_stats", userStatsRecord(u, observedOn));
		await ctx.emit({
			type: "STATE",
			stream: "user_stats",
			cursor: { observed_on: observedOn, fetched_at: nowIso() },
		});
		// Same `singleton_presence` honesty requirement as `user` above: the daily
		// sample was successfully derived from the same proven `/user` fetch.
		await declareListConsidered(ctx, "user_stats", 1, 1);
	}
}

export async function collectRepositories(ctx: StreamCtx): Promise<void> {
	await ctx.progress("Fetching repositories", {
		stream: "repositories",
		phase: "start",
	});
	const headPath = "/user/repos?per_page=100&sort=pushed&direction=desc";
	const changes = openFingerprintCursor(ctx.state.repositories);
	const walk = new ResumedGithubList(ctx, "repositories", headPath, true);
	let path: string | null = walk.startPath;
	let pageIndex = 0;
	let totalSeen = 0;
	while (path) {
		if (!(await walk.canRead(path, pageIndex))) break;
		const pageExtra = {
			stream: "repositories",
			phase: "fetch",
			page_index: pageIndex,
			total_seen: totalSeen,
			cursor_present: pageIndex > 0,
		};
		await ctx.progress("Fetching GitHub repositories page", pageExtra);
		const page: GhResult<unknown> = await gh<unknown>(ctx, path, {}, pageExtra);
		const items = parseGithubListResponse<GitHubRepo>(
			page.data,
			"repositories",
		);
		totalSeen += items.length;
		await ctx.progress("Fetched GitHub repositories page", {
			stream: "repositories",
			phase: "page",
			page_index: pageIndex,
			item_count: items.length,
			total_seen: totalSeen,
			cursor_present: Boolean(page.nextUrl),
		});
		for (const item of items) {
			const rec = repoRecord(item);
			// One this run may not send is not noted as sent, so it still arrives
			// when a later run's dates let it in.
			if (ctx.isRecordSelected?.("repositories", rec) === false) continue;
			if (changes.shouldEmit(rec)) await ctx.emitRecord("repositories", rec);
		}
		path = walk.advance(
			path,
			page.nextUrl,
			items.map((item) => listItemId(item.id)),
		);
		pageIndex += 1;
	}
	if (await walk.checkpoint({ fingerprints: changes.toState() })) return;
	// Every repository in the list was read and compared: emitted when it
	// changed, otherwise known to be the same as the one sent before.
	await declareListConsidered(ctx, "repositories", totalSeen, totalSeen);
	await ctx.emit({
		type: "STATE",
		stream: "repositories",
		cursor: { fingerprints: changes.toState() },
	});
}

interface StarredPageResult {
	/** Entries whose `repo` was missing, so starredRecord() returned null. */
	dropped: number;
	/** Entries this page the loop actually inspected (walked up to and including
	 *  a stop match). Entries after a stop match within the same page are never
	 *  visited, so they must not count toward `considered`. */
	evaluated: number;
	latest: string | null | undefined;
	stop: boolean;
}

async function emitStarredPage(
	ctx: StreamCtx,
	entries: GitHubStarredEntry[],
	priorStarred: string | null | undefined,
	latestIn: string | null | undefined,
): Promise<StarredPageResult> {
	let latest = latestIn;
	let dropped = 0;
	let evaluated = 0;
	for (const entry of entries) {
		evaluated += 1;
		const starredAt = entry.starred_at || null;
		if (priorStarred && starredAt && starredAt <= priorStarred) {
			return { dropped, evaluated, latest, stop: true };
		}
		const rec = starredRecord(entry);
		if (!rec) {
			// Entry has no `repo` object (e.g. repo deleted/made private since the
			// star). starredRecord() returns null; we cannot build a record. Count
			// it so a run that silently drops such entries does not look complete.
			dropped += 1;
			continue;
		}
		await ctx.emitRecord("starred", rec);
		latest = cursorBeforeUntil(
			laterIso(latest, starredAt),
			streamUntil(ctx, "starred"),
			latest,
		);
	}
	return { dropped, evaluated, latest, stop: false };
}

export async function collectStarred(ctx: StreamCtx): Promise<void> {
	await ctx.progress("Fetching starred repositories", {
		stream: "starred",
		phase: "start",
	});
	const plan = await planStream(ctx, "starred");
	const priorStarred = plan.prior?.last_starred_at;
	let latestStarred: string | null | undefined = priorStarred;
	const walk = new ResumedGithubList(
		ctx,
		"starred",
		"/user/starred?per_page=100&sort=created&direction=desc",
	);
	let path: string | null = walk.startPath;
	let stop = false;
	let pageIndex = 0;
	let totalSeen = 0;
	let droppedTotal = 0;
	// Entries the loop actually evaluated against the incremental cursor, summed
	// across pages — excludes any page tail past an early stop match (see
	// `emitStarredPage`). The honest `considered` denominator.
	let totalEvaluated = 0;
	while (path && !stop) {
		if (!(await walk.canRead(path, pageIndex))) break;
		// Use star:timestamp media type to get starred_at
		const pageExtra = {
			stream: "starred",
			phase: "fetch",
			page_index: pageIndex,
			total_seen: totalSeen,
			cursor_present: pageIndex > 0,
		};
		await ctx.progress("Fetching GitHub starred page", pageExtra);
		const page: GhResult<unknown> = await gh<unknown>(
			ctx,
			path,
			{
				accept: "application/vnd.github.star+json",
			},
			pageExtra,
		);
		const entries = parseGithubListResponse<GitHubStarredEntry>(
			page.data,
			"starred",
		);
		totalSeen += entries.length;
		await ctx.progress("Fetched GitHub starred page", {
			stream: "starred",
			phase: "page",
			page_index: pageIndex,
			item_count: entries.length,
			total_seen: totalSeen,
			cursor_present: Boolean(page.nextUrl),
		});
		const result = await emitStarredPage(
			ctx,
			entries,
			walk.resuming ? undefined : priorStarred,
			latestStarred,
		);
		latestStarred = result.latest;
		({ stop } = result);
		droppedTotal += result.dropped;
		totalEvaluated += result.evaluated;
		path = walk.advance(
			path,
			page.nextUrl,
			entries.map((item) => listItemId(item.repo?.id)),
			latestStarred,
		);
		pageIndex += 1;
	}
	// Said once per run, with a count only: `repo` was absent, so there is
	// nothing to name. Not a SKIP_RESULT: the repository will not come back, and
	// a skip would stop the server from saving this stream's position for ever.
	if (droppedTotal > 0) {
		await ctx.progress(
			`${String(droppedTotal)} starred ${droppedTotal === 1 ? "repository is" : "repositories are"} no longer on GitHub for you`,
			{ stream: "starred" },
		);
	}
	if (await walk.checkpoint(plan.unfinished)) return;
	// `totalEvaluated` is every starred entry actually evaluated in this run's
	// boundary, including the ones dropped for a missing `repo`. Declaring it as
	// `considered` makes a run that silently dropped entries read `partial`
	// (covered < considered), never falsely complete. `covered` excludes the
	// dropped entries — they were evaluated but never accounted for — so a
	// steady-state run with zero drops reads `complete`, and a run that drops
	// entries still reads an honest `partial`.
	await declareListConsidered(
		ctx,
		"starred",
		totalEvaluated,
		totalEvaluated - droppedTotal,
	);
	await ctx.emit({
		type: "STATE",
		stream: "starred",
		cursor: {
			last_starred_at: walk.finishedAt(latestStarred) || null,
			...plan.finished,
		},
	});
}

/** The `time_range.until` requested for one stream, if any. */
function streamUntil(ctx: StreamCtx, stream: string): string | null {
	return ctx.requested.get(stream)?.time_range?.until ?? null;
}

/**
 * A run bounded by `until` keeps its cursor one second below `until`. The
 * runtime withholds records whose consent time is at or after `until`, so a
 * cursor taken from them, or from a later `updated_at`/`pushed_at`, would make
 * the next run skip records it never delivered. GitHub timestamps have second
 * precision and its `since` returns later updates only. Re-reading an item
 * already emitted is idempotent.
 */
function cursorBeforeUntil<T extends string | null | undefined>(
	cursor: T,
	until: string | null,
	previous: string | null | undefined,
): T | string {
	if (!cursor || !until || !isAtOrAfterUntil(cursor, until)) return cursor;
	const cappedAt = Date.parse(until) - 1000;
	// A bounded read can constrain new progress, never undo prior progress.
	return previous && Date.parse(previous) >= cappedAt
		? previous
		: new Date(cappedAt).toISOString();
}

async function emitIssuesPage(
	ctx: StreamCtx,
	items: GitHubIssue[],
	until: string | null,
	latestIn: string | null | undefined,
): Promise<string | null | undefined> {
	let latest = latestIn;
	for (const it of items) {
		if (isAtOrAfterUntil(it.created_at, until)) {
			continue;
		}
		await ctx.emitRecord("issues", issueRecord(it));
		latest = cursorBeforeUntil(laterIso(latest, it.updated_at), until, latest);
	}
	return latest;
}

/** The first day GitHub took an issue, or earlier. */
const GITHUB_BEGAN = "2008-01-01";

/**
 * Sends the issues that the person opened and `/issues` did not list: it names
 * only those in repositories the person owns, helps run or shares a company
 * with. The search shows at most {@link PR_SEARCH_RESULT_CAP} results, so a
 * fuller window of dates is halved, down to one second. A window that shows
 * fewer issues than it counts is read once more; two short reads get one
 * further sync before the count is treated as wrong.
 */
async function readAuthoredIssues(
	ctx: StreamCtx,
	listed: ReadonlySet<string>,
	since: string | null | undefined,
	until: string | null,
): Promise<{
	found: number;
	missing: number;
	shortfall: number;
	latest: string | null | undefined;
}> {
	const started = nowIso();
	const field = since ? "updated" : "created";
	const windows: PrWindow[] = [
		{
			from: since ? new Date(since).toISOString().slice(0, 10) : GITHUB_BEGAN,
			// An issue can be a day ahead of this computer's clock.
			to: new Date(Date.parse(started) + DAY_MS).toISOString().slice(0, 10),
		},
	];
	const repositoryIds = new Map<string, number | undefined>();
	const sent = new Set<string>();
	let readTwice: PrWindow | undefined;
	let missing = 0;
	let shortfall = 0;
	let latest = since;
	for (
		let window = windows.shift();
		window !== undefined;
		window = windows.shift()
	) {
		const { from, to } = window;
		const q = encodeURIComponent(
			`type:issue author:@me ${field}:${from}..${to}`,
		);
		let path: string | null =
			`/search/issues?q=${q}&sort=updated&order=desc&per_page=100`;
		const visited = new Set<string>();
		let reported = 0;
		let fetched = 0;
		// One that moves to another page during the read comes twice.
		const seen = new Set<string>();
		let split = false;
		while (path) {
			await guardGithubPagination(ctx, "issues", path, visited.size, visited);
			const page: GhResult<unknown> = await gh<unknown>(ctx, path);
			const search = parsePrSearchResponse(page.data);
			reported = Math.max(reported, search.total_count);
			if (fetched === 0 && search.total_count > PR_SEARCH_RESULT_CAP) {
				const halves = halveIssueWindow(window);
				if (halves) {
					windows.unshift(...halves);
					split = true;
					break;
				}
			}
			fetched += search.items.length;
			if (search.incomplete_results) {
				throw unreadGithubResponse(
					new Error("GitHub ended an issue search before it was complete"),
				);
			}
			for (const issue of search.items) {
				const id = listItemId(issue.id);
				seen.add(id);
				if (isAtOrAfterUntil(issue.created_at, until)) continue;
				latest = laterIso(latest, issue.updated_at);
				if (listed.has(id) || sent.has(id)) continue;
				await ctx.emitRecord(
					"issues",
					issueRecord(await withRepositoryId(ctx, issue, repositoryIds)),
				);
				sent.add(id);
			}
			path = page.nextUrl;
		}
		if (!split && reported > PR_SEARCH_RESULT_CAP) {
			missing += Math.max(0, reported - fetched);
		} else if (!split && seen.size < reported) {
			if (readTwice !== window) {
				readTwice = window;
				windows.unshift(window);
			} else {
				shortfall += reported - seen.size;
			}
		}
	}
	// What changed since the search began may be in a window that was read before
	// the change, so the next sync asks from that time on.
	return {
		found: sent.size,
		missing,
		shortfall,
		latest: latest && laterIso(latest, started) === latest ? started : latest,
	};
}

/**
 * The search leaves out the repository's own id, which `/issues` gives. In a
 * repository the person helps run, an earlier sync can have sent the issue with
 * it, so it is asked for once for each repository.
 */
async function withRepositoryId(
	ctx: StreamCtx,
	issue: GitHubIssue,
	known: Map<string, number | undefined>,
): Promise<GitHubIssue> {
	const name = repoFullFromUrl(issue.repository_url);
	if (
		!name ||
		!["OWNER", "MEMBER", "COLLABORATOR"].includes(
			issue.author_association ?? "",
		)
	) {
		return issue;
	}
	if (!known.has(name)) {
		const { data } = await gh<{ id?: number } | null>(ctx, `/repos/${name}`);
		known.set(name, data?.id);
	}
	const id = known.get(name);
	return id === undefined
		? issue
		: { ...issue, repository: { full_name: name, id } };
}

/** The search failed by itself; the listed issues are not in doubt. */
function isSearchUnavailable(error: unknown): boolean {
	return (
		error instanceof Error &&
		(unreadGithubResponses.has(error) ||
			refusedGithubReads.has(error) ||
			isRateLimitExhausted(error) ||
			error.message === "github_http_422")
	);
}

export async function collectIssues(ctx: StreamCtx): Promise<void> {
	await ctx.progress("Fetching issues", { stream: "issues", phase: "start" });
	const req = ctx.requested.get("issues");
	const plan = await planStream(ctx, "issues");
	const priorUpdated = plan.prior?.last_updated_at;
	const sinceParam = laterIso(req?.time_range?.since, priorUpdated);
	const until = req?.time_range?.until || null;
	let latestUpdated: string | null | undefined = priorUpdated;
	const qs = [
		"filter=all",
		"state=all",
		"per_page=100",
		"sort=updated",
		"direction=desc",
	];
	if (sinceParam) {
		// GitHub's `since` is exclusive and timestamps have one-second
		// resolution, so a stored cursor is shifted back one second: an issue
		// edited in the cursor's second is re-read (idempotent) instead of
		// being excluded forever. A start date is not moved.
		const cursorMs = Date.parse(sinceParam);
		const querySince =
			sinceParam !== priorUpdated || !Number.isFinite(cursorMs)
				? sinceParam
				: new Date(cursorMs - 1000).toISOString().replace(/\.000Z$/, "Z");
		qs.push(`since=${encodeURIComponent(querySince)}`);
	}
	const listed = new Set<string>();
	const walk = new ResumedGithubList(ctx, "issues", `/issues?${qs.join("&")}`);
	let path: string | null = walk.startPath;
	let pageIndex = 0;
	let totalSeen = 0;
	while (path) {
		if (!(await walk.canRead(path, pageIndex))) break;
		const pageExtra = {
			stream: "issues",
			phase: "fetch",
			page_index: pageIndex,
			total_seen: totalSeen,
			cursor_present: pageIndex > 0 || Boolean(sinceParam),
		};
		await ctx.progress("Fetching GitHub issues page", pageExtra);
		const page: GhResult<unknown> = await gh<unknown>(ctx, path, {}, pageExtra);
		const items = parseGithubListResponse<GitHubIssue>(page.data, "issues");
		totalSeen += items.length;
		for (const item of items) listed.add(listItemId(item.id));
		await ctx.progress("Fetched GitHub issues page", {
			stream: "issues",
			phase: "page",
			page_index: pageIndex,
			item_count: items.length,
			total_seen: totalSeen,
			cursor_present: Boolean(page.nextUrl),
		});
		latestUpdated = await emitIssuesPage(ctx, items, until, latestUpdated);
		path = walk.advance(
			path,
			page.nextUrl,
			items.map((item) => listItemId(item.id)),
			latestUpdated,
		);
		pageIndex += 1;
	}
	if (await walk.checkpoint(plan.unfinished)) return;
	// `totalSeen` is every issue the run enumerated AND evaluated in its
	// `[since, until]` boundary (every fetched page is walked in full by
	// `emitIssuesPage`, so nothing is left unvisited). `until`-filtered items are
	// considered-but-not-emitted — but the run DID make an accounting decision for
	// every one of them (emit, or correctly exclude as outside the requested
	// window), so `covered` equals the same count. A steady-state run (nothing
	// new since the cursor, no `until`) reads `complete`; a window genuinely
	// capped by pagination truncation would surface via the run's own terminal
	// evidence, not a considered/covered mismatch here.
	let authoredUpdated = plan.prior?.authored_updated_at;
	const authoredSince = laterIso(req?.time_range?.since, authoredUpdated);
	// One retry for the whole search, keyed by its saved lower bound and end
	// date. Today's moving upper bound, split windows and changing counts do
	// not reset that allowance: otherwise a wrong count could hold us forever.
	const searchKey = (since: string | null | undefined): string =>
		JSON.stringify([since ?? null, until]);
	const retryKey = searchKey(authoredSince);
	let authoredRetry =
		plan.prior?.authored_search_retry === retryKey ? retryKey : undefined;
	let covered = totalSeen;
	let considered = totalSeen;
	let missingMessage: string | undefined;
	try {
		const authored = await readAuthoredIssues(
			ctx,
			listed,
			authoredSince,
			until,
		);
		covered += authored.found;
		const retryShort = authored.shortfall > 0 && authoredRetry === undefined;
		considered =
			covered + authored.missing + (retryShort ? authored.shortfall : 0);
		if (retryShort) {
			authoredRetry = retryKey;
			missingMessage = `GitHub's search did not return all the issues it counted, so ${authored.shortfall} issues you opened may be missing. The next sync asks again`;
		} else if (authored.missing > 0) {
			missingMessage = `GitHub's search reached its limit in one second, so ${authored.missing} issues you opened may be missing. The next sync asks again`;
		} else {
			if (authored.shortfall > 0) {
				await ctx.progress(
					"GitHub's search still returned fewer issues than it counted. Its count may be wrong; this search is complete for the issues it returned",
					{ stream: "issues" },
				);
			}
			authoredUpdated = cursorBeforeUntil(
				authored.latest,
				until,
				authoredUpdated,
			);
			// A count taken as wrong stays so until a search agrees with it again:
			// the next one starts at the same day and would else fall short anew.
			authoredRetry =
				authored.shortfall > 0
					? searchKey(laterIso(req?.time_range?.since, authoredUpdated))
					: undefined;
		}
	} catch (error) {
		if (!isSearchUnavailable(error)) throw error;
		considered += 1;
		missingMessage =
			"GitHub's search did not answer in full, so issues you opened in other people's projects may be missing. The next sync asks again";
	}
	if (missingMessage !== undefined) {
		// A SKIP_RESULT holds back the place in the list above, so it goes only to
		// an app that would replace the whole list without it: the issue that a short
		// search left out would go away there. The next sync then starts at the
		// older place, so it asks for the same issues again.
		if (ctx.replacesLists)
			await ctx.emit({
				type: "SKIP_RESULT",
				stream: "issues",
				reason: "github_history_deferred",
				recovery_hint: { action: "retry_by_runtime", retryable: true },
				message: missingMessage,
			});
		else await ctx.progress(missingMessage, { stream: "issues" });
	}
	await declareListConsidered(ctx, "issues", considered, covered);
	await ctx.emit({
		type: "STATE",
		stream: "issues",
		cursor: {
			last_updated_at: walk.finishedAt(latestUpdated) || null,
			...(authoredUpdated ? { authored_updated_at: authoredUpdated } : {}),
			...(authoredRetry ? { authored_search_retry: authoredRetry } : {}),
			...plan.finished,
		},
	});
}

// PULL_REQUESTS
// Uses /search/issues?q=type:pr+author:{user}. NOTE: this only returns PRs
// authored by the user. PRs where the user is a reviewer (but not author)
// are NOT included — that requires a separate `reviewer:{user}` query and
// dedup, which we leave for a follow-up. This path is simpler than walking
// every repo's /pulls endpoint and captures the main authoring signal.
//
// Search returns summary records; for per-PR detail (merged_at, commits,
// additions, deletions, changed_files, requested_reviewers) we fetch
// /repos/{owner}/{repo}/pulls/{number}. That's 1 extra request per PR.
//
// SEARCH-API 1000-RESULT CAP. GitHub's search endpoint returns at most ~1000
// results for any single query and silently stops paginating there (no error,
// no `next` link) — see https://docs.github.com/en/rest/search. A user with
// >1000 authored PRs would therefore lose the oldest ones from a single
// `type:pr author:{login}` query. On a *full* resync (no incremental `since`
// bound) we partition the query into per-year `created:` windows so each
// window stays under the cap; `created` is immutable, so every PR falls in
// exactly one window and the union is the complete set. Incremental runs
// (a `since` bound is present) keep the single `updated:>=` query — the set of
// PRs updated since the last cursor is almost never >1000, and a window that
// somehow still exceeds the cap emits a terminal-gap SKIP_RESULT so the run is
// honestly incomplete rather than silently truncated.
//
// A `created:` window above the cap is halved until each part is under it, down
// to one day. Of a day above the cap the reachable part is kept and the rest is
// counted as missing: asking again can't bring it. When GitHub's rate limit
// ends such a read, `search_resume` in the position says what is left.
const PR_ERROR_BUBBLE_PATTERN =
	/rate(?:_| )limit(?:ed)?|auth_failed|ECONN|fetch failed|retryable status [45]\d\d\b/i;

// A single search window that still reports more than this many total results
// cannot be fully drained (the API stops at ~1000). We treat any window whose
// reported total exceeds this as cap-truncated and surface it as a gap.
const PR_SEARCH_RESULT_CAP = 1000;

function parsePrSearchResponse(data: unknown): {
	items: GitHubIssue[];
	total_count: number;
	incomplete_results: boolean;
} {
	if (!data || typeof data !== "object") {
		throw malformedGithubResponse(
			"GitHub pull-request search returned a malformed 200 response; collection is incomplete",
		);
	}
	const { items, total_count: totalCount, incomplete_results: incomplete } = data as {
		items?: unknown;
		total_count?: unknown;
		incomplete_results?: unknown;
	};
	if (!(Array.isArray(items) && Number.isInteger(totalCount)) ||
		(incomplete !== undefined && typeof incomplete !== "boolean")) {
		throw malformedGithubResponse(
			"GitHub pull-request search returned a malformed 200 response; collection is incomplete",
		);
	}
	const count = totalCount as number;
	if (count < 0 || count < items.length ||
		(count > 0 && items.length === 0 && incomplete !== true)) {
		throw malformedGithubResponse(
			"GitHub pull-request search returned a malformed 200 response; collection is incomplete",
		);
	}
	return { items: items as GitHubIssue[], total_count: count, incomplete_results: incomplete === true };
}

interface PullDetailResult {
	detail: GitHubPullDetail | null;
	/** Why there is no detail: `refused` will not change by itself, `failed` may
	 *  work next time. Null when it was read, or when there is none to read. */
	missing: "refused" | "failed" | null;
}

/** GitHub lists the pull request but does not let this token open it. */
const LASTING_REFUSAL_PATTERN = /^github_http_(?:403|404|410|451)$/;

async function fetchPullDetail(
	ctx: StreamCtx,
	repoFull: string | null,
	number: number | undefined,
): Promise<PullDetailResult> {
	if (!(repoFull && number !== undefined)) {
		return { detail: null, missing: null };
	}
	try {
		const r = await gh<GitHubPullDetail>(
			ctx,
			`/repos/${repoFull}/pulls/${String(number)}`,
		);
		return r.data && typeof r.data === "object" && !Array.isArray(r.data)
			? { detail: r.data, missing: null }
			: { detail: null, missing: "failed" };
	} catch (e) {
		// Non-fatal: emit what we have from search. Rate-limit errors
		// bubble up from gh() and abort the whole run (retryable).
		const msg = e instanceof Error ? e.message : String(e);
		if (PR_ERROR_BUBBLE_PATTERN.test(msg)) {
			throw e;
		}
		return {
			detail: null,
			missing: LASTING_REFUSAL_PATTERN.test(msg) ? "refused" : "failed",
		};
	}
}

interface PrSearchPathOptions {
	/** Inclusive `created:` window (YYYY-MM-DD..YYYY-MM-DD) for cap partitioning. */
	createdRange?: { from: string; to: string };
	sinceParam?: string | null;
}

function buildPrSearchPath(
	login: string,
	options: PrSearchPathOptions = {},
): string {
	const { sinceParam = null, createdRange } = options;
	const qParts = ["type:pr", `author:${login}`];
	if (sinceParam) {
		// To the second, as GitHub's own times. With only the day, GitHub also
		// counts older changes of that day, and a short answer can't be noticed.
		const second = Math.ceil(Date.parse(sinceParam) / 1000) * 1000;
		qParts.push(
			`updated:>=${new Date(second).toISOString().replace(".000Z", "Z")}`,
		);
	}
	if (createdRange) {
		// Immutable partitioning field: each PR falls in exactly one window, so
		// windows can be drained independently and unioned without dedup.
		qParts.push(`created:${createdRange.from}..${createdRange.to}`);
	}
	const q = encodeURIComponent(qParts.join(" "));
	return `/search/issues?q=${q}&sort=updated&order=desc&per_page=100`;
}

/**
 * Per-year `created:` windows from the current year back to `floorYear`,
 * descending (newest first, matching the single-query `order=desc` shape).
 * `floorYear` is the user's account-creation year — no authored PR predates
 * the account. Exported for unit testing the window math without a network.
 */
export function prCreatedWindows(
	currentYear: number,
	floorYear: number,
): Array<{ from: string; to: string }> {
	const top = Math.max(currentYear, floorYear);
	const bottom = Math.min(currentYear, floorYear);
	const windows: Array<{ from: string; to: string }> = [];
	for (let year = top; year >= bottom; year -= 1) {
		windows.push({
			from: `${String(year)}-01-01`,
			to: `${String(year)}-12-31`,
		});
	}
	return windows;
}

interface PrWindow {
	from: string;
	to: string;
}

const DAY_MS = 86_400_000;

/** The two halves of a window of several days, the newer one first. */
export function halvePrWindow({ from, to }: PrWindow): [PrWindow, PrWindow] {
	const middle = Math.floor((Date.parse(from) + Date.parse(to)) / 2 / DAY_MS);
	const date = (day: number): string =>
		new Date(day * DAY_MS).toISOString().slice(0, 10);
	return [
		{ from: date(middle + 1), to },
		{ from, to: date(middle) },
	];
}

/** Split inclusive issue search windows without leaving out a second. */
function halveIssueWindow({ from, to }: PrWindow): [PrWindow, PrWindow] | null {
	if (from.length === 10 && to.length === 10 && from !== to) {
		return halvePrWindow({ from, to });
	}
	const start =
		Date.parse(from.length === 10 ? `${from}T00:00:00Z` : from) / 1000;
	const end = Date.parse(to.length === 10 ? `${to}T23:59:59Z` : to) / 1000;
	if (start >= end) return null;
	const middle = Math.floor((start + end) / 2);
	const instant = (second: number) =>
		new Date(second * 1000).toISOString().replace(".000Z", "Z");
	return [
		{ from: instant(middle + 1), to: instant(end) },
		{ from: instant(start), to: instant(middle) },
	];
}

/** What is left of a full read of the pull requests that a rate limit ended. */
interface PrSearchResume {
	/** The newest update that was read so far. */
	latest: string | null;
	/** Pull requests of single days above the search cap, not reachable. */
	missing: number;
	/** Sent already from the first window: id and update time. */
	read: [string, string][];
	/** The account and the end date that the windows were made for. */
	scope: string;
	/** When the read began. What changed later is read after it. */
	started: string;
	windows: PrWindow[];
}

function readPrSearchResume(
	position: unknown,
	scope: string,
): PrSearchResume | null {
	const saved = (
		position as { search_resume?: Partial<PrSearchResume> } | undefined
	)?.search_resume;
	const usable =
		saved?.scope === scope &&
		typeof saved.started === "string" &&
		typeof saved.missing === "number" &&
		Array.isArray(saved.read) &&
		saved.read.every((entry) => Array.isArray(entry)) &&
		Array.isArray(saved.windows) &&
		saved.windows.length > 0 &&
		saved.windows.every(
			(window) =>
				Number.isFinite(Date.parse(window?.from)) &&
				Number.isFinite(Date.parse(window?.to)),
		);
	return usable ? (saved as PrSearchResume) : null;
}

function isRateLimitExhausted(error: unknown): boolean {
	return (
		error instanceof Error &&
		/^github_http_\d+: GitHub rate limit exhausted/.test(error.message)
	);
}

/** A failure that another sync can pass: a pause, the network, a bad answer. */
function isWorthAnotherTry(error: unknown): boolean {
	return (
		error instanceof Error &&
		(isRateLimitExhausted(error) ||
			(error as { retryable?: unknown }).retryable === true ||
			GITHUB_RETRYABLE_PATTERN.test(error.message))
	);
}

/** Saves what is left. Everything before it was read and sent. */
async function savePrSearchPlace(
	ctx: StreamCtx,
	unfinished: object,
	resume: PrSearchResume,
	read: number,
	message: string,
): Promise<void> {
	const { search_resume: _older, ...position } = unfinished as Record<
		string,
		unknown
	>;
	await ctx.emit({
		type: "STATE",
		stream: "pull_requests",
		cursor: { ...position, search_resume: resume },
	});
	ctx.pausedAtPlace = true;
	await ctx.emit(
		moreToCome({
			stream: "pull_requests",
			reason: "github_history_deferred",
			message,
			boundary: "pull_requests",
			positionSaved: true,
			read,
		}),
	);
}

/** Year of an ISO timestamp, or null when absent/unparseable. */
export function isoYear(iso: string | null | undefined): number | null {
	if (!iso) {
		return null;
	}
	const year = Number.parseInt(iso.slice(0, 4), 10);
	return Number.isInteger(year) && year > 0 ? year : null;
}

interface PrPageResult {
	/** PR records actually emitted after since/until filters. */
	emitted: number;
	latest: string | null | undefined;
	stop: boolean;
}

interface PrWindowResult {
	/** True when this window's reported total exceeded the search cap (gap). */
	capTruncated: boolean;
	incompleteResults: boolean;
	/** PRs left unread because the detail fetch failed. */
	detailFailed: number;
	/** PRs GitHub lists but does not let this token open. */
	refused: number;
	emitted: number;
	/** PRs of this window the loop actually inspected, each counted once (walked
	 *  up to and including a `since` stop match). Items after a stop match within
	 *  the same page are never visited, so they must not count toward
	 *  `considered`. */
	evaluated: number;
	/** Raw search hits of the last read of this window (before since/until filters). */
	fetched: number;
	latest: string | null | undefined;
	/** Highest total_count of the last read of this window (for gap diagnostics). */
	reportedTotal: number;
}

interface PrItemResult {
	emitted: boolean;
	missing: PullDetailResult["missing"];
	latest: string | null | undefined;
}

async function emitPullRequestItem(
	ctx: StreamCtx,
	it: GitHubIssue,
	latestIn: string | null | undefined,
): Promise<PrItemResult> {
	const repoFull = repoFullFromUrl(it.repository_url);
	// Fetch PR detail for fields not in search summary.
	const { detail, missing } = await fetchPullDetail(ctx, repoFull, it.number);
	const latest = laterIso(latestIn, it.updated_at);
	// A record without details would replace a fuller one, so an earlier one
	// stays. After a refusal only the title can ever be had: send it. After a
	// failure wait one sync for the details, then send the title and go on
	// asking.
	const key = pullKey(repoFull ?? "", it.number ?? 0);
	const noted = ctx.unreadPulls?.get(key);
	const sent = noted?.sent ?? wasSentBefore(ctx, it.created_at);
	const waits = missing === "failed" && (!noted || noted.failedNow === true);
	const sendsNow = missing === null || !(sent || waits);
	if (missing === "failed" && repoFull && it.number !== undefined) {
		ctx.unreadPulls?.set(key, {
			repo: repoFull,
			number: it.number,
			sent: sent || sendsNow,
			failedNow: true,
		});
	} else {
		ctx.unreadPulls?.delete(key);
	}
	if (!sendsNow) {
		return { emitted: false, missing, latest };
	}
	// Streaming is intentional: a later fatal detail/page failure retains this
	// already-emitted idempotent record. The collector withholds coverage and
	// STATE until the collection succeeds; a retry re-emits the same stable key
	// and storage upsert makes the replay logical-duplicate free.
	await ctx.emitRecord(
		"pull_requests",
		pullRequestRecord(it, detail, repoFull),
	);
	return { emitted: true, missing, latest };
}

/**
 * Was a pull request of this date in what an earlier sync read? A position of
 * an older version does not say its start date: then it counts as read.
 */
function wasSentBefore(
	ctx: StreamCtx,
	createdAt: string | null | undefined,
): boolean {
	const saved = (ctx.savedBefore ?? ctx.state).pull_requests as
		| SavedPosition
		| undefined;
	return Boolean(
		createdAt &&
			saved?.last_updated_at &&
			Date.parse(createdAt) <= Date.parse(saved.last_updated_at) &&
			!isBeforeSince(createdAt, saved.read_since ?? null),
	);
}

async function emitPullRequestPage(
	ctx: StreamCtx,
	items: GitHubIssue[],
	sinceParam: string | null,
	until: string | null,
	latestIn: string | null | undefined,
	read: Map<string, string>,
	inspected: Map<string, PullDetailResult["missing"]>,
	stopIfTimeIsUp: () => void,
): Promise<PrPageResult> {
	let latest = latestIn;
	let emitted = 0;
	for (const it of items) {
		const id = listItemId(it.id);
		const key =
			id || pullKey(repoFullFromUrl(it.repository_url) ?? "", it.number ?? 0);
		if (!inspected.has(key)) inspected.set(key, null);
		if (isBeforeSince(it.updated_at, sinceParam)) {
			return { emitted, latest, stop: true };
		}
		if (isAtOrAfterUntil(it.created_at, until)) {
			continue;
		}
		// Sent already from this window, by this sync or the one before it.
		const version = it.updated_at ?? "";
		if (id && read.get(id) === version) {
			latest = cursorBeforeUntil(laterIso(latest, version), until, latest);
			continue;
		}
		stopIfTimeIsUp();
		const item = await emitPullRequestItem(ctx, it, latest);
		latest = cursorBeforeUntil(item.latest, until, latest);
		if (id && item.missing !== "failed") read.set(id, version);
		if (item.emitted) emitted += 1;
		inspected.set(key, item.missing);
	}
	return { emitted, latest, stop: false };
}

/**
 * Asks again for what earlier syncs could not read and this one did not meet.
 * Returns how many of them have their details now.
 */
async function readUnreadPulls(
	ctx: StreamCtx,
	unread: Map<string, UnreadPull>,
	until: string | null,
): Promise<number> {
	let read = 0;
	const due = [...unread]
		.filter(([, pull]) => !pull.failedNow)
		.slice(0, UNREAD_PULLS_MAX);
	for (const [key, { repo, number }] of due) {
		try {
			// The same fields as in the search.
			const { data } = await gh<GitHubIssue | null>(
				ctx,
				`/repos/${repo}/issues/${String(number)}`,
			);
			if (!listItemId(data?.id) || isAtOrAfterUntil(data?.created_at, until)) {
				continue;
			}
			const item = await emitPullRequestItem(ctx, data as GitHubIssue, null);
			if (item.missing === null) read += 1;
		} catch (error) {
			// The rest waits for the next sync.
			if (isRateLimitExhausted(error)) break;
			const message = error instanceof Error ? error.message : String(error);
			if (PR_ERROR_BUBBLE_PATTERN.test(message)) throw error;
			if (LASTING_REFUSAL_PATTERN.test(message)) unread.delete(key);
		}
	}
	return read;
}

/**
 * Drain one search query (a single `since`-bounded query, or one `created:`
 * window) page by page until pagination ends or a per-item `since` cutoff
 * stops it. Detects the search-API cap: if the first page reports a
 * `total_count` above {@link PR_SEARCH_RESULT_CAP}, the window's oldest
 * results are unreachable and the run is honestly incomplete for that window.
 * Below the cap, a window that shows fewer different pull requests than it
 * counts is read once more, as in {@link readAuthoredIssues}.
 */
async function drainPrSearchWindow(
	ctx: StreamCtx,
	login: string,
	sinceParam: string | null,
	until: string | null,
	createdRange: { from: string; to: string } | undefined,
	latestIn: string | null | undefined,
	pageIndexStart: number,
	read: Map<string, string>,
	stopIfTimeIsUp: () => void,
): Promise<PrWindowResult & { pageIndexEnd: number }> {
	const firstPath = buildPrSearchPath(login, {
		sinceParam,
		...(createdRange ? { createdRange } : {}),
	});
	let path: string | null = firstPath;
	let readTwice = false;
	let stop = false;
	let pageIndex = pageIndexStart;
	let fetchedCount = 0;
	let emitted = 0;
	let reportedTotal = 0;
	let incompleteResults = false;
	let latest = latestIn;
	const visitedPaths = new Set<string>();
	// Each pull request of this window, with why its details are missing, if so.
	const inspected = new Map<string, PullDetailResult["missing"]>();
	const missingFor = (reason: PullDetailResult["missing"]): number =>
		[...inspected.values()].filter((missing) => missing === reason).length;
	while (path && !stop) {
		await guardGithubPagination(
			ctx,
			"pull_requests",
			path,
			pageIndex,
			visitedPaths,
			true,
		);
		const pageExtra = {
			stream: "pull_requests",
			phase: "fetch",
			page_index: pageIndex,
			total_seen: fetchedCount,
			cursor_present:
				pageIndex > pageIndexStart ||
				Boolean(sinceParam) ||
				Boolean(createdRange),
		};
		await ctx.progress("Fetching GitHub pull requests page", pageExtra);
		let page: GhResult<GitHubSearchResponse>;
		try {
			page = await gh<GitHubSearchResponse>(ctx, path, {}, pageExtra);
		} catch (error) {
			if (error instanceof SyntaxError) {
				throw malformedGithubResponse(
					"GitHub pull-request search returned invalid JSON in a 200 response; collection is incomplete",
				);
			}
			throw error;
		}
		const search = parsePrSearchResponse(page.data);
		const { items, total_count: totalCount } = search;
		incompleteResults ||= search.incomplete_results;
		reportedTotal = Math.max(reportedTotal, totalCount);
		// Above the cap only a part of the window can be read. Send nothing of it:
		// the caller asks for its halves instead. One day can't be halved.
		if (
			createdRange &&
			createdRange.from < createdRange.to &&
			pageIndex === pageIndexStart &&
			totalCount > PR_SEARCH_RESULT_CAP
		) {
			return {
				capTruncated: true,
				incompleteResults,
				detailFailed: 0,
				refused: 0,
				emitted,
				evaluated: 0,
				fetched: fetchedCount,
				reportedTotal,
				latest,
				pageIndexEnd: pageIndex + 1,
			};
		}
		const result = await emitPullRequestPage(
			ctx,
			items,
			sinceParam,
			until,
			latest,
			read,
			inspected,
			stopIfTimeIsUp,
		);
		({ latest } = result);
		({ stop } = result);
		emitted += result.emitted;
		fetchedCount += items.length;
		await ctx.progress("Fetched GitHub pull requests page", {
			stream: "pull_requests",
			phase: "page",
			page_index: pageIndex,
			item_count: items.length,
			total_seen: fetchedCount,
			cursor_present: Boolean(page.nextUrl),
			count: Math.min(fetchedCount, totalCount),
			total: totalCount,
		});
		path = page.nextUrl;
		pageIndex += 1;
		// Short again after a second read: the count is taken to be wrong, as it
		// would be on every later sync.
		if (
			!path &&
			!readTwice &&
			!incompleteResults &&
			reportedTotal <= PR_SEARCH_RESULT_CAP &&
			inspected.size < reportedTotal
		) {
			readTwice = true;
			path = firstPath;
			stop = false;
			visitedPaths.clear();
			fetchedCount = 0;
			reportedTotal = 0;
		}
	}
	return {
		capTruncated: reportedTotal > PR_SEARCH_RESULT_CAP,
		incompleteResults,
		detailFailed: missingFor("failed"),
		refused: missingFor("refused"),
		emitted,
		evaluated: inspected.size,
		fetched: fetchedCount,
		reportedTotal,
		latest,
		pageIndexEnd: pageIndex,
	};
}

export async function collectPullRequests(ctx: StreamCtx): Promise<void> {
	await ctx.progress("Fetching pull requests", {
		stream: "pull_requests",
		phase: "start",
	});
	const req = ctx.requested.get("pull_requests");
	const plan = await planStream(ctx, "pull_requests");
	const priorUpdated = plan.prior?.last_updated_at;
	const sinceParam = laterIso(req?.time_range?.since, priorUpdated);
	const until = req?.time_range?.until || null;
	let latestUpdated: string | null | undefined = priorUpdated;

	// Need the login to build the search query (and created_at to floor the
	// full-resync windowing at the user's account-creation year).
	const { data: me } = await gh<GitHubUser>(ctx, "/user");

	// Full resync (no incremental `since`) is the cap-prone path: partition by
	// immutable `created:` year so each window stays under the search cap.
	// Incremental runs use one `updated:>=` query (rarely >1000 results).
	// A full read that a rate limit ended goes on from its saved windows.
	const scope = JSON.stringify([me.login, until]);
	const resume = sinceParam
		? null
		: readPrSearchResume(ctx.state.pull_requests, scope);
	const started = resume?.started ?? nowIso();
	const read = new Map<string, string>(resume?.read);
	const account = String(me.id ?? me.login);
	const unread = savedUnreadPulls(
		(ctx.savedBefore ?? ctx.state).pull_requests,
		account,
	);
	ctx.unreadPulls = unread;
	if (resume) latestUpdated = resume.latest;

	let detailFailedTotal = 0;
	let refusedTotal = 0;
	let emittedCount = 0;
	let fetchedTotal = 0;
	let evaluatedTotal = 0;
	let missingTotal = resume?.missing ?? 0;
	let capTruncatedWindows = 0;
	let incompleteWindows = 0;
	let maxReportedTotal = 0;
	let pageIndex = 0;
	// How many of the first window an earlier sync sent.
	let readBefore = read.size;
	let moved = false;
	// Windows with something that could not be read, for a later sync.
	const owed: PrWindow[] = [];
	const windows: (PrWindow | undefined)[] = resume
		? [...resume.windows]
		: resolvePrSearchWindows(sinceParam, me.created_at);
	while (windows.length > 0) {
		const createdRange = windows[0];
		const divisible =
			createdRange !== undefined && createdRange.from < createdRange.to;
		let result: Awaited<ReturnType<typeof drainPrSearchWindow>>;
		try {
			result = await drainPrSearchWindow(
				ctx,
				me.login,
				sinceParam,
				until,
				createdRange,
				latestUpdated,
				pageIndex,
				read,
				() => {
					// Only a full read has a place to save, and only past the last one.
					if (
						createdRange &&
						(moved || read.size > readBefore) &&
						ctx.budget?.shouldStop()
					) {
						throw new GithubTimeUpError();
					}
				},
			);
		} catch (error) {
			const left = [...windows, ...owed].filter((window) => window !== undefined);
			const readNow = read.size - readBefore;
			// This run's own page limit or time ends the read at the same saved
			// place as a rate limit. Without that, a history longer than
			// the limit fails at the same page on every sync and never
			// finishes.
			const atPageLimit = error instanceof GithubPageCapError;
			const atOwnLimit = atPageLimit || error instanceof GithubTimeUpError;
			// Without anything new, or for a list of changes, the run fails as before.
			if (
				(!isRateLimitExhausted(error) && !atOwnLimit) ||
				left.length === 0 ||
				!(moved || readNow > 0)
			) {
				if (atPageLimit) {
					await failGithubPagination(
						ctx,
						"pull_requests",
						"page_cap",
						error.pageIndex,
					);
				}
				throw error;
			}
			await savePrSearchPlace(
				ctx,
				{
					...plan.unfinished,
					unread: undefined,
					...unreadPullsNote(account, unread),
				},
				{
					latest: latestUpdated ?? null,
					missing: missingTotal,
					read: [...read],
					scope,
					started,
					windows: left,
				},
				evaluatedTotal + readNow,
				atOwnLimit
					? "Some GitHub history remains to be read on a later sync."
					: "GitHub asked for a pause, so a later sync reads the rest of your pull requests.",
			);
			return;
		}
		pageIndex = result.pageIndexEnd;
		moved = true;
		if (divisible && result.capTruncated) {
			// What was sent of it stays in `read`, so neither half sends it again.
			windows.splice(0, 1, ...halvePrWindow(createdRange));
			continue;
		}
		windows.shift();
		read.clear();
		readBefore = 0;
		latestUpdated = result.latest;
		detailFailedTotal += result.detailFailed;
		refusedTotal += result.refused;
		emittedCount += result.emitted;
		fetchedTotal += result.fetched;
		evaluatedTotal += result.evaluated;
		maxReportedTotal = Math.max(maxReportedTotal, result.reportedTotal);
		if (result.capTruncated) {
			if (createdRange) {
				missingTotal += Math.max(0, result.reportedTotal - result.fetched);
			} else {
				capTruncatedWindows += 1;
			}
		}
		if (result.incompleteResults) incompleteWindows += 1;
		if (createdRange && result.incompleteResults) {
			owed.push(createdRange);
		}
	}
	const askedAgain = [...unread.values()].filter(
		(pull) => !pull.failedNow,
	).length;
	const readAgain = await readUnreadPulls(ctx, unread, until);
	if (missingTotal > 0) {
		// Not a SKIP_RESULT: the answer will not change, and a skip would stop the
		// server from saving this stream's position, so all would be read again.
		await ctx.progress(
			`GitHub's search shows at most ${String(PR_SEARCH_RESULT_CAP)} pull requests of one day, so ${String(missingTotal)} of yours could not be read`,
			{ stream: "pull_requests" },
		);
	}

	// The position notes what could not be read, and moves (see below). It waits
	// when the list itself is not whole, or when there is too much to note.
	const listIncomplete = capTruncatedWindows > 0 || incompleteWindows > 0;
	const holds =
		detailFailedTotal > 0 &&
		(listIncomplete || unread.size > UNREAD_PULLS_MAX);
	if (holds) {
		await ctx.emit({
			type: "SKIP_RESULT",
			stream: "pull_requests",
			reason: "pr_detail_fetch_failed",
			message: `Could not read the details of ${String(detailFailedTotal)} pull request(s). Existing detailed records are kept; the next sync will try again.`,
			diagnostics: {
				detail_failed: detailFailedTotal,
				total_emitted: emittedCount,
				total_seen: fetchedTotal,
			},
		});
	}
	// Not a SKIP_RESULT: the answer will not change, and a skip would stop the
	// server from saving this stream's position, so all would be read every time.
	if (refusedTotal > 0) {
		await ctx.progress(
			`GitHub did not let us open ${String(refusedTotal)} of your pull requests. What an earlier sync saved of ${refusedTotal === 1 ? "it" : "them"} stays as it is`,
			{ stream: "pull_requests" },
		);
	}
	// Terminal-gap evidence: a window whose reported total exceeded the search
	// cap could not be fully drained, so the oldest PRs in that window were never
	// emitted. One bounded summary per run (counts only — no PR identifiers). The
	// runtime forwards this to the run's known_gap so the projection is honestly
	// incomplete rather than silently truncated.
	if (incompleteWindows > 0) {
		await ctx.emit({
			type: "SKIP_RESULT",
			stream: "pull_requests",
			reason: "pr_search_incomplete_results",
			message: "GitHub reported an incomplete pull-request search. Available records were kept; the next sync can retry.",
			diagnostics: { incomplete_windows: incompleteWindows },
			recovery_hint: { action: "retry_by_runtime", retryable: true },
		});
	}
	if (capTruncatedWindows > 0) {
		const message =
			`${String(capTruncatedWindows)} search window(s) reported more than ${String(PR_SEARCH_RESULT_CAP)} ` +
			"pull requests; GitHub's search API caps results so the oldest in those windows could not be collected";
		await ctx.emit({
			type: "SKIP_RESULT",
			stream: "pull_requests",
			reason: "pr_search_cap_truncated",
			message,
			diagnostics: {
				cap_truncated_windows: capTruncatedWindows,
				result_cap: PR_SEARCH_RESULT_CAP,
				max_reported_total: maxReportedTotal,
			},
			recovery_hint: { action: "retry_by_runtime", retryable: true },
		});
		throw createConnectorFailure("github_pagination_gap", message, {
			retryable: true,
		});
	}
	if (incompleteWindows > 0) {
		// The incomplete-list notice above is the result for this stream.
		// Keep the saved position and allow unrelated collectors to run.
		return;
	}

	// Declare the enumerated inventory as `considered` ONLY when every window
	// drained fully. A cap-truncated window could not see its oldest results, so
	// the run's true denominator is unknowable — leave `considered` unknown and
	// let the `pr_search_cap_truncated` terminal-gap above carry the incompleteness
	// honestly rather than under-reporting a denominator that looks complete.
	// `evaluatedTotal` (not `fetchedTotal`) excludes any page tail past a `since`
	// stop match that the loop never visited (see `emitPullRequestPage`); every
	// evaluated PR counts toward the read boundary, not necessarily detail
	// coverage. `covered` leaves out failed and refused detail reads.
	// `missingTotal` is what GitHub counts on a day above the cap and never shows.
	const considered = evaluatedTotal + missingTotal + askedAgain;
	const covered =
		evaluatedTotal - refusedTotal - detailFailedTotal + readAgain;
	if (!holds && unread.size > 0) {
		const messages = notedMissing({
			ctx,
			stream: "pull_requests",
			reason: "github_details_deferred",
			message: `GitHub did not give the details of ${String(unread.size)} of your pull requests. The next sync asks for ${unread.size === 1 ? "it" : "them"} again`,
			considered,
			covered,
			notedInState: true,
		});
		for (const message of messages) await ctx.emit(message);
	} else if (capTruncatedWindows === 0) {
		await declareListConsidered(ctx, "pull_requests", considered, covered);
	}
	// What changed since a read over several syncs began may be in a window that
	// was read before the change, so the next sync asks from that time on.
	if (resume && latestUpdated && laterIso(latestUpdated, started) !== started) {
		latestUpdated = started;
	}
	await ctx.emit({
		type: "STATE",
		stream: "pull_requests",
		cursor: holds
			? ((ctx.savedBefore ?? ctx.state).pull_requests ?? { last_updated_at: null, ...plan.finished })
			: {
					last_updated_at: latestUpdated || null,
					...plan.finished,
					...unreadPullsNote(account, unread),
				},
	});
}

/**
 * Resolve the search windows to drain. Incremental runs (a `since` bound is
 * present) return a single unwindowed query (`[undefined]`); the updated-since
 * set is rarely over the cap. A full resync returns one `created:` window per
 * year from now back to the account-creation year so each stays under the cap.
 * `now`/`accountCreatedAt` are explicit so the windowing is testable without
 * wall-clock dependence.
 */
export function resolvePrSearchWindows(
	sinceParam: string | null,
	accountCreatedAt: string | null | undefined,
	now: Date = new Date(),
): Array<{ from: string; to: string } | undefined> {
	if (sinceParam) {
		return [undefined];
	}
	const currentYear = now.getUTCFullYear();
	const floorYear = isoYear(accountCreatedAt) ?? currentYear;
	return prCreatedWindows(currentYear, floorYear);
}

async function emitGistsPage(
	ctx: StreamCtx,
	items: GitHubGist[],
	until: string | null,
	latestIn: string | null | undefined,
): Promise<string | null | undefined> {
	let latest = latestIn;
	for (const g of items) {
		if (isAtOrAfterUntil(g.created_at, until)) {
			continue;
		}
		await ctx.emitRecord("gists", gistRecord(g));
		latest = cursorBeforeUntil(laterIso(latest, g.updated_at), until, latest);
	}
	return latest;
}

/**
 * GitHub.com's public events timeline returns at most 300 events from the
 * past 30 days; older history is not available from GitHub to any caller.
 * This limit is stated honestly in the manifest description, not silently
 * truncated. An event can appear up to six hours after it happened, behind
 * events that were already read, so every run reads all pages. Events keep
 * their ids, and the server ignores a record that it already has.
 * https://docs.github.com/en/rest/activity/events
 */
const GITHUB_EVENTS_MAX_PAGES = 3;
const GITHUB_EVENTS_PER_PAGE = 100;

export async function collectEvents(ctx: StreamCtx): Promise<void> {
	await ctx.progress("Fetching activity events", {
		stream: "events",
		phase: "start",
	});
	const { data: me } = await gh<GitHubUser>(ctx, "/user");
	let droppedTotal = 0;
	let totalSeen = 0;
	for (let pageIndex = 0; pageIndex < GITHUB_EVENTS_MAX_PAGES; pageIndex += 1) {
		const pageExtra = {
			stream: "events",
			phase: "fetch",
			page_index: pageIndex,
			total_seen: totalSeen,
			cursor_present: pageIndex > 0,
		};
		await ctx.progress("Fetching GitHub events page", pageExtra);
		const { data } = await gh<unknown>(
			ctx,
			`/users/${me.login}/events/public?per_page=${String(GITHUB_EVENTS_PER_PAGE)}&page=${String(pageIndex + 1)}`,
			{},
			pageExtra,
		);
		const items = parseGithubListResponse<GitHubEvent>(data, "events");
		totalSeen += items.length;
		await ctx.progress("Fetched GitHub events page", {
			stream: "events",
			phase: "page",
			page_index: pageIndex,
			item_count: items.length,
			total_seen: totalSeen,
		});
		const records = items.flatMap((event) => {
			const rec = eventRecord(event);
			return rec ? [rec] : [];
		});
		await Promise.all(records.map((rec) => ctx.emitRecord("events", rec)));
		droppedTotal += items.length - records.length;
		// GitHub can fill a page only in part before the last one.
		if (items.length === 0) break;
	}
	if (droppedTotal > 0) {
		// Not a SKIP_RESULT: the event stays as it is, and a skip would stop the
		// server from saving this stream's position while GitHub lists it.
		await ctx.progress(
			`GitHub gave ${String(droppedTotal)} activity ${droppedTotal === 1 ? "event" : "events"} without the details we need to save ${droppedTotal === 1 ? "it" : "them"}`,
			{ stream: "events" },
		);
	}
	// The provider's own window is the honest boundary here (there is no
	// larger inventory to compare against — everything older than 30 days is
	// unavailable to any caller, not just this connector), so a full walk of the
	// window can declare `considered` against what was actually enumerated.
	await declareListConsidered(
		ctx,
		"events",
		totalSeen,
		totalSeen - droppedTotal,
	);
	await ctx.emit({
		type: "STATE",
		stream: "events",
		cursor: { fetched_at: nowIso() },
	});
}

const CONTRIBUTIONS_QUERY = `
query($login: String!, $from: DateTime!, $to: DateTime!) {
  user(login: $login) {
    contributionsCollection(from: $from, to: $to) {
      contributionCalendar {
        weeks {
          contributionDays {
            date
            contributionCount
          }
        }
      }
    }
  }
}`;

/**
 * GitHub's `contributionsCollection` accepts at most a one-year `from`/`to`
 * window per call. A full resync (no stored cursor) walks back to the
 * account's creation year, one calendar-year window per request, newest
 * first — mirroring `resolvePrSearchWindows`'s per-year partitioning for the
 * same reason (a provider-side window cap, not a search-result cap here, but
 * the same "one window per calendar year" shape applies). The newest window
 * ends now, and `sinceDate` clips the oldest one.
 */
export function resolveContributionWindows(
	sinceDate: string | null,
	accountCreatedAt: string | null | undefined,
	now: Date = new Date(),
): Array<{ from: string; to: string }> {
	const currentYear = now.getUTCFullYear();
	const floor =
		sinceDate ?? `${String(isoYear(accountCreatedAt) ?? currentYear)}-01-01`;
	const floorYear = Math.min(isoYear(floor) ?? currentYear, currentYear);
	return prCreatedWindows(currentYear, floorYear).map(
		({ from, to }, index) => ({
			from: `${from < floor ? floor : from}T00:00:00Z`,
			to: index === 0 ? now.toISOString() : `${to}T23:59:59Z`,
		}),
	);
}

/**
 * How far back a day's count is still read again. GitHub counts a commit on
 * its own day, but only once it reaches the default branch, so merging a
 * branch raises the counts of the days it was written on.
 */
const CONTRIBUTION_REREAD_DAYS = 365;

function daysBefore(date: string, days: number): string {
	return new Date(Date.parse(date) - days * 86_400_000)
		.toISOString()
		.slice(0, 10);
}

export async function collectContributions(ctx: StreamCtx): Promise<void> {
	await ctx.progress("Fetching contribution history", {
		stream: "contributions",
		phase: "start",
	});
	const req = ctx.requested.get("contributions");
	const plan = await planStream(ctx, "contributions", "date");
	const now = new Date();
	const priorDate = plan.prior?.last_date;
	const rereadFrom = priorDate
		? daysBefore(priorDate, CONTRIBUTION_REREAD_DAYS)
		: null;
	const rawSince = req?.time_range?.since;
	const parsedSince = rawSince ? Date.parse(rawSince) : Number.NaN;
	const startDay = Number.isNaN(parsedSince)
		? null
		: new Date(parsedSince).toISOString().slice(0, 10);
	const sinceDate =
		startDay && rereadFrom && startDay < rereadFrom
			? rereadFrom
			: (startDay ?? rereadFrom);

	const { data: me } = await gh<GitHubUser>(ctx, "/user");
	const userId = String(me.id);
	const windows = resolveContributionWindows(sinceDate, me.created_at, now);

	const changes = openFingerprintCursor(ctx.state.contributions);
	let latestDate: string | null | undefined = priorDate;
	const readDates = new Set<string>();
	for (const window of windows) {
		const pageExtra = {
			stream: "contributions",
			phase: "fetch",
			cursor_present: Boolean(sinceDate),
		};
		await ctx.progress("Fetching GitHub contributions window", pageExtra);
		const response = await ghGraphQl<GitHubGraphQlResponse>(
			ctx,
			CONTRIBUTIONS_QUERY,
			{ login: me.login, from: window.from, to: window.to },
			pageExtra,
		);
		const days = flattenContributionDays(
			response.data?.user?.contributionsCollection,
		);
		const fromDay = window.from.slice(0, 10);
		const toDay = window.to.slice(0, 10);
		for (const day of days) {
			// The calendar comes in whole weeks, so it can spill over the window.
			if (day.date < fromDay || day.date > toDay || readDates.has(day.date)) {
				continue;
			}
			const rec = contributionDayRecord(userId, day.date, day.count);
			if (ctx.isRecordSelected?.("contributions", rec) === false) continue;
			readDates.add(day.date);
			if (changes.shouldEmit(rec)) {
				await ctx.emitRecord("contributions", rec);
			}
			latestDate = laterIso(latestDate, day.date);
		}
	}
	await declareListConsidered(
		ctx,
		"contributions",
		readDates.size,
		readDates.size,
	);
	const keepFrom = latestDate
		? daysBefore(latestDate, CONTRIBUTION_REREAD_DAYS)
		: "";
	await ctx.emit({
		type: "STATE",
		stream: "contributions",
		cursor: {
			last_date: latestDate || null,
			// Only the days the next run reads again.
			fingerprints: Object.fromEntries(
				Object.entries(changes.toState()).filter(
					([id]) => id.slice(-"YYYY-MM-DD".length) >= keepFrom,
				),
			),
			...plan.finished,
		},
	});
}

const PINNED_ITEMS_QUERY = `
query($login: String!) {
  user(login: $login) {
    pinnedItems(first: 6, types: [REPOSITORY]) {
      nodes {
        ... on Repository {
          id
          name
          nameWithOwner
          description
          url
          stargazerCount
          forkCount
          languages(first: 100) {
            totalCount
            pageInfo { hasNextPage }
            nodes {
              name
            }
          }
        }
      }
    }
  }
}`;

/**
 * pinned_repositories: the user's own curated pin list (GraphQL
 * `user.pinnedItems`). Small (GitHub caps pins at 6) and fully re-fetched
 * each run — there is no upstream cursor for a pin list, and the whole
 * point is to reflect the user's CURRENT curation, not history. Modeled as
 * its own stream, not a nested array on `user`, because each pin has its
 * own identity (a repository) per CONTRACTS D3.
 */
export async function collectPinnedRepositories(ctx: StreamCtx): Promise<void> {
	await ctx.progress("Fetching pinned repositories", {
		stream: "pinned_repositories",
		phase: "start",
	});
	const { data: me } = await gh<GitHubUser>(ctx, "/user");
	const response = await ghGraphQl<GitHubGraphQlResponse>(
		ctx,
		PINNED_ITEMS_QUERY,
		{ login: me.login },
		{ stream: "pinned_repositories", phase: "fetch" },
	);
	const nodes = flattenPinnedRepositories(response.data?.user?.pinnedItems);
	let position = 0;
	let dropped = 0;
	let languageGaps = 0;
	for (const node of nodes) {
		const rec = pinnedRepositoryRecord(node, position);
		if (!rec) {
			dropped += 1;
			continue;
		}
		const count = node.languages?.totalCount;
		const languageCount = Array.isArray(rec.languages)
			? rec.languages.length
			: 0;
		if (
			node.languages?.pageInfo?.hasNextPage === true ||
			(typeof count === "number" && count > languageCount)
		) {
			languageGaps += 1;
		}
		await ctx.emitRecord("pinned_repositories", rec);
		position += 1;
	}
	if (dropped > 0) {
		await ctx.emit({
			type: "SKIP_RESULT",
			stream: "pinned_repositories",
			reason: "github_pinned_item_missing_identity",
			message: `dropped ${String(dropped)} pinned item(s) with no repository identity`,
			diagnostics: { dropped, total_seen: nodes.length },
		});
	}
	if (languageGaps > 0) {
		await ctx.emit({
			type: "SKIP_RESULT",
			stream: "pinned_repositories",
			reason: "github_pinned_languages_incomplete",
			message:
				"Some languages on your pinned GitHub repositories could not be read.",
			diagnostics: { affected_repositories: languageGaps },
		});
	}
	await declareListConsidered(
		ctx,
		"pinned_repositories",
		nodes.length,
		nodes.length - dropped - languageGaps,
	);
	await ctx.emit({
		type: "STATE",
		stream: "pinned_repositories",
		cursor: { fetched_at: nowIso() },
	});
}

/**
 * organizations: `GET /user/orgs` membership list (needs the `read:org`
 * scope declared in the manifest's credential help text). Small and fully
 * re-fetched each run — membership is current state, not history.
 */
export async function collectOrganizations(ctx: StreamCtx): Promise<void> {
	await ctx.progress("Fetching organization memberships", {
		stream: "organizations",
		phase: "start",
	});
	const walk = new ResumedGithubList(
		ctx,
		"organizations",
		"/user/orgs?per_page=100",
	);
	let path: string | null = walk.startPath;
	let pageIndex = 0;
	let totalSeen = 0;
	while (path) {
		if (!(await walk.canRead(path, pageIndex))) break;
		const pageExtra = {
			stream: "organizations",
			phase: "fetch",
			page_index: pageIndex,
			total_seen: totalSeen,
		};
		const page: GhResult<unknown> = await gh<unknown>(ctx, path, {}, pageExtra);
		const orgs = parseGithubListResponse<GitHubOrgMembership>(
			page.data,
			"organizations",
		);
		totalSeen += orgs.length;
		for (const org of orgs) {
			await ctx.emitRecord("organizations", organizationRecord(org));
		}
		path = walk.advance(
			path,
			page.nextUrl,
			orgs.map((item) => listItemId(item.id)),
		);
		pageIndex += 1;
	}
	if (await walk.checkpoint({})) return;
	await declareListConsidered(ctx, "organizations", totalSeen, totalSeen);
	await ctx.emit({
		type: "STATE",
		stream: "organizations",
		cursor: { fetched_at: nowIso() },
	});
}

export async function collectGists(ctx: StreamCtx): Promise<void> {
	await ctx.progress("Fetching gists", { stream: "gists", phase: "start" });
	const req = ctx.requested.get("gists");
	const plan = await planStream(ctx, "gists");
	const priorUpdated = plan.prior?.last_updated_at;
	const sinceParam = laterIso(req?.time_range?.since, priorUpdated);
	const until = req?.time_range?.until || null;
	let latestUpdated: string | null | undefined = priorUpdated;
	const qs = ["per_page=100"];
	if (sinceParam) {
		qs.push(`since=${encodeURIComponent(sinceParam)}`);
	}
	const walk = new ResumedGithubList(ctx, "gists", `/gists?${qs.join("&")}`);
	let path: string | null = walk.startPath;
	let pageIndex = 0;
	let totalSeen = 0;
	while (path) {
		if (!(await walk.canRead(path, pageIndex))) break;
		const pageExtra = {
			stream: "gists",
			phase: "fetch",
			page_index: pageIndex,
			total_seen: totalSeen,
			cursor_present: pageIndex > 0 || Boolean(sinceParam),
		};
		await ctx.progress("Fetching GitHub gists page", pageExtra);
		const page: GhResult<unknown> = await gh<unknown>(ctx, path, {}, pageExtra);
		const items = parseGithubListResponse<GitHubGist>(page.data, "gists");
		totalSeen += items.length;
		await ctx.progress("Fetched GitHub gists page", {
			stream: "gists",
			phase: "page",
			page_index: pageIndex,
			item_count: items.length,
			total_seen: totalSeen,
			cursor_present: Boolean(page.nextUrl),
		});
		latestUpdated = await emitGistsPage(ctx, items, until, latestUpdated);
		path = walk.advance(
			path,
			page.nextUrl,
			items.map((item) => listItemId(item.id)),
			latestUpdated,
		);
		pageIndex += 1;
	}
	if (await walk.checkpoint(plan.unfinished)) return;
	// Every gist enumerated AND evaluated in the run's boundary (full page walk,
	// nothing left unvisited); `until`-filtered gists were still accounted for
	// (see `collectIssues` for the same reasoning), so `covered` equals the same
	// count.
	await declareListConsidered(ctx, "gists", totalSeen, totalSeen);
	await ctx.emit({
		type: "STATE",
		stream: "gists",
		cursor: {
			last_updated_at: walk.finishedAt(latestUpdated) || null,
			...plan.finished,
		},
	});
}

/**
 * A full refresh reads everything again, so it does not use the saved
 * positions. The learned pace and the last known badges say nothing about what
 * was read, and stay.
 */
function stateForFullRefresh(
	state: Record<string, unknown>,
): Record<string, unknown> {
	if (!state.user) return {};
	const { fingerprints: _sent, ...user } = state.user as Record<
		string,
		unknown
	>;
	return { user };
}

export async function collectGithub(
	{
		collectionMode,
		dropsPlaceBesideNotice,
		state,
		requested,
		credentials,
		emit,
		emitRecord,
		isRecordSelected,
		progress,
		replacesLists = false,
		reportStreamFailure,
	}: CollectContext,
	governor?: ConnectorHttpGovernor,
	runBudget?: Pick<RunBudget, "shouldStop">,
): Promise<void> {
	const token =
		credentials.GITHUB_PERSONAL_ACCESS_TOKEN || credentials.GITHUB_TOKEN;
	if (!token) {
		throw new Error("github_auth_failed");
	}
	// Warm-start the adaptive rate controller from the prior run's learned
	// interval (line 1 of the seam: restore).
	const httpGovernor = governor ?? restoreGithubPacing(state);
	const ctx: StreamCtx = {
		budget: keepsPlaceOfStoppedRun({ dropsPlaceBesideNotice })
			? (runBudget ?? startRunWallClockBudget())
			: NO_RUN_LIMIT,
		token,
		state:
			collectionMode === "full_refresh" ? stateForFullRefresh(state) : state,
		savedBefore: state,
		collectionMode,
		replacesLists,
		requested,
		emit,
		emitRecord,
		isRecordSelected,
		httpGovernor,
		...(isRecordSelected ? { isRecordSelected } : {}),
		progress,
	};

	const collectors = [
		[["user", "user_stats"], collectUser],
		[["repositories"], collectRepositories],
		[["starred"], collectStarred],
		[["issues"], collectIssues],
		[["pull_requests"], collectPullRequests],
		[["gists"], collectGists],
		[["events"], collectEvents],
		[["contributions"], collectContributions],
		[["pinned_repositories"], collectPinnedRepositories],
		[["organizations"], collectOrganizations],
	] as const;
	let refused = 0;
	let firstRefusal: Error | undefined;
	await collectors.reduce(async (preceding, [streams, collect]) => {
		await preceding;
		const affected = streams.filter((stream) => requested.has(stream));
		if (!affected.length) return;
		ctx.companiesLeftOut = 0;
		try {
			await collect(ctx);
		} catch (error) {
			const refusal =
				error instanceof Error ? refusedGithubReads.get(error) : undefined;
			if (refusal) {
				firstRefusal ??= error as Error;
				refused += affected.length;
				await affected.reduce(async (reported, stream) => {
					await reported;
					await emit({
						type: "SKIP_RESULT",
						stream,
						reason: "not_available",
						message: `GitHub did not let this token read ${stream}.${
							refusal.acceptedAccess
								? ` The token needs one of these accesses: ${refusal.acceptedAccess}`
								: ""
						}`,
						diagnostics: { http_status: refusal.status },
						recovery_hint: {
							action: "manual_action_required",
							retryable: false,
						},
					});
				}, Promise.resolve());
				return;
			}
			// A failed sync loses every place saved in it. So a later list that
			// another sync can still read ends alone, and the list with the saved
			// place goes on next time.
			const endsAlone = ctx.pausedAtPlace && isWorthAnotherTry(error);
			if (
				!endsAlone &&
				!(error instanceof Error && unreadGithubResponses.has(error))
			)
				throw error;
			await affected.reduce(async (reported, stream) => {
				await reported;
				const message = `Could not finish reading GitHub ${stream}`;
				if (reportStreamFailure) {
					await reportStreamFailure(stream, message, { retryable: true });
				} else {
					await emit({
						type: "SKIP_RESULT",
						stream,
						reason: "stream_collection_failed",
						message,
						recovery_hint: { action: "retry_by_runtime", retryable: true },
					});
				}
			}, Promise.resolve());
		}
	}, Promise.resolve());

	// A token that may read nothing that was asked for is a failed sync.
	if (firstRefusal && refused === requested.size) throw firstRefusal;

	// Surface the controller's live rate to the operator (legibility) using the
	// shared helper — a connector author never hand-rolls rate observability.
	const collectionRate = buildCollectionRateProgress(httpGovernor);
	if (collectionRate) {
		console.error("[github-debug] collection rate", collectionRate);
	}
	// Persist the FINAL learned interval so the next run warm-starts from it.
	// It rides the already-declared `user` stream cursor (re-emitted here,
	// last-write-wins, merged with the fingerprint cursor collectUser built).
	// Skipped when `user` was not collected — warm-start simply does not
	// persist this run rather than emitting a STATE for an undeclared stream.
	const pacingFields = buildPacingStateFields(httpGovernor);
	if (ctx.userCursor && Object.keys(pacingFields).length > 0) {
		await emit({
			type: "STATE",
			stream: "user",
			cursor: { ...ctx.userCursor, ...pacingFields },
		});
	}
}

if (isMainModule(import.meta.url)) {
	runConnector({
		name: "github",
		retryablePattern: GITHUB_RETRYABLE_PATTERN,
		validateRecord,
		// GITHUB_TOKEN is the universal GitHub-CI env var; accept it as a fallback.
		auth: {
			kind: "env",
			required: [["GITHUB_PERSONAL_ACCESS_TOKEN", "GITHUB_TOKEN"]],
		},
		collect: (ctx) => collectGithub(ctx),
	});
}
