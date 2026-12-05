// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
<<<<<<< HEAD
import { createHash } from "node:crypto";
import { opendir, rm, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
=======
import { utimesSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
>>>>>>> origin/main
import { join } from "node:path";
import test from "node:test";
import { assertUserFacingProgress } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import {
	connectorEntrypoint,
	packageRoot as PACKAGE_ROOT,
} from "../../packages/polyfill-connectors/src/connector-paths.ts";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";
import {
	buildEmptyExportDirFixture,
	buildExportDirFixture,
} from "./fixtures.ts";
import { detectMimeType } from "./parsers.ts";
import { photosSchema } from "./schemas.ts";
import { walkDir } from "./walk.ts";

const ENTRYPOINT = connectorEntrypoint("apple_photos");

test("Apple Photos MIME parsing recognizes an uppercase suffix after multiple dots", () => {
	assert.equal(detectMimeType("fixture.export.HEIC"), "image/heic");
	assert.equal(detectMimeType("fixture.export.MOV"), "video/quicktime");
});

test("Apple Photos MIME parsing does not infer a type without a supported final suffix", () => {
	assert.equal(detectMimeType("fixture"), "application/octet-stream");
	assert.equal(detectMimeType("fixture.jpg.txt"), "application/octet-stream");
});

function records(
	messages: readonly EmittedMessage[],
	stream: string,
): Record<string, unknown>[] {
	return messages
		.filter(
			(m): m is Extract<EmittedMessage, { type: "RECORD" }> =>
				m.type === "RECORD",
		)
		.filter((m) => m.stream === stream)
		.map((m) => m.data);
}

function allSkips(
	messages: readonly EmittedMessage[],
): Extract<EmittedMessage, { type: "SKIP_RESULT" }>[] {
	return messages.filter(
		(m): m is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
			m.type === "SKIP_RESULT",
	);
}

// runApplePhotos gives the connector no blob upload credential, so a run that
// emits a photo also reports the once-per-run `blob_upload_unavailable` gap.
// `skips` is the per-file disclosures; `uploadGaps` is that run-level gap.
function skips(messages: readonly EmittedMessage[]) {
	return allSkips(messages).filter(
		(m) => m.reason !== "blob_upload_unavailable",
	);
}

function uploadGaps(messages: readonly EmittedMessage[]) {
	return allSkips(messages).filter(
		(m) => m.reason === "blob_upload_unavailable",
	);
}

function states(
	messages: readonly EmittedMessage[],
): Extract<EmittedMessage, { type: "STATE" }>[] {
	return messages.filter(
		(m): m is Extract<EmittedMessage, { type: "STATE" }> => m.type === "STATE",
	);
}

function progressMessages(
	messages: readonly EmittedMessage[],
	stream: string,
): string[] {
	return messages
		.filter(
			(m): m is Extract<EmittedMessage, { type: "PROGRESS" }> =>
				m.type === "PROGRESS" && m.stream === stream,
		)
		.map((m) => m.message);
}

function runApplePhotos(
	exportDir: string,
	streams: string[],
	state: Record<string, unknown> = {},
	env: NodeJS.ProcessEnv = {},
) {
	return runConnectorProtocolSubprocess({
		cwd: PACKAGE_ROOT,
		entrypoint: ENTRYPOINT,
		env: {
			APPLE_PHOTOS_EXPORT_DIR: exportDir,
			PDPP_BLOB_UPLOAD_TOKEN: "",
			PDPP_RS_URL: "",
			RS_URL: "",
			...env,
		},
		start: {
			scope: { streams: streams.map((name) => ({ name })) },
			state,
			type: "START",
		},
	});
}

<<<<<<< HEAD
test("apple_photos walker skips a vanished supported photo and keeps the remaining photo", async () => {
	const dir = buildExportDirFixture([
		{ relPath: "vanished.jpg", contents: Buffer.from("fictional") },
		{ relPath: "later.jpg", contents: Buffer.from("fixture") },
	]);
	try {
		const missing = Object.assign(new Error("synthetic missing file"), { code: "ENOENT" });
		const remaining = { mtime: new Date("2024-06-05T13:45:22.000Z"), size: 7 };
		const seen: string[] = [];
		const paths: string[] = [];
		const unsupported = new Map<string, number>();
		for await (const file of walkDir(dir, unsupported, undefined, async (path) => {
			seen.push(path);
			if (path === join(dir, "vanished.jpg")) throw missing;
			return remaining;
		})) {
			paths.push(file.path);
		}
		assert.deepEqual(seen.sort(), [join(dir, "later.jpg"), join(dir, "vanished.jpg")]);
		assert.deepEqual(paths, [join(dir, "later.jpg")]);
		assert.equal(unsupported.size, 0);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("apple_photos walker does not count vanished unsupported files after a cursor", async () => {
	const dir = buildExportDirFixture([
		{ relPath: "vanished.txt", contents: Buffer.from("fictional") },
		{ relPath: "later.jpg", contents: Buffer.from("fixture") },
	]);
	try {
		const missing = Object.assign(new Error("synthetic missing file"), { code: "ENOENT" });
		const remaining = { mtime: new Date("2024-06-05T13:45:22.000Z"), size: 7 };
		const seen: string[] = [];
		const paths: string[] = [];
		const unsupported = new Map<string, number>();
		for await (const file of walkDir(dir, unsupported, "2024-06-01T00:00:00.000Z", async (path) => {
			seen.push(path);
			if (path === join(dir, "vanished.txt")) throw missing;
			return remaining;
		})) {
			paths.push(file.path);
		}
		assert.deepEqual(seen.sort(), [join(dir, "later.jpg"), join(dir, "vanished.txt")]);
		assert.deepEqual(paths, [join(dir, "later.jpg")]);
		assert.equal(unsupported.size, 0);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("apple_photos walker skips a folder that vanishes before it opens and keeps its siblings", async () => {
	const dir = buildExportDirFixture([
		{ relPath: "gone/inside.jpg", contents: Buffer.from("fictional") },
		{ relPath: "later.jpg", contents: Buffer.from("fixture") },
	]);
	try {
		const missing = Object.assign(new Error("synthetic missing folder"), { code: "ENOENT" });
		const remaining = { mtime: new Date("2024-06-05T13:45:22.000Z"), size: 7 };
		const opened: string[] = [];
		const paths: string[] = [];
		const open = async (path: string) => {
			opened.push(path);
			if (path === join(dir, "gone")) throw missing;
			return opendir(path);
		};
		for await (const file of walkDir(dir, new Map(), undefined, async () => remaining, open)) {
			paths.push(file.path);
		}
		assert.deepEqual(opened.sort(), [dir, join(dir, "gone")].sort());
		assert.deepEqual(paths, [join(dir, "later.jpg")]);
		// The root still fails closed, and so does any other folder error.
		await assert.rejects(
			walkDir(dir, new Map(), undefined, async () => remaining, async () => { throw missing; }).next(),
			(error: unknown) => error === missing,
		);
		const denied = Object.assign(new Error("synthetic permission failure"), { code: "EACCES" });
		await assert.rejects(
			(async () => {
				const failing = async (path: string) => {
					if (path === join(dir, "gone")) throw denied;
					return opendir(path);
				};
				for await (const _ of walkDir(dir, new Map(), undefined, async () => remaining, failing)) {
					// drain
				}
			})(),
			(error: unknown) => error === denied,
		);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("apple_photos walker rethrows a supported-file permission failure", async () => {
	const dir = buildExportDirFixture([
		{ relPath: "blocked.jpg", contents: Buffer.from("fictional") },
	]);
	try {
		const denied = Object.assign(new Error("synthetic permission failure"), { code: "EACCES" });
		const unsupported = new Map<string, number>();
		const files = walkDir(dir, unsupported, undefined, async () => { throw denied; });
		await assert.rejects(files.next(), (error: unknown) => error === denied);
	} finally {
		await rm(dir, { force: true, recursive: true });
=======
const syntheticPhotoRecord = {
	id: "a".repeat(24),
	filename: "invented.jpg",
	content_type: "image/jpeg",
	size_bytes: 7,
	content_sha256: "b".repeat(64),
	hydration_status: "hydrated",
	hydration_error: null,
	blob_ref: {
		blob_id: "synthetic-blob",
		mime_type: "image/jpeg",
		sha256: "b".repeat(64),
		size_bytes: 7,
	},
	taken_at: null,
	file_modified_at: "2025-01-08T00:00:00Z",
	latitude: null,
	longitude: null,
	camera_make: null,
	camera_model: null,
};

test("apple_photos refuses a malformed nested blob digest even when the record digest is valid", () => {
	assert.equal(photosSchema.safeParse(syntheticPhotoRecord).success, true);
	const checked = photosSchema.safeParse({
		...syntheticPhotoRecord,
		blob_ref: { ...syntheticPhotoRecord.blob_ref, sha256: "short" },
	});
	assert.equal(checked.success, false);
	if (!checked.success) {
		assert.deepEqual(
			checked.error.issues.map((issue) => issue.path),
			[["blob_ref", "sha256"]],
		);
	}
});

test("apple_photos refuses a fractional blob byte count", () => {
	const checked = photosSchema.safeParse({
		...syntheticPhotoRecord,
		blob_ref: { ...syntheticPhotoRecord.blob_ref, size_bytes: 7.5 },
	});
	assert.equal(checked.success, false);
	if (!checked.success) {
		assert.deepEqual(
			checked.error.issues.map((issue) => issue.path),
			[["blob_ref", "size_bytes"]],
		);
>>>>>>> origin/main
	}
});

test("apple_photos SKIP_RESULTs export_not_found when the export dir does not exist", async () => {
	const nonexistentDir = join(
		process.cwd(),
		"does-not-exist-apple-photos-export",
	);
	const result = await runApplePhotos(nonexistentDir, ["photos"]);
	const skip = skips(result.messages).find((s) => s.stream === "photos");
	assert.ok(skip, "expected a photos SKIP_RESULT");
	assert.equal(skip?.reason, "export_not_found");
	assert.match(skip?.message ?? "", /Export photos from Photos\.app/);
	assert.match(
		progressMessages(result.messages, "photos").join("\n"),
		/^No photo export folder found$/,
	);
	assert.match(
		result.stderr,
		/\[apple_photos-diagnostic\] coverage \{"files_scanned":0,"reason":"export_dir_missing","status":"missing","stream":"photos"\}/,
	);
	assert.equal(records(result.messages, "photos").length, 0);
});

test("apple_photos SKIP_RESULTs export_not_found when the export dir exists but is empty", async () => {
	const dir = buildEmptyExportDirFixture();
	try {
		const result = await runApplePhotos(dir, ["photos"]);
		const skip = skips(result.messages).find((s) => s.stream === "photos");
		assert.ok(skip, "expected a photos SKIP_RESULT for an empty export dir");
		assert.equal(skip?.reason, "export_not_found");
		assert.match(
			progressMessages(result.messages, "photos").join("\n"),
			/^Photo export folder is empty$/,
		);
		assert.match(
			result.stderr,
			/\[apple_photos-diagnostic\] coverage \{"files_scanned":0,"reason":"export_dir_empty","status":"missing","stream":"photos"\}/,
		);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("apple_photos extracts filename/size/hash/mtime/content_type for fixture files", async () => {
	const mtime = new Date("2024-06-05T13:45:22.000Z");
	const dir = buildExportDirFixture([
		{
			relPath: "IMG_0001.jpg",
			contents: Buffer.from("fake-jpeg-content"),
			mtime,
		},
		{
			relPath: "subalbum/clip.mov",
			contents: Buffer.from("fake-mov-content"),
			mtime,
		},
	]);
	try {
		const result = await runApplePhotos(dir, ["photos"]);
		const photos = records(result.messages, "photos");
		assert.equal(photos.length, 2);
		assert.match(
			progressMessages(result.messages, "photos").join("\n"),
			/Found 2 photos in your export/,
		);
		assert.match(
			result.stderr,
			/\[apple_photos-diagnostic\] coverage \{"files_scanned":2,"reason":"collected","status":"collected","stream":"photos"\}/,
		);
		assert.match(
			result.stderr,
			/\[apple_photos-diagnostic\] emit_scan \{"files_scanned":2,"final":true,"pass":"emit","phase":"emit"\}/,
		);
		assert.match(result.stderr, /\[apple_photos-diagnostic\] emit_start/);
		assertUserFacingProgress(result.messages);

		const jpg = photos.find((p) => p.filename === "IMG_0001.jpg");
		assert.ok(jpg, "expected the jpg record");
		assert.equal(jpg?.content_type, "image/jpeg");
		assert.equal(jpg?.size_bytes, Buffer.from("fake-jpeg-content").byteLength);
		assert.match(String(jpg?.content_sha256), /^[0-9a-f]{64}$/);
		assert.equal(jpg?.file_modified_at, mtime.toISOString());
		assert.equal(jpg?.taken_at, null);

		const mov = photos.find((p) => p.filename === "clip.mov");
		assert.ok(mov, "expected the mov record from the nested subdirectory");
		assert.equal(mov?.content_type, "video/quicktime");

		// Every emitted record validates against the schema.
		for (const p of photos) {
			const parsed = photosSchema.safeParse(p);
			assert.ok(
				parsed.success,
				parsed.success ? "" : JSON.stringify(parsed.error.issues),
			);
		}
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("apple_photos collects all four additional media extensions", async () => {
	const samples = [
		["sample.webp", "image/webp"],
		["sample.webm", "video/webm"],
		["sample.avi", "video/x-msvideo"],
		["sample.mkv", "video/x-matroska"],
	] as const;
	const dir = buildExportDirFixture(
		samples.map(([relPath]) => ({
			relPath,
			contents: Buffer.from(relPath),
		})),
	);
	try {
		const result = await runApplePhotos(dir, ["photos"]);
		const actual = records(result.messages, "photos").map((record) => [
			record.filename,
			record.content_type,
		]);
		assert.deepEqual(actual.sort(), [...samples].sort());
		assert.equal(skips(result.messages).length, 0);
		assert.equal(
			uploadGaps(result.messages).length,
			1,
			"the missing upload credential is reported exactly once for the run",
		);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("apple_photos reports grouped unsupported extensions and partial coverage", async () => {
	const dir = buildExportDirFixture([
		{ relPath: "sample.jpg", contents: Buffer.from("invented image") },
		{ relPath: "nested/sample.DNG", contents: Buffer.from("") },
		{ relPath: "other.dng", contents: Buffer.from("") },
		{ relPath: "another.xyz", contents: Buffer.from("") },
	]);
	try {
		const result = await runApplePhotos(dir, ["photos"]);
		assert.equal(records(result.messages, "photos").length, 1);
		const omitted = skips(result.messages);
		assert.equal(omitted.length, 1);
		assert.equal(omitted[0]?.reason, "source_incomplete");
		assert.equal(
			omitted[0]?.message,
			"Skipped 3 files with unsupported extensions: .dng 2, .xyz 1",
		);
		assert.ok(
			progressMessages(result.messages, "photos").includes(
				"Found 1 photo in your export, 3 skipped (unsupported extensions)",
			),
		);
		assert.match(
			result.stderr,
			/coverage \{"files_scanned":4,"reason":"unsupported_extensions","status":"partial","stream":"photos"\}/,
		);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

<<<<<<< HEAD
test("apple_photos still diagnoses unsupported entries while known photos are skipped", async () => {
=======
test("apple_photos re-reads files and unsupported files at or before its returned cursor", async () => {
>>>>>>> origin/main
	const older = new Date("2024-06-01T00:00:00.000Z");
	const cursorTime = new Date("2024-06-10T00:00:00.000Z");
	const dir = buildExportDirFixture([
		{ relPath: "old.dng", contents: Buffer.from(""), mtime: older },
		{ relPath: "same-time.xyz", contents: Buffer.from(""), mtime: cursorTime },
		{
			relPath: "checkpoint.jpg",
			contents: Buffer.from("invented image"),
			mtime: cursorTime,
		},
	]);
	try {
		const first = await runApplePhotos(dir, ["photos"]);
		assert.equal(
			skips(first.messages)[0]?.message,
			"Skipped 2 files with unsupported extensions: .dng 1, .xyz 1",
		);
		const firstPhotos = records(first.messages, "photos");
		const checkpoint = states(first.messages).find(
			(s) => s.stream === "photos",
		);
		assert.ok(checkpoint);
		assert.equal((checkpoint.cursor as { last_modified: string }).last_modified, cursorTime.toISOString());
		const second = await runApplePhotos(dir, ["photos"], {
			photos: checkpoint.cursor,
		});
<<<<<<< HEAD
		assert.equal(records(second.messages, "photos").length, 0);
		assert.match(skips(second.messages)[0]?.message ?? "", /unsupported extensions/);
		assert.match(
			second.stderr,
			/coverage \{"files_scanned":2,"reason":"unsupported_extensions","status":"partial","stream":"photos"\}/,
=======
		// The folder still holds the same files, so the run reads them again
		// under the same ids and still reports the unsupported ones.
		assert.deepEqual(
			records(second.messages, "photos").map((r) => r.id),
			firstPhotos.map((r) => r.id),
		);
		assert.equal(
			skips(second.messages)[0]?.message,
			"Skipped 2 files with unsupported extensions: .dng 1, .xyz 1",
		);
		assert.deepEqual(
			states(second.messages).find((s) => s.stream === "photos")?.cursor,
			checkpoint.cursor,
>>>>>>> origin/main
		);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("apple_photos treats a .DS_Store-only export as having no unsupported files", async () => {
	const dir = buildExportDirFixture([
		{ relPath: ".DS_Store", contents: Buffer.from("") },
	]);
	try {
		const result = await runApplePhotos(dir, ["photos"]);
		assert.equal(records(result.messages, "photos").length, 0);
		assert.deepEqual(skips(result.messages), []);
		assert.deepEqual(uploadGaps(result.messages), []);
		assert.match(
			result.stderr,
			/coverage \{"files_scanned":0,"reason":"collected","status":"collected","stream":"photos"\}/,
		);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

<<<<<<< HEAD
test("apple_photos skips macOS metadata directories and does not count what is inside them", async () => {
	const dir = buildExportDirFixture([
		{ relPath: ".Spotlight-V100/Store-V2/index.db", contents: Buffer.from("x") },
		{ relPath: ".fseventsd/0000000000000001", contents: Buffer.from("x") },
		{ relPath: ".Trashes/501/removed.jpg", contents: Buffer.from("x") },
		{ relPath: ".AppleDouble/._IMG_0001.jpg", contents: Buffer.from("x") },
		{ relPath: ".TemporaryItems/folders.501/tmp.bin", contents: Buffer.from("x") },
		{ relPath: ".DocumentRevisions-V100/db.sqlite", contents: Buffer.from("x") },
	]);
	try {
		const result = await runApplePhotos(dir, ["photos"]);
		assert.equal(records(result.messages, "photos").length, 0);
		assert.deepEqual(skips(result.messages), []);
=======
test("apple_photos ignores .xmp sidecars beside exported photos", async () => {
	const dir = buildExportDirFixture([
		{ relPath: "photo.jpg", contents: Buffer.from("invented image") },
		{ relPath: "photo.xmp", contents: Buffer.from("<x:xmpmeta />") },
		{ relPath: "sub/other.XMP", contents: Buffer.from("<x:xmpmeta />") },
		{ relPath: "sub/.DS_Store", contents: Buffer.from("") },
	]);
	try {
		const result = await runApplePhotos(dir, ["photos"]);
		assert.equal(records(result.messages, "photos").length, 1);
		assert.deepEqual(
			skips(result.messages).filter((s) => s.stream === "photos"),
			[],
		);
		assert.match(
			result.stderr,
			/coverage \{"files_scanned":1,"reason":"collected","status":"collected","stream":"photos"\}/,
		);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("apple_photos ignores a file named exactly .xmp beside exported photos", async () => {
	const dir = buildExportDirFixture([
		{ relPath: "photo.jpg", contents: Buffer.from("invented image") },
		{ relPath: ".xmp", contents: Buffer.from("<x:xmpmeta />") },
	]);
	try {
		const result = await runApplePhotos(dir, ["photos"]);
		assert.equal(records(result.messages, "photos").length, 1);
		assert.deepEqual(
			skips(result.messages).filter((s) => s.stream === "photos"),
			[],
		);
		assert.match(
			result.stderr,
			/coverage \{"files_scanned":1,"reason":"collected","status":"collected","stream":"photos"\}/,
		);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("apple_photos still reports a .txt file as unsupported", async () => {
	const dir = buildExportDirFixture([
		{ relPath: "photo.jpg", contents: Buffer.from("invented image") },
		{ relPath: "notes.txt", contents: Buffer.from("notes") },
	]);
	try {
		const result = await runApplePhotos(dir, ["photos"]);
		assert.equal(records(result.messages, "photos").length, 1);
		const omitted = skips(result.messages);
		assert.equal(omitted.length, 1);
		assert.equal(omitted[0]?.reason, "source_incomplete");
		assert.equal(
			omitted[0]?.message,
			"Skipped 1 file with unsupported extensions: .txt 1",
		);
>>>>>>> origin/main
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("apple_photos groups ordinary extensionless and unusual files without exposing their names", async () => {
	const dir = buildExportDirFixture([
		{ relPath: ".Spotlight-V100", contents: Buffer.from("") },
		{ relPath: ".fseventsd", contents: Buffer.from("") },
		{ relPath: ".Trashes", contents: Buffer.from("") },
		{ relPath: "notes", contents: Buffer.from("") },
		{
			relPath: "nested/object.synthetic-long-suffix",
			contents: Buffer.from(""),
		},
	]);
	try {
		const result = await runApplePhotos(dir, ["photos"]);
		assert.equal(records(result.messages, "photos").length, 0);
		assert.deepEqual(
			skips(result.messages).map(({ reason, message }) => ({
				reason,
				message,
			})),
			[
				{
					reason: "source_incomplete",
					message:
						"Skipped 2 files with unsupported extensions: (no extension) 1, (other extension) 1",
				},
			],
		);
		assert.ok(
			progressMessages(result.messages, "photos").includes(
				"Found 0 photos in your export, 2 skipped (unsupported extensions)",
			),
		);
		assert.match(
			result.stderr,
			/coverage \{"files_scanned":2,"reason":"unsupported_extensions","status":"partial","stream":"photos"\}/,
		);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

<<<<<<< HEAD
async function checkTransientUploadRetry(transientStatus: number): Promise<void> {
	const older = new Date("2024-06-01T00:00:00.000Z");
	const newer = new Date("2024-06-10T00:00:00.000Z");
	const dir = buildExportDirFixture([
		{ relPath: "retry.jpg", contents: Buffer.from("retry"), mtime: older },
		{ relPath: "rejected.jpg", contents: Buffer.from("rejected"), mtime: older },
		{ relPath: "oversized.jpg", contents: Buffer.alloc(32), mtime: older },
		{ relPath: "settled.jpg", contents: Buffer.from("settled"), mtime: newer },
	]);
	const retrySha = createHash("sha256").update("retry").digest("hex");
	const rejectedSha = createHash("sha256").update("rejected").digest("hex");
	const settledSha = createHash("sha256").update("settled").digest("hex");
	const uploads: string[] = [];
	let recover = false;
	const server = createServer((request, response) => {
		const key = new URL(request.url ?? "/", "http://localhost").searchParams.get(
			"record_key",
		);
		const hash = createHash("sha256");
		let size = 0;
		request.on("data", (chunk: Buffer) => {
			hash.update(chunk);
			size += chunk.length;
		});
		request.on("end", () => {
			uploads.push(key ?? "");
			response.setHeader("Content-Type", "application/json");
			if (key === rejectedSha || (key === retrySha && !recover)) {
				response.statusCode = key === rejectedSha ? 415 : transientStatus;
				response.end(JSON.stringify({ error: "synthetic upload rejection" }));
				return;
			}
			response.end(JSON.stringify({
				blob_id: "fixture-blob",
				mime_type: "image/jpeg",
				object: "blob",
				sha256: hash.digest("hex"),
				size_bytes: size,
			}));
		});
	});
	try {
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", resolve);
		});
		const address = server.address();
		assert.ok(address && typeof address !== "string");
		const env = {
			PDPP_APPLE_PHOTOS_MAX_PHOTO_BYTES: "16",
			PDPP_OWNER_TOKEN: ["local", "fixture"].join("-"),
			PDPP_RS_URL: `http://127.0.0.1:${address.port}`,
		};
		const first = await runApplePhotos(dir, ["photos"], {}, env);
		const firstRecords = records(first.messages, "photos");
		const failed = firstRecords.find((photo) => photo.filename === "retry.jpg");
		assert.ok(failed);
		assert.equal(failed.hydration_status, "failed");
		assert.equal(firstRecords.find((photo) => photo.filename === "rejected.jpg")?.hydration_status, "failed");
		assert.equal(firstRecords.find((photo) => photo.filename === "oversized.jpg")?.hydration_status, "skipped_too_large");
		assert.equal(firstRecords.find((photo) => photo.filename === "settled.jpg")?.hydration_status, "hydrated");
		assert.deepEqual(uploads.splice(0).sort(), [retrySha, rejectedSha, settledSha].sort());
		const firstState = states(first.messages)[0];
		assert.ok(firstState);

		recover = true;
		const second = await runApplePhotos(dir, ["photos"], { photos: firstState.cursor }, env);
		const retried = records(second.messages, "photos");
		assert.equal(retried.length, 1);
		assert.equal(retried[0]?.filename, "retry.jpg");
		assert.equal(retried[0]?.id, failed.id);
		assert.equal(retried[0]?.hydration_status, "hydrated");
		assert.deepEqual(uploads.splice(0), [retrySha]);
		const secondState = states(second.messages)[0];
		assert.ok(secondState);
		const third = await runApplePhotos(dir, ["photos"], { photos: secondState.cursor }, env);
		assert.equal(records(third.messages, "photos").length, 0);
		assert.deepEqual(uploads, []);

		// Upload debt for a file that is gone does not outlive the file.
		await rm(join(dir, "retry.jpg"));
		const gone = await runApplePhotos(dir, ["photos"], { photos: firstState.cursor }, env);
		const goneCursor = states(gone.messages)[0]?.cursor as { pending_blob_uploads?: string[] };
		assert.equal(goneCursor.pending_blob_uploads, undefined);
	} finally {
		server.close();
		await rm(dir, { force: true, recursive: true });
	}
}

test("apple_photos retries a transient blob upload (503) without replaying settled files", async () => {
	await checkTransientUploadRetry(503);
});

test("apple_photos retries a rate-limited blob upload (429) the same way", async () => {
	await checkTransientUploadRetry(429);
});

test("apple_photos retries a blob upload that timed out (408) the same way", async () => {
	await checkTransientUploadRetry(408);
});

test("apple_photos emits a future-dated file without hiding the next normal photo", async () => {
	const normal = new Date("2024-06-01T00:00:00.000Z");
	const later = new Date("2024-06-02T00:00:00.000Z");
	const future = new Date("2040-06-01T00:00:00.000Z");
	const dir = buildExportDirFixture([
		{ relPath: "normal.jpg", contents: Buffer.from("normal"), mtime: normal },
		{ relPath: "future.jpg", contents: Buffer.from("future"), mtime: future },
	]);
	try {
		const first = await runApplePhotos(dir, ["photos"]);
		assert.deepEqual(records(first.messages, "photos").map((row) => row.filename).sort(), ["future.jpg", "normal.jpg"]);
		const checkpoint = states(first.messages)[0];
		assert.ok(checkpoint);
		assert.equal((checkpoint.cursor as { last_modified: string }).last_modified, normal.toISOString());
		const newcomer = join(dir, "next.jpg");
		await writeFile(newcomer, Buffer.from("next"));
		await utimes(newcomer, later, later);
		for (const cursor of [checkpoint.cursor, { last_modified: future.toISOString() }]) {
			const second = await runApplePhotos(dir, ["photos"], { photos: cursor });
			assert.ok(records(second.messages, "photos").some((row) => row.filename === "next.jpg"));
			const next = states(second.messages)[0];
			assert.ok(next);
			assert.equal((next.cursor as { last_modified: string }).last_modified, later.toISOString());
		}
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("apple_photos: a file dated a few hours ahead does not hide a photo that arrives after it", async () => {
	const ahead = new Date(Date.now() + 20 * 60 * 60 * 1000);
	const dir = buildExportDirFixture([
		{ relPath: "ahead.jpg", contents: Buffer.from("ahead"), mtime: ahead },
	]);
	try {
		const first = await runApplePhotos(dir, ["photos"]);
		assert.deepEqual(records(first.messages, "photos").map((row) => row.filename), ["ahead.jpg"]);
		const checkpoint = states(first.messages)[0];
		assert.ok(checkpoint);
		assert.equal(
			(checkpoint.cursor as { last_modified?: string }).last_modified,
			undefined,
			"a time still in the future does not move the cutoff",
		);
		const arrived = new Date(Date.now() - 10 * 60 * 1000);
		const newcomer = join(dir, "arrived.jpg");
		await writeFile(newcomer, Buffer.from("arrived"));
		await utimes(newcomer, arrived, arrived);
		const second = await runApplePhotos(dir, ["photos"], { photos: checkpoint.cursor });
		assert.ok(
			records(second.messages, "photos").some((row) => row.filename === "arrived.jpg"),
			"the photo that arrived after the ahead-dated file is imported",
		);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("apple_photos imports later-discovered older originals and migrates legacy state", async () => {
	const older = new Date("2024-06-01T00:00:00.000Z");
=======
test("photo record uses an uploaded blob's digest and size as the authoritative bytes", async () => {
	const { buildPhotoRecord, hashId } = await import("./parsers.ts");
	const blob = {
		blob_id: "synthetic",
		mime_type: "image/jpeg",
		sha256: "b".repeat(64),
		size_bytes: 12,
	};
	const record = buildPhotoRecord(
		{
			path: "/synthetic/photo.jpg",
			sizeBytes: 42,
			mtimeIso: "2030-01-01T00:00:00.000Z",
		},
		"photo.jpg",
		{
			blobRef: blob,
			contentSha256: "a".repeat(64),
			hydrationError: null,
			hydrationStatus: "hydrated",
			sizeBytes: 42,
		},
	);
	assert.equal(record.content_sha256, blob.sha256);
	assert.equal(record.size_bytes, blob.size_bytes);
	assert.equal(record.id, hashId(`photo|${blob.sha256}`));
});

test("photo identity is unchanged when deferred bytes later get a blob reference", async () => {
	const { buildPhotoRecord } = await import("./parsers.ts");
	const file = {
		path: "/synthetic/photo.jpg",
		sizeBytes: 12,
		mtimeIso: "2030-01-01T00:00:00.000Z",
	};
	const digest = "a".repeat(64);
	const before = buildPhotoRecord(file, "photo.jpg", {
		blobRef: null,
		contentSha256: digest,
		hydrationError: null,
		hydrationStatus: "unavailable",
		sizeBytes: 12,
	});
	const after = buildPhotoRecord(file, "photo.jpg", {
		blobRef: {
			blob_id: "synthetic",
			mime_type: "image/jpeg",
			sha256: digest,
			size_bytes: 12,
		},
		contentSha256: digest,
		hydrationError: null,
		hydrationStatus: "hydrated",
		sizeBytes: 12,
	});
	assert.equal(before.blob_ref, null);
	assert.ok(after.blob_ref);
	assert.equal(before.id, after.id);
});

test("apple_photos imports a file added after the last run whose mtime is older than the cursor", async () => {
	// Finder, ditto, cp -p and unzip keep a copied file's original mtime, so
	// a photo added to the export folder later can predate the cursor.
	const older = new Date("1998-07-01T09:00:00.000Z");
>>>>>>> origin/main
	const newer = new Date("2024-06-10T00:00:00.000Z");
	const dir = buildExportDirFixture([
		{ relPath: "new.jpg", contents: Buffer.from("new"), mtime: newer },
		{ relPath: ".Trashes/ignored.jpg", contents: Buffer.from("ignored"), mtime: newer },
	]);
	try {
		const first = await runApplePhotos(dir, ["photos"]);
		const firstPhotos = records(first.messages, "photos");
		assert.equal(firstPhotos.length, 1);
		const firstState = states(first.messages).find(
			(s) => s.stream === "photos",
		);
		assert.ok(firstState, "expected a photos STATE checkpoint");
		assert.deepEqual(firstState.cursor, {
			last_modified: newer.toISOString(),
		});

<<<<<<< HEAD
		await writeFile(join(dir, "late.jpg"), Buffer.from("late"));
		await utimes(join(dir, "late.jpg"), older, older);
		const second = await runApplePhotos(dir, ["photos"], { photos: firstState.cursor });
		assert.deepEqual(records(second.messages, "photos").map(row => row.filename), ["late.jpg"]);
		const next = states(second.messages)[0];
		assert.ok(next);
		const third = await runApplePhotos(dir, ["photos"], { photos: next.cursor });
		assert.deepEqual(records(third.messages, "photos"), []);
		const migrated = await runApplePhotos(dir, ["photos"], { photos: { last_modified: newer.toISOString() } });
		assert.deepEqual(records(migrated.messages, "photos").map(row => row.filename).sort(), ["late.jpg", "new.jpg", "old.jpg"]);
=======
		const added = join(dir, "scan-1998.jpg");
		writeFileSync(added, "scan");
		utimesSync(added, older, older);
		const second = await runApplePhotos(dir, ["photos"], {
			photos: firstState.cursor,
		});
		const secondPhotos = records(second.messages, "photos");
		assert.deepEqual(secondPhotos.map((p) => p.filename).sort(), [
			"new.jpg",
			"scan-1998.jpg",
		]);
		assert.equal(
			secondPhotos.find((p) => p.filename === "new.jpg")?.id,
			firstPhotos[0]?.id,
		);
		assert.deepEqual(
			states(second.messages).find((s) => s.stream === "photos")?.cursor,
			firstState.cursor,
		);
>>>>>>> origin/main
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("apple_photos prunes deleted fingerprints and reimports an identical re-created original", async () => {
	const dir = buildEmptyExportDirFixture();
	try {
		const old = join(dir, "old.jpg");
		const remaining = join(dir, "remaining.jpg");
		const stamp = new Date("2024-06-01T00:00:00.000Z");
		const contents = Buffer.from("stable fixture");
		await writeFile(old, contents);
		await utimes(old, stamp, stamp);
		await writeFile(remaining, Buffer.from("other fixture"));

		const first = await runApplePhotos(dir, ["photos"]);
		const initial = states(first.messages)[0]?.cursor as { emitted_file_fingerprints: string[] };
		assert.equal(initial.emitted_file_fingerprints.length, 2);

		await rm(old);
		const second = await runApplePhotos(dir, ["photos"], { photos: initial });
		const pruned = states(second.messages)[0]?.cursor as { emitted_file_fingerprints: string[] };
		assert.equal(pruned.emitted_file_fingerprints.length, 1);
		assert.equal(records(second.messages, "photos").length, 0);

		await writeFile(old, contents);
		await utimes(old, stamp, stamp);
		const third = await runApplePhotos(dir, ["photos"], { photos: pruned });
		assert.deepEqual(records(third.messages, "photos").map((photo) => photo.filename), ["old.jpg"]);

		// A fully emptied export still clears the saved set instead of
		// keeping fingerprints for files that are gone.
		const settled = states(third.messages)[0]?.cursor as { emitted_file_fingerprints: string[] };
		await rm(old);
		await rm(remaining);
		const fourth = await runApplePhotos(dir, ["photos"], { photos: settled });
		const cleared = states(fourth.messages)[0]?.cursor as { emitted_file_fingerprints: string[] };
		assert.deepEqual(cleared.emitted_file_fingerprints, []);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
