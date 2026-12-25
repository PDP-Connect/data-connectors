// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import test from "node:test";
import { deflateRawSync } from "node:zlib";
import {
	consentTimeFieldResolver,
	type BrowserCollectContext,
	type DetailGapStartEntry,
	type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { collectAnthropic } from "./index.ts";
import { parseConversation } from "./parsers.ts";
import { validateRecord } from "./schemas.ts";

const MANIFEST = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")) as SyncPlan["manifest"];
const STREAMS = ["conversations", "messages"] as const;
const day = (n: number) => new Date(Date.UTC(2026, 0, n + 1, 12)).toISOString();
const message = (id: number, when: number) => ({
	uuid: `m-${id}`, created_at: day(when), updated_at: day(when),
	sender: "human", content: [{ type: "text", text: `fiction ${id}` }],
});
const chat = (id: number, when: number) => ({
	uuid: `c-${id}`, name: `fiction ${id}`, created_at: day(when),
	updated_at: day(when), chat_messages: [message(id, when)],
});
type Chat = ReturnType<typeof chat>;
type Step = { since?: string | undefined; until?: string | undefined; fault?: "row" | "stop" | undefined; mutate?: number | undefined };
type Stored = Map<string, RecordData>;
type Kept = { positions: Record<string, unknown>; gaps: Map<string, DetailGapStartEntry> };

// The export is a complete snapshot, not a paginated chat API. A small
// fictional ZIP uses the same local download path as the integration tests.
function zip(rows: readonly unknown[]): Buffer {
	const name = Buffer.from("conversations.json");
	const body = Buffer.from(JSON.stringify(rows));
	const compressed = deflateRawSync(body);
	const local = Buffer.alloc(30);
	local.writeUInt32LE(0x04034b50, 0);
	local.writeUInt16LE(20, 4);
	local.writeUInt16LE(0x800, 6);
	local.writeUInt16LE(8, 8);
	local.writeUInt32LE(compressed.length, 18);
	local.writeUInt32LE(body.length, 22);
	local.writeUInt16LE(name.length, 26);
	const entry = Buffer.concat([local, name, compressed]);
	const central = Buffer.alloc(46);
	central.writeUInt32LE(0x02014b50, 0);
	central.writeUInt16LE(20, 4);
	central.writeUInt16LE(20, 6);
	central.writeUInt16LE(0x800, 8);
	central.writeUInt16LE(8, 10);
	central.writeUInt32LE(compressed.length, 20);
	central.writeUInt32LE(body.length, 24);
	central.writeUInt16LE(name.length, 28);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(1, 8);
	end.writeUInt16LE(1, 10);
	end.writeUInt32LE(central.length + name.length, 12);
	end.writeUInt32LE(entry.length, 16);
	return Buffer.concat([entry, central, name, end]);
}

// No browser, network, real account, or export request. Every callback is
// answered by a synthetic source and every navigation stays in this fake.
function fakePage(rows: readonly unknown[], step: number, snapshots: Map<string, Buffer>) {
	const nonce = `fiction-${step}`;
	const page = new EventEmitter() as EventEmitter & {
		goto: (url: string) => Promise<null>;
		evaluate: <T, A>(fn: (a: A) => Promise<T> | T, arg?: A) => Promise<T>;
		waitForTimeout: () => Promise<void>;
	};
	page.waitForTimeout = async () => {};
	page.evaluate = async (fn, arg) => {
		const old = globalThis.fetch;
		globalThis.fetch = async (input) => {
			const url = String(input);
			if (url.includes("/api/organizations") && !url.includes("export_data"))
				return Response.json([{ uuid: "fiction-org", capabilities: ["chat"] }]);
			if (url.includes("/export_data")) {
				snapshots.set(nonce, zip(rows));
				return Response.json({ nonce });
			}
			throw new Error("unexpected synthetic fetch");
		};
		try { return await fn(arg as never); }
		finally { globalThis.fetch = old; }
	};
	page.goto = async (url) => {
		if (url.includes("/export/")) {
			const payload = [...snapshots.entries()].find(([id]) => url.endsWith("/" + id))?.[1];
			assert.ok(payload, "download must refer to a known synthetic snapshot");
			queueMicrotask(() => page.emit("download", {
				saveAs: (path: string) => writeFile(path, payload),
				suggestedFilename: () => "fiction.zip",
			}));
		}
		return null;
	};
	return page as unknown as BrowserCollectContext["page"];
}

async function sync(host: Host, source: Chat[], step: Step, i: number, kept: Kept, stored: Stored, snapshots: Map<string, Buffer>) {
	const rows: unknown[] = structuredClone(source);
	if (step.fault === "row") {
		const broken = structuredClone(source[0]!);
		broken.chat_messages = [null as unknown as ReturnType<typeof message>, ...broken.chat_messages.slice(1)];
		rows[0] = broken;
	}
	const time_range = step.since || step.until
		? { ...(step.since ? { since: step.since } : {}), ...(step.until ? { until: step.until } : {}) }
		: undefined;
	let emitted = 0;
	const run = await runOnce({
		host, manifest: MANIFEST,
		streams: STREAMS.map((name) => ({ name, ...(time_range ? { time_range } : {}) })),
		validateRecord, timeRangeFieldFor: consentTimeFieldResolver("anthropic"),
		collect: (ctx) => collectAnthropic({
			...ctx,
			page: fakePage(rows, i, snapshots),
			storeSourceRecords: false,
			testOverrides: { initialDelayMs: 0 },
			emitRecord: async (stream, data, options) => {
				if (step.fault === "stop" && ++emitted === 3) throw new Error("fictional interruption");
				await ctx.emitRecord(stream, data, options);
			},
		} as Parameters<typeof collectAnthropic>[0]),
	}, kept);
	const decision = host.decide(run);
	if (decision.rows) {
		for (const stream of decision.replaced)
			for (const key of stored.keys()) if (key.startsWith(stream + ":")) stored.delete(key);
		for (const m of run.messages) if (m.type === "RECORD") {
			const key = m.stream + ":" + String(m.key);
			if (m.op === "delete") stored.delete(key);
			else stored.set(key, m.data);
		}
	}
	for (const m of run.messages) {
		if (m.type === "STATE" && decision.positions.includes(m.stream)) kept.positions[m.stream] = m.cursor;
		if (m.type === "DETAIL_GAP_RECOVERED") kept.gaps.delete(m.gap_id);
		if (m.type === "DETAIL_GAP" && !Object.is(m.retryable, false)) {
			const key = JSON.stringify([m.stream, m.record_key]);
			kept.gaps.set(key, { ...m, gap_id: key } as DetailGapStartEntry);
		}
	}
	return run;
}
function newKept(): Kept { return { positions: {}, gaps: new Map() }; }

test("selected child survives a missing parent update timestamp", async () => {
	const source = [chat(1, 2)];
	source[0]!.chat_messages.push(message(2, 10));
	delete (source[0] as Partial<Chat>).updated_at;
	for (const host of HOSTS) {
		const stored: Stored = new Map();
		await sync(host, source, { since: day(9) }, 1, newKept(), stored, new Map());
		assert.equal(stored.get("messages:m-2")?.content, "fiction 2", host.name);
		assert.equal(stored.has("messages:m-1"), false, host.name);
		assert.equal(stored.has("conversations:c-1"), false, host.name);
	}
});

test("persistent malformed child leaves healthy siblings and no new messages watermark", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: new Date("2027-01-01T00:00:00Z") });
	try {
		for (const host of HOSTS) {
			const source = [chat(1, 2), chat(2, 4)];
			const kept = newKept();
			const stored: Stored = new Map();
			const snapshots = new Map<string, Buffer>();
			for (let i = 0; i < 3; i++) {
				t.mock.timers.setTime(Date.parse("2027-01-01T00:00:00Z") + i * 3 * 86_400_000);
				const fault = i > 0 ? "row" : undefined;
				const run = await sync(host, source, { fault }, i, kept, stored, snapshots);
				assert.equal(stored.get("messages:m-2")?.content, "fiction 2", host.name);
				assert.equal(stored.get("messages:m-1")?.content, "fiction 1", host.name);
				if (fault) {
					assert.ok(run.messages.some((m) => m.type === "SKIP_RESULT" && m.stream === "messages"), host.name);
					assert.equal(run.messages.some((m) => m.type === "STATE" && m.stream === "messages"), false, host.name);
				}
			}
		}
	} finally { t.mock.timers.reset(); }
});

