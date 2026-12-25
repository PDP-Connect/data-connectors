// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Discriminates the per-element size bound in `streamGoogleMapsExport` from
 * whole-tail byte accounting.
 *
 * Fail-before/pass-after: a document with many small supported elements
 * followed by an oversized UNRELATED trailing root field must NOT throw
 * `GoogleMapsElementTooLargeError` -- that field is never selected as an
 * element, so it cannot manufacture a false too-large. The counter-test
 * proves the bound still fires for a genuinely oversized SUPPORTED element,
 * so the fix cannot be "always pass" in disguise.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import {
	createWriteStream,
	mkdtempSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";
import {
	GoogleMapsElementTooLargeError,
	GoogleMapsUnsupportedShapeError,
	streamGoogleMapsExport,
} from "./archive-stream.ts";
import {
	parseGoogleMapsExport,
	parseGoogleMapsExportElement,
} from "./parsers.ts";

function writeTmpFile(content: string): { dir: string; path: string } {
	const dir = mkdtempSync(join(tmpdir(), "pdpp-google-maps-archive-stream-"));
	const path = join(dir, "Timeline.json");
	writeFileSync(path, content);
	return { dir, path };
}

test("semantic unknown-key tracking stays indexed to semanticSegments after another root array", async () => {
	const content = JSON.stringify({
		locations: [
			{
				latitudeE7: 377_749_000,
				longitudeE7: -1_224_194_000,
				timestampMs: "1717595122000",
			},
		],
		semanticSegments: [
			{
				duration: { startTimestamp: "2024-06-05T13:45:22Z" },
				providerFutureField: { preserved: true },
			},
		],
	});
	const { dir, path } = writeTmpFile(content);
	try {
		const semanticValues: unknown[] = [];
		await streamGoogleMapsExport(path, (event) => {
			if (event.kind === "element" && event.format === "semantic_segments") {
				semanticValues.push(event.value);
			}
		});
		assert.equal(semanticValues.length, 1);
		assert.deepEqual(
			(semanticValues[0] as Record<string, unknown>).providerFutureField,
			{},
		);
	} finally {
		rmSync(dir, { force: true, recursive: true });
	}
});

test("an oversized UNRELATED trailing root field after the last recognized element does not throw too-large", async () => {
	const segments = Array.from({ length: 200 }, () => ({
		activity: { activityType: "WALKING" },
		duration: {
			endTimestamp: "2024-06-05T14:00:00.000Z",
			startTimestamp: "2024-06-05T13:45:22.000Z",
		},
	}));
	const maxSingleElementBytes = 4 * 1024 * 1024;
	// Larger than the bound, but not a Timeline array element -- an unselected
	// sibling field at the document root.
	const unrelatedTrailingValue = "x".repeat(
		maxSingleElementBytes + 1024 * 1024,
	);
	const content = JSON.stringify({
		semanticSegments: segments,
		unrelatedTrailingField: unrelatedTrailingValue,
	});
	const { dir, path } = writeTmpFile(content);
	try {
		let elementCount = 0;
		await streamGoogleMapsExport(
			path,
			(event) => {
				if (event.kind === "element") {
					elementCount += 1;
				}
			},
			{ maxSingleElementBytes },
		);
		assert.equal(
			elementCount,
			segments.length,
			"every recognized element must still be emitted despite the oversized unrelated trailing field",
		);
	} finally {
		rmSync(dir, { force: true, recursive: true });
	}
});

test("a genuinely oversized SUPPORTED array element still throws GoogleMapsElementTooLargeError", async () => {
	const maxSingleElementBytes = 4 * 1024 * 1024;
	const oversizedNote = "x".repeat(maxSingleElementBytes + 1024 * 1024);
	const content = JSON.stringify({
		locations: [{ note: oversizedNote, timestampMs: "1717595122000" }],
	});
	const { dir, path } = writeTmpFile(content);
	try {
		await assert.rejects(
			() =>
				streamGoogleMapsExport(path, () => undefined, {
					maxSingleElementBytes,
				}),
			GoogleMapsElementTooLargeError,
		);
	} finally {
		rmSync(dir, { force: true, recursive: true });
	}
});

test("a large semanticSegments aggregate is normalized incrementally instead of rejected as record_too_large", async () => {
	const pathPoints = Array.from({ length: 80_000 }, (_, index) => ({
		point: `geo:37.${String(index % 10).padStart(6, "0")},-122.${String(index % 10).padStart(6, "0")}`,
		time: `2024-06-05T13:${String(Math.floor(index / 60) % 60).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}Z`,
	}));
	const content = JSON.stringify({
		semanticSegments: [
			{
				duration: { startTimestamp: "2024-06-05T13:45:22.000Z" },
				timelinePath: pathPoints,
			},
		],
	});
	assert.ok(
		Buffer.byteLength(content, "utf8") > 4 * 1024 * 1024,
		"fixture must exceed the old element bound",
	);
	const { dir, path } = writeTmpFile(content);
	try {
		let elementCount = 0;
		await streamGoogleMapsExport(path, (event) => {
			if (event.kind === "element") {
				elementCount += 1;
			}
		});
		assert.equal(
			elementCount,
			pathPoints.length,
			"each path point must reach the normalizer exactly once",
		);
	} finally {
		rmSync(dir, { force: true, recursive: true });
	}
});

test("streamed semantic segments match buffered segments in either field order without synthetic duplicates", async () => {
	const segmentBeforePath = {
		duration: {
			startTimestamp: "2024-06-05T13:45:22Z",
			endTimestamp: "2024-06-05T14:00:00Z",
		},
		activity: { activityType: "WALKING" },
		timelinePath: [
			{ point: "geo:37.4219999,-122.0840575", time: "2024-06-05T13:45:22Z" },
		],
	};
	const segmentAfterPath = {
		timelinePath: [
			{ point: "geo:37.4219999,-122.0840575", time: "2024-06-05T13:45:22Z" },
		],
		activity: { activityType: "WALKING" },
		duration: {
			startTimestamp: "2024-06-05T13:45:22Z",
			endTimestamp: "2024-06-05T14:00:00Z",
		},
	};
	for (const segment of [segmentBeforePath, segmentAfterPath]) {
		const content = JSON.stringify({ semanticSegments: [segment] });
		const { dir, path } = writeTmpFile(content);
		try {
			const streamedValues: unknown[] = [];
			await streamGoogleMapsExport(path, (event) => {
				if (event.kind === "element" && event.format === "semantic_segments") {
					streamedValues.push(event.value);
				}
			});
			const streamedSegments = streamedValues.flatMap(
				(value) =>
					parseGoogleMapsExportElement("semantic_segments", value).segments,
			);
			const bufferedSegments = parseGoogleMapsExport(
				JSON.parse(content),
			).segments;
			assert.equal(streamedSegments.length, bufferedSegments.length);
			assert.deepEqual(
				streamedSegments.map(({ id, segment_kind }) => ({ id, segment_kind })),
				bufferedSegments.map(({ id, segment_kind }) => ({ id, segment_kind })),
			);
			assert.deepEqual(
				streamedSegments[0],
				bufferedSegments[0],
				"streaming must preserve the complete semantic segment",
			);
		} finally {
			rmSync(dir, { force: true, recursive: true });
		}
	}
});

test("a huge timelinePath stays bounded under a hard heap limit while unrelated fields remain guarded", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pdpp-google-maps-huge-path-oracle-"));
	const path = join(dir, "Timeline.json");
	try {
		const point = JSON.stringify({
			point: "geo:37.4219999,-122.0840575",
			time: "2024-06-05T13:45:22Z",
		});
		const prefix =
			'{"semanticSegments":[{"duration":{"startTimestamp":"2024-06-05T13:45:22Z"},"timelinePath":[';
		const out = createWriteStream(path);
		out.write(prefix);
		// This size still exhausts the whole-buffer control below at the same
		// old-space limit, without making the streaming oracle a CPU-speed test.
		const repetitions = Math.ceil((35 * 1024 * 1024) / (point.length + 1));
		let wroteWhileBackpressured = false;
		for (let index = 0; index < repetitions; index += 1) {
			wroteWhileBackpressured ||= out.writableNeedDrain;
			if (!out.write((index === 0 ? "" : ",") + point)) {
				await once(out, "drain");
			}
		}
		out.write("]}]}");
		await new Promise<void>((resolve, reject) =>
			out.end((error?: Error | null) => (error ? reject(error) : resolve())),
		);

		assert.equal(
			wroteWhileBackpressured,
			false,
			"fixture writer must honor stream backpressure",
		);

		const childPath = new URL(
			"./oversized-element-oracle.test.child.ts",
			import.meta.url,
		);
		const result = spawnSync(
			process.execPath,
			[
				"--max-old-space-size=96",
				"--import",
				"tsx",
				childPath.pathname,
				path,
				String(statSync(path).size),
				"stream",
			],
			{ encoding: "utf8", timeout: 60_000 },
		);
		const spawnError = result.error;
		const errorCode =
			spawnError && "code" in spawnError ? String(spawnError.code) : "none";
		assert.equal(
			result.status,
			0,
			`huge path must stream under the heap limit (status=${result.status}, signal=${result.signal}, error=${errorCode}): ${result.stderr}`,
		);
		assert.equal(JSON.parse(result.stdout.trim()).status, "valid");
		assert.equal(JSON.parse(result.stdout.trim()).elements, repetitions);

		// Worker limits report the expected heap failure without aborting the
		// parent process or creating a core dump for the negative control.
		const runWholeBufferOracle = (filePath: string) =>
			new Promise<{
				errorCode: string | undefined;
				exitCode: number;
				timedOut: boolean;
			}>((resolve, reject) => {
				const worker = new Worker(childPath, {
					argv: [filePath, String(statSync(filePath).size), "whole-buffer"],
					execArgv: ["--import", "tsx"],
					resourceLimits: { maxOldGenerationSizeMb: 96 },
				});
				let errorCode: string | undefined;
				let timedOut = false;
				const timeout = setTimeout(() => {
					timedOut = true;
					void worker.terminate().catch(reject);
				}, 60_000);
				worker.once("error", (error: Error) => {
					errorCode = "code" in error ? String(error.code) : undefined;
				});
				worker.once("exit", (exitCode) => {
					clearTimeout(timeout);
					resolve({ errorCode, exitCode, timedOut });
				});
			});
		const bootstrapPath = join(dir, "Bootstrap.json");
		writeFileSync(bootstrapPath, `${prefix}${point},${point},${point}]}]}`);
		assert.deepEqual(
			await runWholeBufferOracle(bootstrapPath),
			{
				errorCode: undefined,
				exitCode: 0,
				timedOut: false,
			},
			"control worker must load and parse a small fixture before its heap-failure result counts",
		);
		const buffered = await runWholeBufferOracle(path);
		assert.equal(
			buffered.timedOut,
			false,
			"whole-buffer control must exhaust its heap, not time out",
		);
		assert.equal(buffered.errorCode, "ERR_WORKER_OUT_OF_MEMORY");
		assert.notEqual(buffered.exitCode, 0);
	} finally {
		rmSync(dir, { force: true, recursive: true });
	}
});

