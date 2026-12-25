// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import {
	assertUserFacingProgress,
	setConnectorDiagnosticSink,
} from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import type {
	CollectContext,
	EmittedMessage,
	RecordData,
	StartMessage,
	StreamScope,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { savedState } from "../../packages/polyfill-connectors/src/save-rule-test-helper.ts";
import type { ConnectionsPage, ContactGroup, Person } from "./api.ts";
import { PeopleApiError, PeopleSyncTokenExpiredError } from "./api.ts";
import type { GoogleContactsState } from "./index.ts";
import { collectGoogleContacts } from "./index.ts";

class FakePeopleClient {
	readonly calls: Array<{ args?: unknown; method: string }> = [];
	private readonly groups: ContactGroup[];
	private readonly connectionPages: ConnectionsPage[];
	private readonly onListConnections?: (options: {
		pageToken?: string;
		syncToken?: string;
	}) => ConnectionsPage;

	constructor(args: {
		connectionPages?: ConnectionsPage[];
		groups?: ContactGroup[];
		onListConnections?: (options: {
			pageToken?: string;
			syncToken?: string;
		}) => ConnectionsPage;
	}) {
		this.groups = args.groups ?? [];
		this.connectionPages = args.connectionPages ?? [];
		if (args.onListConnections) {
			this.onListConnections = args.onListConnections;
		}
	}

	listConnectionsPage(options: {
		pageToken?: string;
		syncToken?: string;
	}): Promise<ConnectionsPage> {
		this.calls.push({ args: options, method: "listConnectionsPage" });
		if (this.onListConnections) {
			return Promise.resolve(this.onListConnections(options));
		}
		const page = this.connectionPages.shift();
		assert.ok(
			page,
			"unexpected listConnectionsPage call — no fake page queued",
		);
		return Promise.resolve(page);
	}

	listContactGroups(): Promise<ContactGroup[]> {
		this.calls.push({ method: "listContactGroups" });
		return Promise.resolve(this.groups);
	}
}

function makePerson(
	overrides: Partial<Person> & { resourceName: string },
): Person {
	return {
		addresses: [],
		biography: null,
		deleted: false,
		emailAddresses: [],
		memberships: [],
		names: [
			{ displayName: "Ada Lovelace", familyName: "Lovelace", givenName: "Ada" },
		],
		nickname: null,
		organizations: [],
		phoneNumbers: [],
		photoUrl: null,
		updated: "2026-08-01T00:00:00Z",
		...overrides,
	};
}

function makeContext({
	state = {},
	streams = [{ name: "people" }, { name: "contact_groups" }],
}: {
	readonly state?: GoogleContactsState;
	readonly streams?: readonly StreamScope[];
} = {}): {
	readonly ctx: CollectContext;
	readonly messages: EmittedMessage[];
	readonly progressMessages: string[];
	readonly records: Array<{ data: RecordData; stream: string }>;
} {
	const messages: EmittedMessage[] = [];
	const progressMessages: string[] = [];
	const records: Array<{ data: RecordData; stream: string }> = [];
	// `StartMessage.state` is the runtime's connector-agnostic open bag; the
	// fixture stays typed as `GoogleContactsState` and widens only here.
	const startState: Record<string, unknown> = { ...state };
	const start: StartMessage = {
		type: "START",
		scope: { streams },
		state: startState,
	};
	return {
		messages,
		progressMessages,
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
			progress: (message) => {
				progressMessages.push(message);
				return Promise.resolve();
			},
			requested: new Map(streams.map((stream) => [stream.name, stream])),
			requestDetailGapPage: () => Promise.resolve([]),
			scope: start.scope,
			sendInteraction: () =>
				Promise.resolve({
					request_id: "int_test",
					status: "cancelled" as const,
					type: "INTERACTION_RESPONSE" as const,
				}),
			state: startState,
		},
	};
}

const ENV = {
	GOOGLE_OAUTH_CLIENT_ID: "client-id",
	GOOGLE_OAUTH_CLIENT_SECRET: "client-secret",
	GOOGLE_CONTACTS_REFRESH_TOKEN: "refresh-token",
};

const FAKE_TOKEN = {
	getAccessToken: () =>
		Promise.resolve({
			accessToken: "ya29.fake",
			expiresAt: Date.now() + 3_600_000,
		}),
};
const FIXED_NOW = Date.parse("2026-08-07T00:00:00Z");

