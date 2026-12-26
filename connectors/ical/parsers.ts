// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Pure parsers for the iCal connector. Kept free of Node I/O and fetch so
// they can be unit-tested in isolation (see parsers.test.ts). The file
// walker and subscription fetcher live in index.ts.

import { createHash } from "node:crypto";
import {
	describedZone,
	type Observance,
	parseUtcOffset,
	platformZone,
	type Zone,
} from "./timezones.ts";
import type {
	IcsAttendee,
	IcsEvent,
	IcsEventOut,
	IcsLine,
	IcsTime,
} from "./types.ts";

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
const WEBCAL_RE = /^webcals?:/i;
const ICAL_BEGIN_CALENDAR_RE = /^BEGIN:VCALENDAR$/i;
const ICAL_END_CALENDAR_RE = /^END:VCALENDAR$/i;
const ICAL_TITLE_RE = /^X-WR-CALNAME[;:]/i;
const ICAL_BEGIN_RE = /^BEGIN:/i;
const ICAL_END_RE = /^END:/i;
const ICAL_DURATION_RE =
	/^\+?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/;
const HAS_OFFSET_RE = /(?:Z|[+-]\d{2}:\d{2})$/;

// ─── Low-level helpers ─────────────────────────────────────────────────

export function hashId(s: string): string {
	return createHash("sha256")
		.update(s)
		.digest("hex")
		.slice(0, RECORD_ID_HASH_LENGTH);
}

/** Calendar apps write subscription addresses as `webcal://`, which means
 *  "subscribe to this https address". */
