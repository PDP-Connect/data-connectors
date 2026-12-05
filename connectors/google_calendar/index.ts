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
import { connectorDiagnostic } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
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
	type CalendarListEntry,
	CalendarListingError,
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

interface EventPageCheckpoint {
	readonly page_token: string;
	readonly sync_token: string | null;
	readonly seen_ids?: readonly string[];
}

interface EventsCalendarState {
	readonly id_scope?: "calendar";
	readonly checkpoint?: EventPageCheckpoint;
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

function eventRecord(calendarId: string, id: string, event: CalendarEvent): RecordData {
	const deleted = event.status === "cancelled";
	return {
		id,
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

<<<<<<< HEAD
type EventsSyncResult =
	| { readonly checkpoint: EventPageCheckpoint; readonly kind: "deferred" }
	| {
			readonly kind: "complete";
			readonly nextSyncToken: string | null;
			readonly seenIds: ReadonlySet<string> | undefined;
	  }
	| { readonly kind: "malformed"; readonly reason: string };

function listingError(error: unknown): CalendarListingError | undefined {
	const cause =
		error instanceof Error && "originalCause" in error
			? error.originalCause
			: error;
	return cause instanceof CalendarListingError ? cause : undefined;
}

function validCheckpoint(state: EventsCalendarState | undefined): EventPageCheckpoint | undefined {
	const checkpoint = state?.checkpoint;
	if (
		!checkpoint ||
		typeof checkpoint.page_token !== "string" ||
		!checkpoint.page_token.trim() ||
		checkpoint.sync_token !== (state?.sync_token ?? null)
	) {
		return undefined;
	}
	if (checkpoint.sync_token === null && (
		!Array.isArray(checkpoint.seen_ids) ||
		!checkpoint.seen_ids.every((id) => typeof id === "string")
	)) {
		return undefined;
	}
	return checkpoint;
=======
interface EventsSyncResult {
	readonly fullResync: boolean;
	readonly nextSyncToken: string | null;
	readonly nextPageToken: string | undefined;
	readonly truncated: boolean;
>>>>>>> origin/main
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
	readonly primary: boolean;
	readonly client: CalendarClientLike;
	readonly ctx: CollectContext;
	readonly cursor: FingerprintCursor;
	readonly maxPages: number;
	readonly syncToken: string | undefined;
<<<<<<< HEAD
	readonly checkpoint?: EventPageCheckpoint;
}): Promise<EventsSyncResult> {
	const { calendarId, primary, client, ctx, cursor, maxPages, syncToken, checkpoint } = args;
	let pageToken = checkpoint?.page_token;
=======
	readonly startPageToken?: string | undefined;
}): Promise<Omit<EventsSyncResult, "fullResync">> {
	const { calendarId, client, ctx, cursor, maxPages, syncToken } = args;
	let pageToken = args.startPageToken;
>>>>>>> origin/main
	let nextSyncToken: string | null = null;
	const seenPageTokens = new Set(pageToken ? [pageToken] : []);
	const seenIds = syncToken ? undefined : new Set(checkpoint?.seen_ids);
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
			await ctx.progress(
				`Fetched Google Calendar events page ${String(pageNumber)}`,
				{
					stream: "events",
					count: page.value.events.length,
				},
			);
			for (const event of page.value.events) {
				const id = primary ? event.id : `${calendarId}/${event.id}`;
				seenIds?.add(id);
				const record = eventRecord(calendarId, id, event);
				if (cursor.shouldEmit(record)) {
					await ctx.emitRecord("events", record);
				}
			}
			pageToken = page.value.nextPageToken ?? undefined;
			if (pageToken) {
				if (seenPageTokens.has(pageToken)) {
					throw new CalendarListingError("calendar_events_repeated_page_token");
				}
				seenPageTokens.add(pageToken);
			} else {
				nextSyncToken = page.value.nextSyncToken;
			}
			return Boolean(pageToken);
		},
	});
<<<<<<< HEAD
	if (walk.truncated && pageToken) {
		return {
			kind: "deferred",
			checkpoint: {
				page_token: pageToken,
				sync_token: syncToken ?? null,
				...(seenIds ? { seen_ids: [...seenIds] } : {}),
			},
		};
	}
	return { kind: "complete", nextSyncToken: nextSyncToken ?? syncToken ?? null, seenIds };
=======
	return {
		nextSyncToken: walk.truncated ? (syncToken ?? null) : nextSyncToken,
		nextPageToken: walk.truncated ? pageToken : undefined,
		truncated: walk.truncated,
	};
>>>>>>> origin/main
}

async function syncCalendarEvents(args: {
	readonly calendarId: string;
	readonly primary: boolean;
	readonly client: CalendarClientLike;
	readonly ctx: CollectContext;
	readonly cursor: FingerprintCursor;
	readonly maxPages: number;
<<<<<<< HEAD
	readonly priorState: EventsCalendarState | undefined;
=======
	readonly priorSyncToken: string | undefined;
	readonly priorPageToken: string | undefined;
>>>>>>> origin/main
}): Promise<EventsSyncResult> {
	const checkpoint = validCheckpoint(args.priorState);
	try {
<<<<<<< HEAD
		try {
			return await pageThroughEvents({
				...args,
				syncToken: args.priorState?.sync_token,
				...(checkpoint ? { checkpoint } : {}),
			});
		} catch (error) {
			if (!isSyncTokenExpired(error) || !(checkpoint || args.priorState?.sync_token)) {
				throw error;
			}
			return await pageThroughEvents({ ...args, syncToken: undefined });
		}
	} catch (error) {
		const issue = listingError(error);
		if (!issue) {
			throw error;
		}
		return { kind: "malformed", reason: issue.reason };
=======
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
>>>>>>> origin/main
	}
}

