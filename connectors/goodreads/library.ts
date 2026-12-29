// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The library: the books, shelves and usage_summary streams.
 *
 * Goodreads lists the library in two places, joined here on book id:
 *   - the book API (graphql.ts): exact times, genres, series, publisher and
 *     language. It is read first and in full, 100 books a request.
 *   - the library page in its print view: notes, ownership, reading dates,
 *     position. It is read page by page, and each book is sent as soon as
 *     both places agree on it.
 *
 * The read is complete when both places name the same books. The check is on
 * the ids and never on counts, because a book added and a book removed
 * mid-read leave the count unchanged. Only a complete read deletes missing
 * books and saves the summary.
 *
 * A library too long for one run is read over several: the saved position
 * holds the next page and the books read so far. If the library changed in
 * between, the ids no longer match at the end, and the list is read again
 * from its first page.
 * A book edited after its page was read, in the same run or between two, keeps
 * its older values until the next full read, which compares every book.
 */

import { z } from "zod";
import {
	FALLBACK_TOKEN_PAGE,
	type GoodreadsGraphql,
	type GraphqlShelf,
	type GraphqlShelving,
	openGraphql,
	parseShelfNode,
	parseShelvingNode,
	SHELVES_QUERY,
	SHELVINGS_QUERY,
	TAGS_QUERY,
} from "./graphql.ts";
import { firstBookUrl, ORIGIN, parseListingPage } from "./parsers.ts";
import { wholeSummarySchema } from "./schemas.ts";
import {
	BOOKS,
	endsSync,
	type GoodreadsRun,
	isRetryable,
	readAgain,
	SHELVES,
	START_OVER,
	type Stop,
	StreamWriter,
	SUMMARY,
	siteChanged,
} from "./stream.ts";
import { addBook, emptySummary, finishedSummary } from "./summary.ts";
import type { BookRecord, PrintBookRecord, ShelfRecord } from "./types.ts";

export const PER_PAGE = 100;

/** Where an unfinished read of the library stopped. */
const positionSchema = z.object({
	/** Books the two places did not agree on. */
	differing: z.array(z.string()),
	/** The next page to read. */
	page: z.number().int().min(1),
	/** Every book read so far: record id to book id. */
	read: z.record(z.string(), z.string()),
	/** The summary of the books read so far. */
	summary: wholeSummarySchema,
});
type Position = z.infer<typeof positionSchema>;

/**
 * What the API says about each book, by book id, the oldest entry first. A
 * book can be on the shelves twice: Goodreads makes two editions into one,
 * and both of the member's entries then name the same book.
 */
type Shelvings = ReadonlyMap<string, readonly GraphqlShelving[]>;

const entryCount = (shelvings: Shelvings): number =>
	[...shelvings.values()].flat().length;

/** Read the requested library streams. `homeHtml` is the library page. */
export async function collectLibrary(
	run: GoodreadsRun,
	homeHtml: string,
): Promise<void> {
	const open = (stream: string): StreamWriter | null =>
		run.ctx.requested.has(stream)
			? new StreamWriter(run.ctx, stream, run.userId)
			: null;
	const books = open(BOOKS);
	const shelves = open(SHELVES);
	const summary = open(SUMMARY);
	const writers = [books, shelves, summary].filter((w) => w !== null);
	if (writers.length === 0) return;
	if (run.budget.shouldStop()) {
		for (const writer of writers) await writer.pause(writer.resume);
		return;
	}
	if (run.ended) {
		for (const writer of writers) await writer.stopBeforeReading(run.ended);
		return;
	}
	const api = await readShelvings(run, homeHtml);
	if (!api.ok) {
		if (endsSync(api.stop)) run.ended = api.stop;
		for (const writer of writers) await writer.stopBeforeReading(api.stop);
		return;
	}
	if (shelves) await collectShelves(run, shelves, api.graphql, api.shelvings);
	if (books || summary) {
		await collectBooks(run, { books, summary }, api.shelvings);
	}
}

