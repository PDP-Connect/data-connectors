// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { makeEmitRecord } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { makeRecordingEmit } from "../../packages/polyfill-connectors/src/test-harness.ts";
import { createExportReader } from "./api.ts";
import { collectReadwise } from "./index.ts";
import { validateRecord } from "./schemas.ts";
import { encodeText } from "./text.ts";

test("Readwise text encoding preserves readable Unicode and line breaks", () => {
	const readable = "first\tline\nsecond\rline \u{1F4D6}";
	assert.equal(encodeText(readable), readable);
});

test("Readwise text encoding distinguishes a literal escape from a rewritten code unit", () => {
	const text = String.raw`literal \u0001` + " actual \u0001 lone \uD800";
	assert.equal(
		encodeText(text),
		String.raw`literal \u005Cu0001 actual \u0001 lone \uD800`,
	);
});

const SYNTHETIC_BOOK_METADATA = {
	text_encoding: "pdpp-safe-escape-v1",
	id: "14",
	title: "Example",
	author: null,
	category: null,
	source: null,
	cover_image_url: null,
	source_url: null,
	readwise_url: null,
	document_note: null,
	summary: null,
	asin: null,
	tags: [],
	is_deleted: false,
};

test("book schema rejects a nonnumeric metadata id", () => {
	assert.equal(
		validateRecord("books", { ...SYNTHETIC_BOOK_METADATA, id: "example" }).ok,
		false,
	);
	assert.equal(validateRecord("books", SYNTHETIC_BOOK_METADATA).ok, true);
});

test("book schema requires an explicit boolean deletion marker", () => {
	assert.equal(
		validateRecord("books", {
			...SYNTHETIC_BOOK_METADATA,
			is_deleted: undefined,
		}).ok,
		false,
	);
	assert.equal(
		validateRecord("books", { ...SYNTHETIC_BOOK_METADATA, is_deleted: false })
			.ok,
		true,
	);
});

function fixtureContext(state: Record<string, unknown> = {}) {
	const recording = makeRecordingEmit(validateRecord);
	return {
		...recording,
		credentials: { READWISE_ACCESS_TOKEN: "fixture-token" },
		collectionMode: "incremental" as const,
		emittedAt: "2026-11-06T00:00:00.000Z",
		requested: new Map([
			["books", { name: "books" }],
			["highlights", { name: "highlights" }],
		]),
		state,
		progress: async () => {},
	};
}

test("adding highlights backfills history and still emits book deletions", async () => {
	const ctx = fixtureContext({
		books: { updated_after: "2026-11-05T00:00:00.000Z" },
	});
	const emitter = makeEmitRecord({
		requested: ctx.requested,
		emit: ctx.emit,
		emittedAt: ctx.emittedAt,
		validateRecord,
		isTombstone: (_stream, data) => data.is_deleted === true,
		timeRangeFieldFor: () => null,
	});
	const read = createExportReader(async (input) => {
		const { searchParams } = new URL(String(input));
		const includesHistory = !searchParams.has("updatedAfter");
		const includesDeleted = searchParams.get("includeDeleted") === "true";
		return Response.json({
			nextPageCursor: null,
			results: [
				...(includesHistory
					? [
							{
								user_book_id: 11,
								highlights: [{ id: 101, text: "Older highlight" }],
							},
						]
					: []),
				...(includesDeleted
					? [{ user_book_id: 12, is_deleted: true, highlights: [] }]
					: []),
			],
		});
	});
	await collectReadwise(
		{ ...ctx, emitRecord: emitter.emit, isRecordSelected: emitter.isSelected },
		read,
	);
	assert.deepEqual(
		ctx.protocolMessages
			.filter((message) => message.type === "RECORD")
			.map(({ stream, key, op }) => [stream, key, op]),
		[
			["books", "11", undefined],
			["highlights", "101", undefined],
			["books", "12", "delete"],
		],
	);
	assert.deepEqual(
		ctx.protocolMessages
			.filter((message) => message.type === "STATE")
			.map((message) => message.stream),
		["books", "highlights"],
	);
});

