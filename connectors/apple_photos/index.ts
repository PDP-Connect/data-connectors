#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP Apple Photos Connector
 *
 * Auth: none (file-based). User goes to Photos.app on macOS, selects
 * photos/an album, then File → Export → Export Unmodified Originals (or
 * exports individual items the same way), and points the export at
 * APPLE_PHOTOS_EXPORT_DIR (defaults ~/.pdpp/imports/apple_photos/). Unlike
 * Apple Health, Photos.app's manual export does not produce a single
 * structured manifest (no export.xml-equivalent) — it just drops image and
 * video files into the target folder. This connector therefore treats the
 * export directory as a flat/recursive tree of media files and derives the
 * `photos` stream from file-level metadata: filename, size, a sha256
 * content hash, a MIME type guessed from the extension, and the file's
 * mtime as a best-effort "when did this change" timestamp. Directory
 * listing streams entries one at a time rather than loading the whole tree
 * into memory.
 *
 * WHY NOT PhotoKit: Apple's official framework for reading the photo
 * library requires a signed macOS app bundle with the
 * NSPhotoLibraryUsageDescription Info.plist key and photo-library
 * entitlement, granted through the OS permission UI. It is not reachable
 * from a bare Node/Python CLI process — there is no supported way to link
 * PhotoKit from outside a signed app bundle. That path is structurally
 * unavailable to this connector, not merely inconvenient.
 *
 * DOCUMENTED BUT NOT IMPLEMENTED — reverse-engineered Photos.sqlite path:
 * macOS Photos also keeps a SQLite database at
 * `~/Pictures/Photos Library.photoslibrary/database/Photos.sqlite`. A
 * community tool (osxphotos, https://github.com/RhetTbull/osxphotos) reads
 * this database directly by reverse-engineering its schema. That schema is
 * undocumented by Apple, is gated behind a macOS Full Disk Access (TCC)
 * grant, and has drifted across macOS releases (Catalina, Sonoma, Sequoia
 * have each changed table/column shape in ways that have broken
 * third-party readers). This connector does NOT implement or attempt that
 * path — it is out of scope until/unless a future connector-specific proof
 * effort takes it on, consistent with the iMessage connector's precedent
 * of never claiming Apple-official support for a reverse-engineered
 * schema. The manual Photos.app export below is the only path this
 * connector proves.
 *
 * NOTE ON EXIF/XMP: this cut does not parse EXIF or XMP sidecar metadata
 * (no date-taken, no GPS, no camera make/model — those fields are always
 * null). No EXIF-parsing dependency exists elsewhere in this package, and
 * hand-rolling a JPEG APP1/Exif reader was judged out of scope. This is a
 * bounded, explicit omission, not silently missing coverage — filename,
 * size, content hash, MIME-by-extension, file mtime, and hydrated bytes are
 * a legitimate, honest first cut on their own. This connector does not and
 * must not claim to reproduce full Apple Photos library metadata (albums,
 * people/face tags, edit history) — only what Photos.app's "Export
 * Unmodified Originals" plus file-level inspection can honestly provide.
 *
 * BLOB HYDRATION: media bytes are read, sha256-hashed, and (when the
 * runtime has blob-upload bindings configured) uploaded through
 * src/local-media-blob-hydration.ts — the SAME shared hydration module
 * google_takeout's photos stream uses, so size-cap enforcement, MIME
 * detection, hydration-status vocabulary, and the reference-blob-uploader
 * call are implemented exactly once, not duplicated per connector. A
 * record's `id` is derived from its content_sha256 alone (see
 * buildPhotoRecord in parsers.ts), so the same photo present in two
 * different Photos.app exports — or re-exported after this connector
 * already ran once — collapses to one record and one blob rather than
 * being duplicated.
 */

