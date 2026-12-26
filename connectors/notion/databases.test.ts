// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A Notion database can hold more than one data source. An API version before
 * 2025-09-03 leaves such a database out of every search, and a later one lists
 * its data sources instead of the database
 * (https://developers.notion.com/guides/get-started/upgrade-guide-2025-09-03).
 * These tests run the real connector against a stub that does both.
 */

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { pathToFileURL } from "node:url";
import {
	connectorEntrypoint,
	packageRoot as PACKAGE_ROOT,
} from "../../packages/polyfill-connectors/src/connector-paths.ts";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";

const id = (digit: string) =>
	`${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`;
const DATABASE = id("1");
const OTHER_DATABASE = id("2");
const HOME_PAGE = id("3");
const BLOCK = id("4");
const TASKS = id("5");
const IDEAS = id("6");
const NOTES = id("7");
const ROW_PAGE = id("8");
const BLOCK_PAGE = id("9");

interface Source {
	columns: string[];
	created_time: string;
	database: string;
	id: string;
	in_trash?: boolean;
	name: string;
}

const tasks: Source = {
	columns: ["Name", "Due"],
	created_time: "2026-08-10T00:00:00.000Z",
	database: DATABASE,
	id: TASKS,
	name: "Tasks",
};
const ideas: Source = {
	columns: ["Name", "Score"],
	created_time: "2026-08-11T00:00:00.000Z",
	database: DATABASE,
	id: IDEAS,
	name: "Ideas",
};
const notes: Source = {
	columns: ["Name"],
	created_time: "2026-08-12T00:00:00.000Z",
	database: OTHER_DATABASE,
	id: NOTES,
	name: "Notes",
};

const PAGES = [
	{
		id: ROW_PAGE,
		parent: {
			type: "data_source_id",
			data_source_id: TASKS,
			database_id: DATABASE,
		},
	},
	{ id: BLOCK_PAGE, parent: { type: "block_id", block_id: BLOCK } },
];

async function sync(
	t: TestContext,
	stream: "databases" | "pages",
	sources: Source[],
	{ cursor, unreadable, databaseTrash = {}, databaseSourceIds = {} }: {
		cursor?: unknown;
		unreadable?: string;
		databaseTrash?: Record<string, boolean | null>;
		databaseSourceIds?: Record<string, string[]>;
	} = {},
) {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-notion-databases-"));
	t.after(() => rm(dir, { force: true, recursive: true }));
	const wrapper = join(dir, "notion-wrapper.mjs");
	await writeFile(
		wrapper,
		`
const sources = ${JSON.stringify(sources)};
const databaseTrash = ${JSON.stringify(databaseTrash)};
const databaseSourceIds = ${JSON.stringify(databaseSourceIds)};
const pages = ${JSON.stringify(PAGES)};
const home = { type: "page_id", page_id: ${JSON.stringify(HOME_PAGE)} };
const edited = "2026-08-13T00:00:00.000Z";
const reply = (body, status = 200) => new Response(JSON.stringify(body),
  { status, headers: { "content-type": "application/json" } });
const list = (results) => reply({ has_more: false, next_cursor: null, results });
const common = (i) => ({
  id: i.id, url: "https://www.notion.so/" + i.id,
  in_trash: i.in_trash === true, archived: i.in_trash === true,
  created_time: i.created_time ?? edited, last_edited_time: edited,
});
const described = (s) => ({
  title: [{ plain_text: s.name }],
  properties: Object.fromEntries(s.columns.map((c) => [c, { name: c }])),
});
const titleOf = (s) => [{ plain_text: s.database === ${JSON.stringify(DATABASE)} ? "Planning" : "Journal" }];
const siblings = (s) => sources.filter((o) => o.database === s.database);
globalThis.fetch = async (input, init) => {
  const path = new URL(String(input)).pathname;
  const split = init.headers["Notion-Version"] >= "2025-09-03";
  if (path.includes("/blocks/")) return list([]);
  if (path.includes("/databases/")) {
    const own = sources.filter((s) => path.endsWith(s.database));
    if (own[0].database === ${JSON.stringify(unreadable ?? null)}) return reply({}, 500);
    const trash = Object.hasOwn(databaseTrash, own[0].database) ? databaseTrash[own[0].database] : false;
    return reply({
      ...common({ id: own[0].database, in_trash: trash === true }),
      ...(trash === null ? { in_trash: undefined, archived: undefined } : {}),
      object: "database", parent: home, title: titleOf(own[0]),
      data_sources: (databaseSourceIds[own[0].database] ?? own.map((s) => s.id)).map((id) => ({ id })),
    });
  }
  const { value, in_trash } = JSON.parse(init.body).filter;
  if (value === "page") {
    return list(in_trash ? [] : pages.map((p) => ({ ...common(p), object: "page", parent: p.parent, properties: {} })));
  }
  if (value !== (split ? "data_source" : "database")) {
    return reply({ code: "validation_error" }, 400);
  }
  const wanted = sources.filter((s) => (s.in_trash === true) === (in_trash === true));
  return list(split
    ? wanted.map((s) => ({
        ...common(s), ...described(s), object: "data_source",
        parent: { type: "database_id", database_id: s.database }, database_parent: home,
      }))
    : wanted.filter((s) => siblings(s).length === 1).map((s) => ({
        ...common({ ...s, id: s.database }), ...described(s), title: titleOf(s), object: "database", parent: home,
      })));
};
await import(${JSON.stringify(pathToFileURL(connectorEntrypoint("notion")).href)});
`,
	);
	const { messages } = await runConnectorProtocolSubprocess({
		cwd: PACKAGE_ROOT,
		entrypoint: wrapper,
		env: { NOTION_API_TOKEN: "bounded-test-token" },
		start: {
			scope: { streams: [{ name: stream }] },
			state: cursor === undefined ? {} : { [stream]: cursor },
			type: "START",
		},
	});
	const only = <T extends EmittedMessage["type"]>(type: T) =>
		messages.filter(
			(m): m is Extract<EmittedMessage, { type: T }> => m.type === type,
		);
	return {
		sent: only("RECORD").map((m) => [m.key, m.op ?? "upsert"]),
		rows: only("RECORD").map((m) => m.data),
		gaps: only("DETAIL_GAP").map((m) => m.record_key),
		skips: only("SKIP_RESULT").map((m) => m.reason),
		cursor: only("STATE")[0]?.cursor,
	};
}

test("a database keeps its row when it gets a second data source", async (t) => {
	const one = await sync(t, "databases", [tasks, notes]);
	assert.deepEqual(one.sent, [
		[DATABASE, "upsert"],
		[OTHER_DATABASE, "upsert"],
	]);
	// The title is the database's, as on the older API, not the data source's.
	assert.equal(one.rows[0]?.title, "Planning");
	assert.equal(one.rows[0]?.parent_type, "page_id");
	assert.equal(one.rows[0]?.parent_id, HOME_PAGE);

	const two = await sync(t, "databases", [ideas, tasks, notes], {
		cursor: one.cursor,
	});
	assert.deepEqual(two.sent, [[DATABASE, "upsert"]]);
	assert.equal(two.rows[0]?.title, "Planning");
	assert.equal(two.rows[0]?.parent_id, HOME_PAGE);
	assert.deepEqual(two.rows[0]?.property_names, ["Name", "Due", "Score"]);

	// The search lists the last edited first; the row does not follow that.
	const again = await sync(t, "databases", [tasks, ideas, notes], {
		cursor: two.cursor,
	});
	assert.deepEqual(again.sent, []);
});

test("a database remains live when all its data sources are in the trash", async (t) => {
	const first = await sync(t, "databases", [tasks, ideas]);
	const oneGone = await sync(
		t,
		"databases",
		[tasks, { ...ideas, in_trash: true }],
		{ cursor: first.cursor },
	);
	assert.deepEqual(oneGone.sent, [[DATABASE, "upsert"]]);
	assert.deepEqual(oneGone.rows[0]?.property_names, ["Name", "Due"]);
	const allGone = await sync(
		t,
		"databases",
		[
			{ ...tasks, in_trash: true },
			{ ...ideas, in_trash: true },
		],
		{ cursor: oneGone.cursor },
	);
	assert.deepEqual(allGone.sent, [[DATABASE, "upsert"]]);
	assert.equal(allGone.rows[0]?.archived, false);
	assert.deepEqual(allGone.rows[0]?.property_names, []);
	const restored = await sync(t, "databases", [tasks, ideas], { cursor: allGone.cursor });
	assert.deepEqual(restored.sent, [[DATABASE, "upsert"]]);
	assert.deepEqual(restored.rows[0]?.property_names, ["Name", "Due", "Score"]);
});

test("an unknown database source does not erase earlier columns", async (t) => {
	const first = await sync(t, "databases", [tasks, ideas]);
	const uncertain = await sync(t, "databases", [{ ...tasks, in_trash: true }], {
		cursor: first.cursor, databaseSourceIds: { [DATABASE]: [TASKS, IDEAS] },
	});
	assert.deepEqual(uncertain.sent, []);
	assert.ok(uncertain.gaps.includes(DATABASE) || uncertain.skips.includes("notion_database_columns_unproven"));
	const confirmed = await sync(t, "databases", [{ ...tasks, in_trash: true }, { ...ideas, in_trash: true }], { cursor: first.cursor });
	assert.deepEqual(confirmed.sent, [[DATABASE, "upsert"]]);
	assert.deepEqual(confirmed.rows[0]?.property_names, []);
});

test("only the database's own trash status establishes deletion", async (t) => {
	const first = await sync(t, "databases", [tasks, ideas]);
	const result = await sync(t, "databases", [tasks, ideas], {
		cursor: first.cursor,
		databaseTrash: { [DATABASE]: true },
	});
	assert.deepEqual(result.sent, [[DATABASE, "delete"]]);
});

test("an unreadable database trash status is left pending while other rows continue", async (t) => {
	const result = await sync(t, "databases", [
		{ ...tasks, in_trash: true },
		{ ...ideas, in_trash: true },
		notes,
	], {
		databaseTrash: { [DATABASE]: null },
	});
	assert.deepEqual(result.sent, [[OTHER_DATABASE, "upsert"]]);
	assert.deepEqual(result.gaps, [DATABASE]);
	const next = await sync(t, "databases", [tasks, ideas, notes], {
		cursor: result.cursor,
	});
	assert.deepEqual(next.sent, [[DATABASE, "upsert"]]);
});

test("a database that cannot be read is reported and read again", async (t) => {
	const failed = await sync(t, "databases", [tasks, ideas, notes], {
		unreadable: DATABASE,
	});
	assert.deepEqual(failed.sent, [[OTHER_DATABASE, "upsert"]]);
	assert.deepEqual(failed.gaps, [DATABASE]);
	const next = await sync(t, "databases", [tasks, ideas, notes], {
		cursor: failed.cursor,
	});
	assert.deepEqual(next.sent, [[DATABASE, "upsert"]]);
});

test("a page names its database, or the block it is in, as its parent", async (t) => {
	const { rows } = await sync(t, "pages", [tasks]);
	assert.deepEqual(
		rows.map((row) => [row.id, row.parent_type, row.parent_id]),
		[
			[ROW_PAGE, "database_id", DATABASE],
			[BLOCK_PAGE, "block_id", BLOCK],
		],
	);
});

test("the position of another workspace holds no page back", async (t) => {
	const elsewhere = {
		last_edited_time: "2026-12-01T00:00:00.000Z",
		delivered_edits: { [id("a")]: "a page of the other workspace" },
	};
	const { sent, cursor } = await sync(t, "pages", [], { cursor: elsewhere });
	assert.deepEqual(sent, [
		[ROW_PAGE, "upsert"],
		[BLOCK_PAGE, "upsert"],
	]);
	assert.deepEqual(
		Object.keys(
			(cursor as { delivered_edits: Record<string, string> }).delivered_edits,
		),
		[ROW_PAGE, BLOCK_PAGE],
	);
});
