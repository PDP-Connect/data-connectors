// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * End-to-end tests for the YouTube Takeout connector, driven through the
 * real connector protocol as a subprocess: proves START -> RECORD -> STATE
 * -> DONE, scope filtering (a stream absent from scope.streams emits
 * nothing), and that watch history re-reads the whole archive on every run.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

test("watch_history: ads are left out and counted", async () => {
	const time = "2026-01-15T12:00:00.000Z";
	await withExportDir(
		{
			"YouTube and YouTube Music/history/watch-history.json": JSON.stringify([
				{ time, title: "Watched an invented video" },
				{
					details: [{ name: "From Google Ads" }],
					time,
					title: "Watched an invented ad",
				},
			]),
		},
		async (dir) => {
			const result = await run(dir, ["watch_history"]);
			assert.deepEqual(
				recordsOf(result, "watch_history").map((r) => r.video_title),
				["Watched an invented video"],
			);
			const progress = messagesOf(result, "PROGRESS");
			assert.ok(
				progress.some(
					(m) =>
						m.message ===
						"Left out 1 ad that the watch history lists as watched",
				),
			);
			assertUserFacingProgress(progress);
		},
	);
});

test("watch_history: a later archive yields entries at or before the saved cursor", async () => {
	// A Takeout archive is a full snapshot. The second one holds the first
	// one's entry, one more at the saved cursor's time, one older entry that
	// arrived late, and one newer entry; all four must be emitted.
	const cursor = "2024-06-05T13:45:22.123Z";
	const watch = (time: string, id: string) => ({
		header: "YouTube",
		title: `Watched video ${id}`,
		titleUrl: `https://www.youtube.com/watch?v=${id}`,
		time,
	});
	const first = [watch(cursor, "first000001")];
	const second = [
		...first,
		watch(cursor, "samets00002"),
		watch("2024-06-01T08:00:00.500Z", "older000003"),
		watch("2024-06-09T10:00:00.400Z", "newer000004"),
	];
	await withExportDir(
		{
			"YouTube and YouTube Music/history/watch-history.json":
				JSON.stringify(first),
		},
		async (dir) => {
			const firstRun = await run(dir, ["watch_history"]);
			const firstIds = recordsOf(firstRun, "watch_history").map((r) => r.id);
			assert.equal(firstIds.length, 1);

			await writeFile(
				join(dir, "YouTube and YouTube Music/history/watch-history.json"),
				JSON.stringify(second),
				"utf8",
			);
			const secondRun = await run(dir, ["watch_history"], {
				watch_history: { last_timestamp: cursor },
			});
			const records = recordsOf(secondRun, "watch_history");
			assert.deepEqual(records.map((r) => String(r.video_id)).sort(), [
				"first000001",
				"newer000004",
				"older000003",
				"samets00002",
			]);
			// The entry both archives hold keeps its id, so the store upserts it.
			assert.ok(records.some((r) => r.id === firstIds[0]));
			const state = messagesOf(secondRun, "STATE").find(
				(m) => (m as { stream?: string }).stream === "watch_history",
			) as { cursor?: Record<string, unknown> } | undefined;
			assert.equal(state?.cursor?.last_timestamp, "2024-06-09T10:00:00.400Z");
		},
	);
});

test("watch_history: an impossible saved cursor is replaced by the latest real entry time", async () => {
	// Jun 31 does not exist; Date.parse would roll it into Jul 1 and the old
	// lexicographic comparison would keep it ahead of every real entry. The
	// invalid state must be replaced by a real reviewable time, and entries
	// at or before it must still emit.
	const watch = (time: string, id: string) => ({
		header: "YouTube",
		title: `Watched video ${id}`,
		titleUrl: `https://www.youtube.com/watch?v=${id}`,
		time,
	});
	const entries = [
		watch("2024-06-05T13:45:22.123Z", "latest00001"),
		watch("2024-06-05T13:45:22.123Z", "equal000002"),
		watch("2024-06-01T08:00:00.500Z", "older000003"),
	];
	await withExportDir(
		{
			"YouTube and YouTube Music/history/watch-history.json":
				JSON.stringify(entries),
		},
		async (dir) => {
			const result = await run(dir, ["watch_history"], {
				watch_history: { last_timestamp: "2024-06-31T13:45:22.123Z" },
			});
			const records = recordsOf(result, "watch_history");
			assert.deepEqual(records.map((r) => String(r.video_id)).sort(), [
				"equal000002",
				"latest00001",
				"older000003",
			]);
			const state = messagesOf(result, "STATE").find(
				(m) => (m as { stream?: string }).stream === "watch_history",
			) as { cursor?: Record<string, unknown> } | undefined;
			assert.equal(state?.cursor?.last_timestamp, "2024-06-05T13:45:22.123Z");
		},
	);
});

