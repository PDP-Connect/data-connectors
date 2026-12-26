// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import {
	appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync,
	utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	consentTimeFieldResolver, type DetailGapStartEntry, type EmittedMessage, type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { scanRollouts } from "./index.ts";
import { validateRecord } from "./schemas.ts";
import type { RolloutFileCursor, RolloutSourceGap } from "./types.ts";

const A = "00000000-0000-4000-8000-000000000001";
const B = "00000000-0000-4000-8000-000000000002";
const C = "00000000-0000-4000-8000-000000000003";
const STREAM = "messages";
const MANIFEST = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")) as SyncPlan["manifest"];
const day = (i: number) => new Date(Date.UTC(2026, 0, i + 1, 12)).toISOString();
const line = (type: string, timestamp: string, payload: unknown) =>
	JSON.stringify({type, timestamp, payload}) + "\n";
const meta = (id: string) => line("session_meta", day(0), {id, timestamp: day(0), cwd: "/fictional"});
const text = (value: string, d: number) => line("response_item", day(d), {
	type: "message", role: "user", content: [{type: "input_text", text: value}],
});
type State = {
	file_cursors?: Record<string, RolloutFileCursor>;
	file_mtimes?: Record<string, number>;
	source_gaps?: Record<string, RolloutSourceGap>;
};
type Kept = {positions: Record<string, unknown>; gaps: Map<string, DetailGapStartEntry>};
type Stored = Map<string, RecordData>;
type Step = {since?: string | undefined; until?: string | undefined; stop?: boolean | undefined};
type Event = {record: RecordData} | {message: EmittedMessage};

function fixture() {
	// Only freshly created, disposable fictional data. Never resolve a real
	// Codex home, credential store, index, or session directory.
	const root = mkdtempSync(join(tmpdir(), "fictional-rollouts-"));
	const dir = join(root, "2026", "01", "01");
	mkdirSync(dir, {recursive: true});
	return {
		root, first: join(dir, `rollout-2026-01-01T00-00-00-${A}.jsonl`),
		later: join(dir, `rollout-2026-01-01T01-00-00-${A}_${B}.jsonl`),
		other: join(dir, `rollout-2026-01-01T02-00-00-${C}.jsonl`),
		dispose: () => rmSync(root, {recursive: true, force: true}),
	};
}
function touch(path: string, step: number) {
	const at = new Date(day(20 + step));
	utimesSync(path, at, at);
}

/** Exercise the exported real scanner, then the real host model's date gate
 * and persistence decision. The connector's private top-level CLI collector
 * is not run; this adapter mirrors its message cursor shape and captures its
 * scanner's protocol notices, never entering any default home. */
