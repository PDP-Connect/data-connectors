// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	consentTimeFieldResolver, type DetailGapStartEntry, type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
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
	return [...steps, {}, {}];
}
async function shortest(host: Host, stream: Stream, steps: Step[]) {
	const prefix = steps.slice(0, -2);
	const subsets = Array.from({ length: 1 << prefix.length }, (_, bits) =>
		prefix.filter((_, i) => bits & (1 << i)),
	).sort((a, b) => a.length - b.length);
	for (const subset of subsets) {
		const trial = [...subset, {}, {}];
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
