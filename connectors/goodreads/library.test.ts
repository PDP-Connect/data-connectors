// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The books, shelves and usage_summary streams, against the fake Goodreads. */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import type { StreamScope } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { skipPoliteDelays } from "../../packages/polyfill-connectors/src/test-harness.ts";
import {
	type Api,
	apiFixture,
	apiWithBook,
	CHALLENGE,
	fixtureApi,
	htmlFixture,
	invent,
	type Json,
	listIn,
	nextData,
	nextDataFor,
	ORIGIN,
	PAGE,
	parameter,
	type ReadOptions,
	readGoodreads,
	type Site,
	savedByServer,
	USER_ID,
} from "./fake-goodreads.ts";
import { FALLBACK_TOKEN_PAGE } from "./graphql.ts";

after(skipPoliteDelays());

const LIBRARY = { books: {}, shelves: {}, usage_summary: {} };
const ids = (records: Json[]): string[] => records.map((record) => record.id);

/** The fixture library page, with page `page` answered by `answer`. */
const libraryPage =
	(page: string, answer: Site): Site =>
	(path, call) =>
		(parameter(path, "page") === page ? answer : PAGE.library)(path, call);

// ─── What a record holds ─────────────────────────────────────────────────

test("a book joins the library page with the book API", async () => {
	const run = await readGoodreads({ books: {} });
	const book = (id: string) =>
		run.records("books").find((record) => record.book_id === id);
	const rated = book("80000001");
	// From the library page.
	assert.equal(rated.added_on, "2001-03-05");
	assert.equal(rated.rating, 5);
	assert.equal(rated.exclusive_shelf, "read");
	// From the API.
	assert.equal(rated.added_at, "2001-03-05T18:00:00.000Z");
	assert.equal(rated.updated_at, "2002-01-20T12:30:00.000Z");
	assert.equal(rated.review_created_at, "2001-08-01T20:00:00.000Z");
	assert.equal(rated.review_has_spoilers, true);
	assert.equal(rated.publisher, "Harbour Light Books");
	assert.equal(rated.language, "English");
	assert.deepEqual(rated.genres, ["Fantasy", "Adventure", "Maps"]);
	assert.deepEqual(rated.series, [
		{ placement: "1", title: "The Atlas Cycle" },
	]);
	// What Goodreads does not have is null, not guessed.
	assert.equal(book("80000002").review_created_at, null);
	assert.equal(book("80000002").review_has_spoilers, null);
	assert.equal(book("80000005").publisher, null);
});

test("shelves have Goodreads' names, and count and expand to their books", async () => {
	const run = await readGoodreads(LIBRARY);
	assert.deepEqual(
		run
			.records("shelves")
			.map((shelf) => [
				shelf.id,
				shelf.name,
				shelf.exclusive,
				shelf.book_count,
			]),
		[
			["read", "Read", true, 2],
			["currently-reading", "Currently Reading", true, 1],
			["to-read", "Want to Read", true, 1],
			["abandoned", "Abandoned", true, 1],
			["favorites-synthetic", "favorites-synthetic", false, 1],
			["winter-list", "winter-list", false, 2],
		],
	);
	// A relative URL from the API is made absolute.
	assert.equal(
		run.records("shelves").at(-1).url,
		`${ORIGIN}/review/list/${USER_ID}?shelf=winter-list`,
	);
	// A reader expands a shelf by the declared foreign key.
	const manifest: Json = JSON.parse(
		readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
	);
	const [relationship] = manifest.streams.find(
		(stream: Json) => stream.name === "shelves",
	).relationships;
	assert.equal(relationship.stream, "books");
	for (const shelf of run.records("shelves")) {
		const expanded = run
			.records("books")
			.filter((book) => book[relationship.foreign_key] === shelf.id);
		assert.equal(expanded.length, shelf.exclusive ? shelf.book_count : 0);
	}
});

test("an empty library saves its shelves and an empty summary", async () => {
	const empty = (list: Json) => {
		list.edges = [];
		list.totalCount = 0;
	};
	const run = await readGoodreads(LIBRARY, {
		api: fixtureApi({ GoodreadsShelvings: empty, GoodreadsTags: empty }),
		pages: {
			home: (path, call) => ({
				...PAGE.home(path, call),
				body: htmlFixture("library-sidebar-empty.html"),
			}),
			library: () => ({ body: htmlFixture("library-no-rows.html") }),
		},
	});
	assert.deepEqual(run.skipped, []);
	assert.equal(run.records("shelves").length, 4);
	assert.equal(run.records("usage_summary")[0].books_total, 0);
	assert.deepEqual(run.coverage.books, [0, 0]);
	// With no book to open, the token comes from a fixed book page.
	assert.deepEqual(run.visits, [FALLBACK_TOKEN_PAGE]);
});