import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
<<<<<<< HEAD
import { basename, join, relative } from "node:path";
=======
import { basename, extname, join } from "node:path";
import { makeBlobUploadGapReporter } from "../../packages/polyfill-connectors/src/blob-upload-gap.ts";
>>>>>>> origin/main
import { connectorDiagnostic } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import type { CollectContext } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { runConnector } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	hydrateMediaBytes,
	resolveMaxMediaBytes,
} from "../../packages/polyfill-connectors/src/local-media-blob-hydration.ts";
import {
	advanceCursor,
	buildPhotoRecord,
<<<<<<< HEAD
	hashId,
=======
	SUPPORTED_EXTENSIONS,
>>>>>>> origin/main
} from "./parsers.ts";
import { validateRecord } from "./schemas.ts";
import type { ApplePhotosState } from "./types.ts";
import { walkDir } from "./walk.ts";

const CONNECTOR_ID = "https://registry.pdpp.dev/connectors/apple-photos";
const MAX_PHOTO_BYTES_ENV = "PDPP_APPLE_PHOTOS_MAX_PHOTO_BYTES";

// Progress cadence — emit a PROGRESS every N files so operators see motion
// on large libraries.
const PROGRESS_INTERVAL_FILES = 500;
<<<<<<< HEAD
=======
const NON_MEDIA_MACOS_METADATA = new Set([
	".DS_Store",
	".Spotlight-V100",
	".fseventsd",
	".Trashes",
]);
// Sidecar files that accompany a photo (e.g. photo.xmp beside photo.jpg)
// are not lost media, so they do not make coverage partial.
const NON_MEDIA_SIDECAR_EXTENSIONS = new Set([".xmp"]);
>>>>>>> origin/main

/** The configured export directory path, regardless of whether it currently exists. */
function configuredExportDir(): string {
	return (
		process.env.APPLE_PHOTOS_EXPORT_DIR ||
		join(homedir(), ".pdpp/imports/apple_photos")
	);
}

function resolveExportDir(): string | null {
	const dir = configuredExportDir();
	return existsSync(dir) ? dir : null;
}

/** True if `dir` contains no entries at all (empty top-level listing). */
async function isEmptyDir(dir: string): Promise<boolean> {
	const entries = await readdir(dir);
	return entries.length === 0;
}

async function emitCoverageProgress(
	emit: CollectContext["emit"],
	input: {
		photosFound?: number;
		filesSkipped?: number;
		reason:
			| "collected"
			| "export_dir_empty"
			| "export_dir_missing"
			| "unsupported_extensions"
			| "unreadable_entries";
		status: "collected" | "missing" | "partial";
	},
): Promise<void> {
	const photosFound = input.photosFound ?? 0;
	const filesSkipped = input.filesSkipped ?? 0;
	connectorDiagnostic("apple_photos", "coverage", {
		files_scanned: photosFound + filesSkipped,
		reason: input.reason,
		status: input.status,
		stream: "photos",
	});
	await emit({
		type: "PROGRESS",
		stream: "photos",
		message: coverageMessage(input.reason, photosFound, filesSkipped),
	});
}

function coverageMessage(
	reason:
		| "collected"
		| "export_dir_empty"
		| "export_dir_missing"
		| "unsupported_extensions"
		| "unreadable_entries",
	photosFound: number,
	filesSkipped: number,
): string {
	if (reason === "export_dir_missing") {
		return "No photo export folder found";
	}
	if (reason === "export_dir_empty") {
		return "Photo export folder is empty";
	}
	const found = `Found ${photosFound} ${photosFound === 1 ? "photo" : "photos"} in your export`;
	return reason === "unsupported_extensions"
		? `${found}, ${filesSkipped} skipped (unsupported extensions)`
		: found;
}

<<<<<<< HEAD
=======
/**
 * Recursively walk `dir`, yielding one DiscoveredFile per supported media
 * file. Uses async iteration over opendir so entries are streamed rather
 * than materialized into one giant array.
 */
