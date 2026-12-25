// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Several syncs in a row on each host. See connectors/_conformance/host-model/README.md. */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import {
	assertSyncs,
	runSyncs,
	type SyncPlan,
} from "../_conformance/host-model/run-syncs.ts";
import { ACTIVITY_LIMIT, collectMuseWith } from "./index.ts";
import { activityId } from "./parsers.ts";
import { validateRecord } from "./schemas.ts";

type Activity = Parameters<typeof activityId>[0];
const STREAM = "activities";
const read = (file: string): unknown =>
	JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8"));
const fixture = read("./__fixtures__/activity.json") as {
	days: Array<{ activities: Activity[] }>;
};
const [day] = fixture.days;
const template = day?.activities[0];
assert.ok(day && template);

/** An activity `minutes` before noon on 31 January. */
const activity = (minutes: number): Activity => ({
	...template,
	message_id: `00000000-0000-4000-8000-${String(minutes).padStart(12, "0")}`,
	timestamp: new Date(Date.UTC(2026, 0, 31, 12) - minutes * 60_000)
		.toISOString()
		.replace(".000Z", "Z"),
});
const log = (count: number): Activity[] =>
	Array.from({ length: count }, (_, i) => activity(i));

function plan(
	host: Host,
	activities: Activity[],
	pageSize = ACTIVITY_LIMIT,
): SyncPlan {
	let calls = 0;
	return {
		host,
		manifest: read("./manifest.json") as SyncPlan["manifest"],
		streams: [STREAM],
		validateRecord,
		rows: () => ({ [STREAM]: activities.map(activityId) }),
		collect: (ctx) =>
			collectMuseWith(ctx, {
				call: async (method, params) => {
					assert.equal(method, "activity.list");
					calls += 1;
					const before =
						typeof params.before === "string"
							? Date.parse(params.before)
							: Number.POSITIVE_INFINITY;
					const page = activities
						.filter((a) => Date.parse(a.timestamp) < before)
						.sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))
						.slice(0, pageSize);
					return {
						days: page.length
							? [{ ...day, count: page.length, activities: page }]
							: [],
					};
				},
			}),
		work: { used: () => calls, perSync: 501 },
	};
}

for (const host of HOSTS) {
	test(`new activity between two syncs, ${host.name}`, async () => {
		const activities = log(ACTIVITY_LIMIT * 3);
		assertSyncs(
			await runSyncs({
				...plan(host, activities),
				changes: {
					2: () => {
						for (let i = 1; i <= ACTIVITY_LIMIT * 2 + 5; i += 1)
							activities.push({
								...activity(10_000 + i),
								timestamp: new Date(
									Date.UTC(2026, 1, 1) + i * 60_000,
								).toISOString(),
							});
					},
				},
			}),
		);
	});

	test(`activity that appears late, ${host.name}`, async () => {
		const why =
			"an activity that Muse lists only after a sync, dated more than a page before the newest one, is never read";
		const activities = log(ACTIVITY_LIMIT * 3);
		assertSyncs(
			await runSyncs({
				...plan(host, activities),
				changes: {
					2: () =>
						activities.push({
							...activity(20_000),
							timestamp: "2026-01-31T10:59:30Z",
						}),
				},
			}),
			[
				{ check: "false_complete", stream: STREAM, why },
				{ check: "lost", stream: STREAM, why },
			],
		);
	});

	test(`a log longer than 500 pages, ${host.name}`, async () => {
		// The limit counts pages, so small pages keep this small. Every page after
		// the first starts with the last activity of the one before: 500 pages of
		// two bring 501 activities.
		const report = await runSyncs(plan(host, log(600), 2));
		const desktop = host.name === "desktop";
		assert.equal(report.syncs.at(-1)?.stored[STREAM], desktop ? 501 : 600);
		assertSyncs(
			report,
			desktop
				? [
						{
							check: "stuck",
							stream: STREAM,
							why: "the desktop app drops the position of a list with any notice, also one that says the next sync goes on",
						},
					]
				: [],
		);
	});
	test(`a page budget ending between goal variants preserves all variants, ${host.name}`, async () => {
		const goalFixture = read("./__fixtures__/goals-tracking.json") as {
			goals: Array<Record<string, unknown>>;
		};
		const template = goalFixture.goals[0];
		assert.ok(template);
		const ids = ["goal_fixture_a", "goal_fixture_b", "goal_fixture_c"];
		const goals = ids.map((goal_id) => ({ ...template, goal_id }));
		let calls = 0;
		const report = await runSyncs({
			host,
			manifest: read("./manifest.json") as SyncPlan["manifest"],
			streams: ["goals"],
			validateRecord,
			maxSyncs: 5,
			work: { used: () => calls, perSync: 1 },
			rows: () => ({ goals: ids }),
			collect: (ctx) => collectMuseWith(ctx, {
				call: async (method, params) => {
					assert.equal(method, "goals.list");
					calls += 1;
					const index = params.source === "user_goal" ? 0
						: params.source === "assistant_tracking" ? 1 : 2;
					return { goals: [goals[index]], warnings: [], pagination: { has_next_page: false } };
				},
			}, { goals: 1 }),
		});
		// The desktop host model currently drops deferred positions, as in the
		// activity test above. Do not simulate host support it does not have.
		const desktop = host.name === "desktop";
		assert.equal(report.syncs.at(-1)?.stored.goals, desktop ? 1 : 3);
		assertSyncs(report, desktop ? [{
			check: "stuck", stream: "goals",
			why: "desktop drops a continuation-bearing position in the current host model",
		}] : []);
	});
}
