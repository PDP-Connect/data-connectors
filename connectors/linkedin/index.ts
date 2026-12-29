#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP LinkedIn Connector
 *
 * Session-cookie only: no automated credential fill. LinkedIn is aggressively
 * anti-bot (manifest `bot_detection_sensitivity: "high"`), so this connector
 * proves an existing browser session and, when absent, navigates to LinkedIn
 * login before handing the page to the owner. The owner authenticates manually
 * in the connector's persistent browser profile; LinkedIn session readiness is
 * detected automatically before collection continues.
 *
 * All Voyager calls run inside the logged-in page context via
 * `page.evaluate(fetch)`, exactly as the legacy connector did — Voyager
 * requires the session cookie + CSRF token pair that only exists in that
 * context, and has no public CORS allowance.
 * An unauthenticated reachability probe cannot exercise this collection path:
 * Voyager requires an owner-authenticated browser session.
 *
 * Streams (D7 — capability-map.json `linkedin`):
 *   profile      /voyager/api/me + dash/profiles (FullProfileWithEntities)
 *   experience   dash/profiles profilePositionGroups (D3: one record per role)
 *   education    dash/profiles profileEducations
 *   skills       dash/profiles profileSkills
 *   languages    dash/profiles profileLanguages (D7: new stream)
 *   connections  relationships/dash/connections + batch dash/profiles resolve
 *                (D7: new stream)
 *
 * Ground truth: connectors/linkedin/linkedin-playwright.js (legacy). Field
 * mapping and dual timePeriod/dateRange date handling ported to parsers.ts;
 * see that file's header for the decoration-version fallback chain.
 *
 * Tested surfaces (as of 2026-09-22, one live run + one incremental re-run):
 *   - One personal US/EN account, all six streams requested. 353 connections
 *     (complete, non-truncated), 6 experience positions, 1 education entry,
 *     16 skills, 1 language. `FullProfileWithEntities-93` resolved on the
 *     FIRST attempt every time observed — the `-109`/basic fallbacks in
 *     `PROFILE_DECORATION_IDS` have never been exercised against a real
 *     response; they remain untested.
 *
 * Known untested:
 *   - Any account where `-93` 404s/reshapes and a fallback decoration id is
 *     actually needed.
 *   - Non-US / non-EN locales, business/Premium accounts, accounts with
 *     >2000 connections (the CONNECTIONS_MAX truncation path), accounts
 *     with categorized (non-flat) `profileSkills`, accounts with a
 *     `profileEducations[].grade` value set.
 *
 * CHANGES
 *   v0.3.46 (2026-11-18) - a full decoration that leaves out `summary` or
 *     `industry` (a member with no About text or no industry) yields empty
 *     fields, not a withheld profile row. Prod 2026-11-05..18: 203 of about
 *     250 collected runs withheld the profile for it, and a profile-only
 *     request failed outright.
 *   v0.3.3 (2026-09-24) — detect LinkedIn readiness during sign-in and
 *     continue collection automatically after `/voyager/api/me` succeeds.
 *   v0.3.2 (2026-09-24) — navigate to LinkedIn login before the manual
 *     owner handoff when the profile has no live Voyager session, then verify
 *     `/voyager/api/me` after the handoff before collection starts.
 *   v0.3.1 (2026-09-22) — live-verified against one real account; fixed two
 *     real-shape bugs the first pass got wrong from legacy-code inference
 *     alone: `profile.industry` reads Voyager's `industry.name` object (not
 *     a bare `industryName` string, which never exists), and
 *     `experience.employment_type` reads the real `employmentType.name`
 *     field instead of a hardcoded `null`. Also fixed `profile.connection_count`
 *     to never report a truncated (partial) connections count as if it were
 *     the true total — `paging.total` was never observed on any real
 *     connections-listing response, contradicting the field this and the
 *     legacy connector both assumed.
 *   v0.2.0 (2026-09-22) — real Voyager extraction wired (profile, experience,
 *     education, skills, languages, connections); replaces the
 *     linkedin_voyager_wiring_pending scaffold.
 *   v0.1.0 — browser scaffold: session probe only, unconditional SKIP_RESULT.
 */

