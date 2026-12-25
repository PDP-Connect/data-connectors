// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What is left in the store after a sync, for events on several calendars,
 * deleted events, cancelled dates of a series, and all-day events under a time
 * limit. `Store` follows DataConnect's ingest rules: a record replaces the row
 * with its key, only an explicit delete removes a row, a record outside the
 * time limit ends the run, and a plain skip saves no position for its stream.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type CollectContext,
	makeEmitRecord,
	type RecordData,
	type StreamScope,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { CONSENT_TIME_FIELDS } from "../../packages/polyfill-connectors/src/generated/consent-time-fields.generated.ts";
import { isOutsideTimeRange } from "../../packages/polyfill-connectors/src/time-range.ts";
import {
	CalendarApiError,
	type CalendarEvent,
	CalendarSyncTokenExpiredError,
	type EventsPage,
	GoogleCalendarClient,
} from "./api.ts";
import {
	type CalendarClientLike,
	collectGoogleCalendar,
	isCalendarTombstone,
} from "./index.ts";
import { validateRecord } from "./schemas.ts";

type ApiEvent = Record<string, unknown> & { id: string };

const timed = (id: string, dateTime: string, extra = {}): ApiEvent => ({
	id,
	status: "confirmed",
	summary: id,
	start: { dateTime },
	end: { dateTime },
	...extra,
});
const allDay = (id: string, date: string, extra = {}): ApiEvent => ({
	id,
	status: "confirmed",
	summary: id,
	start: { date },
	end: { date },
	...extra,
});
/** Google fills only these fields for a cancelled date of a series. */
const cancelledDate = (series: string, dateTime: string): ApiEvent => ({
	id: `${series}_${dateTime.replace(/[-:]/g, "")}`,
	status: "cancelled",
	recurringEventId: series,
	originalStartTime: { dateTime },
});

/**
 * Google's sync rules, answered through the connector's own API client: a full
 * listing has the live events and the cancelled dates of live series, and a
 * sync token brings what changed since, with deleted events as cancelled.
 */
class FakeGoogle implements CalendarClientLike {
	calendars: Record<
		string,
		{ log: ApiEvent[]; timeZone?: string; accessRole?: string }
	> = {};
	/** The account's own calendar. */
	primary = "me";
	hidden = new Set<string>();
	missing = new Set<string>();
	pageSize = 100;
	reads: string[] = [];
	tokensExpired = false;
	private readonly client = new GoogleCalendarClient({
		accessToken: "synthetic",
		baseUrl: "https://calendar.invalid",
		fetch: (url) => Promise.resolve(this.answer(new URL(url))),
	});

	listCalendars() {
		return this.client.listCalendars();
	}

	listEventsPage(
		calendarId: string,
		options: { pageToken?: string; syncToken?: string },
	): Promise<EventsPage> {
		return this.client.listEventsPage(calendarId, options);
	}

	getEvent(calendarId: string, eventId: string): Promise<CalendarEvent> {
		return this.client.getEvent(calendarId, eventId);
	}

	put(calendarId: string, ...events: ApiEvent[]): void {
		this.calendars[calendarId] ??= { log: [] };
		this.calendars[calendarId].log.push(...events);
	}

	remove(calendarId: string, id: string): void {
		this.put(calendarId, { id, status: "cancelled" });
	}

	private answer(url: URL): Response {
		if (url.pathname === "/users/me/calendarList") {
			const showHidden = url.searchParams.get("showHidden") === "true";
			return Response.json({
				items: Object.entries(this.calendars)
					.filter(([id]) => showHidden || !this.hidden.has(id))
					.map(([id, { timeZone, accessRole }]) => ({
						id,
						timeZone,
						accessRole,
						primary: id === this.primary,
					})),
			});
		}
		const id = decodeURIComponent(url.pathname.split("/")[2] ?? "");
		const eventId = url.pathname.split("/")[4];
		if (eventId) {
			this.reads.push(`${id}:${eventId}`);
			const found = this.calendars[id]?.log.findLast((e) => e.id === eventId);
			return found
				? Response.json(found)
				: new Response("", { status: 404 });
		}
		const syncToken = url.searchParams.get("syncToken");
		this.reads.push(`${id}:${syncToken ? "changes" : "full"}`);
		if (this.missing.has(id)) return new Response("", { status: 404 });
		if (syncToken && this.tokensExpired)
			return new Response("", { status: 410 });
		const log = this.calendars[id]?.log ?? [];
		const latest = new Map(
			log.slice(Number(syncToken ?? 0)).map((e) => [e.id, e]),
		);
		const listed = [...latest.values()].filter(
			(e) =>
				syncToken ||
				e.status !== "cancelled" ||
				(typeof e.recurringEventId === "string" &&
					latest.get(e.recurringEventId)?.status !== "cancelled"),
		);
		const from = Number(url.searchParams.get("pageToken") ?? 0);
		const to = from + this.pageSize;
		return Response.json({
			items: listed.slice(from, to),
			...(to < listed.length
				? { nextPageToken: String(to) }
				: { nextSyncToken: String(log.length) }),
		});
	}
}

