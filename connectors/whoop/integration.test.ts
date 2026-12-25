// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { chromium } from "patchright";
import type { Page } from "playwright";
import { fixturesDir } from "../../packages/polyfill-connectors/src/connector-paths.ts";
import {
	makeRecordingEmit,
	savedPosition,
} from "../../packages/polyfill-connectors/src/test-harness.ts";
import {
	collectWhoop,
	ensureWhoopSession,
	makeWhoopPageFetch,
	parseFetchTextForTest,
	probeWhoopReadinessOnOwnerPage,
	probeWhoopReadinessPage,
	rereadAfterNavigation,
	type WhoopFetch,
	whoopAllowsInteractiveAuthRepair,
} from "./index.ts";
import { validateRecord } from "./schemas.ts";
import type { WhoopFetchResult } from "./types.ts";

const NOW = new Date("2026-08-13T00:00:00.000Z");

async function fixture(name: string): Promise<unknown> {
	return JSON.parse(
		await readFile(join(fixturesDir("whoop"), name), "utf8"),
	) as unknown;
}

function scriptedFetch(
	bootstrap: unknown,
	cycles: unknown,
): { calls: string[]; fetch: WhoopFetch } {
	const calls: string[] = [];
	let cycleCalls = 0;
	return {
		calls,
		fetch: (path) => {
			calls.push(path);
			if (path.startsWith("/users-service")) {
				return Promise.resolve({ status: 200, json: bootstrap });
			}
			cycleCalls += 1;
			return Promise.resolve({
				status: 200,
				json: cycleCalls === 1 ? cycles : [],
			});
		},
	};
}

test("a newly selected aggregate starts at account history even beside a resumed stream", async () => {
	const accountStart = "2026-01-01T00:00:00.000Z";
	const source = scriptedFetch(
		{
			account: {
				id: 1,
				username: "synthetic",
				email: "synthetic@example.com",
				type: "synthetic",
				user_id: 1,
				created_at: accountStart,
			},
			user: { id: 1, first_name: "Synthetic", last_name: "Example" },
			membership: { status: "synthetic", in_effect: true },
		},
		[],
	);
	const stateStreams: string[] = [];
	await collectWhoop({
		emit: async (message) => {
			if (message.type === "STATE") stateStreams.push(message.stream);
		},
		emitRecord: async () => {
			assert.fail("An empty source should not emit records");
		},
		fetchPath: source.fetch,
		now: new Date("2026-04-01T00:00:00.000Z"),
		requested: new Set(["cycles", "sleeps"]),
		state: {
			cycles: { through: "2026-03-01T00:00:00.000Z", read_since: null },
		},
	});
	assert.ok(
		source.calls.some(
			(path) =>
				new URL(path, "https://example.invalid").searchParams.get(
					"startTime",
				) === accountStart,
		),
	);
	assert.deepEqual(stateStreams, ["cycles", "sleeps"]);
});

test("collectWhoop emits six validated streams before post-record state", async () => {
	const bootstrap = await fixture("bootstrap.json");
	const cycles = await fixture("cycles.json");
	const source = scriptedFetch(bootstrap, cycles);
	const harness = makeRecordingEmit(validateRecord);

	await collectWhoop({
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		fetchPath: source.fetch,
		now: NOW,
		requested: new Set([
			"profile",
			"body",
			"cycles",
			"recoveries",
			"sleeps",
			"workouts",
		]),
		state: {},
	});

	assert.deepEqual(
		new Set(harness.emitted.map((record) => record.stream)),
		new Set(["profile", "body", "cycles", "recoveries", "sleeps", "workouts"]),
	);
	assert.equal(
		harness.emitted.filter((record) => record.stream === "cycles").length,
		2,
	);
	assert.equal(
		harness.emitted.filter((record) => record.stream === "recoveries").length,
		1,
	);
	const lastRecord = harness.events.reduce(
		(last, event, index) => (event.kind === "record" ? index : last),
		-1,
	);
	const firstAggregateState = harness.events.findIndex(
		(event) =>
			event.kind === "message" &&
			event.message.type === "STATE" &&
			event.message.stream === "cycles",
	);
	assert.ok(firstAggregateState > lastRecord);
	assert.ok(source.calls.every((path) => !path.includes("accessToken")));
	assert.ok(
		source.calls
			.filter((path) => path.includes("cycles/details"))
			.every((path) => !path.includes("apiVersion")),
	);
});

test("collectWhoop filters unrequested streams and carries incremental overlap", async () => {
	const source = scriptedFetch(await fixture("bootstrap.json"), {
		records: await fixture("cycles.json"),
	});
	const harness = makeRecordingEmit(validateRecord);
	await collectWhoop({
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		fetchPath: source.fetch,
		now: NOW,
		requested: new Set(["workouts"]),
		state: {
			workouts: { through: "2026-08-10T00:00:00.000Z", read_since: null },
		},
	});
	assert.deepEqual(
		new Set(harness.emitted.map((record) => record.stream)),
		new Set(["workouts"]),
	);
	const cycleCall = source.calls.find((path) =>
		path.includes("cycles/details"),
	);
	assert.ok(
		cycleCall?.includes(encodeURIComponent("2026-07-26T00:00:00.000Z")),
	);
});

test("collectWhoop keeps valid workouts, reports one without an activity id, and holds the workouts cursor", async () => {
	const cycles = structuredClone(await fixture("cycles.json")) as Array<{
		workouts?: Array<Record<string, unknown>>;
	}>;
	const withWorkouts = cycles.find(
		(cycle) => (cycle.workouts ?? []).length > 0,
	);
	assert.ok(withWorkouts?.workouts);
	const keptCount = withWorkouts.workouts.length;
	withWorkouts.workouts.push({ activity_id: null, during: null });
	const source = scriptedFetch(await fixture("bootstrap.json"), cycles);
	const harness = makeRecordingEmit(validateRecord);
	await collectWhoop({
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		fetchPath: source.fetch,
		now: NOW,
		requested: new Set(["cycles", "workouts"]),
		state: {},
	});
	assert.ok(keptCount >= 1);
	assert.equal(
		harness.emitted.filter((record) => record.stream === "workouts").length,
		keptCount,
	);
	const skip = harness.protocolMessages.find(
		(message) => message.type === "SKIP_RESULT",
	);
	assert.equal(skip?.stream, "workouts");
	assert.deepEqual(skip?.recovery_hint, {
		action: "retry_by_runtime",
		retryable: true,
	});
	const stateStreams = harness.protocolMessages
		.filter((message) => message.type === "STATE")
		.map((message) => message.stream);
	assert.ok(
		harness.protocolMessages.some(
			(message) =>
				message.type === "STATE" &&
				message.stream === "workouts" &&
				Array.isArray(
					(message.cursor as { history_debt?: unknown }).history_debt,
				),
		),
	);
	assert.equal(stateStreams.includes("cycles"), true);
});

test("collectWhoop leaves whitespace-only workout IDs retryable without rekeying usable IDs", async () => {
	const cycles = structuredClone(await fixture("cycles.json")) as Array<{
		workouts?: Array<Record<string, unknown>>;
	}>;
	const withWorkouts = cycles.find(
		(cycle) => (cycle.workouts ?? []).length > 0,
	);
	assert.ok(withWorkouts?.workouts);
	const usable = { ...withWorkouts.workouts[0], activity_id: " real-id " };
	withWorkouts.workouts.push(
		{ ...usable, activity_id: " " },
		{ ...usable, activity_id: " " },
		usable,
	);
	const source = scriptedFetch(await fixture("bootstrap.json"), cycles);
	const harness = makeRecordingEmit(validateRecord);
	await collectWhoop({
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		fetchPath: source.fetch,
		now: NOW,
		requested: new Set(["cycles", "recoveries", "workouts"]),
		state: {},
	});

	const ids = emittedData(harness, "workouts").map((record) => record.id);
	assert.ok(ids.includes(" real-id "));
	assert.equal(ids.includes(" "), false);
	const skip = harness.protocolMessages.find(
		(message) => message.type === "SKIP_RESULT",
	);
	assert.equal(skip?.stream, "workouts");
	assert.match(String(skip?.message), /2 WHOOP workouts/u);
	assert.deepEqual(skip?.recovery_hint, {
		action: "retry_by_runtime",
		retryable: true,
	});
	const stateStreams = harness.protocolMessages
		.filter((message) => message.type === "STATE")
		.map((message) => message.stream);
	assert.deepEqual(
		new Set(stateStreams),
		new Set(["cycles", "recoveries", "workouts"]),
	);
});

