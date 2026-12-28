// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { DetailGapStartEntry, RecordData } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { collectInstinct } from "./index.ts";
import { validateRecord } from "./schemas.ts";
import type { InstinctGraphql } from "./types.ts";

const MANIFEST = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")) as SyncPlan["manifest"];
const streams = ["chats", "chat_events"] as const;
const BASE = 1767225600;
const clock = (seconds: number) => new Date((BASE + seconds) * 1000).toISOString();
type Event = { id: string; createdAt: number; type: "message"; message: { id: string; content: string; role: "user" | null } };
type Chat = { id: string; events: Event[] };
type Scope = { since?: string; until?: string };
type Step = { scope?: Scope | undefined; mutate?: number | undefined; fault?: "page" | "chat" | "stop" | undefined; historyPageBudget?: number | undefined; silence?: Silence };
/** Which history windows get no answer, what was asked, and whether the account question gets one after the first time. */
type Silence = { chat: (id: string, cursor: unknown) => boolean; account: boolean; asked: string[]; status?: number; accountStatus?: number; outOfTime?: () => boolean };
const event = (id: string, t: number): Event => ({
	id, createdAt: BASE + t, type: "message", message: { id: `msg-${id}`, content: `invented-${id}`, role: "user" },
});
const source = (): Chat[] => [
	{ id: "chat-main", events: Array.from({ length: 12 }, (_, i) => event(`main-${i}`, i)) },
	{ id: "chat-other", events: Array.from({ length: 4 }, (_, i) => event(`other-${i}`, i)) },
];

