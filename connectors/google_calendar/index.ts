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
 *       [calendarId]: { sync_token?: string, fingerprints: { [eventId]: sha1 } }
 *     }
 *   }
 *
 * Auth: GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET (shared Google app
 * registration) + GOOGLE_CALENDAR_REFRESH_TOKEN (this connector's own consent
 * grant). See src/google-oauth.ts for the shared refresh primitive.
 */

import { isMainModule } from "@pdpp/connector-protocol";
import { createConnectorHttpGovernor } from "../../packages/polyfill-connectors/src/connector-http-governor.ts";
import {
	type CollectContext,
	emitDetailCoverage,
	type RecordData,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	type FingerprintCursor,
	openFingerprintCursor,
} from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import {
	type GoogleAccessToken,
	isGoogleOAuthGrantInvalid,
	refreshGoogleAccessToken,
	resolveGoogleOAuthCredentials,
} from "../../packages/polyfill-connectors/src/google-oauth.ts";
import { walkPagesWithCeiling } from "../../packages/polyfill-connectors/src/page-ceiling.ts";
import { google_calendarPacingProfile } from "../../packages/polyfill-connectors/src/provider-profile.ts";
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

/**
 * `httpGovernor.request` runs `send()` through `retryHttp`, which wraps a
 * thrown, non-retryable error in `RetryExhaustedError` (with the real error
 * on `.originalCause`) once its bounded attempts are exhausted. `maxAttempts:
 * 1` means that wrapping happens on the very first throw, so a direct
 * `instanceof CalendarSyncTokenExpiredError` check on the caught error never
 * matches — it must also check `.originalCause`.
 */
function isSyncTokenExpired(error: unknown): boolean {
	if (error instanceof CalendarSyncTokenExpiredError) {
		return true;
	}
	return (
		error instanceof Error &&
		"originalCause" in error &&
		(error as { originalCause?: unknown }).originalCause instanceof
			CalendarSyncTokenExpiredError
	);
}

function isCalendarBadRequest(error: unknown): boolean {
	if (error instanceof CalendarApiError) {
		return error.status === 400;
	}
	return (
		error instanceof Error &&
		"originalCause" in error &&
		(error as { originalCause?: unknown }).originalCause instanceof
			CalendarApiError &&
		(error as { originalCause: CalendarApiError }).originalCause.status === 400
	);
}

const REFRESH_TOKEN_ENV_VAR = "GOOGLE_CALENDAR_REFRESH_TOKEN";
const MAX_PAGES_PER_CALENDAR = 200;

const httpGovernor = createConnectorHttpGovernor({
	name: "google_calendar",
	maxAttempts: 1,
	profile: google_calendarPacingProfile(),
});

interface EventsCalendarState {
	readonly fingerprints?: Record<string, string>;
	readonly sync_token?: string;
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

async function pageThroughEvents(args: {
	readonly calendarId: string;
	readonly client: CalendarClientLike;
	readonly ctx: CollectContext;
	readonly cursor: FingerprintCursor;
	readonly maxPages: number;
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
			const page = await httpGovernor.request(
				() =>
					Promise.resolve()
						.then(() =>
							client.listEventsPage(calendarId, {
								...(syncToken ? { syncToken } : {}),
								...(pageToken ? { pageToken } : {}),
							}),
						)
						.catch((error: unknown) => {
							if (
								pageNumber === 1 &&
								args.startPageToken &&
								error instanceof CalendarApiError &&
								error.status === 400
							) {
								throw new SavedCalendarPageRejected(
									"Google Calendar rejected the saved page position",
									{ cause: error },
								);
							}
							throw error;
						}),
				(value) => ({ status: 200, value }),
			);
			const nextPageToken = page.value.nextPageToken ?? undefined;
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
					count: page.value.events.length,
				},
			);
			for (const event of page.value.events) {
				const record = eventRecord(calendarId, event);
				if (cursor.shouldEmit(record)) {
					await ctx.emitRecord("events", record);
				}
			}
			pageToken = nextPageToken;
			if (!pageToken) nextSyncToken = page.value.nextSyncToken;
			return Boolean(pageToken);
		},
	});
	return {
		nextSyncToken: walk.truncated ? (syncToken ?? null) : nextSyncToken,
		nextPageToken: walk.truncated ? pageToken : undefined,
		truncated: walk.truncated,
	};
}