for (const [label, result, pattern] of [
	["401", { status: 401, json: null }, /owner_repair_required/u],
	["403", { status: 403, json: null }, /owner_repair_required/u],
	["429", { status: 429, json: null }, /rate_limited/u],
	["500", { status: 500, json: null }, /http_500/u],
	[
		"invalid JSON",
		{ status: 200, json: null, invalidJson: true },
		/invalid_json/u,
	],
] as const) {
	test(`collectWhoop fails closed on ${label} without state`, async () => {
		const harness = makeRecordingEmit(validateRecord);
		const fetchPath: WhoopFetch = () =>
			Promise.resolve(result satisfies WhoopFetchResult);
		await assert.rejects(
			collectWhoop({
				emit: harness.emit,
				emitRecord: harness.emitRecord,
				fetchPath,
				now: NOW,
				requested: new Set(["cycles"]),
				state: {},
			}),
			pattern,
		);
		assert.equal(
			harness.protocolMessages.some((message) => message.type === "STATE"),
			false,
		);
	});
}

test("WHOOP cycle projection preserves measured zero and missing range bounds", async () => {
	const { cycleRecord } = await import("./parsers.ts");
	assert.deepEqual(
		cycleRecord({
			cycle: { id: 42, days: null, scaled_strain: 0, day_kilojoules: 0 },
			sleeps: [],
		}),
		{
			id: "42",
			cycle_id: 42,
			days: null,
			start_date: null,
			end_date: null,
			scaled_strain: 0,
			day_kilojoules: 0,
			day_avg_heart_rate: null,
			day_max_heart_rate: null,
		},
	);
});

test("WHOOP workout projection keeps both bounds of a half-open source interval", async () => {
	const { workoutRecords } = await import("./parsers.ts");
	const start = "2026-01-01T10:00:00Z";
	const end = "2026-01-01T10:30:00Z";
	const during = `['${start}','${end}')`;
	assert.deepEqual(
		workoutRecords({
			cycle: { id: 42 },
			sleeps: [],
			workouts: [{ activity_id: "synthetic-workout", during }],
		}),
		[
			{
				id: "synthetic-workout",
				cycle_id: 42,
				during,
				start_at: start,
				end_at: end,
				timezone_offset: null,
				sport_id: null,
				kilojoules: null,
				average_heart_rate: null,
				max_heart_rate: null,
			},
		],
	);
});

test("collectWhoop rejects bootstrap schema drift", async () => {
	const harness = makeRecordingEmit(validateRecord);
	await assert.rejects(
		collectWhoop({
			emit: harness.emit,
			emitRecord: harness.emitRecord,
			fetchPath: scriptedFetch({ account: {} }, []).fetch,
			now: NOW,
			requested: new Set(["cycles"]),
			state: {},
		}),
	);
});

const syntheticHistoryBootstrap = {
	account: {
		id: 1,
		username: "synthetic",
		email: "synthetic@example.com",
		type: "synthetic",
		user_id: 1,
		created_at: "2025-01-01T00:00:00.000Z",
	},
	user: { id: 1, first_name: "Synthetic", last_name: "Example" },
	membership: { status: "synthetic", in_effect: true },
};
const historyStreams = ["cycles", "recoveries", "sleeps", "workouts"];

const whoopStreams = ["profile", "body", ...historyStreams];

function coverageFor(
	harness: ReturnType<typeof makeRecordingEmit>,
	stream: string,
) {
	const message = harness.protocolMessages.find(
		(message) =>
			message.type === "DETAIL_COVERAGE" && message.stream === stream,
	);
	assert.ok(message?.type === "DETAIL_COVERAGE");
	return message;
}

function expectRetry(
	harness: ReturnType<typeof makeRecordingEmit>,
	stream: string,
) {
	const message = harness.protocolMessages.find(
		(message) => message.type === "SKIP_RESULT" && message.stream === stream,
	);
	assert.ok(message?.type === "SKIP_RESULT");
	assert.deepEqual(message.recovery_hint, {
		action: "retry_by_runtime",
		retryable: true,
	});
	assert.match(message.message ?? "", /WHOOP.*\.$/u);
}

test("clean WHOOP coverage balances all six streams and preserves fixture identities", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const bootstrap = await fixture("bootstrap.json");
	await collectWhoop({
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		fetchPath: scriptedFetch(bootstrap, await fixture("cycles.json")).fetch,
		now: NOW,
		requested: new Set(whoopStreams),
		state: {},
	});
	const ids = [
		["41002"],
		["41002"],
		["1629599351", "1629599352"],
		["1629599351"],
		["b1e5d3a2-7c9f-4e21-8a6d-3f0c1b2a9d84"],
		["3f2a9c1e-6b4d-4a1a-9e2f-7c8d1a5b9e60"],
	];
	for (const [index, stream] of whoopStreams.entries()) {
		const expected = ids[index];
		assert.ok(expected);
		assert.deepEqual(
			emittedData(harness, stream).map((row) => row.id),
			expected,
		);
		const result = coverageFor(harness, stream);
		assert.equal(result.covered, expected.length);
		assert.equal(result.considered, expected.length);
	}
	assert.equal(
		harness.protocolMessages.filter((message) => message.type === "STATE")
			.length,
		6,
	);
	assert.equal(
		harness.protocolMessages.some((message) => message.type === "SKIP_RESULT"),
		false,
	);
});

for (const stream of whoopStreams) {
	test(`WHOOP ${stream} reports an unreadable response without inventing a denominator`, async () => {
		const harness = makeRecordingEmit(validateRecord);
		const accountStream = stream === "profile" || stream === "body";
		const bootstrap = await fixture("bootstrap.json");
		const collect = collectWhoop({
			emit: harness.emit,
			emitRecord: harness.emitRecord,
			fetchPath: async (path) =>
				path.startsWith("/users-service") && !accountStream
					? { status: 200, json: bootstrap }
					: { status: 503, json: null },
			now: NOW,
			requested: new Set([stream]),
			state: {},
		});
		if (accountStream) await assert.rejects(collect, /whoop_http_503/u);
		else await collect;
		const result = coverageFor(harness, stream);
		assert.equal(result.covered, 0);
		assert.equal(result.considered, undefined);
		expectRetry(harness, stream);
		assert.equal(
			harness.protocolMessages.some((message) => message.type === "STATE"),
			!accountStream,
		);
	});
}

for (const [stream, field, bad] of [
	["profile", "user", { first_name: 42 }],
	["body", "profile", { weight: "bad" }],
] as const) {
	test(`malformed WHOOP ${stream} fields in the bootstrap fixture are reported`, async () => {
		const bootstrap = (await fixture("bootstrap.json")) as Record<
			string,
			Record<string, unknown>
		>;
		const harness = makeRecordingEmit(validateRecord);
		await assert.rejects(
			collectWhoop({
				emit: harness.emit,
				emitRecord: harness.emitRecord,
				fetchPath: scriptedFetch(
					{ ...bootstrap, [field]: { ...bootstrap[field], ...bad } },
					[],
				).fetch,
				now: NOW,
				requested: new Set([stream]),
				state: {},
			}),
		);
		assert.equal(coverageFor(harness, stream).covered, 0);
		assert.deepEqual(emittedData(harness, stream), []);
		expectRetry(harness, stream);
	});
}