// ─── A library is whole, or it is not claimed to be ──────────────────────

test("the library page and the API must name the same books", async () => {
	const all = [1, 2, 3, 4, 5];
	const cases: [string, number[], number[], RegExp][] = [
		[
			"a book only the API has",
			all,
			[1, 2, 3, 4],
			/0 only on the page, 1 only/,
		],
		[
			"a book only the page has",
			[1, 2, 3, 4],
			all,
			/1 only on the page, 0 only/,
		],
		// Both list five: a count would not notice.
		["one of each", all, [1, 2, 3, 4, 6], /1 only on the page, 1 only/],
	];
	for (const [label, inApi, onPage, message] of cases) {
		const run = await readGoodreads(LIBRARY, {
			api: invent(inApi).api,
			pages: invent(onPage).pages,
			state: { books: { fingerprints: { gone: "0" }, user_id: USER_ID } },
		});
		assert.deepEqual(
			run.skipped,
			[
				["books", "collection_interrupted"],
				["usage_summary", "listing_incomplete"],
			],
			label,
		);
		for (const skip of run.skips) assert.match(skip.message, message, label);
		// Books both places have are saved; nothing is deleted or covered.
		assert.equal(run.records("books").length, 4, label);
		assert.deepEqual(run.deleted("books"), [], label);
		assert.deepEqual(Object.keys(run.coverage), ["shelves"], label);
		assert.deepEqual(run.records("usage_summary"), [], label);
	}
});

test("one book in two rows does not hide a missing book", async () => {
	// The page lists five rows for the API's five books, but one book twice.
	const page = htmlFixture("library-page-2.html").replaceAll(
		"80000005",
		"80000001",
	);
	const run = await readGoodreads(
		{ books: {} },
		{ pages: { library: libraryPage("2", () => ({ body: page })) } },
	);
	assert.deepEqual(run.skipped, [["books", "collection_interrupted"]]);
	assert.match(
		run.skips[0]?.message ?? "",
		/1 only in the details, 1 listed twice/,
	);
});

test("a book that is on the shelves twice does not stop the library", async () => {
	const requested = { books: {}, shelves: {}, usage_summary: {} };
	const first = await readGoodreads(requested, invent([101, 102, 103]));
	assert.deepEqual(first.skipped, []);
	// Goodreads makes two editions into one: book 101 now has two entries.
	// Book 103 is taken off the shelves.
	const site = invent([101.5, 102, 101]);
	const second = await readGoodreads(requested, {
		...site,
		state: first.state,
	});
	assert.deepEqual(second.skipped, []);
	assert.deepEqual(second.deleted("books"), ["95000103"]);
	assert.deepEqual(
		second.records("books").map(({ id, book_id }) => [id, book_id]),
		[["96000101", "70000101"]],
	);
	// Each entry keeps its own time; the first book is not sent again.
	assert.equal(second.records("usage_summary")[0].books_total, 3);
	const third = await readGoodreads(requested, {
		...site,
		state: second.state,
	});
	assert.deepEqual(third.skipped, []);
	assert.deepEqual(third.records("books"), []);
	assert.deepEqual(third.deleted("books"), []);
});

test("a second entry that the pages do not show is not deleted", async () => {
	const requested = { books: {}, usage_summary: {} };
	const site = invent([101.5, 102, 101]);
	const first = await readGoodreads(requested, site);
	assert.deepEqual(first.skipped, []);
	// The list moved during the read, so one of the two rows was not shown.
	const second = await readGoodreads(requested, {
		api: site.api,
		pages: invent([102, 101]).pages,
		state: first.state,
	});
	assert.deepEqual(second.deleted("books"), []);
	assert.deepEqual(
		second.skipped.map(([stream]) => stream),
		["books", "usage_summary"],
	);
});