/** Read the printed library list, sending books and adding up the summary. */
async function collectBooks(
	run: GoodreadsRun,
	{
		books,
		summary,
	}: { books: StreamWriter | null; summary: StreamWriter | null },
	shelvings: Shelvings,
): Promise<void> {
	const writers = [books, summary].filter((writer) => writer !== null);
	/** `at` is where the next run goes on; without it, where this one began. */
	const stopAll = async (
		stop: Stop,
		at?: Position | typeof START_OVER,
	): Promise<void> => {
		await books?.stop(stop, at);
		await summary?.stop(
			{
				message: `Your reading summary was not saved, because your library was not read in full. ${stop.message}`,
				reason: "listing_incomplete",
			},
			at,
			stop,
		);
	};

	const saved = savedPosition(writers);
	let resumed = saved !== null;
	let position = saved ?? firstPosition();
	const startOver = (): void => {
		for (const writer of writers) writer.startOver();
	};
	if (!saved) startOver();
	const total = entryCount(shelvings);
	let unreadable = 0;
	let pagesRead = 0;
	for (;;) {
		const { page, read } = position;
		const response = await run.get(
			`/review/list/${run.userId}?shelf=%23ALL%23&per_page=${PER_PAGE}&page=${page}&print=true&sort=date_added&order=d`,
			`page ${page} of your library`,
		);
		if (!response.ok) {
			const goesOn = pagesRead > 0 && isRetryable(response);
			await stopAll(response, goesOn ? position : undefined);
			return;
		}
		const listing = parseListingPage(response.body);
		if (!listing.recognised) {
			await stopAll(
				siteChanged(
					`Goodreads answered page ${page} of your library with a page this connector does not recognise.`,
				),
			);
			return;
		}
		pagesRead += 1;
		unreadable += listing.unreadableRows;

		const fresh = listing.rows.filter((row) => !Object.hasOwn(read, row.id));
		let joined = 0;
		for (const row of fresh) {
			read[row.id] = row.book_id;
			addBook(position.summary, row);
			const entries = shelvings.get(row.book_id);
			if (!(books && entries)) continue;
			const book = joinEntries(row, entries);
			if (book) {
				await books.write(book);
				joined += 1;
			} else position.differing.push(row.book_id);
		}
		books?.page(joined);
		const count = Object.keys(read).length;
		await run.ctx.progress?.(
			`Reading your Goodreads library: ${count} of ${total} books`,
			{ count, stream: books ? BOOKS : SUMMARY, total },
		);

		if (listing.hasNextPage && fresh.length > 0) {
			position.page += 1;
		} else {
			const problem = listing.hasNextPage
				? siteChanged(
						`Goodreads repeated the same books on page ${page} of your library.`,
					)
				: listProblem(read, shelvings, unreadable, listing.noMatchingItems);
			if (!problem) break;
			if (!resumed) {
				await stopAll(problem, START_OVER);
				return;
			}
			resumed = false;
			startOver();
			position = firstPosition();
			unreadable = 0;
		}
		if (run.budget.shouldStop()) {
			for (const writer of writers) await writer.pause(position);
			return;
		}
	}

	const { differing, read, summary: totals } = position;
	if (books && differing.length > 0) {
		await books.stop(
			readAgain(
				`${differing.length} books have a different shelf, tags or rating in the two places Goodreads shows them, so they were not saved.`,
			),
			// Going on from the last page would meet the same difference for ever.
			START_OVER,
		);
	} else if (books) {
		books.deleteSaved((id) => !Object.hasOwn(read, id));
		await books.finish();
		await run.ctx.progress?.(
			`Finished reading ${total} Goodreads books (${books.emitted} new or changed)`,
			{ count: total, stream: BOOKS, total },
		);
	}
	if (summary) {
		await summary.write(finishedSummary(totals));
		summary.page(1);
		await summary.finish();
	}
}

const firstPosition = (): Position => ({
	differing: [],
	page: 1,
	read: {},
	summary: emptySummary(),
});

/**
 * The position the streams saved. Streams that stopped in different places
 * (one was not asked for last time) start again together.
 */
function savedPosition(writers: readonly StreamWriter[]): Position | null {
	const [first, ...others] = writers.map((writer) => {
		const parsed = positionSchema.safeParse(writer.resume);
		return parsed.success ? parsed.data : null;
	});
	const same = others.every(
		(other) => JSON.stringify(other) === JSON.stringify(first),
	);
	return first && same ? first : null;
}

