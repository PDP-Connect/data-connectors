// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";

function collect(
	conversations: unknown,
	restoredDate = "",
	paged = "",
	since = "2026-02-01T00:00:00Z",
) {
	return runConnectorProtocolSubprocess({
		cwd: fileURLToPath(new URL("../../", import.meta.url)),
		entrypoint: fileURLToPath(
			new URL("./__fixtures__/scoped-cursor-runtime.ts", import.meta.url),
		),
		env: {
			CHATGPT_FIXTURE_RESTORED_DATE: restoredDate,
			CHATGPT_FIXTURE_PAGED: paged,
		},
		start: {
			type: "START",
			collection_mode: "incremental",
			scope: {
				streams: [
					{
						name: "conversations",
						time_range: { since },
					},
				],
			},
			state: { conversations },
		},
	});
}

test("a conversation with an unknown consent date is still reachable from the checkpoints of a since-bounded run", async () => {
	const prior = "2026-03-01T00:00:00.000Z";
	const persisted = {
		last_update_time: prior,
		detail_version: 2,
		detail_frontier: null,
		enumeration_version: 1,
	};
	const first = await collect(persisted);
	assert.doesNotMatch(first.stderr, /^fixture detail: later-dated$/m);
	const records = first.messages.filter((m) => m.type === "RECORD");
	assert.deepEqual(
		records.map((m) => m.key).toSorted(),
		Array.from({ length: 25 }, (_, i) => `new-${i}`).sort(),
	);

	const states = first.messages.filter(
		(m) => m.type === "STATE" && m.stream === "conversations",
	);
	// Without a new STATE the host keeps the input cursor. A crash may also
	// leave any emitted checkpoint as the last one the host persisted.
	const cursors = states.flatMap((state) =>
		state.type === "STATE" ? [state.cursor] : [],
	);
	const restoredDate = "2026-03-02T00:00:00.000Z";
	const retries = await Promise.all(
		(cursors.length ? cursors : [persisted]).map((cursor) =>
			collect(cursor, restoredDate),
		),
	);
	for (const resumed of retries) {
		assert.ok(
			resumed.messages.some(
				(m) =>
					m.type === "RECORD" &&
					m.stream === "conversations" &&
					m.key === "later-dated" &&
					m.data.update_time === restoredDate,
			),
			"the next run must collect the same conversation once its eligible date is known",
		);
		assert.match(resumed.stderr, /^fixture detail: later-dated$/m);
	}
	const coverage = first.messages.find(
		(m) => m.type === "DETAIL_COVERAGE" && m.stream === "conversations",
	);
	assert.ok(coverage?.type === "DETAIL_COVERAGE");
	assert.equal(
		coverage.considered,
		26,
		"both listings refer to the same unresolved conversation",
	);
	assert.equal(coverage.covered, 25);
});

test("a pending date can be resolved beyond the first primary listing slice", async () => {
	const prior = "2026-03-03T00:00:00.000Z";
	const first = await collect(
		{
			last_update_time: prior,
			enumeration_version: 1,
			detail_version: 2,
			detail_frontier: null,
		},
		"",
		"first",
	);
	assert.doesNotMatch(first.stderr, /^fixture detail: later-dated$/m);
	const state = first.messages.findLast(
		(m) => m.type === "STATE" && m.stream === "conversations",
	);
	assert.ok(state?.type === "STATE");
	assert.match(JSON.stringify(state.cursor), /primary_backfill/);
	const unseen = await collect(state.cursor, "", "absent");
	const partial = unseen.messages.find((m) => m.type === "DETAIL_COVERAGE");
	assert.ok(
		partial?.type === "DETAIL_COVERAGE" &&
			typeof partial.considered === "number" &&
			typeof partial.covered === "number" &&
			partial.considered > partial.covered,
		"clearing a paging anchor must not discard an unseen obligation",
	);
	const differentGrant = await collect(
		state.cursor,
		"",
		"absent",
		"2026-04-01T00:00:00Z",
	);
	const empty = differentGrant.messages.find(
		(m) => m.type === "DETAIL_COVERAGE",
	);
	assert.ok(empty?.type === "DETAIL_COVERAGE" && empty.considered === 0);
	const resumed = await collect(
		state.cursor,
		"2026-03-02T00:00:00.000Z",
		"restored",
	);
	assert.match(resumed.stderr, /^fixture detail: later-dated$/m);
	assert.ok(
		resumed.messages.some(
			(m) => m.type === "RECORD" && m.key === "later-dated",
		),
	);
	const coverage = resumed.messages.find((m) => m.type === "DETAIL_COVERAGE");
	assert.ok(
		coverage?.type === "DETAIL_COVERAGE" &&
			coverage.considered === coverage.covered,
	);
});

test("an oversized date retry table leaves coverage partial and the previous checkpoint intact", async () => {
	const run = await collect({}, "", "overflow");
	const coverage = run.messages.find((m) => m.type === "DETAIL_COVERAGE");
	assert.ok(
		coverage?.type === "DETAIL_COVERAGE" &&
			coverage.considered === 201 &&
			coverage.covered === 0,
	);
	assert.ok(
		run.messages.every(
			(m) => m.type !== "STATE" || m.stream !== "conversations",
		),
	);
});
