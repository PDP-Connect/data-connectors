// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type { CollectContext } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import type { CalendarEvent } from "./api.ts";
import { type CalendarClientLike, retryRefusedEvents } from "./index.ts";

/** The same numbers at every run of this test. */
function seeded(seed: number): () => number {
	let state = seed;
	return () => {
		state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
		return state / 2 ** 32;
	};
}

const event = (id: string): CalendarEvent => ({
	attendees: [],
	description: null,
	end: { date: null, dateTime: "2026-01-01T11:00:00Z", timeZone: null },
	htmlLink: null,
	id,
	location: null,
	organizer: null,
	originalStartTime: null,
	recurrence: null,
	recurringEventId: null,
	start: { date: null, dateTime: "2026-01-01T10:00:00Z", timeZone: null },
	status: "confirmed",
	summary: id,
	updated: "2026-01-01T00:00:00Z",
});

test("noted events that always fail do not keep the others from their turn", async () => {
	const failing = new Set(Array.from({ length: 12 }, (_, i) => `broken-${i}`));
	let owed = [
		...failing,
		...Array.from({ length: 13 }, (_, i) => `fine-${i}`),
	].map((id) => ({
		detail_locator: {
			calendar_id: "home",
			event_id: id,
			kind: "google_calendar.event",
		},
		gap_id: `gap-${id}`,
		record_key: id,
		reference_only: true as const,
		status: "pending" as const,
		stream: "events",
	}));
	const random = seeded(7);
	let syncs = 0;
	while (owed.some((gap) => !failing.has(gap.record_key)) && syncs < 12) {
		syncs += 1;
		let asked = 0;
		const client: CalendarClientLike = {
			getEvent: async (_calendar, id) => {
				asked += 1;
				// The wrong event is an answer the connector cannot use.
				return event(failing.has(id) ? "another" : id);
			},
			listCalendars: async () => [],
			listEventsPage: async () => {
				throw new Error("not used here");
			},
		};
		const recovered = new Set<string>();
		await retryRefusedEvents(
			{
				detailGaps: owed,
				emit: async (message: { type: string; gap_id?: string }) => {
					if (message.type === "DETAIL_GAP_RECOVERED" && message.gap_id)
						recovered.add(message.gap_id);
				},
				requestDetailGapPage: async () => [],
				requested: new Map([["events", { name: "events" }]]),
			} as unknown as CollectContext,
			client,
			[{ id: "home" }] as never,
			() => ({ refused: () => [], take: async () => true }),
			200,
			random,
		);
		assert.ok(asked <= 10, `asked for ${asked} events`);
		owed = owed.filter((gap) => !recovered.has(gap.gap_id));
	}
	assert.deepEqual(new Set(owed.map((gap) => gap.record_key)), failing);
	assert.ok(syncs <= 8, `needed ${syncs} syncs`);
});