import { isMainModule } from "@pdpp/connector-protocol";
import type { Page } from "playwright";
import { manualBrowserLogin } from "../../packages/polyfill-connectors/src/browser-handoff.ts";
import {
	type BrowserCollectContext,
	buildDetailCoverageMessage,
	createConnectorFailure,
	type EmittedMessage,
	type EnsureSessionArgs,
	type ProbeSessionArgs,
	type ProgressExtra,
	politeDelay,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import type { CaptureSession } from "../../packages/polyfill-connectors/src/fixture-capture.ts";
import {
	type FieldRead,
	firstOf,
	isRecord,
	read,
	type StreamRows,
	textAt,
	unavailable,
} from "./field-read.ts";
import {
	buildConnectionRows,
	buildEducationRows,
	buildExperienceRows,
	buildLanguageRows,
	buildProfileRows,
	buildSkillRows,
	collectionAt,
	connectionEnrichmentHasMalformedFields,
	connectionEnrichmentIsReadable,
	type DashProfileSource,
	firstPageAt,
	pageElementsAt,
} from "./parsers.ts";
import { connectionEvidence, profileEvidence, sectionEvidence, summaryEvidence } from "./evidence.ts";
import { validateRecord } from "./schemas.ts";
import type {
	VoyagerConnectionElement,
	VoyagerConnectionsResponse,
	VoyagerDashProfilesResponse,
	VoyagerMeResponse,
	VoyagerProfileElement,
	VoyagerProfilesByIdResponse,
	VoyagerResolvedProfile,
} from "./types.ts";

const LINKEDIN_FEED_URL = "https://www.linkedin.com/feed/";
const LINKEDIN_LOGIN_URL = "https://www.linkedin.com/login";
const SESSION_COOKIE = /li_at|JSESSIONID/;
/** Where LinkedIn sends a browser it does not accept: sign-in, sign-up wall
 *  or security check. */
const SIGN_IN_PATH = /^\/(?:login|uas|authwall|checkpoint)(?:\/|$)/u;
/** Failures of the sign-in step that a later run can get past by itself. */
export const LINKEDIN_RETRYABLE_PATTERN =
	/linkedin_unavailable|linkedin_login_page_unreachable|ECONN|ETIMEDOUT|timeout/i;
const CONNECTIONS_PAGE_SIZE = 40;
// LinkedIn caps first-degree connections at 30,000; still read the empty boundary.
const CONNECTIONS_MAX = 30_000;
const RESOLVE_BATCH_SIZE = 20;
const PAGE_DELAY_MS = 500;

// Decoration id fallback chain, in the order the legacy connector observed
// them working. LinkedIn has shipped multiple `FullProfileWithEntities`
// decoration versions; a stale pinned version 404s. Falling back to the
// undecorated basic-profile endpoint always returns SOMETHING (no
// experience/education/skills/languages, but a real profile record) rather
// than failing the whole run.
const PROFILE_DECORATION_IDS = [
	"com.linkedin.voyager.dash.deco.identity.profile.FullProfileWithEntities-93",
	"com.linkedin.voyager.dash.deco.identity.profile.FullProfileWithEntities-109",
];

/** Why a Voyager read failed, as a closed set. A thrown message or a response
 *  body can quote private text, so only these classes leave the page. */
type VoyagerReadCause = `http_${number}` | "malformed_json_body" | "transport_failed";

/** Tries of one read, the first included. */
const READ_ATTEMPTS = 3;
/** LinkedIn may ask for a longer wait; the read then fails for this run. */
const MAX_RETRY_WAIT_MS = 60_000;
/** One request may take this long. It ends before the phone's own 30 s limit
 *  on a page call, which would throw instead of answering. */
const REQUEST_LIMIT_MS = 25_000;
/** The phone lost a page call: the page went away, or never answered. */
const LOST_PAGE_CALL = /^PageShim (?:bridge call evaluate timed out|evaluation (?:returned an invalid transfer marker|transfer failed))/u;
/** Pages that stayed lost after every try of one read. */
const lostPages = new WeakSet<Page>();

type PageVoyagerResult =
	| { _error: VoyagerReadCause; _retryAfter?: string | null }
	| { _body: unknown; _status: number };

// JSON can contain any string key, including _error and recognized cause names.
// Only envelopes created here carry this process-local, non-JSON brand.
const VOYAGER_FAILURE = Symbol("voyager_failure");
type VoyagerFailure = {
	[VOYAGER_FAILURE]: true;
	_error: VoyagerReadCause;
	/** The wait LinkedIn asked for, as its header states it. */
	_retryAfter?: string | null;
};
type VoyagerJsonResult<T> = VoyagerFailure | (T & { [VOYAGER_FAILURE]?: never });

function isVoyagerReadCause(value: unknown): value is VoyagerReadCause {
	return value === "malformed_json_body" || value === "transport_failed" ||
		(typeof value === "string" && /^http_[0-9]{1,3}$/u.test(value));
}

function voyagerFailure(cause: unknown): VoyagerFailure {
	return {
		[VOYAGER_FAILURE]: true,
		_error: isVoyagerReadCause(cause) ? cause : "transport_failed",
	};
}

/** Fetch a Voyager endpoint from inside the logged-in page context. Voyager
 *  has no public CORS allowance, so this must run via `page.evaluate` on a
 *  page already navigated to linkedin.com — never a cross-origin `fetch`
 *  from the connector process.
 *
 *  `capture`/`label` are optional (null unless `PDPP_CAPTURE_FIXTURES=1`):
 *  when present, the raw parsed response is written to
 *  `fixtures/linkedin/raw/<runId>/http/<nnnn>-<label>.json` so a live run
 *  can prove the real Voyager response shape against `types.ts`/`parsers.ts`
 *  inference, per docs/reference/connector-authoring-guide.md §9.1. */
async function voyagerFetch<T>(
	page: Page,
	endpoint: string,
	capture?: CaptureSession | null,
	label?: string,
): Promise<VoyagerJsonResult<T>> {
	const result = await page.evaluate(
		async ({ path, limitMs }): Promise<PageVoyagerResult> => {
			try {
				const csrfMatch = document.cookie.match(/JSESSIONID="?([^";]+)/);
				const csrfToken = csrfMatch ? csrfMatch[1] : "";
				const resp = await fetch(path, {
					credentials: "include",
					headers: { "csrf-token": csrfToken ?? "" },
					signal: AbortSignal.timeout?.(limitMs),
				});
				if (!resp.ok) {
					return {
						_error: `http_${resp.status}`,
						_retryAfter: resp.headers.get("retry-after"),
					};
				}
				return { _body: await resp.json(), _status: resp.status };
			} catch (err) {
				// Classes only: a parse or transport error's message can quote the
				// response body or the host.
				return {
					_error: err instanceof SyntaxError ? "malformed_json_body" : "transport_failed",
				};
			}
		},
		{ path: endpoint, limitMs: REQUEST_LIMIT_MS },
	);
	if ("_error" in result) {
		return { ...voyagerFailure(result._error), _retryAfter: result._retryAfter ?? null };
	}
	capture?.captureHttp(label ?? endpoint, result._body, {
		endpoint,
		status: result._status,
	});
	if (
		typeof result._body !== "object" ||
		result._body === null ||
		Array.isArray(result._body)
	) {
		return voyagerFailure("malformed_json_body");
	}
	return result._body as T & { [VOYAGER_FAILURE]?: never };
}

function isFetchError<T>(
	result: VoyagerJsonResult<T>,
): result is VoyagerFailure {
	return (
		typeof result === "object" &&
		result !== null &&
		result[VOYAGER_FAILURE] === true &&
		isVoyagerReadCause(result._error)
	);
}

/** How long to wait before the next try, or null when there must be none. A
 *  rejected sign-in, a missing page and LinkedIn's own refusal (999) are
 *  answers, not hiccups. */
function retryWaitMs(failure: VoyagerFailure, attempt: number): number | null {
	const temporary = /^(?:transport_failed|http_429|http_5\d\d)$/u.test(failure._error);
	if (!temporary || attempt >= READ_ATTEMPTS) return null;
	const usual = 1000 * 2 ** (attempt - 1);
	const told = failure._retryAfter?.trim();
	if (!told) return usual;
	const ms = /^\d+$/u.test(told) ? Number(told) * 1000 : Date.parse(told) - Date.now();
	if (Number.isNaN(ms)) return usual;
	return ms <= MAX_RETRY_WAIT_MS ? Math.max(0, ms) : null;
}

/** `voyagerFetch`, repeated when a dropped connection, a rate limit or a server
 *  error stopped it: one such answer must not cost the rest of a long walk. */
async function voyagerRead<T>(
	...args: Parameters<typeof voyagerFetch>
): Promise<VoyagerJsonResult<T>> {
	const [page] = args;
	for (let attempt = 1; ; attempt += 1) {
		const { result, lost } = await fetchOrLostPage<T>(...args);
		const waitMs = isFetchError(result) ? retryWaitMs(result, attempt) : null;
		if (waitMs === null) {
			if (lost) lostPages.add(page);
			return result;
		}
		await politeDelay(waitMs);
		// The page may be blank or somewhere else now; read on from a fresh one.
		if (lost) await page.goto(LINKEDIN_FEED_URL, { timeout: 30_000, waitUntil: "domcontentloaded" }).catch(() => undefined);
	}
}

/** `voyagerFetch`, with a page call the phone lost as a failed read. Thrown, it
 *  would end the run and drop everything read so far. */
async function fetchOrLostPage<T>(
	...args: Parameters<typeof voyagerFetch>
): Promise<{ result: VoyagerJsonResult<T>; lost: boolean }> {
	if (lostPages.has(args[0])) return { result: voyagerFailure("transport_failed"), lost: true };
	try {
		return { result: await voyagerFetch<T>(...args), lost: false };
	} catch (err) {
		if (!(err instanceof Error && LOST_PAGE_CALL.test(err.message))) throw err;
		return { result: voyagerFailure("transport_failed"), lost: true };
	}
}

