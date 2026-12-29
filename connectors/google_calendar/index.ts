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
 *     calendars: { fingerprints: { [calendarId]: sha1 }, primary?: string },
 *     events: {
 *       [calendarId]: {
 *         sync_token?: string,
 *         next_page_token?: string,
 *         synced_since?: string,
 *         primary?: true,
 *         fingerprints: { [recordId]: sha1 },
 *         starts: { [recordId]: string },
 *         unconfirmed: string[],
 *         refused?: string[]
 *       }
 *     }
 *   }
 *
 * Google's event ids are unique per calendar only, so a stored event's id is
 * `<calendar id>/<event id>`. Up to 0.1.38 it was the event id alone, and one
 * meeting on two calendars was one row. A position without `unconfirmed` comes
 * from such a version: its calendar is read in full once, and each old row is
 * deleted after its replacement was sent.
 *
 * `fingerprints` names every stored event of a calendar. A full listing does
 * not name deleted events, so `unconfirmed` holds the stored ids that the
 * listing under way has not shown yet; what is left at its end is deleted.
 * `starts` is kept for deletes: under a time limit the runtime sends a delete
 * only for an event that starts inside it.
 *
 * `primary` marks the account the position belongs to: an account's own
 * calendar can't leave its list. A list with another one comes from another
 * account and shows nothing about the calendars stored before.
 *
 * A sync token reports only later changes, so events a `since` limit held back
 * would never be listed again. `synced_since` is the limit the saved position
 * was read under; a sync with an earlier limit, or none, also reads the
 * calendar in full once. `until` needs no such record: the runtime saves no
 * STATE for a run that held back an event at or after it.
 *
 * `refused` names the events Google listed that DataConnect could not take. The
 * sync token would not list them again either, so each sync asks for some of
 * them again one by one.
 *
 * Auth: GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET (shared Google app
 * registration) + GOOGLE_CALENDAR_REFRESH_TOKEN (this connector's own consent
 * grant). See src/google-oauth.ts for the shared refresh primitive.
 */

import { isMainModule } from "@pdpp/connector-protocol";
import { connectorDiagnostic } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import {
	ConnectorRateLimitedError,
	createConnectorHttpGovernor,
} from "../../packages/polyfill-connectors/src/connector-http-governor.ts";
import {
	type CollectContext,
	emitDetailCoverage,
	type NormalizeTerminalError,
	type RecordData,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	openFingerprintCursor,
	recordFingerprint,
} from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import {
	type GoogleAccessToken,
	googleTokenRefreshFailure,
	refreshGoogleAccessToken,
	resolveGoogleOAuthCredentials,
} from "../../packages/polyfill-connectors/src/google-oauth.ts";
import { moreToCome } from "../../packages/polyfill-connectors/src/more-to-come.ts";
import { walkPagesWithCeiling } from "../../packages/polyfill-connectors/src/page-ceiling.ts";
import { plainStops } from "../../packages/polyfill-connectors/src/plain-stop.ts";
import { google_calendarPacingProfile } from "../../packages/polyfill-connectors/src/provider-profile.ts";
import {
	isOutsideTimeRange,
	parseFullDate,
} from "../../packages/polyfill-connectors/src/time-range.ts";
import {
	CalendarApiError,
	type CalendarEvent,
	type CalendarEventDateTime,
	CalendarEventsUnreadableError,
	type CalendarListEntry,
	type EventsPage,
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
			match: /\bgoogle_calendar_auth_failed\b/i,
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
	readonly primary?: true;
	readonly refused?: readonly string[];
	readonly starts?: Record<string, string>;
	readonly unconfirmed?: readonly string[];
	readonly zone_backfill?: ZoneBackfill;
}

interface ZoneBackfill {
	readonly done?: true;
	readonly page_token?: string;
	/** The selection this read ran under, when it was not everything. */
	readonly scope?: string;
	/** Events that lost their zone since the page above was issued. */
	readonly zoneless?: readonly string[];
}

