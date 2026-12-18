#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP Apple Photos Connector (v0.1.0)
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
 * src/photo-local-media-hydration.ts — the same photo hydration module
 * google_takeout's photos stream uses, so size-cap enforcement, MIME
 * detection, hydration-status vocabulary, and the reference-blob-uploader
 * call are implemented exactly once, not duplicated per connector. A
 * record's `id` is derived from its content_sha256 alone (see
 * buildPhotoRecord in parsers.ts), so the same photo present in two
 * different Photos.app exports — or re-exported after this connector
 * already ran once — collapses to one record and one blob rather than
 * being duplicated.
 */

import { statSync } from "node:fs";
import { opendir, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, join } from "node:path";
import { makeBlobUploadGapReporter } from "../../packages/polyfill-connectors/src/blob-upload-gap.ts";
import { connectorDiagnostic } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import type { CollectContext } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { runConnector } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { resolveMaxMediaBytes } from "../../packages/polyfill-connectors/src/local-media-blob-hydration.ts";
import { hydratePhotoMediaBytes } from "../../packages/polyfill-connectors/src/photo-local-media-hydration.ts";
import {
	advanceCursor,
	buildPhotoRecord,
	SUPPORTED_EXTENSIONS,
} from "./parsers.ts";
import { validateRecord } from "./schemas.ts";
import type { ApplePhotosState, DiscoveredFile } from "./types.ts";

const CONNECTOR_ID = "https://registry.pdpp.dev/connectors/apple-photos";
const MAX_PHOTO_BYTES_ENV = "PDPP_APPLE_PHOTOS_MAX_PHOTO_BYTES";

// Progress cadence — emit a PROGRESS every N files so operators see motion
// on large libraries.
const PROGRESS_INTERVAL_FILES = 500;
const NON_MEDIA_MACOS_METADATA = new Set([
	".DS_Store",
	".Spotlight-V100",
	".fseventsd",
	".Trashes",
]);
// Sidecar files that accompany a photo (e.g. photo.xmp beside photo.jpg)
// are not lost media, so they do not make coverage partial.
const NON_MEDIA_SIDECAR_EXTENSIONS = new Set([".xmp"]);

/** The configured export directory path, regardless of whether it currently exists. */
function configuredExportDir(): string {
	return (
		process.env.APPLE_PHOTOS_EXPORT_DIR ||
		join(homedir(), ".pdpp/imports/apple_photos")
	);
}

function resolveExportDir(): string | null {
	const dir = configuredExportDir();
	try {
		return statSync(dir).isDirectory() ? dir : null;
	} catch {
		return null;
	}
}

/** True if `dir` contains no entries at all (empty top-level listing). */
async function isEmptyDir(dir: string): Promise<boolean> {
	const entries = await readdir(dir);
	return entries.length === 0;
}

function hasSupportedExtension(filename: string): boolean {
	const lower = filename.toLowerCase();
	for (const ext of SUPPORTED_EXTENSIONS) {
		if (lower.endsWith(ext)) {
			return true;
		}
	}
	return false;
}

type CoverageReason =
	| "collected"
	| "export_dir_empty"
	| "export_dir_missing"
	| "blob_upload_incomplete"
	| "blob_upload_needs_attention"
	| "file_read_incomplete"
	| "unsupported_extensions";

async function emitCoverageProgress(
	emit: CollectContext["emit"],
	input: {
		photosFound?: number;
		filesSkipped?: number;
		retryableUploads?: number;
		rejectedUploads?: number;
		unreadableFiles?: number;
		reason: CoverageReason;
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
		message: coverageMessage(
			input.reason,
			photosFound,
			filesSkipped,
			input.retryableUploads ?? 0,
			input.rejectedUploads ?? 0,
			input.unreadableFiles ?? 0,
		),
	});
}

function coverageMessage(
	reason: CoverageReason,
	photosFound: number,
	filesSkipped: number,
	retryableUploads: number,
	rejectedUploads: number,
	unreadableFiles: number,
): string {
	if (reason === "export_dir_missing") {
		return "No photo export folder found";
	}
	if (reason === "export_dir_empty") {
		return "Photo export folder is empty";
	}
	const found = `Found ${photosFound} ${photosFound === 1 ? "photo" : "photos"} in your export`;
	const skips =
		filesSkipped > 0
			? `, ${filesSkipped} skipped (unsupported extensions)`
			: "";
	const uploads =
		retryableUploads > 0
			? `; ${retryableUploads} ${retryableUploads === 1 ? "photo still needs" : "photos still need"} upload`
			: "";
	const rejections =
		rejectedUploads > 0
			? `; ${rejectedUploads} ${rejectedUploads === 1 ? "photo needs" : "photos need"} attention before upload`
			: "";
	const reads =
		unreadableFiles > 0
			? `; ${unreadableFiles} ${unreadableFiles === 1 ? "photo" : "photos"} couldn't be read`
			: "";
	return found + skips + uploads + rejections + reads;
}

const FILE_LOCAL_STAT_ERRORS = new Set(["ENOENT", "EACCES", "EPERM"]);

function isFileLocalStatError(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | null)?.code;
	return typeof code === "string" && FILE_LOCAL_STAT_ERRORS.has(code);
}

