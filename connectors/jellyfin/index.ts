#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP Jellyfin Connector (v0.1.0)
 *
 * Polyfills the Jellyfin REST API shape used by the connector into the PDPP
 * Collection Profile. Version capability remains a deployment-time proof item.
 *
 * Two coexisting auth paths, resolved in collect():
 *   PRIMARY (JELLYFIN_USERNAME + JELLYFIN_PASSWORD): POST
 *     /Users/AuthenticateByName. Available to ANY Jellyfin account — an API
 *     key is admin-dashboard-only and locks non-admins out of their own
 *     library entirely. The auth response carries both AccessToken and
 *     User.Id, so identity is never guessed.
 *   SECONDARY/ADVANCED (JELLYFIN_API_KEY, optional JELLYFIN_USER_ID): the
 *     original server-level API key path. Kept working for existing
 *     connections and for owners who already have an admin key. An API key
 *     authenticates the server but identifies no user, so a multi-user
 *     server additionally needs JELLYFIN_USER_ID (owner-supplied user id or
 *     username) or fails honestly rather than guessing.
 *
 * Emits RECORD/STATE/DONE messages over stdout; reads START from stdin.
 *
 * Streams:
 *   libraries (Views, full inventory), items (recursive full inventory per
 *     run: series, seasons, episodes, albums and tracks, not only top level)
 *
 * State shape:
 *   {
 *     libraries: { fetched_at?: string, fingerprints?: { [id]: string } },
 *     items:     { [library_id]: { last_fetched_at?: string } },
 *   }
 *
 * Core API surfaces (REST):
 *   POST /Users/AuthenticateByName — primary-path auth; returns AccessToken
 *     and User.Id together, so the credential and the identity arrive in one
 *     call. Requires a well-formed `MediaBrowser Client=..., Device=...,
 *     DeviceId=..., Version=...` Authorization header — see
 *     buildMediaBrowserAuthHeader and jellyfin/jellyfin#11484 (a malformed
 *     header on this exact endpoint wipes the server's Devices table).
 *   GET /System/Info — auth probe, server details
 *   GET /Users — list users; used both to validate an owner-supplied user id
 *     or username, and as the exactly-one-user fallback (secondary path only)
 *   GET /Users/Me — the key's own "current user", if any (a dashboard API
 *     key has no such context and 400s here — see jellyfin/jellyfin#14559 —
 *     but a user-scoped token might succeed)
 *   GET /Users/{userId}/Views — libraries
 *   GET /Users/{userId}/Items — recursive paginated items (Recursive=true,
 *     StartIndex, Limit=500 max)
 *
 * Playback metadata (core API, no plugin):
 *   LastPlayedDate (single timestamp, nullable), PlayCount (integer), Played (boolean).
 *   PlaybackReporting plugin optional for session history (v1 scope does not include).
 *
 * Rate limit: None documented (self-hosted). Conservative 1000ms per-request pacing.
 *
 * Security:
 *   - Base URL must not contain userinfo (credentials in URL)
 *   - Allows http:// for localhost/127.0.0.1 (self-hosted), requires https:// otherwise
 *   - JSON responses bounded by Content-Length before parsing (max 50MB per response)
 *   - Pagination termination guarded by max-page limit (1000 pages per stream)
 *   - TotalRecordCount must be finite nonnegative integer, fail closed on missing/malformed
 *   - The password is never logged or persisted; only the resulting AccessToken
 *     is used for subsequent requests, via the header form (never ApiKey=/api_key=
 *     query params, which leak through server logs and browser history)
 */

import { createHash } from "node:crypto";
import { isMainModule } from "@pdpp/connector-protocol";
import { RetryExhaustedError } from "@pdpp/connector-protocol/http-retry";
import { createConnectorHttpGovernor } from "../../packages/polyfill-connectors/src/connector-http-governor.ts";
import {
	buildDetailCoverageMessage,
	buildFullScanCoverageMessage,
	type CollectContext,
	createConnectorFailure,
	type NormalizeTerminalError,
	nowIso,
	type RecordData,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	type FingerprintCursor,
	openFingerprintCursor,
} from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import { plainStops } from "../../packages/polyfill-connectors/src/plain-stop.ts";
import { jellyfinPacingProfile } from "../../packages/polyfill-connectors/src/provider-profile.ts";
import { createRepairBudget } from "../../packages/polyfill-connectors/src/repair-budget.ts";
import {
	JellyfinItemSchema,
	validateItemsResponse,
	validateRecord,
	validateSystemInfo,
	validateViewsResponse,
} from "./schemas.ts";

// ─── Configuration ────────────────────────────────────────────────────────

let MAX_JSON_BYTES = 50 * 1024 * 1024; // 50MB per response (streaming byte cap, injectable for testing)

// A bounded in-run retry budget can still end in a transient provider error.
// Keep those errors eligible for the runtime's cross-run recovery path while
// leaving credential failures terminal. The first username/password attempt is
// explicitly marked non-retryable by resolveConnection before this pattern is
// consulted.
export const JELLYFIN_RETRYABLE_PATTERN =
	/jellyfin_rate_limited|retryable status \d+|ECONN|ETIMEDOUT|fetch failed/i;

// Accepts an exact bare date, or a bare date followed by a structurally
// valid ISO-8601 time-of-day suffix (same time-component shape the
// libraries/items schemas' own ISO_DATETIME_RE accepts) — never an
// arbitrary trailing suffix. Used to normalize PremiereDate.
const DATE_OR_DATETIME_RE =
	/^(\d{4})-(\d{2})-(\d{2})(?:T\d{2}:\d{2}:\d{2}(\.\d{1,7})?(Z|[+-]\d{2}:\d{2})?)?$/;

// ─── HTTP Governor ────────────────────────────────────────────────────────

const httpGovernor = createConnectorHttpGovernor({
	name: "jellyfin",
	maxAttempts: 1,
	profile: jellyfinPacingProfile(),
});

// ─── Jellyfin API Helper ──────────────────────────────────────────────────

/**
 * Validate base URL: reject userinfo, allow http only for loopback.
 * Normalizes the pathname to end with '/' so relative request paths
 * (see jellyfinRequest) resolve against it via new URL(path, base) without
 * discarding a subpath — e.g. a base of "https://host/jellyfin" (no trailing
 * slash) would otherwise have "jellyfin" treated as a filename and dropped
 * when joined, silently routing subpath-hosted instances to the wrong host root.
 */
function validateBaseUrl(urlStr: string): URL {
	const url = new URL(urlStr);

	if (url.username || url.password) {
		throw new Error("jellyfin_base_url_has_userinfo");
	}

	const isLoopback =
		url.hostname === "localhost" ||
		url.hostname === "127.0.0.1" ||
		url.hostname === "[::1]";
	if (url.protocol === "http:" && !isLoopback) {
		throw new Error("jellyfin_base_url_requires_https_non_loopback");
	}

	if (!["http:", "https:"].includes(url.protocol)) {
		throw new Error("jellyfin_base_url_unsafe_scheme");
	}

	// A pasted browser URL carries the web client's route: "/web/#/home" or
	// "/web/index.html#!/login". The API lives at the server root, above /web.
	// Relative request paths drop the base's query anyway, so clear it too.
	url.hash = "";
	url.search = "";
	url.pathname = url.pathname.replace(/\/web(\/(index\.html)?)?$/, "/");
	if (!url.pathname.endsWith("/")) {
		url.pathname = `${url.pathname}/`;
	}

	return url;
}

