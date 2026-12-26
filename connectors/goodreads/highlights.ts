// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The highlights stream: one list of the books that have highlights or
 * notes, then one page per book.
 *
 * A book's highlights are sent when its page holds as many items as the page
 * itself counts, so each book is complete on its own and a long read can stop
 * between two books. The saved position is the set of books already read.
 *
 * A book whose page cannot be read does not hold up the others: it is tried
 * again after them, and reported by itself when the read is finished.
 */

import { z } from "zod";
import { recordFingerprint } from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import {
	ORIGIN,
	parseAnnotatedBooksPage,
	parseReadingNotesPage,
} from "./parsers.ts";
import {
	type GoodreadsRun,
	HIGHLIGHTS,
	isRetryable,
	readAgain,
	START_OVER,
	type Stop,
	StreamWriter,
	siteChanged,
} from "./stream.ts";
import type { AnnotatedBook, HighlightRecord } from "./types.ts";

const positionSchema = z.object({
	/** Each book already read, with its number of highlights and notes. */
	done: z.record(z.string(), z.number().int().min(0)),
	/** Full-page hashes for unchanged books rechecked after an unfinished read. */
	done_hashes: z.record(z.string(), z.string()).optional(),
	/** One of these books that has a highlight with text; see `textSeen`. */
	text_book: z.string().optional(),
	/** Books read without any text while none was known; see `textSeen`. */
	textless: z.array(z.string()).optional(),
	/** Books whose page could not be read; tried again after the others. */
	unread: z.array(z.string()).optional(),
});
type Position = z.infer<typeof positionSchema>;

