// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Goodreads over the invented fixtures, for tests only (index.ts never
 * imports it), and `readGoodreads`, which runs the connector against it the
 * way a host does: the runtime's own record filter, a clock that moves only
 * when the connector waits, and saved state in and out.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
	consentTimeFieldResolver,
	type EmittedMessage,
	itemNotRead,
	makeEmitRecord,
	type StreamScope,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { storedGapReasons } from "../../packages/polyfill-connectors/src/gap-reasons.ts";
import type { GoodreadsHttp } from "./fetcher.ts";
import { GRAPHQL_URL } from "./graphql.ts";
import { CONNECTOR_CONFIG, collect, createGoodreadsHttp } from "./index.ts";
import { validateRecord } from "./schemas.ts";
import type { GoodreadsCollectContext } from "./stream.ts";

export const ORIGIN = "https://www.goodreads.com";
export const USER_ID = "90000001";

export const htmlFixture = (name: string): string =>
	readFileSync(new URL(`./fixtures/html/${name}`, import.meta.url), "utf8");

// biome-ignore lint/suspicious/noExplicitAny: a fixture answer is free-form JSON.
export type Json = any;
export const apiFixture = (name: string): Json =>
	JSON.parse(
		readFileSync(new URL(`./fixtures/api/${name}`, import.meta.url), "utf8"),
	);

const NEXT_DATA = /<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/.exec(
	readFileSync(
		new URL("./fixtures/api/book-page.html", import.meta.url),
		"utf8",
	),
)?.[1] as string;

export interface Answer {
	body: string;
	headers?: Record<string, string>;
	status?: number;
	url?: string;
}
/** Answers one path; `call` counts the earlier calls to it. */
export type Site = (path: string, call: number) => Answer;
/** Answers one API operation; `call` counts the earlier calls to it. */
export type Api = (
	op: string,
	variables: { pagination: { after?: string } },
	call: number,
) => Answer;

export const CHALLENGE: Answer = {
	body: "",
	headers: { "x-amzn-waf-action": "challenge" },
	status: 202,
};

// ─── The website ─────────────────────────────────────────────────────────

const LIBRARY_PAGES: Record<string, string> = {
	"1": htmlFixture("library-page-1.html"),
	"2": htmlFixture("library-page-2.html"),
};
export const NOTES_PAGES: Record<string, string> = {
	"80000001": htmlFixture("notes-book-1.html"),
	"80000099": htmlFixture("notes-book-2.html"),
};

export const parameter = (path: string, name: string): string | null =>
	new URL(path, ORIGIN).searchParams.get(name);
/** The book id of a notes page path, `/notes/<book>-<slug>/<member>-<slug>`. */
export const notesBookOf = (path: string): string =>
	/^\/notes\/(\d+)[^/]*\/\d+/.exec(path)?.[1] ?? "";

const PAGES = {
	home: () => ({
		body: htmlFixture("library-sidebar.html"),
		url: `${ORIGIN}/review/list/${USER_ID}-synthetic-reader`,
	}),
	library: (path) => ({
		body:
			LIBRARY_PAGES[parameter(path, "page") ?? ""] ??
			htmlFixture("library-no-rows.html"),
	}),
	notes: (path) => {
		const body = NOTES_PAGES[notesBookOf(path)];
		return body ? { body } : { body: "not found", status: 404 };
	},
	notesList: () => ({ body: JSON.stringify(apiFixture("notes-list.json")) }),
	profile: () => ({ body: htmlFixture("profile.html") }),
	settings: () => ({ body: htmlFixture("settings.html") }),
} satisfies Record<string, Site>;
export type Pages = Record<keyof typeof PAGES, Site>;
export const PAGE: Pages = PAGES;

function pageOf(path: string): keyof Pages | null {
	const { pathname } = new URL(path, ORIGIN);
	if (pathname === "/review/list") return "home";
	if (pathname === `/review/list/${USER_ID}`) return "library";
	if (pathname === `/user/show/${USER_ID}`) return "profile";
	if (pathname === "/user/edit") return "settings";
	if (pathname === `/notes/${USER_ID}/load_more`) return "notesList";
	return notesBookOf(pathname) ? "notes" : null;
}

