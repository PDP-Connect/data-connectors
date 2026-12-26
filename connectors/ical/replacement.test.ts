// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Records that a calendar event had under another id or at another time. After
 * every single message of every sync, the event is stored at least once.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rename, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { EmittedMessage } from "@pdpp/connector-protocol";
import {
	connectorEntrypoint,
	packageRoot,
} from "../../packages/polyfill-connectors/src/connector-paths.ts";
import {
	hostStore,
	storesAtEachStop,
} from "../../packages/polyfill-connectors/src/replace-records-test-helper.ts";
import {
	runConnectorProtocolSubprocess,
	savedPosition,
} from "../../packages/polyfill-connectors/src/test-harness.ts";

interface Limit {
	resources?: string[];
	since?: string;
}

const vevent = (uid: string, start: string, ...lines: string[]) =>
	[
		"BEGIN:VEVENT",
		`UID:${uid}`,
		start.includes(":") ? start : `DTSTART:${start}`,
		...lines,
		"END:VEVENT",
	].join("\r\n");
const calendar = (...parts: string[]) =>
	["BEGIN:VCALENDAR", "VERSION:2.0", ...parts, "END:VCALENDAR", ""].join(
		"\r\n",
	);
const titled = (...parts: string[]) => calendar("X-WR-CALNAME:Home", ...parts);
const reminder = ["BEGIN:VALARM", "UID:alarm-1", "END:VALARM"];

/** The id that every earlier version gave an event. */
const formerId = (file: string, uid: string, start: string) =>
	createHash("sha256")
		.update(`${file}|${uid}|${start}`)
		.digest("hex")
		.slice(0, 24);

