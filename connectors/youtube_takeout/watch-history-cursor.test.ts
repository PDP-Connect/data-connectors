// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	connectorEntrypoint,
	packageRoot,
} from "../../packages/polyfill-connectors/src/connector-paths.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";

test("watch history replaces a malformed saved timestamp without dropping archive records", async () => {
	const dir = await mkdtemp(join(tmpdir(), "youtube-takeout-cursor-"));
	const newest = "2024-06-09T10:00:00.400Z";
	const oldest = "2024-06-05T13:45:22.123Z";
	try {
		await mkdir(join(dir, "history"));
		await writeFile(
			join(dir, "history", "watch-history.json"),
			JSON.stringify([
				{ title: "Synthetic newest", time: newest },
				{ title: "Synthetic oldest", time: oldest },
			]),
		);
		const result = await runConnectorProtocolSubprocess({
			cwd: packageRoot,
			entrypoint: connectorEntrypoint("youtube_takeout"),
			env: {
				PDPP_BLOB_UPLOAD_TOKEN: "",
				PDPP_RS_URL: "",
				RS_URL: "",
				YOUTUBE_TAKEOUT_DIR: dir,
				TZ: "UTC",
			},
			start: {
				type: "START",
				scope: { streams: [{ name: "watch_history" }] },
				state: { watch_history: { last_timestamp: "zzz-corrupt-cursor" } },
			},
		});
		const messages = (result.messages ?? []) as Array<Record<string, unknown>>;
		const records = messages.filter(
			(row) => row.type === "RECORD" && row.stream === "watch_history",
		);
		assert.equal(records.length, 2);
		const state = messages.find(
			(row) => row.type === "STATE" && row.stream === "watch_history",
		);
		assert.deepEqual(state?.cursor, { last_timestamp: newest });
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