type TimeRange = NonNullable<StreamScope["time_range"]>;

class Store {
	readonly google = new FakeGoogle();
	readonly rows = new Map<string, RecordData>();
	deletes: string[] = [];
	notes: string[] = [];
	/** The last sync: [calendars found and events refused, calendars read]. */
	coverage: unknown[] = [];
	state: Record<string, unknown> = {};

	/** One sync through the runtime's own record gate. */
	async sync(time_range?: TimeRange, maxPagesPerCalendar = 200): Promise<void> {
		this.google.reads = [];
		this.deletes = [];
		this.notes = [];
		const requested = new Map<string, StreamScope>([
			["calendars", { name: "calendars" }],
			["events", { name: "events", ...(time_range ? { time_range } : {}) }],
		]);
		const saved = { ...this.state };
		const skipped = new Set<string>();
		const emit: CollectContext["emit"] = (message) => {
			if (message.type === "STATE") saved[message.stream] = message.cursor;
			if (message.type === "SKIP_RESULT" && !message.continuation)
				skipped.add(message.stream);
			if (message.type === "DETAIL_COVERAGE" && message.stream === "events") {
				this.coverage = [message.considered, message.covered];
				// DataConnect saves no position while a required key was not read.
				if (message.required_keys.length > message.hydrated_keys.length)
					skipped.add(message.stream);
			}
			if (message.type !== "RECORD") return Promise.resolve();
			if (
				message.op !== "delete" &&
				message.stream === "events" &&
				time_range &&
				isOutsideTimeRange(time_range, message.data.start)
			)
				throw new Error("Connector emitted RECORD outside declared time_range");
			const key = `${message.stream}:${String(message.key)}`;
			if (message.op !== "delete") this.rows.set(key, message.data);
			else if (this.rows.delete(key)) this.deletes.push(String(message.key));
			return Promise.resolve();
		};
		const gate = makeEmitRecord({
			requested,
			emit,
			emittedAt: "2026-12-14T00:00:00Z",
			validateRecord,
			isTombstone: isCalendarTombstone,
			timeRangeFieldFor: (stream) =>
				CONSENT_TIME_FIELDS.google_calendar?.[stream] ?? null,
		});
		await collectGoogleCalendar(
			{
				emit,
				emitRecord: gate.emit,
				isRecordSelected: gate.isSelected,
				progress: (note: string) => {
					this.notes.push(note);
					return Promise.resolve();
				},
				requestDetailGapPage: () => Promise.resolve([]),
				requested,
				state: this.state,
			} as unknown as CollectContext,
			{
				clientFactory: () => this.google,
				getAccessToken: () =>
					Promise.resolve({ accessToken: "fake", expiresAt: Date.now() + 1e6 }),
				maxPagesPerCalendar,
			},
		);
		// DataConnect saves no position for a stream with a refused record.
		assert.equal(gate.counters.totalSkipped, 0, "every record can be taken");
		for (const stream of skipped) saved[stream] = this.state[stream];
		// The runtime saves no position for a stream with a record held back by
		// the end of the range.
		if (gate.withheldAtOrAfterUntil.has("events")) saved.events = undefined;
		this.state = JSON.parse(JSON.stringify(saved));
	}

	events(): RecordData[] {
		return [...this.rows]
			.filter(([key]) => key.startsWith("events:"))
			.map(([, data]) => data);
	}

	/** Every stored event as "calendar event". */
	copies(): string[] {
		return this.events()
			.map((e) => `${String(e.calendar_id)} ${String(e.event_id ?? e.id)}`)
			.sort();
	}

