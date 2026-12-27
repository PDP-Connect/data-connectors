// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The birthday, other dates, web addresses and chat names of a contact, from
 *  Google's answer to the stored record. */

import assert from "node:assert/strict";
import { test } from "node:test";
import type {
	CollectContext,
	RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { GooglePeopleClient } from "./api.ts";
import { collectGoogleContacts } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const person = (id: string, extra = {}) => ({
	resourceName: `people/${id}`,
	metadata: {
		sources: [{ type: "CONTACT", updateTime: "2026-06-01T09:00:00Z" }],
	},
	names: [{ displayName: id }],
	...extra,
});

async function stored(
	connections: unknown[],
): Promise<Map<string, RecordData>> {
	const rows = new Map<string, RecordData>();
	await collectGoogleContacts(
		{
			detailGaps: [],
			emit: () => Promise.resolve(),
			emitRecord: (stream: string, data: RecordData) => {
				assert.ok(validateRecord(stream, data).ok);
				rows.set(String(data.id).replace("people/", ""), data);
				return Promise.resolve();
			},
			progress: () => Promise.resolve(),
			requestDetailGapPage: () => Promise.resolve([]),
			requested: new Map([["people", { name: "people" }]]),
			state: {},
		} as unknown as CollectContext,
		{
			clientFactory: () =>
				new GooglePeopleClient({
					accessToken: "synthetic",
					baseUrl: "https://people.invalid/v1",
					fetch: (address) =>
						Promise.resolve(
							Response.json(
								address.includes("/connections")
									? { connections, nextSyncToken: "t1" }
									: {},
							),
						),
				}),
			getAccessToken: () =>
				Promise.resolve({ accessToken: "fake", expiresAt: Date.now() + 1e6 }),
		},
	);
	return rows;
}

test("birthday, events, web addresses and chat names arrive with the contact", async () => {
	const rows = await stored([
		person("ada", {
			birthdays: [{ date: { year: 1990, month: 5, day: 7 } }],
			events: [
				{ type: "anniversary", date: { year: 2015, month: 9, day: 12 } },
				{ type: "First climb", date: { month: 3, day: 1 } },
			],
			urls: [{ type: "blog", value: "https://blog.example.com/" }],
			imClients: [{ type: "home", protocol: "jabber", username: "ada.l" }],
		}),
		person("no-year", { birthdays: [{ date: { month: 5, day: 7 } }] }),
		person("text", { birthdays: [{ text: "early May" }] }),
		person("none"),
	]);
	const ada = rows.get("ada");
	assert.equal(ada?.birthday, "1990-05-07");
	assert.deepEqual(ada?.events, [
		{ type: "anniversary", date: "2015-09-12" },
		{ type: "First climb", date: "--03-01" },
	]);
	assert.deepEqual(ada?.urls, [
		{ type: "blog", value: "https://blog.example.com/" },
	]);
	assert.deepEqual(ada?.im_clients, [
		{ type: "home", protocol: "jabber", username: "ada.l" },
	]);
	assert.equal(rows.get("no-year")?.birthday, "--05-07");
	assert.equal(rows.get("text")?.birthday, "early May");
	assert.equal(rows.get("none")?.birthday, null);
	assert.deepEqual(rows.get("none")?.events, []);
});
