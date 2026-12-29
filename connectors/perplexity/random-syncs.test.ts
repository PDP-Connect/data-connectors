// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type {
	BrowserCollectContext, DetailGapStartEntry, RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { assertLeftOut } from "../_conformance/host-model/left-out.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { collectPerplexity, PAGE_SIZE } from "./index.ts";
import { entryMessages, normalizeInstant } from "./parsers.ts";
import { validateRecord } from "./schemas.ts";

const MANIFEST = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")) as SyncPlan["manifest"];
const STREAMS = ["conversations", "messages"] as const;
const stamp = (n: number) => new Date(Date.UTC(2026, 0, 1, n)).toISOString();
type Entry = { id: string; at: number; updated: number; answer: string; bad?: boolean };
type Thread = { id: string; entries: Entry[] };
type Step = { scope?: { since?: string; until?: string } | undefined; mutate?: number; fault?: "list" | "detail" | "stop"; listBudget?: number; threadBudget?: number };

const entry = (id: string, at: number): Entry => ({ id, at, updated: at, answer: `answer-${id}` });
const thread = (id: string, at: number, count = 1): Thread => ({
	id, entries: Array.from({ length: count }, (_, index) => entry(`${id}-${index}`, at + index)),
});
const updated = (t: Thread) => Math.max(...t.entries.map((e) => e.updated));
const listItem = (t: Thread, hasNext: boolean) => ({
	context_uuid: t.id, slug: t.id, title: `Synthetic ${t.id}`,
	mode: "web", status: "COMPLETED", query_count: t.entries.length,
	last_query_datetime: stamp(updated(t)), has_next_page: hasNext,
});
const payloadEntry = (e: Entry) => ({
	uuid: e.id, status: "COMPLETED", query_str: `question-${e.id}`,
	entry_created_datetime: stamp(e.at), entry_updated_datetime: stamp(e.updated),
	blocks: [{ intended_usage: "ask_text", markdown_block: { answer: e.bad ? 42 : e.answer } }],
});

let detailReads = 0;

/** Return invented data without invoking the browser callback or any fetch. */
function fakePage(source: Thread[], step: Step): BrowserCollectContext["page"] {
	let failed = false;
	return {
		evaluate: async (_callback: unknown, arg?: { url: string; body?: string }) => {
			if (arg === undefined) return "signed_in";
			const url = new URL(arg.url, "https://example.invalid");
			if (url.pathname.endsWith("/list_ask_threads")) {
				const offset = (JSON.parse(arg.body ?? "{}") as { offset: number }).offset;
				if (step.fault === "list" && offset > 0 && !failed) {
					failed = true;
					throw new Error("perplexity_internal_api_503");
				}
				const sorted = [...source].sort((a, b) => updated(b) - updated(a) || a.id.localeCompare(b.id));
				const page = sorted.slice(offset, offset + PAGE_SIZE);
				return JSON.stringify(page.map((t, i) => listItem(t, offset + i + 1 < sorted.length)));
			}
			const id = decodeURIComponent(url.pathname.split("/").at(-1) ?? "");
			const found = source.find((t) => t.id === id);
			assert.ok(found, "the fixture serves only its own threads");
			if (step.fault === "detail" && !failed) {
				failed = true;
				throw new Error("perplexity_internal_api_503");
			}
			detailReads += 1;
			const offset = Number(url.searchParams.get("offset") ?? 0);
			const size = Number(url.searchParams.get("limit") ?? 10);
			return JSON.stringify({
				status: "COMPLETED",
				entries: found.entries.slice(offset, offset + size).map(payloadEntry),
				has_next_page: offset + size < found.entries.length,
			});
		},
		goto: async () => { throw new Error("No navigation in a synthetic test"); },
	} as unknown as BrowserCollectContext["page"];
}

type Snapshot = {
	positions: Record<string, unknown>;
	gaps: Map<string, DetailGapStartEntry>;
	stored: Map<string, Map<string, RecordData>>;
};
const snapshot = (): Snapshot => ({
	positions: {}, gaps: new Map(), stored: new Map(STREAMS.map((stream) => [stream, new Map()])),
});

