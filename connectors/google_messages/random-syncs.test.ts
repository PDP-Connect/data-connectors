// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { consentTimeFieldResolver, type DetailGapStartEntry, type RecordData } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { collect, type GmcliInvoker } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const MANIFEST = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")) as SyncPlan["manifest"];
type Model = { id: string; chat: string; at: number; body: string };
type Step = { mutate?: number | undefined; since?: string | undefined; until?: string | undefined; fault?: "chat" | "row" | "stop" | undefined };
const epoch = Date.UTC(2026, 0, 1);
const at = (i: number) => epoch + i * 60_000;
const date = (i: number) => new Date(at(i)).toISOString();
function random(seed: number) {
	let state = seed >>> 0;
	return (n: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return (state >>> 8) % n;
	};
}
const chatNames = ["fictional-a", "fictional-b", "fictional-c"];
const result = (data: unknown) => ({ exitCode: 0, stderr: "", stdout: JSON.stringify(data) });

/** Invented local helper replies only: no command execution or account data. */
function fake(source: Model[], step: Step, chats: string[] = chatNames, failedChats: ReadonlySet<string> = new Set()) {
	const queries: string[] = [];
	const invoke: GmcliInvoker = async args => {
		const value = (flag: string) => args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
		const limit = Number(value("--limit") ?? 0);
		assert.ok(limit > 0);
		if (args.includes("chats")) return result(chats.slice(0, limit).map((chat, i) => ({
			conversation_id: chat, name: chat,
			last_message_time_ms: Math.max(at(-i), ...source.filter(r => r.chat === chat).map(r => r.at)),
		})));
		const chat = value("--conv")!;
		assert.ok(chats.includes(chat), "only current synthetic conversation ids");
		queries.push(chat);
		if (failedChats.has(chat) || (step.fault === "chat" && chat === chats[1])) throw new Error("fictional conversation read failure");
		const since = value("--since") ? Date.parse(value("--since")!) : Number.NEGATIVE_INFINITY;
		const until = value("--until") ? Date.parse(value("--until")!) : Number.POSITIVE_INFINITY;
		const rows = source.filter(r => r.chat === chat && r.at >= since && r.at <= until)
			.sort((a, b) => b.at - a.at || b.id.localeCompare(a.id)).slice(0, limit);
		return result(rows.map((row, i) => ({
			message_id: row.id, conversation_id: row.chat, timestamp_ms: row.at,
			body: step.fault === "row" && chat === chats[0] && i === 0 ? 17 : row.body,
			is_from_me: false,
		})));
	};
	return { invoke, queries };
}

async function journey(host: Host, steps: readonly Step[]) {
	const source: Model[] = Array.from({ length: 9 }, (_, i) => ({
		id: "fictional-" + i, chat: chatNames[i % 3]!, at: at(i + 1), body: "Initial " + i,
	}));
	const stored = new Map<string, RecordData>();
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	for (const step of steps) {
		const n = step.mutate;
		if (n !== undefined) {
			source.push({ id: "new-" + n, chat: chatNames[0]!, at: at(10 + n), body: "New " + n },
				{ id: "late-" + n, chat: chatNames[2]!, at: at(1), body: "Late " + n });
			source[n % 9]!.body = "Edited " + n;
		}
		const scope = step.since || step.until ? { time_range: {
			...(step.since ? { since: step.since } : {}),
			...(step.until ? { until: step.until } : {}),
		} } : {};
		const io = fake(source, step);
		let emits = 0;
		const run = await runOnce({
			host, manifest: MANIFEST, streams: [{ name: "messages", ...scope }], validateRecord,
			timeRangeFieldFor: consentTimeFieldResolver("google_messages"),
			collect: ctx => collect({
				...ctx,
				emitRecord: async (stream, data, options) => {
					if (step.fault === "stop" && ++emits === 3) throw new Error("fictional stop");
					await ctx.emitRecord(stream, data, options);
				},
			}, io.invoke),
		}, kept);
		const decision = host.decide(run);
		if (decision.rows && decision.replaced.includes("messages")) stored.clear();
		const seen = new Set<string>();
		for (const m of run.messages) {
			if (m.type === "RECORD" && m.stream === "messages" && decision.rows) {
				const key = String(m.key);
				assert.ok(!seen.has(key), "duplicate in one sync " + key);
				seen.add(key);
				if (m.op === "delete") stored.delete(key);
				else stored.set(key, m.data);
			}
			if (m.type === "STATE" && decision.positions.includes(m.stream)) kept.positions[m.stream] = m.cursor;
		}
	}
	assert.equal(stored.size, source.length);
	for (const row of source) {
		assert.equal(stored.get(row.id)?.body, row.body, row.id + " newest body");
		assert.equal(stored.get(row.id)?.sent_at, new Date(row.at).toISOString(), row.id + " date");
	}
}
function stepsFor(seed: number): Step[] {
	const rng = random(seed);
	const faults: NonNullable<Step["fault"]>[] = ["chat", "row", "stop"];
	const steps: Step[] = [{}];
	for (let n = 1; n <= 3; n++) {
		const kind = rng(4);
		steps.push({ mutate: n, fault: faults.splice(rng(faults.length), 1)[0]!,
			...(kind & 1 ? { since: date(rng(4)) } : {}),
			...(kind & 2 ? { until: date(6 + rng(8)) } : {}),
		});
	}
	return [...steps, {}, {}];
}
async function shortest(host: Host, steps: Step[]) {
	const prefix = steps.slice(0, -2);
	const candidates = Array.from({ length: 1 << prefix.length }, (_, bits) =>
		prefix.filter((_, i) => bits & (1 << i)),
	).sort((a, b) => a.length - b.length);
	for (const prefix of candidates) {
		const trial = [...prefix, {}, {}];
		try { await journey(host, trial); } catch { return trial; }
	}
	return steps;
}
test("216 fictional multi-conversation sync series retain late and edited messages", { timeout: 60_000 }, async () => {
	for (let i = 0; i < 216; i++) {
		const host = HOSTS[i % HOSTS.length]!;
		const seed = 0x35be00 + i;
		const steps = stepsFor(seed);
		try { await journey(host, steps); } catch (error) {
			const minimal = await shortest(host, steps);
			assert.fail(`seed ${seed} ${host.name}: ${String(error)}; shortest failing series ${JSON.stringify(minimal)}`);
		}
	}
});

