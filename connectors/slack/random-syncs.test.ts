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
import { planRead } from "../../packages/polyfill-connectors/src/start-date.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { emitStateCheckpoints, parseIsoInstantToSlackTs, runRequestedStreams } from "./index.ts";
import { validateRecord } from "./schemas.ts";
import type { MessagesState } from "./types.ts";

const manifest=JSON.parse(readFileSync(new URL("./manifest.json",import.meta.url),"utf8")) as SyncPlan["manifest"];
const channels=["CFAKEA","CFAKEB","CFAKEC"];
const ts=(offset:number)=>`${1_760_000_000+offset}.000001`;
const at=(offset:number)=>new Date((1_760_000_000+offset)*1000).toISOString();
type Entry={channel:string; ts:string; chunk:number; text:string; thread?:string};
type Fault="channel"|"stop";
type Step={change?:number; since?:string; until?:string; fault?:Fault};
function random(seed:number) {
	let x=seed>>>0;
	return (n:number)=>{x=(Math.imul(x,1664525)+1013904223)>>>0;return (x>>>8)%n;};
}
function stepsFor(seed:number):Step[] {
	const rng=random(seed), steps:Step[]=[{}];
	const count=1+rng(3);
	for(let i=0;i<count;i++){
		const range=rng(4);
		steps.push({change:i+1,...(range&1?{since:at(15)}:{}),...(range&2?{until:at(25)}:{}),fault:rng(2)?"channel":"stop"});
	}
	return [...steps,{},{}];
}

