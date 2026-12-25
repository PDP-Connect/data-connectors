// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Thin Google Calendar API v3 client.
 *
 * Scope confirmed against the reconciliation report (§1): `calendarList`
 * (calendars the user can see) and `events` (per-calendar, syncToken
 * incremental). No blob path exists — attachments are external `fileUrl`
 * references, never fetched here. `Event.status: "cancelled"` has two
 * meanings in Google's event reference: with a `recurringEventId` it is one
 * cancelled date of a series that still runs, which clients should store;
 * without one it is a deleted event, which clients should remove. A full
 * listing contains the first kind but not the second.
 *
 * Docs: https://developers.google.com/calendar/api/guides/sync
 *       https://developers.google.com/calendar/api/v3/reference/events/list
 */

const DEFAULT_BASE_URL = "https://www.googleapis.com/calendar/v3";
const EVENTS_PAGE_SIZE = 250;
const TRAILING_SLASHES = /\/+$/;

export type CalendarFetch = (
	url: string,
	init: RequestInit,
) => Promise<Response>;

export interface CalendarClientOptions {
	readonly accessToken: string;
	readonly baseUrl?: string;
	readonly fetch?: CalendarFetch;
}

function isQuotaResponse(body: string): boolean {
	try {
		const { error } = asObject(JSON.parse(body));
		return asArray(asObject(error).errors).some((item) => {
			const { reason } = asObject(item);
			return (
				reason === "rateLimitExceeded" || reason === "userRateLimitExceeded"
			);
		});
	} catch {
		return false;
	}
}

export class CalendarApiError extends Error {
	readonly bodySnippet: string;
	readonly status: number;
	readonly quotaExceeded: boolean;
	readonly retryAfter: string | undefined;

	constructor(status: number, body: string, retryAfter?: string) {
		super(`google_calendar_api_error: ${status}`);
		this.name = "CalendarApiError";
		this.status = status;
		this.bodySnippet = body.slice(0, 500);
		this.quotaExceeded = status === 403 && isQuotaResponse(body);
		this.retryAfter = retryAfter;
	}
}

/** Thrown when Google reports the syncToken is no longer valid (HTTP 410 GONE).
 *  Per the sync guide this requires the caller to discard the token and do a
 *  full resync. */
export class CalendarSyncTokenExpiredError extends Error {
	constructor() {
		super("google_calendar_sync_token_expired");
		this.name = "CalendarSyncTokenExpiredError";
	}
}

/** Thrown when a calendarList response has the wrong shape, so it cannot
 *  be told apart from a genuinely empty list. The message never echoes
 *  the response body. */
export class CalendarListUnreadableError extends Error {
	readonly reason:
		| "calendar_list_malformed_page"
		| "calendar_list_repeated_page_token";

	constructor(
		reason: CalendarListUnreadableError["reason"] = "calendar_list_malformed_page",
	) {
		super("google_calendar_unreadable_calendar_list");
		this.reason = reason;
		this.name = "CalendarListUnreadableError";
	}
}

export class CalendarEventsUnreadableError extends Error {
	readonly reason:
		| "calendar_events_malformed_page"
		| "calendar_events_missing_pagination"
		| "calendar_events_repeated_page_token";

	constructor(
		reason: CalendarEventsUnreadableError["reason"] = "calendar_events_malformed_page",
	) {
		super(reason);
		this.reason = reason;
		this.name = "CalendarEventsUnreadableError";
	}
}

function isMalformedToken(value: unknown): boolean {
	return value != null && (typeof value !== "string" || value.trim() === "");
}

export interface CalendarListEntry {
	readonly accessRole: string | null;
	readonly id: string;
	readonly primary: boolean;
	readonly summary: string | null;
	readonly timeZone: string | null;
}

export interface CalendarEventAttendee {
	readonly displayName: string | null;
	readonly email: string | null;
	readonly optional: boolean;
	readonly organizer: boolean;
	readonly responseStatus: string | null;
	readonly self: boolean;
}

export interface CalendarEventDateTime {
	readonly date: string | null;
	readonly dateTime: string | null;
	readonly timeZone: string | null;
}

export interface CalendarEvent {
	readonly attendees: readonly CalendarEventAttendee[];
	readonly description: string | null;
	readonly end: CalendarEventDateTime | null;
	readonly htmlLink: string | null;
	readonly id: string;
	readonly location: string | null;
	readonly organizer: {
		email: string | null;
		displayName: string | null;
	} | null;
	/** For a changed or cancelled date of a series: when it was due. */
	readonly originalStartTime: CalendarEventDateTime | null;
	readonly recurrence: readonly string[] | null;
	readonly recurringEventId: string | null;
	readonly start: CalendarEventDateTime | null;
	readonly status: string;
	readonly summary: string | null;
	readonly updated: string | null;
}