for (const [stream, corrupt] of [
	[
		"cycles",
		(row: Awaited<ReturnType<typeof scoredCycle>>) => ({
			...row,
			cycle: { ...row.cycle, day_kilojoules: "bad" },
		}),
	],
	[
		"recoveries",
		(row: Awaited<ReturnType<typeof scoredCycle>>) => ({
			...row,
			recovery: { ...row.recovery, hrv_rmssd: "bad" },
		}),
	],
	[
		"sleeps",
		(row: Awaited<ReturnType<typeof scoredCycle>>) => ({
			...row,
			sleeps: row.sleeps.map((entry) => ({ ...entry, wake_duration: "bad" })),
		}),
	],
	[
		"workouts",
		(row: Awaited<ReturnType<typeof scoredCycle>>) => ({
			...row,
			workouts: row.workouts.map((entry) => ({ ...entry, kilojoules: "bad" })),
		}),
	],
] as const) {
	test(`a malformed WHOOP ${stream} record is counted without dropping other streams`, async () => {
		const harness = await collectCycle(corrupt(await scoredCycle()));
		const result = coverageFor(harness, stream);
		assert.equal(result.considered, 1);
		assert.equal(result.covered, 0);
		expectRetry(harness, stream);
		assert.ok(
			harness.protocolMessages.some(
				(message) =>
					message.type === "STATE" &&
					message.stream === stream &&
					Array.isArray(
						(message.cursor as { history_debt?: unknown }).history_debt,
					),
			),
		);
		for (const other of historyStreams.filter((name) => name !== stream)) {
			assert.equal(coverageFor(harness, other).covered, 1);
			assert.equal(coverageFor(harness, other).considered, 1);
			assert.equal(emittedData(harness, other).length, 1);
		}
	});
}

/** Carries over what the desktop app keeps of a run's positions. */
function keepPositions(
	state: Record<string, unknown>,
	run: { protocolMessages: Parameters<typeof savedPosition>[0] },
): void {
	for (const stream of whoopStreams) {
		const kept = savedPosition(run.protocolMessages, stream, state[stream]);
		if (kept !== undefined) state[stream] = kept;
	}
}

test("a permanently unreadable old window preserves newer progress and is retired only after repair", async () => {
	const state: Record<string, unknown> = {};
	const oldest = Date.parse(syntheticHistoryBootstrap.account.created_at);
	const newest = NOW.getTime();
	const cycle = await scoredCycle();
	let repaired = false;
	async function run(at: Date) {
		const harness = makeRecordingEmit(validateRecord);
		const starts: number[] = [];
		await collectWhoop({
			emit: harness.emit,
			emitRecord: harness.emitRecord,
			now: at,
			requested: new Set(["cycles"]),
			state,
			fetchPath: async (path) => {
				if (path.startsWith("/users-service"))
					return { status: 200, json: syntheticHistoryBootstrap };
				const url = new URL(path, "https://example.invalid");
				const start = Date.parse(url.searchParams.get("startTime") ?? "");
				starts.push(start);
				if (start === oldest && !repaired) return { status: 503, json: null };
				return { status: 200, json: [cycle] };
			},
		});
		keepPositions(state, harness);
		return { harness, starts };
	}
	const first = await run(NOW);
	assert.ok(
		(first.starts[0] ?? 0) > oldest,
		"the newest window was attempted first",
	);
	assert.ok(first.starts.includes(oldest));
	assert.equal(coverageFor(first.harness, "cycles").covered, 1);
	expectRetry(first.harness, "cycles");
	assert.equal(
		(state.cycles as { history_debt: Array<[number, number]> })
			.history_debt[0]?.[0],
		oldest,
	);
	const second = await run(new Date(newest + 86_400_000));
	expectRetry(second.harness, "cycles");
	assert.ok(second.starts.includes(oldest));
	repaired = true;
	const third = await run(new Date(newest + 2 * 86_400_000));
	assert.ok(third.starts.includes(oldest));
	assert.deepEqual(state.cycles, {
		through: new Date(newest + 2 * 86_400_000).toISOString(),
		read_since: null,
	});
	assert.ok(
		third.harness.protocolMessages.every(
			(message) => message.type !== "SKIP_RESULT",
		),
	);
});

test("the 41st WHOOP window is copied after fetching new days first", async () => {
	const day = 86_400_000;
	const now = new Date(Date.parse("2026-08-13T00:00:00.000Z"));
	const accountStart = now.getTime() - 8_001 * day;
	const streams = new Set(historyStreams);
	const bootstrap = {
		...syntheticHistoryBootstrap,
		account: {
			...syntheticHistoryBootstrap.account,
			created_at: new Date(accountStart).toISOString(),
		},
	};
	const source = await scoredCycle();
	const state: Record<string, unknown> = {};
	async function run(at: Date) {
		const harness = makeRecordingEmit(validateRecord);
		const windows: Array<[number, number]> = [];
		await collectWhoop({
			emit: harness.emit,
			emitRecord: harness.emitRecord,
			fetchPath: async (path) => {
				if (path.startsWith("/users-service"))
					return { status: 200, json: bootstrap };
				const query = new URL(path, "https://example.invalid").searchParams;
				const start = Date.parse(query.get("startTime") ?? "");
				const end = Date.parse(query.get("endTime") ?? "");
				windows.push([start, end]);
				return {
					status: 200,
					json:
						start === accountStart || end === now.getTime() + day
							? [source]
							: [],
				};
			},
			now: at,
			requested: streams,
			state,
		});
		keepPositions(state, harness);
		return { harness, windows };
	}
	const first = await run(now);
	assert.equal(first.windows.length, 40);
	assert.equal(first.windows.at(-1)?.[0], accountStart + day);
	for (const stream of historyStreams) {
		expectRetry(first.harness, stream);
		// The run stopped at its own limit only, which the phone app accepts too.
		assert.ok(
			first.harness.protocolMessages.some(
				(message) =>
					message.type === "SKIP_RESULT" &&
					message.stream === stream &&
					message.reason === "whoop_history_deferred",
			),
		);
		assert.equal(coverageFor(first.harness, stream).considered, undefined);
		assert.deepEqual(state[stream], {
			history_top: now.getTime(),
			history_pending: [[accountStart, accountStart + day]],
			read_since: null,
		});
	}

	const next = new Date(now.getTime() + day);
	const second = await run(next);
	assert.deepEqual(second.windows, [
		[now.getTime() - 15 * day, next.getTime()],
		[accountStart, accountStart + day],
	]);
	for (const stream of historyStreams) {
		// The fixture is repeated deliberately: overlap must not inflate counts.
		assert.equal(coverageFor(second.harness, stream).covered, 1);
		assert.equal(coverageFor(second.harness, stream).considered, 1);
		assert.deepEqual(state[stream], {
			through: next.toISOString(),
			read_since: null,
		});
	}
	assert.equal(
		second.harness.protocolMessages.some(
			(message) => message.type === "SKIP_RESULT",
		),
		false,
	);
});

test("a bad WHOOP cycle ID leaves coverage incomplete and does not advance state", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const source = scriptedFetch(syntheticHistoryBootstrap, {
		records: [{ cycle: { id: "drift" }, sleeps: [] }],
	});
	await collectWhoop({
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		fetchPath: source.fetch,
		now: NOW,
		requested: new Set(["cycles"]),
		state: {},
	});
	expectRetry(harness, "cycles");
	assert.equal(coverageFor(harness, "cycles").considered, 1);
	assert.equal(coverageFor(harness, "cycles").covered, 0);
	assert.ok(
		harness.protocolMessages.some(
			(message) =>
				message.type === "STATE" &&
				message.stream === "cycles" &&
				Array.isArray(
					(message.cursor as { history_debt?: unknown }).history_debt,
				),
		),
	);
});

