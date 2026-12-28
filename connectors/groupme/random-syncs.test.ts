// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	consentTimeFieldResolver,
	type DetailGapStartEntry,
	type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { collect, __resetHttpGovernorForTests, __setZeroDelayHttpGovernorForTests } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const STREAM = "group_messages";
const MANIFEST = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")) as SyncPlan["manifest"];
const BASE = 1767225600;
const timestamp = (minute: number) => BASE + minute * 60;
const iso = (minute: number) => new Date(timestamp(minute) * 1000).toISOString();
type Row = { id: string; created_at: number; text: string; favorited_by: string[]; attachments: never[]; user_id: string; name: string; system: false };
type Step = { change?: number; since?: string; until?: string; fault?: "page" | "row" | "stop" | undefined };
function row(id: string, minute: number): Row {
	return { id, created_at: timestamp(minute), text: id, favorited_by: [], attachments: [], user_id: "synthetic-user", name: "Fixture", system: false };
}
function random(seed: number) {
	let state = seed >>> 0;
	return (n: number) => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state % n; };
}
type Source = Map<string, Row[]>;
function fakeFetch(source: Source, step: Step): typeof fetch {
	let faulted = false;
	return async (input) => {
		const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
		assert.equal(url.origin, "https://api.groupme.com");
		if (url.pathname === "/v3/groups") {
			const groups = [...source].map(([id, rows]) => ({
				id, name: id, description: null, avatar_url: null, created_at: BASE,
				updated_at: BASE, members_count: 3,
				// The second group has provider-count history no longer served.
				messages_count: rows.length + (id === "short" ? 10 : 0),
			}));
			return Response.json({ response: Number(url.searchParams.get("page")) === 1 ? groups : [] });
		}
		const match = /^\/v3\/groups\/([^/]+)\/messages$/.exec(url.pathname);
		assert.ok(match, "unexpected fixture route");
		const id = match[1]!;
		const rows = source.get(id);
		assert.ok(rows);
		const sorted = [...rows].sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id));
		const after = url.searchParams.get("after_id");
		const before = url.searchParams.get("before_id");
		const anchor = after ?? before;
		const index = anchor === null ? sorted.length : sorted.findIndex((r) => r.id === anchor);
		if (anchor !== null && index < 0) return new Response("synthetic expired anchor", { status: 404 });
		if (id === "big" && step.fault === "page" && !faulted) {
			faulted = true;
			return new Response("temporary synthetic page failure", { status: 503 });
		}
		const limit = Number(url.searchParams.get("limit"));
		assert.equal(limit, 100);
		const page: unknown[] = after
			? sorted.slice(index + 1, index + 1 + limit)
			: sorted.slice(0, index).reverse().slice(0, limit);
		if (id === "big" && step.fault === "row" && page.length && !faulted) {
			faulted = true;
			page[0] = { ...(page[0] as Row), created_at: "malformed fixture timestamp" };
		}
		return Response.json({ response: { count: rows.length + (id === "short" ? 10 : 0), messages: page } });
	};
}
async function journey(host: Host, steps: Step[], bigCount: number) {
	const source: Source = new Map([
		["big", Array.from({ length: bigCount }, (_, i) => row("big-" + i, 2 * i + 2))],
		["short", Array.from({ length: 10 }, (_, i) => row("short-" + i, 2 * i + 2))],
	]);
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	const stored = new Map<string, RecordData>();
	const originalFetch = globalThis.fetch;
	try {
		__setZeroDelayHttpGovernorForTests();
		for (const step of steps) {
			if (step.change !== undefined) {
				const n = step.change;
				for (const [id, rows] of source) {
					const latest = Math.max(...rows.map((r) => r.created_at));
					const minute = (latest - BASE) / 60;
					rows.push(row(id + "-new-" + n, minute + 2));
					// A record newly visible behind the forward cursor, within the
					// documented recent re-read window. No assumption about older edits.
					rows.push(row(id + "-late-" + n, minute - 1));
					rows[rows.length - 3]!.favorited_by = ["synthetic-like-" + n];
				}
			}
			globalThis.fetch = fakeFetch(source, step);
			const scope = step.since || step.until ? { time_range: {
				...(step.since ? { since: step.since } : {}),
				...(step.until ? { until: step.until } : {}),
			} } : {};
			let emissions = 0;
			const run = await runOnce({
				host, manifest: MANIFEST, streams: [{ name: STREAM, ...scope }],
				validateRecord, timeRangeFieldFor: consentTimeFieldResolver("groupme"),
				collect: (ctx) => collect({
					...ctx, credentials: { GROUPME_ACCESS_TOKEN: "synthetic-fixture" },
					// After a real stop nothing more goes out, also no position.
					emit: async (message) => {
						if (emissions >= 3) throw new Error("synthetic stop between rows");
						await ctx.emit(message);
					},
					emitRecord: async (stream, data) => {
						if (step.fault === "stop" && ++emissions >= 3) throw new Error("synthetic stop between rows");
						await ctx.emitRecord(stream, data);
					},
				}, {}),
			}, kept);
			const decision = host.decide(run);
			if (decision.rows && decision.replaced.includes(STREAM)) stored.clear();
			for (const message of run.messages) {
				if (message.type === "RECORD" && message.stream === STREAM && decision.rows) {
					const key = String(message.key);
					if (message.op === "delete") stored.delete(key);
					else stored.set(key, message.data);
				}
				if (message.type === "STATE" && decision.positions.includes(message.stream)) kept.positions[message.stream] = message.cursor;
				if (message.type === "DETAIL_GAP_RECOVERED") kept.gaps.delete(message.gap_id);
				if (message.type === "DETAIL_GAP" && (message.retryable as boolean | undefined) !== false) {
					const key = JSON.stringify([message.stream, message.record_key]);
					kept.gaps.set(key, { ...message, gap_id: key } as DetailGapStartEntry);
				}
			}
		}
		const expected = new Map([...source.values()].flat().map((r) => [r.id, r.favorited_by.length]));
		assert.equal(stored.size, expected.size, "every served row stored by unique key; unavailable older history is not invented");
		for (const [id, likes] of expected) assert.equal(stored.get(id)?.like_count, likes, "latest likes for " + id);
	} finally {
		globalThis.fetch = originalFetch;
		__resetHttpGovernorForTests();
	}
}
function stepsFor(seed: number): Step[] {
	const rng = random(seed);
	const steps: Step[] = [{}];
	const faults = ["page", "row", "stop"] as const;
	for (let i = 1; i <= 3; i++) {
		const range = rng(4);
		steps.push({ change: i, fault: faults[(i + seed) % faults.length],
			...(range & 1 ? { since: iso(3 + rng(10)) } : {}),
			...(range & 2 ? { until: iso(12 + rng(12)) } : {}),
		});
	}
	return [...steps, {}, {}];
}
async function shortest(host: Host, steps: Step[], count: number) {
	const prefix = steps.slice(1, -2);
	const choices = Array.from({length: 1 << prefix.length}, (_, bits) => prefix.filter((_, i) => bits & (1 << i))).sort((a, b) => a.length - b.length);
	for (const choice of choices) {
		const trial = [{}, ...choice, {}, {}];
		try { await journey(host, trial, count); } catch { return trial; }
	}
	return steps;
}
test("recent late row and new likes after clean history, including short provider history", async () => {
	for (const host of HOSTS) await journey(host, [{}, { change: 1 }, {}, {}], 105);
});
test("200 seeded multi-group journeys over the actual host model", { timeout: 60_000 }, async () => {
	for (let i = 0; i < 200; i++) {
		const seed = 0x471000 + i;
		const host = HOSTS[i % HOSTS.length]!;
		const steps = stepsFor(seed);
		const count = i % 10 === 0 ? 105 : 12;
		try { await journey(host, steps, count); }
		catch (error) { assert.fail(`seed ${seed} ${host.name}: ${String(error)}; shortest ${JSON.stringify(await shortest(host, steps, count))}`); }
	}
});