	/** Rows and a position as version 0.1.38 left them: keyed by event id. */
	earlierVersion(calendars: Record<string, readonly string[]>): void {
		const events: Record<string, unknown> = {};
		for (const [calendarId, ids] of Object.entries(calendars)) {
			for (const id of ids)
				this.rows.set(`events:${id}`, { id, calendar_id: calendarId });
			events[calendarId] = {
				sync_token: String(this.google.calendars[calendarId]?.log.length ?? 1),
				fingerprints: Object.fromEntries(ids.map((id) => [id, "earlier"])),
			};
		}
		this.state = { events };
	}
}

const SINCE_2026 = { since: "2026-01-01T00:00:00Z" };
const JUNE = "2026-06-01T09:00:00Z";

test("a meeting on two calendars is kept once for each, and leaving one keeps the other", async () => {
	const store = new Store();
	store.google.put("me", timed("abc", JUNE));
	store.google.put("team", timed("abc", JUNE));
	await store.sync();
	assert.deepEqual(store.copies(), ["me abc", "team abc"]);

	store.google.remove("team", "abc");
	await store.sync();
	assert.deepEqual(store.copies(), ["me abc"]);
});

test("rows of earlier versions are replaced once, without a double or a loss", async () => {
	const store = new Store();
	store.google.put("me", timed("abc", JUNE), timed("mine", JUNE));
	store.google.put("team", timed("abc", JUNE), timed("theirs", JUNE));
	store.earlierVersion({ me: ["abc", "mine"], team: ["abc", "theirs", "old"] });
	const expected = ["me abc", "me mine", "team abc", "team theirs"];

	await store.sync();
	assert.deepEqual(store.copies(), expected);
	assert.deepEqual(store.deletes.sort(), ["abc", "mine", "old", "theirs"]);

	await store.sync();
	assert.deepEqual(store.google.reads, ["me:changes", "team:changes"]);
	assert.deepEqual(store.deletes, []);
	assert.deepEqual(store.copies(), expected);
});

test("every event of an earlier version is still there after three syncs", async () => {
	const store = new Store();
	store.google.put("me", timed("a", JUNE), timed("b", JUNE));
	store.earlierVersion({ me: ["a", "b"] });
	for (const reads of ["me:full", "me:changes", "me:changes"]) {
		await store.sync();
		assert.deepEqual(store.google.reads, [reads]);
		assert.deepEqual(store.copies(), ["me a", "me b"]);
		assert.deepEqual(
			store.events().map((e) => e.id),
			["me/a", "me/b"],
		);
	}
});

test("rows of an earlier version that no saved position names are replaced, not doubled", async () => {
	const store = new Store();
	const ids = ["a", "b", "c"];
	store.google.put("me", ...ids.map((id) => timed(id, JUNE)));
	for (const id of ids)
		store.rows.set(`events:${id}`, { id, calendar_id: "me" });
	store.google.pageSize = 1;
	for (const _run of ids) await store.sync(undefined, 1);
	assert.deepEqual(store.copies(), ["me a", "me b", "me c"]);
	assert.deepEqual(
		store.events().map((e) => e.id),
		["me/a", "me/b", "me/c"],
	);
});

test("an event DataConnect cannot take keeps the row it has", async () => {
	const store = new Store();
	const long = { summary: "x".repeat(4001) };
	store.google.put("me", timed("fine", JUNE), timed("long", JUNE, long));
	store.earlierVersion({ me: ["fine", "long"] });
	await store.sync();
	assert.deepEqual(store.copies(), ["me fine", "me long"]);
	assert.deepEqual(store.deletes, ["fine"]);

	store.google.put("me", timed("long", JUNE));
	await store.sync();
	assert.deepEqual(store.copies(), ["me fine", "me long"]);
	assert.ok(store.rows.has("events:me/long"));

	store.google.put("me", timed("long", JUNE, long));
	await store.sync();
	assert.equal(store.rows.get("events:me/long")?.summary, "long");
	store.google.put("me", timed("long", JUNE, { summary: "short" }));
	await store.sync();
	assert.equal(store.rows.get("events:me/long")?.summary, "short");
});

