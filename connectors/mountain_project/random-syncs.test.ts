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
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { collectMountainProject, type MountainProjectCollectContext, type MpResponse } from "./index.ts";
import { ORIGIN, TICK_COLUMNS } from "./parsers.ts";
import { validateRecord } from "./schemas.ts";

const STREAM = "ticks";
const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
const timeRangeFieldFor = consentTimeFieldResolver("mountain_project");
const account = "999999999999";
const profilePath = `/user/${account}/fictional-fixture`;
const day = (i: number) => new Date(Date.UTC(2026, 0, i + 1, 12)).toISOString().slice(0, 10);
const route = (id: number) => String(900000000 + id);
type Row = { routeId: number; day: number; notes: string };
type Step = { mutation?: number | undefined; fault?: "export" | "row" | "stop" | undefined; since?: string | undefined; until?: string | undefined };
function random(seed: number) {
	let state = seed >>> 0;
	return (n: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state % n;
	};
}
const ordered = (rows: Row[]) => [...rows].sort((a, b) => b.day - a.day);
const csvCell = (value: string) => `"${value.replaceAll('"', '""')}"`;

// All routes and accounts are invented. The URL-shaped values are schema
// fixtures; no browser, network, real sign-in or activity data is involved.
function fakePage(source: Row[], step: Step): MountainProjectCollectContext["page"] {
	const response = (body: string, path: string, contentType: string, status = 200): MpResponse =>
		({ kind: "response", body, url: ORIGIN + path, contentType, status });
	return {
		goto: async () => null,
		url: () => ORIGIN + "/",
		evaluate: async (_fn: unknown, args: { op: string; path?: string }) => {
			if (args.op === "origin") return ORIGIN;
			if (args.op === "session") return {
				origin: ORIGIN, config: { isLoggedIn: 1, userId: account },
			};
			if (args.op === "fetch" && typeof args.path === "string") {
				if (args.path === `/user/${account}`) return response(
					`<html><head><link rel="canonical" href="${ORIGIN}${profilePath}"></head><body><div id="user-info"><h2>Fictional Fixture</h2></div><a href="${profilePath}/ticks">View All ${source.length}</a></body></html>`,
					profilePath, "text/html");
				if (args.path === profilePath + "/tick-export") {
					if (step.fault === "export") return response("Unavailable", args.path, "text/plain", 503);
					const lines = ordered(source).map((row, i) => {
						if (step.fault === "row" && i === 1) return '"unreadable"';
						const values = [
							day(row.day), "Fictional Route", "5.8", row.notes,
							`${ORIGIN}/route/${route(row.routeId)}/fictional`,
							"1", "Fictional Area", "3", "3", "Lead", "Redpoint",
							"Sport", "5.8", "30", "2100",
						];
						return values.map(csvCell).join(",");
					});
					return response([TICK_COLUMNS.join(","), ...lines].join("\r\n"), args.path, "text/csv");
				}
			}
			assert.fail("Unexpected fixture operation");
		},
	} as unknown as MountainProjectCollectContext["page"];
}

