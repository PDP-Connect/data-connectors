// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { appendFile, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	consentTimeFieldResolver,
	type DetailGapStartEntry,
	type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { LocalJsonlSourceReadError, LocalJsonlUnstableSourceError } from "../../packages/polyfill-connectors/src/local-jsonl-cursor.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { makeLocalJsonlTelemetry, scanChildSource } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const manifest=JSON.parse(readFileSync(new URL("./manifest.json",import.meta.url),"utf8")) as SyncPlan["manifest"];
const session="00000000-0000-4000-8000-000000001000";
const uuid=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
const date=(n:number)=>new Date(Date.UTC(2026,0,n+1,12)).toISOString();
type Row={uuid:string;timestamp:string;text:string};
function row(n:number,offset:number,text=`Fictional text ${n}`):Row{return {uuid:uuid(n),timestamp:date(offset),text};}
function line(r:Row){
	return JSON.stringify({type:"user",uuid:r.uuid,sessionId:session,timestamp:r.timestamp,isSidechain:false,message:{role:"user",content:r.text}})+"\n";
}
type Fault="missing"|"stop"|"partial"|"grow";
type Step={change?:number;since?:string;until?:string;fault?:Fault|undefined;rename?:boolean};
type Cursor=Awaited<ReturnType<typeof scanChildSource>>["cursor"];
type Position={file_cursors:Record<string,Cursor>;read_since?:{messages?:string}};
const random=(seed:number)=>{let x=seed>>>0;return(n:number)=>{x=(Math.imul(x,1664525)+1013904223)>>>0;return (x>>>8)%n;}};
function stepsFor(seed:number):Step[]{
	const rng=random(seed),faults:Fault[]=["missing","stop","partial","grow"];
	const steps:Step[]=[{}];
	for(let n=1;n<=3;n++){
		const range=rng(4);
		steps.push({change:n,fault:faults[rng(faults.length)],rename:n===2,
			...(range&1?{since:date(5)}:{}),...(range&2?{until:date(15)}:{})});
	}
	return [...steps,{},{}];
}

/** Every filesystem path is manufactured inside this test's disposable root.
 * Never discover a real home, local session directory or tool-result store. */
