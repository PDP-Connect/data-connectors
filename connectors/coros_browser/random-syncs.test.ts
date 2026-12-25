// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { corosApi, fixtureData, type Answer } from "./fake-coros.ts";
import { collectCorosBrowser, planDays, readCursor, type CorosCollectContext } from "./index.ts";
import { dailyRecord } from "./parsers.ts";
import { validateRecord } from "./schemas.ts";

type DateStream = "daily_metrics" | "planned_workouts";
const NOW = new Date("2016-02-29T12:00:00Z");
const DAY = 86400000;
const base = Date.parse("2016-01-01T00:00:00Z");
const date = (offset: number) => new Date(base + offset * DAY).toISOString().slice(0, 10);
const dayNumber = (offset: number) => Number(date(offset).replaceAll("-", ""));
const manifest = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")) as SyncPlan["manifest"];
const fixture = fixtureData();
const template = fixture.days[0] as Record<string, unknown>;
assert.ok(template);

function rng(seed: number) {
	let state = seed >>> 0;
	return (bound: number): number => {
		state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
		return (state >>> 0) % bound;
	};
}
type Scope = { since?: string; until?: string };
type Step = { scope?: Scope | undefined; budget: number; fail: boolean; mutate: boolean };
function series(seed: number): Step[] {
	const pick = rng(seed);
	const count = 4 + pick(3);
	const scope = (): Scope | undefined => {
		const kind = pick(4);
		return kind === 0 ? undefined : {
			...(kind !== 2 ? { since: date(3 + pick(20)) } : {}),
			...(kind !== 1 ? { until: date(35 + pick(20)) } : {}),
		};
	};
	return Array.from({ length: count }, (_, i) => ({
		scope: i >= count - 2 ? undefined : scope(),
		budget: i === 0 ? 2 : 12,
		fail: i === 1,
		mutate: i === 1,
	}));
}
const inventedDay = (offset: number, value: number) => ({
	...template, happenDay: dayNumber(offset), trainingLoad: value,
});

async function checkSeries(host: Host, seed: number, STREAM: DateStream) {
	const plan = series(seed);
	const pick = rng(seed ^ 0x6c8d9);
	const source = structuredClone(fixture);
	source.days = [0, 7, 20, 38, 52].map((offset) => inventedDay(offset, offset + 10));
	const entity = source.schedule.entities.at(-1) as Record<string, unknown>;
	const planned = (offset: number) => ({ ...entity, happenDay: dayNumber(offset), idInPlan: offset + 100 });
	source.schedule.entities = [0, 7, 20, 38, 52].map(planned);
	const stored = new Map<string, unknown>();
	const kept: Parameters<typeof runOnce>[1] = { positions: {}, gaps: new Map() };
	for (const step of plan) {
		if (step.mutate) {
			source.days = source.days.map((row) =>
				(row as Record<string, unknown>).happenDay === dayNumber(52)
					? inventedDay(52, 99) : row);
			// A late observation within the connector's promised recent overlap.
			source.days.push(inventedDay(40 + pick(8), 77));
			source.days.push(inventedDay(57, 88));
			source.schedule.entities.push(planned(57));
		}
		const api = corosApi(source);
		let fail = step.fail;
		const page = {
			goto: async () => null,
			evaluate: async (_fn: unknown, arg: { path: string }) => {
				let answer: Answer = api(arg.path);
				if (fail && arg.path.startsWith(STREAM === "daily_metrics" ? "/analyse/dayDetail/query" : "/training/schedule/query")) {
					fail = false;
					answer = { ...answer, status: 503 };
				}
				return { kind: "response", retryAfter: null, region: 1, ...answer };
			},
		} as unknown as CorosCollectContext["page"];
		const run = await runOnce({
			host, manifest, validateRecord,
			streams: [{ name: STREAM, ...(step.scope ? { time_range: step.scope } : {}) }],
			timeRangeFieldFor: () => ({ field: "date", format: "date" }),
			collect: (ctx) => collectCorosBrowser({ ...ctx, page }, {
				maxRequestsPerRun: step.budget, requestDelayMs: 0,
				refreshSettleMs: 0, sleep: async () => {},
			}, NOW),
		}, kept);
		const decision = host.decide(run);
		// Same persistence decisions as the host model's store(), retaining
		// values instead of just IDs so this test can check an edited row.
		if (decision.rows) {
			if (decision.replaced.includes(STREAM)) stored.clear();
			for (const message of run.messages) {
				if (message.type !== "RECORD" || message.stream !== STREAM) continue;
				if (message.op === "delete") stored.delete(String(message.key));
				else stored.set(String(message.key), message.data);
			}
		}
		for (const message of run.messages) {
			if (message.type === "STATE" && decision.positions.includes(message.stream))
				kept.positions[message.stream] = message.cursor;
			if (message.type === "DETAIL_GAP_RECOVERED") kept.gaps.delete(message.gap_id);
			if (message.type === "DETAIL_GAP" &&
				(message as {retryable?: boolean}).retryable !== false) {
				const id = JSON.stringify([message.stream, message.record_key ?? null]);
				kept.gaps.set(id, { ...message, gap_id: id } as Parameters<typeof kept.gaps.set>[1]);
			}
		}
	}
	if (STREAM === "planned_workouts") {
		const expected = [0, 7, 20, 38, 52, 57].map((offset) => `${date(offset)}::${offset + 100}`);
		assert.deepEqual([...stored.keys()].sort(), expected.sort(),
			JSON.stringify({ host: host.name, seed, plan, STREAM }));
		return;
	}
	const expected = new Map(source.days.map((row) => {
		const record = dailyRecord(row);
		assert.ok(record);
		return [String(record.id), record];
	}));
	assert.deepEqual([...stored.keys()].sort(), [...expected.keys()].sort(),
		JSON.stringify({ host: host.name, seed, plan }));
	for (const [id, record] of expected) {
		assert.equal((stored.get(id) as Record<string, unknown>).training_load,
			record.training_load, JSON.stringify({ host: host.name, seed, plan, id }));
	}
}

