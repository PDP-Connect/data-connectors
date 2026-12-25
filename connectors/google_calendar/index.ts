#!/usr/bin/env node

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP Google Calendar Connector (v0.1.0)
 *
 * Official Calendar API v3 (OAuth2, `calendar.readonly` scope) — distinct
 * from the existing `ical` connector, which reads owner-supplied .ics files
 * or subscription URLs with no OAuth and no attendee/recurrence-via-API
 * fidelity. This connector differentiates by syncing directly against
 * Google's account API: syncToken-based incremental paging, in-band
 * deletion tombstones (`status: "cancelled"`), and a full resync on
 * syncToken expiry (HTTP 410).
 *
 * Streams: calendars, events.
 *
 * State shape:
 *   {
 *     calendars: { fingerprints: { [calendarId]: sha1 } },
 *     events: {
 *       [calendarId]: {
 *         sync_token?: string,
 *         synced_since?: string,
 *         fingerprints: { [eventId]: sha1 }
 *       }
 *     }
 *   }
 *
 * A sync token reports only later changes, so events a `since` limit held back
 * would never be listed again. `synced_since` is the limit the saved position
 * was read under; a sync with an earlier limit, or none, also reads the
 * calendar in full once. `until` needs no such record: the runtime saves no
 * STATE for a run that held back an event at or after it.
 *
 * Auth: GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET (shared Google app
 * registration) + GOOGLE_CALENDAR_REFRESH_TOKEN (this connector's own consent
 * grant). See src/google-oauth.ts for the shared refresh primitive.
 */

import { isMainModule } from "@pdpp/connector-protocol";
import {
	ConnectorRateLimitedError,
	createConnectorHttpGovernor,
} from "../../packages/polyfill-connectors/src/connector-http-governor.ts";
import {
	type CollectContext,
	createConnectorFailure,
	emitDetailCoverage,
	type NormalizeTerminalError,
	type RecordData,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	type FingerprintCursor,
	openFingerprintCursor,
} from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import {
	type GoogleAccessToken,
	GoogleOAuthError,
	refreshGoogleAccessToken,
	resolveGoogleOAuthCredentials,
} from "../../packages/polyfill-connectors/src/google-oauth.ts";
import { moreToCome } from "../../packages/polyfill-connectors/src/more-to-come.ts";
import { walkPagesWithCeiling } from "../../packages/polyfill-connectors/src/page-ceiling.ts";
import { plainStops } from "../../packages/polyfill-connectors/src/plain-stop.ts";
import { google_calendarPacingProfile } from "../../packages/polyfill-connectors/src/provider-profile.ts";
import { isOutsideTimeRange } from "../../packages/polyfill-connectors/src/time-range.ts";
import {
	CalendarApiError,
	type CalendarEvent,
	CalendarEventsUnreadableError,
	type CalendarListEntry,
	CalendarListUnreadableError,
	CalendarSyncTokenExpiredError,
	GoogleCalendarClient,
} from "./api.ts";
import { validateRecord } from "./schemas.ts";

function isSyncTokenExpired(error: unknown): boolean {
	return error instanceof CalendarSyncTokenExpiredError;
}

function isCalendarBadRequest(error: unknown): boolean {
	return error instanceof CalendarApiError && error.status === 400;
}

const REFRESH_TOKEN_ENV_VAR = "GOOGLE_CALENDAR_REFRESH_TOKEN";

/**
 * A revoked or expired Google grant ends the run with the re-authorize
 * signal and one plain sentence, not a generic failure.
 */
export const normalizeGoogleCalendarTerminalError: NormalizeTerminalError =
	plainStops("google_calendar", [
		{
			hint: "refresh_credentials",
			match: /\bgoogle_calendar_scope_missing\b/,
			retryable: false,
			sentence:
				"DataConnect may not read your Google Calendar, so sign in again and allow it.",
		},
		{
			hint: "refresh_credentials",
			match: /google_calendar_auth_failed|invalid_grant/i,
			retryable: false,
			sentence: "Your Google Calendar sign-in has expired, so sign in again.",
		},
		{
			hint: "not_retriable",
			match: /google_calendar_oauth_client_rejected/i,
			retryable: false,
			sentence:
				"Google did not accept this connector's app settings, so its setup needs fixing.",
		},
		{
			hint: "retry_by_runtime",
			match: /google_calendar_token_unavailable/i,
			retryable: true,
			sentence:
				"Google could not be reached to renew your sign-in, so this run will be tried again.",
		},
	]);

