// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { consentTimeFieldResolver, type DetailGapStartEntry, type RecordData } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { fixtureData, polarApi, type SiteData } from "./fake-polar.ts";
import { collectPolarFlow } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const STREAM = "training_sessions";
const manifest = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")) as SyncPlan["manifest"];
const day = (i: number) => new Date(Date.UTC(2013, 2, 1 + i)).toISOString().slice(0, 10);
type Page = Parameters<typeof collectPolarFlow>[0]["page"];
type Step = { mutation?: number; since?: string; until?: string; fault?: "page" | "row" | "stop" | undefined };

function session(data: SiteData, id: number, date: string, distance: number) {
	return { ...data.training[0], id, startDate: `${date} 08:00:00.000`, hrAvg: 0, distance, duration: 3600000 };
}

function pageFor(data: SiteData, step: Step): Page {
	const location = { origin: "https://flow.polar.com", href: "https://flow.polar.com/diary" };
	let missed = false;
	const fetch = async (url: string, init: RequestInit = {}) => {
		const path = new URL(url, location.origin).pathname;
		const source = polarApi(data)(url, init, true);
		if (!missed && path === "/api/training/history") {
			if (step.fault === "page") {
				missed = true;
				return new Response("temporary synthetic failure", { status: 503 });
			}
			if (step.fault === "row" && source.status === 200) {
				const items = JSON.parse(source.body) as Array<Record<string, unknown>>;
				if (items.length > 0) {
					missed = true;
					items[0] = { ...items[0], id: null };
					return Response.json(items);
				}
			}
		}
		return new Response(source.body || null, {
			status: source.status, headers: source.contentType ? { "content-type": source.contentType } : {},
		});
	};
	return {
		evaluate: async (fn: unknown, arg: unknown) =>
			new Function("location", "fetch", `return (${String(fn)})(arguments[2])`)(location, fetch, structuredClone(arg)),
		goto: async () => null,
	} as unknown as Page;
}

async function journey(host: Host, steps: readonly Step[]) {
	const data = fixtureData();
	data.training = [
		session(data, 1, "2011-01-04", 101),
		session(data, 2, "2011-02-04", 102),
		...Array.from({ length: 8 }, (_, i) => session(data, i + 3, day(i), 300 + i)),
	];
	data.summaries = {};
	data.details = {};
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	const stored = new Map<string, RecordData>();
	for (const [index, step] of steps.entries()) {
		if (step.mutation !== undefined) {
			const n = step.mutation;
			data.training.push(session(data, 100 + n, day(10 + n), 1000 + n));
			data.training.push(session(data, 200 + n, day(n), 2000 + n));
			data.training[4]!.distance = 888 + n; // changed within normal 22-day overlap
		}
		const time_range = { ...(step.since ? { since: step.since } : {}), ...(step.until ? { until: step.until } : {}) };
		let emitted = 0;
		const run = await runOnce({
			host, manifest, streams: [{ name: STREAM, ...(Object.keys(time_range).length ? { time_range } : {}) }],
			validateRecord, timeRangeFieldFor: consentTimeFieldResolver("polar_flow"),
			collect: ctx => collectPolarFlow({
				...ctx,
				page: pageFor(data, step),
				emitRecord: async (stream, data) => {
					if (step.fault === "stop" && ++emitted === 4) throw new Error("synthetic sink interruption");
					await ctx.emitRecord(stream, data);
				},
			}, { requestDelayMs: 0, sleep: async () => {}, now: () => 0 }, new Date(day(15 + index) + "T12:00:00Z")),
		}, kept);
		const decision = host.decide(run);
		if (decision.rows && decision.replaced.includes(STREAM)) stored.clear();
		for (const message of run.messages) {
			if (message.type === "RECORD" && message.stream === STREAM && decision.rows)
				stored.set(String(message.key), message.data);
			if (message.type === "STATE" && decision.positions.includes(message.stream))
				kept.positions[message.stream] = message.cursor;
			if (message.type === "DETAIL_GAP_RECOVERED") kept.gaps.delete(message.gap_id);
			if (message.type === "DETAIL_GAP" && (message.retryable as boolean | undefined) !== false) {
				const key = JSON.stringify([message.stream, message.record_key]);
				kept.gaps.set(key, { ...message, gap_id: key } as DetailGapStartEntry);
			}
		}
	}
	assert.equal(stored.size, data.training.length, "distinct source session ids");
	for (const row of data.training) {
		assert.equal(stored.get(String(row.id))?.distance_m, row.distance, "newest measured distance for " + row.id);
		assert.equal(stored.get(String(row.id))?.start_date, String(row.startDate).slice(0, 10));
	}
}

function stepsFor(seed: number): Step[] {
	let state = seed >>> 0;
	const rng = (max: number) => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) % max;
	const faults: NonNullable<Step["fault"]>[] = ["page", "row", "stop"];
	const steps: Step[] = [];
	for (let i = 0; i < 3; i++) {
		const mode = rng(4);
		const fault = faults.splice(rng(faults.length), 1)[0];
		const until = mode & 2 ? (rng(2) ? day(7 + rng(7)) : "2011-03-01") : undefined;
		let since = mode & 1 ? (rng(2) ? day(rng(3)) : "2011-01-01") : undefined;
		if (since && until && since >= until) since = "2011-01-01";
		steps.push({ mutation: i + 1, fault, ...(since ? { since } : {}), ...(until ? { until } : {}) });
	}
	if (rng(2)) steps.push({ mutation: 4, until: day(11) });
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

test("200 seeded training-session journeys preserve recent changes and older owed days", { timeout: 60_000 }, async () => {
	for (let i = 0; i < 200; i++) {
		const seed = 0x504000 + i;
		const host = HOSTS[i % HOSTS.length]!;
		const steps = stepsFor(seed);
		try { await journey(host, steps); }
		catch (error) { assert.fail(`seed ${seed} ${host.name}: ${String(error)}; shortest failing schedule ${JSON.stringify(await shortest(host, steps))}`); }
	}
});

test("a session that could not be read once is sent later, also when Polar has no summary of it", async () => {
	for (const host of HOSTS)
		await journey(host, [{ mutation: 2, fault: "row", until: "2011-03-01" }, {}, {}]);
});