async function persistCalendarEventsResult(args: {
	readonly ctx: CollectContext;
	readonly calendarId: string;
	readonly primary: boolean;
	readonly cursor: FingerprintCursor;
	readonly maxPages: number;
	readonly nextEventsState: Record<string, EventsCalendarState>;
	readonly result: EventsSyncResult;
}): Promise<boolean> {
	const { ctx, calendarId, primary, cursor, maxPages, nextEventsState, result } = args;
	const idScope = primary ? {} : { id_scope: "calendar" as const };
	if (result.kind === "malformed") {
		await ctx.emit({
			type: "SKIP_RESULT",
			stream: "events",
			reason: result.reason,
			message: "A Google Calendar event page was invalid; retrying from the previous cursor.",
			diagnostics: { calendar_id: calendarId, unread_pages: 1 },
		});
		return false;
	}
	if (result.kind === "deferred") {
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
		nextEventsState[calendarId] = {
			...idScope,
			checkpoint: result.checkpoint,
			...(result.checkpoint.sync_token ? { sync_token: result.checkpoint.sync_token } : {}),
			fingerprints: cursor.toState(),
		};
		return false;
	}
	const fingerprints = cursor.toState();
	const seenIds = result.seenIds;
	nextEventsState[calendarId] = {
		...idScope,
		...(result.nextSyncToken ? { sync_token: result.nextSyncToken } : {}),
<<<<<<< HEAD
		fingerprints: seenIds
			? Object.fromEntries(Object.entries(fingerprints).filter(([id]) => seenIds.has(id)))
			: fingerprints,
=======
		...(result.nextPageToken ? { next_page_token: result.nextPageToken } : {}),
		fingerprints: cursor.toState(),
>>>>>>> origin/main
	};
	return true;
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

async function listCalendarsOrReportPartial(
	ctx: CollectContext,
	client: CalendarClientLike,
): Promise<CalendarListEntry[] | null> {
	try {
		const response = await httpGovernor.request(
			() => client.listCalendars(),
			(value) => ({ status: 200, value }),
		);
		return response.value;
	} catch (error) {
		const issue = listingError(error);
		if (!issue) {
			throw error;
		}
		const report = (stream: string) => ctx.emit({
			type: "SKIP_RESULT",
			stream,
			reason: issue.reason,
			message: "Google Calendar did not return a complete calendar list; retrying without advancing the cursor.",
			diagnostics: { unread_pages: 1 },
		});
		if (ctx.requested.has("calendars")) {
			await report("calendars");
		}
		if (ctx.requested.has("events")) {
			await report("events");
		}
		return null;
	}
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
	const calendars = await listCalendarsOrReportPartial(ctx, client);
	if (calendars === null) {
		return;
	}

	const calendarsCursor = openFingerprintCursor(state.calendars);
	if (wantsCalendars) {
		for (const entry of calendars) {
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
	const requiredCalendarIds = calendars.map((c) => c.id);
	const coveredCalendarIds: string[] = [];
	let migrationNoted = false;

	for (const entry of calendars) {
		const stored = state.events?.[entry.id];
		const primary = entry.primary === true;
		const upgrading = !primary && stored !== undefined && stored.id_scope !== "calendar";
		// The old token would skip events that have not changed, leaving their new IDs absent.
		const priorCalendarState = upgrading ? undefined : stored;
		const eventsCursor = openFingerprintCursor(priorCalendarState, {
			excludeFromFingerprint: [...EVENT_FINGERPRINT_EXCLUDE],
		});
		await ctx.progress("Syncing Google Calendar events", { stream: "events" });
		const result = await syncCalendarEvents({
			calendarId: entry.id,
			primary,
			client,
			ctx,
			cursor: eventsCursor,
			maxPages: maxPagesPerCalendar,
<<<<<<< HEAD
			priorState: priorCalendarState,
=======
			priorSyncToken: priorCalendarState?.sync_token,
			priorPageToken: priorCalendarState?.next_page_token,
		}).catch((error: unknown) => {
			const cause =
				error instanceof Error && "originalCause" in error
					? error.originalCause
					: error;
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
>>>>>>> origin/main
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
				primary,
				cursor: eventsCursor,
				maxPages: maxPagesPerCalendar,
				nextEventsState,
				result,
			})
		) {
			coveredCalendarIds.push(entry.id);
		}
		await ctx.emit({
			type: "STATE",
			stream: "events",
			cursor: nextEventsState,
		});
		if (upgrading && result.kind !== "malformed" && !migrationNoted) {
			migrationNoted = true;
			connectorDiagnostic("google_calendar", "event_id_scope_upgraded", {
				stream: "events",
				message: "Shared calendars now use calendar-qualified event IDs. Older unqualified rows, if any, remain as stale rows and were not deleted.",
			});
		}
	}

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
