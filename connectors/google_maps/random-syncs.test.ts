// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { consentTimeFieldResolver, type DetailGapStartEntry, type RecordData } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { collectGoogleMaps } from "./index.ts";
import { parseGoogleMapsExport } from "./parsers.ts";
import { validateRecord } from "./schemas.ts";

const MANIFEST = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")) as SyncPlan["manifest"];
type Stream = "timeline_points" | "timeline_segments";
type Model = { day: number; value: number };
type Step = { mutation?: number | undefined; fault?: "row" | "stop" | "file" | undefined; since?: string | undefined; until?: string | undefined };
const date = (d: number) => new Date(Date.UTC(2026, 0, d + 1, 12)).toISOString();
const fileName = (stream: Stream) => stream === "timeline_points" ? "Records.json" : "Timeline.json";
const field = (stream: Stream) => stream === "timeline_points" ? "timestamp" : "start_time";
const valueField = (stream: Stream) => stream === "timeline_points" ? "accuracy_meters" : "probability";
const point = (row: Model, invalid: boolean) => ({
	...(invalid ? {} : { timestampMs: String(Date.parse(date(row.day))) }),
	latitudeE7: 123, longitudeE7: 456, accuracy: row.value,
});
const segment = (row: Model, invalid: boolean) => ({
	...(invalid ? {} : { startTime: date(row.day) }),
	endTime: new Date(Date.parse(date(row.day)) + 60_000).toISOString(),
	visit: { topCandidate: { placeId: "fictional-place", probability: row.value, placeLocation: { latLng: "0.0000123°, 0.0000456°" } } },
});
const artifact = (stream: Stream, models: Model[], bad: boolean) => JSON.stringify(stream === "timeline_points"
	? { locations: models.map((r, i) => point(r, bad && i === 0)) }
	: { semanticSegments: models.map((r, i) => segment(r, bad && i === 0)) });