// ─── MediaBrowser Auth Header ─────────────────────────────────────────────

const MEDIA_BROWSER_CLIENT = "PDP-Connect";
const MEDIA_BROWSER_VERSION = "0.1.0";

/**
 * Build the well-formed `MediaBrowser Client=..., Device=..., DeviceId=...,
 * Version=...` Authorization header AuthenticateByName requires.
 *
 * NON-NEGOTIABLE SAFETY CONSTRAINT: a malformed header on this exact
 * endpoint is a known Jellyfin defect (jellyfin/jellyfin#11484) that wipes
 * the server's ENTIRE Devices table, and does not require admin rights to
 * trigger. Every field must be present and non-empty — pinned by
 * authenticate-by-name.test.ts so a future edit cannot silently drop one.
 */
function buildMediaBrowserAuthHeader(deviceId: string): string {
	if (!deviceId) {
		throw new Error("jellyfin_media_browser_device_id_empty");
	}
	return `MediaBrowser Client="${MEDIA_BROWSER_CLIENT}", Device="${MEDIA_BROWSER_CLIENT}", DeviceId="${deviceId}", Version="${MEDIA_BROWSER_VERSION}"`;
}

/**
 * Derive a stable per-connection DeviceId rather than a fresh random one per
 * run. AuthenticateByName registers a Devices-table row per distinct
 * DeviceId; a fresh UUID every run would grow that table unboundedly for a
 * connector that authenticates on a recurring schedule. The caller seeds
 * this with the connection's base URL + username, so repeated runs of the
 * same connection consistently reuse one device entry.
 */
function deriveStableDeviceId(seed: string): string {
	return createHash("sha256").update(seed).digest("hex").slice(0, 32);
}

/**
 * Make an authenticated request to the Jellyfin server.
 * Uses the httpGovernor for rate-limit compliance.
 * The owner-supplied baseUrl is treated as the intentional self-host target.
 * All requests are constrained to that origin (SSRF safety via origin check).
 * JSON responses are bounded by streaming byte cap (Content-Length is advisory only).
 * Throws on auth failure or non-2xx response.
 */
/**
 * Read a response body with an authoritative streaming byte cap — the cap
 * is enforced against bytes actually read, not the (possibly missing or
 * lying) Content-Length header.
 */
async function readBodyWithStreamingCap(
	body: ReadableStream<Uint8Array>,
): Promise<string> {
	const chunks: string[] = [];
	let totalBytes = 0;

	const reader = body.getReader();
	const decoder = new TextDecoder();

	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) {
				break;
			}

			totalBytes += value.byteLength;
			if (totalBytes > MAX_JSON_BYTES) {
				throw new Error(
					`jellyfin_response_too_large_streaming: ${totalBytes} bytes exceeds ${MAX_JSON_BYTES}`,
				);
			}

			chunks.push(decoder.decode(value, { stream: true }));
		}
	} catch (e) {
		reader.cancel();
		throw e;
	}

	return chunks.join("");
}

/** Reject a response whose advisory Content-Length header already exceeds the cap. */
function rejectOversizedContentLengthHeader(res: Response): void {
	const contentLength = res.headers.get("content-length");
	if (contentLength === null) {
		return;
	}
	const bytes = Number.parseInt(contentLength, 10);
	if (!Number.isNaN(bytes) && bytes > MAX_JSON_BYTES) {
		throw new Error(
			`jellyfin_response_too_large_header: ${bytes} bytes exceeds ${MAX_JSON_BYTES}`,
		);
	}
}

async function fetchJellyfin(
	url: URL,
	apiKey: string,
): Promise<JellyfinRawResponse> {
	const res = await fetch(url.toString(), {
		headers: {
			Accept: "application/json",
			// Jellyfin 12 accepts the token only in the Authorization header and
			// answers 401 to X-Emby-Token; older servers accept both forms.
			Authorization: `MediaBrowser Token="${apiKey}"`,
			"X-Emby-Token": apiKey,
		},
		redirect: "error", // Reject redirects
	});
	const retryAfter = res.headers.get("retry-after");

	// Check Content-Length header as advisory fast-reject (may be missing or wrong)
	rejectOversizedContentLengthHeader(res);

	// Read body with streaming byte cap (authoritative, Content-Length is advisory)
	const body =
		res.body === null ? "" : await readBodyWithStreamingCap(res.body);

	return {
		body,
		...(retryAfter === null ? {} : { headers: { "retry-after": retryAfter } }),
		status: res.status,
	};
}

interface JellyfinRawResponse {
	body: string;
	headers?: Record<string, string | undefined>;
	status: number;
}

/**
 * Re-authenticate once and hand back a fresh AccessToken, or `undefined` if
 * re-authentication is not available (API-key path) or did not produce a
 * genuinely different token. Only the primary username/password path can
 * self-heal this way — an API key is a static credential with no "refresh".
 */
type ReauthFn = () => Promise<string | undefined>;

async function jellyfinRequest<T>(
	baseUrl: string,
	path: string,
	apiKey: string,
	onReauth?: ReauthFn,
): Promise<T> {
	const base = validateBaseUrl(baseUrl);
	const url = new URL(path, base);

	// Constrain all requests to the owner-supplied baseUrl origin.
	// Do not follow redirects or allow cross-origin requests.
	if (url.origin !== base.origin) {
		throw new Error("jellyfin_ssrf_rejected_cross_origin");
	}

	// Use X-Emby-Token header instead of query param to avoid credential log-leakage
	const result = await httpGovernor.request<
		JellyfinRawResponse,
		JellyfinRawResponse
	>(
		() => fetchJellyfin(url, apiKey),
		(raw) => ({
			status: raw.status,
			...(raw.headers === undefined ? {} : { headers: raw.headers }),
			value: raw,
		}),
	);

	if (result.value.status === 401 || result.value.status === 403) {
		// A 401/403 partway through a run (after this same run already proved the
		// credential valid at sign-in) is far more often a rotated/expired session
		// token than a genuinely wrong password — see jellyfin/jellyfin session
		// lifecycle. Self-heal ONCE: mint a fresh token and retry this exact
		// request, but only if the new token actually differs from the one that
		// just failed (an identical token means the server really is rejecting
		// this credential, so retrying would just loop). Mirrors the ChatGPT
		// connector's stale-token self-heal (chatgpt/index.ts fetchOnce). A
		// reauth attempt that itself throws (e.g. authenticateByName 500s) must
		// not escape here — it would bypass the jellyfin_auth_failed classification
		// below and surface as a generic, unclassified connector error instead.
		const freshToken = await onReauth?.().catch(() => undefined);
		if (freshToken && freshToken !== apiKey) {
			const retryResult = await httpGovernor.request<
				JellyfinRawResponse,
				JellyfinRawResponse
			>(
				() => fetchJellyfin(url, freshToken),
				(raw) => ({
					status: raw.status,
					...(raw.headers === undefined ? {} : { headers: raw.headers }),
					value: raw,
				}),
			);
			if (
				retryResult.value.status !== 401 &&
				retryResult.value.status !== 403
			) {
				if (retryResult.value.status < 200 || retryResult.value.status >= 300) {
					throw new Error(`jellyfin_http_${String(retryResult.value.status)}`);
				}
				return parseJellyfinJson<T>(retryResult.value.body);
			}
		}
		throw rejectedCredentialFailure();
	}
	if (result.value.status < 200 || result.value.status >= 300) {
		throw new Error(`jellyfin_http_${String(result.value.status)}`);
	}
	return parseJellyfinJson<T>(result.value.body);
}