async function* walkDir(
	dir: string,
	unsupported: Map<string, number>,
): AsyncGenerator<DiscoveredFile> {
	const handle = await opendir(dir);
	for await (const entry of handle) {
		const entryPath = join(dir, entry.name);
		if (entry.isDirectory()) {
			yield* walkDir(entryPath, unsupported);
			continue;
		}
		if (!entry.isFile()) {
			continue;
		}
		if (!hasSupportedExtension(entry.name)) {
			if (
				NON_MEDIA_MACOS_METADATA.has(entry.name) ||
				entry.name.toLowerCase() === ".xmp" ||
				NON_MEDIA_SIDECAR_EXTENSIONS.has(extname(entry.name).toLowerCase())
			) {
				continue;
			}
			const extension = extname(entry.name).toLowerCase();
			// Do not put arbitrary suffix text, names, or paths in a diagnostic.
			const bucket = /^\.[a-z0-9]{1,12}$/.test(extension)
				? extension
				: extension
					? "(other extension)"
					: "(no extension)";
			unsupported.set(bucket, (unsupported.get(bucket) ?? 0) + 1);
			continue;
		}
		const st = await stat(entryPath);
		yield {
			path: entryPath,
			sizeBytes: st.size,
			mtimeIso: st.mtime.toISOString(),
		};
	}
}