test("one event DataConnect cannot take holds back no position and no deletion, and is tried again", async () => {
	const store = new Store();
	const long = { summary: "x".repeat(4001) };
	const refused = /^1 event could not be copied/;
	store.google.put("me", timed("a", JUNE), timed("gone", JUNE));
	store.google.put("me", timed("bad", JUNE, long), timed("changed", JUNE));
	store.google.put("team", timed("theirs", JUNE));
	await store.sync();
	assert.deepEqual(store.coverage, [3, 2]);
	assert.equal(store.notes.filter((note) => refused.test(note)).length, 1);

	// Deleted while the position had expired, so only a full read can show it.
	store.google.remove("me", "gone");
	store.google.put("me", timed("changed", JUNE, long));
	store.google.tokensExpired = true;
	await store.sync();
	assert.deepEqual(store.copies(), ["me a", "me changed", "team theirs"]);
	assert.deepEqual(store.deletes, ["me/gone"]);
	assert.equal(store.rows.get("events:me/changed")?.summary, "changed");
	assert.deepEqual(store.coverage, [4, 2]);

	// Nothing changed at Google, and both events are still tried and counted.
	store.google.tokensExpired = false;
	await store.sync();
	assert.deepEqual([...store.google.reads].sort(), [
		"me:bad",
		"me:changed",
		"me:changes",
		"team:changes",
	]);
	assert.deepEqual(store.coverage, [4, 2]);
	assert.deepEqual(store.deletes, []);

	store.google.put("me", timed("bad", JUNE), timed("changed", JUNE));
	await store.sync();
	assert.deepEqual(store.copies(), [
		"me a",
		"me bad",
		"me changed",
		"team theirs",
	]);
	assert.deepEqual(store.coverage, [2, 2]);
	assert.equal(store.notes.filter((note) => refused.test(note)).length, 0);
	await store.sync();
	assert.deepEqual(store.google.reads, ["me:changes", "team:changes"]);
});

test("a refused event is remembered while a long calendar is paused", async () => {
	const store = new Store();
	const long = { summary: "x".repeat(4001) };
	store.google.put("me", timed("bad", JUNE, long), timed("b", JUNE));
	store.google.pageSize = 1;
	await store.sync(undefined, 1);
	await store.sync(undefined, 1);
	assert.deepEqual(store.copies(), ["me b"]);
	assert.deepEqual(store.coverage, [2, 1]);
	store.google.put("me", timed("bad", JUNE));
	store.google.put("me", timed("bad", JUNE, long));
	await store.sync(undefined, 2);
	assert.deepEqual(store.google.reads, ["me:bad", "me:changes"]);
	assert.deepEqual(store.coverage, [2, 1]);
});

test("a refused event of an earlier version whose row no position names is not doubled later", async () => {
	const store = new Store();
	const long = { summary: "x".repeat(4001) };
	store.google.put("me", timed("bad", JUNE, long));
	store.rows.set("events:bad", { id: "bad", calendar_id: "me" });
	await store.sync();
	await store.sync();
	store.google.put("me", timed("bad", JUNE));
	await store.sync();
	assert.deepEqual(
		store.events().map((e) => e.id),
		["me/bad"],
	);
});

test("a refused event that is deleted at Google leaves with the others", async () => {
	const store = new Store();
	const long = { summary: "x".repeat(4001) };
	store.google.put("me", timed("only", JUNE));
	await store.sync();
	store.google.put("me", timed("only", JUNE, long));
	await store.sync();
	assert.deepEqual(store.copies(), ["me only"]);
	store.google.remove("me", "only");
	await store.sync();
	assert.deepEqual(store.copies(), []);
	assert.deepEqual(store.coverage, [1, 1]);
});

test("one calendar entry DataConnect cannot take holds back no position and is tried again", async () => {
	const store = new Store();
	store.google.put("me", timed("mine", JUNE));
	store.google.put("team", timed("theirs", JUNE));
	store.google.put("left", timed("other", JUNE));
	await store.sync();
	const { team } = store.google.calendars;
	assert.ok(team);
	team.timeZone = "x".repeat(200);
	delete store.google.calendars.left;
	await store.sync();
	assert.ok(store.rows.has("calendars:team"));
	assert.equal(store.rows.has("calendars:left"), false);
	assert.ok(
		store.notes.some((note) =>
			note.startsWith("The details of 1 calendar could not be copied"),
		),
	);

	// The stored row is still known, so it leaves with its calendar.
	delete store.google.calendars.team;
	await store.sync();
	assert.equal(store.rows.has("calendars:team"), false);
});