test("watch_history: a saved offset cursor is normalized to canonical UTC", async () => {
	// 15:45+02:00 is 13:45Z. Lexicographically the offset form sorts after a
	// genuinely newer 14:00Z entry, so it must be normalized before comparing;
	// the instant itself is preserved when nothing newer arrives.
	const watch = (time: string, id: string) => ({
		header: "YouTube",
		title: `Watched video ${id}`,
		titleUrl: `https://www.youtube.com/watch?v=${id}`,
		time,
	});
	await withExportDir(
		{
			"YouTube and YouTube Music/history/watch-history.json": JSON.stringify([
				watch("2024-06-05T13:45:22.123Z", "equal000001"),
			]),
		},
		async (dir) => {
			const stateOf = (result: { messages?: unknown[] }) =>
				messagesOf(result, "STATE").find(
					(m) => (m as { stream?: string }).stream === "watch_history",
				) as { cursor?: Record<string, unknown> } | undefined;
			const saved = {
				watch_history: { last_timestamp: "2024-06-05T15:45:22.123+02:00" },
			};
			const preserved = await run(dir, ["watch_history"], saved);
			assert.equal(
				stateOf(preserved)?.cursor?.last_timestamp,
				"2024-06-05T13:45:22.123Z",
			);
			await writeFile(
				join(dir, "YouTube and YouTube Music/history/watch-history.json"),
				JSON.stringify([watch("2024-06-05T14:00:00.000Z", "newer000002")]),
				"utf8",
			);
			const advanced = await run(dir, ["watch_history"], saved);
			assert.equal(recordsOf(advanced, "watch_history").length, 1);
			assert.equal(
				stateOf(advanced)?.cursor?.last_timestamp,
				"2024-06-05T14:00:00.000Z",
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

// playlist_items.playlist_id is derived from the per-playlist file name, not
// read from playlists.csv, so it cannot join to playlists.id. Any declared
// relationship must join on the records the connector emits.
test("every declared relationship joins emitted child rows to a parent row", async () => {
	const manifest = JSON.parse(
		await readFile(new URL("./manifest.json", import.meta.url), "utf8"),
	) as {
		streams: Array<{
			name: string;
			primary_key?: string[];
			relationships?: Array<{ stream: string; foreign_key: string }>;
		}>;
	};
	await withExportDir(
		{
			"YouTube and YouTube Music/playlists/playlists.csv":
				"Playlist Id,Playlist Name\nPL1,My Mix\n",
			"YouTube and YouTube Music/playlists/My Mix-videos.csv":
				"Video Id,Playlist Video Creation Timestamp\nvid1,2024-01-01T00:00:00Z\n",
		},
		async (dir) => {
			const result = await run(dir);
			for (const child of manifest.streams) {
				for (const link of child.relationships ?? []) {
					const parent = manifest.streams.find((s) => s.name === link.stream);
					const parentKey = parent?.primary_key?.[0] ?? "id";
					const parentIds = new Set(
						recordsOf(result, link.stream).map((r) => r[parentKey]),
					);
					for (const row of recordsOf(result, child.name)) {
						assert.ok(
							parentIds.has(row[link.foreign_key]),
							`${child.name}.${link.foreign_key}=${String(row[link.foreign_key])} matches no ${link.stream}.${parentKey}`,
						);
					}
				}
			}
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
