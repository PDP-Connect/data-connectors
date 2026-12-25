// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { DetailGapStartEntry, RecordData } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { collectYoutubeTakeout } from "./index.ts";
import { buildWatchHistoryRecordFromEntry, hashId } from "./parsers.ts";
import { validateRecord } from "./schemas.ts";

const MANIFEST = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")) as SyncPlan["manifest"];
const STREAMS = ["watch_history", "subscriptions", "playlists", "playlist_items"] as const;
const time = (n: number, ms = 100) => new Date(Date.UTC(2026, 0, 1, 0, 0, n, ms)).toISOString();
type Watch = { time: string; title: string; titleUrl: string };
type Export = { watches: Watch[]; channel: string; items: string[][] };
type Scope = { since?: string; until?: string };
type Step = { scope?: Scope | undefined; mutate?: number | undefined; old?: boolean | undefined; empty?: boolean | undefined; fault?: "file" | "history" | "stop" | undefined };
const watch = (id: string, n: number, ms = 100): Watch => ({
	time: time(n, ms), title: `Watched invented metadata ${id}`,
	titleUrl: `https://www.youtube.com/watch?v=fixture${id}`,
});
const initial = (): Export => ({
	watches: [watch("alpha", 0), watch("beta", 5), watch("repeat", 7, 100), watch("repeat", 7, 200)],
	channel: "Invented channel", items: [["itema"], ["itemb"]],
});
function change(s: Export, n: number) {
	s.watches[0]!.title = `Watched edited invented metadata ${n}`;
	s.watches.push(watch(`head${n}`, 20 + n), watch(`late${n}`, n));
	s.channel = `Invented channel edited ${n}`;
	s.items[0]!.push(`newitem${n}`);
}

/** All files are invented, within a directory created by this test. URLs are
 * inert metadata strings; the collector does not request or play any media. */