const LEADING_OAUTH_ERROR_RE = /"error"\s*:\s*"([a-z_]+)"/;

/**
 * The OAuth `error` code in a token-endpoint answer, when it carries one. The
 * shared helper keeps only the first 500 characters of the answer, so a long
 * `error_description` can cut the JSON short; the code comes first in Google's
 * answers, so a cut answer is read for its `error` field directly.
 */
function oauthErrorCode(error: GoogleOAuthError): string | null {
	try {
		const parsed: unknown = JSON.parse(error.bodySnippet);
		const code =
			typeof parsed === "object" && parsed !== null
				? (parsed as { error?: unknown }).error
				: undefined;
		return typeof code === "string" ? code : null;
	} catch {
		return LEADING_OAUTH_ERROR_RE.exec(error.bodySnippet)?.[1] ?? null;
	}
}

/**
 * What a failed access-token refresh means. Only an `invalid_grant` answer
 * says the owner's grant is dead, so only it asks them to sign in again (the
 * shared helper calls every 400/401 a dead grant). A rejected app
 * registration stops the run without blaming the owner's sign-in; a 5xx, a
 * rate limit or a transport failure is worth trying again next run.
 */
function refreshFailure(error: unknown): unknown {
	if (error instanceof GoogleOAuthError) {
		if (
			(error.status === 400 || error.status === 401) &&
			oauthErrorCode(error) === "invalid_grant"
		) {
			return new Error("google_calendar_auth_failed", { cause: error });
		}
		if (error.status >= 500 || error.status === 429) {
			return createConnectorFailure(
				"google_calendar_token_unavailable",
				`google_oauth_token_error: ${error.status}`,
				{ cause: error, retryable: true },
			);
		}
		if (error.status >= 400) {
			return createConnectorFailure(
				"google_calendar_oauth_client_rejected",
				`google_oauth_token_error: ${error.status}`,
				{ cause: error, retryable: false },
			);
		}
		return error;
	}
	// fetch rejects with a TypeError when the request never got an answer.
	if (error instanceof TypeError) {
		return createConnectorFailure(
			"google_calendar_token_unavailable",
			"google_oauth_token_request_failed",
			{ cause: error, retryable: true },
		);
	}
	return error;
}
const MAX_PAGES_PER_CALENDAR = 200;

const httpGovernor = createConnectorHttpGovernor({
	name: "google_calendar",
	maxAttempts: 3,
	profile: google_calendarPacingProfile(),
});

async function requestCalendar<T>(send: () => Promise<T>): Promise<T> {
	const { value: result } = await httpGovernor.request(
		async () => {
			try {
				return { ok: true as const, value: await send() };
			} catch (error) {
				return { ok: false as const, error };
			}
		},
		(value) => {
			if (
				!value.ok &&
				value.error instanceof CalendarApiError &&
				value.error.quotaExceeded
			) {
				return {
					status: 429,
					headers: { "retry-after": value.error.retryAfter },
					value,
				};
			}
			// Keep Google's other typed errors for the caller's recovery logic.
			return { status: 200, value };
		},
	);
	if (!result.ok) throw result.error;
	return result.value;
}

interface EventsCalendarState {
	readonly fingerprints?: Record<string, string>;
	readonly sync_token?: string;
	readonly synced_since?: string;
	readonly next_page_token?: string;
}

interface GoogleCalendarState {
	readonly calendars?: { fingerprints?: Record<string, string> };
	readonly events?: Record<string, EventsCalendarState>;
}

function calendarRecord(entry: CalendarListEntry): RecordData {
	return {
		id: entry.id,
		summary: entry.summary,
		time_zone: entry.timeZone,
		access_role: entry.accessRole,
		primary: entry.primary,
		source: "google_calendar_api",
	};
}

