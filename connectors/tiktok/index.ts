#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP TikTok connector (v0.1.0).
 *
 * Exports the signed-in owner's own TikTok data from the www.tiktok.com web
 * app: their profile, the videos they posted, the videos they liked, the
 * videos they saved to Favorites, and the
 * accounts they follow and that follow them.
 *
 * Terms of service and legal basis. TikTok's terms do not permit automated
 * access to the service. The owner runs this connector on their own account,
 * in their own signed-in browser session, to obtain a copy of their own
 * personal data: the right of access and the right to data portability
 * (GDPR Articles 15 and 20) and the right to know (CCPA section 1798.110).
 * TikTok's own "Download your data" export is the route its terms allow.
 *
 * Collection. Every request is a same-origin GET made from inside the
 * www.tiktok.com page (page-script.ts). The page reader copies the plain
 * client parameters (aid, app_name, device_id, ...) from a request the web
 * app itself made, then sends its own GET through the page's own fetch, so
 * TikTok's page scripts sign it (msToken, X-Bogus, X-Gnarly) as they sign the
 * app's requests. No signature, token or cookie value is read by this code,
 * logged or kept in STATE: the page reports only whether a request left
 * signed. The sign-in handoff looks only at whether TikTok's sign-in cookies
 * are present and when they expire, never at their values.
 *
 * The in-page request is the only transport: an unsigned request from the
 * owner's session would be a bot signal, so a request the page cannot make or
 * that does not complete stops the run as tiktok_interrupted (retryable).
 *
 * The reader holds the copied client parameters per page: a page TikTok
 * replaces (a redirect or reload) starts with none. A page that makes no
 * qualifying request of its own (the sign-in page, or wherever TikTok lands
 * after it) is moved once to the profile page, whose app reads the person's
 * own videos with the client parameters on the request. Without them nothing
 * is sent: the run stops early as tiktok_interrupted: client_params_not_seen.
 *
 * Session check. Signed in is decided from the account endpoint the
 * collection itself starts with, in the page as it is. The check opens the
 * profile page only when the page is not on www.tiktok.com, or when the page
 * it is on made no request the reader can copy from. A check without an
 * answer keeps its reason. Only an explicit signed-out answer, or a page
 * that still holds no client parameters after that one profile-page open (a
 * browser that never signed in), opens the sign-in page and hands it to the
 * person. A bot check is handed to the person on the page as it is. A
 * temporary or malformed answer is read again a few times in place, then
 * stops the run as tiktok_interrupted, with no navigation and no handoff.
 * Sign-in is ready once TikTok sets its sign-in cookie (or the account
 * endpoint answers signed in); the page then moves to the profile page and
 * collection verifies the account before anything else.
 *
 *   GET /passport/account/info/v2/      -> the owner's id, secUid, handle
 *   GET /api/user/settings/             -> profile.private_account
 *   GET /api/post/item_list/            -> videos (and profile counts)
 *   GET /api/favorite/item_list/        -> likes
 *   GET /api/user/collect/item_list/    -> favorites
 *   GET /api/user/list/ (scene 21 / 67) -> following / followers
 *   GET /api/user/collection_list/      -> favorite_collections
 *   GET /api/collection/item_list/      -> collection_items
 *
 * Every list is paged until TikTok's own `hasMore: false`; a repeated cursor,
 * a page that adds nothing while hasMore is true, or the page cap fails the
 * stream instead of reporting it complete. Nothing that writes (follow, like,
 * post, comment) is reachable: the page reader refuses any other path.
 *
 * Not collected: watch history and search history (the web app exposes
 * neither for the signed-in user in the recorded evidence; both are in
 * TikTok's data export), direct messages (a separate protocol; a later
 * phase), reposts and playlists.
 *
 * Favorites collections: the list (favorite_collections) and, per
 * collection, its videos (collection_items, parent_detail_accounting). The
 * collection item call needs a `sourceType` the app sends; it is copied from
 * the app's own request on the collection's page (opened once when needed),
 * never guessed. A collection whose videos cannot be read is a DETAIL_GAP.
 *
 * Tested surfaces (as of 2026-10-22): a live run in the owner's signed-in
 * Chrome on one small English-language account (profile 1, videos 8, likes
 * 10, favorites 4, following 1, followers 1). Known untested: long lists,
 * private liked lists, incremental second runs, other locales.
 *
 * Reachability probe: exempt. Collection needs a signed-in browser session.
 *
 * Streams: profile, videos, likes, favorites, favorite_collections,
 * collection_items, following, followers.
 *
 * CHANGES
 *   v0.1.0 (2026-10-22): first version.
 *   v0.1.1 (2026-10-22): session check never opens /login without a signed-out
 *     answer; collections end on hasMore and send the app's appId/publicOnly.
 *   v0.1.2 (2026-10-22): likes/favorites walk to hasMore:false every run (no
 *     stop at a known id); profile counts need a usable own video or a proved
 *     empty list; unsafe text fails the stream; challenges classified first.
 *   v0.2.0 (2026-10-22): favorite_collections removed (no evidence of a
 *     collection's item list); the profile walks own videos to one that
 *     carries the owner's counts; any non-JSON body is a challenge.
 *   v0.3.0 (2026-10-22): favorite_collections back from the live list shape,
 *     plus collection_items (each collection's videos, detail coverage).
 *   v0.3.3 (2026-10-24): a session check with no answer (a browser that never
 *     signed in) hands the sign-in page to the person instead of failing.
 *   v0.3.4 (2026-10-24): after a hand sign-in the page moves to the profile
 *     page; a page with no client parameters (none made, or the page was
 *     replaced) gets one wait and at most one profile-page open, then the run
 *     stops early with client_params_not_seen instead of every stream failing
 *     with no_client.
 *   v0.3.5 (2026-10-24): a list read to hasMore:false that then reads the same
 *     ids twice is complete even when TikTok counts more entries than it lists
 *     (the owner's 3 counted Favorites collections, 2 listed): records,
 *     coverage and checkpoints are written and the difference is only a
 *     count_above_listed diagnostic. Collection video lists follow the same
 *     rule. Unconfirmed walks, empty reads and repeats still fail.
 *   v0.3.6 (2026-10-24): a session check without an answer keeps its reason:
 *     only a signed-out answer or a page with no client parameters opens the
 *     sign-in page; a bot check is handed to the person in place; a
 *     temporary or malformed answer is re-read twice, then stops as
 *     tiktok_interrupted with no navigation and no handoff. Sign-in readiness
 *     no longer needs client parameters: a new sign-in cookie (names and
 *     expiry only) is enough, then the profile page opens. A count above the
 *     listed entries is accepted only when no entry was read twice. Session
 *     errors are thrown as bare codes so the runtime keeps them.
 *   v0.3.7 (2026-10-26): Collection Profile semantics. A run limited to a
 *     start date stops the own-videos list once a page proves the rest is
 *     older (newest-first order held, pinned videos aside, a millisecond
 *     cursor before the start); requested resources end a list once all were
 *     read, and collection_items reads only the collections its resources
 *     name. Failures carry portable recovery hints. likes and favorites are
 *     mutable_state and follow the count-above-listed rule; videos declares
 *     no cursor_field (STATE is never read). A collection without an owner
 *     name no longer fails the others; a collection whose answer cannot be
 *     read fails the stream instead of a gap retried forever; pending gaps
 *     beyond START's page are paged in and settled.
 */

import { isMainModule } from "@pdpp/connector-protocol";
import { manualBrowserLogin } from "../../packages/polyfill-connectors/src/browser-handoff.ts";
import { connectorDiagnostic } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import type {
	BrowserCollectContext,
	EnsureSessionArgs,
	RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	emitDetailCoverage,
	emitDetailGap,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { openPlace } from "../../packages/polyfill-connectors/src/keep-the-place.ts";
import { moreToCome, placeMoved } from "../../packages/polyfill-connectors/src/more-to-come.ts";
import { notedMissing } from "../../packages/polyfill-connectors/src/noted-missing.ts";
import {
	isOutsideTimeRange,
	parseIsoInstant,
} from "../../packages/polyfill-connectors/src/time-range.ts";
import {
	type AllowedPath,
	apiGetExpression,
	type PageApiResult,
	TIKTOK_ORIGIN,
	WATCH_EXPRESSION,
} from "./page-script.ts";
import {
	buildCollectionItemRecord,
	buildCollectionRecord,
	buildProfileRecord,
	buildSavedVideoRecord,
	buildUserRecord,
	buildVideoRecord,
	type Collection,
	collectionItemCount,
	envelopeStatus,
	type Item,
	type ItemPage,
	isSignedOutAccount,
	newTextNotes,
	parseAccount,
	parseCollectionPage,
	parseItemPage,
	parseSettings,
	parseUserPage,
	secondsToInstant,
	type User,
} from "./parsers.ts";
import { validateRecord } from "./schemas.ts";

/** The error classes a fresh run may retry. */
export const TIKTOK_RETRYABLE_PATTERN =
	/tiktok_rate_limited|tiktok_server_error|tiktok_interrupted|tiktok_run_limit_reached/;

export const PROFILE_URL = `${TIKTOK_ORIGIN}/profile`;
export const LOGIN_URL = `${TIKTOK_ORIGIN}/login`;

/** Items per page asked of an item list; TikTok's web app asks for 30-35. */
const ITEM_PAGE_SIZE = "30";
/** Accounts per page asked of /api/user/list/. */
const USER_PAGE_SIZE = "30";
/** Most pages read from one list in one run. The next run goes on from there. */
export const MAX_PAGES_PER_LIST = 200;
/** Hard stop on requests in one run, whatever the lists still hold. */
export const MAX_REQUESTS_PER_RUN = 900;
/** Shortest and longest pause between two requests; random in between. */
export const REQUEST_PAUSE_MIN_MS = 1500;
export const REQUEST_PAUSE_MAX_MS = 3000;
/** How long one in-page request may take. */
const REQUEST_TIMEOUT_MS = 20_000;
/** How long the web app may take to make a request of its own. */
const CLIENT_WAIT_MS = 15_000;
const POLL_INTERVAL_MS = 500;
/** How long the session probe waits for the page's own first request. */
const PROBE_CLIENT_WAIT_MS = 10_000;
/**
 * How many times one run may re-acquire client parameters after the page lost
 * them (TikTok replaced the page mid-run). Each time waits, and opens the
 * profile page at most once.
 */
const MAX_CLIENT_RECOVERIES = 2;
/** The stop when the web app made no request the reader can copy from. */
export const CLIENT_NOT_SEEN =
	"client_params_not_seen: TikTok's web app made no request of its own on this page or the profile page, so no request was sent";
/** /api/user/list/ scene numbers used by TikTok's web app. */
const FOLLOWING_SCENE = "21";
const FOLLOWERS_SCENE = "67";

const PROFILE = "profile";
const VIDEOS = "videos";
const LIKES = "likes";
const FAVORITES = "favorites";
const FOLLOWING = "following";
const FOLLOWERS = "followers";
const FAVORITE_COLLECTIONS = "favorite_collections";
const COLLECTION_ITEMS = "collection_items";
/**
 * The order streams run in. likes and favorites come last: they can be the
 * longest lists and may be read twice to settle a count (settleList), so the
 * request budget they spend cannot starve the other streams.
 */
const STREAMS = [
	VIDEOS,
	PROFILE,
	FAVORITE_COLLECTIONS,
	COLLECTION_ITEMS,
	FOLLOWING,
	FOLLOWERS,
	LIKES,
	FAVORITES,
] as const;
type Stream = (typeof STREAMS)[number];

/**
 * Per-list resume position saved in STATE alongside the count. A position is
 * only ever reused for the exact account, list, and collection it was saved
 * for; anything else (including malformed state) is discarded and that list
 * restarts from the top. `cursor` is the next unread page; `headIds` are the
 * first-page ids a fresh-head re-read stops at, `boundaryIds` the last ids
 * before `cursor`. They become `refusedAfter` when TikTok no longer takes it.
 */
export interface TikTokResumePosition {
	v: 1;
	account: string;
	list: string;
	collection: string | null;
	cursor: string;
	headIds: string[];
	boundaryIds: string[];
	/** An unfinished fresh-head pass is independent of the old deep cursor. */
	headResume?: { cursor: string; firstIds: string[]; boundaryIds: string[] };
	/** The ids just above a place that TikTok no longer took. */
	refusedAfter?: string[];
	/** The old tail reached its end; finish the head pass before declaring completion. */
	tailDone?: true;
}

/** The lists that go on over several syncs, and what their entries are called. */
const LIST_NAMES = {
	[VIDEOS]: { one: "TikTok video", many: "TikTok videos" },
	[LIKES]: { one: "liked TikTok video", many: "liked TikTok videos" },
	[FAVORITES]: { one: "saved TikTok video", many: "saved TikTok videos" },
	[FOLLOWING]: {
		one: "TikTok account that you follow",
		many: "TikTok accounts that you follow",
	},
	[FOLLOWERS]: { one: "TikTok follower", many: "TikTok followers" },
} as const;
type ListStream = keyof typeof LIST_NAMES;

const isIdList = (value: unknown): value is string[] =>
	Array.isArray(value) && value.every((id) => typeof id === "string");

/** Read and validate a saved resume position; null means start fresh. */
export function parseResumePosition(
	state: Record<string, unknown>,
	stream: string,
	account: string,
	collection: string | null = null,
): TikTokResumePosition | null {
	const cursor = state[stream];
	if (typeof cursor !== "object" || cursor === null) return null;
	const resume = (cursor as { resume?: unknown }).resume;
	if (typeof resume !== "object" || resume === null) return null;
	const r = resume as Record<string, unknown>;
	if (
		r.v !== 1 ||
		r.account !== account ||
		r.list !== stream ||
		(r.collection ?? null) !== collection ||
		typeof r.cursor !== "string" ||
		r.cursor === "" ||
		!isIdList(r.headIds) ||
		!isIdList(r.boundaryIds)
	) {
		return null;
	}
	let headResume: TikTokResumePosition["headResume"];
	if (collection === null && r.headResume !== undefined) {
		if (typeof r.headResume !== "object" || r.headResume === null) return null;
		const head = r.headResume as Record<string, unknown>;
		if (typeof head.cursor !== "string" || !head.cursor || head.cursor === "0" ||
			!isIdList(head.firstIds) || !isIdList(head.boundaryIds)) return null;
		headResume = { cursor: head.cursor, firstIds: [...head.firstIds], boundaryIds: [...head.boundaryIds] };
	}
	if (collection === null && r.tailDone !== undefined && r.tailDone !== true) return null;
	const refusedAfter = collection === null ? r.refusedAfter : undefined;
	if (refusedAfter !== undefined && !isIdList(refusedAfter)) return null;
	return {
		v: 1,
		account,
		list: stream,
		collection,
		cursor: r.cursor,
		headIds: [...r.headIds],
		boundaryIds: [...r.boundaryIds],
		...(headResume ? { headResume } : {}),
		...(refusedAfter ? { refusedAfter: [...refusedAfter] } : {}),
		...(collection === null && r.tailDone === true ? { tailDone: true as const } : {}),
	};
}

/** Per-collection resume map saved under collection_items STATE. */
export function parseCollectionResume(
	state: Record<string, unknown>,
	account: string,
	collection: string,
): TikTokResumePosition | null {
	const cursor = state[COLLECTION_ITEMS];
	if (typeof cursor !== "object" || cursor === null) return null;
	const resume = (cursor as { resume?: unknown }).resume;
	if (typeof resume !== "object" || resume === null) return null;
	const collections = (resume as { collections?: unknown }).collections;
	if (typeof collections !== "object" || collections === null) return null;
	const entry = (collections as Record<string, unknown>)[collection];
	return parseResumePosition(
		{ [COLLECTION_ITEMS]: { resume: entry } },
		COLLECTION_ITEMS,
		account,
		collection,
	);
}
interface CollectionPosition extends TikTokResumePosition {
	ids: string[];
	previousIds: string[] | null;
	attempt: number;
	total: number | null;
	complete: boolean;
	/** Entries of the pass under way that could not be read. */
	unread?: number;
}

function parseCollectionPosition(
	state: Record<string, unknown>,
	account: string,
	collection: string,
): CollectionPosition | null {
	const position = parseCollectionResume(state, account, collection);
	if (!position) return null;
	const entry = (state[COLLECTION_ITEMS] as {
		resume: { collections: Record<string, unknown> };
	}).resume.collections[collection] as Partial<CollectionPosition>;
	if (
		!isIdList(entry.ids) ||
		!(entry.previousIds === null || isIdList(entry.previousIds)) ||
		!Number.isInteger(entry.attempt) ||
		(entry.attempt ?? 0) < 1 ||
		(entry.attempt ?? 0) > 3 ||
		!(entry.total === null || (typeof entry.total === "number" && Number.isSafeInteger(entry.total) && entry.total >= 0)) ||
		typeof entry.complete !== "boolean" ||
		!(entry.unread === undefined || (Number.isSafeInteger(entry.unread) && entry.unread > 0))
	) return null;
	const ids = new Set(entry.ids);
	const previous = entry.previousIds === null ? null : new Set(entry.previousIds);
	if (ids.size !== entry.ids.length || (previous && previous.size !== entry.previousIds?.length))
		return null;
	if (entry.complete && (
		position.cursor !== "0" || position.headIds.some((id) => !ids.has(id)) ||
		(ids.size > position.headIds.length && (!previous || previous.size !== ids.size ||
			entry.ids.some((id) => !previous.has(id))))
	)) return null;
	if (!entry.complete && position.cursor === "0" && (!previous || ids.size !== 0)) return null;
	if (position.cursor !== "0" && position.headIds.some((id) => !ids.has(id))) return null;
	return { ...position, ids: [...entry.ids], previousIds: entry.previousIds === null ? null : [...entry.previousIds], attempt: entry.attempt!, total: entry.total, complete: entry.complete,
		...(entry.unread ? { unread: entry.unread } : {}) };
}

/**
 * The deferred outcome for a list stopped by the page cap or the run request
 * budget: STATE (with resume) is emitted first, then this SKIP_RESULT. The
 * `_deferred` reason plus retry_by_runtime hint keep the checkpoint
 * unblocked and the list incomplete until a later run reaches its end; no
 * uncovered counts are reported for a deferred list.
 */
export const TIKTOK_LIST_DEFERRED = {
	reason: "tiktok_list_deferred",
	message:
		"This list was too long to finish in one run, so the rest will be read next time.",
	recovery_hint: { action: "retry_by_runtime", retryable: true },
} as const;

const realDelay = (ms: number): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The page surface this connector uses. Patchright runs evaluate() in an
 * isolated world by default; the fourth argument opts into the page's main
 * world, where TikTok's own fetch (and its signing) lives. Playwright and the
 * PageShim page take no such argument and already run in the main world.
 */
export interface TikTokPage {
	evaluate(
		script: string,
		arg: undefined,
		options: undefined,
		isolatedContext: false,
	): Promise<unknown>;
	goto(
		url: string,
		options?: { waitUntil?: "domcontentloaded" },
	): Promise<unknown>;
}

/** The part of the collect context this connector uses. */
export interface TikTokCollectContext {
	collectionMode?: BrowserCollectContext["collectionMode"] | undefined;
	emit: BrowserCollectContext["emit"];
	emitRecord: BrowserCollectContext["emitRecord"];
	isRecordSelected?: BrowserCollectContext["isRecordSelected"];
	page: TikTokPage;
	reportStreamFailure?: BrowserCollectContext["reportStreamFailure"];
	/** Pending detail gaps from earlier runs; absent on hosts that keep none. */
	detailGaps?: BrowserCollectContext["detailGaps"];
	/**
	 * Asks the runtime for the next page of pending detail gaps (START carries
	 * a bounded first page); absent on hosts that page none.
	 */
	requestDetailGapPage?: BrowserCollectContext["requestDetailGapPage"];
	/** When true, only retry `detailGaps`, then return. */
	recoveryOnly?: boolean;
	requested: BrowserCollectContext["requested"];
	state: Record<string, unknown>;
}

export interface TikTokCollectOptions {
	/** Test seams. Production uses the constants above and the real clock. */
	delay?: (ms: number) => Promise<void>;
	maxPages?: number;
	maxRequests?: number;
	random?: () => number;
}

async function evaluateInPage(
	page: TikTokPage,
	script: string,
	/** What to return for a page that runs nothing at all. */
	silent: unknown = null,
): Promise<unknown> {
	// The page times its own request. This covers a page that runs nothing at all.
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			page.evaluate(script, undefined, undefined, false),
			new Promise((resolve) => {
				timer = setTimeout(resolve, REQUEST_TIMEOUT_MS + 10_000, silent);
			}),
		]);
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}

// ─── failures ────────────────────────────────────────────────────────────

/**
 * Why a request or a list walk stopped. "run" stops end every stream not yet
 * finished; "stream" stops fail only the stream that hit them.
 */
type StopClass =
	| "auth"
	| "challenge"
	| "unsigned"
	| "rate_limited"
	| "server_error"
	| "interrupted"
	| "request_limit"
	| "unreadable"
	| "status_error"
	| "missing_param"
	| "scope"
	| "incomplete";

const RUN_STOPS: ReadonlySet<StopClass> = new Set([
	"auth",
	"challenge",
	"unsigned",
	"rate_limited",
	// A non-challenge server error belongs to the failed endpoint, not the account.
	"interrupted",
	"request_limit",
]);

const RETRYABLE_STOPS: ReadonlySet<StopClass> = new Set([
	"rate_limited",
	"server_error",
	"interrupted",
	"request_limit",
]);

/** The error class each stop reports, as the message prefix. */
const STOP_CODES: Record<StopClass, string> = {
	auth: "tiktok_auth_failed",
	challenge: "tiktok_bot_check",
	unsigned: "tiktok_request_unsigned",
	rate_limited: "tiktok_rate_limited",
	server_error: "tiktok_server_error",
	interrupted: "tiktok_interrupted",
	request_limit: "tiktok_run_limit_reached",
	unreadable: "tiktok_source_unreadable",
	status_error: "tiktok_api_error",
	missing_param: "tiktok_app_value_not_seen",
	scope: "tiktok_parent_stream_required",
	incomplete: "tiktok_list_incomplete",
};

/**
 * The portable recovery hint (Collection Profile 5.5) each stop suggests. Its
 * `retryable` agrees with RETRYABLE_STOPS, so a hint never says "retry" while
 * the failure says it is not retryable.
 */
export const STOP_HINTS: Record<
	StopClass,
	{ action: string; retryable: boolean }
> = {
	auth: { action: "refresh_credentials", retryable: false },
	// The person clears TikTok's check in their own browser first.
	challenge: { action: "manual_action_required", retryable: false },
	// The page stopped signing as TikTok's own app does: the reader must change.
	unsigned: { action: "retry_on_connector_upgrade", retryable: false },
	rate_limited: { action: "retry_by_runtime", retryable: true },
	server_error: { action: "retry_by_runtime", retryable: true },
	interrupted: { action: "retry_by_runtime", retryable: true },
	request_limit: { action: "retry_by_runtime", retryable: true },
	// An answer this connector does not recognise, or a value TikTok's app no
	// longer sends: a fresh run reads the same; a new connector version must.
	unreadable: { action: "retry_on_connector_upgrade", retryable: false },
	missing_param: { action: "retry_on_connector_upgrade", retryable: false },
	// TikTok refused with its own status code: whether a later run helps is
	// not known.
	status_error: { action: "unknown", retryable: false },
	// The person selects favorite_collections together with collection_items.
	scope: { action: "manual_action_required", retryable: false },
	// The list did not show its end (a repeated cursor, the page cap, fewer
	// entries than counted): not known to clear on a retry.
	incomplete: { action: "unknown", retryable: false },
};

export class TikTokStop extends Error {
	readonly stop: StopClass;
	constructor(stop: StopClass, detail: string) {
		super(`${STOP_CODES[stop]}: ${detail}`);
		this.name = "TikTokStop";
		this.stop = stop;
	}
}

// ─── the one path to the API ─────────────────────────────────────────────

type Params = Record<string, string>;

/** One GET from inside the page, signed by TikTok's own page scripts. */
async function fetchFromPage(
	page: TikTokPage,
	path: AllowedPath,
	params: Params,
): Promise<PageApiResult | null> {
	const result = await evaluateInPage(
		page,
		apiGetExpression(path, params, REQUEST_TIMEOUT_MS),
	);
	return result !== null && typeof result === "object"
		? (result as PageApiResult)
		: null;
}

/**
 * The in-page request is the only transport. TikTok signs each request in the
 * page; an unsigned request sent from a person's session is a bot signal, so
 * a request that cannot be made or does not complete in the page fails the
 * run (tiktok_interrupted, retryable) and is never re-sent another way.
 */
export const fetchApi = fetchFromPage;

function createApi(page: TikTokPage, options: TikTokCollectOptions) {
	const delay = options.delay ?? realDelay;
	const random = options.random ?? Math.random;
	const maxRequests = options.maxRequests ?? MAX_REQUESTS_PER_RUN;
	let requests = 0;
	let recoveries = 0;
	let transport: string | null = null;
	let signed: boolean | null = null;

	const get = async (path: AllowedPath, params: Params): Promise<unknown> => {
		if (requests >= maxRequests) {
			throw new TikTokStop(
				"request_limit",
				`this run reached its limit of ${maxRequests} requests`,
			);
		}
		if (requests > 0) {
			const span = REQUEST_PAUSE_MAX_MS - REQUEST_PAUSE_MIN_MS + 1;
			await delay(REQUEST_PAUSE_MIN_MS + Math.floor(random() * span));
		}
		requests += 1;
		let result = await fetchApi(page, path, params);
		if (result?.kind === "no_client") {
			// The reader checks for client parameters before it sends, so
			// nothing left the page. The page lost them: TikTok replaced it
			// (a redirect or reload after sign-in) and the new page has not
			// made its own request yet. Wait for it, open the profile page at
			// most once, then ask once more; never an unsigned request.
			if (recoveries >= MAX_CLIENT_RECOVERIES) {
				throw new TikTokStop("interrupted", `${path}: ${CLIENT_NOT_SEEN}`);
			}
			recoveries += 1;
			connectorDiagnostic("tiktok", "client_params_lost", {});
			if (!(await prepareReader(page, delay))) {
				throw new TikTokStop("interrupted", `${path}: ${CLIENT_NOT_SEEN}`);
			}
			result = await fetchApi(page, path, params);
		}
		if (result === null) {
			throw new TikTokStop("interrupted", `the page did not answer ${path}`);
		}
		switch (result.kind) {
			case "response":
				break;
			case "refused":
				throw new TikTokStop("unreadable", `the page reader refused ${path}`);
			case "missing_param":
				throw new TikTokStop(
					"missing_param",
					`${path} needs a value the web app sends (sourceType) and the app has not sent it in this page`,
				);
			default:
				throw new TikTokStop(
					"interrupted",
					`${path} did not complete (${result.kind})`,
				);
		}
		transport ??= result.transport;
		if (result.signed) signed = true;
		else signed ??= false;
		if (result.status === 401) {
			throw new TikTokStop("auth", `${path} answered 401`);
		}
		// A bot check comes before every status rule: an HTML page or a
		// cf-mitigated header is a challenge whatever the status (a 503
		// challenge page is not a server error).
		if (result.html || result.challengeHeader === true) {
			throw new TikTokStop(
				"challenge",
				`${path} answered ${result.status} with a challenge instead of data`,
			);
		}
		// Every path here is a JSON endpoint. A body that is not its JSON, at
		// any status (a plain-text 503 included), is the site answering with
		// something else: a challenge, never a retryable server error.
		if (
			!result.empty &&
			(result.json === null || typeof result.json !== "object")
		) {
			throw new TikTokStop(
				"challenge",
				`${path} answered ${result.status} with a body that is not JSON`,
			);
		}
		if (result.status === 429) {
			throw new TikTokStop("rate_limited", `${path} answered 429`);
		}
		if (result.status >= 500) {
			throw new TikTokStop("server_error", `${path} answered ${result.status}`);
		}
		if (result.status === 403) {
			throw new TikTokStop("challenge", `${path} answered 403`);
		}
		if (result.status !== 200) {
			throw new TikTokStop("status_error", `${path} answered ${result.status}`);
		}
		if (result.empty) {
			// TikTok answers a request it will not serve with 200 and no body.
			throw result.signed
				? new TikTokStop(
						"challenge",
						`${path} answered with an empty body to a signed request`,
					)
				: new TikTokStop(
						"unsigned",
						`${path} answered with an empty body; the page did not sign the request`,
					);
		}
		if (result.json === null || typeof result.json !== "object") {
			throw new TikTokStop(
				"challenge",
				`${path} answered ${result.status} with a body that is not JSON`,
			);
		}
		const status = envelopeStatus(result.json);
		if (status !== null && status !== 0) {
			throw new TikTokStop(
				"status_error",
				`${path} answered status code ${status}`,
			);
		}
		return result.json;
	};

	return {
		get,
		requests: () => requests,
		/** Requests this run may still send before its limit. */
		remaining: () => Math.max(0, maxRequests - requests),
		transport: () => transport,
		signed: () => signed,
	};
}

type Api = ReturnType<typeof createApi>;

// ─── session ─────────────────────────────────────────────────────────────

interface WatchStatus {
	client?: boolean;
	/** Per path: whether the app's own request carried the copied keys. */
	copied?: Record<string, boolean>;
	transport?: string | null;
	wrongPage?: boolean;
	/** The page ran nothing: not an answer about the session. */
	frozen?: boolean;
}

async function watch(page: TikTokPage): Promise<WatchStatus | null> {
	const status = await evaluateInPage(page, WATCH_EXPRESSION, {
		frozen: true,
	});
	return status !== null && typeof status === "object"
		? (status as WatchStatus)
		: null;
}

/** Poll the page until its app has made a request the reader copies from. */
async function waitForClient(
	page: TikTokPage,
	delay: (ms: number) => Promise<void>,
): Promise<boolean> {
	for (let waited = 0; waited < CLIENT_WAIT_MS; waited += POLL_INTERVAL_MS) {
		await delay(POLL_INTERVAL_MS);
		const status = await watch(page);
		if (status?.client === true) return true;
		if (status?.frozen) return false;
	}
	return false;
}

/**
 * Make sure the page is the TikTok web app and the reader holds its client
 * parameters. A www.tiktok.com page gets the client wait first, in place;
 * a page that is off the site, or made no request the reader can copy from
 * in that wait (the sign-in page, or where TikTok lands after it), is moved
 * once to the profile page, whose app reads the person's own videos with the
 * client parameters on the request, and waited on again. Callers await every
 * in-page request first, so no request of this connector is in flight when it
 * navigates. Returns whether client parameters were seen; without them no
 * request can be sent.
 */
async function prepareReader(
	page: TikTokPage,
	delay: (ms: number) => Promise<void>,
): Promise<boolean> {
	const first = await watch(page);
	if (first?.client === true) return true;
	// Not moved: the caller reads the page again, then stops as interrupted.
	if (first?.frozen) return false;
	if (first !== null && first.wrongPage !== true) {
		if (await waitForClient(page, delay)) return true;
	}
	await page.goto(PROFILE_URL, { waitUntil: "domcontentloaded" });
	return waitForClient(page, delay);
}

export type SessionState = "signed_in" | "signed_out" | "unknown";

/**
 * Why a session check has no answer:
 *   no_client  the page holds no client parameters (a fresh profile whose app
 *              never made a request of its own, or a page off the site), so
 *              the account request was never sent;
 *   challenge  TikTok answered with a bot check (an HTML page, a
 *              cf-mitigated header, a 403, or a body that is not JSON);
 *   transient  the request did not complete, or answered 429, 5xx, another
 *              non-200 status or an empty body;
 *   malformed  a 200 JSON answer that names neither an account nor a
 *              signed-out session.
 */
export type UnknownReason =
	| "no_client"
	| "challenge"
	| "transient"
	| "malformed";

export type SessionCheck =
	| { state: "signed_in" | "signed_out" }
	| { state: "unknown"; reason: UnknownReason };

/** Re-reads of the account endpoint after a transient or malformed answer. */
const SESSION_CHECK_RETRIES = 2;
/** Pause before each of those re-reads. */
const SESSION_RETRY_DELAY_MS = 3000;
/**
 * The cookies TikTok sets on sign-in. Only their names and expiry are looked
 * at, never their values.
 */
const SESSION_COOKIES: ReadonlySet<string> = new Set([
	"sessionid",
	"sessionid_ss",
	"sid_tt",
]);

/**
 * The account endpoint (the same request the collection starts with), read
 * in the page as it is, with the reason behind a missing answer. "signed_out"
 * requires an explicit unauthenticated answer. It never navigates.
 */
export async function readSessionCheck(
	page: TikTokPage,
	delay: (ms: number) => Promise<void> = realDelay,
): Promise<SessionCheck> {
	const noClient = { state: "unknown", reason: "no_client" } as const;
	const challenge = { state: "unknown", reason: "challenge" } as const;
	const transient = { state: "unknown", reason: "transient" } as const;
	let status = await watch(page);
	if (status?.frozen) return transient;
	if (!status || status.wrongPage === true) return noClient;
	// A page that just loaded may not have finished its own first request, so
	// the reader holds no client parameters yet. Wait for it (bounded, no
	// navigation) instead of reading "no answer" as a missing session.
	for (
		let waited = 0;
		status?.client !== true && waited < PROBE_CLIENT_WAIT_MS;
		waited += POLL_INTERVAL_MS
	) {
		await delay(POLL_INTERVAL_MS);
		status = await watch(page);
		if (status?.frozen) return transient;
		if (!status || status.wrongPage === true) return noClient;
	}
	const result = await fetchApi(page, "/passport/account/info/v2/", {});
	if (result?.kind === "no_client" || result?.kind === "wrong_origin")
		return noClient;
	if (result?.kind !== "response") return transient;
	// A bot check comes before every status rule, as in the collection.
	if (result.html || result.challengeHeader === true) return challenge;
	if (
		!result.empty &&
		(result.json === null || typeof result.json !== "object")
	)
		return challenge;
	if (result.status === 401) return { state: "signed_out" };
	if (result.status === 403) return challenge;
	if (result.status !== 200 || result.empty) return transient;
	if (parseAccount(result.json) !== null) return { state: "signed_in" };
	return isSignedOutAccount(result.json)
		? { state: "signed_out" }
		: { state: "unknown", reason: "malformed" };
}

/**
 * Whether the account endpoint names a signed-in account (readSessionCheck
 * without the reason). It never navigates.
 */
export async function readSessionState(
	page: TikTokPage,
	delay: (ms: number) => Promise<void> = realDelay,
): Promise<SessionState> {
	return (await readSessionCheck(page, delay)).state;
}

/**
 * Whether the page holds a signed-in TikTok session. It does not navigate:
 * safe to repeat while the owner signs in.
 */
export async function probeTikTokSession(
	page: TikTokPage,
	delay: (ms: number) => Promise<void> = realDelay,
): Promise<boolean> {
	return (await readSessionState(page, delay)) === "signed_in";
}

/**
 * The session check that may navigate, used where no one is signing in. It
 * opens the profile page only when the page is not on www.tiktok.com or made
 * no request the reader can copy from.
 */
export async function checkTikTokSessionDetail(
	page: TikTokPage,
	delay: (ms: number) => Promise<void> = realDelay,
): Promise<SessionCheck> {
	const first = await readSessionCheck(page, delay);
	if (first.state !== "unknown") return first;
	await prepareReader(page, delay);
	return readSessionCheck(page, delay);
}

export async function checkTikTokSession(
	page: TikTokPage,
	delay: (ms: number) => Promise<void> = realDelay,
): Promise<SessionState> {
	return (await checkTikTokSessionDetail(page, delay)).state;
}

/** The part of the browser context the sign-in readiness reads. */
interface CookieJar {
	cookies(
		urls?: string | string[],
	): Promise<readonly { expires?: number; name: string }[]>;
}

/** Sign-in cookies present now, by name, with their expiry. */
async function sessionCookies(
	context: unknown,
): Promise<Map<string, number> | null> {
	const jar = context as Partial<CookieJar> | null | undefined;
	if (typeof jar?.cookies !== "function") return null;
	try {
		const cookies = await jar.cookies(`${TIKTOK_ORIGIN}/`);
		const found = new Map<string, number>();
		for (const cookie of cookies)
			if (SESSION_COOKIES.has(cookie.name))
				found.set(cookie.name, cookie.expires ?? -1);
		return found;
	} catch {
		return null;
	}
}

/**
 * Sign-in readiness that needs no client parameters and never navigates:
 * TikTok set a sign-in cookie that was not there, or not with that expiry,
 * when the handoff began (a stale cookie of a signed-out session does not
 * count). Otherwise the account endpoint answering signed in, when the page
 * holds client parameters.
 */
export function signInReadiness(
	context: unknown,
	before: Map<string, number> | null,
	delay: (ms: number) => Promise<void>,
): { byCookie: () => boolean; probe: (page: TikTokPage) => Promise<boolean> } {
	let byCookie = false;
	return {
		byCookie: () => byCookie,
		probe: async (page) => {
			// Without a baseline (the jar could not be read when the handoff
			// began) a cookie cannot be told apart from one left by an old
			// session, so only the account endpoint can say the person is in.
			const now = before === null ? null : await sessionCookies(context);
			if (now !== null) {
				for (const [name, expires] of now) {
					if (before?.get(name) !== expires) {
						byCookie = true;
						return true;
					}
				}
			}
			return probeTikTokSession(page, delay);
		},
	};
}

const SIGN_IN_MESSAGE =
	"Sign in to TikTok in the secure browser, then continue. Collection starts once the session is verified.";
const CHALLENGE_MESSAGE =
	"TikTok is showing a check in the secure browser. Complete it there, then continue. Collection starts once TikTok answers again.";

export async function ensureTikTokSession(
	args: EnsureSessionArgs,
	/** Test seam: production uses the real clock. */
	delay: (ms: number) => Promise<void> = realDelay,
): Promise<void> {
	const { assist, capture, completeAssistance, page, sendInteraction } = args;
	const context: unknown = args.context;
	// One non-navigating check, then at most one navigation to the web app
	// (checkTikTokSessionDetail). Only a verified signed-in answer skips the
	// handoff; the page is never moved away from a session that answered.
	let check = await checkTikTokSessionDetail(page, delay);
	// A transient or malformed answer is not evidence of anything: re-read a
	// few times in place (no navigation, no handoff), then stop retryably.
	for (
		let retry = 0;
		check.state === "unknown" &&
		(check.reason === "transient" || check.reason === "malformed") &&
		retry < SESSION_CHECK_RETRIES;
		retry += 1
	) {
		await delay(SESSION_RETRY_DELAY_MS);
		check = await readSessionCheck(page, delay);
	}
	if (check.state === "signed_in") return;
	if (
		check.state === "unknown" &&
		(check.reason === "transient" || check.reason === "malformed")
	) {
		// The runtime keeps a thrown session error's code only when the whole
		// message is the code, so the detail goes to a diagnostic.
		connectorDiagnostic("tiktok", "session_check_no_answer", {
			reason: check.reason,
			reads: SESSION_CHECK_RETRIES + 2,
		});
		throw new Error("tiktok_interrupted");
	}
	const handOff = async (
		message: string,
		readiness: (page: TikTokPage) => Promise<boolean>,
	): Promise<void> => {
		const ready = await manualBrowserLogin({
			assist,
			autoProbeIntervalMs: 5000,
			capture,
			completeAssistance,
			isProbeSuccessful: (ok) => ok === true,
			message,
			page,
			probe: () => readiness(page),
			readinessProbe: readiness,
			readinessProbeOnHandoffPage: true,
			sendInteraction,
			timeoutSeconds: 30 * 60,
		});
		if (!ready) {
			connectorDiagnostic("tiktok", "sign_in_not_completed", {});
			throw new Error("tiktok_auth_failed");
		}
	};
	if (check.state === "unknown" && check.reason === "challenge") {
		// A signed-in session behind a bot check: the person clears it on the
		// page as it is. Done once the account endpoint answers signed in.
		await handOff(CHALLENGE_MESSAGE, (p) => probeTikTokSession(p, delay));
		return;
	}
	// Signed out, or a fresh profile whose app never made a request the
	// reader copies from even after the one profile-page open: the sign-in
	// page goes to the person.
	await page.goto(LOGIN_URL, { waitUntil: "domcontentloaded" });
	const before = await sessionCookies(context);
	const readiness = signInReadiness(context, before, delay);
	await handOff(SIGN_IN_MESSAGE, readiness.probe);
	// The person is signed in and nothing of this connector is in flight. The
	// page is the sign-in page or wherever TikTok sent them after it, which
	// may make no request the reader copies from, and TikTok may still replace
	// it. Start collection from the profile page, where collection verifies
	// the account before it reads anything else.
	await page.goto(PROFILE_URL, { waitUntil: "domcontentloaded" });
	if (!readiness.byCookie()) return;
	// Ready on the cookie alone: the account endpoint, now reachable from the
	// profile page, must not answer signed out. Any other answer is left to
	// the collection's own first request.
	const after = await readSessionCheck(page, delay);
	if (after.state === "signed_out") {
		connectorDiagnostic("tiktok", "sign_in_cookie_not_signed_in", {});
		throw new Error("tiktok_auth_failed");
	}
}

// ─── list walks ──────────────────────────────────────────────────────────

/** Resume options for one list walk; absent means the legacy fresh walk. */
interface WalkResumeOptions {
	/** Cursor of the next unread page (deep continuation), default top. */
	startCursor?: string | undefined;
	/** An earlier sync saved `startCursor`: an empty last page there is no end
	 * of the list. TikTok may have forgotten the place. */
	savedPlace?: boolean;
	/** Ids above a place that led nowhere. A walk that gets there again reads on
	 * past its page cap: only the same walk can tell the end of the list. */
	refusedAfter?: readonly string[] | undefined;
	/** Ids another walk of this run handed on: not handed on again, but no
	 * sign of a bad page either (two walks may read the same part). */
	seenIds?: Set<string>;
	/** Saved head ids: stop after the first page intersecting them. */
	stopAtIds?: ReadonlySet<string> | undefined;
	anchorItem?: ((item: Item) => boolean) | undefined;
}

/** What one page listed, after its readable entries were handed on. */
interface PageListed {
	/** Entries on the page that this walk had not seen, unreadable ones too. */
	listed: number;
	unreadableIds: string[];
}

/**
 * A resumable list stopped by the page cap or the run request budget. The
 * caller saves `nextCursor` in STATE and reports the list deferred; it is
 * not a failure and the list stays incomplete until a later run ends it.
 */
export class ListDeferred extends Error {
	readonly nextCursor: string;
	readonly headIds: string[];
	readonly boundaryIds: string[];
	readonly read: number;
	readonly total: number | null;
	readonly pages: number;
	/** Entries read before the stop that could not be read; deferring past
	 * them would skip them for good, so callers fail instead of deferring. */
	readonly unreadable: number;
	readonly failedFields: string[];
	constructor(
		nextCursor: string,
		headIds: string[],
		boundaryIds: string[],
		read: number,
		total: number | null,
		pages: number,
		unreadable = 0,
		failedFields: string[] = [],
	) {
		super("tiktok_list_deferred");
		this.name = "ListDeferred";
		this.nextCursor = nextCursor;
		this.headIds = headIds;
		this.boundaryIds = boundaryIds;
		this.read = read;
		this.total = total;
		this.pages = pages;
		this.unreadable = unreadable;
		this.failedFields = failedFields;
	}
}

/** A saved place whose own page leads nowhere: nothing on it, or no way on. */
class DeadPlace extends TikTokStop {}

/** Pages over the cap that a walk may read to get past `refusedAfter`. */
const PAGES_PAST_REFUSED = 2;

/** Whether a walk stops at its page cap here. */
const isAtPageCap = (
	pages: number,
	maxPages: number,
	lastIds: readonly string[],
	refusedAfter: readonly string[] = [],
): boolean =>
	pages >= maxPages + PAGES_PAST_REFUSED ||
	(pages >= maxPages && !lastIds.some((id) => refusedAfter.includes(id)));

/** The error for a page that leads nowhere, by whether a saved place asked for it. */
const leadsNowhere = (
	savedPlace: boolean,
	message: string,
): TikTokStop =>
	savedPlace
		? new DeadPlace("incomplete", message)
		: new TikTokStop("incomplete", message);

interface WalkResult {
	/** Entries the pages returned, repeats included. */
	entries: number;
	/** Pages read to reach hasMore:false. */
	pages: number;
	/** Field paths (never values) that made entries unreadable. */
	failedFields?: string[];
	/** Distinct items handed to `onItem`. */
	read: number;
	/**
	 * True when `stopAfterPage` ended the walk before TikTok's hasMore:false:
	 * the run asked for less than the whole list (a time range or resources),
	 * so TikTok's count of the whole list does not apply.
	 */
	stopped: boolean;
	/** `stopAfterPage` ended it: the rest is outside what the run asked for. */
	outOfScope?: boolean;
	total: number | null;
	unreadable: number;
	/** First-page ids of this walk (fresh-head stop set for next run). */
	headIds?: string[];
	/** Last-page ids before the next cursor. */
	boundaryIds?: string[];
	/** Cursor after the last page read, when TikTok gave one. */
	nextCursor?: string | null;
}

/**
 * Walk one item list (post, favorite, collect) from the newest page until
 * TikTok says `hasMore: false`. That is the only way a walk completes: a
 * known id is not an end (a list can hold new items below one), and any
 * other ending throws: a repeated cursor, a page that adds nothing while
 * hasMore is true, a missing cursor or the page cap. The one exception is
 * `stopAfterPage`: after a page whose items were all handed on, it may end a
 * walk the run's scope proves needs nothing more (`stopped: true`).
 */
async function walkItemList(
	api: Api,
	path: AllowedPath,
	base: Params,
	maxPages: number,
	onItem: (item: Item) => Promise<void>,
	stopAfterPage?: (page: ItemPage) => boolean,
	resume?: WalkResumeOptions,
	onPage?: (page: PageListed) => void,
): Promise<WalkResult> {
	const seenCursors = new Set<string>();
	const seenIds = resume?.seenIds ?? new Set<string>();
	/** Ids this walk itself read: only these show a page that repeats. */
	const walked = new Set<string>();
	let cursor = resume?.startCursor ?? "0";
	let headIds: string[] = [];
	let boundaryIds: string[] = [];
	let read = 0;
	let entries = 0;
	let unreadable = 0;
	let total: number | null = null;
	const failedFields = new Set<string>();
	for (let pages = 0; ; pages += 1) {
		if (isAtPageCap(pages, maxPages, boundaryIds, resume?.refusedAfter)) {
			if (resume)
				throw new ListDeferred(
					cursor,
					headIds,
					boundaryIds,
					read,
					total,
					pages,
					unreadable,
					[...failedFields],
				);
			throw new TikTokStop(
				"incomplete",
				`${path} still had more after ${maxPages} pages`,
			);
		}
		seenCursors.add(cursor);
		let json: unknown;
		try {
			json = await api.get(path, {
				...base,
				count: ITEM_PAGE_SIZE,
				cursor,
			});
		} catch (error) {
			if (
				resume &&
				error instanceof TikTokStop &&
				error.stop === "request_limit"
			) {
				throw new ListDeferred(
					cursor,
					headIds,
					boundaryIds,
					read,
					total,
					pages,
					unreadable,
					[...failedFields],
				);
			}
			throw error;
		}
		const page = parseItemPage(json);
		if (!page) {
			throw new TikTokStop(
				"unreadable",
				`${path} answered a page this connector does not recognise`,
			);
		}
		if (
			pages === 0 &&
			resume?.savedPlace &&
			!page.hasMore &&
			page.items.length + page.unreadable === 0
		) {
			throw new DeadPlace("incomplete", "nothing is left at the saved place");
		}
		if (page.total !== null) total = Math.max(total ?? 0, page.total);
		unreadable += page.unreadable;
		if (page.failed.length > 0) {
			connectorDiagnostic("tiktok", "item_unreadable", {
				path,
				fields: page.failed.join(","),
			});
			for (const field of page.failed) failedFields.add(field);
		}
		if (page.dropped.length > 0) {
			// Paths only, never values: which context fields came in another type.
			connectorDiagnostic("tiktok", "item_fields_dropped", {
				path,
				fields: page.dropped.join(","),
			});
		}
		let added = 0;
		let handed = 0;
		entries += page.items.length;
		for (const item of page.items) {
			if (!walked.has(item.id)) added += 1;
			walked.add(item.id);
			if (seenIds.has(item.id)) continue;
			seenIds.add(item.id);
			await onItem(item);
			handed += 1;
		}
		read += handed;
		onPage?.({
			listed: handed + page.unreadable,
			unreadableIds: page.unreadableIds,
		});
		const anchorItems = resume?.anchorItem
			? page.items.filter(resume.anchorItem)
			: page.items;
		if (pages === 0 || (resume?.anchorItem && headIds.length === 0))
			headIds = anchorItems.map((item) => item.id);
		boundaryIds = page.items.map((item) => item.id);
		const reachedSavedHead =
			resume?.stopAtIds !== undefined &&
			anchorItems.some((item) => resume.stopAtIds?.has(item.id));
		const outOfScope = page.hasMore && stopAfterPage?.(page) === true;
		if (!page.hasMore || outOfScope || reachedSavedHead) {
			return {
				entries,
				read,
				stopped: page.hasMore,
				outOfScope,
				total,
				unreadable,
				failedFields: [...failedFields],
				pages: pages + 1,
				headIds,
				boundaryIds,
				nextCursor: page.cursor,
			};
		}
		if (added === 0 && page.unreadable === 0) {
			throw leadsNowhere(
				pages === 0 && resume?.startCursor !== undefined,
				`${path} said it had more but its page added nothing new`,
			);
		}
		const next = page.cursor;
		if (next === null || next === "" || seenCursors.has(next)) {
			throw leadsNowhere(
				pages === 0 && resume?.startCursor !== undefined,
				`${path} said it had more but gave no new cursor`,
			);
		}
		cursor = next;
	}
}

/** Walk /api/user/list/ for one scene until TikTok says `hasMore: false`. */
async function walkUserList(
	api: Api,
	secUid: string,
	scene: string,
	maxPages: number,
	onUser: (user: User) => Promise<void>,
	stopAfterPage?: () => boolean,
	resume?: WalkResumeOptions,
	onPage?: (page: PageListed) => void,
): Promise<Omit<WalkResult, "entries">> {
	const seenCursors = new Set<number>();
	const seenIds = resume?.seenIds ?? new Set<string>();
	/** Ids this walk itself read: only these show a page that repeats. */
	const walked = new Set<string>();
	const start =
		resume?.startCursor === undefined ? 0 : Number(resume.startCursor);
	let minCursor = Number.isFinite(start) ? start : 0;
	let headIds: string[] = [];
	let boundaryIds: string[] = [];
	let read = 0;
	let unreadable = 0;
	let total: number | null = null;
	for (let pages = 0; ; pages += 1) {
		if (isAtPageCap(pages, maxPages, boundaryIds, resume?.refusedAfter)) {
			if (resume)
				throw new ListDeferred(
					String(minCursor),
					headIds,
					boundaryIds,
					read,
					total,
					pages,
					unreadable,
				);
			throw new TikTokStop(
				"incomplete",
				`/api/user/list/ still had more after ${maxPages} pages`,
			);
		}
		seenCursors.add(minCursor);
		let json: unknown;
		try {
			json = await api.get("/api/user/list/", {
				secUid,
				count: USER_PAGE_SIZE,
				maxCursor: "0",
				minCursor: String(minCursor),
				scene,
			});
		} catch (error) {
			if (
				resume &&
				error instanceof TikTokStop &&
				error.stop === "request_limit"
			) {
				throw new ListDeferred(
					String(minCursor),
					headIds,
					boundaryIds,
					read,
					total,
					pages,
					unreadable,
				);
			}
			throw error;
		}
		const page = parseUserPage(json);
		if (!page) {
			throw new TikTokStop(
				"unreadable",
				"/api/user/list/ answered a page this connector does not recognise",
			);
		}
		if (
			pages === 0 &&
			resume?.savedPlace &&
			!page.hasMore &&
			page.users.length + page.unreadable === 0
		) {
			throw new DeadPlace("incomplete", "nothing is left at the saved place");
		}
		if (page.total !== null) total = Math.max(total ?? 0, page.total);
		unreadable += page.unreadable;
		let added = 0;
		let handed = 0;
		for (const user of page.users) {
			if (!walked.has(user.id)) added += 1;
			walked.add(user.id);
			if (seenIds.has(user.id)) continue;
			seenIds.add(user.id);
			handed += 1;
			await onUser(user);
		}
		read += handed;
		onPage?.({
			listed: handed + page.unreadable,
			unreadableIds: page.unreadableIds,
		});
		if (pages === 0) headIds = page.users.map((user) => user.id);
		boundaryIds = page.users.map((user) => user.id);
		const reachedSavedHead =
			resume?.stopAtIds !== undefined &&
			page.users.some((user) => resume.stopAtIds?.has(user.id));
		if (!page.hasMore) {
			if (page.isTruncated) {
				throw new TikTokStop(
					"incomplete",
					`TikTok cut this list short after ${seenIds.size} accounts`,
				);
			}
			return {
				read,
				stopped: false,
				total,
				unreadable,
				headIds,
				boundaryIds,
				nextCursor: page.minCursor === null ? null : String(page.minCursor),
				pages: pages + 1,
			};
		}
		if (stopAfterPage?.() === true || reachedSavedHead) {
			return {
				read,
				stopped: true,
				total,
				unreadable,
				headIds,
				boundaryIds,
				nextCursor: page.minCursor === null ? null : String(page.minCursor),
				pages: pages + 1,
			};
		}
		if (added === 0 && page.unreadable === 0) {
			throw leadsNowhere(
				pages === 0 && resume?.startCursor !== undefined,
				"/api/user/list/ said it had more but its page added nothing new",
			);
		}
		const next = page.minCursor;
		if (next === null || seenCursors.has(next)) {
			throw leadsNowhere(
				pages === 0 && resume?.startCursor !== undefined,
				"/api/user/list/ said it had more but gave no new cursor",
			);
		}
		minCursor = next;
	}
}

// ─── state ───────────────────────────────────────────────────────────────

// ─── collection ──────────────────────────────────────────────────────────

/**
 * The checks every finished list goes through before its STATE: unreadable
 * entries and fewer distinct entries than TikTok counted both fail the
 * stream. A terminal page does not account for missing entries. A walk the
 * run's scope ended early (`stopped`) read only part of the list on purpose,
 * so TikTok's count of the whole list is not held against it.
 */
function assertComplete(
	stream: Stream,
	walk: {
		failedFields?: string[];
		read: number;
		stopped?: boolean;
		total: number | null;
		unreadable: number;
	},
): void {
	if (walk.unreadable > 0) {
		const fields =
			walk.failedFields && walk.failedFields.length > 0
				? ` (fields: ${walk.failedFields.join(", ")})`
				: "";
		throw new TikTokStop(
			"unreadable",
			`${walk.unreadable} ${stream} ${walk.unreadable === 1 ? "entry" : "entries"} did not match the recorded shape${fields}`,
		);
	}
	if (walk.stopped !== true && walk.total !== null && walk.read < walk.total) {
		throw new TikTokStop(
			"incomplete",
			`TikTok counted ${walk.total} ${stream} but only ${walk.read} distinct entries could be read`,
		);
	}
}

/**
 * A count above the distinct entries read, for a list that ended on TikTok's
 * own hasMore:false and then read the same ids twice in a row (`confirmed`):
 * TikTok's count also holds entries its list never returns (a hidden or
 * removed collection, an unavailable video), so the list is complete and the
 * difference is only a diagnostic, counts only. It is still the incomplete
 * failure when the walk was not confirmed, when nothing was read, or when the
 * pages returned any entry twice (a repeat may stand in for an entry,
 * whatever the count). Returns true when such a difference was accepted.
 */
function settleCount(
	stream: Stream,
	walk: {
		confirmed: boolean;
		entries: number;
		read: number;
		total: number | null;
	},
): boolean {
	if (walk.total === null || walk.read >= walk.total) return false;
	// Only a walk without duplicate rows: a repeated entry may stand in for
	// one TikTok counts but did not return.
	if (walk.confirmed && walk.read > 0 && walk.entries === walk.read) {
		connectorDiagnostic("tiktok", "count_above_listed", {
			stream,
			counted: walk.total,
			read: walk.read,
		});
		return true;
	}
	assertComplete(stream, { read: walk.read, total: walk.total, unreadable: 0 });
	return false;
}

/**
 * Whether a page of the owner's own videos proves that the rest of the list
 * lies before `since`. TikTok lists them newest first, with pinned videos on
 * top whatever their age, and pages on a cursor that is a posting time in
 * milliseconds. The proof needs all of: no unreadable entry on the page, at
 * least one unpinned video, every unpinned video posted before `since`, no
 * pin marker dropped for its type, and a next cursor that is a millisecond
 * time no later than the page's oldest unpinned video and itself before
 * `since`. The caller also requires that
 * every unpinned video read so far came newest first; any doubt reads on.
 */
export function pageBeforeSince(page: ItemPage, since: string): boolean {
	if (page.unreadable > 0) return false;
	// A pin marker TikTok sent in another type was dropped: which videos are
	// pinned is then unknown, so nothing is proved.
	if (page.dropped.includes("isPinnedItem")) return false;
	const listed = page.items.filter((item) => item.isPinnedItem !== true);
	if (listed.length === 0) return false;
	const before = (instant: string): boolean =>
		isOutsideTimeRange({ since }, instant);
	// An unreadable timestamp proves nothing about the page's age.
	if (
		!listed.every((item) => {
			const instant = secondsToInstant(item.createTime);
			return instant !== null && before(instant);
		})
	)
		return false;
	const cursor = page.cursor;
	if (cursor === null || !/^[0-9]{13}$/.test(cursor)) return false;
	const cursorMs = Number(cursor);
	const oldest = Math.min(...listed.map((item) => item.createTime));
	return (
		cursorMs <= oldest * 1000 + 999 && before(new Date(cursorMs).toISOString())
	);
}

export async function collectTikTok(
	ctx: TikTokCollectContext,
	options: TikTokCollectOptions = {},
): Promise<void> {
	const requested = STREAMS.filter((stream) => ctx.requested.has(stream));
	if (requested.length === 0) return;
	const delay = options.delay ?? realDelay;
	const maxPages = options.maxPages ?? MAX_PAGES_PER_LIST;
	const notes = newTextNotes();
	const finished = new Set<Stream>();

	const fail = async (stream: Stream, error: TikTokStop): Promise<void> => {
		finished.add(stream);
		const retryable = RETRYABLE_STOPS.has(error.stop);
		const recoveryHint = { ...STOP_HINTS[error.stop], retryable };
		if (ctx.reportStreamFailure) {
			await ctx.reportStreamFailure(stream, error.message, {
				retryable,
				recoveryHint,
			});
		} else {
			await ctx.emit({
				type: "SKIP_RESULT",
				stream,
				reason: "stream_collection_failed",
				message: error.message,
				recovery_hint: recoveryHint,
			});
		}
	};
	/** End the run: every requested stream not finished reports why. */
	const stopRun = async (error: TikTokStop): Promise<void> => {
		connectorDiagnostic("tiktok", "run_stopped", { stop: error.stop });
		for (const stream of requested) {
			if (!finished.has(stream)) await fail(stream, error);
		}
	};

	if (!(await prepareReader(ctx.page, delay))) {
		// Nothing could be signed, so nothing is sent: one clear stop instead
		// of every stream failing on its first request.
		connectorDiagnostic("tiktok", "client_params_not_seen", {});
		await stopRun(new TikTokStop("interrupted", CLIENT_NOT_SEEN));
		return;
	}
	const api = createApi(ctx.page, options);

	const accountJson = await api
		.get("/passport/account/info/v2/", {})
		.catch((error: unknown) => error);
	if (accountJson instanceof TikTokStop) {
		if (accountJson.stop === "auth") throw accountJson;
		await stopRun(accountJson);
		return;
	}
	if (accountJson instanceof Error) throw accountJson;
	const account = parseAccount(accountJson);
	if (!account) {
		throw new Error(
			"tiktok_auth_failed: TikTok's account endpoint returned no signed-in account",
		);
	}
	const secUid = account.secUid;
	/** Base query of the owner's own item lists. */
	const ownList: Params = { secUid, coverFormat: "2" };

	/**
	 * The ids the run asked for in `stream` (its resources), tracked as the
	 * list is read: `done` once every one was read, so the walk can end there.
	 * Null when the run asked for the whole stream. Record ids are TikTok's
	 * own video or account ids, so a list entry and a resource compare as is.
	 */
	const resourceTracker = (
		stream: Stream,
	): { done: () => boolean; see: (id: string) => void } | null => {
		const resources = ctx.requested.get(stream)?.resources;
		if (!Array.isArray(resources) || resources.length === 0) return null;
		const wanted = new Set(resources.map(String));
		const found = new Set<string>();
		return {
			done: () => found.size === wanted.size,
			see: (id) => {
				if (wanted.has(id)) found.add(id);
			},
		};
	};

	/** The run's `since` for `stream`, when it is a valid RFC 3339 instant. */
	const pushableSince = (stream: Stream): string | null => {
		const since = ctx.requested.get(stream)?.time_range?.since;
		return typeof since === "string" && parseIsoInstant(since) !== null
			? since
			: null;
	};

	/** Records withheld per stream because a present text was not safe text. */
	const unsafe = new Map<Stream, number>();
	/**
	 * Build a record and emit it, unless one of its present text values was
	 * not safe text: that record is withheld and counted, and the stream then
	 * fails before its STATE (assertSafe). Null stays for absent values only.
	 */
	const emitBuilt = async (
		stream: Stream,
		build: () => RecordData,
	): Promise<void> => {
		const before = notes.replaced;
		const record = build();
		if (notes.replaced > before) {
			unsafe.set(stream, (unsafe.get(stream) ?? 0) + 1);
			return;
		}
		await ctx.emitRecord(stream, record);
	};
	const assertSafe = (stream: Stream): void => {
		const count = unsafe.get(stream) ?? 0;
		if (count > 0) {
			connectorDiagnostic("tiktok", "unsafe_text", { stream, count });
			throw new TikTokStop(
				"unreadable",
				`${count} ${stream} ${count === 1 ? "entry carries" : "entries carry"} text that is not safe text and ${count === 1 ? "was" : "were"} not saved`,
			);
		}
	};

	let ownFirstItem: Item | null = null;
	let ownFirstItemRead = false;

	/**
	 * Whether an own video carries what the profile needs: the owner as its
	 * author and the author's follower, following, like and video counts.
	 */
	const isOwnerItem = (item: Item): boolean => {
		if (item.author?.id !== account.id) return false;
		const v1 = item.authorStats;
		const v2 = item.authorStatsV2;
		const has = (
			key: "followerCount" | "followingCount" | "heartCount" | "videoCount",
		): boolean => v2?.[key] !== undefined || v1?.[key] !== undefined;
		return (
			has("followerCount") &&
			has("followingCount") &&
			has("heartCount") &&
			has("videoCount")
		);
	};

	/**
	 * Walk the owner's own videos (following TikTok's cursor) to the first one
	 * that carries the owner's counts. Null only when TikTok's own list proves
	 * there are no videos at all (hasMore:false, nothing listed, no positive
	 * total), which the manifest documents as null counts. Everything else
	 * that ends without a usable video fails the profile: an unreadable entry,
	 * listed videos none of which carry the counts, a positive total with
	 * nothing listed, a page that adds nothing, a repeated cursor, the cap.
	 */
	const findOwnItem = async (): Promise<Item | null> => {
		const seenCursors = new Set<string>();
		let cursor = "0";
		let listed = 0;
		for (let pages = 0; pages < maxPages; pages += 1) {
			seenCursors.add(cursor);
			const page = parseItemPage(
				await api.get("/api/post/item_list/", {
					secUid,
					count: ITEM_PAGE_SIZE,
					cursor,
					coverFormat: "2",
				}),
			);
			if (!page) {
				throw new TikTokStop(
					"unreadable",
					"/api/post/item_list/ answered a page this connector does not recognise",
				);
			}
			const usable = page.items.find(isOwnerItem);
			if (usable) return usable;
			if (page.unreadable > 0) {
				throw new TikTokStop(
					"unreadable",
					`${page.unreadable} own videos did not match the recorded shape, so the profile counts could not be read`,
				);
			}
			listed += page.items.length;
			if (!page.hasMore) {
				if (listed > 0) {
					throw new TikTokStop(
						"incomplete",
						`none of the owner's ${listed} listed videos carried the profile counts`,
					);
				}
				if (page.total !== null && page.total > 0) {
					throw new TikTokStop(
						"incomplete",
						`TikTok counted ${page.total} videos but listed none, so the profile counts could not be read`,
					);
				}
				return null;
			}
			const next = page.cursor;
			if (
				page.items.length === 0 ||
				next === null ||
				next === "" ||
				seenCursors.has(next)
			) {
				throw new TikTokStop(
					"incomplete",
					"/api/post/item_list/ said it had more but gave no new video or cursor",
				);
			}
			cursor = next;
		}
		throw new TikTokStop(
			"incomplete",
			`/api/post/item_list/ still had more after ${maxPages} pages and no video carried the profile counts`,
		);
	};

	/**
	 * Whether the page holds the `sourceType` the web app sends on
	 * /api/collection/item_list/ (copied from the app's own request; never
	 * guessed). It never navigates.
	 */
	const collectionSourceReady = async (): Promise<boolean> => {
		const status = await watch(ctx.page);
		return (
			status?.client === true &&
			status.copied?.["/api/collection/item_list/"] === true
		);
	};

	/**
	 * Make sure the page holds that `sourceType` before any collection is
	 * read. The value belongs to the page, not to one collection, so when this
	 * page has no such request the connector opens, once, the page of the first
	 * collection whose owner name is known (a target first, else any listed
	 * collection in `inventory`; the app makes the request itself there) and
	 * waits for it. A collection without an owner name is read with the value
	 * another collection's page gave. Returns false when the app still did not
	 * send one.
	 */
	let collectionPageOpened = false;
	const ensureCollectionSource = async (
		targets: readonly Collection[],
		inventory: readonly Collection[] = targets,
	): Promise<boolean> => {
		if (await collectionSourceReady()) return true;
		const opener =
			targets.find((collection) => collection.userName) ??
			inventory.find((collection) => collection.userName);
		if (collectionPageOpened || !opener?.userName) return false;
		collectionPageOpened = true;
		const slug = `${encodeURIComponent(opener.name)}-${opener.collectionId}`;
		await ctx.page.goto(
			`${TIKTOK_ORIGIN}/@${encodeURIComponent(opener.userName)}/collection/${slug}`,
			{ waitUntil: "domcontentloaded" },
		);
		for (let waited = 0; waited < CLIENT_WAIT_MS; waited += POLL_INTERVAL_MS) {
			await delay(POLL_INTERVAL_MS);
			if (await collectionSourceReady()) return true;
		}
		return false;
	};

	/**
	 * Item-level outcomes of one collection's item list: they end that
	 * collection, not the run. It is owed (a DETAIL_GAP) and a later run tries it
	 * again, so that the others keep their places. An answer that would come back
	 * the same costs one request a run. When no collection could be read, TikTok
	 * changed something, and the stream fails.
	 */
	const ITEM_STOPS: ReadonlySet<StopClass> = new Set([
		"unreadable",
		"status_error",
		"server_error",
		"incomplete",
	]);

	/** How many full reads a multi-page list gets to come out the same twice. */
	const MAX_STABLE_READS = 3;
	const sameIds = (a: readonly string[], b: readonly string[]): boolean => {
		if (a.length !== b.length) return false;
		const left = [...a].sort();
		const right = [...b].sort();
		return left.every((id, index) => id === right[index]);
	};

	/**
	 * Read one collection's videos to hasMore:false without emitting them. TikTok
	 * pages these lists by offset, so a list that changes while it is read can
	 * repeat one video and skip another: a list that took more than one page is
	 * read again until two consecutive reads hold the same ids, or fails after
	 * MAX_STABLE_READS. A single page is one consistent answer, unless TikTok
	 * counts more videos than it listed: then it too must read the same twice.
	 */
	interface CollectionRead {
		confirmed: boolean;
		entries: number;
		items: Item[];
		total: number | null;
		position?: CollectionPosition;
		partial?: boolean;
		reused?: boolean;
		/** Entries of this pass, over all its syncs, that could not be read. */
		unread: number;
	}
	const collectionPosition = (
		collection: Collection,
		cursor: string,
		headIds: string[],
		boundaryIds: string[],
		ids: string[],
		previousIds: string[] | null,
		attempt: number,
		total: number | null,
		unread: number,
		complete = false,
	): CollectionPosition => ({
		v: 1, account: account.id, list: COLLECTION_ITEMS, collection: collection.collectionId,
		cursor, headIds, boundaryIds, ids, previousIds, attempt, total, complete,
		...(unread > 0 ? { unread } : {}),
	});
	/** Null when one of its texts is not safe text, or its shape is refused. */
	const collectionRecord = (collection: Collection, item: Item): RecordData | null => {
		const before = notes.replaced;
		const record = buildCollectionItemRecord(collection.collectionId, item, notes);
		const isSafe = notes.replaced === before;
		return isSafe && validateRecord(COLLECTION_ITEMS, record).ok ? record : null;
	};
	const unstorable = (collection: Collection, items: readonly Item[]): number =>
		items.filter((item) => collectionRecord(collection, item) === null).length;
	const readCollectionItems = async (
		collection: Collection,
		resumable = false,
	): Promise<CollectionRead> => {
		let total = collectionItemCount(collection);
		let previous: string[] | null = null;
		for (let attempt = 0; attempt < MAX_STABLE_READS; attempt += 1) {
			const items: Item[] = [];
			let walk: WalkResult;
			try {
				walk = await walkItemList(
					api, "/api/collection/item_list/", { collectionId: collection.collectionId },
					maxPages, async (item) => { items.push(item); }, undefined,
					resumable ? {} : undefined,
				);
			} catch (error) {
				if (!(error instanceof ListDeferred)) throw error;
				if (error.pages === 0) throw new TikTokStop("request_limit", "No collection page could be read in this run");
				const unread = error.unreadable + unstorable(collection, items);
				if (error.total !== null) total = Math.max(total ?? 0, error.total);
				return {
					confirmed: false, entries: error.read, items, total: null, partial: true, unread,
					position: collectionPosition(collection, error.nextCursor, error.headIds, error.boundaryIds,
						items.map((item) => item.id), previous, attempt + 1, total, unread),
				};
			}
			// Totals are reconciled after safe records are emitted, before hydration.
			const unread = walk.unreadable + unstorable(collection, items);
			if (walk.total !== null) total = Math.max(total ?? 0, walk.total);
			const ids = items.map((item) => item.id);
			const short = total !== null && items.length + unread < total;
			const entries = walk.entries;
			if (walk.pages <= 1 && !short)
				return { confirmed: false, entries, items, total, unread, position: collectionPosition(collection, "0",
					walk.headIds ?? [], walk.boundaryIds ?? [], ids, null, attempt + 1, total, unread, true) };
			if (previous !== null && sameIds(previous, ids))
				return { confirmed: true, entries, items, total, unread, position: collectionPosition(collection, "0",
					walk.headIds ?? [], walk.boundaryIds ?? [], ids, previous, attempt + 1, total, unread, true) };
			previous = ids;
		}
		throw new TikTokStop(
			"incomplete",
			`the videos of collection ${collection.collectionId} changed on every read, so the list could not be read consistently`,
		);
	};
	// A saved offset alone cannot prove a mutable list is whole. Finish a
	// second pass with the same ids before closing a long collection.
	const resumeCollectionItems = async (
		collection: Collection,
		prior: CollectionPosition,
	): Promise<CollectionRead> => {
		const items: Item[] = [];
		const head = await walkItemList(api, "/api/collection/item_list/", { collectionId: collection.collectionId },
			1, async (item) => { items.push(item); }, () => true);
		const headIds = items.map((item) => item.id);
		const reported = collectionItemCount(collection);
		const total = head.total === null ? reported : Math.max(reported ?? 0, head.total);
		const sameHead = prior.headIds.length === headIds.length && prior.headIds.every((id, index) => id === headIds[index]);
		const sameTotal = total === prior.total;
		if (prior.complete && head.stopped && sameHead && sameTotal && !pendingGaps.has(collection.collectionId)) {
			return { confirmed: false, entries: head.entries, items, total: null, unread: prior.unread ?? 0, position: prior, reused: true };
		}
		const carry = head.stopped && !prior.complete && prior.cursor !== "0" && sameHead && sameTotal;
		const nextPass = !prior.complete && prior.cursor === "0" && sameHead && sameTotal;
		const ids = new Set(carry ? prior.ids : headIds);
		const previousIds = carry || nextPass ? prior.previousIds : null;
		const attempt = carry || nextPass ? prior.attempt : 1;
		let cursor = carry ? prior.cursor : head.nextCursor;
		let boundaryIds = carry ? prior.boundaryIds : (head.boundaryIds ?? []);
		let count = total;
		let ended = !head.stopped;
		// A pass that goes on read this first page before, and counted it then.
		let unread = carry ? (prior.unread ?? 0) : head.unreadable + unstorable(collection, items);
		const headItems = items.length;
		const remaining = maxPages - 1;
		if (!ended && (!cursor || cursor === "0"))
			throw new TikTokStop("incomplete", "The collection did not give the next page");
		if (!ended && remaining > 0 && api.remaining() > 0) {
			try {
				const deep = await walkItemList(api, "/api/collection/item_list/", { collectionId: collection.collectionId },
					remaining, async (item) => { items.push(item); }, undefined, { startCursor: cursor!, seenIds: ids });
				unread += deep.unreadable;
				if (deep.total !== null) count = Math.max(count ?? 0, deep.total);
				boundaryIds = deep.boundaryIds ?? boundaryIds;
				ended = !deep.stopped;
			} catch (error) {
				if (!(error instanceof ListDeferred)) throw error;
				unread += error.unreadable;
				if (error.total !== null) count = Math.max(count ?? 0, error.total);
				cursor = error.nextCursor;
				if (error.boundaryIds.length > 0) boundaryIds = error.boundaryIds;
			}
		}
		unread += unstorable(collection, items.slice(headItems));
		if (!ended) {
			return { confirmed: false, entries: items.length, items, total: null, partial: true, unread,
				position: collectionPosition(collection, cursor!, headIds, boundaryIds, [...ids], previousIds, attempt, count, unread) };
		}
		// A split read cannot justify accepting a source count above the ids
		// it returned. Only the existing whole-list check can do that.
		if (count !== null && ids.size + unread < count)
			throw new TikTokStop("incomplete", "The collection counted more videos than the saved pages accounted for");
		if ((!head.stopped && !carry) || (previousIds !== null && sameIds(previousIds, [...ids]))) {
			return { confirmed: false, entries: items.length, items, total: null, unread,
				position: collectionPosition(collection, "0", headIds, boundaryIds, [...ids], previousIds, attempt, count, unread, true) };
		}
		if (attempt >= MAX_STABLE_READS)
			throw new TikTokStop("incomplete", "The collection changed on every complete read");
		// The next pass counts anew what cannot be read.
		return { confirmed: false, entries: items.length, items, total: null, partial: true, unread,
			position: collectionPosition(collection, "0", headIds, boundaryIds, [], [...ids], attempt + 1, count, 0) };
	};
	const unscopedCollections =
		!resourceTracker(FAVORITE_COLLECTIONS) && !resourceTracker(COLLECTION_ITEMS) &&
		!ctx.requested.get(FAVORITE_COLLECTIONS)?.time_range &&
		!ctx.requested.get(COLLECTION_ITEMS)?.time_range;
	const canResumeCollections = unscopedCollections && ctx.recoveryOnly !== true;
	const savedCollections = (ctx.state?.[COLLECTION_ITEMS] as
		{ resume?: { collections?: unknown; refresh?: unknown } } | undefined)?.resume;
	const refreshesCollections = ctx.collectionMode === "full_refresh";
	/** A full refresh begins again, and goes on with a read that a refresh began. */
	const usesSavedCollections = canResumeCollections &&
		(!refreshesCollections || savedCollections?.refresh === true);
	const priorCollection = (id: string): CollectionPosition | null =>
		usesSavedCollections ? parseCollectionPosition(ctx.state, account.id, id) : null;

	/**
	 * Read one collection's videos, then emit them. A video that cannot be read
	 * or stored is counted in `unread`; the others are saved all the same.
	 */
	const hydrateCollection = async (collection: Collection): Promise<{
		count: number;
		position?: CollectionPosition | undefined;
		partial?: boolean | undefined;
		reused?: boolean | undefined;
		unread: number;
	}> => {
		const prior = priorCollection(collection.collectionId);
		const { confirmed, entries, items, total, position, partial, reused, unread } = prior
			? await resumeCollectionItems(collection, prior)
			: await readCollectionItems(collection, canResumeCollections);
		const records = items.flatMap<RecordData>((item) => collectionRecord(collection, item) ?? []);
		if (canResumeCollections && ctx.isRecordSelected &&
			records.some((record) => !ctx.isRecordSelected!(COLLECTION_ITEMS, record))) {
			throw new TikTokStop("unreadable",
				"Some collection videos were not selected, so its saved position did not move");
		}
		for (const record of records)
			await ctx.emitRecord(COLLECTION_ITEMS, record);
		// A count above the videos read is accepted only for a confirmed walk
		// (see settleCount); anything else keeps the durable gap.
		settleCount(COLLECTION_ITEMS, {
			confirmed,
			entries: entries + unread,
			read: items.length + unread,
			total,
		});
		return { count: records.length, position, partial, reused, unread };
	};

	interface CollectionsOutcome {
		childFailure: TikTokStop | null;
		parentFailure: TikTokStop | null;
	}

	/** Pending collection_items gaps from earlier runs, by collection id. */
	type PendingGap = NonNullable<TikTokCollectContext["detailGaps"]>[number];
	const pendingGaps = new Map<string, PendingGap[]>();
	/** Every collection_items gap id seen this run, from START or a page. */
	const seenGapIds = new Set<string>();
	/**
	 * Take the gaps of one page (START's, or one the runtime pages in). Every
	 * gap id on the page counts as seen, whether or not it names a collection
	 * this connector can read, so a page of gaps that do not close still
	 * leads to the next page. Returns how many gap ids were new (paging ends
	 * at a page with none) and the collection ids the new valid gaps name.
	 */
	const addPendingGaps = (
		entries: TikTokCollectContext["detailGaps"],
	): { fresh: string[]; unseen: number } => {
		const fresh: string[] = [];
		let unseen = 0;
		for (const gap of entries ?? []) {
			if (seenGapIds.has(gap.gap_id)) continue;
			seenGapIds.add(gap.gap_id);
			unseen += 1;
			const id = gap.detail_locator?.collection_id ?? gap.record_key;
			if (gap.stream !== COLLECTION_ITEMS) continue;
			if (typeof id !== "string" || !/^[0-9]{1,30}$/.test(id)) continue;
			pendingGaps.set(id, [...(pendingGaps.get(id) ?? []), gap]);
			if (!fresh.includes(id)) fresh.push(id);
		}
		return { fresh, unseen };
	};
	addPendingGaps(ctx.detailGaps);
	/** The next page of pending gaps; empty on a host that pages none. */
	const nextGapPage = async (): Promise<{ fresh: string[]; unseen: number }> =>
		ctx.requestDetailGapPage
			? addPendingGaps(
					await ctx.requestDetailGapPage({ streams: [COLLECTION_ITEMS] }),
				)
			: { fresh: [], unseen: 0 };

	/** Acknowledge every pending gap of one collection that is now settled. */
	const recoverGaps = async (collectionId: string): Promise<void> => {
		for (const gap of pendingGaps.get(collectionId) ?? []) {
			await ctx.emit({
				type: "DETAIL_GAP_RECOVERED",
				stream: COLLECTION_ITEMS,
				gap_id: gap.gap_id,
				record_key: collectionId,
				reference_only: true,
				...(gap.lease_id ? { lease_id: gap.lease_id } : {}),
			});
		}
		pendingGaps.delete(collectionId);
	};

	/**
	 * Collections whose videos the run asked for: all of them, unless a
	 * stream names resources. collection_items record ids are
	 * `<collection id>:<video id>`, so only the collections they name are read
	 * from TikTok. favorite_collections resources name the parents the run
	 * keeps; a collection whose parent record is not kept gets no videos read
	 * (a child is never emitted without its parent).
	 */
	const childTargets = (list: readonly Collection[]): Collection[] => {
		const named = (
			stream: Stream,
			idOf: (resource: string) => string | null,
		) => {
			const resources = ctx.requested.get(stream)?.resources;
			if (!Array.isArray(resources) || resources.length === 0) return null;
			const ids = new Set<string>();
			for (const resource of resources) {
				const id = idOf(String(resource));
				if (id !== null) ids.add(id);
			}
			return ids;
		};
		const children = named(
			COLLECTION_ITEMS,
			(resource) => /^([0-9]{1,30}):[0-9]{1,30}$/.exec(resource)?.[1] ?? null,
		);
		const parents = named(FAVORITE_COLLECTIONS, (resource) => resource);
		return list.filter(
			(collection) =>
				(children === null || children.has(collection.collectionId)) &&
				(parents === null || parents.has(collection.collectionId)),
		);
	};

	/**
	 * Hydrate each collection in `targets` (their parent records are already
	 * emitted), give every one exactly one outcome (hydrated, which also
	 * acknowledges its pending gaps; a fresh DETAIL_GAP when TikTok did not
	 * show the end of its list, a video of it could not be read or it was
	 * refused; or `paused`, when a later run goes on with it), acknowledge gaps of collections
	 * no longer in the complete list `listed` (null when TikTok counted more
	 * collections than it listed or one could not be read: an absent one may be
	 * among those, so its gap stays pending and its place is kept), page in the pending gaps START did not carry and settle
	 * them the same way (in a recovery run, `extraTarget` names the collections
	 * those pages ask for), then one DETAIL_COVERAGE and the child STATE. The
	 * stream fails only when no collection could be read. A run-level stop
	 * propagates and leaves no coverage and no checkpoint, but for the request
	 * limit: it pauses the collections that are left.
	 */
	const hydrateAll = async (
		targets: Collection[],
		inventory: readonly Collection[],
		listed: ReadonlySet<string> | null,
		extraTarget?: (
			collectionId: string,
		) => Promise<Collection | TikTokStop | null>,
	): Promise<TikTokStop | null> => {
		const requiredKeys: string[] = [];
		const hydratedKeys: string[] = [];
		const failures: [Collection, TikTokStop][] = [];
		const gaps: [Collection, TikTokStop][] = [];
		let items = 0;
		const positions: Record<string, CollectionPosition> = {};
		/** Unfinished collections: a later sync goes on with them. */
		const paused: string[] = [];
		const reused = new Set<string>();
		/** Unfinished ones with a video that could not be read. */
		let damaged = 0;
		let budgetSpent = false;
		if (
			targets.length > 0 &&
			!(await ensureCollectionSource(targets, inventory))
		) {
			// No child record was emitted yet: the stream fails visibly and
			// writes no coverage; nothing is guessed.
			return new TikTokStop(
				"missing_param",
				"the TikTok web app did not send the sourceType it uses for a collection's videos, so collection contents were not read",
			);
		}
		const pause = (id: string, position: CollectionPosition | null | undefined): void => {
			requiredKeys.splice(requiredKeys.indexOf(id), 1);
			paused.push(id);
			if (position) positions[id] = position;
		};
		const hydrateOne = async (collection: Collection): Promise<void> => {
			const id = collection.collectionId;
			requiredKeys.push(id);
			if (budgetSpent) {
				pause(id, priorCollection(id));
				return;
			}
			if (!(await ensureCollectionSource([collection], inventory))) {
				// The page does not hold the app's value for this collection
				// (TikTok replaced the page after it was seen, and the one
				// collection-page open is spent): only this collection is
				// retried later.
				gaps.push([
					collection,
					new TikTokStop(
						"missing_param",
						"the page no longer held the sourceType the web app sends for a collection's videos",
					),
				]);
				const prior = priorCollection(id);
				if (prior) positions[id] = prior;
				return;
			}
			try {
				const hydrated = await hydrateCollection(collection);
				items += hydrated.count;
				if (hydrated.position) positions[id] = hydrated.position;
				if (hydrated.partial) {
					// A planned slice is not a hydrated parent or a repair gap.
					pause(id, hydrated.position);
					if (hydrated.unread > 0) damaged += 1;
					return;
				}
				if (hydrated.unread > 0) {
					// The rest of it is saved, and the other collections go on.
					gaps.push([collection, new TikTokStop("unreadable",
						`${hydrated.unread} ${hydrated.unread === 1 ? "video" : "videos"} of collection ${id} could not be read`)]);
					return;
				}
				hydratedKeys.push(id);
				if (hydrated.reused) reused.add(id);
				else await recoverGaps(id);
			} catch (error) {
				if (error instanceof TikTokStop && error.stop === "request_limit" && canResumeCollections) {
					// What was read before this one is not read again.
					budgetSpent = true;
					pause(id, priorCollection(id));
					return;
				}
				if (!(error instanceof TikTokStop) || !ITEM_STOPS.has(error.stop)) {
					throw error;
				}
				// An outage says nothing about the place. After any other of these
				// stops the place is of no more use: this collection begins again.
				const prior = error.stop === "server_error" ? priorCollection(id) : null;
				if (prior) positions[id] = prior;
				if (error.stop === "incomplete") gaps.push([collection, error]);
				else failures.push([collection, error]);
			}
		};
		for (const collection of targets) await hydrateOne(collection);
		/** Settle the pending gaps of one collection, as far as this run can. */
		const settle = async (id: string): Promise<void> => {
			if (hydratedKeys.includes(id)) {
				if (reused.has(id)) {
					// A prior complete read cannot close a gap reported later.
					hydratedKeys.splice(hydratedKeys.indexOf(id), 1);
					delete positions[id];
					const collection = inventory.find((entry) => entry.collectionId === id);
					if (collection) gaps.push([collection, new TikTokStop("incomplete", "The collection needs a fresh complete read")]);
					return;
				}
				await recoverGaps(id);
				return;
			}
			// A gapped collection the complete list no longer holds was
			// deleted: there is nothing left to read for it.
			if (listed && !listed.has(id)) {
				await recoverGaps(id);
				return;
			}
			if (requiredKeys.includes(id) || paused.includes(id) || !extraTarget) return;
			const collection = await extraTarget(id);
			if (collection instanceof TikTokStop) {
				requiredKeys.push(id);
				failures.push([{ collectionId: id, name: "" }, collection]);
			} else if (collection) await hydrateOne(collection);
		};
		for (const id of [...pendingGaps.keys()]) await settle(id);
		// START carries a bounded page of gaps; the rest come one page at a
		// time, each settled before the next is asked for.
		for (let page = await nextGapPage(); page.unseen > 0; ) {
			for (const id of page.fresh) await settle(id);
			page = await nextGapPage();
		}
		// One refused collection beside others that were read is owed like any
		// other gap. When none could be read, the stream itself failed.
		const [first] = failures;
		if (first && hydratedKeys.length === 0 && paused.length === 0 && gaps.length === 0) {
			// Required but neither hydrated nor gapped: the coverage leaves
			// them unaccounted, and the stream fails without its STATE.
			await emitDetailCoverage(ctx, {
				stream: COLLECTION_ITEMS,
				stateStream: FAVORITE_COLLECTIONS,
				requiredKeys,
				hydratedKeys,
				gapKeys: [],
			});
			return failures.length === 1
				? first[1]
				: new TikTokStop(
						first[1].stop,
						`${failures.length} collections could not be read; the first: ${first[1].message}`,
					);
		}
		gaps.push(...failures);
		// A short parent inventory cannot prove that an older unfinished
		// collection disappeared. Keep its place.
		let unlisted = false;
		if (usesSavedCollections && listed === null) {
			const old = savedCollections?.collections;
			const present = new Set(inventory.map((collection) => collection.collectionId));
			for (const id of Object.keys(typeof old === "object" && old !== null ? old : {})) {
				const position = present.has(id) ? null : priorCollection(id);
				if (!position || position.complete) continue;
				positions[id] = position;
				unlisted = true;
			}
		}
		const goesOn = paused.length > 0 || unlisted;
		// The phone drops a new place beside a gap or a key that was not read.
		// Where one must be saved, the notice says what is missing instead. The
		// sync that ends a long read must save one too: with the old place each
		// later sync would read only the last part again.
		const byNotice = ctx.collectionMode === undefined && gaps.length > 0 &&
			(goesOn || savedCollections !== undefined);
		const gapKeys = gaps.map(([collection]) => collection.collectionId);
		if (!byNotice)
			for (const [collection, error] of gaps)
				await emitDetailGap(ctx, {
					stream: COLLECTION_ITEMS,
					parentStream: FAVORITE_COLLECTIONS,
					recordKey: collection.collectionId,
					reason: "temporary_unavailable",
					locator: {
						kind: "tiktok.collection",
						collection_id: collection.collectionId,
						name: collection.name,
						user_name: collection.userName ?? null,
					},
					error: { class: STOP_CODES[error.stop], message: error.message },
				});
		const keys = byNotice
			? { requiredKeys: requiredKeys.filter((id) => !gapKeys.includes(id)), hydratedKeys, gapKeys: [] }
			: { requiredKeys, hydratedKeys, gapKeys };
		const considered = keys.requiredKeys.length + paused.length;
		await emitDetailCoverage(ctx, {
			stream: COLLECTION_ITEMS,
			stateStream: FAVORITE_COLLECTIONS,
			...keys,
			...(goesOn ? { considered, covered: considered } : {}),
		});
		// Chosen collections or videos do not replace the place of the list. Nor
		// may they replace the other stored videos on a full refresh.
		if (!unscopedCollections) {
			if (ctx.collectionMode === "full_refresh") {
				await ctx.emit({ type: "SKIP_RESULT", stream: COLLECTION_ITEMS, reason: "tiktok_list_deferred",
					message: "Only the chosen TikTok collection videos were read, so the videos saved before are kept.",
					recovery_hint: TIKTOK_LIST_DEFERRED.recovery_hint });
			}
			return null;
		}
		const before = ctx.state[COLLECTION_ITEMS];
		const cursor = {
			collections: hydratedKeys.length,
			items,
			...(goesOn ? { resume: {
				collections: positions,
				...(refreshesCollections || savedCollections?.refresh === true ? { refresh: true } : {}),
			} } : {}),
		};
		await ctx.emit({
			type: "STATE",
			stream: COLLECTION_ITEMS,
			// A run that only settles gaps did not walk the list.
			cursor: ctx.recoveryOnly === true && before ? before : cursor,
		});
		if (goesOn || byNotice) {
			const incomplete = gaps.length + damaged;
			const message = [
				...(goesOn ? [TIKTOK_LIST_DEFERRED.message] : []),
				...(incomplete > 0 ? [incomplete === 1
					? "1 TikTok collection could not be read in full. A later sync tries it again."
					: `${incomplete} TikTok collections could not be read in full. A later sync tries them again.`] : []),
			].join(" ");
			const moved = paused.length > 0 && placeMoved(
				usesSavedCollections ? savedCollections : undefined, cursor.resume);
			await ctx.emit(moved ? moreToCome({
				stream: COLLECTION_ITEMS, reason: "tiktok_list_deferred",
				message, boundary: COLLECTION_ITEMS,
				positionSaved: true, read: considered,
			}) : { type: "SKIP_RESULT", stream: COLLECTION_ITEMS, reason: "tiktok_list_deferred",
				message, recovery_hint: TIKTOK_LIST_DEFERRED.recovery_hint });
		} else if (ctx.collectionMode === "full_refresh" && savedCollections === undefined &&
			(gaps.length > 0 || listed === null)) {
			// The desktop app does not read a gap: it replaces the stored videos of
			// a stream that has no notice. With no saved place, the notice holds
			// none back.
			await ctx.emit({ type: "SKIP_RESULT", stream: COLLECTION_ITEMS, reason: "tiktok_list_deferred",
				message: "Some TikTok collections could not be read in full, so the videos saved before are kept. A later sync tries again.",
				recovery_hint: TIKTOK_LIST_DEFERRED.recovery_hint });
		}
		return null;
	};

	interface CollectionList {
		confirmed: boolean;
		entries: number;
		list: Collection[];
		total: number | null;
		/** Listed collections whose entry could not be read. */
		unreadable: number;
	}
	/** One read of the Favorites collections list to hasMore:false. */
	const listCollectionsOnce = async (): Promise<
		Omit<CollectionList, "confirmed"> & { pages: number }
	> => {
		const seenCursors = new Set<string>();
		const byId = new Map<string, Collection>();
		let unreadable = 0;
		let entries = 0;
		let total: number | null = null;
		let cursor = "0";
		for (let pages = 0; ; pages += 1) {
			if (pages >= maxPages) {
				throw new TikTokStop(
					"incomplete",
					`/api/user/collection_list/ still had more after ${maxPages} pages`,
				);
			}
			seenCursors.add(cursor);
			const page = parseCollectionPage(
				await api.get("/api/user/collection_list/", {
					secUid,
					count: ITEM_PAGE_SIZE,
					cursor,
					// The app's own call carries appId (1988, TikTok web's app
					// id) and publicOnly; false asks for private collections too.
					appId: "1988",
					publicOnly: "false",
				}),
			);
			if (!page) {
				throw new TikTokStop(
					"unreadable",
					"/api/user/collection_list/ answered a page this connector does not recognise",
				);
			}
			unreadable += page.unreadable;
			// The documented pre-collection response has no list and total:1.
			// It is not an inventory count, unless pending gaps contradict that
			// never-created state. Never discard a count observed on an earlier page.
			const preCollectionEmpty =
				!page.listed &&
				page.total === 1 &&
				byId.size === 0 &&
				pages === 0 &&
				pendingGaps.size === 0;
			if (!preCollectionEmpty && page.total !== null)
				total = Math.max(total ?? 0, page.total);
			let added = page.unreadable;
			entries += page.collections.length;
			for (const collection of page.collections) {
				if (byId.has(collection.collectionId)) continue;
				byId.set(collection.collectionId, collection);
				added += 1;
			}
			const noNewPage = new TikTokStop(
				"incomplete",
				"/api/user/collection_list/ said it had more but gave no new page",
			);
			if (!page.hasMore) {
				if (pages > 0 && added === 0 && total === null) throw noNewPage;
				const list = [...byId.values()];
				return { entries, list, pages: pages + 1, total, unreadable };
			}
			const next = page.cursor;
			if (added === 0 || next === null || next === "" || seenCursors.has(next))
				throw noNewPage;
			cursor = next;
		}
	};

	/**
	 * The Favorites collections list, read until two consecutive reads of a
	 * multi-page list hold the same ids (offset paging can repeat one entry
	 * and skip another while the list changes), or failed after
	 * MAX_STABLE_READS. A single page is one consistent answer, unless TikTok
	 * counts more collections than it listed: then it too must read the same
	 * twice. The count is settled by the caller, after the records are saved.
	 */
	const listCollections = async (): Promise<CollectionList> => {
		let total: number | null = null;
		let previous: string[] | null = null;
		for (let attempt = 0; attempt < MAX_STABLE_READS; attempt += 1) {
			const { pages, ...read } = await listCollectionsOnce();
			if (read.total !== null) total = Math.max(total ?? 0, read.total);
			const ids = read.list.map((collection) => collection.collectionId);
			const short = total !== null && ids.length + read.unreadable < total;
			let confirmed: boolean | null = null;
			if (pages <= 1 && !short) confirmed = false;
			else if (previous !== null && sameIds(previous, ids)) confirmed = true;
			if (confirmed !== null) return { ...read, confirmed, total };
			previous = ids;
		}
		throw new TikTokStop(
			"incomplete",
			"the Favorites collections list changed on every read, so it could not be read consistently",
		);
	};

	/**
	 * The parent records that can be stored. A collection whose own entry
	 * cannot be read or stored gets no record and no videos; the others do.
	 * When there are only such ones, the list itself could not be read.
	 */
	const buildParents = (
		list: readonly Collection[],
		unreadable = 0,
	): { kept: Collection[]; missing: number; records: RecordData[] } | { failure: TikTokStop } => {
		const kept: Collection[] = [];
		const records: RecordData[] = [];
		for (const collection of list) {
			const before = notes.replaced;
			const record = buildCollectionRecord(collection, notes);
			if (notes.replaced > before) continue;
			kept.push(collection);
			records.push(record);
		}
		const missing = unreadable + list.length - kept.length;
		if (missing > 0 && kept.length === 0) {
			return {
				failure: new TikTokStop(
					"unreadable",
					`${missing} favorite collections could not be read, so no collection or its videos were saved`,
				),
			};
		}
		return { kept, missing, records };
	};

	/** The collections whose absence proves that they are gone, or null. */
	const provenList = (walk: CollectionList, missing: number, short: boolean) =>
		short || missing > 0
			? null
			: new Set(walk.list.map((collection) => collection.collectionId));

	/** collection_items is a detail of favorite_collections: both, or no child. */
	const parentRequired = new TikTokStop(
		"scope",
		"collection_items needs favorite_collections in the same run, so each collection is saved before its videos",
	);

	/**
	 * favorite_collections (parent) and collection_items (child) in one pass:
	 * the list, all parent records validated then emitted, then each
	 * collection's videos, coverage, then the checkpoints. Shared by both
	 * streams; runs once.
	 */
	const runCollections = async (): Promise<CollectionsOutcome> => {
		const parentRequested = ctx.requested.has(FAVORITE_COLLECTIONS);
		const childRequested = ctx.requested.has(COLLECTION_ITEMS);
		if (childRequested && !parentRequested) {
			return { parentFailure: null, childFailure: parentRequired };
		}
		let walk: Awaited<ReturnType<typeof listCollections>>;
		try {
			walk = await listCollections();
		} catch (error) {
			if (error instanceof TikTokStop && !RUN_STOPS.has(error.stop)) {
				return { parentFailure: error, childFailure: error };
			}
			throw error;
		}
		const parents = buildParents(walk.list, walk.unreadable);
		if ("failure" in parents) {
			return { parentFailure: parents.failure, childFailure: parents.failure };
		}
		for (const record of parents.records) {
			await ctx.emitRecord(FAVORITE_COLLECTIONS, record);
		}
		let short: boolean;
		try {
			short = settleCount(FAVORITE_COLLECTIONS, {
				...walk,
				entries: walk.entries + walk.unreadable,
				read: walk.list.length + walk.unreadable,
			});
		} catch (error) {
			if (!(error instanceof TikTokStop)) throw error;
			return { parentFailure: error, childFailure: error };
		}
		let childFailure: TikTokStop | null = null;
		if (childRequested) {
			try {
				childFailure = await hydrateAll(
					childTargets(parents.kept),
					parents.kept,
					provenList(walk, parents.missing, short),
				);
			} catch (error) {
				if (!(error instanceof TikTokStop) || error.stop !== "server_error") {
					throw error;
				}
				childFailure = error;
			}
		}
		const { kept, missing } = parents;
		await ctx.emit({
			type: "STATE",
			stream: FAVORITE_COLLECTIONS,
			cursor: { count: kept.length, ...(missing > 0 ? { missing } : {}) },
		});
		if (missing > 0) {
			// The next sync reads this list whole again, so it asks for them too.
			for (const message of notedMissing({
				ctx,
				stream: FAVORITE_COLLECTIONS,
				considered: kept.length + missing,
				covered: kept.length,
				message: missing === 1
					? "1 TikTok collection could not be read and was not copied. A later sync tries it again."
					: `${missing} TikTok collections could not be read and were not copied. A later sync tries them again.`,
				reason: "tiktok_list_deferred",
				notedInState: true,
			}))
				await ctx.emit(message);
		}
		return { parentFailure: null, childFailure };
	};
	let collectionsRun: Promise<CollectionsOutcome> | null = null;
	const collections = (): Promise<CollectionsOutcome> => {
		collectionsRun ??= runCollections();
		return collectionsRun;
	};

	/**
	 * Recovery-only: retry earlier collection gaps. The complete list is read
	 * so each recovered collection's parent record is emitted before its
	 * videos, and gaps of collections no longer listed are acknowledged. When
	 * START carries none, one page is asked of the runtime first.
	 */
	const recoverCollections = async (): Promise<void> => {
		for (
			let page = { fresh: [] as string[], unseen: 1 };
			pendingGaps.size === 0 && page.unseen > 0;
		)
			page = await nextGapPage();
		if (pendingGaps.size === 0) return;
		if (!ctx.requested.has(FAVORITE_COLLECTIONS)) {
			await fail(COLLECTION_ITEMS, parentRequired);
			return;
		}
		let walk: Awaited<ReturnType<typeof listCollections>>;
		try {
			walk = await listCollections();
		} catch (error) {
			if (error instanceof TikTokStop && !RUN_STOPS.has(error.stop)) {
				await fail(COLLECTION_ITEMS, error);
				return;
			}
			throw error;
		}
		const { list } = walk;
		// Parents that cannot be stored are reported by the next whole read.
		const targets = childTargets(list).filter((collection) =>
			pendingGaps.has(collection.collectionId),
		);
		const parents = buildParents(targets);
		if ("failure" in parents) {
			await fail(COLLECTION_ITEMS, parents.failure);
			return;
		}
		for (const record of parents.records) {
			await ctx.emitRecord(FAVORITE_COLLECTIONS, record);
		}
		let short: boolean;
		try {
			short = settleCount(FAVORITE_COLLECTIONS, {
				...walk,
				entries: walk.entries + walk.unreadable,
				read: walk.list.length + walk.unreadable,
			});
		} catch (error) {
			if (!(error instanceof TikTokStop)) throw error;
			await fail(COLLECTION_ITEMS, error);
			return;
		}
		const byId = new Map(
			list.map((collection) => [collection.collectionId, collection]),
		);
		/** A collection a later gap page names: its parent record, then it. */
		const extraTarget = async (
			id: string,
		): Promise<Collection | TikTokStop | null> => {
			const collection = byId.get(id);
			if (!collection || childTargets([collection]).length === 0) return null;
			const parent = buildParents([collection]);
			if ("failure" in parent) return parent.failure;
			for (const record of parent.records)
				await ctx.emitRecord(FAVORITE_COLLECTIONS, record);
			return collection;
		};
		const failure = await hydrateAll(
			parents.kept,
			list,
			provenList(walk, walk.unreadable, short),
			extraTarget,
		);
		if (failure) await fail(COLLECTION_ITEMS, failure);
	};

	const run: Record<Stream, () => Promise<void>> = {
		[VIDEOS]: async () => {
			const { listed, whole } = await collectList(
				VIDEOS,
				walkVideos(VIDEOS, "/api/post/item_list/"),
			);
			// A proved-empty list, or a usable own video, settles the profile
			// counts; anything else leaves it to findOwnItem.
			ownFirstItemRead = ownFirstItem !== null || (whole && listed === 0);
		},
		[PROFILE]: async () => {
			const settings = parseSettings(await api.get("/api/user/settings/", {}));
			if (!settings.ok) {
				throw new TikTokStop(
					"unreadable",
					"/api/user/settings/ answered without a settings object",
				);
			}
			if (!ownFirstItemRead) ownFirstItem = await findOwnItem();
			await emitBuilt(PROFILE, () =>
				buildProfileRecord(
					account,
					settings.privateAccount,
					ownFirstItem,
					notes,
				),
			);
			assertSafe(PROFILE);
			await ctx.emit({
				type: "STATE",
				stream: PROFILE,
				cursor: { id: account.id },
			});
		},
		[LIKES]: async () => {
			await collectList(LIKES, walkVideos(LIKES, "/api/favorite/item_list/"));
		},
		[FAVORITES]: async () => {
			await collectList(
				FAVORITES,
				walkVideos(FAVORITES, "/api/user/collect/item_list/"),
			);
		},
		[FAVORITE_COLLECTIONS]: async () => {
			const outcome = await collections();
			if (outcome.parentFailure) throw outcome.parentFailure;
		},
		[COLLECTION_ITEMS]: async () => {
			const outcome = await collections();
			if (outcome.childFailure) throw outcome.childFailure;
		},
		[FOLLOWING]: async () => {
			await collectList(FOLLOWING, walkAccounts(FOLLOWING_SCENE));
		},
		[FOLLOWERS]: async () => {
			await collectList(FOLLOWERS, walkAccounts(FOLLOWERS_SCENE));
		},
	};

	/** What one walk of a list hands on, and where it starts and ends. */
	interface WalkRequest {
		onEntry: (id: string, build: () => RecordData) => Promise<void>;
		onPage?: ((page: PageListed) => void) | undefined;
		pages: number;
		resume?: WalkResumeOptions | undefined;
		/** Every asked-for id was read, so the walk may end. */
		stop?: (() => boolean) | undefined;
	}
	type Walk = (request: WalkRequest) => Promise<WalkResult>;

	/** A list of videos: the owner's own, liked or saved. */
	const walkVideos =
		(stream: typeof VIDEOS | typeof LIKES | typeof FAVORITES, path: AllowedPath): Walk =>
		({ onEntry, onPage, pages, resume, stop }) => {
			const since = stream === VIDEOS ? pushableSince(VIDEOS) : null;
			/** Posting time of the last unpinned video handed on. */
			let previous: number | null = null;
			/** Whether every unpinned video so far came newest first. */
			let newestFirst = true;
			return walkItemList(
				api,
				path,
				ownList,
				pages,
				async (item) => {
					if (stream === VIDEOS) {
						if (ownFirstItem === null && isOwnerItem(item)) ownFirstItem = item;
						if (item.isPinnedItem !== true) {
							if (previous !== null && item.createTime > previous)
								newestFirst = false;
							previous = item.createTime;
						}
					}
					await onEntry(item.id, () =>
						stream === VIDEOS
							? buildVideoRecord(item, notes)
							: buildSavedVideoRecord(item, notes),
					);
				},
				(page) =>
					stop?.() === true ||
					(since !== null && newestFirst && pageBeforeSince(page, since)),
				resume && {
					...resume,
					// Pinned videos stay on top whatever their age: no sign of the end.
					anchorItem:
						stream === VIDEOS ? (item) => item.isPinnedItem !== true : undefined,
				},
				onPage,
			);
		};

	const walkAccounts =
		(scene: string): Walk =>
		async ({ onEntry, onPage, pages, resume, stop }) => {
			const walk = await walkUserList(
				api,
				secUid,
				scene,
				pages,
				(user) => onEntry(user.id, () => buildUserRecord(user, notes)),
				stop,
				resume,
				onPage,
			);
			return { ...walk, entries: walk.read };
		};

	/** The lists whose place is saved when one sync cannot read them whole. */
	const keepsPlace = (stream: Stream): stream is ListStream =>
		stream in LIST_NAMES && resourceTracker(stream) === null;

	/** Nothing of this list was read, so its place stays as it is. */
	const deferList = async (stream: Stream): Promise<void> => {
		await ctx.emit({
			type: "SKIP_RESULT",
			stream,
			reason: "tiktok_list_deferred",
			message: TIKTOK_LIST_DEFERRED.message,
			recovery_hint: TIKTOK_LIST_DEFERRED.recovery_hint,
		});
		finished.add(stream);
	};

	/**
	 * A saved place that TikTok refuses (its own status code, or a page this
	 * connector does not recognise) or that leads nowhere is of no more use:
	 * that list alone gets another place. Auth/challenge/rate/server stops say
	 * nothing about the place and keep their run/stream meaning.
	 */
	const isBadPlace = (error: unknown): boolean =>
		error instanceof DeadPlace ||
		(error instanceof TikTokStop &&
			(error.stop === "status_error" || error.stop === "unreadable"));

	/** One walk, with the ids it read. */
	type ReadSlice = { ids: string[]; walk: WalkResult };
	type ReadList = (
		resume?: WalkResumeOptions,
		pages?: number,
	) => Promise<ReadSlice>;

	/** How far this sync got in one list. */
	interface ListOutcome {
		/** Entries read by this sync. */
		count: number;
		end: "whole" | "limit" | "refused";
		/** This sync's read began at the top and depends on no earlier one. */
		fresh: boolean;
		/** The person's start date ended the read before the end of the list. */
		leftOut?: boolean;
		resume?: TikTokResumePosition;
	}

	const resumeAt = (
		stream: Stream,
		{ nextCursor, headIds, boundaryIds }: ListDeferred,
	): TikTokResumePosition => ({
		v: 1,
		account: account.id,
		list: stream,
		collection: null,
		cursor: nextCursor,
		headIds,
		boundaryIds,
	});

	/**
	 * A list read from its top to its end in one walk: check TikTok's count.
	 * TikTok counts more than it listed (a video its author removed stays in
	 * the count): a list of likes or saved videos is complete only when a walk
	 * without repeated rows reads the same ids twice in a row (settleCount). A
	 * re-read is sent only while the run's request budget covers it: otherwise
	 * only this stream ends incomplete, and no other stream loses its requests.
	 * An entry that could not be read is one that TikTok did list.
	 */
	const settleList = async (
		stream: Stream,
		first: ReadSlice,
		again: ReadList,
	): Promise<void> => {
		let { ids, walk } = first;
		if (walk.stopped) return;
		const listed = () => walk.read + walk.unreadable;
		if (stream !== LIKES && stream !== FAVORITES) {
			assertComplete(stream, { read: listed(), total: walk.total, unreadable: 0 });
			return;
		}
		let total = walk.total;
		let confirmed = false;
		for (
			let attempt = 1;
			!walk.stopped &&
			!confirmed &&
			total !== null &&
			listed() < total &&
			listed() > 0 &&
			walk.entries === walk.read &&
			attempt < MAX_STABLE_READS;
			attempt += 1
		) {
			if (api.remaining() < walk.pages) {
				connectorDiagnostic("tiktok", "count_reread_skipped", {
					stream,
					pages: walk.pages,
					remaining: api.remaining(),
				});
				break;
			}
			const next = await again();
			if (next.walk.total !== null) total = Math.max(total, next.walk.total);
			confirmed = sameIds(ids, next.ids);
			({ ids, walk } = next);
		}
		if (!walk.stopped)
			settleCount(stream, {
				confirmed,
				entries: walk.entries + walk.unreadable,
				read: listed(),
				total,
			});
	};

	const readFromTop = async (
		stream: Stream,
		read: ReadList,
	): Promise<ListOutcome> => {
		try {
			const first = await read({});
			await settleList(stream, first, () => read({}));
			return {
				count: first.walk.read,
				end: "whole",
				fresh: true,
				leftOut: first.walk.outOfScope === true,
			};
		} catch (error) {
			if (!(error instanceof ListDeferred)) throw error;
			return {
				count: error.read,
				end: "limit",
				fresh: true,
				...(error.pages > 0 ? { resume: resumeAt(stream, error) } : {}),
			};
		}
	};

	/**
	 * Continue a list with two places: the head walk goes from the top down to
	 * the part read before, the tail walk goes from the old place to the end.
	 * A third of the page budget is reserved for the tail.
	 *
	 * It cannot stand still: each sync moves a place further down, so the
	 * unread part above the old place or below it gets smaller. A head walk
	 * that finds none of the known ids (all removed) passes the old place and
	 * goes on to the end of the list, and that settles both.
	 * A bad head place is dropped (again from the top); a bad old place is
	 * replaced by the point the head walk reached. An empty last page at a saved
	 * place counts as bad: TikTok may have forgotten the place, or everything
	 * below it was removed. The new walk tells which, as it reads past that
	 * point in one go (`refusedAfter`), so it cannot start again forever.
	 */
	const continueList = async (
		stream: Stream,
		prior: TikTokResumePosition,
		read: ReadList,
	): Promise<ListOutcome> => {
		const next = structuredClone(prior);
		let seenIds = new Set<string>();
		const startRequests = api.requests();
		const budget = Math.min(maxPages, api.remaining());
		const headBudget =
			prior.tailDone || (stream === VIDEOS && budget === 1)
				? budget
				: Math.max(0, budget - Math.ceil(budget / 3));
		const left = (pages: number) =>
			Math.min(pages - (api.requests() - startRequests), api.remaining());
		let count = 0;
		let replaced = false;
		let leftOut = false;
		/** Whether this sync's head walk began at the top. A resumed one may
		 * miss new top entries: another pass must follow it. */
		let headFromTop = false;
		/** Everything above this point is read: where a new tail walk may start. */
		let reached = { cursor: "0", headIds: prior.headIds, boundaryIds: [] as string[] };
		if (prior.headResume) {
			const { cursor, firstIds, boundaryIds } = prior.headResume;
			reached = { cursor, headIds: firstIds, boundaryIds };
		}
		/** Nothing that the run asked for lies below this walk. */
		const atEnd = (walk: WalkResult): boolean => {
			if (walk.outOfScope) leftOut = true;
			return !walk.stopped || walk.outOfScope === true;
		};
		/** Returns the outcome when this walk read the whole list by itself. */
		const readHead = async (
			from: TikTokResumePosition["headResume"],
		): Promise<ListOutcome | null> => {
			try {
				const head = await read(
					{
						seenIds,
						stopAtIds: new Set(prior.headIds),
						startCursor: from?.cursor,
						savedPlace: from !== undefined,
						refusedAfter: next.refusedAfter,
					},
					left(headBudget),
				);
				const { walk } = head;
				const ended = atEnd(walk);
				count += walk.read;
				if (ended && !from) {
					await settleList(stream, head, () => read({}));
					return { count, end: "whole", fresh: true, leftOut };
				}
				next.headIds = from?.firstIds ?? walk.headIds ?? prior.headIds;
				delete next.headResume;
				if (ended) next.tailDone = true;
				reached = {
					cursor: walk.nextCursor || "0",
					headIds: next.headIds,
					boundaryIds: walk.boundaryIds ?? [],
				};
				headFromTop = !from;
			} catch (error) {
				if (!(error instanceof ListDeferred)) throw error;
				count += error.read;
				if (error.pages > 0) {
					const firstIds = from?.firstIds ?? error.headIds;
					const { nextCursor: cursor, boundaryIds } = error;
					next.headResume = { cursor, firstIds, boundaryIds };
					reached = { cursor, headIds: firstIds, boundaryIds };
					headFromTop = !from;
				}
			}
			return null;
		};
		const readTail = async (savedPlace: boolean): Promise<void> => {
			try {
				const { walk } = await read(
					{
						seenIds,
						startCursor: next.cursor,
						savedPlace,
						refusedAfter: next.refusedAfter,
					},
					left(budget),
				);
				count += walk.read;
				if (atEnd(walk)) next.tailDone = true;
			} catch (error) {
				if (!(error instanceof ListDeferred)) throw error;
				count += error.read;
				if (error.pages > 0) {
					next.cursor = error.nextCursor;
					next.boundaryIds = error.boundaryIds;
				}
			}
		};
		if (headBudget > 0) {
			try {
				const whole = await readHead(prior.headResume);
				if (whole) return whole;
			} catch (error) {
				if (!prior.headResume || !isBadPlace(error)) throw error;
				replaced = true;
				delete next.headResume;
				next.refusedAfter = prior.headResume.boundaryIds;
				reached = { cursor: "0", headIds: prior.headIds, boundaryIds: [] };
				// A walk from the top counts the whole list again.
				seenIds = new Set();
				if (left(headBudget) > 0) {
					const whole = await readHead(undefined);
					if (whole) return whole;
				}
			}
		}
		if (!next.tailDone && left(budget) > 0) {
			try {
				await readTail(prior.cursor !== "0");
			} catch (error) {
				// "0" is the top of the list, not a place TikTok gave.
				if (prior.cursor === "0" || !isBadPlace(error)) throw error;
				replaced = true;
				Object.assign(next, reached, { refusedAfter: prior.boundaryIds });
				delete next.headResume;
				if (left(budget) > 0) await readTail(false);
			}
		}
		if (next.tailDone && headFromTop && !next.headResume)
			return { count, end: "whole", fresh: false, leftOut };
		return {
			count,
			// The next sync must not start at once: TikTok could refuse again.
			end: replaced ? "refused" : "limit",
			fresh: false,
			leftOut,
			resume: next,
		};
	};

	/** Only the ids that the run named: the saved place is neither used nor moved. */
	const collectNamed = async (
		stream: ListStream,
		walk: Walk,
		named: NonNullable<ReturnType<typeof resourceTracker>>,
	): Promise<ReadSlice> => {
		const emitted = new Set<string>();
		const read = async (): Promise<ReadSlice> => {
			const ids: string[] = [];
			const result = await walk({
				pages: maxPages,
				stop: named.done,
				onEntry: async (id, build) => {
					ids.push(id);
					named.see(id);
					if (emitted.has(id)) return;
					emitted.add(id);
					await emitBuilt(stream, build);
				},
			});
			assertComplete(stream, { ...result, total: null });
			assertSafe(stream);
			return { ids, walk: result };
		};
		const first = await read();
		await settleList(stream, first, read);
		return first;
	};

	/**
	 * Read one list as far as this sync gets. The rules for its place are in
	 * place-table.ts: an entry that cannot be read is noted and told, and the
	 * place moves on; the whole list is read again once its end was reached, so
	 * a later sync tries that entry again. Without a saved place every sync
	 * walks to TikTok's hasMore:false; the host keeps one record per id.
	 */
	const collectList = async (
		stream: ListStream,
		walk: Walk,
	): Promise<{ listed: number; whole: boolean }> => {
		const named = resourceTracker(stream);
		if (named) {
			const { walk: result } = await collectNamed(stream, walk, named);
			return { listed: result.read, whole: !result.stopped };
		}
		// A host without a selection of its own chose everything.
		const isRecordSelected = ctx.isRecordSelected ?? (() => true);
		const place = openPlace({ ...ctx, isRecordSelected }, {
			deferredReason: "tiktok_list_deferred",
			names: LIST_NAMES[stream],
			stream,
			...(stream === VIDEOS
				? { timeField: { field: "created_at", format: "date-time" } }
				: {}),
			unreadable: async (message) => {
				await fail(stream, new TikTokStop("unreadable", message));
			},
			validate: validateRecord,
		});
		const part = place.part();
		const prior = part.needsFullRead
			? null
			: parseResumePosition({ [stream]: part.at }, stream, account.id);
		let listed = 0;
		/** Two walks of one sync may read the same entry; it is sent once. */
		const taken = new Map<string, "known" | "unreadable">();
		const onEntry = async (
			id: string,
			build: () => RecordData,
		): Promise<void> => {
			const before = taken.get(id);
			if (before) {
				part.pass(id, before);
				return;
			}
			const replaced = notes.replaced;
			const record = build();
			// Text that is not safe text makes the entry unreadable: null stands
			// for absent values only.
			const isSafe = notes.replaced === replaced;
			if (!isSafe) part.pass(id, "unreadable");
			const owed = !isSafe || (await part.take(record)) === "owed";
			taken.set(id, owed ? "unreadable" : "known");
		};
		const read: ReadList = async (resume, pages = maxPages) => {
			const ids: string[] = [];
			const result = await walk({
				pages,
				resume,
				onEntry: (id, build) => {
					ids.push(id);
					return onEntry(id, build);
				},
				onPage: (page) => {
					for (const id of page.unreadableIds) part.pass(id, "unreadable");
					part.page(page.listed);
					listed += page.listed;
				},
			});
			return { ids, walk: result };
		};
		let outcome: ListOutcome;
		try {
			outcome = prior
				? await continueList(stream, prior, read)
				: await readFromTop(stream, read);
		} catch (error) {
			if (!(error instanceof TikTokStop)) throw error;
			// The list failed: its place stays, and the caller says why.
			part.done({
				at: part.at ?? {},
				end: "stopped",
				fresh: false,
				moved: false,
				why: { message: error.message, notice: async () => undefined },
			});
			await place.close();
			throw error;
		}
		const { count, end, fresh, leftOut = false, resume } = outcome;
		const at = { count, ...(resume ? { resume } : {}) };
		if (end === "whole") {
			part.done({ at, end, fresh, leftOut, moved: true, wholeList: fresh });
		} else {
			part.done({
				at,
				end,
				fresh,
				leftOut,
				moved: resume !== undefined && placeMoved(prior, resume),
				why: {
					message:
						end === "refused"
							? "TikTok did not take the saved place in this list, so part of it was read again. The next sync goes on with the rest."
							: TIKTOK_LIST_DEFERRED.message,
					notice: () => deferList(stream),
				},
			});
		}
		await place.close();
		return { listed, whole: end === "whole" && !leftOut };
	};

	if (ctx.recoveryOnly === true) {
		// Only earlier gaps are retried; no list is walked.
		try {
			if (ctx.requested.has(COLLECTION_ITEMS)) await recoverCollections();
		} catch (error) {
			if (!(error instanceof TikTokStop)) throw error;
			if (error.stop === "server_error") {
				await fail(COLLECTION_ITEMS, error);
			} else {
				await stopRun(error);
				if (error.stop === "auth") throw error;
			}
		}
		return;
	}

	for (const stream of requested) {
		await ctx.emit({
			type: "PROGRESS",
			stream,
			message: `Reading your TikTok ${stream.replace("_", " ")}`,
		});
		try {
			await run[stream]();
			finished.add(stream);
		} catch (error) {
			if (!(error instanceof TikTokStop)) throw error;
			if (RUN_STOPS.has(error.stop)) {
				if (error.stop === "request_limit") {
					// Budget exhausted: resumable lists with a saved
					// position defer (position kept whole) instead of
					// failing; everything else unfinished fails as before.
					connectorDiagnostic("tiktok", "run_stopped", {
						stop: error.stop,
					});
					for (const pending of requested) {
						if (finished.has(pending)) continue;
						if (keepsPlace(pending)) await deferList(pending);
						else await fail(pending, error);
					}
				} else {
					await stopRun(error);
				}
				if (error.stop === "auth") throw error;
				break;
			}
			await fail(stream, error);
		}
	}

	connectorDiagnostic("tiktok", "run_summary", {
		rq: api.requests(),
		ct: api.transport(),
		sg: api.signed(),
		done: finished.size,
	});
}

if (isMainModule(import.meta.url)) {
	runConnector({
		name: "tiktok",
		validateRecord,
		browser: { profileName: "tiktok" },
		retryablePattern: TIKTOK_RETRYABLE_PATTERN,
		ensureSession: (args) => ensureTikTokSession(args),
		probeSession: async ({ page }) =>
			(await checkTikTokSession(page)) === "signed_in",
		probeSessionIsAuthoritative: true,
		collect: (ctx: BrowserCollectContext) => collectTikTok(ctx),
	});
}
