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
import { assertLeftOut } from "../_conformance/host-model/left-out.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { attachmentRecordId } from "./index.ts";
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

test("each kind of data left out, and turned on again", async () => {
	const originalFetch = globalThis.fetch;
	__setZeroDelayHttpGovernorForTests();
	try {
		await assertLeftOut(() => {
			const pictured = (id: string, minute: number): Row => ({ ...row(id, minute),
				attachments: [{ type: "file", url: null, file_id: id }] }) as Row;
			const groups: Source = new Map([["big", Array.from({ length: 230 }, (_, i) => i % 50 === 0 ? pictured("big-" + i, 2 * i + 2) : row("big-" + i, 2 * i + 2))]]);
			const direct = Array.from({ length: 150 }, (_, i) => i % 50 === 0 ? pictured("dm-" + i, 2 * i + 2) : row("dm-" + i, 2 * i + 2));
			const chats = [{ other_user: { id: "other", name: "Fictional" }, created_at: BASE, updated_at: BASE, messages_count: 150 }];
			globalThis.fetch = async (input) => {
				const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
				if (url.pathname === "/v3/chats") return Response.json({ response: Number(url.searchParams.get("page")) === 1 ? chats : [] });
				if (url.pathname === "/v3/direct_messages") {
					const newest = [...direct].sort((a, b) => b.created_at - a.created_at);
					const before = url.searchParams.get("before_id");
					const from = before === null ? 0 : newest.findIndex((r) => r.id === before) + 1;
					return Response.json({ response: { count: direct.length, direct_messages: newest.slice(from, from + 100) } });
				}
				return fakeFetch(groups, {} as Step)(input);
			};
			const all = () => [...groups.get("big")!, ...direct];
			return {
				rows: () => ({
					groups: ["big"], group_messages: groups.get("big")!.map((r) => r.id), direct_messages: ["other"],
					direct_chat_messages: direct.map((r) => r.id),
					attachments: all().flatMap((r) => (r as { attachments: unknown[] }).attachments.map(() => attachmentRecordId(r.id, 0, null))),
				}),
				manifest: MANIFEST, validateRecord, timeRangeFieldFor: consentTimeFieldResolver("groupme"),
				streams: ["groups", "group_messages", "direct_messages", "direct_chat_messages", "attachments"],
				changes: { 2: () => { groups.get("big")!.push(pictured("big-new", 900)); direct.push(pictured("dm-new", 900)); } },
				// The files here have no link, so this upload is never called; it only has to exist.
				collect: (ctx) => collect({ ...ctx, credentials: { GROUPME_ACCESS_TOKEN: "synthetic-fixture" } }, { uploader: async () => null }),
			};
		}, {
			// Attachments come with their messages: none of a message list that is off.
			skip: (leftOut) => !leftOut.includes("attachments") &&
				(leftOut.includes("group_messages") || leftOut.includes("direct_chat_messages")),
		});
	} finally {
		globalThis.fetch = originalFetch;
	}
});