function isAllDay(event: CalendarEvent): boolean {
	return Boolean(event.start?.date && !event.start?.dateTime);
}

function eventRecord(calendarId: string, event: CalendarEvent): RecordData {
	const deleted = event.status === "cancelled";
	return {
		id: event.id,
		calendar_id: calendarId,
		summary: event.summary,
		description: event.description,
		location: event.location,
		status: event.status,
		deleted,
		start: event.start?.dateTime ?? null,
		start_date: event.start?.date ?? null,
		end: event.end?.dateTime ?? null,
		end_date: event.end?.date ?? null,
		all_day: isAllDay(event),
		organizer_email: event.organizer?.email ?? null,
		organizer_display_name: event.organizer?.displayName ?? null,
		attendees: event.attendees.map((a) => ({
			email: a.email,
			display_name: a.displayName,
			organizer: a.organizer,
			optional: a.optional,
			response_status: a.responseStatus,
			self: a.self,
		})),
		recurrence: event.recurrence,
		recurring_event_id: event.recurringEventId,
		html_link: event.htmlLink,
		updated: event.updated,
		source: "google_calendar_api",
	};
}

/** Fingerprint fields to exclude for events: `updated` is Google's own
 *  server-side write timestamp and moves whenever Google recomputes derived
 *  state without a human-visible content change (e.g. recurrence expansion
 *  bookkeeping); the rest of the record is the real content signal. */
const EVENT_FINGERPRINT_EXCLUDE = ["updated"] as const;

interface EventsSyncResult {
	readonly fullResync: boolean;
	readonly nextSyncToken: string | null;
	readonly nextPageToken: string | undefined;
	readonly truncated: boolean;
}

/**
 * Page through one calendar's events once, either incrementally (`syncToken`
 * set) or as a full listing (`syncToken` absent). Shared by both the
 * incremental attempt, the rejected-saved-page-token retry (page 1 with the
 * sync token kept) and the expired-token full-resync fallback in
 * {@link syncCalendarEvents} — those passes differ only in which tokens are
 * sent, so factoring the loop out keeps each call site's own cognitive
 * complexity within the lint ceiling.
 */
class SavedCalendarPageRejected extends Error {}
interface RefusedEvent {
	readonly calendarId: string;
	readonly eventId: string;
}

const refusedEventKey = (calendarId: string, eventId: string): string =>
	JSON.stringify([calendarId, eventId]);

async function reportRefusedEvent(ctx: CollectContext, item: RefusedEvent): Promise<void> {
	const message = "A Google Calendar event could not be read in the expected shape.";
	const otherwise = {
		reason: "shape_check_failed",
		recovery_hint: { action: "retry_by_runtime", retryable: true },
		diagnostics: { id: item.eventId },
	};
	if (ctx.itemNotRead) {
		await ctx.itemNotRead({
			stream: "events", recordKey: item.eventId, reason: "connector_transform_failed",
			locator: { kind: "google_calendar.event", calendar_id: item.calendarId, event_id: item.eventId },
			message, otherwise,
		});
	} else {
		await ctx.emit({ type: "SKIP_RESULT", stream: "events", message, ...otherwise, reason: "shape_check_failed" });
	}
}

