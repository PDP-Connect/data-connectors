// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import type { RecordData } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { openFingerprintCursor } from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import type { DiscoveryFetch, DiscoveryFetchResponse } from "./discovery.ts";
import { collectAddressBook, deriveGroups } from "./index.ts";
import { buildVCard } from "./test-carddav-server.ts";
import { parseVCards } from "./vcard.ts";

const BOOK_URL = "https://contacts.example/addressbooks/owner/card/";
const BOOK_KEY = "https://contacts.example/addressbooks/owner/card";
const CONTACTS = [
	{
		href: "/addressbooks/owner/card/alice.vcf",
		uid: "alice",
		name: "Alice Example",
	},
	{ href: "/addressbooks/owner/card/bob.vcf", uid: "bob", name: "Bob Example" },
	{
		href: "/addressbooks/owner/card/carol.vcf",
		uid: "carol",
		name: "Carol Example",
	},
];

function response(text: string): DiscoveryFetchResponse {
	return {
		body: new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(text));
				controller.close();
			},
		}),
		headers: { get: () => null },
		status: 207,
	};
}

function memberResponse(contact: (typeof CONTACTS)[number]): string {
	return `<D:response><D:href>${contact.href}</D:href><D:propstat><D:prop><D:getetag>${contact.uid}</D:getetag></D:prop></D:propstat></D:response>`;
}

function vcardResponse(contact: (typeof CONTACTS)[number]): string {
	return `<D:response><D:href>${contact.href}</D:href><D:propstat><D:prop><D:getetag>${contact.uid}</D:getetag><C:address-data>BEGIN:VCARD\r\nVERSION:3.0\r\nUID:${contact.uid}\r\nFN:${contact.name}\r\nEND:VCARD\r\n</C:address-data></D:prop></D:propstat></D:response>`;
}

const quietSyncResponse = `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:"><D:sync-token>next-token</D:sync-token></D:multistatus>`;
const initialSyncResponse = `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">${CONTACTS.map(memberResponse).join("")}<D:sync-token>next-token</D:sync-token></D:multistatus>`;
const multigetResponse = `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav">${CONTACTS.map(vcardResponse).join("")}</D:multistatus>`;

test("collectAddressBook: legacy token without an initialization boundary re-enumerates iCloud-style member-only responses", async () => {
	const syncTokens: string[] = [];
	const fetchImpl: DiscoveryFetch = (_url, init) => {
		assert.equal(init.method, "REPORT");
		if (init.body?.includes("addressbook-multiget")) {
			return Promise.resolve(response(multigetResponse));
		}
		assert.match(init.body ?? "", /sync-collection/);
		const token =
			/<D:sync-token>(.*?)<\/D:sync-token>/.exec(init.body ?? "")?.[1] ?? "";
		syncTokens.push(token);
		return Promise.resolve(
			response(token ? quietSyncResponse : initialSyncResponse),
		);
	};
	const state = {
		contacts: {
			[BOOK_KEY]: { fingerprints: {}, sync_token: "legacy-token" },
		},
	};
	const newState: Record<string, unknown> = structuredClone(state);
	const records: RecordData[] = [];

	const result = await collectAddressBook({
		authHeader: "Basic fixture",
		book: { url: BOOK_URL },
		bookCursor: openFingerprintCursor({ fingerprints: {} }),
		collectionMode: undefined,
		emit: () => Promise.resolve(),
		emitRecord: (_stream, data) => {
			records.push(data);
			return Promise.resolve();
		},
		fetchImpl,
		newState,
		progress: () => Promise.resolve(),
		requested: new Map([["contacts", {}]]),
		state,
		trustedOrigins: ["https://contacts.example"],
	});

	assert.equal(records.length, 3);
	assert.equal(result.contactsConsidered, 3);
	assert.equal(result.contactsCovered, 3);
	assert.equal(result.contactsBoundaryEstablished, true);
	assert.deepEqual(
		syncTokens,
		[""],
		"legacy state must withhold its unproven token once",
	);
	const saved = newState.contacts as Record<
		string,
		{ initial_sync_completed?: boolean; sync_token?: string }
	>;
	assert.equal(saved[BOOK_KEY]?.initial_sync_completed, true);
	assert.equal(saved[BOOK_KEY]?.sync_token, "next-token");

	const followUpState = structuredClone(newState);
	const followUpRecords: RecordData[] = [];
	const followUp = await collectAddressBook({
		authHeader: "Basic fixture",
		book: { url: BOOK_URL },
		bookCursor: openFingerprintCursor({ fingerprints: {} }),
		collectionMode: undefined,
		emit: () => Promise.resolve(),
		emitRecord: (_stream, data) => {
			followUpRecords.push(data);
			return Promise.resolve();
		},
		fetchImpl,
		newState: followUpState,
		progress: () => Promise.resolve(),
		requested: new Map([["contacts", {}]]),
		state: newState,
		trustedOrigins: ["https://contacts.example"],
	});

	assert.equal(followUpRecords.length, 0);
	assert.equal(followUp.contactsBoundaryEstablished, false);
	assert.deepEqual(
		syncTokens,
		["", "next-token"],
		"the initialized follow-up must resume its quiet token",
	);
});