export async function collectHighlights(run: GoodreadsRun): Promise<void> {
	if (!run.ctx.requested.has(HIGHLIGHTS)) return;
	const writer = new StreamWriter(run.ctx, HIGHLIGHTS, run.userId);
	const saved = positionSchema.safeParse(writer.resume);
	const position: Position = saved.success ? saved.data : { done: {} };
	if (!saved.success) writer.startOver();
	const previouslyDone = new Set(Object.keys(position.done));
	if (run.budget.shouldStop()) {
		await writer.pause(position);
		return;
	}

	await run.ctx.progress?.("Reading your highlights and notes");
	const list = await readAnnotatedBooks(run);
	if (!list.ok) {
		await writer.stopBeforeReading(list.stop);
		return;
	}
	const { books } = list;
	// Why each book that could not be read was not; unknown for an earlier run.
	const unread = new Map<string, Stop | null>(
		position.unread?.filter((id) => books.has(id)).map((id) => [id, null]),
	);
	const place = (): Position => {
		const { unread: _before, ...rest } = position;
		return unread.size > 0 ? { ...rest, unread: [...unread.keys()] } : rest;
	};
	/** Where the next run goes on: the old place when this run read no book. */
	const placeAfterStop = (): unknown =>
		textless.size > 0 ||
		Object.keys(position.done).some((id) => !previouslyDone.has(id))
			? place()
			: writer.resume;
	const save = async (bookId: string, records: HighlightRecord[]) => {
		const hash = recordFingerprint({ records });
		// A finished book may be rechecked when another book stays unread
		// and the host holds the old continuation. It need not send the
		// same page again, including on hosts without finished fingerprints.
		if (
			!previouslyDone.has(bookId) ||
			position.done_hashes?.[bookId] !== hash
		) {
			for (const record of records) await writer.write(record);
			writer.page(records.length);
			const ids = new Set(records.map((record) => record.id));
			writer.deleteSaved((id) => id.startsWith(`${bookId}:`) && !ids.has(id));
		} else {
			for (const { id } of records) writer.known(id);
			writer.page(records.length);
		}
		position.done[bookId] = records.length;
		(position.done_hashes ??= {})[bookId] = hash;
	};

	// Goodreads shows some highlights without their text. That is normal for
	// a few, but when no highlight has any, the text has moved on the page and
	// saving would blank out good records. So books whose highlights have no
	// text wait until another highlight of this run shows that text can still
	// be read. An earlier run proves nothing, because the page may have changed
	// since. If this run finds no text, it reads a book again that had some.
	// With no such book yet, the next run goes on to the unread books first.
	let textSeen = false;
	const hasText = (records: HighlightRecord[]): boolean =>
		records.some((note) => note.highlight_id && note.highlight_text);
	const textless = new Map<string, HighlightRecord[]>();
	let interrupted = false;
	let pagesRead = 0;
	let outOfTime = false;
	let slowedDown: Stop | null = null;
	const waiting = new Set(position.textless);
	const later = new Set([...waiting, ...unread.keys()]);
	const inOrder = [...books.values()].sort(
		(a, b) =>
			(previouslyDone.has(a.bookId) ? 2 : Number(later.has(a.bookId))) -
			(previouslyDone.has(b.bookId) ? 2 : Number(later.has(b.bookId))),
	);
	const labels = new Map(
		[...books.keys()].map((id, index) => [
			id,
			`the notes page of book ${index + 1} of ${books.size}`,
		]),
	);
	for (const [index, book] of inOrder.entries()) {
		// A previous partial position may survive indefinitely on hosts
		// that cannot store the unread-book gap. Recheck its earlier good
		// books after the forward work, if the budget allows.
		if (previouslyDone.has(book.bookId) && unread.size === 0) continue;
		if (outOfTime) break;
		const label = labels.get(book.bookId) as string;
		const response = await run.get(book.notesPath, label);
		if (!response.ok) {
			if (response.reason === "rate_limited" && pagesRead > 0) {
				slowedDown = response;
				break;
			}
			// One page with an error is that book's own trouble. Two in a row are
			// an outage, and every other reason is about the whole site.
			const thisBookOnly =
				response.reason === "source_unreadable" ||
				(response.reason === "collection_interrupted" && !interrupted);
			if (!thisBookOnly) {
				await writer.stop(
					response,
					isRetryable(response) ? placeAfterStop() : undefined,
				);
				return;
			}
		}
		interrupted = !response.ok && response.reason === "collection_interrupted";
		const notes = response.ok
			? readNotesPage(response.body, book, label)
			: { ok: false as const, stop: response };
		pagesRead += 1;
		outOfTime = run.budget.shouldStop();
		if (!notes.ok) {
			unread.set(book.bookId, notes.stop);
			delete position.done[book.bookId];
			continue;
		}
		unread.delete(book.bookId);
		const highlights = notes.records.filter((note) => note.highlight_id);
		if (hasText(highlights)) {
			textSeen = true;
			position.text_book = book.bookId;
			position.textless = undefined;
		}
		if (highlights.length > 0 && !textSeen) {
			textless.set(book.bookId, notes.records);
		} else {
			await save(book.bookId, notes.records);
		}
		await run.ctx.progress?.(
			`Read highlights and notes for ${index + 1} of ${books.size} books`,
			{ count: index + 1, stream: HIGHLIGHTS, total: books.size },
		);
	}
	if (slowedDown) {
		if (textSeen) {
			for (const [bookId, records] of textless) await save(bookId, records);
		}
		const tried = textSeen
			? []
			: [...new Set([...waiting, ...textless.keys()])];
		await writer.stop(
			slowedDown,
			tried.length > 0 ? { ...place(), textless: tried } : placeAfterStop(),
		);
		return;
	}
	const problem = [...unread.values()].find((stop) => stop !== null);

	const known = books.get(position.text_book ?? "");
	if (textless.size > 0 && !textSeen && known) {
		const label = "a notes page read before";
		const response = await run.get(known.notesPath, label);
		if (!response.ok) {
			await writer.stop(
				response,
				isRetryable(response) ? placeAfterStop() : undefined,
			);
			return;
		}
		const notes = readNotesPage(response.body, known, label);
		textSeen = notes.ok && hasText(notes.records);
	}
	if (textSeen) {
		for (const [bookId, records] of textless) await save(bookId, records);
	} else if (textless.size > 0) {
		const tried = new Set([...waiting, ...textless.keys()]);
		const untried = inOrder.some(
			({ bookId }) =>
				position.done[bookId] === undefined &&
				!tried.has(bookId) &&
				!unread.has(bookId),
		);
		if (outOfTime && untried && !known) {
			await writer.pause({ ...place(), textless: [...tried] });
			return;
		}
		// The next run starts over, which also finds another book with text if
		// the saved one is gone.
		await writer.stop(
			problem ?? siteChanged("Goodreads showed none of your highlights' text."),
			START_OVER,
		);
		return;
	}
	if (
		[...books.keys()].some(
			(id) => position.done[id] === undefined && !unread.has(id),
		)
	) {
		await writer.pause(place());
		return;
	}
	if (books.size > 0 && unread.size === books.size) {
		await writer.stop(
			problem ?? siteChanged("Goodreads showed none of your notes pages."),
			START_OVER,
		);
		return;
	}
	if (list.showsWhatIsGone)
		writer.deleteSaved((id) => !books.has(id.slice(0, id.indexOf(":"))));
	const total = [...books.keys()].reduce(
		(sum, id) => sum + (position.done[id] ?? 0),
		0,
	);
	await writer.finishWithout(
		new Map(
			[...unread].map(([id, stop]) => [
				id,
				`${stop?.message ?? `Goodreads did not show ${labels.get(id)}.`} The highlights and notes of this book were not saved. Those of the other books were.`,
			]),
		),
		list.showsWhatIsGone,
	);
	await run.ctx.progress?.(
		`Finished reading ${total} highlights and notes (${writer.emitted} new or changed)`,
		{ count: total, stream: HIGHLIGHTS, total },
	);
}