test("an event deleted before the move to new ids was saved leaves no row", async () => {
	const store = new Store();
	store.google.put("me", timed("abc", JUNE), timed("kept", JUNE));
	store.google.put("team", timed("theirs", JUNE));
	store.earlierVersion({ me: ["abc", "kept"], team: ["theirs"] });
	// Google refuses one calendar, so DataConnect saves no position at all.
	store.google.missing.add("team");
	await store.sync();
	assert.deepEqual(store.copies(), ["me abc", "me kept", "team theirs"]);
	store.google.remove("me", "abc");
	await store.sync();
	assert.deepEqual(store.copies(), ["me kept", "team theirs"]);
});

test("a shared row of an earlier version stays until every calendar with it was read", async () => {
	const store = new Store();
	store.google.put("me", timed("abc", JUNE));
	store.google.put("team", timed("abc", JUNE));
	store.earlierVersion({ me: ["abc"], team: ["abc"] });
	store.google.missing.add("team");
	await store.sync();
	assert.deepEqual(store.copies(), ["me abc", "team abc"]);
	assert.deepEqual(store.deletes, []);

	store.google.missing.clear();
	await store.sync();
	assert.deepEqual(store.copies(), ["me abc", "team abc"]);
	assert.deepEqual(store.deletes, ["abc"]);
});

test("a removed calendar does not hold back a shared row of an earlier version", async () => {
	const store = new Store();
	store.google.put("me", timed("abc", JUNE));
	store.earlierVersion({ me: ["abc"], left: ["abc"] });
	await store.sync(SINCE_2026);
	assert.deepEqual(store.copies(), ["me abc"]);
	assert.deepEqual(store.deletes, ["abc"]);
});

test("replacing the rows of an earlier version survives a stop at the page limit", async () => {
	const store = new Store();
	const ids = ["a", "b", "c", "d"];
	store.google.put("me", ...ids.map((id) => timed(id, JUNE)));
	store.earlierVersion({ me: [...ids, "gone"] });
	store.google.pageSize = 1;
	for (let run = 0; run < 4; run += 1) {
		await store.sync(undefined, 1);
		const left = new Set(store.copies());
		for (const id of ids) assert.ok(left.has(`me ${id}`), `${id}, run ${run}`);
	}
	assert.deepEqual(
		store.copies(),
		ids.map((id) => `me ${id}`),
	);
});

test("a row of an earlier version outside today's limit is kept until the limit is lifted", async () => {
	const store = new Store();
	store.google.put(
		"me",
		timed("old", "2020-06-01T09:00:00Z"),
		timed("new", JUNE),
	);
	store.earlierVersion({ me: ["old", "new"] });
	for (const range of [SINCE_2026, SINCE_2026, undefined]) {
		await store.sync(range);
		assert.deepEqual(store.copies(), ["me new", "me old"]);
	}
	assert.deepEqual(
		store.events().map((e) => e.id),
		["me/new", "me/old"],
	);
});

test("a limit with an end, which saves no position, does not double earlier rows", async () => {
	const store = new Store();
	store.google.put(
		"me",
		timed("in", JUNE),
		timed("later", "2027-06-01T09:00:00Z"),
	);
	store.rows.set("events:in", { id: "in", calendar_id: "me" });
	await store.sync({ until: "2027-01-01T00:00:00Z" });
	assert.deepEqual(store.copies(), ["me in"]);
});

test("events deleted while the saved position had expired are removed", async () => {
	for (const range of [undefined, SINCE_2026]) {
		const store = new Store();
		store.google.put("me", timed("kept", JUNE), timed("gone", JUNE));
		await store.sync(range);
		store.google.remove("me", "gone");
		store.google.tokensExpired = true;
		await store.sync(range);
		assert.deepEqual(store.copies(), ["me kept"]);
	}
});

test("an empty full read deletes nothing and says so, and a later one with events does", async () => {
	const store = new Store();
	store.google.put("me", timed("a", JUNE), timed("b", JUNE));
	await store.sync();
	const { me } = store.google.calendars;
	assert.ok(me);
	store.google.calendars.me = { log: [] };
	store.google.tokensExpired = true;
	const kept = /listed no events.*kept/;
	await store.sync();
	assert.deepEqual(store.copies(), ["me a", "me b"]);
	assert.equal(store.notes.filter((note) => kept.test(note)).length, 1);

	store.google.calendars.me = me;
	store.google.remove("me", "b");
	await store.sync();
	assert.deepEqual(store.copies(), ["me a"]);
	assert.equal(store.notes.filter((note) => kept.test(note)).length, 0);
});