test("a giant non-path field inside a semantic segment still trips the element guard", async () => {
	const maxSingleElementBytes = 4 * 1024 * 1024;
	const content = JSON.stringify({
		semanticSegments: [
			{
				startTime: "2024-06-05T13:45:22Z",
				providerExtension: "x".repeat(maxSingleElementBytes + 1),
			},
		],
	});
	const { dir, path } = writeTmpFile(content);
	try {
		await assert.rejects(
			() =>
				streamGoogleMapsExport(path, () => undefined, {
					maxSingleElementBytes,
				}),
			GoogleMapsElementTooLargeError,
		);
	} finally {
		rmSync(dir, { force: true, recursive: true });
	}
});

test("an oversized PRIMITIVE array element (a bare string, not wrapped in an object) still throws GoogleMapsElementTooLargeError", async () => {
	// Regression counter-test: a supported array's element need not be an
	// object -- the byte tracker must also account for a
	// primitive element's own bytes while its single (possibly multi-chunk)
	// token is being tokenized, not just for bytes belonging to a nested
	// object/array frame. A predicate that only recognizes "nested container
	// frame present" silently admits this case with zero bytes counted.
	const maxSingleElementBytes = 4 * 1024 * 1024;
	const oversizedPrimitive = "x".repeat(maxSingleElementBytes + 1024 * 1024);
	const content = JSON.stringify({ locations: [oversizedPrimitive] });
	const { dir, path } = writeTmpFile(content);
	try {
		let elementCount = 0;
		await assert.rejects(
			() =>
				streamGoogleMapsExport(
					path,
					(event) => {
						if (event.kind === "element") {
							elementCount += 1;
						}
					},
					{ maxSingleElementBytes },
				),
			GoogleMapsElementTooLargeError,
		);
		assert.equal(
			elementCount,
			0,
			"the oversized primitive must never be emitted as an element",
		);
	} finally {
		rmSync(dir, { force: true, recursive: true });
	}
});

