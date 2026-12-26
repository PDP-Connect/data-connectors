// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import type { CollectContext } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { makeRecordingEmit } from "../../packages/polyfill-connectors/src/test-harness.ts";
import type { DriverResult } from "../_conformance/coverage-conformance-drivers.ts";
import type { CalendarEvent, CalendarListEntry, EventsPage } from "./api.ts";
import {
	type CalendarClientLike,
	collectGoogleCalendar,
	isCalendarTombstone,
} from "./index.ts";
import { validateRecord } from "./schemas.ts";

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

export async function runCoverageDriver(
	maxPagesPerCalendar = 2,
): Promise<DriverResult> {
	const recording = makeRecordingEmit(validateRecord);
	const calendars: CalendarListEntry[] = ["calendar-a", "calendar-b"].map(
		(id, index) => ({
			id,
			summary: "Synthetic calendar",
			primary: index === 0,
			accessRole: "owner",
			timeZone: "UTC",
		}),
	);
	let listCalls = 0;
	const pageCalls: string[] = [];
	const client: CalendarClientLike = {
		async listCalendars() {
			listCalls += 1;
			return calendars;
		},
		async listEventsPage(id, options): Promise<EventsPage> {
			assert.equal(
				options.syncToken,
				undefined,
				"initial fixture has no saved state",
			);
			pageCalls.push(`${id}:${options.pageToken ?? "first"}`);
			if (id === "calendar-a" && options.pageToken === undefined) {
				return {
					events: [event("event-a1")],
					nextPageToken: "second",
					nextSyncToken: null,
				};
			}
			if (id === "calendar-a" && options.pageToken === "second") {
				return {
					events: [event("event-a2")],
					nextPageToken: null,
					nextSyncToken: "finished-a",
				};
			}
			assert.equal(id, "calendar-b", "unexpected synthetic calendar");
			assert.equal(options.pageToken, undefined);
			return {
				events: [event("event-b1")],
				nextPageToken: null,
				nextSyncToken: "finished-b",
			};
		},
	};
	const requested = new Map([
		["calendars", { name: "calendars" }],
		["events", { name: "events" }],
	]);
	const context: CollectContext = {
		...recording,
		// The runtime sends a tombstone as a delete, without the shape check.
		emitRecord: async (stream, data, options) => {
			if (!isCalendarTombstone(stream, data))
				await recording.emitRecord(stream, data, options);
		},
		assist: async () => {
			throw new Error("unexpected assistance");
		},
		capture: null,
		completeAssistance: async () => {},
		credentials: {},
		detailGaps: [],
		emittedAt: "2026-08-02T00:00:00.000Z",
		progress: async () => {},
		requestDetailGapPage: async () => [],
		requested,
		scope: { streams: [...requested.values()] },
		sendInteraction: async () => {
			throw new Error("unexpected interaction");
		},
		state: {},
		collectionMode: "incremental",
	};
	await collectGoogleCalendar(context, {
		clientFactory: () => client,
		getAccessToken: async () => ({ accessToken: "fixture-only", expiresAt: 0 }),
		maxPagesPerCalendar,
	});

	// The shared oracle evaluates the actual messages. Independently require
	// the fixture's complete record/page set so an early stop cannot satisfy
	// a self-reported boundary merely by emitting consistent-looking counts.
	const deferred = maxPagesPerCalendar === 1;
	const expectedPages = ["calendar-a:first", "calendar-b:first"];
	const expectedEvents = ["calendar-a/event-a1", "calendar-b/event-b1"];
	if (!deferred) {
		expectedPages.push("calendar-a:second");
		expectedEvents.push("calendar-a/event-a2");
	}
	const ids = (stream: string) =>
		recording.emitted
			.filter((record) => record.stream === stream)
			.map((record) => String(record.data.id))
			.sort();
	assert.equal(listCalls, 1, "expected one calendar inventory read");
	assert.deepEqual(pageCalls.sort(), expectedPages.sort(), "all fixture pages");
	assert.deepEqual(ids("calendars"), ["calendar-a", "calendar-b"]);
	assert.deepEqual(ids("events"), expectedEvents.sort(), "all fixture events");
	assert.deepEqual(recording.skipped, [], "synthetic records must validate");
	return {
		exercised: true,
		messages: recording.protocolMessages,
		skippedRecords: recording.skipped,
		emittedCounts: {
			calendars: ids("calendars").length,
			events: ids("events").length,
		},
	};
}
