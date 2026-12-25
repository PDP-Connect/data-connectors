// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { makeCollectorCheckpointHarness } from "../../packages/polyfill-connectors/src/test-fixtures/collector-checkpoint.ts";

test("Google Calendar saves readable calendars' positions with a retryable events skip", async (t) => {
	const prior = {
		sync_token: "fixture-old",
		fingerprints: {},
		unconfirmed: [],
	};
	const collector = makeCollectorCheckpointHarness(t, {
		events: { refused: prior },
	});
	const connector = new URL("./index.ts", import.meta.url);
	const api = new URL("./api.ts", import.meta.url);
	const schemas = new URL("./schemas.ts", import.meta.url);
	const { messages, result } = await collector.run(
		"google_calendar",
		["calendars", "events"],
		`
		import { collectGoogleCalendar, isCalendarTombstone } from ${JSON.stringify(connector.href)};
		import { CalendarApiError } from ${JSON.stringify(api.href)};
		import { validateRecord } from ${JSON.stringify(schemas.href)};
		const client = {
			listCalendars: async () => ["first", "refused", "last"].map((id) => ({
				id, summary: null, primary: false, accessRole: "reader", timeZone: null,
			})),
			listEventsPage: async (id, { syncToken }) => {
				if (id === "refused") {
					if (syncToken !== "fixture-old") throw new Error("missing prior position");
					throw new CalendarApiError(403, "synthetic");
				}
				return {
					events: [{
						id, attendees: [], description: null, end: null, htmlLink: null,
						location: null, organizer: null, originalStartTime: null, recurrence: null, recurringEventId: null,
						start: { date: "2026-08-01", dateTime: null, timeZone: null },
						status: "confirmed", summary: "Event", updated: "2026-08-01T00:00:00Z",
					}],
					nextPageToken: null, nextSyncToken: "fixture-next-" + id,
				};
			},
		};
		runConnector({
			name: "google_calendar", validateRecord, isTombstone: isCalendarTombstone,
			collect: (ctx) => collectGoogleCalendar(ctx, {
				clientFactory: () => client,
				getAccessToken: async () => ({ accessToken: "fixture-token", expiresAt: Date.now() + 3600000 }),
			}),
		});
	`,
	);

	assert.deepEqual(
		messages.flatMap((m) =>
			m.type === "SKIP_RESULT" ? [[m.stream, m.reason, m.recovery_hint]] : [],
		),
		[
			[
				"events",
				"calendar_events_access_denied",
				{ action: "retry_by_runtime", retryable: true },
			],
		],
	);
	assert.deepEqual(
		messages.flatMap((m) =>
			m.type === "RECORD" && m.stream === "events" && m.op !== "delete"
				? [m.data.id]
				: [],
		),
		["first/first", "last/last"],
	);
	assert.equal(result.done?.status, "succeeded");
	const events = result.flushedState?.events as
		| Record<string, { sync_token?: string }>
		| undefined;
	assert.deepEqual(events?.refused, prior);
	assert.equal(events?.first?.sync_token, "fixture-next-first");
	assert.equal(events?.last?.sync_token, "fixture-next-last");
	assert.deepEqual(collector.writes, [result.flushedState]);
});
