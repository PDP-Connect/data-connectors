// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import * as parsers from "./parsers.ts";
import {
	buildLikeRecordFromCsvRow,
	buildPlaylistItemRecordFromCsvRow,
	buildPlaylistRecordFromCsvRow,
	buildProfileRecordFromChannelCsvRow,
	buildSubscriptionRecordFromCsvRow,
	buildWatchHistoryRecordFromEntry,
	buildWatchLaterRecordFromCsvRow,
	durationTextToSeconds,
	extractVideoId,
	hashId,
	intOrNull,
	parseCsvRows,
	parseLikesCsv,
	parsePlaylistItemsCsv,
	parsePlaylistsCsv,
	parseSubscriptionsCsv,
	parseWatchLaterCsv,
	trimmedOrNull,
} from "./parsers.ts";
import { profileSchema } from "./schemas.ts";

function columnsOf(header: readonly string[]): Map<string, number> {
	return new Map(header.map((name, i) => [name, i]));
}

test("parseCsvRows handles quoted commas and doubled quotes", () => {
	const rows = parseCsvRows('a,"b, c","d""e"\n1,2,3\n');
	assert.deepEqual(rows, [
		["a", "b, c", 'd"e'],
		["1", "2", "3"],
	]);
});

test("parseCsvRows tolerates no trailing newline", () => {
	const rows = parseCsvRows("a,b\n1,2");
	assert.deepEqual(rows, [
		["a", "b"],
		["1", "2"],
	]);
});

test("parseCsvRows strips the export BOM and handles CRLF separators", () => {
	assert.deepEqual(parseCsvRows("\uFEFFId,Title\r\ndemo,Sample\r\n"), [
		["Id", "Title"],
		["demo", "Sample"],
	]);
});

test("parseCsvRows preserves a quoted multiline field and an explicit empty final cell", () => {
	assert.deepEqual(parseCsvRows('Id,Title,Note\ndemo,"first\nsecond",'), [
		["Id", "Title", "Note"],
		["demo", "first\nsecond", ""],
	]);
});

test("trimmedOrNull nulls blank strings, never empty string", () => {
	assert.equal(trimmedOrNull("  "), null);
	assert.equal(trimmedOrNull(undefined), null);
	assert.equal(trimmedOrNull(" hi "), "hi");
});

test("intOrNull parses digits and nulls the rest", () => {
	assert.equal(intOrNull("42"), 42);
	assert.equal(intOrNull(""), null);
	assert.equal(intOrNull("not a number"), null);
});

test("durationTextToSeconds parses MM:SS and H:MM:SS, nulls anything else", () => {
	assert.equal(durationTextToSeconds("4:30"), 270);
	assert.equal(durationTextToSeconds("1:02:03"), 3723);
	assert.equal(durationTextToSeconds(""), null);
	assert.equal(durationTextToSeconds("live"), null);
});

test("extractVideoId reads v= and /shorts/ forms, nulls the rest", () => {
	assert.equal(
		extractVideoId("https://www.youtube.com/watch?v=abcdEFGH123"),
		"abcdEFGH123",
	);
	assert.equal(
		extractVideoId("https://www.youtube.com/shorts/abcdEFGH123"),
		"abcdEFGH123",
	);
	assert.equal(extractVideoId(null), null);
	assert.equal(extractVideoId("https://example.com/"), null);
});

test("buildProfileRecordFromChannelCsvRow requires a Channel Id and nulls unverified fields", () => {
	const columns = columnsOf(["Channel Id", "Channel Url"]);
	const record = buildProfileRecordFromChannelCsvRow(
		["UC123", "https://www.youtube.com/channel/UC123"],
		columns,
		"owner@example.com",
	);
	assert.ok(record);
	assert.equal(record.id, "UC123");
	assert.equal(record.channel_url, "https://www.youtube.com/channel/UC123");
	assert.equal(record.email, "owner@example.com");
	assert.equal(record.title, null);
	assert.equal(record.handle, null);
	assert.equal(record.subscriber_count, null);
});

