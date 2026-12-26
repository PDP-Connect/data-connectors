// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A person updates the connector. The first sync after it starts from what the
 * version before saved: notion 0.1.34, commit 1a98f14c. All data is made up.
 *
 * What 0.1.34 saves for each list (connectors/notion/index.ts, runStream):
 * `last_edited_time`, and `delivered_edits` with one stamp for each valid row
 * that the person had chosen: a hash of the record it sent. It still took a
 * position without `delivered_edits`, and sent everything again then. A row
 * that its shape check refused came with a notice, and then no host kept the
 * position.
 *
 * The stamps below are the ones that 0.1.34 made for these rows. Its page
 * record had no `body_text`, so no stamp of a page matches now. Its database
 * record had the fields of today, so the stamp of an unchanged one matches.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	consentTimeFieldResolver,
	type DetailGapStartEntry,
	type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import {
	runOnce,
	type SyncPlan,
} from "../_conformance/host-model/run-syncs.ts";
import { collectNotion, type NotionIO } from "./collect.ts";
import { validateRecord } from "./schemas.ts";

const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];

const id = (n: number): string =>
	`11111111-2222-4333-8444-${String(n).padStart(12, "0")}`;
const day = (n: number): string => new Date(Date.UTC(2026, 0, n)).toISOString();
const PERSON = id(900);

// ─── The made-up workspace ──────────────────────────────────────────────

interface Item {
	n: number;
	created: number;
	edited: number;
	title: string;
	trashed?: boolean;
	/** Of a page: its text. */
	text?: string;
	/** Of a page: the database it is a row of. */
	inDatabase?: number;
	/** Of a database: its columns. */
	columns?: string[];
}
interface Workspace {
	pages: Item[];
	databases: Item[];
}

const page = (n: number, more: Partial<Item> = {}): Item => ({
	n,
	created: n,
	edited: n,
	title: `Page ${n}`,
	text: `Text of page ${n}`,
	...more,
});
const database = (n: number, more: Partial<Item> = {}): Item => ({
	n,
	created: n - 100,
	edited: n - 100,
	title: `Database ${n}`,
	columns: ["Name", "Made-up column"],
	...more,
});
const workspace = (): Workspace => ({
	pages: [page(1), page(2), page(3), page(4), page(5, { inDatabase: 101 })],
	databases: [database(101), database(102), database(103)],
});

const times = (item: Item) => ({
	created_time: day(item.created),
	last_edited_time: day(item.edited),
	archived: item.trashed ?? false,
	in_trash: item.trashed ?? false,
	url: `https://notion.example/${item.n}`,
});
const AT_TOP = { type: "workspace", workspace: true };
const columnsOf = (item: Item) =>
	Object.fromEntries(
		(item.columns ?? []).map((name) => [name, { type: "number" }]),
	);

/** Answers as Notion does since data sources: one source in each database. */
function notion(
	source: Workspace,
	readText: (item: Item) => void = () => undefined,
): NotionIO {
	const found = (items: Item[]) => items.sort((a, b) => b.edited - a.edited);
	return {
		delay: async () => undefined,
		read: async (path, _token, init) => {
			if (path === "/search") {
				const inTrash = init.body?.filter?.in_trash ?? false;
				const listed = (items: Item[]) =>
					found(items.filter((item) => (item.trashed ?? false) === inTrash));
				const results =
					init.body?.filter?.value === "page"
						? listed(source.pages).map((item) => ({
								...times(item),
								object: "page",
								id: id(item.n),
								parent: item.inDatabase
									? {
											type: "data_source_id",
											data_source_id: id(item.inDatabase + 500),
											database_id: id(item.inDatabase),
										}
									: AT_TOP,
								created_by: { id: PERSON },
								last_edited_by: { id: PERSON },
								properties: {
									Name: { type: "title", title: [{ plain_text: item.title }] },
								},
							}))
						: listed(source.databases).map((item) => ({
								...times(item),
								object: "data_source",
								id: id(item.n + 500),
								parent: { type: "database_id", database_id: id(item.n) },
								title: [{ plain_text: item.title }],
								properties: columnsOf(item),
							}));
				return { results, has_more: false, next_cursor: null };
			}
			const [, kind, wanted] =
				/^\/(databases|blocks)\/([^/?]+)/.exec(path) ?? [];
			const item = [...source.pages, ...source.databases].find(
				({ n }) => id(n) === wanted,
			);
			assert.ok(item, `a read of ${path}`);
			if (kind === "databases")
				return {
					...times(item),
					object: "database",
					id: id(item.n),
					parent: AT_TOP,
					title: [{ plain_text: item.title }],
					data_sources: [{ id: id(item.n + 500) }],
				};
			readText(item);
			return {
				results: [
					{
						id: id(item.n + 700),
						type: "paragraph",
						has_children: false,
						paragraph: { rich_text: [{ plain_text: item.text }] },
					},
				],
				has_more: false,
				next_cursor: null,
			};
		},
	};
}

