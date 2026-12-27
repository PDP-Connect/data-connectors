// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Artifact reconciliation for the Google Maps one-time import.
 *
 * The anchor for this connector is the ARTIFACT, not the account. The
 * denominator is every element the parser produced from the uploaded file;
 * the numerator is only what this run could key, dedupe and ingest. An element
 * the artifact held but the run could not account for (no usable id /
 * timestamp) must stay in the denominator, so the stream reads `partial`.
 *
 * Before this was bound, such an element was dropped by a bare `continue`:
 * a 3-element artifact reported `considered: 2, covered: 2` with zero skips —
 * a fabricated denominator computed from the same survivors it claimed to
 * verify. These tests pin the drop into view.
 *
 * SCOPE LIMIT, stated plainly: a fully-reconciled artifact proves only that
 * this run ingested everything the FILE contained. It says nothing about
 * whether Google chose to export everything the provider holds. There is no
 * provider-side assertion available for a file drop, and none is invented here.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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

const ENTRYPOINT = connectorEntrypoint("google_maps");

async function runImport(
	importRoot: string,
	streams: readonly string[] = ["timeline_points"],
	state: Record<string, unknown> = {},
	since?: string,
): Promise<EmittedMessage[]> {
	return (await runImportWithStderr(importRoot, streams, state, since))
		.messages;
}

const progressTexts = (messages: readonly EmittedMessage[]): string[] =>
	messages.flatMap((m) => (m.type === "PROGRESS" ? [m.message] : []));

const recordCount = (
	messages: readonly EmittedMessage[],
	stream: string,
): number =>
	messages.filter((m) => m.type === "RECORD" && m.stream === stream).length;

/**
 * What the DataConnect server keeps of a run's STATE: nothing of a stream that
 * sent a skip without `continuation`. Counts alone never hold a STATE back.
 */
function savedByServer(
	messages: readonly EmittedMessage[],
): Record<string, unknown> {
	const dropped = new Set(
		messages.flatMap((m) =>
			m.type === "SKIP_RESULT" && !("continuation" in m) ? [m.stream] : [],
		),
	);
	return Object.fromEntries(
		messages.flatMap((m) =>
			m.type === "STATE" && !dropped.has(m.stream)
				? [[m.stream, m.cursor]]
				: [],
		),
	);
}

async function runImportWithStderr(
	importRoot: string,
	streams: readonly string[] = ["timeline_points"],
	state: Record<string, unknown> = {},
	since?: string,
): Promise<{ messages: EmittedMessage[]; stderr: string }> {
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
			scope: {
				streams: streams.map((name) => ({
					name,
					...(since ? { time_range: { since } } : {}),
				})),
			},
			state,
			type: "START",
		},
	});
	return { messages: result.messages, stderr: result.stderr };
}

/**
 * The stream's single coverage verdict.
 *
 * Asserting there is EXACTLY one is load-bearing, not defensive tidiness. A
 * missing early-return lets the drop-aware declaration be followed by a
 * `buildFullScanCoverageMessage` fallback, so the stream emits an honest
 * `2/1` and then a fabricated `1/1`. Taking the first match would call that
 * mutant a pass; a consumer reading the last one would call it `complete`.
 * A stream must state its coverage once.
 */
function coverageFor(
	messages: readonly EmittedMessage[],
	stream: string,
): Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> {
	const all = messages.filter(
		(
			message,
		): message is Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> =>
			message.type === "DETAIL_COVERAGE" && message.stream === stream,
	);
	assert.equal(
		all.length,
		1,
		`expected exactly one ${stream} DETAIL_COVERAGE, got ${String(all.length)}`,
	);
	return all[0] as Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }>;
}

test("buffered parser orders invented points and coalesces repeated records", async () => {
	const { parseGoogleMapsExport } = await import("./parsers.ts");
	const old = { latitudeE7: 1, longitudeE7: 2, timestampMs: "1000" };
	const next = { ...old, timestampMs: "2000" };
	const result = parseGoogleMapsExport({ locations: [next, old, { ...old }] });
	assert.deepEqual(
		result.points.map((point) => point.timestamp),
		["1970-01-01T00:00:01.000Z", "1970-01-01T00:00:02.000Z"],
	);
});