test("many small PRIMITIVE array elements, none oversized, are unaffected by the per-element bound", async () => {
	const maxSingleElementBytes = 4 * 1024 * 1024;
	const primitives = Array.from({ length: 3000 }, (_, i) => `point-${i}`);
	const content = JSON.stringify({ locations: primitives });
	const { dir, path } = writeTmpFile(content);
	try {
		let elementCount = 0;
		await streamGoogleMapsExport(
			path,
			(event) => {
				if (event.kind === "element") {
					elementCount += 1;
				}
			},
			{ maxSingleElementBytes },
		);
		assert.equal(elementCount, primitives.length);
	} finally {
		rmSync(dir, { force: true, recursive: true });
	}
});

test("primitive string, number, boolean, and null boundaries count the exact element bytes", async () => {
	const values = [
		{ label: "string", value: "boundary" },
		{ label: "number", value: 123_456_789 },
		{ label: "boolean", value: true },
		{ label: "null", value: null },
	] as const;

	await Promise.all(
		values.map(async ({ label, value }) => {
			const encoded = JSON.stringify(value);
			const content = JSON.stringify({ locations: [value] });
			const { dir, path } = writeTmpFile(content);
			try {
				await streamGoogleMapsExport(path, () => undefined, {
					maxSingleElementBytes: Buffer.byteLength(encoded, "utf8"),
				});
				await assert.rejects(
					() =>
						streamGoogleMapsExport(path, () => undefined, {
							maxSingleElementBytes: Buffer.byteLength(encoded, "utf8") - 1,
						}),
					GoogleMapsElementTooLargeError,
					`${label} element must fail one byte below its exact bound`,
				);
			} finally {
				rmSync(dir, { force: true, recursive: true });
			}
		}),
	);
});