function lastStateCursor(
	messages: readonly EmittedMessage[],
	stream: string,
): unknown {
	const found = [...messages]
		.reverse()
		.find((msg) => msg.type === "STATE" && msg.stream === stream);
	return found && found.type === "STATE" ? found.cursor : undefined;
}

test("emits people and contact_groups, advancing the syncToken cursor", async () => {
	const fakeClient = new FakePeopleClient({
		connectionPages: [
			{
				people: [makePerson({ resourceName: "people/c1" })],
				nextPageToken: null,
				nextSyncToken: "sync-1",
			},
		],
		groups: [
			{
				resourceName: "contactGroups/myContacts",
				name: "My Contacts",
				memberCount: 1,
			},
		],
	});
	const { ctx, records } = makeContext();

	await collectGoogleContacts(ctx, {
		clientFactory: () => fakeClient,
		env: ENV,
		now: () => FIXED_NOW,
		...FAKE_TOKEN,
	});

	assert.equal(records.filter((r) => r.stream === "people").length, 1);
	assert.equal(records.filter((r) => r.stream === "contact_groups").length, 1);
});

for (const failure of [
	new PeopleApiError(503, "synthetic endpoint failure"),
	new SyntaxError("synthetic group parse failure"),
]) {
	test(`groups endpoint failure leaves groups incomplete and saves people (${failure.message})`, async () => {
		const { ctx, messages, records } = makeContext();
		const fakeClient = new FakePeopleClient({
			connectionPages: [
				{
					people: [makePerson({ resourceName: "people/fixture" })],
					nextPageToken: null,
					nextSyncToken: "fixture-sync",
				},
			],
		});
		await collectGoogleContacts(ctx, {
			clientFactory: () => ({
				listContactGroups: () => Promise.reject(failure),
				listConnectionsPage: (options) =>
					fakeClient.listConnectionsPage(options),
			}),
			now: () => FIXED_NOW,
			...FAKE_TOKEN,
		});
		assert.deepEqual(
			records.map(({ stream, data }) => [stream, data.id]),
			[["people", "people/fixture"]],
		);
		assert.ok(
			messages.some(
				(message) =>
					message.type === "SKIP_RESULT" &&
					message.stream === "contact_groups" &&
					message.reason === "contact_groups_fetch_incomplete" &&
					typeof message.recovery_hint === "object" &&
					message.recovery_hint.retryable === true,
			),
		);
		assert.equal(lastStateCursor(messages, "contact_groups"), undefined);
		assert.equal(
			(lastStateCursor(messages, "people") as GoogleContactsState["people"])
				?.sync_token,
			"fixture-sync",
		);
	});
}

for (const [status, both] of [
	[503, false],
	[401, true],
	[403, true],
	[429, true],
] as const) {
	test(`groups HTTP ${status} stops the run with ${both ? "both streams" : "only groups"} requested`, async () => {
		const { ctx, messages, records } = makeContext({
			streams: both
				? [{ name: "people" }, { name: "contact_groups" }]
				: [{ name: "contact_groups" }],
		});
		await assert.rejects(
			collectGoogleContacts(ctx, {
				clientFactory: () => ({
					listContactGroups: () =>
						Promise.reject(new PeopleApiError(status, "synthetic failure")),
					listConnectionsPage: () =>
						assert.fail(
							"account-wide errors must not advance the other stream",
						),
				}),
				...FAKE_TOKEN,
			}),
		);
		assert.deepEqual(records, []);
		assert.equal(lastStateCursor(messages, "contact_groups"), undefined);
		assert.equal(lastStateCursor(messages, "people"), undefined);
	});
}

test("pages through multiple connection pages before advancing the cursor", async () => {
	const fakeClient = new FakePeopleClient({
		connectionPages: [
			{
				people: [makePerson({ resourceName: "people/c1" })],
				nextPageToken: "page2",
				nextSyncToken: null,
			},
			{
				people: [makePerson({ resourceName: "people/c2" })],
				nextPageToken: null,
				nextSyncToken: "sync-final",
			},
		],
	});
	const { ctx, records } = makeContext({ streams: [{ name: "people" }] });

	await collectGoogleContacts(ctx, {
		clientFactory: () => fakeClient,
		env: ENV,
		now: () => FIXED_NOW,
		...FAKE_TOKEN,
	});

	const calls = fakeClient.calls.filter(
		(c) => c.method === "listConnectionsPage",
	);
	assert.equal(calls.length, 2);
	assert.equal(records.filter((r) => r.stream === "people").length, 2);
});

