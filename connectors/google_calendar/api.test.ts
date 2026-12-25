// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import {
	CalendarApiError,
	CalendarEventsUnreadableError,
	CalendarListUnreadableError,
	CalendarSyncTokenExpiredError,
	GoogleCalendarClient,
} from "./api.ts";

function jsonResponse(body: unknown, init?: ResponseInit): Response {
	return new Response(JSON.stringify(body), {
		headers: { "Content-Type": "application/json" },
		status: 200,
		...init,
	});
}

interface CapturedRequest {
	readonly headers: Headers;
	readonly url: string;
}

function makeFetch(responses: readonly Response[]): {
	readonly calls: CapturedRequest[];
	readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
} {
	const calls: CapturedRequest[] = [];
	const queue = [...responses];
	return {
		calls,
		fetch(url, init) {
			calls.push({ headers: new Headers(init.headers), url });
			const response = queue.shift();
			assert.ok(response, `unexpected fetch call to ${url}`);
			return Promise.resolve(response);
		},
	};
}

test("getEvent reads only the named event and does not treat absence as a cancellation", async () => {
	const transport = makeFetch([
		jsonResponse({ id: "event-1", summary: "Synthetic" }),
		jsonResponse({ id: "another-event" }),
		jsonResponse({}, { status: 404 }),
	]);
	const client = new GoogleCalendarClient({ accessToken: "synthetic-test-access", fetch: transport.fetch });
	const event = await client.getEvent("calendar 1", "event-1");
	assert.equal(event.id, "event-1");
	assert.ok(new URL(transport.calls[0]!.url).pathname.endsWith("/calendars/calendar%201/events/event-1"));
	await assert.rejects(() => client.getEvent("calendar 1", "event-1"), CalendarEventsUnreadableError);
	await assert.rejects(() => client.getEvent("calendar 1", "event-1"),
		(error: unknown) => error instanceof CalendarApiError && error.status === 404);
});

test("listCalendars pages through calendarList and sends a bearer token", async () => {
	const transport = makeFetch([
		jsonResponse({
			items: [
				{
					id: "primary",
					summary: "Work",
					primary: true,
					accessRole: "owner",
					timeZone: "America/Chicago",
				},
			],
			nextPageToken: "page2",
		}),
		jsonResponse({
			items: [
				{ id: "cal2", summary: "Family", primary: false, accessRole: "reader" },
			],
		}),
	]);
	const client = new GoogleCalendarClient({
		accessToken: "ya29.access",
		fetch: transport.fetch,
	});
	const calendars = await client.listCalendars();
	assert.equal(calendars.length, 2);
	assert.deepEqual(calendars[0], {
		id: "primary",
		summary: "Work",
		primary: true,
		accessRole: "owner",
		timeZone: "America/Chicago",
	});
	assert.equal(transport.calls.length, 2);
	assert.equal(
		transport.calls[0]?.headers.get("Authorization"),
		"Bearer ya29.access",
	);
	assert.ok(transport.calls[1]?.url.includes("pageToken=page2"));
});

test("listCalendars rejects a wrong-shaped calendar list instead of resolving an empty list", async () => {
	for (const body of [
		{ items: { id: "primary" } },
		{ items: "nope" },
		{ items: 5 },
		{ items: null },
		[],
	]) {
		const transport = makeFetch([jsonResponse(body)]);
		const client = new GoogleCalendarClient({
			accessToken: "synthetic-token",
			fetch: transport.fetch,
		});
		await assert.rejects(
			() => client.listCalendars(),
			(error: unknown) =>
				error instanceof CalendarListUnreadableError &&
				error.message === "google_calendar_unreadable_calendar_list",
		);
		assert.equal(transport.calls.length, 1);
	}
});

test("listCalendars rejects a wrong-shaped second page instead of returning the first page", async () => {
	const transport = makeFetch([
		jsonResponse({
			items: [{ id: "primary", summary: "Work" }],
			nextPageToken: "page-2",
		}),
		jsonResponse({ items: "nope" }),
	]);
	const client = new GoogleCalendarClient({
		accessToken: "synthetic-token",
		fetch: transport.fetch,
	});
	await assert.rejects(
		() => client.listCalendars(),
		(error: unknown) => error instanceof CalendarListUnreadableError,
	);
	assert.equal(transport.calls.length, 2);
});

