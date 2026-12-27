// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type {
	EmittedMessage,
	RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { collectNotion, type NotionIO } from "./collect.ts";

const id = (n: number) =>
	`11111111-2222-4333-8444-${n.toString(16).padStart(12, "0")}`;
const PAGE = id(1);
const TABLE = id(2);
const older = "2026-01-01T00:00:00.000Z";
const page = {
	id: PAGE,
	object: "page",
	parent: { type: "page_id", page_id: id(99) },
	properties: {
		Name: { type: "title", title: [{ plain_text: "Synthetic notebook" }] },
	},
	url: null,
	archived: false,
	in_trash: false,
	created_time: older,
	last_edited_time: older,
	created_by: null,
	last_edited_by: null,
};
const rich = (...parts: string[]) =>
	parts.map((plain_text) => ({ plain_text }));
const block = (
	n: number,
	type: string,
	payload: unknown,
	children = false,
) => ({
	id: id(n),
	type,
	has_children: children,
	[type]: payload,
});
const paragraph = (n: number, text: string) =>
	block(n, "paragraph", { rich_text: rich(text) });
const list = (results: unknown[]) => ({
	results,
	has_more: false,
	next_cursor: null,
});

/** Exercise the collector's actual page-to-record path with only invented block replies. */
async function collectBody(
	root: unknown[],
	nested: Record<string, unknown[]> = {},
) {
	const records: RecordData[] = [];
	const reads: string[] = [];
	const io: NotionIO = {
		now: () => Date.parse("2026-03-01T00:00:00.000Z"),
		read: async (path, _fixtureToken, init) => {
			if (path === "/search")
				return list(init.body?.filter?.in_trash ? [] : [page]);
			const match = /^\/blocks\/([^/?]+)\/children\?/u.exec(path);
			assert.ok(match, `unexpected synthetic read ${path}`);
			const blockId = decodeURIComponent(match[1] as string);
			reads.push(blockId);
			assert.ok(blockId === PAGE || Object.hasOwn(nested, blockId));
			return list(blockId === PAGE ? root : nested[blockId]!);
		},
	};
	await collectNotion(
		{
			credentials: { NOTION_API_TOKEN: "invented-fixture" },
			emit: async (_message: EmittedMessage) => undefined,
			emitRecord: async (stream: string, record: RecordData) => {
				assert.equal(stream, "pages");
				records.push(record);
			},
			progress: async () => undefined,
			requested: new Map([["pages", { name: "pages" }]]),
			state: {},
		} as unknown as Parameters<typeof collectNotion>[0],
		io,
	);
	assert.equal(records.length, 1);
	assert.equal(records[0]?.id, PAGE);
	assert.equal(records[0]?.title, "Synthetic notebook");
	return { body: records[0]?.body_text, reads };
}

test("table rows are copied in order, with each cell's full rich text", async () => {
	const result = await collectBody(
		[
			paragraph(3, "Before table"),
			block(2, "table", { table_width: 2 }, true),
			paragraph(4, "After table"),
		],
		{
			[TABLE]: [
				block(5, "table_row", {
					cells: [rich("First", " name"), rich("Amount")],
				}),
				block(6, "table_row", { cells: [rich("Example"), rich("12")] }),
			],
		},
	);
	assert.deepEqual(result.reads, [PAGE, TABLE]);
	assert.equal(
		result.body,
		"Before table\nFirst name | Amount\nExample | 12\nAfter table",
	);
});

test("code and media captions remain beside their own blocks in reading order", async () => {
	const result = await collectBody([
		paragraph(3, "Before media"),
		block(4, "image", {
			caption: rich("Figure ", "one"),
			type: "external",
			external: { url: "https://example.invalid/image" },
		}),
		block(5, "code", {
			rich_text: rich("let value = 1;"),
			caption: rich("Example ", "code"),
		}),
		paragraph(6, "After media"),
	]);
	assert.equal(
		result.body,
		"Before media\nFigure one\nlet value = 1;\nExample code\nAfter media",
	);
});

test("equation blocks keep their mathematical expression between adjacent paragraphs", async () => {
	const result = await collectBody([
		paragraph(3, "Before equation"),
		block(4, "equation", { expression: "x^2 + y^2 = z^2" }),
		paragraph(5, "After equation"),
	]);
	assert.equal(result.body, "Before equation\nx^2 + y^2 = z^2\nAfter equation");
});
