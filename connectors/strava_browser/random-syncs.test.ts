// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	consentTimeFieldResolver,
	type DetailGapStartEntry,
	type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import {
	runOnce,
	type SyncPlan,
} from "../_conformance/host-model/run-syncs.ts";
import { collectStravaBrowser, type StravaCollectContext } from "./index.ts";
import { buildActivityRecord } from "./parsers.ts";
import { validateRecord } from "./schemas.ts";

const STREAM = "activities";
const ORIGIN = "https://www.strava.com";
const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
const FAST = {
	maxDetails: 0,
	pageDelayMs: 0,
	activityDelayMs: 0,
	rateLimitDelayMs: 0,
	transientRetryDelayMs: 0,
};
const day = (i: number) => new Date(Date.UTC(2026, 0, i + 1, 12)).toISOString();
const date = (i: number) => day(i).slice(0, 10);
type Row = {
	id: number;
	start_time: string;
	start_date_local_raw: number;
	sport_type: string;
	distance_raw: number;
};
type Step = {
	mutate?: number;
	since?: string;
	until?: string;
	fault?: "page" | "row" | "stop" | undefined;
};

function row(id: number, offset: number, distance = id * 100): Row {
	return {
		id,
		start_time: day(offset),
		start_date_local_raw: Date.parse(day(offset)) / 1000,
		sport_type: "Run",
		distance_raw: distance,
	};
}

function random(seed: number) {
	let state = seed >>> 0;
	return (n: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state % n;
	};
}

/** All requests are answered by this in-memory site. No browser or network. */
function fakePage(rows: Row[], step: Step): StravaCollectContext["page"] {
	let missed = false;
	const fetch = async (input: string | URL) => {
		const url = new URL(String(input), ORIGIN);
		assert.equal(url.origin, ORIGIN);
		assert.equal(url.pathname, "/athlete/training_activities");
		const page = Number(url.searchParams.get("page"));
		const size = Number(url.searchParams.get("per_page"));
		assert.equal(size, 20);
		if (step.fault === "page" && page === 2 && !missed) {
			missed = true;
			return new Response("temporary synthetic failure", { status: 503 });
		}
		const sorted = [...rows].sort(
			(a, b) => b.start_time.localeCompare(a.start_time) || b.id - a.id,
		);
		const models: unknown[] = sorted.slice((page - 1) * size, page * size);
		if (step.fault === "row" && page === 1 && models.length > 0 && !missed) {
			missed = true;
			models[0] = { ...(models[0] as Row), start_time: null };
		}
		return Response.json({ models, page, perPage: size, total: sorted.length });
	};
	return {
		evaluate: async (fn: unknown, arg: unknown) =>
			new Function("location", "fetch", `return (${String(fn)})`)(
				{ origin: ORIGIN, href: `${ORIGIN}/athlete/training` },
				fetch,
			)(structuredClone(arg)),
		goto: async () => null,
	} as unknown as StravaCollectContext["page"];
}

