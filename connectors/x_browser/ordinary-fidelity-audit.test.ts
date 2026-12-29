// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { parseTimelineBody, type TimelineParse } from "./parsers.ts";
import type { XCollectContext } from "./index.ts";

// Expose the unmodified collector's internal timeline and checkpoint functions
// only in this isolated test import. No page/session or connection is created.
const seam = new URL("./index.ts?ordinary-fidelity-seam", import.meta.url).href;
const hook = registerHooks({ load(url, context, nextLoad) {
  const result = nextLoad(url, context);
  if (url !== seam) return result;
  const source = typeof result.source === "string" ? result.source : Buffer.from(result.source as Uint8Array).toString("utf8");
  return { ...result, source: source + "\nexport { planStream, emptyOutcome, takeTimelinePage, finishStream, VIEWS };\n" };
}});
const loaded = await import(seam);
hook.deregister();
const { planStream, emptyOutcome, takeTimelinePage, finishStream, VIEWS } = loaded;
const view = VIEWS.find((v: { name: string }) => v.name === "likes");
const OWNER = "1900000000000000001";
const A = "1990000000000000901";
const B = "1990000000000000902";
const C = "1990000000000000903";

function page(ids: readonly string[], stream: "likes" | "bookmarks" = "likes"): TimelineParse {
  // Repository fixture is documented as wholly invented, with a normal Likes
  // response envelope and list order representing action order, not post time.
  const body = JSON.parse(readFileSync(new URL(`./fixtures/${stream}-page-1.json`, import.meta.url), "utf8"));
  const instructions = stream === "likes" ? body.data.user.result.timeline.timeline.instructions : body.data.bookmark_timeline_v2.timeline.instructions;
  const template = instructions[0].entries.find((entry: { content: { itemContent?: unknown } }) => entry.content.itemContent);
  instructions[0].entries = ids.map((id, i) => {
    const entry = structuredClone(template);
    const post = entry.content.itemContent.tweet_results.result;
    entry.entryId = `tweet-${id}`;
    entry.sortIndex = String(2000000000000001000n - BigInt(i));
    post.rest_id = id;
    post.legacy.id_str = id;
    post.legacy.full_text = `fictional post ${id}`;
    return entry;
  });
  const parsed = parseTimelineBody(stream === "likes" ? "Likes" : "Bookmarks", JSON.stringify(body));
  assert.ok(parsed.ok);
  assert.equal(parsed.unreadable, 0);
  assert.deepEqual(parsed.items.map(item => item.post.id), ids);
  return parsed;
}

async function healthySync(ids: readonly string[], state: Record<string, unknown>, stored: Map<string, unknown>) {
  const messages: Parameters<XCollectContext["emit"]>[0][] = [];
  const ctx = {
    state, requested: new Map([["likes", { name: "likes" }]]),
    emit: async (message: Parameters<XCollectContext["emit"]>[0]) => { messages.push(message); },
    emitRecord: async (_stream: string, data: Record<string, unknown>) => { stored.set(String(data.id), data); },
  } as XCollectContext;
  const run = { ctx, ownerId: OWNER, knownSuppressed: 0, viewCaps: { likes: 100 }, uncleanStreams: new Set(), stop: null };
  const plan = planStream(ctx, "likes", { since: null, until: null }, OWNER);
  const outcome = emptyOutcome("likes");
  await takeTimelinePage(run, view, plan, outcome, new Set(), { variables: JSON.stringify({ userId: OWNER }) }, page(ids));
  assert.ok(["exhausted", "reached_known"].includes(outcome.end));
  await finishStream(run, "likes", plan, [outcome], 1);
  assert.ok(!messages.some(m => m.type === "SKIP_RESULT"), "ordinary healthy sync is reported complete");
  const checkpoint = messages.find(m => m.type === "STATE");
  assert.ok(checkpoint && checkpoint.type === "STATE");
  return { likes: checkpoint.cursor };
}

test("re-liking an already collected post must not permanently conceal a newly liked post immediately below it", async () => {
  const stored = new Map<string, unknown>();
  let state = await healthySync([A, B], {}, stored);
  assert.deepEqual([...stored.keys()], [A, B]);
  // C is liked, then B is re-liked. B therefore moves to the very top;
  // all three are present in every subsequent healthy source response.
  for (let i = 0; i < 3; i++) state = await healthySync([B, C, A], state, stored);
  assert.deepEqual([...stored.keys()].sort(), [A, B, C].sort(), "all visible likes after the changed order and two further healthy syncs");
});

