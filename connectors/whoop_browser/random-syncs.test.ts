// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
	consentTimeFieldResolver,
	type DetailGapStartEntry,
	type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import {
	runOnce,
	type SyncPlan,
} from "../_conformance/host-model/run-syncs.ts";
import {
	collectWhoopBrowser,
	PROBE_PATH,
	type WhoopCollectContext,
} from "./index.ts";
import { validateRecord } from "./schemas.ts";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const START = Date.parse("2026-01-01T00:00:00.000Z");
const NOW = new Date(START + 48 * DAY);
const STREAMS = ["cycles", "sleeps"] as const;
const manifest = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
const iso = (ms: number) => new Date(ms).toISOString();
const date = (day: number) => iso(START + day * DAY);
const uuid = (n: number) =>
	"00000000-0000-4000-8000-" + String(n).padStart(12, "0");

/** Entirely fictional observations. The expected records are derived from these
 * facts, independently of the connector parser. */
interface Night {
	id: number;
	day: number;
	strain: number;
	score: number;
}
const initial = (): Night[] =>
	[1, 10, 20, 29, 38, 42].map((day, i) => ({
		id: i + 1,
		day,
		strain: 8,
		score: 80,
	}));
function providerRow(n: Night) {
	const start = START + n.day * DAY;
	return {
		cycle: {
			id: n.id,
			during: "['" + iso(start) + "','" + iso(start + 20 * HOUR) + "')",
			days:
				"['" +
				date(n.day).slice(0, 10) +
				"','" +
				date(n.day + 1).slice(0, 10) +
				"')",
			timezone_offset: "+0000",
			scaled_strain: n.strain,
			updated_at: date(47),
		},
		recovery: null,
		sleeps: [
			{
				activity_id: uuid(n.id),
				during: "['" + iso(start + HOUR) + "','" + iso(start + 9 * HOUR) + "')",
				is_nap: false,
				score: n.score,
				timezone_offset: "+00:00",
			},
		],
	};
}

interface Step {
	since?: number;
	until?: number;
	cap?: number;
	transient?: boolean;
}
function random(seed: number) {
	let x = seed >>> 0;
	return (n: number) => {
		x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
		return Math.floor((x / 4294967296) * n);
	};
}
function stepsFor(seed: number): Step[] {
	const pick = random(seed);
	const bounded = (): Step => {
		const since = pick(2) ? pick(24) : undefined;
		const until = pick(2) ? 26 + pick(20) : undefined;
		return {
			...(since === undefined ? {} : { since }),
			...(until === undefined ? {} : { until }),
		};
	};
	return [
		{ ...bounded(), cap: 1 },
		{ ...bounded(), transient: true },
		...Array.from({ length: pick(3) }, bounded),
		{},
		{},
	];
}

/** Never runs the supplied page callback. The whole provider and every failure
 * are local values; no network, credentials, browser or real data is involved. */
function pageFor(nights: Night[], step: Step): WhoopCollectContext["page"] {
	let failed = false;
	return {
		goto: async () => null,
		evaluate: async (_fn: unknown, arg: { path: string }) => {
			const response = (body: unknown) => ({
				kind: "response",
				status: 200,
				url: "https://example.invalid/",
				contentType: "application/json",
				retryAfter: null,
				body: JSON.stringify(body),
			});
			if (arg.path === PROBE_PATH) {
				return response({
					user: { id: 1 },
					account: { user_id: 1, created_at: date(0) },
				});
			}
			if (step.transient && !failed) {
				failed = true;
				return { kind: "network_error", message: "fictional transient" };
			}
			const url = new URL(arg.path, "https://example.invalid");
			const start = Date.parse(url.searchParams.get("startTime") ?? "");
			const end = Date.parse(url.searchParams.get("endTime") ?? "");
			const limit = Number(url.searchParams.get("limit"));
			assert.ok(Number.isFinite(start) && Number.isFinite(end) && limit > 0);
			return response({
				records: nights
					.filter(
						(n) => START + n.day * DAY >= start && START + n.day * DAY < end,
					)
					.sort((a, b) => a.day - b.day)
					.slice(0, limit)
					.map(providerRow),
			});
		},
	} as unknown as WhoopCollectContext["page"];
}

async function series(host: Host, steps: readonly Step[]) {
	const nights = initial();
	const kept = {
		positions: {} as Record<string, unknown>,
		gaps: new Map<string, DetailGapStartEntry>(),
	};
	const stored = new Map<string, RecordData>();
	for (let i = 0; i < steps.length; i += 1) {
		const step = steps[i]!;
		if (i === 1) nights.push({ id: 7, day: 46, strain: 9, score: 81 });
		if (i === 2) {
			nights.push({ id: 8, day: 35, strain: 7, score: 82 });
			nights.find((n) => n.id === 6)!.score = 87;
		}
		const time_range = {
			...(step.since === undefined ? {} : { since: date(step.since) }),
			...(step.until === undefined ? {} : { until: date(step.until) }),
		};
		const page = pageFor(nights, step);
		const run = await runOnce(
			{
				host,
				manifest,
				validateRecord,
				timeRangeFieldFor: consentTimeFieldResolver("whoop_browser"),
				streams: STREAMS.map((name) => ({
					name,
					...(Object.keys(time_range).length ? { time_range } : {}),
				})),
				collect: (ctx) =>
					collectWhoopBrowser(
						{ ...ctx, page },
						{
							requestDelayMs: 0,
							maxWindowsPerRun: step.cap ?? 10,
							sleep: async () => {},
						},
						NOW,
					),
			},
			kept,
		);
		const decision = host.decide(run);
		const emitted = new Set<string>();
		if (decision.rows) {
			for (const stream of decision.replaced) {
				for (const key of stored.keys())
					if (key.startsWith(stream + ":")) stored.delete(key);
			}
			for (const message of run.messages) {
				if (message.type !== "RECORD") continue;
				const key = message.stream + ":" + String(message.key);
				assert.ok(!emitted.has(key), "duplicate record key in one sync");
				emitted.add(key);
				assert.notEqual(message.op, "delete", "fixture has no deletions");
				stored.set(key, message.data);
			}
		}
		for (const message of run.messages) {
			if (
				message.type === "STATE" &&
				decision.positions.includes(message.stream)
			) {
				kept.positions[message.stream] = message.cursor;
			}
		}
	}
	assert.equal(stored.size, nights.length * STREAMS.length);
	for (const n of nights) {
		const cycle = stored.get("cycles:" + n.id);
		const sleep = stored.get("sleeps:" + uuid(n.id));
		assert.equal(cycle?.strain, n.strain);
		assert.equal(cycle?.start_at, date(n.day));
		assert.equal(sleep?.performance_percentage, n.score);
		assert.equal(sleep?.start_at, iso(START + n.day * DAY + HOUR));
	}
}

test("fictional WHOOP syncs across host position rules", {
	timeout: 60_000,
}, async () => {
	for (let seed = 1; seed <= 240; seed += 1) {
		const host = HOSTS[(seed - 1) % HOSTS.length]!;
		const steps = stepsFor(seed);
		try {
			await series(host, steps);
		} catch (error) {
			throw new Error(
				"seed " +
					seed +
					", host " +
					host.name +
					", steps " +
					JSON.stringify(steps),
				{ cause: error },
			);
		}
	}
});