/** Use the real host model for each sync; retain values (not merely key sets). */
async function journey(host: Host, steps: readonly Step[]): Promise<void> {
	const source = Array.from({ length: 25 }, (_, i) => row(i + 1, i));
	const kept = {
		positions: {} as Record<string, unknown>,
		gaps: new Map<string, DetailGapStartEntry>(),
	};
	const stored = new Map<string, RecordData>();
	for (const step of steps) {
		if (step.mutate !== undefined) {
			const id = step.mutate;
			source.push(row(100 + id, 30 + id), row(200 + id, id % 9)); // new head and late older record
			source[(id * 7) % 20]!.distance_raw += id; // edit without moving the row
		}
		const page = fakePage(source, step);
		const scope =
			step.since || step.until
				? {
						time_range: {
							...(step.since ? { since: step.since } : {}),
							...(step.until ? { until: step.until } : {}),
						},
					}
				: {};
		let emits = 0;
		const run = await runOnce(
			{
				host,
				manifest: MANIFEST,
				streams: [{ name: STREAM, ...scope }],
				validateRecord,
				timeRangeFieldFor: consentTimeFieldResolver("strava_browser"),
				collect: (ctx) =>
					collectStravaBrowser(
						{
							...ctx,
							page,
							emitRecord: async (stream, data) => {
								if (step.fault === "stop" && ++emits === 3)
									throw new Error("synthetic stop between records");
								await ctx.emitRecord(stream, data);
							},
						},
						FAST,
					),
			},
			kept,
		);
		const decision = host.decide(run);
		if (decision.rows && decision.replaced.includes(STREAM)) stored.clear();
		for (const message of run.messages) {
			if (
				message.type === "RECORD" &&
				message.stream === STREAM &&
				decision.rows
			) {
				const key = String(message.key);
				if (message.op === "delete") stored.delete(key);
				else stored.set(key, message.data);
			}
			if (
				message.type === "STATE" &&
				decision.positions.includes(message.stream)
			)
				kept.positions[message.stream] = message.cursor;
			if (message.type === "DETAIL_GAP_RECOVERED")
				kept.gaps.delete(message.gap_id);
			if (
				message.type === "DETAIL_GAP" &&
				(message.retryable as boolean | undefined) !== false
			) {
				const key = JSON.stringify([message.stream, message.record_key]);
				kept.gaps.set(key, { ...message, gap_id: key } as DetailGapStartEntry);
			}
		}
	}
	const expected = new Map(
		source.map((model) => {
			const record = buildActivityRecord(model);
			assert.ok(record);
			return [record.id, record.distance_m];
		}),
	);
	assert.equal(stored.size, expected.size, "every key stored exactly once");
	for (const [id, distance] of expected)
		assert.equal(
			stored.get(id)?.distance_m,
			distance,
			`newest distance for ${id}`,
		);
}

function stepsFor(seed: number): Step[] {
	const rng = random(seed);
	const faults: Exclude<Step["fault"], undefined>[] = ["page", "row", "stop"];
	const steps: Step[] = [];
	for (let i = 0; i < 3; i++) {
		const kind = rng(4);
		steps.push({
			mutate: i + 1,
			fault: faults.splice(rng(faults.length), 1)[0],
			...(kind & 1 ? { since: date(2 + rng(12)) } : {}),
			...(kind & 2 ? { until: date(18 + rng(10)) } : {}),
		});
	}
	if (rng(2)) steps.push({ mutate: 4, until: date(26) });
	return [...steps, {}, {}];
}

/** Try every subsequence of the short faulty prefix; keep both clean final syncs. */
async function shortest(host: Host, steps: Step[]): Promise<Step[]> {
	const prefix = steps.slice(0, -2);
	const candidates = Array.from({ length: 1 << prefix.length }, (_, bits) =>
		prefix.filter((_, i) => bits & (1 << i)),
	).sort((a, b) => a.length - b.length);
	for (const candidate of candidates) {
		const trial = [...candidate, {}, {}];
		try {
			await journey(host, trial);
		} catch {
			return trial;
		}
	}
	return steps;
}

test("200 seeded multi-sync Strava summary journeys preserve the newest value on each host", {
	timeout: 60_000,
}, async () => {
	let failure:
		| { seed: number; host: Host; steps: Step[]; error: unknown }
		| undefined;
	for (let i = 0; i < 200; i++) {
		const seed = 0x532000 + i;
		const host = HOSTS[i % HOSTS.length]!;
		const steps = stepsFor(seed);
		try {
			await journey(host, steps);
		} catch (error) {
			failure ??= { seed, host, steps, error };
		}
	}
	if (failure) {
		const minimal = await shortest(failure.host, failure.steps);
		assert.fail(
			`seed ${failure.seed} ${failure.host.name}: ${String(failure.error)}; shortest failing sync series ${JSON.stringify(minimal)}`,
		);
	}
});
