// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The real file importer across successive tiny, wholly invented Takeout exports. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setConnectorDiagnosticSink } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import { consentTimeFieldResolver, type RecordData } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { csv, jsonMember, minute, partName, profileMember, truncatedJson, type JsonObject } from "./__fixtures__/synthetic-export.ts";
import { writeZip, type ZipMember } from "./__fixtures__/zip.ts";
import { collectFitbit } from "./collect.ts";
import { validateRecord } from "./schemas.ts";

const manifest = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")) as SyncPlan["manifest"];
const streams = ["activities", "daily_summaries", "sleep"] as const;
type Stream = typeof streams[number];
type Fault = "member" | "row" | "stop";
interface Step { mutate?: 1 | 2; since?: string; until?: string; fault?: Fault }
interface Row { id: number; day: number; minute: number; value: number }
const row = (id: number, day: number, value = id + 10, minute = 0): Row => ({ id, day, value, minute });
const instant = (day: number, min = 0) => new Date(Date.UTC(2026, 2, day + 1, 12, min)).toISOString();
const date = (day: number) => instant(day).slice(0, 10);
const mdy = (day: number, min = 0) => {
	const iso = instant(day, min);
	return iso.slice(5, 7) + "/" + iso.slice(8, 10) + "/" + iso.slice(2, 4) + " " + iso.slice(11, 19);
};
const bound = (stream: Stream, day: number) => stream === "activities" ? instant(day) : date(day);

function random(seed: number) {
	let state = seed >>> 0;
	return (n: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state % n;
	};
}

function stepsFor(seed: number, stream: Stream): Step[] {
	const rng = random(seed);
	const scope = (): Pick<Step, "since" | "until"> => {
		const mode = rng(4);
		// Manifest: start_time is date-time, both other fields are calendar dates.
		return {
			...(mode & 1 ? { since: bound(stream, rng(4)) } : {}),
			...(mode & 2 ? { until: bound(stream, 4 + rng(5)) } : {}),
		};
	};
	const steps: Step[] = [
		scope(),
		{ ...scope(), mutate: 1, fault: rng(2) ? "row" : "member" },
		{ mutate: 2, fault: "stop" },
	];
	if (rng(2)) steps.push(scope());
	return [...steps, {}, {}];
}

function sourceRows(stream: Stream, source: readonly Row[], fault?: Fault): JsonObject[] {
	return source.map((r, i) => {
		const unreadable = i === 1 && fault === "row";
		switch (stream) {
			case "activities":
				return {
					logId: 21000000000 + r.id, activityName: "Run", distance: r.value,
					distanceUnit: "Kilometer", duration: 60000,
					startTime: unreadable ? "not a date" : mdy(r.day, r.minute),
				};
			case "sleep":
				return {
					logId: 31000000000 + r.id, dateOfSleep: unreadable ? "not a date" : date(r.day),
					mainSleep: true, minutesAsleep: r.value, minutesAwake: 10,
				};
			case "daily_summaries":
				return minute(unreadable ? "not a date" : mdy(r.day, r.minute), String(r.value));
		}
	});
}

function members(stream: Stream, source: readonly Row[], fault?: Fault): ZipMember[] {
	const rows = sourceRows(stream, source, fault);
	const name = stream === "activities" ? "exercise-0.json" :
		stream === "sleep" ? "sleep-2026-03-01.json" : "steps-2026-03-01.json";
	const main = jsonMember(name, rows);
	const files: ZipMember[] = [{ ...main, method: "store",
		data: fault === "member" ? truncatedJson(rows, 2) : main.data }];
	if (stream === "daily_summaries")
		files.push({ name: profileMember(), method: "store", data: csv([["timezone"], ["UTC"]], "\r\n") });
	return files;
}

function oracle(stream: Stream, source: readonly Row[]) {
	const expected = new Map<string, number>();
	for (const r of source) {
		const id = stream === "daily_summaries" ? date(r.day) :
			String((stream === "activities" ? 21000000000 : 31000000000) + r.id);
		const value = stream === "activities" ? r.value * 1000 : stream === "sleep" ? r.value * 60 : r.value;
		expected.set(id, stream === "daily_summaries" ? (expected.get(id) ?? 0) + value : value);
	}
	return expected;
}
const metric: Record<Stream, string> = {
	activities: "distance_m", daily_summaries: "steps", sleep: "asleep_duration_s",
};