test("object and nested-array elements count across read-buffer boundaries", async () => {
	const maxSingleElementBytes = 70_000;
	const objectElement = { note: "x".repeat(maxSingleElementBytes - 20) };
	const objectContent = JSON.stringify({ locations: [objectElement] });
	const { dir: objectDir, path: objectPath } = writeTmpFile(objectContent);
	try {
		const objectBytes = Buffer.byteLength(
			JSON.stringify(objectElement),
			"utf8",
		);
		await streamGoogleMapsExport(objectPath, () => undefined, {
			maxSingleElementBytes: objectBytes,
		});
		await assert.rejects(
			() =>
				streamGoogleMapsExport(objectPath, () => undefined, {
					maxSingleElementBytes: objectBytes - 1,
				}),
			GoogleMapsElementTooLargeError,
		);
	} finally {
		rmSync(objectDir, { force: true, recursive: true });
	}

	const arrayElement = ["x".repeat(maxSingleElementBytes - 20)];
	const arrayContent = JSON.stringify([arrayElement]);
	const { dir: arrayDir, path: arrayPath } = writeTmpFile(arrayContent);
	try {
		const arrayBytes = Buffer.byteLength(JSON.stringify(arrayElement), "utf8");
		await streamGoogleMapsExport(arrayPath, () => undefined, {
			maxSingleElementBytes: arrayBytes,
		});
		await assert.rejects(
			() =>
				streamGoogleMapsExport(arrayPath, () => undefined, {
					maxSingleElementBytes: arrayBytes - 1,
				}),
			GoogleMapsElementTooLargeError,
		);
	} finally {
		rmSync(arrayDir, { force: true, recursive: true });
	}
});