>>>>>>> origin/main
runConnector({
	name: "apple_photos",
	validateRecord,
	async collect({ state, requested, emit, emitRecord, progress }) {
		const dir = resolveExportDir();
		if (!dir) {
			await emitCoverageProgress(emit, {
				reason: "export_dir_missing",
				status: "missing",
			});
			await emit({
				type: "SKIP_RESULT",
				stream: "photos",
				reason: "export_not_found",
				message:
					"Export photos from Photos.app (File → Export → Export Unmodified Originals) into " +
					"~/.pdpp/imports/apple_photos/ (or set APPLE_PHOTOS_EXPORT_DIR).",
			});
			return;
		}

		if (await isEmptyDir(dir) && !(state.photos as ApplePhotosState | undefined)?.emitted_file_fingerprints?.length) {
			await emitCoverageProgress(emit, {
				reason: "export_dir_empty",
				status: "missing",
			});
			await emit({
				type: "SKIP_RESULT",
				stream: "photos",
				reason: "export_not_found",
				message:
					"Export photos from Photos.app (File → Export → Export Unmodified Originals) into " +
					"~/.pdpp/imports/apple_photos/ (or set APPLE_PHOTOS_EXPORT_DIR).",
			});
			return;
		}

		if (!requested.has("photos")) {
			return;
		}

<<<<<<< HEAD
		const photosState = (state.photos ?? {}) as ApplePhotosState & {
			pending_blob_uploads?: string[];
		};
		const previousPending = new Set(
			Array.isArray(photosState.pending_blob_uploads)
				? photosState.pending_blob_uploads
				: [],
		);
		const nextPending = new Set(previousPending);
		// Bad file clocks must not fence off normal imports, including an
		// older installation whose saved cursor was already pushed ahead.
		const latestAllowedMtime = Date.now();
		const usableCursorMtime = (stamp: unknown): stamp is string =>
			typeof stamp === "string" && Date.parse(stamp) <= latestAllowedMtime;
		const since = usableCursorMtime(photosState.last_modified) ? photosState.last_modified : undefined;
		let latest = since;
		const known = new Set(Array.isArray(photosState.emitted_file_fingerprints)
			? photosState.emitted_file_fingerprints : []);
		const seen = new Set<string>();
		let walkFailures = 0;
=======
		// The export folder is a snapshot, not a feed: a file added later can
		// carry an mtime at or before the newest one seen (Finder, ditto,
		// cp -p and unzip all keep a file's original mtime). So every file is
		// read on every run, and the cursor only records the latest mtime
		// seen. Ids derive from content, so a file read before upserts itself.
		const photosState = (state.photos ?? {}) as ApplePhotosState;
		let latest = photosState.last_modified;
>>>>>>> origin/main
		let fileCount = 0;
		const unsupported = new Map<string, number>();
		const maxBytes = resolveMaxMediaBytes(MAX_PHOTO_BYTES_ENV);

		const reportBlobUploadGap = makeBlobUploadGapReporter({
			connector: "apple_photos",
			emit,
			stream: "photos",
		});

		connectorDiagnostic("apple_photos", "emit_start", {
			pass: "emit",
			phase: "emit",
		});
		await progress("Reading your exported photos");

<<<<<<< HEAD
		for await (const file of walkDir(dir, unsupported, undefined, undefined, undefined, () => { walkFailures++; })) {
			// Keep full pending-upload keys compatible with checkpoints from older builds.
			const fingerprint = hashId(JSON.stringify([relative(dir, file.path), file.mtimeIso, file.sizeBytes]));
			const compact = fingerprint.slice(0, 20);
			seen.add(compact);
			if (known.has(compact) && !previousPending.has(fingerprint)) continue;
			fileCount++;
=======
		for await (const file of walkDir(dir, unsupported)) {
			fileCount += 1;
>>>>>>> origin/main
			const filename = basename(file.path);
			const hydration = await hydrateMediaBytes({
				connectorId: CONNECTOR_ID,
				fileName: filename,
				filePath: file.path,
				maxBytes,
				stream: "photos",
			});
			if (hydration.hydrationStatus === "unavailable") {
				await reportBlobUploadGap();
			}
			const record = buildPhotoRecord(file, filename, hydration);
			if (usableCursorMtime(file.mtimeIso)) {
				latest = advanceCursor(latest, file.mtimeIso);
			}
			await emitRecord("photos", { ...record });
			known.add(compact);
			if (hydration.retryable) nextPending.add(fingerprint);
			else nextPending.delete(fingerprint);

			if (fileCount % PROGRESS_INTERVAL_FILES === 0) {
				connectorDiagnostic("apple_photos", "emit_scan", {
					files_scanned: fileCount,
					pass: "emit",
					phase: "emit",
				});
				await progress(`Scanned ${fileCount} photos so far`);
			}
		}

		connectorDiagnostic("apple_photos", "emit_scan", {
			files_scanned: fileCount,
			final: true,
			pass: "emit",
			phase: "emit",
		});
		const count = [...unsupported.values()].reduce((sum, n) => sum + n, 0);
		const partial = count > 0;
		if (partial) {
			const details = [...unsupported.keys()]
				.sort()
				.map((extension) => `${extension} ${unsupported.get(extension)}`);
			await emit({
				type: "SKIP_RESULT",
				stream: "photos",
				reason: "source_incomplete",
				message: `Skipped ${count} ${count === 1 ? "file" : "files"} with unsupported extensions: ${details.join(", ")}`,
			});
		}
		if (walkFailures > 0) {
			await emit({
				type: "SKIP_RESULT",
				stream: "photos",
				reason: "source_incomplete",
				message: `Could not read ${walkFailures} export entries. Check access to the export folder and sync again.`,
			});
		}
		await emitCoverageProgress(emit, {
			photosFound: fileCount,
			filesSkipped: count,
			reason: partial ? "unsupported_extensions" : walkFailures > 0 ? "unreadable_entries" : "collected",
			status: partial || walkFailures > 0 ? "partial" : "collected",
		});

		// A clean walk proves which files are gone, so their pending-upload
		// debt goes with them; a partial walk keeps all prior debt.
		if (walkFailures === 0) {
			for (const key of nextPending) {
				if (!seen.has(key.slice(0, 20))) nextPending.delete(key);
			}
		}

		await emit({
			type: "STATE",
			stream: "photos",
			cursor: {
				last_modified: latest,
				emitted_file_fingerprints: [...(walkFailures === 0 ? seen : Array.isArray(photosState.emitted_file_fingerprints) ? photosState.emitted_file_fingerprints : [])].sort(),
				...(nextPending.size > 0
					? { pending_blob_uploads: [...nextPending].sort() }
					: {}),
			},
		});
	},
});
