// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * End-to-end tests for the YouTube Takeout connector, driven through the
 * real connector protocol as a subprocess: proves START -> RECORD -> STATE
 * -> DONE, scope filtering (a stream absent from scope.streams emits
 * nothing), and cursor behavior for watch history.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { assertUserFacingProgress } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import {
	connectorEntrypoint,
	packageRoot as PACKAGE_ROOT,
} from "../../packages/polyfill-connectors/src/connector-paths.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";

const ENTRYPOINT = connectorEntrypoint("youtube_takeout");

const WATCH_HISTORY_JSON = JSON.stringify([
	{
		header: "YouTube",
		title: "Watched How to make sourdough",
		titleUrl: "https://www.youtube.com/watch?v=abc123XYZ0",
		subtitles: [
			{ name: "Baker Channel", url: "https://www.youtube.com/channel/UCxxx" },
		],
		time: "2024-06-05T13:45:22.123Z",
	},
	{
		header: "YouTube",
		title: "Watched Music video",
	},
]);

async function withExportDir(
	files: Record<string, string>,
	body: (dir: string) => Promise<void>,
): Promise<void> {
	const dir = await mkdtemp(join(tmpdir(), "youtube-takeout-"));
	try {
		for (const [relPath, content] of Object.entries(files)) {
			const fullPath = join(dir, relPath);
			await mkdir(dirname(fullPath), { recursive: true });
			await writeFile(fullPath, content, "utf8");
		}
		await body(dir);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
}

/** Parse `[youtube_takeout-diagnostic] <event> {json}` lines for one event. */
function diagnosticLines(
	stderr: string,
	event: string,
): Array<Record<string, unknown>> {
	const prefix = `[youtube_takeout-diagnostic] ${event} `;
	return stderr
		.split("\n")
		.filter((line) => line.startsWith(prefix))
		.map((line) => JSON.parse(line.slice(prefix.length)));
}

const ALL_STREAMS = [
	"profile",
	"subscriptions",
	"playlists",
	"playlist_items",
	"likes",
	"watch_later",
	"watch_history",
];

async function run(
	dir: string,
	streams: string[] = ALL_STREAMS,
	state?: Record<string, unknown>,
) {
	return await runConnectorProtocolSubprocess({
		cwd: PACKAGE_ROOT,
		entrypoint: ENTRYPOINT,
		env: {
			PDPP_BLOB_UPLOAD_TOKEN: "",
			PDPP_RS_URL: "",
			RS_URL: "",
			YOUTUBE_TAKEOUT_DIR: dir,
			TZ: "UTC",
		},
		start: {
			scope: { streams: streams.map((name) => ({ name })) },
			...(state ? { state } : {}),
			type: "START",
		},
	});
}

function recordsOf(result: { messages?: unknown[] }, stream: string) {
	const messages = (result.messages ?? []) as Array<Record<string, unknown>>;
	return messages
		.filter((m) => m.type === "RECORD" && m.stream === stream)
		.map((m) => m.data as Record<string, unknown>);
}

function messagesOf(result: { messages?: unknown[] }, type: string) {
	const messages = (result.messages ?? []) as Array<Record<string, unknown>>;
	return messages.filter((m) => m.type === type);
}

test("watch_history: a real-shaped watch-history.json emits RECORD -> STATE for every entry with a timestamp", async () => {
	await withExportDir(
		{
			"YouTube and YouTube Music/history/watch-history.json":
				WATCH_HISTORY_JSON,
		},
		async (dir) => {
			const result = await run(dir, ["watch_history"]);
			const records = recordsOf(result, "watch_history");
			// The second entry has no `time`, so it must not emit — same rule as
			// google_takeout.youtube_watch_history via the shared parser.
			assert.equal(records.length, 1);
			assert.equal(records[0]?.watched_at, "2024-06-05T13:45:22.123Z");
			assert.equal(records[0]?.video_id, "abc123XYZ0");
			assert.equal(records[0]?.channel_title, "Baker Channel");

			const state = messagesOf(result, "STATE").find(
				(m) => (m as { stream?: string }).stream === "watch_history",
			) as { cursor?: Record<string, unknown> } | undefined;
			assert.equal(state?.cursor?.last_timestamp, "2024-06-05T13:45:22.123Z");

			const done = messagesOf(result, "DONE");
			assert.equal(done.length, 1);

			const coverageLines = diagnosticLines(result.stderr, "coverage");
			assert.equal(coverageLines.length, 1);
			assert.deepEqual(coverageLines[0], {
				stream: "watch_history",
				requested: true,
				source: "takeout",
				expected_file_present: true,
				emitted_count: 1,
				enumerated_count: 2,
				resumed_from_cursor: false,
			});
			assert.doesNotMatch(
				result.stderr,
				/How to make sourdough|Baker Channel|youtube\.com|abc123XYZ0/,
			);

			const startLines = diagnosticLines(
				result.stderr,
				"watch_history_emit_start",
			);
			assert.deepEqual(startLines, [
				{
					phase: "emit",
					pass: "emit",
					stream: "watch_history",
					total_items: 2,
				},
			]);

			const progress = messagesOf(result, "PROGRESS");
			assert.deepEqual(
				progress.map((m) => m.message),
				[
					"Reading 2 YouTube watch history entries",
					"Finished YouTube Takeout: 1 item saved",
				],
			);
			assertUserFacingProgress(progress);
		},
	);
});

test("emits backfilled and same-timestamp history", async () => {
	const saved = "2026-01-02T00:00:00.000Z";
	const earlier = "2026-01-01T00:00:00.000Z";
	const records = JSON.stringify([
		{
			header: "YouTube",
			title: "Watched Equal",
			titleUrl: "https://www.youtube.com/watch?v=abc123XYZ0",
			time: saved,
		},
		{
			header: "YouTube",
			title: "Watched Earlier",
			titleUrl: "https://www.youtube.com/watch?v=xyz789ABC1",
			time: earlier,
		},
	]);
	await withExportDir(
		{ "YouTube and YouTube Music/history/watch-history.json": records },
		async (dir) => {
			const result = await run(dir, ["watch_history"], {
				watch_history: { last_timestamp: saved },
			});
			const watched = recordsOf(result, "watch_history");
			assert.deepEqual(watched.map((entry) => entry.watched_at).sort(), [
				earlier,
				saved,
			]);
			assert.equal(new Set(watched.map((entry) => entry.id)).size, 2);
			const state = messagesOf(result, "STATE").find(
				(message) => message.stream === "watch_history",
			);
			assert.deepEqual(state?.cursor, { last_timestamp: saved });
			assert.equal(
				diagnosticLines(result.stderr, "coverage")[0]?.resumed_from_cursor,
				false,
			);
		},
	);
});

test("playlists + playlist_items: an index file with one per-item CSV emits both streams", async () => {
	await withExportDir(
		{
			"YouTube and YouTube Music/playlists/playlists.csv":
				"Playlist Id,Playlist Name\nPL1,My Mix\n",
			"YouTube and YouTube Music/playlists/My Mix-videos.csv":
				"Video Id,Playlist Video Creation Timestamp\nvid1,2024-01-01T00:00:00Z\nvid2,2024-01-02T00:00:00Z\n",
		},
		async (dir) => {
			const result = await run(dir, ["playlists", "playlist_items"]);
			const playlists = recordsOf(result, "playlists");
			assert.equal(playlists.length, 1);
			assert.equal(playlists[0]?.id, "PL1");

			const items = recordsOf(result, "playlist_items");
			assert.equal(items.length, 2);
			assert.equal(items[0]?.video_id, "vid1");
		},
	);
});

test("likes and watch_later: named playlist export files map to their own streams", async () => {
	await withExportDir(
		{
			"YouTube and YouTube Music/playlists/Liked videos-videos.csv":
				"Video Id\nvidLike1\n",
			"YouTube and YouTube Music/playlists/Watch later-videos.csv":
				"Video Id\nvidWL1\n",
		},
		async (dir) => {
			const result = await run(dir, ["likes", "watch_later"]);
			assert.equal(recordsOf(result, "likes").length, 1);
			assert.equal(recordsOf(result, "likes")[0]?.video_id, "vidLike1");
			assert.equal(recordsOf(result, "watch_later").length, 1);
			assert.equal(recordsOf(result, "watch_later")[0]?.video_id, "vidWL1");
		},
	);
});

test("an extracted export directly in the import dir (no wrapping folder) is also read", async () => {
	await withExportDir(
		{ "history/watch-history.json": WATCH_HISTORY_JSON },
		async (dir) => {
			const result = await run(dir, ["watch_history"]);
			assert.equal(recordsOf(result, "watch_history").length, 1);
		},
	);
});
