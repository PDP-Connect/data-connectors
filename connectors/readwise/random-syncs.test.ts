// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
	consentTimeFieldResolver,
	type DetailGapStartEntry,
	type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { collectReadwise } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const MANIFEST = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")) as SyncPlan["manifest"];
const STREAMS = ["books", "highlights"] as const;
const BASE = Date.parse("2026-01-10T12:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
type ReadPage = NonNullable<Parameters<typeof collectReadwise>[1]>;
type Book = Awaited<ReturnType<ReadPage>>["results"][number];
type Highlight = Book["highlights"][number];
type Item = { highlight: Highlight; changed: number };
type SourceBook = { title: string; changed: number; highlights: Map<number, Item> };
type Step = { mutate?: number | undefined; fault?: "page" | "stop" | undefined; streaming?: boolean | undefined; full?: boolean | undefined; boundary?: boolean | undefined };
function random(seed: number) {
	let state = seed >>> 0;
	return (n: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return (state >>> 16) % n;
	};
}

/** Synthetic export contract: strict updatedAfter, changed books with changed
 * highlights, explicit tombstones, two books per page. No actual fetch. */
class Library {
	readonly books = new Map<number, SourceBook>();
	put(bookId: number, id: number, changed: number, text: string, deleted = false, late = false) {
		const book = this.books.get(bookId) ?? { title: `Fixture book ${bookId}`, changed, highlights: new Map<number, Item>() };
		book.changed = Math.max(book.changed, changed);
		book.highlights.set(id, {
			changed,
			highlight: { id, text, note: `Fixture note ${text}`, is_deleted: deleted,
				highlighted_at: iso(late ? BASE - 100 * 86400_000 : changed), updated_at: iso(changed) },
		});
		this.books.set(bookId, book);
	}
	read(step: Step) {
		let pages = 0;
		const bounds: (string | null)[] = [];
		const readPage: ReadPage = async (_fixture, cursor, updatedAfter, onBook, ids) => {
			pages += 1;
			// A renamed book is asked for by id, with all its highlights.
			if (ids) assert.equal(updatedAfter, null);
			else bounds.push(updatedAfter);
			const after = updatedAfter === null ? -Infinity : Date.parse(updatedAfter);
			const from = Number(cursor ?? 0);
			const found = [...this.books.entries()].filter(([id, b]) => b.changed > after && (ids?.includes(String(id)) ?? true));
			const results: Book[] = found.slice(from, from + 2).map(([id, b]) => ({
				user_book_id: id, title: b.title,
				highlights: [...b.highlights.values()].filter(h => h.changed > after).map(h => structuredClone(h.highlight)),
			}));
			const nextPageCursor = from + 2 < found.length ? String(from + 2) : null;
			if (step.fault === "page" && pages === 2) {
				if (step.streaming && onBook && results[0]) await onBook(results[0]);
				throw new Error("synthetic export page interrupted");
			}
			if (step.streaming && onBook) {
				for (const book of results) await onBook(book);
				return { results: [], nextPageCursor };
			}
			return { results, nextPageCursor };
		};
		return { readPage, bounds, pages: () => pages };
	}
}

async function journey(host: Host, steps: readonly Step[]): Promise<void> {
	const library = new Library();
	for (let i = 1; i <= 5; i++) {
		library.put(i, i * 100, BASE - 86400_000, `Initial highlight ${i}`);
		library.put(i, i * 100 + 1, BASE - 86400_000, `Initial companion ${i}`);
	}
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	const stored = new Map<string, Map<string, RecordData>>([
		["books", new Map()], ["highlights", new Map()],
	]);
	for (const [serial, step] of steps.entries()) {
		const runAt = BASE + serial * 600_000;
		if (step.mutate !== undefined) {
			const n = step.mutate;
			const changed = runAt - 60_000;
			// Same-second changes on different pages, plus a late-created highlight,
			// an edit to a previously read highlight and an explicit deletion.
			library.put(1, 100, changed, `Edited highlight ${n}`);
			library.put(2, 201, changed, "Deleted companion", true);
			library.put(4, 400 + 10 + n, changed, `Late highlight ${n}`, false, true);
			library.put(10 + n, (10 + n) * 100, changed, `New highlight ${n}`);
			const editedBook = library.books.get(1)!;
			editedBook.title = `Edited fixture book ${n}`;
		}
		if (step.boundary) {
			// A delayed export update with timestamp exactly at the saved second,
			// not merely within the ordinary five-minute overlap.
			const saved = kept.positions.highlights as { updated_after: string };
			assert.ok(saved);
			const boundary = Date.parse(saved.updated_after);
			library.put(2, 200, boundary, "Boundary edit");
			// Put another changed book between these two in the walk so the
			// exact-boundary rows are on different pages.
			library.put(3, 300, runAt - 60_000, "Ordinary update beside boundary rows");
			library.put(5, 599, boundary, "Boundary late highlight", false, true);
		}
		const prior = structuredClone(kept.positions);
		const { readPage, pages, bounds } = library.read(step);
		let emissions = 0;
		const run = await runOnce({
			host, manifest: MANIFEST, streams: STREAMS, validateRecord,
			timeRangeFieldFor: consentTimeFieldResolver("readwise"),
			isTombstone: (_stream, data) => data.is_deleted === true,
			collect: ctx => collectReadwise({
				...ctx, emittedAt: iso(runAt),
				credentials: { READWISE_ACCESS_TOKEN: "fixture" },
				emitRecord: async (stream, data, options) => {
					if (step.fault === "stop" && ++emissions === 3) throw new Error("synthetic publication stop");
					await ctx.emitRecord(stream, data, options);
				},
			}, readPage),
		}, kept, step.full ?? false);
		const decision = host.decide(run);
		const keys = run.messages.flatMap(m => m.type === "RECORD" ? [JSON.stringify([m.stream, m.key])] : []);
		assert.equal(new Set(keys).size, keys.length, "each page walk emits each selected identity once");
		for (const stream of decision.replaced) if (decision.rows) stored.get(stream)?.clear();
		for (const m of run.messages) {
			if (m.type === "RECORD" && decision.rows) {
				const key = String(m.key);
				if (m.op === "delete") stored.get(m.stream)?.delete(key);
				else {
					assert.equal(m.data.id, key);
					stored.get(m.stream)?.set(key, m.data);
				}
			}
			if (m.type === "STATE" && decision.positions.includes(m.stream)) kept.positions[m.stream] = m.cursor;
			if (m.type === "DETAIL_GAP_RECOVERED") kept.gaps.delete(m.gap_id);
			if (m.type === "DETAIL_GAP" && (m.retryable as boolean | undefined) !== false) {
				const key = JSON.stringify([m.stream, m.record_key]);
				kept.gaps.set(key, { ...m, gap_id: key } as DetailGapStartEntry);
			}
		}
		assert.ok(bounds.every(bound => bound === bounds[0]), "one saved boundary throughout the paged walk");
		if (step.boundary) {
			const saved = prior.highlights as { updated_after: string };
			assert.equal(bounds[0], iso(Date.parse(saved.updated_after) - 1000),
				"re-read one saved second, not the whole export");
			assert.equal(pages(), 2, "exact-boundary changes span two pages");
		}
		if (step.fault) {
			if (step.fault === "page") assert.equal(pages(), 2, "the later page really failed");
			if (step.fault === "stop") assert.equal(emissions, 3, "the publication stop really fired");
			assert.equal(run.messages.some(m => m.type === "STATE"), false, "failed walk cannot advance either stream");
			assert.deepEqual(kept.positions, prior, "old positions survive failure");
		}
	}
	const books = stored.get("books")!, highlights = stored.get("highlights")!;
	assert.equal(books.size, library.books.size, "each book stored once");
	let live = 0;
	const known = new Set<string>();
	for (const [id, source] of library.books) {
		assert.equal(books.get(String(id))?.title, source.title, `newest book title ${id}`);
		for (const [key, { highlight }] of source.highlights) {
			known.add(String(key));
			if (highlight.is_deleted) {
				if (host.carriesDeletions) assert.equal(highlights.has(String(key)), false, `explicit deletion ${key}`);
				continue;
			}
			live += 1;
			const got = highlights.get(String(key));
			assert.equal(got?.text, highlight.text, `newest highlight ${key}`);
			assert.equal(got?.note, highlight.note, `newest note ${key}`);
			assert.equal(got?.updated_at, highlight.updated_at, `updated time ${key}`);
			assert.equal(got?.highlighted_at, highlight.highlighted_at, `original highlight date ${key}`);
			assert.equal(got?.book_id, String(id));
			assert.equal(got?.book_title, source.title, `newest title on highlight ${key}`);
		}
	}
	assert.ok([...highlights.keys()].every(key => known.has(key)), "no invented highlights");
	if (host.carriesDeletions) assert.equal(highlights.size, live, "every live highlight stored exactly once");
}

function stepsFor(seed: number): Step[] {
	const rng = random(seed);
	const faults: NonNullable<Step["fault"]>[] = ["page", "stop"];
	return [{ streaming: rng(2) === 1 }, ...Array.from({ length: 2 }, (_, i) => ({
		mutate: i + 1, fault: faults.splice(rng(faults.length), 1)[0]!,
		streaming: rng(2) === 1, full: rng(2) === 1,
	})), { streaming: rng(2) === 1 }, {}];
}

async function shortest(host: Host, steps: Step[]): Promise<Step[]> {
	const prefix = steps.slice(0, -2);
	for (const candidate of Array.from({ length: 1 << prefix.length }, (_, bits) =>
		prefix.filter((_, i) => bits & (1 << i))).sort((a, b) => a.length - b.length)) {
		const trial = [...candidate, {}, {}];
		try { await journey(host, trial); } catch { return trial; }
	}
	return steps;
}

test("200 seeded Readwise incremental export journeys preserve newest values across three hosts", { timeout: 60_000 }, async () => {
	for (let seed = 1; seed <= 200; seed++) {
		const host = HOSTS[(seed - 1) % HOSTS.length]!;
		const steps = stepsFor(seed);
		try { await journey(host, steps); } catch (error) {
			throw new Error(`seed ${seed} ${host.name}; shortest ${JSON.stringify(await shortest(host, steps))}`, { cause: error });
		}
	}
});
test("two updates exactly at a previously saved boundary second must not be passed over", async () => {
	for (const host of HOSTS) await journey(host, [{}, { boundary: true }, {}, {}]);
});
