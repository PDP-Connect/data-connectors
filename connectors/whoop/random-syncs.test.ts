// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { consentTimeFieldResolver, type DetailGapStartEntry, type RecordData } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { collectWhoop, type WhoopFetch } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const streams = ["cycles", "recoveries", "sleeps", "workouts"] as const;
const manifest = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")) as SyncPlan["manifest"];
const day = (i: number) => new Date(Date.UTC(2026, 0, i + 1, 0)).toISOString();
const date = (i: number) => day(i).slice(0, 10);
const boot = {
	account: { id: 1, user_id: 1, username: "fictional", email: "fixture@example.invalid", type: "synthetic", created_at: day(0) },
	user: { id: 1, first_name: "Synthetic", last_name: "Example" },
	membership: { status: "synthetic", in_effect: true },
};
type Row = { id: number; day: number; score: number; pending?: boolean };
type Step = { mutation?: number; since?: number; until?: number; fault?: "page" | "row" | "stop" | undefined };
const sleepId = (id: number) => `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`;

function raw(row: Row) {
	const pending = row.pending ? { state: "pending" } : {};
	return {
		cycle: { id: row.id, days: `['${date(row.day)}','${date(row.day + 1)}')`, scaled_strain: row.score / 10 },
		recovery: { ...pending, created_at: day(row.day), hrv_rmssd: 50, recovery_score: row.score },
		sleeps: [{
			...pending, activity_id: sleepId(row.id), during: `['${day(row.day)}','${day(row.day + 1)}')`,
			time_in_bed: 100, light_sleep_duration: 30, rem_sleep_duration: 20,
			slow_wave_sleep_duration: 20, wake_duration: 30, score: row.score,
		}],
		workouts: [{ activity_id: `workout-${row.id}`, during: `['${day(row.day)}','${day(row.day + 1)}')`, kilojoules: row.score }],
	};
}

function sourceFor(rows: Row[], fault?: Step["fault"]): WhoopFetch {
	let faultUsed = false;
	return async path => {
		if (path.startsWith("/users-service")) return { status: 200, json: boot };
		const url = new URL(path, "https://example.invalid");
		assert.equal(url.pathname, "/core-details-bff/v0/cycles/details");
		const start = url.searchParams.get("startTime")!;
		const end = url.searchParams.get("endTime")!;
		const selected = rows.filter(r => day(r.day) >= start && day(r.day) < end).map(raw);
		if (!faultUsed && fault === "page") {
			faultUsed = true;
			return { status: 503, json: null };
		}
		if (!faultUsed && fault === "row" && selected.length > 0) {
			faultUsed = true;
			return { status: 200, json: [{ ...selected[0], sleeps: [null] }, ...selected.slice(1)] };
		}
		return { status: 200, json: selected };
	};
}

