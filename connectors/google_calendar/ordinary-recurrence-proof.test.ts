// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import type {
	CollectContext,
	EmittedMessage,
	RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import type { CalendarEvent, CalendarListEntry, EventsPage } from "./api.ts";
import { collectGoogleCalendar } from "./index.ts";
import { recordFingerprint } from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import { eventsSchema } from "./schemas.ts";

const calendar: CalendarListEntry = {
	id: "invented-calendar",
	summary: "Invented calendar",
	primary: true,
	accessRole: "owner",
	timeZone: "America/Denver",
};

// The official Events schema says start.timeZone defines the zone used to
// expand recurring events, and is required for them:
// https://developers.google.com/workspace/calendar/api/v3/reference/events
// Denver and Phoenix have the same UTC offset in January, but different
// offsets in July. The weekly meeting's first instant need not change.
function weekly(timeZone: string, updated: string): CalendarEvent {
	return {
		id: "inventedseries",
		attendees: [],
		description: null,
		start: { date: null, dateTime: "2026-01-05T09:00:00-07:00", timeZone },
		end: { date: null, dateTime: "2026-01-05T10:00:00-07:00", timeZone },
		htmlLink: null,
		location: null,
		organizer: null,
		originalStartTime: null,
		recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO"],
		recurringEventId: null,
		status: "confirmed",
		summary: "Weekly invented meeting",
		updated,
	};
}

function makeHarness() {
	const positions: Record<string, unknown> = {};
	const stored = new Map<string, RecordData>();
	const emittedPerSync: number[] = [];
	const streams = [{ name: "events" }];
	const visits: Array<{ sync: string | undefined; page: string | undefined }> =
		[];
	return { positions, stored, emittedPerSync, sync, visits };

	async function sync(
		n: number,
		events: CalendarEvent[],
		backfill?: (page: string | undefined) => EventsPage,
	) {
		const messages: EmittedMessage[] = [];
		let emitted = 0;
		const ctx = {
			assist: async () => "asst_test",
			capture: null,
			completeAssistance: async () => {},
			credentials: {},
			detailGaps: [],
			emit: async (msg: EmittedMessage) => {
				messages.push(msg);
			},
			emitRecord: async (stream: string, data: RecordData) => {
				if (
					stream === "events" &&
					String(data.id).startsWith(calendar.id + "/")
				) {
					stored.set(String(data.id), data);
					emitted++;
				}
			},
			emittedAt: "2026-01-09T00:00:00Z",
			progress: async () => {},
			requested: new Map(streams.map((s) => [s.name, s])),
			requestDetailGapPage: async () => [],
			scope: { streams },
			sendInteraction: async () => ({
				request_id: "int_test",
				status: "cancelled",
				type: "INTERACTION_RESPONSE",
			}),
			state: positions,
		} as CollectContext;
		await collectGoogleCalendar(ctx, {
			clientFactory: () => ({
				listCalendars: async () => [calendar],
				listEventsPage: async (_calendarId, options): Promise<EventsPage> => {
					visits.push({ sync: options.syncToken, page: options.pageToken });
					if (n > 1 && !options.syncToken) {
						assert.ok(backfill, "unexpected backfill");
						return backfill(options.pageToken);
					}
					assert.equal(
						options.syncToken,
						n === 1 ? undefined : `sync-${n - 1}`,
					);
					return { events, nextPageToken: null, nextSyncToken: `sync-${n}` };
				},
			}),
			maxPagesPerCalendar: 2,
			getAccessToken: async () => ({
				accessToken: "fictional-local-only",
				expiresAt: 0,
			}),
		});
		assert.ok(
			!messages.some(
				(m) => m.type === "SKIP_RESULT" || m.type === "DETAIL_GAP",
			),
		);
		const state = messages.findLast(
			(m) => m.type === "STATE" && m.stream === "events",
		);
		assert.ok(state && state.type === "STATE");
		assert.equal(
			(state.cursor as Record<string, { sync_token: string }>)[calendar.id]
				?.sync_token,
			`sync-${n}`,
		);
		positions.events = state.cursor;
		emittedPerSync.push(emitted);
	}
}
function idFor(calendarId: string) {
	return calendarId + "/inventedseries";
}