async function pageThroughEvents(args: {
	readonly calendarId: string;
	readonly client: CalendarClientLike;
	readonly ctx: CollectContext;
	readonly cursor: FingerprintCursor;
	readonly maxPages: number;
	readonly refusedItems: Map<string, RefusedEvent>;
	readonly syncToken: string | undefined;
	readonly startPageToken?: string | undefined;
}): Promise<Omit<EventsSyncResult, "fullResync">> {
	const { calendarId, client, ctx, cursor, maxPages, syncToken } = args;
	let pageToken = args.startPageToken;
	const seenTokens = new Set(pageToken ? [pageToken] : []);
	let nextSyncToken: string | null = null;
	const walk = await walkPagesWithCeiling({
		maxPages,
		fetchPage: async (pageNumber) => {
			const page = await requestCalendar(async () => {
				try {
					return await client.listEventsPage(calendarId, {
						...(syncToken ? { syncToken } : {}),
						...(pageToken ? { pageToken } : {}),
					});
				} catch (error) {
					if (
						pageNumber === 1 &&
						args.startPageToken &&
						isCalendarBadRequest(error)
					) {
						throw new SavedCalendarPageRejected(
							"Google Calendar rejected the saved page position",
							{ cause: error },
						);
					}
					throw error;
				}
			});
			const nextPageToken = page.nextPageToken ?? undefined;
			if (nextPageToken) {
				if (seenTokens.has(nextPageToken))
					throw new CalendarEventsUnreadableError(
						"calendar_events_repeated_page_token",
					);
				seenTokens.add(nextPageToken);
			}
			await ctx.progress(
				`Fetched Google Calendar events page ${String(pageNumber)}`,
				{
					stream: "events",
					count: page.events.length,
				},
			);
			for (const event of page.events) {
				const record = eventRecord(calendarId, event);
				// The runtime withholds an event the grant leaves out. Do not
				// fingerprint it, or a later sync that includes it would skip it as
				// already sent.
				const selected = ctx.isRecordSelected?.("events", record) ?? true;
				const refusalKey = refusedEventKey(calendarId, event.id);
				// A cancellation is an explicit deletion, not an invalid full record.
				if (selected && record.deleted !== true && !validateRecord("events", record).ok) {
					if (!event.id) throw new CalendarEventsUnreadableError();
					args.refusedItems.set(refusalKey, { calendarId, eventId: event.id });
					continue;
				}
				if (!selected || cursor.shouldEmit(record)) {
					await ctx.emitRecord("events", record);
				}
				if (selected) args.refusedItems.delete(refusalKey);
			}
			pageToken = nextPageToken;
			if (!pageToken) nextSyncToken = page.nextSyncToken;
			return Boolean(pageToken);
		},
	});
	return {
		nextSyncToken: walk.truncated ? (syncToken ?? null) : nextSyncToken,
		nextPageToken: walk.truncated ? pageToken : undefined,
		truncated: walk.truncated,
	};
}

interface SyncCalendarEventsArgs {
	readonly calendarId: string;
	readonly client: CalendarClientLike;
	readonly ctx: CollectContext;
	readonly cursor: FingerprintCursor;
	readonly maxPages: number;
	readonly refusedItems: Map<string, RefusedEvent>;
	readonly priorSyncToken: string | undefined;
	readonly priorPageToken: string | undefined;
}

async function syncCalendarEvents(
	args: SyncCalendarEventsArgs,
): Promise<EventsSyncResult> {
	const { calendarId, client, ctx, cursor, maxPages, priorSyncToken } = args;
	try {
		const result = await pageThroughEvents({
			calendarId,
			client,
			ctx,
			cursor,
			refusedItems: args.refusedItems,
			maxPages,
			syncToken: priorSyncToken,
			startPageToken: args.priorPageToken,
		});
		return { fullResync: false, ...result };
	} catch (error) {
		if (
			!isSyncTokenExpired(error) &&
			!(error instanceof SavedCalendarPageRejected)
		) {
			throw error;
		}
		if (error instanceof SavedCalendarPageRejected && priorSyncToken) {
			// Only the saved page position was rejected; the sync token may still
			// be valid. Retry page 1 keeping it, so cancelled tombstones in the
			// delta still arrive as deletions. Full-resync only if that retry
			// also fails with 400 or 410 (sync-token expiry).
			try {
				const result = await pageThroughEvents({
					calendarId,
					client,
					ctx,
					cursor,
					refusedItems: args.refusedItems,
					maxPages,
					syncToken: priorSyncToken,
				});
				return { fullResync: false, ...result };
			} catch (retryError) {
				if (
					!isCalendarBadRequest(retryError) &&
					!isSyncTokenExpired(retryError)
				) {
					throw retryError;
				}
			}
		}
		// Expired-token full-resync: discard the saved page and sync tokens. Keep prior
		// fingerprints while re-listing to avoid emitting duplicates. The caller
		// drops unseen IDs only if this fresh listing was not truncated.
		const result = await pageThroughEvents({
			calendarId,
			client,
			ctx,
			cursor,
			refusedItems: args.refusedItems,
			maxPages,
			syncToken: undefined,
		});
		return { fullResync: !result.truncated, ...result };
	}
}