test("explicit full refresh replays unchanged full group and chat list records", async () => {
	const source:Source=new Map([["fixture-group",[row("fixture-message",1)]]]);
	const kept={positions:{} as Record<string,unknown>,gaps:new Map<string,DetailGapStartEntry>()};
	const original=globalThis.fetch;
	try{
		__setZeroDelayHttpGovernorForTests();
		const groups= fakeFetch(source,{});
		globalThis.fetch=async input=>{
			const url=new URL(typeof input==="string"?input:input instanceof URL?input.href:input.url);
			if (url.pathname==="/v3/chats") return Response.json({response:[{id:"fixture-chat",other_user:{id:"fixture-other",name:"Fixture"},last_message:"hello",last_message_at:BASE}]});
			return groups(input);
		};
		const plan={host:HOSTS[0]!,manifest:MANIFEST,streams:["groups","direct_messages"],validateRecord,collect:(ctx:Parameters<typeof collect>[0])=>collect({...ctx,credentials:{GROUPME_ACCESS_TOKEN:"synthetic-fixture"}},{})};
		const first=await runOnce(plan,kept);
		const rows=(r:typeof first)=>r.messages.flatMap(m=>m.type==="RECORD"?[[m.stream,m.data]]:[]);
		assert.equal(rows(first).length,2);
		for(const m of first.messages) if(m.type==="STATE")kept.positions[m.stream]=m.cursor;
		assert.deepEqual(rows(await runOnce(plan,kept)),[]);
		assert.deepEqual(rows(await runOnce(plan,kept,true)),rows(first));
	}finally{globalThis.fetch=original;__resetHttpGovernorForTests();}
});