export const signedOut: Site = () => ({
	body: htmlFixture("signin.html"),
	url: `${ORIGIN}/user/sign_in?returnurl=%2Freview%2Flist`,
});

// ─── The book API ────────────────────────────────────────────────────────

/** The one list inside an API answer, for a test to edit. */
export const listIn = (body: Json): Json =>
	Object.values(body.data as Record<string, unknown>)[0];

/** The fixture API, with the list in each answer changed by `edit[op]`. */
export function fixtureApi(
	edit: Partial<Record<string, (list: Json) => void>> = {},
): Api {
	const files: Record<string, string> = {
		GoodreadsShelves: "shelves.json",
		GoodreadsShelvings: "shelvings.json",
		GoodreadsTags: "tags.json",
	};
	return (op) => {
		const body = apiFixture(files[op] as string);
		edit[op]?.(listIn(body));
		return { body: JSON.stringify(body) };
	};
}

/** The fixture API with one book's shelving changed. */
export const apiWithBook = (bookId: number, edit: (node: Json) => void): Api =>
	fixtureApi({
		GoodreadsShelvings: (list) => {
			edit(
				list.edges.find((edge: Json) => edge.node.book.legacyId === bookId)
					.node,
			);
		},
	});

/** The text of a book page's `__NEXT_DATA__`, with its pageProps changed. */
export function nextData(edit: (pageProps: Json) => void = () => {}): string {
	const data = JSON.parse(NEXT_DATA);
	edit(data.props.pageProps);
	return JSON.stringify(data);
}

/** `nextData` with a token for `userId` that ends at `exp` (epoch seconds). */
export const nextDataFor = (userId: string, exp = 4_102_444_800): string =>
	nextData((props) => {
		const part = (value: unknown) =>
			Buffer.from(JSON.stringify(value)).toString("base64url");
		props.jwtToken = `${part({ alg: "none" })}.${part({ exp, user_id: Number(userId) })}.c2ln`;
	});

// ─── A library of any size ───────────────────────────────────────────────

const SHELF_NAMES = ["read", "currently-reading", "to-read"];

/**
 * Entry `n` of an invented library, the newest first. It is of book `n`; the
 * entry `n + 0.5` is a second one of the same book, with its own review id.
 */
const bookIds = (n: number) => ({
	bookId: String(70_000_000 + Math.floor(n)),
	reviewId: String(95_000_000 + (Number.isInteger(n) ? n : 1_000_000 + Math.floor(n))),
	shelf: SHELF_NAMES[Math.floor(n) % 3] as string,
});

const libraryRow = (n: number): string => {
	const { bookId, reviewId, shelf } = bookIds(n);
	return `<tr id="review_${reviewId}" class="bookalike review">
<td class="field title"><div class="value"><a href="/book/show/${bookId}">Invented Book ${Math.floor(n)}</a></div></td>
<td class="field rating"><div class="value"><div class="stars" data-rating="${Math.floor(n) % 6}.0"></div></div></td>
<td class="field shelves"><div class="value"><a class="shelfLink" href="/review/list/${USER_ID}?shelf=${shelf}">${shelf}</a></div></td>
<td class="field date_added"><div class="value"><span title="January 1, 2001">Jan 01, 2001</span></div></td></tr>`;
};

