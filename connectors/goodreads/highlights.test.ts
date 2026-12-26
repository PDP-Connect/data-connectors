// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The highlights stream, against the fake Goodreads. */

import assert from "node:assert/strict";
import { after, test } from "node:test";
import { skipPoliteDelays } from "../../packages/polyfill-connectors/src/test-harness.ts";
import {
	apiFixture,
	type Json,
	NOTES_PAGES,
	notesBookOf,
	ORIGIN,
	PAGE,
	type Pages,
	parameter,
	type Read,
	readGoodreads,
	type Site,
	savedByServer,
	USER_ID,
} from "./fake-goodreads.ts";

after(skipPoliteDelays());

const HIGHLIGHTS = { highlights: {} };
const DEFERRED = "goodreads_read_deferred";
const BOOK_1 = NOTES_PAGES["80000001"] as string;
const BOOK_2 = NOTES_PAGES["80000099"] as string;
const ids = (records: Json[]): string[] => records.map((record) => record.id);

/** The fixture list of books with notes, changed by `edit`. */
const notesList =
	(edit: (body: Json, token: string | null) => Json): Site =>
	(path) => ({
		body: JSON.stringify(
			edit(apiFixture("notes-list.json"), parameter(path, "start_token")),
		),
	});

/** The fixture notes pages, with one book's page replaced. */
const notesPage =
	(bookId: string, body: string): Site =>
	(path, call) =>
		notesBookOf(path) === bookId ? { body } : PAGE.notes(path, call);

/** `count` books with notes, each with the two items of the second fixture. */
const manyBooks = (count: number): Partial<Pages> => ({
	notes: (path) => ({ body: BOOK_2.replaceAll("80000099", notesBookOf(path)) }),
	notesList: notesList((body) => ({
		annotated_books_collection: Array.from({ length: count }, (_, n) => ({
			...body.annotated_books_collection[1],
			readingNotesUrl: `/notes/${81_000_000 + n}-invented/${USER_ID}-synthetic-reader`,
		})),
		next_token: null,
	})),
});

test("every highlight and note of every book, keyed so a later note keeps the id", async () => {
	const run = await readGoodreads(HIGHLIGHTS);
	assert.deepEqual(run.skipped, []);
	// A highlights-only run reads the notes, not the library.
	assert.deepEqual(run.paths, [
		"/review/list",
		`/notes/${USER_ID}/load_more`,
		`/notes/80000001-the-lighthouse-keepers-atlas/${USER_ID}-synthetic-reader`,
		`/notes/80000099-tidewater-almanac/${USER_ID}-synthetic-reader`,
	]);
	const records = run.records("highlights");
	assert.deepEqual(
		records.map((r) => [r.id, r.position, r.location_percent]),
		[
			["80000001:QVNZTlRISEwwMDAx", 1, 4],
			["80000001:QVNZTlRISEwwMDAy", 2, 37],
			// A note with no highlight is keyed by the note.
			["80000001:QVNZTlRITk8wMDAz", 3, 52],
			// A location that is not a percentage is kept as text only.
			["80000099:QVNZTlRISEwwMDk5", 1, null],
			// A highlight Goodreads shows as an empty card is kept, without text.
			["80000099:QVNZTlRISEwwMDk4", 2, null],
		],
	);
	assert.deepEqual(records[1], {
		asin: "B0SYNTH0001",
		author: "Mara Quill",
		book_id: "80000001",
		book_title: "The Lighthouse Keeper's Atlas",
		highlight_id: "QVNZTlRISEwwMDAy",
		highlight_text: "The keeper lit the lamp for a ship that had already sunk.",
		id: "80000001:QVNZTlRISEwwMDAy",
		location: "37%",
		location_percent: 37,
		note_id: "QVNZTlRITk8wMDAy",
		note_text: "The ending, foreshadowed.\nCheck chapter 9 again.",
		notes_url: `${ORIGIN}/notes/80000001-the-lighthouse-keepers-atlas/${USER_ID}-synthetic-reader`,
		position: 2,
		shared: true,
		spoiler: true,
	});
	assert.equal(records[2].highlight_text, null);
	assert.equal(records[4].highlight_text, null);
	assert.deepEqual(run.coverage, { highlights: [5, 5] });
});