test("changing a weekly meeting's recurrence zone must survive the sync even when its first instant is unchanged", async () => {
	const { stored, emittedPerSync, sync } = makeHarness();
	await sync(1, [weekly("America/Denver", "2026-01-01T00:00:00Z")]);
	const id = idFor(calendar.id);
	assert.equal(stored.get(id)?.start, "2026-01-05T09:00:00-07:00");
	await sync(2, [weekly("America/Phoenix", "2026-01-06T00:00:00Z")]);
	await sync(3, []);
	await sync(4, []);
	assert.equal(stored.size, 1);
	assert.ok(
		emittedPerSync[1]! > 0,
		"a recurrence-zone edit must not be silently mistaken for an unchanged event",
	);
	assert.deepEqual(emittedPerSync, [1, 1, 0, 0]);
	assert.equal(stored.get(id)?.start_tzid, "America/Phoenix");
	assert.equal(stored.get(id)?.end_tzid, "America/Phoenix");
	assert.equal(stored.get(id)?.start, "2026-01-05T09:00:00-07:00");
});

test("only the start zone changes, and missing zones are recorded as null", async () => {
	const { stored, emittedPerSync, sync } = makeHarness();
	const first = weekly("America/Denver", "2026-01-01T00:00:00Z");
	await sync(1, [first]);
	const next = {
		...first,
		start: { ...first.start!, timeZone: "America/Phoenix" },
		updated: "2026-01-06T00:00:00Z",
	};
	await sync(2, [next]);
	assert.equal(stored.get(idFor(calendar.id))?.start_tzid, "America/Phoenix");
	assert.equal(stored.get(idFor(calendar.id))?.end_tzid, "America/Denver");
	const zoneless = {
		...next,
		recurrence: null,
		start: { ...next.start, timeZone: null },
		end: { ...next.end!, timeZone: null },
	};
	await sync(3, [zoneless]);
	await sync(4, []);
	await sync(5, []);
	assert.deepEqual(emittedPerSync, [1, 1, 1, 0, 0]);
	const record = stored.get(idFor(calendar.id));
	assert.equal(record?.start_tzid, null);
	assert.equal(record?.end_tzid, null);
	assert.ok(eventsSchema.safeParse(record).success);
});

test("an old fingerprint keeps its sync token and is refreshed once when the event next changes", async () => {
	const { positions, stored, emittedPerSync, sync } = makeHarness();
	const event = weekly("America/Denver", "2026-01-01T00:00:00Z");
	await sync(1, [event]);
	const id = idFor(calendar.id);
	const legacy = { ...stored.get(id)! };
	delete legacy.start_tzid;
	delete legacy.end_tzid;
	assert.ok(eventsSchema.safeParse(legacy).success, "old record remains valid");
	stored.set(id, legacy);
	const cursor = positions.events as Record<
		string,
		{ fingerprints: Record<string, string> }
	>;
	cursor[calendar.id]!.fingerprints[id] = recordFingerprint(legacy, [
		"updated",
	]);
	await sync(2, []);
	assert.equal(emittedPerSync[1], 0, "no forced replay of unchanged history");
	await sync(3, [{ ...event, updated: "2026-01-06T00:00:00Z" }]);
	await sync(4, []);
	await sync(5, []);
	assert.deepEqual(emittedPerSync, [1, 0, 1, 0, 0]);
	assert.equal(stored.get(id)?.start_tzid, "America/Denver");
	assert.equal(stored.get(id)?.end_tzid, "America/Denver");
});

