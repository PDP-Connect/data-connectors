// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	consentTimeFieldResolver,
	type DetailGapStartEntry,
	type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { collectActivities } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const STREAM = "activities";
const MANIFEST = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")) as SyncPlan["manifest"];
const HEADER = "Activity ID,Activity Date,Activity Name,Activity Type,Elapsed Time,Distance,Max Heart Rate,Activity Gear,Elapsed Time,Moving Time,Distance,Average Heart Rate,Elevation Gain,Calories";
const day = (offset: number) => new Date(Date.UTC(2026, 0, offset + 1)).toISOString().slice(0, 10);
type Row = { id: number; date: string; name: string; type: string; distance: number };
type Step = { mutate?: number | undefined; lateOnly?: boolean | undefined; since?: string | undefined; until?: string | undefined; fault?: "row" | "stop" | "cut" | undefined };
const fixture = (id: number, offset: number): Row => ({ id, date: day(offset), name: "synthetic title", type: "Run", distance: 1000 + id });
function random(seed: number) {
	let state = seed >>> 0;
	return (n: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return (state >>> 16) % n;
	};
}

// Synthetic stored ZIP with independently dated activities.csv, like a new
// manually uploaded export. The archive timestamp is not the workout date.
function makeStoredZip(
	entries: readonly { name: string; data: Buffer; madeAt?: string }[],
): Buffer {
	const localParts: Buffer[] = [];
	const centralParts: Buffer[] = [];
	let offset = 0;
	for (const entry of entries) {
		const name = Buffer.from(entry.name, "utf8");
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04_03_4b_50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(0, 6);
		local.writeUInt16LE(0, 8);
		local.writeUInt32LE(entry.data.length, 18);
		local.writeUInt32LE(entry.data.length, 22);
		local.writeUInt16LE(name.length, 26);
		localParts.push(local, name, entry.data);

		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02_01_4b_50, 0);
		central.writeUInt16LE(20, 4);
		central.writeUInt16LE(20, 6);
		central.writeUInt16LE(0, 8);
		central.writeUInt16LE(0, 10);
		if (entry.madeAt) {
			const [y = 0, m = 0, d = 0, hour = 0, min = 0] = entry.madeAt
				.split(/\D/)
				.map(Number);
			central.writeUInt16LE((hour << 11) | (min << 5), 12);
			central.writeUInt16LE(((y - 1980) << 9) | (m << 5) | d, 14);
		}
		central.writeUInt32LE(entry.data.length, 20);
		central.writeUInt32LE(entry.data.length, 24);
		central.writeUInt16LE(name.length, 28);
		central.writeUInt32LE(offset, 42);
		centralParts.push(central, name);
		offset += local.length + name.length + entry.data.length;
	}
	const central = Buffer.concat(centralParts);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06_05_4b_50, 0);
	end.writeUInt16LE(entries.length, 8);
	end.writeUInt16LE(entries.length, 10);
	end.writeUInt32LE(central.length, 12);
	end.writeUInt32LE(offset, 16);
	return Buffer.concat([...localParts, central, end]);
}


function archive(rows: Row[], serial: number, fault?: Step["fault"]): Buffer {
	const csv = rows.map((row, i) => [
		row.id, fault === "row" && i === rows.length - 2 ? "unreadable" : `${row.date}T12:00:00+01:00`,
		row.name, row.type, 600, 1, 120, "fixture gear", 600, 580, row.distance, 110, 10, 100,
	].join(","));
	if (fault === "cut") csv[csv.length - 1] = csv.at(-1)!.split(",").slice(0, 4).join(",");
	return makeStoredZip([{
		name: "activities.csv", data: Buffer.from([HEADER, ...csv].join("\n") + "\n"),
		madeAt: `2026-03-${String(serial + 1).padStart(2, "0")}T12:00:00`,
	}]);
}