/** One try, as each member of a batch gets; a lost page is still reopened. */
async function voyagerReadSingle<T>(
	...args: Parameters<typeof voyagerFetch>
): Promise<VoyagerJsonResult<T>> {
	const { result, lost } = await fetchOrLostPage<T>(...args);
	return lost ? voyagerRead<T>(...args) : result;
}

interface DashProfileResult {
	profile: VoyagerProfileElement | null;
	source: DashProfileSource;
	failure?: VoyagerReadCause;
}

function hasRecognizedProfileField(profile: Record<string, unknown>): boolean {
	return [
		"firstName",
		"geoLocation",
		"headline",
		"industry",
		"lastName",
		"location",
		"profileEducations",
		"profileLanguages",
		"profilePicture",
		"profilePositionGroups",
		"profileSkills",
		"publicIdentifier",
		"summary",
	].some((key) => Object.hasOwn(profile, key));
}

/** Session liveness while the owner signs in: an authenticated
 *  `/voyager/api/me` call succeeds. */
async function checkApiAuth(
	page: Page,
	capture?: CaptureSession | null,
): Promise<boolean> {
	const result = await voyagerFetch<VoyagerMeResponse>(
		page,
		"/voyager/api/me",
		capture,
		"me",
	);
	return !isFetchError(result);
}

type SavedSession =
	| { state: "live"; me: VoyagerMeResponse }
	| { state: "signed_out" }
	| { state: "unavailable"; cause: VoyagerReadCause };

/** Whether the saved sign-in still works. It is over only when LinkedIn says
 *  so: 401, 403, a redirect to a sign-in page, or a redirect loop. A rate
 *  limit, a server error or a lost connection says nothing about it. */
async function readSavedSession(
	page: Page,
	capture?: CaptureSession | null,
): Promise<SavedSession> {
	let redirectLoop = false;
	await page
		.goto(LINKEDIN_FEED_URL, {
			timeout: 30_000,
			waitUntil: "domcontentloaded",
		})
		.catch((err: unknown): undefined => {
			redirectLoop = String(err).includes("ERR_TOO_MANY_REDIRECTS");
		});
	await politeDelay(1500);
	const me = await voyagerRead<VoyagerMeResponse>(
		page,
		"/voyager/api/me",
		capture,
		"me",
	);
	if (!isFetchError(me)) return { state: "live", me };
	if (redirectLoop || isRejectedSession(me._error)) return { state: "signed_out" };
	const path = await page
		.evaluate(() => location.pathname)
		.catch((): string => "");
	return SIGN_IN_PATH.test(path)
		? { state: "signed_out" }
		: { state: "unavailable", cause: me._error };
}

/** Fetch the full dash profile, trying each known decoration id in turn.
 *  A successful full decoration recovers earlier failures. A weaker basic
 *  fallback retains the failed decoration cause for unavailable sections. */
async function fetchDashProfile(
	page: Page,
	publicIdentifier: string,
	capture?: CaptureSession | null,
): Promise<DashProfileResult> {
	const publicIdStr = encodeURIComponent(publicIdentifier);
	let decorationFailure: VoyagerReadCause | undefined;
	for (const decorationId of PROFILE_DECORATION_IDS) {
		const result = await voyagerRead<VoyagerDashProfilesResponse>(
			page,
			`/voyager/api/identity/dash/profiles?q=memberIdentity&memberIdentity=${publicIdStr}&decorationId=${decorationId}`,
			capture,
			`dash-profile-${decorationId.split("-").pop()}`,
		);
		if (isFetchError(result) && isRejectedSession(result._error)) {
			return { profile: null, source: "unavailable", failure: result._error };
		}
		if (isFetchError(result)) decorationFailure = result._error;
		if (!isFetchError(result) && Array.isArray(result.elements)) {
			for (const candidate of result.elements) {
				if (isRecord(candidate) && hasRecognizedProfileField(candidate)) {
					return {
						profile: candidate as VoyagerProfileElement,
						source: "decoration",
					};
				}
			}
		}
		await politeDelay(300);
	}
	const basic = await voyagerRead<VoyagerDashProfilesResponse>(
		page,
		`/voyager/api/identity/dash/profiles?q=memberIdentity&memberIdentity=${publicIdStr}`,
		capture,
		"dash-profile-basic",
	);
	if (!isFetchError(basic) && Array.isArray(basic.elements)) {
		const profile = basic.elements.find(isRecord);
		if (profile) {
			return { profile: profile as VoyagerProfileElement, source: "basic",
				...(decorationFailure ? { failure: decorationFailure } : {}),
			};
		}
	}
	return { profile: null, source: "unavailable",
		...(isFetchError(basic) ? { failure: basic._error } : decorationFailure ? { failure: decorationFailure } : {}),
	};
}

const SKILLS_PAGE_SIZE = 20;
// Bound work even when the provider reports a nonsensical total or returns tiny pages.
const SKILLS_MAX_PAGES = 100;

interface SkillsWalk {
	/** Every skill, when the walk proved the whole list; otherwise absent. */
	elements?: unknown[];
	/** How the walk ended, as a closed set (never response text). */
	outcome: string;
}

/** Walk the owner's skills collection from offset 0 to its stated total.
 *  The decoration embeds only the first page of a long list (seen live: 20 of
 *  32). The walk is proof only if every page reports the same total, every
 *  skill URN is unique and bound to the owner's profile id, and the union is
 *  exactly that total; anything else leaves the first page as the result. */
async function walkProfileSkills(
	page: Page,
	profile: unknown,
	firstPage: readonly unknown[],
	capture?: CaptureSession | null,
): Promise<SkillsWalk> {
	if (!isRecord(profile) || typeof profile.entityUrn !== "string") return { outcome: "owner_urn_missing" };
	const profileId = /^urn:li:fsd_profile:([^:(),]+)$/u.exec(profile.entityUrn)?.[1];
	if (!profileId) return { outcome: "owner_urn_missing" };
	const ownedPrefix = `urn:li:fsd_skill:(${profileId},`;
	const owned = (value: string): boolean => value.startsWith(ownedPrefix) && value.endsWith(")") && value.length > ownedPrefix.length + 1;
	const urn = encodeURIComponent(profile.entityUrn);
	const seen = new Map<string, unknown>();
	let total: number | null = null;
	// Each page starts where the last one's rows ended: a server may return
	// fewer than asked for.
	let start = 0;
	for (let index = 0; index < SKILLS_MAX_PAGES; index += 1) {
		const result = await voyagerRead<Record<string, unknown>>(page,
			`/voyager/api/identity/dash/profileSkills?q=viewee&profileUrn=${urn}&start=${start}&count=${SKILLS_PAGE_SIZE}`,
			capture, `skills-page-${String(start).padStart(4, "0")}`);
		if (isFetchError(result)) return { outcome: `page_${result._error}` };
		const paging = isRecord(result.paging) ? result.paging : null;
		if (!Array.isArray(result.elements) || !paging || paging.start !== start) return { outcome: "page_malformed" };
		if (typeof paging.total !== "number" || !Number.isSafeInteger(paging.total) || paging.total < 0) return { outcome: "page_total_invalid" };
		if (total !== null && paging.total !== total) return { outcome: "total_changed" };
		total = paging.total;
		for (const element of result.elements) {
			if (!isRecord(element) || typeof element.entityUrn !== "string" || !owned(element.entityUrn)) return { outcome: "skill_not_owned" };
			// A walked skill must carry its own name: a projection without one
			// would withhold rows the first page already reads.
			if (typeof element.name !== "string" || element.name.trim() === "") return { outcome: "skill_name_missing" };
			if (seen.has(element.entityUrn)) return { outcome: "skill_duplicate" };
			seen.set(element.entityUrn, element);
		}
		start += result.elements.length;
		if (seen.size >= total || result.elements.length === 0) break;
		await politeDelay(PAGE_DELAY_MS);
	}
	if (total === null || seen.size !== total) return { outcome: "union_total_mismatch" };
	// The decoration's own entries win for the skills it already carried.
	for (const element of firstPage) {
		if (!isRecord(element) || typeof element.entityUrn !== "string" || !seen.has(element.entityUrn)) {
			return { outcome: "first_page_not_in_walk" };
		}
		seen.set(element.entityUrn, element);
	}
	return { elements: [...seen.values()], outcome: "proven" };
}

