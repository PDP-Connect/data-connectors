// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type {
	EmittedMessage,
	RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { collectNotion, type NotionIO } from "./collect.ts";
import { validateRecord } from "./schemas.ts";

const id = (n: number) =>
	`11111111-2222-4333-8444-${n.toString(16).padStart(12, "0")}`;
const DB = id(1);
const OTHER = id(2);
const EARLY = id(20);
const LATER = id(10);
const STABLE = id(30);
const at = (n: number) => new Date(Date.UTC(2026, 0, n)).toISOString();
const text = (title: string) => [{ plain_text: title }];
const list = (results: unknown[]) => ({
	results,
	has_more: false,
	next_cursor: null,
});

function source(
	sourceId: string,
	databaseId: string,
	created: number,
	edited: number,
	names: string[],
) {
	return {
		id: sourceId,
		object: "data_source",
		parent: { type: "database_id", database_id: databaseId },
		title: text("Invented source"),
		properties: Object.fromEntries(
			names.map((name) => [name, { type: "text" }]),
		),
		created_time: at(created),
		last_edited_time: at(edited),
		archived: false,
		in_trash: false,
	};
}

test("later data source edits do not reorder an existing database's columns across ordinary syncs", async () => {
	let state: Record<string, unknown> = {};
	const stored = new Map<string, RecordData>();
	let step = 0;
	const first = () => source(EARLY, DB, 1, step === 0 ? 1 : 8, ["Name", "Due"]);
	const second = () =>
		source(
			LATER,
			DB,
			2,
			step === 0 ? 2 : 5,
			step === 0 ? ["Name", "Score"] : ["Name", "Score", "Notes"],
		);
	const other = () => source(STABLE, OTHER, 3, 3, ["Title"]);
	const io: NotionIO = {
		now: () => Date.parse(at(20)),
		read: async (path, _fixtureToken, init) => {
			if (path === "/search") {
				if (init.body?.filter?.in_trash) return list([]);
				return list(
					step === 1
						? [first(), other(), second()]
						: [second(), first(), other()],
				);
			}
			const databaseId = path.split("/").at(-1);
			assert.ok(databaseId === DB || databaseId === OTHER);
			return {
				id: databaseId,
				object: "database",
				title: text(
					databaseId === DB ? "Invented planning" : "Invented journal",
				),
				parent: { type: "page_id", page_id: id(99) },
				url: null,
				archived: false,
				in_trash: false,
				created_time: at(databaseId === DB ? 1 : 3),
				last_edited_time: at(databaseId === DB && step > 0 ? 8 : 3),
				data_sources: (databaseId === DB ? [EARLY, LATER] : [STABLE]).map(
					(id) => ({ id }),
				),
			};
		},
	};
	const sync = async () => {
		let nextState: Record<string, unknown> | undefined;
		await collectNotion(
			{
				credentials: { NOTION_API_TOKEN: "invented-fixture" },
				emit: async (message: EmittedMessage) => {
					if (message.type === "STATE")
						nextState = { ...state, [message.stream]: message.cursor };
				},
				emitRecord: async (stream: string, row: RecordData) => {
					assert.equal(stream, "databases");
					assert.equal(validateRecord(stream, row).ok, true);
					stored.set(String(row.id), row);
				},
				progress: async () => undefined,
				requested: new Map([["databases", { name: "databases" }]]),
				state,
			} as unknown as Parameters<typeof collectNotion>[0],
			io,
		);
		assert.ok(
			nextState,
			"a normal completed synthetic read produces saved state",
		);
		state = nextState;
	};
	await sync();
	assert.deepEqual(stored.get(DB)?.property_names, ["Name", "Due", "Score"]);
	step = 1;
	await sync();
	step = 2; // Same metadata, but the provider lists source rows in the other order.
	await sync();
	assert.deepEqual(
		[...stored.entries()]
			.map(([key, value]) => [key, value.title, value.property_names])
			.sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
		[
			[DB, "Invented planning", ["Name", "Due", "Score", "Notes"]],
			[OTHER, "Invented journal", ["Title"]],
		],
	);
});
