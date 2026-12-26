// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { makeCollectorCheckpointHarness } from "../../packages/polyfill-connectors/src/test-fixtures/collector-checkpoint.ts";

const position = {
	next_page_token: "page-2",
	streams: "trips",
	fresh_ids: ["newest"],
	page_ids: ["older"],
};

function tripIds(messages: EmittedMessage[]): unknown[] {
	return messages.flatMap((m) => (m.type === "RECORD" ? [m.data.id] : []));
}

test("Uber commits a partial page's starting position and replays that page on the next run", async (t) => {
	const collector = makeCollectorCheckpointHarness(t);
	const connector = new URL("./index.ts", import.meta.url);
	const schemas = new URL("./schemas.ts", import.meta.url);
	const budgetModule = new URL(
		"../../packages/polyfill-connectors/src/run-budget.ts",
		import.meta.url,
	);
	const run = (expire: boolean) =>
		collector.run(
			"uber",
			["trips"],
			`
		import { collectAllStreams } from ${JSON.stringify(connector.href)};
		import { validateRecord } from ${JSON.stringify(schemas.href)};
		import { RunBudget } from ${JSON.stringify(budgetModule.href)};
		let now = 0;
		const budget = new RunBudget({maxWallClockMs: 10, now: () => now});
		budget.tripReason();
		runConnector({
			name: "uber", validateRecord,
			collect(ctx) {
				return collectAllStreams(ctx, async (name, _query, vars) => {
					if (name === "Activities") {
						const past = vars.profileType === "BUSINESS"
							? { activities: [] }
							: vars.nextPageToken === "page-2"
							? { activities: [{uuid: "older"}, {uuid: "oldest"}] }
							: { activities: [{uuid: "newest"}], nextPageToken: "page-2" };
						return { status: 200, body: JSON.stringify({data: {activities: {past}}}) };
					}
					if (${expire} && vars.tripUUID === "older") now = 10;
					return { status: 200, body: JSON.stringify({data: {getTrip: {trip: {status: "COMPLETED"}}}}) };
				}, async () => {}, budget);
			},
		});
	`,
		);

	const first = await run(true);
	assert.deepEqual(tripIds(first.messages), ["newest", "older"]);
	assert.deepEqual(
		first.messages.flatMap((m) =>
			m.type === "SKIP_RESULT" ? [[m.stream, m.reason, m.recovery_hint]] : [],
		),
		[
			[
				"trips",
				"trips_run_budget_deferred",
				{ action: "retry_by_runtime", retryable: true },
			],
		],
	);
	const coverage = first.messages.find((m) => m.type === "DETAIL_COVERAGE");
	assert.equal(coverage?.considered, 2);
	assert.equal(coverage?.covered, 2);
	assert.equal(first.result.done?.status, "succeeded");
	assert.deepEqual(
		first.result.done && "covered" in first.result.done
			? first.result.done.covered
			: undefined,
		[],
	);
	assert.deepEqual(first.result.flushedState, { trips: position });
	assert.deepEqual(collector.writes, [{ trips: position }]);
	assert.ok(
		first.messages.findLastIndex((m) => m.type === "RECORD") <
			first.messages.findIndex((m) => m.type === "STATE"),
	);

	const second = await run(false);
	assert.deepEqual(second.result.priorState, { trips: position });
	assert.deepEqual(
		tripIds(second.messages),
		["oldest"],
		"already copied rows of the saved page do not consume the next budget",
	);
	assert.deepEqual(second.result.flushedState, { trips: {} });
});