test("a book on the shelves twice does not hide a missing book", async () => {
	const requested = { books: {}, usage_summary: {} };
	const run = await readGoodreads(requested, {
		api: invent([101.5, 102, 101, 103]).api,
		pages: invent([101.5, 102, 101]).pages,
	});
	assert.deepEqual(
		run.skipped.map(([stream]) => stream),
		["books", "usage_summary"],
	);
	assert.match(run.skips[0]?.message ?? "", /1 only in the details/);
});

test("a book whose shelf, tags or rating differ is held back, and the others are saved", async () => {
	const edits: ((node: Json) => void)[] = [
		(node) => {
			node.shelf.name = "to-read";
		},
		(node) => {
			node.review.rating = 1;
		},
		(node) => {
			node.taggings = [];
		},
	];
	for (const edit of edits) {
		const run = await readGoodreads(LIBRARY, {
			api: apiWithBook(80000001, edit),
		});
		assert.deepEqual(run.skipped, [["books", "collection_interrupted"]]);
		assert.match(run.skips[0]?.message ?? "", /1 books have a different shelf/);
		assert.equal(run.records("books").length, 4);
		assert.equal(run.coverage.books, undefined);
		// The summary counts the library page alone, which was read in full.
		assert.equal(run.records("usage_summary")[0].books_total, 5);
	}
});

test("a library page this connector cannot read is a site change, never an empty library", async () => {
	const cases: [string, Site, RegExp][] = [
		[
			"no table",
			() => ({ body: "<html><body>Maintenance</body></html>" }),
			/does not recognise/,
		],
		[
			"an empty table that does not say so",
			() => ({ body: '<table><tbody id="booksBody"></tbody></table>' }),
			/did not say your library is empty/,
		],
		[
			"a row without an id",
			libraryPage("2", () => ({
				body: htmlFixture("library-page-2.html").replace(
					'id="review_90100004"',
					'id="row_4"',
				),
			})),
			/1 books in your library that this connector could not read/,
		],
		[
			"the same page again and again",
			() => ({ body: htmlFixture("library-page-1.html") }),
			/repeated the same books on page 2/,
		],
	];
	for (const [label, library, message] of cases) {
		const run = await readGoodreads(
			{ books: {}, usage_summary: {} },
			{ pages: { library } },
		);
		assert.deepEqual(
			run.skipped,
			[
				["books", "source_unreadable"],
				["usage_summary", "listing_incomplete"],
			],
			label,
		);
		assert.match(run.skips[0]?.message ?? "", message, label);
		// Waiting will not help either stream; a new version of the connector will.
		for (const skip of run.skips) {
			assert.deepEqual(
				skip.recovery_hint,
				{ action: "retry_on_connector_upgrade", retryable: false },
				label,
			);
		}
	}
	// "No matching items" while the API has books is a disagreement.
	const run = await readGoodreads(
		{ books: {} },
		{
			pages: { library: () => ({ body: htmlFixture("library-no-rows.html") }) },
		},
	);
	assert.match(run.skips[0]?.message ?? "", /5 only in the details/);
});

test("shelves are saved only when both lists are shown to be whole", async () => {
	const dropTag = (list: Json) => {
		list.edges = list.edges.filter(
			(edge: Json) => edge.node.name !== "winter-list",
		);
		list.totalCount = list.edges.length;
	};
	const add = (name: string) => (list: Json) => {
		list.edges.push({ node: { name, webUrl: null } });
		list.totalCount = list.edges.length;
	};
	const cases: [string, Parameters<typeof fixtureApi>[0], string][] = [
		[
			"fewer tags than the total",
			{
				GoodreadsTags: (list) => {
					list.totalCount = 3;
				},
			},
			"shelf_list_incomplete",
		],
		[
			"a tag on a book that the list lacks",
			{ GoodreadsTags: dropTag },
			"shelf_list_incomplete",
		],
		[
			"a tag on a book that only the shelves list",
			{ GoodreadsShelves: add("winter-list"), GoodreadsTags: dropTag },
			"shelf_list_incomplete",
		],
		[
			"a name on both lists",
			{ GoodreadsTags: add("read") },
			"shelf_list_incomplete",
		],
		[
			"no shelves at all",
			{
				GoodreadsShelves: (list) => {
					list.edges = [];
					list.totalCount = 0;
				},
			},
			"source_unreadable",
		],
	];
	for (const [label, edit, reason] of cases) {
		const run = await readGoodreads(LIBRARY, { api: fixtureApi(edit) });
		assert.deepEqual(run.skipped, [["shelves", reason]], label);
		assert.deepEqual(run.records("shelves"), [], label);
		// Books and the summary do not need these lists.
		assert.deepEqual(
			run.coverage,
			{ books: [5, 5], usage_summary: [1, 1] },
			label,
		);
	}
});

