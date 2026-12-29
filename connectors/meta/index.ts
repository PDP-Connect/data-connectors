#!/usr/bin/env node

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP Meta (Instagram) Connector (v0.4.32)
 *
 * Replaces the two legacy Playwright connectors
 * (`connectors/meta/instagram-playwright.js`,
 * `connectors/meta/instagram-ads-playwright.js`) with one connector and one
 * browser profile, per
 * docs/migration/connector-cutover/CONTRACTS.md D6.
 *
 * Login is manual only. Instagram aggressively rate-limits and challenges
 * automated credential entry (see the legacy connector's extensive
 * cookie-banner/2FA/headed-fallback handling), and the manifest declares
 * `human_interaction: ["manual_action"]` / `background_safe: false`
 * accordingly — there is no `AuthConfig`/env-credential auto-login here,
 * unlike reddit or amazon. `ensureSession` hands the page to the owner via
 * `manualBrowserLogin` and re-probes the session cookie until it appears.
 *
 * Streams (docs/migration/connector-cutover/capability-map.json D6), all
 * confirmed live 2026-09-22 against an authenticated account:
 *   profile      `/accounts/web_info/` supplies authenticated identity and
 *                basic fields. A profile navigation then passively captures
 *                one of the three legacy profile GraphQL operations and
 *                polls for its user. Counts and verified status come only
 *                from that observed user; missing enrichment emits a partial
 *                record plus a retryable profile-only skip.
 *   posts        the owner's own timeline feed connection
 *                (`xdt_api__v1__feed__user_timeline_graphql_connection`),
 *                observed passively off the real `POST /graphql/query`
 *                (`PolarisProfilePostsQuery`) the profile page's own client
 *                JS issues — that request requires page-minted
 *                `fb_dtsg`/`lsd`/`jazoest`/`doc_id` anti-bot tokens and
 *                cannot be constructed from a bare `fetch()` call (confirmed
 *                live; see `fetchAllPosts`'s header note). Declared
 *                `incremental: false` / `coverage_strategy: full_inventory`
 *                (manifests/meta.json). A successful terminal empty
 *                timeline emits completion STATE; other runs walk the full
 *                timeline (no server-provided early-stop cursor is
 *                confirmed) — a second run's re-emit of unchanged posts is
 *                an idempotent id-keyed upsert, not incremental savings yet.
 *   post_likes   child stream of posts (D3): (post, liker) pairs from each
 *                post's `facepile_top_likers` sample. Instagram's web
 *                surface has no full-likers listing endpoint reachable from
 *                a logged-in session — this is a bounded top-likers sample,
 *                not full coverage. See "Known limitations" below.
 *   following    `/api/v1/friendships/{userId}/following/` — paginated,
 *                walked to completion (or reportStreamFailure if the safety
 *                ceiling is hit; see D6, "legacy capped at ~1000, modern must
 *                be complete or report honest coverage"). Confirmed live:
 *                walked to `has_next_page: false` with no failure, 19/19
 *                accounts stable and duplicate-free across two live runs.
 *   ads          Accounts Center DOM scrape (advertisers, ad topics,
 *                targeting categories) merged into one stream with a `kind`
 *                discriminator, per D6's merge of the two legacy connectors.
 *                Accounts Center's UI has visibly changed since the legacy
 *                connectors were written (confirmed live: no bare
 *                "advertisers" list button on first render in one run,
 *                present on a later run of the same session — see "Known
 *                limitations").
 *
 * Known limitations (documented per docs/reference/connector-authoring-guide.md §11):
 *   - post_likes is a bounded top-likers sample per post (Instagram's own
 *     API limit), not the full likers list. There is no known logged-in web
 *     endpoint that returns a post's complete liker list at scale without
 *     per-post UI navigation, which the legacy connector never did either.
 *     Unverified against a real post with real likers: the live test
 *     account has zero posts, so this path is proven by parser unit tests
 *     and a synthetic-but-shape-calibrated pilot fixture, not a live emit.
 *   - posts/post_likes coverage is proven structurally (the request is
 *     observed and parsed correctly) but not against real post data — the
 *     live account has 0 posts. `pilot-real-shape/records/{posts,post_likes}.jsonl`
 *     are synthetic-but-shape-calibrated, not real-derived, for this reason.
 *   - ads scraping depends on Accounts Center's ARIA dialog structure
 *     (`[role="dialog"] [role="list"] [role="listitem"]`), also used by
 *     both legacy connectors. The signed v0.4.1 implementation used fixed
 *     delays before reading these surfaces, while the legacy implementation
 *     waited for matching selectors. v0.4.2 waits for each intended
 *     control/list. v0.4.3 adds bounded failure-step diagnostics, but no
 *     retained sanitized trace identifies which step failed in the latest
 *     partial ads run. A live run on 2026-10-16 found the drift: advertisers
 *     open from the "Manage info" tab ("Advertisers using your activity or
 *     information") and load through "See more"; the ad-topics dialog words
 *     its empty state "You don't currently have any activity-based topics";
 *     the live dialogs carry no ARIA totals. A list without totals counts as
 *     complete only after its own "See more"/"View all" control was clicked
 *     until it was gone and every click loaded rows.
 *     Empty ARIA lists count as reached only when the matching visible
 *     source-authored empty message is present in the active dialog.
 *   - Tested surface: single-account, EN locale, personal (non-business)
 *     account (see the connector cutover report's Live evidence section
 *     for exact per-stream counts and the two-run incremental proof).
 *   - Reachability probe: permanently exempt. This connector is
 *     browser-automation-only against a login wall with no fixed,
 *     unauthenticated-probeable public endpoint (per
 *     packages/polyfill-connectors/CONNECTOR-CHECKLIST.md's Preview-level
 *     exemption rule).
 *
 * CHANGES
 *   v0.4.62 — a posts or following list longer than one run's page limit saves
 *     its position, and the next run continues from it.
 *   v0.4.60 — post_likes sends no counts of its own; the server ended every
 *     sync that did.
 *   v0.4.56 — posts, post_likes and following read to Instagram's own last
 *     page report plain counts when only the proof of a full inventory is
 *     missing, instead of a failure. They save no checkpoint. A positive total
 *     above the rows read, a stopped or failed walk, an unreadable row and
 *     every ads section without an end signal stay a skip. Skips name their
 *     cause in a `source_reason` token.
 *     An ads section is proven whole by the list Instagram itself sends for
 *     it (see ads-source.ts), and rows the dialog did not show are read from
 *     that list. A categories dialog with no list that says "No categories to
 *     show" is an empty section.
 *   v0.4.59 — ads: a click the page was not ready for is made again, and the
 *     failed step says whether the tab, the link or the dialog was missing.
 *     advertisers: always the "Manage info" list when that tab exists, never
 *     the list of advertisers whose ads the owner saw.
 *   v0.4.53 — post_likes liker_ordinal is a decimal string, as the
 *     primary-key string rule requires; the value is unchanged.
 *   v0.4.32 — scrape legacy targeting categories before advertiser pagination
 *     so slow advertiser expansion cannot consume their collection window.
 *   v0.4.25 — restores legacy profile capture, stream-gap reporting, initial
 *     posts polling/fallback scroll, authenticated readiness, bounded
 *     navigation retries, and expansion-first category collection.
 *   v0.4.11 (2026-09-30) — requires exact empty evidence for ads surfaces and
 *     a successful terminal empty response for posts completion.
 *   v0.4.4 (2026-09-24) — keep the read-only session-cookie readiness probe
 *     in the owner's sign-in tab instead of opening a sibling about:blank tab.
 *   v0.4.3 (2026-09-24) — reports bounded failure steps for incomplete ads
 *     surfaces so a later sanitized trace can identify the failed UI step.
 *   v0.4.2 (2026-09-24) — waits for Accounts Center's interactive controls
 *     and lists before scraping each ad surface; replaces fixed sleeps that
 *     could sample the DOM before asynchronous dialog/tab content loaded.
 *   v0.4.0 (2026-09-24) — preserves every legacy top-liker field, including
 *     empty profile_pic_url values; adds required liker_ordinal and changes
 *     the post_likes primary key to (post_id, liker_ordinal).
 *   v0.3.3 (2026-09-22) — fills profile.follower_count/following_count/
 *     post_count from a passively observed profile-page GraphQL response
 *     using the same query the legacy connector captured for these fields;
 *     null when the response isn't observed within the timeout, never guessed.
 *   v0.3.1 (2026-09-22) — fixed two live-only defects found on first live
 *     run: (1) `about:blank` origin on the session-cookie-already-live fast
 *     path made every in-page fetch fail closed (`ensureInstagramOrigin`,
 *     mirrors reddit's `ensureRedditJsonOrigin`); (2) `web_info` actually
 *     returns HTML with an embedded Polaris JSON tuple, not a flat JSON
 *     envelope as the original scaffold assumed — rewrote `fetchWebInfoUser`
 *     to parse it, using an iterative (not recursive-named-function) walk
 *     to dodge a `tsx`/esbuild `__name is not defined` in-page-evaluate
 *     transform artifact. Also replaced the invented (404, live-confirmed)
 *     `/api/v1/feed/user/self/` posts endpoint with passive
 *     `page.waitForResponse` capture of the real request, added posts STATE,
 *     and normalized empty-string web_info fields to null.
 *   v0.4.1 (2026-09-24) — owner sign-in assistance now auto-resumes
 *     once the Instagram session cookie is live.
 *   v0.3.0 (2026-09-22) — real collector replacing the
 *     `instagram_graphql_wiring_pending` scaffold; merges both legacy
 *     connectors' streams into profile/posts/post_likes/following/ads per D6.
 *   v0.1.0 — scaffold: session probe only, unconditional SKIP_RESULT.
 */

import { jsonEqual as isDeepStrictEqual } from "./mobile.ts";
import { isMainModule } from "@pdpp/connector-protocol";
import type { Frame, Page, Request, Response } from "playwright";
import { manualBrowserLogin } from "../../packages/polyfill-connectors/src/browser-handoff.ts";
import {
	type BrowserCollectContext,
	buildDetailCoverageMessage,
	createConnectorFailure,
	type EnsureSessionArgs,
	type ProbeSessionArgs,
	politeDelay,
	type RecordData,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import type { CaptureSession } from "../../packages/polyfill-connectors/src/fixture-capture.ts";
import { moreToCome, placeMoved } from "../../packages/polyfill-connectors/src/more-to-come.ts";
import { walkPagesWithCeiling } from "../../packages/polyfill-connectors/src/page-ceiling.ts";
import {
	buildAdRecords,
	dedupeFollowingByUsername,
	FOLLOWING_MAX_PAGES,
	FOLLOWING_PAGE_LIMIT,
	followingRecord,
	postLikeRecords,
	postRecord,
	profileCountsFromGraphQL,
	profileEnrichmentIsComplete,
	profileRecord,
	profileSourceFieldsAreReadable,
} from "./parsers.ts";
import { readWithRetry } from "./retry.ts";
import {
	ADS_SOURCE_FIELDS,
	adsPayloadsOf,
	readAdsSourceList,
	readPreloadedAdsPayloadsInPage,
	type AdsSourceList,
	type AdsSourceRow,
} from "./ads-source.ts";
import { buildAdRecordsWebCrypto, fetchMobileProfileUser } from "./mobile.ts";
import { adsSchema, followingSchema, postLikesSchema, postsSchema, profileSchema, validateRecord } from "./schemas.ts";
import type {
	InstagramFollowingPage,
	InstagramFollowingUser,
	InstagramProfilePageEnvelope,
	InstagramProfilePageUser,
	InstagramTimelineConnection,
	InstagramTimelineEdge,
	InstagramWebInfoUser,
} from "./types.ts";

const INSTAGRAM_ORIGIN = "https://www.instagram.com";
const ACCOUNTS_CENTER_ORIGIN = "https://accountscenter.instagram.com";
const SESSION_COOKIE_RE = /sessionid|ds_user_id/;
const NAVIGATION_ATTEMPTS = 3;
const POSTS_MAX_PAGES = 100;

/** Saved per-stream resume position: the provider cursor of the last page a
 * budget-stopped run read. Old saved state ({}) and any malformed value mean
 * no resume, so the stream simply starts from the head as before. */
export function parseResumeCursor(state: unknown): string | null {
	if (!state || typeof state !== "object") return null;
	const cursor = (state as { resume_cursor?: unknown }).resume_cursor;
	return typeof cursor === "string" && cursor.length > 0 ? cursor : null;
}

/** Ids of the newest rows the stopped run saw at the head of a list. A
 * resumed run may skip straight to its saved position only when the head
 * page still shows one of them: that proves no more than a page of new rows
 * arrived since, so the pages in between are unchanged. */
/** Pages of the posts timeline that earlier runs read from the top. */
export function parsePagesRead(state: unknown): number {
	const pages = (state as { pages_read?: unknown } | null | undefined)?.pages_read;
	return typeof pages === "number" && Number.isSafeInteger(pages) && pages > 0 ? pages : 0;
}

export function parseResumeHeadIds(state: unknown): string[] {
	if (!state || typeof state !== "object") return [];
	const ids = (state as { head_ids?: unknown }).head_ids;
	return Array.isArray(ids)
		? ids.filter((id): id is string => typeof id === "string" && id.length > 0)
		: [];
}

const RESUME_HEAD_IDS = 5;
const ADS_REQUIRED_SURFACES = [
	"advertisers",
	"ad_topics",
	"targeting_categories",
] as const;

type AdsSurface = (typeof ADS_REQUIRED_SURFACES)[number];
type AdsSurfaceStep =
	| "navigation_failed"
	| "control_not_found"
	| "tab_not_opened"
	| "link_not_found"
	| "dialog_not_opened"
	| "destination_list_not_found"
	| "page_script_failed"
	| "reached_empty"
	| "source_rows_differ";

interface ReachedScrape<T> {
	items: T[];
	reached: boolean;
	step: AdsSurfaceStep | null;
	surface: AdsSurface;
}

// ─── Session ────────────────────────────────────────────────────────────

async function hasSessionCookie(
	context: BrowserCollectContext["context"],
): Promise<boolean> {
	const cookies = await context.cookies(`${INSTAGRAM_ORIGIN}/`);
	return cookies.some(
		(c) => SESSION_COOKIE_RE.test(c.name) && Boolean(c.value),
	);
}

async function hasAuthenticatedWebInfo(page: Page): Promise<boolean> {
	const user = await fetchWebInfoUser(page);
	return Boolean(user && profileRecord(user));
}

async function safeGoto(
	page: Page,
	url: string,
	beforeAttempt?: () => void,
): Promise<boolean> {
	for (let attempt = 0; attempt < NAVIGATION_ATTEMPTS; attempt += 1) {
		beforeAttempt?.();
		try {
			await page.goto(url, {
				timeout: 30_000,
				waitUntil: "domcontentloaded",
			});
			return true;
		} catch {
			// Retry transient navigation failures within the fixed attempt budget.
		}
	}
	return false;
}

export async function probeMetaSession({
	context,
	page,
}: ProbeSessionArgs): Promise<boolean> {
	return (
		(await hasSessionCookie(context)) && (await hasAuthenticatedWebInfo(page))
	);
}

export async function ensureMetaSession({
	assist,
	completeAssistance,
	context,
	page,
	sendInteraction,
}: EnsureSessionArgs): Promise<void> {
	if (await probeMetaSession({ context, page })) {
		return;
	}
	await manualLoginHandoff({
		assist,
		completeAssistance,
		context,
		page,
		sendInteraction,
	});
}

async function manualLoginHandoff({
	assist,
	completeAssistance,
	context,
	page,
	sendInteraction,
}: Pick<
	EnsureSessionArgs,
	"assist" | "completeAssistance" | "context" | "page" | "sendInteraction"
>): Promise<void> {
	await safeGoto(page, `${INSTAGRAM_ORIGIN}/accounts/login/`);

	await manualBrowserLogin({
		assist,
		completeAssistance,
		isProbeSuccessful: (live) => live,
		message:
			"Log in to Instagram. The connector will continue automatically once the session is live.",
		page,
		probe: async () =>
			(await hasSessionCookie(context)) &&
			(await hasAuthenticatedWebInfo(page)),
		readinessProbe: async () =>
			(await hasSessionCookie(context)) &&
			(await hasAuthenticatedWebInfo(page)),
		readinessProbeOnHandoffPage: true,
		reason: "login",
		sendInteraction,
		timeoutSeconds: 1800,
	});

	const live =
		(await hasSessionCookie(context)) && (await hasAuthenticatedWebInfo(page));
	if (!live) {
		throw new Error(
			"meta_login_manual_incomplete: session cookie not present after handoff",
		);
	}
}

// ─── Fetch through the page (preserves session cookie + anti-bot) ────────

/**
 * Put the page on {@link INSTAGRAM_ORIGIN} so a credentialed same-origin
 * `fetch` is possible at all. Every in-page fetch below runs from whatever
 * page the runtime handed `collect()`, which is `about:blank` on the
 * session-cookie-already-live fast path (`ensureMetaSession` only navigates
 * on the manual-login branch) — an unnavigated page has no valid `fetch`
 * origin and every request fails closed with `status: 0`. Mirrors reddit's
 * `ensureRedditJsonOrigin` (src/auto-login/reddit.ts): a no-op once already
 * on-origin, so repeated calls across the many fetches in one run are cheap.
 */
async function ensureInstagramOrigin(page: Page): Promise<boolean> {
	try {
		const hasNativeUrl = "url" in (page as unknown as Record<string, unknown>);
		const url = hasNativeUrl ? page.url() : await page.evaluate(() => location.href);
		if (new URL(url).origin === INSTAGRAM_ORIGIN) {
			return true;
		}
	} catch {
		// An unnavigated page (`about:blank`) has no parseable origin — fall
		// through and navigate rather than treating it as a fault.
	}
	return safeGoto(page, `${INSTAGRAM_ORIGIN}/`);
}

async function instagramFetch<T>(
	page: Page,
	path: string,
	headers: Record<string, string> = {},
): Promise<{ json: T | null; retryAfter?: string | null; status: number }> {
	if (!(await ensureInstagramOrigin(page))) {
		return { json: { error: "instagram_origin_unavailable" } as T, status: 0 };
	}
	return (await page.evaluate(
		async ({ headers: h, origin, path: evalPath }) => {
			try {
				const res = await fetch(`${origin}${evalPath}`, {
					credentials: "include",
					signal: AbortSignal.timeout(20_000),
					headers: { "x-requested-with": "XMLHttpRequest", ...h },
				});
				const { status } = res;
				let json: unknown = null;
				try {
					json = await res.json();
				} catch {
					json = null;
				}
				return { json, retryAfter: res.headers.get("retry-after"), status };
			} catch (err) {
				return { json: { error: String(err) }, status: 0 };
			}
		},
		{ headers, origin: INSTAGRAM_ORIGIN, path },
	)) as { json: T | null; retryAfter?: string | null; status: number };
}

// ─── Profile (web_info) ───────────────────────────────────────────────────

/**
 * `/accounts/web_info/` returns a full HTML document (confirmed live
 * 2026-09-22, status 200, `content-type` HTML) with the logged-in user's
 * data embedded in one of several `<script type="application/json"
 * data-sjs>` tags as a `["PolarisViewer", <viewerId>, {"data": {...
 * user fields ...}}]` tuple — not a flat JSON envelope as an earlier
 * version of this comment assumed. This does NOT carry
 * follower_count/following_count/media_count (confirmed absent from the
 * live payload); those come from `profile.follower_count` etc. only when a
 * live capture proves a reachable source — see the header's "Known
 * limitations" note on `profile` counts.
 */
export async function fetchWebInfoUser(
	page: Page,
	navigate = true,
	delay: (ms: number) => Promise<void> = politeDelay,
	/** Called when Instagram refuses or shows its login page. Null alone also
	 *  stands for an answer that never came. */
	onSignedOut: () => void = () => {},
): Promise<InstagramWebInfoUser | null> {
	if (navigate && !(await ensureInstagramOrigin(page))) {
		return null;
	}
	try {
		const { user } = await readWithRetry(async () => {
			const answer = (await page.evaluate(async (origin) => {
		try {
			if (location.origin !== origin) return null;
			const response = await fetch(`${origin}/accounts/web_info/`, {
				credentials: "include",
				signal: AbortSignal.timeout(20_000),
				headers: { "X-Requested-With": "XMLHttpRequest" },
			}).catch(() => null);
			if (!response?.ok) {
				return {
					unread_status: response?.status ?? 0,
					retry_after: response?.headers.get("retry-after") ?? null,
					login: false,
					url: response?.url ?? "",
				};
			}
			const html = await response.text();
			const parser = new DOMParser();
			const doc = parser.parseFromString(html, "text/html");
			const scripts = doc.querySelectorAll(
				'script[type="application/json"][data-sjs]',
			);

			// Iterative (not recursive-named-function) walk: a nested named
			// function declared inside this page.evaluate closure fails at
			// runtime with `ReferenceError: __name is not defined` (confirmed
			// live 2026-09-22) — tsx's esbuild transform injects a `__name()`
			// call to preserve Function.prototype.name, but that helper only
			// exists in the Node-side bundle, not inside the
			// serialized-and-reparsed in-page closure Playwright actually
			// executes. An explicit stack avoids declaring any named function
			// value inside this closure.
			for (const script of scripts) {
				try {
					const jsonContent: unknown = JSON.parse(script.textContent ?? "");
					const stack: unknown[] = [jsonContent];
					while (stack.length > 0) {
						const node = stack.pop();
						if (!node || typeof node !== "object") {
							continue;
						}
						if (
							Array.isArray(node) &&
							node[0] === "PolarisViewer" &&
							node.length >= 3
						) {
							const found = (node[2] as { data?: unknown } | null)?.data;
							if (found) {
								return found;
							}
							continue;
						}
						for (const key in node as Record<string, unknown>) {
							if (Object.hasOwn(node as Record<string, unknown>, key)) {
								stack.push((node as Record<string, unknown>)[key]);
							}
						}
					}
				} catch {
					// Not every data-sjs script is the Polaris viewer blob; skip.
				}
			}
			return {
				unread_status: response.status,
				retry_after: null,
				login: doc.querySelectorAll('input[type="password"], form[action*="/login"], form[action*="/challenge/"]').length > 0,
				url: response.url,
			};
		} catch {
			return null;
		}
			}, INSTAGRAM_ORIGIN)) as InstagramWebInfoUser | { login: boolean; retry_after: string | null; unread_status: number; url: string } | null;
			if (!answer || !("unread_status" in answer)) return { status: 200, user: answer };
			if (answer.login || authenticationRejected(null, answer.unread_status, answer.url)) onSignedOut();
			return { retryAfter: answer.retry_after, status: answer.unread_status, user: null };
		}, delay);
		return user;
	} catch {
		return null;
	}
}

// ─── Profile counts (profile-page GraphQL) ────────────────────────────────

export function isProfilePageGraphQLResponse(response: {
	request: () => {
		method: () => string;
		postData?: () => string | null;
		headers?: () => Record<string, string>;
	};
	url: () => string;
}): boolean {
	const request = response.request();
	const operation =
		request.postData?.() ?? request.headers?.()["x-fb-friendly-name"] ?? "";
	// The profile query is served from `/api/graphql` (confirmed live
	// 2026-10-16, no trailing slash), the posts query from `/graphql/query`.
	return (
		/\/graphql(?:[/?]|$)/.test(response.url()) &&
		request.method() === "POST" &&
		/(?:PolarisProfilePageContentQuery|ProfilePageQuery|UserByUsernameQuery)/.test(
			operation,
		)
	);
}

type ProfileCaptureClock = { sleep: (ms: number) => Promise<void> };
const realProfileCaptureClock: ProfileCaptureClock = {
	sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};
const PROFILE_CAPTURE_INITIAL_DELAY_MS = 3_000;
const PROFILE_CAPTURE_POLL_INTERVAL_MS = 1_000;
const PROFILE_CAPTURE_MAX_POLLS = 30;

type ProfilePageResponse = Parameters<
	typeof isProfilePageGraphQLResponse
>[0] & {
	json: () => Promise<unknown>;
	status: () => number;
};

export async function waitForLegacyProfileCapture(
	matchingResponses: readonly ProfilePageResponse[],
	clock: ProfileCaptureClock = realProfileCaptureClock,
): Promise<ProfilePageResponse | null> {
	await clock.sleep(PROFILE_CAPTURE_INITIAL_DELAY_MS);
	for (let attempt = 0; attempt < PROFILE_CAPTURE_MAX_POLLS; attempt += 1) {
		const latest = matchingResponses.at(-1);
		if (latest) return latest;
		await clock.sleep(PROFILE_CAPTURE_POLL_INTERVAL_MS);
	}
	return matchingResponses.at(-1) ?? null;
}

/**
 * Profile fields come from one of the three legacy profile operations. A
 * missing or malformed user is an incomplete enrichment, not a complete
 * record with guessed nulls.
 */
export async function fetchProfilePageUser(
	page: Page,
	username: string,
	capture: CaptureSession | null,
	clock: ProfileCaptureClock = realProfileCaptureClock,
): Promise<InstagramProfilePageUser | null> {
	const matchingResponses: ProfilePageResponse[] = [];
	const onResponse = (response: ProfilePageResponse): void => {
		if (isProfilePageGraphQLResponse(response))
			matchingResponses.push(response);
	};
	page.on("response", onResponse);
	let response: ProfilePageResponse | null = null;
	try {
		if (
			!(await safeGoto(
				page,
				`${INSTAGRAM_ORIGIN}/${encodeURIComponent(username)}/`,
			))
		) {
			return null;
		}
		response = await waitForLegacyProfileCapture(matchingResponses, clock);
	} finally {
		page.off("response", onResponse);
	}
	if (!response) {
		return null;
	}
	if (response.status() < 200 || response.status() >= 300) return null;
	let envelope: InstagramProfilePageEnvelope | null = null;
	try {
		envelope = (await response.json()) as InstagramProfilePageEnvelope;
	} catch {
		envelope = null;
	}
	capture?.captureHttp("profile-page-user", envelope, {
		status: response.status(),
	});
	observeAuthentication(page, envelope, response.status());
	return successfulFinalEnvelope(envelope) ? envelope?.data?.user ?? null : null;
}


type ValidatedOwner = { id: string; username: string };
type AuthenticationEvidence = { blocked: boolean };
const authenticationEvidence = new WeakMap<Page, AuthenticationEvidence>();

/** Whether an answer says that the sign-in is over or must be confirmed. */
function authenticationRejected(body: unknown, status = 200, url = ""): boolean {
	const stack: unknown[] = [body];
	let blocked = status === 401 || status === 403 ||
		/\/(?:accounts\/login|challenge|checkpoint)(?:\/|\?|$)/i.test(url);
	while (stack.length > 0) {
		const value = stack.pop();
		if (!value || typeof value !== "object") continue;
		for (const [key, child] of Object.entries(value)) {
			if (/^(?:challenge|checkpoint_url|login_required|challenge_required)$/.test(key) && child) blocked = true;
			if (/^(?:is_authenticated|is_logged_in|logged_in)$/.test(key) && child === false) blocked = true;
			if (typeof child === "string" && /^(?:message|error|error_type|code|status)$/.test(key) &&
				/(?:login_required|challenge_required|checkpoint_required|unauthenticated|not authenticated|logged out)/i.test(child)) blocked = true;
			if (child && typeof child === "object") stack.push(child);
		}
	}
	return blocked;
}

function observeAuthentication(page: Page, body: unknown, status = 200, url = ""): void {
	const evidence = authenticationEvidence.get(page);
	if (evidence) evidence.blocked ||= authenticationRejected(body, status, url);
}

/** Bind source evidence, not request intent or profile-page layout, to the owner. */
export function responseOwnerMatches(value: unknown, owner: ValidatedOwner): boolean {
	if (!value || typeof value !== "object") return false;
	const candidate = value as Record<string, unknown>;
	const ids = [candidate.id, candidate.pk, candidate.user_id].filter(v => v !== undefined && v !== null);
	const usernames = [candidate.username].filter(v => v !== undefined && v !== null);
	return (ids.length > 0 || usernames.length > 0) &&
		ids.every(id => typeof id === "string" && id === owner.id) &&
		usernames.every(name => typeof name === "string" && name.toLowerCase() === owner.username.toLowerCase());
}

function inventoryResponseOwnerMatches(body: unknown, owner: ValidatedOwner, requireOwner = true): boolean {
	if (!body || typeof body !== "object") return false;
	const value = body as Record<string, unknown>;
	const identities = [value.owner, value.user];
	if (value.user_id !== undefined) identities.push({user_id: value.user_id});
	const supplied = identities.filter(identity => identity !== undefined && identity !== null);
	return (!requireOwner || supplied.length > 0) && supplied.every(identity => responseOwnerMatches(identity, owner));
}


function timelineOwnerMatches(data: unknown, connection: InstagramTimelineConnection, owner: ValidatedOwner, requireOwner = true): boolean {
	const viewer = data && typeof data === "object" ? (data as Record<string, unknown>).xdt_viewer : null;
	const containers = [data, connection, viewer && typeof viewer === "object" ? viewer : null] as Array<Record<string, unknown> | null | undefined>;
	const identities = containers.flatMap(value => value
		? [value.owner, value.user, ...(value.user_id !== undefined ? [{user_id: value.user_id}] : [])]
			.filter(identity => identity !== undefined && identity !== null)
		: []);
	// A matching envelope cannot override another explicitly different owner.
	if (identities.length > 0) {
		const mediaIdentities = (connection.edges ?? []).flatMap(edge => {
			const node = edge?.node as unknown as Record<string, unknown> | null;
			if (!node || typeof node !== "object") return [];
			return [node.owner, node.user].filter(identity => identity !== undefined && identity !== null);
		});
		return [...identities, ...mediaIdentities].every(identity => responseOwnerMatches(identity, owner));
	}
	// A nonempty timeline may carry its owner on each media node instead.
	const edges = connection.edges;
	return Array.isArray(edges) && (!requireOwner || edges.length > 0) &&
		edges.every(edge => {
			if (!edge?.node || typeof edge.node !== "object") return !requireOwner;
			return inventoryResponseOwnerMatches(edge.node, owner, requireOwner);
		});
}

// ─── Posts (timeline feed connection) ─────────────────────────────────────

interface TimelineEnvelope {
	error?: unknown;
	errorCode?: unknown;
	error_code?: unknown;
	errors?: unknown[] | null;
	extensions?: {
		code?: unknown;
		is_final?: unknown;
		partial?: unknown;
	} | null;
	ok?: boolean;
	status?: unknown;
	data?: {
		xdt_api__v1__feed__user_timeline_graphql_connection?: InstagramTimelineConnection | null;
	} | null;
}

type CompleteTimelineConnection = InstagramTimelineConnection & {
	edges: InstagramTimelineEdge[];
	ownerBound?: boolean;
	ownerConflict?: boolean;
};

/**
 * The owner's own posts are served by a POST to `/graphql/query`
 * (`x-fb-friendly-name: PolarisProfilePostsQuery`, `x-root-field-name:
 * xdt_api__v1__feed__user_timeline_graphql_connection`) whose body carries
 * `fb_dtsg`/`lsd`/`jazoest`/`doc_id` anti-bot tokens minted by the page's own
 * client JS (confirmed live 2026-09-22 via network capture) — there is no
 * bare-fetchable v1 endpoint for this data, unlike `following`. This can only
 * be read by passively observing the request the profile page's own render
 * already issues, not by constructing an equivalent request from
 * `page.evaluate`. Matches the legacy connector's
 * `page.captureNetwork`/`getCapturedResponse` pattern, using Playwright's own
 * `waitForResponse` instead of that bespoke shim.
 */
type PostsTimelineRequest = Pick<
	Request,
	"headers" | "method" | "postData" | "url"
> & {
	frame: () => Frame;
};

function isPostsTimelineRequest(
	request: PostsTimelineRequest,
	page: Page,
): boolean {
	let responsePage: Page | undefined;
	let requestFrame: Frame;
	try {
		requestFrame = request.frame();
		responsePage = requestFrame.page();
	} catch {
		return false;
	}
	const operation = request.postData() ?? "";
	return (
		responsePage === page &&
		requestFrame === page.mainFrame() &&
		// Served from `/graphql/query` until 2026-10-16 and from `/api/graphql`
		// (no trailing slash) since; both are the same GraphQL endpoint.
		/\/graphql(?:[/?]|$)/.test(request.url()) &&
		request.method() === "POST" &&
		/(?:PolarisProfilePostsQuery|PolarisProfilePostsTabContentQuery_connection|ProfilePostsQuery|UserMediaQuery)/.test(
			operation,
		)
	);
}

function postsRequestVariables(request: PostsTimelineRequest): unknown {
	const body = request.postData() ?? "";
	const rawVariables = new URLSearchParams(body).get("variables");
	if (rawVariables !== null) {
		try {
			return JSON.parse(rawVariables) as unknown;
		} catch {
			return null;
		}
	}
	try {
		const parsed = JSON.parse(body) as unknown;
		if (parsed && typeof parsed === "object" && "variables" in parsed) {
			return parsed.variables;
		}
		return parsed;
	} catch {
		return null;
	}
}

function valuesForVariableKeys(
	value: unknown,
	keys: ReadonlySet<string>,
): Array<string | number | null> {
	if (!value || typeof value !== "object") return [];
	if (Array.isArray(value)) {
		return value.flatMap((child) => valuesForVariableKeys(child, keys));
	}
	const values: Array<string | number | null> = [];
	for (const [key, child] of Object.entries(value)) {
		if (keys.has(key.toLowerCase())) {
			if (
				typeof child === "string" ||
				typeof child === "number" ||
				child === null
			) {
				values.push(child);
			}
		} else {
			values.push(...valuesForVariableKeys(child, keys));
		}
	}
	return values;
}

const POSTS_USERNAME_VARIABLES = new Set([
	"username",
	"user_name",
	"target_username",
]);
const POSTS_USER_ID_VARIABLES = new Set([
	"user_id",
	"target_user_id",
	"page_id",
]);
const POSTS_CURSOR_VARIABLES = new Set([
	"after",
	"cursor",
	"max_id",
	"end_cursor",
	"next_max_id",
]);

function postsRequestTargetsOwner(
	request: PostsTimelineRequest,
	username: string,
	userId: string | undefined,
): boolean {
	const variables = postsRequestVariables(request);
	const usernames = valuesForVariableKeys(variables, POSTS_USERNAME_VARIABLES);
	const userIds = valuesForVariableKeys(variables, POSTS_USER_ID_VARIABLES);
	const expectedUsername = username.toLowerCase();
	const matchingUsername = usernames.some(
		(value) =>
			typeof value === "string" && value.toLowerCase() === expectedUsername,
	);
	const mismatchingUsername = usernames.some(
		(value) =>
			typeof value !== "string" || value.toLowerCase() !== expectedUsername,
	);
	const matchingUserId = Boolean(
		userId && userIds.some((value) => String(value) === userId),
	);
	const mismatchingUserId = Boolean(
		userId && userIds.some((value) => String(value) !== userId),
	);
	return (
		!mismatchingUsername &&
		!mismatchingUserId &&
		(matchingUsername || matchingUserId)
	);
}

function postsRequestHasCursor(
	request: PostsTimelineRequest,
	expectedCursor: string | null,
): boolean {
	const cursorValues = valuesForVariableKeys(
		postsRequestVariables(request),
		POSTS_CURSOR_VARIABLES,
	);
	const nonemptyCursors = cursorValues.filter(
		(value) => value !== null && value !== "",
	);
	if (expectedCursor === null) return nonemptyCursors.length === 0;
	return (
		nonemptyCursors.length > 0 &&
		nonemptyCursors.every((value) => String(value) === expectedCursor)
	);
}

function isPostsTimelineResponse(
	response: {
		request: () => PostsTimelineRequest;
		url: () => string;
	},
	page: Page,
): boolean {
	return (
		/\/graphql(?:[/?]|$)/.test(response.url()) &&
		isPostsTimelineRequest(response.request(), page)
	);
}

const POSTS_INITIAL_CAPTURE_DELAY_MS = 3_000;
const POSTS_CAPTURE_POLL_INTERVAL_MS = 1_000;
const POSTS_CAPTURE_MAX_POLLS = 30;

type PostsClock = {
	sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
};

const realPostsClock: PostsClock = {
	sleep: (ms, signal) =>
		new Promise((resolve) => {
			if (signal?.aborted) {
				resolve();
				return;
			}
			const timer = setTimeout(resolve, ms);
			signal?.addEventListener(
				"abort",
				() => {
					clearTimeout(timer);
					resolve();
				},
				{ once: true },
			);
		}),
};

/** Mirror the legacy runner's first populated polling tick; capture is last-wins. */
export async function waitForLegacyPostsCapture(
	matchingResponses: unknown[],
	clock: PostsClock = realPostsClock,
	signal?: AbortSignal,
): Promise<unknown | null> {
	await clock.sleep(POSTS_INITIAL_CAPTURE_DELAY_MS, signal);
	if (signal?.aborted) {
		return null;
	}
	for (let attempt = 0; attempt < POSTS_CAPTURE_MAX_POLLS; attempt += 1) {
		await clock.sleep(POSTS_CAPTURE_POLL_INTERVAL_MS, signal);
		if (signal?.aborted) {
			return null;
		}
		const latest = matchingResponses.at(-1);
		if (latest !== undefined) {
			return latest;
		}
	}
	return null;
}

/**
 * Page-side login/challenge detector. It must stay self-contained because
 * Playwright serializes it into the page. Only challenge controls count:
 * the captcha widget, the email re-login form, the verification-code
 * inputs and a form posting to /challenge/. Bare words such as "challenge"
 * or "checkpoint" are ordinary profile text (a username, a bio) and prove
 * nothing.
 */
export function pageShowsLoginOrChallengeControls(): boolean {
	const text = document.body?.innerText.toLowerCase() ?? "";
	return (
		(text.includes("verify you are human") &&
			Boolean(document.querySelector("[data-sitekey]"))) ||
		(text.includes("welcome back") &&
			Boolean(
				document.querySelector('input[type="email"], input[name="email"]'),
			)) ||
		Boolean(
			document.querySelector(
				'input[type="password"], form[action*="/login"], input[name="verificationCode"], input[name="security_code"], form[action*="/challenge/"]',
			),
		)
	);
}

type PostsTimelineResponse = Parameters<typeof isPostsTimelineResponse>[0] & {
	json: () => Promise<unknown>;
	status: () => number;
};

/** Missing status flags are allowed by GraphQL; explicit failure or partiality is not evidence. */
function successfulFinalEnvelope(value: unknown): boolean {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const body = value as TimelineEnvelope & { is_final?: unknown; partial?: unknown };
	return body.ok !== false &&
		body.error === undefined && body.errorCode === undefined && body.error_code === undefined &&
		(body.status === undefined || body.status === "ok") &&
		body.is_final !== false && body.partial !== true &&
		body.extensions?.code !== "UNAUTHENTICATED" &&
		body.extensions?.is_final !== false && body.extensions?.partial !== true &&
		(body.errors == null || (Array.isArray(body.errors) && body.errors.length === 0));
}

async function readTimelineConnection(response: {
	json: () => Promise<unknown>;
	status: () => number;
}, page?: Page, owner?: ValidatedOwner): Promise<CompleteTimelineConnection | null> {
	const status = response.status();
	if (page) observeAuthentication(page, null, status);
	if (status < 200 || status >= 300) {
		return null;
	}
	try {
		const body = (await response.json()) as TimelineEnvelope;
		if (page) observeAuthentication(page, body, status);
		if (!successfulFinalEnvelope(body)) return null;
		const connection =
			body?.data?.xdt_api__v1__feed__user_timeline_graphql_connection;
		const edges = connection?.edges;
		const pageInfo = connection?.page_info;
		if (
			!connection ||
			!Array.isArray(edges)
		) {
			return null;
		}
		return {
			...connection,
			ownerBound: owner ? timelineOwnerMatches(body.data, connection, owner) : false,
			ownerConflict: owner ? !timelineOwnerMatches(body.data, connection, owner, false) : false,
			edges,
			page_info: pageInfo ?? null,
		};
	} catch {
		return null;
	}
}

/**
 * A paginated walk failed after earlier pages were read and validated.
 * Carries those records so the caller can emit them before it reports the
 * stream failure: the run still fails, but the prefix is not thrown away.
 */
export class PartialWalkFailure<T> extends Error {
	readonly partial: readonly T[];
	/** Set when the walk also stopped at its own page limit. */
	readonly pageProgress:
		| { stoppedAfterPages: number; pagesRead: number }
		| undefined;
	constructor(
		cause: unknown,
		partial: readonly T[],
		pageProgress?: { stoppedAfterPages: number; pagesRead: number },
	) {
		super(cause instanceof Error ? cause.message : String(cause), { cause });
		this.name = "PartialWalkFailure";
		this.partial = partial;
		this.pageProgress = pageProgress;
	}
}

/**
 * Walk the owner's own timeline feed connection to completion by navigating
 * to the profile page (which triggers the first page as a side effect of
 * rendering) and scrolling to trigger subsequent pages, capturing each
 * `PolarisProfilePostsQuery`-shaped response passively.
 */
export async function fetchAllPosts(
	page: Page,
	username: string,
	capture: CaptureSession | null,
	progress?: (
		message: string,
		extra?: Record<string, unknown>,
	) => Promise<void>,
	delay: (ms: number) => Promise<void> = politeDelay,
	postsClock: PostsClock = realPostsClock,
	expectedUserId?: string,
	pagesReadBefore = 0,
): Promise<{
	edges: InstagramTimelineEdge[];
	sourceEdgeCount: number;
	sourceEnd: boolean;
	truncated: boolean;
	ownerBound: boolean;
	/** Pages read from the top when the walk stopped at its page limit, else null. */
	stoppedAfterPages: number | null;
	pagesRead: number;
}> {
	// The profile page can only be scrolled from the top, so every run reads the
	// pages of the runs before it again and then up to POSTS_MAX_PAGES more. A
	// page count is a safe place to go on from: a saved cursor stops matching as
	// soon as one new post shifts the page boundaries.
	const pageLimit = pagesReadBefore + POSTS_MAX_PAGES;
	let stoppedAfterPages: number | null = null;
	let pagesRead = 0;
	const edges: InstagramTimelineEdge[] = [];
	const postIndexes = new Map<string, number>();
	const readableVersions = new Map<string, InstagramTimelineEdge>();
	let conflictingVersions = false;
	// Validate each observation before considering its id a duplicate. Keep the
	// raw readable snapshot separate from the merged liker sample for comparison.
	const reconcilePost = (edge: InstagramTimelineEdge, id: string): void => {
		let readable = false;
		try {
			const record = postRecord(edge);
			readable = record !== null && postsSchema.safeParse(record).success;
		} catch { /* Keep an earlier readable post, if any. */ }
		let likesReadable = true;
		const likers: NonNullable<InstagramTimelineEdge["node"]["facepile_top_likers"]> = [];
		try {
			for (const like of postLikeRecords(edge, () => { likesReadable = false; })) {
				if (!postLikesSchema.safeParse(like).success) { likesReadable = false; continue; }
				likers.push(edge.node.facepile_top_likers![Number(like.liker_ordinal)]!);
			}
		} catch { likesReadable = false; }
		if (!readable || !likesReadable) conflictingVersions = true;
		const previousVersion = readableVersions.get(id);
		if (readable) {
			if (previousVersion && !isDeepStrictEqual(previousVersion.node, edge.node)) conflictingVersions = true;
			readableVersions.set(id, edge);
		}
		const index = postIndexes.get(id);
		if (index === undefined) {
			postIndexes.set(id, edges.length);
			edges.push(edge);
			return;
		}
		const previous = edges[index]!;
		// Preserve legacy ordinals for identical repeats, including anonymous likers.
		if (isDeepStrictEqual(previous.node, edge.node)) return;
		const union: typeof likers = [];
		for (const candidate of [previous, { node: { ...edge.node, facepile_top_likers: likers } }]) {
			for (const like of postLikeRecords(candidate)) {
				if (!postLikesSchema.safeParse(like).success) continue;
				const liker = candidate.node.facepile_top_likers![Number(like.liker_ordinal)]!;
				const existing = union.findIndex(item => like.user_id
					? (item.id || item.pk) === like.user_id
					: isDeepStrictEqual(item, liker));
				if (existing < 0) union.push(liker);
				else union[existing] = liker;
			}
		}
		edges[index] = { ...(readable ? edge : previous),
			node: { ...(readable ? edge.node : previous.node), facepile_top_likers: union } };
	};
	let sawValidResponse = false;
	let ownerBound = true;
	const owner = {id: expectedUserId ?? "", username};
	let sawTerminalPage = false;
	let sourceEdgeCount = 0;
	let terminalResponse: unknown = null;
	let initialPageWasTerminal = false;
	let unrecordableSourceEdges = 0;
	const matchingResponses: PostsTimelineResponse[] = [];
	const initialResponses: PostsTimelineResponse[] = [];
	let lastConsumedIndex = -1;
	let walkGeneration = 0;
	let documentGeneration = 0;
	let acceptedDocumentGeneration: number | null = null;
	let intendedNavigationUrl: string | null = null;
	let attemptNavigationRequests = new Set<Request>();
	let intendedNavigationResponseSeen = false;
	let expectedContinuationCursor: string | null = null;
	let legacyInitialCapture: Promise<unknown | null> | null = null;
	const legacyCaptureController = new AbortController();
	const requestGenerations = new WeakMap<
		Request,
		{ document: number; walk: number }
	>();
	const pageEvents = page as Page & {
		off?: (event: "response", listener: (response: unknown) => void) => void;
		on?: (event: "response", listener: (response: unknown) => void) => void;
	};
	const onFrameNavigated = (frame: Frame): void => {
		if (frame !== page.mainFrame()) return;
		documentGeneration += 1;
		acceptedDocumentGeneration = null;
		if (intendedNavigationUrl === null || !intendedNavigationResponseSeen) return;
		try {
			const intended = new URL(intendedNavigationUrl);
			const committed = new URL(frame.url());
			if (
				committed.origin === intended.origin &&
				committed.pathname === intended.pathname
			) {
				acceptedDocumentGeneration = documentGeneration;
			}
		} catch {
			acceptedDocumentGeneration = null;
		}
	};
	const onRequest = (request: Request): void => {
		if (intendedNavigationUrl !== null) {
			try {
				if (request.isNavigationRequest()) {
					const requestUrl = new URL(request.url());
					const intendedUrl = new URL(intendedNavigationUrl);
					const redirectedFrom = request.redirectedFrom();
					if (
						request.frame() === page.mainFrame() &&
						((requestUrl.origin === intendedUrl.origin &&
							requestUrl.pathname === intendedUrl.pathname) ||
							(redirectedFrom !== null &&
								attemptNavigationRequests.has(redirectedFrom)))
					) {
						attemptNavigationRequests.add(request);
					}
				}
			} catch {
				// Requests without an inspectable main-frame navigation cannot bind a document.
			}
		}
		if (
			acceptedDocumentGeneration !== null &&
			isPostsTimelineRequest(request, page) &&
			postsRequestTargetsOwner(request, username, expectedUserId)
		) {
			requestGenerations.set(request, {
				document: acceptedDocumentGeneration,
				walk: walkGeneration,
			});
		}
	};
	const responseMatchesCursor = (
		response: PostsTimelineResponse,
		cursor: string | null,
	): boolean => postsRequestHasCursor(response.request(), cursor);
	const responseIsCurrentWalk = (response: PostsTimelineResponse): boolean => {
		const generation = requestGenerations.get(response.request() as Request);
		return (
			generation?.walk === walkGeneration &&
			generation.document === acceptedDocumentGeneration
		);
	};
	// Reconciliation consumes every observed response in arrival order. Its cursor
	// is independent of the index used to select the next pagination response.
	let reconciledIndex = -1;
	let observationFailure: Error | undefined;
	const connections = new Map<PostsTimelineResponse, CompleteTimelineConnection | null>();
	const cursorSnapshots = new Map<string, Set<string>>();
	const reconcileObserved = async (through?: PostsTimelineResponse): Promise<void> => {
		const limit = through ? matchingResponses.indexOf(through) : undefined;
		while (reconciledIndex + 1 < matchingResponses.length &&
			(limit === undefined || reconciledIndex < limit)) {
			const response = matchingResponses[++reconciledIndex]!;
			if (!responseIsCurrentWalk(response)) continue;
			const connection = await readTimelineConnection(response, page, owner);
			connections.set(response, connection);
			ownerBound &&= connection?.ownerBound === true;
			if (!connection || connection.ownerConflict) {
				observationFailure ??= new Error(connection?.ownerConflict
					? "meta_posts_owner_conflict"
					: "meta_posts_timeline_unavailable: matching timeline response was not a successful complete page");
				continue;
			}
			const cursor = JSON.stringify(valuesForVariableKeys(
				postsRequestVariables(response.request()), POSTS_CURSOR_VARIABLES,
			).filter(value => value !== null && value !== "").map(String).sort());
			const responseIds = new Set<string>();
			for (const edge of connection.edges) {
				const id = edge?.node?.id ?? edge?.node?.pk ?? edge?.node?.media_id ?? edge?.node?.code;
				if (typeof id !== "string" || !id) {
					unrecordableSourceEdges += 1;
					continue;
				}
				responseIds.add(id);
				reconcilePost(edge, id);
			}
			const previousIds = cursorSnapshots.get(cursor);
			if (previousIds && [...previousIds].some(id => !responseIds.has(id))) {
				observationFailure ??= new Error(
					"meta_posts_timeline_contradictory: a timeline response omitted posts the source had already returned",
				);
			}
			cursorSnapshots.set(cursor, new Set([...(previousIds ?? []), ...responseIds]));
			if (terminalResponse && responseMatchesCursor(response,
				initialPageWasTerminal ? null : expectedTerminalCursor)) {
				sawTerminalPage = connection.page_info?.has_next_page === false ||
					(connection.page_info?.has_next_page == null && connection.page_info?.end_cursor === null);
			}
		}
	};
	let expectedTerminalCursor: string | null = null;
	const onResponse = (response: unknown): void => {
		try {
			const navigationResponse = response as {
				request: () => Request;
				status: () => number;
				url: () => string;
			};
			if (
				intendedNavigationUrl !== null &&
				attemptNavigationRequests.has(navigationResponse.request())
			) {
				const responseUrl = new URL(navigationResponse.url());
				const intendedUrl = new URL(intendedNavigationUrl);
				intendedNavigationResponseSeen =
					navigationResponse.status() >= 200 &&
					navigationResponse.status() < 300 &&
					responseUrl.origin === intendedUrl.origin &&
					responseUrl.pathname === intendedUrl.pathname;
			}
		} catch {
			// Non-Response events cannot identify the current navigation document.
		}
		if (
			isPostsTimelineResponse(
				response as Parameters<typeof isPostsTimelineResponse>[0],
				page,
			)
		) {
			const timelineResponse = response as PostsTimelineResponse;
			if (responseIsCurrentWalk(timelineResponse)) {
				matchingResponses.push(timelineResponse);
				if (responseMatchesCursor(timelineResponse, null)) {
					initialResponses.push(timelineResponse);
				}
			}
		}
	};
	const observesResponses = typeof pageEvents.on === "function";
	const observesRequests = typeof page.on === "function";
	pageEvents.on?.("response", onResponse);
	if (observesRequests) page.on("request", onRequest);
	page.on("framenavigated", onFrameNavigated);
	const stopObserving = (): void => {
		pageEvents.off?.("response", onResponse);
		if (observesRequests) page.off("request", onRequest);
		page.off("framenavigated", onFrameNavigated);
	};

	let walk: Awaited<ReturnType<typeof walkPagesWithCeiling>>;
	try {
		walk = await walkPagesWithCeiling({
			fetchPage: async (pageNumber) => {
				if (pageNumber === 1) {
					expectedContinuationCursor = null;
				}
				const expectedCursor =
					pageNumber === 1 ? null : expectedContinuationCursor;
				const queued = (): PostsTimelineResponse | undefined => {
					if (!observesResponses) return undefined;
					for (
						let index = lastConsumedIndex + 1;
						index < matchingResponses.length;
						index += 1
					) {
						const candidate = matchingResponses[index];
						if (candidate && responseMatchesCursor(candidate, expectedCursor)) {
							return candidate;
						}
					}
					return undefined;
				};
				let response = pageNumber === 1 ? undefined : queued();
				if (response === undefined) {
					const responsePromise: Promise<PostsTimelineResponse | null> = page
						.waitForResponse(
							(candidate) =>
								isPostsTimelineResponse(candidate, page) &&
								responseIsCurrentWalk(candidate as PostsTimelineResponse) &&
								responseMatchesCursor(
									candidate as PostsTimelineResponse,
									expectedCursor,
								),
							{ timeout: 15_000 },
						)
						.then((response) => response as PostsTimelineResponse)
						.catch(() => null);
					if (pageNumber === 1) {
						if (
							!(await safeGoto(
								page,
								`${INSTAGRAM_ORIGIN}/${encodeURIComponent(username)}/`,
								() => {
									// Requests and responses from each navigation attempt are
									// isolated; a delayed response from a failed attempt cannot
									// certify the successful retry.
									walkGeneration += 1;
									intendedNavigationUrl = `${INSTAGRAM_ORIGIN}/${encodeURIComponent(username)}/`;
									acceptedDocumentGeneration = null;
									attemptNavigationRequests = new Set();
									intendedNavigationResponseSeen = false;
									initialResponses.length = 0;
									lastConsumedIndex = matchingResponses.length - 1;
								},
							))
						) {
							throw new Error(
								"meta_posts_navigation_failed: profile timeline did not load",
							);
						}
						legacyInitialCapture = waitForLegacyPostsCapture(
							initialResponses,
							postsClock,
							legacyCaptureController.signal,
						);
					} else {
						try {
							await page.evaluate(() =>
								window.scrollTo(0, document.body.scrollHeight),
							);
						} catch {
							throw new Error(
								"meta_posts_navigation_failed: timeline page did not advance",
							);
						}
					}
					let awaited = await responsePromise;
					if (!awaited && pageNumber === 1) {
						awaited =
							(await legacyInitialCapture) as PostsTimelineResponse | null;
						if (!awaited) {
							const fallbackResponse = page
								.waitForResponse(
									(candidate) =>
										isPostsTimelineResponse(candidate, page) &&
										responseIsCurrentWalk(candidate as PostsTimelineResponse) &&
										responseMatchesCursor(
											candidate as PostsTimelineResponse,
											expectedCursor,
										),
									{ timeout: 15_000 },
								)
								.catch(() => null);
							try {
								await page.evaluate(() =>
									window.scrollTo(0, document.body.scrollHeight),
								);
							} catch {
								throw new Error(
									"meta_posts_navigation_failed: initial timeline fallback scroll failed",
								);
							}
							awaited = await fallbackResponse;
						}
					}
					if (!awaited) {
						return false;
					}
					response =
						queued() ??
						(awaited && responseIsCurrentWalk(awaited) ? awaited : undefined);
					if (!response) {
						return false;
					}
				}
				// waitForResponse is also an observation when the event listener did
				// not receive this response (for example, an adapter without fan-out).
				if (!matchingResponses.includes(response)) matchingResponses.push(response);
				const consumedIndex = matchingResponses.indexOf(response);
				if (consumedIndex >= 0) {
					lastConsumedIndex = consumedIndex;
				}
				const before = edges.length;
				await reconcileObserved(response);
				const connection = connections.get(response) ?? null;
				ownerBound &&= connection?.ownerBound === true;
				if (!connection) {
					throw new Error(
						"meta_posts_timeline_unavailable: matching timeline response was not a successful complete page",
					);
				}
				if (connection.ownerConflict) throw new Error("meta_posts_owner_conflict");
				sawValidResponse = true;
				pagesRead = pageNumber;
				sourceEdgeCount += connection.edges.length;
				capture?.captureHttp(
					`posts-page-${String(pageNumber - 1).padStart(3, "0")}`,
					connection,
					{ status: response.status() },
				);
				await progress?.("Fetched Instagram posts page", {
					item_count: edges.length - before,
					page_index: pageNumber,
					total_seen: edges.length,
				});
				const pageInfo = connection?.page_info;
				if (
					pageInfo?.has_next_page === true &&
					(typeof pageInfo.end_cursor !== "string" || !pageInfo.end_cursor)
				) {
					throw new Error(
						"meta_posts_cursor_unavailable: continuing timeline page had no cursor",
					);
				}
				expectedContinuationCursor = pageInfo?.end_cursor ?? null;
				if (pageInfo?.has_next_page === true && pageNumber >= pageLimit) {
					stoppedAfterPages = pageNumber;
					return false;
				}
				if (pageInfo?.has_next_page === false ||
					(pageInfo?.has_next_page == null && pageInfo?.end_cursor === null)) {
					sawTerminalPage = true;
					terminalResponse = response;
					expectedTerminalCursor = expectedCursor;
					initialPageWasTerminal ||= pageNumber === 1;
					return false;
				}
				if (pageInfo?.has_next_page !== true) return false;
				await delay(1500);
				return true;
			},
			maxPages: pageLimit,
		});
	} catch (error) {
		legacyCaptureController.abort();
		await reconcileObserved();
		stopObserving();
		throw sawValidResponse && edges.length > 0
			? new PartialWalkFailure(error, edges)
			: error;
	}
	if (!initialPageWasTerminal) {
		legacyCaptureController.abort();
	}

	if (!sawValidResponse) {
		stopObserving();
		throw new Error(
			"meta_posts_response_not_observed: profile page never triggered the posts timeline request",
		);
	}
	try {
		if (sawTerminalPage && initialPageWasTerminal) await legacyInitialCapture;
		legacyCaptureController.abort();
		await reconcileObserved();
		if (initialPageWasTerminal) sourceEdgeCount = edges.length + unrecordableSourceEdges;
		if (observationFailure) throw observationFailure;
	} catch (error) {
		legacyCaptureController.abort();
		stopObserving();
		throw edges.length > 0 ? new PartialWalkFailure(error, edges) : error;
	}
	stopObserving();
	// The scan still starts at the head next time. Only retain progress from
	// an owner-bound, valid walk that hit its own page limit; never certify
	// the unreadable rows or carry progress from a failed response.
	const pageProgress = ownerBound && stoppedAfterPages !== null ? { stoppedAfterPages, pagesRead } : undefined;
	if (conflictingVersions) {
		throw new PartialWalkFailure(
			new Error("meta_posts_timeline_contradictory: post versions changed or were unreadable"),
			edges, pageProgress,
		);
	}
	if (unrecordableSourceEdges > 0) {
		throw new PartialWalkFailure(
			new Error("meta_posts_unrecordable_edges: posts included unreadable ids"),
			edges, pageProgress,
		);
	}
	return { edges, sourceEdgeCount, sourceEnd: sawTerminalPage, truncated: walk.truncated || stoppedAfterPages !== null, ownerBound, stoppedAfterPages, pagesRead };
}

// ─── Following (paginated friendships listing) ─────────────────────────────

export async function fetchAllFollowing(
	page: Page,
	userId: string,
	capture: CaptureSession | null,
	progress?: (
		message: string,
		extra?: Record<string, unknown>,
	) => Promise<void>,
	delay: (ms: number) => Promise<void> = politeDelay,
	username = "",
	resumeCursor: string | null = null,
	resumeHeadIds: readonly string[] = [],
): Promise<{ sourceEnd: boolean; truncated: boolean; users: InstagramFollowingUser[]; ownerBound: boolean; ownerConflict: boolean; nextCursor: string | null; resumed: boolean; headIds: string[]; unreadableRows: number }> {
	const users: InstagramFollowingUser[] = [];
	let maxId: string | null = null;
	let lastNextMaxId: string | null = null;
	let seeked = false;
	let headIds: string[] = [];
	let sourceEnd = false;
	let ownerBound = true;
	let ownerConflict = false;
	let unreadableRows = 0;

	const walk = await walkPagesWithCeiling({
		fetchPage: async (pageNumber) => {
			const qs = new URLSearchParams({ count: String(FOLLOWING_PAGE_LIMIT) });
			if (maxId) {
				qs.set("max_id", maxId);
			}
			const { json, status } = await readWithRetry(
				() => instagramFetch<InstagramFollowingPage>(
					page,
					`/api/v1/friendships/${userId}/following/?${qs.toString()}`,
					{ "x-ig-app-id": "936619743392459" },
				),
				delay,
				(answer) => authenticationRejected(answer.json, answer.status),
			);
			observeAuthentication(page, json, status);
			ownerBound &&= inventoryResponseOwnerMatches(json, {id: userId, username});
			// An absent response owner is allowed only with an owner-bound exact profile total.
			ownerConflict ||= !inventoryResponseOwnerMatches(json, {id: userId, username}, false);
			capture?.captureHttp(
				`following-page-${String(pageNumber - 1).padStart(3, "0")}`,
				json,
				{ status },
			);
			if (
				status < 200 ||
				status >= 300 ||
				!json ||
				(json.status !== undefined && json.status !== "ok") ||
				json.error !== undefined ||
				!Array.isArray(json.users) ||
				(json.next_max_id != null && typeof json.next_max_id !== "string") ||
				(json.has_more != null && typeof json.has_more !== "boolean") ||
				(json.has_more === true && !json.next_max_id) ||
				(json.has_more === false && Boolean(json.next_max_id))
			) {
				throw new Error(
					"meta_following_page_unavailable: following response did not prove a successful page",
				);
			}
			if (ownerConflict) throw new Error("meta_following_owner_conflict");
			const pageUsers: InstagramFollowingUser[] = [];
			for (const user of json.users) {
				try {
					const record = user && typeof user === "object" ? followingRecord(user) : null;
					if (record && followingSchema.safeParse(record).success) {
						pageUsers.push(user);
						continue;
					}
				} catch { /* A malformed row is not a malformed page. */ }
				unreadableRows += 1;
			}
			// Preserve the readable subset of this page as well as earlier pages.
			users.push(...pageUsers);
			if (pageNumber === 1) {
				headIds = pageUsers
					.map((user) => followingRecord(user)?.id)
					.filter((id): id is string => typeof id === "string" && id.length > 0)
					.slice(0, RESUME_HEAD_IDS);
			}
			await progress?.("Fetched Instagram following page", {
				item_count: pageUsers.length,
				page_index: pageNumber,
				total_seen: users.length,
			});
			sourceEnd = json.has_more === false;
			if (!json?.next_max_id) {
				return false;
			}
			lastNextMaxId = json.next_max_id;
			// The head page is always read first (new follows arrive there).
			// Seek straight to the saved position instead of re-walking the
			// pages earlier syncs read only when the head page still shows a
			// row the stopped run saw at the head; otherwise more than a page
			// of new rows may sit in between, so walk on page by page.
			maxId = json.next_max_id;
			if (pageNumber === 1 && resumeCursor !== null) {
				if (resumeCursor === json.next_max_id) {
					seeked = true;
				} else if (
					pageUsers.some((user) => {
						const id = followingRecord(user)?.id;
						return id !== undefined && resumeHeadIds.includes(id);
					})
				) {
					seeked = true;
					maxId = resumeCursor;
				}
			}
			await delay(800);
			return true;
		},
		maxPages: FOLLOWING_MAX_PAGES,
	}).catch((error: unknown) => {
		// Pages read and validated before the failure are not thrown away.
		throw users.length > 0
			? new PartialWalkFailure(error, dedupeFollowingByUsername(users))
			: error;
	});

	return { sourceEnd, truncated: walk.truncated, users: dedupeFollowingByUsername(users), ownerBound, ownerConflict, nextCursor: walk.truncated ? lastNextMaxId : null, resumed: seeked, headIds, unreadableRows };
}

// ─── Ads (Accounts Center DOM scrape) ──────────────────────────────────────

// Interface rows of the ad-topics dialog: "Special topics" and "See less",
// each followed by its own description (confirmed live 2026-10-16).
const NON_TOPIC_RE = /^(?:special topics?|see less)(?:\s|$)/i;
const AD_TOPICS_EMPTY_MESSAGES = [
	"You don't currently have any activity-based topics",
] as const;

type AdsDialogClassification =
	| { complete: boolean; items: string[]; kind: "data" }
	| { hasPositiveSourceTotal?: true; kind: "loading" }
	| { hasPositiveSourceTotal?: true; kind: "verified_empty" }
	| { hasPositiveSourceTotal?: true; kind: "unavailable" };

type AdsSettleClock = {
	now: () => number;
	sleep: (ms: number) => Promise<void>;
};

const realAdsSettleClock: AdsSettleClock = {
	now: () => Date.now(),
	sleep: politeDelay,
};

/** Classify a visible Accounts Center list without treating a blank shell as empty. */
export function classifyAdsDialogInPage(args: {
	/** Further exact copy the source uses for an empty list (live ad topics). */
	alternateEmptyMessages?: readonly string[];
	emptyMessage: string;
	/** The scraper clicked the expansion control until it was gone, so a list
	 *  with no ARIA totals is the whole list the source offers. "dialog": the
	 *  control (View all) reached every list in the dialog: it added a list, or
	 *  every list present at the start grew or was replaced. "list": the control
	 *  extends one list (See more, or View all that left a list unchanged), so it
	 *  proves only a dialog with one list.
	 *  Supplied totals still must agree. */
	expansionExhausted?: "dialog" | "list";
	traversalToken?: string;
	requiredAffordance?: string;
	/** Rows are themselves controls (live advertiser rows), so their text
	 *  counts even though it sits inside a control. */
	rowsAreControls?: true;
	uiOnlyPatternSource?: string;
}): AdsDialogClassification {
	const [normalize] = [
		(text: string): string => text.replace(/\s+/g, " ").trim(),
	] as const;
	const controlSelector = 'a, button, [role="button"], [role="link"]';
	const [visible] = [
		(element: Element): boolean => {
			if (!element.isConnected) return false;
			const rect = element.getBoundingClientRect();
			for (
				let current: Element | null = element;
				current;
				current = current.parentElement
			) {
				const style = getComputedStyle(current);
				if (
					style.display === "none" ||
					style.visibility === "hidden" ||
					style.visibility === "collapse" ||
					style.opacity === "0"
				) {
					return false;
				}
			}
			return rect.width > 0 && rect.height > 0;
		},
	] as const;
	const [visibleText] = [
		(element: Element, excludeControls = false): string => {
			const text: string[] = [];
			const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
			for (let node = walker.nextNode(); node; node = walker.nextNode()) {
				const parent = node.parentElement;
				if (!parent || !visible(parent)) continue;
				const control = parent.closest(controlSelector);
				if (excludeControls && control && (!args.requiredAffordance ||
					normalize(control.textContent ?? "") === args.requiredAffordance)) continue;
				const value = normalize(node.textContent ?? "");
				if (value) text.push(value);
			}
			return normalize(text.join(" "));
		},
	] as const;
	const dialogs = Array.from(
		document.querySelectorAll('[role="dialog"]'),
	).filter(visible);
	const dialog = dialogs.find(
		(candidate) => candidate.querySelector('[role="list"]') !== null,
	);
	if (!dialog) return { kind: "unavailable" };
	if (args.traversalToken) {
		const state = (document as Document & { __pdppAdsTraversal?: AdsTraversalState }).__pdppAdsTraversal;
		if (!state || state.token !== args.traversalToken || state.failed ||
			state.dialog !== dialog || state.url !== document.URL) return {kind: "unavailable"};
	}
	const text = visibleText(dialog);
	const [readPositiveInteger] = [
		(raw: string | null): number | null => {
			const trimmed = raw?.trim();
			if (!trimmed || !/^\d+$/.test(trimmed)) return null;
			const value = Number(trimmed);
			return Number.isSafeInteger(value) ? value : null;
		},
	] as const;
	const hasPositiveSourceTotal = Array.from(
		dialog.querySelectorAll('[role="list"], [role="listitem"]'),
	).some(
		(element) =>
			(readPositiveInteger(element.getAttribute("aria-setsize")) ?? 0) > 0 ||
			(readPositiveInteger(element.getAttribute("aria-rowcount")) ?? 0) > 0,
	);
	const loading: AdsDialogClassification = hasPositiveSourceTotal
		? { hasPositiveSourceTotal: true, kind: "loading" }
		: { kind: "loading" };
	const unavailable: AdsDialogClassification = hasPositiveSourceTotal
		? { hasPositiveSourceTotal: true, kind: "unavailable" }
		: { kind: "unavailable" };
	const [styleVisible] = [
		(element: Element): boolean => {
			for (
				let current: Element | null = element;
				current;
				current = current.parentElement
			) {
				const style = getComputedStyle(current);
				if (
					style.display === "none" ||
					style.visibility === "hidden" ||
					style.visibility === "collapse" ||
					style.opacity === "0"
				) {
					return false;
				}
			}
			return element.isConnected;
		},
	] as const;
	if (
		dialog.matches('[aria-busy="true"]') ||
		// A loading indicator can be an empty, zero-size element; only a
		// style-hidden one is ignored.
		Array.from(
			dialog.querySelectorAll('[aria-busy="true"], [role="progressbar"]'),
		).some(styleVisible) ||
		/\b(?:loading|please wait)\b/i.test(text)
	) {
		return loading;
	}
	if (
		Array.from(dialog.querySelectorAll('[role="alert"]')).some(visible) ||
		/\b(?:could not be loaded|try again|temporarily unavailable|something went wrong|error loading)\b/i.test(
			text,
		)
	) {
		return unavailable;
	}
	const uiOnlyPattern = args.uiOnlyPatternSource
		? new RegExp(args.uiOnlyPatternSource, "i")
		: null;
	const [isKnownUiText] = [
		(text: string): boolean =>
			text === args.requiredAffordance ||
			text === "Removed categories" ||
			(uiOnlyPattern?.test(text) ?? false),
	] as const;
	const [hasHiddenRealText] = [
		(element: Element): boolean => {
			const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
			for (let node = walker.nextNode(); node; node = walker.nextNode()) {
				const parent = node.parentElement;
				if (!parent || visible(parent)) continue;
				const control = parent.closest(controlSelector);
				if (args.rowsAreControls !== true && control && isKnownUiText(normalize(control.textContent ?? ""))) continue;
				const value = normalize(node.textContent ?? "");
				if (value) return true;
			}
			return false;
		},
	] as const;
	// Hidden rows in hidden lists remain source evidence in the active dialog,
	// unless a hidden row repeats a row that is visible: the earlier screen of a
	// View all dialog stays in the DOM, and no data is lost behind it.
	const visibleRowTexts = new Set(
		Array.from(dialog.querySelectorAll('[role="listitem"]'))
			.filter(visible)
			.map((row) => normalize(row.textContent ?? "")),
	);
	const [hasUnreadHiddenText] = [
		(row: Element): boolean =>
			hasHiddenRealText(row) &&
			(visible(row) || !visibleRowTexts.has(normalize(row.textContent ?? ""))),
	] as const;
	if (Array.from(dialog.querySelectorAll('[role="listitem"]')).some(hasUnreadHiddenText)) return loading;
	const items: string[] = [];
	let allListsComplete = true;
	let sawUnknownList = false;
	const lists = Array.from(dialog.querySelectorAll('[role="list"]')).filter(
		(currentList) => {
			if (visible(currentList)) return true;
			// A source empty renderer can accompany a zero-height empty list shell.
			// Hidden lists or unresolved rows cannot use that exception.
			return (
				currentList.querySelector('[role="listitem"]') === null &&
				styleVisible(currentList)
			);
		},
	);
	if (lists.length === 0) return unavailable;
	for (const currentList of lists) {
		const listItems: string[] = [];
		let knownUiRows = 0;
		const advertisedCounts = [
			readPositiveInteger(currentList.getAttribute("aria-setsize")),
			readPositiveInteger(currentList.getAttribute("aria-rowcount")),
			...Array.from(currentList.querySelectorAll('[role="listitem"]')).flatMap(
				(row) => [
				readPositiveInteger(row.getAttribute("aria-setsize")),
				readPositiveInteger(row.getAttribute("aria-rowcount")),
				],
			),
		].filter((count): count is number => count !== null);
		const visibleRows = Array.from(
			currentList.querySelectorAll('[role="listitem"]'),
		).filter(visible);
		for (const row of visibleRows) {
			if (hasHiddenRealText(row)) return loading;
			const fullText = visibleText(row);
			if (!fullText) {
				// A visible semantic row without a readable label is not
				// evidence that the list was fully read.
				sawUnknownList = true;
				continue;
			}
			const hasControl = Array.from(row.querySelectorAll(controlSelector)).some(
				visible,
			);
			if (args.requiredAffordance) {
				const requiredAffordance = args.requiredAffordance;
				const hasAffordance = Array.from(
					row.querySelectorAll(controlSelector),
				).some(
					// Exact: the "Removed categories" link is interface, not a
					// category's own Remove control.
					(control) =>
						visible(control) && visibleText(control) === requiredAffordance,
				);
				if (!hasAffordance) {
					// Only a row that is one control and nothing else proves an interface row.
					const rowControls = Array.from(row.querySelectorAll(controlSelector));
					const onlyControl = rowControls.length === 1 &&
						normalize(row.textContent ?? "") === normalize(rowControls[0]?.textContent ?? "");
					if (onlyControl && isKnownUiText(fullText)) knownUiRows += 1;
					else if (hasControl) sawUnknownList = true;
					continue;
				}
			}
			const itemText =
				(uiOnlyPattern || args.requiredAffordance) && hasControl && args.rowsAreControls !== true
					? visibleText(row, true)
					: fullText;
			if (!itemText || (args.rowsAreControls === true && hasControl && (uiOnlyPattern?.test(itemText) ?? false))) {
				if (isKnownUiText(fullText) || isKnownUiText(itemText)) knownUiRows += 1;
				else if (hasControl) sawUnknownList = true;
				continue;
			}
			listItems.push(itemText);
			items.push(itemText);
		}
		if (
			Array.from(currentList.querySelectorAll('[role="listitem"]')).some(
				(row) => !visible(row) && hasUnreadHiddenText(row),
			)
		) {
			return loading;
		}
		if (listItems.length === 0) {
			if (advertisedCounts.some((count) => count > 0)) {
				return loading;
			}
			// A list of only recognized interface rows is chrome, not an
			// unrecognized section.
			if (lists.length > 1 && knownUiRows === 0) sawUnknownList = true;
			continue;
		}
		const rowPositions = Array.from(
			currentList.querySelectorAll('[role="listitem"]'),
		)
			.filter(visible)
			.map((row) => readPositiveInteger(row.getAttribute("aria-posinset")))
			.filter((value): value is number => value !== null);
		// Every supplied list/row count is evidence; precedence hides conflicts.
		const sourceTotal = advertisedCounts.length > 0 &&
			advertisedCounts.every((count) => count === advertisedCounts[0])
			? (advertisedCounts[0] ?? null) : null;
		const positionsProveComplete =
			rowPositions.length === 0
				? true
				: rowPositions.length === listItems.length &&
					rowPositions
						.slice()
						.sort((a, b) => a - b)
						.every((position, index) => position === index + 1);
		const totalProvesComplete =
			advertisedCounts.length === 0
				? args.expansionExhausted === "dialog" ||
					(args.expansionExhausted === "list" && lists.length === 1)
				: sourceTotal !== null && sourceTotal === listItems.length;
		allListsComplete &&= totalProvesComplete && positionsProveComplete;
	}
	if (items.length > 0) {
		return {
			complete: allListsComplete && !sawUnknownList,
			items,
			kind: "data",
		};
	}
	// Any hidden row with text, in any list of the dialog (including a hidden
	// list), may still be revealed, so it is not an empty list yet.
	const hasHiddenRowEvidence = Array.from(
		dialog.querySelectorAll('[role="listitem"]'),
	).some((row) => !visible(row) && normalize(row.textContent ?? "") !== "");
	if (hasHiddenRowEvidence) return loading;
	if (sawUnknownList) return unavailable;

	const [canonical] = [
		(value: string): string =>
			normalize(value).replace(/[\u2018\u2019]/g, "'").toLowerCase(),
	] as const;
	const expectedMessages = [
		args.emptyMessage,
		...(args.alternateEmptyMessages ?? []),
	].map(canonical);
	const hasExactVisibleMessage =
		expectedMessages.includes(canonical(visibleText(dialog))) ||
		Array.from(dialog.querySelectorAll("*")).some(
			(element) =>
				visible(element) &&
				expectedMessages.includes(canonical(visibleText(element))),
		);
	if (hasExactVisibleMessage && hasPositiveSourceTotal) return loading;
	return hasExactVisibleMessage ? { kind: "verified_empty" } : unavailable;
}

/**
 * Scrape all `[role="listitem"]` text within the first open ARIA dialog on
 * the page. Shared by advertisers and ad-topics collection — both legacy
 * connectors used this identical selector chain.
 */
async function scrapeDialogListItems(
	page: Page,
	emptyMessage: string,
	uiOnlyPattern?: RegExp,
	clock: AdsSettleClock = realAdsSettleClock,
	extra: Partial<Parameters<typeof classifyAdsDialogInPage>[0]> = {},
): Promise<{ items: string[]; reached: boolean; step: AdsSurfaceStep | null }> {
	const result = await waitForStableAdsDialog(
		page,
		{
			...extra,
			emptyMessage,
			...(uiOnlyPattern ? { uiOnlyPatternSource: uiOnlyPattern.source } : {}),
		},
		clock,
	);
	return {
		items: result?.kind === "data" ? result.items : [],
		reached:
			result?.kind === "verified_empty" ||
			(result?.kind === "data" && result.complete),
		step:
			result?.kind === "unavailable" || result === null
				? "destination_list_not_found"
				: result.kind === "data" && !result.complete
					? "destination_list_not_found"
					: result.kind === "verified_empty"
						? "reached_empty"
						: null,
	};
}

/**
 * Read one ads section from its dialog, then check it against the list that
 * Instagram sent for it. When every row read is in that list, the section is
 * the whole list. A row that is not in it, or no such list, proves nothing.
 */
export async function scrapeWithAdsSource<T extends string | AdsSourceRow>(
	page: Page,
	surface: AdsSurface,
	observe: boolean,
	scrape: () => Promise<ReachedScrape<T>>,
	fromRow: (row: AdsSourceRow) => T,
): Promise<ReachedScrape<T>> {
	const payloads: unknown[] = [];
	const reads: Promise<void>[] = [];
	const onResponse = (response: Response): void => {
		if (!response.url().startsWith(`${ACCOUNTS_CENTER_ORIGIN}/`) || !/\/graphql(?:[/?]|$)/.test(response.url())) return;
		reads.push(Promise.resolve().then(() => response.text())
			.then((body) => { payloads.push(...adsPayloadsOf(body)); })
			.catch((): undefined => undefined));
	};
	const current = async (): Promise<AdsSourceList | null> => {
		const preloaded = await page.evaluate(readPreloadedAdsPayloadsInPage, ADS_SOURCE_FIELDS)
			.catch((): undefined => undefined);
		await Promise.all(reads);
		return readAdsSourceList(surface, [...(Array.isArray(preloaded) ? preloaded : []), ...payloads]);
	};
	if (observe) page.on("response", onResponse);
	try {
		const read = await scrape();
		let source = await current();
		if (source?.moreBehind !== undefined) {
			const first = source.rows;
			source = observe && await openAllAdTopics(page, source.moreBehind) ? await current() : null;
			// The full list must hold what the first screen showed.
			if (source && (source.moreBehind !== undefined ||
				!first.every((row) => source?.rows.some((full) => full.name === row.name)))) source = null;
		}
		if (!source) return read;
		const nameOf = (item: T): string => typeof item === "string" ? item : item.name;
		const items = [...new Map(source.rows.map((row) => [row.name, fromRow(row)])).values()];
		const known = new Set(items.map(nameOf));
		const extra = read.items.filter((item) => !known.has(nameOf(item)));
		return extra.length > 0
			? { items: [...items, ...extra], reached: false, step: "source_rows_differ", surface }
			: { items, reached: true, step: items.length === 0 ? "reached_empty" : null, surface };
	} finally {
		if (observe) page.off("response", onResponse);
	}
}

/** Open the full ad-topics list, which the page keeps behind its own button. */
async function openAllAdTopics(page: Page, label: string): Promise<boolean> {
	if (!label || !(await safeGoto(page, `${ACCOUNTS_CENTER_ORIGIN}/ads/ad_topics/`))) return false;
	const button = page.locator('[role="dialog"] [role="button"], [role="dialog"] button')
		.filter({ hasText: label }).first();
	let requested = false;
	let settled = false;
	const onRequest = (request: Request): void => { requested ||= /\/graphql(?:[/?]|$)/.test(request.url()); };
	// A button that is still there and asked the server for nothing lost its click.
	const clickAgain = async (): Promise<void> => {
		await politeDelay(ADS_RECLICK_LINK_MS);
		if (settled || requested || !(await button.isVisible())) return;
		await button.click({ timeout: ADS_RECLICK_LINK_MS });
		return clickAgain();
	};
	try {
		const answer = page.waitForResponse(async (response) =>
			/\/graphql(?:[/?]|$)/.test(response.url()) &&
			readAdsSourceList("ad_topics", adsPayloadsOf(await response.text().catch(() => ""))) !== null,
		{ timeout: ADS_DIALOG_TIMEOUT_MS }).finally(() => { settled = true; });
		const click = button.waitFor({ timeout: ADS_DIALOG_TIMEOUT_MS }).then(() => {
			page.on("request", onRequest);
			return button.click({ timeout: ADS_DIALOG_TIMEOUT_MS });
		});
		void click.then(clickAgain).catch((): undefined => undefined);
		await Promise.all([answer, click]);
		return true;
	} catch {
		return false;
	} finally {
		page.off("request", onRequest);
	}
}

/** An account with no categories gets a dialog with no list in it at all. */
async function categoriesDialogSaysEmpty(page: Page, clock: AdsSettleClock): Promise<boolean> {
	const says = async (): Promise<boolean> => (await page.evaluate(() => {
		const dialog = Array.from(document.querySelectorAll('[role="dialog"]')).find((candidate) => {
			const rect = candidate.getBoundingClientRect();
			return rect.width > 0 && rect.height > 0;
		});
		if (!dialog || dialog.matches('[aria-busy="true"]') ||
			dialog.querySelector('[role="listitem"], [role="alert"], [role="progressbar"], [aria-busy="true"]')) return false;
		const texts = Array.from(dialog.querySelectorAll("*"))
			.map((element) => (element.textContent ?? "").replace(/\s+/g, " ").trim());
		return texts.includes("Categories associated with you") && texts.includes("No categories to show");
	}).catch((): undefined => undefined)) === true;
	if (!(await says())) return false;
	await clock.sleep(ADS_EMPTY_LIST_SETTLE_MS);
	return says();
}

async function waitForStableAdsDialog(
	page: Page,
	args: Parameters<typeof classifyAdsDialogInPage>[0],
	clock: AdsSettleClock = realAdsSettleClock,
): Promise<AdsDialogClassification | null> {
	const deadline = clock.now() + ADS_DIALOG_TIMEOUT_MS;
	let firstSeenAt = 0;
	let lastSignature: string | null = null;
	let sawData = false;
	let sawPositiveSourceTotal = false;
	while (clock.now() < deadline) {
		const classification = await page.evaluate(classifyAdsDialogInPage, args);
		sawData ||= classification.kind === "data";
		sawPositiveSourceTotal ||=
			classification.kind !== "data" &&
			classification.hasPositiveSourceTotal === true;
		if (classification.kind === "loading") {
			firstSeenAt = 0;
			lastSignature = null;
		} else {
			const signature = JSON.stringify(classification);
			if (signature !== lastSignature) {
				firstSeenAt = clock.now();
				lastSignature = signature;
			} else if (clock.now() - firstSeenAt >= ADS_EMPTY_LIST_SETTLE_MS) {
				// Rows seen earlier contradict a later empty message, so the
				// empty message cannot prove the list empty.
				return classification.kind === "verified_empty" &&
					(sawData || sawPositiveSourceTotal)
					? { kind: "unavailable" }
					: classification;
			}
		}
		await clock.sleep(250);
	}
	return null;
}

/** Wait for a list shell; classification settles source evidence separately. */
async function waitForAdsList(page: Page): Promise<boolean> {
	const shellReady = await waitForAdsCondition(page, () =>
		Boolean(document.querySelector('[role="dialog"] [role="list"]')),
	);
	return shellReady;
}

// The Ads page shows its controls before its scripts handle them, and a click
// made in that time is lost: a first click on "Manage info" can open nothing
// while a second one half a second later works. The helpers below click again,
// but only a control that opens a tab or a list, and never once that tab or a
// dialog is open.
const ADS_RECLICK_TAB_MS = 500;
const ADS_RECLICK_LINK_MS = 1_000;
const ADS_CLICK_POLL_MS = 100;
const ADS_OPEN_TIMEOUT_MS = 8_000;
const ADS_LEGACY_ADVERTISERS_SELECTOR =
	'[role="button"][aria-label*="advertiser" i], button[aria-label*="advertiser" i]';
// The list of advertisers whose ads the owner saw is another list, so its button
// ("See all advertisers you saw ads from") is never this section's control.
const ADS_LEGACY_ADVERTISERS_LABEL = "^(?:(?:see|view) all )?(?:your )?advertisers?\\b(?!.*\\b(?:saw|seen|shown)\\b)";
const ADS_LEGACY_GRACE_MS = 3_000;
const ADS_PANEL_LINK_SELECTOR =
	'[role="tabpanel"] a, [role="tabpanel"] [role="link"], [role="tabpanel"] button, [role="tabpanel"] [role="button"]';
let adsClickSequence = 0;

/** Open the "Manage info" tab and wait for the link that opens a section.
 * Returns null, or the step that failed. */
async function openManageInfoTab(page: Page, linkText: string): Promise<AdsSurfaceStep | null> {
	const args = {
		linkSelector: ADS_PANEL_LINK_SELECTOR, linkText,
		reclickMs: ADS_RECLICK_TAB_MS, token: `tab-${++adsClickSequence}`,
	};
	const ready = await page.waitForFunction((args) => {
		const doc = document as Document & { __pdppAdsTab?: { at: number; token: string } };
		const tab = Array.from(document.querySelectorAll('[role="tab"]')).find((candidate) =>
			(candidate.textContent ?? "").includes("Manage info")) as HTMLElement | undefined;
		// Destructured, so that the bundler adds no name helper the page lacks.
		const [hasLink] = [(): boolean => Array.from(document.querySelectorAll(args.linkSelector))
			.some((link) => (link.textContent ?? "").includes(args.linkText))] as const;
		const last = doc.__pdppAdsTab?.token === args.token ? doc.__pdppAdsTab.at : null;
		const selected = tab?.getAttribute("aria-selected") === "true";
		if ((selected || last !== null) && hasLink()) return true;
		if (!tab || selected || (last !== null && Date.now() - last < args.reclickMs)) return false;
		doc.__pdppAdsTab = { at: Date.now(), token: args.token };
		tab.click();
		return hasLink();
	}, args, { polling: ADS_CLICK_POLL_MS, timeout: ADS_OPEN_TIMEOUT_MS })
		.then(() => true, () => false);
	if (ready) return null;
	const opened = await page.evaluate(() =>
		Array.from(document.querySelectorAll('[role="tab"]')).some((candidate) =>
			(candidate.textContent ?? "").includes("Manage info") && candidate.getAttribute("aria-selected") !== "false"),
	).catch(() => true);
	return opened ? "link_not_found" : "tab_not_opened";
}

/** Click the control that opens a section and wait for the list in its dialog.
 * Returns null, or the step that failed. */
async function openAdsListDialog(
	page: Page, selector: string, text: string, notFound: AdsSurfaceStep, labelPattern = "",
): Promise<AdsSurfaceStep | null> {
	const args = { labelPattern, reclickMs: ADS_RECLICK_LINK_MS, selector, text, token: `dialog-${++adsClickSequence}` };
	type Opening = { at: number; before: Element[]; token: string; url: string };
	const ready = await page.waitForFunction((args) => {
		const doc = document as Document & { __pdppAdsDialog?: Opening };
		const [hasList] = [(): boolean => Boolean(document.querySelector('[role="dialog"] [role="list"]'))] as const;
		const dialogs = Array.from(document.querySelectorAll('[role="dialog"]'));
		const opening = doc.__pdppAdsDialog?.token === args.token ? doc.__pdppAdsDialog : null;
		if (opening && hasList()) return true;
		const control = Array.from(document.querySelectorAll(args.selector))
			.find((candidate) => (candidate.textContent ?? "").includes(args.text) &&
				new RegExp(args.labelPattern, "i").test(candidate.getAttribute("aria-label") ?? "")) as HTMLElement | undefined;
		if (!control) return false;
		if (opening) {
			if (Date.now() - opening.at < args.reclickMs || document.URL !== opening.url) return false;
			if (document.querySelector('[role="progressbar"], [aria-busy="true"]')) return false;
			if (dialogs.some((dialog) => {
				const rect = dialog.getBoundingClientRect();
				return !opening.before.includes(dialog) || (rect.width > 0 && rect.height > 0);
			})) return false;
		}
		doc.__pdppAdsDialog = {
			at: Date.now(), before: opening?.before ?? dialogs, token: args.token, url: document.URL,
		};
		control.click();
		return hasList();
	}, args, { polling: ADS_CLICK_POLL_MS, timeout: ADS_OPEN_TIMEOUT_MS })
		.then(() => true, () => false);
	if (ready) return null;
	// Desktop's browser runs evaluate and waitForFunction in separate script
	// worlds, so this reads the page itself and not the marker set above.
	const outcome = await page.evaluate((args) => {
		if (!Array.from(document.querySelectorAll(args.selector))
			.some((control) => (control.textContent ?? "").includes(args.text) &&
				new RegExp(args.labelPattern, "i").test(control.getAttribute("aria-label") ?? ""))) return "no_control";
		return Array.from(document.querySelectorAll('[role="dialog"]')).some((dialog) => {
			const rect = dialog.getBoundingClientRect();
			return rect.width > 0 && rect.height > 0;
		}) ? "opened" : "closed";
	}, args).catch(() => "opened");
	return outcome === "no_control" ? notFound : outcome === "closed" ? "dialog_not_opened" : "destination_list_not_found";
}

/** Wait for a DOM condition that identifies the intended Accounts Center
 * control or list. Navigation's `domcontentloaded` event only covers the
 * document shell; these surfaces are populated asynchronously afterward. */
async function waitForAdsCondition(
	page: Page,
	condition: () => boolean,
	timeout = 8_000,
): Promise<boolean> {
	try {
		await page.waitForFunction(condition, undefined, { timeout });
		return true;
	} catch {
		return false;
	}
}

async function closeDialog(page: Page): Promise<void> {
	await page
		.evaluate(() => {
			const dialog = document.querySelector('[role="dialog"]');
			const close = dialog?.querySelector(
				'[aria-label="Close" i]',
			) as HTMLElement | null;
			close?.click();
		})
		.catch((): undefined => undefined);
}

export async function scrapeAdvertisers(
	page: Page,
	clock: AdsSettleClock = realAdsSettleClock,
): Promise<ReachedScrape<string>> {
	if (!(await safeGoto(page, `${ACCOUNTS_CENTER_ORIGIN}/ads/`))) {
		return {
			items: [],
			reached: false,
			step: "navigation_failed",
			surface: "advertisers",
		};
	}
	// The list opens from the "Manage info" tab. An older layout had no such tab
	// but a bare advertisers button. That button is used only when it has been
	// there for a while and still no tab has come.
	const entryReady = await page
		.waitForFunction(
			([tabLabel, selector, pattern, graceMs]: readonly [string, string, string, number]) => {
				const doc = document as Document & { __pdppAdsLegacyAt?: number };
				if (Array.from(document.querySelectorAll('[role="tab"]')).some((tab) =>
					(tab.textContent ?? "").includes(tabLabel))) return true;
				// Legacy advertisers button.
				if (!Array.from(document.querySelectorAll(selector)).some((button) =>
					new RegExp(pattern, "i").test(button.getAttribute("aria-label") ?? ""))) return false;
				doc.__pdppAdsLegacyAt ??= Date.now();
				return Date.now() - doc.__pdppAdsLegacyAt >= graceMs;
			},
			["Manage info", ADS_LEGACY_ADVERTISERS_SELECTOR, ADS_LEGACY_ADVERTISERS_LABEL, ADS_LEGACY_GRACE_MS] as const,
			{ polling: ADS_CLICK_POLL_MS, timeout: ADS_OPEN_TIMEOUT_MS },
		)
		.then(() => true)
		.catch(() => false);
	if (!entryReady) {
		return {
			items: [],
			reached: false,
			step: "control_not_found",
			surface: "advertisers",
		};
	}
	const hasTab = await page.evaluate(() =>
		Array.from(document.querySelectorAll('[role="tab"]')).some((tab) =>
			(tab.textContent ?? "").includes("Manage info")),
	);
	if (hasTab) return scrapeAdvertisersFromManageInfo(page, clock);

	const failedStep = await openAdsListDialog(
		page, ADS_LEGACY_ADVERTISERS_SELECTOR, "", "control_not_found", ADS_LEGACY_ADVERTISERS_LABEL,
	);
	if (failedStep) {
		await closeDialog(page);
		return {
			items: [],
			reached: false,
			step: failedStep,
			surface: "advertisers",
		};
	}
	return {
		...await scrapeExpandedAdsNames(page, "No advertisers", ADS_SEE_MORE_RE, clock, { rowsAreControls: true }),
		surface: "advertisers",
	};
}

const ADS_SEE_MORE_RE = /^see more$/i;
const AD_TOPICS_TRAVERSAL_UI_RE = new RegExp(`${NON_TOPIC_RE.source}|${ADS_SEE_MORE_RE.source}`, "i");
const ADS_MAX_EXPANSIONS = 50;
const ADS_TRAVERSAL_SETTLE_MS = 2_500;
const ADS_EXPANSION_WAIT_MS = 10_000;
const ADS_RECLICK_EXPANSION_MS = 2_000;

type AdsTraversalRow = { description: string | null; name: string };
type AdsTraversalState = {
 token: string; dialog: Element; lists: Element[]; url: string;
 // Row count of each list at the first sample, to tell which lists a control reached.
 initialRowCounts: Map<Element, number>;
 // Immutable JSON name/description signatures; null means unreadable forever.
 rows: AdsTraversalRow[]; unresolvedRows: (string | null)[]; failed: boolean;
};

/** Browser-local references bind every sample and click to one document/dialog.
 * The serialized token alone cannot revive the proof after navigation. */
function inspectDialogExpansion(args: {
 click: boolean; label: string; token: string; initialize?: boolean; uiOnlyPatternSource?: string;
}): { clicked: boolean; visible: boolean; failed: boolean; loading: boolean; coversDialog: boolean; rows: AdsTraversalRow[] } {
 const doc = document as Document & { __pdppAdsTraversal?: AdsTraversalState };
 const [visible] = [(element: Element): boolean => {
  if (!element.isConnected) return false;
  for (let current: Element | null = element; current; current = current.parentElement) {
   const style = getComputedStyle(current);
   if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse" || style.opacity === "0") return false;
  }
  const rect = element.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
 }] as const;
 const dialog = Array.from(document.querySelectorAll('[role="dialog"]')).find(
  candidate => visible(candidate) && candidate.querySelector('[role="list"]') !== null,
 );
 const lists = Array.from(dialog?.querySelectorAll('[role="list"]') ?? []);
 if (args.initialize && dialog) {
  doc.__pdppAdsTraversal = { token: args.token, dialog, lists, url: document.URL, rows: [], unresolvedRows: [], failed: false,
   initialRowCounts: new Map(lists.map(list => [list, list.querySelectorAll('[role="listitem"]').length])) };
 }
 const state = doc.__pdppAdsTraversal;
 if (!state || state.token !== args.token) return {clicked: false, visible: false, failed: true, loading: false, coversDialog: false, rows: []};
 if (!dialog || dialog !== state.dialog || document.URL !== state.url ||
  state.lists.some(list => !lists.includes(list))) {
  state.failed = true;
  return {clicked: false, visible: false, failed: true, loading: false, coversDialog: false, rows: state.rows};
 }
 state.lists = lists;
 // Evidence that a control reached the whole dialog, not one list: every list
 // present at the start grew or was replaced (hidden). A new list proves nothing
 // about a list that stayed unchanged.
 const coversDialog = Array.from(state.initialRowCounts, ([list, before]) =>
   list.querySelectorAll('[role="listitem"]').length > before || !visible(list)).every(Boolean);
 const [normalize] = [(text: string) => text.replace(/\s+/g, " ").trim()] as const;
 const controls = Array.from(dialog.querySelectorAll('a, button, [role="button"], [role="link"]'))
  .filter(control => normalize(control.textContent ?? "").toLowerCase() === args.label.toLowerCase());
 const shown = controls.find(visible) as HTMLElement | undefined;
 const rows: AdsTraversalRow[] = [];
 // Rows of the lists that were there at the first sample, and of the newer ones.
 const firstScreen: string[] = [];
 const newerLists: string[] = [];
 const uiOnly = args.uiOnlyPatternSource ? new RegExp(args.uiOnlyPatternSource, "i") : null;
 const hiddenRows: Element[] = [];
 let unreadable = false;
 for (const row of Array.from(dialog.querySelectorAll('[role="listitem"]'))) {
  if (uiOnly?.test(normalize(row.textContent ?? ""))) continue;
  const rowControls = Array.from(row.querySelectorAll('a, button, [role="button"], [role="link"]'));
  // Only a single control with no other field text proves an interface row.
  const onlyControl = rowControls.length === 1 && normalize(row.textContent ?? "") === normalize(rowControls[0]?.textContent ?? "");
  if (onlyControl && (controls.includes(rowControls[0]!) ||
   (args.label === "View all" && normalize(rowControls[0]?.textContent ?? "") === "Removed categories"))) continue;
  if (!visible(row)) { hiddenRows.push(row); continue; }
  const texts: string[] = [];
  let hiddenField = false;
  const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
   const parent = node.parentElement;
   const text = normalize(node.textContent ?? "");
   if (!text) continue;
   if (!parent || !visible(parent)) {
    hiddenField = true;
    unreadable = true; continue;
   }
   if (args.label === "View all") {
    const control = parent.closest('button, [role="button"]');
    if (control && normalize(control.textContent ?? "") === "Remove") continue;
   }
   texts.push(text);
  }
  if (hiddenField) { hiddenRows.push(row); continue; }
  if (args.label === "View all" && (texts.length === 0 || texts.length > 2)) { unreadable = true; continue; }
  if (args.label === "View all" && !Array.from(row.querySelectorAll('button, [role="button"]'))
   .some(control => visible(control) && normalize(control.textContent ?? "") === "Remove")) {
   unreadable = true; continue;
  }
  const name = args.label === "View all" ? texts[0] : normalize(texts.join(" "));
  const description = args.label === "View all" ? texts[1] ?? null : null;
  if (!name || name.length > 500 || (description !== null && description.length > 2000)) {
   unreadable = true; continue;
  }
  rows.push({name, description});
  const list = row.closest('[role="list"]');
  (list && state.initialRowCounts.has(list) ? firstScreen : newerLists).push(JSON.stringify({name, description}));
 }
 // Capture evidence before any click can mutate or reuse these nodes. Never
 // discharge prior evidence by node identity, visibility, or freshly changed text.
 const readKeys = new Set(rows.map(row => JSON.stringify(row)));
 for (const row of hiddenRows) {
  const texts: string[] = [];
  const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
   const text = normalize(node.textContent ?? "");
   if (!text) continue;
   const control = node.parentElement?.closest('button, [role="button"]');
   if (args.label === "View all" && control && normalize(control.textContent ?? "") === "Remove") continue;
   texts.push(text);
  }
  const name = args.label === "View all" ? texts[0] : normalize(texts.join(" "));
  const description = args.label === "View all" ? texts[1] ?? null : null;
  const evidence = name && name.length <= 500 &&
   (description === null || description.length <= 2000) &&
   (args.label !== "View all" || texts.length <= 2)
   ? JSON.stringify({name, description}) : null;
  if (!state.unresolvedRows.includes(evidence)) state.unresolvedRows.push(evidence);
 }
 // Only matching visible evidence resolves a captured signature. An unreadable
 // sentinel remains unresolved even if its original node later becomes readable.
 state.unresolvedRows = state.unresolvedRows.filter(evidence => evidence === null || !readKeys.has(evidence));
 unreadable ||= state.unresolvedRows.length > 0;
 const keys = rows.map(row => JSON.stringify(row));
 const retained = state.rows.every(row => keys.includes(JSON.stringify(row)));
 // "View all" can show the first screen and the full list together for a moment.
 // That is unsettled, not wrong, only while the newer lists repeat every first
 // row exactly. If it lasts, the dialog never settles and is not proven.
 const [distinct] = [(values: string[]) => new Set(values.map(value => (JSON.parse(value) as AdsTraversalRow).name)).size === values.length] as const;
 const overlapping = args.label === "View all" && firstScreen.length > 0 &&
  distinct(firstScreen) && distinct(newerLists) && firstScreen.every(row => newerLists.includes(row));
 if (!retained || (!overlapping && new Set(rows.map(row => row.name)).size !== rows.length)) state.failed = true;
 // Keep every readable record even if a later sample loses it or shows an error.
 for (const row of rows) {
  if (!state.rows.some(previous => JSON.stringify(previous) === JSON.stringify(row))) state.rows.push(row);
 }
 const text = normalize(dialog.textContent ?? "");
 const error = Array.from(document.querySelectorAll('input[type="password"], form[action*="/login"], form[action*="/challenge"]')).some(visible) ||
  Array.from(dialog.querySelectorAll('[role="alert"]')).some(visible) ||
  /\b(?:could not be loaded|try again|temporarily unavailable|something went wrong|error loading)\b/i.test(text);
 if (error) state.failed = true;
 const loading = overlapping || dialog.matches('[aria-busy="true"]') ||
  Array.from(dialog.querySelectorAll('[aria-busy="true"], [role="progressbar"]')).some(visible) ||
  /\b(?:loading|please wait)\b/i.test(text);
 // A busy dialog is transient: it blocks acceptance until idle but is not a
 // lasting defect of the baseline.
 const failed = state.failed || unreadable;
 // Snapshot before dispatch: a synchronous handler must not move the baseline.
 const snapshot = {clicked: false, visible: Boolean(shown), failed, loading, coversDialog, rows: rows.slice()};
 if (state.failed) snapshot.rows = state.rows.slice();
 if (args.click && shown && !state.failed && !overlapping) {
  shown.click();
  snapshot.clicked = true;
 }
 return snapshot;
}

let adsTraversalSequence = 0;
async function expandAdsDialog(
 page: Page, label: string, clock: AdsSettleClock, uiOnly?: RegExp, servedOpen = false,
): Promise<{ attempted: boolean; coversDialog: boolean; exhausted: boolean; failed: boolean; token: string; rows: AdsTraversalRow[] }> {
 const token = `meta-ads-${++adsTraversalSequence}`;
 let rows: AdsTraversalRow[] = [];
 let clickedOnce = false;
 let failed = false;
 const sample = async (click: boolean, initialize = false) => {
  const result = await page.evaluate(inspectDialogExpansion, {click, initialize, label, token, ...(uiOnly ? {uiOnlyPatternSource: uiOnly.source} : {})});
  const validated = result.rows.filter(row => {
   // Validation does not need a digest. Hash only accepted output records.
   return adsSchema.safeParse({id: "00000000000000000000000000000000",
    kind: label === "See more" ? "advertiser" : "ad_category",
    name: row.name.trim(), description: row.description}).success;
  });
  result.failed ||= validated.length !== result.rows.length;
  result.rows = validated;
  for (const row of result.rows) {
   if (!rows.some(previous => JSON.stringify(previous) === JSON.stringify(row))) rows.push(row);
  }
  return result;
 };
 const initial = await sample(false, true);
 // Wake on real page time: rows load on the page's own timers, not on the
 // injected clock, so one in-page wait covers the first stretch.
 const awaitPageGrowth = async (rowsBefore: number, deadline: number): Promise<void> => {
  await Promise.resolve().then(() => page.waitForFunction(([name, count]: readonly [string, number]) => {
   const dialog = Array.from(document.querySelectorAll('[role="dialog"]'))
    .find(candidate => candidate.querySelector('[role="list"]'));
   if (!dialog) return false;
   const controls = Array.from(dialog.querySelectorAll('a, button, [role="button"], [role="link"]'))
    .filter(control => (control.textContent ?? "").replace(/\s+/g, " ").trim().toLowerCase() === name);
   return Array.from(dialog.querySelectorAll('[role="listitem"]')).filter(row => {
    if (controls.some(control => row.contains(control))) return false;
    const rect = row.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
   }).length > count;
  }, [label.toLowerCase(), rowsBefore] as const, {timeout: Math.max(1, deadline - clock.now())})).catch((): undefined => undefined);
 };
 const waitForGrowth = async (before: AdsTraversalRow[], deadline: number, wake = true): Promise<Awaited<ReturnType<typeof sample>>> => {
  if (wake) await awaitPageGrowth(before.length, deadline);
  const after = await sample(false);
  const keys = after.rows.map(row => JSON.stringify(row));
  const retained = before.every(row => keys.includes(JSON.stringify(row)));
  if (!retained || (!after.failed && !after.loading && after.rows.length > before.length) || clock.now() >= deadline) return after;
  await clock.sleep(250);
  return waitForGrowth(before, deadline, false);
 };
 const walk = await walkPagesWithCeiling({
  maxPages: ADS_MAX_EXPANSIONS,
  fetchPage: async () => {
   const before = await sample(true);
   if (!before.clicked) { failed ||= before.failed || clickedOnce || initial.visible; return false; }
   // A dialog that came with the page can show its control before the page
   // handles clicks. Only the first click can be lost that way.
   const deadline = clock.now() + ADS_EXPANSION_WAIT_MS;
   const mayBeLost = servedOpen && !clickedOnce;
   clickedOnce = true;
   const grow = async (): Promise<Awaited<ReturnType<typeof sample>>> => {
    const after = await waitForGrowth(before.rows, mayBeLost ? Math.min(deadline, clock.now() + ADS_RECLICK_EXPANSION_MS) : deadline);
    if (after.failed || JSON.stringify(after.rows) !== JSON.stringify(before.rows) || clock.now() >= deadline) return after;
    if (after.visible && !after.loading) await sample(true);
    return grow();
   };
   const after = await grow();
   const keys = after.rows.map(row => JSON.stringify(row));
   if (after.failed || after.loading || after.rows.length <= before.rows.length ||
    !before.rows.every(row => keys.includes(JSON.stringify(row)))) {
    failed = true; return false;
   }
   return after.visible;
  },
 }).catch(() => { failed = true; return {truncated: false}; });
 // A temporarily hidden footer is not terminal evidence.
 if (clickedOnce && !failed && !walk.truncated) await clock.sleep(ADS_TRAVERSAL_SETTLE_MS);
 const final = await sample(false).catch(() => ({failed: true, loading: false, visible: false, coversDialog: false, rows: []}));
 failed ||= walk.truncated || final.failed || final.loading || final.visible;
 return {attempted: initial.visible || clickedOnce || final.visible,
  coversDialog: final.coversDialog, exhausted: clickedOnce && !initial.failed && !failed, failed: failed || (initial.failed && !clickedOnce), token, rows};
}

async function scrapeExpandedAdsNames(
	page: Page, emptyMessage: string, uiOnly: RegExp, clock: AdsSettleClock,
	extra: Partial<Parameters<typeof classifyAdsDialogInPage>[0]> = {},
	servedOpen = false,
): Promise<{ items: string[]; reached: boolean; step: AdsSurfaceStep | null }> {
	try {
		const traversal = await expandAdsDialog(page, "See more", clock, uiOnly, servedOpen);
		const result = await scrapeDialogListItems(page, emptyMessage, uiOnly, clock, {
			...extra, traversalToken: traversal.token,
			...(traversal.exhausted ? { expansionExhausted: "list" as const } : {}),
		}).catch(() => ({items: [] as string[], reached: false, step: "destination_list_not_found" as const}));
		const final = await page.evaluate(inspectDialogExpansion, {
			click: false, label: "See more", token: traversal.token, uiOnlyPatternSource: uiOnly.source,
		}).catch(() => ({failed: true, loading: false, visible: false, rows: [] as AdsTraversalRow[]}));
		// If the control was never offered, the normal stable classifier
		// still owns names and proof for the one-screen or empty dialog.
		if (!traversal.attempted && !final.visible) return result;
		const names = new Set([...traversal.rows, ...final.rows].map(row => row.name));
		for (const name of result.items) names.add(name);
		const reached = result.reached && !traversal.failed && !final.failed && !final.loading && !final.visible &&
			result.items.length === names.size;
		return {items: [...names], reached, step: reached ? result.step : "destination_list_not_found"};
	} finally {
		await closeDialog(page);
	}
}

/** Advertisers via Manage info → "Advertisers using your activity or
 *  information", the dialog every live Accounts Center now serves. */
async function scrapeAdvertisersFromManageInfo(
	page: Page,
	clock: AdsSettleClock,
): Promise<ReachedScrape<string>> {
	const failed = (step: AdsSurfaceStep): ReachedScrape<string> => ({
		items: [],
		reached: false,
		step,
		surface: "advertisers",
	});
	const tabStep = await openManageInfoTab(page, "Advertisers using your activity");
	if (tabStep) return failed(tabStep);
	const dialogStep = await openAdsListDialog(
		page, ADS_PANEL_LINK_SELECTOR, "Advertisers using your activity", "link_not_found",
	);
	if (dialogStep) {
		await closeDialog(page);
		return failed(dialogStep);
	}
	return {
		...await scrapeExpandedAdsNames(page, "No advertisers", ADS_SEE_MORE_RE, clock, { rowsAreControls: true }),
		surface: "advertisers",
	};
}

const ADS_EMPTY_LIST_SETTLE_MS = 2_500;
const ADS_DIALOG_TIMEOUT_MS = 12_000;

export async function scrapeAdTopics(
	page: Page,
	clock: AdsSettleClock = realAdsSettleClock,
): Promise<ReachedScrape<string>> {
	if (!(await safeGoto(page, `${ACCOUNTS_CENTER_ORIGIN}/ads/ad_topics/`))) {
		return {
			items: [],
			reached: false,
			step: "navigation_failed",
			surface: "ad_topics",
		};
	}
	const listReady = await waitForAdsList(page);
	if (!listReady) {
		return {
			items: [],
			reached: false,
			step: "destination_list_not_found",
			surface: "ad_topics",
		};
	}
	return {
		...await scrapeExpandedAdsNames(
			page, "No ad topics", AD_TOPICS_TRAVERSAL_UI_RE, clock,
			{ alternateEmptyMessages: AD_TOPICS_EMPTY_MESSAGES }, true,
		),
		surface: "ad_topics",
	};
}

/**
 * Categories used to reach the owner. Ported from
 * instagram-ads-playwright.js's "Manage info" tab walk. Only listitems with
 * a "Remove" affordance are real categories (the same disambiguator the
 * legacy connector used) — everything else in that panel is UI chrome.
 */
export async function scrapeTargetingCategories(
	page: Page,
	clock: AdsSettleClock = realAdsSettleClock,
): Promise<ReachedScrape<{ description: string | null; name: string }>> {
	if (!(await safeGoto(page, `${ACCOUNTS_CENTER_ORIGIN}/ads/`))) {
		return {
			items: [],
			reached: false,
			step: "navigation_failed",
			surface: "targeting_categories",
		};
	}
	const tabReady = await waitForAdsCondition(page, () =>
		Array.from(document.querySelectorAll('[role="tab"]')).some((tab) =>
			(tab.textContent ?? "").includes("Manage info"),
		),
	);
	if (!tabReady) {
		return {
			items: [],
			reached: false,
			step: "control_not_found",
			surface: "targeting_categories",
		};
	}

	const tabStep = await openManageInfoTab(page, "Categories used to reach you");
	if (tabStep) return { items: [], reached: false, step: tabStep, surface: "targeting_categories" };
	const dialogStep = await openAdsListDialog(
		page, ADS_PANEL_LINK_SELECTOR, "Categories used to reach you", "link_not_found",
	);
	if (dialogStep) {
		const empty = await categoriesDialogSaysEmpty(page, clock);
		await closeDialog(page);
		if (empty) return { items: [], reached: true, step: "reached_empty", surface: "targeting_categories" };
		return { items: [], reached: false, step: dialogStep, surface: "targeting_categories" };
	}
	const classificationArgs = {
		emptyMessage: "No categories",
		requiredAffordance: "Remove",
	} satisfies Parameters<typeof classifyAdsDialogInPage>[0];
	const beforeExpansion = await page.evaluate(
		classifyAdsDialogInPage,
		classificationArgs,
	);
	const traversal = await expandAdsDialog(page, "View all", clock);
	const finalCategories = await waitForStableAdsDialog(page, {
		...classificationArgs, traversalToken: traversal.token,
		...(traversal.exhausted ? {expansionExhausted: traversal.coversDialog ? "dialog" as const : "list" as const} : {}),
	}, clock).catch(() => null);
	const final = await page.evaluate(inspectDialogExpansion, {click: false, label: "View all", token: traversal.token})
		.catch(() => ({failed: true, loading: false, visible: false, coversDialog: false, rows: [] as AdsTraversalRow[]}));
	const items = [...traversal.rows];
	for (const row of final.rows) {
		if (!items.some(previous => JSON.stringify(previous) === JSON.stringify(row))) items.push(row);
	}
	const safe = !traversal.failed && !final.failed && !final.loading && !final.visible;
	const empty = safe && items.length === 0 && finalCategories?.kind === "verified_empty" &&
		beforeExpansion.kind !== "data" && beforeExpansion.kind !== "loading" &&
		beforeExpansion.hasPositiveSourceTotal !== true;
	const reached = empty || (safe && items.length > 0 && finalCategories?.kind === "data" &&
		finalCategories.complete && items.length === finalCategories.items.length &&
		items.length === final.rows.length &&
		items.every(row => final.rows.some(current => JSON.stringify(current) === JSON.stringify(row))) &&
		items.every(row => finalCategories.items.includes([row.name, row.description].filter(Boolean).join(" "))));
	await closeDialog(page);
	return {items, reached, step: reached ? (empty ? "reached_empty" : null) : "destination_list_not_found", surface: "targeting_categories"};
}


/** Only exact source totals or an explicit source end can prove a list.
 * A contradictory exact total vetoes an end signal. Empty inventories require\n * an exact zero; an end signal alone cannot distinguish login/challenge shells. */
export function sourceInventoryComplete(
	read: number, sourceTotal: unknown, sourceEnd: boolean,
): boolean {
	const exact = typeof sourceTotal === "number" &&
		Number.isSafeInteger(sourceTotal) && sourceTotal >= 0;
	return exact ? sourceTotal === read : read > 0 && sourceEnd;
}

/** The facepile is normally a sample. It is exhaustive only when its distinct
 * source identities equal the source's exact like_count for this specific post. */
export function postLikesAreComplete(edge: InstagramTimelineEdge): boolean {
	const likers = edge.node.facepile_top_likers;
	if (!Array.isArray(likers)) return edge.node.like_count === 0;
	const ids = likers.map(liker => liker?.id || liker?.pk);
	if (ids.some(id => typeof id !== "string" || id.length === 0)) return false;
	return sourceInventoryComplete(new Set(ids).size, edge.node.like_count, false);
}

/** The source showed its last page and no exact total says that rows are
 * missing. This is less than `sourceInventoryComplete`: the total or the
 * response owner can be unknown, or the total can be lower than the rows read.
 * It supports plain counts only, never a checkpoint or a whole-stream claim.
 * Zero rows still need an exact zero. */
export function sourceReadToEnd(
	read: number, sourceTotal: number | null, sourceEnd: boolean,
): boolean {
	return read > 0 && sourceEnd && (sourceTotal === null || sourceTotal <= read);
}

/** Why an inventory is not proven, as one snake_case token. Hosts drop free
 * text from stored diagnostics, so the token is what a later report can use. */
function unprovenInventoryReason(
	read: number, sourceTotal: number | null, sourceEnd: boolean,
): string {
	if (!sourceEnd) return "source_end_not_seen";
	if (sourceTotal !== null && sourceTotal > read) return "source_total_above_rows_read";
	if (read === 0) return "empty_without_zero_total";
	return "rows_unreadable";
}

type EmittedMessage = Parameters<BrowserCollectContext["emit"]>[0];

/** `proven`: checkpoint and counts. `read_to_end`: counts only. `deferred`: the
 * run stopped at its own page limit and saves where the next one continues. */
type InventoryOutcome = "proven" | "read_to_end" | "resumed_to_end" | "deferred" | "unproven";

type InventoryEvidence = {
	source_reason: string;
	enumeration?: Record<string, boolean | number | string>;
};

// TODO(#418, tnunamak/pdpp-runtime-integrity-1016): this mirrors #418's
// `fullInventoryCoverage` (connector-runtime.ts) so meta need not touch the
// shared runtime. Same message shapes and reason. Replace with the shared
// helper once #418 merges.

function fullInventoryCoverage(
	stream: string, read: number, outcome: InventoryOutcome, why: string,
	evidence?: InventoryEvidence,
): EmittedMessage[] {
	if (outcome === "deferred") return [moreToCome({
		stream,
		reason: "inventory_resume_deferred",
		message: `More ${stream} history will be read on the next sync.`,
		boundary: stream,
		positionSaved: true,
		read,
		diagnostics: { items_read: read, reason: why },
	})];
	if (outcome === "unproven") return [{
		type: "SKIP_RESULT",
		stream,
		reason: "inventory_not_proven_complete",
		message: `The ${stream} list read in this run is not proven complete: ${why}.`,
		recovery_hint: { action: "retry_by_runtime", retryable: true },
		diagnostics: { items_read: read, reason: why, ...evidence },
	}];
	// `post_likes` has a `state_stream` in the manifest, so its completeness is that
	// of `posts`. The server ends the whole sync if such a stream sends counts.
	if (stream === "post_likes") return [];
	// This run went on from a saved place, so its count is not the whole list's.
	if (outcome === "resumed_to_end") return [];
	return [buildDetailCoverageMessage({
		stream, stateStream: stream, requiredKeys: [], hydratedKeys: [],
		considered: read, covered: read,
	})];
}

export async function emitInventoryResult(
	ctx: BrowserCollectContext, stream: string, read: number, outcome: InventoryOutcome,
	why = "the source gave no exact total matching the items read and no end signal",
	evidence?: InventoryEvidence,
	position?: Record<string, unknown>,
): Promise<void> {
	for (const message of fullInventoryCoverage(stream, read, outcome, why, evidence)) await ctx.emit(message);
	if (outcome === "proven" || outcome === "resumed_to_end") await ctx.emit({ type: "STATE", stream, cursor: position ?? {} });
	else if (outcome === "deferred" && position) await ctx.emit({ type: "STATE", stream, cursor: position });
	// A complete singleton profile can remember the delivered enrichment
	// without changing the existing read-to-end inventory outcome.
	else if (stream === "profile" && outcome === "read_to_end" && position) await ctx.emit({ type: "STATE", stream, cursor: position });
}

// ─── Collect ────────────────────────────────────────────────────────────

export async function reportCollectionFailure(
	ctx: BrowserCollectContext,
	stream: string,
	message: string,
	diagnostics?: Record<string, unknown>,
): Promise<void> {
	if (!ctx.reportStreamFailure) {
		throw createConnectorFailure("stream_collection_failed", message, {
			retryable: true,
		});
	}
	await ctx.reportStreamFailure(stream, message, {
		retryable: true,
		...(diagnostics === undefined ? {} : { diagnostics }),
	});
}

/** Walk errors where Instagram answered but the answer cannot prove the
 *  list: a different owner, a missing cursor, changed or unreadable rows.
 *  Any other walk error (navigation, an unsuccessful or unobserved page, a
 *  page-script or transport error) means the read itself failed. */
const UNPROVEN_WALK_ERROR =
	/^meta_(?:posts_owner_conflict|posts_cursor_unavailable|posts_timeline_contradictory|posts_unrecordable_edges|following_owner_conflict|following_unreadable_row)\b/;

/** The connector's own error code for a failed walk read, or `null` when the
 *  walk ended without a failure that means the read did not complete. */
function failedWalkRead(error: unknown): string | null {
	const message = error instanceof Error ? error.message : String(error);
	if (UNPROVEN_WALK_ERROR.test(message)) return null;
	// Only the connector's own codes reach diagnostics; browser error text can
	// name URLs.
	return /^meta_[a-z_]+/.exec(message)?.[0] ?? "read_failed";
}

/** The connector's own code for a walk that ended without proof, for
 *  diagnostics (`meta_posts_owner_conflict` becomes `posts_owner_conflict`). */
function unprovenWalkReason(error: unknown): string | undefined {
	const message = error instanceof Error ? error.message : String(error);
	return UNPROVEN_WALK_ERROR.exec(message)?.[0].replace(/^meta_/, "");
}

async function emitPostRecords(
	ctx: BrowserCollectContext,
	edges: readonly InstagramTimelineEdge[],
): Promise<{ posts: number; likes: number; postsReadable: boolean; likesReadable: boolean }> {
	const result = { posts: 0, likes: 0, postsReadable: true, likesReadable: true };
	if (ctx.requested.has("posts")) {
		for (const edge of edges) {
			let record: ReturnType<typeof postRecord> = null;
			try {
				record = postRecord(edge);
				if (!record || !postsSchema.safeParse(record).success) record = null;
			} catch { /* Reject only this malformed post. */ }
			if (!record) { result.postsReadable = false; continue; }
			await ctx.emitRecord("posts", record as RecordData);
			result.posts += 1;
		}
	}
	if (ctx.requested.has("post_likes")) {
		for (const edge of edges) {
			let likes: ReturnType<typeof postLikeRecords> = [];
			try {
				likes = postLikeRecords(edge, () => { result.likesReadable = false; });
			} catch { result.likesReadable = false; }
			for (const like of likes) {
				if (!postLikesSchema.safeParse(like).success) { result.likesReadable = false; continue; }
				await ctx.emitRecord("post_likes", like as RecordData);
				result.likes += 1;
			}
		}
	}
	return result;
}

async function emitFollowingRecords(
	ctx: BrowserCollectContext,
	users: readonly InstagramFollowingUser[],
): Promise<void> {
	for (const user of users) {
		const record = followingRecord(user);
		if (record) {
			await ctx.emitRecord("following", record as RecordData);
		}
	}
}

/** Data-side timeline inventory. The caller still owns session and owner checks. */
export async function collectPostInventory(
	ctx: BrowserCollectContext,
	readWalk: (pagesReadBefore: number) => ReturnType<typeof fetchAllPosts>,
	observedPostCount: number | null,
	queueInventoryResult: (ctx: BrowserCollectContext, stream: string, read: number, outcome: InventoryOutcome, why?: string, failedRead?: string | null, evidence?: InventoryEvidence, position?: Record<string, unknown>) => Promise<void>,
	mobile = false,
): Promise<void> {
	const wantsPosts = ctx.requested.has("posts");
	const wantsPostLikes = ctx.requested.has("post_likes");
	let edges: InstagramTimelineEdge[] = [];
	let sourceEnd = false;
	let readable = true;
	let ownerBound = false;
	let postsFailedRead: string | null = null;
	let postsUnprovenWalk: string | undefined;
	let postsStoppedAfterPages: number | null = null;
	let postsPagesRead = 0;
	try {
		if (mobile) throw new Error("PageShim lacks passive GraphQL request/response capture; page-minted posts doc_id, variables and anti-bot parameters are not available");
		const result = await readWalk(Math.max(
			wantsPosts ? parsePagesRead(ctx.state?.posts) : 0,
			wantsPostLikes ? parsePagesRead(ctx.state?.post_likes) : 0,
		));
		edges = result.edges;
		ownerBound = result.ownerBound;
		sourceEnd = result.sourceEnd;
		postsStoppedAfterPages = result.stoppedAfterPages;
		postsPagesRead = result.pagesRead;
	} catch (error) {
		readable = false;
		if (!mobile) {
			postsFailedRead = failedWalkRead(error);
			postsUnprovenWalk = unprovenWalkReason(error);
		}
		if (error instanceof PartialWalkFailure) {
			edges = [...error.partial];
			if (error.pageProgress) {
				postsStoppedAfterPages = error.pageProgress.stoppedAfterPages;
				postsPagesRead = error.pageProgress.pagesRead;
			}
		}
	}
	const emitted = await emitPostRecords(ctx, edges);
	// Every run reads from the top, so its own count is the whole list's.
	const postsComplete = readable && ownerBound && sourceInventoryComplete(edges.length, observedPostCount, sourceEnd);
	// A row gap cannot prove completeness. But a proven page-limit stop
	// still permits the next walk to grow its prefix and revisit that gap.
	const postsDeferred = postsStoppedAfterPages !== null && postsFailedRead === null;
	const postsWhy = mobile
		? "PageShim lacks passive GraphQL request/response capture; page-minted posts doc_id, variables and anti-bot parameters are not available"
		: postsDeferred && (!readable || !emitted.postsReadable || !emitted.likesReadable)
			? "some rows were unreadable; the walk stopped at its page limit"
			: readable ? undefined : "the posts read failed before the source's end";
	// The owner-targeted request bound this timeline, a conflicting owner
	// failed the walk, and Instagram showed its last page.
	const postsReadToEnd = readable && sourceReadToEnd(edges.length, observedPostCount, sourceEnd);
	const enumeration = {
		...(observedPostCount === null ? {} : { source_total: observedPostCount }),
		owner_named: ownerBound, posts_read: edges.length, source_end: sourceEnd,
	};
	const postsEvidence = (rowsReadable: boolean): InventoryEvidence => ({
		source_reason: mobile ? "posts_capture_unavailable" : postsUnprovenWalk ??
			(rowsReadable ? unprovenInventoryReason(edges.length, observedPostCount, sourceEnd) : "rows_unreadable"),
		enumeration,
	});
	if (wantsPosts) {
		await queueInventoryResult(ctx, "posts", emitted.posts,
			postsDeferred ? "deferred" : !emitted.postsReadable ? "unproven" : postsComplete ? "proven" : postsReadToEnd ? "read_to_end" : "unproven",
			postsWhy, postsFailedRead, postsEvidence(emitted.postsReadable),
			// Kept after the end too: a list of more than one run's pages is read whole again.
			postsPagesRead >= POSTS_MAX_PAGES ? { pages_read: postsPagesRead } : {});
	}
	if (wantsPostLikes) {
		// The declared stream is Instagram's own bounded sample per post, so
		// a sample below like_count is not a miss once every post was read.
		// No sample row at all proves nothing, unless every post has 0 likes.
		const likesProven = postsComplete && edges.every(postLikesAreComplete);
		const samplesRead = (postsComplete || postsReadToEnd) && emitted.likes > 0;
		// Likes may be the only selected stream; save their own place.
		await queueInventoryResult(ctx, "post_likes", emitted.likes,
			postsDeferred ? "deferred" : !emitted.likesReadable ? "unproven" : likesProven ? "proven" : samplesRead ? "read_to_end" : "unproven",
			postsWhy, postsFailedRead,
			emitted.likesReadable && (postsComplete || postsReadToEnd)
				? { source_reason: "no_liker_sample", enumeration }
				: postsEvidence(emitted.likesReadable),
			postsPagesRead >= POSTS_MAX_PAGES ? { pages_read: postsPagesRead } : {});
	}
}

/** One small observation marker for a fully enriched row under the same
 * identity and selection. It carries no profile fields. A legacy position
 * without the marker is unknown, never proof of a previously delivered row. */
async function profileEnrichmentMarker(id: string, selection: unknown): Promise<string> {
	const input = JSON.stringify({id, selection}, (_key,value) =>
		value && typeof value === "object" && !Array.isArray(value)
			? Object.fromEntries(Object.keys(value).sort().map(key=>[key,value[key]]))
			: value,
	);
	const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(input));
	return Array.from(new Uint8Array(digest),byte=>byte.toString(16).padStart(2,"0")).join("");
}

export async function collectAllStreams(
	ctx: BrowserCollectContext,
	/** Pacing delay between paginated pages. Defaults to politeDelay(800ms);
	 *  tests inject a no-op so they don't sleep through the page ceiling. */
	delay: (ms: number) => Promise<void> = politeDelay,
	postsClock: PostsClock = realPostsClock,
	adsClock: AdsSettleClock = realAdsSettleClock,
	profileClock: ProfileCaptureClock = realProfileCaptureClock,
	mobile = false,
): Promise<void> {
	const { capture, emitRecord, page, progress, requested } = ctx;
	const authentication = {blocked: false};
	authenticationEvidence.set(page, authentication);
	const mobileOwners = new Set<string>();
	/** Null when Instagram did not say. Two accounts in one sync end it. */
	const readMobileOwner = async (): Promise<InstagramWebInfoUser | null> => {
		const user = await fetchWebInfoUser(page, true, delay, () => { authentication.blocked = true; });
		const owner = user ? profileRecord(user) : null;
		if (owner) mobileOwners.add(JSON.stringify([owner.id, owner.username]));
		authentication.blocked ||= mobileOwners.size > 1;
		return owner ? user : null;
	};
	const mobileOwner = mobile ? await readMobileOwner() : null;
	const pending: Array<{stream: string; read: number; outcome: InventoryOutcome; why?: string; failedRead?: string; evidence?: InventoryEvidence; position?: Record<string, unknown>}> = [];
	const checkAuthentication = async (): Promise<void> => {
		const url = mobile ? await page.evaluate(() => location.href) : page.url();
		observeAuthentication(page, null, 200, url);
		authentication.blocked ||= await page.evaluate(pageShowsLoginOrChallengeControls).catch(() => false) === true;
	};
	const queueInventoryResult = async (_ctx: BrowserCollectContext, stream: string, read: number, outcome: InventoryOutcome, why?: string, failedRead?: string | null, evidence?: InventoryEvidence, position?: Record<string, unknown>): Promise<void> => {
		await checkAuthentication();
		pending.push({stream, read, outcome, ...(why ? {why} : {}), ...(failedRead ? {failedRead} : {}), ...(evidence ? {evidence} : {}), ...(position ? {position} : {})});
	};
	const onNavigation = (frame: Frame): void => { if (frame === page.mainFrame()) observeAuthentication(page, null, 200, frame.url()); };
	const responseReads = new Set<Promise<void>>();
	const onResponse = (response: {url: () => string; status: () => number; json: () => Promise<unknown>}): void => {
		try {
			const url = response.url();
			if (!/^https:\/\/(?:www\.|accountscenter\.)?instagram\.com\//.test(url)) return;
			observeAuthentication(page, null, response.status(), url);
			if (!/graphql|\/api\//.test(url) || typeof response.json !== "function") return;
			const read = response.json().then(body => {observeAuthentication(page, body, response.status(), url);}).catch(() => undefined);
			responseReads.add(read);
			void read.finally(() => responseReads.delete(read));
		} catch { /* Uninspectable response is not authentication evidence. */ }
	};
	if (!mobile) {
		page.on("response", onResponse);
		page.on("framenavigated", onNavigation);
	}
	try {
		await checkAuthentication();

		const wantsProfile = requested.has("profile");
		const wantsPosts = requested.has("posts");
		const wantsPostLikes = requested.has("post_likes");
		const wantsFollowing = requested.has("following");
		const wantsAds = requested.has("ads");

		const needsInstagramIdentity =
			wantsProfile || wantsPosts || wantsPostLikes || wantsFollowing;
		const user = !needsInstagramIdentity ? null
			: mobile ? await readMobileOwner() : await fetchWebInfoUser(page, true, delay);
		const identity = user ? profileRecord(user) : null;
		if (needsInstagramIdentity && !identity) {
			const unavailable = ["profile", "posts", "post_likes", "following"].filter(
				(stream) => requested.has(stream),
			);
			for (const stream of unavailable) {
				await queueInventoryResult(ctx, stream, 0, "unproven", undefined, "authenticated_profile_unavailable");
			}
		}

		// Empty timelines need a positively read zero for this identity, even
		// when profile output was not requested. Unknown is not proof of empty.
		let observedPostCount: number | null = null;
		let observedFollowingCount: number | null = null;
		if ((wantsProfile || wantsPosts || wantsPostLikes || wantsFollowing) && user && identity) {
			await progress("Fetching Instagram profile counts");
			const profileUser = mobile ? await fetchMobileProfileUser(page, identity.username, (body, status) => observeAuthentication(page, body, status), delay) : await fetchProfilePageUser(
				page,
				identity.username,
				capture,
				profileClock,
			);
			await checkAuthentication();
			const profileUserMatchesIdentity = Boolean(
				profileUser?.id === identity.id &&
				typeof profileUser.username === "string" &&
				profileUser.username.toLowerCase() === identity.username.toLowerCase(),
			);
			const trustedProfileUser = profileUserMatchesIdentity ? profileUser : null;
			const counts = profileCountsFromGraphQL(
				trustedProfileUser
					? { data: { user: trustedProfileUser } }
					: null,
			);
			observedPostCount = counts.post_count;
			observedFollowingCount = counts.following_count;
			if (wantsProfile) {
				const readableSources = profileSourceFieldsAreReadable(user) &&
					profileSourceFieldsAreReadable(trustedProfileUser);
				const profile = profileRecord(user, counts, trustedProfileUser) ?? identity;
				const validProfile = profileSchema.safeParse(profile).success;
				const completeProfile=readableSources && validProfile && profileEnrichmentIsComplete(trustedProfileUser);
				const marker=await profileEnrichmentMarker(profile.id,requested.get("profile"));
				const previous=(ctx.state?.profile as {enrichment_seen?:unknown}|undefined)?.enrichment_seen;
				const preservePrevious=previous===marker&&!completeProfile;
				if(validProfile&&!preservePrevious) await emitRecord("profile",profile as RecordData);
				if(!completeProfile) {
					await queueInventoryResult(ctx,"profile",validProfile&&!preservePrevious?1:0,"unproven",
						preservePrevious
							? "Instagram profile enrichment was incomplete; the previously enriched profile was kept"
							: "Instagram profile enrichment was incomplete; the emitted profile is a partial record");
				} else {
					// The usual coverage and the marker of observed delivery.
					await queueInventoryResult(ctx,"profile",1,"read_to_end",undefined,undefined,undefined,
						ctx.isRecordSelected?.("profile",profile as RecordData)!==false?{enrichment_seen:marker}:undefined);
				}
			}
		}

		if ((wantsPosts || wantsPostLikes) && identity) {
			await progress("Fetching Instagram posts");
			await collectPostInventory(ctx,
				pagesReadBefore => fetchAllPosts(page, identity.username, capture, progress, delay, postsClock, identity.id, pagesReadBefore),
				observedPostCount, queueInventoryResult, mobile);
		}

		if (wantsFollowing && identity) {
			await progress("Fetching Instagram following list");
			// A full refresh reads the list from the top, whatever was saved.
			const followingPlace = ctx.collectionMode === "full_refresh" ? undefined : ctx.state?.following;
			let users: InstagramFollowingUser[] = [];
			let ownerBound = false;
			let ownerConflict = false;
			let sourceEnd = false;
			let readable = true;
			let followingFailedRead: string | null = null;
			let followingUnprovenWalk: string | undefined;
			let followingNextCursor: string | null = null;
			let followingResumed = false;
			let followingHeadIds: string[] = [];
			let followingUnreadableRows = 0;
			try {
				const result = await fetchAllFollowing(page, identity.id, capture, progress, delay, identity.username, parseResumeCursor(followingPlace), parseResumeHeadIds(followingPlace));
				users = result.users;
				ownerBound = result.ownerBound;
				ownerConflict = result.ownerConflict;
				sourceEnd = result.sourceEnd;
				followingNextCursor = result.nextCursor;
				followingResumed = result.resumed;
				followingHeadIds = result.headIds;
				followingUnreadableRows = result.unreadableRows;
			} catch (error) {
				readable = false;
				followingFailedRead = failedWalkRead(error);
				followingUnprovenWalk = unprovenWalkReason(error);
				if (error instanceof PartialWalkFailure) users = [...error.partial];
			}
			await emitFollowingRecords(ctx, users);
			const followingRead = readable && !ownerConflict && followingUnreadableRows===0;
			const followingComplete = followingRead && !followingResumed &&
				sourceInventoryComplete(users.length, observedFollowingCount, sourceEnd && ownerBound);
			// The pages between the head and the saved place were read by earlier runs.
			const followingResumedToEnd = followingRead && followingResumed && sourceEnd &&
				(observedFollowingCount === null || users.length <= observedFollowingCount);
			const followingPosition = followingNextCursor === null ? undefined
				: { resume_cursor: followingNextCursor, ...(followingHeadIds.length > 0 ? { head_ids: followingHeadIds } : {}) };
			await queueInventoryResult(ctx, "following", users.length,
				followingComplete ? "proven"
					: followingResumedToEnd ? "resumed_to_end"
						: followingRead && !followingResumed && sourceReadToEnd(users.length, observedFollowingCount, sourceEnd) ? "read_to_end"
							: followingRead && followingPosition && placeMoved(ctx.state?.following, followingPosition) ? "deferred" : "unproven",
				followingUnreadableRows>0 ? `${followingUnreadableRows} following row(s) were unreadable`
					: readable ? undefined : "the following read failed before the source's end", followingFailedRead, {
					source_reason: followingUnreadableRows>0 ? "following_unreadable_row"
						: followingUnprovenWalk ?? unprovenInventoryReason(users.length, observedFollowingCount, sourceEnd),
					enumeration: {
						...(observedFollowingCount === null ? {} : { source_total: observedFollowingCount }),
						owner_named: ownerBound, source_end: sourceEnd,
						...(followingUnreadableRows>0?{unreadable_rows:followingUnreadableRows}:{}),
					},
				}, followingPosition);
		}

		if (wantsAds) {
			await progress("Fetching Instagram ad preferences");
			// A page-script error (e.g. a destroyed execution context) leaves one
			// surface unproven; it fails the ads stream, not the whole run.
			const scrapeSurface = async <T>(
				surface: AdsSurface,
				scrape: () => Promise<ReachedScrape<T>>,
			): Promise<ReachedScrape<T>> => {
				try {
					return await scrape();
				} catch {
					return {
						items: [],
						reached: false,
						step: "page_script_failed",
						surface,
					};
				}
			};
			// Targeting categories are a legacy Ads 1.1.0 output. Read them before
			// advertiser pagination, which can spend the run's remaining time.
			const categories = await scrapeSurface("targeting_categories", () =>
				scrapeWithAdsSource(page, "targeting_categories", !mobile, () => scrapeTargetingCategories(page, adsClock), (row) => row),
			);
			const advertisers = await scrapeSurface("advertisers", () =>
				scrapeWithAdsSource(page, "advertisers", !mobile, () => scrapeAdvertisers(page, adsClock), (row) => row.name),
			);
			const adTopics = await scrapeSurface("ad_topics", () =>
				scrapeWithAdsSource(page, "ad_topics", !mobile, () => scrapeAdTopics(page, adsClock), (row) => row.name),
			);
			let emittedAds = 0;
			let fullyReadable = false;
			let adsReadFailure: string | undefined;
			try {
				const ads = await (mobile ? buildAdRecordsWebCrypto : buildAdRecords)({
					adTopics: adTopics.items, advertisers: advertisers.items, categories: categories.items,
				});
				const readableAds = ads.filter((ad) => adsSchema.safeParse(ad).success);
				fullyReadable = readableAds.length === ads.length;
				for (const ad of readableAds) {
					await emitRecord("ads", ad as RecordData);
					emittedAds += 1;
				}
			} catch {
				adsReadFailure = "meta_ads_merge_or_emit_failed";
			}
			// Reached means a source count, a proven terminal traversal, or
			// source-authored empty evidence, never merely missing controls.
			const unreached = [advertisers, adTopics, categories]
				.filter((scrape) => !scrape.reached)
				.map((scrape) => `${scrape.surface} (${scrape.step ?? "unread"})`);
			await queueInventoryResult(
				ctx,
				"ads",
				emittedAds,
				!adsReadFailure && unreached.length === 0 && fullyReadable ? "proven" : "unproven",
				unreached.length > 0
					? `the ads sections not reached: ${unreached.join(", ")}`
					: !fullyReadable
						? "some ads rows could not be validated"
						: undefined,
				adsReadFailure,
				{
					source_reason: unreached.length > 0 ? "ads_section_not_proven" : "rows_unreadable",
					// Per section: its row count, and "proven" or the step that stopped it.
					enumeration: Object.fromEntries([advertisers, adTopics, categories].flatMap((scrape) => [
						[scrape.surface, scrape.reached ? "proven" : (scrape.step ?? "unread")],
						[`${scrape.surface}_read`, scrape.items.length],
					])),
				},
			);
		}
		await Promise.all(responseReads);
		await checkAuthentication();
		let ownerUnread = false;
		if (mobile) {
			ownerUnread = !(await readMobileOwner()) || !mobileOwner;
			if (ownerUnread) await checkAuthentication();
		}
		// A signed-out or challenged session is the run's failure, not a list
		// that failed to prove its end: end the run as a session failure.
		if (authentication.blocked) {
			throw createConnectorFailure("meta_session_required",
				"meta_session_required: Instagram authentication was rejected or challenged during this run",
				{ retryable: false, recoveryHint: { action: "manual_action_required", retryable: false } },
			);
		}
		for (const result of pending) {
			// Nothing proves that these rows are all of one account: the ads pages
			// name no owner. So no list counts as complete and no place is saved.
			if (ownerUnread) {
				await reportCollectionFailure(ctx, result.stream,
					`Instagram did not say which account is signed in, so the ${result.stream} list could not be confirmed.`,
					{ items_read: result.read, source_reason: "authenticated_profile_unavailable" });
				continue;
			}
			if (result.failedRead !== undefined) {
				await reportCollectionFailure(ctx, result.stream,
					`The ${result.stream} read failed before the source's end.`,
					{ items_read: result.read, source_reason: result.failedRead });
				continue;
			}
			await emitInventoryResult(ctx, result.stream, result.read, result.outcome, result.why, result.evidence, result.position);
		}
	} finally {
		if (!mobile) {
			page.off("framenavigated", onNavigation);
			page.off("response", onResponse);
		}
		authenticationEvidence.delete(page);
	}
}

// ─── Entry ──────────────────────────────────────────────────────────────

/** post_likes' manifest `primary_key`: a liker is one ordinal of one post. */
export const META_RECORD_KEY_FIELDS = {
	post_likes: ["post_id", "liker_ordinal"],
} as const;

if (isMainModule(import.meta.url)) {
	runConnector({
		browser: { profileName: "meta" },
		recordKeyFields: META_RECORD_KEY_FIELDS,
		async collect(ctx: BrowserCollectContext): Promise<void> {
			await collectAllStreams(ctx);
		},
		ensureSession: ensureMetaSession,
		name: "meta",
		async probeSession(args: ProbeSessionArgs): Promise<boolean> {
			return probeMetaSession(args);
		},
		validateRecord,
	});
}