type Upload = (url: string) => Promise<unknown>;
const saved: Upload = async (url) => ({ kind: "hydrated", blobRef: { blob_id: "blob:" + url, mime_type: "image/jpeg", size_bytes: 1, sha256: "a".repeat(64) } });
const linkDead: Upload = async () => ({ kind: "unavailable", reason: "attachment_not_found" });
const downloadFails: Upload = async () => ({ kind: "failed", reason: "attachment_fetch_failed" });
type Toggle = { off?: true; upload?: Upload; arrives?: boolean; fullRefresh?: true };
/** One group of 250 messages, five with a picture, synced to the server host step by step. */
async function toggled(steps: Toggle[], picturesPerMessage = 1) {
	const pictured = (id: string, minute: number): Row => ({ ...row(id, minute),
		attachments: Array.from({ length: picturesPerMessage }, (_, i) => ({ type: "image", url: `https://i.groupme.com/${id}-${i}.jpeg` })) }) as unknown as Row;
	const big = Array.from({ length: 250 }, (_, i) => i % 50 === 0 ? pictured("m" + i, i + 1) : row("m" + i, i + 1));
	const source: Source = new Map([["big", big]]);
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	const records = new Map<string, RecordData>();
	const original = globalThis.fetch;
	__setZeroDelayHttpGovernorForTests();
	try {
		const syncs: { pages: number; positions: string[]; pictures: number; files: number; gaps: number }[] = [];
		for (const step of steps) {
			if (step.arrives) big.push(pictured("late", 900));
			let pages = 0;
			const answer = fakeFetch(source, {});
			globalThis.fetch = async (input) => {
				const url = String(input instanceof Request ? input.url : input);
				if (url.includes("/v3/chats")) return Response.json({ response: [] });
				if (url.includes("/messages")) pages++;
				return answer(input);
			};
			const run = await runOnce({ host: HOSTS[0]!, manifest: MANIFEST, streams: ["group_messages", "attachments"], leftOut: step.off ? ["attachments"] : [], validateRecord,
				collect: (ctx) => collect({ ...ctx, credentials: { GROUPME_ACCESS_TOKEN: "synthetic-fixture" } }, { uploader: step.upload as never }) }, kept, step.fullRefresh);
			const decided = HOSTS[0]!.decide(run);
			for (const m of run.messages) {
				if (m.type === "RECORD") records.set(m.stream + ":" + m.key, m.data);
				if (m.type === "STATE" && decided.positions.includes(m.stream)) kept.positions[m.stream] = m.cursor;
				if (m.type === "DETAIL_GAP") kept.gaps.set(String(m.record_key), { ...m, gap_id: String(m.record_key) } as unknown as DetailGapStartEntry);
				if (m.type === "DETAIL_GAP_RECOVERED") kept.gaps.delete(m.gap_id);
			}
			const all = [...records];
			syncs.push({ pages, positions: decided.positions, gaps: kept.gaps.size,
				/** Pictures that stored messages still point to. */
				pictures: all.filter(([key]) => key.startsWith("group_messages:")).flatMap(([, r]) => (r.attachments as { blob_id?: string }[]).filter((a) => a.blob_id)).length,
				files: all.filter(([key, r]) => key.startsWith("attachments:") && r.blob_ref).length });
		}
		return syncs;
	} finally {
		globalThis.fetch = original;
		__resetHttpGovernorForTests();
	}
}
const held = (syncs: Awaited<ReturnType<typeof toggled>>) => syncs.map((s) => [s.pictures, s.files]);

test("attachments off and on again keeps the pictures whose links have died", async () => {
	const syncs = await toggled([{ upload: saved }, { off: true, upload: saved }, { upload: linkDead }, { upload: linkDead }]);
	assert.deepEqual(held(syncs), [[5, 5], [5, 5], [5, 5], [5, 5]]);
});

test("attachments off and on again brings the files of messages copied meanwhile", async () => {
	const syncs = await toggled([{ upload: saved }, { off: true, upload: saved, arrives: true }, { upload: saved }, { upload: saved }]);
	assert.deepEqual(held(syncs), [[5, 5], [6, 5], [6, 6], [6, 6]]);
	assert.ok(syncs[3]!.pages < syncs[2]!.pages, "the history is read again once");
});

test("a download that fails after attachments are switched on is tried again", async () => {
	const syncs = await toggled([{ off: true, upload: downloadFails }, { upload: downloadFails }, { upload: downloadFails }, { upload: saved }]);
	assert.deepEqual(held(syncs), [[0, 0], [0, 0], [0, 0], [5, 5]]);
	assert.deepEqual(syncs.map((s) => s.gaps), [0, 5, 5, 0]);
});

test("a download that fails for a saved picture does not take it away", async () => {
	const syncs = await toggled([{ upload: saved }, { off: true, upload: saved }, { upload: downloadFails }, { upload: downloadFails }, { upload: saved }]);
	assert.deepEqual(held(syncs), [[5, 5], [5, 5], [5, 5], [5, 5], [5, 5]]);
	assert.equal(syncs[4]!.gaps, 0);
});

for (const [name, upload] of [["whose link has died", linkDead], ["that fails to download", downloadFails]] as const) {
	test(`a full refresh keeps a saved group picture ${name}`, async () => {
		const syncs = await toggled([{ upload: saved }, { upload, fullRefresh: true }, { upload }, { off: true, upload, fullRefresh: true }, { upload: saved, fullRefresh: true }]);
		assert.deepEqual(held(syncs), [[5, 5], [5, 5], [5, 5], [5, 5], [5, 5]]);
		assert.equal(syncs[4]!.gaps, 0);
	});
}

test("trying a failed file again keeps the other picture of its message", async () => {
	const onlySecondFails: Upload = async (url) => url.endsWith("-1.jpeg") ? downloadFails(url) : saved(url);
	const firstDied: Upload = async (url) => url.endsWith("-1.jpeg") ? downloadFails(url) : linkDead(url);
	const secondCameBack: Upload = async (url) => url.endsWith("-1.jpeg") ? saved(url) : linkDead(url);
	const syncs = await toggled([{ upload: onlySecondFails }, { upload: firstDied }, { upload: secondCameBack }], 2);
	assert.deepEqual(held(syncs), [[5, 5], [5, 5], [5, 10]]);
	assert.equal(syncs[2]!.gaps, 0);
});

