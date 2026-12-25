// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
	consentTimeFieldResolver,
	type DetailGapStartEntry,
	type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { appleDateToIso, queryMessageRows } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const STREAM = "messages";
const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
const timeRangeFieldFor = consentTimeFieldResolver("imessage");
const SECOND = 1_000_000_000n;
const WEEK = 7n * 86400n * SECOND;
const day = (i: number) => new Date(Date.UTC(2024, 0, i + 1, 12)).toISOString();
const apple = (i: number) => Math.floor(Date.parse(day(i)) / 1000) - 978307200;
type Row = { id: number; chat: number; date: number | null; text: string };
type Step = { mutation?: number | undefined; fault?: "row" | "stop" | "query" | undefined; since?: string | undefined; until?: string | undefined; repairDate?: boolean | undefined };
function random(seed: number) {
	let state = seed >>> 0;
	return (n: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state % n;
	};
}
const guid = (id: number) => `fictional-message-${id}`;

// This database is created from scratch in memory, never a copy of chat.db.
// No real contacts, chats, device files or attachment paths are accessed.
function fixture(rows: Row[]) {
	const db = new DatabaseSync(":memory:");
	db.exec(`
		CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT);
		CREATE TABLE message (
			ROWID INTEGER PRIMARY KEY, guid TEXT, handle_id INTEGER, service TEXT,
			is_from_me INTEGER, text TEXT, date INTEGER, date_read INTEGER,
			cache_has_attachments INTEGER
		);
		CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER);
		CREATE TABLE chat_recoverable_message_join (chat_id INTEGER, message_id INTEGER);
		CREATE INDEX message_idx_date ON message (date);
	`);
	const insert = db.prepare("INSERT INTO message (ROWID,guid,date,is_from_me,cache_has_attachments,text,service) VALUES (?,?,?,0,0,?,'iMessage')");
	const join = db.prepare("INSERT INTO chat_message_join (chat_id,message_id) VALUES (?,?)");
	for (const row of rows) {
		insert.run(row.id, guid(row.id), row.date, row.text);
		join.run(row.chat, row.id);
	}
	return db;
}
async function journey(host: Host, steps: readonly Step[]) {
	const source: Row[] = Array.from({ length: 7 }, (_, i) => ({
		id: i + 1, chat: (i % 3) + 1, date: i === 0 ? null : apple(10 + i),
		text: "Invented message",
	}));
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	const stored = new Map<string, RecordData>();
	for (const [index, step] of steps.entries()) {
		if (step.mutation !== undefined) {
			const id = step.mutation;
			const next = source.length + 1;
			source.push({ id: next, chat: id % 3 + 1, date: apple(18 + id), text: "New invented" },
				{ id: next + 1, chat: id % 3 + 1, date: apple(id), text: "Late invented" });
			// Edit a recent message within the connector's documented reread window.
			source[6]!.text = `Invented revision ${id}`;
		}
		if (step.repairDate) source[0]!.date = apple(1);
		const time_range = {
			...(step.since ? { since: step.since } : {}),
			...(step.until ? { until: step.until } : {}),
		};
		const streams = [{ name: STREAM, ...(step.since || step.until ? { time_range } : {}) }];
		const db = fixture(source);
		try {
			const run = await runOnce({
				host, manifest: MANIFEST, streams, validateRecord, timeRangeFieldFor,
				// Exercise the real exported indexed row iterator and timestamp
				// converter, not the file-backed production entrypoint. This
				// conservative fixture cursor rewinds on a changed since or
				// repaired undated row; it is not a proof of production planRead.
				collect: async ctx => {
					if (step.fault === "query") throw new Error("Synthetic query interruption");
					const prior = ctx.state[STREAM] as { latest?: string; lastRowid?: string; since?: string; undated?: number } | undefined;
					const undated = source.filter(row => row.date === null).length;
					const resume = prior?.latest && prior.lastRowid && prior.since === step.since && prior.undated === undated;
					let latest = BigInt(prior?.latest ?? "0");
					const rows = queryMessageRows(db, resume ? BigInt(prior.latest!) - WEEK : 0n,
						true, resume ? BigInt(prior.lastRowid!) : undefined);
					let emitted = 0;
					for (const row of rows) {
						const date = appleDateToIso(row.date);
						if (date === null) continue;
						if (step.fault === "row" && ++emitted === 2)
							throw new Error("Synthetic transient row interruption");
						if (step.fault === "stop" && ++emitted === 3)
							throw new Error("Synthetic interruption");
						await ctx.emitRecord(STREAM, {
							id: row.guid || String(row.id), chat_id: row.chat_id ? String(row.chat_id) : null,
							handle: null, service: row.service, is_from_me: Boolean(row.is_from_me),
							text: row.text, date, date_read: appleDateToIso(row.date_read), has_attachments: false,
						});
						const raw = BigInt(row.date!);
						const nanos = raw > 10_000_000_000n ? raw : raw * SECOND;
						if (nanos > latest) latest = nanos;
					}
					await ctx.emit({ type: "STATE", stream: STREAM, cursor: {
						latest: latest.toString(), lastRowid: String(source.length),
						since: step.since, undated,
					} });
				},
			}, kept);
			const decision = host.decide(run);
			const previous = new Set(stored.keys());
			if (decision.rows && decision.replaced.includes(STREAM)) stored.clear();
			const emitted = new Set<string>();
			for (const message of run.messages) {
				if (message.type === "RECORD" && message.stream === STREAM && decision.rows) {
					const id = String(message.key);
					assert.ok(!emitted.has(id), "one fictional row identity per sync");
					emitted.add(id);
					assert.notEqual(message.op, "delete");
					stored.set(id, message.data);
				}
				if (message.type === "STATE" && decision.positions.includes(message.stream))
					kept.positions[message.stream] = message.cursor;
				if (message.type === "DETAIL_GAP_RECOVERED") kept.gaps.delete(message.gap_id);
				if (message.type === "DETAIL_GAP" && (message as { retryable?: boolean }).retryable !== false) {
					const id = JSON.stringify([message.stream, message.record_key]);
					kept.gaps.set(id, { ...message, gap_id: id } as DetailGapStartEntry);
				}
			}
			for (const id of previous) assert.ok(stored.has(id), "retain previous accepted fictional rows");
			if (index === steps.length - 1) {
				assert.equal(run.done.status, "succeeded", run.error ?? "");
				assert.equal(stored.size, source.length);
				for (const row of source) {
					assert.equal(stored.get(guid(row.id))?.text, row.text, `newest text for ${row.id}`);
					assert.equal(stored.get(guid(row.id))?.date, appleDateToIso(row.date));
				}
			}
		} finally { db.close(); }
	}
}
function stepsFor(seed: number): Step[] {
	const rng = random(seed);
	const faults: NonNullable<Step["fault"]>[] = ["query", "row", "stop"];
	const steps: Step[] = [];
	for (let i = 0; i < 3; i++) {
		const kind = rng(4);
		steps.push({
			mutation: i + 1, fault: faults.splice(rng(faults.length), 1)[0],
			...(kind & 1 ? { since: day(4 + rng(6)) } : {}),
			...(kind & 2 ? { until: day(15 + rng(5)) } : {}),
		});
	}
	if (rng(2)) steps.push({ mutation: 4 });
	return [...steps, { repairDate: true }, {}];
}
async function shortest(host: Host, steps: Step[]): Promise<Step[]> {
	const prefix = steps.slice(0, -2);
	const candidates = Array.from({ length: 1 << prefix.length }, (_, bits) =>
		prefix.filter((_, i) => bits & (1 << i))).sort((a, b) => a.length - b.length);
	for (const candidate of candidates) {
		const trial = [...candidate, ...steps.slice(-2)];
		try { await journey(host, trial); } catch { return trial; }
	}
	return steps;
}
test("201 seeded fictional message-query journeys through three host persistence policies", { timeout: 60_000 }, async () => {
	for (let i = 0; i < 201; i++) {
		const seed = 0x737000 + i;
		const host = HOSTS[i % HOSTS.length]!;
		const steps = stepsFor(seed);
		try { await journey(host, steps); }
		catch (error) {
			const minimal = await shortest(host, steps);
			assert.fail(`seed ${seed} ${host.name}: ${String(error)}; shortest failing sync series ${JSON.stringify(minimal)}`);
		}
	}
});