/** True when this sync's `since` admits events the saved position's did not. */
function startsEarlier(
	since: string | undefined,
	syncedSince: string | undefined,
): boolean {
	return (
		syncedSince !== undefined &&
		(since === undefined || isOutsideTimeRange({ since: syncedSince }, since))
	);
}

/**
 * Catch up a calendar whose saved position was read under a later `since`. The
 * saved changes are read first because a full listing omits deleted events.
 */
async function syncWidenedCalendarEvents(
	args: SyncCalendarEventsArgs,
): Promise<EventsSyncResult> {
	if (args.priorSyncToken) {
		const changes = await syncCalendarEvents(args);
		// An expired token already forced the full listing. A cut-off read of the
		// changes resumes next sync, before the full listing starts.
		if (changes.fullResync || changes.truncated) return changes;
	}
	return syncCalendarEvents({
		...args,
		priorSyncToken: undefined,
		priorPageToken: undefined,
	});
}

function saveCalendarPosition(args: {
	readonly calendarId: string;
	readonly cursor: FingerprintCursor;
	readonly nextEventsState: Record<string, EventsCalendarState>;
	readonly result: EventsSyncResult;
	readonly syncedSince: string | undefined;
	readonly refusedItems: ReadonlyMap<string, RefusedEvent>;
}): void {
	const { calendarId, cursor, nextEventsState, result, syncedSince } = args;
	if (result.fullResync && ![...args.refusedItems.values()].some((item) => item.calendarId === calendarId)) {
		cursor.dropUnseenIds();
	}
	nextEventsState[calendarId] = {
		...(result.nextSyncToken ? { sync_token: result.nextSyncToken } : {}),
		...(result.nextPageToken ? { next_page_token: result.nextPageToken } : {}),
		...(syncedSince ? { synced_since: syncedSince } : {}),
		fingerprints: cursor.toState(),
	};
}

/** Structural shape the connector needs from a Calendar client — lets tests
 *  substitute a fake without extending the concrete `GoogleCalendarClient`. */
export interface CalendarClientLike {
	listCalendars: () => Promise<CalendarListEntry[]>;
	getEvent?: (calendarId: string, eventId: string) => Promise<CalendarEvent>;
	listEventsPage: (
		calendarId: string,
		options: { pageToken?: string; syncToken?: string; timeMin?: string },
	) => Promise<import("./api.ts").EventsPage>;
}
/** Noted events asked for again in one sync, for each calendar. */
const EVENT_GAPS_PER_SYNC = 10;

/**
 * Retry individual gaps without spending the rest of a calendar's page budget.
 * The order is random: the host hands the gaps out in the same order each time,
 * so a few events that always fail would keep the others from their turn.
 */
