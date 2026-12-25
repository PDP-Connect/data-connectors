// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { corosApi, fixtureData } from "./fake-coros.ts";
import { type CorosCollectContext, collectCorosBrowser } from "./index.ts";

test("an empty activity page before the declared end does not advance the cursor", async () => {
	const fixture = fixtureData();
	fixture.activities = [];
	const api = corosApi(fixture);
	const cursor = { v: 1, floor: "2016-01-01", next_day: "2026-11-09" };
	const messages: Array<{ type: string; stream?: string; cursor?: unknown }> =
		[];
	const page = {
		goto: async () => null,
		evaluate: async (_fn: unknown, { path }: { path: string }) => {
			const answer = api(path);
			if (path.startsWith("/activity/query")) {
				const body = JSON.parse(answer.body) as { data: { totalPage: number } };
				body.data.totalPage = 3;
				return {
					kind: "response",
					retryAfter: null,
					region: 1,
					...answer,
					body: JSON.stringify(body),
				};
			}
			return { kind: "response", retryAfter: null, region: 1, ...answer };
		},
	} as unknown as CorosCollectContext["page"];
	const ctx: CorosCollectContext = {
		page,
		state: { activities: cursor },
		collectionMode: "incremental",
		requested: new Map([
			["activities", { name: "activities" }],
		]) as CorosCollectContext["requested"],
		emit: async (message) => {
			messages.push(message as (typeof messages)[number]);
		},
		emitRecord: async () => {
			assert.fail("an incomplete empty window emitted a record");
		},
	};
	await collectCorosBrowser(
		ctx,
		{ requestDelayMs: 0, refreshSettleMs: 0, sleep: async () => {} },
		new Date("2026-11-10T18:00:00.000Z"),
	);
	const states = messages.filter(
		({ type, stream }) => type === "STATE" && stream === "activities",
	);
	assert.deepEqual(
		states.map(({ cursor: next }) => next),
		[
			{
				v: 2,
				floor: "2016-01-01",
				history_from: "2016-01-01",
				next_day: "2026-11-09",
				account: "472000000000000101",
			},
		],
	);
});
