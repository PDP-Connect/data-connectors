// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Several syncs in a row on each host. See connectors/_conformance/host-model/README.md. */

import { readFileSync } from "node:fs";
import { test } from "node:test";
import { HOSTS } from "../_conformance/host-model/hosts.ts";
import {
	assertSyncs,
	runSyncs,
	type SyncPlan,
} from "../_conformance/host-model/run-syncs.ts";
import { collectReadwise } from "./index.ts";
import { validateRecord } from "./schemas.ts";

type ReadPage = NonNullable<Parameters<typeof collectReadwise>[1]>;
type Book = Awaited<ReturnType<ReadPage>>["results"][number];
const manifest = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];

/** The export endpoint: books changed after a time, with their changed highlights, two a page. */
class Library {
	readonly books = new Map<number, { book: Book; changed: number }>();
	requests = 0;

	put(
		id: number,
		highlights: number[],
		changed: number,
		deleted: number[] = [],
	) {
		const book: Book = {
			user_book_id: id,
			title: `Book ${String(id)}`,
			highlights: highlights.map((h) => ({
				id: h,
				text: `Highlight ${String(h)}`,
				is_deleted: deleted.includes(h),
			})),
		};
		this.books.set(id, { book, changed });
	}

	readonly readPage: ReadPage = async (_token, cursor, updatedAfter, _onBook, ids) => {
		this.requests += 1;
		const after = updatedAfter === null ? 0 : Date.parse(updatedAfter);
		const from = Number(cursor ?? 0);
		const found = [...this.books.values()].filter(
			({ book, changed }) =>
				changed > after && (ids?.includes(String(book.user_book_id)) ?? true),
		);
		return {
			results: found.slice(from, from + 2).map((b) => structuredClone(b.book)),
			nextPageCursor: from + 2 < found.length ? String(from + 2) : null,
		};
	};

	rows() {
		const books = [...this.books.values()].map((b) => b.book);
		return {
			books: books.map((b) => String(b.user_book_id)),
			highlights: books
				.flatMap((b) => b.highlights)
				.filter((h) => !h.is_deleted)
				.map((h) => String(h.id)),
		};
	}
}

for (const host of HOSTS) {
	test(`a library that changes between syncs, ${host.name}`, async () => {
		const library = new Library();
		const longAgo = Date.parse("2026-01-02T00:00:00Z");
		for (let i = 1; i <= 7; i += 1)
			library.put(i, [i * 10, i * 10 + 1], longAgo);
		assertSyncs(
			await runSyncs({
				host,
				manifest,
				streams: ["books", "highlights"],
				validateRecord,
				isTombstone: (_stream, data) => data.is_deleted === true,
				rows: () => library.rows(),
				collect: (ctx) =>
					collectReadwise(
						{ ...ctx, credentials: { READWISE_ACCESS_TOKEN: "synthetic" } },
						library.readPage,
					),
				changes: {
					2: () => library.put(8, [80], Date.now()),
					3: () => library.put(1, [10, 11, 12], Date.now(), [10]),
				},
				fullRefresh: [4],
				// The phone host never receives a deletion, from any connector.
				reportsDeletions: host.carriesDeletions,
				work: { used: () => library.requests, perSync: 5 },
			}),
		);
	});
}
