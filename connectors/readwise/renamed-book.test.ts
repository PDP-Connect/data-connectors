// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** A renamed Readwise book, on an invented export. */

import assert from "node:assert/strict";
import test from "node:test";
import { collectReadwise } from "./index.ts";

type Context = Parameters<typeof collectReadwise>[0];
type ReadPage = NonNullable<Parameters<typeof collectReadwise>[1]>;

const CHANGED = "2026-12-20T10:00:00.000Z";
interface Library {
	[bookId: string]: { changed: number[]; highlights: number[]; title: string };
}

async function sync(library: Library, state: Record<string, unknown>) {
	const titles = new Map<string, unknown>();
	const requests: (readonly string[] | null)[] = [];
	const next: Record<string, unknown> = {};
	let sent = 0;
	const readPage: ReadPage = (_token, _cursor, updatedAfter, _onBook, ids) => {
		requests.push(ids ?? null);
		return Promise.resolve({
			nextPageCursor: null,
			results: Object.entries(library)
				.map(([id, { changed, highlights, title }]) => ({
					highlights: (updatedAfter === null ? highlights : changed).map(
						(highlight) => ({ id: highlight, text: "Invented" }),
					),
					title,
					user_book_id: Number(id),
				}))
				.filter(({ highlights }) => highlights.length > 0)
				.filter(
					({ user_book_id }) => ids?.includes(String(user_book_id)) ?? true,
				),
		});
	};
	await collectReadwise(
		{
			collectionMode: "incremental",
			credentials: { READWISE_ACCESS_TOKEN: "invented" },
			emit: (message: { cursor?: unknown; stream: string; type: string }) => {
				if (message.type === "STATE") next[message.stream] = message.cursor;
				return Promise.resolve();
			},
			emitRecord: async (
				_stream: string,
				data: Record<string, unknown>,
				options?: { beforeEmit?: () => Promise<void> },
			) => {
				sent += 1;
				titles.set(String(data.id), data.book_title);
				await options?.beforeEmit?.();
			},
			emittedAt: CHANGED,
			progress: () => Promise.resolve(),
			requested: new Map([["highlights", { name: "highlights" }]]),
			state,
		} as unknown as Context,
		readPage,
	);
	return { next, requests, sent, titles };
}

test("a renamed book reaches its unchanged highlights, once", async () => {
	const first = await sync(
		{
			1: { changed: [], highlights: [11, 12, 13], title: "Old title" },
			2: { changed: [], highlights: [21], title: "Other" },
		},
		{},
	);
	assert.deepEqual(first.requests, [null]);
	assert.equal(first.sent, 4);

	const renamed: Library = {
		1: { changed: [12], highlights: [11, 12, 13], title: "New title" },
		2: { changed: [21], highlights: [21], title: "Other" },
	};
	const second = await sync(renamed, first.next);
	// Only the renamed book is asked for again, and no highlight comes twice.
	assert.deepEqual(second.requests, [null, ["1"]]);
	assert.equal(second.sent, 4);
	for (const id of ["11", "12", "13"])
		assert.equal(second.titles.get(id), "New title");

	const third = await sync(renamed, second.next);
	assert.deepEqual(third.requests, [null]);
	assert.equal(third.sent, 2);
});

test("a position of an earlier version reads a changed book once in full", async () => {
	const library: Library = {
		1: { changed: [12], highlights: [11, 12], title: "Renamed earlier" },
	};
	const old = { highlights: { updated_after: "2026-12-19T00:00:00.000Z" } };
	const first = await sync(library, old);
	assert.equal(first.titles.get("11"), "Renamed earlier");
	assert.deepEqual((await sync(library, first.next)).requests, [null]);
});