/** Only the in-memory fixture answers calls; no page, browser or network. */
function fixtureGraphql(chats: Chat[], step: Step): InstinctGraphql {
	let failed = false;
	return async (query, vars = {}) => {
		const op = /query Pdpp(\w+)/.exec(query)?.[1];
		if (op === "InstinctSession" && step.silence?.account && step.silence.asked.length > 0) {
			step.silence.asked.push("account");
			return { status: step.silence.accountStatus ?? 0, json: null };
		}
		if (op === "InstinctSession") return { status: 200, json: { data: { authSession: { user: { id: "invented-user" } } } } };
		if (op === "InstinctChats") return { status: 200, json: {
			data: { chats: { cursor: null, chats: chats.map((c) => ({ id: c.id, title: `invented-${c.id}`, status: "active", source: "fixture" })) } },
		} };
		assert.equal(op, "InstinctChatHistory");
		const chat = chats.find((c) => c.id === vars.chatId);
		assert.ok(chat);
		step.silence?.asked.push(chat.id);
		if (step.silence?.chat(chat.id, vars.cursor)) return { status: step.silence.status ?? 0, json: null };
		const ordered = [...chat.events].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
		const end = typeof vars.cursor === "string" ? Number(vars.cursor) : ordered.length;
		if (!failed && chat.id === "chat-main" && (step.fault === "chat" || (step.fault === "page" && vars.cursor !== null))) {
			failed = true;
			return { status: 503, json: {} };
		}
		const size = Math.min(4, Number(vars.limit ?? 4));
		const start = Math.max(0, end - size);
		return { status: 200, json: {
			data: { chatHistory: { cursor: start === 0 ? null : String(start), events: ordered.slice(start, end) } },
		} };
	};
}
const keep = () => ({
	positions: {} as Record<string, unknown>,
	gaps: new Map<string, DetailGapStartEntry>(),
	rows: new Map<string, Map<string, RecordData>>(streams.map((s) => [s, new Map()])),
});
async function sync(host: Host, chats: Chat[], kept: ReturnType<typeof keep>, step: Step) {
	let count = 0;
	const run = await runOnce({
		host, manifest: MANIFEST, validateRecord,
		streams: streams.map((name) => ({ name, ...(step.scope ? { time_range: step.scope } : {}) })),
		timeRangeFieldFor: (name) => ({ field: name === "chats" ? "last_event_at" : "created_at", format: "date-time" }),
		collect: (ctx) => collectInstinct({
			...ctx,
			requested: new Set(ctx.requested.keys()), scopes: ctx.requested,
			observedAt: clock(200), graphql: fixtureGraphql(chats, step),
			...(step.silence?.outOfTime ? { budget: { shouldStop: step.silence.outOfTime } as never } : {}),
			...(step.historyPageBudget === undefined ? {} : { historyPageBudget: step.historyPageBudget }),
			emitRecord: async (stream, data) => {
				if (step.fault === "stop" && stream === "chat_events" && ++count === 2) throw new Error("synthetic interruption");
				await ctx.emitRecord(stream, data);
			},
		}),
	}, kept);
	const decision = host.decide(run);
	if (decision.rows) for (const stream of decision.replaced) kept.rows.get(stream)?.clear();
	for (const message of run.messages) {
		if (message.type === "RECORD" && decision.rows) {
			const rows = kept.rows.get(message.stream);
			if (message.op === "delete") rows?.delete(String(message.key));
			else rows?.set(String(message.key), message.data);
		}
		if (message.type === "STATE" && decision.positions.includes(message.stream)) kept.positions[message.stream] = message.cursor;
		if (message.type === "DETAIL_GAP_RECOVERED") kept.gaps.delete(message.gap_id);
		if (message.type === "DETAIL_GAP" && (message as { retryable?: boolean }).retryable !== false) {
			const key = JSON.stringify([message.stream, message.record_key]);
			kept.gaps.set(key, { ...message, gap_id: key } as DetailGapStartEntry);
		}
	}
}
function verify(chats: Chat[], kept: ReturnType<typeof keep>) {
	const rows = kept.rows.get("chat_events")!;
	const parents = kept.rows.get("chats")!;
	assert.equal(parents.size, chats.length);
	assert.equal(rows.size, chats.reduce((n, c) => n + c.events.length, 0), "exact event keys");
	for (const chat of chats) {
		assert.equal(parents.get(chat.id)?.last_event_at, new Date(Math.max(...chat.events.map((e) => e.createdAt)) * 1000).toISOString());
		for (const e of chat.events) assert.equal(rows.get(e.id)?.content, e.message.content, `current ${e.id}`);
	}
}
function change(chats: Chat[], n: number) {
	const main = chats[0]!;
	const before = Math.max(...main.events.map((e) => e.createdAt));
	const latest = main.events.find((e) => e.createdAt === before)!;
	latest.message.content = `edited-${n}`;
	// Late event at the prior newest second (the currently promised overlap).
	main.events.push(event(`late-${n}`, before - BASE), event(`head-${n}`, before - BASE + 1));
	chats[1]!.events.push(event(`other-new-${n}`, 20 + n));
}
function stepsFor(seed: number): Step[] {
	let x = seed >>> 0;
	const pick = (n: number) => { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return (x >>> 0) % n; };
	const scope = (): Scope | undefined => {
		const k = pick(4);
		return k === 0 ? undefined : { ...(k !== 2 ? { since: clock(2 + pick(8)) } : {}), ...(k !== 1 ? { until: clock(10 + pick(6)) } : {}) };
	};
	const faults = ["page", "chat", "stop"] as const;
	return [{}, { mutate: 1, scope: scope() }, { mutate: 2, scope: scope(), fault: faults[pick(3)]! }, {}, {}];
}
async function journey(host: Host, steps: readonly Step[]) {
	const chats = source();
	const kept = keep();
	for (const step of steps) {
		if (step.mutate !== undefined) change(chats, step.mutate);
		await sync(host, chats, kept, step);
	}
	verify(chats, kept);
}
async function minimize(host: Host, steps: Step[]) {
	let current = steps;
	for (let i = 0; i < current.length - 2;) {
		const candidate = current.filter((_, index) => index !== i);
		try { await journey(host, candidate); i++; }
		catch { current = candidate; i = 0; }
	}
	return current;
}
test("a content-only edit in the already-read newest window is stored", async () => {
	for (const host of HOSTS) {
		const chats = source();
		const kept = keep();
		await sync(host, chats, kept, {});
		chats[0]!.events.at(-1)!.message.content = "edited newest message";
		await sync(host, chats, kept, {});
		verify(chats, kept);
	}
});
test("an edit of the newest message arrives, also with a position from before edits were kept", async () => {
	for (const host of HOSTS) {
		const chats = source();
		const kept = keep();
		await sync(host, chats, kept, {});
		const position = kept.positions.chats as { head_fingerprints?: unknown } | undefined;
		if (position) delete position.head_fingerprints;
		const latest = chats[0]!.events.at(-1)!;
		latest.message.content = "edited text";
		await sync(host, chats, kept, {});
		verify(chats, kept);
	}
});
test("a lower fixture history cap keeps debt while a new head arrives", async () => {
	for (const host of HOSTS) {
		const chats = source();
		const kept = keep();
		await sync(host, chats, kept, { historyPageBudget: 1 });
		change(chats, 1);
		await sync(host, chats, kept, {});
		await sync(host, chats, kept, {});
		verify(chats, kept);
	}
});
const tenChats = (): Chat[] =>
	Array.from({ length: 10 }, (_, c) => ({ id: `chat-${c}`, events: Array.from({ length: 6 }, (_, i) => event(`c${c}-${i}`, i)) }));
const placesOf = (kept: ReturnType<typeof keep>) =>
	(kept.positions.chats as { chats: Record<string, { newest_created_at: number }> }).chats;
