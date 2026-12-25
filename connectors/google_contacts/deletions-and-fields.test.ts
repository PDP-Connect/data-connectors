// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What is left in the store after a sync, for deleted contacts and labels and
 * for the birthday, events, web addresses and chat names of a contact. `Store`
 * follows DataConnect's ingest rules: a record replaces the row with its key,
 * only an explicit delete removes a row, and a record outside the time limit
 * ends the run.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type CollectContext,
	makeEmitRecord,
	type RecordData,
	type StreamScope,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { CONSENT_TIME_FIELDS } from "../../packages/polyfill-connectors/src/generated/consent-time-fields.generated.ts";
import { isOnePlainSentence } from "../../packages/polyfill-connectors/src/plain-stop.ts";
import { isOutsideTimeRange } from "../../packages/polyfill-connectors/src/time-range.ts";
import { GooglePeopleClient } from "./api.ts";
import {
	collectGoogleContacts,
	isContactsTombstone,
	normalizeGoogleContactsTerminalError,
} from "./index.ts";
import { validateRecord } from "./schemas.ts";

type ApiPerson = Record<string, unknown> & { resourceName: string };

const IN_2026 = "2026-06-01T09:00:00Z";
const IN_2020 = "2020-06-01T09:00:00Z";

const person = (id: string, updateTime = IN_2026, extra = {}): ApiPerson => ({
	resourceName: `people/${id}`,
	metadata: { sources: [{ type: "CONTACT", updateTime }] },
	names: [{ displayName: id }],
	...extra,
});

const builtInLabel = {
	resourceName: "contactGroups/myContacts",
	groupType: "SYSTEM_CONTACT_GROUP",
};
const label = (id: string) => ({
	resourceName: `contactGroups/${id}`,
	groupType: "USER_CONTACT_GROUP",
});

/** Google's documented reason, on a status its reference does not name. */
const EXPIRED = {
	error: {
		code: 400,
		message: `Sync token is expired. ${"Clear local cache and retry. ".repeat(20)}`,
		details: [
			{
				"@type": "type.googleapis.com/google.rpc.ErrorInfo",
				reason: "EXPIRED_SYNC_TOKEN",
				domain: "people.googleapis.com",
			},
		],
	},
};

/**
 * Google's sync rules, answered through the connector's own API client: a full
 * listing has the live contacts, and a sync token brings what changed since,
 * with deleted contacts as `metadata.deleted`.
 */
class FakeGoogle {
	log: ApiPerson[] = [];
	groups: unknown[] = [builtInLabel];
	pageSize = 1000;
	reads: string[] = [];
	expiredAnswer: (() => Response) | null = null;
	/** An answer that is not a complete listing. */
	emptyAnswer = false;

	readonly fetch = (address: string): Promise<Response> =>
		Promise.resolve(this.answer(new URL(address)));

	remove(id: string): void {
		this.log.push({
			resourceName: `people/${id}`,
			metadata: { deleted: true },
		});
	}

	private answer(url: URL): Response {
		if (url.pathname.endsWith("/contactGroups"))
			return Response.json({ contactGroups: this.groups });
		const syncToken = url.searchParams.get("syncToken");
		this.reads.push(syncToken ? "changes" : "full");
		if (syncToken && this.expiredAnswer) return this.expiredAnswer();
		if (this.emptyAnswer) return Response.json({});
		const latest = new Map(
			this.log
				.slice(Number(syncToken ?? 0))
				.map((p) => [p.resourceName, p] as const),
		);
		const listed = [...latest.values()].filter(
			(p) => syncToken || !(p.metadata as { deleted?: boolean }).deleted,
		);
		const from = Number(url.searchParams.get("pageToken") ?? 0);
		const to = from + this.pageSize;
		return Response.json({
			connections: listed.slice(from, to),
			...(to < listed.length
				? { nextPageToken: String(to) }
				: { nextSyncToken: String(this.log.length) }),
		});
	}
}

type TimeRange = NonNullable<StreamScope["time_range"]>;

class Store {
	readonly google = new FakeGoogle();
	readonly rows = new Map<string, RecordData>();
	deletes: string[] = [];
	sent = 0;
	said: string[] = [];
	state: Record<string, unknown> = {};

