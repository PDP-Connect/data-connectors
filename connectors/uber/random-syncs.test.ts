// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	consentTimeFieldResolver,
	type BrowserCollectContext,
	type DetailGapStartEntry,
	type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { RunBudget } from "../../packages/polyfill-connectors/src/run-budget.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { collectAllStreams, type UberPageFetch } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const MANIFEST = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")) as SyncPlan["manifest"];
const day = (i: number) => new Date(Date.UTC(2026, 0, i + 1, 12)).toISOString();
const NO_DELAY = async () => undefined;
type Model = { id: string; date: string; cents: number; profile: "PERSONAL" | "BUSINESS" };
type Stream = "trips" | "receipts";
type Step = { mutate?: number; since?: string; until?: string; fault?: "page" | "detail" | "stop" | undefined; budget?: number };

function random(seed: number) {
	let state = seed >>> 0;
	return (n: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return (state >>> 8) % n;
	};
}
function row(id: string, i: number, profile: Model["profile"]): Model {
	return { id, date: day(i), cents: 1000 + i * 100, profile };
}
function fake(source: Model[], step: Step, refuseBusiness = false) {
	let elapsed = 0;
	let faulted = false;
	const fetchPath: UberPageFetch = async (name, _query, vars) => {
		if (name === "Activities") {
			if (refuseBusiness && vars.profileType === "BUSINESS") return { status: 403, body: "synthetic business unavailable" };
			const list = source.filter(r => r.profile === vars.profileType).sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id));
			// Stable cursor is the last observed ID, not a mutable offset.
			const token = vars.nextPageToken;
			const offset = typeof token === "string" ? list.findIndex(r => r.id === token) + 1 : 0;
			if (step.fault === "page" && offset > 0 && !faulted) {
				faulted = true;
				return { status: 503, body: "synthetic unavailable" };
			}
			const page = list.slice(offset, offset + 3);
			return { status: 200, body: JSON.stringify({ data: { activities: { past: {
				activities: page.map(r => ({ uuid: r.id })), nextPageToken: offset + page.length < list.length ? page.at(-1)!.id : null,
			} } } }) };
		}
		const model = source.find(r => r.id === vars.tripUUID);
		assert.ok(model, "unknown fictional trip");
		assert.ok(name === "GetTrip" || name === "GetReceipt");
		elapsed += 10;
		if (step.fault === "detail" && !faulted) {
			faulted = true;
			return { status: 404, body: "synthetic unavailable" };
		}
		const fare = "$" + (model.cents / 100).toFixed(2);
		if (name === "GetTrip") return { status: 200, body: JSON.stringify({ data: { getTrip: {
			trip: { status: "COMPLETED", beginTripTime: model.date, dropoffTime: model.date, fare },
		} } }) };
		const receiptData = `<span data-testid="fare_line_item_label_trip_fare" class="fare-breakdown-name">Trip fare</span><span data-testid="fare_line_item_amount_trip_fare" class="fare-breakdown-amount">${fare}</span>`;
		return { status: 200, body: JSON.stringify({ data: { getReceipt: { receiptData } } }) };
	};
	return { fetchPath, budget: new RunBudget({ maxWallClockMs: (step.budget ?? 10000) * 10, now: () => elapsed }) };
}

