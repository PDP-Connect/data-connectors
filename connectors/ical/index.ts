#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP iCal Connector (v0.1.0)
 *
 * Auth: none. User exports a calendar (.ics file) from Apple Calendar,
 * Google Calendar, Outlook, etc., and drops the file(s) into
 * ICAL_IMPORT_DIR (defaults ~/.pdpp/imports/ical/). Supports subscription
 * URLs via ICAL_SUBSCRIPTION_URL env var (comma-separated).
 *
 * Parses RFC 5545 (simplified) — VEVENT blocks with DTSTART, DTEND, SUMMARY,
 * DURATION, LOCATION, DESCRIPTION, UID, ORGANIZER, ATTENDEE, RRULE, EXDATE,
 * RDATE, RECURRENCE-ID, STATUS.
 */

import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	type EmittedMessage,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	advanceCursor,
	buildEventRecord,
	hashId,
	ICS_EXT_RE,
	isLocalTime,
	type ParsedCalendar,
	parseIcsWithStatus,
	RETRYABLE_FETCH_RE,
	subscriptionAddress,
} from "./parsers.ts";
import { validateRecord } from "./schemas.ts";
import type { IcalState, IcsEventOut, IcsSource } from "./types.ts";

// A browser saves a second "basic.ics" as "basic (1).ics".
const COPY_NUMBER_RE = / ?\((\d+)\)$/;

async function fetchIcs(url: string): Promise<string> {
	const res = await fetch(subscriptionAddress(url));
	if (!res.ok) {
		throw new Error(`ics_fetch_${res.status}: ${url}`);
	}
	return res.text();
}

interface SourceRead {
	sources: IcsSource[];
	incomplete: boolean;
}

async function loadLocalSources(
	dir: string,
	emit: (msg: EmittedMessage) => Promise<void>,
): Promise<SourceRead> {
	const sources: IcsSource[] = [];
	let files: string[];
	try {
		files = (await readdir(dir)).filter((name) => ICS_EXT_RE.test(name)).sort();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT")
			return { sources, incomplete: false };
		await emit({
			type: "SKIP_RESULT",
			stream: "events",
			reason: "source_incomplete",
			message:
				"Could not read the calendar import folder. Check access and sync again.",
		});
		return { sources, incomplete: true };
	}
	let incomplete = false;
	for (const file of files) {
		try {
			sources.push({
				name: file.replace(ICS_EXT_RE, ""),
				text: await readFile(join(dir, file), "utf8"),
			});
		} catch {
			incomplete = true;
			await emit({
				type: "SKIP_RESULT",
				stream: "events",
				reason: "source_incomplete",
				message: `Could not read ${JSON.stringify(file)}. Check access and sync again.`,
			});
		}
	}
	return { sources, incomplete };
}

/**
 * Fetch every subscription URL. Failed URLs report a SKIP_RESULT via the
 * runtime's emit() and are left out of the returned array.
 */
async function loadSubscriptionSources(
	urls: readonly string[],
	emit: (msg: EmittedMessage) => Promise<void>,
): Promise<SourceRead> {
	const sources: IcsSource[] = [];
	let incomplete = false;
	for (const url of urls) {
		try {
			const text = await fetchIcs(url);
			sources.push({ name: new URL(url).hostname, text });
		} catch {
			incomplete = true;
			await emit({
				type: "SKIP_RESULT",
				stream: "events",
				reason: "ics_fetch_failed",
				message:
					"Could not read a calendar subscription. Check its address and sync again.",
			});
		}
	}
	return { sources, incomplete };
}

function readSubscriptionUrls(): string[] {
	return (process.env.ICAL_SUBSCRIPTION_URL || "")
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
}

/** One file or subscription, with the calendar that it belongs to. */
interface CalendarSource {
	calendar: string;
	/** The number a browser gave a repeated download; 0 for the first one. */
	copy: number;
	name: string;
	parsed: ParsedCalendar;
}

/**
 * Name the calendar of each source. A repeated download of a calendar ("basic
 * (1).ics" after "basic.ics") belongs to the calendar of the first one, when
 * both give the same title. Different calendars also share a file name: Google
 * names each of them "basic.ics". Without a title, the file name decides.
 */
function assignCalendars(
	sources: readonly IcsSource[],
	calendars: Record<string, string>,
): CalendarSource[] {
	return sources
		.map((source) => ({
			name: source.name,
			copy: Number(COPY_NUMBER_RE.exec(source.name)?.[1] ?? 0),
			parsed: parseIcsWithStatus(source.text, source.name),
		}))
		.sort((a, b) => a.copy - b.copy)
		.map((source) => {
			if (source.parsed.title === null)
				return { ...source, calendar: source.name };
			const key = `${source.name.replace(COPY_NUMBER_RE, "")}|${source.parsed.title}`;
			calendars[key] ??= source.name;
			return { ...source, calendar: calendars[key] };
		});
}

interface PlacedEvent {
	/** The id that versions before `placed` gave this event. */
	formerId: string;
	record: IcsEventOut;
	/** Identifies the event, or the changed occurrence, in its calendar. */
	slot: string;
}

/** The events of every source. The newest download of a calendar decides about
 *  an event; an older download adds only the events that the newest lacks. */
