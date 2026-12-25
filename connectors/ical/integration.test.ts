// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
	connectorEntrypoint,
	packageRoot,
} from "../../packages/polyfill-connectors/src/connector-paths.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";

function calendar(...events: string[]): string {
	return [
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		...events,
		"END:VCALENDAR",
		"",
	].join("\r\n");
}
function event(uid: string, start: string): string {
	return ["BEGIN:VEVENT", `UID:${uid}`, `DTSTART:${start}`, "END:VEVENT"].join(
		"\r\n",
	);
}
function sync(
	dir: string,
	state: Record<string, unknown> = {},
	time_range?: { since: string },
	subscription = "",
	resources?: string[],
) {
	return runConnectorProtocolSubprocess({
		cwd: packageRoot,
		entrypoint: connectorEntrypoint("ical"),
		env: { ICAL_IMPORT_DIR: dir, ICAL_SUBSCRIPTION_URL: subscription },
		start: {
			type: "START",
			scope: {
				streams: [
					{
						name: "events",
						...(time_range && { time_range }),
						...(resources && { resources }),
					},
				],
			},
			state,
		},
	});
}
test("iCal re-reads later-added earlier and same-day events under the existing cursor", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "ical-events-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	await writeFile(join(dir, "a.ics"), calendar(event("A", "20240704T120000Z")));
	const first = await sync(dir);
	assert.deepEqual(
		first.messages.flatMap((msg) =>
			msg.type === "RECORD" ? [msg.data.uid] : [],
		),
		["A"],
	);
	const one = first.messages.find((msg) => msg.type === "STATE");
	assert.ok(one);
	await writeFile(
		join(dir, "b.ics"),
		calendar(
			event("B", "20240704T120000Z"),
			event("C", "20240701T120000Z"),
			event("bad", "20240230T150000Z"),
			event("bad-extended", "2024-02-30T15:00:00Z"),
		),
	);
	const second = await sync(dir, { events: one.cursor });
	assert.deepEqual(
		second.messages
			.flatMap((msg) => (msg.type === "RECORD" ? [msg.data.uid] : []))
			.sort(),
		["A", "B", "C"],
	);
	assert.ok(second.messages.some((msg) => msg.type === "STATE"));
	assert.match(progressOf(second.messages), /Left out 2 calendar event\(s\)/);
	const legacy = await sync(dir, {
		events: { latest_start: "2024-07-04T12:00:00Z" },
	});
	assert.deepEqual(
		legacy.messages
			.flatMap((msg) => (msg.type === "RECORD" ? [msg.data.uid] : []))
			.sort(),
		["A", "B", "C"],
	);
});
test("iCal reports an unreadable file and reads later files without advancing the previous cursor", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "ical-partial-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	await mkdir(join(dir, "a.ics"));
	await writeFile(join(dir, "z.ics"), calendar(event("Z", "20240704T120000Z")));
	const run = await sync(dir, {
		events: { latest_start: "2024-07-01T00:00:00Z" },
	});
	assert.ok(
		run.messages.some(
			(msg) =>
				msg.type === "SKIP_RESULT" &&
				msg.reason === "source_incomplete" &&
				msg.message?.includes("a.ics") &&
				!msg.message.includes(dir),
		),
	);
	assert.deepEqual(
		run.messages.flatMap((msg) =>
			msg.type === "RECORD" ? [msg.data.uid] : [],
		),
		["Z"],
	);
	const next = run.messages.find((msg) => msg.type === "STATE");
	assert.equal(next, undefined);
});

test("iCal keeps complete events but checkpoints only after readable truncated events are corrected", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "ical-truncated-event-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const complete = event("A", "20240704T120000Z");
	const middle = event("B", "20240702T120000Z");
	const trailing = event("C", "20240705T120000Z");
	const withoutEnd = (item: string) => item.replace("\r\nEND:VEVENT", "");
	const file = join(dir, "sample.ics");
	const state = { events: { latest_start: "2024-07-01T00:00:00Z" } };
	await writeFile(
		file,
		calendar(withoutEnd(middle), complete, withoutEnd(trailing)),
	);
	const partial = await sync(dir, state);
	assert.deepEqual(
		partial.messages.flatMap((msg) =>
			msg.type === "RECORD" ? [msg.data.uid] : [],
		),
		["A"],
	);
	assert.ok(
		partial.messages.some(
			(msg) =>
				msg.type === "SKIP_RESULT" &&
				msg.reason === "calendar_events_incomplete",
		),
	);
	assert.ok(!partial.messages.some((msg) => msg.type === "STATE"));

	await writeFile(file, calendar(middle, complete, trailing));
	const repaired = await sync(dir, state);
	assert.deepEqual(
		repaired.messages.flatMap((msg) =>
			msg.type === "RECORD" ? [msg.data.uid] : [],
		),
		["B", "A", "C"],
	);
	assert.deepEqual(
		(
			repaired.messages.find((msg) => msg.type === "STATE")?.cursor as {
				latest_start?: string;
			}
		).latest_start,
		"2024-07-05T12:00:00Z",
	);
});

