// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * My Activity → Search holds more than searches: visited result pages,
 * notification digests and Google notices sit in the same file. Only the
 * searches belong in search_history. The entries below have the shape of a
 * real export (titles, links and keys), with invented text. Runs the real
 * connector subprocess over the protocol.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assertUserFacingProgress } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import {
	connectorEntrypoint,
	packageRoot as PACKAGE_ROOT,
} from "../../packages/polyfill-connectors/src/connector-paths.ts";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";

const ACTIVITY_CONTROLS = ["Web & App Activity"];
const SEARCH_ACTIVITY = [
	{
		header: "Search",
		title: "Searched for invented hiking boots",
		titleUrl: "https://www.google.com/search?q=invented+hiking+boots",
		time: "2026-11-30T10:00:00.100Z",
		products: ["Search"],
		activityControls: ACTIVITY_CONTROLS,
	},
	{
		header: "Search",
		title: "Busqué botas inventadas",
		titleUrl: "https://www.google.es/search?q=botas+inventadas",
		time: "2026-11-30T09:00:00.200Z",
		products: ["Search"],
		activityControls: ACTIVITY_CONTROLS,
	},
	{
		header: "Search",
		title: "Visited Invented Boots Shop",
		titleUrl:
			"https://www.google.com/url?q=https://shop.example/boots&usg=AOvVaw0invented",
		time: "2026-11-30T10:00:05.300Z",
		products: ["Search"],
		activityControls: ACTIVITY_CONTROLS,
	},
	{
		header: "Search",
		title: "Visited Invented Ad",
		titleUrl: "https://www.google.com",
		time: "2026-11-30T10:00:06.400Z",
		products: ["Search"],
		details: [{ name: "From Google Ads" }],
		activityControls: ACTIVITY_CONTROLS,
	},
	{
		header: "Search",
		title: "2 notifications",
		subtitles: [{ name: "Invented notification text" }],
		time: "2026-11-29T08:00:00.500Z",
		products: ["Search"],
		activityControls: ACTIVITY_CONTROLS,
	},
	{
		header: "Search",
		title: "1 notification",
		subtitles: [{ name: "Invented notification text" }],
		time: "2026-11-28T08:00:00.600Z",
		products: ["Search"],
		activityControls: ACTIVITY_CONTROLS,
	},
	{
		header: "Search",
		title: "Google will apply invented settings to your Search activity",
		time: "2026-11-27T08:00:00.700Z",
		products: ["Search"],
	},
];

test("search_history imports only the searches of the Search activity file", async () => {
	const root = await mkdtemp(join(tmpdir(), "takeout-search-activity-"));
	try {
		const dir = join(root, "My Activity", "Search");
		await mkdir(dir, { recursive: true });
		await writeFile(
			join(dir, "MyActivity.json"),
			JSON.stringify(SEARCH_ACTIVITY),
		);
		const { messages, stderr } = await runConnectorProtocolSubprocess({
			cwd: PACKAGE_ROOT,
			entrypoint: connectorEntrypoint("google_takeout"),
			env: { GOOGLE_TAKEOUT_DIR: root },
			start: {
				scope: { streams: [{ name: "search_history" }] },
				type: "START",
			},
		});

		const searches = messages
			.filter(
				(m): m is Extract<EmittedMessage, { type: "RECORD" }> =>
					m.type === "RECORD" && m.stream === "search_history",
			)
			.map((m) => [m.data.query, m.data.timestamp]);
		assert.deepEqual(searches, [
			["invented hiking boots", "2026-11-30T10:00:00.100Z"],
			["botas inventadas", "2026-11-30T09:00:00.200Z"],
		]);

		const progress = messages
			.filter(
				(m): m is Extract<EmittedMessage, { type: "PROGRESS" }> =>
					m.type === "PROGRESS" && m.stream === "search_history",
			)
			.map((m) => m.message);
		assert.deepEqual(progress, [
			"Found 2 search history entries in your Takeout export",
			"Left out 5 other Search activity entries, such as visited pages and notifications",
		]);
		assertUserFacingProgress(messages);
		assert.match(
			stderr,
			/\[google_takeout-diagnostic\] search_activity \{"not_searches":5,"searches":2\}/,
		);
		const state = messages.find(
			(m): m is Extract<EmittedMessage, { type: "STATE" }> =>
				m.type === "STATE" && m.stream === "search_history",
		);
		assert.deepEqual(state?.cursor, {
			last_timestamp: "2026-11-30T10:00:00.100Z",
		});
	} finally {
		await rm(root, { force: true, recursive: true });
	}
});