function isRejectedSession(error: string): boolean {
	return /^http_40[13]$/u.test(error);
}

interface ConnectionsResult {
	elements: VoyagerConnectionElement[];
	error?: string;
	observed: number;
	missingUrnCount: number;
	terminationReason:
		| "observed_end_unproven"
		| "continuation_advertised"
		| "page_error"
		| "malformed_page"
		| "repeated_page"
		| "page_budget";
	total: number | null;
}

/** Walk the owner's connections list and retain why the walk stopped.
 *  Empty/short pages and paging totals are observations, never inventory proof.
 *  Stable owner summaries, distinct emitted URNs, and an independent empty
 *  confirmation at the summary total are required by connectionEvidence. */
async function fetchConnections(
	page: Page,
	progress: (message: string, extra?: ProgressExtra) => Promise<void>,
	capture?: CaptureSession | null,
): Promise<ConnectionsResult> {
	const elements: VoyagerConnectionElement[] = [];
	const seenUrns = new Set<string>();
	const seenPageFingerprints = new Set<string>();
	let start = 0;
	let observed = 0;
	let missingUrnCount = 0;
	let total: number | null = null;
	let repeated = false;
	const finish = (
		terminationReason: ConnectionsResult["terminationReason"],
		error?: string,
	): ConnectionsResult => ({
		elements,
		observed,
		missingUrnCount,
		terminationReason,
		total,
		...(error ? { error } : {}),
	});

	while (start <= CONNECTIONS_MAX) {
		const result = await voyagerRead<VoyagerConnectionsResponse>(
			page,
			`/voyager/api/relationships/dash/connections?count=${CONNECTIONS_PAGE_SIZE}&q=search&sortType=RECENTLY_ADDED&start=${start}`,
			capture,
			`connections-page-${String(start).padStart(4, "0")}`,
		);
		if (isFetchError(result)) {
			return finish("page_error", result._error);
		}
		const paging = result.paging;
		if (paging !== undefined && !isRecord(paging)) {
			return finish("malformed_page");
		}
		const reportedStart = paging?.start;
		if (
			reportedStart !== undefined &&
			(!Number.isSafeInteger(reportedStart) || reportedStart !== start)
		) {
			return finish("malformed_page");
		}
		const reportedCount = paging?.count;
		if (
			reportedCount !== undefined &&
			(!Number.isSafeInteger(reportedCount) ||
				reportedCount < 0 ||
				reportedCount !== CONNECTIONS_PAGE_SIZE)
		) {
			return finish("malformed_page");
		}
		const reportedTotal = paging?.total;
		if (
			reportedTotal !== undefined &&
			(!Number.isSafeInteger(reportedTotal) || reportedTotal < 0)
		) {
			return finish("malformed_page");
		}
		if (
			total !== null &&
			reportedTotal !== undefined &&
			reportedTotal !== total
		) {
			return finish("malformed_page");
		}
		total = reportedTotal ?? total;
		if (!Array.isArray(result.elements)) {
			return finish("malformed_page");
		}
		const page_elements = result.elements;
		observed += page_elements.length;
		if (
			page_elements.length > CONNECTIONS_PAGE_SIZE ||
			page_elements.some((element) => !isRecord(element))
		) {
			return finish("malformed_page");
		}
		if (reportedCount !== undefined && page_elements.length > reportedCount) {
			return finish("malformed_page");
		}
		const continuationAdvertised =
			paging?.links !== undefined &&
			(!Array.isArray(paging.links) || paging.links.length > 0);
		if (page_elements.length === 0) {
			if (continuationAdvertised) return finish("continuation_advertised");
			if (repeated) return finish("repeated_page");
			return total === null || elements.length === total
				? finish("observed_end_unproven")
				: finish("malformed_page");
		}
		const fingerprint = JSON.stringify(
			page_elements.map((element) => [
				element.connectedMember,
				element.createdAt,
			]),
		);
		if (seenPageFingerprints.has(fingerprint)) {
			return finish("repeated_page");
		}
		seenPageFingerprints.add(fingerprint);
		let added = false;
		let missingUrn = false;
		for (const element of page_elements) {
			const urn = element.connectedMember;
			if (typeof urn !== "string" || urn.trim().length === 0) {
				missingUrnCount += 1;
				missingUrn = true;
				continue;
			}
			if (seenUrns.has(urn)) {
				repeated = true;
				continue;
			}
			seenUrns.add(urn);
			elements.push(element);
			added = true;
		}
		// Someone who connects during the walk moves every row down by one, so
		// the next page starts with a member already read. Read on; the walk
		// still ends as unproven.
		if (repeated && !added) return finish("repeated_page");
		if (missingUrn) return finish("malformed_page");
		await progress("Fetched LinkedIn connections page", {
			count: elements.length,
			stream: "connections",
			...(total === null ? {} : { total }),
		});
		if (continuationAdvertised) return finish("continuation_advertised");
		// Summaries and totals are proof inputs, never reasons to discard later rows.
		// Advance by observed rows so short pages also reach the source's empty end.
		start += page_elements.length;
		await politeDelay(PAGE_DELAY_MS);
	}

	return finish(start >= CONNECTIONS_MAX ? "page_budget" : "malformed_page");
}

/** Batch-resolve connection member URNs to profile summaries (name,
 *  headline, public identifier) via the same dash/profiles endpoint used
 *  for the owner's own profile. Failed batches receive singleton retries
 *  during the first two consecutive batch failures. An ordinary HTTP 400 batch
 *  with readable singleton results is not a failed group; only an explicit per-member
 *  404 is treated as permanent. Other unresolved enrichment withholds rows. */