test("a full read that stops at the page limit removes only what no page showed", async () => {
	const store = new Store();
	store.google.put("me", ...["a", "b", "c"].map((id) => timed(id, JUNE)));
	await store.sync();
	store.google.remove("me", "b");
	store.google.tokensExpired = true;
	store.google.pageSize = 1;
	await store.sync(undefined, 1);
	assert.deepEqual(store.copies(), ["me a", "me b", "me c"]);
	await store.sync(undefined, 1);
	assert.deepEqual(store.copies(), ["me a", "me c"]);
});

test("a calendar the person removed leaves with its events, and comes back whole", async () => {
	const store = new Store();
	store.google.put("me", timed("mine", JUNE));
	store.google.put("team", timed("theirs", JUNE));
	await store.sync();
	const { team } = store.google.calendars;
	assert.ok(team);
	delete store.google.calendars.team;
	await store.sync();
	assert.deepEqual(store.copies(), ["me mine"]);
	assert.equal(store.rows.has("calendars:team"), false);

	store.google.calendars.team = team;
	await store.sync();
	assert.deepEqual(store.copies(), ["me mine", "team theirs"]);
	assert.equal(store.rows.has("calendars:team"), true);
});

test("signing in with another account deletes nothing of the first one", async () => {
	const store = new Store();
	store.google.put("me", timed("mine", JUNE));
	store.google.put("team", timed("theirs", JUNE));
	await store.sync();
	store.google.calendars = {};
	store.google.primary = "someone-else";
	store.google.put("someone-else", timed("new", JUNE));
	for (let run = 0; run < 3; run += 1) {
		await store.sync();
		assert.deepEqual(store.copies(), [
			"me mine",
			"someone-else new",
			"team theirs",
		]);
		assert.ok(store.rows.has("calendars:me"));
		assert.ok(store.rows.has("calendars:team"));
	}
});

test("a calendar that now shares only free or busy times keeps its events", async () => {
	const store = new Store();
	store.google.put("me", timed("mine", JUNE));
	store.google.put("team", timed("theirs", JUNE));
	await store.sync();
	store.google.calendars.team = { log: [], accessRole: "freeBusyReader" };
	store.google.tokensExpired = true;
	await store.sync();
	assert.deepEqual(store.copies(), ["me mine", "team theirs"]);
});

test("an empty calendar list is not proof that every calendar was removed", async () => {
	const store = new Store();
	store.google.put("me", timed("mine", JUNE));
	await store.sync();
	store.google.calendars = {};
	await store.sync();
	assert.deepEqual(store.copies(), ["me mine"]);
	assert.equal(store.rows.has("calendars:me"), true);
});

test("a cancelled date of a repeating event is kept with the date it replaces", async () => {
	const weekly = timed("weekly", "2026-06-02T09:00:00Z", {
		recurrence: ["RRULE:FREQ=WEEKLY"],
	});
	const tuesday = cancelledDate("weekly", "2026-06-09T09:00:00Z");
	const before = new Store();
	before.google.put("me", weekly, tuesday);
	await before.sync(SINCE_2026);
	const after = new Store();
	after.google.put("me", weekly);
	await after.sync();
	after.google.put("me", tuesday);
	await after.sync();
	for (const store of [before, after]) {
		const row = store.rows.get(`events:me/${tuesday.id}`);
		assert.equal(row?.status, "cancelled");
		assert.equal(row?.deleted, false);
		assert.equal(row?.recurring_event_id, "weekly");
		assert.equal(row?.original_start, "2026-06-09T09:00:00Z");
		assert.equal(row?.start, "2026-06-09T09:00:00Z");
	}
});

test("deleting a repeating event removes its changed dates, but not the series that follows it", async () => {
	const next = timed("weekly_R20260701T090000", "2026-07-01T09:00:00Z");
	for (const seriesFirst of [true, false]) {
		const store = new Store();
		store.google.put(
			"me",
			timed("weekly", JUNE),
			cancelledDate("weekly", "2026-06-09T09:00:00Z"),
			next,
		);
		await store.sync();
		assert.equal(store.copies().length, 3);
		const series = { id: "weekly", status: "cancelled" };
		const date = cancelledDate("weekly", "2026-06-16T09:00:00Z");
		store.google.put("me", ...(seriesFirst ? [series, date] : [date, series]));
		await store.sync();
		assert.deepEqual(store.copies(), [`me ${next.id}`]);
	}
});

