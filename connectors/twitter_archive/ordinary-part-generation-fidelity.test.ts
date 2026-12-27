// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import fs, { readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { consentTimeFieldResolver, type DetailGapStartEntry, type RecordData } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { runTweetsStream } from "./index.ts";
import { validateRecord } from "./schemas.ts";
import type { StreamState } from "./types.ts";

const STREAM = "tweets";
const manifest = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")) as SyncPlan["manifest"];
const OLD_DATE = "2026-02-01T00:00:00.000Z";
const NEW_DATE = "2026-03-01T00:00:00.000Z";
const tweet = (id: string, favorite_count: number) => ({ tweet: {
	id_str: id, created_at: "Wed Jun 05 13:45:22 +0000 2024",
	full_text: "Invented post " + id, favorite_count: String(favorite_count), retweet_count: "0",
	lang: "en", entities: { urls: [], media: [] },
} });
const assign = (name: string, part: number, value: unknown) => `window.YTD.${name}.part${part} = ${JSON.stringify(value)}`;
function memory() {
	return {
		positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>(),
		rows: new Map<string, RecordData>(),
	};
}
async function writeManifest(dir: string, date: string, part1Count: number) {
	await writeFile(join(dir, "data", "manifest.js"), assign("manifest", 0, {
		archiveInfo: { generationDate: date },
		dataTypes: { tweets: { files: [
			{ fileName: "data/tweets.js", count: "1" },
			{ fileName: "data/tweets-part1.js", count: String(part1Count) },
		] } },
	}));
}
async function sync(host: Host, dir: string, kept: ReturnType<typeof memory>) {
	const run = await runOnce({
		host, manifest, streams: [STREAM], validateRecord, timeRangeFieldFor: consentTimeFieldResolver("twitter_archive"),
		collect: ctx => runTweetsStream({
			importDir: dir, emit: ctx.emit, emitRecord: ctx.emitRecord,
			state: ctx.state[STREAM] as StreamState | undefined, detailGaps: ctx.detailGaps,
			...(ctx.itemNotRead ? { itemNotRead: ctx.itemNotRead } : {}),
			...(ctx.isRecordSelected ? { isRecordSelected: ctx.isRecordSelected } : {}),
		}),
	}, kept);
	const decision = host.decide(run);
	assert.ok(decision.rows);
	if (decision.replaced.includes(STREAM)) kept.rows.clear();
	for (const msg of run.messages) {
		if (msg.type === "RECORD" && msg.stream === STREAM)
			kept.rows.set(String(msg.key), msg.data);
		if (msg.type === "STATE" && decision.positions.includes(msg.stream))
			kept.positions[msg.stream] = msg.cursor;
	}
	return { decision, messages: run.messages };
}
const counts = (kept: ReturnType<typeof memory>) => Object.fromEntries([...kept.rows].map(([id,row]) => [id,row.favorite_count]));