for (const [label, failedWindow, failure] of [
	["HTTP 503", 1, { status: 503, json: null }],
	["invalid JSON", 1, { status: 200, json: null, invalidJson: true }],
	["schema drift", 1, { status: 200, json: { unexpected: true } }],
	["network response", 1, { status: 0, json: null }],
	[
		"transport failure after a usable window",
		2,
		new Error("synthetic transport failure"),
	],
] as const) {
	test(`WHOOP history ${label} leaves profile and body complete`, async () => {
		const harness = makeRecordingEmit(validateRecord);
		let windows = 0;
		await collectWhoop({
			emit: harness.emit,
			emitRecord: harness.emitRecord,
			fetchPath: async (path) => {
				if (path.startsWith("/users-service")) {
					return { status: 200, json: syntheticHistoryBootstrap };
				}
				windows += 1;
				if (windows === failedWindow) {
					if (failure instanceof Error) throw failure;
					return failure;
				}
				return { status: 200, json: [{ cycle: { id: 42 }, sleeps: [] }] };
			},
			now: NOW,
			requested: new Set(["profile", "body", ...historyStreams]),
			state: {},
		});
		assert.equal(
			windows,
			3,
			"one unavailable window does not stop the other windows",
		);
		assert.deepEqual(
			harness.emitted.map(({ stream }) => stream),
			// The two readable windows each return the same cycle row.
			["profile", "body", "cycles", "cycles"],
		);
		assert.deepEqual(
			harness.protocolMessages.flatMap((message) =>
				message.type === "STATE" ? [message.stream] : [],
			),
			["profile", "body", ...historyStreams],
		);
		assert.deepEqual(
			harness.protocolMessages.flatMap((message) =>
				message.type === "SKIP_RESULT"
					? [[message.stream, message.reason, message.recovery_hint]]
					: [],
			),
			historyStreams.map((stream) => [
				stream,
				"whoop_history_unreadable",
				{ action: "retry_by_runtime", retryable: true },
			]),
		);
	});
}

for (const [status, pattern] of [
	[401, /owner_repair_required/u],
	[403, /owner_repair_required/u],
	[429, /rate_limited/u],
] as const) {
	test(`WHOOP history ${status} still fails account-wide`, async () => {
		const harness = makeRecordingEmit(validateRecord);
		await assert.rejects(
			collectWhoop({
				emit: harness.emit,
				emitRecord: harness.emitRecord,
				fetchPath: async (path) =>
					path.startsWith("/users-service")
						? { status: 200, json: syntheticHistoryBootstrap }
						: { status, json: null },
				now: NOW,
				requested: new Set(["cycles"]),
				state: {},
			}),
			pattern,
		);
		assert.deepEqual(harness.protocolMessages, []);
	});
}

test("collectWhoop names a page transport failure as a network error", async () => {
	const harness = makeRecordingEmit(validateRecord);
	await assert.rejects(
		collectWhoop({
			emit: harness.emit,
			emitRecord: harness.emitRecord,
			fetchPath: async () => ({ status: 0, json: null }),
			now: NOW,
			requested: new Set(["cycles"]),
			state: {},
		}),
		/whoop_network_error: bootstrap/u,
	);
});

test("manual login re-probes source truth and unattended repair does not prompt", async () => {
	const bootstrap = await fixture("bootstrap.json");
	let fetchCount = 0;
	let manualCount = 0;
	const page = {
		goto: () => Promise.resolve(null),
	} as Pick<Page, "goto"> as Page;
	const fetchPath: WhoopFetch = () => {
		fetchCount += 1;
		return Promise.resolve(
			fetchCount === 1
				? { status: 401, json: null }
				: { status: 200, json: bootstrap },
		);
	};
	await ensureWhoopSession({
		fetchPath,
		interactive: true,
		manualLogin: () => {
			manualCount += 1;
			return Promise.resolve();
		},
		page,
		sendInteraction: () =>
			Promise.resolve({
				request_id: "fixture",
				status: "success",
				type: "INTERACTION_RESPONSE",
			}),
	});
	assert.equal(fetchCount, 2);
	assert.equal(manualCount, 1);

	await assert.rejects(
		ensureWhoopSession({
			fetchPath: () => Promise.resolve({ status: 401, json: null }),
			interactive: false,
			manualLogin: () => {
				throw new Error("must not prompt");
			},
			page,
			sendInteraction: () =>
				Promise.resolve({
					request_id: "fixture",
					status: "success",
					type: "INTERACTION_RESPONSE",
				}),
		}),
		/unattended refresh cannot open interactive login/u,
	);
	assert.equal(
		whoopAllowsInteractiveAuthRepair({ PDPP_RUN_TRIGGER_KIND: "scheduled" }),
		false,
	);
});

test("WHOOP readiness probe treats unauthenticated responses as not ready only", async () => {
	let status = 401;
	const page = {
		goto: () => Promise.resolve(null),
		evaluate: () => Promise.resolve({ status, json: null }),
	} as unknown as Page;

	assert.equal(await probeWhoopReadinessPage(page), null);
	status = 403;
	assert.equal(await probeWhoopReadinessPage(page), null);
	status = 429;
	await assert.rejects(probeWhoopReadinessPage(page), /whoop_rate_limited/u);
});

test("WHOOP owner-page readiness waits for the app redirect without navigating", async () => {
	let currentUrl = "https://identity.whoop.com/login";
	let navigationCount = 0;
	let evaluateCount = 0;
	const bootstrap = await fixture("bootstrap.json");
	const page = {
		url: () => currentUrl,
		goto: () => {
			navigationCount += 1;
			return Promise.resolve(null);
		},
		evaluate: () => {
			evaluateCount += 1;
			return Promise.resolve({ status: 200, json: bootstrap });
		},
	} as unknown as Page;

	assert.equal(await probeWhoopReadinessOnOwnerPage(page), null);
	assert.equal(evaluateCount, 0);
	currentUrl = "https://app.whoop.com/";
	assert.ok(await probeWhoopReadinessOnOwnerPage(page));
	assert.equal(navigationCount, 0);
	assert.equal(evaluateCount, 1);
});

test("WHOOP owner-page readiness treats navigation races and status zero as not ready", async () => {
	let evaluate: () => Promise<unknown> = () =>
		Promise.reject(new Error("context destroyed"));
	const page = {
		url: () => "https://app.whoop.com/",
		evaluate: () => evaluate(),
	} as unknown as Page;
	assert.equal(await probeWhoopReadinessOnOwnerPage(page), null);
	evaluate = () => Promise.resolve({ status: 0, json: null });
	assert.equal(await probeWhoopReadinessOnOwnerPage(page), null);
});

test("WHOOP streamed sign-in keeps one Patchright tab through collection entry", async () => {
	const bootstrap = await fixture("bootstrap.json");
	const browser = await chromium.launch({ headless: true });
	try {
		const context = await browser.newContext();
		await context.route("https://app.whoop.com/**", (route) =>
			route.fulfill({
				contentType: "text/html",
				body: "<!doctype html><title>WHOOP fixture</title>",
			}),
		);
		await context.route("https://api.prod.whoop.com/**", (route) => {
			const cors = {
				"access-control-allow-credentials": "true",
				"access-control-allow-headers": "accept, authorization",
				"access-control-allow-origin": "https://app.whoop.com",
			};
			if (route.request().method() === "OPTIONS") {
				return route.fulfill({ status: 204, headers: cors });
			}
			const hasSession =
				route.request().headers().authorization === "bearer fixture-token";
			return route.fulfill({
				status: hasSession ? 200 : 401,
				headers: cors,
				contentType: "application/json",
				body: JSON.stringify(hasSession ? bootstrap : {}),
			});
		});
		let openedPages = 0;
		context.on("page", () => {
			openedPages += 1;
		});
		const page = (await context.newPage()) as unknown as Page;
		openedPages = 0;
		const completions: string[] = [];
		await ensureWhoopSession({
			assist: async () => {
				await page.goto("https://app.whoop.com/login");
				await page.evaluate(() => {
					document.cookie = "whoop-auth-token=fixture-token; path=/";
				});
				await page.goto("https://app.whoop.com/");
				return "whoop_fixture_handoff";
			},
			completeAssistance: async (_id, status) => {
				completions.push(status);
			},
			fetchPath: makeWhoopPageFetch(page),
			interactive: true,
			page,
			sendInteraction: async () => {
				throw new Error("unexpected manual-action fallback");
			},
		});

		assert.deepEqual(completions, ["resolved"]);
		assert.equal(openedPages, 0);
		assert.equal(context.pages().length, 1);
		assert.equal(new URL(page.url()).origin, "https://app.whoop.com");
		await context.close();
	} finally {
		await browser.close();
	}
});

