// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Schema tests for the Google Takeout connector. Proves the emit-time schemas
 * accept records built by the real parsers from representative Takeout payloads
 * (both the older `timestampMs` and newer ISO `timestamp` location shapes), and
 * reject representative drift. SLVP "validate representative emitted records".
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	buildLocationRecord,
	buildPhotoRecord,
	buildSearchRecord,
	buildWatchHistoryRecord,
	hashId,
	indexSidecars,
	locationTimestampMs,
	matchSidecarFilename,
	photoEventTimeMs,
} from "./parsers.ts";
import {
	locationHistorySchema,
	photosSchema,
	searchHistorySchema,
	validateRecord,
	youtubeWatchHistorySchema,
} from "./schemas.ts";
import type {
	LocationPoint,
	PhotoMetadataFile,
	SearchHistoryEntry,
	WatchHistoryEntry,
} from "./types.ts";

test("location_history schema accepts a parser-built record (ISO timestamp shape)", () => {
	const loc: LocationPoint = {
		timestamp: "2024-06-05T13:45:22Z",
		latitudeE7: 377_749_000,
		longitudeE7: -1_224_194_000,
		accuracy: 12,
		velocity: 3,
		altitude: 30,
		activity: [{ activity: [{ type: "STILL" }] }],
	};
	const ms = locationTimestampMs(loc);
	assert.ok(ms);
	const rec = buildLocationRecord(loc, new Date(ms).toISOString());
	const result = locationHistorySchema.safeParse(rec);
	assert.ok(result.success, JSON.stringify(result.error?.issues));
});

test("location_history schema accepts a sparse record (only timestampMs)", () => {
	const loc: LocationPoint = { timestampMs: "1717595122000" };
	const ms = locationTimestampMs(loc);
	assert.ok(ms);
	const rec = buildLocationRecord(loc, new Date(ms).toISOString());
	const result = locationHistorySchema.safeParse(rec);
	assert.ok(result.success, JSON.stringify(result.error?.issues));
});

test("youtube_watch_history schema accepts a parser-built record", () => {
	const entry: WatchHistoryEntry = {
		time: "2024-06-05T13:45:22Z",
		title: "Watched Some Video",
		titleUrl: "https://www.youtube.com/watch?v=abcdEFGH123",
		subtitles: [
			{ name: "A Channel", url: "https://www.youtube.com/channel/UC123" },
		],
	};
	const rec = buildWatchHistoryRecord(entry);
	assert.ok(rec);
	const result = youtubeWatchHistorySchema.safeParse(rec);
	assert.ok(result.success, JSON.stringify(result.error?.issues));
});

test("search_history schema accepts a parser-built record (query prefix stripped)", () => {
	const entry: SearchHistoryEntry = {
		time: "2024-06-05T13:45:22Z",
		title: "Searched for best coffee grinder",
		header: "Search",
	};
	const rec = buildSearchRecord(entry);
	assert.ok(rec);
	assert.equal(rec.query, "best coffee grinder");
	const result = searchHistorySchema.safeParse(rec);
	assert.ok(result.success, JSON.stringify(result.error?.issues));
});

test("location_history schema rejects an out-of-range latitude (scaling bug)", () => {
	const rec = {
		id: "a".repeat(24),
		timestamp: "2024-06-05T13:45:22.000Z",
		latitude: 3777, // un-scaled E7 leak
		longitude: -122,
		accuracy_meters: 12,
		activity_type: null,
		velocity_mps: null,
		altitude_m: null,
	};
	assert.equal(locationHistorySchema.safeParse(rec).success, false);
});

test("validateRecord routes location_history and passes unknown streams through", () => {
	const loc: LocationPoint = {
		timestampMs: "1717595122000",
		latitudeE7: 377_749_000,
		longitudeE7: -1_224_194_000,
	};
	const ms = locationTimestampMs(loc);
	assert.ok(ms);
	const rec = buildLocationRecord(loc, new Date(ms).toISOString());
	assert.equal(validateRecord("location_history", { ...rec }).ok, true);
	assert.equal(validateRecord("unknown_stream", { x: 1 }).ok, true);
});