async function syncCalendarEvents(args: {
	readonly calendarId: string;
	readonly client: CalendarClientLike;
	readonly ctx: CollectContext;
	readonly cursor: FingerprintCursor;
	readonly maxPages: number;
	readonly priorSyncToken: string | undefined;
	readonly priorPageToken: string | undefined;
}): Promise<EventsSyncResult> {
	const { calendarId, client, ctx, cursor, maxPages, priorSyncToken } = args;
	try {
		const result = await pageThroughEvents({
			calendarId,
			client,
			ctx,
			cursor,
			maxPages,
			syncToken: priorSyncToken,
			startPageToken: args.priorPageToken,
		});
		return { fullResync: false, ...result };
	} catch (error) {
		const original =
			error instanceof Error && "originalCause" in error
				? error.originalCause
				: error;
		if (
			!isSyncTokenExpired(error) &&
			!(original instanceof SavedCalendarPageRejected)
		) {
			throw error;
		}
		if (original instanceof SavedCalendarPageRejected && priorSyncToken) {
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
			maxPages,
			syncToken: undefined,
		});
		return { fullResync: !result.truncated, ...result };
	}
}

async function persistCalendarEventsResult(args: {
	readonly ctx: CollectContext;
	readonly calendarId: string;
	readonly cursor: FingerprintCursor;
	readonly maxPages: number;
	readonly nextEventsState: Record<string, EventsCalendarState>;
	readonly result: EventsSyncResult;
}): Promise<boolean> {
	const { ctx, calendarId, cursor, maxPages, nextEventsState, result } = args;
	if (result.fullResync) {
		cursor.dropUnseenIds();
	}
	if (result.truncated) {
		await ctx.emit({
			type: "SKIP_RESULT",
			stream: "events",
			reason: "older_pages_deferred_page_budget",
			// The ceiling reported here is the one actually enforced, not the
			// module default — otherwise a lowered cap would disclose a limit the
			// walk never applied.
			message: `Google Calendar ${calendarId}: stopped at the ${String(maxPages)}-page limit with more events listed`,
			diagnostics: {
				calendar_id: calendarId,
				page_limit: maxPages,
				unread_pages: 1,
			},
		});
	}
	nextEventsState[calendarId] = {
		...(result.nextSyncToken ? { sync_token: result.nextSyncToken } : {}),
		...(result.nextPageToken ? { next_page_token: result.nextPageToken } : {}),
		fingerprints: cursor.toState(),
	};
	return !result.truncated;
}

/** Structural shape the connector needs from a Calendar client — lets tests
 *  substitute a fake without extending the concrete `GoogleCalendarClient`. */
export interface CalendarClientLike {
	listCalendars: () => Promise<CalendarListEntry[]>;
	listEventsPage: (
		calendarId: string,
		options: { pageToken?: string; syncToken?: string; timeMin?: string },
	) => Promise<import("./api.ts").EventsPage>;
}

interface CalendarCollectOptions {
	readonly clientFactory?: (accessToken: string) => CalendarClientLike;
	readonly env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
	readonly getAccessToken?: () => Promise<GoogleAccessToken>;
	/** Test seam: lowers the page ceiling so truncation is reachable without
	 *  standing up {@link MAX_PAGES_PER_CALENDAR} pages of fixtures. */
	readonly maxPagesPerCalendar?: number;
}

