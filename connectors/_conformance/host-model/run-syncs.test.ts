// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Each kind of fault, planted in a small made-up connector, must be caught. */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	buildFullScanCoverageMessage,
	type CollectContext,
	type EmittedMessage,
} from "../../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	desktop,
	HOSTS,
	type Host,
	phone,
	type SyncRun,
	server,
} from "./hosts.ts";
import { assertSyncs, runSyncs, type SyncPlan } from "./run-syncs.ts";

const STREAM = "notes";
const PAGE = 10;
const manifest = {
	streams: [{ name: STREAM, coverage_strategy: "full_inventory" }],
};
const id = (n: number): string => `n${String(n).padStart(3, "0")}`;
const notes = (count: number): string[] =>
	Array.from({ length: count }, (_, i) => id(i));

/** The hosts share nothing, so they run side by side. */
const eachHost = (check: (host: Host) => Promise<void>): Promise<unknown> =>
	Promise.all(HOSTS.map(check));

const emitAll = (
	ctx: CollectContext,
	keys: string[],
	record = (key: string): { id: string; gone?: boolean } => ({ id: key }),
): Promise<unknown> =>
	Promise.all(keys.map((key) => ctx.emitRecord(STREAM, record(key))));

type Notice = Partial<Extract<EmittedMessage, { type: "SKIP_RESULT" }>>;
const MORE: Notice = {
	reason: "page_limit",
	message: "More to come.",
	recovery_hint: { action: "retry_by_runtime", retryable: true },
};

/** An oldest-first list, `pages` pages a sync, resumed from the last key read. */
function resuming(source: string[], notice: Notice | null, pages = 2) {
	return async (ctx: CollectContext): Promise<void> => {
		const after = (ctx.state[STREAM] as { after?: string } | undefined)?.after;
		const left = source.filter((key) => after === undefined || key > after);
		const read = left.slice(0, pages * PAGE);
		await emitAll(ctx, read);
		if (read.length < left.length && notice)
			await ctx.emit({
				type: "SKIP_RESULT",
				stream: STREAM,
				...notice,
			} as EmittedMessage);
		const last = read.at(-1) ?? after;
		if (last)
			await ctx.emit({
				type: "STATE",
				stream: STREAM,
				cursor: { after: last },
			});
	};
}

/** Reads the whole list each time. */
const whole =
	(source: () => string[], coverage = true) =>
	async (ctx: CollectContext): Promise<void> => {
		const read = source();
		await emitAll(ctx, read);
		if (coverage)
			await ctx.emit(buildFullScanCoverageMessage(STREAM, read.length));
		await ctx.emit({ type: "STATE", stream: STREAM, cursor: {} });
	};

const run = (
	host: Host,
	source: { rows: string[] },
	collect: SyncPlan["collect"],
	more: Partial<SyncPlan> = {},
) =>
	runSyncs({
		host,
		manifest,
		streams: [STREAM],
		collect,
		rows: () => ({ [STREAM]: source.rows }),
		...more,
	});

const checks = (report: Awaited<ReturnType<typeof runSyncs>>): string[] =>
	report.faults.map((f) => f.check).sort();

test("a connector without a fault passes on every host", async () => {
	await eachHost(async (host) => {
		const source = { rows: notes(35) };
		const report = await run(
			host,
			source,
			(ctx) => whole(() => source.rows)(ctx),
			{
				changes: { 2: () => source.rows.push("n900") },
			},
		);
		assertSyncs(report);
		assert.equal(report.syncs.length, 2);
	});
});

test("a position sent beside a notice: the sync starts at the same place for ever", async () => {
	const rows = notes(75);
	await eachHost(async (host) => {
		const report = await run(host, { rows }, resuming(rows, MORE));
		assert.deepEqual(checks(report), ["stuck"], host.name);
		assert.equal(report.syncs.at(-1)?.stored[STREAM], 20);
	});
});