test("all-day events are kept under a time limit, at the start of their day in the calendar's zone", async () => {
	const store = new Store();
	store.google.put(
		"me",
		allDay("birthday", "2026-03-05"),
		allDay("summer", "2026-07-01"),
		allDay("last-year", "2025-03-05"),
	);
	store.google.calendars.me = {
		log: store.google.calendars.me?.log ?? [],
		timeZone: "America/Chicago",
	};
	await store.sync(SINCE_2026);
	assert.deepEqual(
		store.events().map((e) => [e.event_id, e.start, e.start_date, e.all_day]),
		[
			["birthday", "2026-03-05T00:00:00-06:00", "2026-03-05", true],
			["summer", "2026-07-01T00:00:00-05:00", "2026-07-01", true],
		],
	);

	store.google.put("other", allDay("new-year", "2026-01-01"));
	store.google.calendars.other = {
		log: store.google.calendars.other?.log ?? [],
		timeZone: "Not/AZone",
	};
	await store.sync();
	assert.equal(
		store.rows.get("events:other/new-year")?.start,
		"2026-01-01T00:00:00Z",
	);
});

test("an event deleted under a time limit is removed", async () => {
	const store = new Store();
	store.google.put("me", timed("a", JUNE), allDay("b", "2026-03-05"));
	await store.sync(SINCE_2026);
	assert.equal(store.copies().length, 2);
	store.google.remove("me", "a");
	store.google.remove("me", "b");
	store.google.remove("me", "never-sent");
	await store.sync(SINCE_2026);
	assert.deepEqual(store.copies(), []);
});

test("an event deleted while a later limit left it out is removed once the limit is lifted", async () => {
	const store = new Store();
	store.google.put("me", timed("old", "2020-06-01T09:00:00Z"));
	await store.sync();
	store.google.remove("me", "old");
	await store.sync(SINCE_2026);
	assert.deepEqual(store.copies(), ["me old"]);
	await store.sync();
	assert.deepEqual(store.copies(), []);
});

test("a deleted event that comes back is stored again", async () => {
	const store = new Store();
	const event = timed("back", JUNE);
	store.google.put("me", event);
	await store.sync();
	store.google.remove("me", "back");
	await store.sync();
	assert.deepEqual(store.copies(), []);
	store.google.put("me", event);
	await store.sync();
	assert.deepEqual(store.copies(), ["me back"]);
});

test("a calendar hidden in Google's list is read too", async () => {
	const store = new Store();
	store.google.put("me", timed("mine", JUNE));
	store.google.put("quiet", timed("hidden", JUNE));
	store.google.hidden.add("quiet");
	await store.sync();
	assert.deepEqual(store.copies(), ["me mine", "quiet hidden"]);
});

test("a calendar Google no longer finds does not stop the others", async () => {
	const store = new Store();
	store.google.put("dead", timed("x", JUNE));
	store.google.put("me", timed("mine", JUNE));
	store.google.missing.add("dead");
	await store.sync();
	assert.deepEqual(store.copies(), ["me mine"]);
});

test("a calendar Google always refuses does not hold back the others", async () => {
	const store = new Store();
	store.google.put("dead", timed("x", JUNE));
	store.google.put("me", timed("mine", JUNE), timed("gone", JUNE));
	store.google.missing.add("dead");
	await store.sync();
	store.google.remove("me", "gone");
	await store.sync();
	assert.deepEqual(store.google.reads, ["dead:full", "me:changes"]);
	assert.deepEqual(store.copies(), ["me mine"]);
	assert.deepEqual(store.coverage, [2, 1]);
	assert.ok(
		store.notes.some((note) => /^1 calendar could not be read/.test(note)),
	);

	store.google.missing.clear();
	await store.sync();
	assert.deepEqual(store.copies(), ["dead x", "me mine"]);
	assert.deepEqual(store.coverage, [2, 2]);
});

test("the fake answers a missing calendar and an expired position as Google does", async () => {
	const google = new FakeGoogle();
	google.put("me", timed("a", JUNE));
	google.tokensExpired = true;
	await assert.rejects(
		google.listEventsPage("me", { syncToken: "1" }),
		CalendarSyncTokenExpiredError,
	);
	google.missing.add("me");
	await assert.rejects(google.listEventsPage("me", {}), CalendarApiError);
});