test("a legacy calendar backfills only changed zone metadata across bounded syncs, after new changes", async () => {
	const { positions, stored, emittedPerSync, sync, visits } = makeHarness();
	const oldA = weekly("America/Denver", "2026-01-01T00:00:00Z");
	const oldB = { ...oldA, id: "secondseries" };
	const noZone = {
		...oldA,
		id: "zoneless",
		recurrence: null,
		start: { ...oldA.start!, timeZone: null },
		end: { ...oldA.end!, timeZone: null },
	};
	const allDay = {
		...oldA,
		id: "day",
		recurrence: null,
		start: { date: "2026-01-05", dateTime: null, timeZone: "America/Denver" },
		end: { date: "2026-01-06", dateTime: null, timeZone: "America/Denver" },
	};
	await sync(1, [oldA, oldB, noZone, allDay]);
	const initialAllDay = stored.get(calendar.id + "/day");
	type Saved = {
		fingerprints: Record<string, string>;
		zone_backfill?: { done?: true; page_token?: string };
		sync_token: string;
	};
	const saved = () => (positions.events as Record<string, Saved>)[calendar.id]!;
	delete saved().zone_backfill;
	for (const [id, data] of stored) {
		const legacy = { ...data };
		delete legacy.start_tzid;
		delete legacy.end_tzid;
		stored.set(id, legacy);
		saved().fingerprints[id] = recordFingerprint(legacy, ["updated"]);
	}
	visits.length = 0;
	await sync(2, [], (page) => {
		assert.equal(page, undefined);
		return { events: [oldA], nextPageToken: "backfill-2", nextSyncToken: null };
	});
	assert.deepEqual(visits, [
		{ sync: "sync-1", page: undefined },
		{ sync: undefined, page: undefined },
	]);
	assert.deepEqual(saved().zone_backfill, { page_token: "backfill-2" });
	assert.equal(saved().sync_token, "sync-2");
	assert.equal(stored.get(idFor(calendar.id))?.start_tzid, "America/Denver");
	assert.equal(
		stored.get(calendar.id + "/secondseries")?.start_tzid,
		undefined,
	);
	visits.length = 0;
	const changedB = {
		...weekly("America/Phoenix", "2026-01-06T00:00:00Z"),
		id: "secondseries",
		summary: "New meeting summary",
	};
	await sync(3, [changedB], (page) => {
		assert.equal(page, "backfill-2");
		return {
			events: [oldB, noZone, allDay],
			nextPageToken: null,
			nextSyncToken: "independent-backfill-token",
		};
	});
	assert.deepEqual(visits, [
		{ sync: "sync-2", page: undefined },
		{ sync: undefined, page: "backfill-2" },
	]);
	assert.deepEqual(saved().zone_backfill, { done: true });
	assert.equal(saved().sync_token, "sync-3");
	assert.equal(
		stored.get(calendar.id + "/secondseries")?.summary,
		"New meeting summary",
	);
	assert.equal(
		stored.get(calendar.id + "/secondseries")?.start_tzid,
		"America/Phoenix",
	);
	assert.equal(stored.get(calendar.id + "/zoneless")?.start_tzid, undefined);
	assert.equal(stored.get(calendar.id + "/day")?.start_tzid, undefined);
	await sync(4, []);
	await sync(5, []);
	assert.deepEqual(emittedPerSync, [4, 1, 1, 0, 0]);
	assert.equal(stored.size, 4);
	assert.equal(initialAllDay?.start_tzid, null);
	assert.equal(initialAllDay?.end_tzid, null);
});

/** Turns the stored rows and the position into those of a version without zones. */
function forgetZones(harness: ReturnType<typeof makeHarness>) {
	const saved = (
		harness.positions.events as Record<
			string,
			{ fingerprints: Record<string, string>; zone_backfill?: unknown }
		>
	)[calendar.id]!;
	delete saved.zone_backfill;
	for (const [id, data] of harness.stored) {
		const legacy = { ...data };
		delete legacy.start_tzid;
		delete legacy.end_tzid;
		harness.stored.set(id, legacy);
		saved.fingerprints[id] = recordFingerprint(legacy, ["updated"]);
	}
}

test("a page of older data does not bring back a zone that the event lost meanwhile", async () => {
	const harness = makeHarness();
	const oldA = weekly("America/Denver", "2026-01-01T00:00:00Z");
	const oldB = { ...oldA, id: "secondseries" };
	await harness.sync(1, [oldA, oldB]);
	forgetZones(harness);
	await harness.sync(2, [], () => ({
		events: [oldA],
		nextPageToken: "backfill-2",
		nextSyncToken: null,
	}));
	const lost = {
		...oldB,
		start: { ...oldB.start!, timeZone: null },
		end: { ...oldB.end!, timeZone: null },
		summary: "Renamed",
	};
	// The page fails in the sync that brings the change, and comes in the next.
	await harness.sync(3, [lost], () => {
		throw new TypeError("fetch failed");
	});
	await harness.sync(4, [{ ...lost, summary: oldB.summary }], () => {
		throw new TypeError("fetch failed");
	});
	await harness.sync(5, [], (page) => {
		assert.equal(page, "backfill-2");
		return { events: [oldB], nextPageToken: null, nextSyncToken: "x" };
	});
	const row = harness.stored.get(calendar.id + "/secondseries");
	assert.equal(row?.start_tzid ?? null, null);
	assert.deepEqual(
		(harness.positions.events as Record<string, { zone_backfill: unknown }>)[
			calendar.id
		]!.zone_backfill,
		{ done: true },
	);
});

test("a zone name that is too long does not cost the event", async () => {
	const { stored, sync } = makeHarness();
	await sync(1, [weekly("X".repeat(200), "2026-01-01T00:00:00Z")]);
	assert.equal(stored.get(idFor(calendar.id))?.start_tzid, null);
});
