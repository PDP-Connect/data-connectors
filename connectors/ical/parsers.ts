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
export const ICAL_DATETIME_UTC_RE = /^\d{8}T\d{6}Z$/;
export const ICAL_DATETIME_LOCAL_RE = /^\d{8}T\d{6}$/;
export const ICAL_MAILTO_RE = /mailto:([^>]+)/i;
const ICAL_TEXT_ESCAPE_RE = /\\([nN,;\\])/g;
export const ICS_EXT_RE = /\.ics$/i;
export const RETRYABLE_FETCH_RE = /ECONN|fetch failed/i;
export const ICAL_LINE_SPLIT_RE = /\r?\n/;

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

export function parseIcsDate(
	raw: string | undefined,
	isDateOnly: boolean,
): string | null {
	if (!raw) {
		return null;
	}
	if (isDateOnly) {
		if (!/^\d{8}$/.test(raw)) return null;
		const year = Number(raw.slice(0, 4));
		const month = Number(raw.slice(4, 6));
		const day = Number(raw.slice(6, 8));
		const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
		const monthDays = [
			31,
			leap ? 29 : 28,
			31,
			30,
			31,
			30,
			31,
			31,
			30,
			31,
			30,
			31,
		];
		if (month < 1 || month > 12 || day < 1 || day > monthDays[month - 1]!)
			return null;
		return `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}T00:00:00Z`;
	}
	if (ICAL_DATETIME_UTC_RE.test(raw)) {
		return `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}T${raw.slice(9, 11)}:${raw.slice(11, 13)}:${raw.slice(13, 15)}Z`;
	}
	if (ICAL_DATETIME_LOCAL_RE.test(raw)) {
		return `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}T${raw.slice(9, 11)}:${raw.slice(11, 13)}:${raw.slice(13, 15)}`;
	}
	const d = new Date(raw);
	if (!Number.isNaN(d.getTime())) {
		return d.toISOString();
	}
	return null;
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
	const unfolded = unfoldIcal(source);
	const lines = unfolded.split(ICAL_LINE_SPLIT_RE);
	const events: IcsEvent[] = [];
	let cur: IcsEvent | null = null;
	for (const raw of lines) {
		const trimmed = raw.trim();
		if (trimmed === "BEGIN:VEVENT") {
			cur = { calendar_name: calendarName, attendees: [] };
			continue;
		}
		if (trimmed === "END:VEVENT") {
			if (cur) {
				events.push(cur);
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
	return events;
}

// ─── Event record builder + cursor helpers ─────────────────────────────

/**
 * Build an emittable `events`-stream record from a parsed IcsEvent.
 * Returns null when UID or start is missing — index.ts skips those
 * silently since iCal sources sometimes emit half-formed stubs.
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

/**
 * Epoch ms for a start/cursor string when it names a real instant: a
 * trailing Z (or numeric offset), or a floating local time paired with
 * its TZID. A floating time with no TZID — including an old saved cursor
 * string written before TZIDs were carried — returns null so callers
 * keep the previous text comparison instead of reinterpreting it.
 */
function instantMs(value: string, tzid?: string | null): number | null {
	if (/(?:Z|[+-]\d{2}:?\d{2})$/.test(value)) {
		const ms = Date.parse(value);
		return Number.isNaN(ms) ? null : ms;
	}
	if (!tzid) {
		return null;
	}
	const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/.exec(value);
	if (!m) {
		return null;
	}
	const wallAsUtc = Date.UTC(
		Number(m[1]),
		Number(m[2]) - 1,
		Number(m[3]),
		Number(m[4]),
		Number(m[5]),
		Number(m[6]),
	);
	try {
		const fmt = new Intl.DateTimeFormat("en-US", {
			timeZone: tzid,
			hourCycle: "h23",
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
		});
		const offsetAt = (epoch: number): number => {
			const parts = Object.fromEntries(
				fmt.formatToParts(new Date(epoch)).map((p) => [p.type, p.value]),
			);
			const zonedAsUtc = Date.UTC(
				Number(parts.year),
				Number(parts.month) - 1,
				Number(parts.day),
				Number(parts.hour) % 24,
				Number(parts.minute),
				Number(parts.second),
			);
			return zonedAsUtc - epoch;
		};
		// Two passes settle the offset on either side of a DST transition.
		let epoch = wallAsUtc - offsetAt(wallAsUtc);
		epoch = wallAsUtc - offsetAt(epoch);
		return epoch;
	} catch {
		return null;
	}
}

export function isBeforeCursor(
	start: string,
	since: string | undefined,
	options?: { startTzid?: string | null; sinceTzid?: string | null },
): boolean {
	if (!since) {
		return false;
	}
	const startMs = instantMs(start, options?.startTzid);
	const sinceMs = instantMs(since, options?.sinceTzid);
	if (startMs !== null && sinceMs !== null) {
		return startMs <= sinceMs;
	}
	return start <= since;
}

export function advanceCursor(
	prev: string | undefined,
	next: string,
	options?: { prevTzid?: string | null; nextTzid?: string | null },
): string {
	if (!prev) {
		return next;
	}
	const prevMs = instantMs(prev, options?.prevTzid);
	const nextMs = instantMs(next, options?.nextTzid);
	if (prevMs !== null && nextMs !== null) {
		// Keep the later instant, saved in UTC so the next run can compare
		// it against starts in any time zone.
		if (nextMs <= prevMs) {
			return prev;
		}
		return /(?:Z|[+-]\d{2}:?\d{2})$/.test(next)
			? next
			: new Date(nextMs).toISOString();
	}
	return next > prev ? next : prev;
}
