// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type {
	CollectContext,
	EmittedMessage,
	RecordData,
	StartMessage,
	StreamScope,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import type { CalendarEvent, CalendarListEntry, EventsPage } from "./api.ts";
import {
	CalendarApiError,
	CalendarSyncTokenExpiredError,
	GoogleCalendarClient,
} from "./api.ts";
import { collectGoogleCalendar } from "./index.ts";
import { calendarsSchema } from "./schemas.ts";

test("calendar metadata accepts explicit null without treating missing fields as null", () => {
	const metadata = {
		id: "synthetic-calendar",
		summary: null,
		time_zone: null,
		access_role: null,
		primary: false,
		source: "google_calendar_api",
	};
	assert.equal(calendarsSchema.safeParse(metadata).success, true);
	assert.equal(
		calendarsSchema.safeParse({ ...metadata, summary: undefined }).success,
		false,
	);
});

test("calendar metadata accepts summaries at the declared limit but not beyond", () => {
	const metadata = {
		id: "synthetic-calendar",
		time_zone: "UTC",
		access_role: null,
		primary: false,
		source: "google_calendar_api",
	};
	assert.equal(
		calendarsSchema.safeParse({ ...metadata, summary: "x".repeat(2000) })
			.success,
		true,
	);
	assert.equal(
		calendarsSchema.safeParse({ ...metadata, summary: "x".repeat(2001) })
			.success,
		false,
	);
});

class FakeCalendarClient {
	readonly calls: Array<{ args?: unknown; method: string }> = [];
	private readonly calendars: CalendarListEntry[];
	private readonly eventPages: EventsPage[];
	private readonly onListEvents?: (
		calendarId: string,
		options: { pageToken?: string; syncToken?: string },
	) => EventsPage;

	constructor(args: {
		calendars: CalendarListEntry[];
		eventPages?: EventsPage[];
		onListEvents?: (
			calendarId: string,
			options: { pageToken?: string; syncToken?: string },
		) => EventsPage;
	}) {
		this.calendars = args.calendars;
		this.eventPages = args.eventPages ?? [];
		if (args.onListEvents) {
			this.onListEvents = args.onListEvents;
		}
	}

	listCalendars(): Promise<CalendarListEntry[]> {
		this.calls.push({ method: "listCalendars" });
		return Promise.resolve(this.calendars);
	}

	listEventsPage(
		calendarId: string,
		options: { pageToken?: string; syncToken?: string },
	): Promise<EventsPage> {
		this.calls.push({
			args: { calendarId, options },
			method: "listEventsPage",
		});
		if (this.onListEvents) {
			return Promise.resolve(this.onListEvents(calendarId, options));
		}
		const page = this.eventPages.shift();
		assert.ok(page, "unexpected listEventsPage call — no fake page queued");
		return Promise.resolve(page);
	}
}

function makeEvent(
	overrides: Partial<CalendarEvent> & { id: string },
): CalendarEvent {
	return {
		attendees: [],
		description: null,
		end: null,
		htmlLink: null,
		location: null,
		organizer: null,
		originalStartTime: null,
		recurrence: null,
		recurringEventId: null,
		start: {
			date: null,
			dateTime: "2026-08-01T09:00:00-05:00",
			timeZone: "America/Chicago",
		},
		status: "confirmed",
		summary: "Event",
		updated: "2026-08-01T00:00:00Z",
		...overrides,
	};
}

function makeContext({
	state = {},
	streams = [{ name: "calendars" }, { name: "events" }],
}: {
	readonly state?: Record<string, unknown>;
	readonly streams?: readonly StreamScope[];
} = {}): {
	readonly ctx: CollectContext;
	readonly messages: EmittedMessage[];
	readonly records: Array<{ data: RecordData; stream: string }>;
} {
	const messages: EmittedMessage[] = [];
	const records: Array<{ data: RecordData; stream: string }> = [];
	const start: StartMessage = { type: "START", scope: { streams }, state };
	return {
		messages,
		records,
		ctx: {
			assist: () => Promise.resolve("asst_test"),
			capture: null,
			completeAssistance: () => Promise.resolve(),
			credentials: {},
			detailGaps: [],
			emit: (msg) => {
				messages.push(msg);
				return Promise.resolve();
			},
			emitRecord: (stream, data) => {
				// copies-and-deletions.test.ts covers the deletes of old-form ids.
				if (stream === "events" && !String(data.id).includes("/"))
					return Promise.resolve();
				records.push({ data, stream });
				return Promise.resolve();
			},
			emittedAt: "2026-08-07T00:00:00.000Z",
			progress: () => Promise.resolve(),
			requested: new Map(streams.map((stream) => [stream.name, stream])),
			requestDetailGapPage: () => Promise.resolve([]),
			scope: start.scope,
			sendInteraction: () =>
				Promise.resolve({
					request_id: "int_test",
					status: "cancelled" as const,
					type: "INTERACTION_RESPONSE" as const,
				}),
			state,
		},
	};
}

