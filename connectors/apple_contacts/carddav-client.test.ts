// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	addressbookMultiget,
	addressbookQueryAll,
	CardDavStructuralError,
	listAddressBooks,
	syncCollectionReport,
} from "./carddav-client.ts";
import type { DiscoveryFetchResponse } from "./discovery.ts";
import {
	discoverCardDav,
	MAX_RESPONSE_BYTES,
	nativeFetchAdapter,
} from "./discovery.ts";
import { buildVCard, startFakeCardDavServer } from "./test-carddav-server.ts";
import { parseVCards } from "./vcard.ts";

const USERNAME = "owner@example.com";
const PASSWORD = "app-specific-pw";
const AUTH_HEADER = `Basic ${Buffer.from(`${USERNAME}:${PASSWORD}`).toString("base64")}`;
const fetchImpl = nativeFetchAdapter;

function discover(originUrl: string) {
	return discoverCardDav({ originUrl, authHeader: AUTH_HEADER, fetchImpl });
}

/** Build a synthetic `DiscoveryFetchResponse` for tests that intercept a
 *  davRequest hop instead of hitting the fake network server — mirrors
 *  discovery.test.ts's syntheticResponse helper. */
function syntheticResponse(
	status: number,
	headers: Record<string, string | null>,
	text = "",
): DiscoveryFetchResponse {
	return {
		status,
		headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
		body: new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(text));
				controller.close();
			},
		}),
	};
}

/** Like syntheticResponse, but the body arrives in many chunks, the way a
 *  large streamed multistatus does. */
function chunkedResponse(status: number, text: string): DiscoveryFetchResponse {
	const bytes = new TextEncoder().encode(text);
	return {
		status,
		headers: { get: () => null },
		body: new ReadableStream<Uint8Array>({
			start(controller) {
				for (let i = 0; i < bytes.length; i += 65536) {
					controller.enqueue(bytes.slice(i, i + 65536));
				}
				controller.close();
			},
		}),
	};
}

/** Wrap a real fetchImpl so the REPORT/PROPFIND call this test targets
 *  (matched by HTTP method) gets a synthetic redirect response instead of
 *  hitting the fake server — every other hop (discovery, book listing)
 *  passes through untouched. */
function interceptMethod(
	method: string,
	status: number,
	headers: Record<string, string | null>,
): Parameters<typeof syncCollectionReport>[0]["fetchImpl"] {
	return async (url, init) => {
		if (init.method === method) {
			return syntheticResponse(status, headers);
		}
		return await nativeFetchAdapter(url, init);
	};
}

test("listAddressBooks: finds the address book collection with ctag", async () => {
	const server = await startFakeCardDavServer({
		username: USERNAME,
		password: PASSWORD,
	});
	try {
		const discovery = await discover(server.origin);
		const books = await listAddressBooks({
			homeUrl: discovery.addressBookHomeUrl,
			authHeader: AUTH_HEADER,
			fetchImpl,
			trustedOrigins: [server.origin],
		});
		assert.equal(books.length, 1);
		assert.equal(books[0]?.displayName, "Contacts");
		assert.equal(books[0]?.url, server.url("/addressbooks/owner/card/"));
		assert.ok(books[0]?.ctag);
	} finally {
		await server.close();
	}
});

test("syncCollectionReport: returns resources and a fresh sync-token on initial sync", async () => {
	const server = await startFakeCardDavServer({
		username: USERNAME,
		password: PASSWORD,
	});
	try {
		server.contacts.set("alice", {
			uid: "alice",
			href: "/addressbooks/owner/card/alice.vcf",
			vcard: buildVCard({
				uid: "alice",
				fn: "Alice Example",
				email: "alice@example.com",
			}),
		});
		const discovery = await discover(server.origin);
		const books = await listAddressBooks({
			homeUrl: discovery.addressBookHomeUrl,
			authHeader: AUTH_HEADER,
			fetchImpl,
			trustedOrigins: [server.origin],
		});
		const result = await syncCollectionReport({
			bookUrl: books[0]?.url as string,
			authHeader: AUTH_HEADER,
			fetchImpl,
			trustedOrigins: [server.origin],
			priorSyncToken: "",
		});
		assert.equal(result.supportsSyncCollection, true);
		assert.equal(result.resources.length, 1);
		assert.equal(
			result.resources[0]?.vcardText.includes("Alice Example"),
			true,
		);
		assert.ok(result.syncToken);
	} finally {
		await server.close();
	}
});

test("syncCollectionReport: a subsequent call reports deletions as 404 responses", async () => {
	const server = await startFakeCardDavServer({
		username: USERNAME,
		password: PASSWORD,
	});
	try {
		server.contacts.set("bob", {
			uid: "bob",
			href: "/addressbooks/owner/card/bob.vcf",
			vcard: buildVCard({ uid: "bob", fn: "Bob Example" }),
		});
		const discovery = await discover(server.origin);
		const books = await listAddressBooks({
			homeUrl: discovery.addressBookHomeUrl,
			authHeader: AUTH_HEADER,
			fetchImpl,
			trustedOrigins: [server.origin],
		});
		const bookUrl = books[0]?.url as string;
		const first = await syncCollectionReport({
			bookUrl,
			authHeader: AUTH_HEADER,
			fetchImpl,
			trustedOrigins: [server.origin],
			priorSyncToken: "",
		});
		assert.equal(first.resources.length, 1);

		// Delete bob between runs.
		server.contacts.delete("bob");
		server.deletedHrefs.add("/addressbooks/owner/card/bob.vcf");
		server.markChanged();

		const second = await syncCollectionReport({
			bookUrl,
			authHeader: AUTH_HEADER,
			fetchImpl,
			trustedOrigins: [server.origin],
			priorSyncToken: first.syncToken as string,
		});
		assert.deepEqual(second.deletedHrefs, [
			server.url("/addressbooks/owner/card/bob.vcf"),
		]);
		assert.notEqual(second.syncToken, first.syncToken);
	} finally {
		await server.close();
	}
});