test("each host's own exception to that rule lets the sync go on", async () => {
	const rows = notes(75);
	const deferred = { ...MORE, reason: "page_limit_deferred" };
	const continued = {
		...MORE,
		continuation: {
			boundary: "page_limit",
			considered: 20,
			covered: 20,
			owner: "runtime",
			remaining: true,
			slice_start: 0,
			slice_end: 20,
		},
	} as Notice;
	const result = async (host: Host, notice: Notice) =>
		checks(await run(host, { rows }, resuming(rows, notice)));
	assert.deepEqual(await result(server, continued), []);
	assert.deepEqual(await result(phone, continued), ["stuck"]);
	assert.deepEqual(await result(phone, deferred), []);
	assert.deepEqual(await result(server, deferred), ["stuck"]);
	// The desktop app has no exception.
	assert.deepEqual(await result(desktop, continued), ["stuck"]);
	assert.deepEqual(await result(desktop, deferred), ["stuck"]);
});

test("a part of the list, and no notice: the host is told it is complete", async () => {
	const rows = notes(75);
	await eachHost(async (host) => {
		const report = await run(host, { rows }, async (ctx) => {
			await emitAll(ctx, rows.slice(0, 20));
			await ctx.emit({ type: "STATE", stream: STREAM, cursor: { done: true } });
		});
		assert.deepEqual(checks(report), ["false_complete", "lost"], host.name);
	});
});

test("a row that arrives behind the saved position is lost", async () => {
	await eachHost(async (host) => {
		const source = { rows: notes(15) };
		const report = await run(
			host,
			source,
			(ctx) => resuming(source.rows, null)(ctx),
			{
				changes: { 2: () => source.rows.unshift("a-late-row") },
			},
		);
		assert.deepEqual(checks(report), ["false_complete", "lost"], host.name);
	});
});

test("a full refresh that reads a part and gives no notice deletes rows on the desktop app only", async () => {
	await eachHost(async (host) => {
		const rows = notes(30);
		let first = true;
		const report = await run(
			host,
			{ rows },
			(ctx) => {
				const read = first ? rows : rows.slice(0, 10);
				first = false;
				return whole(() => read, false)(ctx);
			},
			{ fullRefresh: [2] },
		);
		assert.deepEqual(
			checks(report),
			host === desktop ? ["false_complete", "lost", "wrongly_deleted"] : [],
			host.name,
		);
	});
});

test("a false whole-list claim deletes rows on the phone too", async () => {
	const rows = notes(30);
	let first = true;
	const report = await run(
		phone,
		{ rows },
		(ctx) => {
			const read = first ? rows : rows.slice(0, 10);
			first = false;
			return whole(() => read)(ctx);
		},
		{ fullRefresh: [2] },
	);
	assert.ok(checks(report).includes("wrongly_deleted"));
});

test("a deletion sent for a row that still exists is caught", async () => {
	const rows = notes(5);
	const report = await run(
		server,
		{ rows },
		async (ctx) => {
			await emitAll(ctx, rows, (key) => ({
				id: key,
				gone: key === "n002" && ctx.state[STREAM] !== undefined,
			}));
			await ctx.emit({ type: "STATE", stream: STREAM, cursor: {} });
		},
		{
			changes: { 2: () => undefined },
			isTombstone: (_s, data) => data.gone === true,
		},
	);
	assert.ok(checks(report).includes("wrongly_deleted"));
});

test("a deletion the connector reports reaches the server and the desktop app, not the phone", async () => {
	await eachHost(async (host) => {
		const source = { rows: notes(5) };
		const report = await run(
			host,
			source,
			async (ctx) => {
				await emitAll(ctx, notes(5), (key) => ({
					id: key,
					gone: !source.rows.includes(key),
				}));
				await ctx.emit({ type: "STATE", stream: STREAM, cursor: {} });
			},
			{
				changes: { 2: () => source.rows.pop() },
				isTombstone: (_s, data) => data.gone === true,
				reportsDeletions: true,
			},
		);
		assert.deepEqual(
			checks(report),
			host === phone ? ["deletion_ignored"] : [],
			host.name,
		);
	});
});