// ─── What 0.1.34 stored and saved for it ────────────────────────────────

const shared = (item: Item) => ({
	title: item.title,
	parent_type: item.inDatabase ? "database_id" : "workspace",
	parent_id: item.inDatabase ? id(item.inDatabase) : null,
	url: `https://notion.example/${item.n}`,
	archived: false,
	created_time: day(item.created),
	last_edited_time: day(item.edited),
});
const oldPage = (item: Item): RecordData => ({
	...shared(item),
	id: id(item.n),
	object: "page",
	created_by_id: PERSON,
	last_edited_by_id: PERSON,
});
/** The same in 0.1.34 and now. */
const databaseRow = (item: Item): RecordData => ({
	...shared(item),
	id: id(item.n),
	property_names: item.columns,
});

const PAGE_STAMPS: Record<string, string> = {
	"11111111-2222-4333-8444-000000000001":
		"2U_znAf0W_XAxe58XaWzWIlaorstNZV3RKe8daGrbLM",
	"11111111-2222-4333-8444-000000000002":
		"Y9aUBFvIqz8TNQg30vba8unBMiwt2Lni5EjXaN9jtEA",
	"11111111-2222-4333-8444-000000000003":
		"56GoWntXdJdR_o-P8JNbLznwDVFKDyyfteU2KYtcvww",
	"11111111-2222-4333-8444-000000000004":
		"TID98oeasKYkgo5T5ngrMK1-on4Nqs2D1rE3ignj6wU",
	"11111111-2222-4333-8444-000000000005":
		"VIvduECh8C8ZaVveDcUNikeznbVyLlO6GG4CrwNBTV0",
};
const DATABASE_STAMPS: Record<string, string> = {
	"11111111-2222-4333-8444-000000000101":
		"vipCEuTrLyzs3VLP3F5PirGf8O46bdvqQa5OZSy5Vpw",
	"11111111-2222-4333-8444-000000000102":
		"AWw7FuubYCAKYctj8qa-LsjWxsNr-Ta-D8MlUEgR9QE",
	"11111111-2222-4333-8444-000000000103":
		"rXjheapOYtT7qaiIfFlPmhELAGttyuD-bxH9fclTlqY",
};
const OLD_POSITIONS = {
	pages: {
		last_edited_time: "2026-01-05T00:00:00.000Z",
		delivered_edits: PAGE_STAMPS,
	},
	databases: {
		last_edited_time: "2026-01-03T00:00:00.000Z",
		delivered_edits: DATABASE_STAMPS,
	},
};
/** The stamps from a start date on: 0.1.34 noted only what was chosen. */
const from = (stamps: Record<string, string>, first: number) =>
	Object.fromEntries(
		Object.entries(stamps).filter(([key]) => Number(key.slice(-2)) >= first),
	);

// ─── The syncs after the update ─────────────────────────────────────────

interface AppData {
	gaps: Map<string, DetailGapStartEntry>;
	positions: Record<string, unknown>;
	rows: Record<string, Map<string, RecordData>>;
}