async function resolveConnectionProfiles(
	page: Page,
	memberUrns: string[],
	progress: (message: string, extra?: ProgressExtra) => Promise<void>,
	capture?: CaptureSession | null,
): Promise<ConnectionProfileResolution> {
	const resolved = new Map<string, ResolvedConnectionProfile>();
	const malformedUrns = new Set<string>();
	const permanentlyMissingUrns = new Set<string>();
	let consecutiveFailures = 0;
	let batchIndex = 0;
	let singletonIndex = 0;
	const accept = (urn: string, value: unknown, requested: Set<string>) => {
		if (!requested.has(urn) || !isRecord(value)) return;
		const profileFields = [
			"firstName",
			"headline",
			"lastName",
			"occupation",
			"publicIdentifier",
		] as const;
		const presentFields = profileFields.filter((field) =>
			Object.hasOwn(value, field),
		);
		const malformed = connectionEnrichmentHasMalformedFields(value);
		if (malformed) malformedUrns.add(urn);
		if (presentFields.length === 0) return;
		const profile = value as VoyagerResolvedProfile;
		const complete = connectionEnrichmentIsReadable(value);
		const prior = resolved.get(urn);
		permanentlyMissingUrns.delete(urn);
		if (!prior || (!prior.complete && complete)) {
			resolved.set(urn, {
				profile,
				complete,
			});
		}
	};
	const acceptBatch = (
		value: VoyagerProfilesByIdResponse,
		requested: Set<string>,
	) => {
		if (isRecord(value.results)) {
			for (const [urn, profile] of Object.entries(value.results)) {
				accept(urn, profile, requested);
			}
		}
		if (isRecord(value.errors)) {
			for (const [urn, error] of Object.entries(value.errors)) {
				if (
					requested.has(urn) &&
					isRecord(error) &&
					error.status === 404 &&
					!resolved.get(urn)?.complete
				) {
					resolved.delete(urn);
					permanentlyMissingUrns.add(urn);
					malformedUrns.delete(urn);
				}
			}
		}
		for (const profile of Array.isArray(value.elements) ? value.elements : []) {
			if (!isRecord(profile)) continue;
			const urn = profile.entityUrn ?? profile.dashEntityUrn;
			if (typeof urn === "string") accept(urn, profile, requested);
		}
	};

	for (let i = 0; i < memberUrns.length; i += RESOLVE_BATCH_SIZE) {
		if (consecutiveFailures >= 5 || lostPages.has(page)) {
			break;
		}
		const batch = memberUrns.slice(i, i + RESOLVE_BATCH_SIZE);
		const requested = new Set(batch);
		const urnList = batch.map((u) => encodeURIComponent(u)).join(",");
		const result = await voyagerRead<VoyagerProfilesByIdResponse>(
			page,
			`/voyager/api/identity/dash/profiles?ids=List(${urnList})`,
			capture,
			`resolve-batch-${String(batchIndex).padStart(3, "0")}`,
		);
		batchIndex += 1;

		if (
			isFetchError(result) ||
			!(isRecord(result.results) || Array.isArray(result.elements) || isRecord(result.errors))
		) {
			consecutiveFailures += 1;
			// One by one helps when a member breaks the batch, not when nothing answers.
			const unanswered = isFetchError(result) && result._error === "transport_failed";
			if (consecutiveFailures <= 2 && !unanswered) {
				let ordinaryPartialBatch = isFetchError(result) && result._error === "http_400";
				let readableSingleton = false;
				for (const urn of batch) {
					const label = `resolve-single-${String(singletonIndex).padStart(3, "0")}`;
					singletonIndex += 1;
					const singleton = await voyagerReadSingle<VoyagerProfilesByIdResponse>(
						page,
						`/voyager/api/identity/dash/profiles?ids=List(${encodeURIComponent(urn)})`,
						capture,
						label,
					);
					if (
						!isFetchError(singleton) &&
						(isRecord(singleton.results) || Array.isArray(singleton.elements) || isRecord(singleton.errors))
					) {
						acceptBatch(singleton, new Set([urn]));
						if (resolved.get(urn)?.complete) readableSingleton = true;
						else ordinaryPartialBatch = false;
					} else if (!(isFetchError(singleton) && singleton._error === "http_400")) {
						ordinaryPartialBatch = false;
					}
					await politeDelay(PAGE_DELAY_MS);
				}
				if (ordinaryPartialBatch && readableSingleton) consecutiveFailures = 0;
			}
			await politeDelay(PAGE_DELAY_MS);
			continue;
		}
		consecutiveFailures = 0;
		acceptBatch(result, requested);
		for (const urn of batch) {
			if (resolved.get(urn)?.complete || permanentlyMissingUrns.has(urn)) continue;
			const singleton = await voyagerReadSingle<VoyagerProfilesByIdResponse>(
				page,
				`/voyager/api/identity/dash/profiles?ids=List(${encodeURIComponent(urn)})`,
				capture,
				`resolve-single-${String(singletonIndex).padStart(3, "0")}`,
			);
			singletonIndex += 1;
			if (
				!isFetchError(singleton) &&
				(isRecord(singleton.results) || Array.isArray(singleton.elements) || isRecord(singleton.errors))
			) {
				acceptBatch(singleton, new Set([urn]));
			}
			await politeDelay(PAGE_DELAY_MS);
		}

		await progress("Resolved LinkedIn connection profiles", {
			count: resolved.size,
			stream: "connections",
			total: memberUrns.length,
		});
		await politeDelay(PAGE_DELAY_MS);
	}

	return { profiles: resolved, permanentlyMissingUrns, malformedCount: malformedUrns.size };
}

interface ResolvedConnectionProfile {
	profile: VoyagerResolvedProfile;
	complete: boolean;
}

/** The members whose bare connection would only replace a fuller stored row:
 * the last complete read already sent each connection made before it. A host
 * that keeps only what a sync sends still gets every connection. */
function alreadyDelivered(
	ctx: Pick<BrowserCollectContext, "replacesLists" | "state">,
	gone: ReadonlySet<string>,
): (record: Record<string, unknown>) => boolean {
	const saved = ctx.state?.connections;
	const fullScan = isRecord(saved) ? Date.parse(String(saved.full_scan_at)) : Number.NaN;
	return (record) =>
		ctx.replacesLists !== true &&
		gone.has(String(record.id)) &&
		Date.parse(String(record.connected_at)) < fullScan;
}

interface ConnectionProfileResolution {
	permanentlyMissingUrns: Set<string>;
	profiles: Map<string, ResolvedConnectionProfile>;
	malformedCount: number;
}

/** Observational PageShim probe: no navigation or cookie-jar access.
 * Voyager reads the CSRF cookie inside the same-origin page. A successful
 * JSON response alone is not evidence of an authenticated owner. */
export async function probeLinkedInSession(page: Page): Promise<boolean> {
	try {
		const me = await voyagerFetch<VoyagerMeResponse>(page, "/voyager/api/me");
		if (isFetchError(me) || !isRecord(me.miniProfile)) return false;
		return profileEvidence(me, {
			entityUrn: me.miniProfile.dashEntityUrn,
			publicIdentifier: me.miniProfile.publicIdentifier,
		}) === undefined;
	} catch {
		return false;
	}
}

export async function hasLinkedInSessionCookie(
	context: ProbeSessionArgs["context"],
): Promise<boolean> {
	const cookies = await context.cookies("https://www.linkedin.com/");
	return cookies.some((c) => SESSION_COOKIE.test(c.name) && Boolean(c.value));
}

