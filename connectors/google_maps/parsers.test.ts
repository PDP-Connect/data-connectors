// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { hashId, parseGoogleMapsExport } from "./parsers.ts";

test("parseGoogleMapsExport: parses legacy Takeout Records.json points", () => {
	const result = parseGoogleMapsExport({
		locations: [
			{
				timestampMs: "1717595122000",
				latitudeE7: 377_749_000,
				longitudeE7: -1_224_194_000,
				accuracy: 12.4,
				velocity: 3.1,
				altitude: 30.5,
				activity: [{ activity: [{ type: "STILL" }] }],
			},
		],
	});

	assert.equal(result.segments.length, 0);
	assert.equal(result.points.length, 1);
	assert.equal(result.points[0]?.timestamp, "2024-06-05T13:45:22.000Z");
	assert.equal(result.points[0]?.latitude, 37.7749);
	assert.equal(result.points[0]?.longitude, -122.4194);
	assert.equal(result.points[0]?.accuracy_meters, 12.4);
	assert.equal(result.points[0]?.activity_type, "STILL");
	assert.equal(result.points[0]?.source_format, "legacy_records");
	assert.equal(result.points[0]?.source_kind, "raw_location");
});

test("parseGoogleMapsExport: skips a zero timestampMs instead of dating the point to 1970", () => {
	const result = parseGoogleMapsExport({
		locations: [
			{
				timestampMs: "0",
				latitudeE7: 377_749_000,
				longitudeE7: -1_224_194_000,
			},
		],
	});

	assert.deepEqual(result, { points: [], segments: [] });
});

test("parseGoogleMapsExport: skips invalid legacy coordinates", () => {
	const result = parseGoogleMapsExport({
		locations: [
			{
				timestampMs: "1717595122000",
				latitudeE7: 9_999_999_999,
				longitudeE7: -1_224_194_000,
			},
		],
	});

	assert.deepEqual(result, { points: [], segments: [] });
});

test("parseGoogleMapsExport: parses semantic segment visits and path points", () => {
	const result = parseGoogleMapsExport({
		semanticSegments: [
			{
				startTime: "2024-06-05T13:00:00Z",
				endTime: "2024-06-05T14:00:00Z",
				visit: {
					topCandidate: {
						placeID: "ChIJ-test",
						semanticType: "TYPE_HOME",
						probability: 0.91,
						placeLocation: { latLng: "geo:37.4219999,-122.0840575" },
					},
				},
				timelinePath: [
					{
						point: "geo:37.4219999,-122.0840575",
						time: "2024-06-05T13:15:00Z",
					},
					{ point: "37.4221000, -122.0841000", time: "2024-06-05T13:30:00Z" },
				],
			},
		],
	});

	assert.equal(result.segments.length, 1);
	assert.equal(result.segments[0]?.segment_kind, "visit");
	assert.equal(result.segments[0]?.place_id, "ChIJ-test");
	assert.equal(result.segments[0]?.probability, 0.91);
	assert.equal(result.segments[0]?.source_format, "semantic_segments");
	assert.equal(result.points.length, 3);
	assert.equal(result.points[0]?.source_kind, "visit_location");
	assert.equal(result.points[1]?.source_kind, "timeline_path");
	assert.equal(result.points[1]?.segment_id, result.segments[0]?.id);
});

test("parseGoogleMapsExport: parses timelineObjects activity start and end points", () => {
	const result = parseGoogleMapsExport({
		timelineObjects: [
			{
				activitySegment: {
					duration: {
						startTimestamp: "2024-06-05T15:00:00Z",
						endTimestamp: "2024-06-05T15:30:00Z",
					},
					activityType: "IN_PASSENGER_VEHICLE",
					startLocation: {
						latitudeE7: 377_749_000,
						longitudeE7: -1_224_194_000,
					},
					endLocation: { latitudeE7: 377_760_000, longitudeE7: -1_224_180_000 },
				},
			},
		],
	});

	assert.equal(result.segments.length, 1);
	assert.equal(result.segments[0]?.segment_kind, "activity");
	assert.equal(result.segments[0]?.activity_type, "IN_PASSENGER_VEHICLE");
	assert.equal(result.points.length, 2);
	assert.equal(result.points[0]?.source_kind, "activity_start");
	assert.equal(result.points[1]?.source_kind, "activity_end");
	assert.equal(result.points[0]?.segment_id, result.segments[0]?.id);
});

