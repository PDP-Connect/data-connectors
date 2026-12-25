// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { consentTimeFieldResolver, type DetailGapStartEntry, type RecordData } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { collectSlackBrowser } from "./collector.ts";
import { DEFAULT_OPTIONS, FIXTURE_NOW, FIXTURE_NOW_SECONDS, fakeApi, fixture, TEAM } from "./test-support.ts";
import { validateRecord } from "./schemas.ts";
import { SlackApiError } from "./web-api.ts";

const manifest = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")) as SyncPlan["manifest"];
const STREAM = "messages";
const channels = ["C0123456789", "C0987654321"];
const directory = fixture("users.conversations") as { channels: Array<{ id: string }> };
const sample = (fixture("conversations.history-C0123456789-p1") as { messages: Array<Record<string, unknown>> }).messages[0]!;
const base = FIXTURE_NOW_SECONDS - 3600;
const oldestParent = `${base - 40 * 86400}.000100`;
const stamp = (offset: number) => `${base + offset}.000100`;
const iso = (ts: number) => new Date(ts * 1000).toISOString();
type Row = { channel: string; ts: string; text: string; parent?: string; replies?: number; latest?: string };
type Step = { mutation?: number; since?: string; until?: string; fault?: "page" | "row" | "stop" | undefined };

function wire(row: Row) {
	return {
		type: sample.type, user: sample.user, team: sample.team, ts: row.ts, text: row.text,
		...(row.parent ? { thread_ts: row.parent } : {}),
		...(row.replies !== undefined ? { thread_ts: row.ts, reply_count: row.replies, latest_reply: row.latest } : {}),
	};
}

function source(rows: Row[], step: Step) {
	let faultUsed = false;
	return fakeApi(({ method, params }) => {
		if (method === "users.conversations")
			return { ok: true, channels: directory.channels.filter(channel => channels.includes(channel.id)) };
		if (method === "search.messages") {
			const after = /after:(\d{4}-\d{2}-\d{2})/.exec(params.query ?? "")?.[1];
			const before = /before:(\d{4}-\d{2}-\d{2})/.exec(params.query ?? "")?.[1];
			const matches = rows.filter(row => row.parent && (!after || iso(Number(row.ts)).slice(0, 10) > after) && (!before || iso(Number(row.ts)).slice(0, 10) < before))
				.map(row => ({ channel: { id: row.channel }, ts: row.ts, permalink: `https://example.invalid/thread?thread_ts=${row.parent}` }));
			return { ok: true, messages: { matches, total: matches.length, paging: { page: 1, pages: 1 } } };
		}
		if (method !== "conversations.history" && method !== "conversations.replies") return undefined;
		const channel = params.channel;
		assert.ok(channel && channels.includes(channel));
		const last = params.latest === undefined ? Infinity : Number(params.latest);
		const first = params.oldest === undefined ? 0 : Number(params.oldest);
		const index = params.cursor ? Number(params.cursor) : 0;
		const eligible = (row: Row) => row.channel === channel && Number(row.ts) > first && Number(row.ts) < last;
		const pool = method === "conversations.history"
			? rows.filter(row => !row.parent && eligible(row)).sort((a, b) => Number(b.ts) - Number(a.ts))
			: rows.filter(row => (row.parent === params.ts && eligible(row)) || (row.channel === channel && row.ts === params.ts && params.oldest === undefined))
				.sort((a, b) => Number(a.ts) - Number(b.ts));
		if (!faultUsed && step.fault === "page" && method === "conversations.history" && channel === channels[0] && index === 1) {
			faultUsed = true;
			return new SlackApiError(method, "synthetic 503", true, 503);
		}
		if (params.limit === "1") return { ok: true, messages: pool.slice(0, 1).map(wire), has_more: false };
		const size = 2;
		const part = pool.slice(index * size, (index + 1) * size).map(wire);
		if (!faultUsed && step.fault === "row" && method === "conversations.history" && part.length > 0 && channel === channels[0]) {
			faultUsed = true;
			// The source still has this row; a single reply envelope was malformed.
			part[0] = { ...part[0]!, ts: undefined as unknown as string };
		}
		const more = (index + 1) * size < pool.length;
		return { ok: true, messages: part, has_more: more, response_metadata: { next_cursor: more ? String(index + 1) : "" } };
	});
}