/** A site and API that both hold exactly the books numbered in `books`. */
export function invent(books: readonly number[]): {
	api: Api;
	pages: Partial<Pages>;
} {
	return {
		api: (op, { pagination }) => {
			if (op !== "GoodreadsShelvings")
				return fixtureApi()(op, { pagination }, 0);
			const start = Number(pagination.after ?? 0);
			const end = start + 100;
			const edges = books.slice(start, end).map((n) => {
				const { bookId, shelf } = bookIds(n);
				return {
					node: {
						book: { legacyId: Number(bookId) },
						createdAt: 1_000_000_000_000 + (Number.isInteger(n) ? n : 1_000_000 + Math.floor(n)),
						review: Math.floor(n) % 6 === 0 ? null : { rating: Math.floor(n) % 6 },
						shelf: { name: shelf },
						taggings: [],
					},
				};
			});
			const more = end < books.length;
			return {
				body: JSON.stringify({
					data: {
						getUserShelvings: {
							edges,
							pageInfo: {
								hasNextPage: more,
								nextPageToken: more ? String(end) : null,
							},
							totalCount: books.length,
						},
					},
				}),
			};
		},
		pages: {
			library: (path) => {
				const end = Number(parameter(path, "page")) * 100;
				const next = '<a class="next_page" href="#">next</a>';
				return {
					body: `<html><body><div id="reviewPagination">${end < books.length ? next : ""}</div>
<table><tbody id="booksBody">${books
						.slice(end - 100, end)
						.map(libraryRow)
						.join("")}</tbody></table></body></html>`,
				};
			},
		},
	};
}

// ─── A run ───────────────────────────────────────────────────────────────

export const ALL_STREAMS = {
	account_profile: {},
	books: {},
	highlights: {},
	shelves: {},
	usage_summary: {},
};

export interface ReadOptions {
	api?: Api;
	/** The `__NEXT_DATA__` text of a book page, or null for none. */
	bookPage?: (visit: number) => string | null;
	/** Items an earlier run did not read, as the server lists them. */
	detailGaps?: GoodreadsCollectContext["detailGaps"];
	/** What the desktop host sets; a phone sets no mode and takes no deletions. */
	mode?: "full_refresh" | "incremental" | "phone";
	/** Called when the browser opens a page. */
	onVisit?: (url: string) => void;
	pages?: Partial<Pages>;
	/** Also gets every message, for example a recorder of the test harness. */
	record?: (message: EmittedMessage) => Promise<void>;
	/** The host-model hooks and selection; uses the same fictional browser. */
	collectContext?: Omit<GoodreadsCollectContext, "page">;

	/** The requests this run has time for. */
	requests?: number;
	/** Replaces the whole website. */
	site?: Site;
	state?: Record<string, unknown>;
}

/** The same site and API, with `userId` signed in instead of `USER_ID`. */
export function signedInAs(
	userId: string,
	{ api, pages = {} }: Pick<ReadOptions, "api" | "pages"> = {},
): ReadOptions {
	return {
		...(api ? { api } : {}),
		bookPage: () => nextDataFor(userId),
		site: (asked, call) => {
			const path = asked.replaceAll(userId, USER_ID);
			const page = pageOf(path);
			if (!page) return { body: "not found", status: 404 };
			const answer: Answer = (pages[page] ?? PAGES[page])(path, call);
			return {
				...answer,
				body: answer.body.replaceAll(USER_ID, userId),
				...(answer.url ? { url: answer.url.replaceAll(USER_ID, userId) } : {}),
			};
		},
	};
}

type Of<T extends EmittedMessage["type"]> = Extract<
	EmittedMessage,
	{ type: T }
>;

export interface Read {
	/** Each DETAIL_COVERAGE, as stream -> [considered, covered]. */
	coverage: Record<string, unknown>;
	/** Ids deleted from a stream. */
	deleted: (stream: string) => string[];
	/** Streams reported as failed, with the message. */
	failures: { message: string; stream: string }[];
	/** Each DETAIL_GAP: one item that was not read, which the server stores. */
	gaps: Of<"DETAIL_GAP">[];
	http: GoodreadsHttp;
	messages: EmittedMessage[];
	/** API operations, in order. */
	operations: string[];
	/** Waits before a request (ms), in order. */
	paces: number[];
	/** Paths fetched, in order. */
	paths: string[];
	records: (stream: string) => Json[];
	/** Waits before a retry (ms), in order. */
	retries: number[];
	/** Each SKIP_RESULT, as [stream, reason]. */
	skipped: (string | undefined)[][];
	/** Why a stream ended early with its place saved; it then has a shortfall. */
	endedEarly: (stream: string) => string | undefined;
	skips: Of<"SKIP_RESULT">[];
	/** The saved state after this run: what it began with, then each STATE. */
	state: Record<string, Json>;
	/** Pages the browser opened, in order. */
	visits: string[];
	/** Streams that claim to be whole, so a host may replace what it has. */
	whole: string[];
}