interface GoogleCalendarState {
	readonly calendars?: {
		fingerprints?: Record<string, string>;
		primary?: string;
	};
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

/** The time zone's offset at an instant, as `+hh:mm`, or `Z`. */
function zoneOffset(instant: number, timeZone: string | null): string {
	if (!timeZone) return "Z";
	try {
		const name = new Intl.DateTimeFormat("en-US", {
			timeZone,
			timeZoneName: "longOffset",
		})
			.formatToParts(instant)
			.find((part) => part.type === "timeZoneName")?.value;
		return /[+-]\d{2}:\d{2}/.exec(name ?? "")?.[0] ?? "Z";
	} catch {
		return "Z"; // A zone this computer does not know.
	}
}

/**
 * When an event starts, as an instant. An all-day event starts with its day in
 * the calendar's own time zone: without a start, a time limit would leave out
 * every birthday and holiday.
 */
function startInstant(
	when: CalendarEventDateTime | null,
	timeZone: string | null,
): string | null {
	if (when?.dateTime) return when.dateTime;
	const date = parseFullDate(when?.date);
	if (!date) return null;
	// The offset at midnight UTC can be of the other side of a clock change.
	const near = zoneOffset(Date.parse(`${date}T00:00:00Z`), timeZone);
	const midnight = Date.parse(`${date}T00:00:00${near}`);
	return `${date}T00:00:00${zoneOffset(midnight, timeZone)}`;
}

/** `calendarId` keeps the copies of one meeting on several calendars apart. */
function eventRecordId(calendarId: string, eventId: string): string {
	return `${calendarId}/${eventId}`;
}

function eventRecord(
	{ id: calendarId, timeZone }: CalendarListEntry,
	event: CalendarEvent,
): RecordData & { id: string; start: string | null } {
	// Google sends no start for a cancelled date of a series.
	const start = event.start ?? event.originalStartTime;
	return {
		id: eventRecordId(calendarId, event.id),
		event_id: event.id,
		calendar_id: calendarId,
		summary: event.summary,
		description: event.description,
		location: event.location,
		status: event.status,
		deleted: isDeleted(event),
		start: startInstant(start, timeZone),
		start_date: start?.date ?? null,
		start_tzid:
			start?.date && !start.dateTime ? null : zoneName(event.start?.timeZone),
		end: event.end?.dateTime ?? null,
		end_date: event.end?.date ?? null,
		end_tzid:
			start?.date && !start.dateTime ? null : zoneName(event.end?.timeZone),
		all_day: Boolean(start?.date && !start.dateTime),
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
		original_start: startInstant(event.originalStartTime, timeZone),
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
const LEGACY_ZONE_EXCLUDE = [
	...EVENT_FINGERPRINT_EXCLUDE,
	"start_tzid",
	"end_tzid",
] as const;

/** Null zone metadata changes no historical content. Keep old fingerprints
 * for those rows; a previously non-null zone removed still differs. */
function eventFingerprint(record: RecordData): string {
	return recordFingerprint(record, [
		...EVENT_FINGERPRINT_EXCLUDE,
		...(record.start_tzid == null ? ["start_tzid"] : []),
		...(record.end_tzid == null ? ["end_tzid"] : []),
	]);
}

/** A cancelled date of a series is not a deleted event: the series goes on. */
function isDeleted(event: CalendarEvent): boolean {
	return event.status === "cancelled" && !event.recurringEventId;
}

/** The runtime sends these as deletes. */
export function isCalendarTombstone(
	_stream: string,
	data: RecordData,
): boolean {
	return data.deleted === true;
}

/**
 * True when DataConnect can take the record. One it cannot take is counted in
 * the coverage and not handed over: the skip the runtime would report makes the
 * server drop the position of the whole stream.
 */
function canBeTaken(stream: "calendars" | "events", record: RecordData) {
	const check = validateRecord(stream, record);
	if (!check.ok) {
		connectorDiagnostic("google_calendar", "record_refused", {
			stream,
			fields: check.issues.map((issue) => issue.path).join(","),
		});
	}
	return check.ok;
}

/** One calendar's stored events: what this sync sends, deletes and saves. */
interface StoredEvents {
	/** A full listing starts from its first page. */
	readonly beginFullListing: () => void;
	/** A full listing reached its last page: delete what it did not show. */
	readonly endFullListing: () => Promise<void>;
	/** Google showed an event of a listing, or every change since the position. */
	readonly answered: () => void;
	/** The listed events DataConnect could not take, by Google's own id. */
	readonly refused: () => string[];
	/** Those that this sync found, not an earlier one. */
	readonly refusedNow: () => string[];
	readonly removeAll: () => Promise<void>;
	/** False for an event DataConnect cannot take. */
	readonly take: (event: CalendarEvent) => Promise<boolean>;
	readonly enrichZone: (event: CalendarEvent) => Promise<void>;
	/** Events that this sync stored without a zone. */
	readonly zoneless: Set<string>;
	readonly toState: () => Pick<
		EventsCalendarState,
		"fingerprints" | "refused" | "starts" | "unconfirmed"
	>;
}

function openStoredEvents(args: {
	readonly calendar: CalendarListEntry;
	readonly ctx: CollectContext;
	readonly prior: EventsCalendarState | undefined;
	/** True while the position of another calendar names this row as its own. */
	readonly sharedRow: (id: string) => boolean;
}): StoredEvents {
	const { calendar, ctx, prior, sharedRow } = args;
	const fingerprints = new Map(Object.entries(prior?.fingerprints ?? {}));
	const starts = new Map(Object.entries(prior?.starts ?? {}));
	const unconfirmed = new Set(prior?.unconfirmed ?? []);
	const refused = new Set(prior?.refused ?? []);
	const refusedNow = new Set<string>();
	const zoneless = new Set<string>();
	const googleId = (id: string): string =>
		id.slice(eventRecordId(calendar.id, "").length);
	const deletedSeries = new Set<string>();
	const timeRange = ctx.requested.get("events")?.time_range;
	const selected = (record: RecordData): boolean =>
		ctx.isRecordSelected?.("events", record) ?? true;
	// DataConnect saves no position for a sync with events after the limit's end,
	// so until a first full listing is done, rows of earlier versions can exist
	// that no position names. An event refused since then can still have one.
	const mayHaveUnnamedRow = (id: string): boolean =>
		!prior?.sync_token || Boolean(prior.refused?.includes(id));
	// Google showed an event or accepted the saved position in this sync. Without
	// either, an empty full listing is no proof that every event is gone.
	let emptyIsProof = false;

	/**
	 * Delete a stored event. One outside today's time limit cannot be deleted
	 * under it; it stays named here, and the full listing that follows a wider
	 * limit deletes it.
	 */
	async function remove(
		id: string,
		start: string | null = starts.get(id) ?? null,
	): Promise<void> {
		const row = { id, start, deleted: true };
		const shared = sharedRow(id);
		if (!shared && timeRange && !(start && selected(row))) return;
		fingerprints.delete(id);
		starts.delete(id);
		if (!shared) await ctx.emitRecord("events", row);
	}

	async function removeAll(ids: Iterable<string>): Promise<void> {
		for (const id of [...ids]) {
			await remove(id);
			// A row named by its old id can have its replacement already, from a
			// sync whose position was not saved.
			if (!id.startsWith(eventRecordId(calendar.id, "")))
				await remove(eventRecordId(calendar.id, id));
		}
	}

	/** Google names the dates of a series `<series id>_<original start>`. */
	function datesOf(seriesRecordId: string): string[] {
		return [...fingerprints.keys()].filter(
			(id) =>
				id.startsWith(`${seriesRecordId}_`) &&
				/^\d{8}(T\d{6}Z)?$/.test(id.slice(seriesRecordId.length + 1)),
		);
	}

	return {
		beginFullListing() {
			unconfirmed.clear();
			for (const id of fingerprints.keys()) unconfirmed.add(id);
			refused.clear();
		},
		async endFullListing() {
			const kept = [...fingerprints.keys()];
			// An earlier sync can have begun this listing: it showed no stored event
			// if all of them are still unconfirmed.
			const empty = !emptyIsProof && kept.every((id) => unconfirmed.has(id));
			if (empty && kept.length > 0)
				await ctx.progress(
					`Google listed no events for a calendar with ${String(kept.length)} stored ones, so they were kept`,
					{ stream: "events" },
				);
			// A calendar that shares only free or busy times can leave out events.
			else if (calendar.accessRole !== "freeBusyReader")
				await removeAll(unconfirmed);
			unconfirmed.clear();
		},
		answered() {
			emptyIsProof = true;
		},
		refused: () => [...refused].map(googleId),
		refusedNow: () => [...refusedNow].map(googleId),
		removeAll: () => removeAll(fingerprints.keys()),
		async take(event) {
			if (!event.id) throw new CalendarEventsUnreadableError();
			const record = eventRecord(calendar, event);
			const { id, start } = record;
			unconfirmed.delete(id);
			refused.delete(id);
			refusedNow.delete(id);
			if (isDeleted(event)) {
				deletedSeries.add(event.id);
				await removeAll([id, ...datesOf(id)]);
				return true;
			}
			if (
				event.status === "cancelled" &&
				deletedSeries.has(event.recurringEventId ?? "")
			) {
				await remove(id);
				return true;
			}
			if (!selected(record)) {
				// The runtime withholds an event the grant leaves out. Do not
				// fingerprint it, or a later sync that includes it would skip it as
				// already sent.
				await ctx.emitRecord("events", record);
				return true;
			}
			// The listing showed this event, so its row under the old id is replaced
			// here. Left in `unconfirmed`, it would take the new row with it at the
			// end of the listing.
			unconfirmed.delete(event.id);
			if (!canBeTaken("events", record)) {
				// The row stored before stays, also under its old id.
				refused.add(id);
				if (!prior?.refused?.includes(id)) refusedNow.add(id);
				return false;
			}
			const fingerprint = eventFingerprint(record);
			if (fingerprints.get(id) !== fingerprint) {
				await ctx.emitRecord("events", record);
				fingerprints.set(id, fingerprint);
				if (start) starts.set(id, start);
			}
			// Also when nothing is sent: a row without zones looks unchanged then.
			if (!record.all_day && !record.start_tzid && !record.end_tzid)
				zoneless.add(id);
			if (fingerprints.has(event.id) || mayHaveUnnamedRow(id))
				await remove(event.id, start);
			return true;
		},
		async enrichZone(event) {
			// Backfill never creates/removes rows or settles existing read gaps.
			// A resumed page can describe an older snapshot: only upgrade an
			// exact legacy projection, not a row changed by a newer delta. A row
			// that lost its zone looks like a legacy one, so those are named.
			if (event.status === "cancelled") return;
			if (zoneless.has(eventRecordId(calendar.id, event.id))) return;
			const record = eventRecord(calendar, event);
			if (record.start_tzid == null && record.end_tzid == null) return;
			const priorFingerprint = fingerprints.get(record.id);
			if (priorFingerprint !== recordFingerprint(record, LEGACY_ZONE_EXCLUDE))
				return;
			if (!selected(record) || !canBeTaken("events", record)) return;
			await ctx.emitRecord("events", record);
			fingerprints.set(record.id, eventFingerprint(record));
		},
		zoneless,
		toState: () => ({
			fingerprints: Object.fromEntries(fingerprints),
			starts: Object.fromEntries(starts),
			unconfirmed: [...unconfirmed],
			...(refused.size > 0 ? { refused: [...refused] } : {}),
		}),
	};
}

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
	readonly maxPages: number;
	readonly stored: StoredEvents;
	readonly syncToken: string | undefined;
	readonly startPageToken?: string | undefined;
}): Promise<Omit<EventsSyncResult, "fullResync">> {
	const { calendarId, client, ctx, maxPages, stored, syncToken } = args;
	let pageToken = args.startPageToken;
	if (!syncToken && !pageToken) stored.beginFullListing();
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
			if (page.events.length > 0) stored.answered();
			for (const event of page.events) await stored.take(event);
			pageToken = nextPageToken;
			if (!pageToken) nextSyncToken = page.nextSyncToken;
			return Boolean(pageToken);
		},
	});
	if (!walk.truncated) {
		if (syncToken) stored.answered();
		else await stored.endFullListing();
	}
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
	readonly maxPages: number;
	readonly priorSyncToken: string | undefined;
	readonly priorPageToken: string | undefined;
	readonly stored: StoredEvents;
}