test("parseGoogleMapsExport: accepts an array of timelineObjects", () => {
	const result = parseGoogleMapsExport([
		{
			placeVisit: {
				duration: {
					startTimestamp: "2024-06-05T16:00:00Z",
					endTimestamp: "2024-06-05T17:00:00Z",
				},
				location: {
					placeId: "place-array",
					semanticType: "TYPE_WORK",
					latitudeE7: 407_128_000,
					longitudeE7: -740_060_000,
				},
			},
		},
	]);

	assert.equal(result.segments.length, 1);
	assert.equal(result.segments[0]?.source_format, "timeline_objects");
	assert.equal(result.segments[0]?.semantic_type, "TYPE_WORK");
	assert.equal(result.points.length, 1);
	assert.equal(result.points[0]?.latitude, 40.7128);
});

test("parseGoogleMapsExport: stable ids dedupe repeated files", () => {
	const payload = {
		locations: [
			{
				timestampMs: "1717595122000",
				latitudeE7: 377_749_000,
				longitudeE7: -1_224_194_000,
			},
			{
				timestampMs: "1717595122000",
				latitudeE7: 377_749_000,
				longitudeE7: -1_224_194_000,
			},
		],
	};

	const first = parseGoogleMapsExport(payload);
	const second = parseGoogleMapsExport(payload);
	assert.equal(first.points.length, 1);
	assert.equal(first.points[0]?.id, second.points[0]?.id);
});

// Google ships `timelineMemory` in the current on-device Timeline format and
// the format is undocumented, so unmodelled payload keys are expected. The
// record must survive, and must not claim to be a location-bearing `path`.
test("parseGoogleMapsExport: retains an unmodelled semantic segment as unrecognized", () => {
	const result = parseGoogleMapsExport({
		semanticSegments: [
			{
				startTime: "2024-06-05T13:00:00Z",
				endTime: "2024-06-05T14:00:00Z",
				timelineMemory: {
					trip: { destinations: [{ identifier: "places/ChIJ-test" }] },
				},
			},
		],
	});

	assert.equal(
		result.segments.length,
		1,
		"the segment is retained, not dropped",
	);
	assert.equal(result.segments[0]?.segment_kind, "unrecognized");
	assert.equal(
		result.segments[0]?.unrecognized_kind,
		"timelineMemory",
		"provider key preserved verbatim",
	);
	assert.equal(result.segments[0]?.start_time, "2024-06-05T13:00:00.000Z");
});

test("parseGoogleMapsExport: a timelinePath-only segment is still a real path", () => {
	const result = parseGoogleMapsExport({
		semanticSegments: [
			{
				startTime: "2024-06-05T13:00:00Z",
				timelinePath: [
					{
						point: "geo:37.4219999,-122.0840575",
						time: "2024-06-05T13:15:00Z",
					},
				],
			},
		],
	});

	assert.equal(result.segments[0]?.segment_kind, "path");
	assert.equal(result.segments[0]?.unrecognized_kind, null);
	assert.equal(result.points.length, 1);
});

test("parseGoogleMapsExport: an unrecognized segment does not collide with a path segment", () => {
	const [unrecognized] = parseGoogleMapsExport({
		semanticSegments: [
			{
				startTime: "2024-06-05T13:00:00Z",
				timelineMemory: { note: { note: "x" } },
			},
		],
	}).segments;
	const [path] = parseGoogleMapsExport({
		semanticSegments: [
			{
				startTime: "2024-06-05T13:00:00Z",
				timelinePath: [{ point: "geo:1,2", time: "2024-06-05T13:00:00Z" }],
			},
		],
	}).segments;

	assert.equal(unrecognized?.unrecognized_kind, "timelineMemory");
	assert.notEqual(
		unrecognized?.id,
		path?.id,
		"distinct kinds at the same timestamp get distinct ids",
	);
});

