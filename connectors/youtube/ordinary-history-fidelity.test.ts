// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { collectYoutubeBrowser } from "./index.ts";
import { collectYoutubeHistoryPageShim } from "./pageshim.ts";
import { validateRecord } from "./schemas.ts";
import type { BrowserVideo } from "./browser-dom.ts";

const STREAM = "watch_history";
const invented: BrowserVideo = {
  video_id: "fictional01", video_url: "https://www.youtube.com/watch?v=fictional01",
  video_title: "Fictional gardening tutorial", channel_title: "Imaginary gardener",
  channel_url: null, duration_text: null, thumbnail_url: null,
  watched_date_label: "Dec 20, 2026", watched_date_locale: "en-US",
  views_text: null, description: "An invented tutorial description",
};

/** A single complete page of invented history. No browser, network or real history. */
function fixture(row: BrowserVideo) {
  const page = {
    goto: async () => undefined,
    locator: () => ({ count: async () => 1, first: () => ({ click: async () => undefined }) }),
    on() { return this; }, off() { return this; },
    waitForFunction: async () => ({ jsonValue: async () => "content", dispose: async () => undefined }),
    waitForTimeout: async () => undefined,
    evaluate: async (fn: Function, arg?: unknown) => {
      if (fn.name === "hasYoutubeSessionOnCurrentPage") return true;
      if (fn.name === "readBrowserDate" || fn.toString().includes("getFullYear")) return [2026, 11, 25];
      if (fn.name === "readHistoryApiPage") return {
        ok: true, signedIn: true, evidence: { recognized: true, hasContinuation: false },
        rows: [row], rowPositions: [0], skippedItems: 0, videoItems: 1,
      };
      if (typeof arg === "object" && arg !== null && "offset" in arg) {
        const { offset, limit } = arg as { offset: number; limit: number };
        return { offset, totalRows: 1, rows: [row].slice(offset, offset + limit) };
      }
      if (typeof arg === "object" && arg !== null && "kind" in arg) return {
        dataReadable: true, dataItemCount: 1, dataHasContinuation: false,
        domHasContinuation: false, declaredTotal: 1, domItemCount: 1,
        domHasEndMarker: true, verifiedEmpty: false, pageBlocked: false,
        latestHistoryResponse: null,
      };
      throw new Error("Unexpected invented page operation: " + fn.name);
    },
  };
  return page as unknown as Parameters<typeof collectYoutubeBrowser>[0]["page"];
}

function history(collector: typeof collectYoutubeBrowser | typeof collectYoutubeHistoryPageShim) {
  const stored = new Map<string, Record<string, unknown>>();
  let state: Record<string, unknown> = {};
  async function sync(row: BrowserVideo, expectedRows = 1) {
    let rows = 0;
    let complete = false;
    const issues: unknown[] = [];
    await collector({
      page: fixture(row), state,
      requested: new Map([[STREAM, { name: STREAM }]]) as never,
      emitRecord: async (stream, data) => {
        assert.equal(stream, STREAM);
        assert.equal(validateRecord(stream, data).ok, true);
        rows++;
        stored.set(String(data.id), data);
      },
      emit: async message => {
        if (message.type === "STATE") {
          state = { [STREAM]: message.cursor };
          complete = true;
        }
        if (message.type === "SKIP_RESULT") issues.push(message);
      },
      reportStreamFailure: async (...args) => { issues.push(args); },
      progress: async () => undefined,
    });
    assert.equal(rows, expectedRows, "number of records emitted for the source's one visible watch");
    assert.equal(complete, true, "source proves end and produces cursor");
    assert.deepEqual(issues, [], "no failed stream or incomplete source read");
    return [...stored.values()];
  }
  return { sync };
}

for (const collector of [collectYoutubeBrowser, collectYoutubeHistoryPageShim]) {
  test("ordinary history fidelity: unavailable card loses previously known metadata (" + collector.name + ")", async () => {
    const { sync } = history(collector);
    const first = await sync(invented);
    assert.equal(first[0]?.video_title, invented.video_title);
    const unavailable = { ...invented, video_title: "Private video", channel_title: null, description: null };
    // The watch still has the same video ID and date, and each walk is complete.
    await sync(unavailable, 0);
    await sync(unavailable, 0);
    const afterTwo = await sync(unavailable, 0);
    assert.equal(afterTwo.length, 1);
    assert.equal(afterTwo[0]?.video_title, invented.video_title, collector.name);
    assert.equal(afterTwo[0]?.channel_title, invented.channel_title, collector.name);
    await sync({ ...unavailable, video_title: "Deleted video" }, 0);
    const later = await sync({ ...unavailable, video_title: "Privates Video" }, 0);
    assert.equal(later[0]?.video_title, invented.video_title);
  });
}

