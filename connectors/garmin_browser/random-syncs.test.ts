// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Reproducible multi-sync series, entirely invented rows, using the real reader and host decisions. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { consentTimeFieldResolver } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import {
	runOnce,
	type SyncPlan,
} from "../_conformance/host-model/run-syncs.ts";
import {
	collectGarminBrowser,
	type GarminCollectContext,
	type PageFetch,
	PROBE_PATH,
} from "./index.ts";
import { STREAMS, type Stream, validateRecord } from "./schemas.ts";

const manifest = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
const SEED = 0x241225;
const EPOCH = Date.parse("2008-01-01T00:00:00Z");
const DAY = 86400000;
const day = (n: number) => new Date(EPOCH + n * DAY).toISOString().slice(0, 10);
// Near the historical floor: a real full walk fits in one clean sync, without a fixture-specific
// shortcut in production code. The 14/28-day reread still matters for the late and edited rows.
const NOW = new Date(EPOCH + 92 * DAY + DAY / 2);
const isRange = (stream: Stream) =>
	stream === "sleep" || stream === "hrv" || stream === "activities";
const rangeBound = (stream: Stream, n: number) =>
	stream === "sleep" || stream === "activities"
		? day(n) + "T00:00:00.000Z"
		: day(n);

function random(seed: number) {
	let state = seed >>> 0;
	return (n: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state % n;
	};
}

interface Step {
	start?: number;
	end?: number;
	stop?: boolean;
	fault?: "page" | "row";
	change?: boolean;
}

type Source = Map<number, number>;
type Row = Record<string, unknown>;
function rawRow(stream: Stream, n: number, value: number | string): Row {
	const calendarDate = day(n);
	switch (stream) {
		case "daily_summaries":
			return { calendarDate, totalSteps: value };
		case "heart_rate":
			return { calendarDate, restingHeartRate: value };
		case "training_status":
			return {
				latestTrainingStatusData: {
					fictional: { calendarDate, trainingStatus: value },
				},
			};
		case "hrv":
			return { calendarDate, lastNightAvg: value };
		case "sleep":
			return {
				calendarDate,
				values: {
					gmtSleepStartTimeInMillis: EPOCH + n * DAY + DAY / 4,
					sleepScore: value,
				},
			};
		case "activities":
			return {
				activityId: n + 1,
				startTimeGMT: calendarDate + " 06:00:00",
				startTimeLocal: calendarDate + " 06:00:00",
				elapsedDuration: value,
			};
	}
}
const keyFor = (stream: Stream, n: number) =>
	stream === "activities" ? String(n + 1) : day(n);
const metric: Record<Stream, string> = {
	daily_summaries: "steps",
	heart_rate: "resting_heart_rate_bpm",
	training_status: "training_status_code",
	hrv: "last_night_average_ms",
	sleep: "sleep_score",
	activities: "elapsed_time_s",
};
const json = (body: unknown): PageFetch => ({
	kind: "response",
	status: 200,
	contentType: "application/json",
	retryAfter: null,
	body: JSON.stringify(body),
});

/** No browser, network, date sleeps or user account. Only the synthetic in-page read seam. */
function pageOn(stream: Stream, source: Source, step: Step) {
	let reads = 0;
	let injected = false;
	const page = {
		goto: async () => null,
		evaluate: async (_fn: unknown, { path }: { path: string }) => {
			if (path === PROBE_PATH) return json({ timeZone: "UTC" });
			if (path.includes("/v2/dailysummaries"))
				return {
					kind: "response",
					status: 404,
					contentType: "text/plain",
					retryAfter: null,
					body: "",
				};
			reads++;
			if (step.fault === "page" && !injected && reads === 1) {
				injected = true;
				return {
					kind: "response",
					status: 503,
					contentType: "text/plain",
					retryAfter: null,
					body: "",
				};
			}
			const url = new URL(path, "https://example.invalid");
			const dates = url.pathname.match(/\d{4}-\d{2}-\d{2}/g) ?? [];
			const query = url.searchParams;
			const from =
				query.get("startDate") ??
				query.get("calendarDate") ??
				query.get("date") ??
				dates[0];
			const to = query.get("endDate") ?? dates[1] ?? from;
			assert.ok(from && to, "fake must understand every requested date");
			const rows = [...source].filter(([n]) => day(n) >= from && day(n) <= to);
			const make = ([n, value]: [number, number]) => {
				if (step.fault === "row" && !injected) {
					injected = true;
					return rawRow(stream, n, "not-a-number");
				}
				return rawRow(stream, n, value);
			};
			if (!isRange(stream)) return json(rows.length ? make(rows[0]!) : {});
			const built = rows.map(make);
			if (stream === "sleep") return json({ individualStats: built });
			if (stream === "hrv") return json({ hrvSummaries: built });
			return json(built.reverse());
		},
	} as unknown as GarminCollectContext["page"];
	return { page, injected: () => injected };
}