test("a page cap with a continuation token discloses truncation instead of claiming coverage", async () => {
	const fakeClient = new FakePeopleClient({
		connectionPages: [
			{
				people: [makePerson({ resourceName: "people/c1" })],
				nextPageToken: "page2",
				nextSyncToken: null,
			},
			{
				people: [makePerson({ resourceName: "people/c2" })],
				nextPageToken: null,
				nextSyncToken: "sync-final",
			},
		],
	});
	const { ctx, messages, records } = makeContext({
		streams: [{ name: "people" }],
	});

	// The ceiling is hit while the provider still advertises another page. The
	// run keeps the prefix it enumerated but must disclose the shortfall rather
	// than let a truncated walk read as a complete one.
	await collectGoogleContacts(ctx, {
		clientFactory: () => fakeClient,
		env: ENV,
		maxPages: 1,
		...FAKE_TOKEN,
	});

	assert.equal(
		records.filter((r) => r.stream === "people").length,
		1,
		"the enumerated prefix may be emitted",
	);
	const skip = messages.find(
		(message): message is Extract<typeof message, { type: "SKIP_RESULT" }> =>
			message.type === "SKIP_RESULT" && message.stream === "people",
	);
	assert.ok(skip, "a truncated walk must disclose itself to the owner");
	assert.equal(skip.reason, "older_pages_deferred");
	assert.match(
		skip.message,
		/still waiting to be read/,
		"the disclosure says contacts remain for the next run",
	);
	// Coverage IS emitted on a truncated walk — suppressing it would leave the
	// stream with no denominator at all. It counts what this run read; the
	// contacts still to come are told by the skip's continuation, because a
	// shortfall here would make the phone drop the saved position.
	const coverage = messages.find(
		(
			message,
		): message is Extract<typeof message, { type: "DETAIL_COVERAGE" }> =>
			message.type === "DETAIL_COVERAGE" && message.stream === "people",
	);
	assert.ok(coverage, "a truncated walk still needs a denominator");
	const { considered, covered } = coverage;
	assert.equal(
		typeof considered,
		"number",
		"a coverage claim without a denominator is not a claim",
	);
	assert.equal(
		typeof covered,
		"number",
		"a coverage claim without a numerator is not a claim",
	);
	assert.deepEqual([considered, covered], [1, 1]);
	assert.deepEqual(skip.continuation, {
		boundary: "contacts",
		considered: 1,
		covered: 1,
		owner: "runtime",
		remaining: true,
		slice_end: 1,
		slice_start: 0,
	});
	assert.deepEqual(skip.diagnostics, { page_limit: 1 });
});

test("a capped incremental run preserves the age of the retained sync point", async () => {
	const syncedAt = "2026-08-06T00:00:00Z";
	const fakeClient = new FakePeopleClient({
		connectionPages: [
			{ people: [], nextPageToken: "page2", nextSyncToken: null },
			{ people: [], nextPageToken: null, nextSyncToken: "sync-new" },
		],
	});
	const { ctx, messages } = makeContext({
		state: {
			people: { sync_token: "sync-old", synced_at: syncedAt, fingerprints: {} },
		},
		streams: [{ name: "people" }],
	});

	await collectGoogleContacts(ctx, {
		clientFactory: () => fakeClient,
		env: ENV,
		maxPages: 1,
		now: () => FIXED_NOW,
		...FAKE_TOKEN,
	});

	const state = messages.find(
		(message) => message.type === "STATE" && message.stream === "people",
	);
	assert.ok(state?.type === "STATE");
	const cursor = { ...(state.cursor as GoogleContactsState["people"]) };
	assert.ok(
		cursor.walk_resume?.page_token,
		"a capped incremental walk saves where it stopped",
	);
	assert.equal(cursor.walk_resume?.sync_token, cursor.sync_token);
	delete cursor.walk_resume;
	assert.deepEqual(cursor, {
		sync_token: "sync-old",
		synced_at: syncedAt,
		fingerprints: {},
	});
});

