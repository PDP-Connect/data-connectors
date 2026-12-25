// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * `considered` + `covered` declaration on the `timeline_points` stream.
 *
 * The import is a full re-scan of every Timeline file every run, gated by the
 * incremental `last_timestamp` cursor: a point at or before the cursor is
 * skipped because a prior run already covered it. Comparing the denominator
 * against the emitted count would therefore read a false `partial` on every
 * steady-state re-import, so the connector declares `covered` from the same
 * merged boundary it enumerated.
 *
 * The denominator is the merged, deduplicated point array — measured at the
 * enumeration site, never aliased to the emit count. These tests pin both ends
 * of that distinction: a fresh run where emitted === considered, and an
 * incremental run where the cursor suppresses every point and the declaration
 * still reads fully covered.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	connectorEntrypoint,
	packageRoot as PACKAGE_ROOT,
} from "../../packages/polyfill-connectors/src/connector-paths.ts";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";

const ENTRYPOINT = connectorEntrypoint("google_maps");

/** Two legacy Takeout points, one per timestamp, in a discoverable Records.json. */
const EXPORT_FIXTURE = {
	locations: [
		{
			timestampMs: "1717595122000",
			latitudeE7: 377_749_000,
			longitudeE7: -1_224_194_000,
			accuracy: 12.4,
		},
		{
			timestampMs: "1717598722000",
			latitudeE7: 377_800_000,
			longitudeE7: -1_224_100_000,
			accuracy: 9.1,
		},
	],
};

async function runImport(
	importRoot: string,
	state: Record<string, unknown> = {},
	streams: readonly string[] = ["timeline_points"],
): Promise<{ messages: EmittedMessage[] }> {
	const result = await runConnectorProtocolSubprocess({
		cwd: PACKAGE_ROOT,
		entrypoint: ENTRYPOINT,
		env: {
			GOOGLE_MAPS_TIMELINE_DIR: importRoot,
			PDPP_BLOB_UPLOAD_TOKEN: "",
			PDPP_RS_URL: "",
			RS_URL: "",
		},
		start: {
			scope: { streams: streams.map((name) => ({ name })) },
			state,
			type: "START",
		},
	});
	return { messages: result.messages };
}

function pointsCoverage(
	messages: readonly EmittedMessage[],
): Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> {
	const coverage = messages.find(
		(
			message,
		): message is Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> =>
			message.type === "DETAIL_COVERAGE" &&
			message.stream === "timeline_points",
	);
	assert.ok(coverage, "expected timeline_points DETAIL_COVERAGE");
	return coverage;
}

