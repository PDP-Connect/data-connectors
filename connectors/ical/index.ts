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

import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	type EmittedMessage,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { trackReplacements } from "../../packages/polyfill-connectors/src/replace-records.ts";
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
import type { CalendarSketch, IcalState, IcsEventOut, IcsSource } from "./types.ts";

// A browser saves a second "basic.ics" as "basic (1).ics".
const COPY_NUMBER_RE = / ?\((\d+)\)$/;
// A subscription is given up after two minutes without a new byte, and after
// ten minutes in all.
const STALL_TIMEOUT_MS = 120_000;
const CALENDAR_TIMEOUT_MS = 600_000;
const SUBSCRIPTIONS_AT_ONCE = 4;

/** RFC 5545 §3.1: folding may split a multi-byte UTF-8 sequence; undo it before decoding. */
function decodeIcs(bytes: Uint8Array): string {
	const unfolded = Buffer.from(bytes).toString("latin1").replace(/\r?\n[ \t]/g, "");
	return new TextDecoder().decode(Buffer.from(unfolded, "latin1"));
}

async function fetchIcs(url: string): Promise<string> {
	// Both limits cover the body too.
	const stalled = new AbortController();
	const stallTimer = setTimeout(
		() => stalled.abort(new Error(`ics_fetch_stalled: ${url}`)),
		STALL_TIMEOUT_MS,
	);
	try {
		const res = await fetch(subscriptionAddress(url), {
			signal: AbortSignal.any([
				stalled.signal,
				AbortSignal.timeout(CALENDAR_TIMEOUT_MS),
			]),
		});
		if (!res.ok) {
			throw new Error(`ics_fetch_${res.status}: ${url}`);
		}
		stallTimer.refresh();
		const chunks: Uint8Array[] = [];
		for await (const chunk of res.body ?? []) {
			stallTimer.refresh();
			chunks.push(chunk);
		}
		return decodeIcs(Buffer.concat(chunks));
	} finally {
		clearTimeout(stallTimer);
	}
}

