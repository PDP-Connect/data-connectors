// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// This test has its own file because the connector's request pacer is shared
// by a whole test process: 202 requests here would delay every later test.

import assert from "node:assert/strict";
import { test } from "node:test";
import type {
	CollectContext,
	EmittedMessage,
	StreamScope,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import type { CalendarEvent, EventsPage } from "./api.ts";
import { type CalendarClientLike, collectGoogleCalendar } from "./index.ts";

function event(id: string): CalendarEvent {
	return {
		attendees: [],
		description: null,
		end: null,
		htmlLink: null,
		id,
		location: null,
		organizer: null,
		recurrence: null,
		recurringEventId: null,
		start: { date: "2026-03-01", dateTime: null, timeZone: null },
		status: "confirmed",
		summary: id,
		updated: null,
	};
}

test("a calendar longer than 200 pages is read whole in one run, and the next run reads only what is new", async (t) => {
	// Skip the wait between requests.
	t.mock.method(globalThis, "setTimeout", (done: () => void) =>
		setImmediate(done),
	);
	const pages = 201;
	const listed = Array.from({ length: pages * 2 }, (_, i) => `event-${i}`);
	const listEventsPage = (
		_calendarId: string,
		{ pageToken, syncToken }: { pageToken?: string; syncToken?: string },
	): EventsPage => {
		if (syncToken) {
			assert.equal(syncToken, "sync-1");
			// One event arrived during the long read; one was already sent.
			return {
				events: [event("arrived"), event("event-0")],
				nextPageToken: null,
				nextSyncToken: "sync-2",
			};
		}
		const page = Number(pageToken ?? 0);
		const last = page === pages - 1;
		return {
			events: listed.slice(page * 2, page * 2 + 2).map(event),
			nextPageToken: last ? null : String(page + 1),
			nextSyncToken: last ? "sync-1" : null,
		};
	};
	const client: CalendarClientLike = {
		listCalendars: () =>
			Promise.resolve([
				{
					accessRole: "owner",
					id: "cal",
					primary: true,
					summary: null,
					timeZone: null,
				},
			]),
		listEventsPage: async (calendarId, options) =>
			listEventsPage(calendarId, options),
	};
	const run = async (events: unknown) => {
		const messages: EmittedMessage[] = [];
		const ids: unknown[] = [];
		await collectGoogleCalendar(
			{
				emit: async (message: EmittedMessage) => {
					messages.push(message);
				},
				emitRecord: async (_stream: string, data: { id: unknown }) => {
					ids.push(data.id);
				},
				progress: async () => undefined,
				requested: new Map<string, StreamScope>([
					["events", { name: "events" }],
				]),
				state: { events },
			} as unknown as CollectContext,
			{
				clientFactory: () => client,
				getAccessToken: async () => ({ accessToken: "fake", expiresAt: 0 }),
			},
		);
		const state = messages.find((m) => m.type === "STATE");
		assert.ok(state?.type === "STATE");
		return { cursor: state.cursor, ids, messages };
	};

	const first = await run({});
	assert.deepEqual(first.ids, listed);
	assert.ok(!first.messages.some((m) => m.type === "SKIP_RESULT"));
	const coverage = first.messages.find((m) => m.type === "DETAIL_COVERAGE");
	assert.ok(coverage?.type === "DETAIL_COVERAGE");
	assert.equal(coverage.covered, 1);
	assert.equal(coverage.considered, 1);

	const second = await run(first.cursor);
	assert.deepEqual(second.ids, ["arrived"]);
});
