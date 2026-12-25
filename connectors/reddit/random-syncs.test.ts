// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
	type BrowserCollectContext,
	consentTimeFieldResolver,
	type DetailGapStartEntry,
	type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { REDDIT_JSON_ORIGIN } from "../../packages/polyfill-connectors/src/auto-login/reddit.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { buildStreamTable, collectAllStreams } from "./index.ts";
import { validateRecord } from "./schemas.ts";
import type { RedditChild, RedditFetchResult } from "./types.ts";

const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
const LISTS = ["submitted", "comments", "saved", "upvoted", "downvoted", "hidden"] as const;
type Listing = (typeof LISTS)[number];
const OUTPUTS = [
	"submitted", "submitted_stats", "comments", "comments_stats", "saved",
	"upvoted", "upvoted_stats", "downvoted", "downvoted_stats", "hidden", "hidden_stats",
];
const NO_DELAY = async () => {};
const PAGE_SIZE = 4;
const day = (n: number) => new Date(Date.UTC(2026, 0, n + 1, 12));
const date = (n: number) => day(n).toISOString().slice(0, 10);
type Fault = "page" | "row" | "stop";
type Step = {
	change?: number;
	since?: string;
	until?: string;
	fault?: Fault;
	target?: Listing;
	removeAnchor?: boolean;
};

function post(id: number, offset: number): RedditChild {
	return {
		kind: "t3",
		data: {
			name: `t3_p${id}`,
			created_utc: day(offset).getTime() / 1000,
			subreddit: "synthetic",
			title: `Post ${id}`,
			selftext: `Body ${id}`,
			score: id,
			num_comments: 0,
			gilded: 0,
		},
	};
}

function child(listing: Listing, id: number, offset: number): RedditChild {
	if (listing === "submitted" || (listing !== "comments" && id % 2 === 0)) {
		return post(id, offset);
	}
	return {
		kind: "t1",
		data: {
			name: `t1_c${id}`,
			created_utc: day(offset).getTime() / 1000,
			subreddit: "synthetic",
			body: `Comment ${id}`,
			parent_id: "t3_parent",
			link_id: "t3_parent",
			score: id,
			gilded: 0,
		},
	};
}

function random(seed: number) {
	let state = seed >>> 0;
	return (n: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return Math.floor((state / 0x100000000) * n);
	};
}

function stepsFor(seed: number, listings: readonly Listing[]): Step[] {
	const rng = random(seed);
	const faults: Fault[] = ["page", "row", "stop"];
	const steps: Step[] = [];
	for (let i = 0; i < 3; i++) {
		const kind = rng(4);
		steps.push({
			change: i + 1,
			fault: faults.splice(rng(faults.length), 1)[0]!,
			target: listings[rng(listings.length)]!,
			...(kind & 1 ? { since: date(2 + rng(6)) } : {}),
			...(kind & 2 ? { until: date(8 + rng(5)) } : {}),
		});
	}
	steps[1]!.removeAnchor = true;
	if (rng(2)) steps.push({ change: 4, until: date(10) });
	return [...steps, {}, {}];
}

/** Only an in-memory listing, with a cursor naming the last item on a page.
 * A cursor for an item removed between syncs is deliberately invalid. */