function writeFixture(dir: string, source: Export, step: Step) {
	for (const name of ["history", "subscriptions", "playlists"]) mkdirSync(join(dir, name), { recursive: true });
	writeFileSync(join(dir, "history", "watch-history.json"), step.fault === "history" ? "[" : JSON.stringify(source.watches));
	writeFileSync(join(dir, "subscriptions", "subscriptions.csv"), `Channel Id,Channel Title\nfixture-channel,${source.channel}\n`);
	writeFileSync(join(dir, "playlists", "playlists.csv"), "Playlist Id,Playlist Title (Original)\nfixture-a,Alpha\nfixture-b,Beta\n");
	writeFileSync(join(dir, "playlists", "Alpha-videos.csv"), "Video Id\n" + source.items[0]!.join("\n") + "\n");
	const beta = join(dir, "playlists", "Beta-videos.csv");
	rmSync(beta, { recursive: true, force: true });
	if (step.fault === "file") mkdirSync(beta);
	else if (step.empty) writeFileSync(beta, "");
	else writeFileSync(beta, "Video Id\n" + source.items[1]!.join("\n") + "\n");
}
const keep = () => ({
	positions: {} as Record<string, unknown>,
	gaps: new Map<string, DetailGapStartEntry>(),
	rows: new Map<string, Map<string, RecordData>>(STREAMS.map((name) => [name, new Map()])),
});
async function sync(host: Host, dir: string, source: Export, kept: ReturnType<typeof keep>, step: Step) {
	writeFixture(dir, source, step);
	let count = 0;
	let attemptedLatest: string | undefined;
	const run = await runOnce({
		host, manifest: MANIFEST, validateRecord,
		streams: STREAMS.map((name) => ({ name, ...(name === "watch_history" && step.scope ? { time_range: step.scope } : {}) })),
		timeRangeFieldFor: (name) => name === "watch_history" ? { field: "watched_at", format: "date-time" } : null,
		collect: (ctx) => collectYoutubeTakeout({
			...ctx,
			emit: async (message) => {
				if (message.type === "STATE" && message.stream === "watch_history")
					attemptedLatest = (message.cursor as { last_timestamp?: string }).last_timestamp;
				await ctx.emit(message);
			},
			emitRecord: async (stream, data) => {
				if (step.fault === "stop" && stream === "watch_history" && ++count === 2) throw new Error("synthetic interruption");
				await ctx.emitRecord(stream, data);
			},
		}, dir),
	}, kept);
	const decision = host.decide(run);
	if (decision.rows) for (const stream of decision.replaced) kept.rows.get(stream)?.clear();
	for (const message of run.messages) {
		if (message.type === "RECORD" && decision.rows) {
			const records = kept.rows.get(message.stream);
			if (message.op === "delete") records?.delete(String(message.key));
			else records?.set(String(message.key), message.data);
		}
		if (message.type === "STATE" && decision.positions.includes(message.stream)) kept.positions[message.stream] = message.cursor;
		if (message.type === "DETAIL_GAP_RECOVERED") kept.gaps.delete(message.gap_id);
		if (message.type === "DETAIL_GAP" && (message as { retryable?: boolean }).retryable !== false) {
			const key = JSON.stringify([message.stream, message.record_key]);
			kept.gaps.set(key, { ...message, gap_id: key } as DetailGapStartEntry);
		}
	}
	return { ...run, attemptedLatest };
}
function verify(source: Export, kept: ReturnType<typeof keep>) {
	const rows = kept.rows.get("watch_history")!;
	const expected = source.watches.map(buildWatchHistoryRecordFromEntry);
	assert.ok(expected.every(Boolean));
	assert.equal(rows.size, expected.length, "distinct history keys");
	for (const record of expected) {
		assert.ok(record);
		assert.equal(rows.get(record.id)?.video_title, record.video_title, `current ${record.id}`);
		assert.equal(rows.get(record.id)?.watched_at, record.watched_at);
	}
	assert.equal(kept.rows.get("subscriptions")?.get("fixture-channel")?.channel_title, source.channel);
	assert.equal(kept.rows.get("playlists")?.size, 2);
	const items = kept.rows.get("playlist_items")!;
	assert.equal(items.size, source.items[0]!.length + source.items[1]!.length);
	for (const [index, list] of source.items.entries()) for (const id of list)
		assert.equal(items.get(hashId(`playlist_item|fixture-${index === 0 ? "a" : "b"}|${id}`))?.video_id, id);
}
function stepsFor(seed: number): Step[] {
	let x = seed >>> 0;
	const pick = (n: number) => { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return (x >>> 0) % n; };
	const scope = (): Scope | undefined => {
		const k = pick(4);
		return k === 0 ? undefined : { ...(k !== 2 ? { since: time(pick(8)) } : {}), ...(k !== 1 ? { until: time(8 + pick(9)) } : {}) };
	};
	const faults = ["file", "history", "stop"] as const;
	return [{}, { mutate: 1, scope: scope() }, { mutate: 2, old: true, scope: scope(), fault: faults[pick(3)]! }, {}, {}];
}
async function journey(host: Host, dir: string, steps: readonly Step[]) {
	const source = initial(), old = structuredClone(source);
	const kept = keep();
	for (const step of steps) {
		if (step.mutate !== undefined) change(source, step.mutate);
		await sync(host, dir, step.old ? old : source, kept, step);
	}
	verify(source, kept);
}
async function minimize(host: Host, dir: string, steps: Step[]) {
	let current = steps;
	for (let i = 0; i < current.length - 2;) {
		const smaller = current.filter((_, index) => index !== i);
		try { await journey(host, dir, smaller); i++; }
		catch { current = smaller; i = 0; }
	}
	return current;
}
function withDir(body: (dir: string) => Promise<void>) {
	const dir = mkdtempSync(join(tmpdir(), "invented-takeout-"));
	return body(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}
test("an unreadable playlist file beside a readable one is reported", () => withDir(async (dir) => {
	for (const host of HOSTS) {
		const run = await sync(host, dir, initial(), keep(), { fault: "file" });
		assert.ok(run.messages.some((m) => m.type === "RECORD" && m.stream === "playlist_items"));
		assert.ok(run.messages.some((m) => m.type === "SKIP_RESULT" && m.stream === "playlist_items"));
	}
}));
test("an empty playlist file gives no notice", () => withDir(async (dir) => {
	const source = initial();
	for (const host of HOSTS) {
		const kept = keep();
		const run = await sync(host, dir, source, kept, { empty: true });
		assert.ok(!run.messages.some((m) => m.type === "SKIP_RESULT" && m.stream === "playlist_items"));
	}
}));
test("an older replay leaves newer keys and the previously observed high-water mark intact", () => withDir(async (dir) => {
	for (const host of HOSTS) {
		const older = initial(), newer = structuredClone(older);
		change(newer, 1);
		const kept = keep();
		const first = await sync(host, dir, newer, kept, {});
		const old = await sync(host, dir, older, kept, {});
		const rows = kept.rows.get("watch_history")!;
		assert.equal(rows.size, newer.watches.length, "absence from an older snapshot is not removal");
		assert.equal(old.attemptedLatest, first.attemptedLatest);
		// The export has no authoritative generation identifier. A later replay
		// of the known newest fixture restores mutable encounter metadata.
		await sync(host, dir, newer, kept, {});
		verify(newer, kept);
	}
}));
test("synthetic archive histories converge across actual host decisions", () => withDir(async (dir) => {
	for (let seed = 1; seed <= 200; seed++) for (const host of HOSTS) {
		const steps = stepsFor(seed);
		try { await journey(host, dir, steps); }
		catch (error) { throw new Error(JSON.stringify({ host: host.name, seed, steps, minimal: await minimize(host, dir, steps) }), { cause: error }); }
	}
}));
