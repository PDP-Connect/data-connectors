// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What a person keeps when the connector is updated from version 0.1.34 (main,
 * 1a98f14c). That version filled the store and saved the position; this one
 * runs every sync after it. All data is made up.
 *
 * The old version (connectors/ical/index.ts, the last lines of `collect`) saved
 * one field, `{ latest_start }`. It left the field out when no event had been
 * read. It saved nothing at all after a sync with an event without a UID or a
 * start, an unfinished event, or a file or subscription that did not answer.
 * It gave each event the id sha256("<file or host name>|<UID>|<start as
 * written>"), 24 hex digits (`buildEventRecord` in parsers.ts).
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
	connectorEntrypoint,
	packageRoot,
} from "../../packages/polyfill-connectors/src/connector-paths.ts";
import { hostStore } from "../../packages/polyfill-connectors/src/replace-records-test-helper.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";
import {
	HOSTS,
	type Host,
	type StreamFacts,
} from "../_conformance/host-model/hosts.ts";

type Row = Record<string, unknown>;

const manifest = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as { streams: StreamFacts[] };

const vevent = (uid: string, summary: string, ...lines: string[]): string =>
	[
		"BEGIN:VEVENT",
		`UID:${uid}`,
		`SUMMARY:${summary}`,
		...lines,
		"END:VEVENT",
	].join("\r\n");
const calendar = (...parts: string[]): string =>
	["BEGIN:VCALENDAR", "VERSION:2.0", ...parts, "END:VCALENDAR", ""].join(
		"\r\n",
	);

/** A record as the old version sent it. */
function oldRow(
	name: string,
	uid: string,
	start: string,
	summary: string | null,
	more: Row = {},
): Row {
	return {
		id: createHash("sha256")
			.update(`${name}|${uid}|${start}`)
			.digest("hex")
			.slice(0, 24),
		calendar_name: name,
		summary,
		description: null,
		location: null,
		start,
		start_tzid: null,
		end: null,
		end_tzid: null,
		all_day: false,
		organizer_email: null,
		attendees: [],
		rrule: null,
		status: null,
		uid,
		...more,
	};
}

interface Before {
	/** What the old version had saved, or undefined when it had saved nothing. */
	position: unknown;
	rows: readonly Row[];
	subscriptions?: string;
}

interface SyncOptions {
	since?: string;
}

