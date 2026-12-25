// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Notion leaves trashed pages out of a search unless the search asks for the
 * trash (https://developers.notion.com/reference/post-search). These tests
 * run the real connector against a stub that behaves the same way.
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

const KEPT = "11111111-1111-4111-8111-111111111111";
const MOVED = "22222222-2222-4222-8222-222222222222";
const EDITED = "2026-08-12T01:00:00.000Z";

type Kind = "page" | "database";

interface Item {
	id: string;
	in_trash?: boolean;
	kind: Kind;
	last_edited_time: string;
}

const item = (id: string, kind: Kind, more: Partial<Item> = {}): Item => ({
	id,
	kind,
	last_edited_time: EDITED,
	...more,
});

async function sync(
	t: TestContext,
	kind: Kind,
	items: Item[],
	cursor?: unknown,
) {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-notion-trash-"));
	t.after(() => rm(dir, { force: true, recursive: true }));
	const wrapper = join(dir, "notion-wrapper.mjs");
	await writeFile(
		wrapper,
		`
const items = ${JSON.stringify(items)};
const reply = (results) => answer({ has_more: false, next_cursor: null, results });
const answer = (body) => new Response(JSON.stringify(body),
  { status: 200, headers: { "content-type": "application/json" } });
globalThis.fetch = async (input, init) => {
  if (String(input).includes("/blocks/")) return reply([]);
  if (String(input).includes("/databases/")) {
    const { id, last_edited_time, in_trash = false } = items.find((i) => String(input).endsWith(i.id));
    return answer({
      id, last_edited_time, object: "database", in_trash, title: [],
      parent: { type: "workspace", workspace: true },
      url: "https://www.notion.so/" + id,
      created_time: "2026-08-12T00:00:00.000Z",
    });
  }
  const filter = JSON.parse(init.body).filter;
  return reply(items
    .filter((i) => (i.kind === "page" ? "page" : "data_source") === filter.value && (i.in_trash === true) === (filter.in_trash === true))
    .map(({ kind, in_trash = false, ...i }) => ({
      ...i,
      ...(kind === "page"
        ? { object: "page", parent: { type: "workspace", workspace: true } }
        : {
            object: "data_source",
            id: i.id.replace(/^......../, "dddddddd"),
            parent: { type: "database_id", database_id: i.id },
            database_parent: { type: "workspace", workspace: true },
          }),
      in_trash,
      archived: in_trash,
      properties: {},
      title: [],
      url: "https://www.notion.so/" + i.id,
      created_time: "2026-08-12T00:00:00.000Z",
    })));
};
await import(${JSON.stringify(pathToFileURL(connectorEntrypoint("notion")).href)});
`,
	);
	const stream = `${kind}s`;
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
		coverage: only("DETAIL_COVERAGE").map((m) => [m.considered, m.covered]),
		cursor: only("STATE")[0]?.cursor,
	};
}

for (const kind of ["page", "database"] as const) {
	test(`a ${kind} moved to the trash is deleted once, and comes back when restored`, async (t) => {
		const live = [item(KEPT, kind), item(MOVED, kind)];
		const trashed = [item(KEPT, kind), item(MOVED, kind, { in_trash: true })];

		const first = await sync(t, kind, live);
		assert.deepEqual(first.sent, [
			[KEPT, "upsert"],
			[MOVED, "upsert"],
		]);

		const second = await sync(t, kind, trashed, first.cursor);
		assert.deepEqual(second.sent, [[MOVED, "delete"]]);
		assert.deepEqual(second.coverage, [[2, 2]]);

		const third = await sync(t, kind, trashed, second.cursor);
		assert.deepEqual(third.sent, []);

		const restored = await sync(t, kind, live, third.cursor);
		assert.deepEqual(restored.sent, [[MOVED, "upsert"]]);
	});
}

test("a page trashed before this sync knew about the trash is deleted too", async (t) => {
	const before = await sync(t, "page", [item(KEPT, "page")]);
	const now = await sync(
		t,
		"page",
		[item(KEPT, "page"), item(MOVED, "page", { in_trash: true })],
		before.cursor,
	);
	assert.deepEqual(now.sent, [[MOVED, "delete"]]);
});

test("a page trashed while the sync runs is only deleted", async (t) => {
	const { sent, coverage } = await sync(t, "page", [
		item(MOVED, "page"),
		item(MOVED, "page", { in_trash: true }),
	]);
	assert.deepEqual(sent, [[MOVED, "delete"]]);
	assert.deepEqual(coverage, [[1, 1]]);
});
