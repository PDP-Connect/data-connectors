// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { consentTimeFieldResolver, type BrowserCollectContext, type DetailGapStartEntry, type RecordData } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { assertLeftOut } from "../_conformance/host-model/left-out.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { collectPostInventory, emitInventoryResult, reportCollectionFailure, PartialWalkFailure, META_RECORD_KEY_FIELDS } from "./index.ts";
import { postRecord, postLikeRecords } from "./parsers.ts";
import { validateRecord } from "./schemas.ts";
import type { InstagramTimelineEdge } from "./types.ts";

const MANIFEST = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")) as SyncPlan["manifest"];
const day = (n: number) => new Date(Date.UTC(2026, 0, n + 1, 12)).toISOString();
const POST = "posts", LIKE = "post_likes";
type Fault = "page" | "row" | "stop";
type Step = { mutate?: number | undefined; likesOnly?: boolean | undefined; since?: string | undefined; until?: string | undefined; fault?: Fault | undefined };
function edge(id: number, offset: number, caption = "fictional " + id): InstagramTimelineEdge {
	return { node: { id: String(id), caption: { text: caption }, taken_at: Date.parse(day(offset)) / 1000,
		like_count: 1, facepile_top_likers: [{ id: "fictional-liker-" + id, username: "fictional" }] } } as InstagramTimelineEdge;
}
function random(seed: number) {
	let state = seed >>> 0;
	return (n: number) => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return (state >>> 0) % n; };
}
function stepsFor(seed: number): Step[] {
	const rng = random(seed);
	const faults: Fault[] = ["page", "row", "stop"];
	return [...Array.from({length: 4}, (_, i): Step => {
		const range = rng(4);
		return { mutate: i + 1, likesOnly: rng(3) === 0,
			...(range & 1 ? { since: day(rng(12)) } : {}),
			...(range & 2 ? { until: day(15 + rng(15)) } : {}),
			fault: i < 3 ? faults[(i + seed) % 3] : undefined };
	}), {}, {}];
}
function recordKey(stream: string, value: RecordData) {
	return stream === POST ? String(value.id) : JSON.stringify([value.post_id, value.liker_ordinal]);
}
async function journey(host: Host, steps: readonly Step[], count = 25, permanentlyUnread = false) {
	const source = Array.from({length: count}, (_, i) => edge(i + 1, i));
	const positions: Record<string, unknown> = {};
	const gaps = new Map<string, DetailGapStartEntry>();
	const kept = { positions, gaps };
	const stored = new Map<string, Map<string, RecordData>>([[POST, new Map()], [LIKE, new Map()]]);
	const completions: string[][] = [];
	const pageBudgets: number[] = [];
	for (const step of steps) {
		if (step.mutate !== undefined) {
			const n = step.mutate;
			source.push(edge(1000 + n, 40 + n), edge(2000 + n, n % 9));
			const changed = source[(n * 7) % Math.min(20, count)]!;
			changed.node.caption = { text: "edited " + n };
		}
		const scope = step.since || step.until ? { time_range: {
			...(step.since ? { since: step.since } : {}), ...(step.until ? { until: step.until } : {}),
		} } : {};
		let emits = 0;
		const run = await runOnce({
			host, manifest: MANIFEST, validateRecord, recordKeyFields: META_RECORD_KEY_FIELDS,
			timeRangeFieldFor: consentTimeFieldResolver("meta"),
			streams: step.likesOnly ? [LIKE] : [{ name: POST, ...scope }, LIKE],
			collect: async ctx => {
				// An already-read owner-bound synthetic timeline; no browser, account or network.
				const collectContext = { ...ctx, emitRecord: async (stream: string, data: RecordData) => {
					if (step.fault === "stop" && ++emits === 3) throw new Error("synthetic stop between records");
					await ctx.emitRecord(stream, data);
				} } as BrowserCollectContext;
				await collectPostInventory(collectContext, async before => {
					pageBudgets.push(before + 100);
					const sorted = [...source].sort((a,b) => Number(b.node.taken_at) - Number(a.node.taken_at) || String(b.node.id).localeCompare(String(a.node.id)));
					const limit = before + 100, partial = structuredClone(sorted.slice(0, limit));
					const progress = sorted.length > limit ? { stoppedAfterPages: limit, pagesRead: limit } : undefined;
					if (step.fault === "page") throw new PartialWalkFailure(new Error("synthetic page unavailable"), partial.slice(0, 10));
					if (step.fault === "row" || permanentlyUnread) {
						const readable = partial.filter(row => row.node.id !== String(count));
						throw new PartialWalkFailure(new Error("meta_posts_unrecordable_edges: synthetic unreadable row"), readable, progress);
					}
					return { edges: partial, sourceEdgeCount: partial.length, sourceEnd: !progress, truncated: Boolean(progress),
						ownerBound: true, stoppedAfterPages: progress?.stoppedAfterPages ?? null, pagesRead: partial.length };
				}, source.length, async (context, stream, read, outcome, why, failedRead, evidence, position) => {
					if (failedRead) await reportCollectionFailure(context, stream, "synthetic partial walk", {items_read: read});
					else await emitInventoryResult(context, stream, read, outcome, why, evidence, position);
				});
			},
		}, kept);
		const decision = host.decide(run);
		completions.push(decision.complete);
		if (decision.rows) for (const stream of decision.replaced) stored.get(stream)?.clear();
		for (const message of run.messages) {
			if (message.type === "RECORD" && decision.rows) {
				const rows = stored.get(message.stream);
				if (!rows) continue;
				const key = recordKey(message.stream, message.data);
				if (message.op === "delete") rows.delete(key);
				else rows.set(key, message.data);
			}
			if (message.type === "STATE" && decision.positions.includes(message.stream)) positions[message.stream] = message.cursor;
			if (message.type === "DETAIL_GAP_RECOVERED") gaps.delete(message.gap_id);
			if (message.type === "DETAIL_GAP" && (message as { retryable?: boolean }).retryable !== false) {
				const key = JSON.stringify([message.stream, message.record_key]);
				gaps.set(key, { ...message, gap_id: key } as DetailGapStartEntry);
			}
		}
	}
	for (const stream of [POST, LIKE]) {
		if (stream === POST && steps.every(step => step.likesOnly)) continue;
		const expected = new Map<string, RecordData>();
		for (const row of source) {
			if (permanentlyUnread && row.node.id === String(count)) continue;
			const records = stream === POST ? [postRecord(row)!] : postLikeRecords(row);
			for (const value of records) expected.set(recordKey(stream, value as RecordData), value as RecordData);
		}
		assert.equal(stored.get(stream)!.size, expected.size, stream + " every readable key exactly once");
		for (const [key, value] of expected) assert.deepEqual(stored.get(stream)!.get(key), value, stream + " newest value " + key);
	}
	return { pageBudgets, completions };
}

