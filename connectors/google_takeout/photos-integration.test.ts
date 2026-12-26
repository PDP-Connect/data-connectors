// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * End-to-end coverage for the `photos` stream through the real connector
 * protocol subprocess: directory discovery, sidecar matching, content-hash
 * dedup across duplicated album copies, unsupported files, and blob
 * hydration. Complements the pure-function unit tests in schemas.test.ts.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	mkdir,
	mkdtemp,
	rm,
	truncate,
	utimes,
	writeFile,
} from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { assertUserFacingProgress } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import {
	connectorEntrypoint,
	packageRoot as PACKAGE_ROOT,
} from "../../packages/polyfill-connectors/src/connector-paths.ts";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	hostStore,
	storesAtEachStop,
} from "../../packages/polyfill-connectors/src/replace-records-test-helper.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";

const GOOGLE_TAKEOUT_ENTRYPOINT = connectorEntrypoint("google_takeout");

// Bounded fixture bytes: small deterministic buffers, never real photo data.
const TINY_JPEG_A = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const TINY_JPEG_B = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x20]);

function records(
	messages: readonly EmittedMessage[],
	stream: string,
): Record<string, unknown>[] {
	return messages
		.filter(
			(message): message is Extract<EmittedMessage, { type: "RECORD" }> =>
				message.type === "RECORD",
		)
		.filter((message) => message.stream === stream)
		.map((message) => message.data);
}

function skipResults(
	messages: readonly EmittedMessage[],
): Extract<EmittedMessage, { type: "SKIP_RESULT" }>[] {
	return messages.filter(
		(message): message is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
			message.type === "SKIP_RESULT",
	);
}

function progressMessages(
	messages: readonly EmittedMessage[],
	stream: string,
): string[] {
	return messages
		.filter(
			(message): message is Extract<EmittedMessage, { type: "PROGRESS" }> =>
				message.type === "PROGRESS" && message.stream === stream,
		)
		.map((message) => message.message);
}

async function runTakeoutImport(
	importRoot: string,
	streams: readonly string[],
	env: Record<string, string> = {},
	state?: Record<string, unknown>,
	photoScope?: {
		resources?: string[];
		time_range?: { since?: string; until?: string };
	},
	storedGaps = false,
	start: Record<string, unknown> = {},
): Promise<{ messages: EmittedMessage[]; stderr: string }> {
	return await runConnectorProtocolSubprocess({
		cwd: PACKAGE_ROOT,
		entrypoint: GOOGLE_TAKEOUT_ENTRYPOINT,
		env: {
			GOOGLE_TAKEOUT_DIR: importRoot,
			PDPP_BLOB_UPLOAD_TOKEN: "",
			PDPP_RS_URL: "",
			RS_URL: "",
			...env,
		},
		start: {
			...(storedGaps ? { detail_gaps: [] } : {}),
			...start,
			...(state === undefined ? {} : { state }),
			scope: {
				streams: streams.map((name) => ({
					name,
					...(name === "photos" ? photoScope : {}),
				})),
			},
			type: "START",
			protocol_capabilities: ["CONDITIONAL_RECORDS"],
		},
	});
}

async function runPhotosImport(
	importRoot: string,
	env: Record<string, string> = {},
): Promise<{
	messages: EmittedMessage[];
	photos: Record<string, unknown>[];
	stderr: string;
}> {
	const result = await runTakeoutImport(importRoot, ["photos"], env);
	return {
		messages: result.messages,
		stderr: result.stderr,
		photos: records(result.messages, "photos"),
	};
}

function readRequestBody(req: IncomingMessage): Promise<Buffer> {
	const chunks: Buffer[] = [];
	return new Promise((done, reject) => {
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => done(Buffer.concat(chunks)));
		req.on("error", reject);
	});
}

async function withBlobServer<T>(
	handler: (req: IncomingMessage) => Promise<{ body: unknown; status: number }>,
	fn: (baseUrl: string) => Promise<T>,
): Promise<T> {
	const server = createServer((req, res) => {
		handler(req)
			.then(({ body, status }) => {
				res.writeHead(status, { "Content-Type": "application/json" });
				res.end(JSON.stringify(body));
			})
			.catch((err: unknown) => {
				res.writeHead(500, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						error: err instanceof Error ? err.message : "test server error",
					}),
				);
			});
	});
	try {
		await new Promise<void>((done, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", () => done());
		});
		const address = server.address() as AddressInfo;
		return await fn(`http://127.0.0.1:${address.port}`);
	} finally {
		await new Promise<void>((done, reject) => {
			server.close((err) => (err ? reject(err) : done()));
		});
	}
}

/** The same import with a place that takes the files. */
async function runTakeoutImportWithFiles(
	...[root, streams, env, state, scope, storedGaps, start]: Parameters<
		typeof runTakeoutImport
	>
) {
	return await withBlobServer(
		async (req) => {
			const body = await readRequestBody(req);
			const sha256 = createHash("sha256").update(body).digest("hex");
			return {
				body: {
					blob_id: `blob_sha256_${sha256}`,
					mime_type: "image/jpeg",
					object: "blob",
					sha256,
					size_bytes: body.byteLength,
				},
				status: 200,
			};
		},
		async (baseUrl) =>
			await runTakeoutImport(
				root,
				streams,
				{ PDPP_BLOB_UPLOAD_TOKEN: "test-token", PDPP_RS_URL: baseUrl, ...env },
				state,
				scope,
				storedGaps,
				start,
			),
	);
}