test("carries forward the prior syncToken cursor on an incremental run", async () => {
	const fakeClient = new FakePeopleClient({
		connectionPages: [
			{
				people: [makePerson({ resourceName: "people/c2" })],
				nextPageToken: null,
				nextSyncToken: "sync-2",
			},
		],
	});
	const priorState = {
		people: {
			sync_token: "sync-1",
			synced_at: "2026-08-06T00:00:00Z",
			fingerprints: {},
		},
	};
	const { ctx } = makeContext({
		state: priorState,
		streams: [{ name: "people" }],
	});

	await collectGoogleContacts(ctx, {
		clientFactory: () => fakeClient,
		env: ENV,
		now: () => FIXED_NOW,
		...FAKE_TOKEN,
	});

	const call = fakeClient.calls.find((c) => c.method === "listConnectionsPage");
	assert.ok(call);
	assert.equal((call.args as { syncToken?: string }).syncToken, "sync-1");
});

test("deleted person (PersonMetadata.deleted) emits a tombstone record", async () => {
	const fakeClient = new FakePeopleClient({
		connectionPages: [
			{
				people: [
					makePerson({
						resourceName: "people/c-gone",
						deleted: true,
						names: [],
					}),
				],
				nextPageToken: null,
				nextSyncToken: "sync-1",
			},
		],
	});
	const { ctx, records } = makeContext({ streams: [{ name: "people" }] });

	await collectGoogleContacts(ctx, {
		clientFactory: () => fakeClient,
		env: ENV,
		now: () => FIXED_NOW,
		...FAKE_TOKEN,
	});

	const personRecord = records.find((r) => r.stream === "people");
	assert.ok(personRecord);
	assert.equal(personRecord.data.deleted, true);
});

test("falls back to a full resync when the syncToken has expired (HTTP 410)", async () => {
	let call = 0;
	const fakeClient = new FakePeopleClient({
		onListConnections: (options) => {
			call += 1;
			if (call === 1) {
				assert.equal(options.syncToken, "sync-expired");
				throw new PeopleSyncTokenExpiredError();
			}
			assert.equal(options.syncToken, undefined);
			return {
				people: [makePerson({ resourceName: "people/c-full" })],
				nextPageToken: null,
				nextSyncToken: "sync-fresh",
			};
		},
	});
	const priorState = {
		people: {
			sync_token: "sync-expired",
			synced_at: "2026-08-06T00:00:00Z",
			fingerprints: { stale: "abc" },
		},
	};
	const { ctx, messages, progressMessages, records } = makeContext({
		state: priorState,
		streams: [{ name: "people" }],
	});
	const diagnostics: string[] = [];
	setConnectorDiagnosticSink((line) => diagnostics.push(line));

	try {
		await collectGoogleContacts(ctx, {
			clientFactory: () => fakeClient,
			env: ENV,
			now: () => FIXED_NOW,
			...FAKE_TOKEN,
		});
	} finally {
		setConnectorDiagnosticSink(undefined);
	}

	assert.equal(records.filter((r) => r.stream === "people").length, 1);
	const cursor = lastStateCursor(messages, "people") as {
		sync_token?: string;
		fingerprints?: Record<string, string>;
	};
	assert.equal(cursor.sync_token, "sync-fresh");
	assert.equal(cursor.fingerprints?.stale, undefined);
	assert.ok(
		progressMessages.includes(
			"Refreshing all Google Contacts (the saved sync point expired)",
		),
	);
	assertUserFacingProgress(
		progressMessages.map((message) => ({ type: "PROGRESS", message })),
	);
	assert.deepEqual(diagnostics, [
		'[google_contacts-diagnostic] sync_token_rejected {"action":"full_resync","http_status":410,"stream":"people"}',
	]);
});

test("proactively forces a full resync when the syncToken is past its 7-day window, without waiting for a 410", async () => {
	const fakeClient = new FakePeopleClient({
		connectionPages: [
			{
				people: [makePerson({ resourceName: "people/c1" })],
				nextPageToken: null,
				nextSyncToken: "sync-new",
			},
		],
	});
	// synced_at is 8 days before FIXED_NOW — past the 6-day proactive threshold.
	const eightDaysAgo = new Date(
		FIXED_NOW - 8 * 24 * 60 * 60 * 1000,
	).toISOString();
	const priorState = {
		people: {
			sync_token: "sync-old",
			synced_at: eightDaysAgo,
			fingerprints: {},
		},
	};
	const { ctx, progressMessages } = makeContext({
		state: priorState,
		streams: [{ name: "people" }],
	});
	const diagnostics: string[] = [];
	setConnectorDiagnosticSink((line) => diagnostics.push(line));

	try {
		await collectGoogleContacts(ctx, {
			clientFactory: () => fakeClient,
			env: ENV,
			now: () => FIXED_NOW,
			...FAKE_TOKEN,
		});
	} finally {
		setConnectorDiagnosticSink(undefined);
	}

	const call = fakeClient.calls.find((c) => c.method === "listConnectionsPage");
	assert.ok(call);
	// No syncToken sent — full resync requested proactively, before any 410.
	assert.equal((call.args as { syncToken?: string }).syncToken, undefined);
	assert.ok(
		progressMessages.includes(
			"Refreshing all Google Contacts (the saved sync point is too old)",
		),
	);
	assertUserFacingProgress(
		progressMessages.map((message) => ({ type: "PROGRESS", message })),
	);
	assert.deepEqual(diagnostics, [
		'[google_contacts-diagnostic] sync_token_stale {"action":"full_resync","stream":"people","token_validity_days":7,"proactive_threshold_days":6}',
	]);
});