async function journey(host: Host, steps: readonly Step[]) {
	const rows: Row[] = Array.from({ length: 20 }, (_, i) => ({ id: i + 1, day: i + 1, score: 40 + i }));
	rows.push({ id: 21, day: 30, score: 70 }, { id: 22, day: 33, score: 71 });
	rows[1]!.pending = true; // known pending well outside the recent overlap
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	const stored = new Map<string, RecordData>();
	let syncIndex = 0;
	for (const step of steps) {
		if (step.mutation !== undefined) {
			const n = step.mutation;
			rows.push({ id: 100 + n, day: 36 + n, score: 50 + n }, { id: 200 + n, day: 30 + n, score: 60 + n });
			rows[20]!.score += 1;
		}
		// Score an old pending row later, not simply inside the recent overlap.
		if (syncIndex >= 1) rows[1]!.pending = false;
		const scoped = streams.map(name => {
			// The host gives cycles no dates: the manifest's date field is unsupported.
			if (name === "cycles") return { name };
			const time_range = {
				...(step.since === undefined ? {} : { since: day(step.since) }),
				...(step.until === undefined ? {} : { until: day(step.until) }),
			};
			return { name, ...(Object.keys(time_range).length ? { time_range } : {}) };
		});
		let emitted = 0;
		const run = await runOnce({
			host, manifest, streams: scoped, validateRecord,
			timeRangeFieldFor: consentTimeFieldResolver("whoop"),
			collect: ctx => collectWhoop({
				collectionMode: ctx.collectionMode,
				requested: new Set(ctx.requested.keys()),
				startDates: new Map([...ctx.requested].flatMap(([name, scope]) => scope.time_range?.since ? [[name, scope.time_range.since] as const] : [])),
				now: new Date(day(40 + syncIndex)), state: ctx.state,
				fetchPath: sourceFor(rows, step.fault),
				emit: ctx.emit, isRecordSelected: ctx.isRecordSelected,
				emitRecord: async (stream, data) => {
					if (step.fault === "stop" && ++emitted === 5)
						throw new Error("synthetic stop between records");
					await ctx.emitRecord(stream, data);
				},
			}),
		}, kept);
		const decision = host.decide(run);
		if (decision.rows) for (const stream of decision.replaced)
			for (const key of stored.keys()) if (key.startsWith(stream + "/")) stored.delete(key);
		for (const message of run.messages) {
			if (message.type === "RECORD" && decision.rows) {
				const key = message.stream + "/" + String(message.key);
				if (message.op === "delete") stored.delete(key);
				else stored.set(key, message.data);
			}
			if (message.type === "STATE" && decision.positions.includes(message.stream))
				kept.positions[message.stream] = message.cursor;
			if (message.type === "DETAIL_GAP_RECOVERED") kept.gaps.delete(message.gap_id);
			if (message.type === "DETAIL_GAP") {
				const key = JSON.stringify([message.stream, message.record_key]);
				kept.gaps.set(key, { ...message, gap_id: key } as DetailGapStartEntry);
			}
		}
		syncIndex += 1;
	}
	assert.equal(stored.size, rows.length * streams.length, "exact distinct record count");
	for (const row of rows) {
		assert.equal(stored.get("cycles/" + row.id)?.scaled_strain, row.score / 10);
		assert.equal(stored.get("recoveries/" + row.id)?.recovery_score, row.score);
		assert.equal(stored.get("sleeps/" + sleepId(row.id))?.score, row.score);
		assert.equal(stored.get("workouts/workout-" + row.id)?.kilojoules, row.score);
	}
}

function stepsFor(seed: number) {
	let state = seed >>> 0;
	const rng = (max: number) => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) % max;
	const faults: NonNullable<Step["fault"]>[] = ["page", "row", "stop"];
	const steps: Step[] = [];
	for (let i = 0; i < 3; i++) {
		const mode = rng(4);
		steps.push({
			mutation: i + 1,
			fault: faults.splice(rng(faults.length), 1)[0],
			...(mode & 1 ? { since: rng(12) } : {}),
			...(mode & 2 ? { until: 20 + rng(14) } : {}),
		});
	}
	if (rng(2)) steps.push({ mutation: 4, until: 35 });
	return [...steps, {}, {}];
}

async function shortest(host: Host, steps: Step[]) {
	const prefix = steps.slice(0, -2);
	const subsets = Array.from({ length: 1 << prefix.length }, (_, bits) => prefix.filter((_, i) => bits & (1 << i))).sort((a, b) => a.length - b.length);
	for (const subset of subsets) {
		const trial = [...subset, {}, {}];
		try { await journey(host, trial); } catch { return trial; }
	}
	return steps;
}

test("an explicitly pending old score can settle after the overlap", async () => {
	await journey(HOSTS[0]!, [{}, {}, {}]);
});

test("200 seeded aggregate journeys keep newest values under host rules", { timeout: 60000 }, async () => {
	for (let i = 0; i < 200; i++) {
		const seed = 0x574000 + i;
		const host = HOSTS[i % HOSTS.length]!;
		const steps = stepsFor(seed);
		try { await journey(host, steps); }
		catch (error) { assert.fail(`seed ${seed} ${host.name}: ${String(error)}; shortest failing schedule ${JSON.stringify(await shortest(host, steps))}`); }
	}
});