test("the list of books with notes is followed to its end, or nothing is read", async () => {
	const paged = await readGoodreads(HIGHLIGHTS, {
		pages: {
			notesList: notesList((body, token) => {
				const [first, second] = body.annotated_books_collection;
				return token === null
					? { annotated_books_collection: [first], next_token: "token two" }
					: { annotated_books_collection: [second], next_token: null };
			}),
		},
	});
	assert.equal(
		paged.paths[2],
		`/notes/${USER_ID}/load_more?start_token=token%20two`,
	);
	assert.equal(paged.records("highlights").length, 5);

	const cases: [string, Site, string][] = [
		["another answer", notesList(() => ({})), "source_unreadable"],
		[
			"an empty page that promises more",
			notesList(() => ({ annotated_books_collection: [], next_token: "more" })),
			"source_unreadable",
		],
		[
			"a token that does not move on",
			notesList((body) => ({ ...body, next_token: "same" })),
			"collection_interrupted",
		],
	];
	for (const [label, list, reason] of cases) {
		const run = await readGoodreads(
			{ books: {}, highlights: {} },
			{ pages: { notesList: list } },
		);
		assert.deepEqual(run.skipped, [["highlights", reason]], label);
		assert.deepEqual(run.records("highlights"), [], label);
		// The library does not depend on it.
		assert.deepEqual(run.coverage, { books: [5, 5] }, label);
	}
});

test("a notes page that does not show every item it counts is not saved", async () => {
	const cases: [string, string][] = [
		[
			"fewer items than it counts",
			BOOK_1.replace('data-total-count="3"', 'data-total-count="4"'),
		],
		["another book's page", BOOK_2],
		[
			"an item that contradicts itself",
			BOOK_1.replace(
				'data-has-note="true" data-is-spoiler="true"',
				'data-has-note="false" data-is-spoiler="true"',
			),
		],
		["a new design", "<html><body>redesigned</body></html>"],
	];
	for (const [label, page] of cases) {
		const run = await readGoodreads(HIGHLIGHTS, {
			pages: { notes: notesPage("80000001", page) },
		});
		assert.deepEqual(run.skipped, [], label);
		assert.deepEqual(
			run.gaps.map((gap) => gap.record_key),
			["80000001"],
			label,
		);
		// The other book is saved, and the list does not claim to be whole.
		assert.equal(run.records("highlights").length, 2, label);
		assert.deepEqual(run.coverage, { highlights: [3, 2] }, label);
		assert.deepEqual(run.whole, [], label);
		// The message names the book by its place, never by its title.
		const said = JSON.stringify(run.gaps);
		assert.match(said, /book 1 of 2/, label);
		assert.doesNotMatch(said, /Lighthouse/, label);
	}
});

/** `site` with the notes page of invented book `n` broken. */
const brokenBook = (site: Partial<Pages>, n: number): Partial<Pages> => ({
	...site,
	notes: (path, call) =>
		notesBookOf(path) === String(81_000_000 + n)
			? { body: "<html></html>" }
			: (site.notes as Site)(path, call),
});

for (const [books, broken, mode] of [
	[5, 0, "incremental"],
	[150, 2, "incremental"],
	[150, 2, "phone"],
] as const) {
	test(`book ${broken + 1} of ${books} has an unreadable page and the others are saved (${mode})`, async () => {
		const pages = brokenBook(manyBooks(books), broken);
		const read: string[] = [];
		let state: Record<string, Json> = {};
		let last: Read | undefined;
		for (let sync = 0; sync < 6; sync += 1) {
			last = await readGoodreads(HIGHLIGHTS, {
				mode,
				pages,
				requests: 62,
				state,
			});
			read.push(...ids(last.records("highlights")));
			state = savedByServer(state, last);
			const reports = [...last.gaps, ...last.skips].filter(
				(message) => !("reason" in message && message.reason === DEFERRED),
			);
			if (reports.length > 0) break;
		}
		assert.equal(new Set(read).size, (books - 1) * 2);
		assert.equal(read.length, (books - 1) * 2);
		const place = new RegExp(`book ${broken + 1} of ${books}`);
		assert.match(JSON.stringify([last?.gaps, last?.skips]), place);

		// Once the page can be read, the next syncs save it and take the report back.
		const again: string[] = [];
		const recovered: unknown[] = [];
		const gap = { gap_id: "g1", record_key: String(81_000_000 + broken) };
		for (let sync = 0; sync < 6; sync += 1) {
			const run = await readGoodreads(HIGHLIGHTS, {
				detailGaps: [{ ...gap, status: "pending", stream: "highlights" }],
				mode,
				pages: manyBooks(books),
				requests: 62,
				state,
			});
			again.push(...ids(run.records("highlights")));
			recovered.push(
				...run.messages.filter((m) => m.type === "DETAIL_GAP_RECOVERED"),
			);
			state = savedByServer(state, run);
			if (run.skipped.length === 0) break;
		}
		assert.ok(
			again.some((id) => id.startsWith(`${81_000_000 + broken}:`)),
			"the book is saved",
		);
		assert.equal(state.highlights.resume, undefined);
		assert.equal(recovered.length, 1);
	});
}