test("syncCollectionReport: reports unsupported (501) as supportsSyncCollection=false", async () => {
	const server = await startFakeCardDavServer({
		username: USERNAME,
		password: PASSWORD,
		disableSyncCollection: true,
	});
	try {
		const discovery = await discover(server.origin);
		const books = await listAddressBooks({
			homeUrl: discovery.addressBookHomeUrl,
			authHeader: AUTH_HEADER,
			fetchImpl,
			trustedOrigins: [server.origin],
		});
		const result = await syncCollectionReport({
			bookUrl: books[0]?.url as string,
			authHeader: AUTH_HEADER,
			fetchImpl,
			trustedOrigins: [server.origin],
			priorSyncToken: "",
		});
		assert.equal(result.supportsSyncCollection, false);
	} finally {
		await server.close();
	}
});

test("addressbookQueryAll: bounded full snapshot fallback returns every contact", async () => {
	const server = await startFakeCardDavServer({
		username: USERNAME,
		password: PASSWORD,
		disableSyncCollection: true,
	});
	try {
		server.contacts.set("carol", {
			uid: "carol",
			href: "/addressbooks/owner/card/carol.vcf",
			vcard: buildVCard({ uid: "carol", fn: "Carol Example" }),
		});
		server.contacts.set("dave", {
			uid: "dave",
			href: "/addressbooks/owner/card/dave.vcf",
			vcard: buildVCard({ uid: "dave", fn: "Dave Example" }),
		});
		const discovery = await discover(server.origin);
		const books = await listAddressBooks({
			homeUrl: discovery.addressBookHomeUrl,
			authHeader: AUTH_HEADER,
			fetchImpl,
			trustedOrigins: [server.origin],
		});
		const { resources, unreadable } = await addressbookQueryAll({
			bookUrl: books[0]?.url as string,
			authHeader: AUTH_HEADER,
			fetchImpl,
			trustedOrigins: [server.origin],
		});
		assert.equal(resources.length, 2);
		assert.equal(unreadable, 0);
		const names = resources.map((r) => r.vcardText).join("\n");
		assert.equal(names.includes("Carol Example"), true);
		assert.equal(names.includes("Dave Example"), true);
	} finally {
		await server.close();
	}
});

test("addressbookQueryAll: decodes iCloud numeric line-break entities before parsing vCards", async () => {
	const bookUrl = "https://contacts.example/addressbooks/owner/card/";
	const xml = `<?xml version="1.0" encoding="utf-8"?>
    <D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav">
      <D:response>
        <D:href>/addressbooks/owner/card/contact.vcf</D:href>
        <D:propstat><D:prop>
          <D:getetag>etag-1</D:getetag>
          <C:address-data>BEGIN:VCARD&#13;&#10;VERSION:3.0&#13;&#10;UID:contact-1&#13;&#10;FN:Example Contact&#13;&#10;END:VCARD&#13;&#10;</C:address-data>
        </D:prop></D:propstat>
      </D:response>
    </D:multistatus>`;
	const { resources } = await addressbookQueryAll({
		authHeader: AUTH_HEADER,
		bookUrl,
		fetchImpl: async () => syntheticResponse(207, {}, xml),
		trustedOrigins: ["https://contacts.example"],
	});

	assert.equal(resources.length, 1);
	assert.match(
		resources[0]?.vcardText ?? "",
		/BEGIN:VCARD\r\nVERSION:3\.0\r\n/,
	);
	assert.equal(parseVCards(resources[0]?.vcardText ?? "")[0]?.uid, "contact-1");
});

test("syncCollectionReport: one oversized member (huge embedded photo) is a named gap, not a lost book", async () => {
	// The per-block memory guard still bounds what one member can make the
	// connector buffer: a vCard whose PHOTO alone passes
	// MAX_RESPONSE_BYTES is discarded to its close tag and named as a
	// retryable gap, and no replacement sync token is returned, so the
	// checkpoint stays behind it.
	const server = await startFakeCardDavServer({
		username: USERNAME,
		password: PASSWORD,
	});
	try {
		const oversizedPhotoBase64 = "A".repeat(MAX_RESPONSE_BYTES + 1024);
		server.contacts.set("huge", {
			uid: "huge",
			href: "/addressbooks/owner/card/huge.vcf",
			vcard: buildVCard({
				uid: "huge",
				fn: "Huge Photo Contact",
				photo: { base64: oversizedPhotoBase64, mediaType: "jpeg" },
			}),
		});
		const discovery = await discover(server.origin);
		const books = await listAddressBooks({
			homeUrl: discovery.addressBookHomeUrl,
			authHeader: AUTH_HEADER,
			fetchImpl,
			trustedOrigins: [server.origin],
		});
		const result = await syncCollectionReport({
			bookUrl: books[0]?.url as string,
			authHeader: AUTH_HEADER,
			fetchImpl,
			trustedOrigins: [server.origin],
			priorSyncToken: "",
		});
		assert.equal(result.supportsSyncCollection, true);
		assert.equal(result.resources.length, 0);
		assert.deepEqual(result.gaps, [
			{
				href: server.url("/addressbooks/owner/card/huge.vcf"),
				reason: "response_too_large",
			},
		]);
		assert.equal(result.syncToken, undefined);
	} finally {
		await server.close();
	}
});