/** Every book that has highlights or notes, by book id. */
async function readAnnotatedBooks(
	run: GoodreadsRun,
): Promise<
	| { ok: true; books: Map<string, AnnotatedBook>; showsWhatIsGone: boolean }
	| { ok: false; stop: Stop }
> {
	const books = new Map<string, AnnotatedBook>();
	let token: string | null = null;
	for (let page = 1; ; page += 1) {
		const label = `page ${page} of your list of books with notes`;
		const query: string = token
			? `?start_token=${encodeURIComponent(token)}`
			: "";
		const response = await run.get(
			`/notes/${run.userId}/load_more${query}`,
			label,
		);
		if (!response.ok) return { ok: false, stop: response };
		const parsed = parseAnnotatedBooksPage(response.body);
		if (!parsed || (parsed.nextToken !== null && parsed.books.length === 0)) {
			return {
				ok: false,
				stop: siteChanged(
					`Goodreads answered ${label} with something this connector does not recognise.`,
				),
			};
		}
		for (const book of parsed.books) {
			// Also ends a list that never does: its pages start to repeat.
			if (books.has(book.bookId)) {
				return {
					ok: false,
					stop: readAgain(
						"Goodreads listed one book twice in your list of books with notes.",
					),
				};
			}
			books.set(book.bookId, book);
		}
		// An empty last page can be the true end, or an answer that lost its books.
		// Nothing else tells the two apart, so it does not show that a book is gone.
		if (parsed.nextToken === null)
			return { ok: true, books, showsWhatIsGone: parsed.books.length > 0 };
		token = parsed.nextToken;
	}
}

/** One book's highlights and notes, or why its page does not show them all. */
function readNotesPage(
	html: string,
	book: AnnotatedBook,
	label: string,
): { ok: true; records: HighlightRecord[] } | { ok: false; stop: Stop } {
	const page = parseReadingNotesPage(html);
	const records = page.notes.map((note, index) => ({
		...note,
		asin: book.asin,
		author: page.author ?? book.author,
		book_id: book.bookId,
		book_title: page.bookTitle ?? book.title,
		id: `${book.bookId}:${note.highlight_id ?? note.note_id}`,
		notes_url: `${ORIGIN}${book.notesPath}`,
		position: index + 1,
	}));
	const different = new Set(records.map((record) => record.id)).size;
	const problem =
		!page.recognised || page.total === null
			? `Goodreads answered ${label} with a page this connector does not recognise.`
			: page.bookId !== book.bookId
				? `Goodreads answered ${label} with the notes of a different book.`
				: page.unreadable > 0
					? `Goodreads showed ${page.unreadable} items on ${label} that this connector could not read.`
					: different !== page.total || records.length !== page.total
						? `Goodreads counts ${page.total} highlights and notes on ${label}, but showed ${different}.`
						: null;
	return problem === null
		? { ok: true, records }
		: { ok: false, stop: siteChanged(problem) };
}