async function sync(host: Host, app: AppData, io: NotionIO, since?: string) {
	const streams = ["pages", "databases"].map((name) => ({
		name,
		...(since ? { time_range: { since } } : {}),
	}));
	const run = await runOnce(
		{
			host,
			manifest: MANIFEST,
			streams,
			validateRecord,
			isTombstone: (_stream, data) => data.archived === true,
			timeRangeFieldFor: consentTimeFieldResolver("notion"),
			collect: (ctx) =>
				collectNotion(
					{ ...ctx, credentials: { NOTION_API_TOKEN: "made-up" } },
					io,
				),
		},
		app,
	);
	assert.equal(run.error, undefined);
	const decision = host.decide(run);
	assert.ok(decision.rows, "the host keeps the rows of this sync");
	const sent: Record<string, string[]> = { pages: [], databases: [] };
	const deleted: string[] = [];
	for (const stream of decision.replaced) app.rows[stream]?.clear();
	for (const message of run.messages) {
		if (message.type === "RECORD") {
			const key = String(message.key);
			if (message.op === "delete") {
				deleted.push(key);
				app.rows[message.stream]?.delete(key);
			} else {
				sent[message.stream]?.push(key);
				app.rows[message.stream]?.set(key, message.data);
			}
		}
		if (message.type === "STATE" && decision.positions.includes(message.stream))
			app.positions[message.stream] = message.cursor;
		if (message.type === "DETAIL_GAP_RECOVERED")
			app.gaps.delete(message.gap_id);
		if (message.type === "DETAIL_GAP") {
			const key = JSON.stringify([message.stream, message.record_key]);
			app.gaps.set(key, { ...message, gap_id: key } as DetailGapStartEntry);
		}
	}
	return { complete: decision.complete, deleted, sent };
}

interface UpdateCase {
	name: string;
	positions: Record<string, unknown>;
	/** The first page and database (by number) that 0.1.34 had stored. */
	first?: number;
	/** The start date after the update. */
	since?: string;
	/** A page that 0.1.34 refused, so it is not stored. */
	refused?: number;
	/** The text of page 3 can't be read in the first sync after the update. */
	unreadOnce?: boolean;
}

const START = day(3);
const CASES: UpdateCase[] = [
	{ name: "everything delivered", positions: OLD_POSITIONS },
	{
		name: "the older position without stamps",
		positions: {
			pages: { last_edited_time: OLD_POSITIONS.pages.last_edited_time },
			databases: { last_edited_time: OLD_POSITIONS.databases.last_edited_time },
		},
	},
	...[START, undefined].map((since) => ({
		name: `a start date, ${since ? "kept after" : "taken away with"} the update`,
		positions: {
			pages: {
				...OLD_POSITIONS.pages,
				delivered_edits: from(PAGE_STAMPS, 3),
			},
			databases: {
				...OLD_POSITIONS.databases,
				delivered_edits: from(DATABASE_STAMPS, 3),
			},
		},
		first: 3,
		...(since ? { since } : {}),
	})),
	{
		name: "one page refused",
		positions: { databases: OLD_POSITIONS.databases },
		refused: 2,
	},
	{
		name: "one page's text not read at first",
		positions: OLD_POSITIONS,
		unreadOnce: true,
	},
];

const byId = (rows: RecordData[]) =>
	new Map(rows.map((data) => [String(data.id), data]));