test("google_maps declares the merged point boundary as the timeline_points denominator", async () => {
	const importRoot = await mkdtemp(
		join(tmpdir(), "pdpp-google-maps-coverage-"),
	);
	try {
		await writeFile(
			join(importRoot, "Records.json"),
			JSON.stringify(EXPORT_FIXTURE),
		);
		const { messages } = await runImport(importRoot);

		const emitted = messages.filter(
			(message) =>
				message.type === "RECORD" && message.stream === "timeline_points",
		).length;
		assert.equal(emitted, 2, "fixture should emit both points on a fresh run");

		const coverage = pointsCoverage(messages);
		assert.equal(coverage.state_stream, "timeline_points");
		assert.equal(coverage.considered, 2);
		assert.equal(coverage.covered, 2);
		assert.deepEqual(coverage.required_keys, []);
		assert.deepEqual(coverage.hydrated_keys, []);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("google_maps dedupes duplicate archive files and proves both declared streams", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-google-maps-dedupe-"));
	try {
		await writeFile(
			join(importRoot, "Records.json"),
			JSON.stringify(EXPORT_FIXTURE),
		);
		await writeFile(
			join(importRoot, "location-history.json"),
			JSON.stringify(EXPORT_FIXTURE),
		);
		await writeFile(
			join(importRoot, "Timeline.json"),
			JSON.stringify({
				semanticSegments: [
					{
						activity: { activityType: "WALKING" },
						duration: { startTimestamp: "2024-06-05T13:45:22.000Z" },
					},
				],
			}),
		);
		const { messages } = await runImport(importRoot, {}, [
			"timeline_points",
			"timeline_segments",
		]);

		const pointRecords = messages.filter(
			(message) =>
				message.type === "RECORD" && message.stream === "timeline_points",
		);
		const segmentRecords = messages.filter(
			(message) =>
				message.type === "RECORD" && message.stream === "timeline_segments",
		);
		assert.equal(
			pointRecords.length,
			2,
			"duplicate archive files must not duplicate stable point IDs",
		);
		assert.equal(
			segmentRecords.length,
			1,
			"the semantic segment should be emitted once",
		);

		const segmentCoverage = messages.find(
			(
				message,
			): message is Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> =>
				message.type === "DETAIL_COVERAGE" &&
				message.stream === "timeline_segments",
		);
		assert.ok(segmentCoverage, "expected timeline_segments DETAIL_COVERAGE");
		assert.equal(segmentCoverage.considered, 1);
		assert.equal(segmentCoverage.covered, 1);
		const pointCoverage = messages.find(
			(
				message,
			): message is Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> =>
				message.type === "DETAIL_COVERAGE" &&
				message.stream === "timeline_points",
		);
		assert.ok(pointCoverage, "expected timeline_points DETAIL_COVERAGE");
		assert.equal(pointCoverage.considered, 2);
		assert.equal(pointCoverage.covered, 2);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("google_maps imports a large semantic segment on both streams without terminal record_too_large gaps", async () => {
	const importRoot = await mkdtemp(
		join(tmpdir(), "pdpp-google-maps-large-segment-"),
	);
	try {
		const timelinePath = Array.from({ length: 80_000 }, (_, index) => ({
			point: `geo:37.${String(index % 10).padStart(6, "0")},-122.${String(index % 10).padStart(6, "0")}`,
			time: `2024-06-05T13:${String(Math.floor(index / 60) % 60).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}Z`,
		}));
		const exportContent = JSON.stringify({
			semanticSegments: [
				{
					duration: { startTimestamp: "2024-06-05T13:45:22.000Z" },
					timelinePath,
				},
			],
		});
		assert.ok(
			Buffer.byteLength(exportContent, "utf8") > 4 * 1024 * 1024,
			"fixture must exceed the old element bound",
		);
		await writeFile(join(importRoot, "Timeline.json"), exportContent);

		const { messages } = await runImport(importRoot, {}, [
			"timeline_points",
			"timeline_segments",
		]);
		for (const stream of ["timeline_points", "timeline_segments"]) {
			assert.equal(
				messages.some(
					(message) =>
						message.type === "SKIP_RESULT" &&
						message.stream === stream &&
						message.reason === "record_too_large",
				),
				false,
				`${stream} must not receive a terminal record_too_large gap`,
			);
		}
		assert.ok(
			messages.some(
				(message) =>
					message.type === "RECORD" && message.stream === "timeline_points",
			),
		);
		assert.ok(
			messages.some(
				(message) =>
					message.type === "RECORD" && message.stream === "timeline_segments",
			),
		);
		assert.ok(
			messages.some(
				(message) =>
					message.type === "STATE" && message.stream === "timeline_points",
			),
		);
		assert.ok(
			messages.some(
				(message) =>
					message.type === "STATE" && message.stream === "timeline_segments",
			),
		);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("google_maps with a malformed archive does not emit STATE or coverage", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-google-maps-invalid-"));
	try {
		await writeFile(
			join(importRoot, "Records.json"),
			JSON.stringify(EXPORT_FIXTURE),
		);
		await writeFile(join(importRoot, "Timeline.json"), '{"locations":[');
		const { messages } = await runImport(importRoot);

		assert.equal(
			messages.filter(
				(message) =>
					message.type === "RECORD" && message.stream === "timeline_points",
			).length,
			2,
			"valid records before the malformed file may be retained",
		);
		assert.ok(
			messages.some(
				(message) =>
					message.type === "SKIP_RESULT" && message.reason === "invalid_json",
			),
			"the malformed archive must be visible as a source failure",
		);
		assert.equal(
			messages.some(
				(message) =>
					message.type === "STATE" && message.stream === "timeline_points",
			),
			false,
			"a source failure must prevent the cursor checkpoint",
		);
		assert.equal(
			messages.some(
				(message) =>
					message.type === "DETAIL_COVERAGE" &&
					message.stream === "timeline_points",
			),
			false,
			"a source failure must prevent a complete-coverage claim",
		);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("google_maps rejects trailing non-whitespace after a valid archive", async () => {
	const importRoot = await mkdtemp(
		join(tmpdir(), "pdpp-google-maps-trailing-"),
	);
	try {
		await writeFile(
			join(importRoot, "Records.json"),
			`${JSON.stringify(EXPORT_FIXTURE)}${" ".repeat(65_536)}trailing`,
		);
		const { messages } = await runImport(importRoot);

		assert.equal(
			messages.filter(
				(message) =>
					message.type === "RECORD" && message.stream === "timeline_points",
			).length,
			2,
			"records emitted before the trailing bytes may be retained",
		);
		assert.ok(
			messages.some(
				(message) =>
					message.type === "SKIP_RESULT" && message.reason === "invalid_json",
			),
		);
		assert.equal(
			messages.some((message) => message.type === "STATE"),
			false,
		);
		assert.equal(
			messages.some((message) => message.type === "DETAIL_COVERAGE"),
			false,
		);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("google_maps rejects recognized non-array keys without state or coverage on either stream", async () => {
	const cases: readonly [string, unknown][] = [
		["locations", {}],
		["locations", null],
		["locations", "not-an-array"],
		[
			"locations",
			{
				"0": {
					latitudeE7: 377_749_000,
					longitudeE7: -1_224_194_000,
					timestampMs: "1717595122000",
				},
			},
		],
		["semanticSegments", {}],
		["timelineObjects", {}],
	];

	const runCase = async ([
		key,
		value,
	]: (typeof cases)[number]): Promise<void> => {
		const importRoot = await mkdtemp(join(tmpdir(), "pdpp-google-maps-shape-"));
		try {
			await writeFile(
				join(importRoot, "Timeline.json"),
				JSON.stringify({ [key]: value }),
			);
			const { messages } = await runImport(importRoot, {}, [
				"timeline_points",
				"timeline_segments",
			]);

			for (const stream of ["timeline_points", "timeline_segments"]) {
				assert.ok(
					messages.some(
						(message) =>
							message.type === "SKIP_RESULT" &&
							message.stream === stream &&
							message.reason === "unsupported_shape",
					),
					`${key}=${String(value)} must reject ${stream}`,
				);
				assert.equal(
					messages.some(
						(message) => message.type === "STATE" && message.stream === stream,
					),
					false,
					`${key}=${String(value)} must not checkpoint ${stream}`,
				);
				assert.equal(
					messages.some(
						(message) =>
							message.type === "DETAIL_COVERAGE" && message.stream === stream,
					),
					false,
					`${key}=${String(value)} must not claim coverage for ${stream}`,
				);
			}
			assert.equal(
				messages.some((message) => message.type === "RECORD"),
				false,
			);
		} finally {
			await rm(importRoot, { force: true, recursive: true });
		}
	};
	await cases.reduce(
		(previous, entry) => previous.then(() => runCase(entry)),
		Promise.resolve(),
	);
});

test("google_maps rejects scalar, empty, and unknown-key-only roots without zero-coverage claims", async () => {
	const cases = [
		"null",
		"42",
		JSON.stringify({}),
		JSON.stringify({ archive_jobs: [] }),
		JSON.stringify({ archive_jobs: [EXPORT_FIXTURE] }),
	];
	const runCase = async (content: string): Promise<void> => {
		const importRoot = await mkdtemp(
			join(tmpdir(), "pdpp-google-maps-root-shape-"),
		);
		try {
			await writeFile(join(importRoot, "Timeline.json"), content);
			const { messages } = await runImport(importRoot, {}, [
				"timeline_points",
				"timeline_segments",
			]);

			assert.equal(
				messages.some((message) => message.type === "RECORD"),
				false,
				content,
			);
			for (const stream of ["timeline_points", "timeline_segments"]) {
				assert.ok(
					messages.some(
						(message) =>
							message.type === "SKIP_RESULT" &&
							message.stream === stream &&
							message.reason === "unsupported_shape",
					),
					`${content} must be unsupported for ${stream}`,
				);
				assert.equal(
					messages.some(
						(message) => message.type === "STATE" && message.stream === stream,
					),
					false,
					content,
				);
				assert.equal(
					messages.some(
						(message) =>
							message.type === "DETAIL_COVERAGE" && message.stream === stream,
					),
					false,
					content,
				);
				assert.equal(
					messages.some(
						(message) =>
							message.type === "SKIP_RESULT" &&
							message.stream === stream &&
							message.reason.endsWith("_not_found"),
					),
					false,
					content,
				);
			}
		} finally {
			await rm(importRoot, { force: true, recursive: true });
		}
	};
	await Promise.all(cases.map(runCase));
});

test("google_maps keeps a recognized empty array as a valid empty counterweight", async () => {
	const importRoot = await mkdtemp(
		join(tmpdir(), "pdpp-google-maps-empty-shape-"),
	);
	try {
		await writeFile(
			join(importRoot, "Timeline.json"),
			JSON.stringify({ timelineObjects: [] }),
		);
		const { messages } = await runImport(importRoot);

		assert.ok(
			messages.some(
				(message) =>
					message.type === "SKIP_RESULT" &&
					message.reason === "timeline_points_not_found",
			),
		);
		assert.ok(
			messages.some(
				(message) =>
					message.type === "STATE" && message.stream === "timeline_points",
			),
		);
		const coverage = pointsCoverage(messages);
		assert.equal(coverage.considered, 0);
		assert.equal(coverage.covered, 0);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("google_maps with a schema-rejected unknown segment withholds its cursor and coverage", async () => {
	const importRoot = await mkdtemp(
		join(tmpdir(), "pdpp-google-maps-schema-rejection-"),
	);
	try {
		const oversizedKey = "x".repeat(201);
		await writeFile(
			join(importRoot, "Timeline.json"),
			JSON.stringify({
				semanticSegments: [
					{
						startTime: "2024-06-05T13:45:22.000Z",
						[oversizedKey]: {},
					},
				],
			}),
		);
		const { messages } = await runImport(importRoot, {}, [
			"timeline_points",
			"timeline_segments",
		]);

		assert.ok(
			messages.some(
				(message) =>
					message.type === "SKIP_RESULT" &&
					message.stream === "timeline_segments" &&
					message.reason === "shape_check_failed",
			),
		);
		assert.equal(
			messages.some(
				(message) =>
					message.type === "RECORD" && message.stream === "timeline_segments",
			),
			false,
		);
		assert.equal(
			messages.some(
				(message) =>
					message.type === "STATE" && message.stream === "timeline_segments",
			),
			false,
		);
		assert.equal(
			messages.some(
				(message) =>
					message.type === "DETAIL_COVERAGE" &&
					message.stream === "timeline_segments",
			),
			false,
		);
		assert.equal(
			messages.some(
				(message) =>
					message.type === "STATE" && message.stream === "timeline_points",
			),
			false,
		);
		assert.equal(
			messages.some(
				(message) =>
					message.type === "DETAIL_COVERAGE" &&
					message.stream === "timeline_points",
			),
			false,
		);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("google_maps fails closed when discovery misses the source boundary", async () => {
	const missingRoot = join(
		tmpdir(),
		`pdpp-google-maps-missing-${String(process.pid)}-${Date.now()}`,
	);
	const readErrorRoot = join(
		tmpdir(),
		`pdpp-google-maps-not-a-directory-${String(process.pid)}-${Date.now()}`,
	);
	try {
		await writeFile(readErrorRoot, "not a directory");
		const runDiscoveryCase = async (importRoot: string): Promise<void> => {
			const { messages } = await runImport(importRoot, {}, [
				"timeline_points",
				"timeline_segments",
			]);
			assert.equal(
				messages.filter(
					(message) =>
						message.type === "SKIP_RESULT" &&
						message.reason === "source_incomplete",
				).length,
				2,
				`discovery must report an incomplete source boundary for ${importRoot}`,
			);
			assert.equal(
				messages.some((message) => message.type === "STATE"),
				false,
			);
			assert.equal(
				messages.some((message) => message.type === "DETAIL_COVERAGE"),
				false,
			);
			assert.equal(
				messages.some(
					(message) =>
						message.type === "SKIP_RESULT" &&
						message.reason.endsWith("_not_found"),
				),
				false,
			);
		};
		await [missingRoot, readErrorRoot].reduce(
			(previous, importRoot) =>
				previous.then(() => runDiscoveryCase(importRoot)),
			Promise.resolve(),
		);
	} finally {
		await rm(readErrorRoot, { force: true, recursive: true });
	}
});

test("google_maps imports a Timeline export nested six directories deep", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-google-maps-deep-"));
	try {
		const deepPath = join(
			importRoot,
			...Array.from({ length: 6 }, (_, level) => `level-${String(level)}`),
		);
		await mkdir(deepPath, { recursive: true });
		await writeFile(
			join(deepPath, "Records.json"),
			JSON.stringify(EXPORT_FIXTURE),
		);
		const { messages } = await runImport(importRoot);
		assert.equal(
			messages.filter(
				(message) =>
					message.type === "RECORD" && message.stream === "timeline_points",
			).length,
			2,
			"the depth-six export must import both points",
		);
		assert.equal(
			messages.some(
				(message) =>
					message.type === "SKIP_RESULT" &&
					message.reason === "source_incomplete",
			),
			false,
		);
		assert.ok(
			messages.some(
				(message) =>
					message.type === "STATE" && message.stream === "timeline_points",
			),
		);
		const coverage = pointsCoverage(messages);
		assert.equal(coverage.considered, 2);
		assert.equal(coverage.covered, 2);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("google_maps imports a Timeline export past the two-thousandth directory entry", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-google-maps-many-"));
	try {
		await Promise.all(
			Array.from({ length: 2001 }, (_, index) =>
				writeFile(
					join(importRoot, `unrelated-${String(index).padStart(4, "0")}.txt`),
					"",
				),
			),
		);
		await writeFile(
			join(importRoot, "Records.json"),
			JSON.stringify(EXPORT_FIXTURE),
		);
		const { messages } = await runImport(importRoot);
		assert.equal(
			messages.filter(
				(message) =>
					message.type === "RECORD" && message.stream === "timeline_points",
			).length,
			2,
			"entry 2,001 and beyond must not hide the export",
		);
		assert.equal(
			messages.some(
				(message) =>
					message.type === "SKIP_RESULT" &&
					message.reason === "source_incomplete",
			),
			false,
		);
		assert.ok(
			messages.some(
				(message) =>
					message.type === "STATE" && message.stream === "timeline_points",
			),
		);
		const coverage = pointsCoverage(messages);
		assert.equal(coverage.considered, 2);
		assert.equal(coverage.covered, 2);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

/** Each stream's saved position, as the host hands it to the next run. */
function savedState(
	messages: readonly EmittedMessage[],
): Record<string, unknown> {
	return Object.fromEntries(
		messages.flatMap((message) =>
			message.type === "STATE" ? [[message.stream, message.cursor]] : [],
		),
	);
}

test("google_maps imports an iPhone export once, also over a position saved by an earlier version", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-google-maps-iphone-"));
	const streams = ["timeline_points", "timeline_segments"];
	const recordCount = (messages: readonly EmittedMessage[]): number =>
		messages.filter((message) => message.type === "RECORD").length;
	try {
		await writeFile(
			join(importRoot, "location-history.json"),
			JSON.stringify([
				{
					startTime: "2024-06-05T09:00:00.000-07:00",
					endTime: "2024-06-05T10:30:00.000-07:00",
					visit: {
						probability: "0.81",
						topCandidate: { placeLocation: "geo:37.774900,-122.419400" },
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
			]),
		);
		// An earlier version read this file, stored less than it holds (or
		// nothing), and saved a position past its last entry.
		const first = await runImport(
			importRoot,
			{
				timeline_points: { last_timestamp: "2024-06-06T00:00:00.000Z" },
				timeline_segments: { last_start_time: "2024-06-06T00:00:00.000Z" },
			},
			streams,
		);
		assert.equal(recordCount(first.messages), 5);
		assert.ok(
			first.messages.every((message) => message.type !== "SKIP_RESULT"),
		);

		const second = await runImport(
			importRoot,
			savedState(first.messages),
			streams,
		);
		assert.equal(recordCount(second.messages), 0);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("google_maps reads an Android trip's start, end and distance from the file", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-google-maps-trip-"));
	try {
		await writeFile(
			join(importRoot, "Timeline.json"),
			JSON.stringify({
				semanticSegments: [
					{
						startTime: "2024-06-05T13:00:00Z",
						endTime: "2024-06-05T13:20:00Z",
						activity: {
							start: { latLng: "37.7749000°, -122.4194000°" },
							end: { latLng: "37.7800000°, -122.4100000°" },
							distanceMeters: 1003.5,
							topCandidate: { type: "WALKING", probability: 0.8 },
						},
					},
				],
			}),
		);
		const { messages } = await runImport(importRoot, {}, [
			"timeline_points",
			"timeline_segments",
		]);
		const records = messages.flatMap((message) =>
			message.type === "RECORD" ? [message.data] : [],
		);
		assert.deepEqual(
			records.map((data) => [
				data.source_kind ?? data.segment_kind,
				data.latitude,
				data.distance_meters,
			]),
			[
				["activity_start", 37.7749, undefined],
				["activity_end", 37.78, undefined],
				["activity", 37.7749, 1003.5],
			],
		);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("google_maps still declares full coverage when the incremental cursor suppresses every point", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-google-maps-steady-"));
	try {
		await writeFile(
			join(importRoot, "Records.json"),
			JSON.stringify(EXPORT_FIXTURE),
		);
		// The second import of the same file re-enumerates the whole boundary and
		// emits nothing.
		const first = await runImport(importRoot);
		const { messages } = await runImport(
			importRoot,
			savedState(first.messages),
		);

		const emitted = messages.filter(
			(message) =>
				message.type === "RECORD" && message.stream === "timeline_points",
		).length;
		assert.equal(emitted, 0, "cursor should suppress every point");

		// The honesty property: covered comes from the enumerated boundary, so a
		// zero-emit steady-state run is covered, not a fabricated or false partial.
		const coverage = pointsCoverage(messages);
		assert.equal(coverage.considered, 2);
		assert.equal(coverage.covered, 2);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("google_maps skips one object over 4 MiB, imports its siblings, and does not report complete", async () => {
	const importRoot = await mkdtemp(
		join(tmpdir(), "pdpp-google-maps-oversized-"),
	);
	try {
		await writeFile(
			join(importRoot, "Records.json"),
			JSON.stringify({
				locations: [
					{
						timestampMs: "1717595122000",
						latitudeE7: 377_749_000,
						longitudeE7: -1_224_194_000,
					},
					{
						timestampMs: "1717596000000",
						latitudeE7: 377_760_000,
						longitudeE7: -1_224_190_000,
						note: "x".repeat(4 * 1024 * 1024 + 1024),
					},
					{
						timestampMs: "1717598722000",
						latitudeE7: 377_800_000,
						longitudeE7: -1_224_100_000,
					},
				],
			}),
		);
		const { messages } = await runImport(importRoot, {}, [
			"timeline_points",
			"timeline_segments",
		]);
		const records = messages.filter(
			(message) =>
				message.type === "RECORD" && message.stream === "timeline_points",
		);
		assert.equal(
			records.length,
			2,
			"both small siblings of the oversized object must import",
		);
		assert.ok(
			messages.some(
				(message) =>
					message.type === "SKIP_RESULT" &&
					message.reason === "record_too_large",
			),
			"the oversized object must be named with a retry reason",
		);
		assert.equal(
			messages.some((message) => message.type === "STATE"),
			false,
			"no STATE may advance past an oversized element, so it is retried",
		);
		assert.equal(
			messages.some((message) => message.type === "DETAIL_COVERAGE"),
			false,
			"the affected stream must not declare coverage as if complete",
		);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("google_maps adds unique entries from an older export uploaded after a newer one", async () => {
	const importRoot = await mkdtemp(
		join(tmpdir(), "pdpp-google-maps-older-upload-"),
	);
	const recordIds = (
		messages: readonly EmittedMessage[],
		stream: string,
	): string[] =>
		messages
			.filter(
				(message) => message.type === "RECORD" && message.stream === stream,
			)
			.map((message) => {
				const record = (
					message as unknown as {
						data?: { id?: unknown };
						record?: { id?: unknown };
					}
				).record;
				const data = (message as unknown as { data?: { id?: unknown } }).data;
				return String(record?.id ?? data?.id);
			});
	const stateFrom = (
		messages: readonly EmittedMessage[],
	): Record<string, unknown> => {
		const state: Record<string, unknown> = {};
		for (const message of messages) {
			if (message.type === "STATE") {
				state[message.stream] = (
					message as unknown as { cursor?: unknown }
				).cursor;
			}
		}
		return state;
	};
	try {
		await writeFile(
			join(importRoot, "location-history.json"),
			JSON.stringify({
				locations: [
					{
						timestampMs: "1717598722000",
						latitudeE7: 377_800_000,
						longitudeE7: -1_224_100_000,
					},
				],
				semanticSegments: [
					{
						activity: { activityType: "WALKING" },
						duration: {
							startTimestamp: "2024-06-05T14:00:00.000Z",
							endTimestamp: "2024-06-05T14:30:00.000Z",
						},
					},
				],
			}),
		);
		const first = await runImport(importRoot, {}, [
			"timeline_points",
			"timeline_segments",
		]);
		const newerPointIds = recordIds(first.messages, "timeline_points");
		const newerSegmentIds = recordIds(first.messages, "timeline_segments");
		assert.equal(newerPointIds.length, 1);
		assert.equal(newerSegmentIds.length, 1);
		const firstState = stateFrom(first.messages) as {
			timeline_points?: { file_hashes?: string[] };
			timeline_segments?: { file_hashes?: string[] };
		};
		assert.equal(
			firstState.timeline_points?.file_hashes?.length,
			1,
			"STATE must record the imported file by content hash",
		);
		assert.equal(firstState.timeline_segments?.file_hashes?.length, 1);

		// An older export arrives after the newer one was already imported.
		await writeFile(
			join(importRoot, "timeline.json"),
			JSON.stringify({
				locations: [
					{
						timestampMs: "1717000000000",
						latitudeE7: 377_700_000,
						longitudeE7: -1_224_200_000,
					},
				],
				semanticSegments: [
					{
						activity: { activityType: "CYCLING" },
						duration: {
							startTimestamp: "2024-05-29T14:00:00.000Z",
							endTimestamp: "2024-05-29T14:30:00.000Z",
						},
					},
				],
			}),
		);
		const second = await runImport(
			importRoot,
			firstState as Record<string, unknown>,
			["timeline_points", "timeline_segments"],
		);
		const olderPointIds = recordIds(second.messages, "timeline_points");
		const olderSegmentIds = recordIds(second.messages, "timeline_segments");
		assert.equal(
			olderPointIds.length,
			1,
			"the older upload's unique point must import despite the cursor",
		);
		assert.equal(
			olderSegmentIds.length,
			1,
			"the older upload's unique segment must import despite the cursor",
		);
		assert.notEqual(olderPointIds[0], newerPointIds[0]);
		assert.notEqual(olderSegmentIds[0], newerSegmentIds[0]);
		const secondState = stateFrom(second.messages) as {
			timeline_points?: { file_hashes?: string[] };
		};
		assert.equal(
			secondState.timeline_points?.file_hashes?.length,
			2,
			"both files are recorded by hash once the older one imports",
		);

		// A fresh import of both files emits the same record ids: importing
		// the older file late must not change any record's identity.
		const fresh = await runImport(importRoot, {}, [
			"timeline_points",
			"timeline_segments",
		]);
		assert.deepEqual(
			[...recordIds(fresh.messages, "timeline_points")].sort(),
			[...newerPointIds, ...olderPointIds].sort(),
		);
		assert.deepEqual(
			[...recordIds(fresh.messages, "timeline_segments")].sort(),
			[...newerSegmentIds, ...olderSegmentIds].sort(),
		);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});