for (const host of HOSTS) test(`${host.name}: when Instinct goes silent, three chats and one account question are asked, and the rest wait for the next sync`, async () => {
	const chats = tenChats();
	const kept = keep();
	await sync(host, chats, kept, {});
	const before = placesOf(kept);
	for (const [c, chat] of chats.entries()) chat.events.push(event(`c${c}-new`, 50));
	const asked: string[] = [];
	await sync(host, chats, kept, { silence: { chat: (id) => Number(id.slice(5)) >= 2, account: true, asked } });
	assert.deepEqual(asked, ["chat-0", "chat-1", "chat-2", "chat-3", "chat-4", "account"], host.name);
	const waiting = chats.slice(2).map((chat) => chat.id);
	assert.deepEqual([...kept.gaps.values()].map((gap) => gap.record_key), waiting, "each chat not read is named");
	const after = placesOf(kept);
	for (const id of ["chat-0", "chat-1"]) assert.equal(after[id]?.newest_created_at, BASE + 50, "a chat that was read goes on");
	for (const id of waiting) assert.deepEqual(after[id], before[id], "the others keep their place");
	await sync(host, chats, kept, {});
	verify(chats, kept);
	// Only a host that hands the noted chats back can have them settled.
	if (host.storedGapReasons.size > 0) assert.equal(kept.gaps.size, 0);
});
for (const host of HOSTS) test(`${host.name}: three chats that never answer do not keep the others away`, async () => {
	const chats = tenChats();
	const kept = keep();
	const broken = ["chat-0", "chat-1", "chat-2"];
	await sync(host, chats, kept, { silence: { chat: (id) => broken.includes(id), account: false, asked: [] } });
	for (const chat of chats.slice(3)) for (const e of chat.events) assert.ok(kept.rows.get("chat_events")!.has(e.id), `${host.name} ${e.id}`);
	assert.deepEqual([...kept.gaps.values()].map((gap) => gap.record_key), broken);
});
for (const host of HOSTS) test(`${host.name}: a chat now and then without an answer does not end the asking`, async () => {
	const chats = tenChats();
	const asked: string[] = [];
	const quiet = ["chat-0", "chat-1", "chat-3", "chat-4", "chat-6"];
	await sync(host, chats, keep(), { silence: { chat: (id) => quiet.includes(id), account: true, asked } });
	assert.ok(!asked.includes("account"));
	assert.equal(new Set(asked).size, 10, host.name);
});
for (const host of HOSTS) test(`${host.name}: when only the chats are silent, the asking ends at the time limit and the sync is saved`, async () => {
	const chats = tenChats();
	const kept = keep();
	await sync(host, chats, kept, {});
	const before = placesOf(kept);
	const asked: string[] = [];
	await sync(host, chats, kept, { silence: { chat: () => true, account: false, asked, outOfTime: () => asked.length >= 6 } });
	assert.deepEqual(asked, chats.slice(0, 6).map((chat) => chat.id));
	assert.deepEqual(placesOf(kept), before);
	assert.equal(kept.gaps.size, 10);
	// An answer between the silent chats does not put the limit off.
	asked.length = 0;
	const answers = ["chat-2", "chat-5"];
	await sync(host, chats, kept, { silence: { chat: (id) => !answers.includes(id), account: false, asked, outOfTime: () => asked.length >= 3 } });
	assert.deepEqual(asked, chats.slice(0, 4).map((chat) => chat.id));
});
for (const host of HOSTS) test(`${host.name}: only a real answer to the account question goes on, and a server error is not silence`, async () => {
	const asked: string[] = [];
	await sync(host, tenChats(), keep(), { silence: { chat: () => true, account: true, accountStatus: 503, asked } });
	assert.deepEqual(asked, ["chat-0", "chat-1", "chat-2", "account"]);
	asked.length = 0;
	const kept = keep();
	await sync(host, tenChats(), kept, { silence: { chat: () => true, account: true, accountStatus: 401, asked } });
	assert.deepEqual(asked, ["chat-0", "chat-1", "chat-2", "account"]);
	assert.deepEqual(kept.positions, {}, "signed out: the sync ends");
	asked.length = 0;
	await sync(host, tenChats(), keep(), { silence: { chat: () => true, account: true, status: 503, asked } });
	assert.equal(asked.length, 10);
	assert.ok(!asked.includes("account"));
});
for (const host of HOSTS) test(`${host.name}: silence that begins with the older pages ends the asking too, and keeps the chats that are whole`, async () => {
	const chats = tenChats();
	chats.at(-1)!.events.length = 2;
	const kept = keep();
	const asked: string[] = [];
	await sync(host, chats, kept, { silence: { chat: (_id, cursor) => cursor !== null, account: true, asked } });
	assert.deepEqual(asked.slice(10), ["chat-0", "chat-1", "chat-2", "account"], host.name);
	assert.deepEqual([...kept.rows.get("chat_events")!.keys()], ["c9-0", "c9-1"]);
	assert.equal(kept.gaps.size, 9);
	await sync(host, chats, kept, {});
	verify(chats, kept);
});
test("fixed-seed synthetic chat histories converge across actual host decisions", async () => {
	for (let seed = 1; seed <= 200; seed++) for (const host of HOSTS) {
		const steps = stepsFor(seed);
		try { await journey(host, steps); }
		catch (error) { throw new Error(JSON.stringify({ host: host.name, seed, steps, minimal: await minimize(host, steps) }), { cause: error }); }
	}
});