test("uses the oldest requested checkpoint and preserves numeric cursor zero", async () => {
	const ctx = fixtureContext({
		books: { updated_after: "2026-11-04T00:00:00.000Z" },
		highlights: { updated_after: "2026-11-05T00:00:00.000Z" },
	});
	const urls: URL[] = [];
	const read = createExportReader(
		async (input) => {
			urls.push(new URL(String(input)));
			return Response.json({
				results: [],
				nextPageCursor: urls.length === 1 ? 0 : null,
			});
		},
		async () => {},
	);
	await collectReadwise(ctx, read);
	assert.equal(urls.length, 2);
	assert.equal(
		urls[0]?.searchParams.get("updatedAfter"),
		"2026-11-04T00:00:00.000Z",
	);
	assert.equal(urls[1]?.searchParams.get("pageCursor"), "0");
	assert.equal(urls[1]?.searchParams.get("includeDeleted"), "true");
});

test("coverage counts records and tombstones the runtime accepted and only checkpoints complete streams", async () => {
	const ctx = fixtureContext();
	const emitter = makeEmitRecord({
		requested: ctx.requested,
		emit: ctx.emit,
		emittedAt: ctx.emittedAt,
		validateRecord,
		isTombstone: (_stream, data) => data.is_deleted === true,
		timeRangeFieldFor: () => null,
	});
	const read = createExportReader(
		async () =>
			Response.json({
				nextPageCursor: null,
				results: [
					{
						user_book_id: 11,
						highlights: [
							{ id: 101, text: "A synthetic highlight." },
							{ id: 102, created_at: "2024-01-01" },
							{ id: 103, is_deleted: true },
						],
					},
				],
			}),
		async () => {},
	);
	await collectReadwise(
		{ ...ctx, emitRecord: emitter.emit, isRecordSelected: emitter.isSelected },
		read,
	);
	assert.deepEqual(
		ctx.protocolMessages
			.filter((message) => message.type === "RECORD")
			.map(({ stream, key, op }) => [stream, key, op]),
		[
			["books", "11", undefined],
			["highlights", "101", undefined],
			["highlights", "103", "delete"],
		],
	);
	assert.deepEqual(
		ctx.protocolMessages
			.filter((message) => message.type === "DETAIL_COVERAGE")
			.map(({ stream, considered, covered }) => [stream, considered, covered]),
		[
			["books", 1, 1],
			["highlights", 3, 2],
		],
	);
	assert.deepEqual(
		ctx.protocolMessages
			.filter((message) => message.type === "STATE")
			.map(({ stream }) => stream),
		["books"],
	);
});

for (const { end, error } of [
	{ end: { nextPageCursor: null }, error: "readwise_invalid_export" },
	{
		end: { nextPageCursor: "again", results: [] },
		error: "readwise_pagination_cycle",
	},
]) {
	test(error + " cannot advance either stream", async () => {
		const ctx = fixtureContext();
		const pages = [{ nextPageCursor: "again", results: [] }, end];
		const read = createExportReader(
			async () => Response.json(pages.shift()),
			async () => {},
		);
		await assert.rejects(collectReadwise(ctx, read), { message: error });
		assert.equal(
			ctx.protocolMessages.some((message) => message.type === "STATE"),
			false,
		);
	});
}

test("no selected streams means no Readwise request or protocol output", async () => {
	const ctx = fixtureContext();
	const noRead = async () => {
		throw new Error("unexpected_read");
	};
	await collectReadwise(
		{ ...ctx, requested: new Map(), credentials: {} },
		noRead,
	);
	assert.deepEqual(ctx.protocolMessages, []);
});

test("a complete empty export checkpoints only the requested stream with measured zero coverage", async () => {
	const state = { books: { updated_after: "2026-11-05T00:00:00.000Z" } };
	const ctx = fixtureContext(state);
	const requests: Array<[string | null, string | null]> = [];
	await collectReadwise(
		{ ...ctx, requested: new Map([["books", { name: "books" }]]) },
		async (_credential, cursor, updatedAfter) => {
			requests.push([cursor, updatedAfter]);
			return { results: [], nextPageCursor: null };
		},
	);
	assert.deepEqual(requests, [[null, "2026-11-05T00:00:00.000Z"]]);
	assert.deepEqual(
		ctx.protocolMessages.map((message) => message.type),
		["DETAIL_COVERAGE", "STATE"],
	);
	const [coverage, checkpoint] = ctx.protocolMessages;
	assert.equal(coverage?.type, "DETAIL_COVERAGE");
	assert.equal(coverage.stream, "books");
	assert.equal(coverage.considered, 0);
	assert.equal(coverage.covered, 0);
	assert.equal(checkpoint?.type, "STATE");
	assert.equal(checkpoint.stream, "books");
	assert.deepEqual(checkpoint.cursor, {
		updated_after: "2026-11-05T23:55:00.000Z",
	});
	assert.deepEqual(state, {
		books: { updated_after: "2026-11-05T00:00:00.000Z" },
	});
});