const ENV = {
	GOOGLE_OAUTH_CLIENT_ID: "client-id",
	GOOGLE_OAUTH_CLIENT_SECRET: "client-secret",
	GOOGLE_CALENDAR_REFRESH_TOKEN: "refresh-token",
};

const FAKE_TOKEN = {
	getAccessToken: () =>
		Promise.resolve({
			accessToken: "ya29.fake",
			expiresAt: Date.now() + 3_600_000,
		}),
};

/** Narrow the last STATE message for a stream out of the emitted-message log. */
function lastStateCursor(
	messages: readonly EmittedMessage[],
	stream: string,
): unknown {
	const found = [...messages]
		.reverse()
		.find((msg) => msg.type === "STATE" && msg.stream === stream);
	return found && found.type === "STATE" ? found.cursor : undefined;
}

test("emits calendars and events, advancing the syncToken cursor", async () => {
	const fakeClient = new FakeCalendarClient({
		calendars: [
			{
				id: "primary",
				summary: "Work",
				primary: true,
				accessRole: "owner",
				timeZone: null,
			},
		],
		eventPages: [
			{
				events: [makeEvent({ id: "evt1" })],
				nextPageToken: null,
				nextSyncToken: "sync-1",
			},
		],
	});
	const { ctx, messages, records } = makeContext();

	await collectGoogleCalendar(ctx, {
		clientFactory: () => fakeClient,
		env: ENV,
		...FAKE_TOKEN,
	});

	assert.equal(records.filter((r) => r.stream === "calendars").length, 1);
	assert.equal(records.filter((r) => r.stream === "events").length, 1);
	const cursor = lastStateCursor(messages, "events") as Record<
		string,
		{ sync_token?: string }
	>;
	assert.equal(cursor.primary?.sync_token, "sync-1");
});

test("pages through multiple event pages before advancing the cursor", async () => {
	const fakeClient = new FakeCalendarClient({
		calendars: [
			{
				id: "primary",
				summary: "Work",
				primary: true,
				accessRole: "owner",
				timeZone: null,
			},
		],
		eventPages: [
			{
				events: [makeEvent({ id: "evt1" })],
				nextPageToken: "page2",
				nextSyncToken: null,
			},
			{
				events: [makeEvent({ id: "evt2" })],
				nextPageToken: null,
				nextSyncToken: "sync-final",
			},
		],
	});
	const { ctx, records } = makeContext();

	await collectGoogleCalendar(ctx, {
		clientFactory: () => fakeClient,
		env: ENV,
		...FAKE_TOKEN,
	});

	const eventCalls = fakeClient.calls.filter(
		(c) => c.method === "listEventsPage",
	);
	assert.equal(eventCalls.length, 2);
	assert.equal(records.filter((r) => r.stream === "events").length, 2);
});

