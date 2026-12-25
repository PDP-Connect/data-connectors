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
import {
	DataPortabilityApiError,
	GOOGLE_MAPS_DATA_PORTABILITY_RESOURCE_GROUPS,
	type InitiateArchiveInput,
} from "./api.ts";
import { collectGoogleMapsDataPortability } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const STREAM = "archive_jobs";
const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
const timeRangeFieldFor = consentTimeFieldResolver("google_maps_data_portability");
const groups: string[] = [...GOOGLE_MAPS_DATA_PORTABILITY_RESOURCE_GROUPS];
// The phone has no build of this connector: it needs a Google key of its own.
const hosts = HOSTS.filter((host) => host.name !== "phone");
const day = (i: number) => new Date(Date.UTC(2026, 0, i + 1, 12)).toISOString();
type Client = ReturnType<
	NonNullable<
		NonNullable<Parameters<typeof collectGoogleMapsDataPortability>[1]>["clientFactory"]
	>
>;
type Step = { fault?: "poll" | "stop" | "pending" | undefined; since?: string | undefined; until?: string | undefined; newExport?: boolean | undefined };
type Job = { id: string; group: string; created: number; state: "IN_PROGRESS" | "FAILED" | "COMPLETE" };
const key = (job: Job) => `${job.group}:${job.id}`;

function random(seed: number) {
	let state = seed >>> 0;
	return (n: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state % n;
	};
}

// This is a fictional metadata-only service. It does not issue exports,
// sign in, download archives, or receive any actual location records.
function service(jobs: Job[], index: number, step: Step): Client {
	let failed = false;
	return {
		checkAccessType: async () => ({ oneTimeResources: [groups[0]!], timeBasedResources: groups.slice(1) }),
		initiateArchive: async (input: InitiateArchiveInput) => {
			const group = input.resources[0]!;
			assert.ok(groups.includes(group), "invented service grants only its fixture groups");
			const prior = jobs.filter(job => job.group === group).at(-1);
			if (prior && (group === groups[0] || prior.state === "IN_PROGRESS" ||
				!step.newExport || prior.created === index)) {
				throw new DataPortabilityApiError(429, "");
			}
			const job: Job = { group, id: `fictional-${jobs.length + 1}`, created: index, state: "IN_PROGRESS" };
			jobs.push(job);
			return { archiveJobId: job.id, accessType: group === groups[0] ?
				"ACCESS_TYPE_ONE_TIME" : "ACCESS_TYPE_TIME_BASED" };
		},
		getArchiveState: async (id: string) => {
			const job = jobs.find(job => job.id === id);
			assert.ok(job, "only fixture jobs can be polled");
			if (step.fault === "poll" && !failed) {
				failed = true;
				throw new Error("Synthetic temporary poll failure");
			}
			if (job.state === "IN_PROGRESS" && index > job.created && step.fault !== "pending")
				job.state = job.group === groups[0] ? "FAILED" : "COMPLETE";
			return {
				name: `fictional-archive/${job.id}`, state: job.state,
				startTime: day(job.created), exportTime: job.state === "COMPLETE" ? day(job.created + 1) : null,
				urls: job.state === "COMPLETE" ? ["https://example.invalid/fictional.zip"] : [],
			};
		},
	};
}

async function journey(host: Host, steps: readonly Step[]) {
	const jobs: Job[] = [];
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	const stored = new Map<string, RecordData>();
	for (const [index, step] of steps.entries()) {
		const time_range = {
			...(step.since ? { since: step.since } : {}),
			...(step.until ? { until: step.until } : {}),
		};
		const streams = [{ name: STREAM, ...(step.since || step.until ? { time_range } : {}) }];
		const client = service(jobs, index, step);
		let emits = 0;
		const run = await runOnce({
			host, manifest: MANIFEST, streams, validateRecord, timeRangeFieldFor,
			collect: ctx => collectGoogleMapsDataPortability({
				...ctx, scope: { streams },
				emitRecord: async (stream, data) => {
					if (step.fault === "stop" && ++emits === 2)
						throw new Error("Synthetic interruption");
					await ctx.emitRecord(stream, data);
				},
			}, {
				// A dummy fixture input for the injected client only, not a
				// real credential; no token refresh or request is possible.
				env: { GOOGLE_DATAPORTABILITY_ACCESS_TOKEN: "synthetic-fixture-only" },
				clientFactory: () => client,
			}),
		}, kept);
		const decision = host.decide(run);
		const previous = new Set(stored.keys());
		if (decision.rows && decision.replaced.includes(STREAM)) stored.clear();
		const emitted = new Set<string>();
		for (const message of run.messages) {
			if (message.type === "RECORD" && message.stream === STREAM && decision.rows) {
				const id = String(message.key);
				assert.ok(!emitted.has(id), "one row per archive job per sync");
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
		for (const id of previous) assert.ok(stored.has(id), "preserve earlier archive metadata");
		if (index === steps.length - 1) {
			assert.equal(jobs.filter(job => job.group === groups[0]).length, 1,
				"one-time fictional export must not be repeated");
			assert.ok(jobs.some(job => job.state === "FAILED"), "failed export observed");
			assert.ok(jobs.some(job => job.state === "COMPLETE"), "healthy export progresses beside failed one");
			assert.equal(stored.size, jobs.length);
			for (const job of jobs) assert.equal(stored.get(key(job))?.state,
				job.state, `newest observed status for ${key(job)}`);
		}
	}
}
function stepsFor(seed: number): Step[] {
	const rng = random(seed);
	const faults: NonNullable<Step["fault"]>[] = ["poll", "stop", "pending"];
	const steps: Step[] = [{}];
	for (let i = 0; i < 3; i++) {
		const kind = rng(4);
		steps.push({
			fault: faults.splice(rng(faults.length), 1)[0], newExport: i === 2,
			...(kind & 1 ? { since: day(rng(3)) } : {}),
			...(kind & 2 ? { until: day(4 + rng(3)) } : {}),
		});
	}
	return [...steps, {}, {}];
}
async function shortest(host: Host, steps: Step[]): Promise<Step[]> {
	const prefix = steps.slice(1, -2);
	const candidates = Array.from({ length: 1 << prefix.length }, (_, bits) =>
		prefix.filter((_, i) => bits & (1 << i))).sort((a, b) => a.length - b.length);
	for (const candidate of candidates) {
		const trial = [{}, ...candidate, {}, {}];
		try { await journey(host, trial); } catch { return trial; }
	}
	return steps;
}
test("201 seeded fictional Maps export-metadata journeys through host storage policies", { timeout: 60_000 }, async () => {
	assert.ok(groups.length > 1);
	for (let i = 0; i < 201; i++) {
		const seed = 0x733100 + i;
		const host = hosts[i % hosts.length]!;
		const steps = stepsFor(seed);
		try { await journey(host, steps); }
		catch (error) {
			const minimal = await shortest(host, steps);
			assert.fail(`seed ${seed} ${host.name}: ${String(error)}; shortest failing sync series ${JSON.stringify(minimal)}`);
		}
	}
});
