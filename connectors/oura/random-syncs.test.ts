// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createConnectorHttpGovernor } from "../../packages/polyfill-connectors/src/connector-http-governor.ts";
import {
	consentTimeFieldResolver,
	type DetailGapStartEntry,
	type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { ouraPacingProfile } from "../../packages/polyfill-connectors/src/provider-profile.ts";
import { HOSTS, server, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { collectOura } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const STREAMS = ["activity", "readiness", "sleep"] as const;
const ENDPOINTS = ["daily_activity", "daily_readiness", "sleep", "daily_sleep"] as const;
type Stream = typeof STREAMS[number];
type Endpoint = typeof ENDPOINTS[number];
const MANIFEST = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")) as SyncPlan["manifest"];
// All three consent_time_field values are day (format: date), not instants.
const date = (offset: number) => new Date(Date.UTC(2026, 0, offset + 1)).toISOString().slice(0, 10);
const id = (endpoint: Endpoint, offset: number) =>
	"00000000-0000-4000-8000-" + ((ENDPOINTS.indexOf(endpoint) + 1) * 1000 + offset).toString(16).padStart(12, "0");
type Row = {
	id: string;
	day: string;
	score?: number | undefined;
	steps?: number | undefined;
	total_sleep_duration?: number | undefined;
};
type Step = {
	pages: number;
	mutate?: number | undefined;
	fault?: "page" | "row" | "stop" | undefined;
	endpoint?: Endpoint | undefined;
};
type Snapshot = {
	endpoint: Endpoint;
	start: string;
	rows: readonly Row[];
	offset: number;
};

function random(seed: number) {
	let state = seed >>> 0;
	return (n: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return (state >>> 8) % n;
	};
}

function madeUpSource() {
	const values = new Map(Array.from({ length: 9 }, (_, i) => [12 * i, 40 + i]));
	const tokens = new Map<string, Snapshot>();
	let nextToken = 0;
	const docs = (endpoint: Endpoint): Row[] =>
		[...values.entries()].sort(([a], [b]) => b - a).map(([offset, value]) => ({
			id: id(endpoint, offset),
			day: date(offset),
			...(endpoint !== "sleep" ? { score: value } : { total_sleep_duration: 3600 + value }),
			...(endpoint === "daily_activity" ? { steps: 1000 + value } : {}),
		}));
	const edit = (offset: number, by: number) => {
		values.set(offset, (values.get(offset) ?? 40) + by);
	};
	return {
		docs,
		edit,
		mutate(n: number) {
			// New head, late day, and correction within the documented
			// 43-day overlap, including on the last unrestricted sync.
			values.set(120 + 3 * n, 60 + n);
			values.set(96 + 2 * n + 1, 50 + n);
			edit(96, n);
		},
		fake(step: Step) {
			let faulted = false;
			// The real Oura path only reads these response members. Avoid
			// allocating HTTP bodies/streams thousands of times in the test.
			const answer = (body: unknown, status = 200): Response => ({
				status,
				headers: { get: () => null },
				text: async () => JSON.stringify(body),
			}) as unknown as Response;
			const fetch = async (input: string | URL): Promise<Response> => {
				const url = new URL(String(input));
				const endpoint = url.pathname.split("/").at(-1) as Endpoint;
				assert.ok(ENDPOINTS.includes(endpoint), "all requests are fixture-only");
				const start = url.searchParams.get("start_date") ?? "2015-01-01";
				const position = url.searchParams.get("next_token");
				const saved = position ? tokens.get(position) : undefined;
				if (position) {
					assert.ok(saved, "a continuation belongs to a saved synthetic page");
					assert.equal(saved.endpoint, endpoint);
					assert.equal(saved.start, start);
				}
				// Deliberately snapshot-stable synthetic positions. A saved
				// tail can return an older value than this run's fresh query.
				// This does not assert that the live API has this property.
				const snapshot = saved ?? { endpoint, start,
					rows: docs(endpoint).filter((row) => row.day >= start), offset: 0 };
				const pageSize = endpoint === "sleep" ? 2 : 3;
				const part = snapshot.rows.slice(snapshot.offset, snapshot.offset + pageSize);
				const offset = snapshot.offset + part.length;
				const more = offset < snapshot.rows.length;
				let continuation: string | null = null;
				if (more) {
					continuation = "fixture-page-" + String(++nextToken);
					tokens.set(continuation, { ...snapshot, offset });
				}
				if (!faulted && step.endpoint === endpoint && step.fault === "page") {
					faulted = true;
					return answer({ error: "synthetic temporary page failure" }, 503);
				}
				const data: unknown[] = [...part];
				if (!faulted && step.endpoint === endpoint && step.fault === "row" && part.length > 0) {
					faulted = true;
					data[0] = { ...part[0], id: null };
				}
				return answer({ data, next_token: continuation });
			};
			return { fetch, faulted: () => faulted };
		},
	};
}

function account(host: Host) {
	const source = madeUpSource();
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	const stored = new Map<Stream, Map<string, RecordData>>(STREAMS.map((stream) => [stream, new Map()]));
	const sync = async (step: Step) => {
		if (step.mutate !== undefined) source.mutate(step.mutate);
		const fake = source.fake(step);
		const originalFetch = globalThis.fetch;
		globalThis.fetch = fake.fetch as typeof globalThis.fetch;
		let emits = 0;
		try {
			const run = await runOnce({
				host, manifest: MANIFEST,
				streams: STREAMS.map((name) => ({ name })),
				validateRecord,
				timeRangeFieldFor: consentTimeFieldResolver("oura"),
				collect: (ctx) => collectOura({
					...ctx,
					credentials: { OURA_PERSONAL_ACCESS_TOKEN: "synthetic-fixture" },
					emitRecord: async (stream, record) => {
						await ctx.emitRecord(stream, record);
						if (++emits === 3 && step.fault === "stop")
							throw new Error("synthetic interruption");
					},
				}, {
					maxPages: step.pages,
					httpGovernor: createConnectorHttpGovernor({
						name: "oura", maxAttempts: 1, pacingInitialIntervalMs: 0,
						profile: ouraPacingProfile(),
					}),
				}),
			}, kept);
			if (step.fault === "page" || step.fault === "row")
				assert.ok(fake.faulted(), "the one-time fault was actually encountered");
			if (step.fault === "stop")
				assert.ok(run.done.threw && emits === 3, "the synthetic stop occurred");
			const decision = host.decide(run);
			if (decision.rows) for (const stream of decision.replaced)
				stored.get(stream as Stream)?.clear();
			for (const m of run.messages) {
				if (m.type === "RECORD" && decision.rows) {
					const records = stored.get(m.stream as Stream);
					assert.ok(records);
					if (m.op === "delete") records.delete(String(m.key));
					else records.set(String(m.key), m.data);
				}
				if (m.type === "STATE" && decision.positions.includes(m.stream))
					kept.positions[m.stream] = m.cursor;
				if (m.type === "DETAIL_GAP_RECOVERED") kept.gaps.delete(m.gap_id);
				if (m.type === "DETAIL_GAP" && (m.retryable as boolean | undefined) !== false) {
					const key = JSON.stringify([m.stream, m.record_key]);
					kept.gaps.set(key, { ...m, gap_id: key } as DetailGapStartEntry);
				}
			}
			return { run, decision };
		} finally {
			globalThis.fetch = originalFetch;
		}
	};
	const assertNewest = () => {
		for (const stream of STREAMS) {
			const endpoint: Endpoint = stream === "sleep" ? stream : stream === "activity" ? "daily_activity" : "daily_readiness";
			const expected = source.docs(endpoint);
			const actual = stored.get(stream)!;
			assert.equal(actual.size, expected.length, stream + ": exact key count");
			const scores = new Map(source.docs("daily_sleep").map((row) => [row.day, row]));
			for (const row of expected) {
				const record = actual.get(row.id);
				assert.ok(record, stream + ": missing " + row.id);
				assert.equal(record.day, row.day);
				if (stream === "sleep") {
					assert.equal(record.total_sleep_duration, row.total_sleep_duration, "newest session duration");
					assert.equal(record.sleep_score, scores.get(row.day)?.score, "newest joined score");
					assert.equal(record.daily_sleep_id, scores.get(row.day)?.id, "joined score id");
				} else {
					assert.equal(record.score, row.score, stream + ": newest score");
					if (stream === "activity") assert.equal(record.steps, row.steps, "newest steps");
				}
			}
		}
	};
	return { source, kept, stored, sync, assertNewest };
}

const clean = (): Step => ({ pages: 100 });

async function journey(host: Host, steps: readonly Step[]) {
	const a = account(host);
	for (const step of steps) await a.sync(step);
	a.assertNewest();
}

function stepsFor(seed: number): Step[] {
	const rng = random(seed);
	const faults: NonNullable<Step["fault"]>[] = ["page", "row", "stop"];
	const steps: Step[] = [{ pages: 1 }]; // establish older-page debt first
	for (let i = 0; i < 3; i++) {
		const fault = faults.splice(rng(faults.length), 1)[0]!;
		steps.push({
			mutate: i + 1, pages: 1 + rng(3), fault,
			...(fault === "stop" ? {} : { endpoint: ENDPOINTS[rng(ENDPOINTS.length)]! }),
		});
	}
	return [...steps, clean(), clean()];
}

/** Keep both clean final syncs; minimize the short, deterministic prefix. */
async function shortest(host: Host, steps: Step[]): Promise<Step[]> {
	const prefix = steps.slice(0, -2);
	const trials = Array.from({ length: 1 << prefix.length }, (_, bits) =>
		prefix.filter((_, i) => bits & (1 << i)),
	).sort((a, b) => a.length - b.length);
	for (const trial of trials) {
		const candidate = [...trial, clean(), clean()];
		try { await journey(host, candidate); }
		catch { return candidate; }
	}
	return steps;
}

test("200 seeded Oura multi-sync journeys preserve the newest values on server, phone and desktop", { timeout: 60000 }, async () => {
	let failure: { seed: number; host: Host; steps: Step[]; error: unknown } | undefined;
	for (let i = 0; i < 200; i++) {
		const seed = 0x0a712000 + i;
		const host = HOSTS[i % HOSTS.length]!;
		const steps = stepsFor(seed);
		try { await journey(host, steps); }
		catch (error) { failure ??= { seed, host, steps, error }; }
	}
	if (failure) {
		const minimal = await shortest(failure.host, failure.steps);
		assert.fail(`seed ${failure.seed} ${failure.host.name}: ${String(failure.error)}; shortest failing sync series ${JSON.stringify(minimal)}`);
	}
});

test("an unreadable identity holds only that stream's old position", async () => {
	const a = account(server);
	await a.sync({ pages: 1 });
	const prior = structuredClone(a.kept.positions.activity);
	const { run, decision } = await a.sync({ pages: 100, fault: "row", endpoint: "daily_activity" });
	assert.ok(run.messages.some((m) => m.type === "SKIP_RESULT" && m.stream === "activity" && m.reason === "stream_collection_failed"));
	assert.ok(!run.messages.some((m) => m.type === "STATE" && m.stream === "activity"));
	assert.deepEqual(a.kept.positions.activity, prior);
	assert.ok(decision.positions.includes("readiness"), "healthy sibling makes progress");
	await a.sync(clean());
	await a.sync(clean());
	a.assertNewest();
});

test("a corrected fresh value wins over an older overlapping tail snapshot", async () => {
	const a = account(server);
	await a.sync({ pages: 1 });
	a.source.edit(60, 19);
	await a.sync(clean());
	const updated = a.source.docs("daily_activity").find((row) => row.day === date(60))!;
	assert.equal(a.stored.get("activity")?.get(updated.id)?.steps, updated.steps);
	const score = a.source.docs("daily_sleep").find((row) => row.day === date(60))!;
	assert.equal(a.stored.get("sleep")?.get(id("sleep", 60))?.sleep_score, score.score);
	a.assertNewest();
});

