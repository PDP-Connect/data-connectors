// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { makeRecordingEmit, savedPosition } from "../../packages/polyfill-connectors/src/test-harness.ts";
import { collectGarminBrowser, type GarminCollectContext, type PageFetch } from "./index.ts";
import { fixtureData, garminApi } from "./fake-garmin.ts";
import { validateRecord } from "./schemas.ts";

const NOW = new Date("2026-09-20T13:30:00.000Z");
const oldDay = "2026-06-15";
const currentDay = "2026-09-16";
function activity(id: number, day: string) {
  return { activityId: id, startTimeGMT: day + " 06:00:00", startTimeLocal: day + " 06:00:00", elapsedDuration: 900 };
}

// The fake service's documented activity listing is a range filtered by startTimeLocal.
// Garmin supports manual upload of a previously recorded activity file:
// https://support.garmin.com/en-CA/?faq=Ht3ZP52Kju075uKvqTqu99
test("a late manually imported activity outside the overlap is eventually visible in ordinary syncs", async () => {
  const data = fixtureData();
  data.activities = [activity(90001, currentDay)];
  const answer = garminApi(data);
  const seen = new Map<string, unknown>();
  let state: unknown = undefined;
  async function sync(full = false) {
    const paths: string[] = [];
    const page = {
      goto: async () => null,
      evaluate: async (_fn: unknown, arg: {path: string}): Promise<PageFetch> => {
        paths.push(arg.path);
        return {kind: "response", retryAfter: null, ...answer(arg.path)};
      },
    } as unknown as GarminCollectContext["page"];
    const h = makeRecordingEmit(validateRecord);
    await collectGarminBrowser({
      page, collectionMode: full ? "full_refresh" : "incremental",
      requested: new Map([["activities", {name: "activities"}]]),
      state: state ? {activities: state} : {},
      emit: h.emit, emitRecord: h.emitRecord,
    }, { requestDelayMs: 0, sleep: async () => {}, maxWindowsPerRun: 400 }, NOW);
    assert.equal(h.skipped.length, 0);
    assert.ok(!h.protocolMessages.some(m => m.type === "SKIP_RESULT"));
    assert.ok(h.protocolMessages.some(m => m.type === "STATE" && m.stream === "activities"));
    state = savedPosition(h.protocolMessages, "activities", state);
    for (const row of h.emitted) if (row.stream === "activities") seen.set(String(row.data.id), row.data);
    return paths;
  }
  await sync();
  assert.ok(seen.has("90001"));
  assert.equal((state as {history_exhausted?: boolean}).history_exhausted, true);
  // A person imports an old activity file after their initial complete archive read.
  // The provider sees the original activity start day, not the day of upload.
  data.activities.push(activity(90002, oldDay));
  for (let i = 0; i < 14 && !seen.has("90002"); i++) await sync();
  assert.deepEqual([...seen.keys()].sort(), ["90001", "90002"], "old activity should arrive within fourteen ordinary daily syncs");
});