/** Why the books read are not shown to be the whole library, or null. */
function listProblem(
	read: Position["read"],
	shelvings: Shelvings,
	unreadable: number,
	saysEmpty: boolean,
): Stop | null {
	if (unreadable > 0) {
		return siteChanged(
			`Goodreads listed ${unreadable} books in your library that this connector could not read.`,
		);
	}
	const rows = Object.values(read);
	// Both places must say that a library is empty: read wrongly, an empty
	// list would delete every saved book.
	if (rows.length === 0 && !saysEmpty) {
		return siteChanged(
			"Goodreads showed a library page with no books, but did not say your library is empty.",
		);
	}
	const found = new Set(rows);
	const onlyListed = [...found].filter((id) => !shelvings.has(id)).length;
	const rowsOf = new Map<string, number>();
	for (const id of rows) rowsOf.set(id, (rowsOf.get(id) ?? 0) + 1);
	// A book that is on the shelves twice must have two rows: without the second
	// one, its saved record would count as gone and be deleted.
	const notListed = [...shelvings].reduce(
		(sum, [id, entries]) =>
			sum + Math.max(0, entries.length - (rowsOf.get(id) ?? 0)),
		0,
	);
	// More rows than entries are no reason to stop: a row is counted once, and a
	// book that is missing because of it is one of `notListed`.
	if (onlyListed + notListed === 0) return null;
	const twice = rows.length - found.size;
	return readAgain(
		`Goodreads' library page and its book details do not name the same books (${onlyListed} only on the page, ${notListed} only in the details, ${twice} listed twice).`,
	);
}

const isoOrNull = (ms: number | null | undefined): string | null =>
	typeof ms === "number" ? new Date(ms).toISOString() : null;

const sameSet = (a: readonly string[], b: readonly string[]): boolean => {
	const left = new Set(a);
	const right = new Set(b);
	return left.size === right.size && [...left].every((x) => right.has(x));
};

/**
 * One book from its printed row and its API entry, or null when they differ
 * on the shelf, tags or rating: then one of them is out of date.
 */
export function joinBook(
	row: PrintBookRecord,
	shelving: GraphqlShelving,
): BookRecord | null {
	const { review } = shelving;
	const tags = row.shelves.filter((shelf) => shelf !== row.exclusive_shelf);
	if (
		shelving.shelf !== row.exclusive_shelf ||
		!sameSet(shelving.tags, tags) ||
		(review?.rating ?? null) !== row.rating
	) {
		return null;
	}
	return {
		...row,
		added_at: isoOrNull(shelving.addedAtMs),
		genres: shelving.genres,
		language: shelving.language,
		publisher: shelving.publisher,
		review_created_at: isoOrNull(review?.createdAtMs),
		review_has_spoilers: review?.hasSpoilers ?? null,
		review_updated_at: isoOrNull(review?.updatedAtMs),
		series: shelving.series,
		updated_at: isoOrNull(shelving.updatedAtMs),
	};
}

/**
 * The book of one printed row. When the book is on the shelves twice, its
 * entry is the one that agrees with the row and was added nearest to the day
 * the row shows (the member's day, so not always the day in UTC).
 */
function joinEntries(
	row: PrintBookRecord,
	entries: readonly GraphqlShelving[],
): BookRecord | null {
	const noon = Date.parse(`${row.added_on}T12:00:00Z`);
	const away = (entry: GraphqlShelving): number =>
		Math.abs(entry.addedAtMs - noon) || 0;
	const [nearest] = entries
		.filter((entry) => joinBook(row, entry) !== null)
		.sort((a, b) => away(a) - away(b));
	return nearest ? joinBook(row, nearest) : null;
}

/** Every book on the member's shelves as the API lists it, by book id. */
async function readShelvings(
	run: GoodreadsRun,
	homeHtml: string,
): Promise<
	| { ok: true; graphql: GoodreadsGraphql; shelvings: Shelvings }
	| { ok: false; stop: Stop }