test("200 seeded six-sync synthetic timeline journeys on all host models", async () => {
	for (let i = 0; i < 200; i++) {
		const seed = 0x47c000 + i, steps = stepsFor(seed), host = HOSTS[i % HOSTS.length]!;
		try { await journey(host, steps); }
		catch (error) {
			let shortest = steps;
			for (let n = 0; n < shortest.length - 2; n++) {
				const shorter = shortest.filter((_, index) => index !== n);
				try { await journey(host, shorter); } catch { shortest = shorter; n = -1; }
			}
			throw new Error("seed=" + seed + " host=" + host.name + " shortest failing steps=" + JSON.stringify(shortest), { cause: error });
		}
	}
});
test("server can grow a likes-only timeline beyond one run's cap", async () => {
	const server = HOSTS.find(host => host.name === "server")!;
	const result = await journey(server, [{likesOnly:true}, {likesOnly:true}, {likesOnly:true}], 205);
	assert.deepEqual(result.pageBudgets, [100,200,300]);
});
test("server reaches healthy tail beside a permanently unreadable post without proving completeness", async () => {
	const server = HOSTS.find(host => host.name === "server")!;
	const result = await journey(server, [{}, {}, {}], 205, true);
	assert.deepEqual(result.pageBudgets, [100,200,300]);
	assert.ok(result.completions.every(streams => !streams.includes(POST) && !streams.includes(LIKE)));
});

// The other lists of this connector share nothing that could be left out.
test("posts or post likes left out, and turned on again", () =>
	assertLeftOut(() => {
		const source = Array.from({ length: 205 }, (_, i) => edge(i + 1, i));
		return {
			manifest: MANIFEST, validateRecord, recordKeyFields: META_RECORD_KEY_FIELDS, streams: [POST, LIKE],
			rows: () => ({
				[POST]: source.map(row => String(row.node.id)),
				[LIKE]: source.flatMap(row => postLikeRecords(row).map(value => JSON.stringify([value.post_id, value.liker_ordinal]))),
			}),
			changes: { 2: () => source.push(edge(1001, 41), edge(2001, 1)) },
			collect: (ctx) => collectPostInventory(ctx as BrowserCollectContext, async before => {
				const sorted = [...source].sort((a, b) => Number(b.node.taken_at) - Number(a.node.taken_at) || String(b.node.id).localeCompare(String(a.node.id)));
				const limit = before + 100, edges = sorted.slice(0, limit), truncated = sorted.length > limit;
				return { edges, sourceEdgeCount: edges.length, sourceEnd: !truncated, truncated, ownerBound: true,
					stoppedAfterPages: truncated ? limit : null, pagesRead: edges.length };
			}, source.length, async (context, stream, read, outcome, why, _failed, evidence, position) => {
				await emitInventoryResult(context, stream, read, outcome, why, evidence, position);
			}),
		};
	}));
