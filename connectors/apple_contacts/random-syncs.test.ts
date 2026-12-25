// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { buildDetailCoverageMessage, consentTimeFieldResolver, type DetailGapStartEntry, type RecordData } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { openFingerprintCursor } from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { collectAddressBook } from "./index.ts";
import type { DiscoveryFetch, DiscoveryFetchResponse } from "./discovery.ts";
import { validateRecord } from "./schemas.ts";

const MANIFEST = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")) as SyncPlan["manifest"];
const BOOK = "https://contacts.example/addressbooks/fixture/card/";
const KEY = BOOK.slice(0, -1);
const id = (uid: string) => KEY + "::" + BOOK + uid + ".vcf";
type Contact = { uid: string; name: string };
type Event = { version: number; uid: string };
type Step = { change?: number | undefined; fault?: "member" | "stop" | "refused" | undefined; selectA?: boolean | undefined; permanent?: boolean | undefined };
function response(body: string, status = 207): DiscoveryFetchResponse {
	return { body: new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode(body)); c.close(); } }), headers: { get: () => null }, status };
}
const envelope = (rows: string[], token?: string) => `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav">${rows.join("")}${token ? "<D:sync-token>" + token + "</D:sync-token>" : ""}</D:multistatus>`;
function block(uid: string, record: Contact | undefined, unavailable: boolean): string {
	const href = BOOK + uid + ".vcf";
	if (unavailable || !record) return `<D:response><D:href>${href}</D:href><D:status>HTTP/1.1 ${unavailable ? "500 Internal Server Error" : "404 Not Found"}</D:status></D:response>`;
	return `<D:response><D:href>${href}</D:href><D:propstat><D:prop><D:getetag>${record.name}</D:getetag><C:address-data>BEGIN:VCARD\r\nVERSION:3.0\r\nUID:${uid}\r\nFN:${record.name}\r\nEND:VCARD\r\n</C:address-data></D:prop></D:propstat></D:response>`;
}
function fakeFetch(source: Map<string, Contact>, events: Event[], version: number, step: Step): DiscoveryFetch {
	let refused = false;
	return async (url, init) => {
		assert.equal(new URL(url).origin, "https://contacts.example");
		assert.equal(init.method, "REPORT");
		const body = init.body ?? "";
		if (body.includes("addressbook-multiget")) {
			const requested = [...body.matchAll(/<D:href>([^<]+)<\/D:href>/g)].map((m) => m[1]!.split("/").pop()!.replace(/\.vcf$/, ""));
			return response(envelope(requested.map(uid => block(uid, source.get(uid), false))));
		}
		assert.match(body, /sync-collection/);
		const prior = /<D:sync-token>(.*?)<\/D:sync-token>/.exec(body)?.[1] ?? "";
		if (prior && step.fault === "refused" && !refused) { refused = true; return response("", 507); }
		const from = prior ? Number(prior.slice(1)) : -1;
		const ids = prior ? [...new Set(events.filter(e => e.version > from).map(e => e.uid))] : [...source.keys()];
		const unavailable = step.fault === "member" || step.permanent;
		return response(envelope(ids.map(uid => block(uid, source.get(uid), Boolean(unavailable && uid === "b"))), "t" + version));
	};
}
function random(seed: number) {
	let state = seed >>> 0;
	return (n: number) => {state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state % n;};
}
async function journey(host: Host, steps: Step[]) {
	const initial = ["a","b","c"];
	const source = new Map(initial.map(uid => [uid, { uid, name: "Fixture " + uid }]));
	const events: Event[] = initial.map(uid => ({ version: 1, uid }));
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	const stored = new Map<string, RecordData>();
	for (let i=0; i<steps.length; i++) {
		const step = steps[i]!;
		const version = i + 1;
		if (step.change !== undefined) {
			const n = step.change;
			for (const uid of ["a", "b", "new" + n, "late" + n]) {
				source.set(uid, { uid, name: "Fixture " + uid + " revision " + n });
				events.push({ version, uid });
			}
			// Explicit deletion then same-vCard restoration; not a guessed absence.
			if (n === 1) { source.delete("c"); events.push({version, uid:"c"}); }
			if (n === 2) { source.set("c", { uid:"c", name:"Fixture c" }); events.push({version, uid:"c"}); }
		}
		let emits = 0;
		const run = await runOnce({
			host, manifest: MANIFEST, streams: [{name:"contacts", ...(step.selectA ? {resources:[id("a")]} : {})}],
			validateRecord, isTombstone: (_stream,data) => data.deleted === true,
			timeRangeFieldFor: consentTimeFieldResolver("apple_contacts"),
			collect: async ctx => {
				const result = await collectAddressBook({
					authHeader:"Basic synthetic-fixture", book:{url:BOOK}, bookCursor:openFingerprintCursor({}),
					collectionMode:ctx.collectionMode, emit:ctx.emit,
					emitRecord:async (stream,data) => {if(step.fault==="stop" && ++emits===2) throw new Error("synthetic stop"); await ctx.emitRecord(stream,data);},
					isRecordSelected:ctx.isRecordSelected, fetchImpl:fakeFetch(source,events,version,step),
					newState:structuredClone(ctx.state), progress:ctx.progress, requested:ctx.requested,
					state:ctx.state, trustedOrigins:["https://contacts.example"],
				});
				if(result.contactsBoundaryEstablished) await ctx.emit(buildDetailCoverageMessage({
					stream:"contacts", stateStream:"contacts", requiredKeys:[], hydratedKeys:[],
					considered:result.contactsConsidered, covered:result.contactsCovered,
				}));
			},
		}, kept);
		if (step.permanent) {
			assert.ok(run.messages.some(m => m.type === "RECORD" && m.stream === "contacts" && String(m.key) === id("a")), "healthy changed contact emitted beside unreadable one");
		}
		if (step.selectA) {
			assert.ok(run.messages.filter(m => m.type === "RECORD" && m.stream === "contacts").every(m => m.type === "RECORD" && String(m.key) === id("a")), "only selected resource may emit");
		}
		const decision = host.decide(run);
		if (decision.rows && decision.replaced.includes("contacts")) stored.clear();
		for (const message of run.messages) {
			if(message.type==="RECORD" && message.stream==="contacts" && decision.rows) {
				const key=String(message.key);
				if(message.op==="delete") stored.delete(key); else stored.set(key,message.data);
			}
			if(message.type==="STATE" && decision.positions.includes(message.stream)) kept.positions[message.stream]=message.cursor;
		}
	}
	const retainsDeleted = !host.carriesDeletions && !source.has("c");
	assert.equal(stored.size,source.size + (retainsDeleted ? 1 : 0),"final unique current contacts, with phone retention");
	if (retainsDeleted) assert.equal(stored.get(id("c"))?.display_name,"Fixture c");
	for(const [uid,contact] of source) assert.equal(stored.get(id(uid))?.display_name,contact.name,"latest contact " + uid);
}
function stepsFor(seed:number):Step[] {
	const rng=random(seed), faults=["member","stop","refused"] as const;
	const offset=rng(3);
	return [{}, ...Array.from({length:3},(_,i)=>({change:i+1,fault:faults[(i+offset)%3],...(rng(2)?{selectA:true}:{})})), {}, {}];
}
async function shortest(host:Host,steps:Step[]) {
	const prefix=steps.slice(1,-2);
	for(const subset of Array.from({length:1<<prefix.length},(_,bits)=>prefix.filter((_,i)=>bits&(1<<i))).sort((a,b)=>a.length-b.length)) {
		const trial=[{},...subset,{},{}];
		try{await journey(host,trial);}catch{return trial;}
	}
	return steps;
}
test("scoped contact delta must not skip a previously unselected edit on widening",async()=>{
	for(const host of HOSTS) await journey(host,[{}, {change:0,selectA:true},{},{},{}]);
});
test("an unselected explicit deletion remains owed until a wider grant",async()=>{
	for(const host of HOSTS) await journey(host,[{}, {change:1,selectA:true},{},{},{}]);
});
test("persistent unreadable member does not hide healthy changes; later repair converges",async()=>{
	for(const host of HOSTS) await journey(host,[{}, {change:0,permanent:true},{change:1,permanent:true},{change:2},{},{}]);
});
test("200 seeded fixture-only CardDAV sync journeys (no date scopes are supported)",{timeout: 60_000},async()=>{
	for(let i=0;i<200;i++) {
		const seed=0x434400+i,host=HOSTS[i%HOSTS.length]!,steps=stepsFor(seed);
		try{await journey(host,steps);}catch(error){assert.fail(`seed ${seed} ${host.name}: ${String(error)}; shortest ${JSON.stringify(await shortest(host,steps))}`);}
	}
});