function originalError(error: unknown): unknown {
	return error instanceof Error && "originalCause" in error
		? error.originalCause
		: error;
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
				if (isGoogleOAuthGrantInvalid(error)) {
					throw new Error("google_calendar_auth_failed", { cause: error });
				}
				throw error;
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
	const calendars = await httpGovernor
		.request(
			() => client.listCalendars(),
			(value) => ({ status: 200, value }),
		)
		.catch(async (error: unknown) => {
			const cause = originalError(error);
			if (
				!(cause instanceof CalendarListUnreadableError) &&
				!unreadableSuccess(cause)
			)
				throw error;
			const reason =
				cause instanceof CalendarListUnreadableError
					? cause.reason
					: "calendar_list_malformed_page";
			if (wantsCalendars) await skipUnreadable(ctx, "calendars", reason);
			if (wantsEvents) await skipUnreadable(ctx, "events", reason);
			return null;
		});
	if (calendars === null) return;

	const calendarsCursor = openFingerprintCursor(state.calendars);
	if (wantsCalendars) {
		for (const entry of calendars.value) {
			const record = calendarRecord(entry);
			if (calendarsCursor.shouldEmit(record)) {
				await ctx.emitRecord("calendars", record);
			}
		}
		calendarsCursor.dropUnseenIds();
		await ctx.emit({
			type: "STATE",
			stream: "calendars",
			cursor: { fingerprints: calendarsCursor.toState() },
		});
	}

	if (!wantsEvents) {
		return;
	}

	const nextEventsState: Record<string, EventsCalendarState> = {
		...(state.events ?? {}),
	};
	const requiredCalendarIds = calendars.value.map((c) => c.id);
	const coveredCalendarIds: string[] = [];
	let malformedEvents = false;
	let refusedEvents = false;
	let hasEventsCheckpoint = false;

	for (const entry of calendars.value) {
		const priorCalendarState = state.events?.[entry.id];
		const eventsCursor = openFingerprintCursor(priorCalendarState, {
			excludeFromFingerprint: [...EVENT_FINGERPRINT_EXCLUDE],
		});
		await ctx.progress("Syncing Google Calendar events", { stream: "events" });
		const result = await syncCalendarEvents({
			calendarId: entry.id,
			client,
			ctx,
			cursor: eventsCursor,
			maxPages: maxPagesPerCalendar,
			priorSyncToken: priorCalendarState?.sync_token,
			priorPageToken: priorCalendarState?.next_page_token,
		}).catch(async (error: unknown) => {
			const cause = originalError(error);
			if (
				cause instanceof CalendarEventsUnreadableError ||
				unreadableSuccess(cause)
			) {
				malformedEvents = true;
				await skipUnreadable(
					ctx,
					"events",
					cause instanceof CalendarEventsUnreadableError
						? cause.reason
						: "calendar_events_malformed_page",
				);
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
				throw error;
			}
			return null;
		});
		// A transient failure leaves this calendar's prior state intact and uncovered.
		if (result === null) continue;
		// A syncToken response is a PARTIAL delta (only changed/deleted events
		// surface), so pruning is only valid on the full-resync path — the same
		// rule Gmail/YNAB apply to their own delta vs. full-scan cursors.
		if (
			await persistCalendarEventsResult({
				ctx,
				calendarId: entry.id,
				cursor: eventsCursor,
				maxPages: maxPagesPerCalendar,
				nextEventsState,
				result,
			})
		) {
			coveredCalendarIds.push(entry.id);
		}
		hasEventsCheckpoint = true;
	}

	// Hold publication until a later calendar can no longer refuse this run.
	if (refusedEvents) {
		await ctx.emit({
			type: "SKIP_RESULT",
			stream: "events",
			reason: "calendar_events_access_denied",
			recovery_hint: { action: "retry_by_runtime", retryable: true },
			message:
				"Google Calendar denied access to some events. Other readable events were saved; the previous sync position was kept.",
		});
		return;
	}
	if (hasEventsCheckpoint) {
		await ctx.emit({
			type: "STATE",
			stream: "events",
			cursor: nextEventsState,
		});
	}
	if (malformedEvents) return;
	await emitDetailCoverage(ctx, {
		stream: "events",
		stateStream: "events",
		requiredKeys: requiredCalendarIds,
		hydratedKeys: coveredCalendarIds,
		considered: requiredCalendarIds.length,
		covered: coveredCalendarIds.length,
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
	});
}