// ─── The book API ────────────────────────────────────────────────────────

test("the API's pages are followed, and a list that moves or never ends stops the run", async () => {
	/** Three books on page one, two on page two; `edit` changes page two. */
	const twoPages =
		(edit: (list: Json) => void = () => {}): Api =>
		(op, { pagination }, call) => {
			if (op !== "GoodreadsShelvings") {
				return fixtureApi()(op, { pagination }, call);
			}
			const body = apiFixture("shelvings.json");
			const list = listIn(body);
			if (pagination.after === "page two") {
				list.edges = list.edges.slice(3);
				edit(list);
			} else {
				list.edges = list.edges.slice(0, 3);
				list.pageInfo = { hasNextPage: true, nextPageToken: "page two" };
			}
			return { body: JSON.stringify(body) };
		};
	const whole = await readGoodreads({ books: {} }, { api: twoPages() });
	assert.deepEqual(whole.skipped, []);
	assert.equal(whole.records("books").length, 5);

	const cases: [string, (list: Json) => void, string, RegExp][] = [
		[
			"a book added while reading",
			(list) => {
				list.totalCount = 6;
			},
			"collection_interrupted",
			/went from 5 to 6/,
		],
		[
			"fewer books than counted",
			(list) => {
				list.edges.pop();
			},
			"collection_interrupted",
			/4 different books, but counts 5/,
		],
		[
			"a book listed twice",
			(list) => {
				list.edges[1] = list.edges[0];
			},
			"collection_interrupted",
			/4 different books, but counts 5/,
		],
		[
			"a repeated page token",
			(list) => {
				list.edges = [];
				list.pageInfo = { hasNextPage: true, nextPageToken: "page two" };
			},
			"source_unreadable",
			/kept offering more pages/,
		],
		[
			"a book without the time it was added",
			(list) => {
				list.edges[0].node.createdAt = null;
			},
			"source_unreadable",
			/without the details/,
		],
	];
	for (const [label, edit, reason, message] of cases) {
		const run = await readGoodreads(LIBRARY, { api: twoPages(edit) });
		assert.deepEqual(
			run.skipped,
			[
				["books", reason],
				["shelves", reason],
				["usage_summary", reason],
			],
			label,
		);
		assert.match(run.skips[0]?.message ?? "", message, label);
		assert.deepEqual(run.coverage, {}, label);
	}
});

test("an API error is retried when it can pass, and named when it cannot", async () => {
	const busy: Api = (op, variables, call) =>
		op === "GoodreadsShelvings" && call < 2
			? { body: "busy", status: 503 }
			: fixtureApi()(op, variables, call);
	assert.deepEqual((await readGoodreads(LIBRARY, { api: busy })).skipped, []);

	const cases: [string, ReturnType<Api>, string][] = [
		["down", { body: "x", status: 500 }, "collection_interrupted"],
		["rate limited", { body: "{}", status: 429 }, "rate_limited"],
		["not JSON", { body: "<html></html>" }, "source_unreadable"],
		[
			"a rejected query",
			{ body: JSON.stringify({ errors: [{ message: "Validation error" }] }) },
			"source_unreadable",
		],
		[
			"no list",
			{ body: JSON.stringify({ data: { getUserShelvings: null } }) },
			"source_unreadable",
		],
	];
	for (const [label, answer, reason] of cases) {
		const run = await readGoodreads({ books: {} }, { api: () => answer });
		assert.deepEqual(run.skipped, [["books", reason]], label);
	}
});

test("a token is read again when it is about to end or was refused", async () => {
	const endsSoon = nextDataFor(USER_ID, Math.floor(Date.now() / 1000) + 30);
	const expiring = await readGoodreads(
		{ shelves: {} },
		{ bookPage: () => endsSoon },
	);
	assert.deepEqual(expiring.skipped, []);
	// One page opens the API, then one before each of the three lists.
	assert.equal(expiring.visits.length, 4);

	const refusedOnce: Api = (op, variables, call) =>
		op === "GoodreadsShelvings" && call === 0
			? { body: "{}", status: 401 }
			: fixtureApi()(op, variables, call);
	const refused = await readGoodreads({ shelves: {} }, { api: refusedOnce });
	assert.deepEqual(refused.skipped, []);
	assert.equal(refused.visits.length, 2);

	const always = await readGoodreads(
		{ shelves: {} },
		{ api: () => ({ body: "{}", status: 401 }) },
	);
	assert.deepEqual(always.skipped, [["shelves", "source_unreadable"]]);
	assert.match(always.skips[0]?.message ?? "", /refused the token/);
	assert.equal(always.operations.length, 2);
});

