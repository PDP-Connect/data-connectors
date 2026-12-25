// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	type BrowserCollectContext,
	consentTimeFieldResolver,
	type DetailGapStartEntry,
	type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { collectLinkedIn } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const STREAM = "connections";
const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
const timeRangeFieldFor = consentTimeFieldResolver("linkedin");
const key = (id: number) => `urn:li:fsd_profile:synthetic${id}`;
type Row = { id: number; day: number; revision: number };
type Step = { mutation?: number; fault?: "page" | "row" | "stop" | "head" | undefined; refresh?: boolean };

function random(seed: number) {
	let state = seed >>> 0;
	return (n: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state % n;
	};
}

// Invented records only; all calls are resolved by this local fixture.
function fakePage(rows: Row[], step: Step) {
	let failed = false;
	let added = false;
	const ok = (_body: object) => ({ _body, _status: 200 });
	return {
		goto: async () => {},
		evaluate: async (_unused: unknown, args: { path: string }) => {
			const url = new URL(args.path, "https://example.invalid");
			if (url.pathname.endsWith("/me")) return ok({
				plainId: 1,
				miniProfile: {
					publicIdentifier: "synthetic-owner",
					dashEntityUrn: "urn:li:fsd_profile:synthetic-owner",
					entityUrn: "urn:li:fs_miniProfile:synthetic-owner",
					objectUrn: "urn:li:member:1",
				},
			});
			if (url.pathname.endsWith("/connectionsSummary/")) return ok({
				numConnections: rows.length,
				entityUrn: "urn:li:fs_relConnectionsSummary:synthetic-owner",
			});
			if (url.pathname.endsWith("/connections")) {
				const start = Number(url.searchParams.get("start"));
				if (step.fault === "page" && start === 40 && !failed) {
					failed = true;
					return { _error: "http_503" };
				}
				if (step.fault === "head" && start === 40 && !added) {
					added = true;
					rows.push({ id: 1000 + (step.mutation ?? 0), day: 1000, revision: 1 });
				}
				const sorted = [...rows].sort((a, b) => b.day - a.day || b.id - a.id);
				return ok({
					paging: { start, count: 40, total: rows.length },
					elements: sorted.slice(start, start + 40).map(row => ({
						connectedMember: key(row.id),
						createdAt: Date.UTC(2024, 0, row.day + 1),
					})),
				});
			}
			if (url.pathname.endsWith("/profiles")) {
				const ids = (url.searchParams.get("ids") ?? "").slice(5, -1).split(",");
				return ok({
					results: Object.fromEntries(ids.map(id => {
						const row = rows.find(row => key(row.id) === id);
						assert.ok(row, "fixture only serves its invented rows");
						const malformed = step.fault === "row" && !failed;
						if (malformed) failed = true;
						return [id, {
							firstName: "Synthetic",
							lastName: String(row.id),
							headline: malformed ? null : `Revision ${row.revision}`,
							occupation: malformed ? null : `Revision ${row.revision}`,
							publicIdentifier: `synthetic-${row.id}`,
						}];
					})),
				});
			}
			assert.fail("Unexpected synthetic fixture route");
		},
	} as unknown as Parameters<typeof collectLinkedIn>[0]["page"];
}

async function journey(host: Host, steps: readonly Step[]) {
	const source: Row[] = Array.from({ length: 41 }, (_, id) => ({ id, day: id, revision: 1 }));
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	const stored = new Map<string, RecordData>();
	for (const step of steps) {
		if (step.mutation !== undefined) {
			const id = step.mutation;
			source.push({ id: 100 + id, day: 100 + id, revision: 1 },
				{ id: 200 + id, day: id % 8, revision: 1 });
			source[(id * 7) % 40]!.revision++;
		}
		let emits = 0;
		const page = fakePage(source, step);
		const run = await runOnce({
			host, manifest: MANIFEST, streams: [STREAM], validateRecord, timeRangeFieldFor,
			collect: ctx => collectLinkedIn({
				...(ctx as unknown as BrowserCollectContext), page,
				emitRecord: async (stream, data) => {
					if (step.fault === "stop" && ++emits === 3)
						throw new Error("synthetic interruption");
					await ctx.emitRecord(stream, data);
				},
			}),
		}, kept, step.refresh);
		const decision = host.decide(run);
		const previous = new Set(stored.keys());
		if (decision.rows && decision.replaced.includes(STREAM)) stored.clear();
		const emitted = new Set<string>();
		for (const message of run.messages) {
			if (message.type === "RECORD" && message.stream === STREAM && decision.rows) {
				const id = String(message.key);
				assert.ok(!emitted.has(id), "no duplicate emission in a sync");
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
		for (const id of previous) assert.ok(stored.has(id), "previously stored row preserved");
		if (!step.fault) {
			assert.equal(run.done.status, "succeeded", run.error ?? "");
			assert.ok(decision.complete.includes(STREAM), "clean full inventory is complete");
			assert.equal(stored.size, source.length);
			for (const row of source) assert.equal(stored.get(key(row.id))?.headline,
				`Revision ${row.revision}`, `newest value for ${row.id}`);
		}
	}
}

function stepsFor(seed: number): Step[] {
	const rng = random(seed);
	const faults: NonNullable<Step["fault"]>[] = ["page", "row", "stop", "head"];
	const steps: Step[] = [];
	for (let i = 0; i < 4; i++) {
		steps.push({
			mutation: i + 1, fault: faults.splice(rng(faults.length), 1)[0],
			refresh: Boolean(rng(2)),
		});
	}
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

test("201 seeded multi-sync LinkedIn connection journeys preserve records and newest values", { timeout: 60_000 }, async t => {
	// LinkedIn exposes no time-range field for any stream. Vary refresh mode
	// instead of sending an unsupported scope that runOnce rejects.
	assert.equal(timeRangeFieldFor(STREAM), null);
	// Only the in-memory fixture runs; courtesy pauses are not exercised here.
	t.mock.method(globalThis, "setTimeout", ((fn: (...args: unknown[]) => void, _ms?: number, ...args: unknown[]) => {
		queueMicrotask(() => fn(...args));
		return {} as ReturnType<typeof setTimeout>;
	}) as typeof setTimeout);
	for (let i = 0; i < 201; i++) {
		const seed = 0x731000 + i;
		const host = HOSTS[i % HOSTS.length]!;
		const steps = stepsFor(seed);
		try { await journey(host, steps); }
		catch (error) {
			const minimal = await shortest(host, steps);
			assert.fail(`seed ${seed} ${host.name}: ${String(error)}; shortest failing sync series ${JSON.stringify(minimal)}`);
		}
	}
});
