// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	consentTimeFieldResolver, type DetailGapStartEntry, type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { assertLeftOut } from "../_conformance/host-model/left-out.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { assertPlaceMoves } from "../_conformance/host-model/moves-on.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { collectTikTok, type TikTokPage } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const MANIFEST = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")) as SyncPlan["manifest"];
const ACCOUNT = { data: { user_id_str: "100001", sec_user_id: "fictional-account", username: "fixture", screen_name: "Fictional" } };
const A = "800001", B = "800002";
const STREAMS = ["likes", "favorites", "following", "followers", "videos", "collection_items"] as const;
type Stream = typeof STREAMS[number];
type Row = { id: number; day: number; text: string; collection: string };
type Step = { mutation?: number | undefined; fault?: "page" | "row" | "stop" | undefined; since?: string | undefined; until?: string | undefined; pages?: number | undefined; remove?: boolean | undefined };
const DAY = 86_400;
const start = Date.UTC(2026, 0, 1, 12) / 1000;
const seconds = (i: number) => start + i * DAY;
const date = (i: number) => new Date(seconds(i) * 1000).toISOString();
const ok = (json: unknown) => ({ kind: "response", status: 200, html: false, empty: false, json, signed: true, transport: "fetch", retryAfterSeconds: null });
const isUser = (stream: Stream) => stream === "following" || stream === "followers";
const key = (stream: Stream, row: Row) => stream === "collection_items" ? row.collection + ":" + row.id : String(row.id);
const raw = (row: Row) => ({ id: String(row.id), createTime: seconds(row.day), desc: row.text,
	author: { id: ACCOUNT.data.user_id_str, uniqueId: ACCOUNT.data.username, nickname: "Fictional" } });
