// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
import { watchConnectorRun } from "../../packages/polyfill-connectors/src/held-position.ts";
import type { ConnectionsPage, ContactGroup, Person } from "./api.ts";
import { PeopleApiError, PeopleSyncTokenExpiredError } from "./api.ts";
import type { GoogleContactsState, PeopleState } from "./index.ts";
import { accountMark, collectGoogleContacts } from "./index.ts";

const ACCOUNT = accountMark("people/1");

class FakePeopleClient {
	readonly calls: Array<{ args?: unknown; method: string }> = [];
	private readonly account: string | null;
	private readonly groups: ContactGroup[];
	private readonly connectionPages: ConnectionsPage[];
	private readonly onListConnections?: (options: {
		pageToken?: string;
		syncToken?: string;
	}) => ConnectionsPage;

	constructor(args: {
		/** Null: Google does not name the account. */
		account?: string | null;
		connectionPages?: ConnectionsPage[];
		groups?: ContactGroup[];
		onListConnections?: (options: {
			pageToken?: string;
			syncToken?: string;
		}) => ConnectionsPage;
	}) {
		this.account = args.account === undefined ? "people/1" : args.account;
		this.groups = args.groups ?? [];
		this.connectionPages = args.connectionPages ?? [];
		if (args.onListConnections) {
			this.onListConnections = args.onListConnections;
		}
	}

