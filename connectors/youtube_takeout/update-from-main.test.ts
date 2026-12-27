// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What a person keeps when the connector is updated. The first syncs ran with
 * version 0.1.4 (commit 1a98f14c). Its saved position and its rows are literals
 * here, exactly as it wrote them for the export below; the syncs in these tests
 * run with the code of today. The export is made up, and its addresses are
 * never opened.
 *
 * Version 0.1.4 saves one position, `{ last_timestamp }` of `watch_history`, at
 * the end of `collectWatchHistory` (index.ts). It sends the whole export at
 * every sync, and so does the code of today.
 */

import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import {
	consentTimeFieldResolver,
	type DetailGapStartEntry,
	type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import {
	runOnce,
	type SyncPlan,
} from "../_conformance/host-model/run-syncs.ts";
import { collectYoutubeTakeout } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
const STREAMS = [
	"profile",
	"subscriptions",
	"playlists",
	"playlist_items",
	"likes",
	"watch_later",
	"watch_history",
];

// ─── The made-up export ────────────────────────────────────────────────────

const videoUrl = (id: string) => `https://www.youtube.com/watch?v=${id}`;
const watch = (id: string, time: string, title = `Watched invented ${id}`) => ({
	time,
	title,
	titleUrl: videoUrl(id),
});
const AD = {
	...watch("advertone", "2026-01-04T10:00:00Z"),
	details: [{ name: "From Google Ads" }],
};

interface Source {
	/** Between the title and "videos" in a file name: exports have either. */
	separator: "-" | " ";
	alpha: string[];
	likes: string[];
	subscription: string;
	watches: ReturnType<typeof watch>[];
}
const FIRST: Source = {
	separator: "-",
	alpha: ["videoone", "videotwo"],
	likes: ["likedone"],
	subscription: "Invented channel",
	watches: [watch("watchone", "2026-01-05T10:00:00.100Z"), AD],
};
/** A later export: more of everything, a new name, an entry older than the
 *  saved time, and one video that was taken out of the playlist. */
const NEWER: Source = {
	...FIRST,
	alpha: ["videoone", "videothree"],
	likes: ["likedone", "likedtwo"],
	subscription: "Invented channel, renamed",
	watches: [
		...FIRST.watches,
		watch("watchtwo", "2026-01-06T10:00:00Z"),
		watch("watchlate", "2026-01-01T10:00:00Z"),
	],
};
const csv = (header: string, rows: string[]) =>
	`${[header, ...rows].join("\n")}\n`;
const filesOf = (s: Source): Record<string, string> => ({
	"history/watch-history.json": JSON.stringify(s.watches),
	"channels/channel.csv": csv(
		"Channel ID,Channel Title (Original),Channel Visibility",
		["channel-own,Invented owner,Public"],
	),
	"subscriptions/subscriptions.csv": csv(
		"Channel Id,Channel Url,Channel Title",
		[`channel-sub,http://example.invalid/sub,"${s.subscription}"`],
	),
	"playlists/playlists.csv": csv(
		"Playlist Id,Playlist Title (Original),Playlist Visibility",
		["playlist-alpha,Alpha,Private"],
	),
	[`playlists/Alpha${s.separator}videos.csv`]: csv("Video Id", s.alpha),
	[`playlists/Liked videos${s.separator}videos.csv`]: csv("Video Id", s.likes),
	[`playlists/Watch later${s.separator}videos.csv`]: csv("Video Id", [
		"laterone",
	]),
});

// ─── What version 0.1.4 saved and stored for FIRST ─────────────────────────

const POSITION = {
	watch_history: { last_timestamp: "2026-01-05T10:00:00.100Z" },
};

const listed = (id: string, video: string): RecordData => ({
	id,
	video_id: video,
	video_url: videoUrl(video),
	video_title: null,
	channel_title: null,
	channel_url: null,
	duration_seconds: null,
	thumbnail_url: null,
});
const watched = (
	id: string,
	video: string,
	watched_at: string,
	video_title: string,
): RecordData => ({
	id,
	watched_at,
	video_id: video,
	video_url: videoUrl(video),
	video_title,
	channel_title: null,
	channel_url: null,
	view_count: null,
	description: null,
});
/** It made the playlist's id of the file's name, not of the playlist's own id,
 *  and listed the videos of all three files here. */
const OLD_ITEMS: RecordData[] = [
	{
		...listed("42724aa204c4a3b5d73cc949", "videoone"),
		playlist_id: "fd6fba63eb04ef706ef7e82c",
	},
	{
		...listed("59542a881f4614f27d13c04c", "videotwo"),
		playlist_id: "fd6fba63eb04ef706ef7e82c",
	},
	{
		...listed("5ff093c3053f15b85584e385", "likedone"),
		playlist_id: "e6bbb0e431740f939dbc3fd9",
	},
	{
		...listed("92405f7a3731f61d293f2168", "laterone"),
		playlist_id: "ffd1e810f737c55b64014a4e",
	},
];
const ROWS: Record<string, RecordData[]> = {
	subscriptions: [
		{
			id: "channel-sub",
			channel_id: "channel-sub",
			channel_url: "http://example.invalid/sub",
			channel_title: "Invented channel",
			handle: null,
			avatar_url: null,
			subscriber_count: null,
			description: null,
			is_verified: null,
			notifications: null,
		},
	],
	playlists: [
		{
			id: "playlist-alpha",
			title: null,
			url: null,
			owner: null,
			owner_url: null,
			visibility: "Private",
			video_count: null,
			view_count: null,
		},
	],
	playlist_items: OLD_ITEMS,
	likes: [listed("7870b099a40b17228d9e04c7", "likedone")],
	watch_later: [listed("5edb56812e1bb23ab8442151", "laterone")],
	watch_history: [
		watched(
			"6705c86799b06c29f3d185cb",
			"watchone",
			"2026-01-05T10:00:00.100Z",
			"Watched invented watchone",
		),
		watched(
			"69b16e06a35badb7bd81ec9c",
			"advertone",
			"2026-01-04T10:00:00Z",
			"Watched invented advertone",
		),
	],
};
/** It did not find the files with a space in their names. */
const ROWS_WITH_SPACES: Record<string, RecordData[]> = {
	playlists: ROWS.playlists ?? [],
	subscriptions: ROWS.subscriptions ?? [],
	watch_history: ROWS.watch_history ?? [],
};

// ─── Syncs after the update ────────────────────────────────────────────────

const memory = (
	positions: Record<string, unknown>,
	rows: Record<string, RecordData[]>,
) => ({
	gaps: new Map<string, DetailGapStartEntry>(),
	positions: structuredClone(positions),
	rows: new Map(
		STREAMS.map((stream) => [
			stream,
			new Map((rows[stream] ?? []).map((row) => [String(row.id), row])),
		]),
	),
});
type Kept = ReturnType<typeof memory>;

function importFolder(t: TestContext): string {
	const dir = mkdtempSync(join(tmpdir(), "takeout-update-fixture-"));
	t.after(() => rmSync(dir, { force: true, recursive: true }));
	return dir;
}

async function sync(
	host: Host,
	dir: string,
	kept: Kept,
	source: Source,
	since?: string,
) {
	rmSync(dir, { force: true, recursive: true });
	for (const [name, content] of Object.entries(filesOf(source))) {
		mkdirSync(dirname(join(dir, name)), { recursive: true });
		writeFileSync(join(dir, name), content);
	}
	const run = await runOnce(
		{
			host,
			manifest: MANIFEST,
			streams: STREAMS.map((name) => ({
				name,
				...(since && name === "watch_history" ? { time_range: { since } } : {}),
			})),
			validateRecord,
			timeRangeFieldFor: consentTimeFieldResolver("youtube_takeout"),
			collect: (ctx) => collectYoutubeTakeout(ctx, dir),
		},
		kept,
	);
	assert.equal(run.error, undefined, `${host.name}: the sync does not fail`);
	const decision = host.decide(run);
	assert.ok(decision.rows, `${host.name}: the rows are stored`);
	let sent = 0;
	for (const msg of run.messages) {
		assert.notEqual(msg.type, "SKIP_RESULT", JSON.stringify(msg));
		if (msg.type === "RECORD") {
			assert.notEqual(msg.op, "delete");
			kept.rows.get(msg.stream)?.set(String(msg.key), msg.data);
			sent += 1;
		}
		if (msg.type === "STATE" && decision.positions.includes(msg.stream)) {
			kept.positions[msg.stream] = msg.cursor;
		}
	}
	return sent;
}

const column = (kept: Kept, stream: string, field: string): string[] =>
	[...(kept.rows.get(stream)?.values() ?? [])]
		.map((row) => String(row[field]))
		.sort();
const sorted = (values: string[]): string[] => [...values].sort();

/** Everything the export has is there once, under the keys of today. */
function assertHolds(kept: Kept, source: Source, stored: RecordData[]): void {
	const items = [...(kept.rows.get("playlist_items")?.values() ?? [])];
	const now = items.filter((row) => row.playlist_id === "playlist-alpha");
	for (const id of source.alpha) {
		assert.equal(now.filter((row) => row.video_id === id).length, 1, id);
	}
	// Version 0.1.4 had other keys. Its rows are still there beside the new ones,
	// so the person sees these videos twice; no other row may come up.
	const known = new Set(stored.map((row) => row.id));
	for (const row of items) {
		assert.ok(now.includes(row) || known.has(row.id), String(row.id));
	}
	assert.deepEqual(column(kept, "likes", "video_id"), sorted(source.likes));
	assert.deepEqual(column(kept, "watch_later", "video_id"), ["laterone"]);
	// The ad stays too: it is left out of an import, not taken away.
	assert.deepEqual(
		column(kept, "watch_history", "video_url"),
		sorted(source.watches.map((entry) => entry.titleUrl)),
	);
	assert.deepEqual(column(kept, "subscriptions", "channel_title"), [
		source.subscription,
	]);
	assert.deepEqual(column(kept, "playlists", "title"), ["Alpha"]);
	assert.deepEqual(column(kept, "profile", "title"), ["Invented owner"]);
}

for (const host of HOSTS) {
	test(`the same export again, then a newer one, ${host.name}`, async (t) => {
		const dir = importFolder(t);
		const kept = memory(POSITION, ROWS);
		for (const source of [FIRST, FIRST]) {
			// All of the export, except the ad, at every sync.
			assert.equal(await sync(host, dir, kept, source), 8);
			assertHolds(kept, source, OLD_ITEMS);
			assert.deepEqual(kept.positions, POSITION);
		}
		for (const source of [NEWER, NEWER]) {
			assert.equal(await sync(host, dir, kept, source), 11);
			assertHolds(kept, source, OLD_ITEMS);
			assert.deepEqual(kept.positions, {
				watch_history: { last_timestamp: "2026-01-06T10:00:00.000Z" },
			});
		}
	});

	test(`an export that was read only in part before, ${host.name}`, async (t) => {
		const dir = importFolder(t);
		const kept = memory(POSITION, ROWS_WITH_SPACES);
		for (const source of [FIRST, FIRST, NEWER, NEWER]) {
			const withSpaces: Source = { ...source, separator: " " };
			await sync(host, dir, kept, withSpaces);
			assertHolds(kept, withSpaces, []);
		}
	});

	for (const [name, position] of [
		// Version 0.1.4 still reads these two (`canonicalCursorTimestamp`).
		["a time with an offset", "2026-01-05T11:00:00.100+01:00"],
		["a time that is none", "2026-06-31T10:00:00Z"],
		["no time, after a sync that stopped", undefined],
	] as const) {
		test(`a position with ${name}, ${host.name}`, async (t) => {
			const dir = importFolder(t);
			const kept = memory(
				position ? { watch_history: { last_timestamp: position } } : {},
				ROWS,
			);
			for (const source of [FIRST, NEWER, NEWER]) {
				await sync(host, dir, kept, source);
				assertHolds(kept, source, OLD_ITEMS);
			}
		});
	}

	test(`a start date, later taken away, ${host.name}`, async (t) => {
		const dir = importFolder(t);
		// It had left out the ad, which is from before the start.
		const kept = memory(POSITION, {
			...ROWS,
			watch_history: (ROWS.watch_history ?? []).slice(0, 1),
		});
		const start = "2026-01-05T00:00:00.000Z";
		await sync(host, dir, kept, NEWER, start);
		assert.deepEqual(column(kept, "watch_history", "video_id"), [
			"watchone",
			"watchtwo",
		]);
		for (let i = 0; i < 2; i += 1) {
			await sync(host, dir, kept, NEWER);
			assert.deepEqual(column(kept, "watch_history", "video_id"), [
				"watchlate",
				"watchone",
				"watchtwo",
			]);
		}
	});
}
