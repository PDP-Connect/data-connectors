// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Pure parsers for the iCal connector. Kept free of Node I/O and fetch so
// they can be unit-tested in isolation (see parsers.test.ts). The file
// walker and subscription fetcher live in index.ts.

import { createHash } from "node:crypto";
import type { IcsAttendee, IcsEvent, IcsEventOut, IcsLine } from "./types.ts";

// ─── Constants ──────────────────────────────────────────────────────────

// Record ID length (hex). 24 chars = 96 bits of entropy — safe for a user's
// personal calendar event set.
const RECORD_ID_HASH_LENGTH = 24;

// ─── Module-scoped regexes (Biome useTopLevelRegex) ─────────────────────

export const ICAL_LINE_FOLD_RE = /\r?\n[ \t]/g;
const ICAL_DATE_ONLY_RE = /^\d{8}$/;
export const ICAL_DATETIME_UTC_RE = /^\d{8}T\d{6}Z$/;
export const ICAL_DATETIME_LOCAL_RE = /^\d{8}T\d{6}$/;
export const ICAL_MAILTO_RE = /mailto:([^>]+)/i;
const ICAL_TEXT_ESCAPE_RE = /\\([nN,;\\])/g;
export const ICS_EXT_RE = /\.ics$/i;
export const RETRYABLE_FETCH_RE = /ECONN|fetch failed/i;
export const ICAL_LINE_SPLIT_RE = /\r?\n/;
const ICAL_BEGIN_CALENDAR_RE = /^BEGIN:VCALENDAR$/i;
const ICAL_END_CALENDAR_RE = /^END:VCALENDAR$/i;

// ─── Low-level helpers ─────────────────────────────────────────────────

export function hashId(s: string): string {
	return createHash("sha256")
		.update(s)
		.digest("hex")
		.slice(0, RECORD_ID_HASH_LENGTH);
}

/** RFC 5545 line folding: continuation lines start with space/tab. */
export function unfoldIcal(text: string): string {
	return text.replace(ICAL_LINE_FOLD_RE, "");
}

export function unescapeIcsText(value: string): string {
	return value.replace(ICAL_TEXT_ESCAPE_RE, (_match, escaped: string) =>
		escaped === "n" || escaped === "N" ? "\n" : escaped,
	);
}

/** Validate calendar fields independently of the host time zone. */
export function isValidCalendarTimestamp(value: string): boolean {
	const prefix = value.slice(0, 19);
	const date = new Date(`${prefix}Z`);
	return (
		Number.isFinite(date.getTime()) &&
		date.toISOString().slice(0, 19) === prefix
	);
}

