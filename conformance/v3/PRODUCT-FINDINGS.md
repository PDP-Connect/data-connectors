# Connector findings from the conformance kit review

Notes for the connector owners. The kit does not fix connector code; these are defects the kit review found in `connectors/ical` at the time of writing. Line numbers are for this branch.

## 1. `start` and `end` are not always RFC 3339 date-time

- `connectors/ical/manifest.json:70-74` declares `start` as `"type": "string", "format": "date-time"`. `manifest.json:78-80` declares `end` as `["string", "null"]` with no format, so the two times disagree.
- `connectors/ical/parsers.ts:76` builds the value: `` `${date}T${time}${isDateOnly || raw.endsWith("Z") ? "Z" : ""}` ``. Callers: `parsers.ts:181` (DTSTART) and `parsers.ts:189` (DTEND).
- A zoned time (`DTSTART;TZID=America/Chicago:20240612T090000`) becomes `2024-06-12T09:00:00` with no offset; the zone goes to `start_tzid` (`parsers.ts:182-185`). RFC 3339 date-time requires an offset, so this value fails `format: date-time`. A floating time (no TZID, no `Z`) has the same shape.
- An all-day date (`DTSTART;VALUE=DATE:20240622`) becomes `2024-06-22T00:00:00Z`: valid syntax, but it claims UTC midnight for a date that has no time zone.
- `connectors/ical/schemas.ts:42` (`/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/`) accepts the offset-less form, and `schemas.ts:18-22` says so on purpose, so the connector's own tests do not catch the mismatch with the manifest.
- The kit fixture `conformance/v3/fixtures/ical-basic/calendar.ics` has one event of each kind (UTC, zoned, zoned override, all-day).

## 2. Lexical cursor comparison

- `connectors/ical/parsers.ts:318-323` `advanceCursor` keeps `next` when `next > prev` as strings. `parsers.ts:311-316` `isBeforeCursor` compares the same way.
- Call site: `connectors/ical/index.ts:142` `cursor.latest = advanceCursor(cursor.latest, rec.start);`.
- Strings of different shapes do not sort by instant: `2024-06-12T09:00:00` (Chicago, 14:00Z) sorts below `2024-06-12T13:00:00Z`, and a `...00.000Z` value from the fallback at `parsers.ts:85` sorts below `...00Z` for the same instant.
- Impact today: the stream is `"incremental": false` (`manifest.json:112`), `isBeforeCursor` is not used by `index.ts`, and `index.ts:143` re-reads all input, so no record is skipped. The stored `latest_start` value can be wrong.

## 3. Unstable primary key

- `connectors/ical/manifest.json:105` `"primary_key": ["id"]`.
- `connectors/ical/parsers.ts:293` `` id: hashId(`${calendarName}|${event.uid}|${event.start}`) ``. `index.ts:144` notes that "a moved start still has a new ID".
- Moving an event (new DTSTART) mints a new id and leaves the old record; renaming the calendar file or host changes `calendar_name` and with it every id; any change to the `start` string format changes every id.
- `RECURRENCE-ID` is not parsed (`parsers.ts:207-208`, `default: return;`), so an override is a separate record with the master's UID and nothing links it to the occurrence it replaces. An override that keeps the master's DTSTART gets the same id as the master in the same run.

## 4. Manifest and emitted shape

The 15 declared `events` fields and the 15 fields `buildEventRecord` emits (`parsers.ts:292-308`) are the same set, and `required: ["id", "uid", "start"]` (`manifest.json:103`) is enforced at `parsers.ts:289`. The schema is looser than what is emitted:

- `attendees` is `{"type": "array"}` with no `items` (`manifest.json:90-92`); the code emits objects `{email, name, role}`.
- `end` has no `format` while `start` has `date-time` (item 1).
- `calendar_name` is declared nullable but is always a string (`parsers.ts:294`).
- `RECURRENCE-ID`, `DTSTAMP`, `SEQUENCE`, the organizer's `CN` and attendees' `PARTSTAT` are read from the feed but not emitted.
