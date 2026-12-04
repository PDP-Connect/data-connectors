// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import {
	GooglePeopleClient,
	PeopleApiError,
	PeopleSyncTokenExpiredError,
} from "./api.ts";
import { collectGoogleContacts } from "./index.ts";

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

async function collectWithConnectionsPage(
	page: Awaited<ReturnType<GooglePeopleClient["listConnectionsPage"]>>,
): Promise<readonly Record<string, unknown>[]> {
	const emitted: Record<string, unknown>[] = [];
	const ctx = {
		requested: new Map([["people", {}]]),
		state: {},
		progress: () => Promise.resolve(),
		emitRecord: () => Promise.resolve(),
		emit: (msg: Record<string, unknown>) => {
			emitted.push(msg);
			return Promise.resolve();
		},
	};
	await collectGoogleContacts(
		ctx as unknown as Parameters<typeof collectGoogleContacts>[0],
		{
			clientFactory: () => ({
				listConnectionsPage: () => Promise.resolve(page),
				listContactGroups: () => Promise.resolve([]),
			}),
			getAccessToken: () =>
				Promise.resolve({ accessToken: "fixture-access", expiresAt: 0 }),
			now: () => Date.parse("2026-08-02T00:00:00Z"),
		},
	);
	return emitted;
}

function peopleStateCursor(
	emitted: readonly Record<string, unknown>[],
): Record<string, unknown> {
	const state = emitted.find(
		(msg) => msg.type === "STATE" && msg.stream === "people",
	);
	assert.ok(state, "expected a people STATE message");
	return state.cursor as Record<string, unknown>;
}

test("listConnectionsPage sends syncToken and requestSyncToken, and parses a person", async () => {
	const transport = makeFetch([
		jsonResponse({
			connections: [
				{
					resourceName: "people/c123",
					names: [
						{
							displayName: "Ada Lovelace",
							givenName: "Ada",
							familyName: "Lovelace",
						},
					],
					emailAddresses: [{ type: "work", value: "ada@example.com" }],
					metadata: {
						deleted: false,
						sources: [{ updateTime: "2026-08-01T00:00:00Z" }],
					},
				},
			],
			nextSyncToken: "sync-abc",
		}),
	]);
	const client = new GooglePeopleClient({
		accessToken: "ya29.access",
		fetch: transport.fetch,
	});
	const page = await client.listConnectionsPage({ syncToken: "sync-prior" });
	assert.equal(page.people.length, 1);
	assert.equal(page.people[0]?.resourceName, "people/c123");
	assert.equal(page.people[0]?.names[0]?.displayName, "Ada Lovelace");
	assert.equal(page.people[0]?.emailAddresses[0]?.value, "ada@example.com");
	assert.equal(page.people[0]?.deleted, false);
	assert.equal(page.nextSyncToken, "sync-abc");
	assert.ok(transport.calls[0]?.url.includes("syncToken=sync-prior"));
	assert.ok(transport.calls[0]?.url.includes("requestSyncToken=true"));
	assert.equal(
		transport.calls[0]?.headers.get("Authorization"),
		"Bearer ya29.access",
	);
});

test("listConnectionsPage rejects an invalid connections field", async () => {
	const transport = makeFetch([jsonResponse({ connections: null })]);
	const client = new GooglePeopleClient({
		accessToken: "fixture-only",
		fetch: transport.fetch,
	});
	await assert.rejects(
		() => client.listConnectionsPage({}),
		/google_people_invalid_connections/,
	);
});

test("listConnectionsPage accepts an omitted connections field on an empty page", async () => {
	const transport = makeFetch([
		jsonResponse({ nextSyncToken: "fixture-checkpoint" }),
	]);
	const client = new GooglePeopleClient({
		accessToken: "fixture-only",
		fetch: transport.fetch,
	});
	const page = await client.listConnectionsPage({});
	assert.deepEqual(page.people, []);
	assert.equal(page.droppedCount, 0);
	assert.equal(page.nextSyncToken, "fixture-checkpoint");
});

test("listConnectionsPage surfaces PersonMetadata.deleted as a tombstone", async () => {
	const transport = makeFetch([
		jsonResponse({
			connections: [
				{ resourceName: "people/c-gone", metadata: { deleted: true } },
			],
			nextSyncToken: "sync-next",
		}),
	]);
	const client = new GooglePeopleClient({
		accessToken: "tok",
		fetch: transport.fetch,
	});
	const page = await client.listConnectionsPage({ syncToken: "sync-prior" });
	assert.equal(page.people[0]?.deleted, true);
	assert.equal(page.droppedCount, 0);
});

test("listConnectionsPage throws PeopleSyncTokenExpiredError on HTTP 410", async () => {
	const transport = makeFetch([
		jsonResponse({ error: { message: "invalid sync token" } }, { status: 410 }),
	]);
	const client = new GooglePeopleClient({
		accessToken: "tok",
		fetch: transport.fetch,
	});
	await assert.rejects(
		() => client.listConnectionsPage({ syncToken: "expired" }),
		(error: unknown) => error instanceof PeopleSyncTokenExpiredError,
	);
});

test("listConnectionsPage throws PeopleApiError on other non-2xx statuses", async () => {
	const transport = makeFetch([
		jsonResponse({ error: { message: "forbidden" } }, { status: 403 }),
	]);
	const client = new GooglePeopleClient({
		accessToken: "tok",
		fetch: transport.fetch,
	});
	await assert.rejects(
		() => client.listConnectionsPage({}),
		(error: unknown) => error instanceof PeopleApiError && error.status === 403,
	);
});