export async function recoverEventGaps(
	ctx: CollectContext,
	client: CalendarClientLike,
	calendars: readonly CalendarListEntry[],
	maxPages: number,
	random: () => number = Math.random,
): Promise<Map<string, number>> {
	const used = new Map<string, number>();
	const limit = ctx.recoveryOnly
		? maxPages
		: Math.min(EVENT_GAPS_PER_SYNC, Math.max(Math.min(1, maxPages - 1), Math.floor(maxPages / 2)));
	if (!client.getEvent || limit === 0) return used;
	const allowed = new Set(calendars.map((calendar) => calendar.id));
	const resources = ctx.requested.get("events")?.resources;
	const seen = new Set<string>();
	let rateLimited = false;
	const recoverPage = async (gaps: CollectContext["detailGaps"]): Promise<number> => {
		let fresh = 0;
		const inTurn = gaps
			.map((gap) => ({ gap, turn: random() }))
			.sort((a, b) => a.turn - b.turn);
		for (const { gap } of inTurn) {
			if (seen.has(gap.gap_id)) continue;
			seen.add(gap.gap_id);
			fresh += 1;
			const locator = gap.detail_locator;
			const calendarId = locator?.calendar_id;
			const eventId = locator?.event_id;
			if (gap.stream !== "events" || locator?.kind !== "google_calendar.event" ||
				typeof calendarId !== "string" || !allowed.has(calendarId) ||
				typeof eventId !== "string" || !eventId || eventId !== gap.record_key ||
				(Array.isArray(resources) && resources.length > 0 && !resources.some((id) => String(id) === eventId)) ||
				(used.get(calendarId) ?? 0) >= limit) continue;
			used.set(calendarId, (used.get(calendarId) ?? 0) + 1);
			let event: CalendarEvent;
			try {
				event = await requestCalendar(() => client.getEvent!(calendarId, eventId));
			} catch (cause) {
				// Absence or refusal is not a delete notice. Leave the gap owed.
				if (cause instanceof ConnectorRateLimitedError) {
					rateLimited = true;
					return fresh;
				}
				if (cause instanceof CalendarEventsUnreadableError ||
					(cause instanceof CalendarApiError && cause.status !== 401)) continue;
				throw cause;
			}
			if (event.id !== eventId) continue;
			const record = eventRecord(calendarId, event);
			if (ctx.isRecordSelected?.("events", record) === false ||
				(record.deleted !== true && !validateRecord("events", record).ok)) continue;
			await ctx.emitRecord("events", record);
			await ctx.emit({
				type: "DETAIL_GAP_RECOVERED", stream: "events", gap_id: gap.gap_id,
				record_key: eventId, reference_only: true,
				...(gap.lease_id ? { lease_id: gap.lease_id } : {}),
			});
		}
		return fresh;
	};
	await recoverPage(ctx.detailGaps ?? []);
	for (let page = 0; !rateLimited && page < maxPages; page += 1) {
		if ([...allowed].every((id) => (used.get(id) ?? 0) >= limit)) break;
		const gaps = await ctx.requestDetailGapPage({ streams: ["events"] });
		if ((await recoverPage(gaps)) === 0) break;
	}
	return used;
}

interface CalendarCollectOptions {
	readonly clientFactory?: (accessToken: string) => CalendarClientLike;
	readonly env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
	readonly getAccessToken?: () => Promise<GoogleAccessToken>;
	/** Test seam: lowers the page ceiling so truncation is reachable without
	 *  standing up {@link MAX_PAGES_PER_CALENDAR} pages of fixtures. */
	readonly maxPagesPerCalendar?: number;
}

function unreadableSuccess(error: unknown): boolean {
	return (
		error instanceof CalendarApiError &&
		error.status >= 200 &&
		error.status < 300
	);
}

async function skipUnreadable(
	ctx: CollectContext,
	stream: "calendars" | "events",
	reason:
		| "calendar_list_malformed_page"
		| "calendar_list_repeated_page_token"
		| "calendar_events_malformed_page"
		| "calendar_events_missing_pagination"
		| "calendar_events_repeated_page_token",
): Promise<void> {
	await ctx.emit({
		type: "SKIP_RESULT",
		stream,
		reason,
		recovery_hint: { action: "retry_by_runtime", retryable: true },
		message:
			"A Google Calendar page could not be read; the previous sync position was kept.",
	});
}