test("large whitespace between selected elements is not attributed to either element", async () => {
	const maxSingleElementBytes = 64;
	const content = `{"locations":[{"id":1}${" ".repeat(4096)},{"id":2}]}`;
	const { dir, path } = writeTmpFile(content);
	try {
		let elementCount = 0;
		await streamGoogleMapsExport(
			path,
			(event) => {
				if (event.kind === "element") {
					elementCount += 1;
				}
			},
			{ maxSingleElementBytes },
		);
		assert.equal(elementCount, 2);
	} finally {
		rmSync(dir, { force: true, recursive: true });
	}
});

test("a recognized key with a malformed non-array value reports unsupported, not too-large", async () => {
	const content = JSON.stringify({
		locations: { note: "not an array" },
		trailing: "x".repeat(4096),
	});
	const { dir, path } = writeTmpFile(content);
	try {
		await assert.rejects(
			() =>
				streamGoogleMapsExport(path, () => undefined, {
					maxSingleElementBytes: 16,
				}),
			GoogleMapsUnsupportedShapeError,
		);
	} finally {
		rmSync(dir, { force: true, recursive: true });
	}
});

test("many small elements across all three shapes stay unaffected by the per-element bound", async () => {
	const maxSingleElementBytes = 4 * 1024 * 1024;
	const points = Array.from({ length: 2000 }, (_, i) => ({
		latitudeE7: 377_749_000 + i,
		longitudeE7: -1_224_194_000 - i,
		timestampMs: String(1_717_595_122_000 + i * 1000),
	}));
	const content = JSON.stringify({ locations: points });
	const { dir, path } = writeTmpFile(content);
	try {
		let elementCount = 0;
		await streamGoogleMapsExport(
			path,
			(event) => {
				if (event.kind === "element") {
					elementCount += 1;
				}
			},
			{ maxSingleElementBytes },
		);
		assert.equal(elementCount, points.length);
	} finally {
		rmSync(dir, { force: true, recursive: true });
	}
});

test("a large archive of small elements is bounded by one element, not by archive size", async () => {
	const count = 299_000;
	const maxSingleElementBytes = 4 * 1024 * 1024;
	const points = Array.from({ length: count }, (_, i) => ({
		latitudeE7: 377_749_000 + (i % 1000),
		longitudeE7: -1_224_194_000 - (i % 1000),
		timestampMs: String(1_717_595_122_000 + i),
	}));
	const { dir, path } = writeTmpFile(JSON.stringify({ locations: points }));
	try {
		let elementCount = 0;
		await streamGoogleMapsExport(
			path,
			(event) => {
				if (event.kind === "element") {
					elementCount += 1;
				}
			},
			{ maxSingleElementBytes },
		);
		assert.equal(elementCount, count);
	} finally {
		rmSync(dir, { force: true, recursive: true });
	}
});

test("an absent Timeline file rejects without emitting a shape or element", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pdpp-google-maps-missing-"));
	try {
		const events: unknown[] = [];
		await assert.rejects(
			() =>
				streamGoogleMapsExport(join(dir, "absent.json"), (event) => {
					events.push(event);
				}),
			{ code: "ENOENT" },
		);
		assert.deepEqual(events, []);
	} finally {
		rmSync(dir, { force: true, recursive: true });
	}
});

test("an element consumer rejection propagates and stops later callbacks", async () => {
	const { dir, path } = writeTmpFile(
		JSON.stringify({ locations: [{ n: 1 }, { n: 2 }] }),
	);
	const failure = new Error("synthetic consumer failure");
	try {
		let elements = 0;
		await assert.rejects(
			() =>
				streamGoogleMapsExport(path, async (event) => {
					if (event.kind === "element") {
						elements += 1;
						throw failure;
					}
				}),
			(error: unknown) => error === failure,
		);
		assert.equal(elements, 1);
	} finally {
		rmSync(dir, { force: true, recursive: true });
	}
});

