// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type {
	CollectContext,
	EmittedMessage,
	RecordData,
	StreamScope,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { describeUnexpectedFailure } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { DEFAULT_RETRYABLE_PATTERN } from "../../packages/polyfill-connectors/src/session-establish.ts";
import { TerminalError } from "../../packages/polyfill-connectors/src/terminal-error.ts";
import type { CalendarListEntry, EventsPage } from "./api.ts";
import { CalendarEventsUnreadableError } from "./api.ts";
import {
	collectGoogleCalendar,
	normalizeGoogleCalendarTerminalError,
} from "./index.ts";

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

function calendar(id: string): CalendarListEntry {
	return {
		id,
		summary: id,
		primary: false,
		accessRole: "owner",
		timeZone: null,
	};
}

function makeContext(): {
	ctx: CollectContext;
	messages: EmittedMessage[];
	records: Array<{ data: RecordData; stream: string }>;
} {
	const messages: EmittedMessage[] = [];
	const records: Array<{ data: RecordData; stream: string }> = [];
	const streams: StreamScope[] = [{ name: "calendars" }, { name: "events" }];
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
				records.push({ data, stream });
				return Promise.resolve();
			},
			emittedAt: "2026-08-07T00:00:00.000Z",
			progress: () => Promise.resolve(),
			requested: new Map(streams.map((s) => [s.name, s])),
			requestDetailGapPage: () => Promise.resolve([]),
			scope: { streams },
			sendInteraction: () =>
				Promise.resolve({
					request_id: "int_test",
					status: "cancelled" as const,
					type: "INTERACTION_RESPONSE" as const,
				}),
			state: {},
		},
	};
}

function coverageFor(messages: EmittedMessage[], stream: string) {
	return messages.find(
		(m): m is Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> =>
			m.type === "DETAIL_COVERAGE" && m.stream === stream,
	);
}

function eventPage(id: string): EventsPage {
	return {
		events: [
			{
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
				start: {
					date: null,
					dateTime: "2026-08-01T09:00:00-05:00",
					timeZone: null,
				},
				status: "confirmed",
				summary: "Event",
				updated: "2026-08-01T00:00:00Z",
			},
		],
		nextPageToken: null,
		nextSyncToken: `sync-${id}`,
	};
}

test("a page failure in one calendar marks events incomplete while the others still emit", async () => {
	const { ctx, messages, records } = makeContext();
	await collectGoogleCalendar(ctx, {
		env: ENV,
		...FAKE_TOKEN,
		clientFactory: () => ({
			listCalendars: () => Promise.resolve([calendar("good"), calendar("bad")]),
			listEventsPage: (calendarId: string) =>
				calendarId === "bad"
					? Promise.reject(
							new CalendarEventsUnreadableError(
								"calendar_events_malformed_page",
							),
						)
					: Promise.resolve(eventPage("evt-good")),
		}),
	});
	assert.ok(
		records.some((r) => r.stream === "events" && r.data.id === "good/evt-good"),
		"the readable calendar still emits",
	);
	const events = coverageFor(messages, "events");
	assert.ok(events, "events declares coverage even when a page failed");
	assert.equal(events.considered, 2);
	assert.equal(events.covered, 1);
	// The good calendar's progress still commits.
	const state = messages.find(
		(m) => m.type === "STATE" && m.stream === "events",
	);
	assert.ok(state && state.type === "STATE");
	assert.ok((state.cursor as Record<string, unknown>).good);
	assert.equal((state.cursor as Record<string, unknown>).bad, undefined);
});

test("a full run marks both streams complete", async () => {
	const { ctx, messages } = makeContext();
	await collectGoogleCalendar(ctx, {
		env: ENV,
		...FAKE_TOKEN,
		clientFactory: () => ({
			listCalendars: () => Promise.resolve([calendar("a"), calendar("b")]),
			listEventsPage: (calendarId: string) =>
				Promise.resolve(eventPage(`evt-${calendarId}`)),
		}),
	});
	for (const stream of ["calendars", "events"]) {
		const coverage = coverageFor(messages, stream);
		assert.ok(coverage, `${stream} declares coverage`);
		assert.equal(coverage.considered, 2, stream);
		assert.equal(coverage.covered, 2, stream);
	}
});