test("page fetch keeps Cognito token inside browser evaluation and wrong-origin storage fails typed", async () => {
	const page = {
		evaluate: async (
			fn: (args: { apiBase: string; requestPath: string }) => Promise<unknown>,
			args: unknown,
		) => {
			const prior = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
			Object.defineProperty(globalThis, "localStorage", {
				configurable: true,
				get: () => {
					throw new Error("denied");
				},
			});
			try {
				return await fn(args as { apiBase: string; requestPath: string });
			} finally {
				if (prior) {
					Object.defineProperty(globalThis, "localStorage", prior);
				} else {
					Reflect.deleteProperty(globalThis, "localStorage");
				}
			}
		},
	} as Pick<Page, "evaluate"> as Page;
	assert.deepEqual(await makeWhoopPageFetch(page)("/probe"), {
		status: 401,
		json: null,
	});
	assert.deepEqual(parseFetchTextForTest(200, "not json"), {
		status: 200,
		json: null,
		invalidJson: true,
	});
});

test("page fetch uses the current WHOOP auth cookie without returning the token", async () => {
	let observedAuthorization: string | null = null;
	const page = {
		evaluate: async (
			fn: (args: { apiBase: string; requestPath: string }) => Promise<unknown>,
			args: unknown,
		) => {
			const priorDocument = Object.getOwnPropertyDescriptor(
				globalThis,
				"document",
			);
			const priorFetch = globalThis.fetch;
			const priorStorage = Object.getOwnPropertyDescriptor(
				globalThis,
				"localStorage",
			);
			Object.defineProperty(globalThis, "document", {
				configurable: true,
				value: {
					cookie: "whoop-auth-user=fixture; whoop-auth-token=cookie-token",
				},
			});
			Object.defineProperty(globalThis, "localStorage", {
				configurable: true,
				value: {},
			});
			globalThis.fetch = (_input, init) => {
				observedAuthorization = new Headers(init?.headers).get("authorization");
				return Promise.resolve(
					new Response('{"account":"ok"}', { status: 200 }),
				);
			};
			try {
				return await fn(args as { apiBase: string; requestPath: string });
			} finally {
				globalThis.fetch = priorFetch;
				if (priorDocument) {
					Object.defineProperty(globalThis, "document", priorDocument);
				} else {
					Reflect.deleteProperty(globalThis, "document");
				}
				if (priorStorage) {
					Object.defineProperty(globalThis, "localStorage", priorStorage);
				} else {
					Reflect.deleteProperty(globalThis, "localStorage");
				}
			}
		},
	} as Pick<Page, "evaluate"> as Page;

	assert.deepEqual(await makeWhoopPageFetch(page)("/probe"), {
		status: 200,
		json: { account: "ok" },
	});
	assert.equal(observedAuthorization, "bearer cookie-token");
});

const OK_RESPONSE = () => new Response('{"account":"ok"}', { status: 200 });

/** A page fetch over this cookie string and localStorage: every Authorization it sends, in order, and `respond` answers each (200 ok by default). */
function pageFetchFor(
	cookie: string,
	storage: Record<string, string>,
	respond: (
		authorization: string | null,
		init?: RequestInit,
	) => Response = OK_RESPONSE,
): { authorizations: Array<string | null>; fetchPath: WhoopFetch } {
	const authorizations: Array<string | null> = [];
	const page = {
		evaluate: async (
			fn: (args: {
				apiBase: string;
				requestPath: string;
				preferredSource: number | null;
			}) => Promise<unknown>,
			args: unknown,
		) => {
			const priorDocument = Object.getOwnPropertyDescriptor(
				globalThis,
				"document",
			);
			const priorFetch = globalThis.fetch;
			const priorStorage = Object.getOwnPropertyDescriptor(
				globalThis,
				"localStorage",
			);
			const store = { ...storage };
			Object.defineProperty(globalThis, "document", {
				configurable: true,
				value: { cookie },
			});
			// Object.keys(localStorage) lists the stored keys, as in a browser.
			Object.defineProperty(globalThis, "localStorage", {
				configurable: true,
				value: Object.assign(
					Object.create({
						getItem: (key: string) =>
							Object.hasOwn(store, key) ? store[key] : null,
					}),
					store,
				),
			});
			globalThis.fetch = (_input, init) => {
				const authorization = new Headers(init?.headers).get("authorization");
				authorizations.push(authorization);
				return Promise.resolve(respond(authorization, init));
			};
			try {
				return await fn(
					args as {
						apiBase: string;
						requestPath: string;
						preferredSource: number | null;
					},
				);
			} finally {
				globalThis.fetch = priorFetch;
				if (priorDocument) {
					Object.defineProperty(globalThis, "document", priorDocument);
				} else {
					Reflect.deleteProperty(globalThis, "document");
				}
				if (priorStorage) {
					Object.defineProperty(globalThis, "localStorage", priorStorage);
				} else {
					Reflect.deleteProperty(globalThis, "localStorage");
				}
			}
		},
	} as Pick<Page, "evaluate"> as Page;
	return { authorizations, fetchPath: makeWhoopPageFetch(page) };
}

/** One page fetch with this cookie string and localStorage: the Authorization it sent last (null: no request), all of them in order, and its result. */
async function authorizationFor(
	cookie: string,
	storage: Record<string, string>,
	respond?: (authorization: string | null, init?: RequestInit) => Response,
): Promise<{
	authorization: string | null;
	authorizations: Array<string | null>;
	result: unknown;
}> {
	const { authorizations, fetchPath } = pageFetchFor(cookie, storage, respond);
	const result = await fetchPath("/probe");
	return {
		authorization: authorizations.at(-1) ?? null,
		authorizations,
		result,
	};
}

test("page fetch URL-decodes and unquotes the WHOOP auth cookie, as the web app reads it", async () => {
	for (const cookie of [
		`whoop-auth-token=${encodeURIComponent('"eyJ.cookie-token"')}`,
		`whoop-auth-token=${encodeURIComponent("eyJ.cookie-token")}`,
		"whoop-auth-token=eyJ.cookie-token",
	]) {
		const { authorization, result } = await authorizationFor(
			`whoop-auth-user=fixture; ${cookie}`,
			{},
		);
		assert.equal(authorization, "bearer eyJ.cookie-token", cookie);
		assert.ok(
			!JSON.stringify(result).includes("cookie-token"),
			`${cookie}: the token left the page`,
		);
	}
});

test("without the cookie, page fetch uses the web app's whoop.security.accessToken, JSON-quoted or bare", async () => {
	for (const stored of [
		JSON.stringify("eyJ.stored-token"),
		"eyJ.stored-token",
	]) {
		const { authorization } = await authorizationFor(
			"whoop-auth-user=fixture",
			{
				"whoop.security.accessToken": stored,
				"whoop.security.refreshToken": JSON.stringify("refresh-not-sent"),
			},
		);
		assert.equal(authorization, "bearer eyJ.stored-token", stored);
	}
});

