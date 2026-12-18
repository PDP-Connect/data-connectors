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
 *   - repositories via `since` + updated_at (by pushed_at)
 *   - starred via starred_at
 *   - issues via `since` + updated_at
 *   - pull_requests via updated_at (search ordered desc)
 *   - gists via `since` + updated_at
 *   - events via created_at (emit-side skip; the Events API has no `since`
 *     param). GitHub.com's public events timeline returns at most 300
 *     events from the past 30 days; older history is not available from
 *     GitHub to any caller, not a connector gap.
 *   - contributions via date (daily counts, GraphQL `contributionsCollection`)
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
 * no auth). `null` when that fetch fails or returns a non-2xx status; `[]`
 * when the page was read and has zero badges — the two are deliberately
 * distinguished, never conflated.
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
import { RetryBudget } from "../../packages/polyfill-connectors/src/provider-budget.ts";
import { githubPacingProfile } from "../../packages/polyfill-connectors/src/provider-profile.ts";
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
	await spaceSearchRequest(ctx, path);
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
				const response = {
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
		const error = new Error(
			`github_http_${String(raw.status)}: ${raw.body.slice(0, 200)}`,
		);
		throw raw.status >= 500 && raw.status < 600
			? unreadGithubResponse(error)
			: error;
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
 * token) followed by the pure `parseAchievementsHtml`. Returns `null` (not
 * `[]`) on a non-2xx response or a request failure — distinguishes "the page
 * was not read" from "the page was read and has zero badges" per the
 * nullable-enrichment contract on `userSchema.achievements`.
 */
async function fetchProfileAchievements(
	login: string,
): Promise<GitHubAchievement[] | null> {
	let res: Response;
	try {
		res = await fetch(`${GITHUB_WEB_ORIGIN}/${encodeURIComponent(login)}`, {
			headers: { "User-Agent": USER_AGENT },
		});
	} catch {
		return null;
	}
	if (!res.ok) {
		return null;
	}
	const html = await res.text();
	return parseAchievementsHtml(html);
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
				const response = {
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
		const error = new Error(
			`github_http_${String(raw.status)}: ${raw.body.slice(0, 200)}`,
		);
		throw raw.status >= 500 && raw.status < 600
			? unreadGithubResponse(error)
			: error;
	}
	const parsed = parseGithubJson<GitHubGraphQlResponse>(raw.body);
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
	emit: (
		msg:
			| { type: "STATE"; stream: string; cursor: unknown }
			| Extract<EmittedMessage, { type: "SKIP_RESULT" }>
			| Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }>,
	) => Promise<void>;
	emitRecord: (stream: string, data: Record<string, unknown>) => Promise<void>;
	httpGovernor: ConnectorHttpGovernor;
	progress: (message: string, extra?: ProgressExtra) => Promise<void>;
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
	/** Wall-clock ms of this run's last `/search/*` request (search pacing). */
	lastSearchAt?: number;
}

// GitHub allows 30 search requests a minute, half the governor's ceiling.
let searchMinIntervalMs = 2000;

/** Test-only: zero the search spacing so tests do not sleep. */
export function __setSearchMinIntervalMs(ms: number): void {
	searchMinIntervalMs = ms;
}

