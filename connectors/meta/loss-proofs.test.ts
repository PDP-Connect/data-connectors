// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type { Frame, Page } from "playwright";
import type { BrowserCollectContext, RecordData } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { makeRecordingEmit, savedPosition } from "../../packages/polyfill-connectors/src/test-harness.ts";
import { collectAllStreams, fetchAllFollowing } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const FAST_CLOCK = { sleep: async (): Promise<void> => undefined };
const FAST_ADS_CLOCK = { now: () => 0, sleep: async (): Promise<void> => undefined };

// Instagram uses "" for an unset picture on other surfaces this connector
// reads (web_info, facepile likers). One followed account with no picture
// must not stop the walk before the pages behind it, on every sync.
test("a followed account with an empty picture does not block the rest of the list", async () => {
	const pages = new Map<string, unknown>([
		[
			"",
			{
				status: 200,
				json: {
					status: "ok",
					users: [
						{ pk: "1", username: "first", profile_pic_url: "https://example.com/1.jpg" },
						{ pk: "2", username: "no-picture", profile_pic_url: "" },
					],
					has_more: true,
					next_max_id: "next",
				},
			},
		],
		[
			"next",
			{
				status: 200,
				json: {
					status: "ok",
					users: [{ pk: "3", username: "tail", profile_pic_url: "https://example.com/3.jpg" }],
					has_more: false,
					next_max_id: null,
				},
			},
		],
	]);
	const page = {
		url: () => "https://www.instagram.com/testuser/",
		evaluate: async (_fn: unknown, arg?: { path?: string }) => {
			const maxId = new URLSearchParams((arg?.path ?? "").split("?")[1]).get("max_id") ?? "";
			return pages.get(maxId);
		},
	} as unknown as Page;
	const result = await fetchAllFollowing(page, "u1", null, undefined, async () => undefined, "testuser");
	assert.equal(result.sourceEnd, true);
	assert.deepEqual(
		result.users.map((user) => user.username),
		["first", "no-picture", "tail"],
	);
});

/** Same invented profile-page capture as the original proof, no browser or
 * real request. Pass complete source counts (including zero), or a miss. */
async function ordinarySync(captureCount:number|null,state:Record<string,unknown>,stream="profile",followingPages?:Map<string,unknown>) {
	const harness = makeRecordingEmit(validateRecord);
	const responseListeners = new Set<(response: unknown) => void>();
	let page: Partial<Page>;
	const mainFrame = { page: () => page as Page, url: () => "https://www.instagram.com/testuser/" };
	page = {
		url: () => "https://www.instagram.com/testuser/",
		mainFrame: () => mainFrame as Frame,
		goto: () => {
			if (captureCount!==null) {
				for (const listener of responseListeners) {
					listener({
						url: () => "https://www.instagram.com/api/graphql",
						status: () => 200,
						request: () => ({
							method: () => "POST",
							postData: () => "PolarisProfilePageContentQuery",
						}),
						json: async () => ({
							data: {
								user: {
									id: "u1",
									username: "testuser",
									follower_count: captureCount,
									following_count: followingPages ? 3 : 5,
									media_count: 3,
									is_verified: true,
								},
							},
						}),
					});
				}
			}
			return Promise.resolve(null);
		},
		waitForResponse: () => Promise.reject(new Error("no response")),
		waitForFunction: () => Promise.reject(new Error("no control")),
		on: ((event: string, listener: (value: unknown) => void) => {
			if (event === "response") responseListeners.add(listener);
			return page as Page;
		}) as Page["on"],
		off: ((event: string, listener: (value: unknown) => void) => {
			if (event === "response") responseListeners.delete(listener);
			return page as Page;
		}) as Page["off"],
		evaluate: ((fn: unknown,arg?:{path?:string}) => {
			if(arg?.path?.includes("/following/")) {
				const cursor=new URLSearchParams(arg.path.split("?")[1]).get("max_id")??"";
				return Promise.resolve(followingPages?.get(cursor));
			}
			return Promise.resolve(String(fn).includes("PolarisViewer")
				? {id:"u1",username:"testuser",biography:"fictional bio"}:false);
		}) as Page["evaluate"],
	};
	const ctx: BrowserCollectContext = {
		assist: async () => {
			throw new Error("unused assistance");
		},
		capture: null,
		completeAssistance: async () => undefined,
		context: {} as BrowserCollectContext["context"],
		credentials: {},
		detailGaps: [],
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		emittedAt: "2026-09-22T12:00:00.000Z",
		page: page as Page,
		progress: async () => undefined,
		reportStreamFailure: async (stream, message, options) => {
			await harness.emit({
				type: "SKIP_RESULT",
				stream,
				reason: "stream_collection_failed",
				message,
				recovery_hint: { action: "retry_by_runtime", retryable: true },
				...(options?.diagnostics === undefined ? {} : { diagnostics: options.diagnostics }),
			});
		},
		requestDetailGapPage: async () => [],
		requested: new Map([[stream,{name:stream}]]),
		scope: { streams: [] },
		sendInteraction: async () => {
			throw new Error("unused interaction");
		},
		state,
	} as BrowserCollectContext;
	await collectAllStreams(ctx, async () => undefined, FAST_CLOCK, FAST_ADS_CLOCK, FAST_CLOCK);
	return harness;
}