test("photos stream discovers files, matches sidecars, and skips unsupported files", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-takeout-photos-"));
	try {
		const photosDir = join(importRoot, "Photos", "Photos from 2024");
		await mkdir(photosDir, { recursive: true });
		await writeFile(join(photosDir, "IMG_0001.jpg"), TINY_JPEG_A);
		await writeFile(
			join(photosDir, "IMG_0001.jpg.json"),
			JSON.stringify({
				title: "Sunset",
				photoTakenTime: { timestamp: "1717600000" },
			}),
		);
		// Edited variant: Google does not emit a separate sidecar for it, so it
		// shares the original's prefix-matched sidecar (community-observed
		// Takeout behavior — see connector-primary-reconcile-0807.md §2).
		await writeFile(join(photosDir, "IMG_0001-edited.jpg"), TINY_JPEG_B);
		// Genuinely sidecar-less file (no other JSON in the directory shares a
		// meaningful prefix with it) — must still produce a record, not an error.
		await writeFile(
			join(photosDir, "zzz_no_sidecar.png"),
			Buffer.from([0x89, 0x50, 0x4e, 0x47]),
		);
		// Unsupported file type alongside real media.
		await writeFile(join(photosDir, "notes.txt"), "not a photo");
		// Per-album metadata.json must not be treated as a media sidecar match target for unrelated files.
		await writeFile(
			join(photosDir, "metadata.json"),
			JSON.stringify({ title: "Photos from 2024" }),
		);

		const { photos, messages, stderr } = await runPhotosImport(importRoot);

		assert.equal(
			photos.length,
			3,
			"IMG_0001.jpg, IMG_0001-edited.jpg, and zzz_no_sidecar.png are all discovered",
		);

		const noSidecar = photos.find((p) => p.filename === "zzz_no_sidecar.png");
		assert.ok(noSidecar);
		assert.equal(noSidecar.title, null, "no matching sidecar; not an error");
		const withMetadata = photos.find((p) => p.filename === "IMG_0001.jpg");
		assert.ok(withMetadata);
		assert.equal(withMetadata.title, "Sunset");
		assert.match(String(withMetadata.content_sha256), /^[0-9a-f]{64}$/);

		const editedVariant = photos.find(
			(p) => p.filename === "IMG_0001-edited.jpg",
		);
		assert.ok(editedVariant);
		// Both files' bytes differ (TINY_JPEG_A vs TINY_JPEG_B), so they remain
		// distinct records even though they share sidecar-derived metadata.
		assert.equal(editedVariant.title, "Sunset");
		assert.notEqual(editedVariant.id, withMetadata.id);

		const progressText = messages
			.filter(
				(m): m is Extract<EmittedMessage, { type: "PROGRESS" }> =>
					m.type === "PROGRESS",
			)
			.map((m) => m.message)
			.join("\n");
		assert.doesNotMatch(progressText, /notes\.txt/);
		assert.match(
			progressMessages(messages, "photos").join("\n"),
			/Found 3 photos in your Takeout export \(1 file not supported\)/,
		);
		assertUserFacingProgress(messages);
		assert.match(
			stderr,
			/\[google_takeout-diagnostic\] coverage \{"items":3,"reason":"collected","status":"collected","stream":"photos","unsupported_files":1\}/,
		);
		assert.match(
			stderr,
			/\[google_takeout-diagnostic\] emit_start \{"stream":"photos","total_items":3,"unsupported_files":1\}/,
		);

		const done = messages.at(-1);
		assert.equal(done?.type, "DONE");
		if (done?.type === "DONE") {
			assert.equal(done.status, "succeeded");
		}
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("iPhone, raw and older video types are imported, and the rest is named with counts", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-takeout-types-"));
	try {
		const photosDir = join(importRoot, "Google Photos", "Photos from 2024");
		await mkdir(photosDir, { recursive: true });
		const imported = [
			"IMG_0001.HEIC",
			"IMG_0002.heif",
			"IMG_0003.dng",
			"IMG_0004.tif",
			"IMG_0005.TIFF",
			"IMG_0006.avif",
			"IMG_0007.mpg",
			"IMG_0008.mpeg",
		];
		const others = [
			"clip one.MP",
			"clip two.mp",
			"notes.txt",
			"no type",
			"private name.private words",
		];
		await Promise.all(
			[...imported, ...others].map((name) =>
				writeFile(join(photosDir, name), name),
			),
		);

		const { messages, photos } = await runPhotosImport(importRoot);

		assert.deepEqual(photos.map(({ filename }) => filename).sort(), imported);
		assert.ok(
			progressMessages(messages, "photos").includes(
				"5 files in your Google Photos export were not imported because their type is not supported: mp (2), other (2), txt (1).",
			),
		);
		assert.doesNotMatch(JSON.stringify(messages), /private/);
		assert.ok(
			messages.some((m) => m.type === "STATE" && m.stream === "photos"),
			"an unsupported file does not hold the import back",
		);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("a cut-off history file is reported as damaged, not as missing", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-takeout-damaged-"));
	try {
		const files: Record<string, string[]> = {
			location_history: ["Location History", "Records.json"],
			search_history: ["My Activity", "Search", "MyActivity.json"],
			youtube_watch_history: [
				"YouTube and YouTube Music",
				"history",
				"watch-history.json",
			],
		};
		await Promise.all(
			Object.values(files).map(async (path) => {
				await mkdir(join(importRoot, ...path.slice(0, -1)), {
					recursive: true,
				});
				await writeFile(join(importRoot, ...path), '[{"title":"Watched an inv');
			}),
		);
		const { messages } = await runTakeoutImport(importRoot, Object.keys(files));
		assert.deepEqual(
			skipResults(messages)
				.map(({ stream, reason, message }) => [stream, reason, message])
				.sort(),
			Object.keys(files).map((stream) => [
				stream,
				"export_file_damaged",
				"This file is damaged or incomplete. Download the export again.",
			]),
		);
		assert.equal(
			messages.some((m) => m.type === "STATE" || m.type === "RECORD"),
			false,
		);
		assert.equal(messages.at(-1)?.type, "DONE");
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("the Takeout folder that Google's zip unpacks to is found inside the import folder", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-takeout-parent-"));
	try {
		const time = "2026-01-15T12:00:00.000Z";
		const write = async (path: string[], value: unknown) => {
			await mkdir(join(importRoot, "Takeout", ...path.slice(0, -1)), {
				recursive: true,
			});
			await writeFile(
				join(importRoot, "Takeout", ...path),
				Buffer.isBuffer(value) ? value : JSON.stringify(value),
			);
		};
		await write(["Location History", "Records.json"], {
			locations: [{ timestamp: time, latitudeE7: 1, longitudeE7: 2 }],
		});
		await write(
			["YouTube and YouTube Music", "history", "watch-history.json"],
			[{ time, title: "Watched an invented video" }],
		);
		await write(
			["My Activity", "Search", "MyActivity.json"],
			[{ time, title: "Searched for example flowers" }],
		);
		await write(["Google Photos", "Trip", "IMG_1.jpg"], TINY_JPEG_A);
		const streams = [
			"location_history",
			"youtube_watch_history",
			"search_history",
			"photos",
		];
		const { messages } = await runTakeoutImport(importRoot, streams);
		assert.deepEqual(
			streams.map((stream) => records(messages, stream).length),
			[1, 1, 1, 1],
		);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("requested missing Takeout stores emit redacted coverage progress", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-takeout-missing-"));
	try {
		const result = await runTakeoutImport(importRoot, [
			"location_history",
			"youtube_watch_history",
			"search_history",
			"photos",
		]);
		const labels: Record<string, string> = {
			location_history: "location history entries",
			photos: "photos",
			search_history: "search history entries",
			youtube_watch_history: "YouTube watch history entries",
		};
		for (const [stream, label] of Object.entries(labels)) {
			assert.deepEqual(progressMessages(result.messages, stream), [
				`No ${label} found in your Takeout export`,
			]);
			assert.match(
				result.stderr,
				new RegExp(
					`\\[google_takeout-diagnostic\\] coverage \\{"items":0,"reason":"records_not_found","status":"missing","stream":"${stream}","unsupported_files":0\\}`,
				),
			);
		}
		assertUserFacingProgress(result.messages);
		assert.equal(skipResults(result.messages).length, 4);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("a malformed location store skips its stream without advancing its cursor or dropping search", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-takeout-malformed-"));
	try {
		const locationDir = join(importRoot, "Location History (Timeline)");
		const searchDir = join(importRoot, "My Activity", "Search");
		await mkdir(locationDir, { recursive: true });
		await mkdir(searchDir, { recursive: true });
		await writeFile(join(locationDir, "Records.json"), '{"locations":[');
		const time = "2026-01-15T12:00:00.000Z";
		await writeFile(
			join(searchDir, "MyActivity.json"),
			JSON.stringify([{ time, title: "Searched for example flowers" }]),
		);

		const { messages } = await runTakeoutImport(importRoot, [
			"location_history",
			"search_history",
		]);

		assert.deepEqual(
			skipResults(messages).map(({ stream, reason }) => [stream, reason]),
			[["location_history", "export_file_damaged"]],
		);
		assert.deepEqual(records(messages, "location_history"), []);
		assert.equal(
			messages.some(
				(m) => m.type === "STATE" && m.stream === "location_history",
			),
			false,
		);
		assert.deepEqual(
			records(messages, "search_history").map(({ query, timestamp }) => [
				query,
				timestamp,
			]),
			[["example flowers", time]],
		);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("an unreadable photo sidecar preserves the photo and uses its file timestamp", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-takeout-bad-sidecar-"));
	try {
		const photosDir = join(importRoot, "Photos");
		await mkdir(photosDir, { recursive: true });
		const photoPath = join(photosDir, "sample.jpg");
		const mtime = new Date("2026-01-15T12:00:00.000Z");
		await writeFile(photoPath, TINY_JPEG_A);
		await utimes(photoPath, mtime, mtime);
		await writeFile(join(photosDir, "sample.jpg.json"), '{"title":');

		const { messages, photos } = await runPhotosImport(importRoot);

		assert.deepEqual(
			skipResults(messages).map(({ reason }) => reason),
			["blob_upload_unavailable"],
		);
		assert.ok(
			progressMessages(messages, "photos").includes(
				"1 photo or video was imported without date taken, place and description, because the file with these details is damaged. Download the export again.",
			),
		);
		assert.equal(photos.length, 1);
		assert.equal(photos[0]?.filename, "sample.jpg");
		assert.equal(photos[0]?.event_time, mtime.toISOString());
		assert.equal(photos[0]?.title, null);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("a photo's event time comes from its sidecar's Unix-seconds timestamp, not the file's mtime", async () => {
	const importRoot = await mkdtemp(
		join(tmpdir(), "pdpp-takeout-sidecar-time-"),
	);
	try {
		const photosDir = join(importRoot, "Photos", "Photos from 2024");
		await mkdir(photosDir, { recursive: true });
		const photoPath = join(photosDir, "IMG_0002.jpg");
		const mtime = new Date("2026-01-15T12:00:00.000Z");
		await writeFile(photoPath, TINY_JPEG_A);
		await utimes(photoPath, mtime, mtime);
		// The keys and value shapes of a real Takeout sidecar: `timestamp` is
		// a string of Unix seconds beside a human-readable `formatted` string.
		await writeFile(
			join(photosDir, "IMG_0002.jpg.supplemental-metadata.json"),
			JSON.stringify({
				title: "IMG_0002.jpg",
				description: "",
				imageViews: "0",
				creationTime: {
					timestamp: "1717700000",
					formatted: "Jun 6, 2024, 6:53:20 PM UTC",
				},
				photoTakenTime: {
					timestamp: "1717600000",
					formatted: "Jun 5, 2024, 3:06:40 PM UTC",
				},
				geoData: {
					latitude: 0,
					longitude: 0,
					altitude: 0,
					latitudeSpan: 0,
					longitudeSpan: 0,
				},
				url: "https://photos.google.com/photo/invented",
				googlePhotosOrigin: { mobileUpload: { deviceType: "ANDROID_PHONE" } },
			}),
		);

		const { photos } = await runPhotosImport(importRoot);

		assert.equal(photos.length, 1);
		assert.equal(photos[0]?.event_time, "2024-06-05T15:06:40.000Z");
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("photos are found under the Google Photos folder of a current export", async () => {
	const importRoot = await mkdtemp(
		join(tmpdir(), "pdpp-takeout-google-photos-"),
	);
	try {
		// The layout of a real December 2026 export: Takeout/Google Photos/<album>/.
		const albumDir = join(importRoot, "Google Photos", "Photos from 2018");
		await mkdir(albumDir, { recursive: true });
		await writeFile(join(albumDir, "VID_0001.mp4"), TINY_JPEG_A);
		await writeFile(
			join(albumDir, "VID_0001.mp4.supplemental-metadata.json"),
			JSON.stringify({
				title: "VID_0001.mp4",
				photoTakenTime: {
					timestamp: "1517600000",
					formatted: "Feb 2, 2018, 7:33:20 PM UTC",
				},
			}),
		);

		const { messages, photos } = await runPhotosImport(importRoot);

		assert.equal(
			skipResults(messages).some(({ reason }) => reason === "photos_not_found"),
			false,
		);
		assert.equal(photos.length, 1);
		assert.equal(photos[0]?.filename, "VID_0001.mp4");
		assert.equal(photos[0]?.event_time, "2018-02-02T19:33:20.000Z");
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("photos stream collapses duplicate album copies of the same photo to one record via content hash", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-takeout-dup-"));
	try {
		const albumA = join(importRoot, "Photos", "Vacation");
		const albumB = join(importRoot, "Photos", "Photos from 2024");
		await mkdir(albumA, { recursive: true });
		await mkdir(albumB, { recursive: true });
		// Google Takeout duplicates identical bytes into every album a photo
		// belongs to; per-copy sidecar fields (e.g. creationTime) can differ.
		await writeFile(join(albumA, "IMG_9999.jpg"), TINY_JPEG_A);
		await writeFile(
			join(albumA, "IMG_9999.jpg.json"),
			JSON.stringify({ creationTime: { timestamp: "1717600000" } }),
		);
		await writeFile(join(albumB, "IMG_9999.jpg"), TINY_JPEG_A);
		await writeFile(
			join(albumB, "IMG_9999.jpg.json"),
			JSON.stringify({ creationTime: { timestamp: "1717600100" } }),
		);

		const { photos } = await runPhotosImport(importRoot);

		const ids = new Set(photos.map((p) => p.id));
		assert.equal(
			ids.size,
			1,
			"identical bytes in two album folders collapse to one record id",
		);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("photos stream matches a sidecar whose name was cut", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-takeout-truncated-"));
	try {
		const photosDir = join(importRoot, "Photos", "Photos from 2024");
		await mkdir(photosDir, { recursive: true });
		const longName = "a_very_long_original_filename_from_a_phone_camera.jpg";
		await writeFile(join(photosDir, longName), TINY_JPEG_A);
		// Google cuts the sidecar's name at 46 characters.
		await writeFile(
			join(photosDir, `${longName.slice(0, 46)}.json`),
			JSON.stringify({ title: longName }),
		);

		const { photos } = await runPhotosImport(importRoot);

		assert.equal(photos.length, 1);
		assert.equal(photos[0]?.title, longName);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("photos whose long names start alike each keep their own details", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-takeout-long-names-"));
	try {
		const photosDir = join(importRoot, "Photos", "Photos from 1998");
		await mkdir(photosDir, { recursive: true });
		const start = "Family vacation photos from the summer of 1998";
		const details = (number: string, timestamp: string) =>
			JSON.stringify({
				title: `${start} - ${number}.jpg`,
				photoTakenTime: { timestamp },
			});
		await writeFile(join(photosDir, `${start} - 001.jpg`), TINY_JPEG_A);
		await writeFile(join(photosDir, `${start} - 002.jpg`), TINY_JPEG_B);
		await writeFile(
			join(photosDir, `${start}.json`),
			details("001", "899280000"),
		);
		await writeFile(
			join(photosDir, `${start}(1).json`),
			details("002", "901958400"),
		);

		const { photos } = await runPhotosImport(importRoot);

		assert.deepEqual(
			photos
				.map((p) => [p.filename, p.title, p.event_time])
				.sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
			[
				[
					`${start} - 001.jpg`,
					`${start} - 001.jpg`,
					"1998-07-01T08:00:00.000Z",
				],
				[
					`${start} - 002.jpg`,
					`${start} - 002.jpg`,
					"1998-08-01T08:00:00.000Z",
				],
			],
		);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("an album copy without details does not replace the photo's record", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-takeout-album-"));
	try {
		// The same bytes in two albums without details and in the year folder
		// with them; names that sort on both sides of the year folder.
		await Promise.all(
			["A trip", "Photos from 2020", "Trip"].map(async (folder) => {
				const dir = join(importRoot, "Photos", folder);
				await mkdir(dir, { recursive: true });
				await writeFile(join(dir, "IMG_0042.jpg"), TINY_JPEG_A);
			}),
		);
		await writeFile(
			join(importRoot, "Photos", "Photos from 2020", "IMG_0042.jpg.json"),
			JSON.stringify({
				title: "IMG_0042.jpg",
				description: "At the lake",
				photoTakenTime: { timestamp: "1593590400" },
			}),
		);

		const { photos } = await runPhotosImport(importRoot);

		assert.equal(new Set(photos.map((p) => p.id)).size, 1);
		assert.equal(photos.at(-1)?.description, "At the lake");
		assert.equal(photos.at(-1)?.event_time, "2020-07-01T08:00:00.000Z");
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

/** Runs with this environment read a time that no date can hold for `paths`. */
async function withoutFileTime(
	root: string,
	paths: readonly string[],
): Promise<{ NODE_OPTIONS: string }> {
	const preload = join(root, "invalid-mtime.mjs");
	await writeFile(
		preload,
		`
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
const originalStat = fs.stat;
fs.stat = async (file, ...args) => {
	const value = await originalStat(file, ...args);
	if (${JSON.stringify(paths)}.includes(file)) value.mtimeMs = 253_402_300_800_000;
	return value;
};
syncBuiltinESMExports();
`,
	);
	return { NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` };
}

/** One photo's file in each folder, with its details file in those of `detailed`. */
async function writePhoto(
	importRoot: string,
	folders: string[],
	detailed: string[] = [],
): Promise<void> {
	await rm(join(importRoot, "Photos"), { force: true, recursive: true });
	await Promise.all(
		folders.map(async (folder) => {
			const dir = join(importRoot, "Photos", folder);
			await mkdir(dir, { recursive: true });
			await writeFile(join(dir, "IMG_0042.jpg"), TINY_JPEG_A);
			if (!detailed.includes(folder)) return;
			await writeFile(
				join(dir, "IMG_0042.jpg.json"),
				JSON.stringify({
					title: "IMG_0042.jpg",
					description: "At the lake",
					photoTakenTime: { timestamp: "1593590400" },
				}),
			);
		}),
	);
}

const photosCursor = (
	messages: readonly EmittedMessage[],
): Record<string, unknown> | undefined => {
	const state = messages.findLast(
		(message) => message.type === "STATE" && message.stream === "photos",
	);
	return state?.type === "STATE"
		? (state.cursor as Record<string, unknown>)
		: undefined;
};

test("a later export with only the album copy keeps the photo's date, place and title", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-takeout-album-only-"));
	const run = async (state?: Record<string, unknown>) => {
		const { messages } = await runTakeoutImport(
			importRoot,
			["photos"],
			{},
			state && { photos: state },
		);
		return {
			photos: records(messages, "photos"),
			state: photosCursor(messages),
		};
	};
	try {
		await writePhoto(importRoot, ["Photos from 2020"], ["Photos from 2020"]);
		const first = await run();
		assert.equal(first.photos[0]?.description, "At the lake");
		assert.deepEqual(first.state?.ids_with_details, [first.photos[0]?.id]);

		await writePhoto(importRoot, ["Trip"]);
		const albumOnly = await run(first.state);
		assert.deepEqual(albumOnly.photos, []);
		// Still known, and the file's own date moved nothing.
		assert.deepEqual(albumOnly.state, first.state);

		// An export with the details is imported as ever.
		await writePhoto(importRoot, ["Trip"], ["Trip"]);
		const again = await run(albumOnly.state);
		assert.equal(again.photos[0]?.description, "At the lake");

		// Without a record of its details the copy is all there is.
		await writePhoto(importRoot, ["Trip"]);
		assert.equal((await run()).photos.length, 1);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

/** The DataConnect server saves no STATE of a stream that sent a skip without `continuation`. */
const savedByServer = (
	messages: readonly EmittedMessage[],
): Record<string, unknown> | undefined =>
	skipResults(messages).some(
		(skip) => skip.stream === "photos" && !("continuation" in skip),
	)
		? undefined
		: photosCursor(messages);

test("a file that can't be imported or a damaged details file doesn't lose the saved details", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-takeout-kept-list-"));
	const undated = ["Photos from 2020", "Trip"].map((folder) =>
		join(importRoot, "Photos", folder, "undated.jpg"),
	);
	const run = (state?: Record<string, unknown>) =>
		withBlobServer(
			async (req) => {
				const body = await readRequestBody(req);
				const sha256 = createHash("sha256").update(body).digest("hex");
				return {
					body: {
						blob_id: `blob_sha256_${sha256}`,
						mime_type: "image/jpeg",
						object: "blob",
						sha256,
						size_bytes: body.byteLength,
					},
					status: 200,
				};
			},
			async (baseUrl) => {
				const { messages } = await runTakeoutImport(
					importRoot,
					["photos"],
					{
						...(await withoutFileTime(importRoot, undated)),
						PDPP_BLOB_UPLOAD_TOKEN: "test-token",
						PDPP_RS_URL: baseUrl,
					},
					state && { photos: state },
				);
				return {
					photos: records(messages, "photos"),
					saved: savedByServer(messages),
				};
			},
		);
	const addOther = async (folder: string, name: string, body: string) => {
		await writeFile(join(importRoot, "Photos", folder, name), body);
	};
	/** The same two photos on every run: one without a date, one refused. */
	const addBadPhotos = async (folder: string) => {
		await addOther(folder, "undated.jpg", "no date");
		await addOther(folder, "refused.jpg", "refused photo");
		await addOther(
			folder,
			"refused.jpg.json",
			JSON.stringify({
				description: "bad\u0000text",
				photoTakenTime: { timestamp: "1593590400" },
			}),
		);
	};
	try {
		await writePhoto(importRoot, ["Photos from 2020"], ["Photos from 2020"]);
		await addOther("Photos from 2020", "notes.txt", "not a photo");
		await addOther("Photos from 2020", "IMG_0077.jpg", "another photo");
		await addOther("Photos from 2020", "IMG_0077.jpg.json", '{"title":');
		await addBadPhotos("Photos from 2020");
		const first = await run();
		assert.equal(first.photos.length, 2);
		const id = first.photos.find((p) => p.description === "At the lake")?.id;
		assert.ok(id);
		assert.deepEqual(first.saved?.ids_with_details, [id]);

		await writePhoto(importRoot, ["Trip"]);
		await addOther("Trip", "notes.txt", "not a photo");
		await addBadPhotos("Trip");
		const albumOnly = await run(first.saved);
		assert.deepEqual(albumOnly.photos, []);
		assert.deepEqual(albumOnly.saved?.ids_with_details, [id]);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("a temporary upload gap preserves the memory of a separate detailed photo", async () => {
	const root = await mkdtemp(join(tmpdir(), "takeout-owed-upload-"));
	try {
		await writePhoto(root, ["Photos from 2020"], ["Photos from 2020"]);
		await writeFile(
			join(root, "Photos", "Photos from 2020", "other.jpg"),
			TINY_JPEG_B,
		);
		const preload = join(root, "synthetic-fetch.mjs");
		const failedHash = createHash("sha256").update(TINY_JPEG_B).digest("hex");
		await writeFile(
			preload,
			`import { createHash } from "node:crypto";
			globalThis.fetch = async (_url, options) => {
				const chunks = []; for await (const chunk of options.body) chunks.push(Buffer.from(chunk));
				const body = Buffer.concat(chunks), sha256 = createHash("sha256").update(body).digest("hex");
				if (sha256 === ${JSON.stringify(failedHash)}) return new Response("fixture unavailable", {status: 500});
				return Response.json({blob_id: "blob_sha256_" + sha256, mime_type: "image/jpeg", object: "blob", sha256, size_bytes: body.length});
			};`,
		);
		const env = {
			NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
			PDPP_BLOB_UPLOAD_TOKEN: "fixture",
			PDPP_RS_URL: "http://fixture.invalid",
		};
		const first = await runTakeoutImport(
			root,
			["photos"],
			env,
			undefined,
			undefined,
			true,
		);
		const good = records(first.messages, "photos").find(
			(row) => row.description === "At the lake",
		);
		assert.ok(good);
		const kept = savedByServer(first.messages);
		assert.deepEqual(
			kept?.ids_with_details,
			[good.id],
			"separate temporary gap must not discard memory of detailed photo",
		);
		assert.ok(
			first.messages.some(
				(m) => m.type === "DETAIL_GAP" && m.stream === "photos",
			),
		);
		await writePhoto(root, ["Trip"]);
		const later = await runTakeoutImport(
			root,
			["photos"],
			env,
			{ photos: kept },
			undefined,
			true,
		);
		assert.deepEqual(records(later.messages, "photos"), []);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("a photo whose details are refused isn't remembered as stored with details", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-takeout-refused-"));
	try {
		await writePhoto(importRoot, ["Photos from 2020", "Trip"]);
		await writeFile(
			join(importRoot, "Photos", "Photos from 2020", "IMG_0042.jpg.json"),
			JSON.stringify({
				title: "IMG_0042.jpg",
				description: "bad\u0000text",
				photoTakenTime: { timestamp: "1593590400" },
			}),
		);
		const { messages, photos } = await runPhotosImport(importRoot);
		assert.ok(
			progressMessages(messages, "photos").some((line) =>
				line.startsWith("1 photo or video was not imported with its details"),
			),
		);
		// The album copy is all that can be stored.
		assert.deepEqual(
			photos.map(({ description }) => description),
			[null],
		);
		assert.equal(photosCursor(messages)?.ids_with_details, undefined);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

const TOO_LARGE =
	"1 photo or video is larger than this service accepts, so the original was not uploaded. The next import tries again.";

test("an album copy still uploads a file that was refused before", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-takeout-album-file-"));
	const env = { PDPP_BLOB_UPLOAD_TOKEN: "test-token" };
	const uploads: string[] = [];
	const run = (accept: boolean, state?: Record<string, unknown>) =>
		withBlobServer(
			async (req) => {
				const body = await readRequestBody(req);
				if (!accept) return { body: { error: "too large" }, status: 413 };
				const sha256 = createHash("sha256").update(body).digest("hex");
				uploads.push(sha256);
				return {
					body: {
						blob_id: `blob_sha256_${sha256}`,
						mime_type: "image/jpeg",
						object: "blob",
						sha256,
						size_bytes: body.byteLength,
					},
					status: 200,
				};
			},
			async (baseUrl) => {
				const { messages } = await runTakeoutImport(
					importRoot,
					["photos"],
					{ ...env, PDPP_RS_URL: baseUrl },
					state && { photos: state },
				);
				return {
					messages,
					photos: records(messages, "photos"),
					state: savedByServer(messages),
				};
			},
		);
	try {
		await writePhoto(importRoot, ["Photos from 2020"], ["Photos from 2020"]);
		const first = await run(false);
		const id = first.photos[0]?.id;
		// Saved, so the copy below doesn't take the photo's details away.
		assert.deepEqual(first.state?.pending_photo_ids, [id]);
		assert.deepEqual(first.state?.ids_with_details, [id]);

		await writePhoto(importRoot, ["Trip"]);
		const refused = await run(false, first.state);
		assert.deepEqual(refused.photos, []);
		assert.deepEqual(refused.state, first.state);
		assert.ok(progressMessages(refused.messages, "photos").includes(TOO_LARGE));

		const accepted = await run(true, refused.state);
		assert.deepEqual(accepted.photos, []);
		assert.deepEqual(uploads, [
			createHash("sha256").update(TINY_JPEG_A).digest("hex"),
		]);
		assert.deepEqual(accepted.state?.ids_with_details, [id]);
		assert.equal(accepted.state?.pending_photo_ids, undefined);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("an earlier export beside a later Takeout folder is read too, and other folders are named", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-takeout-two-"));
	const write = async (path: string[], value: Buffer | object) => {
		await mkdir(join(importRoot, ...path.slice(0, -1)), { recursive: true });
		await writeFile(
			join(importRoot, ...path),
			Buffer.isBuffer(value) ? value : JSON.stringify(value),
		);
	};
	try {
		const year = ["Google Photos", "Photos from 2020"];
		await write([...year, "IMG_0042.jpg"], TINY_JPEG_A);
		await write([...year, "IMG_0042.jpg.json"], {
			title: "IMG_0042.jpg",
			description: "At the lake",
			photoTakenTime: { timestamp: "1593590400" },
		});
		await write([...year, "IMG_0043.jpg"], TINY_JPEG_B);
		await write(
			["Takeout", "Google Photos", "Trip", "IMG_0042.jpg"],
			TINY_JPEG_A,
		);
		const searches = ["My Activity", "Search", "MyActivity.json"];
		const watched = ["YouTube and YouTube Music", "history"];
		const places = ["Location History", "Records.json"];
		await Promise.all(
			[2020, 2026].map(async (at) => {
				const root = at === 2020 ? [] : ["Takeout"];
				const time = `${at}-01-15T12:00:00.000Z`;
				await write(
					[...root, ...searches],
					[{ time, title: "Searched for example flowers" }],
				);
				await write(
					[...root, ...watched, "watch-history.json"],
					[{ time, title: "Watched an invented video" }],
				);
				await write([...root, ...places], {
					locations: [{ timestamp: time, latitudeE7: 1, longitudeE7: 2 }],
				});
			}),
		);
		await Promise.all(
			["Takeout 2", "Takeout (1)", "Takeout of somebody", "Other"].map((name) =>
				mkdir(join(importRoot, name)),
			),
		);

		const streams = [
			"location_history",
			"youtube_watch_history",
			"search_history",
			"photos",
		];
		const { messages } = await runTakeoutImport(importRoot, streams);

		assert.deepEqual(
			streams.map((stream) => records(messages, stream).length),
			[2, 2, 2, 2],
		);
		const photos = records(messages, "photos");
		const details = photos.find((p) => p.filename === "IMG_0042.jpg");
		assert.equal(details?.description, "At the lake");
		assert.equal(details?.event_time, "2020-07-01T08:00:00.000Z");
		const told = messages.flatMap((m) =>
			m.type === "PROGRESS" && m.message.startsWith("Not imported")
				? [m.message]
				: [],
		);
		assert.deepEqual(told, [
			"Not imported: Takeout (1), Takeout 2. Only the folder named Takeout is read. Move what is in the others into it and import again.",
		]);
		assertUserFacingProgress(messages);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("ads in the watch history are left out and counted", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-takeout-ads-"));
	const stream = "youtube_watch_history";
	try {
		const dir = join(importRoot, "YouTube and YouTube Music", "history");
		await mkdir(dir, { recursive: true });
		const time = "2026-01-15T12:00:00.000Z";
		await writeFile(
			join(dir, "watch-history.json"),
			JSON.stringify([
				{ time, title: "Watched an invented video" },
				{
					details: [{ name: "From Google Ads" }],
					time,
					title: "Watched an invented ad",
				},
			]),
		);
		const { messages } = await runTakeoutImport(importRoot, [stream]);
		assert.deepEqual(
			records(messages, stream).map((record) => record.video_title),
			["Watched an invented video"],
		);
		assert.ok(
			progressMessages(messages, stream).includes(
				"Left out 1 ad that the watch history lists as watched",
			),
		);
		assertUserFacingProgress(messages);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("a file over the old size limit replaces the record that an earlier import made of it", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-takeout-former-"));
	try {
		const dir = join(importRoot, "Photos", "Photos from 2024");
		await mkdir(dir, { recursive: true });
		// The clip has no details file. The earlier import took the date from the
		// photo's, whose name starts alike.
		const clip = "IMG_20240101_120000.mp4";
		await writeFile(join(dir, clip), "");
		await truncate(join(dir, clip), 26 * 1024 * 1024);
		const saved = new Date("2024-03-04T05:06:07.000Z");
		await utimes(join(dir, clip), saved, saved);
		await writeFile(join(dir, "IMG_20240101_130000.jpg"), TINY_JPEG_A);
		await writeFile(
			join(dir, "IMG_20240101_130000.jpg.json"),
			JSON.stringify({ photoTakenTime: { timestamp: "1593590400" } }),
		);

		const { messages } = await runPhotosImport(importRoot);

		const sent = messages.flatMap((m) => (m.type === "RECORD" ? [m] : []));
		const kept = sent.filter((m) => m.op !== "delete");
		assert.deepEqual(
			kept.map((m) => m.data.event_time).sort(),
			["2020-07-01T08:00:00.000Z", "2024-03-04T05:06:07.000Z"],
			"the clip now has its own date",
		);
		assert.deepEqual(
			sent.filter((m) => m.op === "delete").map((m) => m.key),
			[
				createHash("sha256")
					.update(`photo|2020-07-01T08:00:00.000Z|${clip}`)
					.digest("hex")
					.slice(0, 24),
			],
		);
		assert.equal(sent.at(-1)?.op, "delete", "after the new record");
		const old = String(sent.at(-1)?.key);
		const next = String(kept.find((m) => m.data.filename === clip)?.key);
		const before = new Map([[old, { id: old }]]);
		for (const at of storesAtEachStop(messages, before))
			assert.ok(
				at.has(old) || at.has(next),
				"neither replacement nor earlier photo survived",
			);
		assert.ok(!hostStore(messages, before).has(old));
		// A second target already waited under this same old id. It is not
		// in today's export, so the newly discovered target alone cannot settle it.
		const missing = "f".repeat(24);
		const { messages: pending } = await runTakeoutImportWithFiles(
			importRoot,
			["photos"],
			{},
			{
				photos: {
					replacing: { [old]: ["2020-07-01T08:00:00.000Z", [missing]] },
				},
			},
		);
		assert.ok(
			!pending.some(
				(m) => m.type === "RECORD" && m.op === "delete" && m.key === old,
			),
		);
		const pair = (
			savedByServer(pending)?.replacing as Record<string, [string, string[]]>
		)[old];
		assert.deepEqual(new Set(pair?.[1]), new Set([missing, next]));
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

// The server takes the details of a file that is too large for it, and not the
// file. The earlier record had no file either.
for (const stored of ["nothing", "the file without details"] as const) {
	test(`a large file with details, refused for its size, when the server has ${stored} under the new id`, async () => {
		const root = await mkdtemp(join(tmpdir(), "pdpp-takeout-refused-size-"));
		try {
			const dir = join(root, "Photos", "Fictional");
			await mkdir(dir, { recursive: true });
			const clip = join(dir, "fictional.mp4");
			await writeFile(clip, "");
			await truncate(clip, 26 * 1024 * 1024);
			const time = "2024-03-04T05:06:07.000Z";
			// An export without the details file gives only the file's own date.
			const fileDate = new Date("2024-05-06T07:08:09.000Z");
			await utimes(clip, fileDate, fileDate);
			const old = createHash("sha256")
				.update(`photo|${time}|fictional.mp4`)
				.digest("hex")
				.slice(0, 24);
			let store = new Map<string, Record<string, unknown>>([
				[old, { id: old, description: "fictional details", event_time: time }],
			]);
			let state: unknown = { last_timestamp: time };
			const importWith = async (
				run: typeof runTakeoutImportWithFiles,
				env = {},
			) => {
				const { messages } = await run(root, ["photos"], env, {
					photos: state,
				});
				store = hostStore(messages, store);
				state = savedByServer(messages);
			};
			if (stored !== "nothing") {
				await importWith(runTakeoutImportWithFiles);
				assert.equal(store.size, 2, "the new record has no details yet");
			}
			await writeFile(
				`${clip}.json`,
				JSON.stringify({
					description: "fictional details",
					photoTakenTime: { timestamp: String(Date.parse(time) / 1000) },
				}),
			);
			await withBlobServer(
				async (req) => {
					await readRequestBody(req);
					return { body: {}, status: 413 };
				},
				(baseUrl) =>
					importWith(runTakeoutImport, {
						PDPP_BLOB_UPLOAD_TOKEN: "test-token",
						PDPP_RS_URL: baseUrl,
					}),
			);
			assert.equal(store.has(old), stored !== "nothing");
			assert.ok(
				[...store.values()].some((r) => r.description === "fictional details"),
				"the details are never lost",
			);
			// Once the file is stored with its details, one record is left.
			await importWith(runTakeoutImportWithFiles);
			assert.equal(store.size, 1);
			assert.ok(!store.has(old));
		} finally {
			await rm(root, { force: true, recursive: true });
		}
	});
}

// Start from an older identity already waiting; the whole fresh run still has
// to send its target, even though the file's contents have not changed.
for (const limit of ["shape", "ids", "dates", "poorer-copy"] as const) {
	test(`a replacement held by ${limit} keeps the old photo until a later full import`, async () => {
		const root = await mkdtemp(join(tmpdir(), "pdpp-takeout-replacement-"));
		try {
			const dir = join(root, "Photos", "Fictional");
			await mkdir(dir, { recursive: true });
			const filename = "fictional.jpg";
			await writeFile(join(dir, filename), TINY_JPEG_A);
			const oldTime = "2024-01-01T00:00:00.000Z";
			const newTime = "2024-03-01T00:00:00.000Z";
			await utimes(join(dir, filename), new Date(newTime), new Date(newTime));
			const id = createHash("sha256")
				.update(
					`photo|${createHash("sha256").update(TINY_JPEG_A).digest("hex")}`,
				)
				.digest("hex")
				.slice(0, 24);
			const old = createHash("sha256")
				.update(`photo|${oldTime}|${filename}`)
				.digest("hex")
				.slice(0, 24);
			const pair = [oldTime, [id]];
			const initial = {
				last_timestamp: oldTime,
				replacing: { [old]: pair },
				...(limit === "poorer-copy" ? { ids_with_details: [id] } : {}),
			};
			const details = (description: string) =>
				writeFile(
					join(dir, filename + ".json"),
					JSON.stringify({
						title: filename,
						description,
						photoTakenTime: { timestamp: String(Date.parse(newTime) / 1000) },
					}),
				);
			if (limit === "shape") await details("invalid\u0000description");
			const scope =
				limit === "ids"
					? { resources: [old] }
					: limit === "dates"
						? { time_range: { until: newTime } }
						: undefined;
			const first = (
				await runTakeoutImportWithFiles(
					root,
					["photos"],
					{},
					{ photos: initial },
					scope,
				)
			).messages;
			const before = new Map<string, Record<string, unknown>>([
				[old, { id: old, event_time: oldTime }],
			]);
			if (limit === "poorer-copy")
				before.set(id, { id, description: "fictional richer copy" });
			assert.ok(!first.some((m) => m.type === "RECORD" && m.op === "delete"));
			// A record after the end date makes the runtime keep the old position.
			const kept = savedByServer(first) ?? initial;
			assert.deepEqual(kept.replacing, initial.replacing);
			assert.ok(
				progressMessages(first, "photos").some((s) =>
					s.includes("older photo record"),
				),
			);
			for (const at of storesAtEachStop(first, before))
				assert.ok(at.has(old), "a held target must not remove its old record");

			await details("fictional details");
			const later = (
				await runTakeoutImportWithFiles(root, ["photos"], {}, { photos: kept })
			).messages;
			const held = hostStore(first, before);
			for (const at of storesAtEachStop(later, held))
				assert.ok(
					at.has(old) || at.has(id),
					"a stop must leave at least one identity",
				);
			assert.deepEqual([...hostStore(later, held).keys()], [id]);
			assert.equal(savedByServer(later)?.replacing, undefined);

			// A stop before the position commits repeats the same pending pair.
			const repeated = (
				await runTakeoutImportWithFiles(root, ["photos"], {}, { photos: kept })
			).messages;
			for (const at of storesAtEachStop(later, held))
				assert.deepEqual([...hostStore(repeated, at).keys()], [id]);
		} finally {
			await rm(root, { force: true, recursive: true });
		}
	});
}

test("a photo without its details file does not take the place of an older record", async () => {
	const root = await mkdtemp(join(tmpdir(), "pdpp-takeout-no-details-"));
	try {
		// An album folder holds only the picture. The older record is from an
		// archive that also held the details file, and still waits.
		const dir = join(root, "Photos", "Fictional album");
		await mkdir(dir, { recursive: true });
		const file = join(dir, "fictional.jpg");
		await writeFile(file, TINY_JPEG_A);
		const oldTime = "2024-01-01T00:00:00.000Z";
		const old = "a".repeat(24);
		const id = createHash("sha256")
			.update(`photo|${createHash("sha256").update(TINY_JPEG_A).digest("hex")}`)
			.digest("hex")
			.slice(0, 24);
		const before = new Map([
			[old, { id: old, description: "fictional details" }],
		]);
		const waiting = { photos: { replacing: { [old]: [oldTime, [id]] } } };
		const album = await runTakeoutImportWithFiles(root, ["photos"], {}, waiting);
		const held = hostStore(album.messages, before);
		assert.deepEqual([...held.keys()], [old, id]);
		assert.deepEqual(savedByServer(album.messages)?.replacing, {
			[old]: [oldTime, [id]],
		});

		await writeFile(
			`${file}.json`,
			JSON.stringify({
				description: "fictional details",
				photoTakenTime: { timestamp: String(Date.parse(oldTime) / 1000) },
			}),
		);
		const full = await runTakeoutImportWithFiles(root, ["photos"], {}, {
			photos: savedByServer(album.messages),
		});
		const end = hostStore(full.messages, held);
		assert.deepEqual([...end.keys()], [id]);
		assert.equal(end.get(id)?.description, "fictional details");
	} finally {
		await rm(root, { force: true, recursive: true });
	}
});

// The state is empty in each run: an uploaded export gets no saved position.
for (const host of ["new", "older"] as const) {
	test(`a second export without details keeps a photo's title and description (${host} host)`, async () => {
		const root = await mkdtemp(join(tmpdir(), "pdpp-takeout-second-"));
		try {
			const dir = join(root, "Photos", "Fictional album");
			await mkdir(dir, { recursive: true });
			const file = join(dir, "fictional.jpg");
			await writeFile(file, TINY_JPEG_A);
			const details = (more: object) =>
				writeFile(
					`${file}.json`,
					JSON.stringify({
						title: "fictional.jpg",
						photoTakenTime: { timestamp: "1704067200" },
						...more,
					}),
				);
			const offers = { protocol_capabilities: ["CONDITIONAL_RECORDS"] };
			const withFiles = async () =>
				(
					await runTakeoutImportWithFiles(
						root,
						["photos"],
						{},
						undefined,
						undefined,
						false,
						offers,
					)
				).messages;
			const withoutFiles = async () =>
				(
					await runTakeoutImport(
						root,
						["photos"],
						{},
						undefined,
						undefined,
						false,
						offers,
					)
				).messages;
			const store = (
				messages: EmittedMessage[],
				before?: ReadonlyMap<string, Record<string, unknown>>,
			) => hostStore(messages, before, () => false, host === "new");
			const only = (stored: ReadonlyMap<string, Record<string, unknown>>) => {
				assert.equal(stored.size, 1);
				return [...stored.values()][0]!;
			};

			// No details, and this host could not take the file.
			await rm(`${file}.json`, { force: true });
			const poorest = store(await withoutFiles());
			assert.equal(only(poorest).blob_ref, null);
			// The same export again brings the file.
			const album = await withFiles();
			const brought = store(album, poorest);
			assert.equal(only(brought).blob_ref !== null, host === "new");

			// Details without a description still count as details.
			await details({});
			const titled = store(await withoutFiles());
			assert.equal(only(titled).title, "fictional.jpg");
			assert.deepEqual(only(store(album, titled)), only(titled));

			await details({ description: "fictional details" });
			const full = store(await withFiles(), brought);
			const kept = host === "new" ? full : store(await withFiles());
			assert.equal(only(kept).description, "fictional details");
			assert.deepEqual(only(store(album, kept)), only(kept));
			// A later export whose file could not be taken keeps the stored file.
			await rm(`${file}.json`, { force: true });
			assert.deepEqual(only(store(await withoutFiles(), kept)), only(kept));
		} finally {
			await rm(root, { force: true, recursive: true });
		}
	});
}

test("an older id that still names a current richer photo is not removed", async () => {
	const root = await mkdtemp(join(tmpdir(), "pdpp-takeout-shared-old-"));
	try {
		const dir = join(root, "Photos", "Fictional");
		await mkdir(dir, { recursive: true });
		const eventTime = "2024-01-01T00:00:00.000Z";
		for (const [name, bytes] of [
			["a.jpg", TINY_JPEG_A],
			["b.jpg", TINY_JPEG_B],
		] as const) {
			await writeFile(join(dir, name), bytes);
			await utimes(join(dir, name), new Date(eventTime), new Date(eventTime));
		}
		const photoId = (bytes: Buffer) =>
			createHash("sha256")
				.update(`photo|${createHash("sha256").update(bytes).digest("hex")}`)
				.digest("hex")
				.slice(0, 24);
		const old = photoId(TINY_JPEG_A),
			next = photoId(TINY_JPEG_B);
		const { messages } = await runTakeoutImport(
			root,
			["photos"],
			{},
			{
				photos: {
					ids_with_details: [old],
					replacing: { [old]: [eventTime, [next]] },
				},
			},
		);
		assert.ok(
			!messages.some(
				(m) => m.type === "RECORD" && m.op === "delete" && m.key === old,
			),
		);
		const before = new Map([
			[old, { id: old, description: "fictional richer copy" }],
		]);
		assert.deepEqual(
			new Set(hostStore(messages, before).keys()),
			new Set([old, next]),
		);
		assert.equal(savedByServer(messages)?.replacing, undefined);
	} finally {
		await rm(root, { force: true, recursive: true });
	}
});

test("photos stream keeps an original above the old local threshold instead of skipping it", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-takeout-oversized-"));
	try {
		const photosDir = join(importRoot, "Photos", "Photos from 2024");
		await mkdir(photosDir, { recursive: true });
		await writeFile(join(photosDir, "big.jpg"), TINY_JPEG_A);

		const { photos } = await runPhotosImport(importRoot, {
			PDPP_GOOGLE_TAKEOUT_MAX_PHOTO_BYTES: "1",
		});

		assert.equal(photos.length, 1);
		assert.equal(photos[0]?.hydration_status, "unavailable");
		assert.equal(photos[0]?.blob_ref, null);
		assert.equal(
			photos[0]?.content_sha256,
			createHash("sha256").update(TINY_JPEG_A).digest("hex"),
		);
		assert.equal(photos[0]?.size_bytes, TINY_JPEG_A.byteLength);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("photos stream reports directory-read failures without leaking the local path", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-takeout-missing-"));
	try {
		// Do not create a Photos/ directory at all.
		const { messages } = await runPhotosImport(importRoot);
		const skips = skipResults(messages);
		assert.equal(skips.length, 1);
		assert.equal(skips[0]?.reason, "photos_not_found");
		assert.doesNotMatch(
			skips[0]?.message ?? "",
			new RegExp(importRoot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
		);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

for (const withSidecar of [false, true]) {
	test(`photos do not advance the cursor when a discovered file is unreadable, while healthy siblings still import (sidecar: ${withSidecar})`, async () => {
		const importRoot = await mkdtemp(join(tmpdir(), "pdpp-takeout-stat-"));
		try {
			const photosDir = join(importRoot, "Photos");
			const missingName = "a-private-fixture-photo.jpg";
			const sibling = "z-healthy-fixture-photo.jpg";
			const photoPath = join(photosDir, missingName);
			const preload = join(importRoot, "stat-fault.mjs");
			await mkdir(photosDir);
			await writeFile(photoPath, TINY_JPEG_A);
			await writeFile(join(photosDir, sibling), TINY_JPEG_B);
			if (withSidecar) {
				await writeFile(
					`${photoPath}.json`,
					JSON.stringify({
						photoTakenTime: { timestamp: "1735689600" },
					}),
				);
			}
			// The child still sees a genuine Dirent during discovery. Fail only its
			// subsequent timestamp stat, with the path-bearing error we must not surface.
			await writeFile(
				preload,
				`
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
const originalReaddir = fs.readdir;
fs.readdir = async (dir, ...args) => {
	const entries = await originalReaddir(dir, ...args);
	if (dir === ${JSON.stringify(photosDir)}) entries.sort((a, b) => a.name.localeCompare(b.name));
	return entries;
};
const originalStat = fs.stat;
fs.stat = async (file, ...args) => {
	if (file === ${JSON.stringify(photoPath)}) {
		throw Object.assign(new Error(${JSON.stringify(`fixture ENOENT ${photoPath}`)}), { code: "ENOENT" });
	}
	return originalStat(file, ...args);
};
syncBuiltinESMExports();
`,
			);
			const saved = { photos: { last_timestamp: "2024-01-01T00:00:00.000Z" } };
			const fixture = {
				NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
			};
			const runBroken = () =>
				runTakeoutImport(importRoot, ["photos"], fixture, saved);
			const attempts = [await runBroken(), await runBroken()];
			for (const { messages, stderr } of attempts) {
				assert.deepEqual(
					records(messages, "photos").map((row) => row.filename),
					[sibling],
				);
				assert.equal(
					messages.some((m) => m.type === "STATE" && m.stream === "photos"),
					false,
				);
				const skips = skipResults(messages).filter(
					(m) =>
						m.stream === "photos" && m.reason !== "blob_upload_unavailable",
				);
				assert.equal(skips.length, 1);
				assert.equal(skips[0]?.reason, "photo_file_read_incomplete");
				assert.deepEqual(skips[0]?.recovery_hint, {
					action: "retry_by_runtime",
					retryable: true,
				});
				assert.deepEqual(skips[0]?.diagnostics, { unreadable_file_count: 1 });
				assert.match(
					stderr,
					/"items":1,"reason":"photo_file_read_incomplete","status":"partial"/,
				);
				assert.doesNotMatch(stderr, /"reason":"collected"/);
				assert.ok(!skips[0]?.message?.includes(importRoot));
				assert.ok(!skips[0]?.message?.includes(missingName));
			}
			const recovered = await runTakeoutImport(
				importRoot,
				["photos"],
				{},
				saved,
			);
			assert.deepEqual(
				records(recovered.messages, "photos")
					.map((row) => row.filename)
					.sort(),
				[missingName, sibling],
			);
			assert.ok(
				recovered.messages.some(
					(m) => m.type === "STATE" && m.stream === "photos",
				),
			);
			assert.match(
				recovered.stderr,
				/"reason":"collected","status":"collected"/,
			);
		} finally {
			await rm(importRoot, { force: true, recursive: true });
		}
	});
}

test("a photo with no usable date is told and holds back neither the others nor the checkpoint", async () => {
	const root = await mkdtemp(join(tmpdir(), "pdpp-takeout-invalid-time-"));
	try {
		const photosDir = join(root, "Photos");
		await mkdir(photosDir);
		const invalidPath = join(photosDir, "invalid.jpg");
		await writeFile(invalidPath, TINY_JPEG_A);
		await writeFile(join(photosDir, "valid.jpg"), TINY_JPEG_B);
		const sidecarPath = join(photosDir, "expanded-sidecar.jpg");
		await writeFile(sidecarPath, TINY_JPEG_A);
		await writeFile(
			`${sidecarPath}.json`,
			JSON.stringify({ photoTakenTime: { timestamp: "253402300800" } }),
		);
		const { photos, messages, stderr } = await runPhotosImport(
			root,
			await withoutFileTime(root, [invalidPath, sidecarPath]),
		);
		assert.match(
			stderr,
			/"reason":"photo_event_time_missing","status":"partial"/,
		);
		assert.deepEqual(
			photos.map((photo) => photo.filename),
			["valid.jpg"],
		);
		assert.deepEqual(
			skipResults(messages)
				.filter((skip) => skip.reason !== "blob_upload_unavailable")
				.map((skip) => skip.reason),
			[],
		);
		assert.ok(
			progressMessages(messages, "photos").includes(
				"2 photos or videos were not imported, because Google Takeout gave no usable date for them.",
			),
		);
		const counts = messages.find((m) => m.type === "DETAIL_COVERAGE");
		assert.ok(counts?.type === "DETAIL_COVERAGE");
		assert.deepEqual([counts.considered, counts.covered], [3, 1]);
		assert.ok(photosCursor(messages));
	} finally {
		await rm(root, { force: true, recursive: true });
	}
});

test("photos stream hydrates bytes through the reference blob endpoint", async () => {
	let uploadedFor: string | null = null;
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-takeout-hydrate-"));
	try {
		const photosDir = join(importRoot, "Photos", "Photos from 2024");
		await mkdir(photosDir, { recursive: true });
		await writeFile(join(photosDir, "IMG_1111.jpg"), TINY_JPEG_A);

		await withBlobServer(
			async (req) => {
				assert.equal(req.headers.authorization, "Bearer upload-token");
				assert.equal(req.headers["content-type"], "application/octet-stream");
				const url = new URL(req.url ?? "", "http://127.0.0.1");
				assert.equal(url.searchParams.get("mime_type"), "image/jpeg");
				uploadedFor = url.searchParams.get("record_key");
				const body = await readRequestBody(req);
				const sha256 = createHash("sha256").update(body).digest("hex");
				return {
					body: {
						blob_id: `blob_sha256_${sha256}`,
						mime_type: url.searchParams.get("mime_type"),
						object: "blob",
						sha256,
						size_bytes: body.byteLength,
					},
					status: 200,
				};
			},
			async (baseUrl) => {
				const { photos } = await runPhotosImport(importRoot, {
					PDPP_BLOB_UPLOAD_TOKEN: "upload-token",
					PDPP_RS_URL: baseUrl,
				});
				assert.equal(photos.length, 1);
				// The server serves a file only through the record it was sent for.
				assert.equal(uploadedFor, photos[0]?.id);
				assert.equal(photos[0]?.hydration_status, "hydrated");
				assert.equal(photos[0]?.hydration_error, null);
				assert.deepEqual(photos[0]?.blob_ref, {
					blob_id: `blob_sha256_${photos[0]?.content_sha256}`,
					mime_type: "image/jpeg",
					sha256: photos[0]?.content_sha256,
					size_bytes: TINY_JPEG_A.byteLength,
				});
			},
		);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

for (const status of [500, 415, 403]) {
	test(`photos stream retains failed upload record and holds STATE on HTTP ${status}`, async () => {
		const transient = status === 500;
		const reason = transient
			? "photo_blob_upload_incomplete"
			: "photo_blob_upload_needs_attention";
		const importRoot = await mkdtemp(
			join(tmpdir(), "pdpp-takeout-hydrate-fail-"),
		);
		try {
			const photosDir = join(importRoot, "Photos", "Photos from 2024");
			await mkdir(photosDir, { recursive: true });
			await writeFile(join(photosDir, "IMG_2222.jpg"), TINY_JPEG_A);

			const preload = join(importRoot, "mock-fetch.mjs");
			await writeFile(
				preload,
				`globalThis.fetch = async () => new Response("synthetic error", { status: ${status} });`,
			);
			const { messages, photos, stderr } = await runPhotosImport(importRoot, {
				NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
				PDPP_BLOB_UPLOAD_TOKEN: "upload-token",
				PDPP_RS_URL: "http://fixture.invalid",
			});
			assert.equal(photos.length, 1);
			const contentHash = createHash("sha256")
				.update(TINY_JPEG_A)
				.digest("hex");
			assert.equal(photos[0]?.content_sha256, contentHash);
			assert.equal(
				photos[0]?.id,
				createHash("sha256")
					.update(`photo|${contentHash}`)
					.digest("hex")
					.slice(0, 24),
			);
			assert.equal(photos[0]?.hydration_status, "failed");
			assert.equal(photos[0]?.blob_ref, null);
			assert.ok(String(photos[0]?.hydration_error).includes(String(status)));
			const skip = skipResults(messages).find(
				(message) => message.reason === reason,
			);
			assert.deepEqual(skip?.recovery_hint, {
				action: transient ? "retry_by_runtime" : "manual_action_required",
				retryable: transient,
			});
			assert.deepEqual(
				skip?.diagnostics,
				transient
					? { retryable_upload_count: 1 }
					: { owner_action_upload_count: 1 },
			);
			// The old host receives a plain skip and keeps its previous state.
			assert.equal(savedByServer(messages), undefined);
			if (!transient) assert.equal(photosCursor(messages), undefined);
			assert.match(
				stderr,
				new RegExp(`"reason":"${reason}","status":"partial"`),
			);
			assert.doesNotMatch(stderr, /"reason":"collected"/);
		} finally {
			await rm(importRoot, { force: true, recursive: true });
		}
	});
}

test("photos stream reports once per run that bytes were not uploaded when the runtime gave no blob upload credential", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-takeout-nogap-"));
	try {
		const photosDir = join(importRoot, "Photos", "Photos from 2024");
		await mkdir(photosDir, { recursive: true });
		await Promise.all(
			(
				[
					["IMG_0001.jpg", TINY_JPEG_A],
					["IMG_0002.jpg", TINY_JPEG_B],
				] as const
			).flatMap(([name, bytes]) => [
				writeFile(join(photosDir, name), bytes),
				writeFile(
					join(photosDir, `${name}.json`),
					JSON.stringify({ photoTakenTime: { timestamp: "1717600000" } }),
				),
			]),
		);
		const { messages, photos } = await runPhotosImport(importRoot, {
			PDPP_OWNER_TOKEN: "legacy-owner-secret",
			PDPP_RS_URL: "http://rs.local",
		});
		assert.equal(photos.length, 2);
		for (const photo of photos) {
			assert.equal(photo.hydration_status, "unavailable");
		}
		const gaps = skipResults(messages).filter(
			(s) => s.reason === "blob_upload_unavailable",
		);
		assert.equal(gaps.length, 1, "exactly one gap per run, not per photo");
		assert.equal(gaps[0]?.stream, "photos");
		assert.ok(
			!JSON.stringify(messages).includes("legacy-owner-secret"),
			"token value leaked into the protocol stream",
		);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("photos above the old local threshold finish uploading, a size refusal is told, and the next run recovers one stable record", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-takeout-large-"));
	try {
		const photosDir = join(importRoot, "Photos");
		await mkdir(photosDir, { recursive: true });
		const bytes = Buffer.alloc(64, 0x68);
		await writeFile(join(photosDir, "big.jpg"), bytes);
		const env = {
			PDPP_GOOGLE_TAKEOUT_MAX_PHOTO_BYTES: "8",
			PDPP_BLOB_UPLOAD_TOKEN: "test-token",
		};
		let cursor: Record<string, unknown> | undefined;
		let refusedId: unknown;
		await withBlobServer(
			async () => ({ body: { error: "too large" }, status: 413 }),
			async (baseUrl) => {
				const { messages, photos } = await runPhotosImport(importRoot, {
					...env,
					PDPP_RS_URL: baseUrl,
				});
				assert.equal(photos.length, 1);
				refusedId = photos[0]?.id;
				assert.equal(
					photos[0]?.content_sha256,
					createHash("sha256").update(bytes).digest("hex"),
				);
				assert.equal(photos[0]?.hydration_status, "failed");
				assert.deepEqual(skipResults(messages), []);
				assert.ok(progressMessages(messages, "photos").includes(TOO_LARGE));
				assertUserFacingProgress(messages);
				const state = messages.find(
					(message) => message.type === "STATE" && message.stream === "photos",
				);
				assert.ok(state?.type === "STATE");
				cursor = state.cursor as Record<string, unknown>;
				assert.deepEqual(cursor.pending_photo_ids, [refusedId]);
			},
		);
		await withBlobServer(
			async (req) => {
				const body = await readRequestBody(req);
				const sha256 = createHash("sha256").update(body).digest("hex");
				return {
					body: {
						blob_id: `blob_sha256_${sha256}`,
						mime_type: "image/jpeg",
						object: "blob",
						sha256,
						size_bytes: body.byteLength,
					},
					status: 200,
				};
			},
			async (baseUrl) => {
				const result = await runTakeoutImport(
					importRoot,
					["photos"],
					{ ...env, PDPP_RS_URL: baseUrl },
					{ photos: cursor },
				);
				const photos = records(result.messages, "photos");
				assert.equal(photos.length, 1);
				assert.equal(photos[0]?.id, refusedId);
				assert.equal(photos[0]?.hydration_status, "hydrated");
				assert.equal(photos[0]?.size_bytes, bytes.byteLength);
				const state = result.messages.find(
					(message) => message.type === "STATE" && message.stream === "photos",
				);
				assert.ok(state?.type === "STATE");
				assert.equal(
					(state.cursor as Record<string, unknown>).pending_photo_ids,
					undefined,
				);
			},
		);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("a size refusal and a photo without a date are both told, and the checkpoint moves", async () => {
	const root = await mkdtemp(join(tmpdir(), "pdpp-takeout-refused-invalid-"));
	try {
		const photosDir = join(root, "Photos");
		await mkdir(photosDir);
		const invalidPath = join(photosDir, "invalid.jpg");
		await writeFile(invalidPath, TINY_JPEG_A);
		await writeFile(join(photosDir, "valid.jpg"), TINY_JPEG_B);
		await withBlobServer(
			async () => ({ body: { error: "too large" }, status: 413 }),
			async (baseUrl) => {
				const { messages } = await runPhotosImport(root, {
					...(await withoutFileTime(root, [invalidPath])),
					PDPP_BLOB_UPLOAD_TOKEN: "test-token",
					PDPP_RS_URL: baseUrl,
				});
				assert.deepEqual(skipResults(messages), []);
				assert.ok(progressMessages(messages, "photos").includes(TOO_LARGE));
				const pending = photosCursor(messages)?.pending_photo_ids;
				assert.equal(Array.isArray(pending) && pending.length, 1);
			},
		);
	} finally {
		await rm(root, { force: true, recursive: true });
	}
});

test("every listed photo and video type is imported and an unlisted type is reported", async () => {
	const root = await mkdtemp(join(tmpdir(), "takeout-all-media-types-"));
	try {
		const folder = join(root, "Google Photos", "Album");
		await mkdir(folder, { recursive: true });
		const extensions = ["jpg", "jpeg", "png", "gif", "bmp", "webp", "heic", "heif", "avif", "tif", "tiff", "dng", "mp4", "mov", "mts", "m4v", "3gp", "3g2", "wmv", "avi", "mkv", "flv", "webm", "mpg", "mpeg"];
		const names = extensions.map((ext, i) => `media-${i}.${ext}`);
		await Promise.all([...names, "unlisted.xyz"].map((name) => writeFile(join(folder, name), name)));
		const { messages, photos } = await runPhotosImport(root);
		assert.deepEqual(photos.map(({ filename }) => filename).sort(), names.sort());
		assert.ok(progressMessages(messages, "photos").some((message) => message.includes("1 file") && message.includes("not imported") && message.includes("xyz")));
	} finally {
		await rm(root, { force: true, recursive: true });
	}
});