/**
 * Call-site consistency: every davRequest-originated structural failure
 * (missing redirect Location, unsafe cross-origin redirect, oversized
 * response, redirect loop) must throw the same CardDavStructuralError class
 * at all three REPORT/PROPFIND call sites — syncCollectionReport,
 * addressbookQueryAll, and listAddressBooks — so index.ts's
 * classifyCardDavRequestFailure can classify them as non-retryable
 * uniformly via `instanceof`, never by re-deriving it from message text per
 * call site (review finding P1, packages/polyfill-connectors REVISE
 * 2026-08-09).
 */

test("syncCollectionReport: a missing redirect Location header is a CardDavStructuralError", async () => {
	const server = await startFakeCardDavServer({
		username: USERNAME,
		password: PASSWORD,
	});
	try {
		const discovery = await discover(server.origin);
		const books = await listAddressBooks({
			homeUrl: discovery.addressBookHomeUrl,
			authHeader: AUTH_HEADER,
			fetchImpl,
			trustedOrigins: [server.origin],
		});
		await assert.rejects(
			syncCollectionReport({
				bookUrl: books[0]?.url as string,
				authHeader: AUTH_HEADER,
				fetchImpl: interceptMethod("REPORT", 302, {}),
				trustedOrigins: [server.origin],
				priorSyncToken: "",
			}),
			(err: unknown) =>
				err instanceof CardDavStructuralError &&
				err.message === "carddav_redirect_missing_location",
		);
	} finally {
		await server.close();
	}
});

test("syncCollectionReport: a redirect to an untrusted origin is a CardDavStructuralError", async () => {
	const server = await startFakeCardDavServer({
		username: USERNAME,
		password: PASSWORD,
	});
	try {
		const discovery = await discover(server.origin);
		const books = await listAddressBooks({
			homeUrl: discovery.addressBookHomeUrl,
			authHeader: AUTH_HEADER,
			fetchImpl,
			trustedOrigins: [server.origin],
		});
		await assert.rejects(
			syncCollectionReport({
				bookUrl: books[0]?.url as string,
				authHeader: AUTH_HEADER,
				fetchImpl: interceptMethod("REPORT", 302, {
					location: "https://attacker.example/steal",
				}),
				trustedOrigins: [server.origin],
				priorSyncToken: "",
			}),
			(err: unknown) =>
				err instanceof CardDavStructuralError &&
				err.message.startsWith("carddav_unsafe_redirect"),
		);
	} finally {
		await server.close();
	}
});

test("syncCollectionReport: a redirect loop past the hop cap is a CardDavStructuralError", async () => {
	const server = await startFakeCardDavServer({
		username: USERNAME,
		password: PASSWORD,
	});
	try {
		const discovery = await discover(server.origin);
		const books = await listAddressBooks({
			homeUrl: discovery.addressBookHomeUrl,
			authHeader: AUTH_HEADER,
			fetchImpl,
			trustedOrigins: [server.origin],
		});
		const bookUrl = books[0]?.url as string;
		await assert.rejects(
			syncCollectionReport({
				bookUrl,
				authHeader: AUTH_HEADER,
				fetchImpl: interceptMethod("REPORT", 302, { location: bookUrl }),
				trustedOrigins: [server.origin],
				priorSyncToken: "",
			}),
			(err: unknown) =>
				err instanceof CardDavStructuralError &&
				err.message.startsWith("carddav_too_many_redirects"),
		);
	} finally {
		await server.close();
	}
});

test("addressbookQueryAll: all four davRequest structural failure shapes are CardDavStructuralError", async () => {
	const server = await startFakeCardDavServer({
		username: USERNAME,
		password: PASSWORD,
	});
	try {
		const discovery = await discover(server.origin);
		const books = await listAddressBooks({
			homeUrl: discovery.addressBookHomeUrl,
			authHeader: AUTH_HEADER,
			fetchImpl,
			trustedOrigins: [server.origin],
		});
		const bookUrl = books[0]?.url as string;

		await assert.rejects(
			addressbookQueryAll({
				bookUrl,
				authHeader: AUTH_HEADER,
				fetchImpl: interceptMethod("REPORT", 302, {}),
				trustedOrigins: [server.origin],
			}),
			(err: unknown) =>
				err instanceof CardDavStructuralError &&
				err.message === "carddav_redirect_missing_location",
		);

		await assert.rejects(
			addressbookQueryAll({
				bookUrl,
				authHeader: AUTH_HEADER,
				fetchImpl: interceptMethod("REPORT", 302, {
					location: "https://attacker.example/steal",
				}),
				trustedOrigins: [server.origin],
			}),
			(err: unknown) =>
				err instanceof CardDavStructuralError &&
				err.message.startsWith("carddav_unsafe_redirect"),
		);

		await assert.rejects(
			addressbookQueryAll({
				bookUrl,
				authHeader: AUTH_HEADER,
				fetchImpl: interceptMethod("REPORT", 302, { location: bookUrl }),
				trustedOrigins: [server.origin],
			}),
			(err: unknown) =>
				err instanceof CardDavStructuralError &&
				err.message.startsWith("carddav_too_many_redirects"),
		);
	} finally {
		await server.close();
	}
});