	/** One sync through the runtime's own record gate. */
	async sync(time_range?: TimeRange, maxPages = 500): Promise<void> {
		this.google.reads = [];
		this.deletes = [];
		this.sent = 0;
		this.said = [];
		const requested = new Map<string, StreamScope>([
			["contact_groups", { name: "contact_groups" }],
			["people", { name: "people", ...(time_range ? { time_range } : {}) }],
		]);
		const saved = { ...this.state };
		const emit: CollectContext["emit"] = (message) => {
			if (message.type === "STATE") saved[message.stream] = message.cursor;
			if (message.type !== "RECORD") return Promise.resolve();
			if (
				message.op !== "delete" &&
				message.stream === "people" &&
				time_range &&
				isOutsideTimeRange(time_range, message.data.updated)
			)
				throw new Error("Connector emitted RECORD outside declared time_range");
			const key = String(message.key);
			if (message.op !== "delete") {
				this.sent += 1;
				this.rows.set(key, message.data);
			} else if (this.rows.delete(key)) this.deletes.push(key);
			return Promise.resolve();
		};
		const gate = makeEmitRecord({
			requested,
			emit,
			emittedAt: "2026-12-14T00:00:00Z",
			validateRecord,
			isTombstone: isContactsTombstone,
			timeRangeFieldFor: (stream) =>
				CONSENT_TIME_FIELDS.google_contacts?.[stream] ?? null,
		});
		await collectGoogleContacts(
			{
				emit,
				emitRecord: gate.emit,
				isRecordSelected: gate.isSelected,
				progress: (text: string) => {
					this.said.push(text);
					return Promise.resolve();
				},
				requested,
				state: this.state,
			} as unknown as CollectContext,
			{
				clientFactory: () =>
					new GooglePeopleClient({
						accessToken: "synthetic",
						baseUrl: "https://people.invalid/v1",
						fetch: this.google.fetch,
					}),
				getAccessToken: () =>
					Promise.resolve({ accessToken: "fake", expiresAt: Date.now() + 1e6 }),
				maxPages,
			},
		);
		assert.equal(gate.counters.totalSkipped, 0, "every record is valid");
		this.state = JSON.parse(JSON.stringify(saved));
	}

	ids(prefix = "people/"): string[] {
		return [...this.rows.keys()]
			.filter((key) => key.startsWith(prefix))
			.map((key) => key.slice(prefix.length))
			.sort();
	}

	row(id: string): RecordData {
		const row = this.rows.get(`people/${id}`);
		assert.ok(row, `${id} is stored`);
		return row;
	}

	/** Rows and a position as version 0.1.32 left them. */
	earlierVersion(...ids: string[]): void {
		for (const id of ids)
			this.rows.set(`people/${id}`, {
				id: `people/${id}`,
				updated: IN_2026,
			});
		this.state = {
			people: {
				sync_token: String(this.google.log.length),
				synced_at: new Date().toISOString(),
				fingerprints: Object.fromEntries(
					ids.map((id) => [`people/${id}`, "earlier"]),
				),
			},
		};
	}
}

const SINCE_2026 = { since: "2026-01-01T00:00:00Z" };

for (const [name, answer] of [
	["HTTP 410", () => new Response("", { status: 410 })],
	[
		"EXPIRED_SYNC_TOKEN on HTTP 400",
		() => Response.json(EXPIRED, { status: 400 }),
	],
] as const) {
	test(`a contact deleted while the saved position expired is deleted (${name})`, async () => {
		const store = new Store();
		store.google.log.push(person("stays"), person("gone"));
		await store.sync();
		store.google.remove("gone");
		store.google.expiredAnswer = answer;
		await store.sync();
		assert.deepEqual(store.google.reads, ["changes", "full"]);
		assert.deepEqual(store.ids(), ["stays"]);
		assert.deepEqual(store.deletes, ["people/gone"]);

		store.google.expiredAnswer = null;
		await store.sync();
		assert.deepEqual(store.deletes, []);
		assert.equal(store.sent, 0);
	});
}

test("a deleted contact is deleted under a time limit, and the run goes on", async () => {
	const store = new Store();
	store.google.log.push(person("a"), person("b"), person("c"));
	await store.sync(SINCE_2026);
	// Google sends no write time for a deleted contact.
	store.google.remove("b");
	await store.sync(SINCE_2026);
	assert.deepEqual(store.ids(), ["a", "c"]);

	store.google.remove("c");
	store.google.expiredAnswer = () => new Response("", { status: 410 });
	await store.sync(SINCE_2026);
	assert.deepEqual(store.ids(), ["a"]);
});

