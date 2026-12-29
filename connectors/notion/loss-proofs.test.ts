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

function page(
	n: number,
	title: string,
	edited: string,
	created = "2026-01-01T00:00:00.000Z",
) {
	return {
		id: id(n),
		object: "page",
		parent: { type: "workspace", workspace: true },
		properties: { Name: { type: "title", title: [{ plain_text: title }] } },
		url: null,
		archived: false,
		in_trash: false,
		created_time: created,
		last_edited_time: edited,
		created_by: null,
		last_edited_by: null,
	};
}

function blocks(text: string | null) {
	return {
		results:
			text === null
				? []
				: [
						{
							id: id(900),
							type: "paragraph",
							has_children: false,
							paragraph: { rich_text: [{ plain_text: text }] },
						},
					],
		has_more: false,
		next_cursor: null,
	};
}

/** One direct collect call; `stored` and `state` are what the host keeps. */
async function syncPages(
	stored: Map<string, RecordData>,
	state: Record<string, unknown>,
	io: NotionIO,
	collectionMode?: "full_refresh",
): Promise<void> {
	await collectNotion(
		{
			collectionMode,
			credentials: { NOTION_API_TOKEN: "fictional-fixture" },
			emit: async (message: EmittedMessage) => {
				if (message.type === "STATE") state[message.stream] = message.cursor;
			},
			emitRecord: async (_stream: string, data: RecordData) => {
				stored.set(String(data.id), data);
			},
			progress: async () => undefined,
			requested: new Map([["pages", { name: "pages" }]]),
			state,
		} as unknown as Parameters<typeof collectNotion>[0],
		io,
	);
}

function pageIO(
	pages: () => unknown[],
	body: (pageId: string) => string | null,
): NotionIO {
	return {
		read: async (path, _token, init) => {
			if (path === "/search") {
				return {
					results: init.body?.filter?.in_trash ? [] : pages(),
					has_more: false,
					next_cursor: null,
				};
			}
			const match = /^\/blocks\/([^/?]+)/u.exec(path);
			assert.ok(match, `unexpected fictional read ${path}`);
			return blocks(body(match[1] as string));
		},
	};
}

test("a body change that does not move the page metadata is never read again", async () => {
	// Two edits in one minute share a last_edited_time, because the service
	// rounds it to the minute. The same answer comes back when a child page,
	// a synced block or a page mention inside the body is renamed: the
	// parent page's search row does not move, but its block text does.
	const edited = "2026-08-12T01:00:00.000Z";
	let now = Date.parse(edited) + 20_000;
	let reads = 0;
	let text = "first version";
	const io = pageIO(
		() => [page(1, "Plan", edited)],
		() => {
			reads++;
			return text;
		},
	);
	const timed = { ...io, now: () => now };
	const stored = new Map<string, RecordData>();
	const state: Record<string, unknown> = {};
	await syncPages(stored, state, timed);
	assert.equal(stored.get(id(1))?.body_text, "first version");

	text = "second version";
	now += 6 * 60_000;
	await syncPages(stored, state, timed);
	await syncPages(stored, state, timed);
	await syncPages(stored, state, timed);
	assert.equal(
		stored.get(id(1))?.body_text,
		"second version",
		"two more healthy syncs bring the new body",
	);
	assert.equal(reads, 2, "one recheck then no further block requests");
});

test("one empty block listing replaces the full body and is never repaired", async () => {
	let title = "Plan";
	let edited = "2026-08-12T01:00:00.000Z";
	let text: string | null = "the full text";
	let reads = 0;
	const io = pageIO(
		() => [page(1, title, edited)],
		() => {
			reads++;
			return text;
		},
	);
	const stored = new Map<string, RecordData>();
	const state: Record<string, unknown> = {};
	await syncPages(stored, state, io);
	assert.equal(stored.get(id(1))?.body_text, "the full text");

	// The page is edited, and that once its nested blocks come back empty
	// instead of refusing: a valid, shorter answer.
	title = "Plan, revised";
	edited = "2026-08-12T02:00:00.000Z";
	text = null;
	await syncPages(stored, state, io);

	assert.equal(
		reads,
		3,
		"two valid empty reads before accepting the empty body",
	);
	assert.equal(stored.get(id(1))?.body_text, "");
	// The blocks answer in full again, but the metadata no longer moves.
	text = "the full text";
	await syncPages(stored, state, io);
	await syncPages(stored, state, io);
	assert.equal(
		stored.get(id(1))?.body_text,
		"the full text",
		"the shorter body does not stay for good",
	);
	assert.equal(reads, 4, "one next-sync recheck then no further reads");
});