/** A private in-memory database containing only the invented rows below. */
function dbFor(rows:readonly Entry[]):DatabaseSync {
	const db=new DatabaseSync(":memory:");
	db.exec("CREATE TABLE MESSAGE (CHANNEL_ID TEXT, TS TEXT, THREAD_TS TEXT, IS_PARENT INTEGER, TXT TEXT, NUM_FILES INTEGER, DATA BLOB, CHUNK_ID INTEGER)");
	const insert=db.prepare("INSERT INTO MESSAGE VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
	for(const row of rows) insert.run(row.channel,row.ts,row.thread??null,row.thread?0:1,row.text,0,JSON.stringify({text:row.text,user:"UFAKE",...(row.thread?{thread_ts:row.thread}:{})}),row.chunk);
	return db;
}
function initial():Entry[] {
	return channels.flatMap(channel=>[
		{channel,ts:ts(10),chunk:1,text:"fictional original"},
		{channel,ts:ts(20),chunk:2,text:"fictional newer"},
		{channel,ts:ts(30),chunk:3,text:"fictional newest"},
	]);
}
function edit(rows:Entry[],n:number) {
	for(const channel of channels) {
		rows.push({channel,ts:ts(40+n),chunk:10*n,text:`fictional new ${n}`});
		// Archive receives a late older reply and an edited old message as new
		// chunks. Remote acquisition outside its documented lookback is not
		// simulated or claimed by this test.
		rows.push({channel,ts:ts(11+n),thread:ts(10),chunk:10*n+1,text:`fictional late reply ${n}`});
		rows.push({channel,ts:ts(10),chunk:10*n+2,text:`fictional edit ${n}`});
	}
}
const recordKey=(r:Entry)=>`${r.channel}/${r.ts}`;
async function journey(host:Host,steps:readonly Step[],permanent=false) {
	const source=initial();
	const kept={positions:{} as Record<string,unknown>,gaps:new Map<string,DetailGapStartEntry>()};
	const stored=new Map<string,RecordData>();
	const logicalToProtocol=new Map<string,string>();
	const protocolToLogical=new Map<string,string>();
	for(const step of steps){
		if(step.change!==undefined) edit(source,step.change);
		const scope=step.since||step.until?{time_range:{...(step.since?{since:step.since}:{}),...(step.until?{until:step.until}:{})}}:{};
		let faultObserved=false;
		let healthyReads=0;
		let failedArchiveChunkBefore:number|undefined;
		const run=await runOnce({
			host,manifest,streams:[{name:"messages",...scope}],validateRecord,
			timeRangeFieldFor:consentTimeFieldResolver("slack"),
			collect:async(ctx)=>{
				const state=ctx.state.messages as MessagesState|undefined;
				const plan=planRead(state,step.since);
				const prior=plan.prior;
				const max={...prior?.channel_last_ts};
				const chunkIds={...prior?.read_chunk_ids};
				let acceptedMax=prior?.last_ts??null;
				let considered=0,covered=0;
				const failedStreams=new Set<string>();
				let emitted=0;
				// Mirror the existing archive-fold caller boundary, but use separate
				// in-memory fictional archives and no external fetch/downloader.
				for(const channel of channels){
					if(channel===channels[1]&&step.fault==="channel"){
						faultObserved=true;
						failedArchiveChunkBefore=chunkIds[channel];
						considered+=1;
						continue;
					}
					const rows=source.filter(r=>r.channel===channel);
					const newest=Math.max(...rows.map(r=>r.chunk));
					const db=dbFor(rows);
					try{
						const result=await runRequestedStreams({
							db,emit:ctx.emit,emitRecord:async(stream,data)=>{
								if(step.fault==="stop"&&++emitted===2){
									faultObserved=true;
									throw new Error("synthetic interruption");
								}
								await ctx.emitRecord(stream,data);
							},emittedAt:ctx.emittedAt,failedStreams,fingerprintCursors:new Map(),progress:ctx.progress,requested:ctx.requested,
						},{...ctx.state,messages:prior},{} as Parameters<typeof runRequestedStreams>[2],ctx.emit,{
							afterChunkId:chunkIds[channel]??0,
							allowLegacyMessageCursorFallback:false,
							onlyChannelIds:[channel],
							sinceTs:step.since?parseIsoInstantToSlackTs(step.since):null,
						});
						healthyReads++;
						if(result.allRowsSettled)chunkIds[channel]=newest;
						for(const [id,value] of Object.entries(result.channelMaxTs)){
							if(!max[id]||value>max[id])max[id]=value;
						}
						if(result.maxMessageTs&&(!acceptedMax||result.maxMessageTs>acceptedMax))acceptedMax=result.maxMessageTs;
						considered+=result.considered;
						covered+=result.covered;
					}finally{db.close();}
				}
				await ctx.emit({type:"DETAIL_COVERAGE",reference_only:true,stream:"messages",state_stream:"messages",required_keys:[],hydrated_keys:[],considered,covered});
				emitStateCheckpoints({
					archivePath:"fictional-in-memory",account:undefined,channelLastTs:max,committedMaxTs:acceptedMax,
					deepCheckedAt:{},emit:ctx.emit,failedStreams,fingerprintCursors:new Map(),observedChannelIds:channels,
					otherAccountData:false,owedReactions:new Set(),readChunkIds:chunkIds,readSince:plan.finished,
					requested:ctx.requested,scopedArchiveResumedAt:{},
				});
			},
		},kept);
		if(step.fault==="channel"){
			assert.ok(faultObserved&&healthyReads===2,"unavailable archive did not stop healthy siblings");
			const checkpoint=run.messages.find((m)=>m.type==="STATE"&&m.stream==="messages");
			if(checkpoint?.type==="STATE")assert.equal((checkpoint.cursor as MessagesState).read_chunk_ids?.[channels[1]!],failedArchiveChunkBefore,"unread archive has no new read credit");
		}
		if(step.fault==="stop"&&step.change!==undefined&&!step.until)assert.ok(faultObserved);
		const decision=host.decide(run);
		const priorKeys=new Set(stored.keys());
		const emittedKeys=new Set<string>();
		if(decision.rows&&decision.replaced.includes("messages"))stored.clear();
		for(const m of run.messages){
			if(m.type==="RECORD"&&decision.rows){
				assert.notEqual(m.op,"delete","no deletion from unproven absence");
				const id=`${m.data.channel_id}/${m.data.ts}`;
				const protocolKey=String(m.key);
				assert.ok(!emittedKeys.has(protocolKey),"one emitted row per archived message key");
				emittedKeys.add(protocolKey);
				assert.equal(logicalToProtocol.get(id)??protocolKey,protocolKey,"stable protocol identity");
				assert.equal(protocolToLogical.get(protocolKey)??id,id,"distinct messages keep distinct protocol keys");
				logicalToProtocol.set(id,protocolKey);
				protocolToLogical.set(protocolKey,id);
				stored.set(id,m.data);
				assert.equal(m.data.channel_id!==undefined,true);
			}
			if(m.type==="STATE"&&decision.positions.includes(m.stream))kept.positions[m.stream]=m.cursor;
		}
		for(const id of priorKeys)assert.ok(stored.has(id),"prior message retained");
	}
	const expected=new Map<string,Entry>();
	for(const r of source){
		if(permanent&&r.channel===channels[1]&&r.chunk>3)continue;
		expected.set(recordKey(r),r);
	}
	assert.equal(stored.size,expected.size,"each source key present once");
	for(const [id,r] of expected){
		assert.equal(stored.get(id)?.text,r.text,`newest body ${id}`);
		if(r.thread)assert.equal(stored.get(id)?.thread_ts,r.thread);
	}
}
async function shortestFailure(host:Host,steps:Step[]){
	const prefix=steps.slice(0,-2);
	for(let n=0;n<=prefix.length;n++)for(let mask=0;mask<1<<prefix.length;mask++){
		const part=prefix.filter((_,i)=>mask&(1<<i));
		if(part.length!==n)continue;
		const candidate=[...part,...steps.slice(-2)];
		try{await journey(host,candidate);}catch{return candidate;}
	}
	return steps;
}
for(const host of HOSTS){
	test(`Slack: 80 seeded archive series on ${host.name}`,async()=>{
		for(let seed=1;seed<=80;seed++){
			const steps=stepsFor(seed);
			try{await journey(host,steps);}
			catch(error){throw new Error(`seed ${seed}, shortest failing subset ${JSON.stringify(await shortestFailure(host,steps))}`,{cause:error});}
		}
	});
	for(const fault of ["channel","stop"] as const)test(`Slack: ${fault} on ${host.name}`,()=>journey(host,[{},{change:1,fault},{},{}]));
	test(`Slack: a permanently unavailable archive preserves last known rows and healthy siblings on ${host.name}`,()=>journey(host,[{},{change:1,fault:"channel"},{change:2,fault:"channel"},{fault:"channel"}],true));
	test(`Slack: widening the date window picks up unread archive data on ${host.name}`,()=>journey(host,[{since:at(15),until:at(25)},{change:1},{},{}]));
}
