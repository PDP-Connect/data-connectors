// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { isCompressedRolloutFile } from "./parsers.ts";

test("uncommitted rollout bytes cannot settle the artifact marker", async () => {
	const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
	const from = source.indexOf("async function captureRolloutBody(");
	const to = source.indexOf("\n}\n", from);
	const helper = source.indexOf("function fileStillAtRolloutBoundary(");
	assert.ok(from >= 0 && to > from);
	let onDiskSize = 17,
		calls = 0,
		appending = false;
	const recorded: unknown[] = [];
	const capture = runInNewContext(
		stripTypeScriptTypes(source.slice(helper >= 0 ? helper : from, to + 2)) +
			"\ncaptureRolloutBody",
		{
			ROLLOUT_MIME_TYPE: "application/x-ndjson",
			isCompressedRolloutFile,
			statSync: () => ({ size: onDiskSize, mtimeMs: 10 }),
			captureFileArtifact: async () => {
				calls++;
				if (appending) onDiskSize++;
				return { status: "captured", sha256: "synthetic-digest" };
			},
		},
	);
	const args = {
		captureLedger: {
			enabled: true,
			record: (...v: unknown[]) => {
				recorded.push(v);
			},
		},
		rolloutAggregates: new Map(),
	};
	const committed = { size: 10, mtimeMs: 10 };
	// A complete JSONL record followed by unfinished bytes.
	assert.equal(
		await capture(args, "fixture.jsonl", "k", undefined, committed),
		undefined,
	);
	assert.equal(calls, 0);
	onDiskSize = 10;
	appending = true;
	assert.equal(
		await capture(args, "fixture.jsonl", "k", undefined, committed),
		undefined,
	);
	assert.equal(recorded.length, 0);
	appending = false;
	onDiskSize = 10;
	assert.equal(
		await capture(args, "fixture.jsonl", "k", undefined, committed),
		"synthetic-digest",
	);
	assert.equal(recorded.length, 1);
});