test("one transient empty response is repaired immediately and does not need next-sync recheck", async () => {
	const stored = new Map<string, RecordData>();
	const state: Record<string, unknown> = {};
	let title = "Plan",
		attempts = 0;
	const io = pageIO(
		() => [page(1, title, "2026-08-12T01:00:00.000Z")],
		() => {
			attempts++;
			return attempts === 2 ? null : "full body";
		},
	);
	await syncPages(stored, state, io);
	title = "Edited plan";
	await syncPages(stored, state, io);
	assert.equal(stored.get(id(1))?.body_text, "full body");
	await syncPages(stored, state, io);
	assert.equal(attempts, 3);
});
test("a genuinely empty page is accepted and settles after its one extra next-sync read", async () => {
	const stored = new Map<string, RecordData>();
	const state: Record<string, unknown> = {};
	let title = "Plan",
		reads = 0;
	let text: string | null = "full body";
	const io = pageIO(
		() => [page(1, title, "2026-08-12T01:00:00.000Z")],
		() => {
			reads++;
			return text;
		},
	);
	await syncPages(stored, state, io);
	title = "Empty plan";
	text = null;
	await syncPages(stored, state, io);
	assert.equal(stored.get(id(1))?.body_text, "");
	assert.equal(reads, 3);
	await syncPages(stored, state, io);
	await syncPages(stored, state, io);
	assert.equal(reads, 4);
});
test("a position of an older version reads no unchanged page, and one empty answer does not replace its text", async () => {
	const stored = new Map<string, RecordData>();
	const state: Record<string, unknown> = {};
	let title = "Plan",
		reads = 0;
	let text: string | null = "full body";
	const io = pageIO(
		() => [page(1, title, "2026-08-12T01:00:00.000Z")],
		() => {
			reads++;
			return text;
		},
	);
	await syncPages(stored, state, io);
	const prior = state.pages as Record<string, unknown>;
	state.pages = {
		last_edited_time: prior.last_edited_time,
		delivered_edits: prior.delivered_edits,
	};
	await syncPages(stored, state, io);
	assert.equal(reads, 1);
	title = "Edited plan";
	text = null;
	await syncPages(stored, state, io);
	assert.equal(reads, 3, "the empty answer is asked for once more");
	text = "full body";
	await syncPages(stored, state, io);
	assert.equal(stored.get(id(1))?.body_text, "full body");
	await syncPages(stored, state, io);
	assert.equal(reads, 4);
});

test("a paused full refresh still knows which pages had text", async () => {
	const stored = new Map<string, RecordData>();
	const state: Record<string, unknown> = {};
	const edited = "2026-08-12T01:00:00.000Z";
	let limited = false;
	let empty = false;
	const io = pageIO(
		() => [page(1, "One", edited), page(2, "Two", edited), page(3, "Three", edited)],
		(pageId) => {
			if (limited && pageId === id(2)) throw new Error("notion_rate_limited");
			return empty && pageId === id(3) ? null : "full body";
		},
	);
	await syncPages(stored, state, io);
	limited = true;
	await syncPages(stored, state, io, "full_refresh");
	limited = false;
	empty = true;
	await syncPages(stored, state, io);
	empty = false;
	await syncPages(stored, state, io);
	assert.equal(stored.get(id(3))?.body_text, "full body");
});