test("a token is used only for the account whose library is open", async () => {
	const other = nextDataFor("12345");
	const cases: [string, ReadOptions][] = [
		["from the start", { bookPage: () => other }],
		[
			"when it is read again",
			{
				api: () => ({ body: "{}", status: 401 }),
				bookPage: (visit) => (visit === 0 ? nextDataFor(USER_ID) : other),
			},
		],
	];
	for (const [label, options] of cases) {
		const run = await readGoodreads({ books: {} }, options);
		assert.deepEqual(run.skipped, [["books", "sign_in_required"]], label);
		assert.match(run.skips[0]?.message ?? "", /different account/, label);
		assert.deepEqual(run.records("books"), [], label);
	}
});

test("a book page without a token stops the library with a reason", async () => {
	const signedOutPage = nextData((props) => {
		props.authContextParams.signedIn = false;
		props.jwtToken = null;
	});
	const signedOut = await readGoodreads(
		{ books: {} },
		{ bookPage: () => signedOutPage },
	);
	assert.deepEqual(signedOut.skipped, [["books", "sign_in_required"]]);

	const missing = await readGoodreads({ books: {} }, { bookPage: () => null });
	assert.deepEqual(missing.skipped, [["books", "source_unreadable"]]);
	// The page is opened a second time before giving up.
	assert.equal(missing.visits.length, 2);
});

// ─── Long libraries ──────────────────────────────────────────────────────

/** 3,214 invented books: 33 pages on the site and 33 in the API. */
const MANY = Array.from({ length: 3214 }, (_, n) => n);
/** The home page, the token page and the API, then 16 library pages. */
const HALF = 1 + 1 + 33 + 16;

for (const mode of ["incremental", "phone"] as const) {
	test(`a library of thousands is read over two runs, nothing missing or double (${mode})`, async () => {
		const requested = { books: {}, usage_summary: {} };
		const first = await readGoodreads(requested, {
			...invent(MANY),
			mode,
			requests: HALF,
		});
		assert.equal(first.records("books").length, 1600);
		assert.deepEqual(first.skipped, [
			["books", "goodreads_read_deferred"],
			["usage_summary", "goodreads_read_deferred"],
		]);
		// The exact hint a phone needs to keep the saved position.
		assert.deepEqual(first.skips[0]?.recovery_hint, {
			action: "retry_by_runtime",
			retryable: true,
		});
		assert.deepEqual(first.failures, []);
		// All of what it read is stored. That more follows is said above.
		assert.deepEqual(first.coverage, {
			books: [1600, 1600],
			usage_summary: [0, 0],
		});

		const second = await readGoodreads(requested, {
			...invent(MANY),
			mode,
			state: first.state,
		});
		assert.deepEqual(second.skipped, []);
		assert.match(second.paths[1] ?? "", /&page=17&/);
		const read = [
			...ids(first.records("books")),
			...ids(second.records("books")),
		];
		assert.equal(read.length, MANY.length);
		assert.equal(new Set(read).size, MANY.length);
		// The counts are of this run; the first one counted its own books.
		assert.deepEqual(second.coverage, {
			books: [1614, 1614],
			usage_summary: [1, 1],
		});
		const summary = second.records("usage_summary")[0];
		assert.equal(summary.books_total, 3214);
		assert.deepEqual(summary.by_exclusive_shelf, {
			"currently-reading": 1071,
			read: 1072,
			"to-read": 1071,
		});
		// Nothing is left to continue.
		assert.equal(second.state.books.resume, undefined);
		assert.equal(second.state.usage_summary.resume, undefined);
	});
}