async function series(seed: number, host: Host, stream: Stream, steps: Step[]) {
	const rnd = random(seed);
	const source: Source = new Map([
		[0, 10 + rnd(10)],
		[45, 20 + rnd(10)],
		[60, 30 + rnd(10)],
		[85, 40 + rnd(10)],
	]);
	const kept: Parameters<typeof runOnce>[1] = {
		gaps: new Map(),
		positions: {},
	};
	const stored = new Map<string, number>();
	let touched = false;
	let editedWasStored = false;
	const trace: unknown[] = [];
	for (const step of steps) {
		if (step.change) {
			editedWasStored = stored.get(keyFor(stream, 85)) === source.get(85);
			source.set(91, 55); // newly recorded
			source.set(84, 56); // arrived late but still in the documented overlap
			source.set(85, 57); // edit an existing record
		}
		const { page, injected } = pageOn(stream, source, step);
		const bounds = {
			...(step.start === undefined
				? {}
				: { since: rangeBound(stream, step.start) }),
			...(step.end === undefined
				? {}
				: { until: rangeBound(stream, step.end) }),
		};
		const run = await runOnce(
			{
				host,
				manifest,
				streams: [
					Object.keys(bounds).length
						? { name: stream, time_range: bounds }
						: stream,
				],
				validateRecord,
				timeRangeFieldFor: consentTimeFieldResolver("garmin_browser"),
				collect: (ctx) =>
					collectGarminBrowser(
						{ ...ctx, page },
						{
							sleep: async () => {},
							requestDelayMs: 0,
							maxDaysPerRun: step.stop ? 2 : 160,
							maxWindowsPerRun: step.stop ? 1 : 12,
						},
						NOW,
					),
			},
			kept,
		);
		const decision = host.decide(run);
		touched ||= injected();
		if (decision.rows) {
			if (decision.replaced.includes(stream)) stored.clear();
			for (const message of run.messages) {
				if (message.type !== "RECORD" || message.stream !== stream) continue;
				const key =
					typeof message.key === "string"
						? message.key
						: JSON.stringify(message.key);
				assert.equal(
					key,
					message.data.id,
					"record must retain its one source identity",
				);
				if (message.op === "delete") stored.delete(key);
				else stored.set(key, message.data[metric[stream]] as number);
			}
		}
		for (const message of run.messages) {
			if (
				message.type === "STATE" &&
				decision.positions.includes(message.stream)
			)
				kept.positions[message.stream] = structuredClone(message.cursor);
		}
		trace.push({
			step,
			end: run.done,
			position: kept.positions[stream],
			stored: stored.size,
		});
	}
	const expected = new Map(
		[...source].map(([n, value]) => [keyFor(stream, n), value]),
	);
	const actualRows = [...stored].sort(([a], [b]) => a.localeCompare(b));
	const expectedRows = [...expected].sort(([a], [b]) => a.localeCompare(b));
	const mismatch = JSON.stringify(actualRows) !== JSON.stringify(expectedRows);
	return {
		mismatch,
		actualRows,
		expectedRows,
		touched,
		editedWasStored,
		trace,
	};
}

function plan(seed: number): Step[] {
	const rnd = random(seed);
	const steps: Step[] = [
		// Establish the original value before editing it; older history is still owed.
		{ start: 83 + rnd(3), end: 90 + rnd(3) },
		// Narrow upper edge while there is still history, with a deliberately small budget.
		{ start: 15 + rnd(10), end: 63 + rnd(10), stop: true },
		// At least one retained row or a first read is reached by the fault.
		{
			start: 35 + rnd(5),
			end: 76 + rnd(4),
			fault: rnd(2) ? "row" : "page",
			change: true,
		},
	];
	for (let i = rnd(2); i > 0; i--) {
		const mode = rnd(4);
		steps.push({
			...(mode & 1 ? { start: rnd(90) } : {}),
			...(mode & 2 ? { end: 90 + rnd(3) } : {}),
		});
	}
	steps.push({}, {});
	return steps;
}

/** Shrink a failing series by dropping earlier syncs while retaining its two clean drains.
 * At most four earlier steps: exhaustive subsets, shortest first, no extra work when green. */
async function shortest(
	seed: number,
	host: Host,
	stream: Stream,
	steps: Step[],
) {
	const prefix = steps.slice(0, -2);
	const candidates = Array.from({ length: 1 << prefix.length }, (_, mask) => [
		...prefix.filter((_, i) => mask & (1 << i)),
		...steps.slice(-2),
	]);
	candidates.sort((a, b) => a.length - b.length);
	for (const candidate of candidates) {
		const result = await series(seed, host, stream, candidate);
		if (result.mismatch) return { steps: candidate, ...result };
	}
	return { steps, ...(await series(seed, host, stream, steps)) };
}

test("216 seeded Garmin sync series retain the latest source rows once per key", async () => {
	// Balance six streams and three hosts; seed and shortest failing series in the assertion.
	for (let i = 0; i < 216; i++) {
		const seed = SEED + i;
		const host = HOSTS[i % HOSTS.length]!;
		const stream = STREAMS[Math.floor(i / HOSTS.length) % STREAMS.length]!;
		const steps = plan(seed);
		const result = await series(seed, host, stream, steps);
		assert.ok(
			result.touched,
			`synthetic fault was not reached: seed=${seed}, ${host.name}, ${stream}`,
		);
		assert.ok(
			result.editedWasStored,
			`original edited row was never stored: seed=${seed}, ${host.name}, ${stream}`,
		);
		if (result.mismatch)
			assert.fail(
				JSON.stringify({
					seed,
					host: host.name,
					stream,
					shortest: await shortest(seed, host, stream, steps),
				}),
			);
	}
});
