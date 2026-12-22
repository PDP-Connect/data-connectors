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

async function runBook(args: {
	bookCursor?: ReturnType<typeof openFingerprintCursor>;
	collectionMode?: "full_refresh" | "incremental" | undefined;
	isRecordSelected?: (stream: string, record: RecordData) => boolean;
	requested: readonly string[];
	snapshot?: boolean;
	state: Record<string, unknown>;
}) {
	const syncTokens: string[] = [];
	const fetchImpl: DiscoveryFetch = (_url, init) => {
		if (args.snapshot && init.body?.includes("sync-collection")) {
			return Promise.resolve({ ...response(""), status: 507 });
		}
		if (
			init.body?.includes("addressbook-multiget") ||
			init.body?.includes("addressbook-query")
		) {
			return Promise.resolve(response(multigetResponse));
		}
		const token =
			/<D:sync-token>(.*?)<\/D:sync-token>/.exec(init.body ?? "")?.[1] ?? "";
		syncTokens.push(token);
		return Promise.resolve(
			response(token ? quietSyncResponse : initialSyncResponse),
		);
	};
	const newState: Record<string, unknown> = structuredClone(args.state);
	const records: Array<{ data: RecordData; stream: string }> = [];
	const bookCursor =
		args.bookCursor ?? openFingerprintCursor({ fingerprints: {} });
	const result = await collectAddressBook({
		authHeader: "Basic fixture",
		book: { url: BOOK_URL },
		bookCursor,
		collectionMode: args.collectionMode,
		emit: () => Promise.resolve(),
		emitRecord: (stream, data) => {
			records.push({ data, stream });
			return Promise.resolve();
		},
		fetchImpl,
		...(args.isRecordSelected
			? { isRecordSelected: args.isRecordSelected }
			: {}),
		newState,
		progress: () => Promise.resolve(),
		requested: new Map(args.requested.map((name) => [name, {}])),
		state: args.state,
		trustedOrigins: ["https://contacts.example"],
	});
	return { bookCursor, newState, records, result, syncTokens };
}

function savedContacts(state: Record<string, unknown>) {
	return (
		state.contacts as Record<
			string,
			{
				fingerprints?: Record<string, string>;
				initial_sync_completed?: boolean;
				sync_token?: string;
			}
		>
	)[BOOK_KEY];
}

test("collectAddressBook: contacts withheld by a narrow grant arrive at the next full boundary after widening", async () => {
	const onlyAlice = (stream: string, record: RecordData) =>
		stream !== "contacts" || record.uid === "alice";

	// Narrow initial sync: bob and carol are handed to the runtime,
	// which withholds them.
	const narrow = await runBook({
		isRecordSelected: onlyAlice,
		requested: ["contacts"],
		state: {},
	});
	assert.deepEqual(
		narrow.records
			.filter((r) => onlyAlice(r.stream, r.data))
			.map((r) => r.data.uid),
		["alice"],
		"only the selected contact is delivered",
	);
	assert.equal(narrow.result.contactsConsidered, 3);
	assert.equal(narrow.result.contactsCovered, 3);
	assert.equal(
		Object.keys(savedContacts(narrow.newState)?.fingerprints ?? {}).length,
		1,
	);
	assert.equal(savedContacts(narrow.newState)?.sync_token, "next-token");
	assert.equal(savedContacts(narrow.newState)?.initial_sync_completed, true);

	// Widened, but the saved sync token only reads changes: bob and
	// carol are not re-read, so they cannot arrive yet.
	const wideDelta = await runBook({
		requested: ["contacts"],
		state: narrow.newState,
	});
	assert.deepEqual(wideDelta.syncTokens, ["next-token"]);
	assert.deepEqual(wideDelta.records, []);
	assert.equal(
		Object.keys(savedContacts(wideDelta.newState)?.fingerprints ?? {}).length,
		1,
	);

	// The next full boundary reads the book again: the skipped contacts
	// arrive once and alice is not sent again.
	const wideFull = await runBook({
		collectionMode: "full_refresh",
		requested: ["contacts"],
		state: wideDelta.newState,
	});
	assert.deepEqual(
		wideFull.records.map((r) => r.data.uid),
		["bob", "carol"],
	);
	assert.equal(
		Object.keys(savedContacts(wideFull.newState)?.fingerprints ?? {}).length,
		3,
	);
	assert.equal(savedContacts(wideFull.newState)?.sync_token, "next-token");

	// Narrowing again keeps bob's and carol's older fingerprints, so
	// widening once more does not re-send them.
	const narrowAgain = await runBook({
		collectionMode: "full_refresh",
		isRecordSelected: onlyAlice,
		requested: ["contacts"],
		state: wideFull.newState,
	});
	assert.deepEqual(
		savedContacts(narrowAgain.newState)?.fingerprints,
		savedContacts(wideFull.newState)?.fingerprints,
		"withheld contacts keep their older fingerprints",
	);
	const wideAgain = await runBook({
		collectionMode: "full_refresh",
		requested: ["contacts"],
		state: narrowAgain.newState,
	});
	assert.deepEqual(wideAgain.records, []);
});

