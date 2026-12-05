// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

test("an unbounded nonempty chat list with no turns does not claim message coverage", async () => {
	const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
	const from = source.indexOf("async function finishMessages(");
	const to = source.indexOf("\n}\n", from);
	assert.ok(from >= 0 && to > from);
	const events: string[] = [];
	const finish = runInNewContext(
		stripTypeScriptTypes(source.slice(from, to + 2)) + "\nfinishMessages",
		{
			emitDetailCoverage: async () => {
				events.push("coverage");
			},
			messagesNarrowed: (scope: boolean) => scope,
			failStream: async () => {
				events.push("failure");
			},
			RETRY_BY_RUNTIME: {},
		},
	);
	const tally = { hydratedKeys: ["fixture"], gapKeys: [], turnsRead: 0 };
	await finish({}, ["fixture"], { tally, scope: false }, 1);
	assert.deepEqual(events, ["failure"]);
	events.length = 0;
	await finish({}, ["fixture"], { tally, scope: true }, 1);
	assert.deepEqual(events, ["coverage"]);
});