test("the cookie wins over a stored token, and the old Cognito key is used only when neither is there", async () => {
	const cognito = "CognitoIdentityServiceProvider.client.user.accessToken";
	assert.equal(
		(
			await authorizationFor("whoop-auth-token=eyJ.cookie-token", {
				"whoop.security.accessToken": "eyJ.stale",
				[cognito]: "eyJ.cognito",
			})
		).authorization,
		"bearer eyJ.cookie-token",
	);
	assert.equal(
		(
			await authorizationFor("", {
				"whoop.security.accessToken": "eyJ.stored-token",
				[cognito]: "eyJ.cognito",
			})
		).authorization,
		"bearer eyJ.stored-token",
	);
	assert.equal(
		(await authorizationFor("", { [cognito]: "eyJ.cognito" })).authorization,
		"bearer eyJ.cognito",
	);
});

test("an empty or malformed token is no token: a 401 with no request", async () => {
	const cases: Array<[string, Record<string, string>]> = [
		["whoop-auth-token=", {}],
		[`whoop-auth-token=${encodeURIComponent('"unterminated')}`, {}],
		["", { "whoop.security.accessToken": '""' }],
		["", {}],
	];
	for (const [cookie, storage] of cases) {
		const { authorization, result } = await authorizationFor(cookie, storage);
		assert.equal(authorization, null, cookie);
		assert.deepEqual(result, { status: 401, json: null });
	}
});

test("a 401 on the cookie token is retried once with the stored token, which the next read then uses first", async () => {
	const { authorizations, fetchPath } = pageFetchFor(
		"whoop-auth-token=eyJ.cookie-token",
		{ "whoop.security.accessToken": JSON.stringify("eyJ.stored-token") },
		(authorization) =>
			authorization === "bearer eyJ.stored-token"
				? OK_RESPONSE()
				: new Response("{}", { status: 401 }),
	);
	assert.deepEqual(await fetchPath("/probe"), {
		status: 200,
		json: { account: "ok" },
	});
	assert.deepEqual(authorizations, [
		"bearer eyJ.cookie-token",
		"bearer eyJ.stored-token",
	]);
	// The same page fetch, next request: the store that answered goes first.
	assert.deepEqual(await fetchPath("/next"), {
		status: 200,
		json: { account: "ok" },
	});
	assert.deepEqual(authorizations.slice(2), ["bearer eyJ.stored-token"]);
});

test("no read carries WHOOP's cookies, which can push its headers past the API's limit", async () => {
	// The API answers 431 without CORS headers, which the page sees as a failed fetch.
	const headersTooLarge = (init?: RequestInit) => {
		if (init?.credentials !== "omit") throw new TypeError("Failed to fetch");
	};
	const { authorizations, result } = await authorizationFor(
		"whoop-auth-token=refused",
		{ "whoop.security.accessToken": "accepted" },
		(authorization, init) => {
			headersTooLarge(init);
			return authorization === "bearer accepted"
				? OK_RESPONSE()
				: new Response("{}", { status: 401 });
		},
	);
	assert.deepEqual(authorizations, ["bearer refused", "bearer accepted"]);
	assert.deepEqual(result, { status: 200, json: { account: "ok" } });
});

test("a read that a navigation dropped is made again after a pause", async () => {
	const source = scriptedFetch(
		await fixture("bootstrap.json"),
		await fixture("cycles.json"),
	);
	const sleeps: number[] = [];
	let dropped = 0;
	const harness = makeRecordingEmit(validateRecord);
	await collectWhoop({
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		fetchPath: rereadAfterNavigation(
			(path) => {
				if (dropped < 2) {
					dropped += 1;
					return Promise.reject(new Error("Execution context was destroyed"));
				}
				return source.fetch(path);
			},
			async (ms) => {
				sleeps.push(ms);
			},
		),
		now: NOW,
		requested: new Set(["cycles"]),
		state: {},
	});
	assert.deepEqual(sleeps, [1500, 1500]);
	assert.equal(
		harness.emitted.filter((record) => record.stream === "cycles").length,
		2,
	);
});

test("a read that every retry drops fails with the page's own error, and a lost request is not made again", async () => {
	let reads = 0;
	const noWait = async () => {};
	await assert.rejects(
		rereadAfterNavigation(() => {
			reads += 1;
			return Promise.reject(new Error("Execution context was destroyed"));
		}, noWait)("/probe"),
		/Execution context was destroyed/u,
	);
	assert.equal(reads, 4);
	reads = 0;
	assert.deepEqual(
		await rereadAfterNavigation(() => {
			reads += 1;
			return Promise.resolve({ status: 0, json: null });
		}, noWait)("/probe"),
		{ status: 0, json: null },
	);
	assert.equal(reads, 1);
});

test("nights that reach WHOOP after 14 days out of reach are read by the next run", async () => {
	const lastEmptyRun = "2026-08-10T00:00:00.000Z";
	const oldestStored = "2026-07-27T00:00:00.000Z";
	const source = scriptedFetch(await fixture("bootstrap.json"), []);
	const harness = makeRecordingEmit(validateRecord);
	await collectWhoop({
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		fetchPath: source.fetch,
		now: NOW,
		requested: new Set(["sleeps"]),
		state: { sleeps: { through: lastEmptyRun, read_since: null } },
	});
	const start = new URL(
		source.calls.find((path) => path.includes("cycles/details")) ?? "/",
		"https://example.invalid",
	).searchParams.get("startTime");
	assert.ok(start !== null && start < oldestStored, `read from ${start}`);
});

test("a full refresh reads the whole WHOOP history although a position is saved", async () => {
	const source = scriptedFetch(await fixture("bootstrap.json"), []);
	async function oldestRead(
		state: Record<string, unknown>,
		collectionMode: "full_refresh" | "incremental",
	) {
		source.calls.length = 0;
		const harness = makeRecordingEmit(validateRecord);
		await collectWhoop({
			collectionMode,
			emit: harness.emit,
			emitRecord: harness.emitRecord,
			fetchPath: source.fetch,
			now: NOW,
			requested: new Set(historyStreams),
			state,
		});
		return source.calls
			.filter((path) => path.includes("cycles/details"))
			.map((path) =>
				new URL(path, "https://example.invalid").searchParams.get("startTime"),
			)
			.sort()[0];
	}
	const day = 86_400_000;
	const finished = { through: NOW.toISOString() };
	// Two days still owed, and everything before them read.
	const unfinished = {
		history_top: NOW.getTime(),
		history_pending: [[NOW.getTime() - 4 * day, NOW.getTime() - 2 * day]],
	};
	const accountStart = await oldestRead({}, "incremental");
	for (const position of [finished, unfinished]) {
		const state = Object.fromEntries(
			historyStreams.map((stream) => [stream, position]),
		);
		assert.equal(await oldestRead(state, "full_refresh"), accountStart);
	}
});

for (const [label, answer] of [
	["a window WHOOP cannot serve", { status: 503, json: null }],
	[
		"a window with an unreadable record",
		{ status: 200, json: [{ cycle: { id: "drift" }, sleeps: [] }] },
	],
] as const) {
	test(`a full refresh that met ${label} is finished by the next run`, async () => {
		const state: Record<string, unknown> = {
			cycles: { through: NOW.toISOString() },
		};
		let oldest = "";
		let served = false;
		async function run(
			collectionMode: "full_refresh" | "incremental",
			at: Date,
		) {
			const harness = makeRecordingEmit(validateRecord);
			const starts: string[] = [];
			await collectWhoop({
				collectionMode,
				emit: harness.emit,
				emitRecord: harness.emitRecord,
				fetchPath: async (path) => {
					if (path.startsWith("/users-service"))
						return { status: 200, json: syntheticHistoryBootstrap };
					const start =
						new URL(path, "https://example.invalid").searchParams.get(
							"startTime",
						) ?? "";
					starts.push(start);
					return start === oldest && !served
						? answer
						: { status: 200, json: [] };
				},
				now: at,
				requested: new Set(["cycles"]),
				state,
			});
			keepPositions(state, harness);
			return starts;
		}
		oldest = new Date(
			syntheticHistoryBootstrap.account.created_at,
		).toISOString();
		assert.ok((await run("full_refresh", NOW)).includes(oldest));
		served = true;
		const next = new Date(NOW.getTime() + 86_400_000);
		assert.ok((await run("incremental", next)).includes(oldest));
		assert.deepEqual(state.cycles, {
			through: next.toISOString(),
			read_since: null,
		});
	});
}

