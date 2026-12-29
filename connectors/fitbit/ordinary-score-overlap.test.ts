// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { RecordData } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import {
	runOnce,
	type SyncPlan,
} from "../_conformance/host-model/run-syncs.ts";
import {
	csv,
	jsonMember,
	partName,
	sleepScoreMember,
} from "./__fixtures__/synthetic-export.ts";
import { writeZip } from "./__fixtures__/zip.ts";
import { collectFitbit } from "./collect.ts";
import { validateRecord } from "./schemas.ts";

const manifest = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];

const firstId = "31000000001";
const secondId = "31000000002";
const date = "2026-03-14";

function archive(
	path: string,
	logs: readonly { id: string; minutes: number; main: boolean }[],
	scores: readonly (readonly [string, string])[],
) {
	writeZip(path, [
		jsonMember(
			"sleep-2026-03-14.json",
			logs.map((log) => ({
				logId: Number(log.id),
				dateOfSleep: date,
				minutesAsleep: log.minutes,
				minutesAwake: 10,
				mainSleep: log.main,
			})),
		),
		{
			name: sleepScoreMember(),
			data: csv([["sleep_log_entry_id", "overall_score"], ...scores], "\n"),
		},
	]);
}

function expected(
	id: string,
	minutes: number,
	main: boolean,
	score: number,
	exportedAt: string,
): RecordData {
	return {
		id,
		date,
		is_main_sleep: main,
		sleep_score: score,
		asleep_duration_s: minutes * 60,
		awake_duration_s: 600,
		deep_sleep_duration_s: null,
		light_sleep_duration_s: null,
		rem_sleep_duration_s: null,
		freshness: "snapshot",
		exported_at: exportedAt,
	};
}

async function threeImports(host: Host) {
	const root = mkdtempSync(join(tmpdir(), "fitbit-score-overlap-"));
	const previous = process.env.FITBIT_EXPORT_DIR;
	process.env.FITBIT_EXPORT_DIR = root;
	const kept = { positions: {}, gaps: new Map() } as Parameters<
		typeof runOnce
	>[1];
	const stored = new Map<string, RecordData>();
	const plan = {
		host,
		manifest,
		streams: ["sleep"],
		validateRecord,
		collect: collectFitbit,
	};
	async function sync() {
		const run = await runOnce(plan, kept);
		assert.equal(run.done.status, "succeeded");
		const decision = host.decide(run);
		assert.ok(decision.rows, "ordinary complete import is stored");
		assert.ok(decision.positions.includes("sleep"));
		for (const message of run.messages) {
			if (
				message.type === "STATE" &&
				decision.positions.includes(message.stream)
			) {
				kept.positions[message.stream] = message.cursor;
			}
			if (message.type === "RECORD" && message.stream === "sleep") {
				assert.notEqual(message.op, "delete");
				assert.equal(String(message.key), message.data.id);
				stored.set(String(message.key), message.data);
			}
		}
	}
	try {
		const firstPath = join(root, partName(1, 1, "20260920T081500Z"));
		archive(
			firstPath,
			[{ id: firstId, minutes: 400, main: true }],
			[[firstId, "65"]],
		);
		await sync();
		assert.deepEqual(
			[...stored.values()],
			[expected(firstId, 400, true, 65, "2026-09-20T08:15:00.000Z")],
		);

		// A complete later export repeats the old score row after the first
		// (corrected) row for the same log. The importer contract keeps the
		// first score row for each id, and independent logs remain distinct.
		const secondPath = join(root, partName(1, 1, "20260921T081500Z"));
		archive(
			secondPath,
			[
				{ id: firstId, minutes: 410, main: true },
				{ id: secondId, minutes: 35, main: false },
			],
			[
				[firstId, "82"],
				[secondId, "74"],
				[firstId, "65"],
			],
		);
		await sync();
		await sync();
		assert.deepEqual(
			[...stored.values()].sort((a, b) =>
				String(a.id).localeCompare(String(b.id)),
			),
			[
				expected(firstId, 410, true, 82, "2026-09-21T08:15:00.000Z"),
				expected(secondId, 35, false, 74, "2026-09-21T08:15:00.000Z"),
			],
		);
	} finally {
		if (previous === undefined) delete process.env.FITBIT_EXPORT_DIR;
		else process.env.FITBIT_EXPORT_DIR = previous;
		rmSync(root, { recursive: true, force: true });
	}
}

for (const host of HOSTS) {
	test(`a corrected sleep log with a repeated older score stays correct through three imports on ${host.name}`, () =>
		threeImports(host));
}