/** A person's folder, and what their host kept from the old version. */
async function person(t: TestContext) {
	const dir = await mkdtemp(join(tmpdir(), "ical-update-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	let written = Date.parse("2026-12-01T00:00:00Z") / 1000;
	return {
		dir,
		/** Each file is newer than the one written before it. */
		async put(name: string, text: string): Promise<void> {
			written += 60;
			await writeFile(join(dir, name), text);
			await utimes(join(dir, name), written, written);
		},
		async updated(host: Host, before: Before) {
			let stored = new Map<string, Row>(
				before.rows.map((row) => [String(row.id), row]),
			);
			let position = before.position;
			return {
				ids: (): string[] => [...stored.keys()].sort(),
				position: (): unknown => position,
				/** One line for each stored event. */
				events: (): string[] =>
					[...stored.values()]
						.map(
							({ calendar_name, start, summary }) =>
								`${calendar_name}: ${summary} ${start}`,
						)
						.sort(),
				async sync({ since }: SyncOptions = {}) {
					const time_range = since ? { time_range: { since } } : {};
					const { code, messages } = await runConnectorProtocolSubprocess({
						cwd: packageRoot,
						entrypoint: connectorEntrypoint("ical"),
						env: {
							ICAL_IMPORT_DIR: dir,
							ICAL_SUBSCRIPTION_URL: before.subscriptions ?? "",
						},
						start: {
							type: "START",
							protocol_capabilities: ["CONDITIONAL_RECORDS"],
							scope: { streams: [{ name: "events", ...time_range }] },
							state: position === undefined ? {} : { events: position },
						},
					});
					assert.equal(code, 0);
					const decision = host.decide({
						messages,
						done: { status: "succeeded", threw: false },
						fullRefresh: false,
						knownGaps: [],
						manifest: manifest.streams,
						requested: new Map([["events", { name: "events", ...time_range }]]),
						withheldAtOrAfterUntil: new Set(),
					});
					assert.deepEqual(decision.replaced, []);
					if (decision.rows) stored = hostStore(messages, stored);
					const saves = decision.positions.includes("events");
					for (const message of messages)
						if (saves && message.type === "STATE") position = message.cursor;
					return {
						deleted: messages.flatMap((message) =>
							message.type === "RECORD" && message.op === "delete"
								? [String(message.key)]
								: [],
						),
						saves,
					};
				},
			};
		},
	};
}

/** The last two syncs of an unchanged source must be the same. */
async function assertSettled(
	me: Awaited<ReturnType<Awaited<ReturnType<typeof person>>["updated"]>>,
	options: SyncOptions = {},
): Promise<void> {
	const [ids, position] = [me.ids(), me.position()];
	const { deleted, saves } = await me.sync(options);
	assert.ok(saves, "the position is saved");
	assert.deepEqual(deleted, []);
	assert.deepEqual(me.ids(), ids);
	assert.deepEqual(me.position(), position);
}

const zoned = (summary: string, hour = "09"): string =>
	vevent(
		"zoned",
		summary,
		`DTSTART;TZID=America/Chicago:20270105T${hour}0000`,
		"DURATION:PT1H",
	);
const reminded = vevent(
	"reminded",
	"Reminded",
	"DTSTART:20270106T150000Z",
	"BEGIN:VALARM\r\nUID:alarm-1\r\nEND:VALARM",
);
const wholeDay = vevent("day", "Day", "DTSTART;VALUE=DATE:20270108");
const series = vevent(
	"series",
	"Series",
	"DTSTART:20270107T150000Z",
	"RRULE:FREQ=WEEKLY",
);
const movedWeek = vevent(
	"series",
	"Moved week",
	"RECURRENCE-ID:20270114T150000Z",
	"DTSTART:20270115T150000Z",
);
/** The old version kept only the last of two events with one UID and start. */
const renamedWeek = vevent(
	"series",
	"Renamed week",
	"RECURRENCE-ID:20270107T150000Z",
	"DTSTART:20270107T150000Z",
);

for (const host of HOSTS) {
	test(`every kind of event stays once after a finished sync of the old version, ${host.name}`, async (t) => {
		const folder = await person(t);
		await folder.put(
			"home.ics",
			calendar(
				zoned("Zoned"),
				reminded,
				wholeDay,
				series,
				movedWeek,
				renamedWeek,
			),
		);
		const rows = [
			oldRow("home", "zoned", "2027-01-05T09:00:00", "Zoned", {
				start_tzid: "America/Chicago",
			}),
			oldRow("home", "alarm-1", "2027-01-06T15:00:00Z", "Reminded"),
			oldRow("home", "day", "2027-01-08T00:00:00Z", "Day", { all_day: true }),
			oldRow("home", "series", "2027-01-15T15:00:00Z", "Moved week"),
			oldRow("home", "series", "2027-01-07T15:00:00Z", "Renamed week"),
		];
		const me = await folder.updated(host, {
			position: { latest_start: "2027-01-15T15:00:00Z" },
			rows,
		});
		// Changed, added and deleted between the last old and the first new sync.
		await folder.put(
			"home.ics",
			calendar(
				zoned("Zoned, changed"),
				reminded,
				series,
				movedWeek,
				renamedWeek,
				vevent("added", "Added", "DTSTART:20260301T150000Z"),
			),
		);
		assert.ok((await me.sync()).saves);
		const others = [
			// Deleted at the source: a file may hold only a part of a calendar.
			"home: Day 2027-01-08T00:00:00Z",
			"home: Moved week 2027-01-15T15:00:00Z",
			"home: Reminded 2027-01-06T15:00:00Z",
			"home: Renamed week 2027-01-07T15:00:00Z",
			"home: Series 2027-01-07T15:00:00Z",
		];
		assert.deepEqual(
			me.events(),
			[
				...others,
				"home: Added 2026-03-01T15:00:00Z",
				"home: Zoned, changed 2027-01-05T15:00:00Z",
			].sort(),
		);
		assert.ok(me.ids().includes(String(rows[0]?.id)), "a zone changes no id");
		// The next change moves an event: it keeps the id of the old version.
		await folder.put(
			"home.ics",
			calendar(
				zoned("Zoned, moved", "11"),
				reminded,
				series,
				movedWeek,
				renamedWeek,
				vevent("added", "Added", "DTSTART:20260301T150000Z"),
				vevent("late", "Late", "DTSTART:20250301T150000Z"),
			),
		);
		await me.sync();
		assert.deepEqual(
			me.events(),
			[
				...others,
				"home: Added 2026-03-01T15:00:00Z",
				"home: Late 2025-03-01T15:00:00Z",
				"home: Zoned, moved 2027-01-05T17:00:00Z",
			].sort(),
		);
		assert.ok(me.ids().includes(String(rows[0]?.id)));
		await assertSettled(me);
	});

	test(`two downloads of one calendar become one without a lost event, ${host.name}`, async (t) => {
		const folder = await person(t);
		const title = "X-WR-CALNAME:Home";
		const event = (uid: string, day: string, summary = uid): string =>
			vevent(uid, summary, `DTSTART:202701${day}T150000Z`);
		await folder.put(
			"basic.ics",
			calendar(title, event("both", "05"), event("only-first", "06")),
		);
		await folder.put(
			"basic (1).ics",
			calendar(title, event("both", "07"), event("only-second", "08")),
		);
		const me = await folder.updated(host, {
			position: { latest_start: "2027-01-08T15:00:00Z" },
			rows: [
				oldRow("basic (1)", "both", "2027-01-07T15:00:00Z", "both"),
				oldRow(
					"basic (1)",
					"only-second",
					"2027-01-08T15:00:00Z",
					"only-second",
				),
				oldRow("basic", "both", "2027-01-05T15:00:00Z", "both"),
				oldRow("basic", "only-first", "2027-01-06T15:00:00Z", "only-first"),
			],
		});
		await me.sync();
		const others = [
			"basic: both 2027-01-07T15:00:00Z",
			"basic: only-first 2027-01-06T15:00:00Z",
		];
		assert.deepEqual(me.events(), [
			...others,
			"basic: only-second 2027-01-08T15:00:00Z",
		]);
		await folder.put(
			"basic (2).ics",
			calendar(
				title,
				event("only-second", "08", "changed"),
				event("new", "09"),
			),
		);
		await me.sync();
		assert.deepEqual(
			me.events(),
			[
				...others,
				"basic: changed 2027-01-08T15:00:00Z",
				"basic: new 2027-01-09T15:00:00Z",
			].sort(),
		);
		await assertSettled(me);
	});

	test(`a store without a position, because one event had no UID, ${host.name}`, async (t) => {
		const folder = await person(t);
		const noUid = vevent("", "No UID", "DTSTART:20270104T150000Z");
		await folder.put(
			"home.ics",
			calendar(noUid, zoned("Zoned"), series, movedWeek),
		);
		const me = await folder.updated(host, {
			position: undefined,
			rows: [
				oldRow("home", "zoned", "2027-01-05T09:00:00", "Zoned", {
					start_tzid: "America/Chicago",
				}),
				oldRow("home", "series", "2027-01-07T15:00:00Z", "Series", {
					rrule: "FREQ=WEEKLY",
				}),
				oldRow("home", "series", "2027-01-15T15:00:00Z", "Moved week"),
			],
		});
		const others = [
			"home: Moved week 2027-01-15T15:00:00Z",
			"home: Series 2027-01-07T15:00:00Z",
		];
		assert.ok((await me.sync()).saves, "one bad event does not hold it");
		assert.deepEqual(me.events(), [
			...others,
			"home: Zoned 2027-01-05T15:00:00Z",
		]);
		await folder.put(
			"home.ics",
			calendar(
				noUid,
				zoned("Zoned, changed"),
				series,
				movedWeek,
				vevent("added", "Added", "DTSTART:20260301T150000Z"),
			),
		);
		await me.sync();
		assert.deepEqual(
			me.events(),
			[
				...others,
				"home: Added 2026-03-01T15:00:00Z",
				"home: Zoned, changed 2027-01-05T15:00:00Z",
			].sort(),
		);
		await assertSettled(me);
	});

	test(`a start date before and after the update, ${host.name}`, async (t) => {
		const folder = await person(t);
		const since = "2027-01-07T00:00:00Z";
		const early = vevent("early", "Early", "DTSTART:20270102T150000Z");
		// The old version left out a time with a zone: it could not compare it.
		const later = vevent(
			"later",
			"Later",
			"DTSTART;TZID=America/Chicago:20270109T090000",
		);
		await folder.put("home.ics", calendar(early, later, series, movedWeek));
		const me = await folder.updated(host, {
			position: { latest_start: "2027-01-15T15:00:00Z" },
			rows: [
				oldRow("home", "series", "2027-01-07T15:00:00Z", "Series", {
					rrule: "FREQ=WEEKLY",
				}),
				oldRow("home", "series", "2027-01-15T15:00:00Z", "Moved week"),
			],
		});
		await me.sync({ since });
		const inRange = [
			"home: Later 2027-01-09T15:00:00Z",
			"home: Moved week 2027-01-15T15:00:00Z",
			"home: Series 2027-01-07T15:00:00Z",
		];
		assert.deepEqual(me.events(), inRange);
		const added = vevent("added", "Added", "DTSTART:20270110T150000Z");
		await folder.put(
			"home.ics",
			calendar(early, later, series, movedWeek, added),
		);
		await me.sync({ since });
		const withAdded = ["home: Added 2027-01-10T15:00:00Z", ...inRange];
		assert.deepEqual(me.events(), withAdded);
		await assertSettled(me, { since });
		await me.sync();
		assert.deepEqual(
			me.events(),
			["home: Early 2027-01-02T15:00:00Z", ...withAdded].sort(),
		);
		await assertSettled(me);
	});

	test(`two subscriptions of one host, ${host.name}`, async (t) => {
		const folder = await person(t);
		const event = (uid: string, summary: string, day: string): string =>
			vevent(uid, summary, `DTSTART:202701${day}T150000Z`);
		const feeds: Record<string, string> = {
			"/a.ics": calendar(event("a", "A", "05"), event("same", "Same A", "07")),
			"/b.ics": calendar(event("b", "B", "06"), event("same", "Same B", "08")),
		};
		const server = createServer((request, response) => {
			response.end(feeds[request.url ?? ""]);
		});
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		t.after(() => server.close());
		const { port } = server.address() as AddressInfo;
		const name = "127.0.0.1";
		const me = await folder.updated(host, {
			position: { latest_start: "2027-01-08T15:00:00Z" },
			rows: [
				oldRow(name, "a", "2027-01-05T15:00:00Z", "A"),
				oldRow(name, "same", "2027-01-07T15:00:00Z", "Same A"),
				oldRow(name, "b", "2027-01-06T15:00:00Z", "B"),
				oldRow(name, "same", "2027-01-08T15:00:00Z", "Same B"),
			],
			subscriptions: Object.keys(feeds)
				.map((path) => `http://${name}:${port}${path}`)
				.join(","),
		});
		const before = me.ids();
		await me.sync();
		assert.deepEqual(me.ids(), before);
		feeds["/a.ics"] = calendar(
			event("a", "A, changed", "05"),
			event("same", "Same A", "07"),
			event("new", "New", "04"),
		);
		await me.sync();
		assert.deepEqual(me.events(), [
			`${name}: A, changed 2027-01-05T15:00:00Z`,
			`${name}: B 2027-01-06T15:00:00Z`,
			`${name}: New 2027-01-04T15:00:00Z`,
			`${name}: Same A 2027-01-07T15:00:00Z`,
			`${name}: Same B 2027-01-08T15:00:00Z`,
		]);
		await assertSettled(me);
	});

	test(`a position without a date, from a calendar without events, ${host.name}`, async (t) => {
		const folder = await person(t);
		await folder.put("home.ics", calendar());
		const me = await folder.updated(host, { position: {}, rows: [] });
		await folder.put("home.ics", calendar(zoned("Zoned")));
		await me.sync();
		assert.deepEqual(me.events(), ["home: Zoned 2027-01-05T15:00:00Z"]);
		await folder.put("home.ics", calendar(zoned("Zoned"), series));
		await me.sync();
		assert.deepEqual(me.events(), [
			"home: Series 2027-01-07T15:00:00Z",
			"home: Zoned 2027-01-05T15:00:00Z",
		]);
		await assertSettled(me);
	});
}