test("listAddressBooks: all four davRequest structural failure shapes are CardDavStructuralError", async () => {
	const server = await startFakeCardDavServer({
		username: USERNAME,
		password: PASSWORD,
	});
	try {
		const discovery = await discover(server.origin);

		await assert.rejects(
			listAddressBooks({
				homeUrl: discovery.addressBookHomeUrl,
				authHeader: AUTH_HEADER,
				fetchImpl: interceptMethod("PROPFIND", 302, {}),
				trustedOrigins: [server.origin],
			}),
			(err: unknown) =>
				err instanceof CardDavStructuralError &&
				err.message === "carddav_redirect_missing_location",
		);

		await assert.rejects(
			listAddressBooks({
				homeUrl: discovery.addressBookHomeUrl,
				authHeader: AUTH_HEADER,
				fetchImpl: interceptMethod("PROPFIND", 302, {
					location: "https://attacker.example/steal",
				}),
				trustedOrigins: [server.origin],
			}),
			(err: unknown) =>
				err instanceof CardDavStructuralError &&
				err.message.startsWith("carddav_unsafe_redirect"),
		);

		await assert.rejects(
			listAddressBooks({
				homeUrl: discovery.addressBookHomeUrl,
				authHeader: AUTH_HEADER,
				fetchImpl: interceptMethod("PROPFIND", 302, {
					location: discovery.addressBookHomeUrl,
				}),
				trustedOrigins: [server.origin],
			}),
			(err: unknown) =>
				err instanceof CardDavStructuralError &&
				err.message.startsWith("carddav_too_many_redirects"),
		);
	} finally {
		await server.close();
	}
});

test("syncCollectionReport: a genuinely transient HTTP-status failure is a plain Error, NOT CardDavStructuralError", async () => {
	// Discriminates the transient/structural boundary from the other side:
	// an ordinary 500 status must stay classified as the retryable
	// carddav_sync_collection_failed shape, not get swept into the
	// non-retryable structural bucket.
	const server = await startFakeCardDavServer({
		username: USERNAME,
		password: PASSWORD,
	});
	try {
		const discovery = await discover(server.origin);
		const books = await listAddressBooks({
			homeUrl: discovery.addressBookHomeUrl,
			authHeader: AUTH_HEADER,
			fetchImpl,
			trustedOrigins: [server.origin],
		});
		await assert.rejects(
			syncCollectionReport({
				bookUrl: books[0]?.url as string,
				authHeader: AUTH_HEADER,
				fetchImpl: interceptMethod("REPORT", 500, {}),
				trustedOrigins: [server.origin],
				priorSyncToken: "",
			}),
			(err: unknown) =>
				!(err instanceof CardDavStructuralError) &&
				err instanceof Error &&
				err.message.startsWith("carddav_sync_collection_failed"),
		);
	} finally {
		await server.close();
	}
});

test("syncCollectionReport: mixed member failure withholds the replacement token", async () => {
	const bookUrl = "https://contacts.example.test/card/";
	const read = (last: string) =>
		syncCollectionReport({
			bookUrl,
			authHeader: AUTH_HEADER,
			fetchImpl: async () =>
				syntheticResponse(
					207,
					{},
					`<multistatus xmlns="DAV:">
<response><href>/card/accepted.vcf</href><propstat><prop><address-data>BEGIN:VCARD</address-data></prop><status>HTTP/1.1 200 OK</status></propstat></response>
<response><href>/card/deleted.vcf</href><status>HTTP/1.1 404 Not Found</status></response>
<response><href>/card/bodyless.vcf</href><propstat><prop><address-data/></prop><status>HTTP/1.1 404 Not Found</status></propstat></response>
${last}<sync-token>replacement-token</sync-token></multistatus>`,
				),
			trustedOrigins: ["https://contacts.example.test"],
			priorSyncToken: "prior-token",
		});
	const partial = await read(
		"<response><href>/card/unavailable.vcf</href><status>HTTP/1.1 503 Service Unavailable</status></response>",
	);
	// The valid sibling is delivered, the failed member is named as a gap,
	// and the replacement token is withheld so nothing past it is done.
	assert.deepEqual(
		partial.resources.map(({ href }) => href),
		[bookUrl + "accepted.vcf"],
	);
	assert.deepEqual(partial.gaps, [
		{ href: bookUrl + "unavailable.vcf", reason: "member_status_503" },
	]);
	assert.equal(partial.syncToken, undefined);

	const complete = await read("");
	assert.equal(complete.syncToken, "replacement-token");
	assert.deepEqual(
		complete.resources.map(({ href }) => href),
		[bookUrl + "accepted.vcf"],
	);
	assert.deepEqual(complete.deletedHrefs, [bookUrl + "deleted.vcf"]);
	assert.deepEqual(complete.hrefsMissingBodies, [bookUrl + "bodyless.vcf"]);
});

