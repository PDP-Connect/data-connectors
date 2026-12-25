// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { consentTimeFieldResolver, type RecordData, type DetailGapStartEntry } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { collectItems, collectLibraries } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const MANIFEST = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")) as SyncPlan["manifest"];
const day = (i: number) => new Date(Date.UTC(2026, 0, i + 1, 12)).toISOString();
type Item = { key: string; library: string; title: string; playCount: number; playedAt: string };
type Step = { mutate?: number; since?: string; until?: string; fault?: "listing" | "stop" | undefined; grow?: boolean };
type Source = { items: Item[]; views: { Id: string; Name: string; CollectionType: string }[] };

function random(seed: number) {
	let state = seed >>> 0;
	return (n: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return (state >>> 8) % n;
	};
}
function item(key: string, library: string, offset: number): Item {
	return { key, library, title: "Invented item " + key, playCount: 1, playedAt: day(offset) };
}
function initial(): Source {
	return {
		views: [{ Id: "a", Name: "Fictional A", CollectionType: "movies" }, { Id: "b", Name: "Fictional B", CollectionType: "movies" }],
		items: Array.from({ length: 8 }, (_, i) => item("i" + i, i < 4 ? "a" : "b", i)),
	};
}
function fakeRead(source: Source, step: Step) {
	let failed = false;
	let grew = false;
	return async (library: string, offset: number, limit: number) => {
		assert.equal(limit, 500);
		assert.ok(source.views.some(v => v.Id === library));
		if (step.fault === "listing" && library === "a" && !failed) {
			failed = true;
			throw new Error("jellyfin_http_503");
		}
		// Insert an item while the known inventory bound is being walked.
		// The next clean full inventory scan must see it.
		if (step.grow && offset > 0 && !grew) {
			grew = true;
			source.items.push(item("growth-" + step.mutate, library, 5));
		}
		const rows = source.items.filter(v => v.library === library);
		return { TotalRecordCount: rows.length, Items: rows.slice(offset, offset + 2).map(row => ({
			Id: row.key, Name: row.title, Type: "Movie",
			UserData: { Played: true, PlayCount: row.playCount, LastPlayedDate: row.playedAt },
		})) };
	};
}

async function journey(host: Host, steps: readonly Step[]) {
	const source = initial();
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	const stored = { items: new Map<string, RecordData>(), libraries: new Map<string, RecordData>() };
	for (const step of steps) {
		const n = step.mutate;
		if (n !== undefined) {
			source.items.push(item("new-" + n, "a", 10 + n), item("late-" + n, "b", 1));
			const changed = source.items[n % 8]!;
			changed.playCount += 1;
			changed.playedAt = day(20 + n);
			changed.title = "Edited " + n;
			source.views[0]!.Name = "Renamed library " + n;
		}
		const scope = step.since || step.until ? { time_range: {
			...(step.since ? { since: step.since } : {}),
			...(step.until ? { until: step.until } : {}),
		} } : {};
		let emits = 0;
		const run = await runOnce({
			host,
			manifest: MANIFEST,
			streams: ["libraries", { name: "items", ...scope }],
			validateRecord,
			timeRangeFieldFor: consentTimeFieldResolver("jellyfin"),
			collect: async ctx => {
				await collectLibraries(source.views, ctx, day(30));
				await collectItems(fakeRead(source, step), source.views, {
					...ctx,
					emitRecord: async (stream, data) => {
						if (step.fault === "stop" && ++emits === 3) throw new Error("synthetic stop");
						await ctx.emitRecord(stream, data);
					},
				}, day(30));
			},
		}, kept);
		if (step.fault === "listing" && !step.since && !step.until) {
			assert.ok(run.messages.some(m => m.type === "RECORD" && m.stream === "items" && m.data.library_id === "b"), "healthy sibling must read");
			assert.ok(run.messages.some(m => m.type === "SKIP_RESULT" && m.stream === "items"), "read debt is explicit");
			assert.ok(!run.messages.some(m => m.type === "STATE" && m.stream === "items"), "do not commit incomplete inventory");
			assert.ok(!run.messages.some(m => m.type === "DETAIL_COVERAGE" && m.stream === "items"), "unobserved denominator is not measured");
		}
		const decision = host.decide(run);
		for (const stream of ["items", "libraries"] as const) {
			if (decision.rows && decision.replaced.includes(stream)) stored[stream].clear();
		}
		const seen = new Set<string>();
		for (const message of run.messages) {
			if (message.type === "RECORD" && decision.rows && (message.stream === "items" || message.stream === "libraries")) {
				const key = String(message.key);
				const scopedKey = JSON.stringify([message.stream, key]);
				assert.ok(!seen.has(scopedKey), "duplicate key in one walk " + scopedKey);
				seen.add(scopedKey);
				if (message.op === "delete") stored[message.stream].delete(key);
				else stored[message.stream].set(key, message.data);
			}
			if (message.type === "STATE" && decision.positions.includes(message.stream)) kept.positions[message.stream] = message.cursor;
		}
	}
	assert.equal(stored.items.size, source.items.length, "all items retained");
	assert.equal(stored.libraries.size, source.views.length, "all libraries retained");
	for (const row of source.items) {
		const saved = stored.items.get(row.key);
		assert.equal(saved?.name, row.title, row.key + " title");
		assert.equal(saved?.play_count, row.playCount, row.key + " plays");
		assert.equal(saved?.last_played_date, row.playedAt, row.key + " last played");
		assert.equal(saved?.library_id, row.library, row.key + " library");
	}
	for (const view of source.views) assert.equal(stored.libraries.get(view.Id)?.name, view.Name);
}

function stepsFor(seed: number): Step[] {
	const rng = random(seed);
	const steps: Step[] = [{}];
	for (let n = 1; n <= 3; n++) {
		const fault = n === 1 ? "listing" : n === 2 ? "stop" : undefined;
		const kind = fault === "stop" ? 0 : rng(4);
		steps.push({ mutate: n, fault, grow: n === 3,
			...(kind & 1 ? { since: day(rng(5)) } : {}),
			...(kind & 2 ? { until: day(6 + rng(7)) } : {}),
		});
	}
	return [...steps, {}, {}];
}
async function shortest(host: Host, steps: Step[]) {
	const prefix = steps.slice(0, -2);
	const subsets = Array.from({ length: 1 << prefix.length }, (_, bits) =>
		prefix.filter((_, i) => bits & (1 << i)),
	).sort((a, b) => a.length - b.length);
	for (const subset of subsets) {
		const candidate = [...subset, {}, {}];
		try { await journey(host, candidate); } catch { return candidate; }
	}
	return steps;
}

test("216 seeded Jellyfin multi-sync journeys retain current aggregate playback and library data", { timeout: 60_000 }, async () => {
	for (let i = 0; i < 216; i++) {
		const seed = 0x29be00 + i;
		const host = HOSTS[i % HOSTS.length]!;
		const steps = stepsFor(seed);
		try { await journey(host, steps); } catch (error) {
			const minimal = await shortest(host, steps);
			assert.fail(`seed ${seed} ${host.name}: ${String(error)}; shortest failing series ${JSON.stringify(minimal)}`);
		}
	}
});
for (const host of HOSTS) {
	test(`temporary library failure keeps healthy sibling reads on ${host.name}`, async () => {
		await journey(host, [{}, { mutate: 1, fault: "listing" }, {}, {}]);
	});
}