test("listContactGroups pages through contactGroups", async () => {
	const transport = makeFetch([
		jsonResponse({
			contactGroups: [
				{
					resourceName: "contactGroups/myContacts",
					name: "My Contacts",
					memberCount: 12,
				},
			],
			nextPageToken: "page2",
		}),
		jsonResponse({
			contactGroups: [
				{
					resourceName: "contactGroups/family",
					name: "Family",
					memberCount: 4,
				},
			],
		}),
	]);
	const client = new GooglePeopleClient({
		accessToken: "tok",
		fetch: transport.fetch,
	});
	const groups = await client.listContactGroups();
	assert.equal(groups.length, 2);
	assert.deepEqual(groups[0], {
		resourceName: "contactGroups/myContacts",
		name: "My Contacts",
		memberCount: 12,
	});
	assert.ok(transport.calls[1]?.url.includes("pageToken=page2"));
});

test("listContactGroups rejects when the next page fails instead of returning partial groups", async () => {
	const transport = makeFetch([
		jsonResponse({
			contactGroups: [
				{ resourceName: "contactGroups/synthetic", name: "Synthetic" },
			],
			nextPageToken: "fake-next-page",
		}),
		jsonResponse(
			{ error: { message: "Synthetic unavailable" } },
			{ status: 503 },
		),
	]);
	const client = new GooglePeopleClient({
		accessToken: "synthetic",
		baseUrl: "https://example.invalid",
		fetch: transport.fetch,
	});
	await assert.rejects(
		client.listContactGroups(),
		(error: unknown) => error instanceof PeopleApiError && error.status === 503,
	);
	assert.equal(transport.calls.length, 2);
});

test("listConnectionsPage does not turn an invalid JSON response into a verified empty page", async () => {
	const transport = makeFetch([new Response("{", { status: 200 })]);
	const client = new GooglePeopleClient({
		accessToken: "synthetic",
		baseUrl: "https://example.invalid",
		fetch: transport.fetch,
	});
	await assert.rejects(client.listConnectionsPage(), SyntaxError);
	assert.equal(transport.calls.length, 1);
});

test("constructor rejects an empty access token", () => {
	assert.throws(
		() => new GooglePeopleClient({ accessToken: "" }),
		/google_people_access_token_missing/,
	);
});

test("paged incremental requests retain both boundaries and wait for the sync marker", async () => {
	const transport = makeFetch([
		jsonResponse({ connections: [], nextPageToken: "cursor+/=" }),
		jsonResponse({ connections: [], nextSyncToken: "renewed+/=" }),
	]);
	const client = new GooglePeopleClient({
		accessToken: "fixture-only",
		fetch: transport.fetch,
	});
	const first = await client.listConnectionsPage({ syncToken: "old+/=" });
	assert.deepEqual(first, {
		droppedCount: 0,
		people: [],
		nextPageToken: "cursor+/=",
		nextSyncToken: null,
	});
	const final = await client.listConnectionsPage({
		syncToken: "old+/=",
		pageToken: "cursor+/=",
	});
	assert.deepEqual(final, {
		droppedCount: 0,
		people: [],
		nextPageToken: null,
		nextSyncToken: "renewed+/=",
	});
	const query = new URL(transport.calls[1]!.url).searchParams;
	assert.equal(query.get("pageToken"), "cursor+/=");
	assert.equal(query.get("syncToken"), "old+/=");
	assert.equal(query.get("requestSyncToken"), "true");
});

test("a row without an identity is rejected while a minimal valid contact keeps its membership", async () => {
	const transport = makeFetch([
		jsonResponse({
			connections: [
				null,
				{ resourceName: " ", memberships: [] },
				{
					resourceName: " people/fixture ",
					memberships: [
						{},
						{
							contactGroupMembership: {
								contactGroupResourceName: "contactGroups/fixture",
							},
						},
					],
				},
			],
		}),
	]);
	const client = new GooglePeopleClient({
		accessToken: "fixture-only",
		fetch: transport.fetch,
	});
	const page = await client.listConnectionsPage();
	assert.equal(page.droppedCount, 2);
	assert.deepEqual(
		page.people.map(({ resourceName, memberships, deleted }) => [
			resourceName,
			memberships,
			deleted,
		]),
		[["people/fixture", ["contactGroups/fixture"], false]],
	);
});

test("a connection without identity does not certify the page", async () => {
	const transport = makeFetch([
		jsonResponse({
			connections: [
				{ resourceName: "people/valid", metadata: { deleted: false } },
				{ names: [{ displayName: "No Identity" }] },
			],
			nextSyncToken: "sync-next",
		}),
		jsonResponse({
			connections: [
				{ resourceName: "people/valid", metadata: { deleted: false } },
			],
			nextSyncToken: "sync-control",
		}),
	]);
	const client = new GooglePeopleClient({
		accessToken: "ya29.access",
		fetch: transport.fetch,
	});
	// Read droppedCount through a cast so this test loads and fails by
	// assertion on the base code, where the field does not exist yet.
	const page = await client.listConnectionsPage({});
	assert.equal(page.people.length, 1);
	assert.equal((page as { droppedCount?: number }).droppedCount, 1);
	const emitted = await collectWithConnectionsPage(page);
	assert.equal(peopleStateCursor(emitted).sync_token, undefined);
	assert.ok(
		emitted.some(
			(msg) =>
				msg.type === "SKIP_RESULT" &&
				msg.reason === "connection_without_identity",
		),
	);
	const controlPage = await client.listConnectionsPage({});
	assert.equal((controlPage as { droppedCount?: number }).droppedCount, 0);
	const controlEmitted = await collectWithConnectionsPage(controlPage);
	assert.equal(peopleStateCursor(controlEmitted).sync_token, "sync-control");
});