test("a missed profile capture does not replace the stored profile with nulls, but real zero arrives", async()=>{
	const stored=new Map<string,RecordData>();
	// A cursor from the present version has no enrichment observation marker.
	let state:Record<string,unknown>={profile:{}};
	let marker:unknown;
	for(const [count,expectedEmits,expectedCount] of [[null,1,null],[10,1,10],[null,0,10],[null,0,10],[0,1,0]] as const) {
		const harness=await ordinarySync(count,state);
		state={profile:savedPosition(harness.protocolMessages,"profile",state.profile)};
		const rows=harness.emitted.filter(record=>record.stream==="profile");
		assert.equal(rows.length,expectedEmits);
		for(const record of rows) stored.set(String(record.data.id),record.data);
		assert.equal(stored.get("u1")?.follower_count,expectedCount);
		if(count===null) {
			assert.ok(harness.protocolMessages.some(message=>message.type==="SKIP_RESULT"&&message.stream==="profile"&&message.reason==="inventory_not_proven_complete"));
			assert.equal((state.profile as {enrichment_seen?:unknown})?.enrichment_seen,marker);
		} else {
			const current=(state.profile as {enrichment_seen?:unknown})?.enrichment_seen;
			assert.match(String(current),/^[a-f0-9]{64}$/);
			if(marker!==undefined) assert.equal(current,marker,"one stable observation marker, no profile contents");
			marker=current;
			assert.equal(stored.get("u1")?.is_verified,true);
			assert.deepEqual(Object.keys(state.profile as object),["enrichment_seen"]);
		}
	}
});

test("a single malformed following row on the first, middle or last page leaves every readable row and reports its gap",async()=>{
	for(const badPage of [0,1,2]){
		const pages=new Map<string,unknown>();
		const heads=["","second","third"];
		for(const [i,head] of heads.entries()){
			const users:unknown[]=[{pk:String(i+1),username:"readable-"+i,profile_pic_url:""}];
			if(i===badPage) users.push({pk:"unreadable",profile_pic_url:"https://example.invalid/no-username"});
			pages.set(head,{status:200,json:{status:"ok",owner:{id:"u1",username:"testuser"},users,has_more:i<2,next_max_id:heads[i+1]??null}});
		}
		const page={url:()=>"https://www.instagram.com/testuser/",evaluate:async(_fn:unknown,arg:{path?:string})=>pages.get(new URLSearchParams((arg?.path??"").split("?")[1]).get("max_id")??"")} as unknown as Page;
		const walk=await fetchAllFollowing(page,"u1",null,undefined,async()=>undefined,"testuser");
		assert.equal(walk.sourceEnd,true);
		assert.equal(walk.unreadableRows,1);
		assert.deepEqual(walk.users.map(user=>user.username),["readable-0","readable-1","readable-2"]);
		// The observed total equals the readable rows. It cannot excuse an
		// explicitly unreadable row or produce a whole/complete checkpoint.
		const harness=await ordinarySync(10,{},"following",pages);
		assert.deepEqual(harness.emitted.map(record=>record.data.username),["readable-0","readable-1","readable-2"]);
		assert.ok(harness.emitted.every(record=>record.data.profile_pic_url===null));
		const skip=harness.protocolMessages.find(message=>message.type==="SKIP_RESULT"&&message.stream==="following");
		assert.ok(skip?.type==="SKIP_RESULT"); assert.equal(skip.reason,"inventory_not_proven_complete");
		assert.equal((skip.diagnostics as {enumeration?:{unreadable_rows?:number}}|undefined)?.enumeration?.unreadable_rows,1);
		assert.ok(!harness.protocolMessages.some(message=>(message.type==="STATE"||message.type==="DETAIL_COVERAGE")&&message.stream==="following"));
		// Another ordinary run starts from the same head, and still gets the
		// entire readable suffix; a repaired row joins it.
		const pageWithGap=pages.get(heads[badPage]!) as {json:{users:unknown[]}};
		pageWithGap.json.users[1]={pk:"repaired",username:"repaired",profile_pic_url:""};
		const next=await ordinarySync(10,{},"following",pages);
		assert.equal(next.emitted.length,4);
		assert.ok(next.emitted.some(record=>record.data.username==="repaired"));
	}
});

test("a familiar following head does not hide a new entry before the old cursor", async () => {
	const page = (id: string, next: string | null) => ({
		status: 200,
		json: {
			status: "ok", owner: { id: "u1", username: "testuser" },
			users: [{ pk: id, username: id }], has_more: next !== null, next_max_id: next,
		},
	});
	const pages = new Map([
		["", page("first", "middle")],
		["middle", page("added", "tail")],
		["tail", page("last", null)],
	]);
	const run = await ordinarySync(3, {
		following: { resume_cursor: "tail", head_ids: ["first"] },
	}, "following", pages);
	assert.deepEqual(run.emitted.map((row) => row.data.id), ["first", "added", "last"]);
});