/** Feed ordinary list pages through the same seam, including page boundaries and caps. */
async function walk(
  pages: readonly (readonly string[])[],
  state: Record<string, unknown>,
  stored: Map<string, unknown>,
  stream: "likes" | "bookmarks" = "likes",
  cap = 100,
) {
  const messages: Parameters<XCollectContext["emit"]>[0][] = [];
  const read: string[] = [];
  const ctx = {
    state, requested: new Map([[stream, {name: stream}]]),
    emit: async (m: Parameters<XCollectContext["emit"]>[0]) => {messages.push(m);},
    emitRecord: async (_stream: string, data: Record<string, unknown>) => {
      read.push(String(data.id)); stored.set(String(data.id), data);
    },
  } as XCollectContext;
  const run = {ctx, ownerId: OWNER, knownSuppressed: 0, viewCaps: {[stream]: cap}, uncleanStreams: new Set(), stop: null};
  const chosen = VIEWS.find((v: {name:string}) => v.name === stream);
  const plan = planStream(ctx, stream, {since:null,until:null},OWNER);
  const outcome = emptyOutcome(stream), seen = new Set();
  for (const [i, ids] of pages.entries()) {
    const parsed = page(ids, stream);
    await takeTimelinePage(run, chosen, plan, outcome, seen,
      {variables: JSON.stringify(stream === "likes" ? {userId:OWNER}: {})},
      {...parsed, bottomCursor: i < pages.length-1 ? "synthetic-next-"+i : null});
    if (outcome.end !== null) break;
  }
  await finishStream(run,stream,plan,[outcome],1);
  const checkpoint=messages.find(m=>m.type==="STATE");
  assert.ok(checkpoint && checkpoint.type==="STATE");
  return {state:{[stream]:checkpoint.cursor},read,end:outcome.end,pages:outcome.pages,messages};
}
const OLD = Array.from({length:10},(_,i)=>String(1990000000000001000n+BigInt(i)));
const NEW = ["1990000000000001100","1990000000000001101"];
const REORDERED = [...OLD.slice(0,3),...NEW,...OLD.slice(3)];
for (const stream of ["likes","bookmarks"] as const) {
  test(`${stream}: three re-liked posts in prior order above two new ones do not conceal either, including across a page`, async()=>{
    const stored=new Map<string,unknown>();
    const first=await walk([OLD],{},stored,stream);
    const changed=await walk([REORDERED.slice(0,2),REORDERED.slice(2,6),REORDERED.slice(6)],first.state,stored,stream);
    assert.deepEqual(changed.read,NEW);
    assert.equal(changed.end,"reached_known");
    assert.equal(stored.size,12);
    const unchanged=await walk([REORDERED.slice(0,3),REORDERED.slice(3,6),REORDERED.slice(6)],changed.state,stored,stream);
    assert.deepEqual(unchanged.read,[]);
    assert.equal(unchanged.pages,2,"at most one extra page of unchanged head");
  });
}
test("a cap before the overlap reports continuation and collects the rest",async()=>{
  const stored=new Map<string,unknown>();
  const first=await walk([OLD],{},stored);
  const changed=[NEW[0]!,OLD[2]!,NEW[1]!,...OLD.filter((_,i)=>i!==2)];
  const pages=[changed.slice(0,2),changed.slice(2,7),changed.slice(7)];
  const partial=await walk(pages,first.state,stored,"likes",1);
  assert.equal(partial.end,"cap_reached");
  assert.ok(partial.messages.some(m=>m.type==="SKIP_RESULT"));
  const second=await walk(pages,partial.state,stored);
  assert.ok(stored.has(NEW[1]!));
  assert.equal(stored.size,12);
  assert.equal(second.read.filter(x=>x===NEW[1]).length,1);
});

test("a missing like does not delete the saved post; a large unchanged list does not need a whole walk", async()=>{
  const stored=new Map<string,unknown>();
  const first=await walk([OLD],{},stored);
  const remaining=OLD.slice(1);
  const second=await walk([remaining.slice(0,5),remaining.slice(5,7),remaining.slice(7)],first.state,stored);
  assert.equal(second.pages,1,"the overlap ends the walk before the remaining pages");
  assert.deepEqual(second.read,[]);
  assert.equal(stored.size,OLD.length);
  assert.ok(stored.has(OLD[0]!));
  assert.ok(!second.messages.some(m=>m.type==="RECORD" && m.op==="delete"));
});

test("a list in which every other saved like is gone still ends soon, and new likes above it arrive", async()=>{
  const stored=new Map<string,unknown>();
  const all=Array.from({length:60},(_,i)=>String(1990000000000002000n+BigInt(i)));
  const first=await walk([all],{},stored);
  const thinned=all.filter((_,i)=>i%2===1);
  const list=[...thinned.slice(0,3),...NEW,...thinned.slice(3)];
  const pages=Array.from({length:7},(_,i)=>list.slice(i*5,i*5+5));
  const second=await walk(pages,first.state,stored);
  assert.deepEqual(second.read,NEW);
  assert.equal(second.end,"reached_known");
  assert.ok(second.pages<=6);
  const third=await walk(pages,second.state,stored);
  assert.deepEqual(third.read,[]);
});

test("eight old likes liked again in their old order do not hide new likes below them", async()=>{
  const stored=new Map<string,unknown>();
  const all=Array.from({length:60},(_,i)=>String(1990000000000003000n+BigInt(i)));
  const first=await walk([all],{},stored);
  const again=all.filter((_,i)=>i%2===1&&i>=33&&i<=47);
  assert.equal(again.length,8);
  const changed=await walk([[...again,...NEW,...all.filter(id=>!again.includes(id))]],first.state,stored);
  assert.deepEqual(changed.read,NEW);
});