test("a record outside the requested dates is not counted", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const source = await scoredCycle();
	await collectWhoop({
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		fetchPath: scriptedFetch(syntheticHistoryBootstrap, [source]).fetch,
		isRecordSelected: (stream) => stream !== "sleeps",
		now: NOW,
		requested: new Set(["cycles", "sleeps"]),
		state: {},
	});
	assert.deepEqual(emittedData(harness, "sleeps"), []);
	for (const [stream, count] of [
		["cycles", 1],
		["sleeps", 0],
	] as const) {
		assert.equal(coverageFor(harness, stream).covered, count);
		assert.equal(coverageFor(harness, stream).considered, count);
	}
});

test("a 401 is retried only with a second, different token, and only a 401", async () => {
	const refuse = () => new Response("{}", { status: 401 });
	const same = await authorizationFor(
		"whoop-auth-token=eyJ.one",
		{ "whoop.security.accessToken": "eyJ.one" },
		refuse,
	);
	assert.deepEqual(same.authorizations, ["bearer eyJ.one"]);
	assert.deepEqual(same.result, { status: 401, json: {} });
	const only = await authorizationFor("whoop-auth-token=eyJ.one", {}, refuse);
	assert.deepEqual(only.authorizations, ["bearer eyJ.one"]);
	const both = await authorizationFor(
		"whoop-auth-token=eyJ.one",
		{ "whoop.security.accessToken": "eyJ.two" },
		refuse,
	);
	assert.deepEqual(both.authorizations, ["bearer eyJ.one", "bearer eyJ.two"]);
	assert.deepEqual(both.result, { status: 401, json: {} });
	const server = await authorizationFor(
		"whoop-auth-token=eyJ.one",
		{ "whoop.security.accessToken": "eyJ.two" },
		() => new Response("{}", { status: 500 }),
	);
	assert.deepEqual(server.authorizations, ["bearer eyJ.one"]);
	assert.deepEqual(server.result, { status: 500, json: {} });
});

// One fully scored cycle from the fixture, varied per case below. Open ranges
// and pending rows are synthetic shapes: no captured WHOOP response shows one.
async function scoredCycle(): Promise<{
	cycle: Record<string, unknown>;
	recovery: Record<string, unknown>;
	sleeps: Record<string, unknown>[];
	workouts: Record<string, unknown>[];
}> {
	const [first] = (await fixture("cycles.json")) as {
		cycle: Record<string, unknown>;
		recovery: Record<string, unknown>;
		sleeps: Record<string, unknown>[];
		workouts: Record<string, unknown>[];
	}[];
	assert.ok(first);
	return first;
}

async function collectCycle(
	cycle: unknown,
): Promise<ReturnType<typeof makeRecordingEmit>> {
	const harness = makeRecordingEmit(validateRecord);
	await collectWhoop({
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		fetchPath: scriptedFetch(await fixture("bootstrap.json"), [cycle]).fetch,
		now: NOW,
		requested: new Set(["cycles", "recoveries", "sleeps", "workouts"]),
		state: {},
	});
	return harness;
}

function emittedData(
	harness: ReturnType<typeof makeRecordingEmit>,
	stream: string,
): Record<string, unknown>[] {
	return harness.emitted
		.filter((record) => record.stream === stream)
		.map((record) => record.data);
}

test("an open cycle range keeps its known start date and a null end", async () => {
	const source = await scoredCycle();
	const harness = await collectCycle({
		...source,
		cycle: { ...source.cycle, days: "['2026-07-10',)" },
	});
	const [cycle] = emittedData(harness, "cycles");
	assert.equal(cycle?.days, "['2026-07-10',)");
	assert.equal(cycle?.start_date, "2026-07-10");
	assert.equal(cycle?.end_date, null);
});

test("an open sleep range keeps its known start and a null end", async () => {
	const source = await scoredCycle();
	const harness = await collectCycle({
		...source,
		sleeps: source.sleeps.map((sleep) => ({
			...sleep,
			during: "['2026-07-09T22:24:47.970Z',)",
		})),
	});
	const [sleep] = emittedData(harness, "sleeps");
	assert.equal(sleep?.start_at, "2026-07-09T22:24:47.970Z");
	assert.equal(sleep?.end_at, null);
});

test("an open workout range keeps its known start and a null end", async () => {
	const source = await scoredCycle();
	const harness = await collectCycle({
		...source,
		workouts: source.workouts.map((workout) => ({
			...workout,
			during: "['2026-07-10T08:15:00.000Z',)",
		})),
	});
	const [workout] = emittedData(harness, "workouts");
	assert.equal(workout?.start_at, "2026-07-10T08:15:00.000Z");
	assert.equal(workout?.end_at, null);
});

test("a pending recovery with null metrics is not emitted and does not fail the cycle", async () => {
	const source = await scoredCycle();
	const harness = await collectCycle({
		...source,
		recovery: {
			state: "pending",
			hrv_rmssd: null,
			recovery_score: null,
			created_at: null,
			resting_heart_rate: null,
			spo2: null,
			skin_temp_celsius: null,
		},
	});
	assert.equal(emittedData(harness, "cycles").length, 1);
	assert.deepEqual(emittedData(harness, "recoveries"), []);
	assert.equal(emittedData(harness, "sleeps").length, 1);
});

test("a pending sleep with null metrics is not emitted and does not fail the cycle", async () => {
	const source = await scoredCycle();
	const harness = await collectCycle({
		...source,
		sleeps: source.sleeps.map((sleep) => ({
			...sleep,
			state: "pending",
			time_in_bed: null,
			light_sleep_duration: null,
			slow_wave_sleep_duration: null,
			rem_sleep_duration: null,
			wake_duration: null,
			respiratory_rate: null,
			score: null,
		})),
	});
	assert.equal(emittedData(harness, "cycles").length, 1);
	assert.equal(emittedData(harness, "recoveries").length, 1);
	assert.deepEqual(emittedData(harness, "sleeps"), []);
});

test("a pending recovery with zero metrics is not emitted as a scored recovery", async () => {
	const source = await scoredCycle();
	const harness = await collectCycle({
		...source,
		recovery: {
			state: "pending",
			hrv_rmssd: 0,
			recovery_score: 0,
			created_at: "2026-07-10T17:59:12.250Z",
			resting_heart_rate: 0,
			spo2: 0,
			skin_temp_celsius: 0,
		},
	});
	assert.equal(emittedData(harness, "cycles").length, 1);
	assert.deepEqual(emittedData(harness, "recoveries"), []);
});

test("a pending sleep is not emitted, whether its metrics are zero or look scored", async () => {
	const source = await scoredCycle();
	const [sleep] = source.sleeps;
	assert.ok(sleep);
	const harness = await collectCycle({
		...source,
		sleeps: [
			{
				...sleep,
				state: "pending",
				created_at: "2026-07-10T06:26:12.340Z",
				time_in_bed: 0,
				light_sleep_duration: 0,
				slow_wave_sleep_duration: 0,
				rem_sleep_duration: 0,
				wake_duration: 0,
				respiratory_rate: 0,
				score: 0,
			},
			// Every value here is valid for the scored shape, so only the
			// pending check keeps it out.
			{
				...sleep,
				activity_id: "c2f6e4b3-8d0a-4f32-9b7e-4a1d2c3b0e95",
				state: "pending",
			},
		],
	});
	assert.equal(emittedData(harness, "cycles").length, 1);
	assert.deepEqual(emittedData(harness, "sleeps"), []);
});