test("a contact the time limit left out is sent once the limit admits it", async () => {
	const store = new Store();
	store.google.log.push(person("old", IN_2020), person("new"));
	await store.sync(SINCE_2026);
	assert.deepEqual(store.ids(), ["new"]);

	store.google.expiredAnswer = () => new Response("", { status: 410 });
	await store.sync();
	assert.deepEqual(store.ids(), ["new", "old"]);
});

const READ_AGAIN =
	"Reading everything again once, because the start date is now earlier";

for (const [name, timeRange] of [
	["moved back", { since: "2020-01-01T00:00:00Z" }],
	["removed", undefined],
] as const) {
	test(`contacts an older start date left out come once it is ${name}`, async () => {
		const store = new Store();
		store.google.log.push(person("new"), person("old", IN_2020));
		await store.sync(SINCE_2026);
		assert.deepEqual(store.ids(), ["new"]);

		await store.sync(timeRange);
		assert.deepEqual(store.ids(), ["new", "old"]);
		assert.equal(store.sent, 1, "the contact sent before is not sent again");
		assert.ok(store.said.includes(READ_AGAIN));

		await store.sync(timeRange);
		assert.deepEqual(store.google.reads, ["changes"]);
		assert.equal(store.sent, 0);
	});
}

test("contacts an older start date left out come also when the list takes two syncs", async () => {
	const store = new Store();
	store.google.log.push(person("new"), person("old", IN_2020));
	await store.sync(SINCE_2026);
	store.google.pageSize = 1;
	await store.sync(undefined, 1);
	assert.deepEqual(store.ids(), ["new"], "the second page is not read");

	await store.sync(undefined, 1);
	assert.deepEqual(store.ids(), ["new", "old"]);
	assert.ok(!store.said.includes(READ_AGAIN), "it goes on, not over again");
});

test("the read after a removed start date deletes no contact of another account", async () => {
	const store = new Store();
	store.google.log.push(person("a"), person("b"));
	await store.sync(SINCE_2026);
	store.google.log = [person("x"), person("y")];
	await store.sync();
	assert.deepEqual(store.google.reads, ["full"]);
	assert.deepEqual(store.ids(), ["a", "b", "x", "y"]);
});

test("a contact deleted while a long list was paused is deleted when the list ends", async () => {
	const store = new Store();
	store.google.log.push(person("a"), person("b"), person("c"), person("d"));
	await store.sync();
	store.google.remove("d");
	store.google.expiredAnswer = () => new Response("", { status: 410 });
	store.google.pageSize = 1;
	await store.sync(undefined, 2);
	assert.deepEqual(store.ids(), ["a", "b", "c", "d"], "the list is not read");

	await store.sync(undefined, 2);
	assert.deepEqual(store.ids(), ["a", "b", "c"]);
});

test("an answer without the end of the list deletes nothing", async () => {
	const store = new Store();
	store.google.log.push(person("a"), person("gone"));
	await store.sync();
	store.google.remove("gone");
	store.google.expiredAnswer = () => new Response("", { status: 410 });
	store.google.emptyAnswer = true;
	await store.sync();
	assert.deepEqual(store.ids(), ["a", "gone"]);

	store.google.emptyAnswer = false;
	await store.sync();
	assert.deepEqual(store.ids(), ["a"]);
});

for (const [name, listing] of [
	["an empty complete list", () => []],
	["the list of another account", () => [person("x"), person("y")]],
] as const) {
	test(`${name} deletes no contact, also in later full reads`, async () => {
		const store = new Store();
		store.google.log.push(person("a"), person("b"));
		await store.sync();
		const others = listing();
		store.google.log = [...others];
		store.google.expiredAnswer = () => new Response("", { status: 410 });
		for (let run = 0; run < 3; run += 1) {
			await store.sync();
			assert.deepEqual(store.google.reads, ["changes", "full"]);
			assert.deepEqual(
				store.ids(),
				["a", "b", ...others.map((p) => p.resourceName.slice(7))],
				`run ${run}`,
			);
		}
	});
}

test("another account's list that takes two syncs to read deletes nothing", async () => {
	const store = new Store();
	store.google.log.push(person("a"), person("b"));
	await store.sync();
	store.google.log = [person("x"), person("y")];
	store.google.pageSize = 1;
	store.google.expiredAnswer = () => new Response("", { status: 410 });
	await store.sync(undefined, 1);
	assert.deepEqual(store.ids(), ["a", "b", "x"]);
	for (let run = 0; run < 2; run += 1) {
		await store.sync();
		assert.deepEqual(store.ids(), ["a", "b", "x", "y"], `run ${run}`);
	}
});