test("a same-millisecond bucket beyond 500 is read completely before the older page", async () => {
	const host = HOSTS.find(h => h.name === "server")!;
	const source = Array.from({ length: 503 }, (_, i) => ({
		id: "tie-" + i, chat: chatNames[0]!, at: at(5), body: "Fictional tie " + i,
	}));
	source.push({ id: "older", chat: chatNames[0]!, at: at(4), body: "Fictional older" });
	const io = fake(source, {});
	const run = await runOnce({
		host, manifest: MANIFEST, streams: ["messages"], validateRecord,
		timeRangeFieldFor: consentTimeFieldResolver("google_messages"),
		collect: ctx => collect(ctx, io.invoke),
	}, { positions: {}, gaps: new Map() });
	const ids = run.messages.flatMap(m => m.type === "RECORD" ? [String(m.key)] : []);
	assert.equal(ids.length, source.length);
	assert.equal(new Set(ids).size, source.length);
});

for (const host of HOSTS) for (const [name, healthy] of [
	["in the middle", [0, 11]], ["at the front", [10, 11]],
] as const) {
	test(`many conversations ${name} that always fail do not hide the others: ${host.name}`, async () => {
		const chats = Array.from({ length: 12 }, (_, i) => "fictional-" + i);
		const source = chats.map((chat, i) => ({ id: "message-" + i, chat, at: at(20 - i), body: "Fictional " + i }));
		const failed = new Set(chats.filter((_, i) => !(healthy as readonly number[]).includes(i)));
		const io = fake(source, {}, chats, failed);
		const run = await runOnce({
			host, manifest: MANIFEST, streams: ["messages"], validateRecord,
			timeRangeFieldFor: consentTimeFieldResolver("google_messages"),
			collect: ctx => collect(ctx, io.invoke),
		}, { positions: {}, gaps: new Map() });
		assert.deepEqual(run.messages.flatMap(m => m.type === "RECORD" ? [String(m.key)] : []).sort(),
			healthy.map(i => "message-" + i).sort());
		assert.equal(io.queries.filter(chat => failed.has(chat)).length, 10, "ten failed reads end the sync");
		assert.ok(run.messages.some(m => m.type === "DETAIL_COVERAGE" && Number(m.covered) < Number(m.considered)));
	});
}

test("a conversation between two blocks that always fail arrives in a later sync", async () => {
	const host = HOSTS.find(h => h.name === "server")!;
	const chats = Array.from({ length: 24 }, (_, i) => "fictional-" + i);
	const source = chats.map((chat, i) => ({ id: "message-" + i, chat, at: at(40 - i), body: "Fictional " + i }));
	const healthy = [0, 11, 12, 23];
	const failed = new Set(chats.filter((_, i) => !healthy.includes(i)));
	const arrived = new Set<string>();
	for (let sync = 0; sync < 60; sync++) {
		const io = fake(source, {}, chats, failed);
		const run = await runOnce({
			host, manifest: MANIFEST, streams: ["messages"], validateRecord,
			timeRangeFieldFor: consentTimeFieldResolver("google_messages"),
			collect: ctx => collect(ctx, io.invoke),
		}, { positions: {}, gaps: new Map() });
		for (const m of run.messages) if (m.type === "RECORD") arrived.add(String(m.key));
		assert.ok(io.queries.filter(chat => failed.has(chat)).length <= 20, "the failed reads of one sync stay few");
	}
	assert.deepEqual([...arrived].sort(), healthy.map(i => "message-" + i).sort());
});