interface SourceRead {
	sources: IcsSource[];
	incomplete: boolean;
	/** A local directory was actually listed, not merely missing. */
	listed?: boolean;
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
		// Only the default folder may be absent: a named one that is gone was
		// moved or mistyped.
		if (
			(error as NodeJS.ErrnoException).code === "ENOENT" &&
			!process.env.ICAL_IMPORT_DIR
		)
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
			const path = join(dir, file);
			sources.push({
				modified: (await stat(path)).mtimeMs,
				name: file.replace(ICS_EXT_RE, ""),
				text: decodeIcs(await readFile(path)),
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
	return { sources, incomplete, listed: true };
}

/**
 * Fetch every subscription URL, a few at a time, so that a slow one does not
 * hold up the rest. Failed URLs report a SKIP_RESULT via the runtime's emit()
 * and are left out of the returned array. Both keep the order of the URLs.
 */
async function loadSubscriptionSources(
	urls: readonly string[],
	emit: (msg: EmittedMessage) => Promise<void>,
): Promise<SourceRead> {
	const read: Array<IcsSource | undefined> = [];
	const waiting = urls.entries();
	const readWaiting = async (): Promise<void> => {
		for (const [index, url] of waiting) {
			try {
				const text = await fetchIcs(url);
				read[index] = { modified: null, name: new URL(url).hostname, text };
			} catch {
				// Reported below, in the order of the addresses.
			}
		}
	};
	await Promise.all(
		Array.from({ length: SUBSCRIPTIONS_AT_ONCE }, readWaiting),
	);
	const sources: IcsSource[] = [];
	let incomplete = false;
	for (const index of urls.keys()) {
		const source = read[index];
		if (source) {
			sources.push(source);
			continue;
		}
		incomplete = true;
		await emit({
			type: "SKIP_RESULT",
			stream: "events",
			reason: "ics_fetch_failed",
			message:
				"Could not read a calendar subscription. Check its address and sync again.",
		});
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
	/** Hashed local source alias, absent for subscriptions. */
	identityKey?: string;
	/** When the file was written; null for a subscription. */
	modified: number | null;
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
	const copyNumber = ({ name }: IcsSource): number =>
		Number(COPY_NUMBER_RE.exec(name)?.[1] ?? 0);
	return [...sources]
		.sort((a, b) => copyNumber(a) - copyNumber(b))
		.map(({ modified, name, text }) => ({
			modified,
			name,
			parsed: parseIcsWithStatus(text, name),
		}))
		.map((source) => {
			const title = source.parsed.title;
			const base = title === null ? source.name : source.name.replace(COPY_NUMBER_RE, "");
			const legacy = `${base}|${title}`;
			const identityKey = hashId(JSON.stringify([base, title]));
			const former = title !== null && Object.hasOwn(calendars, legacy)
				? calendars[legacy] : source.name;
			const calendar = calendars[identityKey] ?? former ?? source.name;
			calendars[identityKey] = calendar;
			return { ...source, identityKey, calendar };
		});
}

/** UID sketches intentionally exclude unusable events and contain no raw UID. */
function sketch(sources: readonly CalendarSource[]): CalendarSketch {
	const values = new Set<string>();
	for (const { parsed, calendar } of sources) {
		for (const event of parsed.events) {
			if (event.uid && buildEventRecord(event, calendar, parsed.zones))
				values.add(hashId(event.uid).slice(0, 12));
		}
	}
	return { digests: [...values].sort().slice(0, 200), truncated: values.size > 200, missed: 0 };
}

type Match = { name: string; count: number; priorCount: number };

function compareSketch(name: string, a: CalendarSketch, b: CalendarSketch): Match | undefined {
	let aa = a.digests;
	let bb = b.digests;
	if (a.truncated && b.truncated) {
		// Both hold only their smallest digests: compare the range both cover.
		const [ceiling = ""] = [aa.at(-1) ?? "", bb.at(-1) ?? ""].sort();
		aa = aa.filter((id) => id <= ceiling);
		bb = bb.filter((id) => id <= ceiling);
	}
	const denominator = Math.min(aa.length, bb.length);
	const other = new Set(bb);
	const count = aa.filter((id) => other.has(id)).length;
	if (denominator === 0 || count * 2 < denominator) return;
	if (count < 3 && !(count === denominator && aa.length === bb.length)) return;
	return { name, count, priorCount: bb.length };
}

/** Match renamed local calendars once, before placing events. A known or
 * currently occupied canonical label cannot be claimed by a new alias. */
function matchCalendars(
	sources: CalendarSource[],
	calendars: Record<string, string>,
	position: IcalState["events"],
	complete: boolean,
	remoteNames: ReadonlySet<string>,
): Record<string, CalendarSketch> {
	const prior = position?.calendarDigests ?? {};
	const known = new Set(Object.values(position?.calendars ?? {}));
	const groups = new Map<string, CalendarSource[]>();
	for (const source of sources) {
		const members = groups.get(source.calendar) ?? [];
		members.push(source);
		groups.set(source.calendar, members);
	}
	const todaySketches = new Map([...groups].map(([name, members]) => [name, sketch(members)]));
	const candidates = new Map<string, string[]>();
	for (const [current, today] of todaySketches) {
		if (known.has(current) || remoteNames.has(current)) continue;
		// A shared set of events is not an identity when another calendar also
		// matches. Look at both the saved sketches and the other files here.
		const matches = [...known].flatMap((old) => {
			const previous = prior[hashId(old)];
			if (!previous) return [];
			const match = compareSketch(old, today, previous);
			return match ? [match] : [];
		});
		for (const [name, other] of todaySketches) {
			if (name === current || matches.some((match) => match.name === name)) continue;
			const match = compareSketch(name, today, other);
			if (match) matches.push(match);
		}
		const [best] = matches;
		if (matches.length !== 1 || !best || !known.has(best.name) ||
			groups.has(best.name) || remoteNames.has(best.name) ||
			best.count * 5 < best.priorCount * 4) continue;
		const list = candidates.get(best.name) ?? [];
		list.push(current);
		candidates.set(best.name, list);
	}
	for (const [old, list] of candidates) {
		// Two aliases competing for one absent name are also ambiguous.
		const [winner] = list;
		if (list.length !== 1 || winner === undefined) continue;
		const members = groups.get(winner) ?? [];
		groups.delete(winner);
		for (const member of members) {
			member.calendar = old;
			if (member.identityKey) calendars[member.identityKey] = old;
		}
		groups.set(old, members);
	}
	const next: Record<string, CalendarSketch> = {};
	for (const [name, members] of groups) next[hashId(name)] = sketch(members);
	for (const [key, before] of Object.entries(prior)) {
		if (Object.hasOwn(next, key)) continue;
		const missed = before.missed + Number(complete);
		if (missed < 5) next[key] = { ...before, missed };
	}
	return next;
}

interface PlacedEvent {
	/** The id that versions before `placed` gave this event. */
	formerId: string;
	record: IcsEventOut;
	/** Identifies the event, or the changed occurrence, in its calendar. */
	slot: string;
}

/**
 * True when `a` holds an older revision of an event than `b`. The event's own
 * revision decides; when both files hold the same one, or do not say, the file
 * that was written last is newer. The number in a file name says nothing: a
 * browser uses a free name again.
 */
function isOlderDownload(
	a: CalendarSource,
	b: CalendarSource,
	uid: string | undefined,
): boolean {
	const [ours, theirs] = [a, b].map(({ parsed }) =>
		parsed.events.find((event) => event.uid === uid && !event.recurrence),
	);
	for (const key of ["sequence", "last_modified"] as const) {
		const [mine, other] = [ours?.[key], theirs?.[key]];
		if (mine !== undefined && other !== undefined && mine !== other)
			return mine < other;
	}
	return (a.modified ?? 0) < (b.modified ?? 0);
}

/** The events of every source. The newest download of a calendar decides about
 *  an event; an older download adds only the events that the newest lacks. */
function placeEvents(sources: readonly CalendarSource[]): {
	events: PlacedEvent[];
	/** Older copies of an event that a newer download also has. */
	outdated: PlacedEvent[];
	/** Former ids of events that have no record now. */
	unread: string[];
	unreadable: number;
} {
	const events: PlacedEvent[] = [];
	const outdated: PlacedEvent[] = [];
	const unread: string[] = [];
	let unreadable = 0;
	const newest = new Map<string, CalendarSource>();
	for (const source of sources) {
		// Subscriptions share a calendar name by host, not by calendar.
		if (source.modified === null) continue;
		for (const uid of new Set(source.parsed.events.map((event) => event.uid))) {
			const key = JSON.stringify([source.calendar, uid]);
			const other = newest.get(key);
			if (!(other && isOlderDownload(source, other, uid)))
				newest.set(key, source);
		}
	}
	for (const source of sources) {
		const { calendar, name, parsed } = source;
		const older: PlacedEvent[] = [];
		for (const event of parsed.events) {
			const record = buildEventRecord(event, calendar, parsed.zones);
			const formerId = hashId(`${name}|${event.last_uid}|${event.start}`);
			if (!record) {
				unreadable += 1;
				unread.push(formerId);
				continue;
			}
			const isOutdated =
				source.modified !== null &&
				newest.get(JSON.stringify([calendar, event.uid])) !== source;
			(isOutdated ? older : events).push({
				record,
				formerId,
				slot: hashId(
					JSON.stringify([calendar, record.uid, record.recurrence_id]),
				),
			});
		}
		const shared = sharedSlots(older);
		// Such an event has no slot of its own, so its old record stays.
		outdated.push(
			...older.map((event) =>
				shared.has(event.slot) ? { ...event, slot: "" } : event,
			),
		);
	}
	return { events, outdated, unread, unreadable };
}

/** The slots that a calendar gives to several events. Such a UID does not
 *  identify one of them. */
function sharedSlots(events: readonly PlacedEvent[]): ReadonlySet<string> {
	const ids = new Map<string, string>();
	const shared = new Set<string>();
	for (const { record, slot } of events) {
		if ((ids.get(slot) ?? record.id) !== record.id) shared.add(slot);
		ids.set(slot, record.id);
	}
	return shared;
}

/**
 * The records of earlier versions, each with the records that replace it.
 *
 * The rule: a stored id may be deleted only when EVERY old event that had this
 * id is replaced. Earlier versions gave one id to several events (a series and
 * its changed week, or two events with one UID, at the same start), and only
 * the last of them is stored. So every old event must reach this function,
 * also one that has no replacement: that one keeps the id.
 */
function formerRecords(
	events: readonly PlacedEvent[],
	outdated: readonly PlacedEvent[],
	unread: readonly string[],
	shared: ReadonlySet<string>,
): NonNullable<NonNullable<IcalState["events"]>["replacing"]> {
	const newest = new Map(events.map(({ record, slot }) => [slot, record.id]));
	const former = new Map<string, [start: string, by: string[]]>();
	const stays = new Set<string>(unread);
	const add = (id: string, start: string, by: string): void => {
		const [, others] = former.get(id) ?? [start, []];
		former.set(id, [start, [...new Set([...others, by])]]);
	};
	for (const { formerId, record } of events)
		add(formerId, record.start, record.id);
	for (const { formerId, record, slot } of outdated) {
		const id = newest.get(slot);
		if (id && !shared.has(slot)) add(formerId, record.start, id);
		else stays.add(formerId);
	}
	for (const id of stays) former.delete(id);
	return Object.fromEntries(former);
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
	async collect({
		state,
		emit,
		emitRecord,
		isRecordSelected,
		conditionalRecords,
		progress,
		requested,
	}) {
		const dir =
			process.env.ICAL_IMPORT_DIR || join(homedir(), ".pdpp/imports/ical");
		const subscriptionUrls = readSubscriptionUrls();

		const localSources = await loadLocalSources(dir, emit);
		const remoteSources = await loadSubscriptionSources(subscriptionUrls, emit);
		const incomplete = localSources.incomplete || remoteSources.incomplete;
		const position = (state as IcalState).events;

		if (!(localSources.sources.length || remoteSources.sources.length)) {
			if (incomplete) return;
			if (localSources.listed && position?.calendarDigests) {
				// A successfully listed empty directory is evidence about sketch
				// retention only. It never removes a stored event or its placement.
				const calendarDigests = matchCalendars(
					[], { ...position.calendars }, position, true, new Set(),
				);
				await progress("No local calendar files found; stored events stay.", {
					stream: "events",
				});
				await emit({
					type: "STATE",
					stream: "events",
					cursor: { ...position, calendarDigests },
				});
				return;
			}
			await emit({
				type: "SKIP_RESULT",
				stream: "events",
				reason: "no_calendar_sources",
				message: `no .ics files in ${dir} and no ICAL_SUBSCRIPTION_URL set`,
			});
			return;
		}

		const isSelected = (data: { id: string; start: string }): boolean =>
			isRecordSelected?.("events", data) ?? true;
		const replacements = trackReplacements(
			{ emitRecord, isRecordSelected, conditionalRecords },
			validateRecord,
			"events",
		);
		const calendars = { ...position?.calendars };
		await progress("Reading calendars", { stream: "events" });
		const localCalendars = assignCalendars(localSources.sources, calendars);
		const calendarDigests = matchCalendars(
			localCalendars, calendars, position,
			localSources.listed === true && !incomplete && !localCalendars.some(({ parsed }) => parsed.incomplete),
			new Set(remoteSources.sources.map(({ name }) => name)),
		);
		const sources = [
			...localCalendars,
			...remoteSources.sources.map((source) => ({
				name: source.name,
				modified: null,
				calendar: source.name,
				parsed: parseIcsWithStatus(source.text, source.name),
			})),
		];
		const { events, outdated, unread, unreadable } = placeEvents(sources);

		// The id contains the start, but an event that moves keeps the id under
		// which it is stored. Its record then changes in place, also in a run that
		// cannot save its position. An event that is only missing stays: a file or
		// feed may hold just a part of the calendar.
		const shared = sharedSlots(events);
		const placed = { ...position?.placed };
		let kept = 0;
		for (const { record, slot } of events) {
			const before = placed[slot];
			if (shared.has(slot)) {
				delete placed[slot];
				continue;
			}
			if (before) {
				const [id, start] = before;
				record.id = id;
				// It moved to a time that this sync may not send. The record stays as
				// it is, and the next sync without the limit corrects it.
				if (
					record.start !== start &&
					isSelected({ id, start }) &&
					!isSelected({ ...record })
				) {
					kept += 1;
					continue;
				}
			}
			placed[slot] = [record.id, record.start];
		}

		// Earlier versions stored an event of every download, some under a wrong
		// id. Each of those records goes once its own event is sent under its one id.
		const current = new Set(events.map(({ record }) => record.id));
		const replacing = position?.placed
			? { ...position.replacing }
			: formerRecords(events, outdated, unread, shared);
		for (const id of current) delete replacing[id];
		const awaited = new Set(Object.values(replacing).flatMap(([, by]) => by));

		// Re-read the entire input so a later-added older event is not skipped.
		let latest = position?.latest_start;
		for (const { record } of events) {
			latest = advanceCursor(latest, record.start);
			// Its old record stays, and the message below says so. The runtime would
			// report it with a skip that holds the position, and with it the list of
			// the records that wait. Without a position there may be no old record.
			if (
				position &&
				awaited.has(record.id) &&
				!validateRecord("events", { ...record }).ok
			)
				continue;
			await replacements.emitRecord({ ...record });
		}

		for (const [id, [start, by]] of Object.entries(replacing)) {
			if (await replacements.replace({ id, start, replaced: true }, by))
				delete replacing[id];
			else if (position && by.every((next) => current.has(next))) kept += 1;
		}
		// Not a SKIP_RESULT: that would hold the position, which remembers them.
		if (kept > 0) {
			await progress(
				`${kept} calendar event(s) keep their old entry until the new one can be stored.`,
				{ stream: "events" },
			);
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
		// Not a SKIP_RESULT: DataConnect saves no position for a stream that sent
		// one. These events can stay as they are for ever, and without a position
		// each move of another event would leave a copy at its old time.
		if (unreadable > 0) {
			await progress(
				`Left out ${unreadable} calendar event(s) with no UID or usable start time.`,
				{ stream: "events" },
			);
		}
		// A date limit compares instants, so it leaves out a time without a zone.
		const zoneless = requested.get("events")?.time_range
			? events.filter(({ record }) => isLocalTime(record.start)).length
			: 0;
		if (zoneless > 0) {
			await progress(
				`Left out ${zoneless} calendar event(s): their time zone is not known, so they cannot be compared with the date limit.`,
				{ stream: "events" },
			);
		}

		if (incomplete || malformedEvents) return;
		await emit({
			type: "STATE",
			stream: "events",
			cursor: {
				latest_start: latest,
				placed,
				calendars,
				calendarDigests,
				...(Object.keys(replacing).length > 0 && { replacing }),
			},
		});
	},
});