test("invalid_grant on refresh gives the re-authorize signal", async () => {
	const originalFetch = globalThis.fetch;
	globalThis.fetch = (() =>
		Promise.resolve(
			new Response(JSON.stringify({ error: "invalid_grant" }), {
				headers: { "Content-Type": "application/json" },
				status: 400,
			}),
		)) as typeof fetch;
	try {
		const { ctx } = makeContext();
		const failure = await collectGoogleCalendar(ctx, {
			env: ENV,
			clientFactory: () => {
				throw new Error("client must not be constructed");
			},
		}).then(
			() => null,
			(error: unknown) => error,
		);
		assert.ok(failure instanceof Error);
		const terminal = normalizeGoogleCalendarTerminalError({
			message: failure.message,
			retryable: false,
		});
		const hint =
			typeof terminal.recovery_hint === "string"
				? terminal.recovery_hint
				: terminal.recovery_hint?.action;
		assert.equal(hint, "refresh_credentials");
		assert.equal(terminal.retryable, false);
		assert.match(terminal.message, /sign in again/);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

/** How a refresh failure reaches the owner: the runtime's own retry rule, then the connector's plain words. */
async function refreshFailure(respond: () => Promise<Response>) {
	const originalFetch = globalThis.fetch;
	globalThis.fetch = respond as typeof fetch;
	try {
		const { ctx } = makeContext();
		const failure = await collectGoogleCalendar(ctx, {
			env: ENV,
			clientFactory: () => {
				throw new Error("client must not be constructed");
			},
		}).then(
			() => null,
			(error: unknown) => error,
		);
		assert.ok(failure instanceof Error);
		const terminal = normalizeGoogleCalendarTerminalError({
			message: describeUnexpectedFailure(failure),
			retryable:
				failure instanceof TerminalError
					? failure.retryable
					: DEFAULT_RETRYABLE_PATTERN.test(describeUnexpectedFailure(failure)),
			...(failure instanceof TerminalError && failure.code
				? { code: failure.code }
				: {}),
		});
		const hint =
			typeof terminal.recovery_hint === "string"
				? terminal.recovery_hint
				: terminal.recovery_hint?.action;
		return { hint, terminal };
	} finally {
		globalThis.fetch = originalFetch;
	}
}

const json = (body: unknown, status: number) => () =>
	Promise.resolve(
		new Response(JSON.stringify(body), {
			headers: { "Content-Type": "application/json" },
			status,
		}),
	);

test("invalid_grant is the sign-in-again signal at 401 as well as 400", async () => {
	const { hint, terminal } = await refreshFailure(
		json({ error: "invalid_grant", error_description: "Token revoked" }, 401),
	);
	assert.equal(hint, "refresh_credentials");
	assert.equal(terminal.retryable, false);
	assert.match(terminal.message, /sign in again/);
});

for (const [name, status, body] of [
	["invalid_client at 401", 401, { error: "invalid_client" }],
	["invalid_request at 400", 400, { error: "invalid_request" }],
	["unauthorized_client at 400", 400, { error: "unauthorized_client" }],
] as const) {
	test(`${name} on refresh stops the run but is not an expired sign-in`, async () => {
		const { hint, terminal } = await refreshFailure(json(body, status));
		assert.notEqual(hint, "refresh_credentials");
		assert.equal(terminal.retryable, false);
		assert.doesNotMatch(terminal.message, /sign in again/);
	});
}

test("a refresh answer that names no error is not taken for an expired sign-in", async () => {
	const { hint, terminal } = await refreshFailure(() =>
		Promise.resolve(new Response("Bad Request", { status: 400 })),
	);
	assert.notEqual(hint, "refresh_credentials");
	assert.doesNotMatch(terminal.message, /sign in again/);
});

for (const [name, body] of [
	[
		"escaped error description",
		JSON.stringify({
			error_description: 'A log quoted "error": "invalid_grant"',
		}),
	],
	[
		"nested OAuth-shaped field",
		JSON.stringify({ metadata: { error: "invalid_grant" } }),
	],
	[
		"truncated nested response",
		`{"metadata":{"error":"invalid_grant"},"note":"${"x".repeat(600)}`,
	],
	["non-JSON fragment", 'diagnostic: "error":"invalid_grant"'],
] as const) {
	test(`${name} is not taken for an expired sign-in`, async () => {
		const { hint, terminal } = await refreshFailure(() =>
			Promise.resolve(new Response(body, { status: 400 })),
		);
		assert.notEqual(hint, "refresh_credentials");
		assert.doesNotMatch(terminal.message, /sign in again/);
	});
}

test("a long OAuth response keeps its leading top-level invalid_grant", async () => {
	const { hint, terminal } = await refreshFailure(
		json(
			{ error: "invalid_grant", error_description: "Expired. ".repeat(100) },
			400,
		),
	);
	assert.equal(hint, "refresh_credentials");
	assert.equal(terminal.retryable, false);
});

test("a 503 from the token endpoint is retryable, not an expired sign-in", async () => {
	const { hint, terminal } = await refreshFailure(
		json({ error: "backend_error" }, 503),
	);
	assert.notEqual(hint, "refresh_credentials");
	assert.equal(terminal.retryable, true);
});

test("a transport error reaching the token endpoint is retryable, not an expired sign-in", async () => {
	const { hint, terminal } = await refreshFailure(() =>
		Promise.reject(
			new TypeError("fetch failed", {
				cause: Object.assign(new Error("read ECONNRESET"), {
					code: "ECONNRESET",
				}),
			}),
		),
	);
	assert.notEqual(hint, "refresh_credentials");
	assert.equal(terminal.retryable, true);
});

test("a long invalid_grant answer (over 500 characters) is still the sign-in-again signal", async () => {
	const { hint, terminal } = await refreshFailure(
		json(
			{
				error: "invalid_grant",
				error_description: `Token has been expired or revoked. ${"x".repeat(700)}`,
			},
			400,
		),
	);
	assert.equal(hint, "refresh_credentials");
	assert.match(terminal.message, /sign in again/);
});

test("a token answer that is not JSON is the app-error path, not a sign-in", async () => {
	const { hint, terminal } = await refreshFailure(() =>
		Promise.resolve(
			new Response("<html>Bad request</html>".padEnd(900, " "), {
				headers: { "Content-Type": "text/html" },
				status: 400,
			}),
		),
	);
	assert.notEqual(hint, "refresh_credentials");
	assert.equal(terminal.retryable, false);
	assert.doesNotMatch(terminal.message, /sign in again/);
});