/** Run the connector once. */
export async function readGoodreads(
	requested: Record<string, Partial<StreamScope>>,
	{
		api = fixtureApi(),
		bookPage = () => NEXT_DATA,
		detailGaps = [],
		mode = "incremental",
		onVisit,
		pages = {},
		record,
		collectContext,
		requests = Number.POSITIVE_INFINITY,
		site,
		state = {},
	}: ReadOptions = {},
): Promise<Read> {
	const messages: EmittedMessage[] = [];
	const failures: Read["failures"] = [];
	const operations: string[] = [];
	const paths: string[] = [];
	const visits: string[] = [];
	const calls = new Map<string, number>();
	const callsBefore = (name: string): number => {
		const before = calls.get(name) ?? 0;
		calls.set(name, before + 1);
		return before;
	};
	const answerPath: Site = (path, call) => {
		const page = pageOf(path);
		return page
			? (pages[page] ?? PAGES[page])(path, call)
			: { body: "not found", status: 404 };
	};
	const fakeFetch = async (path: string, init?: RequestInit) => {
		let answer: Answer;
		if (path === GRAPHQL_URL) {
			const { query, variables } = JSON.parse(String(init?.body));
			const op = /^query (\w+)/.exec(query)?.[1] as string;
			operations.push(op);
			answer = api(op, variables, callsBefore(op));
		} else {
			paths.push(path);
			answer = (site ?? answerPath)(path, callsBefore(path));
		}
		return {
			headers: new Headers(answer.headers),
			status: answer.status ?? 200,
			text: async () => answer.body,
			url: answer.url ?? new URL(path, ORIGIN).toString(),
		};
	};

	const emit = async (message: EmittedMessage): Promise<void> => {
		// A copy, as the wire makes: the connector may go on changing its own.
		messages.push(structuredClone(message));
		await record?.(message);
	};
	const scopes = new Map(
		Object.entries(requested).map(([name, scope]) => [
			name,
			{ name, ...scope } as StreamScope,
		]),
	);
	const phone = mode === "phone";
	const ctx: GoodreadsCollectContext = {
		...(phone ? {} : { collectionMode: mode }),
		detailGaps,
		emit,
		// The server says which items it stores; a phone stores none.
		itemNotRead: (item) =>
			emit(
				itemNotRead(item, storedGapReasons(phone ? {} : { detail_gaps: [] })),
			),
		emitRecord: makeEmitRecord({
			emit,
			emittedAt: "2030-01-01T00:00:00.000Z",
			isTombstone: phone ? undefined : CONNECTOR_CONFIG.isTombstone,
			requested: scopes,
			timeRangeFieldFor: consentTimeFieldResolver("goodreads"),
			validateRecord,
		}).emit,
		page: {
			evaluate: ((fn: (arg: unknown) => unknown, arg: unknown) => {
				const text = visits.length === 0 ? null : bookPage(visits.length - 1);
				return inPage({ fetch: fakeFetch, nextData: text }, () => fn(arg));
			}) as unknown as GoodreadsCollectContext["page"]["evaluate"],
			goto: (async (url: string) => {
				visits.push(url);
				onVisit?.(url);
				return null;
			}) as unknown as GoodreadsCollectContext["page"]["goto"],
		},
		progress: (message, extra) =>
			emit({ type: "PROGRESS", message, ...extra } as EmittedMessage),
		reportStreamFailure: async (stream, message, options) => {
			// Every stop in every test: the SKIP_RESULT just before says who acts
			// next, and agrees with the failure on whether to retry.
			const skip = messages.at(-1) as Of<"SKIP_RESULT">;
			assert.equal(skip.type, "SKIP_RESULT");
			assert.equal(skip.stream, stream);
			assert.deepEqual(skip.recovery_hint, options?.recoveryHint);
			assert.equal(skip.recovery_hint?.retryable, options?.retryable);
			failures.push({ message, stream });
		},
		requested: scopes,
		state: structuredClone(state),
	};

	let nowMs = 0;
	const paces: number[] = [];
	const retries: number[] = [];
	const wait = (log: number[]) => (ms: number) => {
		log.push(ms);
		nowMs += ms;
	};
	const http = createGoodreadsHttp({
		now: () => nowMs,
		random: () => 0.5,
		retrySleep: wait(retries),
		sleep: wait(paces),
	});
	if (collectContext) Object.assign(ctx, collectContext, { page: ctx.page });
	await collect(ctx, http, {
		shouldStop: () =>
			paths.length + operations.length + visits.length >= requests,
	});

	const of = <T extends EmittedMessage["type"]>(type: T): Of<T>[] =>
		messages.filter((message): message is Of<T> => message.type === type);
	const skips = of("SKIP_RESULT");
	return {
		coverage: Object.fromEntries(
			of("DETAIL_COVERAGE").map((m) => [m.stream, [m.considered, m.covered]]),
		),
		deleted: (stream) =>
			of("RECORD")
				.filter((m) => m.stream === stream && m.op === "delete")
				.map((m) => String(m.key)),
		failures,
		gaps: of("DETAIL_GAP"),
		http,
		messages,
		operations,
		paces,
		paths,
		records: (stream) =>
			of("RECORD")
				.filter((m) => m.stream === stream && m.op !== "delete")
				.map((m) => m.data),
		retries,
		skipped: skips.map((skip) => [skip.stream, skip.reason]),
		endedEarly: (stream) => {
			const at = messages.findIndex(
				(message) =>
					message.type === "DETAIL_COVERAGE" &&
					message.stream === stream &&
					(message.considered ?? 0) > (message.covered ?? 0),
			);
			const line = messages[at - 1];
			return line?.type === "PROGRESS" ? line.message : undefined;
		},
		skips,
		state: {
			...state,
			...Object.fromEntries(of("STATE").map((m) => [m.stream, m.cursor])),
		},
		visits,
		whole: of("DETAIL_COVERAGE")
			.filter((m) => "whole_stream" in m)
			.map((m) => m.stream),
	};
}