async function journey(host: Host, dir: string, steps: readonly Step[]): Promise<void> {
	const rows = Array.from({ length: 8 }, (_, i) => fixture(i + 1, 8 + i));
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	const stored = new Map<string, RecordData>();
	for (const [serial, step] of steps.entries()) {
		if (step.mutate !== undefined) {
			const n = step.mutate;
			rows.push(fixture(100 + n, 1 + n)); // late upload
			if (!step.lateOnly) rows.push(fixture(200 + n, 20 + n)); // new head
			const edited = rows[n % 8]!;
			edited.distance += n * 11;
			edited.type = "Walk";
			edited.name = "renamed synthetic title"; // deliberately not a collected field
		}
		await writeFile(join(dir, "fixture.zip"), archive(rows, serial, step.fault));
		const scope = step.since || step.until ? {
			time_range: { ...(step.since ? { since: step.since } : {}), ...(step.until ? { until: step.until } : {}) },
		} : {};
		let emits = 0;
		const run = await runOnce({
			host, manifest: MANIFEST,
			streams: [{ name: STREAM, ...scope }],
			validateRecord, timeRangeFieldFor: consentTimeFieldResolver("strava"),
			collect: (ctx) => collectActivities({
				...ctx,
				emitRecord: async (stream, data) => {
					if (step.fault === "stop" && ++emits === 3) throw new Error("synthetic interruption");
					await ctx.emitRecord(stream, data);
				},
			}, dir, ctx.state.activities as Parameters<typeof collectActivities>[2]),
		}, kept);
		if (step.fault === "stop") assert.equal(emits, 3, "the synthetic interrupt really fired");
		const decision = host.decide(run);
		if (decision.rows && decision.replaced.includes(STREAM)) stored.clear();
		for (const message of run.messages) {
			if (message.type === "RECORD" && message.stream === STREAM && decision.rows) {
				const key = String(message.key);
				assert.equal(message.data.id, key);
				assert.equal("activity_name" in message.data, false);
				assert.equal("name" in message.data, false);
				if (message.op === "delete") stored.delete(key);
				else stored.set(key, message.data);
			}
			if (message.type === "STATE" && decision.positions.includes(message.stream))
				kept.positions[message.stream] = message.cursor;
			if (message.type === "DETAIL_GAP_RECOVERED") kept.gaps.delete(message.gap_id);
			if (message.type === "DETAIL_GAP" && (message.retryable as boolean | undefined) !== false) {
				const key = JSON.stringify([message.stream, message.record_key]);
				kept.gaps.set(key, { ...message, gap_id: key } as DetailGapStartEntry);
			}
		}
	}
	assert.equal(stored.size, rows.length, "every source key stored exactly once");
	for (const row of rows) {
		const record = stored.get(String(row.id));
		assert.equal(record?.distance_m, row.distance, `latest distance for ${row.id}`);
		assert.equal(record?.activity_type, row.type, `latest activity type for ${row.id}`);
		assert.equal(record?.start_date_local, row.date, `local date for ${row.id}`);
	}
}

function stepsFor(seed: number): Step[] {
	const rng = random(seed);
	const faults: NonNullable<Step["fault"]>[] = ["row", "stop", "cut"];
	return [
		{},
		...Array.from({ length: 3 }, (_, i) => {
			const fault = faults.splice(rng(faults.length), 1)[0]!;
			// A stop must actually interrupt a read, not be filtered away by scope.
			const scope = fault === "stop" ? 0 : rng(4);
			return {
				mutate: i + 1, fault,
				...(scope & 1 ? { since: day(1 + rng(12)) } : {}),
				...(scope & 2 ? { until: day(13 + rng(12)) } : {}),
			};
		}),
		{}, {},
	];
}

async function shortest(host: Host, dir: string, steps: Step[]): Promise<Step[]> {
	const prefix = steps.slice(0, -2);
	for (const candidate of Array.from({ length: 1 << prefix.length }, (_, bits) =>
		prefix.filter((_, i) => bits & (1 << i))).sort((a, b) => a.length - b.length)) {
		const trial = [...candidate, {}, {}];
		try { await journey(host, dir, trial); } catch { return trial; }
	}
	return steps;
}

test("200 seeded Strava manual-export journeys across the three hosts", { timeout: 60_000 }, async () => {
	const dir = await mkdtemp(join(tmpdir(), "strava-random-"));
	try {
		for (let seed = 1; seed <= 200; seed++) {
			const host = HOSTS[(seed - 1) % HOSTS.length]!;
			const steps = stepsFor(seed);
			try { await journey(host, dir, steps); } catch (error) {
				throw new Error(`seed ${seed} ${host.name}; shortest ${JSON.stringify(await shortest(host, dir, steps))}`, { cause: error });
			}
		}
	} finally { await rm(dir, { recursive: true, force: true }); }
});

test("dated later archive settles a late upload and an old edit without a new newest activity", async () => {
	const dir = await mkdtemp(join(tmpdir(), "strava-late-only-"));
	try {
		for (const host of HOSTS) {
			await journey(host, dir, [{}, { mutate: 1, lateOnly: true, until: day(14) }, {}, {}]);
		}
	} finally { await rm(dir, { recursive: true, force: true }); }
});