async function sync(host: Host, source: Thread[], kept: Snapshot, step: Step) {
	let emitted = 0;
	const run = await runOnce({
		host, manifest: MANIFEST, validateRecord,
		streams: STREAMS.map((name) => ({ name, ...(step.scope ? { time_range: step.scope } : {}) })),
		timeRangeFieldFor: (name) => ({
			field: name === "messages" ? "create_time" : "update_time", format: "date-time",
		}),
		collect: (ctx) => collectPerplexity({
			...ctx,
			page: fakePage(source, step),
			emitRecord: async (stream, data) => {
				if (step.fault === "stop" && ++emitted === 5) throw new Error("synthetic interrupted collection");
				await ctx.emitRecord(stream, data);
			},
		} as BrowserCollectContext, {
			threadDelayMs: 0,
			delay: async () => {},
			...(step.listBudget === undefined ? {} : { listPageBudget: step.listBudget }),
			...(step.threadBudget === undefined ? {} : { threadPageBudget: step.threadBudget }),
		}),
	}, kept);
	const decision = host.decide(run);
	if (decision.rows) {
		for (const stream of decision.replaced) kept.stored.get(stream)?.clear();
	}
	for (const message of run.messages) {
		if (message.type === "RECORD" && decision.rows) {
			const rows = kept.stored.get(message.stream);
			if (message.op === "delete") rows?.delete(String(message.key));
			else rows?.set(String(message.key), message.data);
		}
		if (message.type === "STATE" && decision.positions.includes(message.stream))
			kept.positions[message.stream] = message.cursor;
		if (message.type === "DETAIL_GAP_RECOVERED") kept.gaps.delete(message.gap_id);
		if (message.type === "DETAIL_GAP" && (message as { retryable?: boolean }).retryable !== false) {
			const key = JSON.stringify([message.stream, message.record_key]);
			kept.gaps.set(key, { ...message, gap_id: key } as DetailGapStartEntry);
		}
	}
	return { decision, messages: run.messages };
}

function verify(source: Thread[], kept: Snapshot) {
	const conversations = kept.stored.get("conversations")!;
	const messages = kept.stored.get("messages")!;
	assert.equal(conversations.size, source.length, "exact conversation keys");
	const expected = new Map<string, string | null>();
	for (const t of source) {
		assert.equal(conversations.get(t.id)?.entry_count, t.entries.length, `count ${t.id}`);
		assert.equal(conversations.get(t.id)?.update_time, normalizeInstant(stamp(updated(t))), `update ${t.id}`);
		for (const e of t.entries) {
			const read = entryMessages(payloadEntry(e), t.id);
			assert.equal(read.kind, "ok", "valid invented entry");
			if (read.kind === "ok") {
				expected.set(read.user.id, read.user.content);
				expected.set(read.assistant.id, read.assistant.content);
			}
		}
	}
	assert.equal(messages.size, expected.size, "exact message keys");
	for (const [key, content] of expected) assert.equal(messages.get(key)?.content, content, `newest content ${key}`);
}

function stepsFor(seed: number): Step[] {
	let state = seed >>> 0;
	const pick = (n: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state % n;
	};
	const scope = () => {
		const k = pick(4);
		return k === 0 ? undefined : {
			...(k !== 2 ? { since: stamp(3 + pick(30)) } : {}),
			...(k !== 1 ? { until: stamp(40 + pick(20)) } : {}),
		};
	};
	return [
		{ scope: scope(), listBudget: 1, threadBudget: 1 },
		{ scope: scope(), mutate: 1, fault: pick(2) ? "list" : "detail" },
		{ scope: scope(), mutate: 2, fault: "stop" },
		{}, {},
	];
}

async function journey(host: Host, steps: readonly Step[]) {
	const source = Array.from({ length: 23 }, (_, i) => thread(`t-${i}`, i, i === 22 ? 12 : 1));
	const kept = snapshot();
	for (const step of steps) {
		if (step.mutate !== undefined) {
			const n = step.mutate;
			source.push(thread(`head-${n}`, 80 + n), thread(`late-${n}`, n));
			const changed = source[n]!;
			changed.entries[0]!.answer = `edited-${n}`;
			changed.entries[0]!.updated = 70 + n;
			changed.entries.push(entry(`new-answer-${n}`, 70 + n));
		}
		await sync(host, source, kept, step);
	}
	verify(source, kept);
}

