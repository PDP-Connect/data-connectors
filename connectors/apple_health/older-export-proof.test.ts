// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Proof test for a standalone older export.
// Each test states what the person should still hold after the syncs;
// each fails against the connector as pinned, for the reason its comment
// gives. No repair code belongs in this file.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	type DetailGapStartEntry,
	type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import {
	runOnce,
	type SyncPlan,
} from "../_conformance/host-model/run-syncs.ts";
import { collectAppleHealth } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
const STREAMS = ["activity", "vital_signs", "workouts"] as const;
const COVERAGE = "coverage_diagnostics";

function memory() {
	return {
		positions: {} as Record<string, unknown>,
		gaps: new Map<string, DetailGapStartEntry>(),
		stored: new Map<string, Map<string, RecordData>>(
			STREAMS.map((s) => [s, new Map()]),
		),
	};
}

/** One import of `xml` as the only upload, kept as `host` would keep it. */
async function sync(
	host: Host,
	dir: string,
	kept: ReturnType<typeof memory>,
	xml: string,
) {
	await writeFile(join(dir, "current.xml"), xml, "utf8");
	const progressLines: string[] = [];
	const run = await runOnce(
		{
			host,
			manifest: MANIFEST,
			streams: [...STREAMS.map((name) => ({ name })), COVERAGE],
			validateRecord,
			collect: (ctx) =>
				collectAppleHealth(dir, {
					...ctx,
					progress: async (message, extra) => {
						progressLines.push(message);
						await ctx.progress(message, extra);
					},
				}),
		},
		kept,
	);
	const decision = host.decide(run);
	if (decision.rows) {
		for (const stream of decision.replaced) {
			kept.stored.get(stream)?.clear();
		}
	}
	for (const msg of run.messages) {
		if (msg.type === "RECORD" && decision.rows) {
			const records = kept.stored.get(msg.stream);
			if (!records) {
				continue;
			}
			if (msg.op === "delete") {
				records.delete(String(msg.key));
			} else {
				records.set(String(msg.data.id), msg.data);
			}
		}
		if (msg.type === "STATE" && decision.positions.includes(msg.stream)) {
			kept.positions[msg.stream] = msg.cursor;
		}
	}
	return { ...run, progressLines };
}

function exportXml(exportedAt: string, body: string): string {
	return `<?xml version="1.0" encoding="UTF-8"?>\n<HealthData locale="en_US">\n <ExportDate value="${exportedAt}"/>\n${body}\n</HealthData>\n`;
}

function steps(value: number, day = "2026-06-05"): string {
	return ` <Record type="HKQuantityTypeIdentifierStepCount" unit="count" creationDate="${day} 08:00:00 +0000" startDate="${day} 08:00:00 +0000" endDate="${day} 08:05:00 +0000" value="${value}"/>`;
}

