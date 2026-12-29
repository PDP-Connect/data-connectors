// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { openFingerprintCursor } from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import type { DiscoveryFetch, DiscoveryFetchResponse } from "./discovery.ts";
import { collectAddressBook, deriveGroups } from "./index.ts";
import { parseVCards } from "./vcard.ts";

// Proof tests for lasting losses in the whole connector. Each journey
// syncs, then syncs twice more with a healthy server, and asserts what
// the person should have stored by then. The fake server speaks
// sync-collection incrementally (empty token=initial book, later tokens
// = the changed members named by the test) and answers the full
// addressbook-query the group snapshot uses, plus multiget.

const BOOK = "https://contacts.example/addressbooks/fixture/card/";

function response(body: string, status = 207): DiscoveryFetchResponse {
	return {
		body: new ReadableStream<Uint8Array>({
			start(c) {
				c.enqueue(new TextEncoder().encode(body));
				c.close();
			},
		}),
		headers: { get: () => null },
		status,
	};
}

const xmlEscape = (s: string) =>
	s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const envelope = (rows: string[], token?: string) =>
	`<?xml version="1.0"?><D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav">${rows.join("")}${token ? `<D:sync-token>${token}</D:sync-token>` : ""}</D:multistatus>`;

function block(href: string, vcard: string): string {
	return `<D:response><D:href>${href}</D:href><D:propstat><D:prop><D:getetag>e-${href.length}-${vcard.length}</D:getetag><C:address-data>${xmlEscape(vcard)}</C:address-data></D:prop></D:propstat></D:response>`;
}

const person = (uid: string, name: string, extra = "") =>
	`BEGIN:VCARD\r\nVERSION:3.0\r\nUID:${uid}\r\nFN:${name}\r\n${extra}END:VCARD\r\n`;

const groupCard = (uid: string, name: string, members: string[]) =>
	`BEGIN:VCARD\r\nVERSION:3.0\r\nUID:${uid}\r\nFN:${name}\r\nX-ADDRESSBOOKSERVER-KIND:group\r\n${members.map((m) => `X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:${m}\r\n`).join("")}END:VCARD\r\n`;

interface Journey {
	/** href -> vCard text at the source. */
	source: Map<string, string>;
	/** hrefs the next incremental sync-collection reports as changed. */
	changed: string[];
	storedContacts: Map<string, Record<string, unknown>>;
	storedGroups: Map<string, Record<string, unknown>>;
	sync: () => Promise<void>;
}

function journey(): Journey {
	const source = new Map<string, string>();
	const storedContacts = new Map<string, Record<string, unknown>>();
	const storedGroups = new Map<string, Record<string, unknown>>();
	let state: Record<string, unknown> = {};
	let version = 0;
	const j: Journey = {
		source,
		changed: [],
		storedContacts,
		storedGroups,
		sync: async () => {
			version += 1;
			const fetchImpl: DiscoveryFetch = async (_url, init) => {
				const body = init.body ?? "";
				if (body.includes("addressbook-multiget")) {
					const hrefs = [...body.matchAll(/<D:href>([^<]+)<\/D:href>/g)].map(
						(m) => new URL(m[1] ?? "", BOOK).toString(),
					);
					return response(
						envelope(hrefs.map((href) => block(href, source.get(href)!))),
					);
				}
				if (body.includes("addressbook-query")) {
					return response(
						envelope(
							[...source.entries()].map(([href, vcard]) => block(href, vcard)),
						),
					);
				}
				assert.match(body, /sync-collection/);
				const prior =
					/<D:sync-token>(.*?)<\/D:sync-token>/.exec(body)?.[1] ?? "";
				const hrefs = prior ? j.changed : [...source.keys()];
				return response(
					envelope(
						hrefs.map((href) => block(href, source.get(href)!)),
						`t${version}`,
					),
				);
			};
			const newState = structuredClone(state);
			await collectAddressBook({
				authHeader: "Basic synthetic-fixture",
				book: { url: BOOK },
				bookCursor: openFingerprintCursor({}),
				collectionMode: undefined,
				emit: async () => {},
				emitRecord: async (stream, data) => {
					const store = stream === "contacts" ? storedContacts : storedGroups;
					assert.notEqual(data.deleted, true);
					store.set(String(data.id), data as Record<string, unknown>);
				},
				fetchImpl,
				newState,
				progress: async () => {},
				requested: new Map([
					["contacts", {}],
					["contact_groups", {}],
				]),
				state,
				trustedOrigins: ["https://contacts.example"],
			});
			state = newState;
			j.changed = [];
		},
	};
	return j;
}

const href = (name: string) => `${BOOK}${name}.vcf`;

test("two groups with the same name both reach the person", async () => {
	const j = journey();
	j.source.set(href("a"), person("a", "Fixture A", "CATEGORIES:Family\r\n"));
	j.source.set(href("b"), person("b", "Fixture B"));
	// Two distinct server groups, distinct UIDs, one shared name.
	j.source.set(href("g1"), groupCard("g1", "Family", ["a"]));
	j.source.set(href("g2"), groupCard("g2", "Family", ["b"]));
	await j.sync();
	await j.sync();
	await j.sync();
	assert.deepEqual([...j.storedGroups.keys()].sort(), [
		BOOK.replace(/\/$/, "") + "::group::uid:g1",
		BOOK.replace(/\/$/, "") + "::group::uid:g2",
	]);
	const memberSets = [...j.storedGroups.values()]
		.map((g) => (g.member_uids as string[]).join(","))
		.sort();
	assert.deepEqual(
		memberSets,
		["a", "b"],
		"both same-named groups are stored, each with its own members",
	);
});

test("a contact in two groups named on two CATEGORIES lines is in both", async () => {
	const j = journey();
	// RFC 6350 allows CATEGORIES to repeat; some clients write one line
	// per group instead of one comma list.
	j.source.set(
		href("a"),
		person(
			"a",
			"Fixture A",
			"CATEGORIES:Work\r\nCATEGORIES:Friends,Work,Friends\r\n",
		),
	);
	j.source.set(href("b"), person("b", "Fixture B", "CATEGORIES:Friends\r\n"));
	await j.sync();
	await j.sync();
	await j.sync();
	const byName = new Map(
		[...j.storedGroups.values()].map((g) => [
			g.name as string,
			g.member_uids as string[],
		]),
	);
	assert.deepEqual(byName.get("Work"), ["a"]);
	assert.deepEqual(
		byName.get("Friends"),
		["a", "b"],
		"the second CATEGORIES line still puts A in Friends",
	);
});

test("a group retains its established provider ID when another same-name group appears", () => {
	const existing = {
		uid: "g2",
		card: parseVCards(groupCard("g2", "Family", ["b"]))[0]!,
	};
	const added = {
		uid: "g1",
		card: parseVCards(groupCard("g1", "Family", ["a"]))[0]!,
	};
	const prior = deriveGroups(BOOK, [existing])[0]!;
	const next = deriveGroups(BOOK, [existing, added]);
	assert.deepEqual(
		next.map((g) => g.id).sort(),
		[BOOK.replace(/\/$/, "") + "::group::uid:g1", prior.id].sort(),
	);
	assert.deepEqual(
		next.find((g) => g.id === prior.id),
		prior,
	);
});