test("a rate limit after a page that was just edited pauses the sync", async () => {
	const stored = new Map<string, RecordData>();
	const state: Record<string, unknown> = {};
	const edited = "2026-08-12T01:00:00.000Z";
	let limited = true;
	const io = {
		...pageIO(
			() => [page(1, "One", edited), page(2, "Two", "2026-01-02T00:00:00.000Z")],
			(pageId) => {
				if (limited && pageId === id(2)) throw new Error("notion_rate_limited");
				return "full body";
			},
		),
		now: () => Date.parse(edited) + 60_000,
	};
	await syncPages(stored, state, io);
	assert.equal(stored.size, 1);
	assert.ok(state.pages, "the position is saved");
	limited = false;
	await syncPages(stored, state, io);
	assert.equal(stored.size, 2);
});

test("two reads inside the edit window stay unsettled until a safe observation", async () => {
	const stored = new Map<string, RecordData>();
	const state: Record<string, unknown> = {};
	const edited = "2026-08-12T01:00:00.000Z";
	let now = Date.parse(edited) + 10_000,
		reads = 0;
	let text = "first";
	const io = {
		...pageIO(
			() => [page(1, "Plan", edited)],
			() => {
				reads++;
				return text;
			},
		),
		now: () => now,
	};
	await syncPages(stored, state, io);
	now += 10_000;
	text = "second";
	await syncPages(stored, state, io);
	now += 6 * 60_000;
	text = "third";
	await syncPages(stored, state, io);
	await syncPages(stored, state, io);
	assert.equal(stored.get(id(1))?.body_text, "third");
	assert.equal(reads, 3);
});

test("temporary read failure during the empty confirmation keeps the previous record", async () => {
	const stored = new Map<string, RecordData>();
	const state: Record<string, unknown> = {};
	let title = "Plan",
		reads = 0;
	const io = pageIO(
		() => [page(1, title, "2026-08-12T01:00:00.000Z")],
		() => {
			reads++;
			if (reads === 2) return null;
			if (reads === 3)
				throw new Error("notion_http_503: fictional temporary failure");
			return reads === 1 ? "original body" : "corrected body";
		},
	);
	await syncPages(stored, state, io);
	title = "Edited plan";
	await syncPages(stored, state, io);
	assert.equal(stored.get(id(1))?.body_text, "original body");
	await syncPages(stored, state, io);
	assert.equal(stored.get(id(1))?.body_text, "corrected body");
	assert.equal(reads, 4);
});

for (const [name, away] of [
	["was in the trash", { archived: true, in_trash: true }],
	["was missing from the search for one sync", "absent"],
	["could not be read for a while", null],
] as const) {
	test(`a page that ${name} does not lose its text to one empty answer`, async () => {
		const stored = new Map<string, RecordData>();
		const state: Record<string, unknown> = {};
		let trashed = false;
		let title = "Plan";
		let body: () => string | null = () => "full body";
		const row = () => ({
			...page(1, title, "2026-08-12T01:00:00.000Z"),
			...(trashed && away !== "absent" ? away : {}),
		});
		const io: NotionIO = {
			read: async (path, token, init, ...rest) => {
				if (path === "/search")
					return {
						results:
							!(trashed && away === "absent") &&
							Boolean(init.body?.filter?.in_trash) === trashed
								? [row()]
								: [],
						has_more: false,
						next_cursor: null,
					};
				return pageIO(() => [], () => body()).read(path, token, init, ...rest);
			},
		};
		await syncPages(stored, state, io);
		if (away) {
			trashed = true;
			await syncPages(stored, state, io);
			trashed = false;
		} else {
			title = "Plan, revised";
			body = () => {
				throw new Error("notion_http_503: fictional temporary failure");
			};
			await syncPages(stored, state, io);
		}
		let answers = 0;
		body = () => (answers++ === 0 ? null : "full body");
		await syncPages(stored, state, io);
		await syncPages(stored, state, io);
		assert.equal(stored.get(id(1))?.body_text, "full body");
	});
}
