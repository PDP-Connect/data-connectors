// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import {
	consentTimeFieldResolver,
	type DetailGapStartEntry,
	type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { skipPoliteDelays } from "../../packages/polyfill-connectors/src/test-harness.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { assertPlaceMoves } from "../_conformance/host-model/moves-on.ts";
import { assertSyncs, type KnownFault, runOnce, runSyncs, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { type Answer, apiFixture, CHALLENGE, invent, NOTES_PAGES, notesBookOf, readGoodreads, USER_ID, type Pages } from "./fake-goodreads.ts";
import { CONNECTOR_CONFIG } from "./index.ts";
import { validateRecord } from "./schemas.ts";

after(skipPoliteDelays());

const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
const BOOK_TEMPLATE = NOTES_PAGES["80000099"]!;
const STREAMS = ["books", "shelves", "highlights"] as const;
const date = (n: number) => new Date(1_000_000_000_000 + n).toISOString();
const bookId = (n: number) => String(70_000_000 + n);
const reviewId = (n: number) => String(95_000_000 + n);
const highlightId = (n: number) => `${bookId(n)}:QVNZTlRISEwwMDk5`;
const otherHighlightId = (n: number) => `${bookId(n)}:QVNZTlRISEwwMDk4`;
const noteId = "QVNZTlRITk9URTE";
type Fault = "page" | "shelf" | "stop";
type Step = { change?: number | undefined; since?: string | undefined; until?: string | undefined; fault?: Fault | undefined; permanent?: boolean | undefined };

function random(seed: number) {
	let state = seed >>> 0;
	return (n: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return Math.floor((state / 0x100000000) * n);
	};
}

function stepsFor(seed: number): Step[] {
	const rng = random(seed);
	const faults: Fault[] = ["page", "shelf", "stop"];
	const steps: Step[] = [{}];
	for (let i = 0; i < 3; i++) {
		const kind = rng(4);
		steps.push({
			change: i + 1, fault: faults.splice(rng(faults.length), 1)[0]!,
			...(kind & 1 ? { since: date(5 + rng(8)) } : {}),
			...(kind & 2 ? { until: date(17 + rng(10)) } : {}),
		});
	}
	return [...steps, {}, {}];
}

type Source = { books: number[]; notes: Map<number, number>; revision: number };
function initial(): Source {
	return { books: [14, 13, 12, 11, 10], notes: new Map([[10, 0], [11, 0], [12, 0], [13, 0]]), revision: 0 };
}
function change(source: Source, n: number) {
	source.books.unshift(100 + n);
	source.books.push(n); // late older entry
	source.notes.set(100 + n, 0);
	source.notes.set(10, n);
	source.revision = n;
}

function fake(source: Source, step: Step) {
	const site = invent(source.books);
	// The print and API listings differ in exactly one run. No absent row can
	// be inferred to have been removed from the user's underlying collection.
	const print = step.fault === "shelf"
		? invent(source.books.filter((n) => n !== source.books[0])).pages.library!
		: site.pages.library!;
	let failed = false;
	const visits: string[] = [];
	const pages: Partial<Pages> = {
		...site.pages,
		library: (path, call) => {
			const answer = print(path, call);
			if (step.fault === "shelf") failed = true;
			return { ...answer, body: answer.body.replace(">Invented Book 10<", `>Revised Book 10/${source.revision}<`) };
		},
		notesList: () => {
			const fixture = apiFixture("notes-list.json").annotated_books_collection[1];
			return { body: JSON.stringify({
				annotated_books_collection: [...source.notes.keys()].map((n) => ({
					...fixture,
					readingNotesUrl: `/notes/${bookId(n)}-invented/${USER_ID}-synthetic-reader`,
				})),
				next_token: null,
			}) };
		},
		notes: (path) => {
			const id = notesBookOf(path);
			visits.push(id);
			if (id === bookId(11) && (step.permanent || step.fault === "page")) {
				failed = true;
				return { body: "<html></html>" };
			}
			const n = Number(id) - 70_000_000;
			const rev = source.notes.get(n)!;
			let body = BOOK_TEMPLATE.replaceAll("80000099", id);
			if (rev > 0) body = body
				.replace('QVNZTlRISEwwMDk5%7C-0-%7C" data-book-id="' + id + '" data-has-note="false"',
					'QVNZTlRISEwwMDk5%7C-0-%7C' + noteId + '" data-book-id="' + id + '" data-has-note="true"')
				.replace('contenteditable="" tabindex="0"></div>', `contenteditable="" tabindex="0">Synthetic note revision ${rev}</div>`);
			return { body };
		},
	};
	return { ...site, pages, failed: () => failed, visits };
}

function checkCurrent(source: Source, stored: Map<string, Map<string, RecordData>>, permanent: boolean, onlyHighlights: boolean) {
	if (!onlyHighlights) {
	const books = stored.get("books")!;
	assert.equal(books.size, source.books.length);
	for (const n of source.books) {
		const row = books.get(reviewId(n))!;
		assert.equal(row?.book_id, bookId(n));
		assert.equal(row?.title, n === 10 ? `Revised Book 10/${source.revision}` : `Invented Book ${n}`);
		assert.equal(row?.added_at, date(n));
		assert.equal(row?.rating, n % 6 || null);
	}
	}
	const highlights = stored.get("highlights")!;
	for (const [n, revision] of source.notes) {
		if (permanent && n === 11) continue; // no readable observation is promised
		assert.ok(highlights.has(highlightId(n)));
		assert.ok(highlights.has(otherHighlightId(n)));
		assert.equal(highlights.get(highlightId(n))?.note_text, revision > 0 ? `Synthetic note revision ${revision}` : null);
	}
	if (!permanent) assert.equal(highlights.size, source.notes.size * 2);
	for (const key of highlights.keys()) assert.ok([...source.notes.keys()].some((n) => key === highlightId(n) || key === otherHighlightId(n)));
	if (onlyHighlights) return;
	const shelves = stored.get("shelves")!;
	for (const [i, name] of ["read", "currently-reading", "to-read"].entries()) {
		assert.equal(shelves.get(name)?.book_count, source.books.filter((n) => n % 3 === i).length);
	}
}

async function journey(host: Host, steps: readonly Step[], onlyHighlights = false) {
	const source = initial();
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	const stored = new Map(STREAMS.map((name) => [name, new Map<string, RecordData>()]));
	for (const step of steps) {
		if (step.change !== undefined) change(source, step.change);
		const site = fake(source, step);
		const range = step.since || step.until ? { time_range: {
			...(step.since ? { since: step.since } : {}),
			...(step.until ? { until: step.until } : {}),
		} } : {};
		const requested = { books: range, shelves: {}, highlights: {} };
		const streams = onlyHighlights ? (["highlights"] as const) : STREAMS;
		const run = await runOnce({
			host, manifest: MANIFEST, streams: streams.map((name) => ({ name, ...requested[name] })),
			validateRecord, isTombstone: CONNECTOR_CONFIG.isTombstone,
			timeRangeFieldFor: consentTimeFieldResolver("goodreads"),
			collect: async (ctx) => {
				await readGoodreads(onlyHighlights ? { highlights: {} } : requested, {
					...site,
					mode: host.name === "phone" ? "phone" : "incremental",
					collectContext: ctx,
					requests: step.fault === "stop" ? (onlyHighlights ? 3 : 7) : Number.POSITIVE_INFINITY,
				});
			},
		}, kept);
		if (step.fault === "page" || step.fault === "shelf") assert.ok(site.failed(), "fixture fault must actually occur");
		if (step.fault === "stop") {
			assert.ok(run.messages.some((m) => m.type === "SKIP_RESULT" && m.reason === "goodreads_read_deferred"), "planned budget cut must actually occur");
			if (onlyHighlights) {
				const state = run.messages.find((m) => m.type === "STATE" && m.stream === "highlights");
				assert.ok(state && state.type === "STATE");
				const cursor = state.cursor as { resume?: { at?: { done?: Record<string, number> } } };
				assert.equal(cursor.resume?.at?.done?.[bookId(10)], 2, "first healthy book was saved before cut");
			}
		}
		if (!step.fault && !step.permanent) assert.equal(run.done.status, "succeeded", run.error ?? "");
		const decision = host.decide(run);
		if (decision.rows) for (const name of decision.replaced) stored.get(name as typeof STREAMS[number])?.clear();
		const offered = new Set<string>();
		for (const msg of run.messages) {
			if (msg.type === "RECORD" && decision.rows) {
				const key = String(msg.key);
				const signature = JSON.stringify([msg.stream, key]);
				assert.ok(!offered.has(signature), `duplicate key in one sync: ${signature}`);
				offered.add(signature);
				if (msg.op === "delete") stored.get(msg.stream as typeof STREAMS[number])!.delete(key);
				else stored.get(msg.stream as typeof STREAMS[number])!.set(key, msg.data);
			}
			if (msg.type === "STATE" && decision.positions.includes(msg.stream)) kept.positions[msg.stream] = msg.cursor;
			if (msg.type === "DETAIL_GAP_RECOVERED") kept.gaps.delete(msg.gap_id);
			if (msg.type === "DETAIL_GAP" && (msg as { retryable?: boolean }).retryable !== false) {
				const key = JSON.stringify([msg.stream, msg.record_key]);
				kept.gaps.set(key, { ...msg, gap_id: key } as DetailGapStartEntry);
			}
		}
		if (step === steps.at(-1)) checkCurrent(source, stored, Boolean(step.permanent), onlyHighlights);
	}
}

async function shortest(host: Host, steps: Step[]): Promise<Step[]> {
	const prefix = steps.slice(0, -2);
	const subsets = Array.from({ length: 1 << prefix.length }, (_, bits) => prefix.filter((_, i) => bits & (1 << i)))
		.sort((a, b) => a.length - b.length);
	for (const subset of subsets) {
		const trial = [...subset, ...steps.slice(-2)];
		try { await journey(host, trial); } catch { return trial; }
	}
	return steps;
}

test("200 seeded Goodreads journeys converge on current books, shelves and highlights", { timeout: 60_000 }, async () => {
	for (let i = 0; i < 200; i++) {
		const seed = 0x474000 + i;
		const host = HOSTS[i % HOSTS.length]!;
		const steps = stepsFor(seed);
		try { await journey(host, steps); } catch (error) {
			const minimal = await shortest(host, steps);
			assert.fail(`seed ${seed} ${host.name}: ${String(error)}; shortest failing sync series ${JSON.stringify(minimal)}`);
		}
	}
});

test("a persistently unreadable notes page does not stop changed notes beside it", async () => {
	for (const host of HOSTS) await journey(host, [
		{ fault: "stop", permanent: true },
		{ change: 1, permanent: true },
		{ change: 2, permanent: true },
		{ permanent: true },
	], true);
});

test("more books arrive while a shelf's printed pages are resumed", async () => {
	for (const host of HOSTS) {
		const initialBooks = Array.from({ length: 105 }, (_, i) => 114 - i);
		const stored = new Map<string, RecordData>();
		const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
		let current = initialBooks;
		for (let i = 0; i < 3; i++) {
			if (i === 1) current = [200, ...initialBooks, 1];
			const site = invent(current);
			const original = site.pages.library!;
			const run = await runOnce({
				host, manifest: MANIFEST, streams: ["books"],
				validateRecord, isTombstone: CONNECTOR_CONFIG.isTombstone,
				timeRangeFieldFor: consentTimeFieldResolver("goodreads"),
				collect: async (ctx) => {
					await readGoodreads({ books: {} }, {
						...site,
						mode: host.name === "phone" ? "phone" : "incremental",
						collectContext: ctx,
						requests: i === 0 ? 5 : Number.POSITIVE_INFINITY,
						pages: {
							...site.pages,
							library: (path, call) => {
								const answer = original(path, call);
								return { ...answer, body: i === 0 ? answer.body : answer.body.replace(">Invented Book 114<", ">Revised Book 114<") };
							},
						},
					});
				},
			}, kept);
			if (i === 0) assert.ok(run.messages.some((m) => m.type === "SKIP_RESULT" && m.reason === "goodreads_read_deferred"));
			const decision = host.decide(run);
			if (decision.rows && decision.replaced.includes("books")) stored.clear();
			for (const message of run.messages) {
				if (message.type === "RECORD" && message.stream === "books" && decision.rows) {
					if (message.op === "delete") stored.delete(String(message.key));
					else stored.set(String(message.key), message.data);
				}
				if (message.type === "STATE" && decision.positions.includes(message.stream)) kept.positions[message.stream] = message.cursor;
			}
		}
		assert.equal(stored.size, current.length);
		for (const n of current) assert.equal(stored.get(reviewId(n))?.book_id, bookId(n));
		assert.equal(stored.get(reviewId(114))?.title, "Revised Book 114");
	}
});

// Every sync meets the same trouble again. The place must still move, so that
// what lies behind the trouble is read in the end.
const MANY = Array.from({ length: 450 }, (_, i) => 450 - i);
const NOTED = Array.from({ length: 9 }, (_, i) => 10 + i);
const TROUBLE: Record<string, Answer> = {
	"an outage": { body: "busy", status: 503 },
	"a slow-down": { body: "slow down", status: 429 },
	"an account check": CHALLENGE,
};
/** The site gives `answer` from request `n` on. */
const from = (n: number, answer: Answer, page: Pages["library"]): Pages["library"] => {
	let asked = 0;
	return (path, call) => (++asked >= n ? answer : page(path, call));
};
/** The desktop app from before December does not read the counts of a stop. */
const oldDesktop = (stream: string, host: Host): KnownFault[] => host.name === "desktop"
	? [{ check: "false_complete", stream, why: "it shows the stream as complete until the next syncs have read the rest" }]
	: [];
const movesOn = (stream: "books" | "highlights", rows: string[], options: () => Parameters<typeof readGoodreads>[1], host: Host) =>
	runSyncs({
		host, manifest: MANIFEST, streams: [stream], validateRecord,
		isTombstone: CONNECTOR_CONFIG.isTombstone,
		rows: () => ({ [stream]: rows }),
		collect: async (ctx) => {
			await readGoodreads({ [stream]: {} }, {
				...options(),
				mode: host.name === "phone" ? "phone" : "incremental",
				collectContext: ctx,
			});
		},
	});

for (const [label, answer] of Object.entries(TROUBLE)) {
	test(`${label} at the third page of every sync does not stop the library`, async () => {
		const site = invent(MANY);
		for (const host of HOSTS) assertSyncs(await movesOn("books", MANY.map(reviewId), () => ({
			...site, pages: { ...site.pages, library: from(3, answer, site.pages.library!) },
		}), host), oldDesktop("books", host));
	});
	test(`${label} at the third notes page of every sync does not stop the highlights`, async () => {
		const source = { ...initial(), notes: new Map(NOTED.map((n) => [n, 0])) };
		for (const host of HOSTS) assertSyncs(await movesOn("highlights",
			NOTED.flatMap((n) => [highlightId(n), otherHighlightId(n)]), () => {
				const site = fake(source, {});
				return { ...site, pages: { ...site.pages, notes: from(3, answer, site.pages.notes!) } };
			}, host), oldDesktop("highlights", host));
	});
}

test("a refused book and dates that move do not cost the place of a long library", async () => {
	const site = invent(MANY);
	const api: typeof site.api = (op, call, visit) => {
		const answer = site.api(op, call, visit);
		if (op !== "GoodreadsShelvings") return answer;
		const body = JSON.parse(answer.body);
		for (const { node } of body.data.getUserShelvings.edges)
			if (node.book.legacyId === Number(bookId(449))) node.book.details = { publisher: "x".repeat(2001) };
		return { ...answer, body: JSON.stringify(body) };
	};
	// The desktop app from before December drops the place at every planned pause.
	for (const host of HOSTS.filter(({ name }) => name !== "desktop")) await assertPlaceMoves({
		host, manifest: MANIFEST, validateRecord, isTombstone: CONNECTOR_CONFIG.isTombstone,
		timeRangeFieldFor: consentTimeFieldResolver("goodreads"),
		stream: { name: "books", time_range: { since: date(2), until: date(450) } },
		refused: reviewId(449), older: reviewId(1), newer: reviewId(450),
		wanted: () => MANY.filter((n) => n !== 449 && n !== 1 && n !== 450).map(reviewId),
		collect: async (ctx) => {
			await readGoodreads({ books: ctx.requested.get("books") ?? {} }, {
				...site, api, requests: 9, collectContext: ctx,
				mode: host.name === "phone" ? "phone" : "incremental",
			});
		},
	});
});
