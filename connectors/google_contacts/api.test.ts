// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import {
	GooglePeopleClient,
	PeopleApiError,
	PeopleSyncTokenExpiredError,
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
});

test("listConnectionsPage knows an expired token by its reason, not by HTTP 400", async () => {
	const refusal = (status: string, reason: string) =>
		jsonResponse(
			{
				error: {
					code: 400,
					message: `Sync token is expired. Clear local cache and retry call without the sync token. ${"x".repeat(500)}`,
					status,
					details: [
						{
							"@type": "type.googleapis.com/google.rpc.ErrorInfo",
							reason,
							domain: "people.googleapis.com",
						},
					],
				},
			},
			{ status: 400 },
		);
	const client = new GooglePeopleClient({
		accessToken: "token",
		fetch: makeFetch([
			refusal("FAILED_PRECONDITION", "EXPIRED_SYNC_TOKEN"),
			refusal("INVALID_ARGUMENT", "INVALID_SYNC_TOKEN"),
		]).fetch,
	});
	await assert.rejects(
		() => client.listConnectionsPage({ syncToken: "old" }),
		PeopleSyncTokenExpiredError,
	);
	await assert.rejects(
		() => client.listConnectionsPage({ syncToken: "malformed" }),
		PeopleApiError,
	);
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
	await assert.rejects(client.listConnectionsPage(), PeopleApiError);
	assert.equal(transport.calls.length, 1);
});

test("listContactGroups requires an explicit list, including on the last page", async () => {
	const transport = makeFetch([
		jsonResponse({}),
		jsonResponse({ contactGroups: [] }),
		jsonResponse({
			contactGroups: [{ resourceName: "contactGroups/fixture" }],
			nextPageToken: "next",
		}),
		jsonResponse({}),
	]);
	const client = new GooglePeopleClient({
		accessToken: "fixture",
		baseUrl: "https://example.invalid",
		fetch: transport.fetch,
	});
	await assert.rejects(client.listContactGroups(), /google_people_invalid_contact_groups/);
	assert.deepEqual(await client.listContactGroups(), []);
	await assert.rejects(client.listContactGroups(), /google_people_invalid_contact_groups/);
});

test("listContactGroups rejects unreadable membership and an invalid page marker", async () => {
	const transport = makeFetch([
		jsonResponse({ contactGroups: [{ resourceName: "contactGroups/fixture" }, {}] }),
		jsonResponse({ contactGroups: [], nextPageToken: 42 }),
	]);
	const client = new GooglePeopleClient({
		accessToken: "fixture",
		baseUrl: "https://example.invalid",
		fetch: transport.fetch,
	});
	await assert.rejects(client.listContactGroups(), /google_people_invalid_contact_group/);
	await assert.rejects(client.listContactGroups(), /google_people_invalid_group_page/);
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
		people: [],
		nextPageToken: "cursor+/=",
		nextSyncToken: null,
	});
	const final = await client.listConnectionsPage({
		syncToken: "old+/=",
		pageToken: "cursor+/=",
	});
	assert.deepEqual(final, {
		people: [],
		nextPageToken: null,
		nextSyncToken: "renewed+/=",
	});
	const query = new URL(transport.calls[1]!.url).searchParams;
	assert.equal(query.get("pageToken"), "cursor+/=");
	assert.equal(query.get("syncToken"), "old+/=");
	assert.equal(query.get("requestSyncToken"), "true");
});

test("a malformed member rejects the page instead of being silently dropped", async () => {
	const transport = makeFetch([
		jsonResponse({
			connections: [
				{ resourceName: "people/valid-sibling" },
				{ resourceName: 42 },
			],
		}),
		jsonResponse({
			connections: [{ resourceName: "people/valid-sibling" }, null],
		}),
		jsonResponse({
			connections: [{ resourceName: " " }],
		}),
	]);
	const client = new GooglePeopleClient({
		accessToken: "test-token",
		fetch: transport.fetch,
	});
	await assert.rejects(
		client.listConnectionsPage(),
		/google_people_invalid_person/,
	);
	await assert.rejects(
		client.listConnectionsPage(),
		/google_people_invalid_person/,
	);
	await assert.rejects(
		client.listConnectionsPage(),
		/google_people_invalid_person/,
	);
});

test("a minimal valid contact keeps its membership", async () => {
	const transport = makeFetch([
		jsonResponse({
			connections: [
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
	const { people } = await client.listConnectionsPage();
	assert.deepEqual(
		people.map(({ resourceName, memberships, deleted }) => [
			resourceName,
			memberships,
			deleted,
		]),
		[["people/fixture", ["contactGroups/fixture"], false]],
	);
});

test("readAccountId asks for the signed-in account and refuses an answer without a name", async () => {
	const urls: string[] = [];
	const clientFor = (body: unknown) =>
		new GooglePeopleClient({
			accessToken: "token",
			fetch: (input) => {
				urls.push(String(input));
				return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
			},
		});
	assert.equal(await clientFor({ resourceName: "people/7" }).readAccountId(), "people/7");
	const url = new URL(urls[0]!);
	assert.match(url.pathname, /\/people\/me$/);
	assert.equal(url.searchParams.get("personFields"), "metadata");
	await assert.rejects(clientFor({}).readAccountId(), /google_people_invalid_account/);
});

test("a page that is not JSON is a People API error, so the sync tries again", async () => {
	const client = new GooglePeopleClient({
		accessToken: "fixture-only",
		fetch: async () => new Response("<html><body>fictional gateway page</body></html>", { status: 200 }),
	});
	await assert.rejects(
		() => client.listConnectionsPage({}),
		(error: Error) => error.message === "google_people_api_error: 200" && !JSON.stringify(error).includes("gateway page"),
	);
});
