// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type {
	CollectContext,
	EmittedMessage,
	RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import type { CalendarEvent, EventsPage } from "./api.ts";
import { CalendarApiError } from "./api.ts";
import { collectGoogleCalendar } from "./index.ts";

const PAGE_SIZE = 2;

function event(id: string): CalendarEvent {
	return {
		id,
		attendees: [],
		description: null,
		end: null,
		htmlLink: null,
		location: null,
		organizer: null,
		originalStartTime: null,
		recurrence: null,
		recurringEventId: null,
		start: { date: null, dateTime: "2026-08-01T09:00:00Z", timeZone: "UTC" },
		status: "confirmed",
		summary: "Synthetic event",
		updated: "2026-08-01T00:00:00Z",
	};
}

/**
 * Google's documented paging: a page token carries the point the listing began,
 * and the sync token on the last page returns everything added since that point.
 * https://developers.google.com/workspace/calendar/api/guides/sync
 */
class SyntheticCalendar {
	readonly events: CalendarEvent[];
	failAtRequest = 0;
	/** Further calendars that the owner lists but may not read. */
	refused: string[] = [];
	requests = 0;

	constructor(count: number) {
		this.events = Array.from({ length: count }, (_, i) => event(`old-${i}`));
	}

	listCalendars() {
		return Promise.resolve(
			["primary", ...this.refused].map((id) => ({
				id,
				summary: "Synthetic",
				primary: id === "primary",
				accessRole: "owner",
				timeZone: null,
			})),
		);
	}

	listEventsPage(
		calendarId: string,
		options: { pageToken?: string; syncToken?: string },
	): Promise<EventsPage> {
		if (this.refused.includes(calendarId))
			return Promise.reject(new CalendarApiError(403, "synthetic refusal"));
		this.requests += 1;
		if (this.requests === this.failAtRequest)
			return Promise.reject(new CalendarApiError(400, "synthetic stop"));
		// Token form: "<offset>:<end>" over the append-only event list.
		const [offset, end] = options.pageToken
			? (options.pageToken.split(":").map(Number) as [number, number])
			: [Number(options.syncToken ?? 0), this.events.length];
		const next = Math.min(offset + PAGE_SIZE, end);
		return Promise.resolve({
			events: this.events.slice(offset, next),
			nextPageToken: next < end ? `${next}:${end}` : null,
			nextSyncToken: next < end ? null : String(end),
		});
	}
}

async function run(
	calendar: SyntheticCalendar,
	events: unknown,
	maxPagesPerCalendar: number,
) {
	const messages: EmittedMessage[] = [];
	const ids: string[] = [];
	const streams = [{ name: "events" }];
	const state = events === undefined ? {} : { events };
	const ctx = {
		emit: (message: EmittedMessage) => {
			messages.push(message);
			return Promise.resolve();
		},
		emitRecord: (_stream: string, data: RecordData) => {
			if (!data.deleted) ids.push(String(data.id));
			return Promise.resolve();
		},
		progress: () => Promise.resolve(),
		requested: new Map(streams.map((stream) => [stream.name, stream])),
		state,
	} as unknown as CollectContext;
	let error: unknown;
	try {
		await collectGoogleCalendar(ctx, {
			clientFactory: () => calendar,
			getAccessToken: () =>
				Promise.resolve({ accessToken: "synthetic", expiresAt: 0 }),
			maxPagesPerCalendar,
		});
	} catch (cause) {
		error = cause;
	}
	const saved = messages.findLast((message) => message.type === "STATE");
	return {
		coverage: messages.find((message) => message.type === "DETAIL_COVERAGE"),
		error,
		ids,
		skips: messages.filter((message) => message.type === "SKIP_RESULT"),
		state: saved?.type === "STATE" ? saved.cursor : events,
	};
}

test("a calendar longer than one run is complete after several, with events added in between", async () => {
	const calendar = new SyntheticCalendar(10);
	const collected: string[] = [];
	const skips: unknown[] = [];
	let state: unknown;
	for (let index = 0; index < 4; index += 1) {
		const result = await run(calendar, state, 2);
		assert.equal(result.error, undefined);
		collected.push(...result.ids);
		skips.push(
			result.skips.map(({ reason, continuation }) => [reason, continuation]),
		);
		// DataConnect saves no position when a required key was not read.
		assert.deepEqual(
			result.coverage?.required_keys,
			result.coverage?.hydrated_keys,
		);
		state = result.state;
		if (index < 2) calendar.events.push(event(`new-${index}`));
	}
	const paused = [
		"page_budget_deferred",
		{
			boundary: "calendars",
			considered: 1,
			covered: 1,
			owner: "runtime",
			remaining: true,
			slice_end: 1,
			slice_start: 0,
		},
	];
	assert.deepEqual(skips, [[paused], [paused], [], []]);
	assert.equal(new Set(collected).size, collected.length, "nothing twice");
	assert.deepEqual(
		[...collected].sort(),
		calendar.events.map(({ id }) => `primary/${id}`).sort(),
		"nothing skipped",
	);
});

test("a run that stops in the middle continues from the last saved page", async () => {
	const calendar = new SyntheticCalendar(10);
	const first = await run(calendar, undefined, 2);
	// The next run reads one page, then dies before it can save a position.
	calendar.failAtRequest = calendar.requests + 2;
	const stopped = await run(calendar, first.state, 3);
	assert.ok(stopped.error, "the stop must end the run");
	assert.deepEqual(stopped.state, first.state);
	const resumed = await run(calendar, stopped.state, 3);
	assert.equal(resumed.error, undefined);
	assert.deepEqual(resumed.skips, []);
	const saved = [...first.ids, ...resumed.ids];
	assert.equal(new Set(saved).size, saved.length, "nothing twice");
	assert.deepEqual(
		saved,
		calendar.events.map(({ id }) => `primary/${id}`),
	);
});

test("a calendar that may not be read is not reported as more to come", async () => {
	const calendar = new SyntheticCalendar(10);
	calendar.refused = ["refused"];
	const result = await run(calendar, undefined, 2);
	assert.equal(result.error, undefined);
	assert.deepEqual(
		result.skips.map((skip) => [skip.reason, skip.continuation?.considered]),
		[["page_budget_deferred", 1]],
	);
	// The refused calendar is a gap in the coverage, and no required key.
	assert.deepEqual(result.coverage?.required_keys, []);
	assert.equal(result.coverage?.considered, 2);
	assert.equal(result.coverage?.covered, 1);
});

test("when Google refuses every calendar, the stream is skipped", async () => {
	const calendar = new SyntheticCalendar(10);
	calendar.refused = ["primary", "refused"];
	const result = await run(calendar, undefined, 2);
	assert.deepEqual(
		result.skips.map((skip) => [skip.reason, skip.continuation]),
		[["calendar_events_access_denied", undefined]],
	);
	assert.equal(result.state, undefined);
});