test("listCalendars still resolves empty for an omitted items field but rejects entries without an id", async () => {
	for (const body of [{}, { nextPageToken: null }]) {
		const transport = makeFetch([jsonResponse(body)]);
		const client = new GoogleCalendarClient({
			accessToken: "synthetic-token",
			fetch: transport.fetch,
		});
		assert.deepEqual(await client.listCalendars(), []);
		assert.equal(transport.calls.length, 1);
	}
	const transport = makeFetch([
		jsonResponse({ items: [{ summary: "No id" }, { id: "cal2" }] }),
	]);
	const client = new GoogleCalendarClient({
		accessToken: "synthetic-token",
		fetch: transport.fetch,
	});
	await assert.rejects(
		() => client.listCalendars(),
		CalendarListUnreadableError,
	);
});

test("listEventsPage sends syncToken when provided and parses recurrence/attendees", async () => {
	const transport = makeFetch([
		jsonResponse({
			items: [
				{
					id: "evt1",
					status: "confirmed",
					summary: "Standup",
					start: { dateTime: "2026-08-01T09:00:00-05:00" },
					end: { dateTime: "2026-08-01T09:15:00-05:00" },
					recurrence: ["RRULE:FREQ=DAILY"],
					attendees: [
						{
							email: "a@example.com",
							responseStatus: "accepted",
							organizer: true,
							self: true,
						},
					],
				},
			],
			nextSyncToken: "sync-abc",
		}),
	]);
	const client = new GoogleCalendarClient({
		accessToken: "tok",
		fetch: transport.fetch,
	});
	const page = await client.listEventsPage("primary", {
		syncToken: "sync-prior",
	});
	assert.equal(page.events.length, 1);
	assert.equal(page.events[0]?.recurrence?.[0], "RRULE:FREQ=DAILY");
	assert.equal(page.events[0]?.attendees[0]?.email, "a@example.com");
	assert.equal(page.nextSyncToken, "sync-abc");
	assert.ok(transport.calls[0]?.url.includes("syncToken=sync-prior"));
});

test("listEventsPage keeps all-day dates distinct from timed values", async () => {
	const transport = makeFetch([
		jsonResponse({
			items: [
				{
					id: "synthetic-all-day",
					start: { date: "2030-05-01" },
					end: { date: "2030-05-02" },
				},
			],
			nextSyncToken: "sync-next",
		}),
	]);
	const client = new GoogleCalendarClient({
		accessToken: "synthetic",
		fetch: transport.fetch,
	});
	const { events } = await client.listEventsPage("synthetic-calendar", {});
	assert.deepEqual(events[0]?.start, {
		date: "2030-05-01",
		dateTime: null,
		timeZone: null,
	});
	assert.deepEqual(events[0]?.end, {
		date: "2030-05-02",
		dateTime: null,
		timeZone: null,
	});
});

test("listEventsPage keeps a timed event's source offset and time zone", async () => {
	const transport = makeFetch([
		jsonResponse({
			items: [
				{
					id: "synthetic-timed",
					start: {
						dateTime: "2030-05-01T09:00:00+05:30",
						timeZone: "Asia/Kolkata",
					},
				},
			],
			nextSyncToken: "sync-next",
		}),
	]);
	const client = new GoogleCalendarClient({
		accessToken: "synthetic",
		fetch: transport.fetch,
	});
	const { events } = await client.listEventsPage("synthetic-calendar", {});
	assert.deepEqual(events[0]?.start, {
		date: null,
		dateTime: "2030-05-01T09:00:00+05:30",
		timeZone: "Asia/Kolkata",
	});
});

test("listEventsPage surfaces cancelled events for deletion tombstones", async () => {
	const transport = makeFetch([
		jsonResponse({
			items: [{ id: "evt-deleted", status: "cancelled" }],
			nextSyncToken: "sync-next",
		}),
	]);
	const client = new GoogleCalendarClient({
		accessToken: "tok",
		fetch: transport.fetch,
	});
	const page = await client.listEventsPage("primary", {
		syncToken: "sync-prior",
	});
	assert.equal(page.events[0]?.status, "cancelled");
});

test("listEventsPage classifies malformed success bodies without echoing them", async () => {
	const body = "<html>private event text";
	const transport = makeFetch([new Response(body, { status: 200 })]);
	const client = new GoogleCalendarClient({
		accessToken: "synthetic-calendar-test",
		fetch: transport.fetch,
	});
	await assert.rejects(
		() => client.listEventsPage("synthetic-calendar"),
		(error: unknown) =>
			error instanceof CalendarApiError &&
			error.status === 200 &&
			error.bodySnippet === "<html>" &&
			!JSON.stringify(error).includes("private event text"),
	);
	assert.equal(transport.calls.length, 1);
});

