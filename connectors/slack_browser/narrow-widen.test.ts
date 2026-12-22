// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A record skipped by an earlier, narrower connection must arrive once the
 * connection includes it. Every fingerprinted inventory stream here
 * (workspace, channels, users, user_groups, reminders, stars) full-scans
 * and suppresses unchanged records by fingerprint; if a record the runtime
 * withheld were fingerprinted anyway, the widened sync would skip it as
 * already sent. These tests run narrow, then wide, over an unchanged
 * source: the skipped record arrives once in the wide run and nothing
 * already delivered is sent again.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { collectSlackBrowser } from "./collector.ts";
import {
	DEFAULT_OPTIONS,
	FIXTURE_NOW,
	fakeApi,
	type Harness,
	harness,
	TEAM,
} from "./test-support.ts";

const STREAMS = [
	"workspace",
	"channels",
	"users",
	"user_groups",
	"reminders",
	"stars",
] as const;

/** One fixture record per stream that the narrow run leaves out. */
const EXCLUDED: Record<(typeof STREAMS)[number], string> = {
	workspace: "T0123456789",
	channels: "C0987654321",
	users: "U0555555555",
	user_groups: "S0123456789",
	reminders: "R2",
	stars: "channel:C0987654321",
};

/** The reminders fixture is empty; serve two reminders instead. */
function api() {
	return fakeApi((call) =>
		call.method === "reminders.list"
			? {
					ok: true,
					reminders: [
						{
							id: "R1",
							creator: "U0123456789",
							user: "U0123456789",
							text: "kept",
							time: 1_790_500_000,
						},
						{
							id: "R2",
							creator: "U0123456789",
							user: "U0123456789",
							text: "skipped",
							time: 1_790_600_000,
						},
					],
				}
			: undefined,
	);
}

async function run(h: Harness): Promise<void> {
	await collectSlackBrowser(
		h.ctx,
		{ api: api(), concurrency: 1, now: () => FIXTURE_NOW },
		[TEAM],
		DEFAULT_OPTIONS,
	);
}

function fingerprints(
	h: Harness,
	stream: string,
): Record<string, string> {
	const raw = h.state(stream)?.fingerprints;
	return raw !== null && typeof raw === "object"
		? (raw as Record<string, string>)
		: {};
}

function stateFrom(h: Harness): Record<string, unknown> {
	return Object.fromEntries(
		STREAMS.map((stream) => [stream, h.state(stream)]),
	);
}

test("narrow then wide: each fingerprinted stream delivers its skipped record once, and repeats nothing", async () => {
	// Narrow run: the runtime withholds one record per stream.
	const narrow = harness(STREAMS);
	narrow.ctx.isRecordSelected = (stream, record) =>
		record.id !== EXCLUDED[stream as (typeof STREAMS)[number]];
	await run(narrow);
	for (const stream of STREAMS) {
		assert.equal(
			EXCLUDED[stream] in fingerprints(narrow, stream),
			false,
			`${stream}: withheld record leaves no fingerprint behind`,
		);
	}

	// Wide run over the narrow run's STATE, unchanged source: exactly the
	// skipped record per stream arrives; delivered records do not repeat.
	const wide = harness(STREAMS, { state: stateFrom(narrow) });
	await run(wide);
	for (const stream of STREAMS) {
		assert.deepEqual(
			wide.of(stream).map((record) => record.id),
			[EXCLUDED[stream]],
			`${stream}: widened run delivers the skipped record once only`,
		);
	}

	// A further wide run sends nothing again.
	const again = harness(STREAMS, { state: stateFrom(wide) });
	await run(again);
	for (const stream of STREAMS) {
		assert.deepEqual(
			again.of(stream),
			[],
			`${stream}: steady state re-emits nothing`,
		);
	}
});

test("delivered, then narrow, then wide: an unchanged record is not sent again", async () => {
	const wide = harness(STREAMS);
	await run(wide);

	// Narrow run over the delivered STATE: the excluded records are
	// withheld, and their fingerprints must survive the prune.
	const narrow = harness(STREAMS, { state: stateFrom(wide) });
	narrow.ctx.isRecordSelected = (stream, record) =>
		record.id !== EXCLUDED[stream as (typeof STREAMS)[number]];
	await run(narrow);
	for (const stream of STREAMS) {
		assert.equal(
			fingerprints(narrow, stream)[EXCLUDED[stream]],
			fingerprints(wide, stream)[EXCLUDED[stream]],
			`${stream}: withheld record keeps its older fingerprint`,
		);
	}

	// Wide again, unchanged source: nothing is delivered a second time.
	const widened = harness(STREAMS, { state: stateFrom(narrow) });
	await run(widened);
	for (const stream of STREAMS) {
		assert.deepEqual(
			widened.of(stream),
			[],
			`${stream}: widening after a narrow run repeats nothing unchanged`,
		);
	}
});
