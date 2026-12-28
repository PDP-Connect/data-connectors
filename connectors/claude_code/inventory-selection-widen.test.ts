// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";

test("the wider Claude Code scope receives an unchanged config inventory record once", async () => {
	const home = await mkdtemp(join(tmpdir(), "claude-selection-fixture-"));
	const stream = "config_inventory";
	try {
		await writeFile(join(home, "settings.json"), "{}\n");
		const pass = async (resources?: string[], cursor?: unknown, mode?: "full_refresh") => {
			const out = await runConnectorProtocolSubprocess({
				allowFailedDone: true,
				cwd: join(import.meta.dirname, "../.."),
				entrypoint: "connectors/claude_code/index.ts",
				env: {
					CLAUDE_CODE_HOME: home,
					CLAUDE_CODE_PROJECTS_DIR: join(home, "projects"),
				},
				start: {
					type: "START",
					...(mode ? { collection_mode: mode } : {}),
					scope: {
						streams: [{ name: stream, ...(resources ? { resources } : {}) }],
					},
					...(cursor === undefined ? {} : { state: { [stream]: cursor } }),
				},
			});
			assert.equal(out.code, 0);
			const state = out.messages.find(
				(m) => m.type === "STATE" && m.stream === stream,
			);
			assert.ok(state?.type === "STATE");
			return {
				cursor: state.cursor,
				delivered: out.messages.filter(
					(m) => m.type === "RECORD" && m.stream === stream,
				),
			};
		};
		const narrow = await pass(["not-listed"]);
		assert.deepEqual(narrow.delivered, []);
		const wide = await pass(undefined, narrow.cursor);
		assert.equal(wide.delivered.length, 1);
		assert.deepEqual((await pass(undefined, wide.cursor)).delivered, []);
		const refreshed = await pass(undefined, wide.cursor, "full_refresh");
		assert.equal(refreshed.delivered.length, 1);
		assert.deepEqual((await pass(undefined, refreshed.cursor)).delivered, []);
	} finally {
		await rm(home, { recursive: true, force: true });
	}
});
