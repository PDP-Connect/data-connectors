// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

test("malformed location collection is reported without success progress or checkpoint", async () => {
	const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
	const from = source.indexOf("async function collectLocationHistory(");
	const to = source.indexOf("\n}\n", from);
	assert.ok(from >= 0 && to > from);
	const read = { unreadable: 0, withoutList: 0 };
	const events: Record<string, unknown>[] = [];
	const fn = runInNewContext(
		stripTypeScriptTypes(source.slice(from, to + 2)) +
			"\ncollectLocationHistory",
		{
			findLocationFiles: () => ["synthetic.json"],
			startHistoryRead: () => read,
			readEntries: () => {
				read.withoutList += 1;
				read.unreadable += 1;
				return [];
			},
			emitCoverageProgress: async (
				_emit: unknown,
				fact: Record<string, unknown>,
			) => {
				events.push(fact);
			},
			diagnoseEmitStart: () => {},
		},
	);
	await fn(
		{
			emit: async (message: Record<string, unknown>) => {
				events.push(message);
			},
			emitRecord: () => assert.fail("unexpected record"),
		},
		".",
		{},
	);
	assert.equal(events.length, 1);
	assert.equal(events[0]?.type, "SKIP_RESULT");
	assert.equal(events[0]?.reason, "location_records_malformed");
});