function placeEvents(sources: readonly CalendarSource[]): {
	events: PlacedEvent[];
	unreadable: number;
} {
	const events: PlacedEvent[] = [];
	let unreadable = 0;
	const newestCopy = new Map<string, number>();
	for (const { calendar, copy, parsed } of sources) {
		for (const { uid } of parsed.events)
			newestCopy.set(JSON.stringify([calendar, uid]), copy);
	}
	for (const { calendar, copy, name, parsed } of sources) {
		for (const event of parsed.events) {
			const record = buildEventRecord(event, calendar, parsed.zones);
			if (!record) {
				unreadable += 1;
				continue;
			}
			if (newestCopy.get(JSON.stringify([calendar, event.uid])) !== copy)
				continue;
			events.push({
				record,
				formerId: hashId(`${name}|${event.last_uid}|${event.start}`),
				slot: hashId(
					JSON.stringify([calendar, record.uid, record.recurrence_id]),
				),
			});
		}
	}
	return { events, unreadable };
}

/** Where each event is now. A UID that a calendar gives to several events does
 *  not identify one of them, so such events have no place. */
function placesOf(
	events: readonly PlacedEvent[],
): Map<string, [id: string, start: string]> {
	const places = new Map<string, [id: string, start: string]>();
	const shared = new Set<string>();
	for (const { record, slot } of events) {
		const place = places.get(slot);
		if (place && place[0] !== record.id) shared.add(slot);
		places.set(slot, [record.id, record.start]);
	}
	for (const slot of shared) places.delete(slot);
	return places;
}

export function isIcalTombstone(
	_stream: string,
	data: Record<string, unknown>,
): boolean {
	return data.replaced === true;
}

runConnector({
	name: "ical",
	retryablePattern: RETRYABLE_FETCH_RE,
	validateRecord,
	isTombstone: isIcalTombstone,
	async collect({ state, emit, emitRecord, progress, requested }) {
		const dir =
			process.env.ICAL_IMPORT_DIR || join(homedir(), ".pdpp/imports/ical");
		const subscriptionUrls = readSubscriptionUrls();

		const localSources = await loadLocalSources(dir, emit);
		const remoteSources = await loadSubscriptionSources(subscriptionUrls, emit);
		const incomplete = localSources.incomplete || remoteSources.incomplete;

		if (!(localSources.sources.length || remoteSources.sources.length)) {
			if (incomplete) return;
			await emit({
				type: "SKIP_RESULT",
				stream: "events",
				reason: "no_calendar_sources",
				message: `no .ics files in ${dir} and no ICAL_SUBSCRIPTION_URL set`,
			});
			return;
		}

		const position = (state as IcalState).events;
		const calendars = { ...position?.calendars };
		await progress("Reading calendars", { stream: "events" });
		const sources = [
			...assignCalendars(localSources.sources, calendars),
			...remoteSources.sources.map((source) => ({
				name: source.name,
				calendar: source.name,
				copy: 0,
				parsed: parseIcsWithStatus(source.text, source.name),
			})),
		];
		const { events, unreadable } = placeEvents(sources);

		// Re-read the entire input so a later-added older event is not skipped.
		let latest = position?.latest_start;
		for (const { record } of events) {
			latest = advanceCursor(latest, record.start);
			await emitRecord("events", { ...record });
		}

		// An event that moved has a new id, so its record at the old time goes.
		// An event that is only missing stays: a file or feed may hold just a part
		// of the calendar.
		const current = new Set(events.map(({ record }) => record.id));
		const places = placesOf(events);
		const replaced = new Map<string, string>();
		for (const [slot, [id]] of places) {
			const before = position?.placed?.[slot];
			if (before && before[0] !== id) replaced.set(before[0], before[1]);
		}
		if (!position?.placed) {
			for (const { formerId, record } of events)
				replaced.set(formerId, record.start);
		}
		for (const [id, start] of replaced) {
			if (!current.has(id))
				await emitRecord("events", { id, start, replaced: true });
		}

		const malformedEvents = sources.some(({ parsed }) => parsed.incomplete);
		if (malformedEvents) {
			await emit({
				type: "SKIP_RESULT",
				stream: "events",
				reason: "calendar_events_incomplete",
				recovery_hint: { action: "retry_by_runtime", retryable: true },
				message:
					"A calendar source had unreadable events. Export or download it again, then retry sync.",
			});
		}
		if (unreadable > 0) {
			await emit({
				type: "SKIP_RESULT",
				stream: "events",
				reason: "invalid_record",
				recovery_hint: { action: "retry_by_runtime", retryable: true },
				message: `Skipped ${unreadable} unreadable calendar event(s) with no UID or usable start time.`,
			});
		}
		// A date limit compares instants, so it leaves out a time without a zone.
		const zoneless = requested.get("events")?.time_range
			? events.filter(({ record }) => isLocalTime(record.start)).length
			: 0;
		if (zoneless > 0) {
			await emit({
				type: "SKIP_RESULT",
				stream: "events",
				reason: "time_zone_unknown",
				message: `Left out ${zoneless} calendar event(s): their time zone is not known, so they cannot be compared with the date limit.`,
			});
		}

		if (incomplete || malformedEvents || unreadable > 0) return;
		const placed = { ...position?.placed };
		for (const { slot } of events) {
			const place = places.get(slot);
			if (place) placed[slot] = place;
			else delete placed[slot];
		}
		await emit({
			type: "STATE",
			stream: "events",
			cursor: {
				latest_start: latest,
				placed,
				calendars,
			},
		});
	},
});
