// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import {
	makeRecordingEmit,
	savedPosition,
} from "../../packages/polyfill-connectors/src/test-harness.ts";
import {
	collectGarminBrowser,
	type GarminCollectContext,
	type PageFetch,
} from "./index.ts";
import { validateRecord } from "./schemas.ts";

const NOW = new Date("2026-09-20T13:30:00.000Z");
function activity(id: number, day: string, elapsed: number, distance: number) {
	return {
		activityId: id,
		startTimeGMT: day + " 06:00:00",
		startTimeLocal: day + " 06:00:00",
		elapsedDuration: elapsed,
		distance,
		activityType: { typeKey: "walking" },
	};
}
type Activity = ReturnType<typeof activity>;

test("three positive syncs retain all activity records when a duplicate precedes a late import", async () => {
	let state: unknown;
	let source: Activity[] = [];
	const stored = new Map<string, Record<string, unknown>>();
	const emitted: string[][] = [];
	async function sync() {
		const h = makeRecordingEmit(validateRecord);
		const page = {
			goto: async () => null,
			evaluate: async (
				_fn: unknown,
				arg: { path: string },
			): Promise<PageFetch> => {
				const url = new URL(arg.path, "https://example.invalid");
				let body: unknown;
				if (url.pathname === "/gc-api/userprofile-service/userprofile/settings")
					body = { timeZone: "UTC" };
				else {
					assert.equal(
						url.pathname,
						"/gc-api/activitylist-service/activities/search/activities",
					);
					const from = url.searchParams.get("startDate")!,
						to = url.searchParams.get("endDate")!;
					body = source.filter(
						(row) =>
							row.startTimeLocal.slice(0, 10) >= from &&
							row.startTimeLocal.slice(0, 10) <= to,
					);
				}
				return {
					kind: "response",
					status: 200,
					contentType: "application/json",
					retryAfter: null,
					body: JSON.stringify(body),
				};
			},
		} as unknown as GarminCollectContext["page"];
		await collectGarminBrowser(
			{
				page,
				collectionMode: "incremental",
				requested: new Map([["activities", { name: "activities" }]]),
				state: state ? { activities: state } : {},
				emit: h.emit,
				emitRecord: h.emitRecord,
			},
			{ requestDelayMs: 0, sleep: async () => {}, maxWindowsPerRun: 400 },
			NOW,
		);
		assert.equal(h.skipped.length, 0);
		assert.ok(
			h.protocolMessages.some(
				(msg) => msg.type === "STATE" && msg.stream === "activities",
			),
		);
		state = savedPosition(h.protocolMessages, "activities", state);
		emitted.push(h.emitted.map((row) => String(row.data.id)));
		for (const row of h.emitted) stored.set(String(row.data.id), row.data);
	}
	const old = activity(301, "2026-09-16", 120, 200);
	const corrected = activity(301, "2026-09-16", 240, 450);
	const late = activity(302, "2026-09-15", 300, 500);
	const newest = activity(303, "2026-09-17", 360, 600);
	source = [old];
	await sync();
	// The supplied response repeats one identical activity ahead of a distinct
	// newly imported row. Both are positive rows from the same requested piece.
	source = [corrected, corrected, late];
	await sync();
	source = [newest, corrected, corrected, late];
	await sync();
	assert.deepEqual([...stored.keys()].sort(), ["301", "302", "303"]);
	for (const row of [corrected, late, newest]) {
		const got = stored.get(String(row.activityId));
		assert.deepEqual(
			[
				got?.activity_type,
				got?.start_date,
				got?.elapsed_time_s,
				got?.distance_m,
			],
			[
				"walking",
				row.startTimeLocal.slice(0, 10),
				row.elapsedDuration,
				row.distance,
			],
		);
	}
	// The collector may repeat an upsert within a sync; the store is keyed by ID.
	assert.deepEqual(
		emitted.map((ids) => [...new Set(ids)]),
		[["301"], ["301", "302"], ["303"]],
	);
});