test("buildProfileRecordFromChannelCsvRow returns null with no Channel Id", () => {
	const columns = columnsOf(["Channel Url"]);
	assert.equal(
		buildProfileRecordFromChannelCsvRow(["https://x"], columns, null),
		null,
	);
});

test("profile schema keeps a real-shaped channel id and refuses missing or blank keys", () => {
	const columns = columnsOf(["Channel Id", "Channel Url"]);
	const row = buildProfileRecordFromChannelCsvRow(
		["UC123", "https://www.youtube.com/channel/UC123"],
		columns,
		null,
	);
	assert.ok(row);
	assert.equal(profileSchema.parse(row).id, "UC123");
	assert.equal(
		buildProfileRecordFromChannelCsvRow(
			["", "https://www.youtube.com/channel/UC123"],
			columns,
			null,
		),
		null,
	);
	const { id: _id, ...withoutId } = row;
	assert.equal(profileSchema.safeParse(withoutId).success, false);
	assert.equal(profileSchema.safeParse({ ...row, id: null }).success, false);
	assert.equal(profileSchema.safeParse({ ...row, id: "" }).success, false);
	assert.equal(profileSchema.safeParse({ ...row, id: "   " }).success, false);
	assert.equal(
		buildProfileRecordFromChannelCsvRow(
			["   ", "https://www.youtube.com/channel/UC123"],
			columns,
			null,
		),
		null,
	);
	assert.equal(
		buildProfileRecordFromChannelCsvRow(
			[" UC123 ", "https://www.youtube.com/channel/UC123"],
			columns,
			null,
		)?.id,
		"UC123",
	);
	assert.equal(profileSchema.parse({ ...row, id: " UC123 " }).id, " UC123 ");
});

test("parseSubscriptionsCsv maps rows and skips blank trailing lines", () => {
	const text =
		"Channel Id,Channel Url,Channel Title\n" +
		"UC1,https://www.youtube.com/channel/UC1,Channel One\n" +
		"UC2,https://www.youtube.com/channel/UC2,Channel Two\n";
	const records = parseSubscriptionsCsv(text);
	assert.equal(records.length, 2);
	assert.equal(records[0]?.channel_id, "UC1");
	assert.equal(records[0]?.channel_title, "Channel One");
	assert.equal(records[0]?.is_verified, null);
});

test("parseSubscriptionsCsv returns empty for an empty file", () => {
	assert.deepEqual(parseSubscriptionsCsv(""), []);
});

test("buildSubscriptionRecordFromCsvRow requires a Channel Id", () => {
	const columns = columnsOf(["Channel Title"]);
	assert.equal(buildSubscriptionRecordFromCsvRow(["No Id"], columns), null);
});

test("parsePlaylistsCsv maps rows", () => {
	const text = "Playlist Id,Playlist Name\nPL1,My Mix\nPL2,Favorites\n";
	const records = parsePlaylistsCsv(text);
	assert.equal(records.length, 2);
	assert.equal(records[0]?.id, "PL1");
	assert.equal(records[0]?.title, "My Mix");
	assert.equal(records[0]?.url, null);
});

test("buildPlaylistRecordFromCsvRow requires a Playlist Id", () => {
	const columns = columnsOf(["Playlist Name"]);
	assert.equal(buildPlaylistRecordFromCsvRow(["No Id"], columns), null);
});

test("subscription CSV skips an identity-less row but keeps later valid rows", () => {
	assert.deepEqual(
		parseSubscriptionsCsv(
			"Channel Id,Channel Title\n,Unnamed\nchannel-fixture,Named",
		).map((r) => r.channel_id),
		["channel-fixture"],
	);
});

test("playlist CSV without the identity column does not invent records", () => {
	assert.deepEqual(
		parsePlaylistsCsv("Playlist Name,Playlist Visibility\nExample,private"),
		[],
	);
});