async function journey(path: string, host: Host, stream: Stream, steps: readonly Step[]) {
	const source: Row[] = [row(1, 0), row(2, 2), row(3, 3), row(4, 4), row(5, 5)];
	const stored = new Map<string, RecordData>();
	const kept: Parameters<typeof runOnce>[1] = { positions: {}, gaps: new Map() };
	const trace: unknown[] = [];
	let stopped = false;
	let failureReported = false;
	for (const step of steps) {
		if (step.mutate === 1) {
			source.push(row(6, 8), row(7, 1)); // new and late record
			source[2]!.value += 10; // a correction to an existing record/day
			if (stream === "daily_summaries") source.push(row(8, 2, 17, 1)); // more minutes on an old day
		}
		if (step.mutate === 2) source.push(row(9, 9), row(10, 10), row(11, 11));
		writeZip(path, members(stream, source, step.fault));
		const time_range = { ...(step.since ? { since: step.since } : {}), ...(step.until ? { until: step.until } : {}) };
		let emits = 0;
		const run = await runOnce({
			host, manifest, streams: [{
				name: stream, ...(Object.keys(time_range).length ? { time_range } : {}),
			}],
			validateRecord, timeRangeFieldFor: consentTimeFieldResolver("fitbit"),
			collect: ctx => collectFitbit({
				...ctx,
				emitRecord: async (name, data) => {
					if (step.fault === "stop" && ++emits === 3) {
						stopped = true;
						throw new Error("synthetic stop between records");
					}
					await ctx.emitRecord(name, data);
				},
			}),
		}, kept);
		if (step.fault === "member" || step.fault === "row")
			failureReported ||= run.messages.some(m => m.type === "SKIP_RESULT") || run.done.status === "failed";
		for (const message of run.messages)
			if (message.type === "STATE") {
				const cursor = message.cursor as { exported_at?: string; daily_months?: Record<string, Record<string, number>> };
				assert.equal(cursor.exported_at, "2026-09-20T08:15:00.000Z", "the saved place holds the export time");
				for (const place of Object.values(cursor.daily_months ?? {}))
					for (const [month, mask] of Object.entries(place)) {
						assert.match(month, /^\d{4}-\d{2}$/, "one mask per month");
						assert.ok(Number.isInteger(mask) && mask > 0 && mask <= 0x7fffffff);
					}
			}
		const decision = host.decide(run);
		for (const message of run.messages)
			if (message.type === "STATE" && decision.positions.includes(message.stream))
				kept.positions[message.stream] = message.cursor;
		if (decision.rows && decision.replaced.includes(stream)) stored.clear();
		for (const message of run.messages) {
			if (message.type === "RECORD" && message.stream === stream && decision.rows) {
				const id = String(message.key);
				assert.equal(id, message.data.id, "unchanged source identity");
				if (message.op === "delete") stored.delete(id);
				else stored.set(id, message.data);
			}
		}
		trace.push({ step, end: run.done, error: run.error, stored: stored.size });
	}
	const expected = [...oracle(stream, source)].sort();
	const actual = [...stored].map(([id, data]) => [id, data[metric[stream]]]).sort();
	return { mismatch: JSON.stringify(actual) !== JSON.stringify(expected), expected, actual, trace, stopped, failureReported };
}

async function shortest(path: string, host: Host, stream: Stream, steps: Step[]) {
	const prefix = steps.slice(0, -2);
	const candidates = Array.from({ length: 1 << prefix.length }, (_, mask) =>
		[...prefix.filter((_, i) => mask & (1 << i)), ...steps.slice(-2)]).sort((a, b) => a.length - b.length);
	for (const candidate of candidates) {
		try {
			const result = await journey(path, host, stream, candidate);
			if (result.mismatch) return { steps: candidate, ...result };
		} catch (error) {
			return { steps: candidate, error: String(error) };
		}
	}
	try { return { steps, ...await journey(path, host, stream, steps) }; }
	catch (error) { return { steps, error: String(error) }; }
}