export async function ensureLinkedInSession(
	{
		assist,
		capture,
		completeAssistance,
		context,
		page,
		sendInteraction,
	}: Pick<
		EnsureSessionArgs,
		| "assist"
		| "capture"
		| "completeAssistance"
		| "context"
		| "page"
		| "sendInteraction"
	>,
	timeoutSeconds = 1800,
): Promise<void> {
	if (await hasLinkedInSessionCookie(context)) {
		const session = await readSavedSession(page, capture);
		if (session.state === "live") return;
		// A bare code: the runtime keeps it as the error code of this step.
		if (session.state === "unavailable") throw new Error("linkedin_unavailable");
	}

	try {
		await page.goto(LINKEDIN_LOGIN_URL, {
			timeout: 30_000,
			waitUntil: "domcontentloaded",
		});
	} catch (err) {
		throw new Error("linkedin_login_page_unreachable", { cause: err });
	}

	const ready = await manualBrowserLogin({
		assist,
		capture,
		completeAssistance,
		isProbeSuccessful: (ok) => ok === true,
		message:
			"Sign in to LinkedIn in the secure browser. The session is verified, then collection continues automatically.",
		page,
		probe: () => checkApiAuth(page, capture),
		readinessProbe: (readinessPage) => checkApiAuth(readinessPage, capture),
		readinessProbeOnHandoffPage: true,
		sendInteraction,
		timeoutSeconds,
	});
	if (!(ready && (await checkApiAuth(page, capture)))) {
		throw new Error(
			"linkedin_login_incomplete: no live Voyager session after owner handoff",
		);
	}
}

/** Keep desktop emission unchanged while using the canonical mobile gap code. */
export async function collectLinkedInPageShim(ctx: BrowserCollectContext): Promise<void> {
	await collectLinkedIn({
		...ctx,
		emit: (message) => ctx.emit(
			message.type === "SKIP_RESULT" && message.reason === "linkedin_enumeration_unproven"
				? {
					...message,
					reason: "inventory_not_proven_complete",
					diagnostics: {
						...(isRecord(message.diagnostics) ? message.diagnostics : {}),
						original_reason: message.reason,
					},
				}
				: message,
		),
	});
}

interface ProfileKey {
	id: string;
	member: string;
}

/** The id of the owner's profile row. It is the public identifier at the first
 *  complete read, and stays that when the member changes their profile URL: a
 *  row that never moves needs no delete, which a phone cannot do. Null when
 *  LinkedIn does not name the member; the saved id may be someone else's then. */
function profileKeyFor(me: unknown, publicIdentifier: string, state: unknown): ProfileKey | null {
	const member = textAt(me, ["miniProfile", "dashEntityUrn"]);
	if (member.kind !== "read" || member.value.length === 0) return null;
	const saved = isRecord(state) && isRecord(state.profile_key) ? state.profile_key : null;
	const id = saved?.member === member.value && typeof saved.id === "string" && saved.id.length > 0
		? saved.id
		: publicIdentifier;
	return { id, member: member.value };
}