function random(seed: number) {
	let state = seed >>> 0;
	return (n: number) => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return (state >>> 8) % n; };
}
function stepsFor(seed: number): Step[] {
	const rng = random(seed);
	const steps: Step[] = [];
	const count = 2 + rng(2);
	for (let i = 0; i < count; i++) {
		const kind = rng(4);
		const fault = i === 1 ? "row" : i === 2 && rng(2) ? "stop" : undefined;
		steps.push({ mutate: i + 1, ...(kind & 1 ? { since: day(rng(6)) } : {}), ...(kind & 2 ? { until: day(8 + rng(5)) } : {}), fault });
	}
	return [...steps, {}, {}, {}];
}
test("200 fixed-seed export journeys across all host decisions converge", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: new Date("2027-01-01T00:00:00Z") });
	try {
		for (let seed = 1; seed <= 200; seed++) {
			const host = HOSTS[(seed - 1) % HOSTS.length]!;
			const steps = stepsFor(seed);
			const source = [chat(1, 2), chat(2, 4), chat(3, 8)];
			const stored: Stored = new Map();
			const kept = newKept();
			const snapshots = new Map<string, Buffer>();
			try {
				for (const [index, step] of steps.entries()) {
					// Time advances through the real export-request interval; no
					// production cooldown is disabled, and no wall-clock waiting.
					t.mock.timers.setTime(Date.parse("2027-01-01T00:00:00Z") + index * 3 * 86_400_000);
					if (step.mutate !== undefined) {
						const n = step.mutate;
						source.push(chat(10 + n, 15 + n), chat(20 + n, n));
						source[0]!.chat_messages.push(message(100 + n, 12 + n));
						source[0]!.chat_messages[0]!.content[0]!.text = `edited ${n}`;
						source[0]!.updated_at = day(12 + n);
					}
					await sync(host, source, step, index, kept, stored, snapshots);
				}
				const expected = new Map<string, RecordData>();
				for (const raw of source) {
					const parsed = parseConversation(raw)!;
					expected.set("conversations:" + parsed.conversation.id, parsed.conversation);
					for (const msg of parsed.messages) expected.set("messages:" + msg.id, msg);
				}
				assert.equal(stored.size, expected.size, "exactly one stored row per source key");
				for (const [key, row] of expected) {
					const actual = stored.get(key);
					assert.ok(actual, key);
					assert.equal(actual.content, row.content, key);
					assert.equal(actual.title, row.title, key);
					assert.equal(actual.message_count, row.message_count, key);
				}
			} catch (error) {
				throw new Error(`seed=${seed} host=${host.name} steps=${JSON.stringify(steps)}`, { cause: error });
			}
		}
	} finally { t.mock.timers.reset(); }
});
