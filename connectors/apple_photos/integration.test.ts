// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { chmodSync, utimesSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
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
) {
	return runConnectorProtocolSubprocess({
		cwd: PACKAGE_ROOT,
		entrypoint: ENTRYPOINT,
		env: {
			APPLE_PHOTOS_EXPORT_DIR: exportDir,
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
}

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

test("apple_photos says what to do when the export dir may not be opened", async (t) => {
	if (process.platform === "win32" || process.getuid?.() === 0) {
		t.skip("folder permissions do not stop this user");
		return;
	}
	const dir = buildEmptyExportDirFixture();
	try {
		writeFileSync(join(dir, "photo.jpg"), "made-up photo");
		chmodSync(dir, 0o000);
		const result = await runApplePhotos(dir, ["photos"]);
		const skip = skips(result.messages).find((s) => s.stream === "photos");
		assert.ok(skip, "expected a photos SKIP_RESULT for a closed export dir");
		assert.equal(skip?.reason, "export_not_found");
		assert.match(skip?.message ?? "", /Privacy & Security/);
		assert.match(
			progressMessages(result.messages, "photos").join("\n"),
			/^Photo export folder can't be opened$/,
		);
		assert.equal(records(result.messages, "photos").length, 0);
		assert.equal(
			result.messages.some((message) => message.type === "STATE"),
			false,
		);
	} finally {
		chmodSync(dir, 0o700);
		await rm(dir, { force: true, recursive: true });
	}
});

test("apple_photos SKIP_RESULTs export_not_found when the export dir is a regular file", async () => {
	const filePath = join(process.cwd(), "apple-photos-export-is-a-file");
	writeFileSync(filePath, "not a directory");
	try {
		const result = await runApplePhotos(filePath, ["photos"]);
		const skip = skips(result.messages).find((s) => s.stream === "photos");
		assert.ok(skip, "expected a photos SKIP_RESULT for a file export dir");
		assert.equal(skip?.reason, "export_not_found");
		assert.match(
			progressMessages(result.messages, "photos").join("\n"),
			/^No photo export folder found$/,
		);
		assert.equal(records(result.messages, "photos").length, 0);
	} finally {
		await rm(filePath, { force: true });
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

test("apple_photos re-reads files and unsupported files at or before its returned cursor", async () => {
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
		assert.deepEqual(checkpoint.cursor, {
			last_modified: cursorTime.toISOString(),
		});
		const second = await runApplePhotos(dir, ["photos"], {
			photos: checkpoint.cursor,
		});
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
	const newer = new Date("2024-06-10T00:00:00.000Z");
	const dir = buildExportDirFixture([
		{ relPath: "new.jpg", contents: Buffer.from("new"), mtime: newer },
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
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("seeded export snapshots keep their keys and read late files after a partial import", async (t) => {
	for (const seed of [12, 31, 97]) {
		const latest = new Date("2024-06-10T00:00:00Z");
		const prior = new Date(seed % 2 ? "1998-07-01T00:00:00Z" : latest.toISOString());
		const dir = buildExportDirFixture([{ relPath: "first.jpg", contents: Buffer.from(`first ${seed}`), mtime: latest }]);
		t.after(() => rm(dir, { force: true, recursive: true }));
		const first = await runApplePhotos(dir, ["photos"]);
		const firstRow = records(first.messages, "photos")[0];
		assert.ok(firstRow);
		const state = states(first.messages).find(s => s.stream === "photos")?.cursor;
		assert.ok(state);
		const late = join(dir, "late.jpg");
		writeFileSync(late, `late ${seed}`);
		utimesSync(late, prior, prior);
		const bad = join(dir, "unreadable.xyz");
		writeFileSync(bad, "");
		const partial = await runApplePhotos(dir, ["photos"], { photos: state });
		assert.ok(skips(partial.messages).length > 0, `seed ${seed}`);
		await rm(bad);
		const final = await runApplePhotos(dir, ["photos"], { photos: state });
		const photos = records(final.messages, "photos");
		assert.deepEqual(photos.map(p => p.filename).sort(), ["first.jpg", "late.jpg"], `seed ${seed}`);
		assert.equal(photos.find(p => p.filename === "first.jpg")?.id, firstRow.id, `seed ${seed}`);
		assert.equal(photos.find(p => p.filename === "late.jpg")?.size_bytes, Buffer.byteLength(`late ${seed}`), `seed ${seed}`);
	}
});