test("a large second page that truncates mid-stream emits parsed books but never checkpoints", async () => {
	const ctx = fixtureContext();
	const cursors: Array<string | null> = [];
	const complete = JSON.stringify({
		user_book_id: 12,
		highlights: [{ id: 102, text: "z".repeat(500) }],
	});
	const read = createExportReader(
		async (input) => {
			const cursor = new URL(String(input)).searchParams.get("pageCursor");
			cursors.push(cursor);
			if (cursor === null) {
				return Response.json({
					nextPageCursor: "p2",
					results: [
						{ user_book_id: 11, highlights: [{ id: 101, text: "first" }] },
					],
				});
			}
			// One complete book, then the page is cut off mid-book.
			return new Response(
				`{"results":[${complete},{"user_book_id":13,"highlights":[{"id":103,"text":"cut`,
			);
		},
		async () => {},
		{ maxUnparsedChars: 32 },
	);
	const emitter = makeEmitRecord({
		requested: ctx.requested,
		emit: ctx.emit,
		emittedAt: ctx.emittedAt,
		validateRecord,
		isTombstone: (_stream, data) => data.is_deleted === true,
		timeRangeFieldFor: () => null,
	});
	await assert.rejects(
		collectReadwise(
			{
				...ctx,
				emitRecord: emitter.emit,
				isRecordSelected: emitter.isSelected,
			},
			read,
		),
		{ message: "readwise_invalid_export" },
	);
	assert.deepEqual(cursors, [null, "p2"]);
	// Records parsed before the cut were emitted under their usual ids and
	// will be re-emitted next run; no STATE means the saved cursor did not
	// advance past the uncommitted page.
	assert.deepEqual(
		ctx.protocolMessages
			.filter((message) => message.type === "RECORD")
			.map(({ stream, key }) => [stream, key]),
		[
			["books", "11"],
			["highlights", "101"],
			["books", "12"],
			["highlights", "102"],
		],
	);
	assert.equal(
		ctx.protocolMessages.some((message) => message.type === "STATE"),
		false,
	);
});

/** Serves one export page in ten pieces, `gapMs` apart, over real HTTP. */
async function withSlowPage(
	gapMs: number,
	stallAfter: number | null,
	use: (fetchPage: typeof fetch) => Promise<void>,
): Promise<void> {
	const body = JSON.stringify({
		nextPageCursor: null,
		results: [{ user_book_id: 21, highlights: [] }],
	});
	const size = Math.ceil(body.length / 10);
	const server = createServer(async (_request, response) => {
		response.writeHead(200, { "Content-Type": "application/json" });
		for (let piece = 0; piece < 10; piece += 1) {
			if (piece === stallAfter) return;
			response.write(body.slice(piece * size, (piece + 1) * size));
			await new Promise((resolve) => setTimeout(resolve, gapMs));
		}
		response.end();
	});
	await new Promise<void>((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve()),
	);
	const { port } = server.address() as AddressInfo;
	try {
		await use((_input, init) => fetch(`http://127.0.0.1:${port}/`, init));
	} finally {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
	}
}

test("a page that takes longer than the time limit still imports while data keeps arriving", async () => {
	await withSlowPage(200, null, async (fetchPage) => {
		const read = createExportReader(fetchPage, async () => {}, {
			silenceMs: 1_000,
		});
		const started = performance.now();
		const page = await read("synthetic-token", null, null);
		assert.ok(
			performance.now() - started > 1_000,
			"the read outlasts the limit",
		);
		assert.deepEqual(
			page.results.map((book) => book.user_book_id),
			[21],
		);
	});
});

test("a page that stops arriving fails with a retryable timeout", async () => {
	await withSlowPage(1, 5, async (fetchPage) => {
		const read = createExportReader(fetchPage, async () => {}, {
			silenceMs: 200,
		});
		await assert.rejects(read("synthetic-token", null, null), /timeout/);
	});
});