const REQUEST = /session\.get\(("[^"]+"), (\{.*?\}), \d+\)/s;

function random(seed: number) {
	let state = seed >>> 0;
	return (n: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return (state >>> 8) % n;
	};
}

/** Entirely invented metadata; no fixture account, posts, sounds or network. */
function fakePage(source: Row[], stream: Stream, step: Step): TikTokPage {
	let missed = false;
	const path = isUser(stream) ? "/api/user/list/" :
		stream === "likes" ? "/api/favorite/item_list/" :
		stream === "favorites" ? "/api/user/collect/item_list/" :
		stream === "videos" ? "/api/post/item_list/" : "/api/collection/item_list/";
	return {
		goto: async () => null,
		evaluate: async script => {
			const match = REQUEST.exec(script);
			if (!match?.[1] || !match[2]) return { client: true, transport: null, copied: { "/api/collection/item_list/": true } };
			const route = JSON.parse(match[1]) as string;
			const params = JSON.parse(match[2]) as Record<string, string>;
			if (route === "/passport/account/info/v2/") return ok(ACCOUNT);
			if (route === "/api/user/collection_list/") return ok({ total: 2, hasMore: false,
				collectionList: [A, B].map(c => ({ collectionId: c, name: "Fictional " + c, userName: "fixture", total: String(source.filter(r => r.collection === c).length) })) });
			assert.equal(route, path);
			const rows = source.filter(r => stream !== "collection_items" || r.collection === params.collectionId)
				.sort((a, b) => b.day - a.day || b.id - a.id);
			const token = isUser(stream) ? params.minCursor : params.cursor;
			const position = !token || token === "0" ? 0 : rows.findIndex(r => String(r.id) === token) + 1;
			if (token && token !== "0" && position === 0)
				return ok({ statusCode: 17 }); // fictional stale token, never sent anywhere
			if (step.fault === "page" && !missed && (stream === "collection_items" ? params.collectionId === A : position > 0)) {
				missed = true;
				return { ...ok({}), status: 503 };
			}
			const part = rows.slice(position, position + 2);
			const more = position + part.length < rows.length;
			const next = part.at(-1)?.id ?? 0;
			const invalid = step.fault === "row" && !missed && part.length > 0;
			if (invalid) missed = true;
			if (isUser(stream)) return ok({
				total: rows.length, hasMore: more, minCursor: next,
				userList: part.map((r, i) => invalid && i === 0 ? { user: {} } : { user: { id: String(r.id), uniqueId: "fixture" + r.id, nickname: r.text } }),
			});
			return ok({
				total: rows.length, hasMore: more, cursor: String(next),
				itemList: part.map((r, i) => invalid && i === 0 ? { id: String(r.id) } : raw(r)),
			});
		},
	};
}

async function journey(host: Host, stream: Stream, steps: readonly Step[]) {
	const source = Array.from({ length: 8 }, (_, i) => ({ id: 201000 + i, day: i, text: "Fictional " + i, collection: i < 5 ? A : B }));
	const retained = new Map<string, Row>();
	const stored = new Map<string, RecordData>();
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	for (const step of steps) {
		const n = step.mutation;
		if (n !== undefined) {
			source.push({ id: 202000 + n, day: 20 + n, text: "New " + n, collection: A },
				{ id: 203000 + n, day: 1, text: "Late " + n, collection: B });
			const changed = source[n % source.length]!;
			changed.text = "Edited " + n;
		}
		if (step.remove) {
			// Absence is not a source deletion claim: retain a positively
			// observed item, not one we merely assume the host had seen.
			const i = source.findIndex(row => stored.has(key(stream, row)));
			if (i >= 0) {
				const [row] = source.splice(i, 1);
				retained.set(key(stream, row!), { ...row! });
			}
		}
		const scope = stream === "videos" && (step.since || step.until) ? { time_range: {
			...(step.since ? { since: step.since } : {}),
			...(step.until ? { until: step.until } : {}),
		} } : {};
		const page = fakePage(source, stream, step);
		let emitted = 0;
		const run = await runOnce({
			host, manifest: MANIFEST,
			streams: stream === "collection_items" ? ["favorite_collections", "collection_items"] : [{ name: stream, ...scope }],
			validateRecord, timeRangeFieldFor: consentTimeFieldResolver("tiktok"),
			collect: ctx => collectTikTok({
				...ctx, page,
				emitRecord: async (s, data, options) => {
					if (step.fault === "stop" && ++emitted === 3) throw new Error("synthetic stop");
					await ctx.emitRecord(s, data, options);
				},
			}, { delay: async () => undefined, random: () => 0, maxPages: step.pages ?? 50 }),
		}, kept);
		const decision = host.decide(run);
		if (decision.rows && decision.replaced.includes(stream)) stored.clear();
		const seen = new Set<string>();
		for (const m of run.messages) {
			if (m.type === "RECORD" && m.stream === stream && decision.rows) {
				const id = String(m.key);
				assert.ok(!seen.has(id), "duplicate in one sync: " + id);
				seen.add(id);
				if (m.op === "delete") stored.delete(id);
				else stored.set(id, m.data);
			}
			if (m.type === "STATE" && decision.positions.includes(m.stream)) kept.positions[m.stream] = m.cursor;
			if (m.type === "DETAIL_GAP_RECOVERED") kept.gaps.delete(m.gap_id);
			if (m.type === "DETAIL_GAP" && (m.retryable as boolean | undefined) !== false) {
				const id = JSON.stringify([m.stream, m.record_key]);
				kept.gaps.set(id, { ...m, gap_id: id } as DetailGapStartEntry);
			}
		}
	}
	assert.equal(stored.size, source.length + retained.size, "one record per source key and observed absent key");
	for (const row of source) {
		const got = stored.get(key(stream, row));
		assert.ok(got, "missing " + key(stream, row));
		// Captions/nicknames are source-visible corrections; no claims about
		// an edit the provider never returns or a liked video's music/content.
		assert.equal(isUser(stream) ? got.nickname : got.caption, row.text, "newest visible " + row.id);
	}
	for (const id of retained.keys()) assert.ok(stored.has(id), "absence is not a deletion: " + id);
}

const SETTLE: readonly Step[] = [{}, {}, {}];

function stepsFor(seed: number): Step[] {
	const rng = random(seed);
	const faults: NonNullable<Step["fault"]>[] = ["page", "row", "stop"];
	const steps: Step[] = [{ pages: 2 }];
	for (let n = 1; n <= 3; n++) {
		const kind = rng(4);
		steps.push({ mutation: n, fault: faults.splice(rng(faults.length), 1)[0]!,
			pages: 2 + rng(3), remove: n === 2,
			...(kind & 1 ? { since: date(rng(4)) } : {}),
			...(kind & 2 ? { until: date(5 + rng(8)) } : {}),
		});
	}
	// Two more syncs for a read that a date limit narrowed: it ends first, and
	// then the whole list is read again.
	return [...steps, ...SETTLE];
}
async function shortest(host: Host, stream: Stream, steps: Step[]) {
	const prefix = steps.slice(0, -SETTLE.length);
	const subsets = Array.from({ length: 1 << prefix.length }, (_, bits) =>
		prefix.filter((_, i) => bits & (1 << i)),
	).sort((a, b) => a.length - b.length);
	for (const subset of subsets) {
		const trial = [...subset, ...SETTLE];
		try { await journey(host, stream, trial); } catch { return trial; }
	}
	return steps;
}
test("216 seeded TikTok limited, changing, partial multi-sync journeys", { timeout: 60_000 }, async () => {
	for (let i = 0; i < 216; i++) {
		const seed = 0x33be00 + i;
		const stream = STREAMS[i % STREAMS.length]!;
		const host = HOSTS[Math.floor(i / STREAMS.length) % HOSTS.length]!;
		const steps = stepsFor(seed);
		try { await journey(host, stream, steps); } catch (error) {
			const minimal = await shortest(host, stream, steps);
			assert.fail(`seed ${seed} ${host.name} ${stream}: ${String(error)}; shortest failing series ${JSON.stringify(minimal)}`);
		}
	}
});
for (const host of HOSTS) {
	test(`collection fails beside a healthy sibling, then both settle on ${host.name}`, async () => {
		await journey(host, "collection_items", [{}, { mutation: 1, fault: "page" }, {}, {}]);
	});
}

// Synthetic page-budget accounting only: never execute page scripts or
// contact any source. Existing provider and per-run caps remain unchanged.
for (const host of HOSTS.filter(candidate => candidate.name !== "desktop")) {
	test(`a capped local fixture reserves a third of the existing pages for old debt on ${host.name}`, async () => {
		const source = Array.from({ length: 40 }, (_, i) => ({ id: 901000 + i, day: i, text: "Fictional old " + i, collection: A }));
		const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
		const stored = new Set<string>();
		const sync = async (resources?: string[]) => {
			const run = await runOnce({
				host, manifest: MANIFEST,
				streams: [{ name: "likes", ...(resources ? { resources } : {}) }],
				validateRecord, timeRangeFieldFor: consentTimeFieldResolver("tiktok"),
				collect: ctx => collectTikTok({ ...ctx, page: fakePage(source, "likes", {}) },
					{ delay: async () => undefined, random: () => 0, maxPages: 6 }),
			}, kept);
			const decision = host.decide(run);
			const accepted = new Set<string>();
			for (const message of run.messages) {
				if (message.type === "RECORD" && message.stream === "likes" && decision.rows) {
					accepted.add(String(message.key));
					stored.add(String(message.key));
				}
				if (message.type === "STATE" && decision.positions.includes(message.stream))
					kept.positions[message.stream] = message.cursor;
			}
			return accepted;
		};
		await sync();
		const oldBefore = new Set(stored);
		assert.equal(oldBefore.size, 12);
		const before = structuredClone(kept.positions.likes);
		assert.ok(before, "host retained the bounded position");
		await sync([String(source.at(-1)!.id)]);
		assert.deepEqual(kept.positions.likes, before, "chosen items cannot erase the shared position");
		for (let i=0; i<16; i++) source.push({ id: 902000+i, day: 60+i, text: "Fictional new " + i, collection: A });
		const added = await sync();
		const additionalOld = [...added].filter(id => id.startsWith("901") && !oldBefore.has(id));
		assert.ok(additionalOld.length >= 4, "two of six existing fixture pages retire old debt even while the head is capped");
		let followups = 0;
		while ((kept.positions.likes as { resume?: unknown } | undefined)?.resume && followups < 8) {
			await sync();
			followups++;
		}
		assert.ok(!(kept.positions.likes as { resume?: unknown } | undefined)?.resume, "fixture reaches the end within eight more bounded syncs");
		assert.equal(stored.size, source.length);
		for (const row of source) assert.ok(stored.has(String(row.id)));
		assert.equal(followups, 3, "fixture reaches its end after three additional bounded syncs");
	});
}

// Long lists: more rows than a few syncs read, with saved places TikTok refuses.
type Place = { cursor: string; headResume?: { cursor: string } };
type LongStream = Exclude<Stream, "collection_items">;
const LONG = ["likes", "favorites", "videos", "following", "followers"] as const;
const LIVE_HOSTS = HOSTS.filter(host => host.name !== "desktop"); // the desktop app keeps no place of a list cut short
const placeOf = (positions: Record<string, unknown>, stream: LongStream) =>
	(positions[stream] as { resume?: Place } | undefined)?.resume;

/** A list whose cursor is a point in time: it stays good when its row is removed. */
function longPage(ids: number[], stream: LongStream, refused: ReadonlySet<string>, broken: ReadonlyMap<number, "shape" | "text">, { emptyEnd = false, refusal = "error" as "empty" | "error" } = {}): TikTokPage {
	/** Places given out in this sync. TikTok knows them, also when it forgot them before. */
	const fresh = new Set<string>();
	return {
		goto: async () => null,
		evaluate: async script => {
			const match = REQUEST.exec(script);
			if (!match?.[1] || !match[2]) return { client: true, transport: null, copied: {} };
			if (JSON.parse(match[1]) === "/passport/account/info/v2/") return ok(ACCOUNT);
			const params = JSON.parse(match[2]) as Record<string, string>;
			const token = (isUser(stream) ? params.minCursor : params.cursor) ?? "0";
			if (refused.has(token) && !(refusal === "empty" && fresh.has(token))) return ok(refusal === "error" ? { statusCode: 17 } :
				{ total: ids.length, hasMore: false, minCursor: 0, cursor: "0", userList: [], itemList: [] });
			const rows = token === "0" ? ids : ids.filter(id => id < Number(token));
			const part = rows.slice(0, 2);
			const next = part.at(-1) ?? 0;
			fresh.add(String(next));
			const answer = { total: ids.length, hasMore: rows.length > (emptyEnd ? 0 : part.length) };
			return ok(isUser(stream)
				? { ...answer, minCursor: next, userList: part.map(id => broken.get(id) === "shape" ? { user: {} } :
					({ user: { id: String(id), uniqueId: `fixture${id}`, nickname: broken.has(id) ? "bad\u0000text" : "Fictional" } })) }
				: { ...answer, cursor: String(next), itemList: part.map(id => broken.get(id) === "shape" ? { id: String(id) } :
					raw({ id, day: id - 900_000, text: broken.has(id) ? "bad\u0000text" : "Fictional", collection: A })) });
		},
	};
}

function longList(host: Host, stream: LongStream, length: number, maxPages: number) {
	let newest = 900_000 + length;
	const list = {
		/** Newest first; a higher id is newer, and no id comes back. */
		ids: Array.from({ length }, (_, i) => 900_000 + length - i),
		refused: new Set<string>(),
		/** How TikTok refuses a place, and whether a list ends with an empty page. */
		answers: { emptyEnd: false, refusal: "error" as "empty" | "error" },
		broken: new Map<number, "shape" | "text">(),
		stored: new Set<string>(),
		kept: { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() },
		place: () => placeOf(list.kept.positions, stream),
		/** The entries that the saved place calls missing. */
		owed: () => (list.kept.positions[stream] as { place?: { owed?: string[] } } | undefined)?.place?.owed ?? [],
		add(count: number) {
			for (let i = 0; i < count; i++) list.ids.unshift(++newest);
		},
		missing: () => list.ids.filter(id => !list.stored.has(String(id))),
		async sync() {
			const run = await runOnce({
				host, manifest: MANIFEST, streams: [{ name: stream }], validateRecord,
				timeRangeFieldFor: consentTimeFieldResolver("tiktok"),
				collect: ctx => collectTikTok({ ...ctx, page: longPage(list.ids, stream, list.refused, list.broken, list.answers) },
					{ delay: async () => undefined, random: () => 0, maxPages }),
			}, list.kept);
			const decision = host.decide(run);
			for (const m of run.messages) {
				if (m.type === "RECORD" && decision.rows) list.stored.add(String(m.key));
				if (m.type === "STATE" && decision.positions.includes(m.stream)) list.kept.positions[m.stream] = m.cursor;
			}
			if (decision.complete.includes(stream))
				assert.deepEqual(list.missing(), [], "called complete with unread rows");
			return run;
		},
		/** Syncs until the list is read to its end: only broken entries are missing. */
		async finish(limit: number) {
			let syncs = 0;
			do {
				await list.sync();
				syncs++;
			} while (list.place() && syncs < limit);
			assert.equal(list.place(), undefined, `no end after ${limit} syncs`);
			const unread = list.missing();
			assert.deepEqual(unread.filter((id) => !list.broken.has(id)), []);
			const owed = list.owed();
			for (const id of unread) assert.ok(owed.includes(String(id)) || list.broken.get(id) === "shape", `${id} was skipped and not noted`);
			// One that was noted and then removed from the list stays noted until
			// the next whole read.
			const listed = owed.filter((id) => list.ids.includes(Number(id)));
			assert.ok(listed.every((id) => unread.includes(Number(id))));
		},
	};
	return list;
}

test("300 seeded long lists with removed top rows, broken entries and refused places are read to the end", { timeout: 60_000 }, async () => {
	for (const host of LIVE_HOSTS) for (const stream of LONG) for (let i = 0; i < 30; i++) {
		const rng = random(0x71c70c + i * 10 + LONG.indexOf(stream) * 2 + LIVE_HOSTS.indexOf(host));
		const list = longList(host, stream, 30 + rng(50), 3 + rng(5));
		// Drawn apart, so that the series stay the same.
		const how = random(i + 7);
		list.answers = { emptyEnd: how(2) === 1, refusal: how(2) ? "empty" : "error" };
		const done: string[] = [JSON.stringify(list.answers)];
		try {
			await list.sync();
			for (let n = 0; n < 5; n++) {
				const place = list.place();
				const top = rng(12), gone = rng(3) * 2, refuse = rng(4);
				list.ids.splice(0, gone);
				list.add(top);
				// Never readable from here on, wherever it is: read before, or not yet.
				if (rng(2)) {
					const id = list.ids[rng(list.ids.length)]!;
					if (!list.stored.has(String(id))) list.broken.set(id, rng(2) ? "shape" : "text");
				}
				if (refuse & 1 && place) list.refused.add(place.cursor);
				if (refuse & 2 && place?.headResume) list.refused.add(place.headResume.cursor);
				done.push(`-${gone} +${top} refuse ${refuse}`);
				await list.sync();
				// Too old to go on from, but good again when a walk gets it anew.
				list.refused.clear();
			}
			await list.finish(60);
			// Once they can be read, the next whole read brings them.
			list.broken.clear();
			await list.finish(60);
		} catch (error) {
			assert.fail(`series ${i} ${host.name} ${stream} [${done.join(", ")}]: ${String(error)}`);
		}
	}
});

for (const host of LIVE_HOSTS) for (const stream of ["likes", "followers"] as const) {
	test(`${stream}: the newest part passes the old place when the known top rows are gone, ${host.name}`, async () => {
		const list = longList(host, stream, 80, 6);
		await list.sync();
		list.ids.splice(0, 2);
		await list.finish(12);
	});
	test(`${stream}: a refused place in the newest part is read again from the top, ${host.name}`, async () => {
		const list = longList(host, stream, 40, 6);
		await list.sync();
		list.add(16);
		await list.sync();
		const refused = list.place()?.headResume?.cursor;
		assert.ok(refused, "the newest part has its own place");
		list.refused.add(refused);
		list.add(1);
		const run = await list.sync();
		assert.equal(run.done.status, "succeeded");
		assert.notEqual(list.place()?.headResume?.cursor, refused);
		await list.finish(12);
	});
	for (const part of ["newest", "old"] as const)
		test(`${stream}: nothing at the saved place in the ${part} part is not the end of the list, ${host.name}`, async () => {
			const list = longList(host, stream, 60, 6);
			list.answers.refusal = "empty";
			await list.sync();
			list.add(16);
			await list.sync();
			const before = list.place();
			const refused = part === "newest" ? before?.headResume?.cursor : before?.cursor;
			assert.ok(refused);
			list.refused.add(refused);
			const run = await list.sync();
			assert.equal(run.done.status, "succeeded");
			assert.ok(list.place(), "the rest is still to come");
			list.refused.clear();
			await list.finish(20);
		});
	test(`${stream}: a list ends, also when a sync stops just before its empty last page, ${host.name}`, async () => {
		for (let length = 2; length <= 60; length += 2) for (const pages of [3, 4, 6]) {
			const list = longList(host, stream, length, pages);
			list.answers.emptyEnd = true;
			await list.finish(40);
		}
	});
	test(`${stream}: a list ends when all below the saved place was removed, ${host.name}`, async () => {
		for (const emptyEnd of [true, false]) {
			const list = longList(host, stream, 60, 6);
			list.answers.emptyEnd = emptyEnd;
			await list.sync();
			await list.sync();
			const place = Number(list.place()?.cursor);
			list.ids = list.ids.filter((id) => id >= place);
			await list.finish(20);
		}
	});
	for (const part of ["newest", "old"] as const) for (const kind of ["shape", "text"] as const) {
		test(`${stream}: an entry that always has bad ${kind} in the ${part} part is told, and the list goes on, ${host.name}`, async () => {
			const list = longList(host, stream, 40, 6);
			await list.sync();
			list.add(16);
			await list.sync();
			const before = structuredClone(list.place());
			const cursor = part === "newest" ? before?.headResume?.cursor : before?.cursor;
			assert.ok(cursor);
			list.broken.set(Number(cursor) - 1, kind);
			const run = await list.sync();
			assert.equal(run.done.status, "succeeded");
			assert.notDeepEqual(list.place(), before);
			assert.equal(list.owed().length, 1);
			assert.ok(run.messages.some((m) => "message" in m && String(m.message).includes("could not be read")));
			await list.finish(12);
			assert.deepEqual(list.missing(), [Number(cursor) - 1]);
			list.broken.clear();
			await list.finish(12);
			assert.deepEqual(list.missing(), []);
		});
	}
}

// Several collections, some longer than one sync reads. TikTok pages them by
// offset. What goes wrong in one of them must not cost another its place.
type CollectionFault = "refused" | "outage" | undefined;
interface FakeCollection {
	ids: number[];
	broken: Map<number, "shape" | "text">;
	fault: CollectionFault;
	/** TikTok takes no place inside this list any more. */
	refusesPlaces: boolean | "empty";
	unreadable: boolean;
}

function collectionsPage(all: Map<string, FakeCollection>, calls: string[]): TikTokPage {
	return {
		goto: async () => null,
		evaluate: async script => {
			const match = REQUEST.exec(script);
			if (!match?.[1] || !match[2]) return { client: true, transport: null, copied: { "/api/collection/item_list/": true } };
			const route = JSON.parse(match[1]) as string;
			const params = JSON.parse(match[2]) as Record<string, string>;
			if (route === "/passport/account/info/v2/") return ok(ACCOUNT);
			if (route === "/api/user/collection_list/") return ok({ total: all.size, hasMore: false,
				collectionList: [...all].map(([id, { ids, unreadable }]) => unreadable ? { collectionId: id } :
					({ collectionId: id, name: "Fictional " + id, userName: "fixture", total: String(ids.length) })) });
			const id = params.collectionId ?? "";
			calls.push(id);
			const list = all.get(id)!;
			const at = Number(params.cursor ?? 0);
			// Only the first request inside the list names a place of an earlier sync.
			if (list.refusesPlaces === "empty" && at > 2) {
				list.refusesPlaces = false;
				return ok({ total: list.ids.length, hasMore: false, cursor: "0", itemList: [] });
			}
			if (list.fault === "outage") return { ...ok({}), status: 503 };
			if (list.fault === "refused" || (list.refusesPlaces === true && at > 0)) return ok({ statusCode: 17 });
			const part = list.ids.slice(at, at + 2);
			return ok({ total: list.ids.length, hasMore: at + part.length < list.ids.length, cursor: String(at + part.length),
				itemList: part.map(video => list.broken.get(video) === "shape" ? { id: String(video) } :
					raw({ id: video, day: video % 1000, text: list.broken.has(video) ? "bad\u0000text" : "Fictional", collection: id })) });
		},
	};
}

function manyCollections(host: Host, sizes: readonly number[], limits: { maxPages: number; maxRequests: number }) {
	const all = new Map(sizes.map((size, i): [string, FakeCollection] => [String(800_001 + i), {
		ids: Array.from({ length: size }, (_, n) => (i + 1) * 10_000 + n), broken: new Map(),
		fault: undefined, refusesPlaces: false, unreadable: false,
	}]));
	const stored = new Set<string>();
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	const calls: string[] = [];
	const missing = () => [...all].flatMap(([id, { ids }]) => ids.map(video => `${id}:${video}`)).filter(id => !stored.has(id));
	const unreadable = () => [...all].flatMap(([id, one]) =>
		one.ids.filter(video => one.unreadable || one.fault || one.broken.has(video)).map(video => `${id}:${video}`));
	return {
		all, calls, kept, missing, stored, unreadable,
		get: (i: number) => [...all.values()][i]!,
		isUnfinished: () => (kept.positions.collection_items as { resume?: unknown } | undefined)?.resume !== undefined,
		async sync(fullRefresh = false) {
			calls.length = 0;
			const run = await runOnce({
				host, manifest: MANIFEST, streams: ["favorite_collections", "collection_items"], validateRecord,
				timeRangeFieldFor: consentTimeFieldResolver("tiktok"),
				collect: ctx => collectTikTok({ ...ctx, page: collectionsPage(all, calls) },
					{ delay: async () => undefined, random: () => 0, ...limits }),
			}, kept, fullRefresh);
			const decision = host.decide(run);
			for (const m of run.messages) {
				if (m.type === "RECORD" && m.stream === "collection_items" && decision.rows) stored.add(String(m.key));
				if (m.type === "STATE" && decision.positions.includes(m.stream)) kept.positions[m.stream] = m.cursor;
				if (m.type === "DETAIL_GAP_RECOVERED") kept.gaps.delete(m.gap_id);
				if (m.type === "DETAIL_GAP") {
					const id = JSON.stringify([m.stream, m.record_key]);
					kept.gaps.set(id, { ...m, gap_id: id } as DetailGapStartEntry);
				}
			}
			if (decision.complete.includes("collection_items") && decision.complete.includes("favorite_collections"))
				assert.deepEqual(missing(), [], "called complete with unread videos");
			return run;
		},
	};
}

test("240 seeded series of long collections: one bad entry, collection or place costs the others nothing", { timeout: 60_000 }, async () => {
	for (const host of LIVE_HOSTS) for (let i = 0; i < 120; i++) {
		const rng = random(0x5e1ec7 + i * 2 + LIVE_HOSTS.indexOf(host));
		const world = manyCollections(host, [rng(30), 4 + rng(40), 4 + rng(40)], { maxPages: 4 + rng(4), maxRequests: 12 + rng(12) });
		const done: string[] = [];
		try {
			await world.sync();
			for (let n = 0; n < 4; n++) {
				const one = world.get(rng(3));
				const what = rng(7);
				if (what === 0) one.fault = "refused";
				if (what === 1) one.fault = "outage";
				if (what === 2) one.refusesPlaces = true;
				if (what === 3) one.unreadable = true;
				if (what === 4 && one.ids.length) one.broken.set(one.ids[rng(one.ids.length)]!, rng(2) ? "shape" : "text");
				if (what === 5) one.ids.unshift(...Array.from({ length: 1 + rng(3) }, (_, k) => one.ids.length + 5000 + n * 10 + k + 10_000 * (1 + rng(3))));
				done.push(`${what}`);
				await world.sync();
				// A refused place is good again once the list is read from its top.
				for (const each of world.all.values()) each.refusesPlaces = false;
			}
			// The faults that are left never go away; everything else arrives.
			for (let n = 0; n < 40; n++) await world.sync();
			const bad = new Set(world.unreadable());
			assert.deepEqual(world.missing().filter(id => !bad.has(id)), []);
			for (const each of world.all.values()) Object.assign(each, { fault: undefined, unreadable: false, broken: new Map() });
			for (let n = 0; n < 40; n++) await world.sync();
			assert.deepEqual(world.missing(), []);
		} catch (error) {
			assert.fail(`series ${i} ${host.name} [${done.join(", ")}]: ${String(error)}`);
		}
	}
});

for (const host of LIVE_HOSTS) {
	test(`collections that use up a sync's requests go on with the next one, ${host.name}`, async () => {
		const world = manyCollections(host, [20, 20, 20, 20], { maxPages: 50, maxRequests: 14 });
		let syncs = 0;
		do { await world.sync(); syncs++; } while (world.isUnfinished() && syncs < 20);
		assert.deepEqual(world.missing(), []);
		assert.ok(syncs < 20, "never finished");
	});
	test(`nothing at the saved place of a collection is not its end, ${host.name}`, async () => {
		const world = manyCollections(host, [40], { maxPages: 6, maxRequests: 50 });
		await world.sync();
		await world.sync();
		world.get(0).refusesPlaces = "empty";
		await world.sync();
		assert.equal(world.get(0).refusesPlaces, false, "the place was asked for");
		let syncs = 0;
		do { await world.sync(); syncs++; } while (world.isUnfinished() && syncs < 20);
		assert.deepEqual(world.missing(), []);
		assert.ok(syncs < 20, "never finished");
	});
	test(`a damaged video beside a long collection does not hold it, ${host.name}`, async () => {
		const world = manyCollections(host, [3, 40], { maxPages: 6, maxRequests: 50 });
		world.get(0).broken.set(world.get(0).ids[1]!, "text");
		let told = 0;
		for (let n = 0; n < 12; n++) {
			const run = await world.sync();
			assert.equal(run.done.status, "succeeded");
			if (run.messages.some(m => m.type === "DETAIL_GAP" || ("message" in m && String(m.message).includes("could not be read")))) told++;
		}
		assert.deepEqual(world.missing(), world.unreadable());
		assert.equal(told, 12, "each sync says that something is missing");
	});
	test(`a full refresh reads long collections again from the top, once, ${host.name}`, async () => {
		const world = manyCollections(host, [30], { maxPages: 6, maxRequests: 50 });
		await world.sync();
		world.stored.clear();
		for (let n = 0; n < 10; n++) await world.sync(host.fullRefreshGetsState || n === 0);
		assert.deepEqual(world.missing(), []);
	});
}

test("own videos: a refused video and the person's dates do not hold the place", async () => {
	for (const host of HOSTS) {
		// Newest first, one a day: the last is before the start date.
		const ids = Array.from({ length: 8 }, (_, i) => 900_008 - i);
		const [newer, , refused] = ids.map(String);
		const older = String(ids.at(-1));
		await assertPlaceMoves({
			host, manifest: MANIFEST, validateRecord,
			stream: { name: "videos", time_range: { since: date(2), until: date(8) } },
			refused: refused!, older, newer: newer!,
			timeRangeFieldFor: consentTimeFieldResolver("tiktok"),
			wanted: () => ids.map(String).filter(id => ![newer, refused, older].includes(id)),
			collect: ctx => collectTikTok({ ...ctx, page: longPage(ids, "videos", new Set(), new Map([[Number(refused), "text"]])) },
				{ delay: async () => undefined, random: () => 0, maxPages: 50 }),
		});
	}
});

test("each kind of data left out, and turned on again", () =>
	assertLeftOut(() => {
		const source: Row[] = Array.from({ length: 8 }, (_, i) => ({ id: 201000 + i, day: i, text: "Fictional " + i, collection: i < 5 ? A : B }));
		const byRoute = new Map<string, Stream>([["/api/favorite/item_list/", "likes"], ["/api/user/collect/item_list/", "favorites"],
			["/api/post/item_list/", "videos"], ["/api/collection/item_list/", "collection_items"], ["/api/user/list/", "following"]]);
		const page: TikTokPage = {
			goto: async () => null,
			evaluate: async (script, ...rest) => {
				const found = REQUEST.exec(script)?.[1];
				const route = found ? JSON.parse(found) as string : "";
				if (route === "/api/user/settings/") return ok({ settings: { privateAccount: false } });
				const answer = await fakePage(source, byRoute.get(route) ?? "likes", {}).evaluate(script, ...rest);
				// The profile counts come with each of the person's own videos.
				const items = (answer as { json?: { itemList?: Array<Record<string, unknown>> } }).json?.itemList;
				if (route === "/api/post/item_list/")
					for (const item of items ?? []) item.authorStats = { followerCount: 1, followingCount: 1, heartCount: 1, videoCount: 10 };
				return answer;
			},
		};
		const ids = () => source.map(row => String(row.id));
		return {
			manifest: MANIFEST, validateRecord, timeRangeFieldFor: consentTimeFieldResolver("tiktok"),
			streams: ["profile", "videos", "likes", "favorites", "favorite_collections", "collection_items", "following", "followers"],
			rows: () => ({ profile: [ACCOUNT.data.user_id_str], videos: ids(), likes: ids(), favorites: ids(), following: ids(), followers: ids(),
				favorite_collections: [A, B], collection_items: source.map(row => key("collection_items", row)) }),
			changes: { 2: () => source.push({ id: 202001, day: 21, text: "New", collection: A }, { id: 203001, day: 1, text: "Late", collection: B }) },
			collect: (ctx) => collectTikTok({ ...ctx, page }, { delay: async () => undefined, random: () => 0, maxPages: 3 }),
		};
	}, {
		// The connector says it: the videos of collections need the collections.
		skip: (leftOut) => leftOut.includes("favorite_collections") && !leftOut.includes("collection_items"),
	}));