test("iCal reports both a malformed container and unreadable events without STATE", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "ical-mixed-failures-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const exportText = calendar(
		event("readable", "20240704T120000Z"),
		event("unreadable", "20240230T150000Z"),
	).replace("END:VCALENDAR", "");
	await writeFile(join(dir, "calendar.ics"), exportText);

	const { messages } = await sync(dir);
	assert.deepEqual(
		messages.flatMap((message) =>
			message.type === "RECORD" ? [message.data.uid] : [],
		),
		["readable"],
	);
	const skips = messages.filter((message) => message.type === "SKIP_RESULT");
	assert.deepEqual(
		skips.map(({ reason }) => reason),
		["calendar_events_incomplete"],
	);
	assert.match(progressOf(messages), /Left out 1 calendar event\(s\)/);
	assert.ok(messages.every((message) => message.type !== "STATE"));
});

type Messages = Awaited<ReturnType<typeof sync>>["messages"];

function progressOf(messages: Messages): string {
	return messages
		.flatMap((msg) => (msg.type === "PROGRESS" ? [msg.message] : []))
		.join("\n");
}

/** The position that DataConnect holds after a run: a skip without a
 *  continuation withholds the new one. */
function savedAfter(
	messages: Messages,
	before: Record<string, unknown> = {},
): Record<string, unknown> {
	const withheld = messages.some(
		(msg) => msg.type === "SKIP_RESULT" && !msg.continuation,
	);
	const position = messages.findLast((msg) => msg.type === "STATE");
	return withheld || position?.type !== "STATE"
		? before
		: { events: position.cursor };
}

/** What is stored after the runs, by record id. */
function store(...runs: Messages[]): Map<string, Record<string, unknown>> {
	const stored = new Map<string, Record<string, unknown>>();
	for (const msg of runs.flat()) {
		if (msg.type !== "RECORD") continue;
		const id = String(msg.data.id);
		if (msg.op === "delete") stored.delete(id);
		else stored.set(id, msg.data);
	}
	return stored;
}

function starts(stored: Map<string, Record<string, unknown>>): unknown[] {
	return [...stored.values()].map(({ start }) => start).sort();
}

function positionOf(messages: Messages): Record<string, unknown> {
	const position = messages.findLast((msg) => msg.type === "STATE");
	assert.ok(position?.type === "STATE");
	return { events: position.cursor };
}

/** The id that every earlier version gave an event. */
function formerId(calendarName: string, uid: string, start: string): string {
	return createHash("sha256")
		.update(`${calendarName}|${uid}|${start}`)
		.digest("hex")
		.slice(0, 24);
}

function titled(title: string, ...events: string[]): string {
	return calendar(`X-WR-CALNAME:${title}`, ...events);
}