export async function collectLinkedIn(
	ctx: BrowserCollectContext,
): Promise<void> {
	const { capture, emit, emitRecord, page, progress, requested } = ctx;

	const session = await readSavedSession(page, capture);
	if (session.state === "unavailable") {
		throw createConnectorFailure("linkedin_unavailable",
			`linkedin_unavailable: LinkedIn did not answer the first request (${session.cause}); try again later`,
			{ retryable: true, recoveryHint: { action: "retry_by_runtime", retryable: true } },
		);
	}
	if (session.state === "signed_out") {
		throw createConnectorFailure("linkedin_session_dead",
			"linkedin_session_dead: no live Voyager session (li_at/JSESSIONID cookie missing or expired); manual login required in the connector's browser profile",
			{ retryable: false, recoveryHint: { action: "manual_action_required", retryable: false } },
		);
	}

	await progress("Fetching LinkedIn profile", { stream: "profile" });
	const meResult = session.me;
	const publicIdentifier = firstOf(
		[
			textAt(meResult, ["miniProfile", "publicIdentifier"]),
			textAt(meResult, ["publicIdentifier"]),
		],
		"unavailable",
	);
	if (publicIdentifier.kind !== "read" || publicIdentifier.value.length === 0) {
		throw new Error(
			"linkedin_profile_fetch_failed: no publicIdentifier on /voyager/api/me response",
		);
	}

	const wantsProfileFields = requested.has("profile");
	const wantsConnections = requested.has("connections");
	const wantedSections = PROFILE_SECTIONS.filter((section) =>
		requested.has(section.stream),
	);

	let dashProfileResult: DashProfileResult = {
		profile: null,
		source: "unavailable",
	};
	if (wantsProfileFields || wantedSections.length > 0) {
		dashProfileResult = await fetchDashProfile(
			page,
			publicIdentifier.value,
			capture,
		);
	}
	const dashProfile = dashProfileResult.profile;
	if (dashProfileResult.failure && isRejectedSession(dashProfileResult.failure)) {
		throw createConnectorFailure("linkedin_session_dead", "linkedin_session_dead: LinkedIn rejected the profile read; manual login required in the connector's browser profile",
			{ retryable: false, recoveryHint: { action: "manual_action_required", retryable: false } });
	}

	// The profile count is the owner-bound source summary, independent of
	// connection enumeration or enrichment proof. Reuse the summary reads
	// for the connections stream without coupling profile emission to its walk.
	let connectionsResult: ConnectionsResult | null = null;
	let beforeSummary: ReturnType<typeof summaryEvidence> = { reason: "summary_request_failed" };
	let afterSummary: ReturnType<typeof summaryEvidence> = { reason: "summary_request_failed" };
	let confirmation: unknown = null;
	if (wantsProfileFields || wantsConnections) {
		beforeSummary = summaryEvidence(await voyagerRead(page,
			"/voyager/api/relationships/connectionsSummary/", capture, "connections-summary-before"), meResult);
		await progress("Fetching LinkedIn connections", { stream: "connections" });
		connectionsResult = await fetchConnections(page, progress, capture);
		if (beforeSummary.total !== undefined && beforeSummary.total <= CONNECTIONS_MAX) {
			confirmation = await voyagerRead(page,
				`/voyager/api/relationships/dash/connections?count=${CONNECTIONS_PAGE_SIZE}&q=search&sortType=RECENTLY_ADDED&start=${beforeSummary.total}`,
				capture, "connections-confirmation");
		}
		afterSummary = summaryEvidence(await voyagerRead(page,
			"/voyager/api/relationships/connectionsSummary/", capture, "connections-summary-after"), meResult);
	}
	// Preserve the observed distinct count when no owner-bound summary is usable.
	// This fallback is an observation, not evidence of a complete inventory.
	const walkedDistinctCount = connectionsResult?.elements.length ?? 0;
	const connectionCount: FieldRead<number> = read(beforeSummary.total ?? walkedDistinctCount);
	if (wantsProfileFields && beforeSummary.reason) {
		await progress(`LinkedIn profile connection_count=${walkedDistinctCount} (walked distinct fallback): ${beforeSummary.reason}`, {
			stream: "profile",
		});
	}
	const ownerEvidence = profileEvidence(meResult, dashProfile);

	const sink: StreamSink = {
		emit,
		emitRecord,
		progress,
		isRecordSelected: ctx.isRecordSelected,
		reportStreamFailure: ctx.reportStreamFailure,
	};

	if (wantsProfileFields) {
		const profileKey = profileKeyFor(meResult, publicIdentifier.value, ctx.state?.profile);
		await emitRows(
			sink,
			"profile",
			buildProfileRows({
				connectionCount,
				dash: dashProfile,
				dashSource: dashProfileResult.source,
				me: meResult,
				publicIdentifier: publicIdentifier.value,
				...(profileKey ? { savedId: profileKey.id } : {}),
			}),
			{
				enumerated: !ownerEvidence,
				diagnostics: { evidence_reason: ownerEvidence },
				gapReason:
					dashProfileResult.source === "unavailable"
						? "dashProfileUnavailable"
						: "profileFieldsUnavailable",
				...(dashProfileResult.failure ? { readFailure: "read_failed" as const } : {}),
				...(profileKey ? { position: { profile_key: profileKey } } : {}),
			},
		);
	}

	for (const section of wantedSections) {
		// Only a full decoration carries the profile sections; an empty list
		// from the basic fallback is not evidence of an empty section.
		let items =
			dashProfileResult.source === "decoration"
				? (section.stream === "skills" ? collectionAt : firstPageAt)(dashProfile, section.key)
				: unavailable("source_unavailable");
		// The profile decoration carries only the first page of a long list (seen:
		// 20 skills, 10 employers). Its rows are readable: they are upserted and
		// the stream reports the unproven enumeration, rather than dropping
		// every row. Only skills are read further.
		let walked: SkillsWalk | null = null;
		if (section.stream === "skills" && items.kind === "unavailable" && items.reason === "walk_unverified") {
			items = pageElementsAt(dashProfile, section.key);
			// The rest of the list, from LinkedIn's own skills collection. Proven
			// only when every page is owner-bound and the union matches its total.
			if (items.kind === "read" && !ownerEvidence) {
				walked = await walkProfileSkills(page, dashProfile, items.value, capture);
				if (walked.elements) items = read(walked.elements);
			}
		}
		if (items.kind !== "read") {
			await emitUnavailableSection(section.stream, sink, dashProfileResult.failure,
				items.kind === "unavailable" ? items.reason : undefined);
			continue;
		}
		const evidence = walked?.elements ? undefined : sectionEvidence(dashProfile, section.key);
		await emitRows(sink, section.stream, section.build(items.value), {
			enumerated: !ownerEvidence && !evidence,
			diagnostics: {
				evidence_reason: ownerEvidence ?? evidence,
				...(walked ? { skills_walk: walked.outcome } : {}),
			},
			gapReason: "profileSectionFieldsUnreadable",
		});
	}

	if (wantsConnections && connectionsResult) {
		const { elements, terminationReason } = connectionsResult;

		const memberUrns = elements
			.map((e) => e.connectedMember)
			.filter((u): u is string => typeof u === "string" && u.trim().length > 0);
		const resolution = await resolveConnectionProfiles(
			page,
			memberUrns,
			progress,
			capture,
		);
		const resolvedProfiles = resolution.profiles;
		const unresolved = memberUrns.filter(
			(urn) => !resolvedProfiles.get(urn)?.complete && !resolution.permanentlyMissingUrns.has(urn),
		).length;
		const omittedWithoutUrn = connectionsResult.missingUrnCount;
		if (omittedWithoutUrn > 0) {
			await progress(
				`LinkedIn connections omitted rows: missing_connected_member_urn=${omittedWithoutUrn}`,
				{
					stream: "connections",
					count: omittedWithoutUrn,
					total: elements.length,
				},
			);
		}
		if (unresolved > 0) {
			await progress(
				`LinkedIn connection enrichment unresolved: ${unresolved}`,
				{
					stream: "connections",
					count: unresolved,
					total: memberUrns.length,
				},
			);
		}
		if (resolution.malformedCount > 0) {
			await progress(
				`LinkedIn connection enrichment malformed: malformed_enrichment=${resolution.malformedCount}`,
				{
					stream: "connections",
					count: resolution.malformedCount,
					total: memberUrns.length,
				},
			);
		}
		const rows = buildConnectionRows(
			elements,
			(urn) => resolvedProfiles.get(urn)?.profile,
			(urn) => resolution.permanentlyMissingUrns.has(urn),
		);
		// Provider inventory proof includes readable rows the owner excluded.
		const emittedUrns = new Set(rows.records.map((row) => row.id));
		const withheldCount = elements.length - emittedUrns.size;
		const evidenceReason = withheldCount > 0 ? "linkedin_connection_enrichment_incomplete" :
			connectionEvidence({
				before: beforeSummary, after: afterSummary, distinctCount: emittedUrns.size,
				missingUrnCount: connectionsResult.missingUrnCount, terminationReason,
				pageTotal: connectionsResult.total, confirmation,
			});
		const connectionsComplete = !evidenceReason;
		// A failed connections page is a failed read: HTTP 401/403 means
		// LinkedIn rejected the session, anything else (429, 5xx, a thrown
		// fetch) means the read did not complete.
		const readFailure = connectionsComplete || terminationReason !== "page_error"
			? undefined
			: isRejectedSession(connectionsResult.error ?? "")
				? "session_rejected" as const
				: "read_failed" as const;
		await emitRows(
			sink,
			"connections",
			rows,
			{
				enumerated: connectionsComplete,
				...(readFailure === undefined ? {} : { readFailure }),
				gapReason: "connectionFieldsUnreadable",
				keepStored: alreadyDelivered(ctx, resolution.permanentlyMissingUrns),
				diagnostics: {
					evidence_reason: evidenceReason,
					withheld_count: withheldCount,
					distinct_emitted_count: emittedUrns.size,
					summary_before: beforeSummary.total,
					summary_after: afterSummary.total,
					termination_reason: terminationReason,
					observed_count: connectionsResult.observed,
					total: connectionsResult.total,
					missing_urn_count: connectionsResult.missingUrnCount,
					...(!connectionsComplete
						? {
							page_reason: terminationReason === "page_budget"
								? "older_connections_deferred_page_budget"
								: terminationReason === "continuation_advertised"
									? "linkedin_connections_continuation_advertised"
								: terminationReason === "page_error"
									? "linkedin_connections_page_failed"
									: "linkedin_connections_page_malformed",
						}
						: {}),
					...(connectionsResult.error ? { error: connectionsResult.error } : {}),
					unresolved_count: unresolved,
					malformed_count: resolution.malformedCount,
				},
			},
		);
	}
}

/** Profile sections read from the dash profile, one stream each. */
const PROFILE_SECTIONS: ReadonlyArray<{
	build: (items: readonly unknown[]) => StreamRows<Record<string, unknown>>;
	key: string;
	stream: string;
}> = [
	{
		build: buildExperienceRows,
		key: "profilePositionGroups",
		stream: "experience",
	},
	{ build: buildEducationRows, key: "profileEducations", stream: "education" },
	{ build: buildSkillRows, key: "profileSkills", stream: "skills" },
	{ build: buildLanguageRows, key: "profileLanguages", stream: "languages" },
];

