// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** What the server does with a kind of data that a person left out. */

import assert from "node:assert/strict";
import { test } from "node:test";
import type {
	CollectContext,
	EmittedMessage,
} from "../../../packages/polyfill-connectors/src/connector-runtime.ts";
import { type SyncRun, server } from "./hosts.ts";
import { assertLeftOut, leftOutChoices } from "./left-out.ts";
import { runOnce, runSyncs, type SyncPlan } from "./run-syncs.ts";

const manifest = {
	streams: [
		{ name: "notes", coverage_strategy: "full_inventory" },
		{ name: "tags", coverage_strategy: "full_inventory" },
	],
};
const NOTES = ["n1", "n2", "n3"];
const TAGS = ["t1", "t2"];
const ROWS: Record<string, string[]> = { notes: NOTES, tags: TAGS };

/** Reads each asked list after its own saved place. */
async function ownPlaces(ctx: CollectContext): Promise<void> {
	for (const [stream, keys] of Object.entries(ROWS)) {
		if (!ctx.requested.has(stream)) continue;
		const after = (ctx.state[stream] as { after?: string } | undefined)?.after;
		for (const id of keys.filter((key) => !after || key > after))
			await ctx.emitRecord(stream, { id });
		await ctx.emit({
			type: "STATE",
			stream,
			cursor: { after: keys.at(-1) },
		});
	}
}

const plan = (collect: SyncPlan["collect"]): Omit<SyncPlan, "host"> => ({
	manifest,
	streams: ["notes", "tags"],
	collect,
	rows: () => ROWS,
});

/** One finished sync of the server, with `tags` left out and these messages. */
const sync = (messages: object[], more: Partial<SyncRun> = {}): SyncRun => ({
	messages: messages as EmittedMessage[],
	done: { status: "succeeded", threw: false },
	fullRefresh: false,
	knownGaps: [],
	leftOut: new Set(["tags"]),
	manifest: manifest.streams,
	requested: new Map([["notes", { name: "notes" }]]),
	withheldAtOrAfterUntil: new Set(),
	...more,
});
const coverage = (stream: string, state_stream: string) => ({
	type: "DETAIL_COVERAGE",
	reference_only: true,
	stream,
	state_stream,
	required_keys: [],
	hydrated_keys: [],
});
const place = (stream: string) => ({ type: "STATE", stream, cursor: {} });

test("each stream alone and all but each one, each choice once", () => {
	assert.deepEqual(leftOutChoices(["a", "b"]), [["a"], ["b"]]);
	assert.equal(leftOutChoices(["a", "b", "c"]).length, 6);
});

test("a stream that was left out is not asked for", async () => {
	const run = await runOnce(
		{ ...plan(ownPlaces), host: server, leftOut: ["tags"] },
		{ positions: {}, gaps: new Map() },
	);
	assert.deepEqual([...run.requested.keys()], ["notes"]);
	assert.deepEqual(
		run.messages.flatMap((m) => ("stream" in m ? [m.stream] : [])),
		["notes", "notes", "notes", "notes"],
	);
});

test("nothing about a left-out stream is stored or held against the sync", () => {
	// Stored, the notice would hold back the position of the list above.
	const under = [
		{ name: "notes" },
		{ name: "tags", parent_streams: ["notes"] },
	];
	const kept = server.decide(
		sync(
			[
				{ type: "RECORD", stream: "tags", key: "t1", data: {}, emitted_at: "" },
				{ type: "SKIP_RESULT", stream: "tags", reason: "x", message: "x" },
				place("notes"),
			],
			{ manifest: under },
		),
	);
	assert.deepEqual(kept.positions, ["notes"]);
	assert.deepEqual(kept.complete, ["notes"]);
});

test("the position of a left-out stream is saved", () => {
	assert.deepEqual(server.decide(sync([place("tags")])).positions, ["tags"]);
});

test("a kept stream may be counted under a left-out position", () => {
	const kept = server.decide(sync([coverage("notes", "tags")]));
	assert.deepEqual(kept.complete, ["notes"]);
});

test("a sync gets no gap of a left-out stream", async () => {
	const gap = (stream: string) => ({
		gap_id: stream,
		stream,
		record_key: "1",
		reason: "temporary_unavailable" as const,
		status: "pending" as const,
	});
	const run = await runOnce(
		{ ...plan(async () => undefined), host: server, leftOut: ["tags"] },
		{
			positions: {},
			gaps: new Map(
				["notes", "tags"].map((s) => [s, gap(s) as never] as const),
			),
		},
	);
	assert.deepEqual(
		run.knownGaps.map((g) => (g as { gap_id: string }).gap_id),
		["notes"],
	);
});

test("a stream turned on again brings its older rows", async () => {
	const { syncs } = await runSyncs({
		...plan(ownPlaces),
		host: server,
		leftOut: ["tags"],
		turnedOnAt: 3,
	});
	assert.deepEqual(
		syncs.map((s) => s.stored),
		[
			{ notes: 3, tags: 0 },
			{ notes: 3, tags: 0 },
			{ notes: 3, tags: 2 },
		],
	);
	await assertLeftOut(() => plan(ownPlaces));
});

test("one place for both streams loses the older rows of the one turned on", async () => {
	/** Saves under `notes` how far all of the source was read. */
	const onePlace = async (ctx: CollectContext): Promise<void> => {
		const read = (ctx.state.notes as { read?: boolean } | undefined)?.read;
		if (!read)
			for (const [stream, keys] of Object.entries(ROWS))
				if (ctx.requested.has(stream))
					for (const id of keys) await ctx.emitRecord(stream, { id });
		await ctx.emit({ type: "STATE", stream: "notes", cursor: { read: true } });
		await ctx.emit({ type: "STATE", stream: "tags", cursor: {} });
	};
	await assert.rejects(
		assertLeftOut(() => plan(onePlace)),
		/left out tags, on again at sync 3: [\s\S]* in tags/,
	);
});