test("216 seeded Fitbit uploads retain every newest value once on each host", { timeout: 60000 }, async () => {
	const root = mkdtempSync(join(tmpdir(), "fitbit-random-"));
	const previous = process.env.FITBIT_EXPORT_DIR;
	process.env.FITBIT_EXPORT_DIR = root;
	// All diagnostic inputs are synthetic; don't flood the test runner.
	setConnectorDiagnosticSink(() => {});
	try {
		const path = join(root, partName(1));
		for (let i = 0; i < 216; i++) {
			const seed = 0x462500 + i;
			const host = HOSTS[i % HOSTS.length]!;
			const stream = streams[Math.floor(i / HOSTS.length) % streams.length]!;
			const steps = stepsFor(seed, stream);
			let result: Awaited<ReturnType<typeof journey>> | undefined;
			try { result = await journey(path, host, stream, steps); }
			catch (error) {
				assert.fail(JSON.stringify({ seed, host: host.name, stream, error: String(error), shortest: await shortest(path, host, stream, steps) }));
			}
			assert.ok(result, "journey returned a result");
			if (!result.stopped || !result.failureReported)
				assert.fail(JSON.stringify({ seed, host: host.name, stream, steps, fixtureFault: "injected stop or bad member/row was not reported", trace: result.trace }));
			if (result.mismatch)
				assert.fail(JSON.stringify({ seed, host: host.name, stream, shortest: await shortest(path, host, stream, steps) }));
		}
	} finally {
		setConnectorDiagnosticSink(undefined);
		if (previous === undefined) delete process.env.FITBIT_EXPORT_DIR;
		else process.env.FITBIT_EXPORT_DIR = previous;
		rmSync(root, { recursive: true, force: true });
	}
});

// A partial import can stage a valid union cursor, but none of these hosts
// commits a skipped stream's state. Never hand a discarded cursor back as
// if it were persisted by the host.
for (const host of HOSTS) {
	test(`Fitbit missing-only partial cursor is not committed on ${host.name}`, async () => {
		const root = mkdtempSync(join(tmpdir(), "fitbit-partial-position-"));
		const previous = process.env.FITBIT_EXPORT_DIR;
		process.env.FITBIT_EXPORT_DIR = root;
		setConnectorDiagnosticSink(() => {});
		try {
			const kept: Parameters<typeof runOnce>[1] = { positions: {}, gaps: new Map() };
			const plan = { host, manifest, streams: ["daily_summaries"], validateRecord,
				timeRangeFieldFor: consentTimeFieldResolver("fitbit"), collect: collectFitbit };
			const all = Array.from({ length: 15 }, (_, i) => row(i + 1, i));
			const firstPath = join(root, partName(1, 1, "20260920T081500Z"));
			writeZip(firstPath, members("daily_summaries", all));
			const first = await runOnce(plan, kept);
			assert.ok(host.decide(first).positions.includes("daily_summaries"));
			const before = first.messages.find(m => m.type === "STATE");
			assert.ok(before && before.type === "STATE");
			kept.positions.daily_summaries = before.cursor;
			rmSync(firstPath);
			writeZip(join(root, partName(1, 1, "20260921T081500Z")), members("daily_summaries", [...all.slice(7), row(16, 15)]));
			const partial = await runOnce(plan, kept);
			assert.equal(partial.done.status, "succeeded");
			assert.ok(partial.messages.some(m => m.type === "SKIP_RESULT" && m.stream === "daily_summaries"));
			const candidate = partial.messages.find(m => m.type === "STATE");
			assert.ok(candidate && candidate.type === "STATE");
			const cursor = candidate.cursor as { exported_at: string; daily_months: Record<string, Record<string, number>> };
			assert.equal(cursor.exported_at, "2026-09-21T08:15:00.000Z");
			assert.equal(cursor.daily_months.steps?.["2026-03"], (1 << 16) - 1);
			const decision = host.decide(partial);
			assert.ok(!decision.complete.includes("daily_summaries"), "the partial report remains visible");
			assert.ok(!decision.positions.includes("daily_summaries"), "the host does not commit the candidate");
		} finally {
			setConnectorDiagnosticSink(undefined);
			if (previous === undefined) delete process.env.FITBIT_EXPORT_DIR;
			else process.env.FITBIT_EXPORT_DIR = previous;
			rmSync(root, { recursive: true, force: true });
		}
	});
}