function withHydrationFields(rec: ReturnType<typeof buildPhotoRecord>) {
	return {
		...rec,
		blob_ref: null,
		size_bytes: null,
		hydration_status: "unavailable" as const,
		hydration_error: null,
	};
}

test("photos schema accepts a parser-built record with full metadata", () => {
	const meta: PhotoMetadataFile = {
		title: "Mountain Sunrise",
		description: "Beautiful morning view",
		photoTakenTime: { timestamp: "2024-06-05T06:30:00Z" },
		geoDataExif: {
			latitude: 40.7128,
			longitude: -74.006,
			altitude: 100,
		},
	};
	const ms = photoEventTimeMs(meta);
	assert.ok(ms);
	const rec = buildPhotoRecord(
		"IMG_1234.jpg",
		new Date(ms).toISOString(),
		"a".repeat(64),
		meta,
	);
	const result = photosSchema.safeParse(withHydrationFields(rec));
	assert.ok(result.success, JSON.stringify(result.error?.issues));
});

test("photos schema accepts a record with sparse metadata", () => {
	const meta: PhotoMetadataFile = {
		creationTime: { timestamp: "2024-06-05T12:00:00Z" },
	};
	const ms = photoEventTimeMs(meta);
	assert.ok(ms);
	const rec = buildPhotoRecord(
		"video_001.mp4",
		new Date(ms).toISOString(),
		"b".repeat(64),
		meta,
	);
	const result = photosSchema.safeParse(withHydrationFields(rec));
	assert.ok(result.success, JSON.stringify(result.error?.issues));
});

test("photos schema accepts a record with no metadata and no content hash (unreadable file)", () => {
	const iso = "2024-06-05T14:20:00.000Z";
	const rec = buildPhotoRecord("photo.png", iso, null, null);
	assert.equal(rec.title, null);
	assert.equal(rec.latitude, null);
	assert.equal(rec.content_sha256, null);
	const result = photosSchema.safeParse(withHydrationFields(rec));
	assert.ok(result.success, JSON.stringify(result.error?.issues));
});

test("buildPhotoRecord derives id from content hash so duplicate album copies collapse", () => {
	const iso = "2024-06-05T14:20:00.000Z";
	const sha = "c".repeat(64);
	const inAlbumA = buildPhotoRecord("IMG_5678.jpg", iso, sha, null);
	const inAlbumB = buildPhotoRecord("IMG_5678.jpg", iso, sha, null);
	assert.equal(inAlbumA.id, inAlbumB.id);
});

test("buildPhotoRecord falls back to filename+event_time identity when content hash is unavailable", () => {
	const iso = "2024-06-05T14:20:00.000Z";
	const withHash = buildPhotoRecord("photo.png", iso, "d".repeat(64), null);
	const withoutHash = buildPhotoRecord("photo.png", iso, null, null);
	assert.notEqual(withHash.id, withoutHash.id);
});

const matchSidecar = (
	photo: string,
	...folder: Parameters<typeof indexSidecars>
): string | null => matchSidecarFilename(photo, indexSidecars(...folder));

test("matchSidecarFilename finds the exact legacy sidecar", () => {
	const match = matchSidecar(
		"IMG_1234.jpg",
		["IMG_1234.jpg.json", "other.json"],
		new Map(),
	);
	assert.equal(match, "IMG_1234.jpg.json");
});

test("matchSidecarFilename finds a sidecar whose name was cut", () => {
	const photo = "a_very_long_original_filename_from_a_phone_camera.jpg";
	const sidecar = `${photo.slice(0, 46)}.json`;
	assert.equal(
		matchSidecar(photo, [sidecar], new Map([[sidecar, photo]])),
		sidecar,
	);
});

test("matchSidecarFilename returns null when no sidecar is present (edited variant, missing sidecar)", () => {
	const match = matchSidecar("IMG_1234-edited.jpg", [], new Map());
	assert.equal(match, null);
});