test("a row stored under a second key is caught", async () => {
	const rows = notes(5);
	let sync = 0;
	const report = await run(
		server,
		{ rows },
		async (ctx) => {
			sync += 1;
			await emitAll(ctx, rows, (key) => ({
				id: `${key}${sync > 1 ? "-b" : ""}`,
			}));
			await ctx.emit({ type: "STATE", stream: STREAM, cursor: {} });
		},
		{ changes: { 2: () => undefined } },
	);
	assert.deepEqual(checks(report), ["invented"]);
});

test("a sync that always fails late keeps nothing on the desktop app", async () => {
	const rows = notes(30);
	const collect = async (ctx: CollectContext): Promise<void> => {
		await emitAll(ctx, rows.slice(0, 20));
		throw new Error("page 3 failed");
	};
	await eachHost(async (host) => {
		const report = await run(host, { rows }, collect);
		assert.deepEqual(checks(report), ["stuck"]);
		assert.equal(
			report.syncs.at(-1)?.stored[STREAM],
			host === desktop ? 0 : 20,
			host.name,
		);
	});
});

test("a sync that reads more than its limit is caught", async () => {
	const rows = notes(30);
	let used = 0;
	const report = await run(
		server,
		{ rows },
		(ctx) => {
			used += 4;
			return whole(() => rows)(ctx);
		},
		{ work: { used: () => used, perSync: 3 } },
	);
	assert.deepEqual(checks(report), ["too_much_work"]);
});

test("a stream that fails once is not called stuck", async () => {
	await eachHost(async (host) => {
		const rows = notes(5);
		let calls = 0;
		assertSyncs(
			await run(host, { rows }, async (ctx) => {
				calls += 1;
				if (calls === 1) return ctx.reportStreamFailure?.(STREAM, "HTTP 503.");
				return whole(() => rows)(ctx);
			}),
		);
	});
});

test("only the server calls a sync with no saved position a full refresh", async () => {
	const rows = notes(1);
	const modes: Record<string, unknown[]> = {};
	await eachHost(async (host) => {
		const seen: unknown[] = [];
		modes[host.name] = seen;
		const collect = whole(() => rows);
		await run(
			host,
			{ rows },
			(ctx) => {
				seen.push(ctx.collectionMode);
				return collect(ctx);
			},
			{ changes: { 2: () => undefined } },
		);
	});
	assert.deepEqual(modes, {
		server: ["full_refresh", "incremental"],
		desktop: ["incremental", "incremental"],
		phone: [undefined, undefined],
	});
});

test("a failed list that is reported, and a sync that then ends as succeeded, is refused by the server", async () => {
	const rows = notes(5);
	const collect = async (ctx: CollectContext): Promise<void> => {
		await whole(() => rows)(ctx);
		// Sent directly, so the runtime does not know that the sync must fail.
		await ctx.emit({
			type: "SKIP_RESULT",
			stream: "other",
			reason: "stream_collection_failed",
			message: "Not read.",
		} as EmittedMessage);
	};
	const streams = [STREAM, "other"];
	const report = await run(server, { rows }, collect, { streams });
	assert.deepEqual(report.syncs.at(-1)?.positions, {});
	assert.equal(report.syncs.at(-1)?.stored[STREAM], 5);
	assert.deepEqual(
		report.faults.map((f) => [f.check, f.stream]),
		streams.map((stream) => ["stuck", stream]),
	);
});