test("does not force a full resync when the syncToken is still within its validity window", async () => {
	const fakeClient = new FakePeopleClient({
		connectionPages: [
			{
				people: [makePerson({ resourceName: "people/c1" })],
				nextPageToken: null,
				nextSyncToken: "sync-new",
			},
		],
	});
	const oneDayAgo = new Date(FIXED_NOW - 1 * 24 * 60 * 60 * 1000).toISOString();
	const priorState = {
		people: {
			sync_token: "sync-recent",
			synced_at: oneDayAgo,
			fingerprints: {},
		},
	};
	const { ctx } = makeContext({
		state: priorState,
		streams: [{ name: "people" }],
	});

	await collectGoogleContacts(ctx, {
		clientFactory: () => fakeClient,
		env: ENV,
		now: () => FIXED_NOW,
		...FAKE_TOKEN,
	});

	const call = fakeClient.calls.find((c) => c.method === "listConnectionsPage");
	assert.ok(call);
	assert.equal((call.args as { syncToken?: string }).syncToken, "sync-recent");
});

test("unchanged person does not re-emit but the cursor still advances", async () => {
	const person = makePerson({ resourceName: "people/c1" });
	const seedCtx = makeContext({ streams: [{ name: "people" }] });
	await collectGoogleContacts(seedCtx.ctx, {
		clientFactory: () =>
			new FakePeopleClient({
				connectionPages: [
					{ people: [person], nextPageToken: null, nextSyncToken: "sync-1" },
				],
			}),
		env: ENV,
		now: () => FIXED_NOW,
		...FAKE_TOKEN,
	});
	const seededState = lastStateCursor(seedCtx.messages, "people");

	const fakeClient = new FakePeopleClient({
		connectionPages: [
			{ people: [person], nextPageToken: null, nextSyncToken: "sync-2" },
		],
	});
	const { ctx, records } = makeContext({
		state: { people: seededState as Record<string, unknown> },
		streams: [{ name: "people" }],
	});
	await collectGoogleContacts(ctx, {
		clientFactory: () => fakeClient,
		env: ENV,
		now: () => FIXED_NOW,
		...FAKE_TOKEN,
	});

	assert.equal(records.filter((r) => r.stream === "people").length, 0);
});

test("no-op when neither people nor contact_groups streams are requested", async () => {
	const fakeClient = new FakePeopleClient({});
	const { ctx, records } = makeContext({ streams: [] });

	await collectGoogleContacts(ctx, {
		clientFactory: () => fakeClient,
		env: ENV,
		now: () => FIXED_NOW,
		...FAKE_TOKEN,
	});

	assert.equal(fakeClient.calls.length, 0);
	assert.equal(records.length, 0);
});