test("the labels of another account delete none of the labels stored before", async () => {
	const store = new Store();
	store.google.groups = [builtInLabel, label("climbing"), label("family")];
	await store.sync();
	store.google.groups = [builtInLabel, label("work")];
	for (let run = 0; run < 2; run += 1) {
		await store.sync();
		assert.deepEqual(store.ids("contactGroups/"), [
			"climbing",
			"family",
			"myContacts",
			"work",
		]);
	}
});

test("a removed label is deleted, and an empty list of labels deletes none", async () => {
	const store = new Store();
	const all = ["climbing", "family", "myContacts"];
	store.google.groups = [builtInLabel, label("climbing"), label("family")];
	await store.sync();
	assert.deepEqual(store.ids("contactGroups/"), all);

	store.google.groups = [];
	await store.sync();
	assert.deepEqual(store.ids("contactGroups/"), all);

	store.google.groups = [builtInLabel, label("climbing"), label("family")];
	await store.sync();
	store.google.groups = [builtInLabel, label("family")];
	await store.sync();
	assert.deepEqual(store.ids("contactGroups/"), ["family", "myContacts"]);
	assert.deepEqual(store.deletes, ["contactGroups/climbing"]);
});

test("a label Google sends without its name does not count as removed", async () => {
	const store = new Store();
	store.google.groups = [builtInLabel, label("climbing")];
	await store.sync();
	store.google.groups = [builtInLabel, { name: "Climbing" }];
	await store.sync();
	assert.deepEqual(store.ids("contactGroups/"), ["climbing", "myContacts"]);
});

test("birthday, events, web addresses and chat names arrive with the contact", async () => {
	const store = new Store();
	store.google.log.push(
		person("ada", IN_2026, {
			birthdays: [{ date: { year: 1990, month: 5, day: 7 } }],
			events: [
				{ type: "anniversary", date: { year: 2015, month: 9, day: 12 } },
				{ type: "First climb", date: { month: 3, day: 1 } },
			],
			urls: [{ type: "blog", value: "https://blog.example.com/" }],
			imClients: [{ type: "home", protocol: "jabber", username: "ada.l" }],
		}),
		person("no-year", IN_2026, { birthdays: [{ date: { month: 5, day: 7 } }] }),
		person("text", IN_2026, { birthdays: [{ text: "early May" }] }),
		person("none"),
		person("EXPIRED_SYNC_TOKEN"),
	);
	await store.sync();
	const ada = store.row("ada");
	assert.equal(ada.birthday, "1990-05-07");
	assert.deepEqual(ada.events, [
		{ type: "anniversary", date: "2015-09-12" },
		{ type: "First climb", date: "--03-01" },
	]);
	assert.deepEqual(ada.urls, [
		{ type: "blog", value: "https://blog.example.com/" },
	]);
	assert.deepEqual(ada.im_clients, [
		{ type: "home", protocol: "jabber", username: "ada.l" },
	]);
	assert.equal(store.row("no-year").birthday, "--05-07");
	assert.equal(store.row("text").birthday, "early May");
	assert.equal(store.row("none").birthday, null);
	assert.deepEqual(store.row("none").events, []);
});

test("contacts of an earlier version are read once more, without a double or a loss", async () => {
	const store = new Store();
	store.google.log.push(
		person("a", IN_2026, {
			birthdays: [{ date: { year: 1990, month: 5, day: 7 } }],
		}),
		person("b"),
	);
	store.earlierVersion("a", "b", "gone");
	await store.sync();
	assert.deepEqual(store.google.reads, ["full"]);
	assert.deepEqual(store.ids(), ["a", "b"]);
	assert.equal(store.row("a").birthday, "1990-05-07");

	await store.sync();
	assert.deepEqual(store.google.reads, ["changes"]);
	assert.equal(store.sent, 0);
});

test("a sign-in Google no longer accepts asks the person to sign in again", () => {
	const stop = normalizeGoogleContactsTerminalError({
		message: "google_contacts_auth_failed",
		retryable: true,
	});
	assert.match(stop.message, /sign in again/);
	assert.ok(isOnePlainSentence(stop.message));
	assert.equal(stop.recovery_hint, "refresh_credentials");
	assert.equal(stop.retryable, false);
});