test("a page cap with a continuation token discloses truncation instead of claiming coverage", async () => {
	const fakeClient = new FakeCalendarClient({
		calendars: [
			{
				id: "primary",
				summary: "Work",
				primary: true,
				accessRole: "owner",
				timeZone: null,
			},
		],
		eventPages: [
			{
				events: [makeEvent({ id: "evt1" })],
				nextPageToken: "page2",
				nextSyncToken: null,
			},
			{
				events: [makeEvent({ id: "evt2" })],
				nextPageToken: null,
				nextSyncToken: "sync-final",
			},
		],
	});
	const { ctx, messages, records } = makeContext();

	// The ceiling is hit while the provider still advertises another page. The
	// run does not fail — it keeps the prefix it enumerated — but it must say so
	// rather than let a truncated walk read as a complete one.
	await collectGoogleCalendar(ctx, {
		clientFactory: () => fakeClient,
		env: ENV,
		maxPagesPerCalendar: 1,
		...FAKE_TOKEN,
	});

	assert.equal(
		records.filter((r) => r.stream === "events").length,
		1,
		"the enumerated prefix may be emitted",
	);
	const skip = messages.find(
		(message): message is Extract<typeof message, { type: "SKIP_RESULT" }> =>
			message.type === "SKIP_RESULT" && message.stream === "events",
	);
	assert.ok(skip, "a truncated walk must disclose itself to the owner");
	assert.equal(skip.reason, "page_budget_deferred");
	assert.ok(skip.continuation, "the host must know that the position is saved");
	assert.deepEqual(skip.diagnostics, {
		calendar_ids: ["primary"],
		page_limit: 1,
	});
	// The calendar is counted, but it is not claimed as read to the end, and it
	// is not a required key: an unread one makes DataConnect drop the position.
	const coverage = messages.find(
		(
			message,
		): message is Extract<typeof message, { type: "DETAIL_COVERAGE" }> =>
			message.type === "DETAIL_COVERAGE" && message.stream === "events",
	);
	assert.ok(coverage, "a truncated walk still needs a denominator");
	assert.deepEqual(
		[
			coverage.required_keys,
			coverage.hydrated_keys,
			coverage.considered,
			coverage.covered,
		],
		[[], [], 1, 1],
	);
	const truncated = messages.find(
		(message): message is Extract<typeof message, { type: "STATE" }> =>
			message.type === "STATE" && message.stream === "events",
	);
	assert.ok(truncated);
	assert.equal(
		(truncated.cursor as { primary: { next_page_token?: string } }).primary
			.next_page_token,
		"page2",
	);

	const resumed = makeContext({ state: { events: truncated.cursor } });
	await collectGoogleCalendar(resumed.ctx, {
		clientFactory: () => fakeClient,
		env: ENV,
		maxPagesPerCalendar: 1,
		...FAKE_TOKEN,
	});
	assert.deepEqual(
		fakeClient.calls
			.filter((call) => call.method === "listEventsPage")
			.map((call) => call.args),
		[
			{ calendarId: "primary", options: {} },
			{ calendarId: "primary", options: { pageToken: "page2" } },
		],
	);
	const finished = resumed.messages.find(
		(message): message is Extract<typeof message, { type: "STATE" }> =>
			message.type === "STATE" && message.stream === "events",
	);
	assert.ok(finished);
	const finalCalendar = (
		finished.cursor as {
			primary: { sync_token?: string; next_page_token?: string };
		}
	).primary;
	assert.equal(finalCalendar.sync_token, "sync-final");
	assert.equal(finalCalendar.next_page_token, undefined);
	assert.deepEqual(
		[...records, ...resumed.records]
			.filter((row) => row.stream === "events")
			.map((row) => row.data.id),
		["primary/evt1", "primary/evt2"],
	);
});

test("a calendar event-read 503 preserves its prior state and still covers a later calendar", async () => {
	const { CalendarApiError } = await import("./api.ts");
	const calendars = ["fixture-a", "fixture-b"].map((id) => ({
		id,
		summary: null,
		primary: false,
		accessRole: "owner",
		timeZone: null,
	}));
	const fakeClient = new FakeCalendarClient({
		calendars,
		onListEvents(calendarId) {
			if (calendarId === "fixture-a") throw new CalendarApiError(503, "");
			return {
				events: [makeEvent({ id: "fixture-event" })],
				nextPageToken: null,
				nextSyncToken: null,
			};
		},
	});
	const old = {
		sync_token: "fixture-watermark",
		fingerprints: {},
		unconfirmed: [],
	};
	const { ctx, messages, records } = makeContext({
		streams: [{ name: "events" }],
		state: { events: { "fixture-a": old } },
	});
	await collectGoogleCalendar(ctx, {
		clientFactory: () => fakeClient,
		env: ENV,
		...FAKE_TOKEN,
	});

	assert.deepEqual(
		fakeClient.calls
			.filter((call) => call.method === "listEventsPage")
			.map((call) => (call.args as { calendarId: string }).calendarId),
		["fixture-a", "fixture-b"],
	);
	assert.ok(
		records.some(
			(record) =>
				record.stream === "events" &&
				record.data.id === "fixture-b/fixture-event",
		),
	);
	const finalState = lastStateCursor(messages, "events") as Record<
		string,
		unknown
	>;
	assert.deepEqual(finalState["fixture-a"], old);
	assert.ok(finalState["fixture-b"]);
	const coverage = messages.find(
		(message) =>
			message.type === "DETAIL_COVERAGE" && message.stream === "events",
	);
	assert.ok(coverage && coverage.type === "DETAIL_COVERAGE");
	assert.equal(coverage.considered, 2);
	assert.equal(coverage.covered, 1);
});