async function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
	const dir = await mkdtemp(join(tmpdir(), "apple-health-loss-fixture-"));
	try {
		await fn(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

test("an older export imported on its own does not turn a corrected reading back", async () => {
	// The person corrects a step count in Health, exports and imports it,
	// then later imports an older export that is now the only upload (the
	// newer upload was removed, or the old file was uploaded again into a
	// fresh import folder). Nothing the connector saves remembers the
	// newer ExportDate, so the older value upserts over the correction
	// and the receipt still says the import covered everything.
	// random-syncs.test.ts misses this: its older export always sits
	// beside the newer one, where the newest ExportDate wins, and every
	// journey ends on the newest complete export.
	await withDir(async (dir) => {
		for (const host of HOSTS) {
			const kept = memory();
			await sync(
				host,
				dir,
				kept,
				exportXml("2026-07-02 12:00:00 +0000", steps(600)),
			);
			const run = await sync(
				host,
				dir,
				kept,
				exportXml("2026-07-01 12:00:00 +0000", steps(500)),
			);
			const stored = [...kept.stored.get("activity")!.values()];
			assert.equal(stored.length, 1, host.name);
			assert.equal(
				stored[0]?.value,
				600,
				`${host.name}: the correction survives the older export`,
			);
			assert.ok(
				run.messages.some(
					(m) => m.type === "SKIP_RESULT" && m.stream === "activity",
				),
				`${host.name}: the older export is refused or noticed, not silently applied`,
			);
		}
	});
});

function rate(value: number): string {
	return ` <Record type="HKQuantityTypeIdentifierHeartRate" unit="count/min" creationDate="2026-06-05 07:10:00 +0000" startDate="2026-06-05 07:10:00 +0000" endDate="2026-06-05 07:10:01 +0000" value="${value}"/>`;
}
const date = (day: number) => `2026-07-0${day} 12:00:00 +0000`;
const iso = (day: number) => `2026-07-0${day}T12:00:00.000Z`;

test("export dates advance only for complete, present kinds; no date remains ordinary", async () => {
	await withDir(async (dir) => {
		for (const host of HOSTS) {
			const kept = memory();
			const saved = (stream: string) =>
				(kept.positions[stream] as { exported_at?: string } | undefined)
					?.exported_at;
			await sync(host, dir, kept, exportXml(date(2), steps(600) + rate(150)));
			assert.equal(saved("activity"), iso(2));
			assert.equal(saved("vital_signs"), iso(2));
			assert.equal(saved("workouts"), undefined);
			await sync(host, dir, kept, exportXml(date(2), steps(600) + rate(150)));
			assert.equal(saved("activity"), iso(2));
			await sync(host, dir, kept, exportXml(date(3), steps(700)));
			assert.equal(saved("activity"), iso(3));
			assert.equal(saved("vital_signs"), iso(2));
			const mixed = await sync(
				host,
				dir,
				kept,
				exportXml(date(2), steps(500) + rate(155)),
			);
			assert.equal([...kept.stored.get("activity")!.values()][0]?.value, 700);
			assert.equal(
				[...kept.stored.get("vital_signs")!.values()][0]?.value,
				155,
			);
			assert.ok(
				mixed.messages.some(
					(m) =>
						m.type === "RECORD" &&
						m.stream === COVERAGE &&
						m.data.stream === "activity" &&
						m.data.reason === "older_export",
				),
			);
			assert.ok(
				mixed.messages.some(
					(m) =>
						m.type === "SKIP_RESULT" &&
						m.stream === "activity" &&
						m.message?.includes(iso(2)) &&
						m.message?.includes(iso(3)),
				),
			);
			await sync(
				host,
				dir,
				kept,
				exportXml(date(4), steps(800)).replace("</HealthData>", ""),
			);
			assert.equal(saved("activity"), iso(3), "cut export must not stamp");
			await sync(
				host,
				dir,
				kept,
				exportXml(
					date(4),
					steps(800) +
						rate(160).replace(/startDate="[^"]*"/, 'startDate="not-a-date"'),
				),
			);
			assert.equal(
				saved("vital_signs"),
				iso(2),
				"unreadable kind must not stamp",
			);
			assert.equal(saved("activity"), iso(4));
			const noDate = await sync(
				host,
				dir,
				kept,
				exportXml(date(5), steps(900)).replace(/<ExportDate[^>]*\/>/, ""),
			);
			assert.equal(saved("activity"), iso(4));
			assert.equal([...kept.stored.get("activity")!.values()][0]?.value, 900);
			assert.ok(
				noDate.progressLines.some((message) =>
					message.includes("no usable export date"),
				),
			);
		}
	});
});

test("different same-identity measurements are counted, while exact repeats remain ordinary duplicates", async () => {
	await withDir(async (dir) => {
		for (const host of HOSTS) {
			const kept = memory();
			const workout = (distance: string) =>
				` <Workout workoutActivityType="HKWorkoutActivityTypeRunning" duration="30" durationUnit="min" totalDistance="${distance}" totalDistanceUnit="km" startDate="2026-06-05 07:00:00 +0000" endDate="2026-06-05 07:30:00 +0000"/>`;
			const run = await sync(
				host,
				dir,
				kept,
				exportXml(
					date(2),
					[
						rate(150),
						rate(150),
						rate(158),
						workout("5"),
						workout("5"),
						workout("5.2"),
					].join("\n"),
				),
			);
			assert.deepEqual(
				[...kept.stored.get("vital_signs")!.values()].map((r) => r.value),
				[150],
			);
			assert.deepEqual(
				[...kept.stored.get("workouts")!.values()].map(
					(r) => r.total_distance_km,
				),
				[5],
			);
			assert.ok(
				run.progressLines.some((message) =>
					message.includes(
						"2 readings or workouts were left out because the values differed",
					),
				),
				host.name,
			);
		}
	});
});