test("listEventsPage rejects success without trustworthy pagination metadata", async () => {
	const responses = [
		new Response("", { status: 200 }),
		jsonResponse({}),
		jsonResponse({ items: [] }),
		jsonResponse({ items: [{ id: "event-without-completion" }] }),
		jsonResponse({ items: [], nextPageToken: null, nextSyncToken: null }),
	];
	await Promise.all(
		responses.map(async (response) => {
			const transport = makeFetch([response]);
			const client = new GoogleCalendarClient({
				accessToken: "synthetic-calendar-test",
				fetch: transport.fetch,
			});
			await assert.rejects(() => client.listEventsPage("synthetic-calendar"), {
				name: "CalendarEventsUnreadableError",
				message: "calendar_events_missing_pagination",
			});
		}),
	);
});

test("listEventsPage accepts omitted events with a continuation or completion token", async () => {
	const transport = makeFetch([
		jsonResponse({ nextPageToken: "page-2" }),
		jsonResponse({ nextSyncToken: "sync-next" }),
	]);
	const client = new GoogleCalendarClient({
		accessToken: "synthetic-calendar-test",
		fetch: transport.fetch,
	});
	assert.deepEqual(await client.listEventsPage("synthetic-calendar"), {
		events: [],
		nextPageToken: "page-2",
		nextSyncToken: null,
	});
	assert.deepEqual(
		await client.listEventsPage("synthetic-calendar", { pageToken: "page-2" }),
		{ events: [], nextPageToken: null, nextSyncToken: "sync-next" },
	);
});

test("listEventsPage propagates a rejected transport without retrying", async () => {
	const reason = new Error("synthetic transport failure");
	let attempts = 0;
	const client = new GoogleCalendarClient({
		accessToken: "synthetic-calendar-test",
		fetch: async () => {
			attempts += 1;
			throw reason;
		},
	});
	await assert.rejects(
		() => client.listEventsPage("synthetic-calendar"),
		(error: unknown) => error === reason,
	);
	assert.equal(attempts, 1);
});

test("listEventsPage throws CalendarSyncTokenExpiredError on HTTP 410", async () => {
	const transport = makeFetch([
		jsonResponse(
			{ error: { message: "Sync token is no longer valid" } },
			{ status: 410 },
		),
	]);
	const client = new GoogleCalendarClient({
		accessToken: "tok",
		fetch: transport.fetch,
	});
	await assert.rejects(
		() => client.listEventsPage("primary", { syncToken: "expired" }),
		(error: unknown) => error instanceof CalendarSyncTokenExpiredError,
	);
});

test("listEventsPage throws CalendarApiError on other non-2xx statuses", async () => {
	const transport = makeFetch([
		jsonResponse({ error: { message: "forbidden" } }, { status: 403 }),
	]);
	const client = new GoogleCalendarClient({
		accessToken: "tok",
		fetch: transport.fetch,
	});
	await assert.rejects(
		() => client.listEventsPage("primary", {}),
		(error: unknown) =>
			error instanceof CalendarApiError && error.status === 403,
	);
});

test("listEventsPage preserves an all-day date and exclusive end as date-only values", async () => {
	const transport = makeFetch([
		jsonResponse({
			items: [
				{
					id: "synthetic-all-day",
					start: { date: "2026-07-10" },
					end: { date: "2026-07-11" },
				},
			],
			nextSyncToken: "sync-next",
		}),
	]);
	const client = new GoogleCalendarClient({
		accessToken: "synthetic-calendar-test",
		fetch: transport.fetch,
	});
	const { events } = await client.listEventsPage("synthetic-calendar");
	assert.equal(events.length, 1);
	assert.deepEqual(events[0]?.start, {
		date: "2026-07-10",
		dateTime: null,
		timeZone: null,
	});
	assert.deepEqual(events[0]?.end, {
		date: "2026-07-11",
		dateTime: null,
		timeZone: null,
	});
});

test("listEventsPage preserves source order when filtering non-string recurrence entries", async () => {
	const transport = makeFetch([
		jsonResponse({
			items: [
				{
					id: "synthetic-recurring",
					recurrence: ["RRULE:FREQ=WEEKLY", 23, "EXDATE:20260717", null],
				},
			],
			nextSyncToken: "sync-next",
		}),
	]);
	const client = new GoogleCalendarClient({
		accessToken: "synthetic-calendar-test",
		fetch: transport.fetch,
	});
	const { events } = await client.listEventsPage("synthetic-calendar");
	assert.equal(events.length, 1);
	assert.deepEqual(events[0]?.recurrence, [
		"RRULE:FREQ=WEEKLY",
		"EXDATE:20260717",
	]);
});
test("constructor rejects an empty access token", () => {
	assert.throws(
		() => new GoogleCalendarClient({ accessToken: "  " }),
		/google_calendar_access_token_missing/,
	);
});