test("syncCollectionReport: reports enumerated members that carry no inlined address-data", async () => {
	// Verbatim shape of iCloud's sync-collection multistatus (probe against
	// p196-contacts.icloud.com, 2026-08-19): getetag only, no address-data, and
	// the collection's own href (no trailing slash) listed beside its members.
	const body = `<?xml version="1.0" encoding="UTF-8"?>
<multistatus xmlns="DAV:">
<response>
  <href>/18913754167/carddavhome/card</href>
  <propstat><prop><getetag>mfhpss66</getetag></prop><status>HTTP/1.1 200 OK</status></propstat>
</response>
<response>
  <href>/18913754167/carddavhome/card/3FF77740-4879-41BB-8267-0429C3EB15A8.vcf</href>
  <propstat><prop><getetag>"msndeisq"</getetag></prop><status>HTTP/1.1 200 OK</status></propstat>
</response>
<sync-token>HwoQEgwAABJ++QlJcAACAAEYAhgAIhYI</sync-token>
</multistatus>`;

	const result = await syncCollectionReport({
		bookUrl: "https://p196-contacts.icloud.com/18913754167/carddavhome/card/",
		authHeader: AUTH_HEADER,
		fetchImpl: async () => syntheticResponse(207, {}, body),
		trustedOrigins: ["https://p196-contacts.icloud.com"],
		priorSyncToken: "",
	});

	assert.equal(result.supportsSyncCollection, true);
	// The member must be surfaced for a multiget follow-up, not silently dropped.
	assert.deepEqual(result.hrefsMissingBodies, [
		"https://p196-contacts.icloud.com/18913754167/carddavhome/card/3FF77740-4879-41BB-8267-0429C3EB15A8.vcf",
	]);
	// The collection's own href is not a member resource.
	assert.equal(result.resources.length, 0);
	assert.equal(result.deletedHrefs.length, 0);
});

test("vCard keeps escaped address delimiters inside their component", () => {
	const raw = [
		"BEGIN:VCARD",
		"VERSION:3.0",
		"FN:Fixture",
		String.raw`ADR;TYPE=work:;;Suite\; 2\, West;Example City;EX;00000;Example Land`,
		"END:VCARD",
	].join("\r\n");
	const [card] = parseVCards(raw);
	assert.equal(card?.addresses[0]?.street, "Suite; 2, West");
	assert.equal(card?.addresses[0]?.city, "Example City");
	assert.equal(card?.addresses[0]?.country, "Example Land");
	assert.deepEqual(card?.addresses[0]?.types, ["WORK"]);
});

test("vCard preserves repeated labelled communications without treating PREF as a kind", () => {
	const raw = [
		"BEGIN:VCARD",
		"VERSION:3.0",
		"FN:Fixture",
		"EMAIL;TYPE=home,pref:home@example.invalid",
		"EMAIL;TYPE=work:work@example.invalid",
		"END:VCARD",
	].join("\r\n");
	assert.deepEqual(parseVCards(raw)[0]?.emails, [
		{ types: ["HOME"], value: "home@example.invalid" },
		{ types: ["WORK"], value: "work@example.invalid" },
	]);
});

test("addressbookMultiget: fetches vCard bodies for explicitly requested hrefs", async () => {
	const server = await startFakeCardDavServer({
		username: USERNAME,
		password: PASSWORD,
		syncCollectionOmitsAddressData: true,
	});
	try {
		server.contacts.set("gina", {
			uid: "gina",
			href: "/addressbooks/owner/card/gina.vcf",
			vcard: buildVCard({ uid: "gina", fn: "Gina Example" }),
		});
		const discovery = await discover(server.origin);
		const books = await listAddressBooks({
			homeUrl: discovery.addressBookHomeUrl,
			authHeader: AUTH_HEADER,
			fetchImpl,
			trustedOrigins: discovery.visitedOrigins,
		});
		const bookUrl = books[0]?.url ?? "";

		const sync = await syncCollectionReport({
			bookUrl,
			authHeader: AUTH_HEADER,
			fetchImpl,
			trustedOrigins: discovery.visitedOrigins,
			priorSyncToken: "",
		});
		assert.equal(sync.resources.length, 0, "server inlines nothing");
		assert.equal(sync.hrefsMissingBodies.length, 1);

		const { resources: fetched, gaps } = await addressbookMultiget({
			bookUrl,
			authHeader: AUTH_HEADER,
			fetchImpl,
			trustedOrigins: discovery.visitedOrigins,
			hrefs: sync.hrefsMissingBodies,
		});
		assert.equal(fetched.length, 1);
		assert.deepEqual(gaps, []);
		assert.equal(
			parseVCards(fetched[0]?.vcardText ?? "")[0]?.fn,
			"Gina Example",
		);
	} finally {
		await server.close();
	}
});

test("addressbookQueryAll does not interpret a successful non-DAV body as an empty book", async () => {
	await assert.rejects(
		addressbookQueryAll({
			bookUrl: "https://carddav.example.test/book/",
			authHeader: AUTH_HEADER,
			fetchImpl: async () =>
				syntheticResponse(200, {}, "<html><body>Maintenance</body></html>"),
			trustedOrigins: ["https://carddav.example.test"],
		}),
		CardDavStructuralError,
	);
});