test("an unreadable page deletes nothing that was saved from that book", async () => {
	const first = await readGoodreads(HIGHLIGHTS);
	const second = await readGoodreads(HIGHLIGHTS, {
		pages: { notes: notesPage("80000001", "<html></html>") },
		state: first.state,
	});
	assert.deepEqual(second.deleted("highlights"), []);
	assert.deepEqual(second.skipped, []);
	assert.equal(second.gaps.length, 1);
	// The page comes back: its highlights were never forgotten.
	const third = await readGoodreads(HIGHLIGHTS, { state: second.state });
	assert.deepEqual(third.records("highlights"), []);
	assert.deepEqual(third.coverage, { highlights: [5, 5] });
});

test("when no notes page can be read, the list fails", async () => {
	const run = await readGoodreads(HIGHLIGHTS, {
		pages: { notes: () => ({ body: "<html></html>" }) },
	});
	assert.deepEqual(run.skipped, [["highlights", "source_unreadable"]]);
	assert.deepEqual(run.gaps, []);
	assert.deepEqual(run.coverage, {});
});

test("an error on one book's page is that book's; on two in a row it is an outage", async () => {
	const failing = (count: number): Partial<Pages> => {
		const site = manyBooks(5);
		return {
			...site,
			notes: (path, call) =>
				Number(notesBookOf(path)) < 81_000_000 + count
					? { body: "busy", status: 503 }
					: (site.notes as Site)(path, call),
		};
	};
	const one = await readGoodreads(HIGHLIGHTS, { pages: failing(1) });
	assert.deepEqual(one.skipped, []);
	assert.equal(one.gaps.length, 1);
	assert.equal(one.records("highlights").length, 8);
	const two = await readGoodreads(HIGHLIGHTS, { pages: failing(2) });
	assert.deepEqual(two.skipped, [["highlights", "collection_interrupted"]]);
	assert.deepEqual(two.gaps, []);
});

/** The notes page as if Goodreads had moved the highlights' text elsewhere. */
const textless = (page: string): string =>
	page.replace(
		/<div class="noteHighlightTextContainer__highlightContainer">[\s\S]*?<\/span>\s*<\/div>\s*<\/div>/g,
		"",
	);

test("when no highlight has text the page has changed, and nothing is saved", async () => {
	assert.doesNotMatch(textless(BOOK_1), /highlightText/);
	const none = await readGoodreads(HIGHLIGHTS, {
		pages: {
			notes: (path) => ({
				body: textless(NOTES_PAGES[notesBookOf(path)] as string),
			}),
		},
	});
	assert.deepEqual(none.skipped, [["highlights", "source_unreadable"]]);
	assert.deepEqual(none.records("highlights"), []);
	// One book without text is normal once another shows that text is there.
	const one = await readGoodreads(HIGHLIGHTS, {
		pages: { notes: notesPage("80000001", textless(BOOK_1)) },
	});
	assert.deepEqual(one.skipped, []);
	assert.deepEqual(one.coverage, { highlights: [5, 5] });
});