test("carries forward the prior syncToken cursor on an incremental run", async () => {
	const fakeClient = new FakeCalendarClient({
		calendars: [
			{
				id: "primary",
				summary: "Work",
				primary: true,
				accessRole: "owner",
				timeZone: null,
			},
		],
		eventPages: [
			{
				events: [makeEvent({ id: "evt2" })],
				nextPageToken: null,
				nextSyncToken: "sync-2",
			},
		],
	});
	const priorState = {
		calendars: { fingerprints: {} },
		events: {
			primary: { sync_token: "sync-1", fingerprints: {}, unconfirmed: [] },
		},
	};
	const { ctx } = makeContext({ state: priorState });

	await collectGoogleCalendar(ctx, {
		clientFactory: () => fakeClient,
		env: ENV,
		...FAKE_TOKEN,
	});

	const call = fakeClient.calls.find((c) => c.method === "listEventsPage");
	assert.ok(call);
	const args = call.args as { options: { syncToken?: string } };
	assert.equal(args.options.syncToken, "sync-1");
});

test("unchanged event does not re-emit (fingerprint gate) but does not drop the cursor", async () => {
	const event = makeEvent({ id: "evt1", updated: "2026-08-01T00:00:00Z" });
	const fakeClient = new FakeCalendarClient({
		calendars: [
			{
				id: "primary",
				summary: "Work",
				primary: true,
				accessRole: "owner",
				timeZone: null,
			},
		],
		eventPages: [
			{ events: [event], nextPageToken: null, nextSyncToken: "sync-2" },
		],
	});
	// Prior fingerprint computed by first emitting the same record through the
	// real builder shape (excluding `updated`) — simplest to just run once to
	// seed it, then run again and assert no second emit.
	const seedCtx = makeContext();
	await collectGoogleCalendar(seedCtx.ctx, {
		clientFactory: () =>
			new FakeCalendarClient({
				calendars: [
					{
						id: "primary",
						summary: "Work",
						primary: true,
						accessRole: "owner",
						timeZone: null,
					},
				],
				eventPages: [
					{ events: [event], nextPageToken: null, nextSyncToken: "sync-1" },
				],
			}),
		env: ENV,
		...FAKE_TOKEN,
	});
	const seededState = lastStateCursor(seedCtx.messages, "events");

	const { ctx, records } = makeContext({
		state: { events: seededState as Record<string, unknown> },
	});
	await collectGoogleCalendar(ctx, {
		clientFactory: () => fakeClient,
		env: ENV,
		...FAKE_TOKEN,
	});

	// Same event content (only `updated` differs is excluded from fingerprint,
	// and here it's identical too) — must NOT re-emit.
	assert.equal(records.filter((r) => r.stream === "events").length, 0);
});

test("a deleted event emits a tombstone for its own calendar", async () => {
	const fakeClient = new FakeCalendarClient({
		calendars: [
			{
				id: "primary",
				summary: "Work",
				primary: true,
				accessRole: "owner",
				timeZone: null,
			},
		],
		eventPages: [
			{
				events: [
					makeEvent({ id: "evt-gone", status: "cancelled", summary: null }),
				],
				nextPageToken: null,
				nextSyncToken: "sync-1",
			},
		],
	});
	const { ctx, records } = makeContext();

	await collectGoogleCalendar(ctx, {
		clientFactory: () => fakeClient,
		env: ENV,
		...FAKE_TOKEN,
	});

	const eventRecord = records.find((r) => r.stream === "events");
	assert.equal(eventRecord?.data.id, "primary/evt-gone");
	assert.equal(eventRecord.data.deleted, true);
});

