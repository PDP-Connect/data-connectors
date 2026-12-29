// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Regression tests for P0 correctness bug: repeated-page guard must detect
 * identity-based repetition (the full ordered page of item IDs), not just
 * equal counts and not just the first item's identity.
 *
 * Normal pagination: 500 items on page 1, 500 different items on page 2 MUST succeed.
 * Repeated page: same items returned twice (pagination doesn't advance) MUST fail,
 * including when only the tail repeats but the first item differs.
 */

import assert from "node:assert/strict";
import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import { test } from "node:test";
import type {
	CollectContext,
	EmittedMessage,
	RecordData,
	StreamScope,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { collect, collectItems } from "./index.ts";

/** Build a real CollectContext — same protocol shape runConnector() builds. */
function makeContext({
	credentials,
	state = { libraries: {}, items: {} },
	streams,
}: {
	readonly credentials: Record<string, string>;
	readonly state?: Record<string, unknown>;
	readonly streams: readonly StreamScope[];
}): {
	readonly ctx: CollectContext;
	readonly messages: EmittedMessage[];
	readonly records: Array<{ data: RecordData; stream: string }>;
} {
	const messages: EmittedMessage[] = [];
	const records: Array<{ data: RecordData; stream: string }> = [];
	return {
		messages,
		records,
		ctx: {
			assist: () => Promise.resolve("asst_test"),
			capture: null,
			completeAssistance: () => Promise.resolve(),
			credentials,
			detailGaps: [],
			emit: (msg) => {
				messages.push(msg);
				return Promise.resolve();
			},
			emitRecord: (stream, data) => {
				records.push({ data, stream });
				return Promise.resolve();
			},
			emittedAt: "2026-06-11T00:00:00.000Z",
			progress: (message, extra = {}) => {
				messages.push({ type: "PROGRESS", message, ...extra });
				return Promise.resolve();
			},
			requested: new Map(streams.map((stream) => [stream.name, stream])),
			requestDetailGapPage: () => Promise.resolve([]),
			scope: { streams },
			sendInteraction: () =>
				Promise.resolve({
					request_id: "int_test",
					status: "cancelled",
					type: "INTERACTION_RESPONSE",
				}),
			state,
		},
	};
}

/** Minimal Jellyfin-shaped fake server: System/Info, Users, library Views, and a
 *  paginated Items endpoint driven by an injected page-producing function. */
function startPagedServer(
	pageForStartIndex: (
		startIndex: number,
		libraryId: string,
		params: URLSearchParams,
	) => {
		items: ({ Id: string; Name: string } & Record<string, unknown>)[];
		total: number;
		raw?: string;
	},
	options: { libraryIds?: readonly string[]; onViews?: () => void } = {},
): Promise<{ stop: () => Promise<void>; url: Promise<string> }> {
	let server: any;
	let port = 0;

	const urlPromise = new Promise<string>((resolve, reject) => {
		server = createServer((req: IncomingMessage, res: ServerResponse) => {
			const path = req.url || "";

			if (path === "/System/Info") {
				res.writeHead(200);
				res.end(
					JSON.stringify({
						Id: "test",
						ServerName: "Test",
						Version: "10.11.11",
					}),
				);
				return;
			}

			if (path === "/Users") {
				res.writeHead(200);
				res.end(JSON.stringify([{ Id: "user-123", Name: "Test" }]));
				return;
			}

			if (path === "/Users/user-123/Views") {
				options.onViews?.();
				res.writeHead(200);
				res.end(
					JSON.stringify({
						Items: options.libraryIds?.map((id) => ({ Id: id, Name: id })) ?? [
							{ Id: "lib1", Name: "Lib1" },
						],
					}),
				);
				return;
			}

			if (path.includes("/Users/user-123/Items")) {
				const url = new URL(path, `http://localhost:${port}`);
				const startIndex = Number.parseInt(
					url.searchParams.get("StartIndex") || "0",
					10,
				);
				const { items, total, raw } = pageForStartIndex(
					startIndex,
					url.searchParams.get("ParentId") ?? "",
					url.searchParams,
				);
				res.writeHead(200);
				res.end(
					raw ?? JSON.stringify({ Items: items, TotalRecordCount: total }),
				);
				return;
			}

			res.writeHead(404);
			res.end();
		});

		server.listen(0, "127.0.0.1", () => {
			({ port } = server.address() as { port: number });
			resolve(`http://127.0.0.1:${port}`);
		});

		server.on("error", reject);
	});

	return Promise.resolve({
		stop: () =>
			new Promise<void>((resolve, reject) => {
				server.close((err: any) => (err ? reject(err) : resolve()));
			}),
		url: urlPromise,
	});
}

test("regression: two distinct full pages of equal size must succeed (normal pagination)", async () => {
	const server = await startPagedServer((startIndex) => {
		if (startIndex === 0) {
			return {
				items: Array.from({ length: 500 }, (_, i) => ({
					Id: `item-${i}`,
					Name: `Item ${i}`,
				})),
				total: 1000,
			};
		}
		if (startIndex === 500) {
			return {
				items: Array.from({ length: 500 }, (_, i) => ({
					Id: `item-${500 + i}`,
					Name: `Item ${500 + i}`,
				})),
				total: 1000,
			};
		}
		return { items: [], total: 1000 };
	});
	const baseUrl = await server.url;

	try {
		let threwError = false;
		let errorMsg = "";

		const { ctx, records } = makeContext({
			credentials: { base_url: baseUrl, secret: "test-key" },
			streams: [{ name: "items" }],
		});

		await collect(ctx).catch((e) => {
			threwError = true;
			errorMsg = (e as any).message || String(e);
		});

		assert.ok(
			!threwError,
			`Should succeed with two distinct equal-sized pages, got error: ${errorMsg}`,
		);
		const itemRecords = records.filter((r) => r.stream === "items");
		assert.equal(
			itemRecords.length,
			1000,
			`Should emit all 1000 items from two distinct pages, got ${itemRecords.length}`,
		);
	} finally {
		await server.stop();
	}
});

test("regression: repeated identical page ends incomplete and retryable", async () => {
	const server = await startPagedServer(() => ({
		// Always return the SAME 100 items regardless of StartIndex; claims a huge total.
		items: Array.from({ length: 100 }, (_, i) => ({
			Id: `item-${i}`,
			Name: `Item ${i}`,
		})),
		total: 50_000,
	}));
	const baseUrl = await server.url;

	try {
		const { ctx, messages } = makeContext({
			credentials: { base_url: baseUrl, secret: "test-key" },
			streams: [{ name: "items" }],
		});

		await collect(ctx);

		const { state, skip } = itemsStateOrSkip(messages);
		assert.equal(state, false);
		assert.ok(skip?.type === "SKIP_RESULT");
		assert.deepEqual(skip.recovery_hint, {
			action: "retry_by_runtime",
			retryable: true,
		});
	} finally {
		await server.stop();
	}
});

test("regression: distinct pages that happen to share a first item ID must still succeed", async () => {
	// Page 1 = [shared, page1-0, page1-1, ..., page1-498] (500 distinct items)
	// Page 2 = [shared, page2-0, page2-1, ..., page2-498] (shares only the first item's
	//           ID — 499/500 items are genuinely different). A first-item-only guard
	//           would wrongly reject this page as non-advancing since it compares only
	//           the shared first item. A full ordered-ID fingerprint correctly accepts
	//           it, since the full sequences differ. This is the discriminating case:
	//           it is the one place first-item-only and full-sequence-fingerprint
	//           genuinely disagree — see index.ts's `pageFingerprint`.
	const server = await startPagedServer((startIndex) => {
		if (startIndex === 0) {
			return {
				items: [
					{ Id: "shared-first", Name: "Shared" },
					...Array.from({ length: 499 }, (_, i) => ({
						Id: `page1-${i}`,
						Name: `P1 ${i}`,
					})),
				],
				total: 1000,
			};
		}
		if (startIndex === 500) {
			return {
				items: [
					{ Id: "shared-first", Name: "Shared" },
					...Array.from({ length: 499 }, (_, i) => ({
						Id: `page2-${i}`,
						Name: `P2 ${i}`,
					})),
				],
				total: 1000,
			};
		}
		return { items: [], total: 1000 };
	});
	const baseUrl = await server.url;

	try {
		let threwError = false;
		let errorMsg = "";

		const { ctx, records, messages } = makeContext({
			credentials: { base_url: baseUrl, secret: "test-key" },
			streams: [{ name: "items" }],
		});

		await collect(ctx).catch((e) => {
			threwError = true;
			errorMsg = (e as any).message || String(e);
		});

		assert.ok(
			!threwError,
			`Pages that differ in 499/500 items must not be flagged as repeated, got error: ${errorMsg}`,
		);
		const itemRecords = records.filter((r) => r.stream === "items");
		assert.equal(
			itemRecords.length,
			999,
			`Should emit each distinct item once (the shared first item is one item), got ${itemRecords.length}`,
		);
		const coverage = messages.find(
			(
				message,
			): message is Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> =>
				message.type === "DETAIL_COVERAGE" && message.stream === "items",
		);
		assert.equal(
			coverage?.covered,
			999,
			"the repeated ID cannot prove a distinct item",
		);
		assert.ok(
			messages.some(
				(message) =>
					message.type === "SKIP_RESULT" && message.stream === "items",
			),
		);
		assert.ok(
			!messages.some(
				(message) => message.type === "STATE" && message.stream === "items",
			),
		);
	} finally {
		await server.stop();
	}
});

test("a short library keeps items partial even when another returns extra IDs", async () => {
	const server = await startPagedServer(
		(_offset, libraryId) => ({
			items: (libraryId === "A" ? ["a", "a"] : ["b", "c"]).map((id) => ({
				Id: id,
				Name: id,
			})),
			total: libraryId === "A" ? 2 : 1,
		}),
		{ libraryIds: ["A", "B"] },
	);
	try {
		const { ctx, messages, records } = makeContext({
			credentials: { base_url: await server.url, secret: "synthetic-test-key" },
			streams: [{ name: "items" }],
		});
		await collect(ctx);
		assert.deepEqual(
			records.map(({ data }) => data.id),
			["a", "b", "c"],
		);
		assert.ok(
			messages.every(
				(message) => message.type !== "STATE" || message.stream !== "items",
			),
			"an extra ID in library B cannot earn a checkpoint for library A",
		);
		const skip = messages.find(
			(message) => message.type === "SKIP_RESULT" && message.stream === "items",
		);
		assert.ok(skip?.type === "SKIP_RESULT");
		assert.deepEqual(skip.recovery_hint, {
			action: "retry_by_runtime",
			retryable: true,
		});
		const coverage = messages.find(
			(message) =>
				message.type === "DETAIL_COVERAGE" && message.stream === "items",
		);
		assert.ok(coverage?.type === "DETAIL_COVERAGE");
		assert.equal(coverage.considered, 3);
		assert.equal(coverage.covered, 2);
	} finally {
		await server.stop();
	}
});

test("a short nonfinal Jellyfin page advances by rows returned", async () => {
	const offsets: number[] = [];
	const server = await startPagedServer((offset) => {
		offsets.push(offset);
		return {
			items: (offset === 0
				? ["one"]
				: offset === 1
					? ["two", "three"]
					: []
			).map((id) => ({ Id: id, Name: id })),
			total: 3,
		};
	});
	try {
		const { ctx, records } = makeContext({
			credentials: { base_url: await server.url, secret: "synthetic-test-key" },
			streams: [{ name: "items" }],
		});
		await collect(ctx);
		assert.deepEqual(offsets, [0, 1]);
		assert.equal(records.length, 3);
	} finally {
		await server.stop();
	}
});

test("an empty nonfinal page fails and does not skip already-covered libraries", async () => {
	const server = await startPagedServer(() => ({ items: [], total: 1 }));
	try {
		const { ctx, messages } = makeContext({
			credentials: { base_url: await server.url, secret: "synthetic-test-key" },
			streams: [{ name: "libraries" }, { name: "items" }],
		});
		await assert.rejects(collect(ctx), /empty nonfinal page/);
		assert.deepEqual(
			messages.filter((m) => m.type === "SKIP_RESULT").map((m) => m.stream),
			["items"],
		);
	} finally {
		await server.stop();
	}
});

test("a run shares the Views fetch and only an unreadable items reply is retryable", async () => {
	let views = 0;
	const server = await startPagedServer(
		() => ({ items: [], total: 0, raw: "<unreadable provider fixture>" }),
		{
			onViews: () => {
				views += 1;
			},
		},
	);
	try {
		const { ctx, messages } = makeContext({
			credentials: { base_url: await server.url, secret: "synthetic-test-key" },
			streams: [{ name: "libraries" }, { name: "items" }],
		});
		await assert.rejects(collect(ctx), /jellyfin_malformed_response/);
		assert.equal(views, 1);
		const skipped = messages.filter((msg) => msg.type === "SKIP_RESULT");
		assert.equal(skipped.length, 1);
		assert.equal(skipped[0]?.stream, "items");
		assert.equal(skipped[0]?.reason, "jellyfin_malformed_response");
		assert.deepEqual(skipped[0]?.recovery_hint, {
			action: "retry_by_runtime",
			retryable: true,
		});
	} finally {
		await server.stop();
	}
});

test("plain HTTP is allowed on the bracketed IPv6 loopback", async (t) => {
	const fetch = t.mock.method(globalThis, "fetch", async (input: URL) => {
		const url = new URL(input);
		assert.equal(url.origin, "http://[::1]:8096");
		if (url.pathname === "/System/Info")
			return Response.json({
				Id: "server",
				ServerName: "Synthetic",
				Version: "10.11.11",
			});
		if (url.pathname === "/Users")
			return Response.json([{ Id: "user-123", Name: "Test" }]);
		if (url.pathname === "/Users/Me") return Response.json({ Id: "user-123" });
		assert.equal(url.pathname, "/Users/user-123/Views");
		return Response.json({ Items: [{ Id: "lib1", Name: "Library" }] });
	});
	const { ctx, records } = makeContext({
		credentials: {
			base_url: "http://[::1]:8096",
			secret: "synthetic-test-key",
		},
		streams: [{ name: "libraries" }],
	});
	await collect(ctx);
	assert.ok(fetch.mock.callCount() >= 2);
	assert.equal(records.length, 1);
});

test("malformed Jellyfin sign-in sends credentials once and is not retryable", async (t) => {
	const fetch = t.mock.method(
		globalThis,
		"fetch",
		async (input: string, init?: RequestInit) => {
			assert.equal(new URL(input).pathname, "/Users/AuthenticateByName");
			assert.equal(init?.method, "POST");
			return new Response("{malformed");
		},
	);
	const { ctx, messages } = makeContext({
		credentials: {
			base_url: "http://127.0.0.1:8096",
			username: "synthetic-test-user",
			password: "synthetic-test-password",
		},
		streams: [{ name: "libraries" }],
	});
	await assert.rejects(collect(ctx), {
		message:
			/jellyfin_session_failed: jellyfin_authenticate_by_name_response_malformed/,
		retryable: false,
	});
	assert.equal(fetch.mock.callCount(), 1);
	assert.ok(!messages.some((message) => message.type === "STATE"));
});

function itemsStateOrSkip(messages: readonly EmittedMessage[]) {
	return {
		state: messages.some((m) => m.type === "STATE" && m.stream === "items"),
		skip: messages.find(
			(m) => m.type === "SKIP_RESULT" && m.stream === "items",
		),
	};
}

test("a total that grows with every page ends at the first page's bound and is retryable", async () => {
	let requests = 0;
	const server = await startPagedServer((offset) => {
		requests += 1;
		// One item per page; the total is always one past what has been read.
		// After 30 requests the fake server gives up so a loop cannot hang.
		return {
			items: [{ Id: `i${offset}`, Name: `i${offset}` }],
			total: requests > 30 ? offset + 1 : offset + 2,
		};
	});
	try {
		const { ctx, messages, records } = makeContext({
			credentials: { base_url: await server.url, secret: "synthetic-test-key" },
			streams: [{ name: "items" }],
		});
		await collect(ctx);
		assert.equal(requests, 2, "stops at the first page's total of 2");
		assert.equal(records.length, 2);
		const { state, skip } = itemsStateOrSkip(messages);
		assert.equal(state, false, "growth must not earn a checkpoint");
		const coverage = messages.find(
			(m) => m.type === "DETAIL_COVERAGE" && m.stream === "items",
		);
		assert.ok(coverage?.type === "DETAIL_COVERAGE");
		assert.equal(
			coverage.considered,
			3,
			"the reported expansion stays in the total",
		);
		assert.equal(coverage.covered, 2, "only the bounded walk is covered");
		assert.ok(skip?.type === "SKIP_RESULT");
		assert.deepEqual(skip.recovery_hint, {
			action: "retry_by_runtime",
			retryable: true,
		});
	} finally {
		await server.stop();
	}
});

test("a stable full Jellyfin walk covers the full reported inventory", async () => {
	const items = [
		{ Id: "a", Name: "a" },
		{ Id: "b", Name: "b" },
	];
	const run = await runItemsWalk((offset) => ({
		items: items.slice(offset, offset + 1),
		total: items.length,
	}));
	assert.equal(run.threw, undefined);
	assert.equal(run.state, true);
	assert.equal(run.skip, undefined);
	assert.deepEqual(run.coverage, { considered: 2, covered: 2 });
});

test("pages that alternate between two item sets end incomplete and retryable", async () => {
	let requests = 0;
	const server = await startPagedServer((offset) => {
		requests += 1;
		if (requests > 40) {
			return { items: [], total: 0 };
		}
		return {
			items: [{ Id: offset % 2 === 0 ? "A" : "B", Name: "x" }],
			total: 1000 + requests,
		};
	});
	try {
		const { ctx, messages } = makeContext({
			credentials: { base_url: await server.url, secret: "synthetic-test-key" },
			streams: [{ name: "items" }],
		});
		await collect(ctx).catch(() => undefined);
		assert.ok(requests <= 4, `walk must end at the repeat, made ${requests}`);
		const { state, skip } = itemsStateOrSkip(messages);
		assert.equal(state, false);
		assert.ok(skip?.type === "SKIP_RESULT");
		assert.deepEqual(skip.recovery_hint, {
			action: "retry_by_runtime",
			retryable: true,
		});
	} finally {
		await server.stop();
	}
});

test("an item two libraries return fills missing genres without replacing known fields", async () => {
	async function run(order: readonly string[], genresIn = "lib-b", withheldFirst = false) {
		const server = await startPagedServer(
			(_offset, libraryId) => ({
				items: [
					{
						Id: "m1",
						Name: "Movie",
						Type: "Movie",
						ParentId: libraryId === "lib-a" ? "folder-a" : "folder-b",
						SeriesId: "series-1", SeasonId: "season-1", AlbumId: "album-1",
						ProductionYear: 2026, PremiereDate: "2026-01-01T00:00:00Z",
						ImageTags: { Primary: "fixture-tag" },
						ProviderIds: { Fixture: "synthetic" },
						UserData: { Played: true, PlayCount: 1, LastPlayedDate: "2026-01-02T00:00:00Z" },
						...(libraryId === genresIn ? { Genres: ["Fixture genre"] } : {}),
					},
				],
				total: 1,
			}),
			{ libraryIds: order },
		);
		try {
			const { ctx, records } = makeContext({
				credentials: {
					base_url: await server.url,
					secret: "synthetic-test-key",
				},
				streams: [{ name: "items" }],
			});
			if (withheldFirst) {
				ctx.isRecordSelected = (_stream, data) => data.library_id !== "lib-a";
				const emitRecord = ctx.emitRecord;
				ctx.emitRecord = (stream, data, options) =>
					ctx.isRecordSelected!(stream, data) ? emitRecord(stream, data, options) : Promise.resolve();
			}
			await collect(ctx);
			return records.filter((r) => r.stream === "items").at(-1)?.data;
		} finally {
			await server.stop();
		}
	}
	const ab = await run(["lib-a", "lib-b"]);
	const ba = await run(["lib-b", "lib-a"]);
	assert.deepEqual(ab, ba);
	assert.equal(ab?.parent_id, "folder-a");
	assert.deepEqual(ab?.genres, ["Fixture genre"]);
	assert.deepEqual(await run(["lib-a", "lib-b"], "lib-a"), ab, "known genres survive the later empty view");
	const withheld = await run(["lib-a", "lib-b"], "lib-b", true);
	assert.equal(withheld?.library_id, "lib-b", "a view outside the grant does not block a selected view");
	assert.deepEqual(withheld?.genres, ["Fixture genre"]);
});

test("the item listing asks for ParentId, which a server only sends on request", async () => {
	const server = await startPagedServer((_offset, _lib, params) => ({
		items: [
			{
				Id: "ep1",
				Name: "Episode",
				...((params.get("Fields") ?? "").split(",").includes("ParentId")
					? { ParentId: "season-1" }
					: {}),
			},
		],
		total: 1,
	}));
	try {
		const { ctx, records } = makeContext({
			credentials: { base_url: await server.url, secret: "synthetic-test-key" },
			streams: [{ name: "items" }],
		});
		await collect(ctx);
		assert.equal(records.at(-1)?.data.parent_id, "season-1");
	} finally {
		await server.stop();
	}
});

async function runItemsWalk(
	page: (offset: number) => {
		items: { Id: string; Name: string }[];
		total: number;
	},
) {
	const server = await startPagedServer((offset) => page(offset));
	try {
		const { ctx, messages } = makeContext({
			credentials: { base_url: await server.url, secret: "synthetic-test-key" },
			streams: [{ name: "items" }],
		});
		let threw: string | undefined;
		await collect(ctx).catch((e) => {
			threw = String((e as Error).message ?? e);
		});
		const coverage = messages.find(
			(m) => m.type === "DETAIL_COVERAGE" && m.stream === "items",
		);
		return {
			threw,
			coverage:
				coverage?.type === "DETAIL_COVERAGE"
					? { considered: coverage.considered, covered: coverage.covered }
					: undefined,
			...itemsStateOrSkip(messages),
		};
	} finally {
		await server.stop();
	}
}

const A = { Id: "A", Name: "A" };
const B = { Id: "B", Name: "B" };

for (const [name, deleted] of [
	["an item not yet read is deleted", "C"],
	["an item already read is deleted", "A"],
] as const) {
	test(`${name} while the library is read: the walk ends incomplete and retryable with no checkpoint`, async () => {
		// A server lists [A, B, C]; after the first page the item named here is
		// deleted. The replies are the same either way: [] at offset 2 with a
		// total of 2. Deleting A moves the unread C to offset 1, behind the
		// offset, so a lower total cannot prove that C was read.
		let inventory = [A, B, { Id: "C", Name: "C" }];
		const run = await runItemsWalk((offset) => {
			const items = inventory.slice(offset, offset + 2);
			const reply = { items, total: inventory.length };
			if (offset === 0) {
				inventory = inventory.filter((item) => item.Id !== deleted);
			}
			return reply;
		});
		assert.equal(run.threw, undefined);
		assert.equal(run.state, false);
		assert.ok(run.skip?.type === "SKIP_RESULT");
		assert.deepEqual(run.skip.recovery_hint, {
			action: "retry_by_runtime",
			retryable: true,
		});
		// The first page said 3 items; a shrunken total never lowers that
		// denominator, so two items read of three reported is not complete.
		assert.deepEqual(run.coverage, { considered: 3, covered: 2 });
	});
}

test("a library that shrinks and leaves a real gap ends incomplete and retryable with no checkpoint", async () => {
	const run = await runItemsWalk((offset) =>
		offset === 0 ? { items: [A, B], total: 4 } : { items: [], total: 3 },
	);
	assert.equal(run.threw, undefined);
	assert.equal(run.state, false);
	assert.ok(run.skip?.type === "SKIP_RESULT");
	assert.deepEqual(run.skip.recovery_hint, {
		action: "retry_by_runtime",
		retryable: true,
	});
});

test("an identical page at the next offset ends incomplete and retryable with no checkpoint", async () => {
	const run = await runItemsWalk(() => ({ items: [A, B], total: 3 }));
	assert.equal(run.threw, undefined);
	assert.equal(run.state, false);
	assert.ok(run.skip?.type === "SKIP_RESULT");
	assert.deepEqual(run.skip.recovery_hint, {
		action: "retry_by_runtime",
		retryable: true,
	});
});

test("an explicit full refresh replays unchanged library records", async () => {
	const { collectLibraries } = await import("./index.ts");
	const views = [{ Id: "synthetic-lib", Name: "Synthetic library", CollectionType: "movies" }];
	const first = makeContext({credentials: {}, streams: [{name: "libraries"}]});
	await collectLibraries(views, first.ctx, "2026-01-01T00:00:00.000Z");
	assert.equal(first.records.length, 1);
	const state = structuredClone(first.ctx.state);
	const ordinary = makeContext({credentials: {}, streams: [{name: "libraries"}], state: structuredClone(state)});
	await collectLibraries(views, ordinary.ctx, "2026-01-02T00:00:00.000Z");
	assert.deepEqual(ordinary.records, []);
	const full = makeContext({credentials: {}, streams: [{name: "libraries"}], state: structuredClone(state)});
	await collectLibraries(views, {...full.ctx, collectionMode: "full_refresh"}, "2026-01-02T00:00:00.000Z");
	assert.deepEqual(full.records, first.records);
});

for (const [name, damaged] of [
	["a damaged item", { Items: [{ Id: "bad", Name: 7 }], TotalRecordCount: 1 }],
	["an empty page where items were expected", { Items: [], TotalRecordCount: 1 }],
	["an entry that is null", { Items: [null], TotalRecordCount: 1 }],
	["an entry that is a text", { Items: ["bad"], TotalRecordCount: 1 }],
	["an entry that is a list", { Items: [[1]], TotalRecordCount: 1 }],
] as const) {
	test(`${name} does not stop the libraries after it`, async () => {
		const messages: EmittedMessage[] = [];
		const emitted: unknown[] = [];
		await collectItems(
			async (libraryId) =>
				libraryId === "a"
					? damaged
					: { Items: [{ Id: "good", Name: "Invented" }], TotalRecordCount: 1 },
			[{ Id: "a" }, { Id: "b" }],
			{
				state: {},
				emit: async (message) => void messages.push(message),
				emitRecord: async (_stream, record) => void emitted.push(record.id),
				progress: async () => {},
			},
			"2026-01-01T00:00:00.000Z",
		);
		assert.ok(emitted.includes("good"), "the later library is read");
		// The shortfall is said, and no position moves.
		assert.deepEqual(
			messages.map((message) => message.type).filter((type) => type !== "DETAIL_COVERAGE"),
			["SKIP_RESULT"],
		);
	});
}

async function syncItems(items: unknown[]) {
	const messages: EmittedMessage[] = [];
	const sent: RecordData[] = [];
	await collectItems(
		async () => ({ Items: items, TotalRecordCount: items.length }),
		[{ Id: "lib" }],
		{
			state: {},
			emit: async (message) => void messages.push(message),
			emitRecord: async (_stream, record) => void sent.push(record),
			progress: async () => {},
		},
		"2026-01-01T00:00:00.000Z",
	);
	return { sent, types: messages.map((message) => message.type) };
}

test("a damaged field does not overwrite the value saved by an earlier sync", async () => {
	const item = {
		Id: "item",
		Name: "Invented",
		UserData: { PlayCount: 3, Played: true },
		PremiereDate: "2020-01-01T00:00:00.0000000Z",
		ParentId: "folder",
		ProviderIds: { Imdb: "tt0000001" },
	};
	const first = await syncItems([item]);
	assert.equal(first.sent.length, 1);
	for (const damage of [
		{ UserData: "bad" },
		{ UserData: { PlayCount: "3", Played: "yes" } },
		{ UserData: { PlayCount: -1 } },
		{ PremiereDate: 20200101 },
		{ ParentId: 7 },
		{ ProviderIds: ["tt0000001"] },
		{ ProviderIds: { Imdb: null } },
		{ ProviderIds: { Imdb: 42 } },
		{ ProviderIds: { Imdb: "tt0000001", Tmdb: 42 } },
		{ PremiereDate: "not a date" },
		{ ImageTags: "tag" },
	]) {
		const later = await syncItems([{ ...item, ...damage }]);
		assert.deepEqual(later.sent, [], JSON.stringify(damage));
		assert.deepEqual(later.types, ["SKIP_RESULT", "DETAIL_COVERAGE"], JSON.stringify(damage));
	}
});

test("an item with every optional field missing or null is healthy", async () => {
	const nulls = {
		Type: null,
		UserData: { PlayCount: null, Played: null, LastPlayedDate: null },
		Genres: null,
		PremiereDate: null,
		ImageTags: null,
		ProviderIds: null,
		ProductionYear: null,
		ParentId: null,
		SeriesId: null,
		SeasonId: null,
		AlbumId: null,
	};
	const run = await syncItems([
		{ Id: "bare", Name: "Invented" },
		{ Id: "nulls", Name: "Invented", ...nulls },
		{ Id: "no-playback", Name: "Invented", UserData: null },
		{ Id: "empty-playback", Name: "Invented", UserData: {} },
		{ Id: "no-ids", Name: "Invented", ProviderIds: {} },
		{
			Id: "one-null-id",
			Name: "Invented",
			ProviderIds: { Imdb: "tt0000001", Tvdb: null },
		},
	]);
	assert.deepEqual(
		run.sent.map((record) => record.id),
		["bare", "nulls", "no-playback", "empty-playback", "no-ids", "one-null-id"],
	);
	assert.deepEqual(run.types, ["STATE", "DETAIL_COVERAGE"]);
});