test("a later run sends a changed note under the same id and deletes what is gone", async () => {
	const first = await readGoodreads(HIGHLIGHTS);
	const same = await readGoodreads(HIGHLIGHTS, { state: first.state });
	assert.deepEqual(same.records("highlights"), []);
	assert.deepEqual(same.coverage, { highlights: [5, 5] });

	const noted = BOOK_1.replace(
		'QVNZTlRISEwwMDAx%7C-0-%7C" data-book-id="80000001" data-has-note="false"',
		'QVNZTlRISEwwMDAx%7C-0-%7CQVNZTlRITk8wMDAx" data-book-id="80000001" data-has-note="true"',
	).replace(
		'contenteditable="" tabindex="0"></div>',
		'contenteditable="" tabindex="0">Later thought.</div>',
	);
	const second = await readGoodreads(HIGHLIGHTS, {
		pages: {
			notes: notesPage("80000001", noted),
			notesList: notesList((body) => ({
				...body,
				annotated_books_collection: body.annotated_books_collection.slice(0, 1),
			})),
		},
		state: first.state,
	});
	assert.deepEqual(second.skipped, []);
	assert.deepEqual(
		second.records("highlights").map((r) => [r.id, r.note_id, r.note_text]),
		[["80000001:QVNZTlRISEwwMDAx", "QVNZTlRITk8wMDAx", "Later thought."]],
	);
	assert.deepEqual(second.deleted("highlights"), [
		"80000099:QVNZTlRISEwwMDk5",
		"80000099:QVNZTlRISEwwMDk4",
	]);
});

test("a list of books with notes that ends in an empty page deletes no highlight", async () => {
	const first = await readGoodreads(HIGHLIGHTS);
	const empty = { annotated_books_collection: [], next_token: null };
	const cases: [string, Site][] = [
		["the whole list is empty", notesList(() => empty)],
		[
			"the second page is empty",
			notesList((body, token) =>
				token === null
					? {
							annotated_books_collection: body.annotated_books_collection.slice(
								0,
								1,
							),
							next_token: "two",
						}
					: empty,
			),
		],
	];
	for (const [label, list] of cases) {
		const second = await readGoodreads(HIGHLIGHTS, {
			pages: { notesList: list },
			state: first.state,
		});
		assert.deepEqual(second.deleted("highlights"), [], label);
		assert.deepEqual(second.skipped, [], label);
		// The highlights were never forgotten, so a full list finds them known.
		const third = await readGoodreads(HIGHLIGHTS, { state: second.state });
		assert.deepEqual(third.records("highlights"), [], label);
		assert.deepEqual(third.deleted("highlights"), [], label);
	}
});

for (const mode of ["incremental", "phone"] as const) {
	test(`many books with notes are read over two runs, nothing missing or double (${mode})`, async () => {
		const pages = manyBooks(150);
		// Home and the list, then the notes of 60 books.
		const first = await readGoodreads(HIGHLIGHTS, {
			mode,
			pages,
			requests: 62,
		});
		assert.deepEqual(first.skipped, [
			["highlights", "goodreads_read_deferred"],
		]);
		assert.deepEqual(first.skips[0]?.recovery_hint, {
			action: "retry_by_runtime",
			retryable: true,
		});
		assert.equal(first.records("highlights").length, 120);

		// What was left over goes first now, so the library cannot starve it.
		const second = await readGoodreads(
			{ books: {}, highlights: {} },
			{ mode, pages, state: first.state },
		);
		assert.deepEqual(second.skipped, []);
		assert.match(second.paths[1] ?? "", /load_more/);
		const read = [
			...ids(first.records("highlights")),
			...ids(second.records("highlights")),
		];
		assert.equal(read.length, 300);
		assert.equal(new Set(read).size, 300);
		assert.deepEqual(second.coverage.highlights, [180, 180]);
		assert.equal(second.state.highlights.resume, undefined);
	});
}

test("DataConnect keeps the place of highlights that take three syncs", async () => {
	const read: string[] = [];
	let state: Record<string, Json> = {};
	for (let sync = 0; sync < 3; sync += 1) {
		const run = await readGoodreads(HIGHLIGHTS, {
			pages: manyBooks(150),
			requests: 62,
			state,
		});
		read.push(...ids(run.records("highlights")));
		state = savedByServer(state, run);
	}
	assert.equal(read.length, 300);
	assert.equal(new Set(read).size, 300);
	assert.equal(state.highlights.resume, undefined);
});