async function sync(host: Host, root: string, step: Step, kept: Kept, stored: Stored, growing?: () => void) {
	let sent = 0;
	const time_range = step.since || step.until ? {
		...(step.since ? {since: step.since} : {}), ...(step.until ? {until: step.until} : {}),
	} : undefined;
	const run = await runOnce({
		host, manifest: MANIFEST,
		streams: [{name: STREAM, ...(time_range ? {time_range} : {})}],
		validateRecord, timeRangeFieldFor: consentTimeFieldResolver("codex"),
		collect: async (ctx) => {
			const old = (ctx.state[STREAM] ?? {}) as State;
			const newFileCursors: Record<string, RolloutFileCursor> = {};
			const newMtimes = {...old.file_mtimes};
			const sourceGaps = {...old.source_gaps};
			const events: Event[] = [];
			const write = process.stdout.write;
			// scanRollouts emits its progress/omission notices through its CLI
			// writer. Capture only its invented messages while the call is active.
			process.stdout.write = ((chunk: unknown, ...args: unknown[]) => {
				// The Node test runner also uses stdout for binary IPC. Forward
				// that and unrelated writes, not just the scanner JSONL.
				if (typeof chunk !== "string" || !chunk.startsWith("{"))
					return Reflect.apply(write, process.stdout, [chunk, ...args]);
				for (const part of chunk.split("\n").filter(Boolean))
					events.push({message: JSON.parse(part) as EmittedMessage});
				return true;
			}) as typeof write;
			let failed: unknown;
			try {
				await scanRollouts({
					activeQuietMs: 0,
					roots: [{baseDir: root, label: "sessions"}],
					requested: ctx.requested,
					scope: step.since ? {since: step.since} : null,
					fileCursors: old.file_cursors ?? {}, fileMtimes: old.file_mtimes ?? {},
					newFileCursors, newMtimes, sourceGaps,
					rolloutAggregates: new Map(), scanStartedAtMs: Date.parse(day(30)),
					seenCursorKeysThisScan: new Set(),
					emitRecord: (stream, data) => {
						assert.equal(stream, STREAM);
						if (step.stop && sent === 1) throw new Error("fictional interruption");
						events.push({record: data});
						sent++;
						if (sent === 1) growing?.();
					},
				});
			} catch (error) { failed = error; }
			finally { process.stdout.write = write; }
			for (const event of events) {
				if ("record" in event) await ctx.emitRecord(STREAM, event.record);
				else await ctx.emit(event.message);
			}
			if (failed !== undefined) throw failed;
			await ctx.emit({type: "STATE", stream: STREAM, cursor: {
				file_cursors: newFileCursors, file_mtimes: newMtimes, source_gaps: sourceGaps,
				fetched_at: day(30),
			}});
		},
	}, kept);
	const decision = host.decide(run);
	if (decision.rows) {
		if (decision.replaced.includes(STREAM)) stored.clear();
		for (const m of run.messages) if (m.type === "RECORD" && m.stream === STREAM) {
			const key = String(m.key);
			if (m.op === "delete") stored.delete(key);
			else stored.set(key, m.data);
		}
	}
	for (const m of run.messages) {
		if (m.type === "STATE" && decision.positions.includes(m.stream)) kept.positions[m.stream] = m.cursor;
		if (m.type === "DETAIL_GAP_RECOVERED") kept.gaps.delete(m.gap_id);
		if (m.type === "DETAIL_GAP" && !Object.is(m.retryable, false)) {
			const key = JSON.stringify([m.stream, m.record_key]);
			kept.gaps.set(key, {...m, gap_id: key} as DetailGapStartEntry);
		}
	}
	return run;
}
const fresh = (): Kept => ({positions: {}, gaps: new Map()});
function expectRows(stored: Stored, expected: Record<string, string>) {
	assert.deepEqual(Object.fromEntries([...stored].map(([key, data]) => [key, data.content])), expected);
}
function rng(seed: number) {
	let state = seed >>> 0;
	return (n: number) => {state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return (state >>> 8) % n;};
}
function stepsFor(seed: number): Step[] {
	const random = rng(seed);
	const steps: Step[] = [];
	for (let i = 0; i < 3; i++) {
		const choice = random(4);
		steps.push({
			...(choice & 1 ? {since: day(0)} : {}),
			...(choice & 2 ? {until: day(3 + random(6))} : {}),
			...(i === 2 ? {stop: true} : {}),
		});
	}
	return [...steps, {}, {}];
}
async function journey(seed: number, host: Host) {
	const files = fixture();
	const kept = fresh();
	const stored: Stored = new Map();
	const steps = stepsFor(seed);
	try {
		const initial = meta(A) + text("first", 0);
		writeFileSync(files.first, initial);
		touch(files.first, 0);
		await sync(host, files.root, steps[0]!, kept, stored);
		// Rewrite one fictional message and add new and late-in-time messages.
		writeFileSync(files.first, meta(A) + text("edited", 0) + text("new", 7) + text("late", 2));
		touch(files.first, 1);
		writeFileSync(files.other, meta(C) + text("other", 4));
		touch(files.other, 1);
		// This is a file we just authored; never change permissions on real data.
		if (process.getuid?.() !== 0) chmodSync(files.other, 0o000);
		try { await sync(host, files.root, steps[1]!, kept, stored); }
		finally { chmodSync(files.other, 0o600); }
		const half = text("tail", 8);
		const split = Math.floor(half.length / 2);
		appendFileSync(files.first, half.slice(0, split));
		touch(files.first, 2);
		writeFileSync(files.later, meta(A) + text("continued", 6));
		touch(files.later, 2);
		await sync(host, files.root, steps[2]!, kept, stored);
		appendFileSync(files.first, half.slice(split));
		touch(files.first, 3);
		appendFileSync(files.later, text("continued again", 9));
		touch(files.later, 3);
		await sync(host, files.root, steps[3]!, kept, stored);
		await sync(host, files.root, steps[4]!, kept, stored);
		expectRows(stored, {
			[`${A}:2`]: "edited", [`${A}:3`]: "new", [`${A}:4`]: "late", [`${A}:5`]: "tail",
			[`${A}:${B}:2`]: "continued", [`${A}:${B}:3`]: "continued again",
			[`${C}:2`]: "other",
		});
	} catch (error) {
		throw new Error(`seed=${seed} host=${host.name} steps=${JSON.stringify(steps)}`, {cause: error});
	} finally { files.dispose(); }
}