test("widened daily date bounds reconcile the formerly withheld boundary", () => {
	const legacy = readCursor({ v: 2, floor: "2016-01-15",
		history_from: "2016-01-15", next_day: "2016-03-01" }, "daily_metrics");
	assert.ok(legacy);
	assert.equal(planDays("daily_metrics", null, { since: "2016-01-16" }, false, date(59)).floor,
		"2016-01-16");
	const widened = planDays("daily_metrics", legacy, undefined, false, date(59));
	assert.ok(widened.windows.some((w) => w.from <= "2016-01-15" && w.to >= "2016-01-15"));
});

test("fixed-seed calendar histories converge across the actual host decisions", async () => {
	for (let seed = 1; seed <= 200; seed++) {
		for (const host of HOSTS) {
			for (const stream of ["daily_metrics", "planned_workouts"] as const)
				await checkSeries(host, seed, stream);
		}
	}
});

test("calendar cursor v3 migration and narrowed/widened windows are exact", () => {
	for (const stream of ["daily_metrics", "planned_workouts"] as const) {
		const old = readCursor({ v: 2, floor: "2016-01-15",
			history_from: "2016-01-15", next_day: "2016-02-21" }, stream);
		assert.ok(old);
		assert.deepEqual(old, { v: 3, floor: "2016-01-16",
			history_from: "2016-01-16", next_day: "2016-02-21" });
		assert.deepEqual(readCursor(old, stream), old);
		for (const range of [
			{ since: "2016-01-16", until: "2016-02-18" },
			{ since: "2016-01-15", until: "2016-02-19" },
			{ until: "2016-02-19" },
			{ since: "2016-01-15" },
		]) {
			const plan = planDays(stream, old, range, false, date(59));
			assert.equal(plan.floor, range.since ?? "2016-01-01");
			if (range.until) assert.ok(plan.to < range.until);
			assert.ok(plan.history_from >= plan.floor);
			if (plan.kept) assert.ok(plan.kept <= date((Date.parse(plan.to) - base) / DAY + 1));
			assert.ok(plan.windows.every((w) => w.from >= plan.floor && w.to <= plan.to));
		}
		const unbounded = readCursor({ v: 2, floor: "2016-01-01", history_from: "2016-01-01",
			next_day: "2016-02-21" }, stream);
		assert.equal(unbounded?.floor, "2016-01-01");
	}
});