/** An import folder, the host's store and the saved position, over many syncs. */
async function person(t: TestContext, earlier: Record<string, string> = {}) {
	const dir = await mkdtemp(join(tmpdir(), "ical-replacement-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	let stored = new Map<string, Record<string, unknown>>(
		Object.entries(earlier).map(([id, start]) => [id, { id, start }]),
	);
	let position: unknown =
		stored.size > 0 ? { latest_start: "2027-12-01T00:00:00Z" } : undefined;
	return {
		dir,
		put: (name: string, text: string) => writeFile(join(dir, name), text),
		starts: () => [...stored.values()].map(({ start }) => start).sort(),
		titles: () => new Set([...stored.values()].map(({ summary }) => summary)),
		ids: () => [...stored.keys()],
		has: (id: string) => stored.has(id),
		position: () => position as { calendarDigests?: Record<string, { missed: number }> },
		/** `never`: ids of which at least one must be there after each message. */
		async sync(
			{ resources, since }: Limit = {},
			never: readonly (readonly string[])[] = [],
			host: { checks?: boolean; refuses?: (data: Record<string, unknown>) => boolean } = {},
		) {
			const { messages } = await runConnectorProtocolSubprocess({
				cwd: packageRoot,
				entrypoint: connectorEntrypoint("ical"),
				env: { ICAL_IMPORT_DIR: dir, ICAL_SUBSCRIPTION_URL: "" },
				start: {
					type: "START",
					...(host.checks !== false && {
						protocol_capabilities: ["CONDITIONAL_RECORDS"],
					}),
					scope: {
						streams: [
							{
								name: "events",
								...(resources && { resources }),
								...(since && { time_range: { since } }),
							},
						],
					},
					state: position ? { events: position } : {},
				},
			});
			const count = stored.size;
			for (const at of storesAtEachStop(messages, stored, host.refuses)) {
				assert.ok(at.size >= Math.min(count, 1), "nothing is stored");
				for (const ids of never)
					assert.ok(
						ids.some((id) => at.has(id)),
						"neither old nor new is stored",
					);
			}
			stored = hostStore(messages, stored, host.refuses);
			position = savedPosition(messages, "events", position);
			return messages;
		},
	};
}
const said = (messages: readonly EmittedMessage[]) =>
	messages
		.flatMap((message) => (message.type === "PROGRESS" ? message.message : []))
		.join("\n");

const series = vevent("series", "20270107T150000Z", "RRULE:FREQ=WEEKLY");
const movedWeek = (start: string) =>
	vevent("series", start, "RECURRENCE-ID:20270114T150000Z");
const seriesId = formerId("home", "series", "2027-01-07T15:00:00Z");
const weekId = formerId("home", "series", "2027-01-15T15:00:00Z");

for (const [what, first] of [
	["from the first sync on", {}],
	["after a first sync with a start date", { since: "2027-01-10T00:00:00Z" }],
] as [string, Limit][]) {
	test(`one changed week of a series replaces only its own old record, ${what}`, async (t) => {
		const me = await person(t, {
			[seriesId]: "2027-01-07T15:00:00Z",
			[weekId]: "2027-01-15T15:00:00Z",
		});
		await me.put("home.ics", calendar(series, movedWeek("20270115T150000Z")));
		await me.sync(first);
		await me.sync();
		assert.deepEqual(me.starts(), [
			"2027-01-07T15:00:00Z",
			"2027-01-15T15:00:00Z",
		]);
		assert.ok(me.has(seriesId));
		assert.ok(!me.has(weekId));
	});
}

for (const [what, limit] of [
	["a start date", { since: "2027-02-01T00:00:00Z" }],
	["chosen records", { resources: [seriesId] }],
] as [string, Limit][]) {
	test(`a week that left the file after a sync limited by ${what} keeps its old record`, async (t) => {
		const me = await person(t, {
			[seriesId]: "2027-01-07T15:00:00Z",
			[weekId]: "2027-01-15T15:00:00Z",
		});
		await me.put("home.ics", calendar(series, movedWeek("20270115T150000Z")));
		await me.sync(limit);
		await me.put("home.ics", calendar(series));
		await me.sync();
		assert.deepEqual(me.ids(), [seriesId, weekId]);
	});
}

test("a series that shares its old record with its changed week stays when the newest download has only the week", async (t) => {
	const sameTime = "20270107T150000Z";
	const week = vevent("series", sameTime, `RECURRENCE-ID:${sameTime}`);
	const me = await person(t, { [seriesId]: "2027-01-07T15:00:00Z" });
	await me.put("home.ics", titled(week, series));
	await utimes(join(me.dir, "home.ics"), 1_800_000_000, 1_800_000_000);
	await me.put("home (1).ics", titled(week));
	await utimes(join(me.dir, "home (1).ics"), 1_800_001_000, 1_800_001_000);
	await me.sync();
	assert.ok(me.has(seriesId), "the series lost its only record");
	await me.sync();
	assert.ok(me.has(seriesId), "the series lost its only record");
});

test("a changed week whose own date cannot be read keeps the old record that it shares with its series", async (t) => {
	const sameTime = "20270107T150000Z";
	const week = vevent("series", sameTime, "RECURRENCE-ID:unreadable");
	// The second download has the calendar name of the first, so its ids change.
	const old = formerId("home (1)", "series", "2027-01-07T15:00:00Z");
	const me = await person(t, { [old]: "2027-01-07T15:00:00Z" });
	await me.put("home.ics", titled(series));
	await utimes(join(me.dir, "home.ics"), 1_800_000_000, 1_800_000_000);
	await me.put("home (1).ics", titled(series, week));
	await utimes(join(me.dir, "home (1).ics"), 1_800_001_000, 1_800_001_000);
	await me.sync();
	assert.ok(me.has(old), "the week lost its only record");
	await me.sync();
	assert.ok(me.has(old), "the week lost its only record");
});

test("a series that shares its old record with its changed week stays when its UID has a second event too", async (t) => {
	const sameTime = "20270107T150000Z";
	const week = vevent("series", sameTime, `RECURRENCE-ID:${sameTime}`);
	const second = vevent("series", "20270210T090000Z");
	const me = await person(t, { [seriesId]: "2027-01-07T15:00:00Z" });
	await me.put("home.ics", titled(week, second, series));
	await utimes(join(me.dir, "home.ics"), 1_800_000_000, 1_800_000_000);
	await me.put("home (1).ics", titled(week));
	await utimes(join(me.dir, "home (1).ics"), 1_800_001_000, 1_800_001_000);
	await me.sync();
	assert.ok(me.has(seriesId), "the series lost its only record");
	await me.sync();
	assert.ok(me.has(seriesId), "the series lost its only record");
});

test("an old record stays when the host refuses the new one, and beside it on a host that cannot check", async (t) => {
	const old = formerId("home", "alarm-1", "2027-01-07T15:00:00Z");
	const file = calendar(vevent("one", "20270107T150000Z", ...reminder));
	const isNew = (data: Record<string, unknown>) => data.replaced !== true;
	const known = await person(t, { [old]: "2027-01-07T15:00:00Z" });
	await known.put("home.ics", file);
	await known.sync({}, [], { refuses: isNew });
	assert.deepEqual(known.ids(), [old]);

	const me = await person(t, { [old]: "2027-01-07T15:00:00Z" });
	await me.put("home.ics", file);
	await me.sync({}, [], { checks: false, refuses: isNew });
	assert.deepEqual(me.ids(), [old]);
	await me.sync({}, [], { checks: false });
	assert.equal(me.ids().length, 2);
	assert.ok(me.has(old));
	// The host was updated: the pair waited in the saved position.
	await me.sync();
	assert.equal(me.ids().length, 1);
	assert.ok(!me.has(old));
});

/** Repeatable numbers from 0 up to 1. */
const numbers = (seed: number) => () => {
	seed = (seed * 48_271) % 2_147_483_647;
	return seed / 2_147_483_647;
};

test("random calendars: no old record goes before its own event is stored under its new id", async (t) => {
	const times = ["0107T15", "0114T15", "0115T15", "0210T09"];
	const one = async (seed: number) => {
		const next = numbers(seed);
		const pick = <T>(from: readonly T[]): T =>
			from[Math.floor(next() * from.length)] as T;
		const time = () => `2027${pick(times)}0000Z`;
		// Every real event has its own title, and keeps it when it moves.
		let events = [0, 1, 2].flatMap((n) => {
			const uid = `u${n}`;
			const lines = next() < 0.3 ? reminder : [];
			const made = [{ uid, title: `E${n}`, at: time(), lines }];
			if (next() < 0.5) {
				const date = next() < 0.2 ? "unreadable" : time();
				const week = [`RECURRENCE-ID:${date}`, ...lines];
				made.push({ uid, title: `E${n} week`, at: time(), lines: week });
			}
			// A second event with this UID. At the same time it would be the same one.
			const other = time();
			if (next() < 0.3 && other !== made[0]?.at)
				made.push({ uid, title: `E${n} second`, at: other, lines });
			return made;
		});
		const downloads = 2 + Math.floor(next() * 3);
		const seen = next() < 0.5 ? downloads : downloads - 1;
		const files: string[] = [];
		const titles = new Map<string, string>();
		const starts: Record<string, string> = {};
		for (let n = 0; n < downloads; n += 1) {
			if (n > 0) {
				if (events.length > 1 && next() < 0.7) {
					const gone = pick(events);
					events = events.filter((event) => event !== gone);
				}
				const moved = pick(events);
				const at = time();
				const taken = events.some(
					(event) => event.uid === moved.uid && event.at === at,
				);
				events = events.map((event) =>
					event === moved && !taken ? { ...event, at } : event,
				);
			}
			const order = events
				.map((event) => ({ event, rank: next() }))
				.sort((a, b) => a.rank - b.rank)
				.map(({ event }) => event);
			files.push(
				titled(
					...order.map(({ uid, title, at, lines }) =>
						vevent(uid, at, `SUMMARY:${title}`, ...lines),
					),
				),
			);
			// What the earlier version stored: of several events with one id, the last.
			if (n >= seen) continue;
			for (const { uid, title, at, lines } of order) {
				const start = at.replace(
					/^(....)(..)(..T..)(..)(..)Z$/,
					"$1-$2-$3:$4:$5Z",
				);
				const last = lines.includes("UID:alarm-1") ? "alarm-1" : uid;
				const id = formerId(n ? `home (${n})` : "home", last, start);
				titles.set(id, title);
				starts[id] = start;
			}
		}
		const me = await person(t, starts);
		for (const [n, text] of files.entries()) {
			const name = n ? `home (${n}).ics` : "home.ics";
			await me.put(name, text);
			await utimes(join(me.dir, name), 1_800_000_000 + n, 1_800_000_000 + n);
		}
		for (let sync = 0; sync < 2; sync += 1) {
			await me.sync();
			for (const [id, title] of titles)
				assert.ok(
					me.has(id) || me.titles().has(title),
					`seed ${seed}, sync ${sync + 1}: "${title}" is lost\n${files.join("\n")}`,
				);
		}
	};
	const seeds = Array.from({ length: Number(process.env.SEEDS ?? 40) }, (_, n) => n + 1);
	const worker = async (): Promise<void> => {
		for (let seed = seeds.shift(); seed; seed = seeds.shift()) await one(seed);
	};
	await Promise.all(Array.from({ length: 6 }, worker));
});

test("two events with one UID both stay, also when one leaves the file after a limited sync", async (t) => {
	const [a, b] = ["01", "20"].map((day) =>
		vevent("same", `202701${day}T150000Z`),
	) as [string, string];
	for (const limit of [{}, { since: "2027-01-10T00:00:00Z" }]) {
		const old = ["01", "20"].map((day) => [
			formerId("home", "same", `2027-01-${day}T15:00:00Z`),
			`2027-01-${day}T15:00:00Z`,
		]);
		const me = await person(t, Object.fromEntries(old));
		await me.put("home.ics", calendar(a, b));
		await me.sync(limit);
		await me.put("home.ics", calendar(a));
		await me.sync(limit);
		await me.sync();
		assert.deepEqual(me.starts(), [
			"2027-01-01T15:00:00Z",
			"2027-01-20T15:00:00Z",
		]);
	}
});

for (const [what, now, corrected, limited] of [
	[
		"a time in a zone that nothing describes",
		"DTSTART;TZID=Custom Office Zone:20250602T090000",
		"2025-06-02T09:00:00",
		"2025-06-01T09:00:00Z",
	],
	[
		"plain local time",
		"20250602T090000",
		"2025-06-02T09:00:00",
		"2025-06-01T09:00:00Z",
	],
	[
		"a time inside the dates",
		"20250603T090000Z",
		"2025-06-03T09:00:00Z",
		"2025-06-03T09:00:00Z",
	],
	[
		"before the start date",
		"20240601T090000Z",
		"2024-06-01T09:00:00Z",
		"2025-06-01T09:00:00Z",
	],
] as const) {
	test(`an event that moved to ${what} is stored exactly once`, async (t) => {
		const since = "2025-01-01T00:00:00Z";
		const me = await person(t);
		await me.put("home.ics", calendar(vevent("A", "20250601T090000Z")));
		await me.sync({ since });
		assert.deepEqual(me.starts(), ["2025-06-01T09:00:00Z"]);
		await me.put("home.ics", calendar(vevent("A", now)));
		const messages = await me.sync({ since });
		assert.deepEqual(me.starts(), [limited]);
		assert.equal(
			said(messages).includes("1 calendar event(s) keep their old entry"),
			limited !== corrected,
		);
		await me.sync();
		assert.deepEqual(me.starts(), [corrected]);
	});
}

test("an event that became a whole-day event is stored exactly once", async (t) => {
	const me = await person(t);
	await me.put("home.ics", calendar(vevent("A", "20250601T090000Z")));
	await me.sync({ since: "2025-01-01T00:00:00Z" });
	await me.put(
		"home.ics",
		calendar(vevent("A", "DTSTART;VALUE=DATE:20250602")),
	);
	await me.sync({ since: "2025-01-01T00:00:00Z" });
	assert.equal(me.starts().length, 1);
	await me.sync();
	assert.equal(me.starts().length, 1);
	assert.match(String(me.starts()[0]), /^2025-06-02/);
});

test("an event that an earlier version stored under its reminder's id: a sync of that id alone keeps it", async (t) => {
	const old = formerId("home", "alarm-1", "2027-01-06T15:00:00Z");
	const me = await person(t, { [old]: "2027-01-06T15:00:00Z" });
	await me.put(
		"home.ics",
		calendar(vevent("reminded", "20270106T150000Z", ...reminder)),
	);
	const messages = await me.sync({ resources: [old] });
	assert.deepEqual(me.ids(), [old]);
	assert.match(said(messages), /^1 calendar event\(s\) keep their old entry/m);
	await me.sync();
	assert.equal(me.ids().length, 1);
	assert.ok(!me.has(old));
	// Settled once: a further sync deletes nothing.
	const last = await me.sync();
	assert.ok(last.every((m) => m.type !== "RECORD" || m.op !== "delete"));
});

test("an old record waits as long as the new one is refused, and for one that left the file", async (t) => {
	const old = formerId("home", "alarm-1", "2027-01-06T15:00:00Z");
	const event = (...lines: string[]) =>
		vevent("reminded", "20270106T150000Z", ...lines, ...reminder);
	const tooLong = `DESCRIPTION:${"x".repeat(100_001)}`;
	const me = await person(t, { [old]: "2027-01-06T15:00:00Z" });
	await me.put("home.ics", calendar(event(tooLong)));
	await me.sync();
	await me.sync();
	assert.deepEqual(me.ids(), [old]);
	const other = vevent("other", "20270201T150000Z");
	await me.put("home.ics", calendar(other));
	await me.sync();
	assert.equal(me.ids().length, 2);
	assert.ok(me.has(old));
	await me.put("home.ics", calendar(other, event("DESCRIPTION:short")));
	await me.sync();
	assert.deepEqual(me.starts(), [
		"2027-01-06T15:00:00Z",
		"2027-02-01T15:00:00Z",
	]);
	assert.ok(!me.has(old));
});

test("a newer download whose event is refused does not remove the older event", async (t) => {
	const [first, second] = ["01", "02"].map((day) =>
		formerId(
			day === "01" ? "basic" : "basic (1)",
			"A",
			`2027-07-${day}T15:00:00Z`,
		),
	) as [string, string];
	const me = await person(t, { [first]: "2027-07-01T15:00:00Z" });
	const write = async (name: string, day: string, text: string) => {
		await me.put(name, text);
		await utimes(join(me.dir, name), new Date(day), new Date(day));
	};
	await write(
		"basic.ics",
		"2027-06-01",
		titled(vevent("A", "20270701T150000Z")),
	);
	const newer = (...lines: string[]) =>
		titled(vevent("A", "20270702T150000Z", ...lines));
	await write(
		"basic (1).ics",
		"2027-06-02",
		newer(`DESCRIPTION:${"x".repeat(100_001)}`),
	);
	await me.sync();
	assert.deepEqual(me.ids(), [first]);
	await write("basic (1).ics", "2027-06-02", newer());
	await me.sync();
	assert.deepEqual(me.starts(), ["2027-07-02T15:00:00Z"]);
	assert.ok(!me.has(second));
});

test("an event that the newest download lacks keeps its old record", async (t) => {
	const old = formerId("basic", "series", "2027-01-15T15:00:00Z");
	const me = await person(t, { [old]: "2027-01-15T15:00:00Z" });
	await me.put("basic.ics", titled(series, movedWeek("20270115T150000Z")));
	await utimes(
		join(me.dir, "basic.ics"),
		new Date("2027-06-01"),
		new Date("2027-06-01"),
	);
	await me.put("basic (1).ics", titled(series));
	await utimes(
		join(me.dir, "basic (1).ics"),
		new Date("2027-06-02"),
		new Date("2027-06-02"),
	);
	await me.sync();
	assert.ok(me.has(old));
});

test("a file with a new name: no event is lost", async (t) => {
	for (const make of [calendar, titled]) {
		const me = await person(t);
		await me.put("home.ics", make(vevent("A", "20270106T150000Z")));
		await me.sync();
		const [id] = me.ids();
		await rename(join(me.dir, "home.ics"), join(me.dir, "office.ics"));
		await me.sync();
		assert.ok(id && me.has(id));
	}
});

const numbered = (prefix: string, first: number, count: number) =>
	Array.from({ length: count }, (_, i) =>
		vevent(`${prefix}-${first + i}`, "20270106T150000Z"),
	);

for (const [name, first, second, total] of [
	["same events", numbered("A", 0, 5), numbered("A", 0, 5), 5],
	["added and removed events", numbered("A", 0, 5), numbered("A", 1, 5), 6],
	["one event", numbered("A", 0, 1), numbered("A", 0, 1), 1],
	["large bounded sketches", numbered("A", 0, 250), numbered("A", 20, 250), 270],
] as const) {
	test(`rename preserves known event IDs: ${name}`, async (t) => {
		const me = await person(t);
		await me.put("home.ics", calendar(...first));
		await me.sync();
		const old = me.ids();
		await rm(join(me.dir, "home.ics"));
		await me.put("family.ics", calendar(...second));
		await me.sync();
		await me.sync();
		assert.equal(me.ids().length, total);
		for (const id of old) assert.ok(me.has(id));
	});
}

test("two calendars with shared events keep their separate names when both present", async (t) => {
	const me = await person(t);
	const holidays = numbered("holiday", 0, 5);
	await me.put("home.ics", calendar(...holidays, ...numbered("home", 0, 3)));
	await me.sync();
	await me.put("work.ics", calendar(...holidays, ...numbered("work", 0, 3)));
	await me.sync();
	await me.sync();
	assert.equal(me.ids().length, 16);
});

test("an unrelated file does not take an absent calendar name", async (t) => {
	const me = await person(t);
	await me.put("home.ics", calendar(...numbered("A", 0, 4)));
	await me.sync();
	const before = me.ids();
	await rm(join(me.dir, "home.ics"));
	await me.put("family.ics", calendar(...numbered("B", 0, 4)));
	await me.sync();
	await me.sync();
	assert.equal(me.ids().length, 8);
	for (const id of before) assert.ok(me.has(id));
});

test("half of an absent calendar does not transfer its identity", async (t) => {
	const me = await person(t);
	await me.put("home.ics", calendar(...numbered("A", 0, 6)));
	await me.sync();
	const old = me.ids();
	await rm(join(me.dir, "home.ics"));
	await me.put("family.ics", calendar(...numbered("A", 0, 3), ...numbered("B", 0, 3)));
	await me.sync();
	await me.sync();
	assert.equal(me.ids().length, 12);
	for (const id of old) assert.ok(me.has(id));
});

test("a present calendar with shared events makes a rename ambiguous", async (t) => {
	const me = await person(t);
	await me.put("home.ics", calendar(...numbered("A", 0, 5)));
	await me.put("work.ics", calendar(...numbered("A", 0, 3), ...numbered("B", 0, 2)));
	await me.sync();
	const old = me.ids();
	await rm(join(me.dir, "home.ics"));
	await me.put("family.ics", calendar(...numbered("A", 0, 5)));
	await me.sync();
	await me.sync();
	assert.equal(me.ids().length, 15);
	for (const id of old) assert.ok(me.has(id));
});

test("an absent second calendar with shared events makes a rename ambiguous", async (t) => {
	const me = await person(t);
	await me.put("home.ics", calendar(...numbered("A", 0, 5)));
	await me.put("work.ics", calendar(...numbered("A", 0, 3), ...numbered("B", 0, 2)));
	await me.sync();
	const old = me.ids();
	await rm(join(me.dir, "home.ics"));
	await rm(join(me.dir, "work.ics"));
	await me.put("family.ics", calendar(...numbered("A", 0, 5)));
	await me.sync();
	await me.sync();
	assert.equal(me.ids().length, 15);
	for (const id of old) assert.ok(me.has(id));
});

test("a renamed file with every old event and new events keeps the old identity", async (t) => {
	const me = await person(t);
	await me.put("home.ics", calendar(...numbered("A", 0, 5)));
	await me.sync();
	const old = me.ids();
	await rm(join(me.dir, "home.ics"));
	await me.put("family.ics", calendar(...numbered("A", 0, 5), ...numbered("B", 0, 4)));
	await me.sync();
	await me.sync();
	assert.equal(me.ids().length, 9);
	for (const id of old) assert.ok(me.has(id));
});

test("equal renamed copies do not guess the old name", async (t) => {
	const me = await person(t);
	const input = calendar(...numbered("A", 0, 4));
	await me.put("home.ics", input);
	await me.sync();
	const old = me.ids();
	await rm(join(me.dir, "home.ics"));
	await me.put("zeta.ics", input);
	await me.put("alpha.ics", input);
	await me.sync();
	await me.sync();
	assert.equal(me.ids().length, 12);
	for (const id of old) assert.ok(me.has(id));
	for (const name of ["alpha", "zeta"])
		for (const i of [0, 1, 2, 3])
			assert.ok(me.has(formerId(name, `A-${i}`, "2027-01-06T15:00:00Z")));
});

test("unreadable event in another calendar does not prevent a rename", async (t) => {
	const me = await person(t);
	const input = calendar(...numbered("A", 0, 4));
	await me.put("home.ics", input);
	await me.sync();
	const old = me.ids();
	await rename(join(me.dir, "home.ics"), join(me.dir, "family.ics"));
	await me.put("other.ics", calendar(vevent("unreadable", "not-a-date")));
	await me.sync();
	await me.sync();
	assert.deepEqual(me.ids().sort(), old.sort());
});

test("legacy position cannot guess the name of a missing old file", async (t) => {
	const old = formerId("home", "A-0", "2027-01-06T15:00:00Z");
	const me = await person(t, { [old]: "2027-01-06T15:00:00Z" });
	await me.put("family.ics", calendar(...numbered("A", 0, 1)));
	await me.sync();
	await me.sync();
	await me.sync();
	assert.equal(me.ids().length, 2);
	assert.ok(me.has(old));
});

test("a renamed copy beside its old file does not claim the occupied name", async (t) => {
	const me = await person(t);
	const input = calendar(...numbered("A", 0, 4));
	await me.put("home.ics", input);
	await me.sync();
	await me.put("family.ics", input);
	await me.sync();
	await me.sync();
	assert.equal(me.ids().length, 8);
});

test("an absent local sketch ages only on completed scans; records stay", async (t) => {
	const me = await person(t);
	await me.put("home.ics", calendar(...numbered("A", 0, 4)));
	await me.put("other.ics", calendar(...numbered("B", 0, 4)));
	await me.sync();
	const key = createHash("sha256").update("home").digest("hex").slice(0, 24);
	assert.equal(me.position().calendarDigests?.[key]?.missed, 0);
	await rm(join(me.dir, "home.ics"));
	for (let i = 1; i <= 4; i++) {
		await me.sync();
		assert.equal(me.position().calendarDigests?.[key]?.missed, i);
	}
	await me.sync();
	assert.equal(me.position().calendarDigests?.[key], undefined);
	assert.equal(me.ids().length, 8);
});

test("a completed empty directory ages only sketches, not stored records", async (t) => {
	const me = await person(t);
	await me.put("home.ics", calendar(...numbered("A", 0, 4)));
	await me.sync();
	const old = me.ids();
	await rm(join(me.dir, "home.ics"));
	for (let i = 0; i < 5; i++) {
		await me.sync();
	}
	assert.deepEqual(me.position().calendarDigests, {});
	assert.deepEqual(me.ids().sort(), old.sort());
});