test("collectAddressBook: an address book withheld by a narrow grant arrives on the next sync after widening", async () => {
	const noBooks = (stream: string) => stream !== "address_books";

	const narrow = await runBook({
		isRecordSelected: noBooks,
		requested: ["address_books", "contacts"],
		state: {},
	});
	assert.equal(
		narrow.records.filter((r) => r.stream === "address_books").length,
		1,
		"the book is handed to the runtime, which withholds it",
	);
	assert.deepEqual(
		narrow.bookCursor.toState(),
		{},
		"the withheld book leaves no fingerprint",
	);

	// Books are listed every run, so widening delivers it on the next
	// sync even though contacts resume from the saved sync token.
	const wide = await runBook({
		bookCursor: openFingerprintCursor({
			fingerprints: narrow.bookCursor.toState(),
		}),
		requested: ["address_books", "contacts"],
		state: narrow.newState,
	});
	assert.deepEqual(
		wide.records
			.filter((r) => r.stream === "address_books")
			.map((r) => r.data.id),
		[BOOK_KEY],
	);
	const wideFingerprint = wide.bookCursor.toState()[BOOK_KEY];
	assert.ok(wideFingerprint);

	// Narrowing again: the book's older fingerprint is reported for
	// merging back after the caller's prune, not dropped as vanished.
	const narrowAgain = await runBook({
		bookCursor: openFingerprintCursor({
			fingerprints: wide.bookCursor.toState(),
		}),
		isRecordSelected: noBooks,
		requested: ["address_books", "contacts"],
		state: wide.newState,
	});
	assert.equal(
		narrowAgain.result.withheldBookFingerprints.get(BOOK_KEY),
		wideFingerprint,
	);
	narrowAgain.bookCursor.dropUnseenIds();
	assert.deepEqual(
		{
			...narrowAgain.bookCursor.toState(),
			...Object.fromEntries(narrowAgain.result.withheldBookFingerprints),
		},
		{ [BOOK_KEY]: wideFingerprint },
	);
});

test("collectAddressBook: the full-snapshot fallback does not prune withheld contacts", async () => {
	const onlyAlice = (stream: string, record: RecordData) =>
		stream !== "contacts" || record.uid === "alice";
	const wide = await runBook({
		requested: ["contacts"],
		snapshot: true,
		state: {},
	});
	assert.equal(wide.records.length, 3);
	// The snapshot re-reads the whole book and prunes unseen ids; bob and
	// carol are seen but withheld, so their fingerprints must survive.
	const narrow = await runBook({
		isRecordSelected: onlyAlice,
		requested: ["contacts"],
		snapshot: true,
		state: wide.newState,
	});
	assert.deepEqual(
		savedContacts(narrow.newState)?.fingerprints,
		savedContacts(wide.newState)?.fingerprints,
	);
	const wideAgain = await runBook({
		requested: ["contacts"],
		snapshot: true,
		state: narrow.newState,
	});
	assert.deepEqual(wideAgain.records, []);
});