function random(seed: number) {
	let state = seed >>> 0;
	return (n: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return (state >>> 8) % n;
	};
}
async function journey(host: Host, stream: Stream, steps: readonly Step[]) {
	const root = await mkdtemp(join(tmpdir(), "gm-fictional-"));
	try {
		await mkdir(join(root, "current"));
		await mkdir(join(root, "older"));
		const source: Model[] = Array.from({ length: 4 }, (_, i) => ({ day: 2 + i, value: .1 + i * .1 }));
		const older = [{ ...source[0]! }, { day: 0, value: .4 }];
		let oldPresent = false;
		const stored = new Map<string, RecordData>();
		const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
		for (const step of steps) {
			const n = step.mutation;
			if (n !== undefined) {
				source.push({ day: 10 + n, value: .2 + n * .1 });
				source[n % 4]!.value = .8 + n * .01;
				if (n === 2) oldPresent = true; // late upload of older artifact, current stays available
			}
			const currentPath = join(root, "current", fileName(stream));
			await writeFile(currentPath, artifact(stream, source, step.fault === "row"));
			if (oldPresent) await writeFile(join(root, "older", fileName(stream)), artifact(stream, older, false));
			const brokenDir = join(root, "broken");
			if (step.fault === "file") {
				await mkdir(brokenDir, { recursive: true });
				await writeFile(join(brokenDir, fileName(stream)), "{");
			} else await rm(brokenDir, { force: true, recursive: true });
			const scope = step.since || step.until ? { time_range: {
				...(step.since ? { since: step.since } : {}),
				...(step.until ? { until: step.until } : {}),
			} } : {};
			let emitted = 0;
			const run = await runOnce({
				host, manifest: MANIFEST, streams: [{ name: stream, ...scope }], validateRecord,
				timeRangeFieldFor: consentTimeFieldResolver("google_maps"),
				collect: ctx => collectGoogleMaps({
					...ctx,
					emitRecord: async (s, data, options) => {
						if (step.fault === "stop" && ++emitted === 3) throw new Error("fictional stop");
						await ctx.emitRecord(s, data, options);
					},
				}, root),
			}, kept);
			const decision = host.decide(run);
			if (decision.rows && decision.replaced.includes(stream)) stored.clear();
			const seen = new Set<string>();
			for (const message of run.messages) {
				if (message.type === "RECORD" && message.stream === stream && decision.rows) {
					const key = String(message.key);
					assert.ok(!seen.has(key), "duplicate in one import " + key);
					seen.add(key);
					if (message.op === "delete") stored.delete(key);
					else stored.set(key, message.data);
				}
				if (message.type === "STATE" && decision.positions.includes(message.stream)) kept.positions[message.stream] = message.cursor;
			}
		}
		const expected = new Map<number, Model>([
			...(oldPresent ? older.map(r => [r.day, r] as const) : []),
			...source.map(r => [r.day, r] as const),
		]);
		assert.equal(stored.size, expected.size, "one record per expected instant");
		for (const [day, row] of expected) {
			const matches = [...stored.values()].filter(r => r[field(stream)] === date(day));
			assert.equal(matches.length, 1, "exact key at " + date(day));
			assert.equal(matches[0]![valueField(stream)], row.value, "newest value at " + date(day));
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}
function stepsFor(seed: number): Step[] {
	const rng = random(seed);
	const faults: NonNullable<Step["fault"]>[] = ["row", "stop", "file"];
	const steps: Step[] = [{}];
	for (let n = 1; n <= 3; n++) {
		const kind = rng(4);
		steps.push({ mutation: n, fault: faults.splice(rng(faults.length), 1)[0]!,
			...(kind & 1 ? { since: date(1 + rng(4)) } : {}),
			...(kind & 2 ? { until: date(6 + rng(5)) } : {}),
		});
	}
	return [...steps, {}, {}];
}
async function shortest(host: Host, stream: Stream, steps: Step[]) {
	const prefix = steps.slice(0, -2);
	const candidates = Array.from({ length: 1 << prefix.length }, (_, bits) =>
		prefix.filter((_, i) => bits & (1 << i)),
	).sort((a, b) => a.length - b.length);
	for (const candidate of candidates) {
		const trial = [...candidate, {}, {}];
		try { await journey(host, stream, trial); } catch { return trial; }
	}
	return steps;
}

test("216 seeded Google Maps export journeys retain newest co-present artifact values", { timeout: 60_000 }, async () => {
	for (let i = 0; i < 216; i++) {
		const seed = 0x34be00 + i;
		const host = HOSTS[i % HOSTS.length]!;
		const stream = i % 2 ? "timeline_segments" : "timeline_points";
		const steps = stepsFor(seed);
		try { await journey(host, stream, steps); } catch (error) {
			const minimal = await shortest(host, stream, steps);
			assert.fail(`seed ${seed} ${host.name} ${stream}: ${String(error)}; shortest failure ${JSON.stringify(minimal)}`);
		}
	}
});
for (const host of HOSTS) for (const stream of ["timeline_points", "timeline_segments"] as const) {
	test(`widen end date after an older export is added on ${host.name}: ${stream}`, async () => {
		await journey(host, stream, [{ until: date(4) }, { mutation: 2, until: date(6) }, {}, {}]);
	});
}

for (const host of HOSTS) {
	test(`selected point resources then whole export on ${host.name}`, async () => {
		const root = await mkdtemp(join(tmpdir(), "gm-fictional-resources-"));
		try {
			const source = [{ day: 2, value: .1 }, { day: 3, value: .2 }];
			const body = artifact("timeline_points", source, false);
			await writeFile(join(root, "Records.json"), body);
			const parsed = parseGoogleMapsExport(JSON.parse(body));
			const key = parsed.points[0]!.id;
			const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
			const stored = new Set<string>();
			for (const streams of [[{ name: "timeline_points", resources: [key] }], ["timeline_points"]] satisfies Array<SyncPlan["streams"]>) {
				const run = await runOnce({
					host, manifest: MANIFEST, streams, validateRecord,
					timeRangeFieldFor: consentTimeFieldResolver("google_maps"),
					collect: ctx => collectGoogleMaps(ctx, root),
				}, kept);
				const decision = host.decide(run);
				for (const m of run.messages) {
					if (m.type === "STATE" && decision.positions.includes(m.stream)) kept.positions[m.stream] = m.cursor;
					if (m.type === "RECORD" && decision.rows && m.op !== "delete") stored.add(String(m.key));
				}
			}
			assert.deepEqual([...stored].sort(), parsed.points.map(r => r.id).sort());
		} finally { await rm(root, { recursive: true, force: true }); }
	});
}