test("collectAddressBook: a limited read does not mark omitted contacts as saved", async () => {
	const fetchImpl: DiscoveryFetch = (_url, init) => Promise.resolve(
		response(init.body?.includes("addressbook-multiget") ? multigetResponse : initialSyncResponse),
	);
	const run = async (state: Record<string, unknown>, selected: boolean) => {
		const newState = structuredClone(state);
		const records: RecordData[] = [];
		await collectAddressBook({
			authHeader: "Basic fixture",
			book: { url: BOOK_URL },
			bookCursor: openFingerprintCursor({}),
			collectionMode: "full_refresh",
			emit: () => Promise.resolve(),
			emitRecord: (_stream, data) => {
				if (selected) records.push(data);
				return Promise.resolve();
			},
			isRecordSelected: () => selected,
			fetchImpl,
			newState,
			progress: () => Promise.resolve(),
			requested: new Map([["contacts", {}]]),
			state,
			trustedOrigins: ["https://contacts.example"],
		});
		return { newState, records };
	};
	const limited = await run({}, false);
	assert.equal(limited.records.length, 0);
	const whole = await run(limited.newState, true);
	assert.equal(whole.records.length, CONTACTS.length);
});

for (const prior of [undefined, "stale-token"]) {
	test(`collectAddressBook: terminal REPORT 507 uses the full snapshot (${prior ?? "initial"})`, async () => {
		const syncTokens: string[] = [];
		let snapshots = 0;
		const fetchImpl: DiscoveryFetch = (_url, init) => {
			if (init.body?.includes("sync-collection")) {
				syncTokens.push(
					/<D:sync-token>(.*?)<\/D:sync-token>/.exec(init.body)?.[1] ?? "",
				);
				return Promise.resolve({ ...response(""), status: 507 });
			}
			assert.match(init.body ?? "", /addressbook-query/);
			snapshots++;
			return Promise.resolve(response(multigetResponse));
		};
		const state = prior
			? {
					contacts: {
						[BOOK_KEY]: {
							fingerprints: {},
							sync_token: prior,
							initial_sync_completed: true,
							forgets_deleted: true,
						},
					},
				}
			: {};
		const records: RecordData[] = [];
		const result = await collectAddressBook({
			authHeader: "Basic fixture",
			book: { url: BOOK_URL },
			bookCursor: openFingerprintCursor({ fingerprints: {} }),
			collectionMode: undefined,
			emit: () => Promise.resolve(),
			emitRecord: (_stream, data) => {
				records.push(data);
				return Promise.resolve();
			},
			fetchImpl,
			newState: structuredClone(state),
			progress: () => Promise.resolve(),
			requested: new Map([["contacts", {}]]),
			state,
			trustedOrigins: ["https://contacts.example"],
		});
		assert.deepEqual(syncTokens, prior ? [prior, ""] : [""]);
		assert.equal(snapshots, 1);
		assert.equal(result.contactsBoundaryEstablished, true);
		assert.equal(result.contactsConsidered, 3);
		assert.equal(result.contactsCovered, 3);
		assert.equal(records.length, 3);
	});
}

test("derived categories expose the same provider UID as contacts", () => {
	const [card] = parseVCards(
		buildVCard({ uid: "provider-uid", fn: "Example", categories: ["Family"] }),
	);
	assert.ok(card);
	assert.deepEqual(
		deriveGroups(BOOK_URL, [{ card, uid: "record-id" }])[0]?.member_uids,
		["provider-uid"],
	);
});

test("fixture vCards round trip a display name with backslash and newline", () => {
	const name = "Back\\slash\nNext";
	const [card] = parseVCards(buildVCard({ uid: "fixture", fn: name }));
	assert.equal(card?.fn, name);
});

test("collectAddressBook: a malformed middle contact is a named gap and no checkpoint moves past it", async () => {
	// Initial sync enumerates three bodyless members; the multiget batch
	// containing bob is rejected and bob alone still fails. Alice and
	// carol copy, bob is named as a retryable gap, and neither the sync
	// token nor the initial-sync marker advances past him. On the base
	// the multiget rejection threw and no sibling was delivered.
	const fetchImpl: DiscoveryFetch = (_url, init) => {
		if (init.body?.includes("addressbook-multiget")) {
			const requested = [
				...(init.body ?? "").matchAll(/<D:href>([^<]+)<\/D:href>/g),
			].map((m) => m[1] as string);
			if (requested.some((href) => href.endsWith("/bob.vcf"))) {
				return Promise.resolve({ ...response(""), status: 500 });
			}
			const blocks = CONTACTS.filter((contact) =>
				requested.includes(contact.href),
			)
				.map(vcardResponse)
				.join("");
			return Promise.resolve(
				response(
					`<?xml version="1.0"?><D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav">${blocks}</D:multistatus>`,
				),
			);
		}
		assert.match(init.body ?? "", /sync-collection/);
		return Promise.resolve(response(initialSyncResponse));
	};
	const state = {};
	const newState: Record<string, unknown> = structuredClone(state);
	const records: RecordData[] = [];

	const result = await collectAddressBook({
		authHeader: "Basic fixture",
		book: { url: BOOK_URL },
		bookCursor: openFingerprintCursor({ fingerprints: {} }),
		collectionMode: undefined,
		emit: () => Promise.resolve(),
		emitRecord: (_stream, data) => {
			records.push(data);
			return Promise.resolve();
		},
		fetchImpl,
		newState,
		progress: () => Promise.resolve(),
		requested: new Map([["contacts", {}]]),
		state,
		trustedOrigins: ["https://contacts.example"],
	});

	assert.equal(records.length, 2);
	assert.equal(result.contactsConsidered, 3);
	assert.equal(result.contactsCovered, 2);
	assert.deepEqual(result.contactGaps, [
		{
			href: "https://contacts.example/addressbooks/owner/card/bob.vcf",
			reason: "member_status_500",
		},
	]);
	const saved = newState.contacts as Record<
		string,
		{ initial_sync_completed?: boolean; sync_token?: string }
	>;
	assert.equal(saved[BOOK_KEY]?.initial_sync_completed, false);
	assert.equal(saved[BOOK_KEY]?.sync_token, undefined);
});