test("ordinary history fidelity: control: a real title edit updates and stays on the existing ID", async () => {
  for (const collector of [collectYoutubeBrowser, collectYoutubeHistoryPageShim]) {
    const { sync } = history(collector);
    await sync(invented);
    const revised = { ...invented, video_title: "Fictional revised gardening tutorial" };
    await sync(revised);
    const afterTwo = await sync(revised);
    assert.equal(afterTwo.length, 1);
    assert.equal(afterTwo[0]?.video_title, revised.video_title);
  }
});

test("ordinary history fidelity: a first-ever placeholder is sent, then the real video replaces it", async () => {
  for (const collector of [collectYoutubeBrowser, collectYoutubeHistoryPageShim]) {
    const { sync } = history(collector);
    const placeholder = {...invented, video_title:"Deleted video", channel_title:null, description:null};
    const first=await sync(placeholder);
    assert.equal(first[0]?.video_title,"Deleted video");
    const real=await sync(invented);
    assert.equal(real.length,1);
    assert.equal(real[0]?.video_title,invented.video_title);
    assert.equal(real[0]?.channel_title,invented.channel_title);
  }
});

test("ordinary list fidelity: every playlist video route retains the known unavailable entry on desktop and phone", async () => {
  const other: BrowserVideo = {...invented, video_id:"fictional02", video_url:"https://www.youtube.com/watch?v=fictional02",video_title:"Another invented tutorial"};
  for(const stream of ["playlist_items","likes","watch_later"]) for(const phone of [false,true]) {
    let state:Record<string,unknown> = {};
    const stored=new Map<string,Record<string,unknown>>();
    const sent: string[][]=[];
    for(let step=0;step<3;step++) {
      const rows=[step===0?invented:{...invented,video_title:"Video privado",channel_title:null,description:null}, other];
      const page={
        goto:async()=>undefined,
        locator:()=>({count:async()=>1,first:()=>({click:async()=>undefined})}),
        waitForFunction:async()=>({jsonValue:async()=>"content",dispose:async()=>undefined}),
        waitForTimeout:async()=>undefined,
        evaluate:async(fn:Function,arg?:unknown)=>{
          if(fn.name==="hasYoutubeSessionOnCurrentPage") return true;
          if(fn.name==="readPlaylistLinks") return [{id:"PLfictional",url:"https://www.youtube.com/playlist?list=PLfictional"}];
          if(fn.name==="readOwnAccount") return {channel_url:"https://www.youtube.com/@fictional",email:null};
          if(fn.name==="readChannelPage") return {channel_id:"UCfictional"};
          if(arg==="playlist") return rows;
          if(typeof arg==="string") return undefined;
          if(typeof arg==="object" && arg!==null && "kind" in arg) {
            const count=arg.kind==="playlist-index"?1:rows.length;
            return {dataReadable:true,dataItemCount:count,dataHasContinuation:false,domHasContinuation:false,
              declaredTotal:count,domItemCount:count,domHasEndMarker:true,verifiedEmpty:false,pageBlocked:false};
          }
          throw new Error("Unexpected synthetic list operation: "+fn.name);
        },
      } as unknown as Parameters<typeof collectYoutubeBrowser>[0]["page"];
      const ids:string[]=[];
      const issues:unknown[]=[];
      let cursor=false;
      await collectYoutubeBrowser({
        page,state,canDeleteRecords:!phone,
        requested:new Map([[stream,{name:stream}]]) as never,
        emitRecord:async(name,data)=>{
          assert.equal(name,stream);
          assert.equal(validateRecord(name,data).ok,true);
          assert.ok(data.video_id,"no ordinary visible entry removed");
          ids.push(String(data.video_id)); stored.set(String(data.id),data);
        },
        emit:async msg=>{
          if(msg.type==="STATE"){state={[stream]:msg.cursor};cursor=true;}
          if(msg.type==="SKIP_RESULT") issues.push(msg);
        },
        reportStreamFailure:async(...args)=>{issues.push(args);},
        progress:async()=>undefined,
      });
      assert.deepEqual(issues,[],stream+" "+phone);
      assert.equal(cursor,true,stream+" "+phone);
      sent.push(ids);
    }
    assert.deepEqual(sent,[["fictional01","fictional02"],["fictional02"],["fictional02"]],stream+" "+phone);
    assert.equal(stored.size,2);
    const kept=[...stored.values()].find(row=>row.video_id==="fictional01");
    assert.equal(kept?.video_title,invented.video_title);
    assert.equal(kept?.channel_title,invented.channel_title);
  }
});

