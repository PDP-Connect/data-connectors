// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { consentTimeFieldResolver, type DetailGapStartEntry, type RecordData } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { openFingerprintCursor, recordFingerprint } from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { collectWhatsApp, neverEmptying } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const MANIFEST=JSON.parse(readFileSync(new URL("./manifest.json",import.meta.url),"utf8")) as SyncPlan["manifest"];
const CHAT="chats", MESSAGE="messages";
const day=(n:number)=>new Date(Date.UTC(2026,5,15+n,0)).toISOString();
type Row={ month:number; day:number; minute:number; author:string; content:string };
type Step={ change?:number; since?:string; until?:string; fault?:"file"|"row"|"stop"|undefined; clipped?:boolean };
const row=(id:number,month=6,date=15+id%7,author=id%2?"Fictional A":"Fictional B"):Row=>
	({month,day:date,minute:id%50,author,content:"fictional line "+id});
const line=(r:Row)=>"["+r.month+"/"+r.day+"/26, 9:"+String(r.minute).padStart(2,"0")+":00 AM] "+r.author+": "+r.content;
const sorted=(rows:Row[])=>[...rows].sort((a,b)=>a.month-b.month||a.day-b.day||a.minute-b.minute);
const random=(seed:number)=>{let state=seed>>>0;return(n:number)=>{state^=state<<13;state^=state>>>17;state^=state<<5;return(state>>>0)%n;};};
const first="WhatsApp Chat - Fictional main.txt",second="WhatsApp Chat - Fictional second.txt";
function memory(){return{positions:{} as Record<string,unknown>,gaps:new Map<string,DetailGapStartEntry>(),stored:new Map<string,Map<string,RecordData>>([[CHAT,new Map()],[MESSAGE,new Map()]])};}
async function sync(host:Host,dir:string,kept:ReturnType<typeof memory>,step:Step,main:Row[],other:Row[]){
	const shown=step.clipped?sorted(main).slice(2):sorted(main);
	const damaged=step.fault==="row"?shown.slice(1):shown;
	await Promise.all([
		writeFile(join(dir,first),damaged.map(line).join("\n")),
		writeFile(join(dir,second),step.fault==="file"?"not a chat export":sorted(other).map(line).join("\n")),
	]);
	const scope=step.since||step.until?{time_range:{...(step.since?{since:step.since}:{}),...(step.until?{until:step.until}:{})}}:{};
	let emits=0;
	const run=await runOnce({
		host,manifest:MANIFEST,streams:[{name:CHAT,...scope},{name:MESSAGE,...scope}],validateRecord,
		timeRangeFieldFor:consentTimeFieldResolver("whatsapp"),
		isTombstone:(stream,data)=>stream===MESSAGE&&data.replaced===true,
		collect:ctx=>collectWhatsApp(dir,{...ctx,emitRecord:async(stream,data)=>{
			if(step.fault==="stop"&&++emits===3)throw new Error("synthetic stop");
			await ctx.emitRecord(stream,data);
		}}),
	},kept);
	const decision=host.decide(run);
	if(decision.rows)for(const stream of decision.replaced)kept.stored.get(stream)?.clear();
	for(const msg of run.messages){
		if(msg.type==="RECORD"&&decision.rows){
			const records=kept.stored.get(msg.stream)!;
			if(msg.op==="delete")records.delete(String(msg.key));
			else records.set(String(msg.data.id),msg.data);
		}
		if(msg.type==="STATE"&&decision.positions.includes(msg.stream))kept.positions[msg.stream]=msg.cursor;
		if(msg.type==="DETAIL_GAP_RECOVERED")kept.gaps.delete(msg.gap_id);
		if(msg.type==="DETAIL_GAP"&&(msg as{retryable?:boolean}).retryable!==false){
			const key=JSON.stringify([msg.stream,msg.record_key]);
			kept.gaps.set(key,{...msg,gap_id:key}as DetailGapStartEntry);
		}
	}
	return run.messages;
}
function stepsFor(seed:number):Step[]{
	const rng=random(seed),faults=["file","row","stop"]as const;
	return [...Array.from({length:4},(_,i):Step=>{
		const range=rng(4);
		return {change:i+1,clipped:i>0&&rng(2)===0,...(range&1?{since:day(rng(4))}:{}),...(range&2?{until:day(4+rng(9))}:{}),
			fault:i===0?undefined:faults[(i-1+seed)%3]};
	}),{},{}];
}
function expectedCounts(rows:Row[]){
	const counts=new Map<string,number>();
	for(const r of rows)counts.set(r.content,(counts.get(r.content)??0)+1);
	return counts;
}
async function journey(host:Host,dir:string,seed:number,steps:readonly Step[]){
	const main=Array.from({length:15},(_,i)=>row(i+1));
	const duplicate={...row(900,6,18),content:"fictional repeated in one minute"};
	main.push(duplicate,{...duplicate});
	const other=Array.from({length:8},(_,i)=>row(300+i,6,17+i%3,i%2?"Fictional C":"Fictional D"));
	const kept=memory();
	for(const step of steps){
		if(step.change!==undefined){
			const n=step.change;
			main.push(row(100+n,7,15+n),row(200+n,5,16+n)); // new tail and newly found earlier history
		}
		await sync(host,dir,kept,step,main,other);
	}
	const records=kept.stored.get(MESSAGE)!;
	const actual=new Map<string,number>();
	for(const record of records.values()){
		const content=String(record.content);actual.set(content,(actual.get(content)??0)+1);
	}
	assert.deepEqual(actual,expectedCounts([...main,...other]),"all messages with exact duplicate multiplicity, seed "+seed);
	assert.equal(kept.stored.get(CHAT)!.size,2,"same two chats after re-export");
	const ids=new Set([...records.values()].filter(r=>String(r.content).startsWith("fictional line ")&&Number(String(r.content).split(" ").at(-1))<300).map(r=>r.chat_id));
	assert.equal(ids.size,1,"earlier/later main export keeps its chat identity");
}
test("200 seeded six-sync synthetic chat exports across server, desktop and phone models",async t=>{
	const dir=await mkdtemp(join(tmpdir(),"whatsapp-random-fixture-"));
	t.after(()=>rm(dir,{recursive:true,force:true}));
	for(let i=0;i<200;i++){
		const seed=0x5aa000+i,host=HOSTS[i%HOSTS.length]!,steps=stepsFor(seed);
		try{await journey(host,dir,seed,steps);}
		catch(error){
			let shortest=steps;
			for(let j=0;j<shortest.length-2;j++){
				const shorter=shortest.filter((_,n)=>n!==j);
				try{await journey(host,dir,seed,shorter);}catch{shortest=shorter;j=-1;}
			}
			throw new Error("seed="+seed+" host="+host.name+" shortest failing steps="+JSON.stringify(shortest),{cause:error});
		}
	}
});
test("an attachment absent from one export retains the earlier hydrated fingerprint",()=>{
	const complete={id:"fictional-attachment",blob_ref:{sha256:"fictional-old"},message_id:"fictional-message"};
	const later={...complete,blob_ref:{sha256:"fictional-new"}};
	const unavailable={...complete,blob_ref:null};
	let cursor=neverEmptying(openFingerprintCursor({}));
	assert.equal(cursor.shouldEmit(complete),true);
	const firstState=cursor.toState();
	cursor=neverEmptying(openFingerprintCursor({fingerprints:firstState}));
	cursor.dropUnseenIds(); // a text-only export
	assert.deepEqual(cursor.toState(),firstState);
	cursor=neverEmptying(openFingerprintCursor({fingerprints:cursor.toState()}));
	assert.equal(cursor.shouldEmit(unavailable),false);
	assert.equal(cursor.shouldEmit(later),true);
	assert.equal(cursor.shouldEmit(unavailable),false);
	assert.equal(cursor.toState()[complete.id],recordFingerprint(later));
});