test("a failed list keeps the other lists' positions on the server, also when an error ends the sync", () => {
	const ended = (done: SyncRun["done"]): string[] =>
		server.decide({
			messages: [
				{ type: "STATE", stream: STREAM, cursor: {} },
				{
					type: "SKIP_RESULT",
					stream: "other",
					reason: "stream_collection_failed",
					message: "Not read.",
				},
			],
			done,
			fullRefresh: false,
			knownGaps: [],
			manifest: [{ name: STREAM }, { name: "other" }],
			requested: new Map(
				[STREAM, "other"].map((name) => [name, { name }] as const),
			),
			withheldAtOrAfterUntil: new Set(),
		}).positions;
	const code = "stream_collection_failed";
	assert.deepEqual(ended({ status: "failed", code, threw: true }), [STREAM]);
	assert.deepEqual(ended({ status: "failed", threw: true }), []);
	assert.deepEqual(ended({ status: "succeeded", threw: false }), []);
});

test("a refused key of uploaded files keeps only the places of the lists it names from moving", () => {
	const saved = (stream: string | undefined, done: SyncRun["done"]): string[] =>
		server.decide({
			messages: [
				{ type: "STATE", stream: STREAM, cursor: {} },
				{ type: "STATE", stream: "other", cursor: {} },
				{
					type: "SKIP_RESULT",
					...(stream && { stream }),
					reason: "file_details_invalid",
					message: "The saved key does not open the files.",
					continuation: null,
				} as EmittedMessage,
			],
			done,
			fullRefresh: false,
			knownGaps: [],
			manifest: [{ name: STREAM }, { name: "other" }],
			requested: new Map(
				[STREAM, "other"].map((name) => [name, { name }] as const),
			),
			withheldAtOrAfterUntil: new Set(),
		}).positions;
	const succeeded = { status: "succeeded", threw: false } as const;
	const failed = {
		status: "failed",
		code: "file_details_invalid",
		threw: true,
	} as const;
	assert.deepEqual(saved("other", succeeded), [STREAM]);
	assert.deepEqual(saved("other", failed), [STREAM]);
	assert.deepEqual(saved("other", { status: "failed", threw: true }), []);
	assert.deepEqual(saved(undefined, succeeded), []);
});

test("the server remembers a gap and hands it back; the other hosts forget it", async () => {
	const rows = notes(5);
	const collect = async (ctx: CollectContext): Promise<void> => {
		if (ctx.state[STREAM] === undefined) {
			await emitAll(ctx, rows.slice(0, 4));
			await ctx.emit({
				type: "DETAIL_GAP",
				stream: STREAM,
				record_key: "n004",
				status: "pending",
				reason: "temporary_unavailable",
				detail_locator: {},
				retryable: true,
			} as unknown as EmittedMessage);
		}
		const [gap] = ctx.detailGaps;
		if (gap) {
			await ctx.emitRecord(STREAM, { id: String(gap.record_key) });
			await ctx.emit({
				type: "DETAIL_GAP_RECOVERED",
				reference_only: true,
				stream: STREAM,
				gap_id: gap.gap_id,
			} as EmittedMessage);
		}
		await ctx.emit({ type: "STATE", stream: STREAM, cursor: {} });
	};
	assert.deepEqual(checks(await run(server, { rows }, collect)), []);
	assert.deepEqual(checks(await run(desktop, { rows }, collect)), [
		"false_complete",
		"lost",
	]);
	assert.deepEqual(checks(await run(phone, { rows }, collect)), ["stuck"]);
});

test("a gap that says a row can never be read ends the whole sync on the desktop app", async () => {
	const rows = notes(5);
	const collect = async (ctx: CollectContext): Promise<void> => {
		await emitAll(ctx, rows);
		await ctx.emit({
			type: "DETAIL_GAP",
			stream: STREAM,
			record_key: "unreadable",
			status: "pending",
			reason: "source_unrepresentable",
			retryable: false,
			detail_locator: {},
		} as unknown as EmittedMessage);
		await ctx.emit({ type: "STATE", stream: STREAM, cursor: {} });
	};
	assert.deepEqual(checks(await run(server, { rows }, collect)), []);
	const onDesktop = await run(desktop, { rows }, collect);
	assert.deepEqual(checks(onDesktop), ["stuck"]);
	assert.equal(onDesktop.syncs.at(-1)?.stored[STREAM], 0);
});