async function smallestFailing(host: Host, steps: Step[]): Promise<Step[]> {
	let current = steps;
	for (let i = 0; i < current.length - 2;) {
		const candidate = current.filter((_, index) => index !== i);
		try { await journey(host, candidate); i += 1; }
		catch { current = candidate; i = 0; }
	}
	return current;
}

test("random synthetic Perplexity series converge against the three host decisions", async () => {
	for (let seed = 1; seed <= 200; seed++) {
		const steps = stepsFor(seed);
		for (const host of HOSTS) {
			try { await journey(host, steps); }
			catch (error) {
				const minimal = await smallestFailing(host, steps);
				throw new Error(JSON.stringify({ seed, host: host.name, steps, minimal }), { cause: error });
			}
		}
	}
});

test("a scoped partial thread cannot establish an unscoped complete prefix", async () => {
	for (const host of HOSTS) {
		for (const finishInsideScope of [false, true]) {
			const source = [thread("long", 0, 12)];
			const kept = snapshot();
			const scope = { since: stamp(5) };
			await sync(host, source, kept, { scope, threadBudget: 1 });
			if (finishInsideScope) await sync(host, source, kept, { scope });
			await sync(host, source, kept, {});
			await sync(host, source, kept, {});
			verify(source, kept);
		}
	}
});

for (const host of HOSTS) {
	test(`one answer that can never be read does not make each sync read the library again, ${host.name}`, async () => {
		const source = [thread("damaged", 0, 2), thread("whole", 50, 2)];
		source[0]!.entries[0]!.bad = true;
		const kept = snapshot();
		for (let n = 0; n < 3; n += 1) {
			detailReads = 0;
			const { decision, messages } = await sync(host, source, kept, {});
			assert.equal(detailReads, n === 0 ? 2 : 0, `sync ${n + 1}`);
			assert.ok(kept.positions.messages, "the position is kept");
			// Counts or a notice still say that something is missing.
			assert.ok(messages.some((message) =>
				(message.type === "SKIP_RESULT" || message.type === "PROGRESS") &&
				message.stream === "messages" &&
				/could not be read/.test(message.message ?? "")));
			if (host.name !== "desktop") assert.ok(!decision.complete.includes("messages"));
		}
		assert.equal(kept.stored.get("messages")!.size, 6);
	});

	// The phone keeps no position beside a thread that goes on in the next sync.
	if (host.name === "phone") continue;
	test(`a long thread with an answer that cannot be read is still read to its end, ${host.name}`, async () => {
		const source = [thread("long", 0, 45)];
		source[0]!.entries[2]!.bad = true;
		const kept = snapshot();
		for (let n = 0; n < 6; n += 1) await sync(host, source, kept, { threadBudget: 1 });
		assert.equal(kept.stored.get("messages")!.size, 88);
		detailReads = 0;
		const { decision } = await sync(host, source, kept, { threadBudget: 1 });
		assert.equal(detailReads, 0);
		if (host.name !== "desktop") assert.ok(!decision.complete.includes("messages"));
	});
}

test("each kind of data left out, and turned on again", () =>
	assertLeftOut(() => {
		const source = Array.from({ length: 23 }, (_, i) => thread(`t-${i}`, i, i === 22 ? 12 : 1));
		const ids = () => ({
			conversations: source.map((t) => t.id),
			messages: source.flatMap((t) => t.entries.flatMap((e) => {
				const read = entryMessages(payloadEntry(e), t.id);
				return read.kind === "ok" ? [read.user.id, read.assistant.id] : [];
			})),
		});
		return {
			manifest: MANIFEST, validateRecord, streams: [...STREAMS], rows: ids,
			timeRangeFieldFor: (name) => ({ field: name === "messages" ? "create_time" : "update_time", format: "date-time" }),
			changes: { 2: () => source.push(thread("head", 80), thread("late", 1)) },
			collect: (ctx) => collectPerplexity({ ...ctx, page: fakePage(source, {}) } as BrowserCollectContext,
				{ threadDelayMs: 0, delay: async () => {}, listPageBudget: 2, threadPageBudget: 1 }),
		};
	}, {
		// The manifest: create_time is null on a conversations-only run.
		ignore: (leftOut) => leftOut.includes("messages") ? ["create_time"] : [],
	}));