function fakePage(rows: Record<Listing, RedditChild[]>, step: Step, listings: readonly Listing[]) {
	let faulted = false;
	const fetch = async (path: string): Promise<RedditFetchResult> => {
		const url = new URL(path, "https://example.invalid");
		const stream = url.pathname.split("/").at(-1)?.replace(".json", "") as Listing;
		assert.ok(listings.includes(stream), "only requested synthetic listings");
		const list = rows[stream];
		const after = url.searchParams.get("after");
		const previous = after ? list.findIndex((row) => row.data.name === after) : -1;
		assert.ok(!after || previous >= 0, "no stale anchor may be reused");
		const offset = previous + 1;
		if (!faulted && step.target === stream && step.fault === "page" && offset > 0) {
			faulted = true;
			return { status: 503, json: null };
		}
		const children = list.slice(offset, offset + PAGE_SIZE);
		const next = offset + children.length < list.length
			? children.at(-1)!.data.name!
			: null;
		if (!faulted && step.target === stream && step.fault === "row" && children.length) {
			faulted = true;
			// Identity remains known; only the temporarily unreadable time is absent.
			const { created_utc: _missing, ...data } = children[0]!.data;
			children[0] = { ...children[0]!, data };
		}
		return { status: 200, json: { data: { children, after: next } } };
	};
	const page = {
		evaluate: (_fn: unknown, arg: unknown) => fetch((arg as { path: string }).path),
		goto: async () => null,
		url: () => `${REDDIT_JSON_ORIGIN}/`,
	} as unknown as BrowserCollectContext["page"];
	return { page, faulted: () => faulted };
}

function listingOrder(listing: Listing, rows: RedditChild[]): RedditChild[] {
	return listing === "submitted" || listing === "comments"
		? [...rows].sort((a, b) => Number(b.data.created_utc) - Number(a.data.created_utc))
		: rows;
}