// ─── Default credential-resolution path (no getAccessToken override) ────
//
// Every test above passes FAKE_TOKEN, which bypasses collectGoogleContacts's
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
		const fakeClient = new FakePeopleClient({
			connectionPages: [
				{ people: [], nextPageToken: null, nextSyncToken: "sync-1" },
			],
		});
		let capturedAccessToken: string | null = null;
		const { ctx } = makeContext({ streams: [{ name: "people" }] });

		// No getAccessToken override — exercises collectGoogleContacts's own
		// default closure, which must call resolveGoogleOAuthCredentials +
		// refreshGoogleAccessToken exactly as production does.
		await collectGoogleContacts(ctx, {
			clientFactory: (accessToken) => {
				capturedAccessToken = accessToken;
				return fakeClient;
			},
			env: ENV,
			now: () => FIXED_NOW,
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
			ENV.GOOGLE_CONTACTS_REFRESH_TOKEN,
		);
		assert.equal(params.get("grant_type"), "refresh_token");
		assert.equal(capturedAccessToken, "ya29.from-real-refresh-flow");
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("default getAccessToken path surfaces google_contacts_auth_failed on invalid_grant (400) without calling the client", async () => {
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
		const { ctx } = makeContext({ streams: [{ name: "people" }] });

		await assert.rejects(
			() =>
				collectGoogleContacts(ctx, {
					clientFactory: () => {
						clientFactoryCalled = true;
						return new FakePeopleClient({});
					},
					env: ENV,
					now: () => FIXED_NOW,
				}),
			/google_contacts_auth_failed/,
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

// ─── Coverage accounting ─────────────────────────────────────────────────
//
// `considered`/`covered` used to both be `peopleCursor.size()`, which made a
// shortfall unreportable: the two counts were the same expression, so the
// stream read 100% covered no matter what the run actually did. These pin the
// two ways that lie showed up.

function peopleCoverage(
	messages: readonly EmittedMessage[],
): Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> | undefined {
	return messages.find(
		(msg): msg is Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> =>
			msg.type === "DETAIL_COVERAGE" && msg.stream === "people",
	);
}

test("a person the shape check rejects is considered but NOT covered", async () => {
	// `biography` is `pdppSafeText` — a NUL byte makes the record fail the
	// runtime's shape check, so it is dropped rather than stored. The run
	// therefore accounted for only one of the two contacts it enumerated.
	const poisoned = makePerson({
		resourceName: "people/c2",
		biography: `bio${String.fromCharCode(0)}drift`,
	});
	const fakeClient = new FakePeopleClient({
		connectionPages: [
			{
				people: [makePerson({ resourceName: "people/c1" }), poisoned],
				nextPageToken: null,
				nextSyncToken: "sync-1",
			},
		],
	});
	const { ctx, messages } = makeContext({ streams: [{ name: "people" }] });

	await collectGoogleContacts(ctx, {
		clientFactory: () => fakeClient,
		env: ENV,
		now: () => FIXED_NOW,
		...FAKE_TOKEN,
	});

	const coverage = peopleCoverage(messages);
	assert.ok(coverage, "people must emit DETAIL_COVERAGE");
	assert.equal(
		coverage?.considered,
		2,
		"both enumerated contacts were weighed",
	);
	assert.equal(
		coverage?.covered,
		1,
		"the rejected contact must NOT count as covered — this is the shortfall",
	);
});

test("an incremental syncToken run counts only what it enumerated, not the carry-forward cursor", async () => {
	// The delta returns one changed contact; prior STATE holds three. Counting
	// the cursor made `considered` 3 — contacts this run never looked at — which
	// is exactly the fabricated denominator the contract forbids.
	const priorState = {
		people: {
			sync_token: "sync-prior",
			synced_at: new Date(FIXED_NOW).toISOString(),
			fingerprints: {
				"people/c1": "aaa",
				"people/c2": "bbb",
				"people/c3": "ccc",
			},
		},
	};
	const fakeClient = new FakePeopleClient({
		connectionPages: [
			{
				people: [makePerson({ resourceName: "people/c2" })],
				nextPageToken: null,
				nextSyncToken: "sync-next",
			},
		],
	});
	const { ctx, messages } = makeContext({
		state: priorState,
		streams: [{ name: "people" }],
	});

	await collectGoogleContacts(ctx, {
		clientFactory: () => fakeClient,
		env: ENV,
		now: () => FIXED_NOW,
		...FAKE_TOKEN,
	});

	const coverage = peopleCoverage(messages);
	assert.equal(
		coverage?.considered,
		1,
		"a delta run enumerated exactly one contact",
	);
	assert.equal(coverage?.covered, 1, "and accounted for it");
});

test("a truncated walk saves the page token so the next run can resume", async () => {
	const fakeClient = new FakePeopleClient({
		connectionPages: [
			{
				people: [makePerson({ resourceName: "people/c1" })],
				nextPageToken: "page-2",
				nextSyncToken: null,
			},
		],
	});
	const { ctx, messages } = makeContext({ streams: [{ name: "people" }] });
	await collectGoogleContacts(ctx, {
		clientFactory: () => fakeClient,
		env: ENV,
		maxPages: 1,
		...FAKE_TOKEN,
	});
	const cursor = lastStateCursor(
		messages,
		"people",
	) as GoogleContactsState["people"];
	assert.equal(cursor?.walk_resume?.page_token, "page-2");
	assert.deepEqual(cursor?.walk_resume?.seen_ids, ["people/c1"]);
	assert.equal(cursor?.sync_token, undefined);
});

test("the next run resumes from the saved page token and completes the walk", async () => {
	const firstClient = new FakePeopleClient({
		connectionPages: [
			{
				people: [makePerson({ resourceName: "people/c1" })],
				nextPageToken: "page-2",
				nextSyncToken: null,
			},
		],
	});
	const first = makeContext({ streams: [{ name: "people" }] });
	await collectGoogleContacts(first.ctx, {
		clientFactory: () => firstClient,
		env: ENV,
		maxPages: 1,
		...FAKE_TOKEN,
	});
	const saved = lastStateCursor(
		first.messages,
		"people",
	) as GoogleContactsState["people"];
	const seenOptions: Array<{ pageToken?: string; syncToken?: string }> = [];
	const secondClient = new FakePeopleClient({
		onListConnections: (options) => {
			seenOptions.push(options);
			return {
				people: [makePerson({ resourceName: "people/c2" })],
				nextPageToken: null,
				nextSyncToken: "sync-2",
			};
		},
	});
	const second = makeContext({
		state: saved ? { people: saved } : {},
		streams: [{ name: "people" }],
	});
	await collectGoogleContacts(second.ctx, {
		clientFactory: () => secondClient,
		env: ENV,
		...FAKE_TOKEN,
	});
	assert.deepEqual(seenOptions, [{ pageToken: "page-2" }]);
	assert.deepEqual(
		[...first.records, ...second.records].map((record) => record.data.id),
		["people/c1", "people/c2"],
		"both runs together hold every contact once",
	);
	assert.equal(
		second.messages.some((message) => message.type === "SKIP_RESULT"),
		false,
		"the run that reaches the end has nothing more to come",
	);
	const cursor = lastStateCursor(
		second.messages,
		"people",
	) as GoogleContactsState["people"];
	assert.equal(cursor?.sync_token, "sync-2");
	assert.equal(cursor?.walk_resume, undefined);
});

/** One people sync of one page that starts from the state DataConnect saved. */
async function onePageSync(
	state: Record<string, unknown>,
	page: (pageToken: string | undefined) => ConnectionsPage,
	collectionMode?: "full_refresh",
) {
	const asked: Array<string | undefined> = [];
	const run = makeContext({
		state: state as GoogleContactsState,
		streams: [{ name: "people" }],
	});
	await collectGoogleContacts(
		{ ...run.ctx, ...(collectionMode ? { collectionMode } : {}) },
		{
			clientFactory: () =>
				new FakePeopleClient({
					onListConnections: ({ pageToken, syncToken }) => {
						asked.push(syncToken ?? pageToken);
						return page(pageToken);
					},
				}),
			env: ENV,
			maxPages: 1,
			...FAKE_TOKEN,
		},
	);
	return {
		asked,
		ids: run.records.map((record) => String(record.data.id)),
		more: run.messages.some((m) => m.type === "SKIP_RESULT" && m.continuation),
		state: savedState("google_contacts", {
			messages: run.messages,
			prior: state,
			requested: ["people"],
		}),
	};
}

/** Contact c1 on the first page, c2 on "page-2", and so on, `last` pages. */
const contactPage =
	(last: number) =>
	(pageToken: string | undefined): ConnectionsPage => {
		const at = Number(pageToken?.replace("page-", "") ?? 1);
		return {
			people: [makePerson({ resourceName: `people/c${at}` })],
			nextPageToken: at < last ? `page-${at + 1}` : null,
			nextSyncToken: at < last ? null : "sync-end",
		};
	};

test("over several syncs: every contact comes once, and a sync that gets the same page again has no more to come", async () => {
	const ids: string[] = [];
	let state: Record<string, unknown> = {};
	let more = true;
	for (let run = 0; more; run += 1) {
		assert.ok(run < 6, "the walk does not end");
		const sync = await onePageSync(state, contactPage(4));
		ids.push(...sync.ids);
		({ more, state } = sync);
	}
	assert.deepEqual(
		ids,
		[1, 2, 3, 4].map((at) => `people/c${at}`),
	);

	const first = await onePageSync({}, contactPage(4));
	const stuck = await onePageSync(first.state, () => ({
		people: [makePerson({ resourceName: "people/c2" })],
		nextPageToken: "page-2",
		nextSyncToken: null,
	}));
	assert.equal(stuck.more, false);
	assert.deepEqual(stuck.state, first.state);
});

test("a full refresh reads the contacts from the first page and sends them again", async () => {
	const first = await onePageSync({}, contactPage(4));
	const refresh = await onePageSync(
		first.state,
		contactPage(4),
		"full_refresh",
	);
	assert.deepEqual(refresh.asked, [undefined]);
	assert.deepEqual(refresh.ids, ["people/c1"]);

	const done = await onePageSync({}, contactPage(1));
	const again = await onePageSync(done.state, contactPage(1), "full_refresh");
	assert.deepEqual(again.asked, [undefined], "not only the changes");
	assert.deepEqual(again.ids, ["people/c1"]);
});

test("prune waits for the full walk and keeps contacts seen in earlier segments", async () => {
	const firstClient = new FakePeopleClient({
		connectionPages: [
			{
				people: [makePerson({ resourceName: "people/c1" })],
				nextPageToken: "page-2",
				nextSyncToken: null,
			},
		],
	});
	const first = makeContext({
		state: {
			people: {
				fingerprints: {
					"people/c-gone": "gone",
					"people/c1": "old-c1",
					"people/c2": "old-c2",
				},
			},
		},
		streams: [{ name: "people" }],
	});
	await collectGoogleContacts(first.ctx, {
		clientFactory: () => firstClient,
		env: ENV,
		maxPages: 1,
		...FAKE_TOKEN,
	});
	const saved = lastStateCursor(
		first.messages,
		"people",
	) as GoogleContactsState["people"];
	assert.ok(
		saved?.fingerprints?.["people/c-gone"],
		"a partial walk must not prune",
	);
	assert.equal(saved?.walk_resume?.page_token, "page-2");
	const secondClient = new FakePeopleClient({
		connectionPages: [
			{
				people: [makePerson({ resourceName: "people/c2" })],
				nextPageToken: null,
				nextSyncToken: "sync-2",
			},
		],
	});
	const second = makeContext({
		state: { people: saved },
		streams: [{ name: "people" }],
	});
	await collectGoogleContacts(second.ctx, {
		clientFactory: () => secondClient,
		env: ENV,
		...FAKE_TOKEN,
	});
	const cursor = lastStateCursor(
		second.messages,
		"people",
	) as GoogleContactsState["people"];
	assert.deepEqual(Object.keys(cursor?.fingerprints ?? {}).sort(), [
		"people/c1",
		"people/c2",
	]);
});

test("an expired saved page token restarts the walk from the beginning", async () => {
	const firstClient = new FakePeopleClient({
		connectionPages: [
			{
				people: [makePerson({ resourceName: "people/c1" })],
				nextPageToken: "page-2",
				nextSyncToken: null,
			},
		],
	});
	const first = makeContext({ streams: [{ name: "people" }] });
	await collectGoogleContacts(first.ctx, {
		clientFactory: () => firstClient,
		env: ENV,
		maxPages: 1,
		...FAKE_TOKEN,
	});
	const saved = lastStateCursor(
		first.messages,
		"people",
	) as GoogleContactsState["people"];
	assert.ok(saved?.walk_resume);
	const staleState: GoogleContactsState = {
		people: {
			...saved,
			walk_resume: { ...saved.walk_resume, page_token: "page-stale" },
		},
	};
	const seenPageTokens: Array<string | undefined> = [];
	const secondClient = new FakePeopleClient({
		onListConnections: (options) => {
			seenPageTokens.push(options.pageToken);
			if (options.pageToken === "page-stale") {
				throw new PeopleApiError(400, "stale page token");
			}
			return {
				people: [
					makePerson({ resourceName: "people/c1" }),
					makePerson({ resourceName: "people/c2" }),
				],
				nextPageToken: null,
				nextSyncToken: "sync-2",
			};
		},
	});
	const second = makeContext({
		state: staleState,
		streams: [{ name: "people" }],
	});
	await collectGoogleContacts(second.ctx, {
		clientFactory: () => secondClient,
		env: ENV,
		...FAKE_TOKEN,
	});
	assert.deepEqual(seenPageTokens, ["page-stale", undefined]);
	assert.deepEqual(
		second.records.map((record) => record.data.id),
		["people/c2"],
		"the restarted walk re-reads c1 but fingerprint suppression keeps it from re-emitting",
	);
	const cursor = lastStateCursor(
		second.messages,
		"people",
	) as GoogleContactsState["people"];
	assert.equal(cursor?.sync_token, "sync-2");
	assert.equal(cursor?.walk_resume, undefined);
});