function parseJellyfinJson<T>(body: string): T {
	try {
		return JSON.parse(body) as T;
	} catch {
		throw createConnectorFailure(
			"jellyfin_malformed_response",
			"jellyfin_malformed_response: Jellyfin returned an unreadable response",
			{ retryable: true },
		);
	}
}

interface AuthenticateByNameResult {
	accessToken: string;
	userId: string;
}

function userHasId(
	user: Record<string, unknown> | undefined,
): user is Record<string, unknown> & { Id: string } {
	return (
		user !== undefined && typeof user.Id === "string" && user.Id.length > 0
	);
}

/** Failures to look up or reach the server, all raised before any byte of the
 *  request is written. */
const NEVER_CONNECTED_CODES: ReadonlySet<unknown> = new Set([
	"EAI_AGAIN",
	"ECONNREFUSED",
	"EHOSTUNREACH",
	"ENETUNREACH",
	"ENOTFOUND",
	"UND_ERR_CONNECT_TIMEOUT",
]);

/** The governor keeps the last fault as `originalCause`. `fetch` reports every
 *  transport fault as "fetch failed", and the cause of that has the code. */
function neverConnected(error: unknown): boolean {
	const fault =
		error instanceof RetryExhaustedError ? error.originalCause : error;
	const cause = fault instanceof Error ? fault.cause : undefined;
	return (
		cause instanceof Error &&
		NEVER_CONNECTED_CODES.has((cause as Error & { code?: unknown }).code)
	);
}

async function postAuthenticateByName(
	url: URL,
	username: string,
	password: string,
	mediaBrowserHeader: string,
): Promise<{ body: string; status: number }> {
	const res = await fetch(url.toString(), {
		method: "POST",
		headers: {
			Accept: "application/json",
			"Content-Type": "application/json",
			Authorization: mediaBrowserHeader,
		},
		// Header auth only. Never the ApiKey=/api_key= query form, which leaks
		// through server logs and browser history.
		body: JSON.stringify({ Username: username, Pw: password }),
		redirect: "error",
	});

	rejectOversizedContentLengthHeader(res);
	const body =
		res.body === null ? "" : await readBodyWithStreamingCap(res.body);
	return { body, status: res.status };
}

/**
 * Primary auth path: POST /Users/AuthenticateByName. Available to ANY
 * Jellyfin account (unlike an API key, which only an admin can generate).
 * The response carries both AccessToken and User.Id in one call, so identity
 * resolution is never a separate guess.
 *
 * SAFETY: always sends a well-formed MediaBrowser Authorization header — a
 * malformed one on this exact endpoint wipes the server's Devices table
 * (jellyfin/jellyfin#11484), and that defect does not require admin rights.
 * See buildMediaBrowserAuthHeader.
 *
 * Never swallows a failed auth into a fabricated identity: a non-2xx
 * response throws jellyfin_auth_failed carrying the real HTTP status, and a
 * response with a valid status but a missing AccessToken/User.Id throws
 * rather than proceeding with an absent credential.
 */
async function authenticateByName(
	baseUrl: string,
	username: string,
	password: string,
	deviceId: string,
): Promise<AuthenticateByNameResult> {
	const base = validateBaseUrl(baseUrl);
	const url = new URL("Users/AuthenticateByName", base);
	if (url.origin !== base.origin) {
		throw new Error("jellyfin_ssrf_rejected_cross_origin");
	}

	const mediaBrowserHeader = buildMediaBrowserAuthHeader(deviceId);

	const result = await httpGovernor.request<
		{ body: string; status: number },
		{ body: string; status: number }
	>(
		() => postAuthenticateByName(url, username, password, mediaBrowserHeader),
		(raw) => ({ status: raw.status, value: raw }),
	);

	if (result.value.status === 401 || result.value.status === 403) {
		throw rejectedCredentialFailure();
	}
	if (result.value.status < 200 || result.value.status >= 300) {
		throw new Error(`jellyfin_http_${String(result.value.status)}`);
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(result.value.body);
	} catch {
		throw new Error(
			"jellyfin_authenticate_by_name_response_malformed: response was not valid JSON",
		);
	}
	if (!parsed || typeof parsed !== "object") {
		throw new Error(
			"jellyfin_authenticate_by_name_response_malformed: response was not an object",
		);
	}
	const resp = parsed as Record<string, unknown>;
	const accessToken =
		typeof resp.AccessToken === "string" ? resp.AccessToken : "";
	const user = resp.User as Record<string, unknown> | undefined;
	if (!accessToken) {
		throw new Error(
			"jellyfin_authenticate_by_name_no_access_token: response had no AccessToken",
		);
	}
	if (!userHasId(user)) {
		throw new Error(
			"jellyfin_authenticate_by_name_no_user_id: response had no User.Id",
		);
	}

	return { accessToken, userId: user.Id };
}

/**
 * Validate TotalRecordCount: must be finite nonnegative integer.
 * Fail closed on missing/malformed values. Movement between pages is judged
 * by the caller: a library can shrink while it is being read, which ends the
 * walk incomplete (see collectItemsForLibrary).
 */
function validateTotalRecordCount(value: unknown): number {
	if (typeof value !== "number") {
		throw new Error("jellyfin_total_record_count_not_number");
	}
	if (!Number.isFinite(value)) {
		throw new Error("jellyfin_total_record_count_not_finite");
	}
	if (value < 0) {
		throw new Error("jellyfin_total_record_count_negative");
	}
	if (Number.isInteger(value) === false) {
		throw new Error("jellyfin_total_record_count_not_integer");
	}
	return value;
}

function missingItemField(key: string, value: unknown): boolean {
	return value === null || value === undefined ||
		(key === "genres" && Array.isArray(value) && value.length === 0);
}

function hasMissingField(record: RecordData): boolean {
	return Object.entries(record).some(([key, value]) => missingItemField(key, value));
}

/**
 * Fill unknown fields, including an empty genre list, from a later view.
 * Keep the first known value when views disagree. A null kept row has nothing
 * left to fill.
 */
function fillMissingFields(
	kept: RecordData | null,
	later: RecordData,
): RecordData | undefined {
	if (!kept) return undefined;
	let filled: RecordData | undefined;
	for (const [key, value] of Object.entries(kept)) {
		const candidate = later[key];
		if (missingItemField(key, value) && !missingItemField(key, candidate)) {
			filled ??= { ...kept };
			filled[key] = candidate;
		}
	}
	return filled;
}

/**
 * Fingerprint a page's full ordered item-ID sequence. A first-item-only
 * comparison false-positives when two genuinely distinct pages happen to
 * share a first item ID; comparing the whole ordered sequence does not.
 */
function pageFingerprint(pageItems: unknown[]): string {
	return pageItems
		.map((item) => String((item as Record<string, unknown>)?.Id ?? ""))
		.join(" ");
}

// ─── Record Builders ──────────────────────────────────────────────────────

/**
 * Build a libraries record from a Jellyfin View.
 */
function libraryRecord(view: Record<string, unknown>): RecordData {
	return {
		id: view.Id as string,
		name: view.Name as string,
		collection_type: (view.CollectionType ?? null) as string | null,
	};
}

/**
 * Is (year, month, day) a real UTC calendar date? Constructs the date via
 * setUTCFullYear (never the local-timezone setter, so this never
 * timezone-shifts the input) and checks the result's UTC fields round-trip
 * exactly — JS Date silently overflows invalid components (e.g. month 99 or
 * Feb 30 rolls forward into a later real date) rather than rejecting them,
 * so a round-trip mismatch is what catches that.
 */