test("a fault must be marked, and a repaired one must lose its mark", async () => {
	const rows = notes(75);
	const report = await run(server, { rows }, resuming(rows, MORE));
	const mark = { check: "stuck", stream: STREAM, why: "planted" } as const;
	assertSyncs(report, [mark]);
	assert.throws(() => assertSyncs(report), /stuck in notes, sync/);
	assert.throws(
		() => assertSyncs(report, [mark, { ...mark, check: "invented" }]),
		/no longer happens; remove its mark/,
	);
});

test("a failed assertion inside the connector's fake is not taken for a failed sync", async () => {
	await assert.rejects(
		run(server, { rows: notes(1) }, async () =>
			assert.fail("the fake got an unknown request"),
		),
		/unknown request/,
	);
});

test("only the messages are asked for and a chat cannot be read: no host calls them complete, and the next sync reads them", async () => {
	const rows = notes(3);
	const streams = [
		{ name: "chats" },
		{ name: "messages", parent_streams: ["chats"] },
	];
	const note = "One chat could not be read.";
	const FAULTS: Record<string, (ctx: CollectContext) => Promise<void>> = {
		notice: (ctx) =>
			ctx.emit({
				type: "SKIP_RESULT",
				stream: "chats",
				reason: "chat_not_read",
				message: note,
			}),
		pause: (ctx) =>
			ctx.emit({
				type: "SKIP_RESULT",
				stream: "chats",
				reason: "chats_deferred",
				message: note,
				recovery_hint: { action: "retry_by_runtime", retryable: true },
			}),
		gap: (ctx) =>
			ctx.emit({
				type: "DETAIL_GAP",
				stream: "chats",
				record_key: "c1",
				status: "pending",
				reason: "temporary_unavailable",
				retryable: true,
				detail_locator: {},
			} as unknown as EmittedMessage),
		"failed list": async (ctx) => ctx.reportStreamFailure?.("chats", note),
	};
	const check =
		(host: Host) =>
		async ([name, fault]: [string, (ctx: CollectContext) => Promise<void>]) => {
			let sync = 0;
			const report = await runSyncs({
				host,
				manifest: { streams },
				streams: ["messages"],
				rows: () => ({ messages: rows }),
				collect: async (ctx) => {
					sync += 1;
					// A saved place would leave the last message out for good.
					const from = ctx.state.messages === undefined ? 0 : rows.length;
					const read = rows.slice(from, sync === 1 ? 2 : rows.length);
					await Promise.all(
						read.map((key) => ctx.emitRecord("messages", { id: key })),
					);
					if (sync === 1) await fault(ctx);
					await ctx.emit({
						type: "STATE",
						stream: "messages",
						cursor: { read: true },
					});
				},
			});
			assert.deepEqual(report.faults, [], `${host.name}, ${name}`);
			assert.ok(sync > 1, `${host.name}, ${name}: a second sync`);
		};
	await eachHost(async (host) => {
		await Promise.all(Object.entries(FAULTS).map(check(host)));
	});
});

test("the server keeps an old row until every row that replaces it is stored", async () => {
	for (const [by, left] of [
		[["new"], ["new"]],
		[
			["new", "refused"],
			["new", "old"],
		],
	] as const) {
		const source = { rows: ["old"] };
		const report = await run(
			server,
			source,
			async (ctx) => {
				await emitAll(ctx, source.rows);
				if (source.rows.includes("new"))
					await ctx.emitRecord(
						STREAM,
						{ id: "old", gone: true },
						{ replacedBy: [...by] },
					);
				await ctx.emit({ type: "STATE", stream: STREAM, cursor: {} });
			},
			{
				changes: {
					2: () => {
						source.rows = ["new"];
					},
				},
				isTombstone: (_stream, data) => data.gone === true,
				reportsDeletions: true,
			},
		);
		assert.equal(report.syncs.at(-1)?.stored[STREAM], left.length);
		assert.deepEqual(
			checks(report),
			left.length === 1 ? [] : ["deletion_ignored"],
		);
	}
});
