#!/usr/bin/env node

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP Venmo Connector (v0.2.0) — browser-session redesign
 *
 * Ground truth: /tmp/venmo-provider-path-audit-0810.md. The prior v0.1.0
 * design (password-grant + a per-run-random `device-id` over raw HTTP)
 * hit a live 403 — Venmo's device/session-trust anti-automation gate
 * rejecting a synthetic identity, a documented multi-year failure mode of
 * the unofficial `api.venmo.com` client ecosystem (github.com/mmohades/
 * Venmo issue #86). No retry, backoff, or device-id format change fixes
 * this; only a real, owner-authenticated session does.
 *
 * This redesign follows the same architecture already proven in this repo
 * by `reddit` (session-cookie JSON reads) and `amazon` (persistent
 * Patchright profile, one-time owner login, `ensureSession` automation):
 *
 *   - `browser: { profileName: "venmo" }` acquires an isolated, persistent
 *     Patchright profile. No custom User-Agent, no device fingerprinting —
 *     Patchright's stealth patches are what make the session credible.
 *   - `ensureSession` (src/auto-login/venmo.ts) probes/establishes a live
 *     venmo.com session: reused from the persistent profile when already
 *     live, credential-assisted when setup supplies credentials, or a
 *     `manual_action` browser handoff when they are not — the
 *     owner can always sign in by hand with nothing saved.
 *   - Once the session is live, every stream reads the SAME structured
 *     JSON endpoints the v0.1.0 connector used
 *     (`api.venmo.com/v1/{account,users/{id}/friends,stories/target-or-actor/{id}}`),
 *     but through `page.evaluate(fetch)` with `credentials: "include"` —
 *     the browser's own cookie jar authenticates the request, not a
 *     synthetic bearer token or device-id header. The existing
 *     parsers/schemas/cursor logic (parsers.ts, schemas.ts) is unchanged;
 *     only the transport and auth layer moved.
 *   - If a JSON endpoint ever stops responding under the session cookie
 *     (shape drift, endpoint retirement), the honest fallback is
 *     browser-visible data (DOM scrape) with the same evidence discipline
 *     as amazon/chase — not a silent re-add of a synthetic client.
 *     Nothing in this connector spoofs a User-Agent or device id; see
 *     docs/connector-authoring-guide.md §"Standard dependencies".
 *
 * Streams (unchanged from v0.1.0 — same vocabulary, same required set):
 *   - profile: the authenticated owner's own account (GET /account).
 *   - friends: the owner's Venmo friends list (GET /users/{id}/friends).
 *   - transactions: payments sent/requested/received visible to the owner
 *     (GET /stories/target-or-actor/{id}). Refunds/bank-transfers/top-ups/
 *     card authorizations/ATM withdrawals/disbursements share the same
 *     `/stories` feed but carry no `payment` object in the documented
 *     shape and are intentionally not modeled — see parsers.ts
 *     parseTransactionStory.
 *
 * Tested surfaces: fixture-driven only (pilot-fixture.test.ts,
 * parsers.test.ts, schemas.test.ts, integration.test.ts,
 * src/auto-login/venmo.test.ts). No live network call has proven this
 * redesign against a real account yet. The manifest lists it at Preview
 * (see public_listing.rationale) so the owner can opt in to perform that
 * first live run, matching the signal connector's precedent.
 *
 * CHANGES
 *   v0.2.0 (2026-08-10) — browser-session redesign; removed
 *     password-grant/device-id HTTP auth entirely.
 *   v0.1.0 — initial (unproven, never listed) password-grant connector.
 */

import { createHash } from "node:crypto";
import { isMainModule } from "@pdpp/connector-protocol";
import { redactTransportDetail } from "@pdpp/connector-protocol/http-retry";
import type { Page } from "playwright";
import {
	ensureVenmoOrigin,
	ensureVenmoSession,
} from "../../packages/polyfill-connectors/src/auto-login/venmo.ts";
import {
	type BrowserCollectContext,
	buildDetailCoverageMessage,
	politeDelay,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { openFingerprintCursor } from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import { moreToCome } from "../../packages/polyfill-connectors/src/more-to-come.ts";
import { walkPagesWithCeiling } from "../../packages/polyfill-connectors/src/page-ceiling.ts";
import {
	API_BASE,
	normalizeVenmoDate,
	parseTransactionStory,
	profileRecord,
	userRecord,
} from "./parsers.ts";
import { validateRecord } from "./schemas.ts";
import type { VenmoStory, VenmoStoryAmbiguity, VenmoUser } from "./types.ts";

const FRIENDS_PAGE_SIZE = 200;
const TRANSACTIONS_PAGE_SIZE = 50;
/**
 * Fail loudly when the runtime did not supply reportStreamFailure: an
 * incomplete enumeration must never be silently treated as complete.
 */
async function reportVenmoStreamFailure(
	ctx: Pick<BrowserCollectContext, "reportStreamFailure">,
	stream: string,
	message: string,
	options: { retryable?: boolean },
): Promise<void> {
	if (!ctx.reportStreamFailure) {
		throw new Error(
			"venmo_stream_failure_unreported: the runtime did not supply reportStreamFailure",
		);
	}
	await ctx.reportStreamFailure(stream, message, options);
}

export const MAX_FRIENDS_PAGES = 200;
export const MAX_TRANSACTION_PAGES = 400;
const HEAD_REFRESH_PAGES_WITH_PENDING_WORK = 100;
// Friends mirror transactions: with saved positions pending, only this many
// pages refresh the head so the rest of the per-run budget advances the
// unread tail instead of re-walking the same first pages every run.
const FRIENDS_HEAD_REFRESH_PAGES = 50;

/**
 * An unread stretch of the friends list, in offset terms: read from
 * `start_offset` until `end_offset` (exclusive), or until the terminal empty
 * page when `end_offset` is null. `overlap` is the length of the last page
 * read before this position was saved; resuming one page early absorbs
 * friends added at the head (which shift every later offset) and the
 * id/fingerprint dedupe makes the re-read harmless.
 */
export interface FriendsSavedInterval {
	start_offset: number;
	end_offset: number | null;
	overlap: number;
}

export interface FetchFriendsOptions {
	/** Per-run page budget; a seam so tests can lower the cap. */
	maxPages?: number | undefined;
	savedIntervals?: FriendsSavedInterval[] | undefined;
}

function normalizeFriendsIntervals(
	intervals: FriendsSavedInterval[],
): FriendsSavedInterval[] {
	const sorted = intervals
		.filter(
			(interval) =>
				Number.isInteger(interval.start_offset) &&
				interval.start_offset >= 0 &&
				(interval.end_offset === null ||
					(Number.isInteger(interval.end_offset) &&
						interval.end_offset > interval.start_offset)),
		)
		.map((interval) => ({
			start_offset: interval.start_offset,
			end_offset: interval.end_offset,
			overlap:
				Number.isInteger(interval.overlap) && interval.overlap > 0
					? interval.overlap
					: 0,
		}))
		.sort((a, b) => a.start_offset - b.start_offset);
	const merged: FriendsSavedInterval[] = [];
	// Touching intervals stay separate: a bounded head gap ending where
	// the open-ended tail begins must not merge into it, or the merged
	// interval resumes near the gap start every run and the tail never
	// advances past the head refresh.
	for (const interval of sorted) {
		const last = merged.at(-1);
		if (
			last &&
			(last.end_offset === null || interval.start_offset < last.end_offset)
		) {
			if (last.end_offset !== null) {
				last.end_offset =
					interval.end_offset === null
						? null
						: Math.max(last.end_offset, interval.end_offset);
			}
			last.overlap = Math.max(last.overlap, interval.overlap);
		} else {
			merged.push({ ...interval });
		}
	}
	return merged;
}

function parseFriendsIntervals(state: unknown): FriendsSavedInterval[] {
	if (!state || typeof state !== "object" || Array.isArray(state)) return [];
	const raw = (state as { friends_intervals?: unknown }).friends_intervals;
	if (!Array.isArray(raw)) return [];
	return normalizeFriendsIntervals(
		raw.filter(
			(interval): interval is FriendsSavedInterval =>
				interval !== null &&
				typeof interval === "object" &&
				!Array.isArray(interval),
		),
	);
}
const MAX_HEAD_GAPS = 4;
// Refresh mutable records independently of the unfinished history position.
const MUTABLE_REFRESH_PAGES = 2;

/** Unread story IDs between before_id and end_id; start_id anchors fresh refreshes. */
interface HeadGap {
	start_id: string;
	before_id: string;
	end_id: string;
}

/**
 * `venmo_transport_error` (collect()'s page-fetch, see `makePageFetch` below)
 * and `venmo_probe_transport_error` (ensureSession's PRE-submit session
 * probe, see `src/auto-login/venmo.ts`) are the browser fetch's own "could
 * not run at all" fault (opaque origin, DNS, TLS, reset socket) —
 * deliberately retryable, distinct from `venmo_session_expired`. Every
 * transport-fault throw in this connector is always wrapped in one of these
 * named errors before it can reach the runtime's retryablePattern check —
 * nothing unwrapped escapes either module's own try/catch — so this pattern
 * names the two retryable errors EXACTLY rather than also matching bare
 * transport vocabulary (`fetch failed`/`ECONN`/etc.) as a redundant, and
 * here actively dangerous, catch-all.
 *
 * B4: that redundant bare-vocabulary form is what this pattern used to be
 * (`venmo_.*transport_error` plus `fetch failed|failed to fetch`), and it
 * silently made a THIRD, deliberately similarly-named error retryable too:
 * `probeVenmoAccount` throws `venmo_post_submit_probe_transport_error` for a
 * transport fault discovered immediately after a saved password was
 * submitted to Venmo's own sign-in form, and that message still CONTAINS
 * "Failed to fetch" (the redacted detail) even though its NAME must not
 * retry. A wildcard/bare-vocabulary pattern classified it retryable anyway
 * via the message text, and a runtime-level retry re-enters
 * `ensureVenmoSession` from scratch — resubmitting the SAME saved password
 * against Venmo's anti-automation gate on every retry, with no run-scoped
 * budget to stop it (see `src/auto-login/venmo.test.ts`'s "B4" oracle).
 * Naming exactly the two errors that must retry — and nothing else — is the
 * only form immune to a future transport-detail string reintroducing this
 * exact collision. Exported so both this connector's own tests and
 * `src/auto-login/venmo.test.ts` assert against the REAL pattern, not a
 * hand-copied stand-in that could silently drift from it.
 */
export const VENMO_RETRYABLE_PATTERN =
	/^(?:venmo_rate_limited|venmo_server_error|venmo_transport_error|venmo_probe_transport_error)\b/i;

// The redesign dropped `venmoPacingProfile`/the HTTP governor (page-context
// fetch has no direct outbound Node HTTP to pace — F10 in
// /tmp/review-venmo-browser-redesign-0810.md), but the page loops below
// still hit `api.venmo.com` back-to-back up to 200-400 times with zero
// pacing. Self-pace like reddit (PAGE_DELAY_MS=500) rather than lean on a
// governor that structurally cannot see this transport.
const PAGE_DELAY_MS = 500;

interface VenmoProgressExtra {
	cursor_present?: boolean;
	item_count?: number;
	offset_ordinal?: number;
	phase?: string;
	stream?: string;
	total_seen?: number;
}
type VenmoProgress = (
	message: string,
	extra?: VenmoProgressExtra,
) => Promise<void>;

interface VenmoPageFetchResult {
	body: string;
	status: number;
}

/**
 * Fetch a Venmo JSON endpoint through the live page's own session cookie
 * (`credentials: "include"`) — no Authorization header, no device-id, no
 * custom User-Agent. This is the entire auth surface: the browser IS the
 * credential.
 */
export type VenmoPageFetch = (
	path: string,
	query?: Record<string, string>,
) => Promise<VenmoPageFetchResult>;

/**
 * Distinguishes "the fetch could not run at all" (opaque origin, DNS, TLS,
 * reset socket — a transport/precondition fault) from "the fetch ran and
 * Venmo said no" (an HTTP status). Collapsing both into the same shape, as
 * the pre-revision `catch { return { status: 0, ... } }` did, reports every
 * transport fault as a session-expired auth fault
 * (/tmp/review-venmo-browser-redesign-0810.md F4) — the owner is told to
 * re-authenticate when the real problem is that `collect()` never
 * established the `venmo.com` origin (F1/F3).
 */
type VenmoFetchOutcome =
	| { kind: "response"; body: string; status: number }
	| { kind: "transport_error"; message: string };

export function makePageFetch(page: Page): VenmoPageFetch {
	return async (path, query) => {
		const url = new URL(API_BASE + path);
		for (const [key, value] of Object.entries(query ?? {})) {
			url.searchParams.set(key, value);
		}
		let outcome: VenmoFetchOutcome;
		try {
			outcome = (await page.evaluate(async (fetchUrl) => {
				try {
					const res = await fetch(fetchUrl, {
						credentials: "include",
						headers: { accept: "application/json" },
					});
					return {
						kind: "response" as const,
						status: res.status,
						body: await res.text().catch(() => {
							if (!res.ok) {
								return "";
							}
							throw new Error("response_body_unreadable");
						}),
					};
				} catch (err) {
					return {
						kind: "transport_error" as const,
						message: err instanceof Error ? err.message : String(err),
					};
				}
			}, url.toString())) as VenmoFetchOutcome;
		} catch (err) {
			// `page.evaluate` itself rejected (execution context destroyed by a
			// navigation, or the page/browser crashed) — same "could not run at
			// all" classification as a fetch throwing inside the callback.
			outcome = {
				kind: "transport_error",
				message: err instanceof Error ? err.message : String(err),
			};
		}
		if (outcome.kind === "transport_error") {
			throw new Error(
				`venmo_transport_error [endpoint ${path}]: ${redactTransportDetail(outcome.message)}`,
			);
		}
		return { status: outcome.status, body: outcome.body };
	};
}

/**
 * `collect()`'s own call to `ensureVenmoOrigin`, extracted so it is
 * unit-testable without a real Playwright `page` (mirrors `errorDetail`/
 * `assertVenmoOk` below, both pulled out of the fetch loop for the same
 * reason). `ensureVenmoOrigin` now throws `venmo_origin_navigation_failed`
 * when the one-time navigation doesn't land on venmo.com (see its doc —
 * production run_1787101857760, the owner's first-ever Venmo run). Folded
 * into this connector's own `venmo_transport_error` naming so it matches
 * `VENMO_RETRYABLE_PATTERN` the same way any other transport fault in this
 * file's fetch loop already does, rather than escaping `collect()` as an
 * unrecognized, non-retryable name.
 */
export async function establishVenmoCollectOrigin(page: Page): Promise<void> {
	try {
		await ensureVenmoOrigin(page);
	} catch (err) {
		throw new Error(
			`venmo_transport_error [origin navigation]: ${redactTransportDetail(err instanceof Error ? err.message : String(err))}`,
			{ cause: err },
		);
	}
}

export function errorDetail(body: string): string {
	try {
		const parsed = JSON.parse(body) as { error?: { message?: string } };
		if (parsed.error?.message) {
			return redactTransportDetail(parsed.error.message).slice(0, 200);
		}
	} catch {
		// fall through to raw redaction below
	}
	return redactTransportDetail(body).slice(0, 200);
}

function assertVenmoOk(status: number, body: string, path: string): void {
	if (status === 401 || status === 403) {
		throw new Error(
			`venmo_session_expired [endpoint ${path}]: ${errorDetail(body)}`,
		);
	}
	if (status === 429) {
		throw new Error(`venmo_rate_limited [endpoint ${path}]`);
	}
	if (status >= 500 && status <= 599) {
		throw new Error(`venmo_server_error [endpoint ${path}]: HTTP ${status}`);
	}
	if (status < 200 || status >= 300) {
		throw new Error(
			`venmo_http_${String(status)} [endpoint ${path}]: ${errorDetail(body)}`,
		);
	}
}

/** A missing or malformed data array cannot prove an inventory is empty. */
function parseVenmoInventory<T>(body: string, path: string): T[] {
	const parsed: unknown = JSON.parse(body);
	if (
		!parsed ||
		typeof parsed !== "object" ||
		Array.isArray(parsed) ||
		!("data" in parsed) ||
		!Array.isArray(parsed.data) ||
		("error" in parsed && parsed.error != null && parsed.error !== false) ||
		("errors" in parsed &&
			parsed.errors != null &&
			(!Array.isArray(parsed.errors) || parsed.errors.length > 0)) ||
		!parsed.data.every(
			(item: unknown) =>
				item && typeof item === "object" && !Array.isArray(item),
		)
	) {
		throw new Error(
			`venmo_invalid_response [endpoint ${path}]: expected data array`,
		);
	}
	return parsed.data as T[];
}

/** Use the runtime's selection gate and the same schema policy as emitRecord. */
function isAcceptedRecord(
	ctx: BrowserCollectContext,
	stream: string,
	record: Record<string, unknown>,
): boolean {
	return (
		(ctx.isRecordSelected?.(stream, record) ?? true) &&
		validateRecord(stream, record).ok
	);
}

export async function fetchProfile(
	fetchPath: VenmoPageFetch,
): Promise<VenmoUser | null> {
	const { status, body } = await fetchPath("/account");
	assertVenmoOk(status, body, "/account");
	const parsed: unknown = JSON.parse(body);
	if (
		!parsed ||
		typeof parsed !== "object" ||
		Array.isArray(parsed) ||
		!("data" in parsed) ||
		!parsed.data ||
		typeof parsed.data !== "object" ||
		Array.isArray(parsed.data) ||
		!("user" in parsed.data) ||
		(parsed.data.user !== null &&
			(typeof parsed.data.user !== "object" || Array.isArray(parsed.data.user)))
	) {
		throw new Error(
			"venmo_invalid_response [endpoint /account]: expected data.user",
		);
	}
	return parsed.data.user as VenmoUser | null;
}

export async function fetchAllFriends(
	fetchPath: VenmoPageFetch,
	ownerId: string,
	progress: VenmoProgress,
	delay: (ms: number) => Promise<void> = politeDelay,
	options: FetchFriendsOptions = {},
): Promise<{
	friends: VenmoUser[];
	truncated: boolean;
	no_progress: boolean;
	saved_intervals: FriendsSavedInterval[];
}> {
	const budget = Math.max(1, Math.floor(options.maxPages ?? MAX_FRIENDS_PAGES));
	const all: VenmoUser[] = [];
	const seenIds = new Set<string>();
	const seenPages = new Set<string>();
	let noProgress = false;
	let pagesFetched = 0;

	// Read one offset interval within a page limit. `exhausted` means the
	// interval is fully read: the terminal empty page, or reaching its end.
	const walkInterval = async (
		startOffset: number,
		endOffset: number | null,
		pageLimit: number,
		allowFirstPageRepeat = false,
	): Promise<{
		nextOffset: number;
		exhausted: boolean;
		terminal: boolean;
		lastPageLength: number;
	}> => {
		let offset = startOffset;
		let lastPageLength = 0;
		let pages = 0;
		while (pages < pageLimit) {
			await progress("Fetching Venmo friends page", {
				stream: "friends",
				phase: "fetch",
				offset_ordinal: pagesFetched,
			});
			const { status, body } = await fetchPath(`/users/${ownerId}/friends`, {
				limit: String(FRIENDS_PAGE_SIZE),
				offset: String(offset),
			});
			assertVenmoOk(status, body, "/users/{id}/friends");
			const batch = parseVenmoInventory<VenmoUser>(body, "/users/{id}/friends");
			pages += 1;
			pagesFetched += 1;
			for (const friend of batch) {
				if (!seenIds.has(friend.id)) {
					seenIds.add(friend.id);
					all.push(friend);
				}
			}
			await progress("Fetched Venmo friends page", {
				stream: "friends",
				phase: "page",
				item_count: batch.length,
				total_seen: all.length,
			});
			// An empty page proves the offset walk is exhausted. A short
			// non-empty page is not terminal: Venmo can return fewer than
			// `limit` rows while more rows remain.
			if (batch.length === 0) {
				return {
					nextOffset: offset,
					exhausted: true,
					terminal: true,
					lastPageLength,
				};
			}
			// A page whose id set (in any order) was already returned means
			// the provider repeated an earlier page; advancing would only
			// burn the page budget. Keep the saved position at this offset
			// so a later run retries it. A different page made only of seen
			// ids is an overlap, so keep walking. The first page of a resumed
			// interval is the deliberate one-page overlap, so it may repeat a
			// page already read this run (e.g. during the head refresh).
			const pageKey = JSON.stringify(
				[...new Set(batch.map((friend) => friend.id))].sort(),
			);
			if (seenPages.has(pageKey) && !(allowFirstPageRepeat && pages === 1)) {
				noProgress = true;
				return {
					nextOffset: offset,
					exhausted: false,
					terminal: false,
					lastPageLength,
				};
			}
			seenPages.add(pageKey);
			lastPageLength = batch.length;
			offset += batch.length;
			if (endOffset !== null && offset >= endOffset) {
				return {
					nextOffset: offset,
					exhausted: true,
					terminal: false,
					lastPageLength,
				};
			}
			if (pages < pageLimit) {
				await delay(PAGE_DELAY_MS);
			}
		}
		return {
			nextOffset: offset,
			exhausted: false,
			terminal: false,
			lastPageLength,
		};
	};

	const saved = normalizeFriendsIntervals(options.savedIntervals ?? []);
	let intervals: FriendsSavedInterval[] = [];

	if (saved.length === 0) {
		const head = await walkInterval(0, null, budget);
		if (!head.exhausted) {
			intervals = [
				{
					start_offset: head.nextOffset,
					end_offset: null,
					overlap: head.lastPageLength,
				},
			];
		}
	} else {
		// Refresh the head first so newly added friends still arrive, but
		// reserve most of the budget for the saved positions.
		let headLimit = Math.min(
			FRIENDS_HEAD_REFRESH_PAGES,
			Math.max(1, Math.ceil(budget / 4)),
		);
		if (budget > 1) headLimit = Math.min(headLimit, budget - 1);
		const firstSaved = saved[0] as FriendsSavedInterval;
		const head = await walkInterval(0, firstSaved.start_offset, headLimit);
		if (head.terminal) {
			// The list now ends before the first saved position, so every
			// saved interval is past the end and the walk is complete.
			return {
				friends: all,
				truncated: false,
				no_progress: noProgress,
				saved_intervals: [],
			};
		}
		intervals = saved.map((interval) => ({ ...interval }));
		// Only an open-ended tail gets a new head gap. A bounded first
		// interval is already such a gap; recreating one in front of it
		// on every run (the head refresh cannot reach its start) would
		// reset its progress and keep the stream incomplete forever.
		if (!head.exhausted && !noProgress && firstSaved.end_offset === null) {
			// New friends outran the head refresh: save the unread stretch
			// between the head and the first saved position as a gap, the
			// same way transactions save a head gap.
			intervals.unshift({
				start_offset: head.nextOffset,
				end_offset: firstSaved.start_offset,
				overlap: head.lastPageLength,
			});
			intervals = normalizeFriendsIntervals(intervals);
		}
		// Advance saved positions oldest-tail first, so a burst at the head
		// cannot starve the unread tail forever.
		// The offset range the previous walk in this loop read in one
		// unbroken run; a bounded gap that range already covers is done.
		let readRange: { from: number; to: number } | null = null;
		for (
			let index = intervals.length - 1;
			index >= 0 && pagesFetched < budget && !noProgress;
			index -= 1
		) {
			const interval = intervals[index] as FriendsSavedInterval;
			if (
				readRange &&
				interval.end_offset !== null &&
				readRange.from <= interval.start_offset &&
				readRange.to >= interval.end_offset
			) {
				intervals.splice(index, 1);
				continue;
			}
			const resumeOffset = Math.max(
				0,
				interval.start_offset - interval.overlap,
			);
			const walked = await walkInterval(
				resumeOffset,
				interval.end_offset,
				budget - pagesFetched,
				true,
			);
			readRange = { from: resumeOffset, to: walked.nextOffset };
			if (walked.terminal) {
				// The terminal empty page closes this interval and anything
				// saved past it.
				intervals = intervals.slice(0, index);
			} else if (walked.exhausted) {
				intervals.splice(index, 1);
			} else {
				interval.start_offset = walked.nextOffset;
				interval.overlap =
					walked.lastPageLength > 0 ? walked.lastPageLength : interval.overlap;
				if (
					interval.end_offset !== null &&
					interval.start_offset >= interval.end_offset
				) {
					intervals.splice(index, 1);
				}
			}
		}
		intervals = normalizeFriendsIntervals(intervals);
	}

	return {
		friends: all,
		truncated: intervals.length > 0,
		no_progress: noProgress,
		saved_intervals: intervals,
	};
}

export async function fetchTransactionsPage(
	fetchPath: VenmoPageFetch,
	ownerId: string,
	beforeId: string | undefined,
): Promise<VenmoStory[]> {
	const { status, body } = await fetchPath(
		`/stories/target-or-actor/${ownerId}`,
		{
			limit: String(TRANSACTIONS_PAGE_SIZE),
			...(beforeId ? { before_id: beforeId } : {}),
		},
	);
	assertVenmoOk(status, body, "/stories/target-or-actor/{id}");
	return parseVenmoInventory<VenmoStory>(body, "/stories/target-or-actor/{id}");
}

/** Compare normalized UTC timestamps without losing sub-millisecond precision. */
function isLaterVenmoDate(candidate: string, current: string): boolean {
	const candidateSecond = candidate.slice(0, 19);
	const currentSecond = current.slice(0, 19);
	if (candidateSecond !== currentSecond) {
		return candidateSecond > currentSecond;
	}
	const candidateFraction =
		candidate[19] === "." ? candidate.slice(20, -1) : "";
	const currentFraction = current[19] === "." ? current.slice(20, -1) : "";
	const width = Math.max(candidateFraction.length, currentFraction.length);
	return (
		candidateFraction.padEnd(width, "0") > currentFraction.padEnd(width, "0")
	);
}

async function emitTransactionsPage(
	ctx: BrowserCollectContext,
	stories: VenmoStory[],
	ownerId: string,
	shouldEmit: (record: Record<string, unknown>) => boolean,
): Promise<{
	accepted: number;
	ambiguousCounts: Partial<Record<VenmoStoryAmbiguity, number>>;
	firstSafeId: string | null;
	firstRejectedIndex: number | null;
	rejectionReason: string | null;
	latestSeenAt: string | null;
	notCopied: number;
}> {
	let accepted = 0;
	let notCopied = 0;
	let firstSafeId: string | null = null;
	let firstRejectedIndex: number | null = null;
	let rejectionReason: string | null = null;
	let latestSeenAt: string | null = null;
	const ambiguousCounts: Partial<Record<VenmoStoryAmbiguity, number>> = {};
	for (const [index, story] of stories.entries()) {
		const parsed = parseTransactionStory(story, ownerId);
		if (parsed.kind === "unsupported") {
			notCopied += 1;
			firstSafeId ??= typeof story.id === "string" ? story.id : null;
			continue;
		}
		if (parsed.kind === "ambiguous") {
			ambiguousCounts[parsed.reason] =
				(ambiguousCounts[parsed.reason] ?? 0) + 1;
			firstRejectedIndex ??= index;
			rejectionReason ??= parsed.reason;
			continue;
		}
		const { record } = parsed;
		const selected = ctx.isRecordSelected?.("transactions", record) ?? true;
		const schemaAccepted = selected
			? validateRecord("transactions", record).ok
			: false;
		if (!selected || !schemaAccepted || shouldEmit(record)) {
			await ctx.emitRecord("transactions", record);
		}
		if (!selected) {
			firstSafeId ??= story.id;
			continue;
		}
		if (!schemaAccepted) {
			firstRejectedIndex ??= index;
			rejectionReason ??= "schema_invalid";
			continue;
		}
		firstSafeId ??= story.id;
		accepted += 1;
		const createdAt =
			typeof record.date_created === "string" ? record.date_created : null;
		if (
			createdAt &&
			(!latestSeenAt || isLaterVenmoDate(createdAt, latestSeenAt))
		) {
			latestSeenAt = createdAt;
		}
	}
	return {
		accepted,
		ambiguousCounts,
		firstSafeId,
		firstRejectedIndex,
		rejectionReason,
		latestSeenAt,
		notCopied,
	};
}

export async function collectTransactions(
	ctx: BrowserCollectContext,
	fetchPath: VenmoPageFetch,
	ownerId: string,
	delay: (ms: number) => Promise<void> = politeDelay,
): Promise<{
	backfillBeforeId: string | null;
	ambiguousCounts: Partial<Record<VenmoStoryAmbiguity, number>>;
	blockedByRejected: boolean;
	considered: number;
	covered: number;
	headAnchorId: string | null;
	headGaps: HeadGap[];
	refreshFingerprints: Record<string, string>;
	latestSeenAt: string | null;
	notCopied: number;
	rejectionReason: string | null;
	truncated: boolean;
}> {
	const progress = ctx.progress as VenmoProgress;
	const priorCursor = ctx.state.transactions;
	const prior =
		priorCursor &&
		typeof priorCursor === "object" &&
		!Array.isArray(priorCursor)
			? (priorCursor as Record<string, unknown>)
			: {};
	const priorBackfill =
		typeof prior.backfill_before_id === "string" && prior.backfill_before_id
			? prior.backfill_before_id
			: null;
	const priorHeadAnchor =
		typeof prior.head_anchor_id === "string" && prior.head_anchor_id
			? prior.head_anchor_id
			: null;
	const headGaps: HeadGap[] =
		prior.version === 2 && Array.isArray(prior.head_gaps)
			? prior.head_gaps
					.filter(
						(gap): gap is HeadGap =>
							gap !== null &&
							typeof gap === "object" &&
							!Array.isArray(gap) &&
							typeof gap.start_id === "string" &&
							gap.start_id.length > 0 &&
							typeof gap.before_id === "string" &&
							gap.before_id.length > 0 &&
							typeof gap.end_id === "string" &&
							gap.end_id.length > 0,
					)
					.slice(0, MAX_HEAD_GAPS)
			: [];
	const priorFingerprints =
		prior.refresh_fingerprints &&
		typeof prior.refresh_fingerprints === "object" &&
		!Array.isArray(prior.refresh_fingerprints)
			? (prior.refresh_fingerprints as Record<string, unknown>)
			: {};
	const refreshFingerprints: Record<string, string> = {};
	const emittedFingerprints = new Map<string, string>();
	let totalSeen = 0;
	const ambiguousCounts: Partial<Record<VenmoStoryAmbiguity, number>> = {};
	let totalAccepted = 0;
	let notCopied = 0;
	let pagesFetched = 0;
	let latestSeenAt: string | null = null;
	let firstHeadSafeId: string | null = null;
	let rejectionReason: string | null = null;

	const fetchAndEmitPage = async (
		beforeId: string | undefined,
		seenBeforeIds: Set<string>,
		stopAtId?: string,
		refreshPastStop = false,
	): Promise<
		| (Awaited<ReturnType<typeof emitTransactionsPage>> & {
				stories: VenmoStory[];
				lastStoryId: string;
				reachedStop: boolean;
		  })
		| null
	> => {
		await progress("Fetching Venmo transactions page", {
			stream: "transactions",
			phase: "fetch",
			offset_ordinal: pagesFetched,
			cursor_present: Boolean(beforeId),
			total_seen: totalSeen,
		});
		const fetched = await fetchTransactionsPage(fetchPath, ownerId, beforeId);
		pagesFetched += 1;
		if (fetched.length === 0) {
			return null;
		}
		// Venmo pages by entry id, and an entry of a kind that is not copied can
		// come without one. So the next page starts after the last entry that has
		// an id, and the entries behind it come again there.
		const lastIdIndex = fetched.findLastIndex((story) => Boolean(story?.id));
		const lastStoryId = fetched[lastIdIndex]?.id ?? "";
		// An entry that should be copied and has no id stops the walk here.
		const missingSupportedId = fetched
			.slice(lastIdIndex + 1)
			.some(
				(story) => parseTransactionStory(story, ownerId).kind === "ambiguous",
			);
		const readable =
			lastStoryId && !missingSupportedId
				? fetched.slice(0, lastIdIndex + 1)
				: fetched;
		const stopIndex = stopAtId
			? readable.findIndex((story) => story?.id === stopAtId)
			: -1;
		const reachedStop = stopIndex >= 0;
		const stories =
			reachedStop && !refreshPastStop ? readable.slice(0, stopIndex) : readable;
		if (
			!reachedStop &&
			((!lastStoryId &&
				!missingSupportedId &&
				fetched.length >= TRANSACTIONS_PAGE_SIZE) ||
				seenBeforeIds.has(lastStoryId))
		) {
			throw new Error(
				"venmo_pagination_stalled [endpoint /stories/target-or-actor/{id}]",
			);
		}
		const page = await emitTransactionsPage(ctx, stories, ownerId, (record) => {
			const id = String(record.id);
			const fingerprint = createHash("sha256")
				.update(JSON.stringify(record))
				.digest("hex");
			if (
				pagesFetched <= MUTABLE_REFRESH_PAGES &&
				Object.keys(refreshFingerprints).length <
					MUTABLE_REFRESH_PAGES * TRANSACTIONS_PAGE_SIZE
			) {
				refreshFingerprints[id] = fingerprint;
			}
			const previous = emittedFingerprints.get(id) ?? priorFingerprints[id];
			emittedFingerprints.set(id, fingerprint);
			return previous !== fingerprint;
		});
		if (lastStoryId) seenBeforeIds.add(lastStoryId);
		totalSeen += stories.length;
		totalAccepted += page.accepted;
		notCopied += page.notCopied;
		for (const [reason, count] of Object.entries(page.ambiguousCounts)) {
			const code = reason as VenmoStoryAmbiguity;
			ambiguousCounts[code] = (ambiguousCounts[code] ?? 0) + (count ?? 0);
		}
		if (
			page.latestSeenAt &&
			(!latestSeenAt || isLaterVenmoDate(page.latestSeenAt, latestSeenAt))
		) {
			latestSeenAt = page.latestSeenAt;
		}
		await progress("Fetched Venmo transactions page", {
			stream: "transactions",
			phase: "page",
			item_count: page.accepted,
			total_seen: totalSeen,
			cursor_present: !reachedStop && fetched.length === TRANSACTIONS_PAGE_SIZE,
		});
		await delay(PAGE_DELAY_MS);
		// A last page of entries without an id: there is nothing to page on from.
		if (!lastStoryId && page.firstRejectedIndex === null) return null;
		return { ...page, stories, lastStoryId, reachedStop };
	};

	const safeBeforeRejected = (
		stories: VenmoStory[],
		firstRejectedIndex: number,
		previous: string | undefined,
	): string | undefined => {
		for (let index = firstRejectedIndex - 1; index >= 0; index -= 1) {
			const id = stories[index]?.id;
			if (typeof id === "string" && id.length > 0) {
				return id;
			}
		}
		return previous;
	};

	// Refresh the head, then advance an old head gap and the tail independently.
	// A burst can create a new gap while an older gap is still in progress.
	let headBeforeId: string | undefined;
	let headExhausted = false;
	let headReachedAnchor = false;
	let blockedByRejected = false;
	const headStopId =
		headGaps[0]?.start_id ?? priorHeadAnchor ?? priorBackfill ?? undefined;
	const headSeenIds = new Set<string>();
	const headWalk = await walkPagesWithCeiling({
		maxPages:
			priorBackfill || headGaps.length > 0
				? HEAD_REFRESH_PAGES_WITH_PENDING_WORK
				: MAX_TRANSACTION_PAGES,
		fetchPage: async () => {
			const page = await fetchAndEmitPage(
				headBeforeId,
				headSeenIds,
				headReachedAnchor ? undefined : headStopId,
				true,
			);
			if (!page) {
				headExhausted = true;
				return false;
			}
			firstHeadSafeId ??= page.firstSafeId;
			if (page.firstRejectedIndex !== null) {
				blockedByRejected = true;
				rejectionReason ??= page.rejectionReason;
				headBeforeId = safeBeforeRejected(
					page.stories,
					page.firstRejectedIndex,
					headBeforeId,
				);
				return false;
			}
			headBeforeId = page.lastStoryId;
			if (page.reachedStop) headReachedAnchor = true;
			return !headReachedAnchor || pagesFetched < MUTABLE_REFRESH_PAGES;
		},
	});

	let backfillBeforeId = priorBackfill;
	const newestHeadGap = headGaps[0];
	if (headExhausted) {
		backfillBeforeId = null;
		headGaps.length = 0;
	} else if (!priorBackfill && headGaps.length === 0 && !headStopId) {
		if (headWalk.truncated || blockedByRejected) {
			backfillBeforeId = headBeforeId ?? null;
		}
	} else if (headReachedAnchor && newestHeadGap && firstHeadSafeId) {
		// The next refresh only needs to reach this run's newest safe story.
		newestHeadGap.start_id = firstHeadSafeId;
	} else if (
		!blockedByRejected &&
		!headReachedAnchor &&
		headBeforeId &&
		headStopId &&
		firstHeadSafeId
	) {
		headGaps.unshift({
			start_id: firstHeadSafeId,
			before_id: headBeforeId,
			end_id: headStopId,
		});
		while (headGaps.length > MAX_HEAD_GAPS) {
			const older = headGaps.pop();
			const newer = headGaps.at(-1);
			if (older && newer) newer.end_id = older.end_id;
		}
	}

	// Complete as many pending intervals as the allocated share permits.
	let gapBlocked = false;
	const advanceHeadGaps = async (pageBudget: number): Promise<void> => {
		const endAtPage = pagesFetched + pageBudget;
		while (headGaps.length > 0 && pagesFetched < endAtPage && !gapBlocked) {
			const oldestGap = headGaps.at(-1);
			if (!oldestGap) break;
			let gapBefore = oldestGap.before_id;
			let gapDone = false;
			const gapSeenIds = new Set([gapBefore]);
			await walkPagesWithCeiling({
				maxPages: endAtPage - pagesFetched,
				fetchPage: async () => {
					const page = await fetchAndEmitPage(
						gapBefore,
						gapSeenIds,
						oldestGap.end_id,
					);
					if (!page) {
						// An old cursor returning nothing does not prove this interval closed.
						gapBlocked = true;
						return false;
					}
					if (page.firstRejectedIndex !== null) {
						blockedByRejected = true;
						gapBlocked = true;
						rejectionReason ??= page.rejectionReason;
						gapBefore =
							safeBeforeRejected(
								page.stories,
								page.firstRejectedIndex,
								gapBefore,
							) ?? gapBefore;
						return false;
					}
					if (page.reachedStop) {
						gapDone = true;
						return false;
					}
					gapBefore = page.lastStoryId;
					return true;
				},
			});
			if (gapDone) headGaps.pop();
			else oldestGap.before_id = gapBefore;
		}
	};
	if (!headExhausted && headGaps.length > 0) {
		const reserveForBackfill = priorBackfill ? 100 : 0;
		await advanceHeadGaps(
			Math.min(
				200,
				Math.max(0, MAX_TRANSACTION_PAGES - pagesFetched - reserveForBackfill),
			),
		);
	}

	if (
		!headExhausted &&
		priorBackfill &&
		backfillBeforeId &&
		!(blockedByRejected && headBeforeId === backfillBeforeId) &&
		pagesFetched < MAX_TRANSACTION_PAGES
	) {
		let backfillExhausted = false;
		let backfillBefore = backfillBeforeId;
		const backfillSeenIds = new Set([backfillBefore]);
		await walkPagesWithCeiling({
			maxPages: MAX_TRANSACTION_PAGES - pagesFetched,
			fetchPage: async () => {
				const page = await fetchAndEmitPage(backfillBefore, backfillSeenIds);
				if (!page) {
					backfillExhausted = true;
					return false;
				}
				if (page.firstRejectedIndex !== null) {
					blockedByRejected = true;
					rejectionReason ??= page.rejectionReason;
					backfillBefore =
						safeBeforeRejected(
							page.stories,
							page.firstRejectedIndex,
							backfillBefore,
						) ?? backfillBefore;
					return false;
				}
				backfillBefore = page.lastStoryId;
				return true;
			},
		});
		backfillBeforeId = backfillExhausted ? null : backfillBefore;
	}
	if (
		!headExhausted &&
		!backfillBeforeId &&
		headGaps.length > 0 &&
		!gapBlocked
	) {
		await advanceHeadGaps(MAX_TRANSACTION_PAGES - pagesFetched);
	}
	const truncated =
		Boolean(backfillBeforeId || headGaps.length > 0) && !blockedByRejected;
	const headAnchorId =
		backfillBeforeId || headGaps.length > 0
			? (headGaps[0]?.start_id ??
				(blockedByRejected
					? (priorHeadAnchor ?? firstHeadSafeId)
					: (firstHeadSafeId ?? priorHeadAnchor)))
			: null;

	return {
		backfillBeforeId,
		ambiguousCounts,
		blockedByRejected,
		considered: totalSeen,
		covered: totalAccepted,
		headAnchorId,
		headGaps,
		refreshFingerprints,
		latestSeenAt,
		notCopied,
		rejectionReason,
		truncated,
	};
}

async function collectProfile(
	ctx: BrowserCollectContext,
	fetchPath: VenmoPageFetch,
	account: VenmoUser | null,
): Promise<void> {
	const { emit, emitRecord } = ctx;
	const progress = ctx.progress as VenmoProgress;
	await progress("Fetching Venmo profile", {
		stream: "profile",
		phase: "fetch",
	});
	const profileUser = account ?? (await fetchProfile(fetchPath));
	const cursor = openFingerprintCursor(ctx.state.profile, {
		collectionMode: ctx.collectionMode,
		excludeFromFingerprint: [],
	});
	let covered = 0;
	if (profileUser) {
		const record = profileRecord(profileUser);
		if (isAcceptedRecord(ctx, "profile", record)) {
			if (cursor.shouldEmit(record)) {
				await emitRecord("profile", record);
			}
			covered = 1;
			cursor.dropUnseenIds();
			await emit({
				type: "STATE",
				stream: "profile",
				cursor: { fingerprints: cursor.toState() },
			});
		} else {
			await emitRecord("profile", record);
			if (
				(ctx.isRecordSelected?.("profile", record) ?? true) &&
				!validateRecord("profile", record).ok
			) {
				await reportVenmoStreamFailure(
					ctx,
					"profile",
					"Venmo returned an incomplete or invalid profile snapshot",
					{ retryable: true },
				);
			}
		}
	}
	await emit(
		buildDetailCoverageMessage({
			stream: "profile",
			stateStream: "profile",
			requiredKeys: [],
			hydratedKeys: [],
			considered: profileUser ? 1 : 0,
			covered,
		}),
	);
}

async function collectFriends(
	ctx: BrowserCollectContext,
	fetchPath: VenmoPageFetch,
	ownerId: string,
	progress: VenmoProgress,
	delay: (ms: number) => Promise<void>,
	maxFriendsPages?: number,
): Promise<void> {
	const { emit, emitRecord } = ctx;
	// The positions count in the friends list of one account. A place that does
	// not name this one, also one from an earlier version, is not used, and a
	// full refresh starts at the top.
	const placeOwner = (ctx.state.friends as { owner_id?: unknown } | undefined)
		?.owner_id;
	const givenIntervals =
		ctx.collectionMode !== "full_refresh" && placeOwner === ownerId
			? parseFriendsIntervals(ctx.state.friends)
			: [];
	const { friends, truncated, no_progress, saved_intervals } =
		await fetchAllFriends(fetchPath, ownerId, progress, delay, {
			maxPages: maxFriendsPages,
			savedIntervals: givenIntervals,
		});
	const cursor = openFingerprintCursor(ctx.state.friends, {
		collectionMode: ctx.collectionMode,
		excludeFromFingerprint: [],
	});
	let covered = 0;
	let rejected = false;
	for (const friend of friends) {
		const record = userRecord(friend);
		if (isAcceptedRecord(ctx, "friends", record)) {
			covered += 1;
			if (!cursor.shouldEmit(record)) continue;
		}
		await emitRecord("friends", record);
		if (
			(ctx.isRecordSelected?.("friends", record) ?? true) &&
			!validateRecord("friends", record).ok
		)
			rejected = true;
	}
	if (rejected) {
		await reportVenmoStreamFailure(
			ctx,
			"friends",
			"Some of your Venmo friends could not be read completely and will be retried on the next sync.",
			{ retryable: true },
		);
	}
	const incomplete = truncated || no_progress;
	// A sync that went on from a saved place did not see the friends before it.
	// Forgetting those would send them all once more.
	if (!incomplete && !rejected && givenIntervals.length === 0) {
		cursor.dropUnseenIds();
	}
	// Carry prior fingerprints forward and add this run's, so friends read
	// before the budget ran out are not re-emitted while the tail resumes.
	const fingerprints = cursor.toState();
	// The next sync goes on from the saved positions, which is true only when
	// they moved and every friend read was stored.
	const paused =
		truncated &&
		!no_progress &&
		!rejected &&
		JSON.stringify(saved_intervals) !== JSON.stringify(givenIntervals);
	if (paused) {
		await emit(
			moreToCome({
				stream: "friends",
				reason: "friends_deferred",
				message:
					"Some of your Venmo friends are still being collected and will continue on the next sync.",
				boundary: "friends",
				positionSaved: true,
				read: friends.length,
			}),
		);
	} else if (truncated && !no_progress) {
		await reportVenmoStreamFailure(
			ctx,
			"friends",
			"Some of your Venmo friends are still being collected and will continue on the next sync.",
			{ retryable: true },
		);
	} else if (no_progress) {
		await reportVenmoStreamFailure(
			ctx,
			"friends",
			"Your Venmo friends list could not be read completely and will be retried on the next sync.",
			{ retryable: true },
		);
	}
	await emit({
		type: "STATE",
		stream: "friends",
		cursor: {
			fingerprints,
			...(saved_intervals.length > 0
				? {
						version: 2,
						owner_id: ownerId,
						friends_intervals: saved_intervals,
					}
				: {}),
		},
	});
	await emit(
		buildDetailCoverageMessage({
			stream: "friends",
			stateStream: "friends",
			requiredKeys: [],
			hydratedKeys: [],
			considered: friends.length + (incomplete && !paused ? 1 : 0),
			covered,
		}),
	);
}

/** The unread places of a saved position, as text that can be compared. */
function transactionsPlace(cursor: unknown): string {
	const { backfill_before_id, head_gaps } = (cursor ?? {}) as {
		backfill_before_id?: string | null;
		head_gaps?: HeadGap[];
	};
	return JSON.stringify([
		backfill_before_id ?? null,
		(Array.isArray(head_gaps) ? head_gaps : []).map((gap) => [
			gap?.start_id,
			gap?.before_id,
			gap?.end_id,
		]),
	]);
}

/** Exported for integration tests — the full collect() body against an injected page fetch. */
export async function collectAllStreams(
	ctx: BrowserCollectContext,
	fetchPath: VenmoPageFetch,
	ownerId: string,
	account: VenmoUser | null,
	delay: (ms: number) => Promise<void> = politeDelay,
	// Test seam: lower the friends per-run page budget.
	maxFriendsPages?: number,
): Promise<void> {
	const { emit, requested } = ctx;
	const progress = ctx.progress as VenmoProgress;

	if (requested.has("profile")) {
		await collectProfile(ctx, fetchPath, account);
	}

	if (requested.has("friends")) {
		await collectFriends(
			ctx,
			fetchPath,
			ownerId,
			progress,
			delay,
			maxFriendsPages,
		);
	}

	if (requested.has("transactions")) {
		const givenPlace = transactionsPlace(ctx.state.transactions);
		const {
			backfillBeforeId,
			ambiguousCounts,
			blockedByRejected,
			considered,
			covered,
			headAnchorId,
			headGaps,
			refreshFingerprints,
			latestSeenAt,
			notCopied,
			rejectionReason,
			truncated,
		} = await collectTransactions(ctx, fetchPath, ownerId, delay);
		if (notCopied > 0) {
			await emit({
				type: "PROGRESS",
				stream: "transactions",
				message:
					notCopied === 1
						? "1 card or transfer entry is not copied"
						: `${notCopied} card or transfer entries are not copied`,
			});
		}
		const priorCursor = ctx.state.transactions;
		const priorLatestSeenAt =
			priorCursor &&
			typeof priorCursor === "object" &&
			!Array.isArray(priorCursor)
				? (priorCursor as { last_seen_date_created?: unknown })
						.last_seen_date_created
				: undefined;
		if (truncated) {
			// DataConnect drops the position of a list whose skip does not say that
			// the next sync goes on from it. That is true only when the place moved:
			// from the same place, the next sync reads the same pages again.
			const placeMoved =
				transactionsPlace({
					backfill_before_id: backfillBeforeId,
					head_gaps: headGaps,
				}) !== givenPlace;
			await emit({
				type: "SKIP_RESULT",
				stream: "transactions",
				reason: "transactions_deferred",
				recovery_hint: { action: "retry_by_runtime", retryable: true },
				message:
					"Some older Venmo transactions are not copied yet, and the rest will come on the next sync.",
				...(placeMoved
					? {
							continuation: {
								boundary: "transactions",
								considered: covered,
								covered,
								owner: "runtime",
								remaining: true,
								slice_start: 0,
								slice_end: covered,
							},
						}
					: {}),
				diagnostics: { page_limit: MAX_TRANSACTION_PAGES },
			});
		}
		if (blockedByRejected) {
			const reason =
				rejectionReason === "missing_id"
					? "missing story id"
					: rejectionReason === "missing_date_created"
						? "missing date_created"
						: rejectionReason === "missing_action"
							? "missing action"
							: "schema validation failed";
			await reportVenmoStreamFailure(
				ctx,
				"transactions",
				`Venmo returned an incomplete transaction page (${reason}); ambiguous stories: ${
					Object.entries(ambiguousCounts)
						.map(([code, count]) => `${code}=${count}`)
						.join(", ") || "none"
				}; this page remains unfinished`,
				{ retryable: true },
			);
		}
		const normalizedPrior =
			typeof priorLatestSeenAt === "string" || priorLatestSeenAt === null
				? normalizeVenmoDate(priorLatestSeenAt)
				: null;
		const nextLatestSeenAt =
			latestSeenAt &&
			(!normalizedPrior || isLaterVenmoDate(latestSeenAt, normalizedPrior))
				? latestSeenAt
				: normalizedPrior;
		await emit({
			type: "STATE",
			stream: "transactions",
			cursor: {
				last_seen_date_created: nextLatestSeenAt,
				...((backfillBeforeId || headGaps.length > 0) && headAnchorId
					? {
							version: 2,
							refresh_fingerprints: refreshFingerprints,
							...(backfillBeforeId
								? { backfill_before_id: backfillBeforeId }
								: {}),
							head_anchor_id: headAnchorId,
							...(headGaps.length > 0 ? { head_gaps: headGaps } : {}),
						}
					: {}),
			},
		});
		await emit(
			buildDetailCoverageMessage({
				stream: "transactions",
				stateStream: "transactions",
				requiredKeys: [],
				hydratedKeys: [],
				considered,
				covered,
			}),
		);
	}
}

if (isMainModule(import.meta.url)) {
	runConnector({
		name: "venmo",
		validateRecord,
		// See VENMO_RETRYABLE_PATTERN's doc above for why this is an exact-name
		// pattern rather than the wildcard/bare-vocabulary form it replaced (B4).
		retryablePattern: VENMO_RETRYABLE_PATTERN,
		auth: { kind: "env", required: ["VENMO_USERNAME", "VENMO_PASSWORD"] },
		browser: { profileName: "venmo" },
		async ensureSession({
			assist,
			capture,
			checkpoint,
			completeAssistance,
			credentials,
			onCredentialSubmit,
			page,
			progress,
			sendInteraction,
		}): Promise<void> {
			// Forwarded for signature parity with every other connector's manual-
			// login handoff — see `EnsureVenmoSessionArgs.assist`'s doc in
			// `src/auto-login/venmo.ts` for why this does NOT yet self-resolve
			// without a click: Venmo's only liveness probe requires a navigation
			// that would destroy an in-progress captcha/OTP handoff.
			await ensureVenmoSession({
				assist,
				...(capture ? { capture } : {}),
				checkpoint,
				completeAssistance,
				credentials,
				onCredentialSubmit,
				page,
				progress,
				sendInteraction,
			});
		},
		async collect(ctx: BrowserCollectContext): Promise<void> {
			const { page } = ctx;
			// `ensureSession` may leave the page wherever sign-in redirected it
			// (e.g. `id.venmo.com`); `api.venmo.com`'s CORS allowlist only grants
			// a credentialed fetch from `https://venmo.com`, so collect must
			// establish that origin itself rather than assume ensureSession left
			// it there (F3 in /tmp/review-venmo-browser-redesign-0810.md). See
			// `establishVenmoCollectOrigin`'s doc for why this is wrapped.
			await establishVenmoCollectOrigin(page);
			const fetchPath = makePageFetch(page);
			const account = await fetchProfile(fetchPath);
			const ownerId = account?.id;
			if (!ownerId) {
				throw new Error(
					"venmo_session_expired: /account returned no user id after ensureSession succeeded",
				);
			}
			await collectAllStreams(ctx, fetchPath, ownerId, account);
		},
	});
}