interface StreamSink {
	isRecordSelected?: BrowserCollectContext["isRecordSelected"];
	emit: BrowserCollectContext["emit"];
	emitRecord: BrowserCollectContext["emitRecord"];
	progress: (message: string, extra?: ProgressExtra) => Promise<void>;
	reportStreamFailure?: BrowserCollectContext["reportStreamFailure"];
}

type RowGapReason =
	| "dashProfileUnavailable"
	| "profileFieldsUnavailable"
	| "profileSectionFieldsUnreadable"
	| "connectionFieldsUnreadable";

const ROW_GAP_REASON: Record<RowGapReason, string> = {
	dashProfileUnavailable: "linkedin_dash_profile_unavailable",
	profileFieldsUnavailable: "linkedin_profile_fields_unavailable",
	profileSectionFieldsUnreadable: "linkedin_fields_unreadable",
	connectionFieldsUnreadable: "linkedin_fields_unreadable",
};

/** Only provider-proved inventories with every row covered advance STATE.
 * Unproven streams retain readable upserts and one canonical retryable gap. */
async function emitRows(
	sink: StreamSink,
	stream: string,
	rows: StreamRows<Record<string, unknown>>,
	options: {
		diagnostics?: Record<string, unknown>;
		enumerated: boolean;
		gapReason: RowGapReason;
		/** The host already has this row, fuller than it can be read now. */
		keepStored?: (record: Record<string, unknown>) => boolean;
		/** Saved with the position of a complete read. */
		position?: Record<string, unknown>;
		/** The walk stopped because a request failed, not because the end was
		 *  unproven: a rejected session ends the run, any other failure is a
		 *  failed read of this stream. */
		readFailure?: "read_failed" | "session_rejected";
	},
): Promise<void> {
	const { gapReason } = options;
	await reportRowIssues(stream, rows, sink.progress);
	for (const record of rows.records) {
		if (options.keepStored?.(record)) continue;
		await sink.emitRecord(stream, record);
	}
	if (options.readFailure === "session_rejected") {
		throw createConnectorFailure("linkedin_session_dead",
			`linkedin_session_dead: LinkedIn rejected the session while reading ${stream}; manual login required in the connector's browser profile`,
			{ retryable: false, recoveryHint: { action: "manual_action_required", retryable: false } },
		);
	}
	const selectedCount = rows.records.filter((record) => sink.isRecordSelected?.(stream, record) ?? true).length;
	if (options.enumerated && rows.covered === rows.considered) {
		// The requested subset is complete, but cannot certify a global cursor.
		if (selectedCount !== rows.records.length) return;
		await sink.emit(coverageMessage(stream, rows.considered, rows.covered));
		await sink.emit({ type: "STATE", stream, cursor: { ...options.position, full_scan_at: new Date().toISOString() } });
		return;
	}
	if (rows.covered < rows.considered &&
		(stream !== "connections" || options.diagnostics?.missing_urn_count === 0)) {
		await sink.emit(coverageMessage(stream, rows.considered, rows.covered));
	}
	const diagnostics = {
		...(rows.covered < rows.considered
			? { source_reason: ROW_GAP_REASON[gapReason] }
			: {}),
		selected_count: selectedCount,
		considered: rows.considered,
		covered: rows.covered,
		omitted_rows: rows.omittedRows,
		unavailable_fields: rows.unavailableFields,
		...options.diagnostics,
	};
	const recoveryHint = { action: "retry_by_runtime", retryable: true };
	if (options.readFailure === "read_failed") {
		const message = `LinkedIn stopped returning ${stream} pages before the list ended; covered entries are upserted only`;
		if (sink.reportStreamFailure)
			await sink.reportStreamFailure(stream, message, { recoveryHint, diagnostics });
		else
			await sink.emit({ type: "SKIP_RESULT", stream, reason: "stream_collection_failed",
				recovery_hint: { action: "retry_by_runtime", retryable: true }, message, diagnostics });
		return;
	}
	await sink.emit({
		type: "SKIP_RESULT",
		stream,
		reason: "linkedin_enumeration_unproven",
		recovery_hint: recoveryHint,
		message: `LinkedIn ${stream} enumeration is unproven; covered entries are upserted only`,
		diagnostics,
	});
}

function coverageMessage(
	stream: string,
	considered: number,
	covered: number,
): EmittedMessage {
	return buildDetailCoverageMessage({
		stream,
		stateStream: stream,
		requiredKeys: [],
		hydratedKeys: [],
		considered,
		covered,
	});
}

async function emitUnavailableSection(
	stream: string,
	sink: StreamSink,
	failure?: VoyagerReadCause,
	/** Why the section could not be read (a closed set, never response text). */
	sectionRead?: string,
): Promise<void> {
	const diagnostics = {
		source_reason: "linkedin_profile_section_unavailable",
		...(sectionRead ? { section_read: sectionRead } : {}),
	};
	if (failure) {
		const message = `LinkedIn ${stream} read failed: ${failure}`;
		const recoveryHint = { action: "retry_by_runtime", retryable: true };
		if (sink.reportStreamFailure) await sink.reportStreamFailure(stream, message, { recoveryHint, retryable: true, diagnostics });
		else await sink.emit({ type: "SKIP_RESULT", stream, reason: "stream_collection_failed", message, recovery_hint: { action: "retry_by_runtime", retryable: true }, diagnostics });
		return;
	}
	await sink.emit({
		type: "SKIP_RESULT",
		stream,
		reason: "linkedin_enumeration_unproven",
		recovery_hint: { action: "retry_by_runtime", retryable: true },
		message: "LinkedIn enumeration is unproven; the profile section was unreadable",
		diagnostics,
	});
}

async function reportRowIssues(
	stream: string,
	rows: StreamRows<unknown>,
	progress: (message: string, extra?: ProgressExtra) => Promise<void>,
): Promise<void> {
	const omitted = Object.entries(rows.omittedRows);
	if (omitted.length > 0) {
		await progress(
			`LinkedIn ${stream} omitted rows: ${omitted.map(([reason, n]) => `${reason}=${n}`).join(",")}`,
			{ stream, count: omitted.reduce((sum, [, n]) => sum + n, 0) },
		);
	}
	const fields = Object.entries(rows.unavailableFields).flatMap(
		([field, reasons]) =>
			Object.entries(reasons).map(([reason, n]) => `${field}:${reason}=${n}`),
	);
	if (fields.length > 0) {
		await progress(`LinkedIn ${stream} omitted fields: ${fields.join(",")}`, {
			stream,
			count: rows.records.length,
		});
	}
}

if (isMainModule(import.meta.url)) {
	runConnector({
		browser: { profileName: "linkedin" },
		name: "linkedin",
		async ensureSession(args: EnsureSessionArgs): Promise<void> {
			await ensureLinkedInSession(args);
		},
		async probeSession({ context }: ProbeSessionArgs): Promise<boolean> {
			return hasLinkedInSessionCookie(context);
		},
		validateRecord,
		retryablePattern: LINKEDIN_RETRYABLE_PATTERN,
		async collect(ctx: BrowserCollectContext): Promise<void> {
			await collectLinkedIn(ctx);
		},
	});
}
