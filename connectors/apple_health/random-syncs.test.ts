// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { consentTimeFieldResolver, type DetailGapStartEntry, type RecordData } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { collectAppleHealth } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const MANIFEST=JSON.parse(readFileSync(new URL("./manifest.json",import.meta.url),"utf8")) as SyncPlan["manifest"];
const STREAMS=["activity","vital_signs","body_measurements","sleep","workouts"] as const;
const COVERAGE="coverage_diagnostics";
type Area=(typeof STREAMS)[number];
type Row={ stream:Area; type:string; start:string; end:string; created:string; value:number|string; unit:string };
type Source={ exportedAt:string; rows:Row[] };
type Step={ revision:number; since?:string; until?:string; fault?:"damaged"|"row"|"stop"|undefined };
const day=(i:number)=>new Date(Date.UTC(2026,0,i+1,12)).toISOString();
const exported=(i:number)=>new Date(Date.UTC(2026,6,i+1,12)).toISOString();
const apple=(iso:string)=>iso.replace("T"," ").replace(".000Z"," +0000");
const types:Record<Area,{type:string;unit:string}>={
	activity:{type:"HKQuantityTypeIdentifierStepCount",unit:"count"},
	vital_signs:{type:"HKQuantityTypeIdentifierHeartRate",unit:"count/min"},
	body_measurements:{type:"HKQuantityTypeIdentifierBodyMass",unit:"kg"},
	sleep:{type:"HKCategoryTypeIdentifierSleepAnalysis",unit:""},
	workouts:{type:"HKWorkoutActivityTypeRunning",unit:"min"},
};
function row(stream:Area,offset:number,n:number):Row{
	const start=day(offset);
	const end=new Date(Date.parse(start)+5*60_000).toISOString();
	return {stream,...types[stream],start,end,created:start,value:stream==="sleep"?"HKCategoryValueSleepAnalysisAsleepCore":n};
}
function random(seed:number){let state=seed%2147483647;return(n:number)=>{state=state*16807%2147483647;return state%n;};}
function sources(seed:number):Source[]{
	const rows=STREAMS.flatMap((stream,i)=>Array.from({length:4},(_,j)=>row(stream,j*5+i,20+j)));
	return Array.from({length:5},(_,i)=>{
		if(i>0){
			for(const stream of STREAMS){
				rows.push(row(stream,35+i,20+i),row(stream,-i,40+i)); // new and late older reading
			}
			const changed=rows[(seed+i)%12]!;
			changed.value=Number(changed.value)+i+1; // preserves identity dates
		}
		return{exportedAt:exported(i),rows:structuredClone(rows)};
	});
}
function element(r:Row,broken=false):string{
	const start=broken?"unreadable":apple(r.start);
	if(r.stream==="workouts")return "<Workout workoutActivityType=\""+r.type+"\" duration=\""+r.value+"\" durationUnit=\"min\" startDate=\""+start+"\" endDate=\""+apple(r.end)+"\" creationDate=\""+apple(r.created)+"\"/>";
	return "<Record type=\""+r.type+"\" unit=\""+r.unit+"\" value=\""+r.value+"\" creationDate=\""+apple(r.created)+"\" startDate=\""+start+"\" endDate=\""+apple(r.end)+"\"/>";
}
function xml(source:Source,fault?:Step["fault"]){
	const rows=fault==="damaged"?source.rows.slice(0,Math.floor(source.rows.length/2)):source.rows;
	return '<?xml version="1.0" encoding="UTF-8"?>\n<HealthData locale="en_US">\n<ExportDate value="'+apple(source.exportedAt)+'"/>\n'+
		rows.map((r,i)=>element(r,fault==="row"&&i===0)).join("\n")+(fault==="damaged"?"\n<Record type=\"HKQuantityTypeIdentifierStepCount\"":"\n</HealthData>\n");
}
function memory(){
	return{positions:{} as Record<string,unknown>,gaps:new Map<string,DetailGapStartEntry>(),stored:new Map<string,Map<string,RecordData>>(STREAMS.map(s=>[s,new Map()]))};
}
async function sync(host:Host,dir:string,kept:ReturnType<typeof memory>,step:Step,source:Source,old?:Source,fullRefresh=false,text=xml(source,step.fault)){
	await writeFile(join(dir,"current.xml"),text,"utf8");
	if(old){
		await writeFile(join(dir,"older.xml"),xml(old),"utf8");
		// Even a more recently copied old export loses to the source's ExportDate.
		await utimes(join(dir,"older.xml"),new Date("2026-12-01"),new Date("2026-12-01"));
	}
	const scope=step.since||step.until?{time_range:{...(step.since?{since:step.since}:{}),...(step.until?{until:step.until}:{})}}:{};
	let emits=0;
	const run=await runOnce({
		host,manifest:MANIFEST,streams:[...STREAMS.map(name=>({name,...scope})),COVERAGE],
		validateRecord,timeRangeFieldFor:consentTimeFieldResolver("apple_health"),
		collect:ctx=>collectAppleHealth(dir,{...ctx,emitRecord:async(stream,data)=>{
			if(step.fault==="stop"&&++emits===3)throw new Error("synthetic stop");
			await ctx.emitRecord(stream,data);
		}}),
	},kept,fullRefresh);
	const decision=host.decide(run);
	if(decision.rows)for(const stream of decision.replaced)kept.stored.get(stream)?.clear();
	for(const msg of run.messages){
		if(msg.type==="RECORD"&&decision.rows){
			const records=kept.stored.get(msg.stream);
			if(!records)continue;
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
	return run;
}
function assertCurrent(kept:ReturnType<typeof memory>,source:Source){
	for(const stream of STREAMS){
		const results=[...kept.stored.get(stream)!.values()];
		const expected=source.rows.filter(r=>r.stream===stream);
		assert.equal(results.length,expected.length,stream+" all identities exactly once");
		for(const r of expected){
			const record=results.find(x=>x.start_date===r.start&&x.end_date===r.end);
			assert.ok(record,stream+" missing "+r.start);
			assert.equal(record.exported_at,source.exportedAt,stream+" correct source age");
			if(stream==="workouts")assert.equal(record.duration_minutes,r.value);
			else if(stream==="sleep")assert.equal(record.value_raw,r.value);
			else assert.equal(record.value,r.value);
		}
	}
}
function stepsFor(seed:number):Step[]{
	const rng=random(seed),faults=["damaged","row","stop"]as const;
	return [...Array.from({length:4},(_,i):Step=>{
		const range=rng(4);
		return{revision:i,...(range&1?{since:day(rng(10))}:{}),...(range&2?{until:day(12+rng(25))}:{}),fault:i===0?undefined:faults[(i-1+seed)%3]};
	}),{revision:4},{revision:4}];
}
async function journey(host:Host,dir:string,seed:number,steps:readonly Step[]){
	const history=sources(seed),kept=memory();
	for(const step of steps)await sync(host,dir,kept,step,history[step.revision]!,history[0]);
	assertCurrent(kept,history[4]!);
}
test("200 seeded six-sync Apple Health XML exports over host models",async t=>{
	const dir=await mkdtemp(join(tmpdir(),"apple-health-random-fixture-"));
	t.after(()=>rm(dir,{recursive:true,force:true}));
	for(let i=0;i<200;i++){
		const seed=0x6ba000+i,host=HOSTS[i%HOSTS.length]!,steps=stepsFor(seed);
		try{await journey(host,dir,seed,steps);}
		catch(error){
			let shortest=steps;
			for(let j=0;j<shortest.length-2;j++){
				const shorter=shortest.filter((_,index)=>index!==j);
				try{await journey(host,dir,seed,shorter);}catch{shortest=shorter;j=-1;}
			}
			throw new Error("seed="+seed+" host="+host.name+" shortest failing steps="+JSON.stringify(shortest),{cause:error});
		}
	}
});
test("older export copied after newer retains newer readings when both uploads remain",async t=>{
	const dir=await mkdtemp(join(tmpdir(),"apple-health-age-fixture-"));
	t.after(()=>rm(dir,{recursive:true,force:true}));
	for(const host of HOSTS){
		const kept=memory(),history=sources(7),newer=history[4]!;
		await sync(host,dir,kept,{revision:4},newer);
		await sync(host,dir,kept,{revision:4},newer,history[0]);
		assertCurrent(kept,newer);
	}
});
test("a damaged row in otherwise closed XML never replaces a previously complete requested stream",async t=>{
	const dir=await mkdtemp(join(tmpdir(),"apple-health-partial-fixture-"));
	t.after(()=>rm(dir,{recursive:true,force:true}));
	for(const host of HOSTS){
		const kept=memory(),source=sources(4)[4]!;
		await sync(host,dir,kept,{revision:4},source,undefined,true);
		const before=kept.stored.get("activity")!.size;
		const result=await sync(host,dir,kept,{revision:4,fault:"row"},source,undefined,true);
		assert.equal(kept.stored.get("activity")!.size,before,host.name+" prior row survives partial full read");
		assert.ok(result.messages.some(m=>m.type==="SKIP_RESULT"&&m.stream==="activity"&&m.reason==="records_unreadable"));
		assert.ok(!result.messages.some(m=>m.type==="SKIP_RESULT"&&m.stream==="workouts"));
		await sync(host,dir,kept,{revision:4},source);
		assertCurrent(kept,source);
	}
});
test("an entry whose type cannot be read is told on every list it may belong to",async t=>{
	const dir=await mkdtemp(join(tmpdir(),"apple-health-untyped-fixture-"));
	t.after(()=>rm(dir,{recursive:true,force:true}));
	const source=sources(4)[4]!,complete=xml(source);
	const first=element(source.rows[0]!);
	for(const host of HOSTS){
		const kept=memory();
		await sync(host,dir,kept,{revision:4},source,undefined,true);
		const before=kept.stored.get("activity")!.size;
		const damaged=complete.replace(first,first.replace("type=\"HK","type=\"&#x110000;HK"));
		assert.notEqual(damaged,complete);
		const result=await sync(host,dir,kept,{revision:4},source,undefined,true,damaged);
		assert.equal(kept.stored.get("activity")!.size,before,host.name+" keeps the stored reading");
		assert.ok(result.messages.some(m=>m.type==="SKIP_RESULT"&&m.stream==="activity"&&m.reason==="records_unreadable"));
	}
});