export function parseIcsDate(
	raw: string | undefined,
	isDateOnly: boolean,
): string | null {
	if (!raw) return null;
	if (isDateOnly && !ICAL_DATE_ONLY_RE.test(raw)) return null;
	if (
		isDateOnly ||
		ICAL_DATETIME_UTC_RE.test(raw) ||
		ICAL_DATETIME_LOCAL_RE.test(raw)
	) {
		const date = `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`;
		const time = isDateOnly
			? "00:00:00"
			: `${raw.slice(9, 11)}:${raw.slice(11, 13)}:${raw.slice(13, 15)}`;
		const normalized = `${date}T${time}${isDateOnly || raw.endsWith("Z") ? "Z" : ""}`;
		return isValidCalendarTimestamp(normalized) ? normalized : null;
	}
	// Legacy extended ISO dates remain accepted, but Date normalizes invalid
	// calendar days such as February 30 instead of reporting them.
	const extendedDay = /^(\d{4}-\d{2}-\d{2})(?:[Tt ]|$)/.exec(raw)?.[1];
	if (extendedDay && !isValidCalendarTimestamp(`${extendedDay}T00:00:00`))
		return null;
	const date = new Date(raw);
	return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/**
 * Parse one unfolded VEVENT property line into name, value, and params.
 * Returns null for lines without a `name:value` shape (blank / comment /
 * malformed). Parameters (e.g. `DTSTART;VALUE=DATE:20240605`) land in the
 * `params` bag with upper-cased keys.
 */
export function parseIcsLine(raw: string): IcsLine | null {
	const line = raw.trim();
	const parts: string[] = [];
	let quoted = false;
	let partStart = 0;
	let sepIdx = -1;
	for (let i = 0; i < line.length; i += 1) {
		const ch = line[i];
		if (ch === '"') quoted = !quoted;
		else if (!quoted && ch === ";") {
			parts.push(line.slice(partStart, i));
			partStart = i + 1;
		} else if (!quoted && ch === ":") {
			parts.push(line.slice(partStart, i));
			sepIdx = i;
			break;
		}
	}
	if (sepIdx < 0) return null;
	const value = line.slice(sepIdx + 1);
	const [name, ...paramPairs] = parts;
	const params: Record<string, string | undefined> = {};
	for (const pair of paramPairs) {
		const eq = pair.indexOf("=");
		const key = eq < 0 ? pair : pair.slice(0, eq);
		const paramValue = eq < 0 ? undefined : pair.slice(eq + 1);
		if (key) {
			params[key.toUpperCase()] =
				paramValue?.startsWith('"') && paramValue.endsWith('"')
					? paramValue.slice(1, -1)
					: paramValue;
		}
	}
	return {
		name: (name ?? "").toUpperCase(),
		value,
		params,
		isDateOnly: params.VALUE === "DATE",
	};
}

// ─── Property → event mutations ────────────────────────────────────────

function applyOrganizer(event: IcsEvent, value: string): void {
	const m = value.match(ICAL_MAILTO_RE);
	if (m?.[1]) {
		event.organizer_email = m[1];
	}
}

function applyAttendee(
	event: IcsEvent,
	value: string,
	params: IcsLine["params"],
): void {
	const m = value.match(ICAL_MAILTO_RE);
	if (!m?.[1]) {
		return;
	}
	const attendee: IcsAttendee = {
		email: m[1],
		name: params.CN || null,
		role: params.ROLE || null,
	};
	event.attendees.push(attendee);
}

/**
 * Apply a single property line to the in-flight event. Keeping this as a
 * plain switch (one branch per property) keeps each branch cheap and
 * keeps the dispatch table readable vs. a Record<string, fn>.
 */
export function applyIcsProperty(event: IcsEvent, line: IcsLine): void {
	switch (line.name) {
		case "UID":
			event.uid = line.value;
			return;
		case "SUMMARY":
			event.summary = unescapeIcsText(line.value);
			return;
		case "DESCRIPTION":
			event.description = unescapeIcsText(line.value);
			return;
		case "LOCATION":
			event.location = unescapeIcsText(line.value);
			return;
		case "DTSTART":
			event.start = parseIcsDate(line.value, line.isDateOnly);
			event.start_tzid =
				line.isDateOnly || ICAL_DATETIME_UTC_RE.test(line.value)
					? null
					: line.params.TZID || null;
			event.all_day = line.isDateOnly;
			return;
		case "DTEND":
			event.end = parseIcsDate(line.value, line.isDateOnly);
			event.end_tzid =
				line.isDateOnly || ICAL_DATETIME_UTC_RE.test(line.value)
					? null
					: line.params.TZID || null;
			return;
		case "ORGANIZER":
			applyOrganizer(event, line.value);
			return;
		case "ATTENDEE":
			applyAttendee(event, line.value, line.params);
			return;
		case "STATUS":
			event.status = line.value;
			return;
		case "RRULE":
			event.rrule = line.value;
			return;
		default:
			return;
	}
}

// ─── Top-level parser ──────────────────────────────────────────────────

/**
 * Parse a full `.ics` source string into zero-or-more IcsEvent records.
 * Line folding per RFC 5545 is unwrapped first, then VEVENT blocks are
 * framed by BEGIN/END markers and each property line delegates to
 * `applyIcsProperty`.
 */
export function parseIcs(source: string, calendarName: string): IcsEvent[] {
	return parseIcsWithStatus(source, calendarName).events;
}

export function parseIcsWithStatus(
	source: string,
	calendarName: string,
): { events: IcsEvent[]; incomplete: boolean } {
	const unfolded = unfoldIcal(source);
	const lines = unfolded.split(ICAL_LINE_SPLIT_RE);
	const events: IcsEvent[] = [];
	let cur: IcsEvent | null = null;
	let incomplete = false;
	let sawCalendar = false;
	let calendarOpen = false;
	for (const raw of lines) {
		const trimmed = raw.trim();
		if (ICAL_BEGIN_CALENDAR_RE.test(trimmed)) {
			if (calendarOpen || cur) incomplete = true;
			sawCalendar = true;
			calendarOpen = true;
			cur = null;
			continue;
		}
		if (ICAL_END_CALENDAR_RE.test(trimmed)) {
			if (!calendarOpen || cur) incomplete = true;
			calendarOpen = false;
			cur = null;
			continue;
		}
		if (trimmed === "BEGIN:VEVENT") {
			if (!calendarOpen || cur) incomplete = true;
			cur = { calendar_name: calendarName, attendees: [] };
			continue;
		}
		if (trimmed === "END:VEVENT") {
			if (cur) {
				events.push(cur);
			} else {
				incomplete = true;
			}
			cur = null;
			continue;
		}
		if (!cur) {
			continue;
		}
		const parsed = parseIcsLine(trimmed);
		if (parsed) {
			applyIcsProperty(cur, parsed);
		}
	}
	return {
		events,
		incomplete: incomplete || !sawCalendar || calendarOpen || cur !== null,
	};
}

// ─── Event record builder + cursor helpers ─────────────────────────────

/**
 * Build an emittable `events`-stream record from a parsed IcsEvent.
 * Returns null when UID or start is missing; the collector reports the
 * incomplete input instead of certifying the rest as a complete scan.
 */
export function buildEventRecord(
	event: IcsEvent,
	calendarName: string,
): IcsEventOut | null {
	if (!(event.uid && event.start)) {
		return null;
	}
	return {
		id: hashId(`${calendarName}|${event.uid}|${event.start}`),
		calendar_name: calendarName,
		summary: event.summary ?? null,
		description: event.description ?? null,
		location: event.location ?? null,
		start: event.start,
		start_tzid: event.start_tzid ?? null,
		end: event.end ?? null,
		end_tzid: event.end_tzid ?? null,
		all_day: !!event.all_day,
		organizer_email: event.organizer_email ?? null,
		attendees: event.attendees,
		status: event.status ?? null,
		rrule: event.rrule ?? null,
		uid: event.uid,
	};
}

export function isBeforeCursor(
	start: string,
	since: string | undefined,
): boolean {
	return Boolean(since && start <= since);
}

export function advanceCursor(prev: string | undefined, next: string): string {
	if (!prev || next > prev) {
		return next;
	}
	return prev;
}