for (const host of HOSTS)
	for (const {
		name,
		positions,
		first = 1,
		since,
		refused,
		unreadOnce,
	} of CASES)
		test(`an update, ${name}, ${host.name}`, async () => {
			const source = workspace();
			const had = (item: Item) => item.n % 100 >= first && item.n !== refused;
			const app: AppData = {
				gaps: new Map(),
				positions: structuredClone(positions),
				rows: {
					pages: byId(source.pages.filter(had).map(oldPage)),
					databases: byId(source.databases.filter(had).map(databaseRow)),
				},
			};
			const before = structuredClone(app.rows);
			const pageOf = (n: number) => source.pages.find((p) => p.n === n) as Item;
			const databaseOf = (n: number) =>
				source.databases.find((d) => d.n === n) as Item;

			// Since the last sync: a new page and a new database, a changed page.
			source.pages.push(page(6));
			source.databases.push(database(104));
			Object.assign(pageOf(4), { title: "Changed page 4", edited: 11 });
			let unread = unreadOnce ?? false;
			const io = notion(source, (item) => {
				if (item.n !== 3 || !unread) return;
				unread = false;
				throw new Error("notion_http_502: made-up");
			});
			const one = await sync(host, app, io, since);
			assert.deepEqual(one.deleted, [], "nothing went away at the source");
			// Every page comes again once, with its text. Of the databases only
			// what 0.1.34 had not delivered.
			assert.equal(
				one.sent.pages?.length,
				source.pages.filter((p) => !since || day(p.created) >= since).length -
					(unreadOnce ? 1 : 0),
			);
			if (app.positions.databases && !name.includes("without stamps"))
				assert.deepEqual(
					one.sent.databases?.sort(),
					source.databases
						.filter((d) => !before.databases?.has(id(d.n)))
						.filter((d) => !since || day(d.created) >= since)
						.map((d) => id(d.n)),
				);
			for (const [stream, rows] of Object.entries(before))
				for (const key of rows.keys())
					assert.ok(
						app.rows[stream]?.has(key),
						`${stream} ${key} is still there`,
					);

			// Then one changed page, one changed database, and one of each trashed.
			Object.assign(pageOf(3), { text: "Changed text", edited: 12 });
			Object.assign(databaseOf(103), { columns: ["Renamed"], edited: 12 });
			Object.assign(pageOf(5), { trashed: true, edited: 13 });
			Object.assign(databaseOf(104), { trashed: true, edited: 13 });
			await sync(host, app, io, since);
			const last = await sync(host, app, io, since);
			assert.deepEqual(
				[last.sent, last.deleted],
				[{ pages: [], databases: [] }, []],
				"nothing is sent again after that",
			);
			assert.deepEqual(last.complete.sort(), ["databases", "pages"]);
			assert.equal(host.storedGapReasons.size ? app.gaps.size : 0, 0);

			const wanted = (items: Item[]) =>
				items.filter(
					(item) => !item.trashed && (!since || day(item.created) >= since),
				);
			const expected = {
				pages: byId(
					wanted(source.pages).map((p) => ({
						...oldPage(p),
						body_text: p.text,
					})),
				),
				databases: byId(wanted(source.databases).map(databaseRow)),
			};
			for (const [stream, rows] of Object.entries(expected)) {
				const stored = new Map(app.rows[stream]);
				// No deletion reaches the phone. It gets the row marked as archived.
				if (!host.carriesDeletions)
					for (const [key, data] of stored)
						if (data.archived === true) stored.delete(key);
				assert.deepEqual(
					[...stored].sort(([a], [b]) => a.localeCompare(b)),
					[...rows].sort(([a], [b]) => a.localeCompare(b)),
					stream,
				);
			}
		});

// The desktop app keeps no position beside a notice, with and without an
// update, so there the pages after the pause wait for a sync without one.
for (const host of HOSTS)
	test(`a rate limit while every page comes again, ${host.name}`, async () => {
		const source = workspace();
		const app: AppData = {
			gaps: new Map(),
			positions: structuredClone(OLD_POSITIONS),
			rows: {
				pages: byId(source.pages.map(oldPage)),
				databases: byId(source.databases.map(databaseRow)),
			},
		};
		source.pages.push(page(6));
		source.databases.push(database(104));
		const limits = [2, 2, 2, 99];
		for (const limit of limits) {
			let reads = 0;
			const io = notion(source, () => {
				reads += 1;
				if (reads > limit) throw new Error("notion_rate_limited");
			});
			const { deleted } = await sync(host, app, io);
			assert.deepEqual(deleted, []);
			assert.ok(app.rows.pages?.has(id(6)), "the new page comes first");
			for (const n of [1, 2, 3, 4, 5]) assert.ok(app.rows.pages?.has(id(n)));
			for (const n of [101, 102, 103])
				assert.ok(app.rows.databases?.has(id(n)));
		}
		assert.deepEqual(
			source.pages.map((p) => app.rows.pages?.get(id(p.n))?.body_text),
			source.pages.map((p) => p.text),
		);
		assert.ok(app.rows.databases?.has(id(104)));
		const last = await sync(host, app, notion(source));
		assert.deepEqual(last.sent, { pages: [], databases: [] });
	});