export interface EventsPage {
	readonly events: readonly CalendarEvent[];
	readonly nextPageToken: string | null;
	readonly nextSyncToken: string | null;
}

function asObject(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function asString(value: unknown): string | null {
	return typeof value === "string" && value.trim() ? value.trim() : null;
}

function asBool(value: unknown): boolean {
	return value === true;
}

function asArray(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

function toDateTime(value: unknown): CalendarEventDateTime | null {
	const obj = asObject(value);
	if (Object.keys(obj).length === 0) {
		return null;
	}
	return {
		date: asString(obj.date),
		dateTime: asString(obj.dateTime),
		timeZone: asString(obj.timeZone),
	};
}

function toAttendee(value: unknown): CalendarEventAttendee {
	const obj = asObject(value);
	return {
		email: asString(obj.email),
		displayName: asString(obj.displayName),
		organizer: asBool(obj.organizer),
		optional: asBool(obj.optional),
		responseStatus: asString(obj.responseStatus),
		self: asBool(obj.self),
	};
}

function toEvent(value: unknown): CalendarEvent | null {
	const obj = asObject(value);
	const id = asString(obj.id);
	if (!id) {
		return null;
	}
	const organizerObj = asObject(obj.organizer);
	const recurrence = asArray(obj.recurrence).filter(
		(item): item is string => typeof item === "string",
	);
	return {
		attendees: asArray(obj.attendees).map(toAttendee),
		description: asString(obj.description),
		end: toDateTime(obj.end),
		htmlLink: asString(obj.htmlLink),
		id,
		location: asString(obj.location),
		organizer:
			Object.keys(organizerObj).length > 0
				? {
						email: asString(organizerObj.email),
						displayName: asString(organizerObj.displayName),
					}
				: null,
		originalStartTime: toDateTime(obj.originalStartTime),
		recurrence: recurrence.length > 0 ? recurrence : null,
		recurringEventId: asString(obj.recurringEventId),
		start: toDateTime(obj.start),
		status: asString(obj.status) ?? "confirmed",
		summary: asString(obj.summary),
		updated: asString(obj.updated),
	};
}

function toCalendarListEntry(value: unknown): CalendarListEntry | null {
	const obj = asObject(value);
	const id = asString(obj.id);
	if (!id) {
		return null;
	}
	return {
		accessRole: asString(obj.accessRole),
		id,
		primary: asBool(obj.primary),
		summary: asString(obj.summary),
		timeZone: asString(obj.timeZone),
	};
}

export class GoogleCalendarClient {
	private readonly accessToken: string;
	private readonly baseUrl: string;
	private readonly fetchImpl: CalendarFetch;

	constructor(options: CalendarClientOptions) {
		const trimmed = options.accessToken.trim();
		if (!trimmed) {
			throw new Error("google_calendar_access_token_missing");
		}
		this.accessToken = trimmed;
		this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(
			TRAILING_SLASHES,
			"",
		);
		this.fetchImpl = options.fetch ?? fetch;
	}

	/** GET /users/me/calendarList — every calendar the owner can see. Not
	 *  incremental; the list is small and re-enumerated each run (the
	 *  connector fingerprint-gates emit, not this client). */
	async listCalendars(): Promise<CalendarListEntry[]> {
		const out: CalendarListEntry[] = [];
		const seenTokens = new Set<string>();
		let pageToken: string | undefined;
		do {
			const url = new URL(`${this.baseUrl}/users/me/calendarList`);
			url.searchParams.set("maxResults", "250");
			// Google leaves out the calendars hidden in its own list otherwise.
			url.searchParams.set("showHidden", "true");
			if (pageToken) {
				url.searchParams.set("pageToken", pageToken);
			}
			const raw: unknown = await this.request(url);
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
				throw new CalendarListUnreadableError();
			}
			const body = raw as Record<string, unknown>;
			if (
				("items" in body && !Array.isArray(body.items)) ||
				isMalformedToken(body.nextPageToken)
			) {
				throw new CalendarListUnreadableError();
			}
			for (const item of asArray(body.items)) {
				const entry = toCalendarListEntry(item);
				if (!entry) throw new CalendarListUnreadableError();
				out.push(entry);
			}
			pageToken = asString(body.nextPageToken) ?? undefined;
			if (pageToken) {
				if (seenTokens.has(pageToken))
					throw new CalendarListUnreadableError(
						"calendar_list_repeated_page_token",
					);
				seenTokens.add(pageToken);
			}
		} while (pageToken);
		return out;
	}

	/**
	 * GET /calendars/{calendarId}/events, one page. `syncToken` requests an
	 * incremental delta (deleted events surface with status: "cancelled" per
	 * the sync guide); its absence requests a full listing. `pageToken`
	 * continues a paginated response within either mode — Google's sync guide
	 * documents that `nextSyncToken` only appears on the LAST page, so callers
	 * must page fully via `pageToken` before treating a page's absent
	 * `nextSyncToken` as "not done yet".
	 *
	 * Throws `CalendarSyncTokenExpiredError` on HTTP 410 (Gone) — the
	 * documented expired/invalid-syncToken signal — so the caller can fall
	 * back to a full resync.
	 */
	async listEventsPage(
		calendarId: string,
		options: { pageToken?: string; syncToken?: string; timeMin?: string } = {},
	): Promise<EventsPage> {
		const url = new URL(
			`${this.baseUrl}/calendars/${encodeURIComponent(calendarId)}/events`,
		);
		url.searchParams.set("maxResults", String(EVENTS_PAGE_SIZE));
		url.searchParams.set("singleEvents", "false");
		if (options.syncToken) {
			url.searchParams.set("syncToken", options.syncToken);
		} else if (options.timeMin) {
			// timeMin is only valid on a full (non-incremental) listing per the API
			// reference — combining it with syncToken is rejected by Google.
			url.searchParams.set("timeMin", options.timeMin);
		}
		if (options.pageToken) {
			url.searchParams.set("pageToken", options.pageToken);
		}
		let body: Record<string, unknown>;
		try {
			// Preserve the existing events-specific missing-pagination diagnosis.
			const raw = await this.request(url, {});
			if (!raw || typeof raw !== "object" || Array.isArray(raw))
				throw new CalendarEventsUnreadableError();
			body = asObject(raw);
		} catch (error) {
			if (error instanceof CalendarApiError && error.status === 410) {
				throw new CalendarSyncTokenExpiredError();
			}
			throw error;
		}
		if (
			("items" in body && !Array.isArray(body.items)) ||
			isMalformedToken(body.nextPageToken) ||
			isMalformedToken(body.nextSyncToken)
		) {
			throw new CalendarEventsUnreadableError();
		}
		const nextPageToken = asString(body.nextPageToken);
		const nextSyncToken = asString(body.nextSyncToken);
		// An empty list is authoritative only with a page token or the final
		// sync token. In particular, a bodyless success cannot prove absence.
		if (!nextPageToken && !nextSyncToken) {
			throw new CalendarEventsUnreadableError(
				"calendar_events_missing_pagination",
			);
		}
		const events = asArray(body.items).map((item) => {
			const event = toEvent(item);
			if (!event) throw new CalendarEventsUnreadableError();
			return event;
		});
		return {
			events,
			nextPageToken,
			nextSyncToken,
		};
	}
	/** Read one previously reported event, without changing the list cursor. */
	async getEvent(calendarId: string, eventId: string): Promise<CalendarEvent> {
		const url = new URL(
			`${this.baseUrl}/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`,
		);
		const event = toEvent(await this.request(url));
		if (!event || event.id !== eventId) throw new CalendarEventsUnreadableError();
		return event;
	}

	private async request(url: URL, blankBody?: unknown): Promise<unknown> {
		const response = await this.fetchImpl(url.toString(), {
			method: "GET",
			headers: { Authorization: `Bearer ${this.accessToken}` },
		});
		const text = await response.text();
		if (!response.ok) {
			// The person left out the right to read when they signed in. Google's
			// code for that: googleapis/google/api/error_reason.proto.
			if (
				response.status === 403 &&
				text.includes("ACCESS_TOKEN_SCOPE_INSUFFICIENT")
			)
				throw new Error("google_calendar_scope_missing");
			throw new CalendarApiError(
				response.status,
				text,
				response.headers.get("retry-after") ?? undefined,
			);
		}
		if (!text) return blankBody;
		try {
			return JSON.parse(text);
		} catch {
			// Keep the error typed without exposing a possibly private response.
			const bodyType = /^<html(?:\s|>)/i.test(text.trimStart())
				? "<html>"
				: "invalid JSON";
			throw new CalendarApiError(response.status, bodyType);
		}
	}
}