test("parseGoogleMapsExport: unknown vocabulary IDs are stable across provider key order", () => {
	const [first] = parseGoogleMapsExport({
		semanticSegments: [
			{
				startTime: "2024-06-05T13:00:00Z",
				beta: { value: 2 },
				alpha: { value: 1 },
			},
		],
	}).segments;
	const [second] = parseGoogleMapsExport({
		semanticSegments: [
			{
				startTime: "2024-06-05T13:00:00Z",
				alpha: { value: 1 },
				beta: { value: 2 },
			},
		],
	}).segments;

	assert.ok(first);
	assert.ok(second);
	assert.equal(first.unrecognized_kind, "alpha,beta");
	assert.equal(second.unrecognized_kind, "alpha,beta");
	assert.equal(first.id, second.id);
});

/** The iPhone export: a bare list, `geo:` places, and numbers written as text. */
const IPHONE_EXPORT = [
	{
		startTime: "2024-06-05T09:00:00.000-07:00",
		endTime: "2024-06-05T10:30:00.000-07:00",
		visit: {
			hierarchyLevel: "0",
			probability: "0.81",
			topCandidate: {
				placeID: "synthetic-place",
				placeLocation: "geo:37.774900,-122.419400",
				probability: "0.92",
				semanticType: "Home",
			},
		},
	},
	{
		startTime: "2024-06-05T10:30:00.000-07:00",
		endTime: "2024-06-05T10:50:00.000-07:00",
		activity: {
			start: "geo:37.774900,-122.419400",
			end: "geo:37.780000,-122.410000",
			distanceMeters: "1003.5",
			topCandidate: { type: "walking", probability: "0.75" },
		},
	},
	{
		startTime: "2024-06-05T10:00:00.000-07:00",
		endTime: "2024-06-05T12:00:00.000-07:00",
		timelinePath: [
			{
				point: "geo:37.775000,-122.419000",
				durationMinutesOffsetFromStartTime: "31",
			},
			{
				point: "geo:37.779000,-122.411000",
				durationMinutesOffsetFromStartTime: "48",
			},
		],
	},
];

test("parseGoogleMapsExport: imports the bare list an iPhone exports", () => {
	const { points, segments } = parseGoogleMapsExport(IPHONE_EXPORT);

	assert.deepEqual(
		segments.map((segment) => [
			segment.segment_kind,
			segment.start_time,
			segment.end_time,
			segment.latitude,
			segment.longitude,
			segment.place_id,
			segment.semantic_type,
			segment.activity_type,
			segment.probability,
			segment.distance_meters,
			segment.source_format,
		]),
		[
			[
				"visit",
				"2024-06-05T16:00:00.000Z",
				"2024-06-05T17:30:00.000Z",
				37.7749,
				-122.4194,
				"synthetic-place",
				"Home",
				null,
				0.92,
				null,
				"semantic_segments",
			],
			[
				"path",
				"2024-06-05T17:00:00.000Z",
				"2024-06-05T19:00:00.000Z",
				null,
				null,
				null,
				null,
				null,
				null,
				null,
				"semantic_segments",
			],
			[
				"activity",
				"2024-06-05T17:30:00.000Z",
				"2024-06-05T17:50:00.000Z",
				37.7749,
				-122.4194,
				null,
				null,
				"walking",
				0.75,
				1003.5,
				"semantic_segments",
			],
		],
	);
	assert.deepEqual(
		points.map((point) => [
			point.source_kind,
			point.timestamp,
			point.latitude,
			point.longitude,
		]),
		[
			["visit_location", "2024-06-05T16:00:00.000Z", 37.7749, -122.4194],
			["activity_start", "2024-06-05T17:30:00.000Z", 37.7749, -122.4194],
			["timeline_path", "2024-06-05T17:31:00.000Z", 37.775, -122.419],
			["timeline_path", "2024-06-05T17:48:00.000Z", 37.779, -122.411],
			["activity_end", "2024-06-05T17:50:00.000Z", 37.78, -122.41],
		],
	);
	for (const point of points) {
		assert.ok(segments.some((segment) => segment.id === point.segment_id));
	}
});

