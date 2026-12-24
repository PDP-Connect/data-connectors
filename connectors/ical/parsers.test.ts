// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
	ALL_DAY_ICS,
	BASIC_ICS,
	FOLDED_ICS,
	MISSING_UID_ICS,
} from "./__fixtures__/basic.ts";
import {
	advanceCursor,
	applyIcsProperty,
	buildEventRecord,
	hashId,
	isBeforeCursor,
	parseIcs,
	parseIcsDate,
	parseIcsLine,
	parseIcsWithStatus,
	subscriptionAddress,
	unescapeIcsText,
	unfoldIcal,
} from "./parsers.ts";
import { eventsSchema } from "./schemas.ts";
import type { IcsEvent } from "./types.ts";

test("an event with no start date is counted as unreadable", async () => {
	const dir = await mkdtemp(join(tmpdir(), "ical-unreadable-"));
	try {
		const valid =
			"BEGIN:VEVENT\nUID:valid\nDTSTART:20260102T100000Z\nEND:VEVENT";
		const malformed = "BEGIN:VEVENT\nUID:missing-start\nEND:VEVENT";
		const calendar = join(dir, "test.ics");
		for (const mixed of [true, false]) {
			await writeFile(
				calendar,
				[
					"BEGIN:VCALENDAR",
					valid,
					...(mixed ? [malformed] : []),
					"END:VCALENDAR",
				].join("\n"),
			);
			const child = spawnSync(
				process.execPath,
				[
					"--import",
					"tsx",
					fileURLToPath(new URL("./index.ts", import.meta.url)),
				],
				{
					encoding: "utf8",
					env: {
						...process.env,
						ICAL_IMPORT_DIR: dir,
						ICAL_SUBSCRIPTION_URL: "",
					},
					input:
						JSON.stringify({
							type: "START",
							scope: { streams: [{ name: "events" }] },
							state: {},
						}) + "\n",
					timeout: 10_000,
				},
			);
			assert.ifError(child.error);
			assert.equal(child.status, 0, child.stderr);
			const messages = child.stdout
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			assert.equal(
				messages.filter((m) => m.type === "RECORD" && m.stream === "events")
					.length,
				1,
			);
			const skip = messages.findIndex(
				(m) => m.type === "SKIP_RESULT" && m.stream === "events",
			);
			if (mixed) {
				assert.ok(skip >= 0);
				assert.ok(messages.every((m) => m.type !== "STATE"));
				assert.equal(messages[skip].reason, "invalid_record");
				assert.match(messages[skip].message, /1 unreadable calendar event/);
			} else {
				assert.equal(skip, -1);
			}
		}
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

// ─── parseIcsDate ───────────────────────────────────────────────────────

test("parseIcsDate: UTC datetime → ISO Z", () => {
	assert.equal(parseIcsDate("20240605T130000Z", false), "2024-06-05T13:00:00Z");
});

test("parseIcsDate: local datetime → ISO without offset", () => {
	assert.equal(parseIcsDate("20240605T130000", false), "2024-06-05T13:00:00");
});

test("parseIcsDate: date-only → midnight UTC", () => {
	assert.equal(parseIcsDate("20240704", true), "2024-07-04T00:00:00Z");
});

test("parseIcsDate rejects impossible date-only values", () => {
	for (const raw of [
		"2024",
		"202402300",
		"2024-6-5",
		"abcdefgh",
		"20240230",
		"20230229",
		"20240001",
		"20241301",
		"20240600",
		"20240431",
		"19000229",
	]) {
		assert.equal(parseIcsDate(raw, true), null, raw);
	}
	assert.equal(parseIcsDate("20240605", true), "2024-06-05T00:00:00Z");
	assert.equal(parseIcsDate("20240229", true), "2024-02-29T00:00:00Z");
	assert.equal(parseIcsDate("20000229", true), "2000-02-29T00:00:00Z");
	assert.equal(parseIcsDate("00960229", true), "0096-02-29T00:00:00Z");
});

test("parseIcsDate: falls back to Date parser for RFC-like strings", () => {
	const got = parseIcsDate("Wed, 05 Jun 2024 13:00:00 GMT", false);
	assert.equal(got, "2024-06-05T13:00:00.000Z");
});

test("parseIcsDate: undefined → null", () => {
	assert.equal(parseIcsDate(undefined, false), null);
});

test("parseIcsDate: garbage → null", () => {
	assert.equal(parseIcsDate("not-a-date", false), null);
});

// ─── unescapeIcsText ────────────────────────────────────────────────────

test("unescapeIcsText: \\n → newline, \\, → comma", () => {
	assert.equal(unescapeIcsText("line1\\nline2\\, end"), "line1\nline2, end");
});

test("parseIcs: decodes escaped event text in a synthetic calendar", () => {
	const [event] = parseIcs(
		[
			"BEGIN:VEVENT",
			String.raw`SUMMARY:Demo\; review`,
			String.raw`DESCRIPTION:First line\NSecond line with a literal \\n`,
			String.raw`LOCATION:Sample Room\, Level 2`,
			"END:VEVENT",
		].join("\r\n"),
		"Synthetic calendar",
	);
	assert.ok(event);
	assert.equal(event.summary, "Demo; review");
	assert.equal(event.description, "First line\nSecond line with a literal \\n");
	assert.equal(event.location, "Sample Room, Level 2");
});

// ─── unfoldIcal ─────────────────────────────────────────────────────────

test("unfoldIcal: collapses CRLF+space continuation into single line (fold char dropped)", () => {
	// Per RFC 5545 fold semantics: the single whitespace indent after CRLF is
	// itself part of the fold marker, so real calendars intentionally put a
	// trailing space at the break-point when they need one in the final text.
	const folded = "SUMMARY:A very\r\n long title";
	assert.equal(unfoldIcal(folded), "SUMMARY:A verylong title");
});

test("unfoldIcal: CRLF+tab also collapses (only the fold char is dropped)", () => {
	// The regex strips "\r\n" plus exactly one whitespace char — matches
	// RFC 5545's single-character continuation marker.
	const folded = "SUMMARY:A very\r\n\tlong title";
	assert.equal(unfoldIcal(folded), "SUMMARY:A verylong title");
});

// ─── parseIcsLine ───────────────────────────────────────────────────────

test("parseIcsLine: SUMMARY:Hello → name/value", () => {
	const got = parseIcsLine("SUMMARY:Hello");
	assert.ok(got);
	assert.equal(got.name, "SUMMARY");
	assert.equal(got.value, "Hello");
	assert.equal(got.isDateOnly, false);
});

test("parseIcsLine: DTSTART;VALUE=DATE:20240605 → isDateOnly true", () => {
	const got = parseIcsLine("DTSTART;VALUE=DATE:20240605");
	assert.ok(got);
	assert.equal(got.name, "DTSTART");
	assert.equal(got.value, "20240605");
	assert.equal(got.isDateOnly, true);
});

test("parseIcsLine: ORGANIZER;CN=Boss:mailto:boss@x.com → params.CN preserved", () => {
	const got = parseIcsLine("ORGANIZER;CN=Boss:mailto:boss@x.com");
	assert.ok(got);
	assert.equal(got.params.CN, "Boss");
	assert.equal(got.value, "mailto:boss@x.com");
});

test("parseIcs preserves an attendee with delimiters inside a quoted common name", () => {
	const source = [
		"BEGIN:VCALENDAR",
		"BEGIN:VEVENT",
		"UID:fixture",
		'ATTENDEE;CN="Example: Planning; Group=West";ROLE=REQ-PARTICIPANT:mailto:fixture@example.invalid',
		"END:VEVENT",
		"END:VCALENDAR",
	].join("\r\n");
	const [event] = parseIcs(source, "Fixture Calendar");
	assert.deepEqual(event?.attendees, [
		{
			email: "fixture@example.invalid",
			name: "Example: Planning; Group=West",
			role: "REQ-PARTICIPANT",
		},
	]);
});

test("parseIcsLine: line without ':' → null", () => {
	assert.equal(parseIcsLine("BEGIN_NOT_A_PROPERTY"), null);
});

test("parseIcsLine: uppercases property name (case-insensitive RFC rule)", () => {
	const got = parseIcsLine("summary:hi");
	assert.ok(got);
	assert.equal(got.name, "SUMMARY");
});

// ─── applyIcsProperty ───────────────────────────────────────────────────

function emptyEvent(): IcsEvent {
	return { calendar_name: "cal", attendees: [] };
}

test("applyIcsProperty: UID sets uid", () => {
	const e = emptyEvent();
	const line = parseIcsLine("UID:abc-1");
	assert.ok(line);
	applyIcsProperty(e, line);
	assert.equal(e.uid, "abc-1");
});

test("applyIcsProperty: DTSTART with VALUE=DATE sets all_day + date-only start", () => {
	const e = emptyEvent();
	const line = parseIcsLine("DTSTART;VALUE=DATE:20240704");
	assert.ok(line);
	applyIcsProperty(e, line);
	assert.equal(e.all_day, true);
	assert.equal(e.start, "2024-07-04T00:00:00Z");
});

test("applyIcsProperty: SUMMARY unescapes \\n/\\,", () => {
	const e = emptyEvent();
	const line = parseIcsLine("SUMMARY:hi\\, there\\nfriend");
	assert.ok(line);
	applyIcsProperty(e, line);
	assert.equal(e.summary, "hi, there\nfriend");
});

test("applyIcsProperty: ORGANIZER extracts email from mailto:", () => {
	const e = emptyEvent();
	const line = parseIcsLine("ORGANIZER;CN=Boss:mailto:boss@x.com");
	assert.ok(line);
	applyIcsProperty(e, line);
	assert.equal(e.organizer_email, "boss@x.com");
});

test("applyIcsProperty: ATTENDEE appends with CN/ROLE", () => {
	const e = emptyEvent();
	const line = parseIcsLine(
		"ATTENDEE;CN=Alice;ROLE=REQ-PARTICIPANT:mailto:alice@x.com",
	);
	assert.ok(line);
	applyIcsProperty(e, line);
	assert.equal(e.attendees.length, 1);
	assert.deepEqual(e.attendees[0], {
		email: "alice@x.com",
		name: "Alice",
		role: "REQ-PARTICIPANT",
	});
});

test("applyIcsProperty: unknown property is a no-op", () => {
	const e = emptyEvent();
	const line = parseIcsLine("X-WR-CALNAME:Personal");
	assert.ok(line);
	applyIcsProperty(e, line);
	assert.equal(e.summary, undefined);
	assert.equal(e.attendees.length, 0);
});

// ─── parseIcs (integration, still pure) ────────────────────────────────

test("parseIcs: BASIC_ICS → 2 events with attendees on the second", () => {
	const events = parseIcs(BASIC_ICS, "work");
	assert.equal(events.length, 2);
	const [first, second] = events;
	assert.ok(first && second);
	assert.equal(first.uid, "event-1@example.com");
	assert.equal(first.summary, "Team standup");
	assert.equal(first.description, "Daily sync, dial-in via Meet");
	assert.equal(first.location, "Remote");
	assert.equal(first.start, "2024-06-05T13:00:00Z");
	assert.equal(first.end, "2024-06-05T14:00:00Z");
	assert.equal(first.status, "CONFIRMED");
	assert.equal(second.uid, "event-2@example.com");
	assert.equal(second.organizer_email, "boss@example.com");
	assert.equal(second.attendees.length, 2);
	assert.equal(second.rrule, "FREQ=WEEKLY;BYDAY=MO");
});

test("parseIcs: ALL_DAY_ICS → all_day=true and date-only start", () => {
	const events = parseIcs(ALL_DAY_ICS, "holidays");
	assert.equal(events.length, 1);
	const [e] = events;
	assert.ok(e);
	assert.equal(e.all_day, true);
	assert.equal(e.start, "2024-07-04T00:00:00Z");
});

test("parseIcs: FOLDED_ICS → continuation line unfolded into SUMMARY", () => {
	const events = parseIcs(FOLDED_ICS, "cal");
	assert.equal(events.length, 1);
	const [e] = events;
	assert.ok(e);
	assert.equal(
		e.summary,
		"A very long meeting title thatwraps across two lines",
	);
});

test("parseIcs: MISSING_UID_ICS parses but uid is undefined", () => {
	const events = parseIcs(MISSING_UID_ICS, "cal");
	assert.equal(events.length, 1);
	assert.equal(events[0]?.uid, undefined);
});

// ─── buildEventRecord ───────────────────────────────────────────────────

test("buildEventRecord: populated event → full record", () => {
	const [first] = parseIcs(BASIC_ICS, "work");
	assert.ok(first);
	const rec = buildEventRecord(first, "work");
	assert.ok(rec);
	assert.equal(rec.calendar_name, "work");
	assert.equal(rec.uid, "event-1@example.com");
	assert.equal(rec.start, "2024-06-05T13:00:00Z");
	assert.equal(rec.end, "2024-06-05T14:00:00Z");
	assert.equal(rec.all_day, false);
	assert.equal(rec.status, "CONFIRMED");
	assert.match(rec.id, /^[0-9a-f]{24}$/);
});

test("buildEventRecord: missing UID → null (skip)", () => {
	const [e] = parseIcs(MISSING_UID_ICS, "cal");
	assert.ok(e);
	assert.equal(buildEventRecord(e, "cal"), null);
});

test("buildEventRecord: same calendar+uid+start → stable id", () => {
	const [e] = parseIcs(BASIC_ICS, "work");
	assert.ok(e);
	const a = buildEventRecord(e, "work");
	const b = buildEventRecord(e, "work");
	assert.ok(a && b);
	assert.equal(a.id, b.id);
});

// ─── Cursor helpers ─────────────────────────────────────────────────────

test("isBeforeCursor: no cursor → false (keep)", () => {
	assert.equal(isBeforeCursor("2024-06-05T13:00:00Z", undefined), false);
});

test("isBeforeCursor: equal → true (skip already-emitted)", () => {
	assert.equal(
		isBeforeCursor("2024-06-05T13:00:00Z", "2024-06-05T13:00:00Z"),
		true,
	);
});

test("isBeforeCursor: strictly after → false (keep)", () => {
	assert.equal(
		isBeforeCursor("2024-06-06T13:00:00Z", "2024-06-05T13:00:00Z"),
		false,
	);
});

test("advanceCursor: monotonic max", () => {
	assert.equal(
		advanceCursor(undefined, "2024-06-05T13:00:00Z"),
		"2024-06-05T13:00:00Z",
	);
	assert.equal(
		advanceCursor("2024-06-05T13:00:00Z", "2024-06-06T13:00:00Z"),
		"2024-06-06T13:00:00Z",
	);
	assert.equal(
		advanceCursor("2024-06-06T13:00:00Z", "2024-06-05T13:00:00Z"),
		"2024-06-06T13:00:00Z",
	);
});

// ─── hashId ─────────────────────────────────────────────────────────────

test("hashId: deterministic 24-char hex", () => {
	const id = hashId("a|b|c");
	assert.match(id, /^[0-9a-f]{24}$/);
	assert.equal(id, hashId("a|b|c"));
	assert.notEqual(id, hashId("a|b|d"));
});

// ─── Partial and malformed calendar input ───────────────────────────────

test("parseIcs: a truncated trailing event does not erase a completed event", () => {
	const source = [
		"BEGIN:VCALENDAR",
		"BEGIN:VEVENT",
		"UID:complete-event",
		"DTSTART:20260110T090000Z",
		"END:VEVENT",
		"BEGIN:VEVENT",
		"UID:unfinished-event",
		"DTSTART:20260111T090000Z",
	].join("\n");

	assert.deepEqual(
		parseIcs(source, "Fixture calendar").map((event) => event.uid),
		["complete-event"],
	);
});

test("buildEventRecord: malformed start skips only the affected event", () => {
	const calendar = "Fixture calendar";
	const source = [
		"BEGIN:VEVENT",
		"UID:bad-start",
		"DTSTART:not-a-date",
		"END:VEVENT",
		"BEGIN:VEVENT",
		"UID:good-start",
		"DTSTART:20260110T090000Z",
		"END:VEVENT",
	].join("\n");

	const records = parseIcs(source, calendar).map((event) =>
		buildEventRecord(event, calendar),
	);
	assert.equal(records[0], null);
	assert.equal(records[1]?.uid, "good-start");
	assert.equal(records[1]?.start, "2026-01-10T09:00:00Z");
});

test("buildEventRecord: invalid optional end and attendee do not discard the event", () => {
	const calendar = "Fixture calendar";
	const source = [
		"BEGIN:VEVENT",
		"UID:optional-fields",
		"DTSTART:20260110T090000Z",
		"DTEND:not-a-date",
		"ATTENDEE;CN=Missing address:urn:example:none",
		"ATTENDEE;CN=Fictional attendee:mailto:fictional@example.test",
		"END:VEVENT",
	].join("\n");

	const [event] = parseIcs(source, calendar);
	assert.ok(event);
	const record = buildEventRecord(event, calendar);
	assert.ok(record);
	assert.equal(record.end, null);
	assert.deepEqual(
		record.attendees.map((attendee) => attendee.email),
		["fictional@example.test"],
	);
});

test("buildEventRecord: TZID gives the instant and stays; the id uses the start as written", () => {
	const cases = [
		{
			lines: [
				"DTSTART;TZID=America/Chicago:20260105T090000",
				"DTEND;TZID=America/New_York:20260105T110000",
			],
			start: "2026-01-05T15:00:00Z",
			written: "2026-01-05T09:00:00",
			start_tzid: "America/Chicago",
			end: "2026-01-05T16:00:00Z",
			end_tzid: "America/New_York",
		},
		{
			lines: ["DTSTART:20260105T090000", "DTEND:20260105T100000"],
			start: "2026-01-05T09:00:00",
			start_tzid: null,
			end: "2026-01-05T10:00:00",
			end_tzid: null,
		},
		{
			lines: ["DTSTART:20260105T090000Z", "DTEND:20260105T100000Z"],
			start: "2026-01-05T09:00:00Z",
			start_tzid: null,
			end: "2026-01-05T10:00:00Z",
			end_tzid: null,
		},
		{
			lines: ["DTSTART;VALUE=DATE:20260105", "DTEND;VALUE=DATE:20260106"],
			start: "2026-01-05T00:00:00Z",
			start_tzid: null,
			end: "2026-01-06T00:00:00Z",
			end_tzid: null,
		},
	];
	for (const c of cases) {
		const [event] = parseIcs(
			["BEGIN:VEVENT", "UID:tzid-fixture", ...c.lines, "END:VEVENT"].join(
				"\r\n",
			),
			"cal",
		);
		assert.ok(event);
		const rec = buildEventRecord(event, "cal");
		assert.ok(rec);
		assert.equal(rec.start, c.start);
		assert.equal(rec.end, c.end);
		assert.equal(rec.start_tzid, c.start_tzid);
		assert.equal(rec.end_tzid, c.end_tzid);
		assert.equal(rec.id, hashId(`cal|tzid-fixture|${c.written ?? c.start}`));
		assert.ok(eventsSchema.safeParse(rec).success);
	}
});

// ─── Reminders, zones, series and durations ─────────────────────────────

function recordsOf(...lines: string[]) {
	const parsed = parseIcsWithStatus(
		["BEGIN:VCALENDAR", ...lines, "END:VCALENDAR"].join("\r\n"),
		"cal",
	);
	const records = parsed.events.map((event) => {
		const record = buildEventRecord(event, "cal", parsed.zones);
		assert.ok(record);
		assert.ok(eventsSchema.safeParse(record).success);
		return record;
	});
	return { incomplete: parsed.incomplete, records };
}

function vevent(...lines: string[]): string[] {
	return ["BEGIN:VEVENT", "UID:event-1", ...lines, "END:VEVENT"];
}

const OUTLOOK_ZONE = [
	"BEGIN:VTIMEZONE",
	"TZID:Central Standard Time",
	"BEGIN:STANDARD",
	"DTSTART:16010101T020000",
	"TZOFFSETFROM:-0500",
	"TZOFFSETTO:-0600",
	"RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=1SU;BYMONTH=11",
	"END:STANDARD",
	"BEGIN:DAYLIGHT",
	"DTSTART:16010101T020000",
	"TZOFFSETFROM:-0600",
	"TZOFFSETTO:-0500",
	"RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=2SU;BYMONTH=3",
	"END:DAYLIGHT",
	"END:VTIMEZONE",
];

test("a reminder inside an event does not change the event", () => {
	const { incomplete, records } = recordsOf(
		...vevent(
			"DTSTART:20270105T150000Z",
			"SUMMARY:Dentist",
			"DESCRIPTION:Bring the insurance card",
			"BEGIN:VALARM",
			"ACTION:EMAIL",
			"UID:alarm-1",
			"SUMMARY:Alarm notification",
			"DESCRIPTION:This is an event reminder",
			"DURATION:PT5M",
			"ATTENDEE:mailto:reminder@example.test",
			"END:VALARM",
			"LOCATION:Main Street",
		),
	);
	assert.equal(incomplete, false);
	assert.equal(records[0]?.uid, "event-1");
	assert.equal(records[0]?.summary, "Dentist");
	assert.equal(records[0]?.description, "Bring the insurance card");
	assert.equal(records[0]?.location, "Main Street");
	assert.equal(records[0]?.end, null);
	assert.deepEqual(records[0]?.attendees, []);
});

test("a zone that only the calendar describes gives the instant, in winter and summer", () => {
	const startOf = (local: string) =>
		recordsOf(
			...vevent(`DTSTART;TZID=Central Standard Time:${local}`),
			...OUTLOOK_ZONE,
		).records[0]?.start;
	assert.equal(startOf("20270105T150000"), "2027-01-05T21:00:00Z");
	assert.equal(startOf("20270705T150000"), "2027-07-05T20:00:00Z");
	// Clocks change on 2027-03-14 and 2027-11-07 at 02:00.
	assert.equal(startOf("20270314T013000"), "2027-03-14T07:30:00Z");
	assert.equal(startOf("20270314T033000"), "2027-03-14T08:30:00Z");
	assert.equal(startOf("20271107T013000"), "2027-11-07T06:30:00Z");
	assert.equal(startOf("20271107T023000"), "2027-11-07T08:30:00Z");
});

test("a described zone agrees with the platform's zone on every hour of a year", () => {
	const local = (hour: number) =>
		new Date(Date.UTC(2027, 0, 1, 0, 30) + hour * 3_600_000)
			.toISOString()
			.slice(0, 19)
			.replace(/[-:]/g, "");
	const starts = (tzid: string) =>
		recordsOf(
			...OUTLOOK_ZONE,
			...Array.from({ length: 365 * 24 }, (_, hour) =>
				vevent(`DTSTART;TZID=${tzid}:${local(hour)}`),
			).flat(),
		).records.map(({ start }) => start);
	assert.deepEqual(starts("Central Standard Time"), starts("America/Chicago"));
});

test("a time without a usable zone stays a local time", () => {
	for (const line of [
		"DTSTART:20270105T150000",
		"DTSTART;TZID=Nowhere Time:20270105T150000",
	])
		assert.equal(
			recordsOf(...vevent(line)).records[0]?.start,
			"2027-01-05T15:00:00",
		);
});

test("a changed occurrence does not take the id of its series", () => {
	const { records } = recordsOf(
		...vevent(
			"DTSTART;TZID=America/Chicago:20270104T090000",
			"RRULE:FREQ=WEEKLY",
			"SUMMARY:Standup",
		),
		...vevent(
			"RECURRENCE-ID;TZID=America/Chicago:20270104T090000",
			"DTSTART;TZID=America/Chicago:20270104T090000",
			"SUMMARY:Kickoff",
		),
	);
	const [series, occurrence] = records;
	assert.notEqual(series?.id, occurrence?.id);
	assert.equal(series?.recurrence_id, null);
	assert.equal(series?.rrule, "FREQ=WEEKLY");
	assert.equal(occurrence?.recurrence_id, "2027-01-04T15:00:00Z");
	assert.equal(occurrence?.uid, series?.uid);
});

test("removed and added occurrences of a series are kept", () => {
	const { records } = recordsOf(
		...vevent(
			"DTSTART;TZID=America/Chicago:20270104T090000",
			"RRULE:FREQ=WEEKLY",
			"EXDATE;TZID=America/Chicago:20270111T090000,20270118T090000",
			"EXDATE:20270201T150000Z",
			"RDATE;VALUE=PERIOD:20270203T150000Z/PT1H",
		),
	);
	assert.deepEqual(records[0]?.excluded_dates, [
		"2027-01-11T15:00:00Z",
		"2027-01-18T15:00:00Z",
		"2027-02-01T15:00:00Z",
	]);
	assert.deepEqual(records[0]?.added_dates, ["2027-02-03T15:00:00Z"]);
});

test("a duration gives the end of an event", () => {
	for (const [start, duration, end] of [
		["DTSTART:20270105T150000Z", "PT1H", "2027-01-05T16:00:00Z"],
		["DTSTART:20270105T150000", "PT1H30M", "2027-01-05T16:30:00"],
		["DTSTART;VALUE=DATE:20270105", "P2D", "2027-01-07T00:00:00Z"],
		// A day over a clock change ends at the same local time; 24 hours do not.
		[
			"DTSTART;TZID=America/Chicago:20270313T090000",
			"P1D",
			"2027-03-14T14:00:00Z",
		],
		[
			"DTSTART;TZID=America/Chicago:20270313T090000",
			"PT24H",
			"2027-03-14T15:00:00Z",
		],
	]) {
		const { records } = recordsOf(
			...vevent(`DURATION:${duration}`, start ?? ""),
		);
		assert.equal(records[0]?.end, end);
	}
});

test("a webcal address is read over https", () => {
	assert.equal(
		subscriptionAddress("webcal://calendar.example.test/a.ics"),
		"https://calendar.example.test/a.ics",
	);
	assert.equal(
		subscriptionAddress("http://calendar.example.test/a.ics"),
		"http://calendar.example.test/a.ics",
	);
});