async function spaceSearchRequest(ctx: StreamCtx, path: string): Promise<void> {
	if (!path.startsWith("/search/")) {
		return;
	}
	const wait = (ctx.lastSearchAt ?? 0) + searchMinIntervalMs - Date.now();
	if (wait > 0) {
		await new Promise<void>((resolve) => setTimeout(resolve, wait));
	}
	ctx.lastSearchAt = Date.now();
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

async function guardGithubPagination(
	ctx: StreamCtx,
	stream: string,
	path: string,
	pageIndex: number,
	visitedPaths: Set<string>,
): Promise<void> {
	if (pageIndex >= maxGithubListPages) {
		await failGithubPagination(ctx, stream, "page_cap", pageIndex);
	}
	if (visitedPaths.has(path)) {
		await failGithubPagination(ctx, stream, "repeated_next", pageIndex);
	}
	visitedPaths.add(path);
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
		const achievements = await fetchProfileAchievements(u.login);
		const entityRec = { ...userRecord(u), achievements };
		const userFpCursor = openFingerprintCursor(ctx.state.user, {
			excludeFromFingerprint: [],
		});
		if (userFpCursor.shouldEmit(entityRec)) {
			await ctx.emitRecord("user", entityRec);
		}
		const userCursor: Record<string, unknown> = {
			fetched_at: nowIso(),
			fingerprints: userFpCursor.toState(),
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

interface ReposPageResult {
	/** Items this page the loop actually inspected (walked up to and including
	 *  a stop match). Items after a stop match within the same page are never
	 *  visited, so they must not count toward `considered`. */
	evaluated: number;
	latest: string | null | undefined;
	stop: boolean;
}

async function emitRepositoriesPage(
	ctx: StreamCtx,
	items: GitHubRepo[],
	priorPushed: string | undefined,
	latestIn: string | null | undefined,
): Promise<ReposPageResult> {
	let latest = latestIn;
	let evaluated = 0;
	for (const r of items) {
		evaluated += 1;
		if (priorPushed && r.pushed_at && r.pushed_at <= priorPushed) {
			return { evaluated, latest, stop: true };
		}
		await ctx.emitRecord("repositories", repoRecord(r));
		latest = cursorBeforeUntil(
			laterIso(latest, r.pushed_at),
			streamUntil(ctx, "repositories"),
			latest,
		);
	}
	return { evaluated, latest, stop: false };
}

export async function collectRepositories(ctx: StreamCtx): Promise<void> {
	await ctx.progress("Fetching repositories", {
		stream: "repositories",
		phase: "start",
	});
	let path: string | null =
		"/user/repos?per_page=100&sort=pushed&direction=desc";
	const repoState = ctx.state.repositories as
		| { last_pushed_at?: string }
		| undefined;
	const priorPushed = repoState?.last_pushed_at;
	let latestPushed: string | null | undefined = priorPushed;
	let stop = false;
	let pageIndex = 0;
	let totalSeen = 0;
	const visitedPaths = new Set<string>();
	// Items the loop actually evaluated against the incremental cursor, summed
	// across pages. This is the honest `considered` denominator: it excludes any
	// page tail past an early stop match, which the loop never visits (see
	// `emitRepositoriesPage`). Every evaluated item is either emitted (new) or
	// is itself the stop match confirming the boundary was reached, so
	// `covered === evaluated` — nothing evaluated is ever silently dropped.
	let totalEvaluated = 0;
	while (path && !stop) {
		await guardGithubPagination(
			ctx,
			"repositories",
			path,
			pageIndex,
			visitedPaths,
		);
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
		const result = await emitRepositoriesPage(
			ctx,
			items,
			priorPushed,
			latestPushed,
		);
		latestPushed = result.latest;
		({ stop } = result);
		totalEvaluated += result.evaluated;
		path = page.nextUrl;
		pageIndex += 1;
	}
	// The run evaluated `totalEvaluated` repositories against the incremental
	// cursor within its boundary. Declare that as `considered`; every evaluated
	// item was either emitted (new) or is the stop match confirming the rest of
	// the boundary is unchanged, so `covered` equals the same count. This proves
	// a zero-changed steady-state run `complete` rather than leaving it to the
	// strategy's checkpoint-only fallback.
	await declareListConsidered(
		ctx,
		"repositories",
		totalEvaluated,
		totalEvaluated,
	);
	await ctx.emit({
		type: "STATE",
		stream: "repositories",
		cursor: { last_pushed_at: latestPushed || priorPushed || null },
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
	priorStarred: string | undefined,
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
	const starredState = ctx.state.starred as
		| { last_starred_at?: string }
		| undefined;
	const priorStarred = starredState?.last_starred_at;
	let latestStarred: string | null | undefined = priorStarred;
	let path: string | null =
		"/user/starred?per_page=100&sort=created&direction=desc";
	let stop = false;
	let pageIndex = 0;
	let totalSeen = 0;
	let droppedTotal = 0;
	// Entries the loop actually evaluated against the incremental cursor, summed
	// across pages — excludes any page tail past an early stop match (see
	// `emitStarredPage`). The honest `considered` denominator.
	let totalEvaluated = 0;
	const visitedPaths = new Set<string>();
	while (path && !stop) {
		await guardGithubPagination(ctx, "starred", path, pageIndex, visitedPaths);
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
			priorStarred,
			latestStarred,
		);
		latestStarred = result.latest;
		({ stop } = result);
		droppedTotal += result.dropped;
		totalEvaluated += result.evaluated;
		path = page.nextUrl;
		pageIndex += 1;
	}
	// Stream-level skip evidence: a run that silently drops malformed/unavailable
	// starred entries must not look complete. One bounded summary per run (count
	// only — there is nothing to identify; `repo` was absent). No per-item flood.
	if (droppedTotal > 0) {
		await ctx.emit({
			type: "SKIP_RESULT",
			stream: "starred",
			reason: "starred_entry_missing_repo",
			message: `dropped ${String(droppedTotal)} starred entr${droppedTotal === 1 ? "y" : "ies"} with no repo object (repo deleted or made private since starring)`,
			diagnostics: { dropped: droppedTotal, total_seen: totalSeen },
		});
	}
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
		cursor: { last_starred_at: latestStarred || priorStarred || null },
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

/** Bump to force every account through one more full read of issues and PRs. */
const FULL_READ_VERSION = 1;

interface AuthoredSearchState {
	full_read_v?: number;
	last_updated_at?: string;
}

/**
 * True once a full (cursor-free) read of the stream has finished. State from
 * before the marker existed may have been written by a read bounded to recent
 * activity, so it cannot vouch for older history.
 */
function fullReadDone(state: AuthoredSearchState | undefined): boolean {
	return state?.full_read_v === FULL_READ_VERSION;
}

/**
 * The STATE cursor for issues and pull requests. A read bounded by a scope
 * `time_range.since` did not cover history, so it must not stamp the full-read
 * marker: it carries the prior marker and legacy cursor forward unchanged.
 */
function authoredCursor(
	state: AuthoredSearchState | undefined,
	latest: string | null | undefined,
	priorUpdated: string | undefined,
	scopeSince: string | undefined,
): Record<string, unknown> {
	if (scopeSince) {
		// A scope since newer than the stored cursor leaves a gap between them,
		// so the cursor must not move past it. At or before the cursor, the read
		// covered everything after the cursor and may advance it.
		const stored = state?.last_updated_at;
		const covered =
			fullReadDone(state) &&
			Boolean(stored) &&
			Date.parse(scopeSince) <= Date.parse(stored ?? "");
		return {
			last_updated_at:
				(covered ? latest || priorUpdated : null) || stored || null,
			...(state?.full_read_v === undefined
				? {}
				: { full_read_v: state.full_read_v }),
		};
	}
	return {
		last_updated_at: latest || priorUpdated || null,
		full_read_v: FULL_READ_VERSION,
	};
}

/**
 * Emit one page of issues found by `/search/issues` that `/issues` did not
 * already return. `seen` carries the ids emitted so far this run.
 */
async function emitSearchedIssuesPage(
	ctx: StreamCtx,
	seen: Set<string>,
	items: GitHubIssue[],
	sinceParam: string | null,
	until: string | null,
	latestIn: string | null | undefined,
): Promise<PrPageResult> {
	let latest = latestIn;
	let emitted = 0;
	let evaluated = 0;
	for (const it of items) {
		if (isBeforeSince(it.updated_at, sinceParam)) {
			return { detailFailed: 0, emitted, evaluated, latest, stop: true };
		}
		const id = String(it.id);
		if (seen.has(id)) {
			continue;
		}
		evaluated += 1;
		if (isAtOrAfterUntil(it.created_at, until)) {
			continue;
		}
		seen.add(id);
		await ctx.emitRecord("issues", issueRecord(it));
		emitted += 1;
		latest = cursorBeforeUntil(laterIso(latest, it.updated_at), until, latest);
	}
	return { detailFailed: 0, emitted, evaluated, latest, stop: false };
}

export async function collectIssues(ctx: StreamCtx): Promise<void> {
	await ctx.progress("Fetching issues", { stream: "issues", phase: "start" });
	const req = ctx.requested.get("issues");
	const issuesState = ctx.state.issues as AuthoredSearchState | undefined;
	// Until one full read has finished, a stored cursor must not shrink the read.
	const priorUpdated = fullReadDone(issuesState)
		? issuesState?.last_updated_at
		: undefined;
	// Prefer explicit scope time_range.since over stored cursor (narrower wins).
	const explicitSince = req?.time_range?.since;
	const sinceParam = explicitSince || priorUpdated || null;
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
		// being excluded forever. An explicit time_range window is not moved.
		const cursorMs = Date.parse(sinceParam);
		const querySince =
			explicitSince || !Number.isFinite(cursorMs)
				? sinceParam
				: new Date(cursorMs - 1000).toISOString().replace(/\.000Z$/, "Z");
		qs.push(`since=${encodeURIComponent(querySince)}`);
	}
	let path: string | null = `/issues?${qs.join("&")}`;
	let pageIndex = 0;
	let totalSeen = 0;
	const seen = new Set<string>();
	const visitedPaths = new Set<string>();
	while (path) {
		await guardGithubPagination(ctx, "issues", path, pageIndex, visitedPaths);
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
		await ctx.progress("Fetched GitHub issues page", {
			stream: "issues",
			phase: "page",
			page_index: pageIndex,
			item_count: items.length,
			total_seen: totalSeen,
			cursor_present: Boolean(page.nextUrl),
		});
		for (const it of items) {
			seen.add(String(it.id));
		}
		latestUpdated = await emitIssuesPage(ctx, items, until, latestUpdated);
		path = page.nextUrl;
		pageIndex += 1;
	}

	// `/issues` covers only repositories the owner owns, belongs to or is a
	// member of. Issues the owner opened in anyone else's repository come from
	// the search API, split by date until each part fits under its result cap.
	const { data: me } = await gh<GitHubUser>(ctx, "/user");
	const searched = await drainSearchWindows(
		ctx,
		{
			kind: "issue",
			label: "authored issues",
			stream: "issues",
			emitPage: (items, since, untilParam, latest) =>
				emitSearchedIssuesPage(ctx, seen, items, since, untilParam, latest),
		},
		me.login,
		{
			roots: resolvePrSearchWindows(sinceParam, me.created_at),
			sinceParam,
			until,
		},
		latestUpdated,
	);
	latestUpdated = searched.latest;
	if (searched.capTruncatedWindows > 0) {
		await failSearchCapGap(
			ctx,
			"issues",
			"issue_search_cap_truncated",
			"issues",
			searched,
		);
	}
	// `totalSeen` is every issue `/issues` enumerated and evaluated in its
	// `[since, until]` boundary (every fetched page is walked in full by
	// `emitIssuesPage`, so nothing is left unvisited); `searched.evaluated` adds
	// the authored issues only search returned. `until`-filtered items are
	// considered-but-not-emitted — but the run DID make an accounting decision for
	// every one of them (emit, or correctly exclude as outside the requested
	// window), so `covered` equals the same count. A steady-state run (nothing
	// new since the cursor, no `until`) reads `complete`.
	const considered = totalSeen + searched.evaluated;
	await declareListConsidered(ctx, "issues", considered, considered);
	await ctx.emit({
		type: "STATE",
		stream: "issues",
		cursor: authoredCursor(
			issuesState,
			latestUpdated,
			priorUpdated,
			explicitSince,
		),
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
const PR_ERROR_BUBBLE_PATTERN =
	/rate(?:_| )limit(?:ed)?|auth_failed|ECONN|fetch failed|retryable status [45]\d\d\b/i;

// A single search window that still reports more than this many total results
// cannot be fully drained (the API stops at ~1000). We treat any window whose
// reported total exceeds this as cap-truncated and surface it as a gap.
const PR_SEARCH_RESULT_CAP = 1000;

function parsePrSearchResponse(data: unknown): {
	items: GitHubIssue[];
	total_count: number;
} {
	if (!data || typeof data !== "object") {
		throw malformedGithubResponse(
			"GitHub pull-request search returned a malformed 200 response; collection is incomplete",
		);
	}
	const { items, total_count: totalCount } = data as {
		items?: unknown;
		total_count?: unknown;
	};
	if (!(Array.isArray(items) && Number.isInteger(totalCount))) {
		throw malformedGithubResponse(
			"GitHub pull-request search returned a malformed 200 response; collection is incomplete",
		);
	}
	const count = totalCount as number;
	if (count < 0 || count < items.length || (count > 0 && items.length === 0)) {
		throw malformedGithubResponse(
			"GitHub pull-request search returned a malformed 200 response; collection is incomplete",
		);
	}
	return { items: items as GitHubIssue[], total_count: count };
}

interface PullDetailResult {
	detail: GitHubPullDetail | null;
	/** True when the detail fetch failed (non-fatally), so the emitted PR record
	 *  is degraded to search-summary fields only (merged_at, commits, diff stats,
	 *  reviewers absent). False when there was simply no detail to fetch. */
	detailFailed: boolean;
}

async function fetchPullDetail(
	ctx: StreamCtx,
	repoFull: string | null,
	number: number | undefined,
): Promise<PullDetailResult> {
	if (!(repoFull && number !== undefined)) {
		return { detail: null, detailFailed: false };
	}
	try {
		const r = await gh<GitHubPullDetail>(
			ctx,
			`/repos/${repoFull}/pulls/${String(number)}`,
		);
		return { detail: r.data, detailFailed: false };
	} catch (e) {
		// Non-fatal: emit what we have from search. Rate-limit errors
		// bubble up from gh() and abort the whole run (retryable).
		const msg = e instanceof Error ? e.message : String(e);
		if (PR_ERROR_BUBBLE_PATTERN.test(msg)) {
			throw e;
		}
		return { detail: null, detailFailed: true };
	}
}

type SearchKind = "pr" | "issue";
type SearchField = "created" | "updated";

/** Inclusive search range: `YYYY-MM-DD` dates or `YYYY-MM-DDTHH:MM:SSZ` times. */
interface SearchWindow {
	from: string;
	to: string;
}

interface SearchPathOptions {
	/** Which date the window constrains. `created` is immutable (each item sits
	 *  in exactly one window); `updated` is used by incremental runs. */
	field?: SearchField;
	sinceParam?: string | null;
	window?: SearchWindow;
}

function buildSearchPath(
	login: string,
	kind: SearchKind,
	options: SearchPathOptions = {},
): string {
	const { sinceParam = null, window, field = "created" } = options;
	const qParts = [`type:${kind}`, `author:${login}`];
	if (window) {
		qParts.push(`${field}:${window.from}..${window.to}`);
	} else if (sinceParam) {
		// Search API date-precision; strict `since` still applied per-item.
		qParts.push(`updated:>=${new Date(sinceParam).toISOString().slice(0, 10)}`);
	}
	const q = encodeURIComponent(qParts.join(" "));
	return `/search/issues?q=${q}&sort=updated&order=desc&per_page=100`;
}

const DATE_ONLY_LENGTH = 10;

function windowBoundsMs(window: SearchWindow): [number, number] {
	const fromMs = Date.parse(
		window.from.length === DATE_ONLY_LENGTH
			? `${window.from}T00:00:00Z`
			: window.from,
	);
	const toMs = Date.parse(
		window.to.length === DATE_ONLY_LENGTH
			? `${window.to}T23:59:59Z`
			: window.to,
	);
	return [fromMs, toMs];
}

function isoSeconds(ms: number): string {
	return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * Split a window into two halves that together cover it exactly (second
 * resolution, inclusive ends). Returns null for a one-second window, which
 * cannot be split further. Year, month and day windows halve down to
 * full-timestamp ranges, so the result is always finer than the input.
 */
export function bisectSearchWindow(
	window: SearchWindow,
): [SearchWindow, SearchWindow] | null {
	const [fromMs, toMs] = windowBoundsMs(window);
	if (
		!(Number.isFinite(fromMs) && Number.isFinite(toMs)) ||
		toMs - fromMs < 1000
	) {
		return null;
	}
	const midMs = fromMs + Math.floor((toMs - fromMs) / 2000) * 1000;
	return [
		{ from: isoSeconds(fromMs), to: isoSeconds(midMs) },
		{ from: isoSeconds(midMs + 1000), to: isoSeconds(toMs) },
	];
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

/** Year of an ISO timestamp, or null when absent/unparseable. */
export function isoYear(iso: string | null | undefined): number | null {
	if (!iso) {
		return null;
	}
	const year = Number.parseInt(iso.slice(0, 4), 10);
	return Number.isInteger(year) && year > 0 ? year : null;
}

interface PrPageResult {
	/** PRs emitted with degraded detail because the per-PR detail fetch failed. */
	detailFailed: number;
	/** PR records actually emitted after since/until filters. */
	emitted: number;
	/** Items this page the loop actually inspected (walked up to and including
	 *  a `since` stop match). Items after a stop match within the same page are
	 *  never visited, so they must not count toward `considered`. */
	evaluated: number;
	latest: string | null | undefined;
	stop: boolean;
}

interface PrWindowResult {
	/** True when this window's reported total exceeded the search cap and it
	 *  could not be split further (a gap). */
	capTruncated: boolean;
	detailFailed: number;
	emitted: number;
	/** Items across this window's pages the loop actually evaluated (see
	 *  `PrPageResult.evaluated`) — excludes any page tail past a `since` stop. */
	evaluated: number;
	/** Raw search hits seen across this window's pages (before since/until filters). */
	fetched: number;
	latest: string | null | undefined;
	/** True when the first page reported a total at or above the search cap and
	 *  nothing was emitted: the caller must split the window and drain the parts. */
	overflow: boolean;
	/** Highest reported total_count seen for this window (for gap diagnostics). */
	reportedTotal: number;
}

interface PrItemResult {
	detailFailed: boolean;
	latest: string | null | undefined;
}

async function emitPullRequestItem(
	ctx: StreamCtx,
	it: GitHubIssue,
	latestIn: string | null | undefined,
): Promise<PrItemResult> {
	const repoFull = repoFullFromUrl(it.repository_url);
	// Fetch PR detail for fields not in search summary.
	const { detail, detailFailed } = await fetchPullDetail(
		ctx,
		repoFull,
		it.number,
	);
	// Streaming is intentional: a later fatal detail/page failure retains this
	// already-emitted idempotent record. The collector withholds coverage and
	// STATE until the collection succeeds; a retry re-emits the same stable key
	// and storage upsert makes the replay logical-duplicate free.
	await ctx.emitRecord(
		"pull_requests",
		pullRequestRecord(it, detail, repoFull),
	);
	return { detailFailed, latest: laterIso(latestIn, it.updated_at) };
}

async function emitPullRequestPage(
	ctx: StreamCtx,
	items: GitHubIssue[],
	sinceParam: string | null,
	until: string | null,
	latestIn: string | null | undefined,
): Promise<PrPageResult> {
	let latest = latestIn;
	let detailFailed = 0;
	let emitted = 0;
	let evaluated = 0;
	for (const it of items) {
		evaluated += 1;
		if (isBeforeSince(it.updated_at, sinceParam)) {
			return { detailFailed, emitted, evaluated, latest, stop: true };
		}
		if (isAtOrAfterUntil(it.created_at, until)) {
			continue;
		}
		const item = await emitPullRequestItem(ctx, it, latest);
		latest = cursorBeforeUntil(item.latest, until, latest);
		emitted += 1;
		if (item.detailFailed) {
			detailFailed += 1;
		}
	}
	return { detailFailed, emitted, evaluated, latest, stop: false };
}

type SearchPageEmitter = (
	items: GitHubIssue[],
	sinceParam: string | null,
	until: string | null,
	latest: string | null | undefined,
) => Promise<PrPageResult>;

interface SearchSpec {
	emitPage: SearchPageEmitter;
	kind: SearchKind;
	label: string;
	stream: "issues" | "pull_requests";
}

/**
 * Drain one search query (a single `since`-bounded query, or one date window)
 * page by page until pagination ends or a per-item `since` cutoff stops it.
 * The search API stops at {@link PR_SEARCH_RESULT_CAP} results. When the first
 * page reports a total at or above it and `canSplit` is true, nothing is
 * emitted and `overflow` tells the caller to split the window. A window that
 * cannot be split is drained as far as the API allows and reported
 * `capTruncated` when its total is over the cap.
 */
async function drainSearchWindow(
	ctx: StreamCtx,
	spec: SearchSpec,
	login: string,
	query: {
		canSplit: boolean;
		field: SearchField;
		sinceParam: string | null;
		until: string | null;
		window: SearchWindow | undefined;
	},
	latestIn: string | null | undefined,
	pageIndexStart: number,
): Promise<PrWindowResult & { pageIndexEnd: number }> {
	const { sinceParam, until, window } = query;
	let path: string | null = buildSearchPath(login, spec.kind, {
		sinceParam,
		field: query.field,
		...(window ? { window } : {}),
	});
	let stop = false;
	let pageIndex = pageIndexStart;
	let fetchedCount = 0;
	let detailFailed = 0;
	let emitted = 0;
	let evaluated = 0;
	let reportedTotal = 0;
	let latest = latestIn;
	const visitedPaths = new Set<string>();
	while (path && !stop) {
		await guardGithubPagination(
			ctx,
			spec.stream,
			path,
			pageIndex,
			visitedPaths,
		);
		const pageExtra = {
			stream: spec.stream,
			phase: "fetch",
			page_index: pageIndex,
			total_seen: fetchedCount,
			cursor_present:
				pageIndex > pageIndexStart || Boolean(sinceParam) || Boolean(window),
		};
		await ctx.progress(`Fetching GitHub ${spec.label} page`, pageExtra);
		let page: GhResult<GitHubSearchResponse>;
		try {
			page = await gh<GitHubSearchResponse>(ctx, path, {}, pageExtra);
		} catch (error) {
			if (error instanceof SyntaxError) {
				throw malformedGithubResponse(
					`GitHub ${spec.label} search returned invalid JSON in a 200 response; collection is incomplete`,
				);
			}
			throw error;
		}
		const search = parsePrSearchResponse(page.data);
		const { items, total_count: totalCount } = search;
		reportedTotal = Math.max(reportedTotal, totalCount);
		if (
			pageIndex === pageIndexStart &&
			query.canSplit &&
			totalCount >= PR_SEARCH_RESULT_CAP
		) {
			return {
				capTruncated: false,
				detailFailed,
				emitted,
				evaluated,
				fetched: fetchedCount,
				latest,
				overflow: true,
				reportedTotal,
				pageIndexEnd: pageIndex + 1,
			};
		}
		if (page.data?.incomplete_results === true) {
			// GitHub timed out part-way through this search: the page may omit
			// matches. Fail only this stream, retryably, rather than checkpoint
			// over the hole. (An over-cap page splits first, above: smaller
			// windows are less likely to time out.)
			throw unreadGithubResponse(
				createConnectorFailure(
					"github_search_incomplete_results",
					`GitHub ${spec.label} search returned incomplete_results; collection is incomplete`,
					{ retryable: true },
				),
			);
		}
		const result = await spec.emitPage(items, sinceParam, until, latest);
		({ latest } = result);
		({ stop } = result);
		detailFailed += result.detailFailed;
		emitted += result.emitted;
		evaluated += result.evaluated;
		fetchedCount += items.length;
		await ctx.progress(`Fetched GitHub ${spec.label} page`, {
			stream: spec.stream,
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
	}
	return {
		capTruncated: reportedTotal > PR_SEARCH_RESULT_CAP,
		detailFailed,
		emitted,
		evaluated,
		fetched: fetchedCount,
		overflow: false,
		reportedTotal,
		latest,
		pageIndexEnd: pageIndex,
	};
}

// Upper bound on search queries per stream per run. Splitting halves a window
// each time, so a real account reaches a drainable window in a few dozen
// queries; the bound only stops a pathological response from splitting forever.
// Windows left when it is reached are drained as far as the API allows and
// reported as a gap.
const MAX_SEARCH_WINDOWS = 400;

interface SearchTotals {
	capTruncatedWindows: number;
	detailFailed: number;
	emitted: number;
	evaluated: number;
	fetched: number;
	latest: string | null | undefined;
	maxReportedTotal: number;
}

/**
 * Drain a set of root search windows, splitting any window whose total reaches
 * the search cap (year → … → single seconds) until every part can be read in
 * full. `undefined` stands for the unbounded `updated:>=since` query of an
 * incremental run; when that one overflows it is split over
 * `[since, tomorrow]`.
 */
async function drainSearchWindows(
	ctx: StreamCtx,
	spec: SearchSpec,
	login: string,
	options: {
		now?: Date;
		roots: Array<SearchWindow | undefined>;
		sinceParam: string | null;
		until: string | null;
	},
	latestIn: string | null | undefined,
): Promise<SearchTotals> {
	const { sinceParam, until, roots } = options;
	const now = options.now ?? new Date();
	const field: SearchField = sinceParam ? "updated" : "created";
	const totals: SearchTotals = {
		capTruncatedWindows: 0,
		detailFailed: 0,
		emitted: 0,
		evaluated: 0,
		fetched: 0,
		latest: latestIn,
		maxReportedTotal: 0,
	};
	const pending: Array<SearchWindow | undefined> = [...roots].reverse();
	let pageIndex = 0;
	let queries = 0;
	while (pending.length > 0) {
		const window = pending.pop();
		queries += 1;
		const result = await drainSearchWindow(
			ctx,
			spec,
			login,
			{
				canSplit: queries < MAX_SEARCH_WINDOWS,
				field,
				sinceParam,
				until,
				window,
			},
			totals.latest,
			pageIndex,
		);
		pageIndex = result.pageIndexEnd;
		totals.maxReportedTotal = Math.max(
			totals.maxReportedTotal,
			result.reportedTotal,
		);
		if (result.overflow) {
			const whole: SearchWindow | undefined =
				window ??
				(sinceParam
					? {
							from: new Date(sinceParam).toISOString().slice(0, 10),
							to: new Date(now.getTime() + 86_400_000)
								.toISOString()
								.slice(0, 10),
						}
					: undefined);
			const halves = whole ? bisectSearchWindow(whole) : null;
			if (halves) {
				// Newest half first, matching the descending order of one query.
				pending.push(halves[0], halves[1]);
				continue;
			}
			// One second (or an unparseable range) holds the cap: drain what the
			// API will give and report the rest as a gap.
			const capped = await drainSearchWindow(
				ctx,
				spec,
				login,
				{ canSplit: false, field, sinceParam, until, window },
				totals.latest,
				pageIndex,
			);
			pageIndex = capped.pageIndexEnd;
			addWindowResult(totals, capped);
			if (capped.capTruncated) {
				totals.capTruncatedWindows += 1;
			}
			continue;
		}
		addWindowResult(totals, result);
		if (result.capTruncated) {
			totals.capTruncatedWindows += 1;
		}
	}
	return totals;
}

function addWindowResult(totals: SearchTotals, result: PrWindowResult): void {
	totals.latest = result.latest;
	totals.detailFailed += result.detailFailed;
	totals.emitted += result.emitted;
	totals.fetched += result.fetched;
	totals.evaluated += result.evaluated;
}

/**
 * Report a search that could not be drained in full: one bounded summary
 * (counts only, no identifiers), then a retryable failure so no checkpoint is
 * written over the gap.
 */
async function failSearchCapGap(
	ctx: StreamCtx,
	stream: "issues" | "pull_requests",
	reason: string,
	noun: string,
	totals: SearchTotals,
): Promise<never> {
	const message =
		`${String(totals.capTruncatedWindows)} search window(s) reported more than ${String(PR_SEARCH_RESULT_CAP)} ` +
		`${noun}; GitHub's search API caps results so the oldest in those windows could not be collected`;
	await ctx.emit({
		type: "SKIP_RESULT",
		stream,
		reason,
		message,
		diagnostics: {
			cap_truncated_windows: totals.capTruncatedWindows,
			result_cap: PR_SEARCH_RESULT_CAP,
			max_reported_total: totals.maxReportedTotal,
		},
		recovery_hint: { action: "retry_by_runtime", retryable: true },
	});
	throw createConnectorFailure("github_pagination_gap", message, {
		retryable: true,
	});
}

export async function collectPullRequests(ctx: StreamCtx): Promise<void> {
	await ctx.progress("Fetching pull requests", {
		stream: "pull_requests",
		phase: "start",
	});
	const req = ctx.requested.get("pull_requests");
	const prState = ctx.state.pull_requests as AuthoredSearchState | undefined;
	// Until one full read has finished, a stored cursor must not shrink the read.
	const priorUpdated = fullReadDone(prState)
		? prState?.last_updated_at
		: undefined;
	const sinceParam = req?.time_range?.since || priorUpdated || null;
	const until = req?.time_range?.until || null;

	// Need the login to build the search query (and created_at to floor the
	// full-resync windowing at the user's account-creation year).
	const { data: me } = await gh<GitHubUser>(ctx, "/user");

	// Full resync (no incremental `since`): partition by immutable `created:`
	// year. Any window (or the incremental `updated:>=` query) whose total
	// reaches the search cap is split further, so no PR is lost to the cap.
	const roots = resolvePrSearchWindows(sinceParam, me.created_at);
	const totals = await drainSearchWindows(
		ctx,
		{
			kind: "pr",
			label: "pull requests",
			stream: "pull_requests",
			emitPage: (items, since, untilParam, latest) =>
				emitPullRequestPage(ctx, items, since, untilParam, latest),
		},
		me.login,
		{ roots, sinceParam, until },
		priorUpdated,
	);

	// Stream-level evidence that some PR records are degraded: the search summary
	// was emitted but the per-PR detail fetch failed (merged_at, commit/diff
	// stats, reviewers are absent on those records). One bounded summary per run
	// (count only — no repo/PR identifiers). Records are NOT dropped, so this is
	// a coverage-degradation marker, not a terminal skip of the items.
	if (totals.detailFailed > 0) {
		await ctx.emit({
			type: "SKIP_RESULT",
			stream: "pull_requests",
			reason: "pr_detail_fetch_failed",
			message: `${String(totals.detailFailed)} of ${String(totals.emitted)} pull request record(s) emitted without detail fields (per-PR detail fetch failed)`,
			diagnostics: {
				detail_failed: totals.detailFailed,
				total_emitted: totals.emitted,
				total_seen: totals.fetched,
			},
		});
	}
	// Terminal-gap evidence: a window that still reported more than the search
	// cap after splitting down to its smallest part could not be fully drained.
	if (totals.capTruncatedWindows > 0) {
		await failSearchCapGap(
			ctx,
			"pull_requests",
			"pr_search_cap_truncated",
			"pull requests",
			totals,
		);
	}

	// Declare the enumerated inventory as `considered` only when every window
	// drained fully (a gap leaves the denominator unknown and fails above).
	// `evaluated` excludes any page tail past a `since` stop match that the loop
	// never visited (see `emitPullRequestPage`); every evaluated PR was either
	// emitted (possibly detail-degraded, but not dropped) or is the stop match
	// confirming the rest is already known, so `covered` equals the same count.
	await declareListConsidered(
		ctx,
		"pull_requests",
		totals.evaluated,
		totals.evaluated,
	);
	await ctx.emit({
		type: "STATE",
		stream: "pull_requests",
		cursor: authoredCursor(
			prState,
			totals.latest,
			priorUpdated,
			req?.time_range?.since,
		),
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
): Array<SearchWindow | undefined> {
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
 * There is no `since` query param, so incrementality is emit-side: skip any
 * event whose `created_at` is strictly before the stored cursor. Events at
 * the saved second keep their stable IDs when re-emitted, preserving late ties. This limit is stated honestly in the manifest
 * description, not silently truncated.
 */
const GITHUB_EVENTS_MAX_PAGES = 3;
const GITHUB_EVENTS_PER_PAGE = 100;

function emitEventsPage(
	ctx: StreamCtx,
	items: GitHubEvent[],
	priorCreatedAt: string | undefined,
	latestIn: string | null | undefined,
): {
	droppedMalformed: number;
	emitted: Promise<void>[];
	latest: string | null | undefined;
	stop: boolean;
} {
	let latest = latestIn;
	let droppedMalformed = 0;
	const emitted: Promise<void>[] = [];
	for (const e of items) {
		if (priorCreatedAt && e.created_at && e.created_at < priorCreatedAt) {
			return { droppedMalformed, emitted, latest, stop: true };
		}
		const rec = eventRecord(e);
		if (!rec) {
			droppedMalformed += 1;
			continue;
		}
		emitted.push(ctx.emitRecord("events", rec));
		latest = cursorBeforeUntil(
			laterIso(latest, e.created_at),
			streamUntil(ctx, "events"),
			latest,
		);
	}
	return { droppedMalformed, emitted, latest, stop: false };
}

export async function collectEvents(ctx: StreamCtx): Promise<void> {
	await ctx.progress("Fetching activity events", {
		stream: "events",
		phase: "start",
	});
	const { data: me } = await gh<GitHubUser>(ctx, "/user");
	const eventsState = ctx.state.events as
		| { last_created_at?: string }
		| undefined;
	const priorCreatedAt = eventsState?.last_created_at;
	let latestCreatedAt: string | null | undefined = priorCreatedAt;
	let droppedTotal = 0;
	let totalSeen = 0;
	let stop = false;
	for (
		let pageIndex = 0;
		pageIndex < GITHUB_EVENTS_MAX_PAGES && !stop;
		pageIndex += 1
	) {
		const pageExtra = {
			stream: "events",
			phase: "fetch",
			page_index: pageIndex,
			total_seen: totalSeen,
			cursor_present: pageIndex > 0 || Boolean(priorCreatedAt),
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
		const result = emitEventsPage(ctx, items, priorCreatedAt, latestCreatedAt);
		await Promise.all(result.emitted);
		latestCreatedAt = result.latest;
		droppedTotal += result.droppedMalformed;
		({ stop } = result);
		if (items.length < GITHUB_EVENTS_PER_PAGE) {
			break;
		}
	}
	if (droppedTotal > 0) {
		await ctx.emit({
			type: "SKIP_RESULT",
			stream: "events",
			reason: "github_event_missing_fields",
			message: `dropped ${String(droppedTotal)} event(s) missing required fields (id, type, created_at, or repo name)`,
			diagnostics: { dropped: droppedTotal, total_seen: totalSeen },
		});
	}
	// The provider's own window is the honest boundary here (there is no
	// larger inventory to compare against — everything older than 30 days is
	// unavailable to any caller, not just this connector), so a full,
	// non-early-stopped walk of the window can declare `considered` against
	// what was actually enumerated this run.
	await declareListConsidered(
		ctx,
		"events",
		totalSeen,
		totalSeen - droppedTotal,
	);
	await ctx.emit({
		type: "STATE",
		stream: "events",
		cursor: { last_created_at: latestCreatedAt || priorCreatedAt || null },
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
 * the same "one window per calendar year" shape applies). Incremental runs
 * clip the newest and oldest windows to now and the stored cursor day.
 */
export function resolveContributionWindows(
	sinceDate: string | null,
	accountCreatedAt: string | null | undefined,
	now: Date = new Date(),
): Array<{ from: string; to: string }> {
	const currentYear = now.getUTCFullYear();
	if (sinceDate) {
		const sinceYear = isoYear(sinceDate);
		if (sinceYear === null || sinceYear >= currentYear) {
			return [{ from: `${sinceDate}T00:00:00Z`, to: now.toISOString() }];
		}
		return prCreatedWindows(currentYear, sinceYear).map(
			({ from, to }, index) => ({
				from: `${from < sinceDate ? sinceDate : from}T00:00:00Z`,
				to: index === 0 ? now.toISOString() : `${to}T23:59:59Z`,
			}),
		);
	}
	const floorYear = isoYear(accountCreatedAt) ?? currentYear;
	return prCreatedWindows(currentYear, floorYear).map(({ from, to }) => ({
		from: `${from}T00:00:00Z`,
		to: `${to}T23:59:59Z`,
	}));
}

export async function collectContributions(ctx: StreamCtx): Promise<void> {
	await ctx.progress("Fetching contribution history", {
		stream: "contributions",
		phase: "start",
	});
	const req = ctx.requested.get("contributions");
	const contribState = ctx.state.contributions as
		| { last_date?: string }
		| undefined;
	const priorDate = contribState?.last_date;
	const rawSince = req?.time_range?.since;
	const parsedSince = rawSince ? Date.parse(rawSince) : Number.NaN;
	const sinceDate = !Number.isNaN(parsedSince)
		? new Date(parsedSince).toISOString().slice(0, 10)
		: priorDate || null;

	const { data: me } = await gh<GitHubUser>(ctx, "/user");
	const userId = String(me.id);
	const windows = resolveContributionWindows(sinceDate, me.created_at);

	let latestDate: string | null | undefined = priorDate;
	let totalConsidered = 0;
	const emittedDates = new Set<string>();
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
			if (
				(priorDate && day.date <= priorDate) ||
				(sinceDate && (day.date < fromDay || day.date > toDay)) ||
				emittedDates.has(day.date)
			) {
				continue;
			}
			emittedDates.add(day.date);
			totalConsidered += 1;
			await ctx.emitRecord(
				"contributions",
				contributionDayRecord(userId, day.date, day.count),
			);
			latestDate = laterIso(latestDate, day.date);
		}
	}
	await declareListConsidered(
		ctx,
		"contributions",
		totalConsidered,
		totalConsidered,
	);
	await ctx.emit({
		type: "STATE",
		stream: "contributions",
		cursor: { last_date: latestDate || priorDate || null },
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
          languages(first: 10) {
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
	for (const node of nodes) {
		const rec = pinnedRepositoryRecord(node, position);
		if (!rec) {
			dropped += 1;
			continue;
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
	await declareListConsidered(
		ctx,
		"pinned_repositories",
		nodes.length,
		nodes.length - dropped,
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
	let path: string | null = "/user/orgs?per_page=100";
	let pageIndex = 0;
	let totalSeen = 0;
	const visitedPaths = new Set<string>();
	while (path) {
		await guardGithubPagination(
			ctx,
			"organizations",
			path,
			pageIndex,
			visitedPaths,
		);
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
		path = page.nextUrl;
		pageIndex += 1;
	}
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
	const gistState = ctx.state.gists as { last_updated_at?: string } | undefined;
	const priorUpdated = gistState?.last_updated_at;
	const sinceParam = req?.time_range?.since || priorUpdated || null;
	const until = req?.time_range?.until || null;
	let latestUpdated: string | null | undefined = priorUpdated;
	const qs = ["per_page=100"];
	if (sinceParam) {
		qs.push(`since=${encodeURIComponent(sinceParam)}`);
	}
	let path: string | null = `/gists?${qs.join("&")}`;
	let pageIndex = 0;
	let totalSeen = 0;
	const visitedPaths = new Set<string>();
	while (path) {
		await guardGithubPagination(ctx, "gists", path, pageIndex, visitedPaths);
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
		path = page.nextUrl;
		pageIndex += 1;
	}
	// Every gist enumerated AND evaluated in the run's boundary (full page walk,
	// nothing left unvisited); `until`-filtered gists were still accounted for
	// (see `collectIssues` for the same reasoning), so `covered` equals the same
	// count.
	await declareListConsidered(ctx, "gists", totalSeen, totalSeen);
	await ctx.emit({
		type: "STATE",
		stream: "gists",
		cursor: { last_updated_at: latestUpdated || priorUpdated || null },
	});
}

export async function collectGithub(
	{
		state,
		requested,
		credentials,
		emit,
		emitRecord,
		progress,
		reportStreamFailure,
	}: CollectContext,
	governor?: ConnectorHttpGovernor,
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
		token,
		state,
		requested,
		emit,
		emitRecord,
		httpGovernor,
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
	await collectors.reduce(async (preceding, [streams, collect]) => {
		await preceding;
		const affected = streams.filter((stream) => requested.has(stream));
		if (!affected.length) return;
		try {
			await collect(ctx);
		} catch (error) {
			if (!(error instanceof Error && unreadGithubResponses.has(error)))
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