test("addressbookQueryAll retains unreadable members in snapshot accounting", async () => {
	const card = buildVCard({ uid: "fixture", fn: "Fixture Person" }).trim();
	const response = (name: string, value: string) =>
		`<d:response><d:href>/book/${name}.vcf</d:href><d:propstat><d:prop>${value}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
	const body = `<d:multistatus xmlns:d="DAV:" xmlns:a="urn:ietf:params:xml:ns:carddav">${response("one", `<a:address-data>${card}</a:address-data>`)}${response("missing", "")}${response("two", `<a:address-data>${card}</a:address-data>`)}</d:multistatus>`;
	const result = await addressbookQueryAll({
		bookUrl: "https://carddav.example.test/book/",
		authHeader: AUTH_HEADER,
		fetchImpl: async () => syntheticResponse(207, {}, body),
		trustedOrigins: ["https://carddav.example.test"],
	});
	assert.deepEqual(result, {
		resources: [
			{ href: "https://carddav.example.test/book/one.vcf", vcardText: card },
			{ href: "https://carddav.example.test/book/two.vcf", vcardText: card },
		],
		unreadable: 1,
		gaps: [
			{
				href: "https://carddav.example.test/book/missing.vcf",
				reason: "member_unreadable",
			},
		],
	});
});

test("a multistatus with a top-level responsedescription keeps its card", async () => {
	const card = buildVCard({ uid: "fixture", fn: "Fixture Person" }).trim();
	const body = (tail: string) =>
		`<D:multistatus xmlns:D="DAV:" xmlns:A="urn:ietf:params:xml:ns:carddav" xmlns:X="urn:fixture"><D:response><D:href>/book/one.vcf</D:href><D:propstat><D:prop><A:address-data>${card}</A:address-data></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>${tail}</D:multistatus>`;
	const query = (tail: string) =>
		addressbookQueryAll({
			bookUrl: "https://carddav.example.test/book/",
			authHeader: AUTH_HEADER,
			fetchImpl: async () => syntheticResponse(207, {}, body(tail)),
			trustedOrigins: ["https://carddav.example.test"],
		});
	assert.deepEqual(
		await query(
			"<D:responsedescription>fixture notice</D:responsedescription>",
		),
		{
			resources: [
				{ href: "https://carddav.example.test/book/one.vcf", vcardText: card },
			],
			unreadable: 0,
			gaps: [],
		},
	);
	await assert.rejects(
		query("<X:responsedescription>fixture notice</X:responsedescription>"),
		CardDavStructuralError,
	);
	await assert.rejects(query("<D:unrelated/>"), CardDavStructuralError);
});

test("CardDAV contact results distinguish property and resource failures", async () => {
	const bookUrl = "https://carddav.example.test/book/";
	const card = buildVCard({ uid: "fixture", fn: "Fixture Person" }).trim();
	const propstat = (code: number, value: string) =>
		`<d:propstat><d:prop>${value}</d:prop><d:status>HTTP/1.1 ${code} Test</d:status></d:propstat>`;
	const address = `<a:address-data>${card}</a:address-data>`;
	const response = (name: string, body: string) =>
		`<d:response><d:href>/book/${name}.vcf</d:href>${body}</d:response>`;
	const body = `<d:multistatus xmlns:d="DAV:" xmlns:a="urn:ietf:params:xml:ns:carddav">
		${response("optional", propstat(404, "<d:displayname/>") + propstat(200, address))}
		${response("failed-data", propstat(200, "<d:getetag>known</d:getetag>") + propstat(404, address))}
		${response("gone", propstat(200, address) + "<d:status>HTTP/1.1 404 Not Found</d:status>")}
	</d:multistatus>`;
	const args = {
		bookUrl,
		authHeader: AUTH_HEADER,
		fetchImpl: async () => syntheticResponse(207, {}, body),
		trustedOrigins: ["https://carddav.example.test"],
	};
	const expected = [{ href: bookUrl + "optional.vcf", vcardText: card }];

	assert.deepEqual(await addressbookQueryAll(args), {
		resources: expected,
		unreadable: 2,
		gaps: [{ href: bookUrl + "failed-data.vcf", reason: "member_unreadable" }],
	});
	const sync = await syncCollectionReport({
		...args,
		fetchImpl: async () =>
			syntheticResponse(
				207,
				{},
				body.replace(
					"</d:multistatus>",
					"<d:sync-token>new-token</d:sync-token></d:multistatus>",
				),
			),
		priorSyncToken: "",
	});
	assert.deepEqual(sync.resources, expected);
	assert.deepEqual(sync.deletedHrefs, [bookUrl + "gone.vcf"]);
	assert.deepEqual(sync.hrefsMissingBodies, [bookUrl + "failed-data.vcf"]);
	assert.deepEqual(
		await addressbookMultiget({
			...args,
			hrefs: ["optional", "failed-data", "gone"].map(
				(name) => bookUrl + name + ".vcf",
			),
		}),
		{
			resources: expected,
			gaps: [
				{ href: bookUrl + "failed-data.vcf", reason: "member_unreadable" },
				{ href: bookUrl + "gone.vcf", reason: "member_unreadable" },
			],
		},
	);
});

test("syncCollectionReport: an enumeration over 8 MiB streams every contact", async () => {
	// Many small members whose total body passes the old whole-body cap:
	// streamed block by block, every valid contact copies and the token
	// advances. On the base this rejected carddav_response_too_large.
	const bookUrl = "https://contacts.example.test/card/";
	const pad = "x".repeat(1024);
	const count = 9000;
	const members = Array.from(
		{ length: count },
		(_, i) =>
			`<D:response><D:href>/card/c${i}.vcf</D:href><D:propstat><D:prop><C:address-data>BEGIN:VCARD\r\nUID:c${i}\r\nFN:Contact ${i}\r\nX-PAD:${pad}\r\nEND:VCARD</C:address-data></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`,
	).join("");
	const body = `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav">${members}<D:sync-token>next-token</D:sync-token></D:multistatus>`;
	assert.ok(body.length > MAX_RESPONSE_BYTES);
	const result = await syncCollectionReport({
		bookUrl,
		authHeader: AUTH_HEADER,
		fetchImpl: async () => chunkedResponse(207, body),
		trustedOrigins: ["https://contacts.example.test"],
		priorSyncToken: "",
	});
	assert.equal(result.resources.length, count);
	assert.equal(result.resources[0]?.href, bookUrl + "c0.vcf");
	assert.equal(
		result.resources[count - 1]?.href,
		bookUrl + `c${count - 1}.vcf`,
	);
	assert.deepEqual(result.gaps, []);
	assert.equal(result.syncToken, "next-token");
});