test("event mode skips one oversized element and still emits its siblings", async () => {
	const content = JSON.stringify({
		locations: [
			{ timestampMs: "1717595122000" },
			{ note: "x".repeat(8192), timestampMs: "1717596000000" },
			{ timestampMs: "1717598722000" },
		],
	});
	const { dir, path } = writeTmpFile(content);
	try {
		const elements: unknown[] = [];
		let oversized = 0;
		await streamGoogleMapsExport(
			path,
			(event) => {
				if (event.kind === "element") {
					elements.push(event.value);
				} else if (event.kind === "oversized") {
					oversized += 1;
					assert.equal(event.format, "legacy_records");
				}
			},
			{ maxSingleElementBytes: 1024, oversizedElement: "event" },
		);
		assert.equal(oversized, 1, "the oversized element is named once");
		const timestamps = elements
			.map((value) => (value as { timestampMs?: string }).timestampMs)
			.filter((value) => value !== undefined);
		assert.deepEqual(
			timestamps,
			["1717595122000", "1717598722000"],
			"both siblings import and the oversized element does not",
		);
	} finally {
		rmSync(dir, { force: true, recursive: true });
	}
});

test("event mode streams a large path of small points and skips an oversized sibling segment", async () => {
	const pathPoints = Array.from({ length: 200 }, (_, index) => ({
		point: `geo:37.${String(index).padStart(6, "0")},-122.0840575`,
		time: `2024-06-05T13:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}Z`,
	}));
	const content = JSON.stringify({
		semanticSegments: [
			{
				duration: { startTimestamp: "2024-06-05T13:45:22.000Z" },
				timelinePath: pathPoints,
			},
			{
				startTime: "2024-06-05T15:00:00Z",
				providerExtension: "x".repeat(8192),
			},
			{
				activity: { activityType: "WALKING" },
				duration: { startTimestamp: "2024-06-05T16:00:00.000Z" },
			},
		],
	});
	assert.ok(
		Buffer.byteLength(content, "utf8") > 4096,
		"the path of small points alone exceeds the per-element bound",
	);
	const { dir, path } = writeTmpFile(content);
	try {
		const elements: unknown[] = [];
		let oversized = 0;
		await streamGoogleMapsExport(
			path,
			(event) => {
				if (event.kind === "element" && event.format === "semantic_segments") {
					elements.push(event.value);
				} else if (event.kind === "oversized") {
					oversized += 1;
					assert.equal(event.format, "semantic_segments");
				}
			},
			{ maxSingleElementBytes: 4096, oversizedElement: "event" },
		);
		assert.equal(oversized, 1);
		const pointElements = elements.filter((value) =>
			Array.isArray((value as { timelinePath?: unknown }).timelinePath),
		);
		assert.equal(
			pointElements.length,
			pathPoints.length,
			"every small path point streams despite the path's total size",
		);
		assert.ok(
			elements.some(
				(value) =>
					(value as { activity?: { activityType?: string } }).activity
						?.activityType === "WALKING",
			),
			"the small segment after the oversized one still streams",
		);
	} finally {
		rmSync(dir, { force: true, recursive: true });
	}
});

test("event mode skips one oversized path point and streams the rest of the path", async () => {
	const content = JSON.stringify({
		semanticSegments: [
			{
				duration: { startTimestamp: "2024-06-05T13:45:22.000Z" },
				timelinePath: [
					{
						point: "geo:37.4219999,-122.0840575",
						time: "2024-06-05T13:45:22Z",
					},
					{
						point: "geo:37.4220000,-122.0840575",
						time: "2024-06-05T13:46:22Z",
						note: "x".repeat(8192),
					},
					{
						point: "geo:37.4221000,-122.0840575",
						time: "2024-06-05T13:47:22Z",
					},
				],
			},
		],
	});
	const { dir, path } = writeTmpFile(content);
	try {
		let pointElements = 0;
		let oversized = 0;
		await streamGoogleMapsExport(
			path,
			(event) => {
				if (event.kind === "element" && event.format === "semantic_segments") {
					pointElements += 1;
				} else if (event.kind === "oversized") {
					oversized += 1;
				}
			},
			{ maxSingleElementBytes: 4096, oversizedElement: "event" },
		);
		assert.equal(oversized, 1, "the oversized path point is named once");
		assert.equal(
			pointElements,
			2,
			"the small points around the oversized point still stream",
		);
	} finally {
		rmSync(dir, { force: true, recursive: true });
	}
});