async function journey(host: Host, steps: readonly Step[]) {
	const source: Row[] = Array.from({ length: 6 }, (_, i) => ({
		routeId: i + 1, day: i + 10, notes: "Original",
	}));
	// Two indistinguishable tick rows on the same route and day are two
	// observations, identified by their ordinal, not a deduplicated row.
	source.push({ routeId: 1, day: 10, notes: "Original" });
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	const stored = new Map<string, RecordData>();
	for (const [index, step] of steps.entries()) {
		if (step.mutation !== undefined) {
			const id = step.mutation;
			source.push({ routeId: 100 + id, day: 20 + id, notes: "New" },
				{ routeId: 200 + id, day: id % 5, notes: "Late" });
			source[id % 5]!.notes = `Edited note ${id}`;
		}
		const time_range = {
			...(step.since ? { since: step.since } : {}),
			...(step.until ? { until: step.until } : {}),
		};
		const streams = [{ name: STREAM, ...(step.since || step.until ? { time_range } : {}) }];
		const page = fakePage(source, step);
		let emits = 0;
		const run = await runOnce({
			host, manifest: MANIFEST, streams, validateRecord, timeRangeFieldFor,
			isTombstone: (_stream, data) => data.deleted === true,
			collect: ctx => collectMountainProject({
				...ctx, page,
				emitRecord: async (stream, data) => {
					if (step.fault === "stop" && ++emits === 3)
						throw new Error("Synthetic interruption");
					await ctx.emitRecord(stream, data);
				},
			}, { requestDelayMs: 0 }),
		}, kept);
		const decision = host.decide(run);
		const previous = new Set(stored.keys());
		if (decision.rows && decision.replaced.includes(STREAM)) stored.clear();
		const emitted = new Set<string>();
		for (const message of run.messages) {
			if (message.type === "RECORD" && message.stream === STREAM && decision.rows) {
				const id = String(message.key);
				assert.ok(!emitted.has(id), "no duplicate ordinal in a sync");
				emitted.add(id);
				assert.notEqual(message.op, "delete");
				stored.set(id, message.data);
			}
			if (message.type === "STATE" && decision.positions.includes(message.stream))
				kept.positions[message.stream] = message.cursor;
			if (message.type === "DETAIL_GAP_RECOVERED") kept.gaps.delete(message.gap_id);
			if (message.type === "DETAIL_GAP" && (message as { retryable?: boolean }).retryable !== false) {
				const id = JSON.stringify([message.stream, message.record_key]);
				kept.gaps.set(id, { ...message, gap_id: id } as DetailGapStartEntry);
			}
		}
		for (const id of previous) assert.ok(stored.has(id), "preserve previously accepted ticks");
		if (index === steps.length - 1) {
			assert.equal(run.done.status, "succeeded", run.error ?? "");
			const seen = new Map<string, number>();
			assert.equal(stored.size, source.length);
			for (const row of ordered(source)) {
				const base = `${route(row.routeId)}:${day(row.day)}`;
				const n = (seen.get(base) ?? 0) + 1;
				seen.set(base, n);
				assert.equal(stored.get(`${base}:${n}`)?.notes, row.notes, `newest notes for ${base}:${n}`);
			}
		}
	}
}
function stepsFor(seed: number): Step[] {
	const rng = random(seed);
	const faults: NonNullable<Step["fault"]>[] = ["export", "row", "stop"];
	const steps: Step[] = [];
	for (let i = 0; i < 3; i++) {
		const kind = rng(4);
		steps.push({
			mutation: i + 1, fault: faults.splice(rng(faults.length), 1)[0],
			...(kind & 1 ? { since: day(4 + rng(6)) } : {}),
			...(kind & 2 ? { until: day(15 + rng(5)) } : {}),
		});
	}
	if (rng(2)) steps.push({ mutation: 4 });
	return [...steps, {}, {}];
}
async function shortest(host: Host, steps: Step[]): Promise<Step[]> {
	const prefix = steps.slice(0, -2);
	const candidates = Array.from({ length: 1 << prefix.length }, (_, bits) =>
		prefix.filter((_, i) => bits & (1 << i))).sort((a, b) => a.length - b.length);
	for (const candidate of candidates) {
		const trial = [...candidate, {}, {}];
		try { await journey(host, trial); } catch { return trial; }
	}
	return steps;
}
test("201 seeded whole-export Mountain Project tick journeys through host policies", { timeout: 60_000 }, async t => {
	t.mock.method(globalThis, "setTimeout", ((fn: (...args: unknown[]) => void, _ms?: number, ...args: unknown[]) => {
		queueMicrotask(() => fn(...args));
		return {} as ReturnType<typeof setTimeout>;
	}) as typeof setTimeout);
	for (let i = 0; i < 201; i++) {
		const seed = 0x734000 + i;
		const host = HOSTS[i % HOSTS.length]!;
		const steps = stepsFor(seed);
		try { await journey(host, steps); }
		catch (error) {
			const minimal = await shortest(host, steps);
			assert.fail(`seed ${seed} ${host.name}: ${String(error)}; shortest failing sync series ${JSON.stringify(minimal)}`);
		}
	}
});