test("wrongly typed pending WHOOP metrics leave the affected stream retryable", async () => {
	const source = await scoredCycle();
	const recovery = await collectCycle({
		...source,
		recovery: { ...source.recovery, state: "pending", hrv_rmssd: "0.05" },
	});
	expectRetry(recovery, "recoveries");
	assert.equal(coverageFor(recovery, "recoveries").considered, 1);
	assert.deepEqual(emittedData(recovery, "recoveries"), []);

	const sleep = await collectCycle({
		...source,
		sleeps: source.sleeps.map((sleep) => ({
			...sleep,
			state: "pending",
			wake_duration: "1478304",
		})),
	});
	expectRetry(sleep, "sleeps");
	assert.equal(coverageFor(sleep, "sleeps").considered, 1);
	assert.deepEqual(emittedData(sleep, "sleeps"), []);
});

test("after an earlier or removed start date, WHOOP history is read again once from its beginning", async () => {
	const requested = new Set(["cycles", "sleeps"]);
	const source = scriptedFetch(await fixture("bootstrap.json"), []);
	async function run(
		state: Record<string, unknown>,
		startDates: ReadonlyMap<string, string> = new Map(),
	) {
		source.calls.length = 0;
		const harness = makeRecordingEmit(validateRecord);
		await collectWhoop({
			emit: harness.emit,
			emitRecord: harness.emitRecord,
			fetchPath: source.fetch,
			now: NOW,
			requested,
			startDates,
			state,
		});
		const saved: Record<string, unknown> = {};
		const said: string[] = [];
		for (const message of harness.protocolMessages) {
			if (message.type === "STATE") saved[message.stream] = message.cursor;
			if (message.type === "PROGRESS")
				said.push(`${message.stream}: ${message.message}`);
		}
		const starts = source.calls
			.filter((path) => path.includes("cycles/details"))
			.map((path) =>
				new URL(path, "https://example.invalid").searchParams.get("startTime"),
			)
			.sort();
		return { oldest: starts[0], said, saved };
	}
	const overlap = "2026-07-29T00:00:00.000Z";
	const first = await run(
		{},
		new Map([
			["cycles", "2026-08-01"],
			["sleeps", "2026-08-01T00:00:00Z"],
		]),
	);
	assert.deepEqual(first.said, []);
	const accountStart = first.oldest;
	assert.ok(accountStart && accountStart < overlap);
	// The start date is gone. What it left out is read, for both streams.
	const second = await run(first.saved);
	assert.equal(second.oldest, accountStart);
	assert.deepEqual(second.said, [
		"cycles: Reading everything again once, because the start date is now earlier",
		"sleeps: Reading everything again once, because the start date is now earlier",
	]);

	assert.deepEqual(first.saved, {
		cycles: { through: NOW.toISOString(), read_since: "2026-08-01" },
		sleeps: { through: NOW.toISOString(), read_since: "2026-08-01T00:00:00Z" },
	});

	const third = await run(second.saved);
	assert.equal(third.oldest, overlap);
	assert.deepEqual(third.said, []);

	// A position of an older version does not say which start date it had.
	const upgraded = await run({
		cycles: { through: NOW.toISOString() },
		sleeps: { through: NOW.toISOString() },
	});
	assert.equal(upgraded.oldest, accountStart);
	assert.equal(upgraded.said.length, 2);
	assert.deepEqual(upgraded.saved, second.saved);
});

test("a pending recovery deferred on one run is emitted by the next run inside the overlap", async () => {
	const source = await scoredCycle();
	const bootstrap = await fixture("bootstrap.json");
	const requested = new Set(["cycles", "recoveries"]);
	const first = makeRecordingEmit(validateRecord);
	await collectWhoop({
		emit: first.emit,
		emitRecord: first.emitRecord,
		fetchPath: scriptedFetch(bootstrap, [
			{
				...source,
				cycle: { ...source.cycle, days: "['2026-07-10',)" },
				recovery: { state: "pending", hrv_rmssd: null, recovery_score: null },
			},
		]).fetch,
		now: new Date("2026-07-10T21:00:00.000Z"),
		requested,
		state: {},
	});
	assert.deepEqual(emittedData(first, "recoveries"), []);
	const state: Record<string, unknown> = {};
	keepPositions(state, first);
	assert.equal((state.recoveries as { read_since?: unknown }).read_since, null);
	assert.ok((state.recoveries as { history_debt?: unknown[] }).history_debt?.length,
		"explicit pending score remains owed outside overlap");

	const second = makeRecordingEmit(validateRecord);
	const refresh = scriptedFetch(bootstrap, [source]);
	await collectWhoop({
		emit: second.emit,
		emitRecord: second.emitRecord,
		fetchPath: refresh.fetch,
		now: new Date("2026-07-11T21:00:00.000Z"),
		requested,
		state,
	});
	const cycleCall = refresh.calls.find((path) =>
		path.includes("cycles/details"),
	);
	assert.equal(
		new URL(cycleCall ?? "/", "https://example.invalid").searchParams.get(
			"startTime",
		),
		"2026-06-25T21:00:00.000Z",
	);
	assert.deepEqual(
		emittedData(second, "recoveries").map((row) => row.recovery_score),
		[66],
	);
});

test("a night scored later than the overlap still arrives, and stops being asked for after 60 days", async () => {
	const source = await scoredCycle();
	const bootstrap = await fixture("bootstrap.json");
	const night = {
		...source,
		cycle: { ...source.cycle, days: "['2026-07-10','2026-07-11')" },
	};
	const unscored = {
		...night,
		recovery: { state: "pending", hrv_rmssd: null, recovery_score: null },
	};
	const state: Record<string, unknown> = {};
	const syncOn = async (now: string, row: unknown) => {
		const run = makeRecordingEmit(validateRecord);
		let askedForNight = false;
		await collectWhoop({
			emit: run.emit,
			emitRecord: run.emitRecord,
			// Like WHOOP, answer only with the nights of the asked range.
			fetchPath: async (path) => {
				if (path.startsWith("/users-service")) {
					return { status: 200, json: bootstrap };
				}
				const range = new URL(path, "https://example.invalid").searchParams;
				const has =
					(range.get("startTime") ?? "") <= "2026-07-10T12" &&
					"2026-07-10T12" < (range.get("endTime") ?? "");
				askedForNight ||= has;
				return { status: 200, json: has ? [row] : [] };
			},
			now: new Date(now),
			requested: new Set(["cycles", "recoveries"]),
			state,
		});
		keepPositions(state, run);
		assert.equal(
			run.protocolMessages.some((m) => m.type === "SKIP_RESULT"),
			false,
			"nothing failed; the desktop app drops the position for any notice",
		);
		return {
			askedForNight,
			scores: emittedData(run, "recoveries").map((r) => r.recovery_score),
		};
	};
	assert.deepEqual((await syncOn("2026-07-12T21:00:00Z", unscored)).scores, []);
	assert.deepEqual((await syncOn("2026-08-11T21:00:00Z", unscored)).scores, []);
	assert.deepEqual((await syncOn("2026-08-15T21:00:00Z", night)).scores, [66]);
	assert.equal(
		(await syncOn("2026-08-16T21:00:00Z", night)).askedForNight,
		false,
		"a scored night is not asked for again",
	);

	// A position as the version before saved it: only how far it had read.
	for (const stream of ["cycles", "recoveries"]) {
		state[stream] = { through: "2026-07-15T21:00:00.000Z" };
	}
	assert.deepEqual((await syncOn("2026-07-20T21:00:00Z", unscored)).scores, []);
	// Both the overlap and the owed days hold it; the same key is stored once.
	assert.deepEqual(
		new Set((await syncOn("2026-08-25T21:00:00Z", night)).scores),
		new Set([66]),
	);

	for (const key of Object.keys(state)) {
		delete state[key];
	}
	await syncOn("2026-07-12T21:00:00Z", unscored);
	await syncOn("2026-09-20T21:00:00Z", unscored);
	assert.equal(
		(await syncOn("2026-10-20T21:00:00Z", unscored)).askedForNight,
		false,
		"a night that never gets a score does not stay owed for ever",
	);
});
