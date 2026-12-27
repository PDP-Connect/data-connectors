// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { GoogleCalendarClient } from "./api.ts";

/** Successive synthetic provider replies for the same ordinary event. */
function successiveEvents(first: Record<string, unknown>, edit: Record<string, unknown>) {
	const common = { id: "invented-event", summary: "Sketch meeting", status: "confirmed" };
	const replies = [
		{ items: [{ ...common, ...first }], nextSyncToken: "first" },
		{ items: [{ ...common, ...edit }], nextSyncToken: "second" },
		{ items: [], nextSyncToken: "third" },
	];
	const client = new GoogleCalendarClient({
		accessToken: "invented-offline-fixture",
		fetch: async () => {
			const response = replies.shift();
			assert.ok(response, "unexpected request outside fixture");
			return new Response(JSON.stringify(response), { status: 200 });
		},
	});
	return { client, replies };
}

test("a meeting location edit is not replaced by its unchanged description", async () => {
	const description = "Invented meeting room A";
	const { client, replies } = successiveEvents(
		{ description, location: description },
		{ description, location: "Invented meeting room B" },
	);
	const before = await client.listEventsPage("invented-calendar");
	assert.equal(before.events[0]?.location, description);
	const after = await client.listEventsPage("invented-calendar", { syncToken: before.nextSyncToken! });
	assert.equal(after.events[0]?.id, before.events[0]?.id);
	assert.equal(after.events[0]?.description, description);
	assert.equal(after.events[0]?.location, "Invented meeting room B");
	const unchanged = await client.listEventsPage("invented-calendar", { syncToken: after.nextSyncToken! });
	assert.deepEqual(unchanged.events, []);
	assert.equal(replies.length, 0);
});

test("a participant's optional attendance edit is distinct from being the organizer", async () => {
	const attendee = { email: "invented-person@example.invalid", organizer: false, optional: false, responseStatus: "accepted" };
	const organizer = { email: "invented-organizer@example.invalid", organizer: true, optional: false, responseStatus: "accepted" };
	const { client, replies } = successiveEvents(
		{ attendees: [attendee] },
		{ attendees: [{ ...attendee, optional: true }, organizer] },
	);
	const before = await client.listEventsPage("invented-calendar");
	assert.deepEqual(before.events[0]?.attendees.map(({ email, optional, organizer }) => ({ email, optional, organizer })), [
		{ email: attendee.email, optional: false, organizer: false },
	]);
	const after = await client.listEventsPage("invented-calendar", { syncToken: before.nextSyncToken! });
	assert.equal(after.events[0]?.id, before.events[0]?.id);
	assert.deepEqual(after.events[0]?.attendees.map(({ email, optional, organizer }) => ({ email, optional, organizer })), [
		{ email: attendee.email, optional: true, organizer: false },
		{ email: organizer.email, optional: false, organizer: true },
	]);
	const unchanged = await client.listEventsPage("invented-calendar", { syncToken: after.nextSyncToken! });
	assert.deepEqual(unchanged.events, []);
	assert.equal(replies.length, 0);
});