test("falls back to a full resync when the syncToken has expired (HTTP 410)", async () => {
	let call = 0;
	const fakeClient = new FakeCalendarClient({
		calendars: [
			{
				id: "primary",
				summary: "Work",
				primary: true,
				accessRole: "owner",
				timeZone: null,
			},
		],
		onListEvents: (_calendarId, options) => {
			call += 1;
			if (call === 1) {
				assert.equal(options.syncToken, "sync-expired");
				throw new CalendarSyncTokenExpiredError();
			}
			// Full resync path — no syncToken this time.
			assert.equal(options.syncToken, undefined);
			return {
				events: [makeEvent({ id: "evt-full" })],
				nextPageToken: null,
				nextSyncToken: "sync-fresh",
			};
		},
	});
	const priorState = {
		events: {
			primary: {
				sync_token: "sync-expired",
				fingerprints: { "primary/stale": "abc" },
				unconfirmed: [],
			},
		},
	};
	const { ctx, messages, records } = makeContext({ state: priorState });

	await collectGoogleCalendar(ctx, {
		clientFactory: () => fakeClient,
		env: ENV,
		...FAKE_TOKEN,
	});

	assert.deepEqual(
		records
			.filter((r) => r.stream === "events")
			.map((r) => [r.data.id, r.data.deleted]),
		[
			["primary/evt-full", false],
			["primary/stale", true],
		],
	);
	const cursor = lastStateCursor(messages, "events") as Record<
		string,
		{ sync_token?: string; fingerprints?: Record<string, string> }
	>;
	assert.equal(cursor.primary?.sync_token, "sync-fresh");
	// An event the full listing did not show is deleted, then forgotten.
	assert.deepEqual(Object.keys(cursor.primary?.fingerprints ?? {}), [
		"primary/evt-full",
	]);
});

for (const mode of [
	"recovered",
	"fresh-400",
	"no-saved-page",
	"later-page-400",
] as const) {
	test(`a Google Calendar 400 only restarts the first request with a saved page token: ${mode}`, async () => {
		const optionsSeen: Array<{ syncToken?: string; pageToken?: string }> = [];
		const fake = new FakeCalendarClient({
			calendars: [
				{
					id: "primary",
					summary: "Work",
					primary: true,
					accessRole: "owner",
					timeZone: null,
				},
			],
			onListEvents: (_id, options) => {
				optionsSeen.push(options);
				if (mode === "later-page-400" && optionsSeen.length === 1) {
					return { events: [], nextPageToken: "later", nextSyncToken: null };
				}
				if (
					mode === "fresh-400"
						? optionsSeen.length <= 2
						: mode !== "recovered" || optionsSeen.length === 1
				) {
					throw new CalendarApiError(400, "synthetic invalid page");
				}
				return {
					events: [makeEvent({ id: "fresh-event" })],
					nextPageToken: null,
					nextSyncToken: "fresh-sync",
				};
			},
		});
		const { ctx, messages, records } = makeContext({
			state: {
				events: {
					primary: {
						sync_token: "old-sync",
						unconfirmed: [],
						...(mode === "no-saved-page"
							? {}
							: { next_page_token: "saved-page" }),
					},
				},
			},
		});
		const collect = () =>
			collectGoogleCalendar(ctx, {
				clientFactory: () => fake,
				env: ENV,
				...FAKE_TOKEN,
			});
		if (mode === "recovered") {
			await collect();
			assert.equal(records.filter((r) => r.stream === "events").length, 1);
			assert.deepEqual(optionsSeen, [
				{ syncToken: "old-sync", pageToken: "saved-page" },
				{ syncToken: "old-sync" },
			]);
			const cursor = lastStateCursor(messages, "events") as {
				primary: { sync_token?: string; next_page_token?: string };
			};
			assert.equal(cursor.primary.sync_token, "fresh-sync");
			assert.equal(cursor.primary.next_page_token, undefined);
		} else if (mode === "fresh-400") {
			// Saved-page 400, then sync-token retry 400: only then full-resync.
			await collect();
			assert.deepEqual(optionsSeen, [
				{ syncToken: "old-sync", pageToken: "saved-page" },
				{ syncToken: "old-sync" },
				{},
			]);
		} else {
			await assert.rejects(collect);
			assert.equal(optionsSeen.length, mode === "no-saved-page" ? 1 : 2);
			if (mode === "later-page-400")
				assert.equal(optionsSeen[1]?.pageToken, "later");
		}
	});
}

test("a rejected page token retries with the saved sync token and keeps deletions", async () => {
	const optionsSeen: Array<{ syncToken?: string; pageToken?: string }> = [];
	const fake = new FakeCalendarClient({
		calendars: [
			{
				id: "primary",
				summary: "Work",
				primary: true,
				accessRole: "owner",
				timeZone: null,
			},
		],
		onListEvents: (_id, options) => {
			optionsSeen.push(options);
			if (optionsSeen.length === 1) {
				throw new CalendarApiError(400, "synthetic invalid page");
			}
			return {
				events: [makeEvent({ id: "evt-deleted", status: "cancelled" })],
				nextPageToken: null,
				nextSyncToken: "fresh-sync",
			};
		},
	});
	const { ctx, records } = makeContext({
		state: {
			events: {
				primary: {
					sync_token: "old-sync",
					next_page_token: "saved-page",
					unconfirmed: [],
				},
			},
		},
	});
	await collectGoogleCalendar(ctx, {
		clientFactory: () => fake,
		env: ENV,
		...FAKE_TOKEN,
	});
	assert.deepEqual(optionsSeen, [
		{ syncToken: "old-sync", pageToken: "saved-page" },
		{ syncToken: "old-sync" },
	]);
	const deleted = records.filter((r) => r.stream === "events");
	assert.equal(deleted.length, 1);
	assert.equal(deleted[0]?.data.id, "primary/evt-deleted");
	assert.equal(deleted[0]?.data.deleted, true);
});