async function journey(host: Host, steps: readonly Step[]) {
	const rows: Row[] = channels.flatMap(channel => Array.from({ length: 5 }, (_, n) => ({ channel, ts: stamp(n * 60), text: "Synthetic " + n })));
	const parent: Row = { channel: channels[0]!, ts: oldestParent, text: "Old synthetic thread", replies: 1, latest: stamp(500) };
	rows.push(parent, { channel: parent.channel, ts: stamp(500), text: "First reply", parent: parent.ts });
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	const stored = new Map<string, RecordData>();
	for (const step of steps) {
		if (step.mutation !== undefined) {
			const n = step.mutation;
			rows.push({ channel: channels[0]!, ts: stamp(600 + n * 60), text: "New " + n });
			rows.push({ channel: channels[1]!, ts: stamp(10 + n), text: "Late " + n });
			rows[2]!.text = "Edited " + n; // recent overlap, not arbitrary ancient edits
			const reply = { channel: parent.channel, ts: stamp(800 + n), text: "Late thread reply " + n, parent: parent.ts };
			rows.push(reply);
			parent.latest = reply.ts;
			parent.replies = (parent.replies ?? 0) + 1;
		}
		const time_range = { ...(step.since ? { since: step.since } : {}), ...(step.until ? { until: step.until } : {}) };
		let sent = 0;
		const api = source(rows, step);
		const run = await runOnce({
			host, manifest, streams: ["channels", { name: STREAM, ...(Object.keys(time_range).length ? { time_range } : {}) }],
			validateRecord, timeRangeFieldFor: consentTimeFieldResolver("slack_browser"),
			collect: ctx => collectSlackBrowser({
				...ctx, emitRecord: async (stream, data) => {
					if (step.fault === "stop" && ++sent === 4) throw new Error("synthetic mid-run stop");
					await ctx.emitRecord(stream, data);
				},
			}, { api, concurrency: 1, now: () => FIXTURE_NOW,
				// The initial fixture deliberately hits a tiny limit. Final clean
				// runs use the ordinary larger budget to let all host models drain.
				pageCaps: { history: step.fault || step.since || step.until ? 2 : 20, thread: step.fault ? 2 : 20 },
			}, [TEAM], { ...DEFAULT_OPTIONS, lookbackDays: 0, maxBackfillDays: 0 }),
		}, kept);
		const decision = host.decide(run);
		if (decision.rows && decision.replaced.includes(STREAM)) stored.clear();
		for (const message of run.messages) {
			if (message.type === "RECORD" && message.stream === STREAM && decision.rows) stored.set(String(message.key), message.data);
			if (message.type === "STATE" && decision.positions.includes(message.stream)) kept.positions[message.stream] = message.cursor;
			if (message.type === "DETAIL_GAP_RECOVERED") kept.gaps.delete(message.gap_id);
			if (message.type === "DETAIL_GAP" && (message.retryable as boolean | undefined) !== false) {
				const key = JSON.stringify([message.stream, message.record_key]);
				kept.gaps.set(key, { ...message, gap_id: key } as DetailGapStartEntry);
			}
		}
	}
	assert.equal(stored.size, rows.length, "every distinct source message");
	for (const row of rows) assert.equal(stored.get(`${row.channel}:${row.ts}`)?.text, row.text, "newest visible text for " + row.ts);
}

function stepsFor(seed: number): Step[] {
	let state = seed >>> 0;
	const rng = (max: number) => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) % max;
	const faults: NonNullable<Step["fault"]>[] = ["page", "row", "stop"];
	const steps: Step[] = [];
	for (let i = 0; i < 3; i++) {
		const mode = rng(4);
		steps.push({ mutation: i + 1, fault: faults.splice(rng(faults.length), 1)[0],
			...(mode & 1 ? { since: iso(base + rng(180)) } : {}),
			...(mode & 2 ? { until: iso(base + 300 + rng(200)) } : {}),
		});
	}
	if (rng(2)) steps.push({ mutation: 4, until: iso(base + 700) });
	return [...steps, {}, {}];
}

async function shortest(host: Host, steps: Step[]) {
	const prefix = steps.slice(0, -2);
	const subsets = Array.from({ length: 1 << prefix.length }, (_, bits) => prefix.filter((_, i) => bits & (1 << i))).sort((a, b) => a.length - b.length);
	for (const subset of subsets) {
		const trial = [...subset, {}, {}];
		try { await journey(host, trial); } catch { return trial; }
	}
	return steps;
}

test("200 seeded Slack history and thread journeys converge to current visible messages", { timeout: 60_000 }, async () => {
	for (let i = 0; i < 200; i++) {
		const seed = 0x534000 + i;
		const host = HOSTS[i % HOSTS.length]!;
		const steps = stepsFor(seed);
		try { await journey(host, steps); }
		catch (error) { assert.fail(`seed ${seed} ${host.name}: ${String(error)}; shortest failing schedule ${JSON.stringify(await shortest(host, steps))}`); }
	}
});