function isRealUtcCalendarDate(
	year: number,
	month: number,
	day: number,
): boolean {
	const rebuilt = new Date(0);
	rebuilt.setUTCFullYear(year, month - 1, day);
	return (
		rebuilt.getUTCFullYear() === year &&
		rebuilt.getUTCMonth() === month - 1 &&
		rebuilt.getUTCDate() === day
	);
}

/**
 * Normalize Jellyfin's `PremiereDate` to the `items.release_date` schema's
 * bare `YYYY-MM-DD` shape. Jellyfin serializes PremiereDate as a full
 * .NET DateTime round-trip string (e.g. "1994-09-23T00:00:00.0000000Z"),
 * never a bare date — the schema's own regex source (schemas.ts) expects
 * only the date portion, so the leading `YYYY-MM-DD` is extracted here
 * rather than relaxing the schema to accept a shape release_date was never
 * meant to carry.
 *
 * Only two input shapes are accepted: an exact bare date, or a bare date
 * followed by a structurally valid ISO-8601 time-of-day suffix. An
 * arbitrary trailing suffix (e.g. "2021-01-01garbage") is NOT a datetime
 * and is rejected, not silently truncated to its leading digits. The
 * extracted date is also checked against the real UTC calendar (rejects
 * e.g. "2021-99-99" and "2021-02-30") so a structurally-shaped but
 * impossible date cannot pass through.
 *
 * Absence is preserved honestly: missing/null/non-string/unparseable/
 * impossible-calendar-date input becomes null rather than a fabricated
 * date, and a value that merely doesn't parse does not discard the rest of
 * the record — only this field degrades to null.
 */
function normalizeReleaseDate(premiereDate: unknown): string | null {
	if (typeof premiereDate !== "string") {
		return null;
	}
	const match = premiereDate.match(DATE_OR_DATETIME_RE);
	if (!match) {
		return null;
	}
	const [, yearStr, monthStr, dayStr] = match;
	const year = Number(yearStr);
	const month = Number(monthStr);
	const day = Number(dayStr);
	if (!isRealUtcCalendarDate(year, month, day)) {
		return null;
	}
	return `${yearStr}-${monthStr}-${dayStr}`;
}

interface JellyfinPlaybackState {
	playCount: number | null;
	played: boolean | null;
}

function normalizePlaybackState(
	userData: Record<string, unknown> | undefined,
): JellyfinPlaybackState {
	const rawPlayCount = userData?.PlayCount;
	let playCount: number | null = null;
	if (
		typeof rawPlayCount === "number" &&
		Number.isInteger(rawPlayCount) &&
		rawPlayCount >= 0
	) {
		playCount = rawPlayCount;
	}

	const rawPlayed = userData?.Played;
	let played: boolean | null = null;
	if (typeof rawPlayed === "boolean") {
		played = rawPlayed;
	} else if (playCount !== null) {
		played = playCount > 0;
	}

	return { playCount, played };
}

/**
 * A parent link Jellyfin reports on an item (ParentId, SeriesId, SeasonId,
 * AlbumId), or null when it is absent or not a usable id — absence is
 * preserved honestly rather than filled with a guessed parent.
 */