test("DataConnect keeps the place of a library that takes three syncs", async () => {
	const requested = { books: {}, usage_summary: {} };
	const read: string[] = [];
	let state: Record<string, Json> = {};
	for (const requests of [HALF - 5, HALF - 5, HALF]) {
		const run = await readGoodreads(requested, {
			...invent(MANY),
			requests,
			state,
		});
		read.push(...ids(run.records("books")));
		state = savedByServer(state, run);
	}
	assert.equal(read.length, MANY.length);
	assert.equal(new Set(read).size, MANY.length);
	assert.equal(state.books.resume, undefined);
	assert.equal(state.usage_summary.resume, undefined);
});

test("a library that changed between two runs is read again from the start", async () => {
	const first = await readGoodreads(LIBRARY, {
		...invent(MANY),
		requests: HALF + 2,
	});
	assert.equal(first.records("books").length, 1600);
	// Since then: one new book, one read book gone, one unread book gone.
	const changed = [9000, ...MANY.filter((n) => n !== 7 && n !== 3000)];
	const second = await readGoodreads(LIBRARY, {
		...invent(changed),
		state: first.state,
	});
	assert.deepEqual(second.skipped, []);
	const saved = new Set([
		...ids(first.records("books")),
		...ids(second.records("books")),
	]);
	assert.deepEqual(second.deleted("books"), [String(95_000_007)]);
	saved.delete(String(95_000_007));
	assert.deepEqual(
		[...saved].sort(),
		changed.map((n) => String(95_000_000 + n)).sort(),
	);
	// The unchanged books of the first run are not sent again.
	assert.equal(second.records("books").length, 1614);
	assert.equal(second.records("usage_summary")[0].books_total, changed.length);
	assert.deepEqual(second.coverage.books, [changed.length, changed.length]);
});

test("a full refresh that pauses still sends every book once", async () => {
	const requested = { books: {} };
	const saved = await readGoodreads(requested);
	// Room for the first library page only: home, token, API, page 1.
	const paused = await readGoodreads(requested, {
		mode: "full_refresh",
		requests: 4,
		state: saved.state,
	});
	assert.deepEqual(paused.skipped, [["books", "goodreads_read_deferred"]]);
	const rest = await readGoodreads(requested, { state: paused.state });
	assert.equal(paused.records("books").length, 3);
	assert.equal(rest.records("books").length, 2);
	assert.deepEqual(rest.coverage.books, [2, 2]);
	assert.deepEqual(rest.whole, [], "one run did not read the whole list");

	// A refresh asked for part way through an ordinary read starts over.
	const ordinary = await readGoodreads(requested, { requests: 4 });
	const refresh = await readGoodreads(requested, {
		mode: "full_refresh",
		state: ordinary.state,
	});
	assert.equal(refresh.records("books").length, 5);
});

test("a saved position is continued only for the same selection", async () => {
	const paused = await readGoodreads({ books: {} }, { requests: 4 });
	const narrower = await readGoodreads(
		{ books: { fields: ["title"] } },
		{ state: paused.state },
	);
	// Page 1 is read again: its books were saved with other fields.
	assert.equal(narrower.records("books").length, 5);
	// A summary that was not asked for last time cannot start at page 2.
	const wider = await readGoodreads(
		{ books: {}, usage_summary: {} },
		{ state: paused.state },
	);
	assert.equal(wider.records("books").length, 2);
	assert.equal(wider.records("usage_summary")[0].books_total, 5);
});

test("the version before this one starts the library again from a paused place", async () => {
	const { state } = await readGoodreads({ books: {} }, { requests: 4 });
	// It knows the account and what was sent, and goes on only from a place that
	// names its own `selection`. So it reads from page 1 and deletes nothing.
	assert.deepEqual(Object.keys(state.books).sort(), [
		"fingerprints",
		"place",
		"resume",
		"user_id",
	]);
	assert.deepEqual(Object.keys(state.books.resume).sort(), ["at", "fields"]);
	assert.equal(Object.keys(state.books.fingerprints).length, 3);
});

test("a read that Goodreads interrupts keeps its place", async () => {
	const cases: [string, Site, RegExp][] = [
		["a rate limit", () => ({ body: "slow down", status: 429 }), /slow down/],
		["an outage", () => ({ body: "busy", status: 503 }), /error \(503\)/],
		["a check that does not clear", () => CHALLENGE, /verification check/],
	];
	for (const [label, answer, reason] of cases) {
		const first = await readGoodreads(
			{ books: {} },
			{ pages: { library: libraryPage("2", answer) } },
		);
		assert.deepEqual(first.skipped, [], label);
		assert.match(first.endedEarly("books") ?? "", reason, label);
		assert.equal(first.records("books").length, 3, label);
		const second = await readGoodreads({ books: {} }, { state: first.state });
		assert.equal(second.records("books").length, 2, label);
		assert.deepEqual(second.coverage.books, [2, 2], label);
	}
	// A rate limit on the first page left nothing to continue from.
	const atOnce = await readGoodreads(
		{ books: {} },
		{ pages: { library: () => ({ body: "slow down", status: 429 }) } },
	);
	assert.deepEqual(atOnce.skipped, [["books", "rate_limited"]]);
});