test("parsePlaylistItemsCsv maps video ids to a stable per-video record", () => {
	const text =
		"Video Id,Playlist Video Creation Timestamp\nvid123,2024-01-01T00:00:00Z\n";
	const records = parsePlaylistItemsCsv(text, "PL1");
	assert.equal(records.length, 1);
	assert.equal(records[0]?.playlist_id, "PL1");
	assert.equal(records[0]?.video_id, "vid123");
	assert.equal(records[0]?.video_url, "https://www.youtube.com/watch?v=vid123");
	assert.equal(records[0]?.id, hashId("playlist_item|PL1|vid123"));
});

test("buildPlaylistItemRecordFromCsvRow requires a Video Id", () => {
	const columns = columnsOf(["Playlist Video Creation Timestamp"]);
	assert.equal(
		buildPlaylistItemRecordFromCsvRow(["2024-01-01"], columns, "PL1"),
		null,
	);
});

test("playlist import drops blank Video Id rows without losing the next valid row", () => {
	const input = "Video Id,Title\n   ,Unusable\nsample123,Retained\n";
	const records = parsePlaylistItemsCsv(input, "PL-SYNTHETIC");
	assert.deepEqual(
		records.map((record) => record.video_id),
		["sample123"],
	);
	assert.equal(records[0]?.playlist_id, "PL-SYNTHETIC");
});

test("likes and Watch Later do not manufacture records without a Video Id column", () => {
	const input = "Title,Creation Time\nInvented item,2026-01-01\n";
	assert.deepEqual(parseLikesCsv(input), []);
	assert.deepEqual(parseWatchLaterCsv(input), []);
});

test("parseLikesCsv and parseWatchLaterCsv map Video Id rows independently", () => {
	const text = "Video Id\nvidA\nvidB\n";
	const likes = parseLikesCsv(text);
	const watchLater = parseWatchLaterCsv(text);
	assert.equal(likes.length, 2);
	assert.equal(watchLater.length, 2);
	assert.notEqual(likes[0]?.id, watchLater[0]?.id);
});

test("parseSubscriptionsCsv keeps a multiline title in its original channel row", () => {
	const records = parseSubscriptionsCsv(
		"\uFEFFChannel Title,Channel Id\r\n" +
			'"Synthetic\r\nchannel",UC_SYNTH_A\r\n' +
			"Other channel,UC_SYNTH_B\r\n",
	);
	assert.deepEqual(
		records.map(({ id, channel_title }) => [id, channel_title]),
		[
			["UC_SYNTH_A", "Synthetic\r\nchannel"],
			["UC_SYNTH_B", "Other channel"],
		],
	);
});

test("parsePlaylistItemsCsv scopes video identity to its parent playlist", () => {
	const csv = "Video Id\nvidSynth123\n";
	const [first] = parsePlaylistItemsCsv(csv, "PL_SYNTH_A");
	const [second] = parsePlaylistItemsCsv(csv, "PL_SYNTH_B");
	assert.ok(first);
	assert.ok(second);
	assert.equal(first.video_id, second.video_id);
	assert.equal(first.playlist_id, "PL_SYNTH_A");
	assert.equal(second.playlist_id, "PL_SYNTH_B");
	assert.notEqual(first.id, second.id);
	assert.equal(parsePlaylistItemsCsv(csv, "PL_SYNTH_A")[0]?.id, first.id);
});

test("buildLikeRecordFromCsvRow and buildWatchLaterRecordFromCsvRow require a Video Id", () => {
	const columns = columnsOf(["Something Else"]);
	assert.equal(buildLikeRecordFromCsvRow(["x"], columns), null);
	assert.equal(buildWatchLaterRecordFromCsvRow(["x"], columns), null);
});

test("buildWatchHistoryRecordFromEntry derives video_id via extractVideoId and delegates the shared builder", () => {
	const record = buildWatchHistoryRecordFromEntry({
		time: "2024-06-05T13:45:22Z",
		title: "Watched a video",
		titleUrl: "https://www.youtube.com/watch?v=abc123XYZ",
		subtitles: [
			{ name: "A Channel", url: "https://www.youtube.com/channel/UC1" },
		],
	});
	assert.ok(record);
	assert.equal(record.video_id, "abc123XYZ");
	assert.equal(record.channel_title, "A Channel");
	assert.equal(record.view_count, null);
	assert.equal(record.description, null);
});