function parentLinkId(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * Did Jellyfin send a date or external ids that the record cannot hold? Jellyfin
 * sends ids as text and leaves out what it does not have. A null id beside a
 * readable one loses nothing.
 */
function lostValue(item: Record<string, unknown>, rec: RecordData): boolean {
	const ids = Object.values(
		(item.ProviderIds ?? {}) as Record<string, unknown>,
	);
	return (
		(item.PremiereDate != null && rec.release_date === null) ||
		ids.some((id) => id !== null && typeof id !== "string") ||
		(ids.length > 0 && rec.provider_ids === null)
	);
}

/**
 * Build an items record from a Jellyfin Item with UserData and library_id.
 */
export function itemRecord(
	item: Record<string, unknown>,
	libraryId: string,
): RecordData {
	const rawUserData = item.UserData;
	const userData =
		rawUserData !== null &&
		typeof rawUserData === "object" &&
		!Array.isArray(rawUserData)
			? (rawUserData as Record<string, unknown>)
			: undefined;
	const playback = normalizePlaybackState(userData);
	const lastPlayedDate = normalizeLastPlayedDate(userData?.LastPlayedDate);

	// Jellyfin lists an item's pictures by kind in ImageTags.
	const primaryTag = (item.ImageTags as Record<string, unknown> | undefined)
		?.Primary;
	const imageUrl =
		typeof primaryTag === "string" && primaryTag.length > 0
			? `/Items/${item.Id as string}/Images/Primary?tag=${primaryTag}`
			: null;

	// Extract provider IDs (ProviderIds from Jellyfin API)
	let providerIds: Record<string, string> | null = null;
	const providerIdsObj = item.ProviderIds as
		| Record<string, unknown>
		| undefined;
	if (providerIdsObj && typeof providerIdsObj === "object") {
		const ids: Record<string, string> = {};
		for (const [key, val] of Object.entries(providerIdsObj)) {
			if (typeof val === "string") {
				ids[key] = val;
			}
		}
		if (Object.keys(ids).length > 0) {
			providerIds = ids;
		}
	}

	return {
		id: item.Id as string,
		library_id: libraryId,
		name: item.Name as string,
		type: (item.Type ?? null) as string | null,
		played: playback.played,
		play_count: playback.playCount,
		last_played_date: lastPlayedDate,
		image_url: imageUrl,
		genres: (item.Genres as string[]) ?? [],
		release_date: normalizeReleaseDate(item.PremiereDate),
		provider_ids: providerIds,
		production_year: (item.ProductionYear ?? null) as number | null,
		parent_id: parentLinkId(item.ParentId),
		series_id: parentLinkId(item.SeriesId),
		season_id: parentLinkId(item.SeasonId),
		album_id: parentLinkId(item.AlbumId),
	};
}

/**
 * Open the per-record fingerprint cursor for the `libraries` stream.
 * Jellyfin libraries are static collections that don't change often, so
 * fingerprinting prevents re-emitting unchanged libraries across runs.
 * Exclude fetched_at from fingerprint since it changes on every run.
 */
function openLibraryCursor(state: Record<string, unknown>, collectionMode?: CollectContext["collectionMode"]): FingerprintCursor {
	return openFingerprintCursor(state.libraries, {
		collectionMode,
		excludeFromFingerprint: ["fetched_at"],
	});
}

// ─── Main Collector ───────────────────────────────────────────────────────

interface JellyfinConn {
	apiKey: string;
	baseUrl: string;
	/**
	 * Present only for the primary (username/password) path — mints a fresh
	 * AccessToken via AuthenticateByName for mid-run 401/403 self-heal. Absent
	 * for the API-key path, where there is no credential to refresh.
	 */
	reauth?: ReauthFn;
	userId: string;
}

/** Max number of display names to include in an ambiguous-user error, to avoid dumping the whole roster. */
const AMBIGUOUS_USER_SAMPLE_SIZE = 5;

/**
 * Build the improved ambiguous-user error: names a bounded sample of display
 * names (never IDs — those can be sensitive) so the owner knows what to type
 * into the new setup field, and names the field itself.
 */
function ambiguousUserError(users: readonly Record<string, unknown>[]): Error {
	const sampleNames = users
		.map((user) => (typeof user.Name === "string" ? user.Name : null))
		.filter((name): name is string => name !== null)
		.slice(0, AMBIGUOUS_USER_SAMPLE_SIZE);
	const sampleText =
		sampleNames.length > 0
			? ` Available users include: ${sampleNames.join(", ")}.`
			: "";
	return new Error(
		`jellyfin_ambiguous_user: Users list returned ${users.length} users; an API key does not identify which one to collect as.${sampleText} ` +
			"Recommended fix: switch this connection to Username/Password sign-in instead — it identifies you " +
			"automatically and needs no extra field. Or, to keep using the API key, set the 'Jellyfin User ID or " +
			"Username' field on this connection to the user you want to collect as.",
	);
}

/**
 * Resolve a user ID from an owner-supplied identifier against the Users
 * list. Accepts either a user ID (matched against Id) or a username
 * (matched against Name, case-insensitively) — the manifest field's help
 * text tells the owner either is acceptable. Never guesses: an identifier
 * that doesn't match any user fails the run rather than silently falling
 * through to a different resolution branch.
 */
function resolveOwnerSuppliedUserId(
	ownerSupplied: string,
	users: readonly Record<string, unknown>[],
): string {
	const byId = users.find((user) => user.Id === ownerSupplied);
	if (userHasId(byId)) {
		return byId.Id;
	}
	const needle = ownerSupplied.toLowerCase();
	const byName = users.find(
		(user) =>
			typeof user.Name === "string" && user.Name.toLowerCase() === needle,
	);
	if (userHasId(byName)) {
		return byName.Id;
	}
	throw new Error(
		`jellyfin_configured_user_not_found: no user with id or username '${ownerSupplied}' was found on this server; ` +
			"check the 'Jellyfin User ID or Username' field on this connection",
	);
}

/**
 * Pick the user ID to collect as from the Users list alone (no owner-supplied
 * hint, no usable Users/Me). A single-user server has one unambiguous
 * answer; a multi-user server has no signal for which user a bare API key
 * represents, so this fails rather than guessing one owner's data out of
 * several.
 */
function pickUserId(users: readonly Record<string, unknown>[]): string {
	if (users.length === 0) {
		throw new Error("jellyfin_no_users: Users list returned no users");
	}
	if (users.length > 1) {
		throw ambiguousUserError(users);
	}
	const [user] = users;
	if (!userHasId(user)) {
		throw new Error("jellyfin_user_id_missing: Users response had no Id field");
	}
	return user.Id;
}

/**
 * Try `Users/Me`. Dashboard-issued API keys have no "current user" context
 * and 400 here even though the same key authenticates fine elsewhere
 * (confirmed against jellyfin/jellyfin#14559; System/Info succeeds, Users/Me
 * does not) — that specific shape is treated as "no concrete user available"
 * rather than a hard failure, since a user-scoped token might succeed here
 * where a server-level key cannot. Any other failure (auth, network, 5xx)
 * propagates, since those are real problems, not an absent-signal case.
 */
async function tryUsersMe(
	baseUrl: string,
	apiKey: string,
): Promise<string | undefined> {
	let resp: unknown;
	try {
		resp = await jellyfinRequest<unknown>(baseUrl, "Users/Me", apiKey);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (
			message.startsWith("jellyfin_http_400") ||
			message.startsWith("jellyfin_http_404")
		) {
			return;
		}
		throw error;
	}
	if (resp === null || typeof resp !== "object") {
		return;
	}
	const user = resp as Record<string, unknown>;
	return userHasId(user) ? user.Id : undefined;
}

/**
 * Resolve the user ID to collect as, most helpful first:
 *   (a) owner-supplied id/username, matched against the Users list
 *   (b) Users/Me, if it returns a concrete user (rare for a server-level key)
 *   (c) the Users list, if it has exactly one user — unambiguous
 *   (d) otherwise fail honestly, naming a sample of users and the field to set
 *
 * Never fabricates an ID: any path that can't produce a confirmed real user
 * ID fails the run carrying that real reason — a placeholder ID would make
 * every downstream Users/{id}/Views and Users/{id}/Items call 400, replacing
 * the true cause (auth shape, unsupported endpoint, malformed response, no
 * matching user) with a misleading generic error from a fabricated identity.
 */
async function resolveUserId(
	baseUrl: string,
	apiKey: string,
	ownerSuppliedUserId?: string,
): Promise<string> {
	const usersResp = await jellyfinRequest<unknown>(baseUrl, "Users", apiKey);
	if (!Array.isArray(usersResp)) {
		throw new Error(
			"jellyfin_users_response_malformed: Users response was not an array",
		);
	}
	const users = usersResp as Record<string, unknown>[];

	if (ownerSuppliedUserId) {
		return resolveOwnerSuppliedUserId(ownerSuppliedUserId, users);
	}

	const meUserId = await tryUsersMe(baseUrl, apiKey);
	if (meUserId !== undefined) {
		return meUserId;
	}

	return pickUserId(users);
}

async function fetchLibraries(
	conn: JellyfinConn,
): Promise<Record<string, unknown>[]> {
	const viewsResp = await jellyfinRequest<{ Items: unknown[] }>(
		conn.baseUrl,
		`Users/${conn.userId}/Views`,
		conn.apiKey,
		conn.reauth,
	);
	const validatedViews = validateViewsResponse(viewsResp);
	return validatedViews.Items as Record<string, unknown>[];
}

async function collectLibraries(
	views: readonly Record<string, unknown>[],
	ctx: Pick<
		CollectContext,
		"collectionMode" | "emit" | "emitRecord" | "isRecordSelected" | "progress" | "state"
	>,
	now: string,
): Promise<void> {
	const { state, emitRecord, emit, isRecordSelected, progress } = ctx;

	const libraryCursor = openLibraryCursor(state, ctx.collectionMode);

	for (const view of views) {
		const rec = libraryRecord(view);
		// The runtime withholds a library the grant leaves out. Do not fingerprint
		// it, or a later sync that includes it would skip it as already sent.
		const selected = isRecordSelected?.("libraries", rec) ?? true;
		if (!selected || libraryCursor.shouldEmit(rec)) {
			await emitRecord("libraries", rec);
		}
	}

	libraryCursor.dropUnseenIds();
	if (!state.libraries || typeof state.libraries !== "object") {
		state.libraries = {};
	}
	(state.libraries as Record<string, unknown>).fetched_at = now;
	(state.libraries as Record<string, unknown>).fingerprints =
		libraryCursor.toState();

	await emit({ type: "STATE", stream: "libraries", cursor: state.libraries });
	// Declare coverage: `views.length` is the enumerated boundary size, measured at
	// the Jellyfin Views API. Every enumerated library is either emitted or suppressed
	// as unchanged (unchanged via fingerprint), so covered === considered.
	await emit(buildFullScanCoverageMessage("libraries", views.length));
	await progress(`Fetched ${views.length} libraries`, {
		stream: "libraries",
		count: views.length,
	});
}

/**
 * Paginate every item in a single library (Recursive=true, 500/page). There is
 * no cap on the number of pages: a library is as long as its first page says.
 * The first page's `TotalRecordCount` is this run's bound, so a library that
 * keeps growing while it is read still ends; the growth is reported as
 * incomplete and the next run picks it up. A page whose items were all seen
 * earlier in this listing (an A/B cycle) and a lower total (a delete could
 * hide an unread item) also end incomplete. An empty nonfinal page and a
 * malformed total fail the run; an identical consecutive page ends incomplete.
 * `emittedItems` is shared across libraries so an item two libraries or views
 * both return keeps the first accepted record, with missing fields filled
 * from the later view; it still counts toward each library's
 * reported total.
 */
type LibraryPageReader = (libraryId: string, startIndex: number, pageSize: number) => Promise<unknown>;

async function readItemsPage(conn: JellyfinConn, libraryId: string, startIndex: number, pageSize: number): Promise<unknown> {
	const itemsPath = `Users/${conn.userId}/Items?ParentId=${libraryId}&Recursive=true&Fields=ParentId,Genres,ProviderIds&StartIndex=${startIndex}&Limit=${pageSize}`;
	return jellyfinRequest<{ Items: unknown[]; TotalRecordCount?: unknown }>(conn.baseUrl, itemsPath, conn.apiKey, conn.reauth);
}

async function collectItemsForLibrary(
	readPage: LibraryPageReader,
	libraryId: string,
	ctx: Pick<CollectContext, "emitRecord" | "isRecordSelected">,
	emittedItems: Map<string, RecordData | null>,
): Promise<{
	considered: number;
	covered: number;
	unreadablePlaybackTimes: number;
	endedIncomplete: boolean;
	readFailure?: Error;
}> {
	const { emitRecord, isRecordSelected } = ctx;
	let startIndex = 0;
	const pageSize = 500;
	let hasMore = true;
	let pageCount = 0;
	let bound: number | undefined;
	// Report the largest inventory the server actually declared. Shrink may
	// shorten the walk but does not erase the unseen part of the original count;
	// growth shows the extra items that this bounded walk did not cover.
	let highestReportedTotal = 0;
	let endedIncomplete = false;
	let shrank = false;
	const seenInListing = new Set<string>();
	let lastPageFingerprint: string | undefined; // Full ordered-ID fingerprint of the previous page
	// Repeated IDs can be emitted safely under stable IDs, but they cannot
	// cover two distinct positions in the source's inventory.
	const coveredIds = new Set<string>();
	let unreadablePlaybackTimes = 0;
	let readFailure: Error | undefined;

	while (hasMore) {
		let itemsResp: unknown;
		try {
			itemsResp = await readPage(libraryId, startIndex, pageSize);
		} catch (error) {
			// Only an explicitly temporary source response is local to a
			// listing. Unknown errors, stop and authorization failures still
			// stop the run; the next library is not a recovery for those.
			if (!(error instanceof Error) ||
				!(/^(?:jellyfin_http_5\d\d|jellyfin_malformed_response:)/.test(error.message) ||
					(error instanceof RetryExhaustedError && /retryable status 5\d\d\b/i.test(error.message)))) throw error;
			readFailure = error;
			endedIncomplete = true;
			break;
		}
		const validatedItems = validateItemsResponse(itemsResp);

		// Validate TotalRecordCount: must exist and be finite nonnegative integer
		if (
			validatedItems.TotalRecordCount === undefined ||
			validatedItems.TotalRecordCount === null
		) {
			throw new Error(
				`jellyfin_total_record_count_missing: library ${libraryId} page ${pageCount}`,
			);
		}
		const totalCount = validateTotalRecordCount(
			validatedItems.TotalRecordCount,
		);
		bound ??= totalCount;
		highestReportedTotal = Math.max(highestReportedTotal, totalCount);
		if (totalCount > bound) {
			// Growth never extends the walk; the extra rows are for the next run.
			endedIncomplete = true;
		} else if (totalCount < bound) {
			// A lower total cannot prove the rest was read: deleting an item
			// already read moves an unread one behind the offset, and the replies
			// look the same as deleting an unread one. What was emitted stays;
			// this page is read, then the library ends incomplete with no
			// checkpoint and the next run reads it against a fresh total.
			bound = totalCount;
			shrank = true;
			endedIncomplete = true;
		}

		const pageItems = validatedItems.Items;

		// Detect actual repeated page: fingerprint the full ordered ID sequence,
		// not just the first item — two distinct pages that happen to share a
		// first item ID must not be misdetected as non-advancing.
		const currentPageFingerprint = pageFingerprint(pageItems);
		if (
			pageCount > 0 &&
			pageItems.length > 0 &&
			currentPageFingerprint === lastPageFingerprint
		) {
			// The same rows again cannot cover new positions: stop, retry later.
			endedIncomplete = true;
			break;
		}

		const pageIds = pageItems.map((item) => (item as { Id?: unknown }).Id);
		const cycled =
			pageItems.length > 0 &&
			pageIds.every((id) => typeof id === "string" && seenInListing.has(id));
		for (const id of pageIds) {
			if (typeof id === "string") {
				seenInListing.add(id);
			}
		}
		if (cycled) {
			endedIncomplete = true;
			break;
		}

		for (const item of pageItems) {
			const rec = itemRecord(item as Record<string, unknown>, libraryId);
			// A damaged field reads as null here and would replace the saved value,
			// so the item is not sent. One the record check refuses too goes on to
			// it below, which says what is wrong.
			const damaged =
				!JellyfinItemSchema.safeParse(item).success ||
				lostValue(item as Record<string, unknown>, rec);
			if (damaged && validateRecord("items", rec).ok) {
				continue;
			}
			const alreadyEmitted =
				typeof rec.id === "string" && emittedItems.has(rec.id);
			if (
				!alreadyEmitted &&
				(item.UserData as { LastPlayedDate?: unknown } | null | undefined)
					?.LastPlayedDate != null &&
				rec.last_played_date === null
			) {
				unreadablePlaybackTimes += 1;
			}
			// A refused row must not stop a usable later view from being saved.
			if (typeof rec.id !== "string" || rec.id.length === 0 || !validateRecord("items", rec).ok) {
				await emitRecord("items", rec);
				continue;
			}
			if (isRecordSelected?.("items", rec) === false) {
				// A grant may leave this view out but admit another view of the item.
				await emitRecord("items", rec);
				coveredIds.add(rec.id);
				continue;
			}
			if (alreadyEmitted) {
				const filled = fillMissingFields(emittedItems.get(rec.id) ?? null, rec);
				if (filled && validateRecord("items", filled).ok &&
					isRecordSelected?.("items", filled) !== false) {
					await emitRecord("items", filled);
					emittedItems.set(rec.id, hasMissingField(filled) ? filled : null);
				}
			} else {
				await emitRecord("items", rec);
				emittedItems.set(rec.id, hasMissingField(rec) ? rec : null);
			}
			coveredIds.add(rec.id);
		}

		lastPageFingerprint = currentPageFingerprint;

		if (shrank) {
			break;
		}
		if (pageItems.length === 0 && startIndex < bound) {
			// This library's failure: the others are still read.
			readFailure = new Error(
				`jellyfin_pagination_non_advancing: library ${libraryId} returned an empty nonfinal page at offset ${startIndex}`,
			);
			endedIncomplete = true;
			break;
		}
		startIndex += pageItems.length;
		hasMore = startIndex < bound;
		pageCount += 1;
	}

	// Covered records are measured within the walk's chosen boundary, not a
	// later reported expansion or entries that shifted past a shrink.
	return {
		considered: highestReportedTotal,
		covered: Math.min(coveredIds.size, bound ?? 0),
		unreadablePlaybackTimes,
		endedIncomplete,
		...(readFailure ? { readFailure } : {}),
	};
}

export async function collectItems(
	readPage: LibraryPageReader,
	views: readonly Record<string, unknown>[],
	ctx: Pick<CollectContext, "emit" | "emitRecord" | "isRecordSelected" | "progress" | "state">,
	now: string,
): Promise<void> {
	const { state, emit, progress } = ctx;

	const priorItems = state.items && typeof state.items === "object" ? state.items : {};
	const nextItems = { ...priorItems } as Record<string, Record<string, unknown>>;

	let totalItemsCovered = 0;
	let totalItemsConsidered = 0;
	let unreadablePlaybackTimes = 0;
	let anyEndedIncomplete = false;
	let firstReadFailure: Error | undefined;
	let readableLibraries = 0;
	// Keep only the first accepted row's missing fields open to later views.
	const emittedItems = new Map<string, RecordData | null>();

	// A fixed order, so an item two libraries disagree on is saved the same
	// way whichever order the server lists them in.
	const orderedViews = [...views].sort((a, b) =>
		String((a as Record<string, unknown>).Id ?? "").localeCompare(
			String((b as Record<string, unknown>).Id ?? ""),
		),
	);
	for (const view of orderedViews) {
		const libraryId = (view as Record<string, string>)?.Id;
		if (!libraryId) {
			continue;
		}

		await progress("Fetching items from library", { stream: "items" });
		const library = await collectItemsForLibrary(
			readPage,
			libraryId,
			ctx,
			emittedItems,
		);
		// Extra IDs from this library cannot cover positions in another library.
		totalItemsCovered += Math.min(library.covered, library.considered);
		totalItemsConsidered += library.considered;
		unreadablePlaybackTimes += library.unreadablePlaybackTimes;
		anyEndedIncomplete ||= library.endedIncomplete;

		if (library.readFailure) {
			firstReadFailure ??= library.readFailure;
		} else {
			readableLibraries++;
			if (!library.endedIncomplete && library.covered === library.considered) {
				nextItems[libraryId] = { last_fetched_at: now };
			}
		}
	}

	if (firstReadFailure && readableLibraries === 0) throw firstReadFailure;
	if (unreadablePlaybackTimes > 0) {
		await progress(
			`Jellyfin reported ${unreadablePlaybackTimes} unreadable playback timestamp(s); saved those dates as unknown`,
			{ stream: "items" },
		);
	}
	if (anyEndedIncomplete || totalItemsCovered < totalItemsConsidered) {
		await emit({
			type: "SKIP_RESULT",
			stream: "items",
			reason: "jellyfin_malformed_response",
			message:
				"Jellyfin changed its list or returned fewer readable items, so some items were not read.",
			recovery_hint: { action: "retry_by_runtime", retryable: true },
		});
	} else {
		state.items = nextItems;
		await emit({ type: "STATE", stream: "items", cursor: state.items });
	}
	// The denominator is the sum of each library's source-reported
	// `TotalRecordCount`, measured at the pagination site and independent of what
	// was emitted. `items` has no unchanged-suppression lane — every paged item is
	// emitted once, deduplicated across libraries and views. Coverage counts
	// distinct schema-valid IDs up to each library's reported total, so an item
	// a second view returns again still covers that view's total. A short
	// library keeps the stream partial.
	// A failed listing may have an unknown denominator. Do not assert
	// aggregate coverage from only the libraries we could read.
	if (!firstReadFailure) await emit(
		buildDetailCoverageMessage({
			stream: "items",
			stateStream: "items",
			requiredKeys: [],
			hydratedKeys: [],
			considered: totalItemsConsidered,
			covered: totalItemsCovered,
		}),
	);
	await progress(
		firstReadFailure
			? `Accounted for ${totalItemsCovered} items in readable pages; some library totals remain unknown`
			: `Accounted for ${totalItemsCovered} of ${totalItemsConsidered} reported items across all libraries`,
		{
			stream: "items",
			count: totalItemsCovered,
		},
	);
}

const REJECTED_CREDENTIAL_RECOVERY = {
	action: "refresh_credentials",
	retryable: false,
} as const;

function rejectedCredentialFailure(): Error {
	return createConnectorFailure(
		"jellyfin_auth_failed",
		"jellyfin_auth_failed",
		{
			retryable: false,
			recoveryHint: REJECTED_CREDENTIAL_RECOVERY,
		},
	);
}

/** Map a collect() failure to a SKIP_RESULT reason. */
function skipReasonFor(message: string): { reason: string; message: string } {
	if (message === "jellyfin_auth_failed") {
		return {
			reason: "jellyfin_auth_failed",
			message: "Jellyfin username/password or API key invalid",
		};
	}
	if (message === "jellyfin_missing_credentials") {
		return {
			reason: "jellyfin_missing_credentials",
			message:
				"Missing JELLYFIN_BASE_URL and either JELLYFIN_USERNAME+JELLYFIN_PASSWORD (recommended — works for " +
				"any account) or JELLYFIN_API_KEY (admin-only, advanced)",
		};
	}
	if (message.startsWith("jellyfin_authenticate_by_name_")) {
		return {
			reason: "jellyfin_auth_failed",
			message: `Jellyfin sign-in failed: ${message}`,
		};
	}
	if (message.startsWith("jellyfin_http_")) {
		return {
			reason: "jellyfin_http_error",
			message: `Jellyfin HTTP error: ${message}`,
		};
	}
	if (message.startsWith("jellyfin_malformed_response:")) {
		return {
			reason: "jellyfin_malformed_response",
			message: "Jellyfin returned an unreadable response. Try again.",
		};
	}
	return { reason: "jellyfin_error", message: `Jellyfin error: ${message}` };
}

async function emitErrorSkipResults(
	emit: CollectContext["emit"],
	streams: ReadonlySet<string>,
	error: unknown,
): Promise<void> {
	const message = error instanceof Error ? error.message : String(error);
	const { reason, message: skipMessage } = skipReasonFor(message);
	const recoveryHint =
		error instanceof Error
			? (
					error as Error & {
						recoveryHint?: { action: string; retryable?: boolean };
					}
				).recoveryHint
			: undefined;
	for (const stream of streams) {
		await emit({
			type: "SKIP_RESULT",
			stream,
			reason,
			message: skipMessage,
			...(reason === "jellyfin_malformed_response"
				? {
						recovery_hint: {
							action: "retry_by_runtime",
							retryable: true,
						} as const,
					}
				: recoveryHint === undefined
					? {}
					: { recovery_hint: recoveryHint }),
		});
	}
}

/**
 * Resolve which of the two credential paths to use and produce the
 * connection to collect with. Never fabricates a token or a user: an
 * incomplete primary-path pair (only one of username/password present) is
 * treated as absent rather than silently falling through to the api_key
 * path with half the intended credential ignored.
 *
 * PRIMARY (username + password present): AuthenticateByName. The response
 * carries both the access token and User.Id, so userId comes free — the
 * owner never supplies one for this path.
 *
 * SECONDARY/ADVANCED (api_key present, primary absent): the original
 * server-level API key path. Since an API key does not identify a user,
 * resolveUserId still runs its owner-supplied-id / Users-Me / single-user
 * resolution chain, and fails honestly (pointing at the primary path as the
 * remedy) when the server has more than one user and none of those signals
 * resolve.
 */
async function resolveConnection(
	baseUrl: string,
	username: string | undefined,
	password: string | undefined,
	apiKey: string | undefined,
	ownerSuppliedUserId: string | undefined,
	progress: CollectContext["progress"],
	repairBudget: ReturnType<typeof createRepairBudget>,
): Promise<JellyfinConn> {
	if (username && password) {
		await progress("Signing in to Jellyfin with username and password");
		const deviceId = deriveStableDeviceId(`${baseUrl} ${username}`);
		// The POST below sends Username/Pw over the wire the instant fetch() is
		// called — once connected, a transport fault (e.g. ECONNRESET) can't be told apart
		// from "reached the server". This is the run's FIRST auth attempt: no
		// budget/flag exists yet to stop a fresh process from redispatching and
		// resending the identical stored password (mode 1). Force non-retryable
		// regardless of message text, exactly like every browser connector's
		// onCredentialSubmit marker — do NOT wrap the mid-run `reauth` call below,
		// which is already bounded by `repairBudget` (mode 2, untouched).
		// The one exception is a server that could not be reached at all: without
		// a connection the password was never sent, so the next sync may try again.
		let accessToken: string;
		let userId: string;
		try {
			({ accessToken, userId } = await authenticateByName(
				baseUrl,
				username,
				password,
				deviceId,
			));
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			const recoveryHint =
				err instanceof Error
					? (
							err as Error & {
								recoveryHint?: { action: string; retryable?: boolean };
							}
						).recoveryHint
					: undefined;
			throw createConnectorFailure(
				"jellyfin_session_failed",
				`jellyfin_session_failed: ${message}`,
				{
					cause: err,
					retryable: neverConnected(err),
					...(recoveryHint === undefined ? {} : { recoveryHint }),
				},
			);
		}
		await progress("Signed in to Jellyfin");

		const conn: JellyfinConn = { baseUrl, apiKey: accessToken, userId };
		// `repairBudget` is shared across both streams and, within `items`, every
		// library and page (see `collect`) — a token the server revokes again
		// shortly after each self-heal must not drive one automated
		// AuthenticateByName login per 401 across a whole catalog. Once spent,
		// every later 401/403 gets `undefined` back, same as the API-key path's
		// "no self-heal available".
		conn.reauth = async () => {
			if (!repairBudget.tryConsume()) {
				return;
			}
			const refreshed = await authenticateByName(
				baseUrl,
				username,
				password,
				deviceId,
			);
			conn.apiKey = refreshed.accessToken;
			return refreshed.accessToken;
		};
		return conn;
	}

	if (apiKey) {
		await progress("Probing Jellyfin server");
		const sysInfo = await jellyfinRequest(baseUrl, "System/Info", apiKey);
		validateSystemInfo(sysInfo);
		await progress("Connected to Jellyfin server");

		const userId = await resolveUserId(baseUrl, apiKey, ownerSuppliedUserId);
		return { baseUrl, apiKey, userId };
	}

	throw new Error("jellyfin_missing_credentials");
}

async function collect(ctx: CollectContext): Promise<void> {
	const { credentials, requested, emit, progress } = ctx;

	const baseUrl =
		(credentials.base_url as string | undefined) ??
		process.env.JELLYFIN_BASE_URL;
	const username =
		(credentials.username as string | undefined) ??
		process.env.JELLYFIN_USERNAME;
	const password =
		(credentials.password as string | undefined) ??
		process.env.JELLYFIN_PASSWORD;
	const apiKey =
		(credentials.secret as string | undefined) ?? process.env.JELLYFIN_API_KEY;
	const ownerSuppliedUserId =
		(credentials.jellyfin_user_id as string | undefined) ??
		process.env.JELLYFIN_USER_ID;

	if (!(baseUrl && ((username && password) || apiKey))) {
		throw new Error("jellyfin_missing_credentials");
	}

	const now = nowIso();

	// Constructed once per run, before the first stream, so the reauth budget
	// it hands to `resolveConnection` is shared run-wide rather than reset per
	// stream/library/page.
	const repairBudget = createRepairBudget();
	const remaining = new Set(
		["libraries", "items"].filter((stream) => requested.has(stream)),
	);

	try {
		const conn = await resolveConnection(
			baseUrl,
			username,
			password,
			apiKey,
			ownerSuppliedUserId,
			progress,
			repairBudget,
		);

		if (remaining.size === 0) return;
		const firstStream = remaining.has("libraries") ? "libraries" : "items";
		await progress(`Fetching Jellyfin ${firstStream}`, { stream: firstStream });
		const views = await fetchLibraries(conn);
		if (remaining.has("libraries")) {
			await collectLibraries(views, ctx, now);
			remaining.delete("libraries");
		}
		if (remaining.has("items")) {
			if (firstStream !== "items") {
				await progress("Fetching Jellyfin items", { stream: "items" });
			}
			await collectItems(
				(libraryId, startIndex, pageSize) => readItemsPage(conn, libraryId, startIndex, pageSize),
				views, ctx, now,
			);
			remaining.delete("items");
		}
	} catch (error) {
		await emitErrorSkipResults(emit, remaining, error);
		throw error;
	}
}

/**
 * A stopped Jellyfin sync gives DataConnect a reason it knows (a recovery
 * hint) and one plain sentence. The thrown text goes to the run log. The
 * session wrapper's code (`jellyfin_session_failed`) carries no cause of its
 * own, so the cause inside its message decides.
 */
export const normalizeJellyfinTerminalError: NormalizeTerminalError =
	plainStops("jellyfin", [
		{
			hint: "refresh_credentials",
			match: /jellyfin_auth_failed/,
			sentence: "Jellyfin did not accept the sign-in, so sign in again.",
		},
		{
			hint: "manual_action_required",
			match:
				/jellyfin_missing_credentials|jellyfin_base_url_|jellyfin_ssrf_rejected_cross_origin|jellyfin_media_browser_device_id_empty|jellyfin_ambiguous_user|jellyfin_configured_user_not_found|jellyfin_no_users|jellyfin_user_id_missing/,
			sentence:
				"Check the Jellyfin server address and sign-in on this connection.",
		},
		{
			hint: "retry_by_runtime",
			match:
				/jellyfin_rate_limited|jellyfin_malformed_response|jellyfin_http_5\d\d|fetch failed|ECONN|ETIMEDOUT|retryable status \d+/i,
			sentence: "Jellyfin did not respond, and the next sync will try again.",
		},
		{
			hint: "retry_on_connector_upgrade",
			match:
				/jellyfin_response_too_large|_response_malformed|jellyfin_authenticate_by_name_no_access_token|jellyfin_total_record_count|jellyfin_pagination_non_advancing/,
			sentence: "Jellyfin sent an answer this connector cannot read.",
		},
	]);

if (isMainModule(import.meta.url)) {
	runConnector({
		name: "jellyfin",
		normalizeTerminalError: normalizeJellyfinTerminalError,
		collect,
		validateRecord,
		retryablePattern: JELLYFIN_RETRYABLE_PATTERN,
	});
}

// Offset-free Jellyfin ISO timestamps are treated as UTC, not the runner's local timezone.
function normalizeLastPlayedDate(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const parts =
		/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::(\d{2})(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/u.exec(
			raw.trim(),
		);
	if (!parts) return null;
	const [, minutes, seconds = "00", fraction = "", zone = "Z"] = parts;
	const clock = `${minutes}:${seconds}`;
	// Reject calendar normalization independently of the offset: Feb 30
	// and 24:00 must not silently turn into a different day.
	const wall = Date.parse(`${clock}Z`);
	if (
		!Number.isFinite(wall) ||
		new Date(wall).toISOString().slice(0, 19) !== clock
	)
		return null;
	const time = Date.parse(`${clock}${fraction}${zone}`);
	return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

export { collect, collectLibraries };
// Test-only exports (allow injection of config for testing without slow network calls)
export const __setMaxJsonBytes = (n: number) => {
	MAX_JSON_BYTES = n;
};
export {
	buildMediaBrowserAuthHeader,
	deriveStableDeviceId,
	normalizeReleaseDate,
	validateBaseUrl,
};