async function journey(host: Host, steps: readonly Step[], listings: readonly Listing[]): Promise<void> {
	const outputs = OUTPUTS.filter((name) => listings.some((listing) => name === listing || name === `${listing}_stats`));
	const source = Object.fromEntries(LISTS.map((listing) => [
		listing,
		Array.from({ length: 9 }, (_, i) => child(listing, i + 1, 9 - i)),
	])) as Record<Listing, RedditChild[]>;
	// Historical positions from a legacy connector are not authoritative for current rows.
	const kept = {
		positions: Object.fromEntries(OUTPUTS.map((name) => [name, { after: "t3_p4", since: day(9).getTime() / 1000 }])) as Record<string, unknown>,
		gaps: new Map<string, DetailGapStartEntry>(),
	};
	const stored = new Map<string, Map<string, RecordData>>(
		OUTPUTS.map((name) => [name, new Map<string, RecordData>()]),
	);
	const ever = new Map<Listing, Set<string>>(LISTS.map((name) => [name, new Set(source[name].map((row) => row.data.name!))]));
	const originalPositions = structuredClone(kept.positions);
	for (const step of steps) {
		for (const listing of LISTS) {
			const rows = source[listing];
			if (step.removeAnchor) {
				// Previously listed boundary vanished; absence is not a tombstone.
				const i = rows.findIndex((row) => row.data.name === (listing === "comments" ? "t1_c4" : "t3_p4"));
				if (i >= 0) rows.splice(i, 1);
			}
			if (step.change !== undefined) {
				const n = step.change;
				rows.unshift(child(listing, 100 + n, 15 + n), child(listing, 200 + n, n % 3));
				const edited = rows.find((row) => row.data.name === (listing === "submitted" ? "t3_p7" : "t1_c7"))!;
				edited.data.title = `Edited ${n}`;
				edited.data.selftext = `New body ${n}`;
				edited.data.body = `New body ${n}`;
				edited.data.score = 20 + n;
			}
			source[listing] = listingOrder(listing, rows);
			for (const row of rows) ever.get(listing)!.add(row.data.name!);
		}
		const fake = fakePage(source, step, listings);
		const scope = step.since || step.until
			? { time_range: {
				...(step.since ? { since: `${step.since}T00:00:00Z` } : {}),
				...(step.until ? { until: `${step.until}T00:00:00Z` } : {}),
			} }
			: {};
		let emits = 0;
		let stopped = false;
		const run = await runOnce({
			host,
			manifest: MANIFEST,
			streams: outputs.map((name) => ({ name, ...scope })),
			validateRecord,
			timeRangeFieldFor: consentTimeFieldResolver("reddit"),
			collect: (ctx) => collectAllStreams({
				...ctx,
				capture: null,
				credentials: { REDDIT_USERNAME: "synthetic" },
				page: fake.page,
				emitRecord: async (stream: string, data: RecordData) => {
					if (step.fault === "stop" && stream === step.target && ++emits === 3) {
						stopped = true;
						throw new Error("synthetic stop between records");
					}
					await ctx.emitRecord(stream, data);
				},
			} as unknown as BrowserCollectContext, { delay: NO_DELAY }),
		}, kept);
		if (step.fault === "stop") assert.ok(stopped, "stop must actually occur");
		else if (step.fault) assert.ok(fake.faulted(), "fault must actually occur");
		else assert.equal(run.done.status, "succeeded", String(run.error));
		const decision = host.decide(run);
		if (decision.rows) for (const name of decision.replaced) stored.get(name)!.clear();
		const emitted = new Set<string>();
		for (const message of run.messages) {
			if (message.type === "RECORD") {
				const key = String(message.key);
				const id = JSON.stringify([message.stream, key]);
				assert.ok(!emitted.has(id), `duplicate offered key ${id}`);
				emitted.add(id);
				if (message.op === "delete") assert.fail("absence is not confirmed deletion");
				else if (decision.rows) stored.get(message.stream)!.set(key, message.data);
			}
			if (message.type === "STATE" && decision.positions.includes(message.stream))
				kept.positions[message.stream] = message.cursor;
			if (message.type === "DETAIL_GAP_RECOVERED") kept.gaps.delete(message.gap_id);
			if (message.type === "DETAIL_GAP" && (message.retryable as boolean | undefined) !== false) {
				const key = JSON.stringify([message.stream, message.record_key]);
				kept.gaps.set(key, { ...message, gap_id: key } as DetailGapStartEntry);
			}
		}
		assert.deepEqual(kept.positions, originalPositions, "full inventory does not consume or advance legacy positions");
		if (!step.fault && !step.since && !step.until) {
			for (const listing of buildStreamTable("/user/synthetic", "")) {
				if (!listings.includes(listing.name as Listing)) continue;
				for (const output of [listing, ...(listing.stats ? [listing.stats] : [])]) {
					const name = listing.name as Listing;
					const expected = source[name];
					const actual = stored.get(output.name)!;
					for (const row of expected) {
						const key = row.data.name!;
						assert.deepEqual(actual.get(key), output.toRecord(row), `newest value for ${output.name}/${key}`);
						assert.ok(emitted.has(JSON.stringify([output.name, key])), "every current row revisited");
					}
					for (const key of actual.keys()) assert.ok(ever.get(name)!.has(key), "no invented key");
					assert.ok(actual.size >= expected.length, "every current key stored exactly once");
					// The server and phone may keep the removed historical row.
					assert.ok(actual.size <= ever.get(name)!.size);
				}
			}
		}
	}
}

async function shortest(host: Host, steps: Step[], listings: readonly Listing[]): Promise<Step[]> {
	const prefix = steps.slice(0, -2);
	const candidates = Array.from({ length: 1 << prefix.length }, (_, bits) =>
		prefix.filter((_, i) => bits & (1 << i)),
	).sort((a, b) => a.length - b.length);
	for (const candidate of candidates) {
		const trial = [...candidate, {}, {}];
		try { await journey(host, trial, listings); }
		catch { return trial; }
	}
	return steps;
}

test("200 seeded Reddit journeys converge on all current listings and stats", {
	timeout: 60_000,
}, async () => {
	for (let i = 0; i < 200; i++) {
		const seed = 0x524500 + i;
		const host = HOSTS[i % HOSTS.length]!;
		// Every host sees both groups. Keep each run small, as in the Strava fixture.
		const listings = i % 2 === 0 ? LISTS.slice(0, 3) : LISTS.slice(3);
		const steps = stepsFor(seed, listings);
		try {
			await journey(host, steps, listings);
		} catch (error) {
			const minimal = await shortest(host, steps, listings);
			assert.fail(`seed ${seed} ${host.name}: ${String(error)}; shortest failing sync series ${JSON.stringify(minimal)}`);
		}
	}
});