test("watch history keeps two watches of the same video at different times", () => {
	const titleUrl = "https://www.youtube.com/watch?v=fixtureA123";
	const first = buildWatchHistoryRecordFromEntry({
		time: "2025-02-01T10:00:00Z",
		titleUrl,
	});
	const later = buildWatchHistoryRecordFromEntry({
		time: "2025-02-01T10:05:00Z",
		titleUrl,
	});
	assert.ok(first);
	assert.ok(later);
	assert.equal(first.watched_at, "2025-02-01T10:00:00Z");
	assert.equal(later.watched_at, "2025-02-01T10:05:00Z");
	assert.equal(first.video_id, later.video_id);
	assert.notEqual(first.id, later.id);
});

test("watch history takes channel title and URL from the same first subtitle", () => {
	const record = buildWatchHistoryRecordFromEntry({
		time: "2025-02-01T10:00:00Z",
		titleUrl: "https://www.youtube.com/watch?v=fixtureA123",
		subtitles: [
			{
				name: "Primary Channel",
				url: "https://www.youtube.com/channel/fixture-primary",
			},
			{
				name: "Secondary Channel",
				url: "https://www.youtube.com/channel/fixture-secondary",
			},
		],
	});
	assert.ok(record);
	assert.equal(record.channel_title, "Primary Channel");
	assert.equal(
		record.channel_url,
		"https://www.youtube.com/channel/fixture-primary",
	);
});

test("buildWatchHistoryRecordFromEntry returns null when the shared builder does (no timestamp)", () => {
	assert.equal(buildWatchHistoryRecordFromEntry({ title: "no time" }), null);
});

test("parseCsvRows omits a leading BOM and separates CRLF records", () => {
	assert.deepEqual(parseCsvRows("\uFEFFName,Label\r\nkite,blue\r\n"), [
		["Name", "Label"],
		["kite", "blue"],
	]);
});

test("parseCsvRows preserves the newline inside a quoted title", () => {
	assert.deepEqual(parseCsvRows('Name,Label\n"paper\nkite",blue\n'), [
		["Name", "Label"],
		["paper\nkite", "blue"],
	]);
});

test("playlist items join to the real playlist id and carry duration", () => {
	const playlistIdForItemFileName = (
		parsers as unknown as {
			playlistIdForItemFileName?: (
				fileName: string,
				playlists: readonly { id: string; title: string | null }[],
			) => string;
		}
	).playlistIdForItemFileName;
	assert.equal(typeof playlistIdForItemFileName, "function");
	assert.ok(playlistIdForItemFileName);
	assert.equal(
		playlistIdForItemFileName("Road Trip-videos.csv", [
			{ id: "PL123", title: "Road Trip" },
		]),
		"PL123",
	);
	// Orphan and duplicate-title files keep the filename hash, never a guess.
	assert.equal(
		playlistIdForItemFileName("Orphan-videos.csv", [
			{ id: "PL123", title: "Road Trip" },
		]),
		hashId("playlist_file|Orphan-videos.csv"),
	);
	assert.equal(
		playlistIdForItemFileName("Road Trip-videos.csv", [
			{ id: "PL123", title: "Road Trip" },
			{ id: "PL456", title: "Road Trip" },
		]),
		hashId("playlist_file|Road Trip-videos.csv"),
	);
	const records = parsePlaylistItemsCsv(
		"Video Id,Duration\nvid123,3:25\n",
		"PL123",
	);
	assert.equal(records[0]?.playlist_id, "PL123");
	assert.equal(records[0]?.duration_seconds, 205);
	assert.equal(durationTextToSeconds("99:99"), null);
	assert.equal(durationTextToSeconds("1:99:00"), null);
});