// ─── The next run ────────────────────────────────────────────────────────

test("a second run sends what changed and deletes what is gone", async () => {
	const first = await readGoodreads(LIBRARY);
	assert.equal(first.records("books").length, 5);
	assert.equal(first.records("shelves").length, 6);

	const same = await readGoodreads(LIBRARY, { state: first.state });
	for (const stream of Object.keys(LIBRARY)) {
		assert.deepEqual(same.records(stream), [], stream);
	}
	assert.deepEqual(same.state, first.state);
	assert.deepEqual(same.coverage, first.coverage);

	// One book rated again, as both places show it, and two saved records
	// that Goodreads no longer has.
	const before = structuredClone(first.state);
	before.books.fingerprints["90199999"] = "0";
	before.shelves.fingerprints["old-shelf"] = "0";
	const changed = await readGoodreads(LIBRARY, {
		api: apiWithBook(80000001, (node) => {
			node.review.rating = 4;
		}),
		pages: {
			library: (path, call) => ({
				body: PAGE.library(path, call).body.replace(
					'data-rating="5.0"',
					'data-rating="4.0"',
				),
			}),
		},
		state: before,
	});
	assert.deepEqual(changed.skipped, []);
	assert.deepEqual(
		changed.records("books").map((book) => [book.book_id, book.rating]),
		[["80000001", 4]],
	);
	assert.deepEqual(changed.deleted("books"), ["90199999"]);
	assert.deepEqual(changed.deleted("shelves"), ["old-shelf"]);
});

test("a book its schema rejects is neither covered nor remembered, and is sent again", async () => {
	const rejecting = apiWithBook(80000001, (node) => {
		node.book.details.publisher = "x".repeat(2001);
	});
	const first = await readGoodreads({ books: {} }, { api: rejecting });
	assert.equal(first.records("books").length, 4);
	assert.deepEqual(first.skipped, [], "one book does not cost the place");
	assert.deepEqual(first.coverage.books, [5, 4]);

	const fixed = await readGoodreads({ books: {} }, { state: first.state });
	assert.deepEqual(
		fixed.records("books").map((book) => book.book_id),
		["80000001"],
	);
	assert.deepEqual(fixed.coverage.books, [5, 5]);

	// Rejected after it was saved: the saved copy stays, and stays known.
	const broken = await readGoodreads(
		{ books: {} },
		{ api: rejecting, state: fixed.state },
	);
	assert.deepEqual(broken.deleted("books"), []);
	assert.deepEqual(
		broken.state.books.fingerprints,
		fixed.state.books.fingerprints,
	);
	assert.equal(broken.state.books.place.owed.length, 1);
});

test("a run narrowed by date or by record filters, claims nothing and forgets nothing", async () => {
	const first = await readGoodreads({ books: {}, shelves: {} });
	const added = (records: Json[]) =>
		records.map((book) => book.added_at).sort();
	const instants = added(first.records("books"));
	const since = "2006-01-01T00:00:00Z";
	const until = instants[2] as string;
	const cases: [string, Partial<StreamScope>, string[]][] = [
		["since", { time_range: { since } }, instants.filter((at) => at >= since)],
		// `until` is exclusive.
		["until", { time_range: { until } }, instants.slice(0, 2)],
		["resources", { resources: ["90100001"] }, ["2001-03-05T18:00:00.000Z"]],
	];
	for (const [label, scope, expected] of cases) {
		const run = await readGoodreads({ books: scope }, { state: first.state });
		assert.deepEqual(added(run.records("books")), expected, label);
		assert.deepEqual(run.failures, [], label);
		assert.deepEqual(run.deleted("books"), [], label);
		assert.deepEqual(run.whole, [], label);
		assert.deepEqual(
			run.state.books.fingerprints,
			first.state.books.fingerprints,
			label,
		);
	}
});
