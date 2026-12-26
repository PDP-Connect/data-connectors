// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { consentTimeFieldResolver, type DetailGapStartEntry, type RecordData } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { runTweetsStream, runDirectMessagesStream } from "./index.ts";
import { archiveGenerationTime } from "./archive-stream.ts";
import { buildTweetRecord, buildDmRecord, unwrapTweetEntry } from "./parsers.ts";
import { validateRecord } from "./schemas.ts";
import type { StreamState } from "./types.ts";

const MANIFEST = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")) as SyncPlan["manifest"];
const TWEETS = "tweets", DMS = "direct_messages";
const day = (n: number) => new Date(Date.UTC(2026, 0, n + 1, 12)).toISOString();
const generation = (n: number) => new Date(Date.UTC(2026, 5, n + 1)).toISOString();
type Tweet = { tweet: { id_str: string; created_at: string; full_text: string; favorite_count: number; retweet_count: number } };
type Message = { messageCreate: { id: string; createdAt: string; text: string; senderId: string; recipientId: string } };
type Snapshot = { generatedAt: string; tweets: Tweet[]; dms: Message[] };
type Step = { revision: number; since?: string | undefined; until?: string | undefined; fault?: "file" | "row" | "stop" | undefined };
function tweet(id: number, when: number): Tweet {
	return { tweet: { id_str: String(id), created_at: day(when), full_text: "fictional post " + id, favorite_count: id, retweet_count: 0 } };
}
function message(id: number, when: number): Message {
	return { messageCreate: { id: String(id), createdAt: day(when), text: "fictional message " + id, senderId: "100", recipientId: "200" } };
}
function random(seed: number) {
	let state = seed >>> 0;
	return (n: number) => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return (state >>> 0) % n; };
}
function snapshots(seed: number): Snapshot[] {
	let tweets = Array.from({length: 14}, (_, i) => tweet(i+1, i));
	let dms = Array.from({length: 10}, (_, i) => message(i+1, i));
	return Array.from({length: 5}, (_, i) => {
		if (i > 0) {
			tweets.push(tweet(100+i, 20+i), tweet(200+i, i%6));
			dms.push(message(100+i, 20+i), message(200+i, i%6));
			const row = tweets[(seed+i)%14]!.tweet;
			row.favorite_count += i * 13; row.retweet_count += i;
		}
		return { generatedAt: generation(i), tweets: structuredClone(tweets), dms: structuredClone(dms) };
	});
}
async function writeArchive(dir: string, snapshot: Snapshot, fault?: Step["fault"]) {
	const tweets = structuredClone(snapshot.tweets);
	const dms = structuredClone(snapshot.dms);
	if (fault === "row") { tweets[0]!.tweet.created_at = "bad-date"; dms[0]!.messageCreate.createdAt = "bad-date"; }
	const assign = (rows: unknown) => "window.YTD.data.part0 = " + JSON.stringify(rows);
	const chat = (rows: Message[]) => [{ dmConversation: { conversationId: "100-200", messages: rows } }];
	await Promise.all(Object.entries({
		"tweets.js": assign(tweets.slice(0,7)),
		"tweets-part1.js": fault === "file" ? "window.YTD.data.part0 = [{" : assign(tweets.slice(7)),
		"direct-messages.js": assign(chat(dms.slice(0,5))),
		"direct-messages-part1.js": fault === "file" ? "window.YTD.data.part0 = [{" : assign(chat(dms.slice(5))),
		"manifest.js": assign({ archiveInfo: { generationDate: snapshot.generatedAt }, dataTypes: {} }),
	}).map(([name, body]) => writeFile(join(dir,"data",name),body)));
}
function memory() {
	return { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>(),
		stored: new Map<string, Map<string, RecordData>>([[TWEETS, new Map()],[DMS,new Map()]]) };
}
async function sync(host: Host, dir: string, kept: ReturnType<typeof memory>, step: Step, snapshot: Snapshot) {
	await writeArchive(dir, snapshot, step.fault);
	const scope = step.since || step.until ? { time_range: {
		...(step.since ? { since: step.since } : {}), ...(step.until ? { until: step.until } : {}),
	} } : {};
	let emitted = 0;
	const run = await runOnce({
		host, manifest: MANIFEST, streams: [{name:TWEETS,...scope},{name:DMS,...scope}],
		validateRecord, timeRangeFieldFor: consentTimeFieldResolver("twitter_archive"),
		collect: async ctx => {
			const common = {
				importDir: dir, emit: ctx.emit, detailGaps: ctx.detailGaps,
				...(ctx.itemNotRead ? { itemNotRead: ctx.itemNotRead } : {}),
				...(ctx.isRecordSelected ? { isRecordSelected: ctx.isRecordSelected } : {}),
				emitRecord: async (stream: string, data: RecordData) => {
					if (step.fault === "stop" && ++emitted === 3) throw new Error("synthetic stop");
					await ctx.emitRecord(stream,data);
				},
			};
			const state = ctx.state as Record<string, StreamState | undefined>;
			await runTweetsStream({...common,state:state.tweets,timeRange:ctx.requested.get(TWEETS)?.time_range});
			await runDirectMessagesStream({...common,state:state.direct_messages,timeRange:ctx.requested.get(DMS)?.time_range});
		},
	},kept);
	const decision = host.decide(run);
	if (decision.rows) for (const stream of decision.replaced) kept.stored.get(stream)?.clear();
	for (const msg of run.messages) {
		if (msg.type === "RECORD" && decision.rows) {
			const rows=kept.stored.get(msg.stream)!;
			if (msg.op === "delete") rows.delete(String(msg.key));
			else rows.set(String(msg.data.id),msg.data);
		}
		if (msg.type === "STATE" && decision.positions.includes(msg.stream)) kept.positions[msg.stream]=msg.cursor;
		if (msg.type === "DETAIL_GAP_RECOVERED") kept.gaps.delete(msg.gap_id);
		if (msg.type === "DETAIL_GAP" && (msg as {retryable?:boolean}).retryable !== false) {
			const key=JSON.stringify([msg.stream,msg.record_key]);
			kept.gaps.set(key,{...msg,gap_id:key} as DetailGapStartEntry);
		}
	}
	return run.messages;
}
function stepsFor(seed: number): Step[] {
	const rng=random(seed);
	const faults = ["file","row","stop"] as const;
	return [...Array.from({length:4},(_,i):Step=>{
		const range=rng(4);
		return {revision:i, ...(range&1?{since:day(rng(8))}:{}), ...(range&2?{until:day(10+rng(15))}:{}),
			fault:i===0?undefined:faults[(i-1+seed)%3]};
	}),{revision:4},{revision:4}];
}
async function journey(host:Host,dir:string,seed:number,steps:readonly Step[]) {
	const versions=snapshots(seed), kept=memory();
	for(const step of steps) await sync(host,dir,kept,step,versions[step.revision]!);
	const current=versions[4]!;
	const expectedTweets=new Map(current.tweets.map(row=>[row.tweet.id_str,buildTweetRecord(unwrapTweetEntry(row))!]));
	const expectedDms=new Map(current.dms.map(row=>[row.messageCreate.id,buildDmRecord(row.messageCreate,"100-200")!]));
	for(const [stream,expected] of [[TWEETS,expectedTweets],[DMS,expectedDms]] as const) {
		const stored=kept.stored.get(stream)!;
		assert.equal(stored.size,expected.size,stream+" all keys exactly once");
		for(const [key,row] of expected) assert.deepEqual(stored.get(key),row,stream+" newest value "+key);
	}
}
test("200 seeded six-sync archive journeys with both date-time streams across three host models",async t=>{
	const dir=await mkdtemp(join(tmpdir(),"twitter-random-fixture-"));
	t.after(()=>rm(dir,{recursive:true,force:true}));
	await mkdir(join(dir,"data"));
	for(let i=0;i<200;i++){
		const seed=0x43a000+i,host=HOSTS[i%HOSTS.length]!,steps=stepsFor(seed);
		try{await journey(host,dir,seed,steps);}
		catch(error){
			let shortest=steps;
			for(let j=0;j<shortest.length-2;j++){
				const candidate=shortest.filter((_,index)=>index!==j);
				try{await journey(host,dir,seed,candidate);}catch{shortest=candidate;j=-1;}
			}
			throw new Error("seed="+seed+" host="+host.name+" shortest failing steps="+JSON.stringify(shortest),{cause:error});
		}
	}
});
test("newer dated archive updates like counts; copied older archive cannot roll them back and contributes a unique late row",async t=>{
	const dir=await mkdtemp(join(tmpdir(),"twitter-order-fixture-"));
	t.after(()=>rm(dir,{recursive:true,force:true}));
	await mkdir(join(dir,"data"));
	for(const host of HOSTS){
		const kept=memory(),first=snapshots(4)[0]!,newer=structuredClone(first);
		newer.generatedAt=generation(2); newer.tweets[0]!.tweet.favorite_count=42;
		const older=structuredClone(first); older.tweets.push(tweet(999,0));
		await sync(host,dir,kept,{revision:0},first);
		await sync(host,dir,kept,{revision:2},newer);
		assert.equal(kept.stored.get(TWEETS)?.get("1")?.favorite_count,42,host.name+" revision");
		await sync(host,dir,kept,{revision:0},older);
		assert.equal(kept.stored.get(TWEETS)?.get("1")?.favorite_count,42,host.name+" no rollback");
		assert.ok(kept.stored.get(TWEETS)?.has("999"),host.name+" unique older row");
		const undated=structuredClone(older); undated.generatedAt=""; undated.tweets[0]!.tweet.favorite_count=0;
		await sync(host,dir,kept,{revision:0},undated);
		assert.equal(kept.stored.get(TWEETS)?.get("1")?.favorite_count,42,host.name+" no unknown-date rollback");
		const repeated=await sync(host,dir,kept,{revision:2},newer);
		assert.equal(repeated.filter(msg=>msg.type==="RECORD"&&msg.stream===TWEETS).length,0,host.name+" no repeated unchanged tweets");
	}
});
test("archive ordering uses explicit valid UTC generation metadata, not the file write time",async t=>{
	const dir=await mkdtemp(join(tmpdir(),"twitter-generation-fixture-"));
	t.after(()=>rm(dir,{recursive:true,force:true}));
	await mkdir(join(dir,"data"));
	const source=snapshots(0)[0]!;
	await writeArchive(dir,source);
	assert.equal(await archiveGenerationTime(dir),source.generatedAt);
	await writeArchive(dir,{...source,generatedAt:"yesterday"});
	assert.equal(await archiveGenerationTime(dir),undefined);
	await writeFile(join(dir,"data","manifest.js"),"window.YTD.manifest = {}");
	assert.equal(await archiveGenerationTime(dir),undefined);
});