test("a rate limit after some books keeps their place for the next run", async () => {
	const first = await readGoodreads(HIGHLIGHTS, {
		pages: {
			notes: (path, call) =>
				notesBookOf(path) === "80000099"
					? { body: "slow down", status: 429 }
					: PAGE.notes(path, call),
		},
	});
	assert.deepEqual(first.skipped, []);
	assert.match(first.endedEarly("highlights") ?? "", /slow down/);
	const second = await readGoodreads(HIGHLIGHTS, { state: first.state });
	assert.equal(second.records("highlights").length, 2);
	assert.deepEqual(second.coverage, { highlights: [2, 2] });
});

test("a page change between two parts of a read never blanks saved highlights", async () => {
	const first = await readGoodreads(HIGHLIGHTS, {
		pages: {
			notes: (path, call) =>
				notesBookOf(path) === "80000099"
					? { body: "slow down", status: 429 }
					: PAGE.notes(path, call),
		},
	});
	assert.equal(first.records("highlights").length, 3);
	const pages: Partial<Pages> = {
		notes: (path) => ({
			body: textless(NOTES_PAGES[notesBookOf(path)] as string),
		}),
	};
	const second = await readGoodreads(HIGHLIGHTS, { pages, state: first.state });
	assert.match(second.endedEarly("highlights") ?? "", /highlights' text/);
	assert.deepEqual(second.records("highlights"), []);
	// The place is given up, so the next run starts over and shows the notice.
	const third = await readGoodreads(HIGHLIGHTS, { pages, state: second.state });
	assert.deepEqual(third.skipped, [["highlights", "source_unreadable"]]);
	assert.deepEqual(third.records("highlights"), []);
});

/** The position after a run that read all books but the last. */
async function allButOneBook() {
	const first = await readGoodreads(HIGHLIGHTS, {
		pages: {
			notes: (path, call) =>
				notesBookOf(path) === "80000099"
					? { body: "slow down", status: 429 }
					: PAGE.notes(path, call),
		},
	});
	return first.state;
}

test("books whose highlights have no text do not hold up a long read", async () => {
	const second = await readGoodreads(HIGHLIGHTS, {
		pages: { notes: notesPage("80000099", textless(BOOK_2)) },
		state: await allButOneBook(),
	});
	assert.deepEqual(second.skipped, []);
	assert.equal(second.records("highlights").length, 2);
	assert.deepEqual(second.coverage, { highlights: [2, 2] });
});

test("a refused re-check keeps the position and says why", async () => {
	const state = await allButOneBook();
	const last = notesPage("80000099", textless(BOOK_2));
	const second = await readGoodreads(HIGHLIGHTS, {
		pages: {
			notes: (path, call) =>
				notesBookOf(path) === "80000099"
					? last(path, call)
					: { body: "slow down", status: 429 },
		},
		state,
	});
	assert.deepEqual(second.skipped, [["highlights", "rate_limited"]]);
	assert.deepEqual(second.records("highlights"), []);
	assert.deepEqual(second.state, state);
});

test("a long list that starts with books without text still gets read", async () => {
	const many = manyBooks(150);
	const withText = (path: string) => Number(notesBookOf(path)) >= 81_000_100;
	const pages: Partial<Pages> = {
		...many,
		notes: (path, call) => {
			const page = (many.notes as Site)(path, call);
			return withText(path) ? page : { body: textless(page.body ?? "") };
		},
	};
	const saved = new Set<string>();
	const outcomes: unknown[] = [];
	let state: Json = {};
	for (let run = 0; run < 5; run += 1) {
		const result = await readGoodreads(HIGHLIGHTS, {
			pages,
			requests: 62,
			state,
		});
		for (const id of ids(result.records("highlights"))) saved.add(id);
		outcomes.push(result.skipped[0]?.[1] ?? "complete");
		state = result.state;
		if (result.skipped.length === 0) break;
	}
	assert.equal(saved.size, 300);
	assert.equal(outcomes.at(-1), "complete");
	assert.ok(
		outcomes.slice(0, -1).every((o) => o === "goodreads_read_deferred"),
	);
});