	readAccountId(): Promise<string> {
		return this.account === null
			? Promise.reject(new Error("synthetic: no account"))
			: Promise.resolve(this.account);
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
		birthday: null,
		events: [],
		imClients: [],
		urls: [],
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
	const observe = watchConnectorRun();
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
				observe(msg);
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

test("a person omitted by selection comes on a later full read", async () => {
	const run = async (state: GoogleContactsState, selected: boolean) => {
		const { ctx, records, messages } = makeContext({ state, streams: [{ name: "people" }] });
		const fakeClient = new FakePeopleClient({ connectionPages: [{
			people: [makePerson({ resourceName: "people/fixture" })],
			nextPageToken: null,
			nextSyncToken: "sync-1",
		}] });
		await collectGoogleContacts({ ...ctx, isRecordSelected: () => selected,
			emitRecord: selected ? ctx.emitRecord : () => Promise.resolve() }, {
			clientFactory: () => fakeClient,
			env: ENV,
			now: () => FIXED_NOW,
			...FAKE_TOKEN,
		});
		return { records, cursor: lastStateCursor(messages, "people") };
	};
	const limited = await run({}, false);
	assert.equal(limited.records.length, 0);
	assert.ok(limited.cursor);
	const whole = await run({ people: limited.cursor } as GoogleContactsState, true);
	assert.equal(whole.records.length, 1);
});

test("contacts from before the start date come later, also when the released version noted them as sent", async () => {
	const people = [
		makePerson({ resourceName: "people/old", updated: "2026-01-01T00:00:00Z" }),
		makePerson({ resourceName: "people/new", updated: "2026-07-01T00:00:00Z" }),
	];
	const run = async (state: GoogleContactsState, since?: string) => {
		const { ctx, messages, records } = makeContext({
			state,
			streams: [{ name: "people", ...(since ? { time_range: { since } } : {}) }],
		});
		await collectGoogleContacts(ctx, {
			clientFactory: () =>
				new FakePeopleClient({
					onListConnections: ({ syncToken }) => ({
						people: syncToken ? [] : people,
						nextPageToken: null,
						nextSyncToken: "sync-2",
					}),
				}),
			env: ENV,
			now: () => FIXED_NOW,
			...FAKE_TOKEN,
		});
		return {
			sent: records.map(({ data }) => data.id),
			state: { people: lastStateCursor(messages, "people") } as GoogleContactsState,
		};
	};
	// The released version noted every contact, also those the runtime left out.
	const all = await run({});
	const { fingerprints } = all.state.people ?? {};
	assert.deepEqual(Object.keys(fingerprints ?? {}).sort(), ["people/new", "people/old"]);
	const released = {
		people: {
			sync_token: "sync-1",
			synced_at: "2026-08-06T00:00:00.000Z",
			fingerprints,
		},
	} as GoogleContactsState;
	const updated = await run(released, "2026-06-01T00:00:00Z");
	assert.deepEqual(updated.sent, ["people/new"]);
	const quiet = await run(updated.state, "2026-06-01T00:00:00Z");
	assert.deepEqual(quiet.sent, []);
	const wider = await run(quiet.state);
	assert.deepEqual(wider.sent, ["people/old", "people/new"]);
	assert.deepEqual((await run(wider.state)).sent, []);
});

for (const { name, listed, scope, expected, keeps } of [
	{ name: "is deleted", listed: ["people/a"], expected: ["people/a", "people/gone deleted"] },
	{ name: "is not deleted when a page is missing", listed: ["people/a"], expected: ["people/a"], keeps: true },
	{ name: "is not deleted when Google lists nobody", listed: [], expected: [], keeps: true },
	{ name: "waits while there is a start date", listed: ["people/a"], scope: { since: "2026-01-01T00:00:00Z" }, expected: ["people/a"] },
].map((one) => ({ scope: undefined, keeps: false, ...one })))
	test(`a contact deleted before the sync point expired ${name}`, async () => {
		const sync = async (state: GoogleContactsState, limits?: typeof scope) => {
			const { ctx, messages, records } = makeContext({
				state,
				streams: [{ name: "people", ...(limits ? { time_range: limits } : {}) }],
			});
			await collectGoogleContacts({ ...ctx, collectionMode: "incremental" }, {
				clientFactory: () =>
					new FakePeopleClient({
						onListConnections: ({ syncToken }) => {
							if (syncToken === "sync-expired")
								throw new PeopleSyncTokenExpiredError();
							return {
								people: listed.map((resourceName) => makePerson({ resourceName })),
								nextPageToken: name.includes("page") ? "more" : null,
								nextSyncToken: "sync-fresh",
							};
						},
					}),
				env: ENV,
				maxPages: 1,
				now: () => FIXED_NOW,
				...FAKE_TOKEN,
			});
			return {
				sent: records.map(({ data }) => `${data.id}${data.deleted ? " deleted" : ""}`),
				state: { people: lastStateCursor(messages, "people") } as GoogleContactsState,
			};
		};
		const limits = { items: null, since: scope ? Date.parse(scope.since) : null, until: null };
		const { sent, state } = await sync(
			{
				people: {
					account: ACCOUNT,
					sync_token: "sync-expired",
					place: { limits },
					synced_at: "2026-08-06T00:00:00Z",
					fingerprints: { "people/gone": "abc" },
				},
			},
			scope,
		);
		assert.deepEqual(sent, expected);
		if (state.people)
			assert.equal(Boolean(state.people.fingerprints?.["people/gone"]), keeps);
		if (scope)
			assert.ok((await sync(state)).sent.includes("people/gone deleted"));
	});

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
				readAccountId: () => fakeClient.readAccountId(),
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

test("unreadable groups-only response does not save a new position", async () => {
	const { ctx, messages, records } = makeContext({
		state: { contact_groups: { fingerprints: { "contactGroups/fixture": "prior" } } },
		streams: [{ name: "contact_groups" }],
	});
	const client = new FakePeopleClient({});
	await collectGoogleContacts(ctx, {
		clientFactory: () => ({
			readAccountId: () => client.readAccountId(),
			listContactGroups: () => Promise.reject(new SyntaxError("google_people_invalid_contact_groups")),
			listConnectionsPage: (options) => client.listConnectionsPage(options),
		}),
		now: () => FIXED_NOW,
		...FAKE_TOKEN,
	});
	assert.deepEqual(records, []);
	assert.equal(lastStateCursor(messages, "contact_groups"), undefined);
	assert.ok(messages.some((message) => message.type === "SKIP_RESULT" &&
		message.stream === "contact_groups" && message.reason === "contact_groups_fetch_incomplete"));
});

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
					readAccountId: () => Promise.resolve("people/1"),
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
	await collectGoogleContacts({ ...ctx, collectionMode: "incremental" }, {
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
	// The ceiling named must be the one in force. No plain skip: beside it the
	// app would forget which contacts it was sent.
	assert.ok(
		messages.some(
			(message) =>
				message.type === "PROGRESS" &&
				message.stream === "people" &&
				/1-page limit/.test(message.message),
		),
		"a truncated walk must disclose itself to the owner",
	);
	assert.ok(!messages.some((message) => message.type === "SKIP_RESULT"));
	// Coverage IS emitted on a truncated walk — suppressing it would leave the
	// stream with no denominator at all. What must never happen is a COMPLETE
	// claim: the unread page inflates `considered`, so the shortfall is visible.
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
	assert.ok(
		(considered as number) > (covered as number),
		`truncation must read as a shortfall, got ${String(covered)}/${String(considered)}`,
	);
});

test("a capped incremental run that read nothing new says so and keeps the saved sync point", async () => {
	const syncedAt = "2026-08-06T00:00:00Z";
	const fakeClient = new FakePeopleClient({
		connectionPages: [
			{ people: [], nextPageToken: "page2", nextSyncToken: null },
			{ people: [], nextPageToken: null, nextSyncToken: "sync-new" },
		],
	});
	const { ctx, messages } = makeContext({
		state: {
			people: {
				account: ACCOUNT,
				sync_token: "sync-old",
				synced_at: syncedAt,
				fingerprints: {},
				place: { limits: { items: null, since: null, until: null } },
			},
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

	// Nothing is sent as the new place, so the app keeps the one it has.
	assert.ok(!messages.some((message) => message.type === "STATE"));
	assert.deepEqual(
		messages.flatMap((message) =>
			message.type === "SKIP_RESULT" ? [message.reason] : [],
		),
		["older_pages_deferred_page_budget"],
	);
});

for (const [what, state] of [
	["the first read of an account", undefined],
	["a read that replaces an old sync point", "2026-07-01T00:00:00Z"],
] as const) {
	test(`a list that ends early without a sync token deletes nothing: ${what}`, async () => {
		const [ann, bob] = ["people/ann", "people/bob"].map((resourceName) =>
			makePerson({ resourceName }),
		) as [Person, Person];
		const sync = async (
			people: PeopleState | undefined,
			onListConnections: (options: { pageToken?: string; syncToken?: string }) => ConnectionsPage,
		) => {
			const { ctx, messages, records } = makeContext({
				state: people ? { people } : {},
				streams: [{ name: "people" }],
			});
			await collectGoogleContacts({ ...ctx, collectionMode: "incremental" }, {
				clientFactory: () => new FakePeopleClient({ onListConnections }),
				env: ENV,
				now: () => FIXED_NOW,
				...FAKE_TOKEN,
			});
			return {
				deleted: records.filter(({ data }) => data.deleted).map(({ data }) => data.id),
				notices: messages.flatMap((m) => (m.type === "SKIP_RESULT" ? [m.reason] : [])),
				place: (lastStateCursor(messages, "people") ?? people) as PeopleState | undefined,
			};
		};
		const first = await sync(undefined, () => ({
			people: [ann, bob],
			nextPageToken: null,
			nextSyncToken: "sync-1",
		}));
		assert.ok(first.place);
		const { sync_token: _none, ...withoutToken } = first.place;
		const saved = state ? { ...first.place, synced_at: state } : withoutToken;

		// The second page came with status 200, but with nothing in it.
		const cut = await sync(saved, ({ pageToken, syncToken }) => {
			if (syncToken) return { people: [], nextPageToken: null, nextSyncToken: "sync-2" };
			return pageToken
				? { people: [], nextPageToken: null, nextSyncToken: null }
				: { people: [ann], nextPageToken: "page-2", nextSyncToken: null };
		});
		assert.deepEqual(cut.deleted, []);
		assert.ok(cut.place?.fingerprints?.["people/bob"], "bob is still known");
		assert.equal(cut.place?.synced_at, saved.synced_at, "not noted as a full read");

		// The next list is complete, and bob is really gone.
		const next = await sync(cut.place, ({ syncToken }) => ({
			people: syncToken ? [] : [ann],
			nextPageToken: null,
			nextSyncToken: "sync-3",
		}));
		assert.deepEqual(next.deleted, ["people/bob"]);
	});
}

test("a list of changes that ends without a sync token keeps the saved one", async () => {
	const people: PeopleState = {
		account: ACCOUNT,
		sync_token: "sync-old",
		synced_at: "2026-08-06T00:00:00Z",
		fingerprints: {},
		place: { limits: { items: null, since: null, until: null } },
	};
	const { ctx, messages, records } = makeContext({
		state: { people },
		streams: [{ name: "people" }],
	});
	await collectGoogleContacts({ ...ctx, collectionMode: "incremental" }, {
		clientFactory: () =>
			new FakePeopleClient({
				connectionPages: [
					{
						people: [makePerson({ resourceName: "people/ann" })],
						nextPageToken: "page-2",
						nextSyncToken: null,
					},
					{ people: [], nextPageToken: null, nextSyncToken: null },
				],
			}),
		env: ENV,
		now: () => FIXED_NOW,
		...FAKE_TOKEN,
	});
	assert.equal(records.length, 1);
	const place = (lastStateCursor(messages, "people") ?? people) as PeopleState;
	assert.equal(place.sync_token, "sync-old");
});

test("the notice for a contact list above the limit does not promise to go on where it stopped", async () => {
	const { reason_display_messages: shown } = JSON.parse(
		readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
	) as { reason_display_messages: Record<string, string> };
	assert.doesNotMatch(
		shown.older_pages_deferred_page_budget ?? "",
		/picks up|goes on|continue/iu,
	);
	assert.match(
		shown.older_pages_deferred_page_budget ?? "",
		/reads the same part of the list again/u,
	);
	// And that is what the next sync does.
	const asked: unknown[] = [];
	let state: Record<string, unknown> = {};
	for (let sync = 0; sync < 2; sync += 1) {
		const client = new FakePeopleClient({
			connectionPages: [
				{
					people: [makePerson({ resourceName: "people/c1" })],
					nextPageToken: "page2",
					nextSyncToken: null,
				},
			],
		});
		const { ctx, messages } = makeContext({
			state,
			streams: [{ name: "people" }],
		});
		await collectGoogleContacts({ ...ctx, collectionMode: "incremental" }, {
			clientFactory: () => client,
			env: ENV,
			maxPages: 1,
			now: () => FIXED_NOW,
			...FAKE_TOKEN,
		});
		asked.push(
			...client.calls
				.filter(({ method }) => method === "listConnectionsPage")
				.map(
					({ args }) =>
						(args as { pageToken?: string } | undefined)?.pageToken ?? null,
				),
		);
		const sent = messages.findLast((message) => message.type === "STATE");
		if (sent?.type === "STATE") state = { people: sent.cursor };
	}
	assert.deepEqual(asked, [null, null]);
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
			account: ACCOUNT,
			sync_token: "sync-1",
			synced_at: "2026-08-06T00:00:00Z",
			place: { limits: { items: null, since: null, until: null } },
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
			account: ACCOUNT,
			sync_token: "sync-expired",
			place: { limits: { items: null, since: null, until: null } },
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

	assert.deepEqual(
		records.map(({ data }) => [data.id, data.deleted]),
		[
			["people/c-full", false],
			["stale", true],
		],
	);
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
		'[google_contacts-diagnostic] sync_token_rejected {"action":"full_resync","stream":"people"}',
	]);
});

test("reads everything again when the syncToken nears its 7-day end, and takes the deletions with it", async () => {
	const fakeClient = new FakePeopleClient({
		onListConnections: ({ syncToken }) => ({
			people: [
				syncToken === undefined
					? makePerson({ resourceName: "people/c1" })
					: makePerson({ resourceName: "people/gone", deleted: true }),
			],
			nextPageToken: null,
			nextSyncToken: syncToken === undefined ? "sync-new" : "sync-newer",
		}),
	});
	// synced_at is 6 days before FIXED_NOW, at the 6-day threshold.
	const sixDaysAgo = new Date(
		FIXED_NOW - 6 * 24 * 60 * 60 * 1000,
	).toISOString();
	const priorState = {
		people: {
			account: ACCOUNT,
			sync_token: "sync-old",
			synced_at: sixDaysAgo,
			fingerprints: { "people/gone": "abc" },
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

	assert.deepEqual(
		fakeClient.calls.map((c) => (c.args as { syncToken?: string }).syncToken),
		[undefined, "sync-old"],
	);
	assert.deepEqual(
		records.map((r) => r.data.id),
		["people/c1", "people/gone"],
	);
	const cursor = lastStateCursor(messages, "people") as { sync_token?: string };
	assert.equal(cursor.sync_token, "sync-new");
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
			account: ACCOUNT,
			sync_token: "sync-recent",
			synced_at: oneDayAgo,
			place: { limits: { items: null, since: null, until: null } },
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

	await collectGoogleContacts({ ...ctx, collectionMode: "incremental" }, {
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
			account: ACCOUNT,
			sync_token: "sync-prior",
			synced_at: new Date(FIXED_NOW).toISOString(),
			place: { limits: { items: null, since: null, until: null } },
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

test("refresh resends an unchanged contact and still signals a removed contact", async () => {
	const read=async (state:GoogleContactsState, ids:string[], collectionMode:"incremental"|"full_refresh")=>{
		const {ctx,records,messages}=makeContext({state,streams:[{name:"people"}]});
		await collectGoogleContacts({...ctx,collectionMode},{
			clientFactory:()=>new FakePeopleClient({onListConnections:({syncToken})=>({
				people:syncToken?[]:ids.map(resourceName=>makePerson({resourceName})),nextPageToken:null,nextSyncToken:"sync-1",
			})}),
			env:ENV,now:()=>FIXED_NOW,...FAKE_TOKEN,
		});
		return {records,state:{people:lastStateCursor(messages,"people")} as GoogleContactsState};
	};
	const prior=await read({},["people/a","people/gone"],"incremental");
	assert.equal((await read(prior.state,["people/a","people/gone"],"incremental")).records.length,0);
	const full=await read(prior.state,["people/a"],"full_refresh");
	assert.deepEqual(full.records.map(r=>[r.data.id,!!r.data.deleted]),[["people/a",false],["people/gone",true]]);
});

test("full refresh replays a known group and prunes the absent group fingerprint", async () => {
	const read = async (state: GoogleContactsState, ids: string[], collectionMode: "incremental" | "full_refresh") => {
		const { ctx, records, messages } = makeContext({ state, streams: [{ name: "contact_groups" }] });
		await collectGoogleContacts({ ...ctx, collectionMode }, {
			clientFactory: () => new FakePeopleClient({ groups: ids.map(resourceName => ({ resourceName, name: resourceName, memberCount: 1 })) }),
			env: ENV, now: () => FIXED_NOW, ...FAKE_TOKEN,
		});
		return { records, state: { contact_groups: lastStateCursor(messages, "contact_groups") } as GoogleContactsState };
	};
	const first = await read({}, ["contactGroups/a", "contactGroups/gone"], "incremental");
	assert.equal((await read(first.state, ["contactGroups/a", "contactGroups/gone"], "incremental")).records.length, 0);
	const full = await read(first.state, ["contactGroups/a"], "full_refresh");
	assert.deepEqual(full.records.map(r => r.data.id), ["contactGroups/a"]);
	assert.deepEqual(Object.keys(full.state.contact_groups?.fingerprints ?? {}), ["contactGroups/a"]);
});