export function subscriptionAddress(url: string): string {
	return url.replace(WEBCAL_RE, "https:");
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

// ─── Local times → instants ────────────────────────────────────────────

function wallMs(value: string): number {
	return Date.parse(`${value}Z`);
}

function isoSeconds(ms: number): string {
	return `${new Date(ms).toISOString().slice(0, 19)}Z`;
}

/** True for a local time: which instant it is depends on a zone. */
export function isLocalTime(value: string): boolean {
	return !HAS_OFFSET_RE.test(value);
}

/**
 * The instant of a parsed time. A time without a zone, or with a zone that
 * neither the platform nor the calendar describes, stays a local time.
 */
function toInstant(
	value: string,
	tzid: string | null | undefined,
	zones: ReadonlyMap<string, Zone>,
): string {
	if (!(tzid && isLocalTime(value))) return value;
	const wall = wallMs(value);
	const offset = (platformZone(tzid) ?? zones.get(tzid))?.(wall) ?? null;
	return offset === null ? value : isoSeconds(wall - offset);
}

/** The end of an event that gives a DURATION instead of a DTEND. Weeks and
 *  days move the calendar date; hours, minutes and seconds are exact time. */
function endFromDuration(
	event: IcsEvent & { start: string },
	zones: ReadonlyMap<string, Zone>,
): string | null {
	const match = ICAL_DURATION_RE.exec(event.duration ?? "");
	if (!match) return null;
	const [weeks, days, hours, minutes, seconds] = match
		.slice(1)
		.map((part) => Number(part ?? 0)) as [
		number,
		number,
		number,
		number,
		number,
	];
	const local = isLocalTime(event.start);
	const written = local ? wallMs(event.start) : Date.parse(event.start);
	const dayMoved = isoSeconds(written + (weeks * 7 + days) * 86_400_000);
	const base = local
		? toInstant(dayMoved.slice(0, -1), event.start_tzid, zones)
		: dayMoved;
	const exact = ((hours * 60 + minutes) * 60 + seconds) * 1000;
	return isLocalTime(base)
		? isoSeconds(wallMs(base) + exact).slice(0, -1)
		: isoSeconds(Date.parse(base) + exact);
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

function tzidOf(line: IcsLine): string | null {
	return line.isDateOnly || ICAL_DATETIME_UTC_RE.test(line.value)
		? null
		: line.params.TZID || null;
}

/** EXDATE and RDATE list several times in one line. An RDATE can be a period
 *  (`start/end`); its start is the date of the occurrence. */
function parseIcsTimes(line: IcsLine): IcsTime[] {
	return line.value.split(",").flatMap((raw) => {
		const written = raw.trim().split("/")[0];
		const value = parseIcsDate(written, line.isDateOnly);
		return value === null
			? []
			: [{ value, tzid: tzidOf({ ...line, value: written ?? "" }) }];
	});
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
			event.start_tzid = tzidOf(line);
			event.all_day = line.isDateOnly;
			return;
		case "DTEND":
			event.end = parseIcsDate(line.value, line.isDateOnly);
			event.end_tzid = tzidOf(line);
			return;
		case "DURATION":
			event.duration = line.value;
			return;
		case "RECURRENCE-ID":
			event.recurrence = parseIcsTimes(line)[0] ?? null;
			return;
		case "EXDATE":
			event.excluded_dates = [
				...(event.excluded_dates ?? []),
				...parseIcsTimes(line),
			];
			return;
		case "RDATE":
			event.added_dates = [
				...(event.added_dates ?? []),
				...parseIcsTimes(line),
			];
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
		case "SEQUENCE":
			if (/^\d+$/.test(line.value)) event.sequence = Number(line.value);
			return;
		case "LAST-MODIFIED":
			if (ICAL_DATETIME_UTC_RE.test(line.value))
				event.last_modified = line.value;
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

export interface ParsedCalendar {
	events: IcsEvent[];
	incomplete: boolean;
	/** The calendar's own name (X-WR-CALNAME), when it gives one. */
	title: string | null;
	/** Zones that the calendar describes, by TZID. */
	zones: ReadonlyMap<string, Zone>;
}

/** Collects the VTIMEZONE blocks of a calendar. */
function zoneCollector(): {
	line: (trimmed: string) => void;
	zones: ReadonlyMap<string, Zone>;
} {
	const zones = new Map<string, Zone>();
	let tzid: string | null = null;
	let observances: Observance[] = [];
	const property = (line: IcsLine): void => {
		const observance = observances.at(-1);
		if (line.name === "TZID") tzid = line.value;
		else if (!observance) return;
		else if (line.name === "TZOFFSETFROM")
			observance.from = parseUtcOffset(line.value);
		else if (line.name === "TZOFFSETTO")
			observance.to = parseUtcOffset(line.value);
		else if (line.name === "RRULE") observance.rrule = line.value;
		else if (line.name === "DTSTART")
			observance.starts.unshift(
				...parseIcsTimes(line).map(({ value }) => wallMs(value)),
			);
		else if (line.name === "RDATE")
			observance.starts.push(
				...parseIcsTimes(line).map(({ value }) => wallMs(value)),
			);
	};
	return {
		zones,
		line(trimmed) {
			if (trimmed.toUpperCase() === "BEGIN:VTIMEZONE") {
				tzid = null;
				observances = [];
			} else if (trimmed.toUpperCase() === "END:VTIMEZONE") {
				const zone = describedZone(observances);
				if (tzid && zone) zones.set(tzid, zone);
			} else if (ICAL_BEGIN_RE.test(trimmed)) {
				observances.push({ from: null, rrule: null, starts: [], to: null });
			} else {
				const parsed = parseIcsLine(trimmed);
				if (parsed) property(parsed);
			}
		},
	};
}

export function parseIcsWithStatus(
	source: string,
	calendarName: string,
): ParsedCalendar {
	const unfolded = unfoldIcal(source);
	const lines = unfolded.split(ICAL_LINE_SPLIT_RE);
	const events: IcsEvent[] = [];
	const timezones = zoneCollector();
	let cur: IcsEvent | null = null;
	// Blocks inside the event, such as a reminder (VALARM). They repeat the
	// event's property names, but describe something else.
	let nested = 0;
	let inTimezone = false;
	let title: string | null = null;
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
		if (trimmed.toUpperCase() === "BEGIN:VEVENT") {
			if (!calendarOpen || cur) incomplete = true;
			cur = { calendar_name: calendarName, attendees: [] };
			nested = 0;
			continue;
		}
		if (trimmed.toUpperCase() === "END:VEVENT") {
			if (cur) {
				if (nested > 0) incomplete = true;
				events.push(cur);
			} else {
				incomplete = true;
			}
			cur = null;
			continue;
		}
		if (!cur) {
			if (trimmed.toUpperCase() === "BEGIN:VTIMEZONE") inTimezone = true;
			if (inTimezone) timezones.line(trimmed);
			if (trimmed.toUpperCase() === "END:VTIMEZONE") inTimezone = false;
			if (!inTimezone && ICAL_TITLE_RE.test(trimmed)) {
				title = parseIcsLine(trimmed)?.value || null;
			}
			continue;
		}
		if (ICAL_BEGIN_RE.test(trimmed)) {
			nested += 1;
			continue;
		}
		if (ICAL_END_RE.test(trimmed)) {
			nested = Math.max(0, nested - 1);
			continue;
		}
		const parsed = parseIcsLine(trimmed);
		if (!parsed) continue;
		if (parsed.name === "UID") cur.last_uid = parsed.value;
		if (nested === 0) applyIcsProperty(cur, parsed);
	}
	return {
		events,
		incomplete: incomplete || !sawCalendar || calendarOpen || cur !== null,
		title,
		zones: timezones.zones,
	};
}

// ─── Event record builder + cursor helpers ─────────────────────────────

/**
 * Build an emittable `events`-stream record from a parsed IcsEvent.
 * Returns null when UID or start is missing, or when the event replaces an
 * occurrence of a series that cannot be read; the collector reports the
 * incomplete input instead of certifying the rest as a complete scan.
 *
 * The id uses the start as written, so an event keeps its id when only its
 * zone changes. A changed occurrence adds the date it replaces: at an
 * unchanged time it would otherwise share the id of its series.
 */
export function buildEventRecord(
	event: IcsEvent,
	calendarName: string,
	zones: ReadonlyMap<string, Zone> = new Map(),
): IcsEventOut | null {
	const { uid, start, recurrence } = event;
	if (!(uid && start) || recurrence === null) {
		return null;
	}
	const instant = ({ value, tzid }: IcsTime): string =>
		toInstant(value, tzid, zones);
	const recurrenceId = recurrence ? instant(recurrence) : null;
	const end = event.end
		? toInstant(event.end, event.end_tzid, zones)
		: endFromDuration({ ...event, start }, zones);
	return {
		id: hashId(
			[calendarName, uid, start, ...(recurrenceId ? [recurrenceId] : [])].join(
				"|",
			),
		),
		calendar_name: calendarName,
		summary: event.summary ?? null,
		description: event.description ?? null,
		location: event.location ?? null,
		start: toInstant(start, event.start_tzid, zones),
		start_tzid: event.start_tzid ?? null,
		end,
		end_tzid:
			event.end_tzid ??
			(end && event.duration ? (event.start_tzid ?? null) : null),
		all_day: !!event.all_day,
		organizer_email: event.organizer_email ?? null,
		attendees: event.attendees,
		status: event.status ?? null,
		rrule: event.rrule ?? null,
		recurrence_id: recurrenceId,
		excluded_dates: (event.excluded_dates ?? []).map(instant),
		added_dates: (event.added_dates ?? []).map(instant),
		uid,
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