test("matchSidecarFilename does not pair unrelated short-prefix files", () => {
	const match = matchSidecar("a.jpg", ["b.json", "metadata.json"], new Map());
	assert.equal(match, null);
});

test("photoEventTimeMs prefers photoTakenTime over creationTime", () => {
	const meta: PhotoMetadataFile = {
		photoTakenTime: { timestamp: "2024-06-05T06:30:00Z" },
		creationTime: { timestamp: "2024-06-06T14:00:00Z" },
	};
	const ms = photoEventTimeMs(meta);
	assert.ok(ms);
	const iso = new Date(ms).toISOString();
	assert.ok(iso.startsWith("2024-06-05"));
});

test("photoEventTimeMs reads a Takeout timestamp of Unix seconds", () => {
	assert.equal(
		photoEventTimeMs({
			photoTakenTime: {
				timestamp: "1717600000",
				formatted: "Jun 5, 2024, 3:06:40 PM UTC",
			},
			creationTime: { timestamp: "1717700000" },
		}),
		1_717_600_000_000,
	);
});

test("photoEventTimeMs falls back to creationTime when photoTakenTime is unusable", () => {
	assert.equal(
		photoEventTimeMs({
			photoTakenTime: { timestamp: "not a time" },
			creationTime: { timestamp: "1717700000" },
		}),
		1_717_700_000_000,
	);
	assert.equal(photoEventTimeMs({ photoTakenTime: { timestamp: "" } }), null);
});

test("photos schema rejects out-of-range latitude", () => {
	const rec = {
		id: "a".repeat(24),
		filename: "photo.jpg",
		event_time: "2024-06-05T12:00:00.000Z",
		title: null,
		description: null,
		latitude: 95, // invalid
		longitude: -74,
		altitude: null,
		blob_ref: null,
		content_sha256: null,
		size_bytes: null,
		hydration_status: "unavailable",
		hydration_error: null,
	};
	assert.equal(photosSchema.safeParse(rec).success, false);
});

test("photos schema rejects an unrecognized hydration_status", () => {
	const rec = {
		id: "a".repeat(24),
		filename: "photo.jpg",
		event_time: "2024-06-05T12:00:00.000Z",
		title: null,
		description: null,
		latitude: null,
		longitude: null,
		altitude: null,
		blob_ref: null,
		content_sha256: null,
		size_bytes: null,
		hydration_status: "bogus_status",
		hydration_error: null,
	};
	assert.equal(photosSchema.safeParse(rec).success, false);
});

test("an exact photo sidecar wins even when a plausible supplemental copy appears first", () => {
	const filename = "synthetic-image.jpg";
	assert.equal(
		matchSidecar(
			filename,
			[
				"synthetic-image.jpg.supplemental-metadata.json",
				"synthetic-image.jpg.json",
			],
			new Map(),
		),
		"synthetic-image.jpg.json",
	);
});

test("photo metadata keeps EXIF coordinates as a source group and preserves zero", () => {
	const record = buildPhotoRecord(
		"synthetic.jpg",
		"2026-01-02T00:00:00Z",
		null,
		{
			geoDataExif: { latitude: 0 },
			geoData: { latitude: 1, longitude: 2, altitude: 3 },
		},
	);
	assert.equal(record.latitude, 0);
	assert.equal(record.longitude, null);
	assert.equal(record.altitude, null);
});

test("zero degrees for both means that the camera wrote no place", () => {
	const none = { latitude: 0, longitude: 0, altitude: 0 };
	const byHand = { latitude: 1.5, longitude: 2.5, altitude: 0 };
	const place = (geoDataExif: typeof none, geoData: typeof none) => {
		const { altitude, id, latitude, longitude } = buildPhotoRecord(
			"synthetic.jpg",
			"2026-01-02T00:00:00Z",
			"a".repeat(64),
			{ geoDataExif, geoData },
		);
		assert.equal(id, hashId(`photo|${"a".repeat(64)}`));
		return { altitude, latitude, longitude };
	};
	assert.deepEqual(place(none, byHand), byHand);
	assert.deepEqual(place(byHand, none), byHand);
	assert.deepEqual(place(none, none), {
		altitude: null,
		latitude: null,
		longitude: null,
	});
});