> {
	await run.ctx.progress?.("Reading your library's details from Goodreads");
	const opened = await openGraphql(run.ctx.page, {
		http: run.http,
		tokenPageUrl: firstBookUrl(homeHtml) ?? FALLBACK_TOKEN_PAGE,
		userId: run.userId,
	});
	if (!opened.ok) return { ok: false, stop: opened };
	const graphql = opened.value;
	const list = await graphql.list(
		"your library's details",
		SHELVINGS_QUERY,
		"getUserShelvings",
		parseShelvingNode,
		async (count, total) => {
			await run.ctx.progress?.(
				`Read details for ${count} of ${total} Goodreads books`,
				{ count, total },
			);
		},
	);
	if (!list.ok) return { ok: false, stop: list };
	const { items, totalCount } = list.value;
	const shelvings = new Map<string, GraphqlShelving[]>();
	for (const item of items.toSorted((a, b) => a.addedAtMs - b.addedAtMs)) {
		const entries = shelvings.get(item.bookId) ?? [];
		// The same book added at the same moment is one entry met twice, because
		// the pages moved during the read: another book may be missing.
		if (entries.every((entry) => entry.addedAtMs !== item.addedAtMs)) {
			shelvings.set(item.bookId, [...entries, item]);
		}
	}
	const different = entryCount(shelvings);
	if (items.length !== totalCount || different !== items.length) {
		return {
			ok: false,
			stop: readAgain(
				`Goodreads listed the details of ${different} different books, but counts ${totalCount}.`,
			),
		};
	}
	return { ok: true, graphql, shelvings };
}

/** Read the exclusive shelves and the tags, and count the books on each. */
async function collectShelves(
	run: GoodreadsRun,
	writer: StreamWriter,
	graphql: GoodreadsGraphql,
	shelvings: Shelvings,
): Promise<void> {
	const shelves = await graphql.list(
		"your shelves",
		SHELVES_QUERY,
		"getUserShelves",
		parseShelfNode,
	);
	if (!shelves.ok) {
		if (endsSync(shelves)) run.ended = shelves;
		await writer.stop(shelves);
		return;
	}
	const tags = await graphql.list(
		"your tags",
		TAGS_QUERY,
		"getUserTags",
		parseShelfNode,
	);
	if (!tags.ok) {
		if (endsSync(tags)) run.ended = tags;
		await writer.stop(tags);
		return;
	}
	const problem = shelfListProblem(shelves.value, tags.value, shelvings);
	if (problem) {
		await writer.stop(problem);
		return;
	}
	const counts = new Map<string, number>();
	for (const { shelf, tags: names } of [...shelvings.values()].flat()) {
		for (const name of new Set([shelf, ...names])) {
			if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
		}
	}
	const record = (shelf: GraphqlShelf, exclusive: boolean): ShelfRecord => ({
		book_count: counts.get(shelf.name) ?? 0,
		exclusive,
		id: shelf.name,
		name: shelf.displayName ?? shelf.name,
		url:
			shelf.url && URL.canParse(shelf.url, ORIGIN)
				? new URL(shelf.url, ORIGIN).toString()
				: null,
	});
	const records = [
		...shelves.value.items.map((shelf) => record(shelf, true)),
		...tags.value.items.map((tag) => record(tag, false)),
	];
	for (const shelf of records) await writer.write(shelf);
	writer.page(records.length);
	const names = new Set(records.map((shelf) => shelf.id));
	writer.deleteSaved((id) => !names.has(id));
	await writer.finish();
	await run.ctx.progress?.(`Read ${records.length} Goodreads shelves`, {
		count: records.length,
		stream: SHELVES,
		total: records.length,
	});
}

type ShelfList = { items: readonly GraphqlShelf[]; totalCount: number };

/**
 * Why the shelves and tags are not shown to be all of them, or null when
 * they are: each list is as long as Goodreads counts, no name appears twice,
 * and every shelf and tag that a book is on is there.
 */
function shelfListProblem(
	shelves: ShelfList,
	tags: ShelfList,
	shelvings: Shelvings,
): Stop | null {
	if (shelves.items.length === 0) {
		return siteChanged(
			"Goodreads listed no shelves, though every account has at least three.",
		);
	}
	const shelfNames = new Set(shelves.items.map((shelf) => shelf.name));
	const tagNames = new Set(tags.items.map((tag) => tag.name));
	const listed = shelves.items.length + tags.items.length;
	const books = [...shelvings.values()].flat();
	const whole =
		shelves.items.length === shelves.totalCount &&
		tags.items.length === tags.totalCount &&
		new Set([...shelfNames, ...tagNames]).size === listed &&
		books.every(
			(book) =>
				(book.shelf === null || shelfNames.has(book.shelf)) &&
				book.tags.every((tag) => tagNames.has(tag)),
		);
	return whole
		? null
		: {
				message:
					"Goodreads listed only part of your shelves, so they were not saved. Run collection again.",
				reason: "shelf_list_incomplete",
			};
}