async function syncCalendarEvents(
	args: SyncCalendarEventsArgs,
): Promise<EventsSyncResult> {
	const { calendarId, client, ctx, maxPages, priorSyncToken, stored } = args;
	try {
		const result = await pageThroughEvents({
			calendarId,
			client,
			ctx,
			maxPages,
			stored,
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
					maxPages,
					stored,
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
		// Expired-token full-resync: discard the saved page and sync tokens. The
		// stored events' fingerprints stay, so the new listing sends no duplicates.
		const result = await pageThroughEvents({
			calendarId,
			client,
			ctx,
			maxPages,
			stored,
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

/** The primary calendar a position belongs to; earlier versions saved none. */
function savedPrimary(
	saved: string | undefined,
	storedIds: Record<string, unknown> | undefined,
	listed: string | undefined,
): string | undefined {
	if (saved !== undefined) return saved;
	return listed !== undefined && Object.hasOwn(storedIds ?? {}, listed)
		? listed
		: undefined;
}

function calendarPosition(args: {
	readonly primary: boolean;
	readonly result: EventsSyncResult;
	readonly stored: StoredEvents;
	readonly syncedSince: string | undefined;
}): EventsCalendarState {
	const { primary, result, stored, syncedSince } = args;
	return {
		...(primary ? { primary } : {}),
		...(result.nextSyncToken ? { sync_token: result.nextSyncToken } : {}),
		...(result.nextPageToken ? { next_page_token: result.nextPageToken } : {}),
		...(syncedSince ? { synced_since: syncedSince } : {}),
		...stored.toState(),
	};
}

/** A zone name longer than the schema takes must not cost the event. */
const zoneName = (name: string | null | undefined): string | null =>
	name && name.length <= 128 ? name : null;

/** One page of an independent, additive metadata read. It must not change
 * the ordinary change token or run full-list reconciliation. */
async function backfillZones(
	calendarId: string,
	client: CalendarClientLike,
	stored: StoredEvents,
	prior: ZoneBackfill | undefined,
): Promise<ZoneBackfill> {
	const pageToken = prior?.page_token;
	let page: EventsPage;
	try {
		page = await requestCalendar(() =>
			client.listEventsPage(calendarId, {
				...(pageToken ? { pageToken } : {}),
			}),
		);
	} catch (error) {
		// Only the independent page cursor is discarded when Google rejects it.
		// Whatever stops this read, the ordinary changes above were read and
		// their position must be saved.
		return pageToken && (isCalendarBadRequest(error) || isSyncTokenExpired(error))
			? {}
			: (prior ?? {});
	}
	if (
		page.nextPageToken === pageToken ||
		(!page.nextPageToken && !page.nextSyncToken)
	)
		return prior ?? {};
	for (const event of page.events) await stored.enrichZone(event);
	return page.nextPageToken
		? { page_token: page.nextPageToken }
		: { done: true };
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

/** Refused events asked for again in one sync, for each calendar. */
const REFUSED_EVENTS_PER_SYNC = 10;

/**
 * Ask again for the events DataConnect could not take, without spending the
 * rest of a calendar's page budget. The host notes some of them as gaps, the
 * position names them all. The order is random: both name them in the same
 * order each time, so a few events that always fail would keep the others from
 * their turn. Returns the requests used for each calendar.
 */
export async function retryRefusedEvents(
	ctx: CollectContext,
	client: Pick<CalendarClientLike, "getEvent">,
	calendars: readonly CalendarListEntry[],
	stored: (
		calendar: CalendarListEntry,
	) => Pick<StoredEvents, "refused" | "take">,
	maxPages: number,
	random: () => number = Math.random,
): Promise<Map<string, number>> {
	const used = new Map<string, number>();
	const limit = ctx.recoveryOnly
		? maxPages
		: Math.min(
				REFUSED_EVENTS_PER_SYNC,
				Math.max(Math.min(1, maxPages - 1), Math.floor(maxPages / 2)),
			);
	const { getEvent } = client;
	if (!getEvent || limit === 0) return used;
	const askAgain = getEvent.bind(client);
	const byId = new Map(calendars.map((calendar) => [calendar.id, calendar]));
	const mayAsk = (id: string): boolean => (used.get(id) ?? 0) < limit;
	const inTurn = <T>(items: readonly T[]): T[] =>
		items
			.map((item) => ({ item, turn: random() }))
			.sort((a, b) => a.turn - b.turn)
			.map(({ item }) => item);
	let rateLimited = false;

	/** True when the event is stored or deleted. A refusal or an absence is no
	 *  delete notice, so the event stays noted. */
	async function settle(
		calendar: CalendarListEntry,
		eventId: string,
	): Promise<boolean> {
		used.set(calendar.id, (used.get(calendar.id) ?? 0) + 1);
		try {
			const event = await requestCalendar(() => askAgain(calendar.id, eventId));
			return (
				event.id === eventId &&
				ctx.isRecordSelected?.("events", eventRecord(calendar, event)) !==
					false &&
				(await stored(calendar).take(event))
			);
		} catch (cause) {
			if (cause instanceof ConnectorRateLimitedError) {
				rateLimited = true;
				return false;
			}
			if (
				cause instanceof CalendarEventsUnreadableError ||
				(cause instanceof CalendarApiError && cause.status !== 401)
			)
				return false;
			throw cause;
		}
	}

	const seen = new Set<string>();
	/** Returns how many gaps this page had that no earlier one did. */
	async function retryGaps(gaps: CollectContext["detailGaps"]) {
		let fresh = 0;
		for (const gap of inTurn(gaps)) {
			if (rateLimited) break;
			if (seen.has(gap.gap_id)) continue;
			seen.add(gap.gap_id);
			fresh += 1;
			const locator = gap.detail_locator;
			const eventId = locator?.event_id;
			const calendar = byId.get(String(locator?.calendar_id));
			if (
				gap.stream !== "events" ||
				locator?.kind !== "google_calendar.event" ||
				!calendar ||
				typeof eventId !== "string" ||
				!eventId ||
				// Up to 0.1.44 the gap was noted under Google's own id.
				!(
					gap.record_key === eventId ||
					gap.record_key === eventRecordId(calendar.id, eventId)
				) ||
				!mayAsk(calendar.id) ||
				!(await settle(calendar, eventId))
			)
				continue;
			await ctx.emit({
				type: "DETAIL_GAP_RECOVERED",
				stream: "events",
				gap_id: gap.gap_id,
				record_key: gap.record_key,
				reference_only: true,
				...(gap.lease_id ? { lease_id: gap.lease_id } : {}),
			});
		}
		return fresh;
	}

	await retryGaps(ctx.detailGaps ?? []);
	for (let page = 0; !rateLimited && page < maxPages; page += 1) {
		if (!calendars.some(({ id }) => mayAsk(id))) break;
		const gaps = await ctx.requestDetailGapPage({ streams: ["events"] });
		if ((await retryGaps(gaps)) === 0) break;
	}
	// A recovery-only run saves no position, so it only settles the host's gaps.
	for (const calendar of ctx.recoveryOnly ? [] : calendars) {
		for (const eventId of inTurn(stored(calendar).refused())) {
			if (rateLimited || !mayAsk(calendar.id)) break;
			await settle(calendar, eventId);
		}
	}
	return used;
}

/** Note an event DataConnect cannot take, where the host keeps such notes. */
async function noteRefusedEvent(
	ctx: CollectContext,
	calendarId: string,
	eventId: string,
): Promise<void> {
	await ctx.itemNotRead?.({
		stream: "events",
		recordKey: eventRecordId(calendarId, eventId),
		reason: "connector_transform_failed",
		noted: "event_deferred",
		locator: {
			kind: "google_calendar.event",
			calendar_id: calendarId,
			event_id: eventId,
		},
		message: "A Google Calendar event could not be read in the expected shape.",
		otherwise: {
			reason: "shape_check_failed",
			recovery_hint: { action: "retry_by_runtime", retryable: true },
			diagnostics: { id: eventId },
		},
	});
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

/**
 * An app that replaces its lists after a full refresh clears each list that no
 * SKIP_RESULT names, and with it what it had of a calendar that was not read
 * now. So a list that did not come whole is named there. Only there: beside a
 * plain notice the other apps save no position for any calendar.
 */
async function keepStoredCalendars(
	ctx: CollectContext,
	stream: "calendars" | "events",
	missing: number,
): Promise<void> {
	if (!ctx.replacesLists || missing === 0) return;
	await ctx.emit({
		type: "SKIP_RESULT",
		stream,
		reason: "calendars_deferred",
		recovery_hint: { action: "retry_by_runtime", retryable: true },
		message:
			"Some of your Google calendars could not be copied this time. What was copied of them before stays, and a later sync tries again.",
	});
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
				throw googleTokenRefreshFailure("google_calendar", error);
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

	const listed = new Set(calendars.map((entry) => entry.id));
	const primary = calendars.find((entry) => entry.primary)?.id;
	const calendarsCursor = openFingerprintCursor(state.calendars, {
		collectionMode: ctx.collectionMode,
	});
	if (wantsCalendars && !ctx.recoveryOnly) {
		const taken: string[] = [];
		// A refused calendar keeps the row it has, so a later sync must still know
		// that row to delete it.
		const keptFingerprints: Record<string, string> = {};
		for (const entry of calendars) {
			const record = calendarRecord(entry);
			if (!canBeTaken("calendars", record)) {
				const stored = calendarsCursor.priorFingerprint(entry.id);
				if (stored !== undefined) keptFingerprints[entry.id] = stored;
				continue;
			}
			taken.push(entry.id);
			if (calendarsCursor.shouldEmit(record)) {
				await ctx.emitRecord("calendars", record);
			}
		}
		const saved = savedPrimary(
			state.calendars?.primary,
			state.calendars?.fingerprints,
			primary,
		);
		// A list without this account's own calendar proves nothing.
		if (primary !== undefined && saved === primary) {
			for (const id of Object.keys(state.calendars?.fingerprints ?? {})) {
				if (!listed.has(id))
					await ctx.emitRecord("calendars", { id, deleted: true });
			}
			calendarsCursor.dropUnseenIds();
		}
		const refused = calendars.length - taken.length;
		if (refused > 0) {
			await ctx.progress(
				`The details of ${String(refused)} ${refused === 1 ? "calendar" : "calendars"} could not be copied, because DataConnect can't take them. The next sync tries again`,
				{ stream: "calendars" },
			);
		}
		await keepStoredCalendars(ctx, "calendars", refused);
		await emitDetailCoverage(ctx, {
			stream: "calendars",
			stateStream: "calendars",
			requiredKeys: taken,
			hydratedKeys: taken,
			considered: calendars.length,
			covered: taken.length,
		});
		await ctx.emit({
			type: "STATE",
			stream: "calendars",
			cursor: {
				fingerprints: { ...calendarsCursor.toState(), ...keptFingerprints },
				...((saved ?? primary) ? { primary: saved ?? primary } : {}),
			},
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
	// Calendars that stopped at the page limit with their next page saved.
	const pausedCalendarIds: string[] = [];
	const refusedCalendarIds: string[] = [];
	let refusedEvents = 0;
	const newlyRefused: (readonly [calendarId: string, eventId: string])[] = [];
	let rateLimitedEvents = false;
	let hasEventsCheckpoint = false;
	const eventsScope = ctx.requested.get("events");
	const since = eventsScope?.time_range?.since;
	// A row outside the selection gets no zone, so another selection reads again.
	// An earlier start date reads the calendar in full by itself.
	const zoneSelection = {
		until: eventsScope?.time_range?.until ?? null,
		resources: eventsScope?.resources ?? null,
	};
	const zoneScope =
		zoneSelection.until || zoneSelection.resources
			? { scope: recordFingerprint(zoneSelection) }
			: {};

	const opened = new Map<string, StoredEvents>();
	const openStored = (calendar: CalendarListEntry): StoredEvents => {
		const stored =
			opened.get(calendar.id) ??
			openStoredEvents({
				calendar,
				ctx,
				prior: state.events?.[calendar.id],
				sharedRow: (id) =>
					Object.entries(nextEventsState).some(
						([other, { fingerprints }]) =>
							other !== calendar.id && Object.hasOwn(fingerprints ?? {}, id),
					),
			});
		opened.set(calendar.id, stored);
		return stored;
	};
	const retries = await retryRefusedEvents(
		ctx,
		client,
		calendars,
		openStored,
		maxPagesPerCalendar,
	);
	if (ctx.recoveryOnly) return;

	const eventsPrimary = savedPrimary(
		Object.entries(state.events ?? {}).find(([, saved]) => saved.primary)?.[0],
		state.events,
		primary,
	);
	// A calendar the person removed leaves with its events. Without a sync token
	// it is read in full if it comes back.
	const sameAccount = primary !== undefined && eventsPrimary === primary;
	for (const id of sameAccount ? Object.keys(state.events ?? {}) : []) {
		if (listed.has(id)) continue;
		const stored = openStored({
			accessRole: null,
			id,
			primary: false,
			summary: null,
			timeZone: null,
		});
		await stored.removeAll();
		const left = stored.toState();
		if (Object.keys(left.fingerprints ?? {}).length > 0)
			nextEventsState[id] = left;
		else delete nextEventsState[id];
		hasEventsCheckpoint = true;
	}

	for (const entry of calendars) {
		const priorCalendarState = state.events?.[entry.id];
		const stored = openStored(entry);
		// See the file header: a position of an earlier version.
		const readAgain = !priorCalendarState?.unconfirmed;
		await ctx.progress("Syncing Google Calendar events", { stream: "events" });
		const widened = startsEarlier(since, priorCalendarState?.synced_since);
		const syncEvents = widened ? syncWidenedCalendarEvents : syncCalendarEvents;
		let deltaPages = 0;
		const countingClient: CalendarClientLike = {
			listCalendars: () => client.listCalendars(),
			listEventsPage: (id, options) => {
				deltaPages += 1;
				return client.listEventsPage(id, options);
			},
		};
		const result = await syncEvents({
			calendarId: entry.id,
			client: countingClient,
			ctx,
			maxPages: maxPagesPerCalendar - (retries.get(entry.id) ?? 0),
			priorSyncToken: readAgain ? undefined : priorCalendarState.sync_token,
			priorPageToken: readAgain
				? undefined
				: priorCalendarState.next_page_token,
			stored,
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
			// A calendar that Google denies or no longer finds must not stop the
			// remaining calendars.
			if (
				cause instanceof CalendarApiError &&
				(cause.status === 403 || cause.status === 404)
			) {
				refusedCalendarIds.push(entry.id);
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
		const priorBackfill = priorCalendarState?.zone_backfill;
		let zoneBackfill =
			priorBackfill?.scope === zoneScope.scope ? priorBackfill : undefined;
		// A page issued before this sync can still show the zone of an event that
		// lost it since.
		if (zoneBackfill?.page_token) {
			for (const id of zoneBackfill.zoneless ?? []) stored.zoneless.add(id);
			if (stored.zoneless.size > 0)
				zoneBackfill = { ...zoneBackfill, zoneless: [...stored.zoneless] };
		}
		if (!result.truncated && result.nextSyncToken) {
			if (
				readAgain ||
				// A listing that an earlier sync began can have been begun by a
				// version that did not store zones: its first rows have none.
				(!priorCalendarState?.sync_token &&
					!priorCalendarState?.next_page_token) ||
				result.fullResync ||
				Object.keys(priorCalendarState.fingerprints ?? {}).length === 0
			) {
				zoneBackfill = { done: true, ...zoneScope };
			} else if (
				!zoneBackfill?.done &&
				deltaPages + (retries.get(entry.id) ?? 0) < maxPagesPerCalendar
			) {
				const read = await backfillZones(
					entry.id,
					client,
					stored,
					zoneBackfill,
				);
				zoneBackfill = {
					...read,
					...(read.page_token && stored.zoneless.size > 0
						? { zoneless: [...stored.zoneless] }
						: {}),
					...zoneScope,
				};
			}
		}
		nextEventsState[entry.id] = {
			...calendarPosition({
				primary: entry.id === (eventsPrimary ?? primary),
				result,
				stored,
				// A widened sync cut off while still reading changes has not started
				// its full listing, so the next sync must still see the old limit.
				syncedSince:
					widened && result.truncated && result.nextSyncToken
						? priorCalendarState?.synced_since
						: since,
			}),
			...(zoneBackfill ? { zone_backfill: zoneBackfill } : {}),
		};
		refusedEvents += stored.refused().length;
		for (const eventId of stored.refusedNow())
			newlyRefused.push([entry.id, eventId]);
		(result.truncated ? pausedCalendarIds : coveredCalendarIds).push(entry.id);
		hasEventsCheckpoint = true;
	}

	// One message for the stream. A rate-limited calendar still sends its own
	// plain skip below, and DataConnect then saves no position for any calendar
	// of this run.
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

	// After the continuation: an app that replaces the whole list gets a plain
	// skip for each.
	for (const [calendarId, eventId] of newlyRefused)
		await noteRefusedEvent(ctx, calendarId, eventId);

	// A note and the coverage below, not a skip: Google can refuse one calendar
	// on every sync, and a skip would hold back the positions of all the others.
	if (refusedCalendarIds.length > 0 && readCalendars > 0) {
		await ctx.progress(
			`${String(refusedCalendarIds.length)} ${refusedCalendarIds.length === 1 ? "calendar" : "calendars"} could not be read, because Google denied access or no longer finds it. The next sync tries again`,
			{ stream: "events" },
		);
	}
	if (refusedEvents > 0) {
		await ctx.progress(
			`${String(refusedEvents)} ${refusedEvents === 1 ? "event" : "events"} could not be copied, because DataConnect can't take the details. The next sync tries again`,
			{ stream: "events" },
		);
	}
	await keepStoredCalendars(ctx, "events", calendars.length - readCalendars);
	if (refusedCalendarIds.length > 0 && readCalendars === 0) {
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
	// the message above says that it has more. A refused calendar is considered
	// but not covered. Neither is a required key: DataConnect saves no position
	// while a required key is not hydrated. Each refused event is considered too.
	await emitDetailCoverage(ctx, {
		stream: "events",
		stateStream: "events",
		requiredKeys: requiredCalendarIds.filter(
			(id) =>
				!(pausedCalendarIds.includes(id) || refusedCalendarIds.includes(id)),
		),
		hydratedKeys: coveredCalendarIds,
		considered: requiredCalendarIds.length + refusedEvents,
		covered: readCalendars,
	});
}

if (isMainModule(import.meta.url)) {
	runConnector({
		name: "google_calendar",
		validateRecord,
		// "fetch failed" is what Node says when the network is lost.
		retryablePattern:
			/429|5\d\d|timeout|temporar|rate|unavailable|google_calendar_api_error|fetch failed|ECONN|ETIMEDOUT/i,
		isTombstone: isCalendarTombstone,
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