async function journey(host: Host, stream: Stream, steps: readonly Step[]) {
	const source = Array.from({ length: 9 }, (_, i) => row("initial-" + i, i, i < 6 ? "PERSONAL" : "BUSINESS"));
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	const stored = new Map<string, RecordData>();
	for (const step of steps) {
		const n = step.mutate;
		if (n !== undefined) {
			source.push(row("new-" + n, 20 + n, "PERSONAL"), row("late-" + n, 1, "BUSINESS"));
			source[n % 9]!.cents += 150;
		}
		const sourceIO = fake(source, step);
		const scope = stream === "trips" && (step.since || step.until) ? { time_range: {
			...(step.since ? { since: step.since } : {}),
			...(step.until ? { until: step.until } : {}),
		} } : {};
		let emits = 0;
		const run = await runOnce({
			host, manifest: MANIFEST, streams: [{ name: stream, ...scope }], validateRecord,
			timeRangeFieldFor: consentTimeFieldResolver("uber"),
			collect: ctx => collectAllStreams({
				...ctx,
				emitRecord: async (s, data) => {
					if (step.fault === "stop" && ++emits === 3) throw new Error("synthetic stop");
					await ctx.emitRecord(s, data);
				},
			} as BrowserCollectContext, sourceIO.fetchPath, NO_DELAY, sourceIO.budget),
		}, kept);
		const decision = host.decide(run);
		if (decision.rows && decision.replaced.includes(stream)) stored.clear();
		const seen = new Set<string>();
		for (const message of run.messages) {
			if (message.type === "RECORD" && message.stream === stream && decision.rows) {
				const key = String(message.key);
				assert.ok(!seen.has(key), "duplicate in one sync: " + key);
				seen.add(key);
				if (message.op === "delete") stored.delete(key);
				else stored.set(key, message.data);
			}
			if (message.type === "STATE" && decision.positions.includes(message.stream)) kept.positions[message.stream] = message.cursor;
			if (message.type === "DETAIL_GAP_RECOVERED") kept.gaps.delete(message.gap_id);
			if (message.type === "DETAIL_GAP" && (message.retryable as boolean | undefined) !== false) {
				const key = JSON.stringify([message.stream, message.record_key]);
				kept.gaps.set(key, { ...message, gap_id: key } as DetailGapStartEntry);
			}
		}
	}
	assert.equal(stored.size, source.length, "all eligible records retained");
	for (const row of source) {
		const saved = stored.get(row.id);
		assert.equal(saved?.fare_total_cents, row.cents, row.id + " latest fare");
		if (stream === "trips") assert.equal(saved?.requested_at, row.date, row.id + " date");
	}
}
function stepsFor(seed: number): Step[] {
	const rng = random(seed);
	const faults: NonNullable<Step["fault"]>[] = ["page", "detail", "stop"];
	const steps: Step[] = [{}];
	for (let n = 1; n <= 3; n++) {
		const fault = faults.splice(rng(faults.length), 1)[0]!;
		const kind = fault === "stop" ? 0 : rng(4);
		steps.push({ mutate: n, fault, budget: fault === "page" ? 6 : 10,
			...(kind & 1 ? { since: day(rng(4)) } : {}),
			...(kind & 2 ? { until: day(5 + rng(8)) } : {}),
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
		const candidate = [...subset, {}, {}];
		try { await journey(host, stream, candidate); } catch { return candidate; }
	}
	return steps;
}
test("216 seeded Uber multi-sync series retain newest fares and all eligible trips or receipts", { timeout: 60_000 }, async () => {
	for (let i = 0; i < 216; i++) {
		const seed = 0x31be00 + i;
		const host = HOSTS[i % HOSTS.length]!;
		const stream = i % 2 ? "trips" : "receipts";
		const steps = stepsFor(seed);
		try { await journey(host, stream, steps); } catch (error) {
			const minimal = await shortest(host, stream, steps);
			assert.fail(`seed ${seed} ${host.name} ${stream}: ${String(error)}; shortest failure ${JSON.stringify(minimal)}`);
		}
	}
});
for (const host of HOSTS) {
	test(`widen a bounded trip walk on ${host.name}`, async () => {
		await journey(host, "trips", [{ since: day(4), budget: 4 }, { mutate: 1 }, {}, {}]);
	});
}

test("first-page budget keeps a real head checkpoint before the next token exists", async () => {
	const source = Array.from({ length: 6 }, (_, i) => row("head-" + i, i, "PERSONAL"));
	const host = HOSTS.find(h => h.name === "server")!;
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	const one = async () => {
		const io = fake(source, { budget: 1 });
		return runOnce({
			host, manifest: MANIFEST, streams: ["trips"], validateRecord,
			timeRangeFieldFor: consentTimeFieldResolver("uber"),
			collect: ctx => collectAllStreams(ctx as BrowserCollectContext, io.fetchPath, NO_DELAY, io.budget),
		}, kept);
	};
	const first = await one();
	const state = first.messages.find(m => m.type === "STATE" && m.stream === "trips");
	assert.ok(state?.type === "STATE");
	assert.ok(host.decide(first).positions.includes("trips"), "host accepts real checkpoint");
	kept.positions.trips = state.cursor;
	const head = state.cursor as { fresh_ids?: string[]; next_page_token?: string };
	assert.equal(head.next_page_token, undefined);
	assert.deepEqual(head.fresh_ids, ["head-5"]);
	const next = await one();
	const keys = next.messages.flatMap(m => m.type === "RECORD" ? [String(m.key)] : []);
	assert.deepEqual(keys, ["head-4"], "the next sync advances within the head");
});

// A round must actually end even if its budget is smaller than a page.
for (const host of HOSTS.filter(h => h.name !== "desktop")) {
	for (const stream of ["trips", "receipts", "both"] as const) {
		for (const business of ["present", "empty", "refused"] as const) {
			test(`finite rounds (${business}, ${stream}, ${host.name})`, async () => {
				const streams = stream === "both" ? ["trips", "receipts"] : [stream];
				const checkpointStream = stream === "both" ? "trips" : stream;
				const source = Array.from({ length: business === "present" ? 12 : 6 }, (_, i) => row(`round-${i}`, i, i < 6 ? "PERSONAL" : "BUSINESS"));
				for (let budget = 1; budget <= source.length; budget++) {
					const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
					const received = new Set<string>();
					const one = async () => {
						const io = fake(source, { budget: stream === "both" ? budget * 2 : budget }, business === "refused");
						const run = await runOnce({ host, manifest: MANIFEST, streams, validateRecord,
							timeRangeFieldFor: consentTimeFieldResolver("uber"),
							collect: ctx => collectAllStreams(ctx as BrowserCollectContext, io.fetchPath, NO_DELAY, io.budget),
						}, kept);
						const decision = host.decide(run);
						assert.equal(run.done.status, "succeeded");
						const seen = new Set<string>();
						for (const message of run.messages) {
							if (message.type === "RECORD" && decision.rows) {
								const id = `${message.stream}:${String(message.key)}`;
								assert.ok(!seen.has(id)); seen.add(id); received.add(id);
							}
							if (message.type === "STATE" && decision.positions.includes(message.stream)) kept.positions[message.stream] = message.cursor;
						}
						return run.messages.some(m => m.type === "SKIP_RESULT" && m.reason === "trips_run_budget_deferred");
					};
					let unfinished = true;
					for (let i = 0; unfinished && i < source.length + 4; i++) unfinished = await one();
					assert.equal(unfinished, false, `round did not end with budget ${budget}`);
					assert.deepEqual([...received].sort(), streams.flatMap(name => source.map(r => `${name}:${r.id}`)).sort(), `budget ${budget}`);
					assert.deepEqual(kept.positions[checkpointStream] ?? {}, {}, `position after budget ${budget}`);
					const newTrip = row(`new-${budget}`, 35, "PERSONAL");
					source.push(newTrip);
					await one();
					assert.ok(streams.every(name => received.has(`${name}:${newTrip.id}`)), "a fresh round sees the new head");
					source.pop();
				}
			});
		}
	}
}
