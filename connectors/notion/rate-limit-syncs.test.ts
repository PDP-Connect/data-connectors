// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Notion asks for a pause in every sync, after a fixed number of requests. Each
 * host then keeps what its own rule keeps, and the next sync gets only that.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type {
	DetailGapStartEntry,
	RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { desktop, HOSTS, type Host, phone, server } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { collectNotion, type NotionIO } from "./collect.ts";
import { validateRecord } from "./schemas.ts";

const MANIFEST = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")) as SyncPlan["manifest"];
const STREAMS = ["pages", "databases"] as const;
type Stream = (typeof STREAMS)[number];
type Item = { n: number; edit: number; text: string };

const id = (n: number) => `11111111-2222-4333-8444-${n.toString(16).padStart(12, "0")}`;
const day = (n: number) => new Date(Date.UTC(2026, 0, n + 1)).toISOString();
const items = (from: number, count: number): Item[] =>
	Array.from({ length: count }, (_, i) => ({ n: from + i, edit: i + 1, text: `text ${from + i}` }));

// A sync needs two requests to list the pages, one for the text of each page,
// two to list the databases, and one for each database.
const PAGES = 7;
const DATABASES = 3;
const LISTS = 2;
/** Lists the pages and reads four of them. */
const FOUR_PAGES = LISTS + 4;
/** Reads every page; the first request for the databases is one too many. */
const ALL_PAGES = LISTS + PAGES;
/**
 * With FOUR_PAGES: four pages; three pages and no room for the databases; two
 * databases; the last database.
 */
const SYNCS = 4;

function workspace() {
	const pages = items(1, PAGES);
	const databases = items(101, DATABASES);
	/** How often the text of a page was given, by page. */
	const given = new Map<number, number>();
	/** Pages whose text cannot be read the next time. */
	const failing = new Set<number>();
	const show = ({ n, edit, text }: Item, object: string) => ({
		id: id(object === "data_source" ? n + 1000 : n),
		object,
		in_trash: false,
		created_time: day(n % 100),
		last_edited_time: day(edit),
		parent: object === "data_source" ? { type: "database_id", database_id: id(n) } : { type: "workspace", workspace: true },
		title: [{ plain_text: text }],
		...(object === "data_source" ? { properties: { [text]: { type: "number" } } } : {}),
	});
	/** Answers `requests` times in one sync, and then asks for a pause. */
	const io = (requests: number): NotionIO => {
		let used = 0;
		return {
			read: async (path, _token, init) => {
				used += 1;
				if (used > requests) throw new Error("notion_rate_limited");
				if (path === "/search") {
					const filter = init.body?.filter;
					const list = filter?.value === "page" ? pages : databases;
					const results = filter?.in_trash
						? []
						: list.toSorted((a, b) => b.edit - a.edit).map((item) => show(item, filter?.value ?? ""));
					return { results, has_more: false, next_cursor: null };
				}
				const wanted = /^\/(?:databases|blocks)\/([^/?]+)/u.exec(path)?.[1];
				const database = databases.find(({ n }) => id(n) === wanted);
				if (database) return show(database, "database");
				const page = pages.find(({ n }) => id(n) === wanted);
				assert.ok(page, `unexpected request ${path}`);
				if (failing.delete(page.n)) throw new Error("notion_http_500: made up");
				given.set(page.n, (given.get(page.n) ?? 0) + 1);
				return {
					results: [{ id: id(page.n + 2000), type: "paragraph", has_children: false, paragraph: { rich_text: [{ plain_text: page.text }] } }],
					has_more: false,
					next_cursor: null,
				};
			},
		};
	};
	return { databases, failing, given, io, pages };
}
type Workspace = ReturnType<typeof workspace>;

/** What the app has between two syncs. */
function app(host: Host, source: Workspace) {
	const gaps = new Map<string, DetailGapStartEntry>();
	const positions: Record<string, unknown> = {};
	const rows: Record<Stream, Map<string, RecordData>> = { pages: new Map(), databases: new Map() };
	const sync = async (requests: number, fullRefresh = false) => {
		const run = await runOnce(
			{
				host,
				manifest: MANIFEST,
				streams: STREAMS,
				validateRecord,
				collect: (ctx) => collectNotion({ ...ctx, credentials: { NOTION_API_TOKEN: "synthetic" } }, source.io(requests)),
			},
			{ gaps, positions },
			fullRefresh,
		);
		const decision = host.decide(run);
		if (decision.rows) for (const stream of STREAMS) if (decision.replaced.includes(stream)) rows[stream].clear();
		for (const message of run.messages) {
			if (message.type === "RECORD" && decision.rows) rows[message.stream as Stream].set(String(message.key), message.data);
			if (message.type === "STATE" && decision.positions.includes(message.stream)) positions[message.stream] = message.cursor;
			if (message.type === "DETAIL_GAP_RECOVERED") gaps.delete(message.gap_id);
			if (message.type === "DETAIL_GAP") {
				const key = JSON.stringify([message.stream, message.record_key]);
				gaps.set(key, { ...message, gap_id: key } as DetailGapStartEntry);
			}
		}
		// The desktop app from before December does not read the counts of a stop:
		// it shows the list as complete until the next syncs have read the rest.
		if (host !== desktop)
			for (const stream of STREAMS)
				if (rows[stream].size < source[stream].length)
					assert.ok(!decision.complete.includes(stream), `unfinished ${stream} are not complete`);
		return run;
	};
	return { positions, rows, sync };
}
type App = ReturnType<typeof app>;

const isCurrent = (source: Workspace, { rows }: App): boolean =>
	source.pages.every(({ n, text }) => rows.pages.get(id(n))?.title === text && rows.pages.get(id(n))?.body_text === text) &&
	source.databases.every(({ n, text }) => rows.databases.get(id(n))?.title === text);

/** Syncs until everything is there, and returns how many syncs that took. */
async function syncAll(source: Workspace, kept: App, most: number): Promise<number> {
	for (let syncs = 1; syncs <= most; syncs += 1) {
		const run = await kept.sync(FOUR_PAGES);
		assert.equal(run.done.status, "succeeded", String(run.error));
		if (isCurrent(source, kept)) return syncs;
	}
	assert.fail(`not everything came in ${most} syncs`);
}

const readOnce = (source: Workspace) =>
	assert.deepEqual([...source.given.values()], source.pages.map(() => 1), "no text is read twice");

/** The position of one list, as every version saves it. */
const placeOf = ({ positions }: App, stream: Stream) =>
	positions[stream] as { last_edited_time: string | null; delivered_edits: Record<string, string> };

/** The end of a sync: every message but the records. */
const endOf = ({ messages }: Awaited<ReturnType<App["sync"]>>) => messages.filter(({ type }) => type !== "RECORD");

for (const host of HOSTS) {
	test(`pages with their text and databases all come, on ${host.name}`, async () => {
		const source = workspace();
		assert.equal(await syncAll(source, app(host, source), SYNCS), SYNCS);
		readOnce(source);
	});

	for (const withEdits of [true, false])
		test(`they come after an update from ${withEdits ? "both fields" : "the date alone"}, on ${host.name}`, async () => {
			const source = workspace();
			const kept = app(host, source);
			// The version before: no page has its text, and no stamp matches.
			for (const stream of STREAMS) {
				for (const { n, text } of source[stream]) kept.rows[stream].set(id(n), { id: id(n), title: text });
				kept.positions[stream] = {
					last_edited_time: day(PAGES),
					...(withEdits ? { delivered_edits: Object.fromEntries(source[stream].map(({ n }) => [id(n), `before ${n}`])) } : {}),
				};
			}
			await kept.sync(FOUR_PAGES);
			const { delivered_edits, last_edited_time } = placeOf(kept, "pages");
			assert.equal(last_edited_time, day(PAGES));
			for (const n of [4, 5, 6, 7]) assert.notEqual(delivered_edits[id(n)] ?? `before ${n}`, `before ${n}`);
			for (const n of [1, 2, 3]) assert.equal(delivered_edits[id(n)], withEdits ? `before ${n}` : undefined);
			for (let syncs = 2; syncs <= SYNCS; syncs += 1) await kept.sync(FOUR_PAGES);
			assert.ok(isCurrent(source, kept));
			assert.deepEqual(Object.keys(placeOf(kept, "databases").delivered_edits).sort(), source.databases.map(({ n }) => id(n)));
			readOnce(source);
		});

	test(`a pause at the first request for the databases keeps the pages, on ${host.name}`, async () => {
		const source = workspace();
		const kept = app(host, source);
		const first = await kept.sync(ALL_PAGES);
		assert.equal(first.done.status, "succeeded", String(first.error));
		assert.equal(kept.rows.pages.size, PAGES);
		assert.equal(Object.keys(placeOf(kept, "pages").delivered_edits).length, PAGES);
		assert.deepEqual(kept.positions.databases, host === phone ? { last_edited_time: null, delivered_edits: {} } : undefined);
		assert.deepEqual(
			endOf(first).map((m) => [m.type, "stream" in m && m.stream, "reason" in m ? m.reason : null]),
			[["DETAIL_COVERAGE", "pages", null], ["STATE", "pages", null], ...(host === phone ? [["STATE", "databases", null], ["SKIP_RESULT", "databases", "notion_rate_limit_deferred"]] : [["SKIP_RESULT", "databases", "notion_rate_limited"]])],
		);
		await kept.sync(ALL_PAGES);
		assert.ok(isCurrent(source, kept));
		readOnce(source);
	});

	test(`a new page and a changed page come between two syncs, on ${host.name}`, async () => {
		const source = workspace();
		const kept = app(host, source);
		await kept.sync(FOUR_PAGES);
		source.pages.push({ n: 50, edit: 20, text: "new" });
		Object.assign(source.pages[6] ?? {}, { edit: 21, text: "changed" });
		assert.equal(await syncAll(source, kept, 3), 3);
		assert.deepEqual(source.pages.map(({ n }) => source.given.get(n)), [1, 1, 1, 1, 1, 1, 2, 1]);
	});

	test(`a page whose text failed once beside a pause is asked for again, on ${host.name}`, async () => {
		const source = workspace();
		const kept = app(host, source);
		source.failing.add(6);
		await kept.sync(FOUR_PAGES);
		assert.equal(kept.rows.pages.has(id(6)), false);
		// The phone drops a place beside a page that failed, and begins once more.
		assert.equal(await syncAll(source, kept, 4), host === phone ? 4 : 3);
		if (host !== phone) readOnce(source);
	});

	test(`a pause at the very first request is an error and keeps the old position, on ${host.name}`, async () => {
		const source = workspace();
		const kept = app(host, source);
		await kept.sync(FOUR_PAGES);
		const before = structuredClone([kept.positions, [...kept.rows.pages]]);
		const run = await kept.sync(0);
		assert.deepEqual([run.done.status, run.error, run.messages], ["failed", "notion_rate_limited", []]);
		assert.deepEqual([kept.positions, [...kept.rows.pages]], before);
	});
}

for (const [where, requests, unfinished] of [
	["in the pages", FOUR_PAGES, ["pages", "databases"]],
	["at the first request for the databases", ALL_PAGES + 1, ["databases"]],
	["in the databases", ALL_PAGES + 1 + LISTS + 1, ["databases"]],
] as const)
	test(`a full refresh that is stopped ${where} takes nothing away, on desktop`, async () => {
		const source = workspace();
		const kept = app(desktop, source);
		await kept.sync(Number.POSITIVE_INFINITY);
		// Changed long ago, so a stopped refresh does not get to it.
		source.pages.push({ n: 50, edit: 0, text: "late" });
		const had = STREAMS.map((stream) => [...kept.rows[stream].keys()]);
		const run = await kept.sync(requests, true);
		assert.equal(run.done.status, "succeeded", String(run.error));
		assert.deepEqual(run.messages.flatMap((m) => (m.type === "SKIP_RESULT" ? [m.stream] : [])), unfinished);
		for (const [i, stream] of STREAMS.entries())
			for (const key of had[i] ?? []) assert.ok(kept.rows[stream].has(key), `${stream} ${key} is still there`);
		source.given.clear();
		assert.equal(await syncAll(source, kept, 1), 1);
		// The position from before the refresh is still good for all other pages.
		assert.deepEqual([...source.given], requests === FOUR_PAGES ? [[50, 1]] : []);
	});

test("a server full refresh rereads complete unchanged pages and databases", async () => {
	const source = workspace();
	const kept = app(server, source);
	const first = await kept.sync(Infinity);
	assert.ok(isCurrent(source, kept));
	const ordinary = await kept.sync(Infinity);
	assert.equal(ordinary.messages.filter((m) => m.type === "RECORD").length, 0);
	source.given.clear();
	const refresh = await kept.sync(Infinity, true);
	const records = (run: Awaited<ReturnType<App["sync"]>>) => run.messages.flatMap((m) => m.type === "RECORD" ? [[m.stream, m.key, m.data]] : []);
	assert.deepEqual(records(refresh), records(first));
	assert.ok(isCurrent(source, kept));
	readOnce(source);
	assert.equal((await kept.sync(Infinity)).messages.filter((m) => m.type === "RECORD").length, 0);
});

test("ordinary syncs after a paused full refresh read the rest again", async () => {
	const source = workspace();
	const kept = app(server, source);
	await kept.sync(Infinity);
	source.given.clear();
	const sent = new Set<string>();
	const note = ({ messages }: Awaited<ReturnType<App["sync"]>>) => {
		for (const m of messages) if (m.type === "RECORD") sent.add(`${m.stream} ${String(m.key)}`);
	};
	note(await kept.sync(FOUR_PAGES, true));
	assert.equal(sent.size, 4);
	for (let syncs = 2; syncs <= SYNCS; syncs += 1) note(await kept.sync(FOUR_PAGES));
	assert.equal(sent.size, PAGES + DATABASES);
	readOnce(source);
	assert.equal((await kept.sync(Infinity)).messages.filter((m) => m.type === "RECORD").length, 0);
});

test("ordinary syncs after a paused full refresh read the rest again on phone", async () => {
	const source = workspace();
	const kept = app(phone, source);
	await kept.sync(Infinity);
	source.given.clear();
	const sent = new Set<string>();
	const note = ({ messages }: Awaited<ReturnType<App["sync"]>>) => {
		for (const m of messages) if (m.type === "RECORD") sent.add(`${m.stream} ${String(m.key)}`);
	};
	note(await kept.sync(FOUR_PAGES, true));
	assert.equal(sent.size, 4);
	assert.equal([...sent].filter((key) => key.startsWith("pages ")).length, 4);
	for (let syncs = 2; syncs <= SYNCS; syncs += 1) note(await kept.sync(FOUR_PAGES));
	assert.equal([...sent].filter((key) => key.startsWith("pages ")).length, PAGES);
	assert.equal([...sent].filter((key) => key.startsWith("databases ")).length, DATABASES);
	readOnce(source);
	assert.equal((await kept.sync(Infinity)).messages.filter((m) => m.type === "RECORD").length, 0);
});

test("server keeps its pause messages and phone saves an empty deferred databases place", async () => {
	for (const host of [server, phone]) {
		const source = workspace();
		const kept = app(host, source);
		const end = endOf(await kept.sync(FOUR_PAGES));
		assert.deepEqual(end, [
			{ type: "STATE", stream: "pages", cursor: placeOf(kept, "pages") },
			{
				type: "SKIP_RESULT",
				stream: "pages",
				reason: "notion_rate_limit_deferred",
				message: "Notion asked for a pause, so a later sync reads the rest of your pages.",
				recovery_hint: { action: "retry_by_runtime", retryable: true },
				continuation: { boundary: "pages", considered: 4, covered: 4, owner: "runtime", remaining: true, slice_end: 4, slice_start: 0 },
			},
			...(host === phone ? [{ type: "STATE", stream: "databases", cursor: { last_edited_time: null, delivered_edits: {} } }] : []),
			{
				type: "SKIP_RESULT",
				stream: "databases",
				reason: host === phone ? "notion_rate_limit_deferred" : "notion_rate_limited",
				message: "Notion asked for a pause, so a later sync reads your databases.",
				...(host === phone ? { continuation: { boundary: "databases", considered: 0, covered: 0, owner: "runtime", remaining: true, slice_end: 0, slice_start: 0 } } : {}),
				recovery_hint: { action: "retry_by_runtime", retryable: true },
			},
		]);
	}
});

test("the desktop app gets a line and short counts for a pause, and no notice", async () => {
	const source = workspace();
	const kept = app(desktop, source);
	const ofPages = endOf(await kept.sync(FOUR_PAGES)).filter((m) => "stream" in m && m.stream === "pages");
	assert.deepEqual(ofPages, [
		{ type: "STATE", stream: "pages", cursor: placeOf(kept, "pages") },
		{ type: "PROGRESS", stream: "pages", message: "Notion asked for a pause, so a later sync reads the rest of your pages." },
		{
			type: "DETAIL_COVERAGE",
			reference_only: true,
			stream: "pages",
			state_stream: "pages",
			required_keys: [],
			hydrated_keys: [],
			considered: PAGES,
			covered: 4,
		},
	]);
});