for (const host of HOSTS) test(`an old valid numbered part left during archive replacement cannot permanently freeze counts, ${host.name}`, async t => {
	const dir = await mkdtemp(join(tmpdir(), "twitter-part-generation-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	await mkdir(join(dir,"data"));
	const kept = memory(), snapshots: unknown[] = [];
	const put = (name: string, part: number, rows: unknown[]) =>
		writeFile(join(dir,"data",name), assign("tweets",part,rows));

	// Replace archives in this one configured import directory. Initially all
	// files from the old archive agree with its manifest.
	await put("tweets.js",0,[tweet("1",1)]);
	await put("tweets-part1.js",1,[tweet("2",2)]);
	await writeManifest(dir, OLD_DATE, 1);
	await sync(host, dir, kept);
	assert.deepEqual(counts(kept), { "1": 1, "2": 2 });
	assert.equal((kept.positions[STREAM] as StreamState).archive_generated_at, OLD_DATE);

	// One ordinary incomplete replacement: the newer manifest and first part
	// have been copied, but the valid old numbered part is still in the folder.
	// The newer manifest itself proves the mismatch: part1 should hold two rows.
	await writeManifest(dir, NEW_DATE, 2);
	await put("tweets.js",0,[tweet("1",11)]);
	const mixed = await sync(host, dir, kept);
	snapshots.push({ counts: counts(kept), position: kept.positions[STREAM], skips: mixed.messages.filter(m => m.type === "SKIP_RESULT") });

	// Finish copying precisely the part listed by the new manifest. Both
	// subsequent ordinary syncs now see the complete, unchanged newer archive.
	await put("tweets-part1.js",1,[tweet("2",22),tweet("3",3)]);
	for (let i=0;i<2;i++) {
		const repaired = await sync(host, dir, kept);
		assert.equal(repaired.messages.some(m=>m.type==="SKIP_RESULT"),false,"healthy complete export");
		snapshots.push({ counts: counts(kept), position: kept.positions[STREAM] });
	}

	// Refute a parser error: an independent fresh synthetic import of the exact
	// same complete source reads all three records and the changed counts.
	const fresh = memory();
	await sync(host, dir, fresh);
	assert.deepEqual(counts(fresh), { "1": 11, "2": 22, "3": 3 });
	assert.deepEqual(counts(kept), counts(fresh), "same valid part must refresh old tweet counts: " + JSON.stringify(snapshots));
	assert.ok(mixed.messages.some(m => m.type === "SKIP_RESULT" && m.reason === "archive_incomplete"));
	assert.equal((snapshots[0] as { position: StreamState }).position.archive_generated_at, OLD_DATE);
});

test("a position from 0.1.44 refreshes the same counted archive once, not on every sync", async t => {
	const dir = await mkdtemp(join(tmpdir(), "twitter-archive-legacy-generation-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	await mkdir(join(dir, "data"));
	const kept = memory();
	// 0.1.44 had already marked this generation after a stale part.
	kept.positions[STREAM] = { archive_generated_at: NEW_DATE, seen_ids: ["1", "2"], last_created_at: "2024-06-05T13:45:22.000Z" } satisfies StreamState;
	kept.rows.set("1", { favorite_count: 11 });
	kept.rows.set("2", { favorite_count: 2 });
	await writeManifest(dir, NEW_DATE, 2);
	await writeFile(join(dir, "data", "tweets.js"), assign("tweets", 0, [tweet("1", 11)]));
	await writeFile(join(dir, "data", "tweets-part1.js"), assign("tweets", 1, [tweet("2", 22), tweet("3", 3)]));
	const host = HOSTS[0]!;
	await sync(host, dir, kept);
	assert.deepEqual(counts(kept), { "1": 11, "2": 22, "3": 3 });
	const steady = await sync(host, dir, kept);
	assert.equal(steady.messages.filter(m => m.type === "RECORD").length, 0);
	await writeManifest(dir, OLD_DATE, 1);
	await writeFile(join(dir, "data", "tweets.js"), assign("tweets", 0, [tweet("1", 1)]));
	await writeFile(join(dir, "data", "tweets-part1.js"), assign("tweets", 1, [tweet("2", 2)]));
	const older = await sync(host, dir, kept);
	assert.equal(older.messages.filter(m => m.type === "RECORD").length, 0);
	assert.deepEqual(counts(kept), { "1": 11, "2": 22, "3": 3 });
});

test("equal raw entry counts do not add reads or mistake duplicate entries for a short part", async t => {
	const dir = await mkdtemp(join(tmpdir(), "twitter-archive-raw-count-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	await mkdir(join(dir, "data"));
	await writeManifest(dir, NEW_DATE, 2);
	await writeFile(join(dir, "data", "tweets.js"), assign("tweets", 0, [tweet("1", 11)]));
	// Two archive entries, but only one distinct stored post.
	await writeFile(join(dir, "data", "tweets-part1.js"), assign("tweets", 1, [tweet("2", 22), tweet("2", 22)]));
	const real = fs.createReadStream;
	const reads: string[] = [];
	t.mock.method(fs, "createReadStream", ((path: Parameters<typeof real>[0], options?: Parameters<typeof real>[1]) => {
		reads.push(String(path));
		return real(path, options);
	}) as typeof real);
	syncBuiltinESMExports();
	t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
	const kept = memory();
	const host = HOSTS[0]!;
	const first = await sync(host, dir, kept);
	assert.equal(first.messages.some(m => m.type === "SKIP_RESULT"), false);
	assert.deepEqual(counts(kept), { "1": 11, "2": 22 });
	assert.deepEqual(reads.map(p => p.slice(p.lastIndexOf("/") + 1)).sort(), ["manifest.js", "manifest.js", "tweets-part1.js", "tweets.js"]);
	reads.length = 0;
	const second = await sync(host, dir, kept);
	assert.equal(second.messages.filter(m => m.type === "RECORD").length, 0);
	assert.equal(second.messages.some(m => m.type === "SKIP_RESULT"), false);
	assert.deepEqual(reads.map(p => p.slice(p.lastIndexOf("/") + 1)).sort(), ["manifest.js", "manifest.js", "tweets-part1.js", "tweets.js"]);
});

test("a short note part cannot establish a long-text match or seal the archive", async t => {
	const dir = await mkdtemp(join(tmpdir(), "twitter-archive-note-count-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	await mkdir(join(dir, "data"));
	const prefix = "Invented words ".repeat(25).trimEnd();
	const short = prefix + "…";
	const long = prefix + " and the rest";
	const post = tweet("1", 11);
	post.tweet.full_text = short;
	const note = { noteTweet: { createdAt: "2024-06-05T13:45:22.417Z", core: { text: long, urls: [] } } };
	const other = { noteTweet: { createdAt: "2024-06-06T13:45:22.417Z", core: { text: "Different invented note", urls: [] } } };
	await writeFile(join(dir, "data", "manifest.js"), assign("manifest", 0, {
		archiveInfo: { generationDate: NEW_DATE },
		dataTypes: { tweets: { files: [{ fileName: "data/tweets.js", count: "1" }] },
			noteTweet: { files: [{ fileName: "data/note-tweet.js", count: "2" }] } },
	}));
	await writeFile(join(dir, "data", "tweets.js"), assign("tweets", 0, [post]));
	await writeFile(join(dir, "data", "note-tweet.js"), assign("note-tweet", 0, [note]));
	const kept = memory();
	const host = HOSTS[0]!;
	const partial = await sync(host, dir, kept);
	assert.ok(partial.messages.some(m => m.type === "SKIP_RESULT" && m.reason === "archive_incomplete"));
	assert.equal(kept.rows.get("1")?.text, short);
	assert.equal((kept.positions[STREAM] as StreamState | undefined)?.archive_generated_at, undefined);
	await writeFile(join(dir, "data", "note-tweet.js"), assign("note-tweet", 0, [note, other]));
	const repaired = await sync(host, dir, kept);
	assert.equal(repaired.messages.some(m => m.type === "SKIP_RESULT"), false);
	assert.equal(kept.rows.get("1")?.text, long);
	assert.equal((kept.positions[STREAM] as StreamState).archive_generated_at, NEW_DATE);
});

test("an unreadable raw row still counts towards its archive part size", async t => {
	const dir = await mkdtemp(join(tmpdir(), "twitter-archive-raw-unreadable-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	await mkdir(join(dir, "data"));
	await writeManifest(dir, NEW_DATE, 2);
	await writeFile(join(dir, "data", "tweets.js"), assign("tweets", 0, [tweet("1", 11)]));
	await writeFile(join(dir, "data", "tweets-part1.js"), assign("tweets", 1, [tweet("2", 22), { tweet: { full_text: "Unreadable item" } }]));
	const kept = memory();
	const result = await sync(HOSTS[0]!, dir, kept);
	assert.deepEqual(counts(kept), { "1": 11, "2": 22 });
	assert.equal(result.messages.some(m => m.type === "SKIP_RESULT" && m.reason === "archive_incomplete"), false);
});

for (const damage of ["fewer entries", "a damaged end"] as const) test(`the check of an archive that an earlier version read keeps newer counts when a file has ${damage}`, async t => {
	const dir = await mkdtemp(join(tmpdir(), "twitter-archive-legacy-mixed-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	await mkdir(join(dir, "data"));
	const kept = memory();
	const before = { archive_generated_at: NEW_DATE, seen_ids: ["1", "2"], last_created_at: "2024-06-05T13:45:22.000Z" } satisfies StreamState;
	kept.positions[STREAM] = before;
	kept.rows.set("1", { favorite_count: 20 });
	kept.rows.set("2", { favorite_count: 22 });
	await writeManifest(dir, NEW_DATE, 2);
	await writeFile(join(dir, "data", "tweets.js"), assign("tweets", 0, [tweet("1", 1)]));
	const part = assign("tweets", 1, [tweet("2", 2)]);
	await writeFile(join(dir, "data", "tweets-part1.js"), damage === "fewer entries" ? part : part.slice(0, -1) + ", {");
	const host = HOSTS[0]!;
	const mixed = await sync(host, dir, kept);
	assert.ok(mixed.messages.some(m => m.type === "SKIP_RESULT"));
	assert.deepEqual(counts(kept), { "1": 20, "2": 22 });
	await writeFile(join(dir, "data", "tweets.js"), assign("tweets", 0, [tweet("1", 20)]));
	await writeFile(join(dir, "data", "tweets-part1.js"), assign("tweets", 1, [tweet("2", 23), tweet("3", 3)]));
	await sync(host, dir, kept);
	assert.deepEqual(counts(kept), { "1": 20, "2": 23, "3": 3 });
});

test("a post that is not selected does not make every sync send the archive again", async t => {
	const dir = await mkdtemp(join(tmpdir(), "twitter-archive-selection-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	await mkdir(join(dir, "data"));
	await writeManifest(dir, NEW_DATE, 2);
	await writeFile(join(dir, "data", "tweets.js"), assign("tweets", 0, [tweet("1", 11)]));
	await writeFile(join(dir, "data", "tweets-part1.js"), assign("tweets", 1, [tweet("2", 22), tweet("3", 3)]));
	let state: StreamState | undefined;
	const sent: string[][] = [];
	for (let i = 0; i < 3; i++) {
		const ids: string[] = [];
		await runTweetsStream({
			importDir: dir, state, detailGaps: [],
			isRecordSelected: (_stream, row) => row.id !== "3",
			emitRecord: async (_stream, row) => { if (row.id !== "3") ids.push(String(row.id)); },
			emit: async msg => { if (msg.type === "STATE") state = msg.cursor as StreamState; },
		});
		sent.push(ids);
	}
	assert.deepEqual(sent, [["1", "2"], [], []]);
});