export async function collectGoogleCalendar(
	ctx: CollectContext,
	options: CalendarCollectOptions = {},
): Promise<void> {
	const env = options.env ?? process.env;
	const maxPagesPerCalendar =
		options.maxPagesPerCalendar ?? MAX_PAGES_PER_CALENDAR;
	const getAccessToken =
		options.getAccessToken ??
		(async (): Promise<GoogleAccessToken> => {
			const credentials = resolveGoogleOAuthCredentials(
				env,
				REFRESH_TOKEN_ENV_VAR,
			);
			try {
				return await refreshGoogleAccessToken(credentials);
			} catch (error) {
				throw refreshFailure(error);
			}
		});

	const wantsCalendars = ctx.requested.has("calendars");
	const wantsEvents = ctx.requested.has("events");
	if (!(wantsCalendars || wantsEvents)) {
		await ctx.progress("No Google Calendar streams requested", {
			stream: "calendars",
		});
		return;
	}

	const { accessToken } = await getAccessToken();
	const client = options.clientFactory
		? options.clientFactory(accessToken)
		: new GoogleCalendarClient({ accessToken });

	const state = (ctx.state as GoogleCalendarState) ?? {};
	const calendars = await requestCalendar(() => client.listCalendars()).catch(
		async (cause: unknown) => {
			if (
				!(cause instanceof CalendarListUnreadableError) &&
				!unreadableSuccess(cause)
			)
				throw cause;
			const reason =
				cause instanceof CalendarListUnreadableError
					? cause.reason
					: "calendar_list_malformed_page";
			if (wantsCalendars) await skipUnreadable(ctx, "calendars", reason);
			if (wantsEvents) await skipUnreadable(ctx, "events", reason);
			return null;
		},
	);
	if (calendars === null) return;

	const calendarsCursor = openFingerprintCursor(state.calendars);
	if (wantsCalendars && !ctx.recoveryOnly) {
		for (const entry of calendars) {
			const record = calendarRecord(entry);
			if (calendarsCursor.shouldEmit(record)) {
				await ctx.emitRecord("calendars", record);
			}
		}
		calendarsCursor.dropUnseenIds();
		await emitDetailCoverage(ctx, {
			stream: "calendars",
			stateStream: "calendars",
			requiredKeys: calendars.map((entry) => entry.id),
			hydratedKeys: calendars.map((entry) => entry.id),
			considered: calendars.length,
			covered: calendars.length,
		});
		await ctx.emit({
			type: "STATE",
			stream: "calendars",
			cursor: { fingerprints: calendarsCursor.toState() },
		});
	}

	if (!wantsEvents) {
		return;
	}

	const recoveredReads = await recoverEventGaps(ctx, client, calendars, maxPagesPerCalendar);
	if (ctx.recoveryOnly) return;
	const refusedItems = new Map<string, RefusedEvent>();
	const nextEventsState: Record<string, EventsCalendarState> = {
		...(state.events ?? {}),
	};
	const requiredCalendarIds = calendars.map((c) => c.id);
	const coveredCalendarIds: string[] = [];
	// Calendars that stopped at the page limit with their next page saved.
	const pausedCalendarIds: string[] = [];
	let refusedEvents = false;
	let rateLimitedEvents = false;
	let hasEventsCheckpoint = false;
	const since = ctx.requested.get("events")?.time_range?.since;

	for (const entry of calendars) {
		const priorCalendarState = state.events?.[entry.id];
		const eventsCursor = openFingerprintCursor(priorCalendarState, {
			excludeFromFingerprint: [...EVENT_FINGERPRINT_EXCLUDE],
		});
		await ctx.progress("Syncing Google Calendar events", { stream: "events" });
		const widened = startsEarlier(since, priorCalendarState?.synced_since);
		const syncEvents = widened ? syncWidenedCalendarEvents : syncCalendarEvents;
		const result = await syncEvents({
			calendarId: entry.id,
			client,
			ctx,
			cursor: eventsCursor,
			refusedItems,
			maxPages: maxPagesPerCalendar - (recoveredReads.get(entry.id) ?? 0),
			priorSyncToken: priorCalendarState?.sync_token,
			priorPageToken: priorCalendarState?.next_page_token,
		}).catch(async (cause: unknown) => {
			if (
				cause instanceof CalendarEventsUnreadableError ||
				unreadableSuccess(cause)
			) {
				await skipUnreadable(
					ctx,
					"events",
					cause instanceof CalendarEventsUnreadableError
						? cause.reason
						: "calendar_events_malformed_page",
				);
				return null;
			}
			if (cause instanceof ConnectorRateLimitedError) {
				rateLimitedEvents = true;
				return null;
			}
			// A calendar-specific denial must not stop the remaining calendars.
			if (cause instanceof CalendarApiError && cause.status === 403) {
				refusedEvents = true;
				return null;
			}
			if (
				!(cause instanceof CalendarApiError) ||
				!(
					cause.status === 408 ||
					cause.status === 429 ||
					(cause.status >= 500 && cause.status <= 599)
				)
			) {
				throw cause;
			}
			return null;
		});
		// A transient failure leaves this calendar's prior state intact and uncovered.
		if (result === null) continue;
		// A syncToken response is a PARTIAL delta (only changed/deleted events
		// surface), so pruning is only valid on the full-resync path — the same
		// rule Gmail/YNAB apply to their own delta vs. full-scan cursors.
		saveCalendarPosition({
			calendarId: entry.id,
			cursor: eventsCursor,
			nextEventsState,
			result,
			refusedItems,
			// A widened sync cut off while still reading changes has not started
			// its full listing, so the next sync must still see the old limit.
			syncedSince:
				widened && result.truncated && result.nextSyncToken
					? priorCalendarState?.synced_since
					: since,
		});
		(result.truncated ? pausedCalendarIds : coveredCalendarIds).push(entry.id);
		hasEventsCheckpoint = true;
	}

	// One message for the stream. A refused or rate-limited calendar still sends
	// its own plain skip below, and DataConnect then saves no position for any
	// calendar of this run.
	const readCalendars = coveredCalendarIds.length + pausedCalendarIds.length;
	if (pausedCalendarIds.length > 0) {
		await ctx.emit(
			moreToCome({
				stream: "events",
				reason: "page_budget_deferred",
				message:
					"Part of your calendar history is not copied yet, and the rest will come on the next syncs.",
				boundary: "calendars",
				positionSaved: true,
				read: readCalendars,
				diagnostics: {
					calendar_ids: pausedCalendarIds,
					page_limit: maxPagesPerCalendar,
				},
			}),
		);
	}

	// The host decides whether a refused item is stored as a gap. If it
	// cannot store one, its plain skip must come after the continuation.
	for (const item of refusedItems.values()) await reportRefusedEvent(ctx, item);

	if (refusedEvents) {
		await ctx.emit({
			type: "SKIP_RESULT",
			stream: "events",
			reason: "calendar_events_access_denied",
			recovery_hint: { action: "retry_by_runtime", retryable: true },
			message:
				"Google Calendar denied access to some events. The affected calendars kept their previous sync positions.",
		});
	}
	if (rateLimitedEvents) {
		await ctx.emit({
			type: "SKIP_RESULT",
			stream: "events",
			reason: "calendar_events_rate_limited",
			recovery_hint: { action: "retry_by_runtime", retryable: true },
			message:
				"Google slowed some calendar reads. The affected calendars kept their previous sync positions.",
		});
	}
	if (hasEventsCheckpoint) {
		await ctx.emit({
			type: "STATE",
			stream: "events",
			cursor: nextEventsState,
		});
	}
	// A skipped calendar leaves events incomplete rather than looking
	// complete: coverage is declared with the calendars actually read, and
	// the skipped calendar keeps its prior position for the next run.
	// A paused calendar counts as covered, because this run read its part, and
	// the message above says that it has more. It is not a required key:
	// DataConnect saves no position while a required key is not hydrated.
	await emitDetailCoverage(ctx, {
		stream: "events",
		stateStream: "events",
		requiredKeys: requiredCalendarIds.filter(
			(id) => !pausedCalendarIds.includes(id),
		),
		hydratedKeys: coveredCalendarIds,
		considered: requiredCalendarIds.length,
		covered: readCalendars,
	});
}

if (isMainModule(import.meta.url)) {
	runConnector({
		name: "google_calendar",
		validateRecord,
		retryablePattern:
			/429|5\d\d|timeout|temporar|rate|unavailable|google_calendar_api_error/i,
		isTombstone: (stream, data) => stream === "events" && data.deleted === true,
		auth: {
			kind: "env",
			required: [
				"GOOGLE_OAUTH_CLIENT_ID",
				"GOOGLE_OAUTH_CLIENT_SECRET",
				REFRESH_TOKEN_ENV_VAR,
			],
		},
		collect: (ctx) => collectGoogleCalendar(ctx),
		normalizeTerminalError: normalizeGoogleCalendarTerminalError,
	});
}