test("parseGoogleMapsExport: keeps an iPhone list entry of a kind we do not know", () => {
	const { segments } = parseGoogleMapsExport([
		{
			startTime: "2024-06-05T09:00:00.000-07:00",
			endTime: "2024-06-07T09:00:00.000-07:00",
			timelineMemory: { distanceFromOriginKms: "120" },
		},
	]);
	assert.equal(segments[0]?.segment_kind, "unrecognized");
	assert.equal(segments[0]?.unrecognized_kind, "timelineMemory");
});

test("parseGoogleMapsExport: an Android trip keeps its start, end and distance under its old id", () => {
	const activity = {
		topCandidate: { type: "WALKING", probability: 0.8 },
	};
	const times = {
		startTime: "2024-06-05T13:00:00Z",
		endTime: "2024-06-05T13:20:00Z",
	};
	const { points, segments } = parseGoogleMapsExport({
		semanticSegments: [
			{
				...times,
				activity: {
					...activity,
					start: { latLng: "37.7749000°, -122.4194000°" },
					end: { latLng: "37.7800000°, -122.4100000°" },
					distanceMeters: 1003.5,
				},
			},
		],
	});
	const [segment] = segments;
	assert.equal(segment?.latitude, 37.7749);
	assert.equal(segment?.longitude, -122.4194);
	assert.equal(segment?.distance_meters, 1003.5);
	assert.deepEqual(
		points.map((point) => [
			point.source_kind,
			point.timestamp,
			point.latitude,
			point.activity_type,
			point.segment_id,
		]),
		[
			[
				"activity_start",
				"2024-06-05T13:00:00.000Z",
				37.7749,
				"WALKING",
				segment?.id,
			],
			[
				"activity_end",
				"2024-06-05T13:20:00.000Z",
				37.78,
				"WALKING",
				segment?.id,
			],
		],
	);
	// A trip stored before its places were read must be corrected, not doubled.
	assert.equal(
		segment?.id,
		hashId(
			"google_maps_segment|semantic_segments|activity|2024-06-05T13:00:00.000Z|2024-06-05T13:20:00.000Z||WALKING||",
		),
	);
});

test("hashId: deterministic 24-char hex output", () => {
	const id = hashId("google|maps|timeline");
	assert.match(id, /^[0-9a-f]{24}$/);
	assert.equal(id, hashId("google|maps|timeline"));
});

test("a negative coordinate written as an unsigned number gives the right place, and no visit or trip gets a new id", () => {
	const { points } = parseGoogleMapsExport({
		locations: [
			{
				timestamp: "2024-06-05T13:00:00.000Z",
				latitudeE7: 4_233_738_877,
				longitudeE7: 4_194_967_296,
			},
		],
	});
	assert.deepEqual(
		points.map((point) => [point.latitude, point.longitude]),
		[[-6.122_841_9, -10]],
	);

	const visitId = (location: object) =>
		parseGoogleMapsExport({
			timelineObjects: [
				{
					placeVisit: {
						duration: {
							startTimestamp: "2024-06-05T13:00:00.000Z",
							endTimestamp: "2024-06-05T14:00:00.000Z",
						},
						location: { placeId: "synthetic-place", ...location },
					},
				},
			],
		}).segments.map((segment) => segment.id);
	const stored = visitId({});
	assert.equal(stored.length, 1);
	assert.deepEqual(
		visitId({ latitudeE7: 4_233_738_877, longitudeE7: 4_194_967_296 }),
		stored,
	);
});