test("without file upload, switching attachments on reads the history at most once", async () => {
	const syncs = await toggled([{ off: true }, {}, {}, {}, { upload: saved }]);
	assert.ok(syncs[3]!.pages < syncs[0]!.pages, "every sync reads everything again");
	assert.deepEqual(held(syncs).at(-1), [5, 5]);
});

type DirectStep = { off?: true; upload: Upload; arrives?: true; edit?: string; fullRefresh?: true };
/** One direct chat whose first message has a picture, synced to the server host
 *  step by step. Each answer is what is stored after that sync. */
async function direct(steps: DirectStep[]) {
	const pictured = (id: string, minute: number) => ({ ...row(id, minute), attachments: [{ type: "image", url: `https://i.groupme.com/${id}.jpeg` }] });
	const messages: { id: string; created_at: number; text: string; attachments: unknown[] }[] = [pictured("dm-0", 1), row("dm-1", 2)];
	const chats = [{ other_user: { id: "other", name: "Fictional" }, created_at: BASE, updated_at: BASE, messages_count: 2 }];
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	const records = new Map<string, RecordData>();
	const original = globalThis.fetch;
	__setZeroDelayHttpGovernorForTests();
	try {
		const syncs: Record<string, { text: unknown; picture: boolean; file: boolean }>[] = [];
		for (const step of steps) {
			if (step.arrives) messages.push(pictured("late", 900));
			if (step.edit) messages[0]!.text = step.edit;
			globalThis.fetch = async (input) => {
				const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
				if (url.pathname === "/v3/chats") return Response.json({ response: Number(url.searchParams.get("page")) === 1 ? chats : [] });
				assert.equal(url.pathname, "/v3/direct_messages");
				const newest = [...messages].sort((a, b) => b.created_at - a.created_at);
				return Response.json({ response: { count: messages.length, direct_messages: url.searchParams.get("before_id") ? [] : newest } });
			};
			const run = await runOnce({ host: HOSTS[0]!, manifest: MANIFEST, streams: ["direct_chat_messages", "attachments"], leftOut: step.off ? ["attachments"] : [], validateRecord,
				collect: (ctx) => collect({ ...ctx, credentials: { GROUPME_ACCESS_TOKEN: "synthetic-fixture" } }, { uploader: step.upload as never }) }, kept, step.fullRefresh);
			const decided = HOSTS[0]!.decide(run);
			for (const m of run.messages) {
				if (m.type === "RECORD") records.set(m.stream + ":" + m.key, m.data);
				if (m.type === "STATE" && decided.positions.includes(m.stream)) kept.positions[m.stream] = m.cursor;
			}
			syncs.push(Object.fromEntries(messages.filter((r) => r.attachments.length > 0).map((r) => {
				const message = records.get("direct_chat_messages:" + r.id);
				return [r.id, {
					text: message?.text,
					picture: Boolean((message?.attachments as { blob_id?: string }[] | undefined)?.[0]?.blob_id),
					file: Boolean(records.get("attachments:" + attachmentRecordId(r.id, 0, `https://i.groupme.com/${r.id}.jpeg`))?.blob_ref),
				}];
			})));
		}
		return syncs;
	} finally {
		globalThis.fetch = original;
		__resetHttpGovernorForTests();
	}
}
const whole = { text: "dm-0", picture: true, file: true };

for (const [name, upload] of [["whose link has died", linkDead], ["that fails to download", downloadFails]] as const) {
	test(`a saved direct message keeps a picture ${name}`, async () => {
		const syncs = await direct([{ upload: saved }, { upload }, { upload, fullRefresh: true }, { off: true, upload }]);
		assert.deepEqual(syncs.map((s) => s["dm-0"]), [whole, whole, whole, whole]);
	});
}

test("a new direct message whose picture link has died still arrives", async () => {
	const syncs = await direct([{ upload: saved }, { upload: linkDead, arrives: true }]);
	assert.deepEqual(syncs[1]!.late, { text: "late", picture: false, file: false });
});

test("an edit of a saved direct message waits for its picture", async () => {
	const syncs = await direct([{ upload: saved }, { upload: downloadFails, edit: "new words" }, { upload: saved }]);
	assert.deepEqual(syncs.map((s) => s["dm-0"]), [whole, whole, { ...whole, text: "new words" }]);
});