/**
 * Run one of the connector's in-page functions with the globals a page on
 * `origin` has. `nextData` is the text of its `__NEXT_DATA__` script.
 */
export async function inPage<T>(
	{
		fetch,
		nextData: text = null,
		origin = ORIGIN,
	}: { fetch: unknown; nextData?: string | null; origin?: string },
	fn: () => T,
): Promise<Awaited<T>> {
	const globals: Record<string, unknown> = {
		document: {
			getElementById: (id: string) =>
				id === "__NEXT_DATA__" && text !== null ? { textContent: text } : null,
		},
		fetch,
		location: { origin },
	};
	const saved = Object.keys(globals).map(
		(name) =>
			[name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
	);
	for (const [name, value] of Object.entries(globals)) {
		Object.defineProperty(globalThis, name, { configurable: true, value });
	}
	try {
		return await fn();
	} finally {
		for (const [name, descriptor] of saved) {
			if (descriptor) Object.defineProperty(globalThis, name, descriptor);
			else Reflect.deleteProperty(globalThis, name);
		}
	}
}

/**
 * The state DataConnect hands to the next run. It saves a stream's new
 * position only when no notice in the run says that something is missing. A
 * notice with a `continuation` does not say that: the rest comes next.
 */
export const savedByServer = (
	before: Record<string, Json>,
	run: Read,
): Record<string, Json> => {
	const held = new Set([
		...run.failures.map((failure) => failure.stream),
		...run.skips
			.filter((skip) => skip.continuation === undefined)
			.map((skip) => skip.stream),
	]);
	return Object.fromEntries(
		Object.entries(run.state).flatMap(([stream, cursor]) => {
			const kept = held.has(stream) ? before[stream] : cursor;
			return kept === undefined ? [] : [[stream, kept]];
		}),
	);
};