test("no-op when neither calendars nor events streams are requested", async () => {
	const fakeClient = new FakeCalendarClient({ calendars: [] });
	const { ctx, records } = makeContext({ streams: [] });

	await collectGoogleCalendar(ctx, {
		clientFactory: () => fakeClient,
		env: ENV,
		...FAKE_TOKEN,
	});

	assert.equal(fakeClient.calls.length, 0);
	assert.equal(records.length, 0);
});

// ─── Default credential-resolution path (no getAccessToken override) ────
//
// Every test above passes FAKE_TOKEN, which bypasses collectGoogleCalendar's
// own default `getAccessToken` closure entirely — a dead or silently-broken
// refreshGoogleAccessToken()/resolveGoogleOAuthCredentials() call would not
// fail any of them. This test omits the override so the connector's real
// default path (src/google-oauth.ts, reached via the global `fetch`) runs
// end to end: it stubs `globalThis.fetch` for the token endpoint only, and
// asserts the access token handed to the client factory is the one that
// ONLY a real refresh exchange could have produced.

test("default getAccessToken path calls the real Google OAuth token endpoint and forwards its access_token to the client", async () => {
	const originalFetch = globalThis.fetch;
	const tokenCalls: Array<{ body: string; url: string }> = [];
	globalThis.fetch = ((url: string, init: RequestInit) => {
		tokenCalls.push({ body: String(init.body ?? ""), url: String(url) });
		return Promise.resolve(
			new Response(
				JSON.stringify({
					access_token: "ya29.from-real-refresh-flow",
					expires_in: 3600,
				}),
				{
					headers: { "Content-Type": "application/json" },
					status: 200,
				},
			),
		);
	}) as typeof fetch;

	try {
		const fakeClient = new FakeCalendarClient({
			calendars: [
				{
					id: "primary",
					summary: "Work",
					primary: true,
					accessRole: "owner",
					timeZone: null,
				},
			],
			eventPages: [
				{ events: [], nextPageToken: null, nextSyncToken: "sync-1" },
			],
		});
		let capturedAccessToken: string | null = null;
		const { ctx } = makeContext();

		// No getAccessToken override — exercises collectGoogleCalendar's own
		// default closure, which must call resolveGoogleOAuthCredentials +
		// refreshGoogleAccessToken exactly as production does.
		await collectGoogleCalendar(ctx, {
			clientFactory: (accessToken) => {
				capturedAccessToken = accessToken;
				return fakeClient;
			},
			env: ENV,
		});

		assert.equal(
			tokenCalls.length,
			1,
			"the real token endpoint must be called exactly once",
		);
		assert.equal(tokenCalls[0]?.url, "https://oauth2.googleapis.com/token");
		const params = new URLSearchParams(tokenCalls[0]?.body ?? "");
		assert.equal(params.get("client_id"), ENV.GOOGLE_OAUTH_CLIENT_ID);
		assert.equal(params.get("client_secret"), ENV.GOOGLE_OAUTH_CLIENT_SECRET);
		assert.equal(
			params.get("refresh_token"),
			ENV.GOOGLE_CALENDAR_REFRESH_TOKEN,
		);
		assert.equal(params.get("grant_type"), "refresh_token");
		assert.equal(capturedAccessToken, "ya29.from-real-refresh-flow");
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("default getAccessToken path surfaces google_calendar_auth_failed on invalid_grant (400) without calling the client", async () => {
	const originalFetch = globalThis.fetch;
	globalThis.fetch = (() =>
		Promise.resolve(
			new Response(JSON.stringify({ error: "invalid_grant" }), {
				headers: { "Content-Type": "application/json" },
				status: 400,
			}),
		)) as typeof fetch;

	try {
		let clientFactoryCalled = false;
		const { ctx } = makeContext();

		await assert.rejects(
			() =>
				collectGoogleCalendar(ctx, {
					clientFactory: () => {
						clientFactoryCalled = true;
						return new FakeCalendarClient({ calendars: [] });
					},
					env: ENV,
				}),
			/google_calendar_auth_failed/,
		);
		assert.equal(
			clientFactoryCalled,
			false,
			"a revoked grant must fail before any client is constructed",
		);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

for (const blank of [true, false]) {
	test(`Google Calendar list distinguishes ${blank ? "a blank body" : "valid empty JSON"}`, async () => {
		const client = new GoogleCalendarClient({
			accessToken: "fixture",
			fetch: async () =>
				blank ? new Response("", { status: 200 }) : Response.json({}),
		});
		const run = makeContext({
			state: { calendars: { fingerprints: { prior: "fixture" } } },
		});
		await collectGoogleCalendar(run.ctx, {
			clientFactory: () => client,
			...FAKE_TOKEN,
		});
		if (blank) {
			assert.deepEqual(
				run.messages.flatMap((m) =>
					m.type === "SKIP_RESULT"
						? [[m.stream, m.reason, m.recovery_hint]]
						: [],
				),
				["calendars", "events"].map((stream) => [
					stream,
					"calendar_list_malformed_page",
					{ action: "retry_by_runtime", retryable: true },
				]),
			);
			assert.ok(
				!run.messages.some(
					(m) => m.type === "STATE" || m.type === "DETAIL_COVERAGE",
				),
			);
		} else {
			assert.ok(lastStateCursor(run.messages, "calendars"));
			assert.ok(run.messages.some((m) => m.type === "DETAIL_COVERAGE"));
			assert.ok(!run.messages.some((m) => m.type === "SKIP_RESULT"));
		}
		assert.deepEqual(run.records, []);
	});
}

test("an invalid event continuation emits a skip, no state, and incomplete coverage", async () => {
	const client = new GoogleCalendarClient({
		accessToken: "fixture",
		fetch: async (url) =>
			Response.json(
				new URL(url).pathname.endsWith("calendarList")
					? { items: [{ id: "primary" }] }
					: { items: [], nextPageToken: 123 },
			),
	});
	const state = { events: { primary: { sync_token: "keep-me" } } };
	const run = makeContext({ state });
	await collectGoogleCalendar(run.ctx, {
		clientFactory: () => client,
		...FAKE_TOKEN,
	});
	assert.ok(
		run.messages.some(
			(message) =>
				message.type === "SKIP_RESULT" &&
				message.reason === "calendar_events_malformed_page",
		),
	);
	assert.equal(lastStateCursor(run.messages, "events"), undefined);
	const eventsCoverage = run.messages.find(
		(m) => m.type === "DETAIL_COVERAGE" && m.stream === "events",
	);
	assert.ok(eventsCoverage && eventsCoverage.type === "DETAIL_COVERAGE");
	assert.equal(eventsCoverage.considered, 1);
	assert.equal(eventsCoverage.covered, 0);
});

test("an expired-token fallback preserves prior fingerprints and marks coverage incomplete when completion is missing", async () => {
	const client = new GoogleCalendarClient({
		accessToken: "fixture",
		fetch: async (url) => {
			const request = new URL(url);
			if (request.pathname.endsWith("calendarList")) {
				return Response.json({
					items: [{ id: "primary" }, { id: "secondary" }],
				});
			}
			if (request.searchParams.has("syncToken")) {
				return new Response(null, { status: 410 });
			}
			return request.pathname.endsWith("/primary/events")
				? new Response("", { status: 200 })
				: Response.json({ nextSyncToken: "confirmed-empty" });
		},
	});
	const primary = {
		sync_token: "expired",
		fingerprints: { "primary/old": "prior" },
		unconfirmed: [],
	};
	const run = makeContext({ state: { events: { primary } } });
	await collectGoogleCalendar(run.ctx, {
		clientFactory: () => client,
		...FAKE_TOKEN,
	});
	assert.ok(
		run.messages.some(
			(message) =>
				message.type === "SKIP_RESULT" &&
				message.reason === "calendar_events_missing_pagination",
		),
	);
	assert.deepEqual(lastStateCursor(run.messages, "events"), {
		primary,
		secondary: {
			sync_token: "confirmed-empty",
			fingerprints: {},
			starts: {},
			unconfirmed: [],
		},
	});
	const eventsCoverage = run.messages.find(
		(m) => m.type === "DETAIL_COVERAGE" && m.stream === "events",
	);
	assert.ok(eventsCoverage && eventsCoverage.type === "DETAIL_COVERAGE");
	assert.equal(eventsCoverage.considered, 2);
	assert.equal(eventsCoverage.covered, 1);
});

test("a repeated calendar list continuation stops before publishing state", async () => {
	let requests = 0;
	const client = new GoogleCalendarClient({
		accessToken: "fixture",
		fetch: async () => {
			assert.ok(++requests <= 2, "pagination did not stop");
			return Response.json({
				items: [{ id: "primary" }],
				nextPageToken: "repeat",
			});
		},
	});
	const run = makeContext();
	await collectGoogleCalendar(run.ctx, {
		clientFactory: () => client,
		...FAKE_TOKEN,
	});
	assert.equal(requests, 2);
	assert.ok(
		run.messages.some(
			(message) =>
				message.type === "SKIP_RESULT" &&
				message.reason === "calendar_list_repeated_page_token",
		),
	);
	assert.deepEqual(run.records, []);
	assert.ok(
		!run.messages.some(
			(message) =>
				message.type === "STATE" || message.type === "DETAIL_COVERAGE",
		),
	);
});

test("a refusal in the middle of calendar event reads keeps each calendar at its own sync position", async () => {
	const { CalendarApiError } = await import("./api.ts");
	const ids = ["fixture-first", "fixture-refused", "fixture-last"];
	const fake = new FakeCalendarClient({
		calendars: ids.map((id) => ({
			id,
			summary: null,
			primary: false,
			accessRole: "reader",
			timeZone: null,
		})),
		onListEvents(calendarId) {
			if (calendarId === "fixture-refused")
				throw new CalendarApiError(403, "synthetic");
			return {
				events: [makeEvent({ id: calendarId })],
				nextPageToken: null,
				nextSyncToken: "synthetic-next",
			};
		},
	});
	const prior = {
		sync_token: "synthetic-prior",
		fingerprints: {},
		unconfirmed: [],
	};
	const run = makeContext({ state: { events: { "fixture-refused": prior } } });
	await collectGoogleCalendar(run.ctx, {
		clientFactory: () => fake,
		...FAKE_TOKEN,
	});
	assert.deepEqual(
		fake.calls
			.filter((call) => call.method === "listEventsPage")
			.map((call) => (call.args as { calendarId: string }).calendarId),
		ids,
	);
	assert.equal(run.records.filter((r) => r.stream === "calendars").length, 3);
	assert.deepEqual(
		run.records.filter((r) => r.stream === "events").map((r) => r.data.id),
		["fixture-first/fixture-first", "fixture-last/fixture-last"],
	);
	assert.ok(lastStateCursor(run.messages, "calendars"));
	const cursor = lastStateCursor(run.messages, "events") as
		| Record<string, { sync_token?: string }>
		| undefined;
	assert.deepEqual(cursor?.["fixture-refused"], prior);
	for (const id of ["fixture-first", "fixture-last"]) {
		assert.equal(cursor?.[id]?.sync_token, "synthetic-next");
	}
	const eventsCoverage = run.messages.find(
		(m) => m.type === "DETAIL_COVERAGE" && m.stream === "events",
	);
	assert.ok(eventsCoverage && eventsCoverage.type === "DETAIL_COVERAGE");
	assert.equal(eventsCoverage.considered, 3);
	assert.equal(eventsCoverage.covered, 2);
	assert.deepEqual(
		run.messages.flatMap((m) =>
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
});

for (const reason of ["rateLimitExceeded", "userRateLimitExceeded"]) {
	test(`Calendar retries a 403 with ${reason} and saves the resulting token`, async () => {
		let eventRequests = 0;
		const client = new GoogleCalendarClient({
			accessToken: "synthetic",
			fetch: async (url) => {
				if (url.includes("/calendarList")) {
					return Response.json({ items: [{ id: "fixture" }] });
				}
				eventRequests += 1;
				if (eventRequests === 1) {
					return Response.json(
						{ error: { errors: [{ reason }] } },
						{ status: 403 },
					);
				}
				return Response.json({ nextSyncToken: "synthetic-next" });
			},
		});
		const run = makeContext();
		await collectGoogleCalendar(run.ctx, {
			clientFactory: () => client,
			...FAKE_TOKEN,
		});
		assert.equal(eventRequests, 2);
		assert.deepEqual(lastStateCursor(run.messages, "events"), {
			fixture: {
				sync_token: "synthetic-next",
				fingerprints: {},
				starts: {},
				unconfirmed: [],
			},
		});
		assert.ok(!run.messages.some((m) => m.type === "SKIP_RESULT"));
	});
}
