// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type {
	CollectContext,
	EmittedMessage,
	RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { itemNotRead, type ItemNotRead } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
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

	getEvent(calendarId: string, id: string): Promise<CalendarEvent> {
		this.requests += 1;
		const found = calendarId === "primary" && this.events.find((entry) => entry.id === id);
		return found ? Promise.resolve(found) : Promise.reject(new CalendarApiError(404, "synthetic absence"));
	}
}

async function run(
	calendar: SyntheticCalendar,
	events: unknown,
	maxPagesPerCalendar: number,
	options: { storedGaps?: boolean; gaps?: CollectContext["detailGaps"]; recoveryOnly?: boolean } = {},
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
		emitRecord: (stream: string, data: RecordData) => {
			if (!data.deleted) ids.push(String(data.id));
			messages.push({ type: "RECORD", stream, data } as EmittedMessage);
			return Promise.resolve();
		},
		itemNotRead: (item: ItemNotRead) => {
			messages.push(itemNotRead(item, options.storedGaps ? new Set(["connector_transform_failed"]) : new Set()));
			return Promise.resolve();
		},
		detailGaps: options.gaps ?? [],
		requestDetailGapPage: () => Promise.resolve([]),
		recoveryOnly: options.recoveryOnly ?? false,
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
		messages,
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
test("a long calendar passes one refused event as debt and later repairs it", async () => {
	const calendar = new SyntheticCalendar(10);
	calendar.events[0] = { ...event("old-0"), summary: "x".repeat(4001) };
	const first = await run(calendar, undefined, 2, { storedGaps: true });
	assert.equal(first.error, undefined);
	assert.deepEqual(first.ids, ["primary/old-1", "primary/old-2", "primary/old-3"]);
	const gap = first.messages.find((message) => message.type === "DETAIL_GAP");
	assert.ok(gap && gap.type === "DETAIL_GAP");
	assert.equal(gap.record_key, "primary/old-0");
	assert.ok(gap.detail_locator);
	assert.equal(gap.detail_locator.calendar_id, "primary");
	// Released versions noted the gap under Google's own id.
	const pending = [{
		gap_id: "fixture-gap", stream: "events", status: "pending" as const,
		record_key: "old-0", detail_locator: gap.detail_locator,
	}];
	assert.deepEqual(first.skips.map((skip) => skip.reason), ["page_budget_deferred"]);
	let state = first.state;
	const ids = [...first.ids];
	for (let pass = 0; pass < 3; pass += 1) {
		const before = calendar.requests;
		const next = await run(calendar, state, 2, { storedGaps: true, gaps: pending });
		assert.equal(next.error, undefined);
		assert.ok(calendar.requests - before <= 2, "repair work shares the page budget");
		assert.ok(!next.messages.some((message) => message.type === "DETAIL_GAP_RECOVERED"));
		ids.push(...next.ids);
		state = next.state;
	}
	const position = state as Record<string, { sync_token?: string; next_page_token?: string }>;
	assert.equal(position.primary?.next_page_token, undefined);
	assert.equal(position.primary?.sync_token, "10");
	assert.deepEqual(ids, calendar.events.slice(1).map(({ id }) => `primary/${id}`));

	calendar.events.shift();
	const absent = await run(calendar, state, 2, { storedGaps: true, gaps: pending, recoveryOnly: true });
	assert.deepEqual(absent.ids, []);
	assert.ok(!absent.messages.some((message) => message.type === "DETAIL_GAP_RECOVERED"));
	assert.deepEqual(absent.state, state, "absence is no deletion or state movement");

	calendar.events.unshift(event("old-0"));
	const repaired = await run(calendar, state, 2, { storedGaps: true, gaps: pending, recoveryOnly: true });
	assert.deepEqual(repaired.ids, ["primary/old-0"]);
	const re = repaired.messages.findIndex((message) => message.type === "RECORD");
	const ack = repaired.messages.findIndex((message) => message.type === "DETAIL_GAP_RECOVERED");
	assert.ok(re >= 0 && ack > re);
	assert.deepEqual(repaired.state, state);
});

test("a host without stored gaps gets a notice and the position names the refused event", async () => {
	const calendar = new SyntheticCalendar(10);
	calendar.events[0] = { ...event("old-0"), summary: "x".repeat(4001) };
	const result = await run(calendar, undefined, 2);
	assert.deepEqual(result.ids, ["primary/old-1", "primary/old-2", "primary/old-3"]);
	assert.deepEqual(result.skips.map((skip) => [skip.reason, Boolean(skip.continuation)]), [
		["page_budget_deferred", true], ["event_deferred", false],
	]);
	const position = result.state as Record<string, { refused?: string[] }>;
	assert.deepEqual(position.primary?.refused, ["primary/old-0"]);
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
