// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type CollectContext,
	type EmittedMessage,
	makeEmitRecord,
	type StreamScope,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { CONSENT_TIME_FIELDS } from "../../packages/polyfill-connectors/src/generated/consent-time-fields.generated.ts";
import {
	type CalendarEvent,
	CalendarSyncTokenExpiredError,
	type EventsPage,
} from "./api.ts";
import { type CalendarClientLike, collectGoogleCalendar } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const since = (instant: string) => ({ time_range: { since: instant } });
const SINCE_2026 = since("2026-01-01T00:00:00Z");

function event(id: string, dateTime: string | null): CalendarEvent {
	return {
		attendees: [],
		description: null,
		end: null,
		htmlLink: null,
		id,
		location: null,
		organizer: null,
		originalStartTime: null,
		recurrence: null,
		recurringEventId: null,
		start: { date: dateTime ? null : "2026-03-01", dateTime, timeZone: null },
		status: "confirmed",
		summary: id,
		updated: null,
	};
}

/**
 * One calendar with Google's sync rules: a full listing returns the live
 * events, and a sync token returns only what changed after it was issued,
 * deletions included. `reads` records which kind each request was.
 */
class FakeGoogle implements CalendarClientLike {
	reads: string[] = [];
	tokensExpired = false;
	private readonly pageSize: number;
	private changes: CalendarEvent[];

	constructor(events: CalendarEvent[], pageSize = 100) {
		this.changes = events;
		this.pageSize = pageSize;
	}

	change(next: CalendarEvent): void {
		this.changes = [...this.changes, next];
	}

	delete(id: string): void {
		this.change({ ...event(id, null), start: null, status: "cancelled" });
	}

	listCalendars() {
		return Promise.resolve([
			{
				accessRole: "owner",
				id: "cal",
				primary: true,
				summary: null,
				timeZone: null,
			},
		]);
	}

	listEventsPage(
		_calendarId: string,
		{ pageToken, syncToken }: { pageToken?: string; syncToken?: string },
	): Promise<EventsPage> {
		this.reads.push(syncToken ? "changes" : "full");
		if (syncToken && this.tokensExpired) {
			throw new CalendarSyncTokenExpiredError();
		}
		const latest = new Map(
			this.changes.slice(Number(syncToken ?? 0)).map((e) => [e.id, e]),
		);
		const listed = [...latest.values()].filter(
			(e) => syncToken || e.status !== "cancelled",
		);
		const from = Number(pageToken ?? 0);
		const to = from + this.pageSize;
		const last = to >= listed.length;
		return Promise.resolve({
			events: listed.slice(from, to),
			nextPageToken: last ? null : String(to),
			nextSyncToken: last ? String(this.changes.length) : null,
		});
	}
}

const threeEvents = (): CalendarEvent[] => [
	event("old", "2020-06-01T09:00:00Z"),
	event("recent", "2026-06-01T09:00:00Z"),
	event("all-day", null),
];

/** One sync through the runtime's own record gate; `state` is what it saved. */
async function sync(
	google: FakeGoogle,
	state: Record<string, unknown> = {},
	scope: Omit<StreamScope, "name"> = {},
	maxPagesPerCalendar = 200,
) {
	google.reads = [];
	const messages: EmittedMessage[] = [];
	const emit = (message: EmittedMessage): Promise<void> => {
		messages.push(message);
		return Promise.resolve();
	};
	const requested = new Map<string, StreamScope>([
		["events", { name: "events", ...scope }],
	]);
	const gate = makeEmitRecord({
		requested,
		emit,
		emittedAt: "2026-12-14T00:00:00Z",
		validateRecord,
		isTombstone: (_stream, data) => data.deleted === true,
		timeRangeFieldFor: (stream) =>
			CONSENT_TIME_FIELDS.google_calendar?.[stream] ?? null,
	});
	await collectGoogleCalendar(
		{
			emit,
			emitRecord: gate.emit,
			isRecordSelected: gate.isSelected,
			progress: () => Promise.resolve(),
			requested,
			state,
		} as unknown as CollectContext,
		{
			clientFactory: () => google,
			getAccessToken: () =>
				Promise.resolve({ accessToken: "fake", expiresAt: Date.now() + 1e6 }),
			maxPagesPerCalendar,
		},
	);

	const saved: Record<string, unknown> = { ...state };
	const deleted: unknown[] = [];
	const sent: unknown[] = [];
	for (const message of messages) {
		if (message.type === "RECORD") {
			const id = String(message.data.id).replace("cal/", "");
			(message.op === "delete" ? deleted : sent).push(id);
		} else if (message.type === "STATE") {
			saved[message.stream] = message.cursor;
		}
	}
	return {
		deleted,
		reads: google.reads,
		sent,
		state: saved,
		withheldAtOrAfterUntil: gate.withheldAtOrAfterUntil,
	};
}