for (const [brokenHref, reason] of [
	["", "member_missing_href"],
	["<D:href>http://[</D:href>", "member_invalid_href"],
] as const) {
	test(`syncCollectionReport: ${reason} preserves readable siblings without advancing the token`, async () => {
		const bookUrl = "https://carddav.example.test/book/";
		const card = "BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Fixture Person\r\nEND:VCARD\r\n";
		const member = (href: string) =>
			`<D:response>${href}<D:propstat><D:prop><C:address-data>${card}</C:address-data></D:prop>` +
			"<D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>";
		const xml =
			'<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav">' +
			member("<D:href>/book/a.vcf</D:href>") +
			member(brokenHref) +
			member("<D:href>/book/b.vcf</D:href>") +
			"<D:sync-token>replacement-token</D:sync-token></D:multistatus>";
		const result = await syncCollectionReport({
			authHeader: "Basic fixture",
			bookUrl,
			fetchImpl: async () => new Response(xml, { status: 207 }),
			priorSyncToken: "old-token",
			trustedOrigins: [new URL(bookUrl).origin],
		});
		assert.equal(result.supportsSyncCollection, true);
		assert.deepEqual(result.resources.map(({ href }) => href), [bookUrl + "a.vcf", bookUrl + "b.vcf"]);
		assert.deepEqual(result.gaps, [{ href: bookUrl, reason }]);
		assert.equal(result.syncToken, undefined, "the connector must retain its previous checkpoint");
	});
}

test("addressbookMultiget: an oversize batch is re-split until each contact fits", async () => {
	// The two-contact response passes the body cap; each singleton fits.
	// On the base the batch rejected carddav_response_too_large and both
	// contacts were lost.
	const bookUrl = "https://contacts.example.test/card/";
	const hrefs = [bookUrl + "a.vcf", bookUrl + "b.vcf"];
	const card = (name: string, pad: string) =>
		`<D:response><D:href>/card/${name}.vcf</D:href><D:propstat><D:prop><C:address-data>BEGIN:VCARD\r\nUID:${name}\r\nFN:${name}\r\nX-PAD:${pad}\r\nEND:VCARD</C:address-data></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
	const requestSizes: number[] = [];
	const result = await addressbookMultiget({
		bookUrl,
		authHeader: AUTH_HEADER,
		fetchImpl: async (_url, init) => {
			const requested = [
				...(init.body ?? "").matchAll(/<D:href>([^<]+)<\/D:href>/g),
			].map((m) => m[1] as string);
			requestSizes.push(requested.length);
			const pad = requested.length > 1 ? "y".repeat(5 * 1024 * 1024) : "";
			const blocks = requested
				.map((href) =>
					card(href.replace("/card/", "").replace(".vcf", ""), pad),
				)
				.join("");
			return syntheticResponse(
				207,
				{},
				`<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav">${blocks}</D:multistatus>`,
			);
		},
		trustedOrigins: ["https://contacts.example.test"],
		hrefs,
	});
	assert.deepEqual(requestSizes, [2, 1, 1]);
	assert.deepEqual(
		result.resources.map(({ href }) => href),
		hrefs,
	);
	assert.deepEqual(result.gaps, []);
});