/**
 * Recursively walk `dir`, yielding one DiscoveredFile per supported media
 * file. Uses async iteration over opendir so entries are streamed rather
 * than materialized into one giant array.
 */
async function* walkDir(
	dir: string,
	unsupported: Map<string, number>,
	unreadable: { count: number },
): AsyncGenerator<DiscoveredFile> {
	const handle = await opendir(dir);
	for await (const entry of handle) {
		const entryPath = join(dir, entry.name);
		if (entry.isDirectory()) {
			yield* walkDir(entryPath, unsupported, unreadable);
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
		let st: Awaited<ReturnType<typeof stat>>;
		try {
			st = await stat(entryPath);
		} catch (error) {
			// A file that vanished or cannot be statted must not stop its
			// siblings; it is reported as unreadable so the run stays retryable.
			if (isFileLocalStatError(error)) {
				unreadable.count += 1;
				continue;
			}
			throw error;
		}
		yield {
			path: entryPath,
			sizeBytes: st.size,
			mtimeIso: st.mtime.toISOString(),
		};
	}
}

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

		if (await isEmptyDir(dir)) {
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

		// The export folder is a snapshot, not a feed: a file added later can
		// carry an mtime at or before the newest one seen (Finder, ditto,
		// cp -p and unzip all keep a file's original mtime). So every file is
		// read on every run, and the cursor only records the latest mtime
		// seen. Ids derive from content, so a file read before upserts itself.
		const photosState = (state.photos ?? {}) as ApplePhotosState;
		let latest = photosState.last_modified;
		let fileCount = 0;
		let retryableUploads = 0;
		let rejectedUploads = 0;
		const unreadableStats = { count: 0 };
		let unreadableFiles = 0;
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

		for await (const file of walkDir(dir, unsupported, unreadableStats)) {
			fileCount += 1;
			const filename = basename(file.path);
			const hydration = await hydratePhotoMediaBytes({
				connectorId: CONNECTOR_ID,
				fileName: filename,
				filePath: file.path,
				maxBytes,
				stream: "photos",
			});
			if (hydration.hydrationStatus === "unavailable") {
				await reportBlobUploadGap();
			}
			if (hydration.hydrationStatus === "failed") {
				if (hydration.contentSha256 === null) unreadableFiles += 1;
				else if (hydration.retryable) retryableUploads += 1;
				else rejectedUploads += 1;
			}
			const record = buildPhotoRecord(file, filename, hydration);
			latest = advanceCursor(latest, file.mtimeIso);
			await emitRecord("photos", { ...record });

			if (fileCount % PROGRESS_INTERVAL_FILES === 0) {
				connectorDiagnostic("apple_photos", "emit_scan", {
					files_scanned: fileCount,
					pass: "emit",
					phase: "emit",
				});
				await progress(`Scanned ${fileCount} photos so far`);
			}
		}

		unreadableFiles += unreadableStats.count;
		connectorDiagnostic("apple_photos", "emit_scan", {
			files_scanned: fileCount,
			final: true,
			pass: "emit",
			phase: "emit",
		});
		if (retryableUploads > 0) {
			await emit({
				type: "SKIP_RESULT",
				stream: "photos",
				reason: "photo_blob_upload_incomplete",
				message:
					"Some Apple Photos files could not be uploaded. Retry to upload their bytes.",
				diagnostics: { retryable_upload_count: retryableUploads },
				recovery_hint: { action: "retry_by_runtime", retryable: true },
			});
		}
		if (rejectedUploads > 0) {
			await emit({
				type: "SKIP_RESULT",
				stream: "photos",
				reason: "photo_blob_upload_needs_attention",
				message:
					"Some Apple Photos files were rejected during upload and need attention before you retry.",
				diagnostics: { rejected_upload_count: rejectedUploads },
				recovery_hint: { action: "manual_action_required", retryable: false },
			});
		}
		if (unreadableFiles > 0) {
			await emit({
				type: "SKIP_RESULT",
				stream: "photos",
				reason: "photo_file_read_incomplete",
				message:
					"Some Apple Photos files could not be read. Retry to import them.",
				diagnostics: { unreadable_file_count: unreadableFiles },
				recovery_hint: { action: "retry_by_runtime", retryable: true },
			});
		}
		const hasHydrationGaps =
			retryableUploads + rejectedUploads + unreadableFiles > 0;
		const count = [...unsupported.values()].reduce((sum, n) => sum + n, 0);
		if (count > 0) {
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
		await emitCoverageProgress(emit, {
			photosFound: fileCount,
			filesSkipped: count,
			retryableUploads,
			rejectedUploads,
			unreadableFiles,
			reason:
				rejectedUploads > 0
					? "blob_upload_needs_attention"
					: unreadableFiles > 0
						? "file_read_incomplete"
						: retryableUploads > 0
							? "blob_upload_incomplete"
							: count > 0
								? "unsupported_extensions"
								: "collected",
			status: hasHydrationGaps || count > 0 ? "partial" : "collected",
		});

		if (hasHydrationGaps) return;

		await emit({
			type: "STATE",
			stream: "photos",
			cursor: { last_modified: latest },
		});
	},
});