test("a full sync after a time-limited one sends the events the limit held back, then reads only changes", async () => {
	const google = new FakeGoogle(threeEvents());
	const narrow = await sync(google, {}, SINCE_2026);
	assert.deepEqual(narrow.sent, ["recent", "all-day"]);

	const full = await sync(google, narrow.state);
	assert.deepEqual(full.sent, ["old"]);

	const next = await sync(google, full.state);
	assert.deepEqual(next.sent, []);
	assert.deepEqual(next.reads, ["changes"]);
});

test("an earlier limit sends the events between the two limits", async () => {
	const google = new FakeGoogle([
		...threeEvents(),
		event("2023", "2023-06-01T09:00:00Z"),
	]);
	const narrow = await sync(google, {}, SINCE_2026);
	const wider = await sync(
		google,
		narrow.state,
		since("2023-01-01T00:00:00+02:00"),
	);
	assert.deepEqual(wider.sent, ["2023"]);
	const full = await sync(google, wider.state);
	assert.deepEqual(full.sent, ["old"]);
});

test("a limit that stays the same or moves forward reads only changes", async () => {
	const google = new FakeGoogle(threeEvents());
	let { state } = await sync(google, {}, SINCE_2026);
	for (const instant of [
		"2026-01-01T00:00:00Z",
		"2026-01-01T02:00:00+02:00",
		"2026-02-01T00:00:00Z",
		"2026-03-01T00:00:00Z",
	]) {
		const run = await sync(google, state, since(instant));
		assert.deepEqual(run.reads, ["changes"], instant);
		state = run.state;
	}
});

test("an event changed during a time-limited sync is sent by the next full sync", async () => {
	const google = new FakeGoogle(threeEvents());
	const first = await sync(google);
	google.change({ ...event("old", "2020-06-01T09:00:00Z"), summary: "edited" });
	const narrow = await sync(google, first.state, SINCE_2026);
	assert.deepEqual(narrow.reads, ["changes"]);
	assert.deepEqual(narrow.sent, []);

	const full = await sync(google, narrow.state);
	assert.deepEqual(full.sent, ["old"]);
});

test("widening the limit still delivers an event deleted since the last sync", async () => {
	const google = new FakeGoogle(threeEvents());
	const narrow = await sync(google, {}, SINCE_2026);
	google.delete("recent");
	const full = await sync(google, narrow.state);
	assert.deepEqual(full.deleted, ["recent"]);
	assert.deepEqual(full.sent, ["old"]);
});

test("widening the limit with an expired sync token reads the calendar in full once", async () => {
	const google = new FakeGoogle(threeEvents());
	const narrow = await sync(google, {}, SINCE_2026);
	google.tokensExpired = true;
	const full = await sync(google, narrow.state);
	assert.deepEqual(full.sent, ["old"]);
	assert.deepEqual(full.reads, ["changes", "full"]);
});

test("a widened read that stops at the page limit resumes until every event is sent", async () => {
	for (const pagesRead of [1, 200]) {
		const google = new FakeGoogle(threeEvents(), 1);
		const narrow = await sync(google, {}, SINCE_2026, pagesRead);
		google.change(event("new-1", "2026-07-01T09:00:00Z"));
		google.change(event("new-2", "2026-07-02T09:00:00Z"));

		const sent = new Set(narrow.sent);
		let { state } = narrow;
		for (let run = 0; run < 8; run += 1) {
			const wide = await sync(google, state, {}, 1);
			for (const id of wide.sent) sent.add(id);
			state = wide.state;
		}
		assert.deepEqual(
			[...sent].sort(),
			["all-day", "new-1", "new-2", "old", "recent"],
			`first sync read up to ${String(pagesRead)} page(s)`,
		);
	}
});

test("the runtime still learns of an event held back by the end of the range", async () => {
	const { sent, withheldAtOrAfterUntil } = await sync(
		new FakeGoogle(threeEvents()),
		{},
		{ time_range: { until: "2026-01-01T00:00:00Z" } },
	);
	assert.deepEqual(sent, ["old"]);
	assert.deepEqual([...withheldAtOrAfterUntil], ["events"]);
});