test("addressbookMultiget: a malformed resource in the middle loses no siblings", async () => {
	// Any batch containing bad.vcf is rejected, and bad.vcf alone still
	// fails: its valid siblings are delivered and it is named as a gap.
	// On the base the first rejection threw and every sibling was lost.
	const bookUrl = "https://contacts.example.test/card/";
	const hrefs = ["a", "bad", "c"].map((name) => bookUrl + name + ".vcf");
	const result = await addressbookMultiget({
		bookUrl,
		authHeader: AUTH_HEADER,
		fetchImpl: async (_url, init) => {
			const requested = [
				...(init.body ?? "").matchAll(/<D:href>([^<]+)<\/D:href>/g),
			].map((m) => m[1] as string);
			if (requested.some((href) => href.endsWith("/bad.vcf"))) {
				return syntheticResponse(500, {}, "");
			}
			const blocks = requested
				.map((href) => {
					const name = href.replace("/card/", "").replace(".vcf", "");
					return `<D:response><D:href>${href}</D:href><D:propstat><D:prop><C:address-data>BEGIN:VCARD\r\nUID:${name}\r\nFN:${name}\r\nEND:VCARD</C:address-data></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
				})
				.join("");
			return syntheticResponse(
				207,
				{},
				`<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav">${blocks}</D:multistatus>`,
			);
		},
		trustedOrigins: ["https://contacts.example.test"],
		hrefs,
	});
	assert.deepEqual(
		result.resources.map(({ href }) => href),
		[bookUrl + "a.vcf", bookUrl + "c.vcf"],
	);
	assert.deepEqual(result.gaps, [
		{ href: bookUrl + "bad.vcf", reason: "member_status_500" },
	]);
});

test("addressbookQueryAll: a malformed middle href is a book-scoped gap, siblings copy", async () => {
	// Full fallback (no sync-collection): on the base, resolving
	// http://[ threw and neither readable sibling was delivered.
	const bookUrl = "https://carddav.example.test/book/";
	const card = "BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Fixture Person\r\nEND:VCARD\r\n";
	const member = (href: string) =>
		`<D:response><D:href>${href}</D:href><D:propstat><D:prop><C:address-data>${card}</C:address-data></D:prop>` +
		"<D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>";
	const xml =
		'<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav">' +
		member("/book/a.vcf") +
		member("http://[") +
		member("/book/b.vcf") +
		"</D:multistatus>";
	const result = await addressbookQueryAll({
		authHeader: "Basic fixture",
		bookUrl,
		fetchImpl: async () => new Response(xml, { status: 207 }),
		trustedOrigins: [new URL(bookUrl).origin],
	});
	assert.deepEqual(
		result.resources.map(({ href }) => href),
		[bookUrl + "a.vcf", bookUrl + "b.vcf"],
	);
	assert.equal(result.unreadable, 1);
	assert.deepEqual(result.gaps, [
		{ href: bookUrl, reason: "member_invalid_href" },
	]);
});

test("addressbookMultiget: a malformed middle response href loses no siblings", async () => {
	// The batch answer names a and c readably but puts an unresolvable
	// href where b belongs; b then takes the singleton path and, still
	// unresolvable there, becomes a named gap. On the base, resolving
	// http://[ in the response loop threw before a/c were delivered.
	const bookUrl = "https://contacts.example.test/card/";
	const hrefs = ["a", "b", "c"].map((name) => bookUrl + name + ".vcf");
	const member = (href: string, name: string) =>
		`<D:response><D:href>${href}</D:href><D:propstat><D:prop><C:address-data>BEGIN:VCARD\r\nUID:${name}\r\nFN:${name}\r\nEND:VCARD</C:address-data></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
	const requestSizes: number[] = [];
	const result = await addressbookMultiget({
		bookUrl,
		authHeader: AUTH_HEADER,
		fetchImpl: async (_url, init) => {
			const requested = [
				...(init.body ?? "").matchAll(/<D:href>([^<]+)<\/D:href>/g),
			].map((m) => m[1] as string);
			requestSizes.push(requested.length);
			const blocks =
				requested.length > 1
					? member("/card/a.vcf", "a") +
						member("http://[", "b") +
						member("/card/c.vcf", "c")
					: member("http://[", "b");
			return syntheticResponse(
				207,
				{},
				`<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav">${blocks}</D:multistatus>`,
			);
		},
		trustedOrigins: ["https://contacts.example.test"],
		hrefs,
	});
	assert.deepEqual(requestSizes, [3, 1]);
	assert.deepEqual(
		result.resources.map(({ href }) => href),
		[bookUrl + "a.vcf", bookUrl + "c.vcf"],
	);
	assert.deepEqual(result.gaps, [
		{ href: bookUrl + "b.vcf", reason: "missing_from_response" },
	]);
});

test("syncCollectionReport: an oversize member with a malformed href is a book-scoped gap", async () => {
	// The oversize block's extracted identity is unresolvable; on the
	// base, resolving it in the gap branch threw and lost both siblings.
	const bookUrl = "https://carddav.example.test/book/";
	const card = "BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Fixture Person\r\nEND:VCARD\r\n";
	const member = (href: string, body: string) =>
		`<D:response><D:href>${href}</D:href><D:propstat><D:prop><C:address-data>${body}</C:address-data></D:prop>` +
		"<D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>";
	const xml =
		'<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav">' +
		member("/book/a.vcf", card) +
		member("http://[", "x".repeat(MAX_RESPONSE_BYTES + 1024)) +
		member("/book/b.vcf", card) +
		"<D:sync-token>replacement-token</D:sync-token></D:multistatus>";
	const result = await syncCollectionReport({
		authHeader: "Basic fixture",
		bookUrl,
		fetchImpl: async () => chunkedResponse(207, xml),
		priorSyncToken: "old-token",
		trustedOrigins: [new URL(bookUrl).origin],
	});
	assert.deepEqual(
		result.resources.map(({ href }) => href),
		[bookUrl + "a.vcf", bookUrl + "b.vcf"],
	);
	assert.deepEqual(result.gaps, [
		{ href: bookUrl, reason: "response_too_large" },
	]);
	assert.equal(result.syncToken, undefined);
});