test("streamed element parser does not turn the legacy unset time into a point", async () => {
	const { parseGoogleMapsExportElement } = await import("./parsers.ts");
	const result = parseGoogleMapsExportElement("legacy_records", {
		latitudeE7: 1,
		longitudeE7: 2,
		timestampMs: "0",
	});
	assert.deepEqual(result, { points: [], segments: [] });
});

test("a point element with no timestamp stays in the denominator as considered-but-not-covered", async () => {
	const importRoot = await mkdtemp(
		join(tmpdir(), "pdpp-gm-unaccounted-point-"),
	);
	try {
		// Three location elements. The middle one carries no `timestampMs`, so it
		// can never be keyed — but the artifact did contain it.
		await writeFile(
			join(importRoot, "Records.json"),
			JSON.stringify({
				locations: [
					{
						timestampMs: "1717595122000",
						latitudeE7: 377_749_000,
						longitudeE7: -1_224_194_000,
						accuracy: 12.4,
					},
					{
						latitudeE7: 377_800_000,
						longitudeE7: -1_224_100_000,
						accuracy: 9.1,
					},
					{
						timestampMs: "1717598722000",
						latitudeE7: 377_800_000,
						longitudeE7: -1_224_100_000,
						accuracy: 9.1,
					},
				],
			}),
		);
		const messages = await runImport(importRoot);

		const emitted = messages.filter(
			(m) => m.type === "RECORD" && m.stream === "timeline_points",
		).length;
		assert.equal(emitted, 2, "only the two keyable points can be ingested");

		const coverage = coverageFor(messages, "timeline_points");
		// The load-bearing assertion: the artifact held 3 elements, so 3 is the
		// denominator. A regression that drops the element silently reports 2/2.
		assert.equal(
			coverage.considered,
			3,
			"the artifact's third element must remain in the denominator",
		);
		assert.equal(
			coverage.covered,
			2,
			"only accounted-for elements may be claimed as covered",
		);
		assert.ok(
			coverage.covered < coverage.considered,
			"an unaccounted element must read partial, never complete",
		);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("one entry without a time or place doesn't make the next import send everything again", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-gm-unusable-entry-"));
	const both = ["timeline_points", "timeline_segments"];
	try {
		const usable = {
			timestampMs: "1717595122000",
			latitudeE7: 377_749_000,
			longitudeE7: -1_224_194_000,
		};
		await writeFile(
			join(importRoot, "Records.json"),
			JSON.stringify({
				locations: [
					usable,
					{ latitudeE7: 377_800_000, longitudeE7: -1_224_100_000 },
					{ timestampMs: "1717598722000" },
				],
			}),
		);
		await writeFile(
			join(importRoot, "Timeline.json"),
			JSON.stringify({
				semanticSegments: [
					{
						activity: { activityType: "WALKING" },
						duration: { startTimestamp: "2024-06-05T13:45:22.000Z" },
					},
					{ activity: { activityType: "CYCLING" } },
				],
			}),
		);
		const first = await runImport(importRoot, both);
		assert.equal(recordCount(first, "timeline_points"), 1);
		assert.equal(recordCount(first, "timeline_segments"), 1);
		assertUserFacingProgress(first);
		const texts = progressTexts(first);
		assert.ok(
			texts.includes(
				"2 of 3 location points have no usable time or place and were left out",
			),
			String(texts),
		);
		assert.ok(
			texts.includes(
				"1 of 2 visits and trips have no usable start time and were left out",
			),
			String(texts),
		);

		const second = await runImport(importRoot, both, savedByServer(first));
		assert.equal(recordCount(second, "timeline_points"), 0);
		assert.equal(recordCount(second, "timeline_segments"), 0);
		assert.equal(coverageFor(second, "timeline_points").considered, 3);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("removing the start date brings in the older records of a file that is already imported", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-gm-start-date-"));
	const both = ["timeline_points", "timeline_segments"];
	const years = ["2018", "2020", "2024"];
	try {
		await writeFile(
			join(importRoot, "Records.json"),
			JSON.stringify({
				locations: years.map((year) => ({
					timestamp: `${year}-06-05T13:00:00.000Z`,
					latitudeE7: 377_749_000,
					longitudeE7: -1_224_194_000,
				})),
			}),
		);
		await writeFile(
			join(importRoot, "Timeline.json"),
			JSON.stringify({
				semanticSegments: years.map((year) => ({
					activity: { activityType: "WALKING" },
					duration: { startTimestamp: `${year}-06-05T13:00:00.000Z` },
				})),
			}),
		);
		const since = "2023-01-01T00:00:00.000Z";
		const limited = await runImport(importRoot, both, {}, since);
		const limitedAgain = await runImport(
			importRoot,
			both,
			savedByServer(limited),
			since,
		);
		const all = await runImport(importRoot, both, savedByServer(limitedAgain));
		const allAgain = await runImport(importRoot, both, savedByServer(all));
		for (const stream of both) {
			assert.deepEqual(
				[limited, limitedAgain, all, allAgain].map((run) =>
					recordCount(run, stream),
				),
				[1, 0, 3, 0],
				stream,
			);
		}
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("a shorter export never claims to be the whole history", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-gm-shorter-export-"));
	const both = ["timeline_points", "timeline_segments"];
	const visit = (month: string) => ({
		startTime: `2024-${month}-05T13:00:00Z`,
		endTime: `2024-${month}-05T14:00:00Z`,
		visit: {
			topCandidate: {
				placeId: "synthetic-place",
				placeLocation: { latLng: "37.7749°, -122.4194°" },
			},
		},
	});
	const writeExport = (months: string[]) =>
		writeFile(
			join(importRoot, "Timeline.json"),
			JSON.stringify({ semanticSegments: months.map(visit) }),
		);
	try {
		await writeExport(["01", "02", "03"]);
		const first = await runImport(importRoot, both);
		assert.equal(recordCount(first, "timeline_segments"), 3);

		// Google Maps has deleted the older months; the person exports again.
		await writeExport(["03", "04"]);
		const second = await runImport(importRoot, both, savedByServer(first));
		assert.equal(recordCount(second, "timeline_segments"), 2);
		for (const messages of [first, second]) {
			for (const stream of both) {
				assert.equal(
					"whole_stream" in coverageFor(messages, stream),
					false,
					`${stream} must not let the host replace what it stored`,
				);
			}
		}
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("the later recorded export wins for co-present visits, regardless of file name", async () => {
	const root = await mkdtemp(join(tmpdir(), "pdpp-gm-export-order-"));
	const visit = (month: string, probability: number) => ({
		startTime: `2024-${month}-05T13:00:00Z`,
		endTime: `2024-${month}-05T14:00:00Z`,
		visit: {
			topCandidate: {
				placeId: "fictional-place",
				probability,
				placeLocation: { latLng: "1°, 2°" },
			},
		},
	});
	try {
		await mkdir(join(root, "a"));
		await mkdir(join(root, "z"));
		await writeFile(
			join(root, "a", "Timeline.json"),
			JSON.stringify({
				semanticSegments: [visit("01", 0.2), visit("02", 0.5)],
			}),
		);
		await writeFile(
			join(root, "z", "Timeline.json"),
			JSON.stringify({
				semanticSegments: [
					visit("01", 0.8),
					visit("03", 0.5),
					{ activity: {} },
				],
			}),
		);
		const messages = await runImport(root, ["timeline_segments"]);
		const overlap = messages.flatMap((m) =>
			m.type === "RECORD" &&
			m.stream === "timeline_segments" &&
			m.data.start_time === "2024-01-05T13:00:00.000Z"
				? [m.data.probability]
				: [],
		);
		assert.deepEqual(overlap, [0.8]);
		assert.equal(recordCount(messages, "timeline_segments"), 3);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("an equal-age later imported export replaces a co-present visit once, independent of path order", async () => {
	const root = await mkdtemp(join(tmpdir(), "pdpp-gm-export-equal-"));
	const exportBody = (probability: number) =>
		JSON.stringify({
			semanticSegments: [
				{
					startTime: "2024-01-05T13:00:00Z",
					endTime: "2024-01-05T14:00:00Z",
					visit: {
						topCandidate: {
							placeId: "fictional-place",
							probability,
							placeLocation: { latLng: "1°, 2°" },
						},
					},
				},
			],
		});
	try {
		await mkdir(join(root, "z"));
		await writeFile(join(root, "z", "Timeline.json"), exportBody(0.8));
		const first = await runImport(root, ["timeline_segments"]);
		assert.equal(recordCount(first, "timeline_segments"), 1);
		await mkdir(join(root, "a"));
		await writeFile(join(root, "a", "Timeline.json"), exportBody(0.2));
		const second = await runImport(
			root,
			["timeline_segments"],
			savedByServer(first),
		);
		assert.equal(recordCount(second, "timeline_segments"), 1);
		assert.deepEqual(
			second.flatMap((m) => (m.type === "RECORD" ? [m.data.probability] : [])),
			[0.2],
		);
		// Same two content hashes, opposite path order.
		await writeFile(join(root, "a", "Timeline.json"), exportBody(0.8));
		await writeFile(join(root, "z", "Timeline.json"), exportBody(0.2));
		const third = await runImport(
			root,
			["timeline_segments"],
			savedByServer(second),
		);
		assert.equal(recordCount(third, "timeline_segments"), 0);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("Takeout's monthly files are named as left out", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-gm-monthly-"));
	try {
		const year = join(importRoot, "Semantic Location History", "2023");
		await mkdir(year, { recursive: true });
		await Promise.all(
			["2023_JANUARY.json", "2023_FEBRUARY.json"].map((name) =>
				writeFile(join(year, name), JSON.stringify({ timelineObjects: [] })),
			),
		);
		const messages = await runImport(importRoot);
		assertUserFacingProgress(messages);
		assert.ok(
			progressTexts(messages).includes(
				"Monthly Timeline files from Google Takeout, named like 2023_JANUARY, can't be imported yet. Files left out: 2",
			),
			String(progressTexts(messages)),
		);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("a segment element with no start time stays in the denominator", async () => {
	const importRoot = await mkdtemp(
		join(tmpdir(), "pdpp-gm-unaccounted-segment-"),
	);
	try {
		// Two semantic segments; the second has no duration/startTimestamp at all,
		// so no `start_time` can be derived and the element cannot be keyed.
		await writeFile(
			join(importRoot, "Timeline.json"),
			JSON.stringify({
				semanticSegments: [
					{
						activity: { activityType: "WALKING" },
						duration: { startTimestamp: "2024-06-05T13:45:22.000Z" },
					},
					{ activity: { activityType: "CYCLING" } },
				],
			}),
		);
		const messages = await runImport(importRoot, ["timeline_segments"]);

		const coverage = coverageFor(messages, "timeline_segments");
		assert.equal(
			coverage.considered,
			2,
			"both artifact elements are in the denominator",
		);
		assert.equal(coverage.covered, 1, "only the keyable segment is covered");
		assert.ok(
			progressTexts(messages).some((text) => text.startsWith("1 of 2 visits")),
			"the dropped segment must be visible",
		);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("a fully accountable artifact still reconciles as complete on both streams", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-gm-fully-accounted-"));
	try {
		await writeFile(
			join(importRoot, "Records.json"),
			JSON.stringify({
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
			}),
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
		const messages = await runImport(importRoot, [
			"timeline_points",
			"timeline_segments",
		]);

		// No drop => no report of one, and the reconciliation reads complete. This guards the
		// opposite failure: a guard that counts every element as unaccounted would
		// make every clean import read a false `partial`.
		assert.equal(
			progressTexts(messages).some((text) => text.endsWith("were left out")),
			false,
			"a clean artifact must not report an unaccounted element",
		);
		const points = coverageFor(messages, "timeline_points");
		assert.equal(points.considered, 2);
		assert.equal(points.covered, 2);
		const segments = coverageFor(messages, "timeline_segments");
		assert.equal(segments.considered, 1);
		assert.equal(segments.covered, 1);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("progress is plain English and the old phase/pass detail moves to diagnostic lines", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-gm-plain-progress-"));
	try {
		await writeFile(
			join(importRoot, "Records.json"),
			JSON.stringify({
				locations: [
					{
						timestampMs: "1717595122000",
						latitudeE7: 377_749_000,
						longitudeE7: -1_224_194_000,
						accuracy: 12.4,
					},
				],
			}),
		);
		await writeFile(
			join(importRoot, "Timeline.json"),
			JSON.stringify({
				semanticSegments: [
					{
						startTime: "2024-06-05T13:00:00Z",
						endTime: "2024-06-05T14:00:00Z",
						timelineMemory: {
							trip: { destinations: [{ identifier: "places/ChIJ-test" }] },
						},
					},
				],
			}),
		);
		const { messages, stderr } = await runImportWithStderr(importRoot, [
			"timeline_points",
			"timeline_segments",
		]);

		assertUserFacingProgress(messages);
		const texts = messages.flatMap((m) =>
			m.type === "PROGRESS" ? [m.message] : [],
		);
		assert.ok(
			texts.includes("Found 2 Google Maps files to read"),
			String(texts),
		);
		assert.ok(texts.includes("Importing location points"));
		assert.ok(texts.includes("Importing timeline segments"));
		assert.ok(texts.includes("Reading file 1 of 2"));
		assert.ok(
			texts.includes(
				"Some timeline entries have a type we do not fully understand yet",
			),
		);
		assert.equal(
			texts.some((t) => t.includes("phase=")),
			false,
			"no phase=/pass= text in PROGRESS",
		);

		assert.match(
			stderr,
			/\[google_maps-diagnostic\] source_files_indexed \{"phase":"index","pass":"index","source_files":2\}/,
		);
		assert.match(
			stderr,
			/\[google_maps-diagnostic\] points_emit_started \{"phase":"emit","pass":"emit","stream":"timeline_points","total_items":"streaming"\}/,
		);
		assert.match(
			stderr,
			/\[google_maps-diagnostic\] source_file_parse \{"phase":"parse","pass":"parse","source_file":"2\/2"\}/,
		);
		assert.match(
			stderr,
			/\[google_maps-diagnostic\] unrecognized_segments \{"phase":"emit","pass":"emit","stream":"timeline_segments","unrecognized_segments":1,"unrecognized_kinds":"timelineMemory"\}/,
		);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("a damaged sibling does not reverse the priority of two readable timeline exports", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pdpp-gm-bad-sibling-order-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const visit = (month: string, probability: number) => ({
		startTime: `2024-${month}-05T13:00:00Z`,
		endTime: `2024-${month}-05T14:00:00Z`,
		visit: {
			topCandidate: {
				placeId: "fictional-place",
				probability,
				placeLocation: { latLng: "1°, 2°" },
			},
		},
	});
	const newer = JSON.stringify({
		semanticSegments: [visit("01", 0.8), visit("03", 0.5)],
	});
	const hash = (s: string) =>
		createHash("sha256").update("2").update(s).digest("hex");
	// A harmless whitespace suffix makes the older export the stable hash-order winner when age is accidentally ignored.
	let older = JSON.stringify({
		semanticSegments: [visit("01", 0.2), visit("02", 0.5)],
	});
	while (hash(older) > hash(newer)) older += " ";
	await Promise.all(
		["old", "new", "cut"].map((folder) => mkdir(join(root, folder))),
	);
	await writeFile(join(root, "old", "Timeline.json"), older);
	await writeFile(join(root, "new", "Timeline.json"), newer);
	const overlap = (messages: EmittedMessage[]) =>
		messages.flatMap((m) =>
			m.type === "RECORD" &&
			m.stream === "timeline_segments" &&
			m.data.start_time === "2024-01-05T13:00:00.000Z"
				? [m.data.probability]
				: [],
		);
	assert.deepEqual(
		overlap(await runImport(root, ["timeline_segments"])),
		[0.8],
	);
	await writeFile(join(root, "cut", "Timeline.json"), '{"semanticSegments":[');
	const partial = await runImport(root, ["timeline_segments"]);
	assert.deepEqual(overlap(partial), [0.8]);
	assert.ok(
		partial.some(
			(m) => m.type === "SKIP_RESULT" && m.reason === "invalid_json",
		),
	);
	assert.ok(
		!partial.some(
			(m) => m.type === "STATE" && m.stream === "timeline_segments",
		),
	);
});