test("a negative coordinate written as an unsigned number is stored as the right place", () => {
	const record = buildLocationRecord(
		{ latitudeE7: 4_233_738_877, longitudeE7: 4_194_967_296 },
		"2026-01-02T00:00:00.000Z",
	);
	assert.equal(record.latitude, -6.122_841_9);
	assert.equal(record.longitude, -10);
	assert.ok(locationHistorySchema.safeParse(record).success);
});

test("search identity is the query, whether it comes from the title or the search link", () => {
	const time = "2026-01-02T00:00:00Z";
	const prefixed = buildSearchRecord({ time, title: "Searched for sample" });
	const linked = buildSearchRecord({
		time,
		title: "Sample localized title",
		titleUrl: "https://www.google.com/search?q=sample",
	});
	const different = buildSearchRecord({
		time,
		title: "Searched for other sample",
	});
	assert.ok(prefixed && linked && different);
	assert.equal(prefixed.query, "sample");
	assert.equal(linked.query, "sample");
	assert.equal(prefixed.id, linked.id);
	assert.notEqual(prefixed.id, different.id);
});

test("Search activity that is not a search builds no search record", () => {
	const time = "2026-01-02T00:00:00Z";
	for (const entry of [
		{
			time,
			title: "Visited Example Domain",
			titleUrl: "https://www.google.com/url?q=https://example.com/&usg=x",
		},
		{ time, title: "Visited Example Ad", titleUrl: "https://www.google.com" },
		{ time, title: "2 notifications" },
		{ time, title: "Google will start using new settings for Search" },
		{ time, title: "sample", titleUrl: "https://example.com/search?q=x" },
	]) {
		assert.equal(buildSearchRecord(entry), null, entry.title);
	}
});

test("photoEventTimeMs ignores an out-of-range sidecar timestamp in favor of creation time", () => {
	assert.equal(
		photoEventTimeMs({
			photoTakenTime: { timestamp: "8640000000001" },
			creationTime: { timestamp: "1700000000" },
		}),
		1_700_000_000_000,
	);
});

// Long exported texts must not cost the whole record: each text below is
// just over its old limit, with letters outside ASCII too.
const longText = (oldLimit: number) => "é".repeat(oldLimit + 1);

test("location_history schema accepts an activity_type over the old limit", () => {
	const rec = {
		id: "a".repeat(24),
		timestamp: "2024-06-05T13:45:22.000Z",
		latitude: null,
		longitude: null,
		accuracy_meters: null,
		activity_type: longText(80),
		velocity_mps: null,
		altitude_m: null,
	};
	assert.ok(locationHistorySchema.safeParse(rec).success);
});

test("youtube_watch_history schema accepts title, channel and links over the old limits", () => {
	const rec = {
		id: "a".repeat(24),
		watched_at: "2024-06-05T13:45:22.000Z",
		video_url: `https://www.youtube.com/watch?v=x&list=${"a".repeat(4096)}`,
		video_title: longText(2000),
		channel_name: longText(500),
		channel_url: `https://www.youtube.com/channel/${"a".repeat(4096)}`,
	};
	assert.ok(youtubeWatchHistorySchema.safeParse(rec).success);
});

test("search_history schema accepts query and product over the old limits", () => {
	const rec = {
		id: "a".repeat(24),
		timestamp: "2024-06-05T13:45:22.000Z",
		query: longText(4000),
		product: longText(200),
	};
	assert.ok(searchHistorySchema.safeParse(rec).success);
});

test("photos schema accepts filename, title and description over the old limits", () => {
	const rec = {
		id: "a".repeat(24),
		filename: longText(4096),
		event_time: "2024-06-05T12:00:00.000Z",
		title: longText(2000),
		description: longText(4000),
		latitude: null,
		longitude: null,
		altitude: null,
		blob_ref: null,
		content_sha256: null,
		size_bytes: null,
		hydration_status: "unavailable",
		hydration_error: null,
	};
	assert.ok(photosSchema.safeParse(rec).success);
});