async function journey(host:Host,root:string,steps:readonly Step[]){
	const dir=await mkdtemp(join(root,"journey-"));
	let a=join(dir,"fiction-a.jsonl");
	const b=join(dir,"fiction-b.jsonl");
	const rowsA=[row(1,1),row(2,12)];
	const rowsB=[row(3,2),row(4,13)];
	const kept={positions:{} as Record<string,unknown>,gaps:new Map<string,DetailGapStartEntry>()};
	const stored=new Map<string,RecordData>();
	try{
		for(const step of steps){
			if(step.change!==undefined){
				const n=step.change;
				rowsA.push(row(100+n,20+n),row(200+n,3+n));
				rowsB.push(row(300+n,25+n),row(400+n,4+n));
				rowsA[0]!.text=`Fictional edited ${n}`;
			}
			if(step.rename){
				const next=join(dir,"fiction-renamed.jsonl");
				await rename(a,next);
				a=next;
			}
			await writeFile(a,rowsA.map(line).join(""));
			if(step.fault==="partial"){
				const full=rowsB.map(line).join("");
				await writeFile(b,full.slice(0,-4));
			}else await writeFile(b,rowsB.map(line).join(""));
			if(step.fault==="missing")await rm(b);
			let observed=false;
			let emitted=0;
			let appended=false;
			const scope=step.since||step.until?{time_range:{
				...(step.since?{since:step.since}:{}),...(step.until?{until:step.until}:{})
			}}:{};
			const run=await runOnce({
				host,manifest,streams:[{name:"messages",...scope}],validateRecord,
				timeRangeFieldFor:consentTimeFieldResolver("claude_code"),
				collect:async(ctx)=>{
					const prior=ctx.state.messages as Position|undefined;
					const earlier=Boolean(prior?.read_since?.messages && (!step.since||step.since<prior.read_since.messages));
					const previous=earlier?{}:prior?.file_cursors??{};
					const next:Record<string,Cursor>={};
					for(const path of [a,b]){
						try{
							const result=await scanChildSource({
								cursor:previous[path],source:{path,projectDir:dir,forcedSessionId:null},
								emitRecords:true,requested:ctx.requested,telemetry:makeLocalJsonlTelemetry(),
								emitRecord:async(stream,data)=>{
									if(step.fault==="stop"&&++emitted===2){observed=true;throw new Error("synthetic interruption");}
									if(step.fault==="grow"&&path===a&&!appended){
										appended=true;observed=true;
										const r=row(800+(step.change??0),5,"Fictional appended during read");
										rowsA.push(r);
										await appendFile(a,line(r));
									}
									await ctx.emitRecord(stream,data);
								},
							});
							next[path]=result.cursor;
							// Match the outer collector's incomplete-line notice; do not
							// grant checkpoint authority for a refused line.
							for(const gap of result.cursor.jsonl_gaps??[])await ctx.emit({
								type:"SKIP_RESULT",stream:"messages",reason:gap.reason,
								message:"Fictional incomplete source line",
							});
							if(step.fault==="partial"&&path===b){
								assert.ok(result.cursor.committed_offset_bytes<Buffer.byteLength(rowsB.map(line).join("")),"unterminated fixture line not credited");
								observed=true;
							}
						}catch(error){
							if(!(error instanceof LocalJsonlSourceReadError||error instanceof LocalJsonlUnstableSourceError))throw error;
							if(previous[path])next[path]=previous[path];
							if(step.fault==="missing"&&path===b)observed=true;
							await ctx.emit({type:"SKIP_RESULT",stream:"messages",reason:"source_read_error",
								message:"Fictional transcript unavailable; earlier place retained"});
						}
					}
					// Mirror the outer collector's accepted per-file cursor and
					// scope marker; the runtime withholds bounded progress itself.
					await ctx.emit({type:"STATE",stream:"messages",cursor:{file_cursors:next,read_since:step.since?{messages:step.since}:{}}});
				},
			},kept);
			if(step.fault&&step.change!==undefined)assert.ok(observed,`fixture ${step.fault} actually exercised`);
			const decision=host.decide(run);
			if(step.fault==="partial"||step.fault==="missing")assert.ok(run.messages.some(m=>m.type==="SKIP_RESULT"),"unread fixture data is visible");
			const priorKeys=new Set(stored.keys());
			if(decision.rows&&decision.replaced.includes("messages"))stored.clear();
			const emittedKeys=new Set<string>();
			for(const m of run.messages){
				if(m.type==="RECORD"&&m.stream==="messages"&&decision.rows){
					assert.notEqual(m.op,"delete");
					const id=String(m.key);
					assert.ok(!emittedKeys.has(id),"one emitted record per UUID within a sync");
					emittedKeys.add(id);
					stored.set(id,m.data);
				}
				if(m.type==="STATE"&&decision.positions.includes(m.stream))kept.positions[m.stream]=m.cursor;
			}
			for(const id of priorKeys)assert.ok(stored.has(id),"ordinary absence or rename cannot delete a prior row");
		}
		const expected=[...rowsA,...rowsB];
		assert.equal(stored.size,expected.length,"all invented UUIDs stored once");
		for(const r of expected){
			assert.equal(stored.get(r.uuid)?.content,r.text,"newest fictional content");
			assert.equal(stored.get(r.uuid)?.session_id,session,"same session identity across files");
		}
	}finally{await rm(dir,{recursive:true,force:true});}
}
async function shortest(host:Host,root:string,steps:Step[]){
	const prefix=steps.slice(1,-2);
	for(let n=0;n<=prefix.length;n++)for(let mask=0;mask<1<<prefix.length;mask++){
		const part=prefix.filter((_,i)=>mask&(1<<i));
		if(part.length!==n)continue;
		const candidate=[{},...part,{},{}].map((s,i)=>i===0?{}:s);
		try{await journey(host,root,candidate);}catch{return candidate;}
	}
	return steps;
}
for(const host of HOSTS){
	test(`Claude Code: 80 seeded strictly fictional file series on ${host.name}`,async()=>{
		const root=await mkdtemp(join(tmpdir(),"pdpp-fiction-only-"));
		try{
			for(let seed=1;seed<=80;seed++){
				const steps=stepsFor(seed);
				try{await journey(host,root,steps);}
				catch(error){throw new Error(`seed ${seed}, shortest failing subset ${JSON.stringify(await shortest(host,root,steps))}`,{cause:error});}
			}
		}finally{await rm(root,{recursive:true,force:true});}
	});
	for(const fault of ["missing","stop","partial","grow"] as const){
		test(`Claude Code: fictional ${fault} and repair on ${host.name}`,async()=>{
			const root=await mkdtemp(join(tmpdir(),"pdpp-fiction-only-"));
			try{await journey(host,root,[{},{change:1,fault},{change:2,rename:true},{},{}]);}
			finally{await rm(root,{recursive:true,force:true});}
		});
	}
}