test("200 fictional rollout journeys converge when the start bound excludes no source rows", async () => {
	for (let seed = 1; seed <= 200; seed++)
		await journey(seed, HOSTS[(seed - 1) % HOSTS.length]!);
});

test("an interrupted tail and a once-unreadable fictional file recover beside healthy rows", async () => {
	for (const host of HOSTS) {
		const f = fixture();
		try {
			const pending = text("complete later", 2);
			const split = Math.floor(pending.length / 2);
			writeFileSync(f.first, meta(A) + text("healthy", 0) + pending.slice(0, split));
			writeFileSync(f.other, meta(C) + text("other", 1));
			touch(f.first, 0);
			touch(f.other, 0);
			const kept = fresh(), stored: Stored = new Map();
			if (process.getuid?.() !== 0) chmodSync(f.other, 0o000);
			let first;
			try { first = await sync(host, f.root, {}, kept, stored); }
			finally { chmodSync(f.other, 0o600); }
			assert.ok(first.messages.some((m) => m.type === "SKIP_RESULT" && m.reason === "truncated_jsonl_tail"));
			if (process.getuid?.() !== 0)
				assert.ok(first.messages.some((m) => m.type === "SKIP_RESULT" && m.reason === "rollout_source_read_error"));
			assert.equal(stored.get(`${A}:2`)?.content, "healthy", host.name);
			appendFileSync(f.first, pending.slice(split));
			touch(f.first, 1);
			await sync(host, f.root, {}, kept, stored);
			expectRows(stored, {[`${A}:2`]: "healthy", [`${A}:3`]: "complete later", [`${C}:2`]: "other"});
		} finally { f.dispose(); }
	}
});

test("a file growing during a read is not lost after the next sync", async () => {
	for (const host of HOSTS) {
		const f = fixture();
		try {
			writeFileSync(f.first, meta(A) + text("before growth", 0));
			touch(f.first, 0);
			const kept = fresh(), stored: Stored = new Map();
			await sync(host, f.root, {}, kept, stored, () => {
				appendFileSync(f.first, text("while reading", 1));
				touch(f.first, 1);
			});
			await sync(host, f.root, {}, kept, stored);
			expectRows(stored, {[`${A}:2`]: "before growth", [`${A}:3`]: "while reading"});
		} finally { f.dispose(); }
	}
});

test("a late unrestricted sync includes the lower-bound-withheld message", {todo: "a file read under a start date is not read again when the start date is removed"}, async () => {
	const missing: string[] = [];
	for (const host of HOSTS) {
		const f = fixture();
		try {
			writeFileSync(f.first, meta(A) + text("old", 0) + text("new", 5));
			touch(f.first, 0);
			const kept = fresh(), stored: Stored = new Map();
			await sync(host, f.root, {since: day(3)}, kept, stored);
			assert.equal(stored.has(`${A}:2`), false);
			await sync(host, f.root, {}, kept, stored);
			assert.equal(stored.get(`${A}:3`)?.content, "new");
			if (stored.get(`${A}:2`)?.content !== "old") missing.push(host.name);
		} finally { f.dispose(); }
	}
	assert.deepEqual(missing, [], "hosts missing the old fictional message after scope widens");
});