async function importFolder(t: TestContext): Promise<{
	dir: string;
	put: (name: string, text: string) => Promise<void>;
}> {
	const dir = await mkdtemp(join(tmpdir(), "ical-audit-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return { dir, put: (name, text) => writeFile(join(dir, name), text) };
}

test("a date limit keeps events with a time zone and reports events without one", async (t) => {
	const { dir, put } = await importFolder(t);
	await put(
		"work.ics",
		calendar(
			event("zoned", "20270105T150000").replace(
				"DTSTART:",
				"DTSTART;TZID=America/Chicago:",
			),
			event("old", "20190105T150000Z"),
			event("floating", "20270105T150000"),
		),
	);
	const { messages } = await sync(dir, {}, { since: "2020-01-01T00:00:00Z" });
	assert.deepEqual(starts(store(messages)), ["2027-01-05T21:00:00Z"]);
	assert.match(
		progressOf(messages),
		/Left out 1 calendar event\(s\): their time/,
	);
});

test("a moved event leaves its old time; an event that is only missing stays", async (t) => {
	const { dir, put } = await importFolder(t);
	const gone = event("gone", "20270101T150000Z");
	await put("work.ics", calendar(event("A", "20270105T150000Z"), gone));
	const first = await sync(dir);
	await put("work.ics", calendar(event("A", "20270106T150000Z")));
	const second = await sync(dir, positionOf(first.messages));
	assert.deepEqual(starts(store(first.messages, second.messages)), [
		"2027-01-01T15:00:00Z",
		"2027-01-06T15:00:00Z",
	]);
	const third = await sync(dir, positionOf(second.messages));
	assert.ok(
		third.messages.every((msg) => msg.type !== "RECORD" || msg.op !== "delete"),
	);
});

test("a UID that a calendar gives to several events never deletes one of them", async (t) => {
	const { dir, put } = await importFolder(t);
	const [a, b, c] = ["01", "02", "03"].map((day) =>
		event("same", `202701${day}T150000Z`),
	) as [string, string, string];
	await put("feed.ics", calendar(a, b));
	const first = await sync(dir);
	await put("feed.ics", calendar(b));
	const second = await sync(dir, positionOf(first.messages));
	await put("feed.ics", calendar(b, c));
	const third = await sync(dir, positionOf(second.messages));
	await put("feed.ics", calendar(c));
	const fourth = await sync(dir, positionOf(third.messages));
	assert.equal(
		store(first.messages, second.messages, third.messages, fourth.messages)
			.size,
		3,
	);
	// The one that is left is not the other one at a new time.
	await put("feed.ics", calendar(a, b));
	const both = await sync(dir);
	await put("feed.ics", calendar(a));
	const one = await sync(dir, positionOf(both.messages));
	assert.deepEqual(starts(store(both.messages, one.messages)), [
		"2027-01-01T15:00:00Z",
		"2027-01-02T15:00:00Z",
	]);
});

for (const [what, options] of [
	["an event without a time zone, with a date limit", { zoneless: true }],
	["an event without a start time", { startless: true }],
	["a subscription that does not answer after the first sync", { down: true }],
] as const) {
	test(`an event that moves twice is stored once: ${what}`, async (t) => {
		const { dir, put } = await importFolder(t);
		const other =
			"zoneless" in options
				? event("floating", "20270105T150000")
				: "startless" in options
					? "BEGIN:VEVENT\r\nUID:B\r\nEND:VEVENT"
					: event("B", "20270105T150000Z");
		const runs: Messages[] = [];
		let saved: Record<string, unknown> = {};
		for (const day of ["01", "02", "03"]) {
			await put(
				"work.ics",
				calendar(event("A", `202707${day}T150000Z`), other),
			);
			const { messages } = await sync(
				dir,
				saved,
				"zoneless" in options ? { since: "2020-01-01T00:00:00Z" } : undefined,
				"down" in options && runs.length > 0
					? "http://127.0.0.1:1/feed.ics"
					: "",
			);
			saved = savedAfter(messages, saved);
			runs.push(messages);
		}
		assert.deepEqual(
			starts(store(...runs)).filter((start) => String(start) > "2027-07"),
			["2027-07-03T15:00:00Z"],
		);
	});
}

test("an event that moves out of the date limit does not stay at its old time", async (t) => {
	const { dir, put } = await importFolder(t);
	const limit = { since: "2027-01-01T00:00:00Z" };
	await put("work.ics", calendar(event("A", "20270105T150000Z")));
	const first = await sync(dir, {}, limit);
	await put("work.ics", calendar(event("A", "20261205T150000Z")));
	const second = await sync(dir, savedAfter(first.messages), limit);
	assert.deepEqual(starts(store(first.messages, second.messages)), []);
});

test("a moved event stays when its new time cannot be compared with the date limit", async (t) => {
	const { dir, put } = await importFolder(t);
	const limit = { since: "2027-01-01T00:00:00Z" };
	const runs: Messages[] = [];
	let state: Record<string, unknown> = {};
	const next = async (start: string, range?: typeof limit) => {
		await put("work.ics", calendar(event("A", start)));
		const { messages } = await sync(dir, state, range);
		runs.push(messages);
		state = savedAfter(messages, state);
		return starts(store(...runs));
	};
	const stored = ["2027-01-05T15:00:00Z"];
	assert.deepEqual(await next("20270105T150000Z", limit), stored);
	assert.deepEqual(await next("20270106T150000", limit), stored);
	// It is the same event still: it leaves the limit, or is stored in place.
	const [before, saved] = [runs.length, state];
	assert.deepEqual(await next("20261205T150000Z", limit), []);
	runs.length = before;
	state = saved;
	assert.deepEqual(await next("20270106T150000"), ["2027-01-06T15:00:00"]);
});

test("a sync limited to chosen events deletes none that it does not replace", async (t) => {
	const { dir, put } = await importFolder(t);
	const reminded = event("A", "20270105T150000Z").replace(
		"END:VEVENT",
		"BEGIN:VALARM\r\nUID:alarm-1\r\nEND:VALARM\r\nEND:VEVENT",
	);
	await put("basic.ics", titled("Home", reminded));
	const id = formerId("basic", "alarm-1", "2027-01-05T15:00:00Z");
	const earlier: Messages = [
		{
			type: "RECORD",
			stream: "events",
			key: id,
			data: { id, start: "2027-01-05T15:00:00Z" },
			emitted_at: "2026-12-01T00:00:00Z",
		},
	];
	const limited = await sync(
		dir,
		{ events: { latest_start: "2027-01-05T15:00:00Z" } },
		undefined,
		"",
		[id],
	);
	assert.ok(store(earlier, limited.messages).has(id));
	// The next whole sync stores the event, and then the earlier copy goes.
	const whole = await sync(dir, savedAfter(limited.messages));
	const stored = store(earlier, limited.messages, whole.messages);
	assert.deepEqual(starts(stored), ["2027-01-05T15:00:00Z"]);
	assert.equal(stored.has(id), false);
	const position = savedAfter(whole.messages).events as { former?: unknown };
	assert.equal(position.former, undefined);
});

test("the newest download wins, whatever number its file name has", async (t) => {
	const { dir, put } = await importFolder(t);
	const home = (day: string, ...lines: string[]) =>
		titled(
			"Home",
			event("A", `202707${day}T150000Z`).replace(
				"END:VEVENT",
				[...lines, "END:VEVENT"].join("\r\n"),
			),
		);
	const written = (name: string, day: string) =>
		utimes(join(dir, name), new Date(day), new Date(day));
	await put("basic.ics", home("01"));
	await written("basic.ics", "2027-06-01");
	await put("basic (1).ics", home("02"));
	await written("basic (1).ics", "2027-06-02");
	const first = await sync(dir);
	// The first download is deleted, so the third one gets its name.
	await put("basic.ics", home("03"));
	await written("basic.ics", "2027-06-03");
	const second = await sync(dir, savedAfter(first.messages));
	assert.deepEqual(starts(store(first.messages, second.messages)), [
		"2027-07-03T15:00:00Z",
	]);
	// A copied folder gives an old file a new date. The event's revision decides.
	await put("basic.ics", home("04", "SEQUENCE:2"));
	await written("basic.ics", "2027-06-04");
	await put("basic (1).ics", home("02", "SEQUENCE:1"));
	await written("basic (1).ics", "2027-06-05");
	const third = await sync(dir, savedAfter(second.messages));
	assert.deepEqual(
		starts(store(first.messages, second.messages, third.messages)),
		["2027-07-04T15:00:00Z"],
	);
});

test("both copies that an earlier version stored of a moved event become one", async (t) => {
	const { dir, put } = await importFolder(t);
	await put("basic.ics", titled("Home", event("A", "20270701T150000Z")));
	await put("basic (1).ics", titled("Home", event("A", "20270702T150000Z")));
	const earlier = [
		["basic", "2027-07-01T15:00:00Z"],
		["basic (1)", "2027-07-02T15:00:00Z"],
	].map(([name, start]) => ({
		type: "RECORD" as const,
		stream: "events",
		key: formerId(name as string, "A", start as string),
		data: { id: formerId(name as string, "A", start as string), start },
		emitted_at: "2026-12-01T00:00:00Z",
	}));
	const { messages } = await sync(dir, {
		events: { latest_start: "2027-07-02T15:00:00Z" },
	});
	assert.deepEqual(starts(store(earlier, messages)), ["2027-07-02T15:00:00Z"]);
});

test("a second download of a calendar does not store it twice; its newer events win", async (t) => {
	const { dir, put } = await importFolder(t);
	await put(
		"basic.ics",
		titled(
			"Home",
			event("A", "20270105T150000Z"),
			event("B", "20270107T150000Z"),
		),
	);
	await put("basic (2).ics", titled("Work", event("A", "20270105T150000Z")));
	const first = await sync(dir);
	await put("basic (1).ics", titled("Home", event("A", "20270106T150000Z")));
	const second = await sync(dir, positionOf(first.messages));
	const summary = (stored: Map<string, Record<string, unknown>>) =>
		[...stored.values()]
			.map((record) => `${record.calendar_name} ${record.uid} ${record.start}`)
			.sort();
	const expected = [
		"basic (2) A 2027-01-05T15:00:00Z",
		"basic A 2027-01-06T15:00:00Z",
		"basic B 2027-01-07T15:00:00Z",
	];
	assert.deepEqual(summary(store(first.messages, second.messages)), expected);
	// The first download can go: the calendar keeps its name.
	await rm(join(dir, "basic.ics"));
	const third = await sync(dir, positionOf(second.messages));
	assert.deepEqual(
		summary(store(first.messages, second.messages, third.messages)),
		expected,
	);
});

test("an earlier record stays when the record that takes its place is refused", async (t) => {
	const { dir, put } = await importFolder(t);
	const reminded = (uid: string, alarm: string, description: string) =>
		event(uid, "20270106T150000Z").replace(
			"END:VEVENT",
			`DESCRIPTION:${description}\r\nBEGIN:VALARM\r\nUID:${alarm}\r\nEND:VALARM\r\nEND:VEVENT`,
		);
	await put(
		"basic.ics",
		titled(
			"Home",
			reminded("control", "alarm-1", "a\u0001b"),
			reminded("long", "alarm-2", "x".repeat(100_001)),
			reminded("fine", "alarm-3", "ordinary"),
		),
	);
	const { messages } = await sync(dir, {
		events: { latest_start: "2027-01-06T15:00:00Z" },
	});
	assert.deepEqual(
		messages.flatMap((msg) =>
			msg.type === "RECORD" && msg.op === "delete" ? [msg.key] : [],
		),
		[formerId("basic", "alarm-3", "2027-01-06T15:00:00Z")],
	);
});

test("records of an earlier version are repaired in place or replaced, not doubled", async (t) => {
	const { dir, put } = await importFolder(t);
	const reminder = "BEGIN:VALARM\r\nUID:alarm-1\r\nEND:VALARM\r\nEND:VEVENT";
	const zoned = event("zoned", "20270105T150000").replace(
		"DTSTART:",
		"DTSTART;TZID=America/Chicago:",
	);
	await put(
		"basic.ics",
		titled(
			"Home",
			zoned,
			event("reminded", "20270106T150000Z").replace("END:VEVENT", reminder),
			event("series", "20270107T150000Z"),
			event("series", "20270115T150000Z").replace(
				"DTSTART",
				"RECURRENCE-ID:20270114T150000Z\r\nDTSTART",
			),
		),
	);
	await put("basic (1).ics", titled("Home", zoned));
	const kept = [
		formerId("basic", "zoned", "2027-01-05T15:00:00"),
		formerId("basic", "series", "2027-01-07T15:00:00Z"),
	];
	const earlier = [
		...kept,
		formerId("basic (1)", "zoned", "2027-01-05T15:00:00"),
		formerId("basic", "alarm-1", "2027-01-06T15:00:00Z"),
		formerId("basic", "series", "2027-01-15T15:00:00Z"),
	].map((id) => ({
		type: "RECORD" as const,
		stream: "events",
		key: id,
		data: { id },
		emitted_at: "2026-12-01T00:00:00Z",
	}));
	const { messages } = await sync(dir, {
		events: { latest_start: "2027-01-15T15:00:00Z" },
	});
	const stored = store(earlier, messages);
	assert.deepEqual(starts(stored), [
		"2027-01-05T21:00:00Z",
		"2027-01-06T15:00:00Z",
		"2027-01-07T15:00:00Z",
		"2027-01-15T15:00:00Z",
	]);
	for (const id of kept) assert.ok(stored.has(id));
});