test("ordinary metadata memory: legacy IDs are read conservatively, compact fingerprints survive a complete large history", async () => {
  const {openVideoMetadataMemory}=await import("./video-metadata-memory.ts");
  const id="a".repeat(24), oldKey="fictional01|2026-12-20";
  const missing={...invented,video_title:"Video privado",channel_title:null,description:null};
  const marked={...missing,unavailable:true};
  assert.equal(openVideoMetadataMemory({record_ids:[id]},"list").hold(id,marked),true);
  assert.equal(openVideoMetadataMemory({head_anchor_ids:[oldKey]},"desktop_history").hold(id,marked,oldKey),true);
  assert.equal(openVideoMetadataMemory({head_anchor_ids:[oldKey]},"phone_history").hold(id,marked,"fictional01"),true);
  assert.equal(openVideoMetadataMemory({head_anchor_ids:[oldKey]},"desktop_history").hold(id,marked,"fictional02|2026-12-20"),false);
  const memory=openVideoMetadataMemory(undefined,"desktop_history");
  for(let n=0;n<50_000;n++) memory.delivered(n.toString(16).padStart(24,"0"),invented);
  const cursor=memory.fields();
  assert.equal(cursor.complete_video_ids?.length,1_200_000);
  const restored=openVideoMetadataMemory(cursor,"desktop_history");
  assert.equal(restored.hold("0".repeat(24),missing),true);
  assert.equal(restored.hold("b".repeat(24),missing),false);
  // Explicit unavailable mark beats otherwise rich metadata; no English title heuristic.
  assert.equal(restored.hold("0".repeat(24),{...invented,unavailable:true}),true);
  assert.equal(restored.hold("0".repeat(24),{...invented,video_title:"Private video"}),false);
});

test("a video that never shows a channel or a length is sent in every sync, so a new watch date arrives", async () => {
  const {openVideoMetadataMemory}=await import("./video-metadata-memory.ts");
  const id="a".repeat(24), key="fictional01|2026-12-20";
  const short={...invented,channel_title:null,channel_url:null,duration_text:null};
  for(const mode of ["list","desktop_history","phone_history"] as const) {
    let saved:Record<string,unknown>={record_ids:[id],head_anchor_ids:[key]};
    for(let n=0;n<3;n++) {
      const memory=openVideoMetadataMemory(saved,mode);
      assert.equal(memory.hold(id,short,mode==="phone_history"?"fictional01":key),false,mode);
      memory.delivered(id,short);
      saved={...saved,...memory.fields()};
    }
  }
});

test("a private video held from an older position stays held after that position forgot it", async () => {
  const {openVideoMetadataMemory}=await import("./video-metadata-memory.ts");
  const id="b".repeat(24), key="fictional01|2026-12-20";
  const gone={...invented,video_title:"Private video",channel_title:null,channel_url:null,duration_text:null,unavailable:true};
  for(const mode of ["desktop_history","phone_history"] as const) {
    const first=openVideoMetadataMemory({head_anchor_ids:[key]},mode);
    assert.equal(first.hold(id,gone,mode==="phone_history"?"fictional01":key),true,mode);
    const next=openVideoMetadataMemory({head_anchor_ids:["fictional02|2026-12-21"],...first.fields()},mode);
    assert.equal(next.hold(id,gone,mode==="phone_history"?"fictional01":key),true,mode);
    assert.equal(next.hold(id,{...invented,video_title:"Back again"},key),false,mode);
    // A video that never shows details, marked once: it is sent when it is back.
    assert.equal(next.hold(id,{...gone,unavailable:false},key),false,mode);
  }
});