const dayAt=(day:string,n:number)=>new Date(Date.parse(day+"T00:00:00Z")+n*86_400_000).toISOString().slice(0,10);
const legacy={next_day:"2026-09-21",floor:"2008-01-01",history_exhausted:true};
type Window={from:string;to:string};
function activityWindow(path:string):Window|null {
  if(!path.includes("/activitylist-service/")) return null;
  const query=new URL(path,"https://example.invalid").searchParams;
  const from=query.get("startDate")!,to=query.get("endDate")!;
  assert.equal(query.get("start"),"0");
  assert.equal(query.get("limit"),"100");
  return {from,to};
}
function rolling(initial:unknown=undefined) {
  const data=fixtureData();
  data.activities=[];
  const answer=garminApi(data);
  let state=initial;
  const stored=new Map<string,unknown>();
  let requests:Window[]=[];
  let reject:((window:Window)=>boolean)|undefined;
  let refuse:((id:string,stream:string)=>boolean)|undefined;
  let streams=["activities"];
  async function sync(day="2026-09-20",range?:{since?:string;until?:string},pacing={}) {
    requests=[];
    const h=makeRecordingEmit(validateRecord);
    const emitRecord:typeof h.emitRecord=async(stream,data,options)=>{
      if(refuse?.(String(data.id),stream)) throw new Error("the host did not take the record");
      await h.emitRecord(stream,data,options);
    };
    const page={
      goto:async()=>null,
      evaluate:async(_fn:unknown,arg:{path:string}):Promise<PageFetch>=>{
        const window=activityWindow(arg.path);
        if(window) {
          requests.push(window);
          if(reject?.(window)) return {kind:"response",status:500,retryAfter:null,contentType:"application/json",body:"{}"};
        }
        return {kind:"response",retryAfter:null,...answer(arg.path)};
      },
    } as unknown as GarminCollectContext["page"];
    let error:unknown;
    await collectGarminBrowser({
      page,collectionMode:"incremental",requested:new Map(streams.map(name=>[name,{name,...(range?{time_range:range}:{})}])),
      state:state?{activities:state}:{},emit:h.emit,emitRecord,
    },{requestDelayMs:0,sleep:async()=>{},maxWindowsPerRun:400,...pacing},new Date(day+"T13:30:00Z")).catch((thrown:unknown)=>{error=thrown;});
    if(error&&!refuse) throw error;
    state=savedPosition(h.protocolMessages,"activities",state);
    for(const row of h.emitted) stored.set(String(row.data.id),row.data);
    return {requests:[...requests],emitted:h.emitted.map(row=>String(row.data.id)),messages:h.protocolMessages,state,error};
  }
  return {data,stored,sync,setReject:(fn:((window:Window)=>boolean)|undefined)=>{reject=fn},setRefuse:(fn:((id:string,stream:string)=>boolean)|undefined)=>{refuse=fn},setStreams:(names:string[])=>{streams=names}};
}
test("rolling replay uses one older request, retries a refused window at the same place, and does not resend a known activity",async()=>{
  const f=rolling(legacy);
  f.data.activities=[activity(91001,"2026-09-17")];
  f.setReject(window=>window.to<"2026-08-23");
  const refused=await f.sync();
  assert.equal(refused.requests.length,3,"two ordinary windows, one older window");
  assert.equal(refused.messages.some(m=>m.type==="SKIP_RESULT"),false);
  assert.deepEqual(refused.emitted,["91001"]);
  const older=refused.requests.at(-1)!;
  f.data.activities.push(activity(91002,older.from));
  f.setReject(undefined);
  const retry=await f.sync();
  assert.equal(retry.requests.length,3);
  assert.deepEqual(retry.requests.at(-1),older);
  assert.deepEqual(retry.emitted,["91002"]);
  const following=await f.sync();
  assert.equal(following.requests.length,3);
  assert.notDeepEqual(following.requests.at(-1),older);
  assert.deepEqual(following.emitted,[]);
  for(let i=0;i<12;i++){
    const later=await f.sync();
    assert.equal(later.requests.length,3);
    assert.deepEqual(later.emitted,[]);
  }
  assert.deepEqual([...f.stored.keys()].sort(),["91001","91002"]);
});
test("rolling replay splits a saturated page in later syncs without skipping its unread remainder",async()=>{
  const f=rolling(legacy);
  f.setReject(window=>window.to<"2026-08-23");
  const first=await f.sync();
  const target=first.requests.at(-1)!;
  f.setReject(undefined);
  f.data.activities=Array.from({length:100},(_,n)=>activity(92000+n,n<50?target.to:target.from));
  const full=await f.sync();
  assert.equal(full.requests.length,3);
  assert.deepEqual(full.requests.at(-1),target);
  assert.deepEqual(full.emitted,[],"full page is not evidence of a complete piece");
  const newer=await f.sync(), older=await f.sync();
  assert.equal(newer.requests.length,3);
  assert.equal(older.requests.length,3);
  assert.equal(newer.requests.at(-1)?.to,target.to);
  assert.equal(older.requests.at(-1)?.from,target.from);
  assert.equal(newer.emitted.length,50);
  assert.equal(older.emitted.length,50);
  assert.equal(f.stored.size,100);
  assert.deepEqual((await f.sync()).emitted,[]);
});
test("daily rolling tiers find a two-month late import and a ten-year late import without a refresh",async t=>{
  const f=rolling(legacy);
  f.data.activities=[activity(93001,"2026-07-20"),activity(93002,"2016-09-20")];
  let recentAt=-1,deepAt=-1;
  for(let i=0;i<650&&deepAt<0;i++){
    const r=await f.sync(dayAt("2026-09-20",i));
    assert.ok(r.requests.length<=3,"normal daily windows plus at most one replay");
    if(r.emitted.includes("93001")) recentAt=i;
    if(r.emitted.includes("93002")) deepAt=i;
  }
  assert.ok(recentAt>=0&&recentAt<14,"two months old is found promptly");
  assert.ok(deepAt>=0&&deepAt<650,"deep history makes progress");
  t.diagnostic(`two-month import on run ${recentAt+1}; ten-year import on run ${deepAt+1}`);
  assert.equal(f.stored.size,2);
  assert.deepEqual((await f.sync(dayAt("2026-09-20",deepAt+1))).emitted,[]);
});
test("rolling replay keeps the existing bounded day window and instant filter",async()=>{
  const f=rolling();
  const range={since:"2026-03-01T12:00:00Z",until:"2026-08-01T12:00:00Z"};
  const initial=await f.sync("2026-09-20",range);
  assert.ok(initial.requests.length>3,"bounded initial walk unchanged");
  f.data.activities=[activity(94001,"2026-06-15"),activity(94002,"2026-03-01"),activity(94003,"2026-08-02")];
  for(let i=0;i<14;i++){
    const r=await f.sync("2026-09-20",range);
    for(const window of r.requests){
      // The existing connector's UTC instant-to-local-day envelope permits
      // the adjacent days; delivery still clips precisely to the instant.
      assert.ok(window.from>="2026-02-28"&&window.to<="2026-08-02");
    }
    assert.ok(r.requests.length<=3);
  }
  assert.deepEqual([...f.stored.keys()],["94001"]);
});
test("a refused middle turn resumes there, and the normal window cap and kept-day retry take priority",async()=>{
  const f=rolling(legacy);
  const first=await f.sync();
  assert.equal(first.requests.length,3);
  f.setReject(window=>window.to<"2026-08-23");
  const middle=await f.sync();
  assert.equal(middle.requests.length,3);
  assert.notDeepEqual(middle.requests.at(-1),first.requests.at(-1));
  assert.equal(middle.messages.some(m=>m.type==="SKIP_RESULT"),false);
  f.setReject(undefined);
  const resumed=await f.sync();
  assert.deepEqual(resumed.requests.at(-1),middle.requests.at(-1));
  const limited=await f.sync("2026-09-20",undefined,{maxWindowsPerRun:1});
  assert.equal(limited.requests.length,1,"ordinary cap is used before rolling replay");
  assert.ok(limited.messages.some(m=>m.type==="SKIP_RESULT"),"ordinary deferred read remains reported");
  const kept={from:"2019-06-01",to:"2019-06-01"};
  const g=rolling({...legacy,retry:[kept]});
  g.setReject(window=>window.from===kept.from);
  const failed=await g.sync();
  assert.deepEqual(failed.requests.at(-1),kept);
  assert.equal(failed.requests.length,3,"regular kept window used third request, no optional request after failure");
  assert.ok(failed.messages.some(m=>m.type==="SKIP_RESULT"));
  g.setReject(undefined);
  const recovered=await g.sync();
  assert.equal(recovered.requests.length,4,"ordinary two windows plus kept and then one older");
  assert.deepEqual(recovered.requests.at(-2),kept);
});
test("deep history ends after one pass; the latest year continues to be replayed",async t=>{
  const f=rolling(legacy);
  let finished=-1;
  const deepWindows=new Set<string>();
  for(let i=0;i<1100;i++) {
    const r=await f.sync();
    const extra=r.requests.at(-1)!;
    if(extra.to<="2025-09-20") {
      const key=extra.from+"|"+extra.to;
      assert.equal(deepWindows.has(key),false,"deep window is not requested twice in healthy pass");
      deepWindows.add(key);
    }
    if((r.state as {activity_replay?:{deep_done?:boolean}})?.activity_replay?.deep_done) {finished=i;break;}
  }
  assert.ok(finished>=0,"one deep pass reaches the historical floor");
  t.diagnostic(`deep pass done on run ${finished+1} after ${deepWindows.size} older windows`);
  f.data.activities=[activity(95001,"2018-01-01"),activity(95002,"2026-07-20")];
  for(let i=0;i<14;i++){
    const r=await f.sync();
    assert.ok(r.requests.at(-1)!.to>"2025-09-20","no deep requests after completion");
  }
  assert.deepEqual([...f.stored.keys()],["95002"],"new imports older than one year after the one-time pass are not auto-read");
});
test("an activity that cannot be read does not hold the older round at its window",async()=>{
  const f=rolling(legacy);
  const target=(await f.sync()).requests.at(-1)!;
  // The round reads the rest of the last year next, then the window below the first.
  const late=dayAt(target.from,-3);
  // No start at all: the row is reported and never stored.
  const broken={...activity(96001,"2026-05-20"),startTimeGMT:null} as unknown as ReturnType<typeof activity>;
  f.data.activities=[broken,activity(96002,late)];
  for(let i=0;i<14&&!f.stored.has("96002");i++) await f.sync();
  assert.deepEqual([...f.stored.keys()],["96002"]);
});
test("a place that Garmin refuses each time does not hide the late activities of the others",async()=>{
  const f=rolling(legacy);
  const target=(await f.sync()).requests.at(-1)!;
  const broken={from:dayAt(target.from,-28),to:dayAt(target.from,-1)};
  const inside=(w:Window)=>w.from<=broken.to&&w.to>=broken.from;
  f.setReject(w=>inside(w)&&w.to<"2026-08-23");
  f.data.activities=[activity(97001,dayAt(broken.from,-3)),activity(97002,"2016-09-20")];
  let refused=0;
  for(let i=0;i<650&&f.stored.size<2;i++) {
    const r=await f.sync();
    assert.ok(r.requests.length<=3);
    if(inside(r.requests.at(-1)!)) refused++;
  }
  assert.deepEqual([...f.stored.keys()].sort(),["97001","97002"]);
  assert.ok(refused>2,"the round comes back to the place");
});
test("one day with more activities than a page holds does not stop the round",async()=>{
  const f=rolling(legacy);
  const target=(await f.sync()).requests.at(-1)!;
  const full=dayAt(target.from,-10);
  f.data.activities=[...Array.from({length:100},(_,n)=>activity(98000+n,full)),activity(98500,dayAt(target.from,-20)),activity(98501,"2025-11-20")];
  for(let i=0;i<120&&!(f.stored.has("98500")&&f.stored.has("98501"));i++) await f.sync();
  assert.ok(f.stored.has("98500")&&f.stored.has("98501"));
});
test("a recent activity that stays unreadable does not switch the round off",async()=>{
  const f=rolling(legacy);
  const broken={...activity(99001,"2026-09-17"),startTimeGMT:null} as unknown as ReturnType<typeof activity>;
  f.data.activities=[broken];
  for(let i=0;i<40;i++) await f.sync(dayAt("2026-09-20",i));
  f.data.activities.push(activity(99002,"2026-07-20"));
  for(let i=40;i<70&&!f.stored.has("99002");i++) await f.sync(dayAt("2026-09-20",i));
  assert.deepEqual([...f.stored.keys()],["99002"]);
});
test("a record the host does not take keeps the position, and the round goes on after the second try",async()=>{
  const f=rolling(legacy);
  const target=(await f.sync()).requests.at(-1)!;
  const place=dayAt(target.from,-3);
  f.data.activities=[activity(99101,"2026-09-17"),activity(99102,place),activity(99103,dayAt(target.from,-40))];
  f.setRefuse(id=>id==="99102");
  let failed=0;
  for(let i=0;i<14&&!f.stored.has("99103");i++) {
    const r=await f.sync();
    if(!r.error) continue;
    failed++;
    assert.equal(r.messages.filter(m=>m.type==="STATE").length,1);
    assert.equal(Object.keys((r.state as {fingerprints:object}).fingerprints).includes("99102"),false);
  }
  assert.equal(failed,2);
  assert.deepEqual([...f.stored.keys()].sort(),["99101","99103"]);
  f.setRefuse(undefined);
  for(let i=0;i<60&&!f.stored.has("99102");i++) await f.sync();
  assert.ok(f.stored.has("99102"),"the next round brings it");
});
test("a later stream that stops the sync does not lose what the activities read",async()=>{
  const f=rolling(legacy);
  f.data.activities=[activity(99201,"2026-09-17")];
  f.setStreams(["activities","heart_rate"]);
  f.setRefuse((_id,stream)=>stream==="heart_rate");
  const r=await f.sync();
  assert.ok(r.error);
  assert.deepEqual([...f.stored.keys()],["99201"]);
  assert.deepEqual(Object.keys((r.state as {fingerprints:object}).fingerprints),["99201"]);
});
test("a deeper year that did not answer in the single pass is read again after it",async()=>{
  type Round={activity_replay?:{deep_done?:boolean;deep_failed?:Window[];turn:number}};
  // The pass is nearly done: one window above the first day remains.
  const f=rolling({...legacy,activity_replay:{turn:3,deep:"2008-01-28"}});
  f.data.activities=[activity(99301,"2008-01-10")];
  f.setReject(w=>w.to<"2009-01-01");
  let state:Round={activity_replay:{turn:3}};
  for(let i=0;i<2;i++) state=(await f.sync()).state as Round;
  assert.equal(state.activity_replay?.deep_done,true);
  assert.deepEqual(state.activity_replay?.deep_failed,[{from:"2008-01-01",to:"2008-01-28"}]);
  for(let i=0;i<12;i++) state=(await f.sync()).state as Round;
  assert.equal(f.stored.size,0);
  f.setReject(undefined);
  for(let i=0;i<8&&f.stored.size===0;i++) state=(await f.sync()).state as Round;
  assert.deepEqual([...f.stored.keys()],["99301"]);
  assert.equal(state.activity_replay?.deep_failed,undefined);
  for(let i=0;i<8;i++) assert.ok((await f.sync()).requests.at(-1)!.to>"2025-01-01","nothing is owed any more");
});
test("an activity of the single pass that the host did not take twice arrives later",async()=>{
  const f=rolling({...legacy,activity_replay:{turn:3,deep:"2008-01-28"}});
  f.data.activities=[activity(99401,"2008-01-10")];
  f.setRefuse(()=>true);
  for(let i=0;i<2;i++) assert.ok((await f.sync()).error);
  f.setRefuse(undefined);
  for(let i=0;i<8&&f.stored.size===0;i++) await f.sync();
  assert.deepEqual([...f.stored.keys()],["99401"]);
});
test("an old activity that could not be read in the one pass through the deeper years is read again",async()=>{
  const f=rolling(legacy);
  const whole=activity(99201,"2018-05-20");
  f.data.activities=[{...whole,startTimeGMT:null} as unknown as typeof whole];
  const done=(state:unknown)=>(state as {activity_replay?:{deep_done?:boolean}})?.activity_replay?.deep_done===true;
  let state:unknown;
  for(let i=0;i<1100&&!done(state);i++) state=(await f.sync()).state;
  assert.ok(done(state));
  assert.equal(f.stored.size,0);
  f.data.activities=[whole];
  for(let i=0;i<8&&f.stored.size===0;i++) assert.ok((await f.sync()).requests.length<=3);
  assert.deepEqual([...f.stored.keys()],["99201"]);
  // Once read whole, the older years are left alone again.
  for(let i=0;i<8;i++) assert.ok((await f.sync()).requests.at(-1)!.to>"2025-09-20");
});
