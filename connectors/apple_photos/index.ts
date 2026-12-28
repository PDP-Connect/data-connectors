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
 * BLOB HYDRATION: originals are streamed in bounded chunks — hashed,
 * then uploaded through the reference blob uploader when the runtime has
 * blob-upload bindings configured — with no local size threshold, so a
 * large photo or video finishes uploading or is named as a gap. A
 * record's `id` is derived from its content_sha256 alone (see
 * buildPhotoRecord in parsers.ts), so the same photo present in two
 * different Photos.app exports — or re-exported after this connector
 * already ran once — collapses to one record and one blob rather than
 * being duplicated.
 */

import { createHash } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { opendir, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, join } from "node:path";
import { makeBlobUploadGapReporter } from "../../packages/polyfill-connectors/src/blob-upload-gap.ts";
import { connectorDiagnostic } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import type { CollectContext } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { runConnector } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	contentTypeForFileName,
	DEFAULT_MAX_MEDIA_BYTES,
	type MediaHydrationResult,
	sanitizeHydrationError,
} from "../../packages/polyfill-connectors/src/local-media-blob-hydration.ts";
import {
	makeReferenceBlobUploader,
	ReferenceBlobUploadFailure,
	runtimeBlobUploadAvailable,
} from "../../packages/polyfill-connectors/src/reference-blob-uploader.ts";
import {
	UnchangedUploads,
	uploadKey,
} from "../../packages/polyfill-connectors/src/unchanged-uploads.ts";
import {
	advanceCursor,
	buildPhotoRecord,
	detectMimeType,
	formerPhotoId,
	photoIdForContent,
	SUPPORTED_EXTENSIONS,
} from "./parsers.ts";
import { trackPhotoReplacements } from "./photo-replacements.ts";
import { validateRecord } from "./schemas.ts";
import type { ApplePhotosState, DiscoveredFile } from "./types.ts";

const CONNECTOR_ID = "https://registry.pdpp.dev/connectors/apple-photos";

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

/**
 * Whether the export folder can be listed and holds anything. macOS lets an
 * app see that a folder exists and still refuses to list it until the person
 * allows it, so "unreadable" is a state of its own.
 */
async function exportDirContent(
	dir: string,
): Promise<"empty" | "present" | "unreadable"> {
	try {
		return (await readdir(dir)).length === 0 ? "empty" : "present";
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | null)?.code;
		if (code === "EACCES" || code === "EPERM") {
			return "unreadable";
		}
		throw error;
	}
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
	| "export_dir_unreadable"
	| "blob_upload_incomplete"
	| "blob_upload_too_large"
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
		sizeRefusedUploads?: number;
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
			input.sizeRefusedUploads ?? 0,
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
	sizeRefusedUploads: number,
): string {
	if (reason === "export_dir_missing") {
		return "No photo export folder found";
	}
	if (reason === "export_dir_empty") {
		return "Photo export folder is empty";
	}
	if (reason === "export_dir_unreadable") {
		return "Photo export folder can't be opened";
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
	const tooLarge =
		sizeRefusedUploads > 0
			? `; ${sizeRefusedUploads} ${sizeRefusedUploads === 1 ? "original is" : "originals are"} larger than this service accepts yet`
			: "";
	return found + skips + uploads + rejections + reads + tooLarge;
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
	nested = false,
): AsyncGenerator<DiscoveredFile> {
	let handle: Awaited<ReturnType<typeof opendir>>;
	try {
		handle = await opendir(dir);
	} catch (error) {
		// Like a file below: a folder in the export that cannot be opened must
		// not stop the others. The export folder itself still ends the run.
		if (nested && isFileLocalStatError(error)) {
			unreadable.count += 1;
			return;
		}
		throw error;
	}
	for await (const entry of handle) {
		const entryPath = join(dir, entry.name);
		if (entry.isDirectory()) {
			yield* walkDir(entryPath, unsupported, unreadable, true);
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

interface PhotoOriginalHydration extends MediaHydrationResult {
	retryable?: true;
	sizeRefused?: true;
}

/**
 * Stream one original photo or video to the blob endpoint with bounded
 * memory, however large it is: a first pass hashes the file in 1 MiB
 * chunks (so the record id, derived from the content hash, is unchanged),
 * a second pass streams the same chunks to the uploader, which hashes as
 * it sends. A file that changed between the two passes counts as unreadable:
 * its upload would belong to another record id. There is no local size
 * threshold to strand a large original.
 * A 413 from the deployment is reported as its own size refusal, distinct
 * from other upload failures, so the caller can name it and save the item
 * for the next run.
 */
async function hydratePhotoOriginal(args: {
	connectorId: string;
	fileName: string;
	filePath: string;
	/** Asked once the content is known. A stored photo needs no upload. */
	isStored: (contentSha256: string, sizeBytes: number) => boolean;
}): Promise<PhotoOriginalHydration | null> {
	try {
		const hash = createHash("sha256");
		let sizeBytes = 0;
		const before = await stat(args.filePath, { bigint: true });
		for await (const chunk of createReadStream(args.filePath, {
			highWaterMark: 1024 * 1024,
		})) {
			const bytes = chunk as Buffer;
			hash.update(bytes);
			sizeBytes += bytes.byteLength;
		}
		const after = await stat(args.filePath, { bigint: true });
		if (
			before.size !== after.size ||
			before.mtimeNs !== after.mtimeNs ||
			BigInt(sizeBytes) !== after.size
		) {
			throw new Error("The photo changed while it was being read");
		}
		const contentSha256 = hash.digest("hex");
		if (args.isStored(contentSha256, sizeBytes)) return null;
		const rsUrl = process.env.PDPP_RS_URL || process.env.RS_URL;
		const uploadToken = process.env.PDPP_BLOB_UPLOAD_TOKEN;
		let changedBeforeUpload = false;
		let retryableHttp = false;
		let sizeRefused = false;
		try {
			const uploader =
				runtimeBlobUploadAvailable(process.env) && rsUrl && uploadToken
					? makeReferenceBlobUploader({
							connectorInstanceId:
								process.env.PDPP_CONNECTOR_INSTANCE_ID || null,
							fetchFn: async (input, init) => {
								const response = await fetch(input, init);
								sizeRefused = response.status === 413;
								retryableHttp =
									response.status === 408 || response.status === 429;
								return response;
							},
							uploadToken,
							rsUrl,
						})
					: null;
			const blobRef = uploader
				? await uploader({
						connectorId: args.connectorId,
						content: createReadStream(args.filePath, {
							highWaterMark: 1024 * 1024,
						}),
						mimeType: contentTypeForFileName(args.fileName),
						// The server serves a file only through the record it belongs to.
						recordKey: photoIdForContent(contentSha256),
						stream: "photos",
					})
				: null;
			if (blobRef && blobRef.sha256 !== contentSha256) {
				changedBeforeUpload = true;
				throw new Error("The photo changed before it was uploaded");
			}
			return {
				blobRef,
				contentSha256,
				hydrationError: null,
				hydrationStatus: blobRef ? "hydrated" : "unavailable",
				sizeBytes,
			};
		} catch (err) {
			if (changedBeforeUpload) {
				throw err;
			}
			const retryable =
				sizeRefused ||
				(err instanceof ReferenceBlobUploadFailure &&
					(err.kind === "transport" ||
						err.kind === "http_5xx" ||
						(err.kind === "http_4xx" && retryableHttp)));
			return {
				blobRef: null,
				contentSha256,
				hydrationError: sanitizeHydrationError(
					err instanceof Error ? err.message : String(err),
				),
				hydrationStatus: "failed",
				...(retryable ? { retryable: true as const } : {}),
				...(sizeRefused ? { sizeRefused: true as const } : {}),
				sizeBytes,
			};
		}
	} catch (err) {
		return {
			blobRef: null,
			contentSha256: null,
			hydrationError: sanitizeHydrationError(
				err instanceof Error ? err.message : String(err),
			),
			hydrationStatus: "failed",
			sizeBytes: null,
		};
	}
}

runConnector({
	name: "apple_photos",
	validateRecord,
	isTombstone: (stream, data) => stream === "photos" && data.deleted === true,
	async collect({
		state,
		requested,
		collectionMode,
		emit,
		emitRecord,
		isRecordSelected,
		conditionalRecords,
		progress,
	}) {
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

		const content = await exportDirContent(dir);
		if (content === "unreadable") {
			await emitCoverageProgress(emit, {
				reason: "export_dir_unreadable",
				status: "missing",
			});
			await emit({
				type: "SKIP_RESULT",
				stream: "photos",
				reason: "export_not_found",
				message:
					"The photo import folder exists, but this app may not open it. On a Mac, allow the app under " +
					"System Settings → Privacy & Security → Files and Folders, then sync again. " +
					"Elsewhere, give your user account permission to read the folder.",
			});
			return;
		}

		if (content === "empty") {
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
		// seen. Ids derive from content, so a file read before is recognised by
		// it, and is uploaded again only when something in its record changed.
		const photosState = (state.photos ?? {}) as ApplePhotosState;
		const uploads = new UnchangedUploads(
			photosState.fingerprints,
			collectionMode,
		);
		const replacements = trackPhotoReplacements(
			{ emitRecord, isRecordSelected, conditionalRecords },
			validateRecord,
			photosState.replacing,
			photosState.hydrated_ids,
		);
		const notStored = new Set<string>();
		let latest = photosState.last_modified;
		let fileCount = 0;
		let retryableUploads = 0;
		let rejectedUploads = 0;
		const sizeRefusedIds: string[] = [];
		const unreadableStats = { count: 0 };
		let unreadableFiles = 0;
		const unsupported = new Map<string, number>();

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
			// Before the work, so that photos with nothing new count too.
			if (fileCount > 0 && fileCount % PROGRESS_INTERVAL_FILES === 0) {
				connectorDiagnostic("apple_photos", "emit_scan", {
					files_scanned: fileCount,
					pass: "emit",
					phase: "emit",
				});
				await progress(`Scanned ${fileCount} photos so far`);
			}
			fileCount += 1;
			const filename = basename(file.path);
			const what = (contentSha256: string, sizeBytes: number | null) => ({
				content_sha256: contentSha256,
				content_type: detectMimeType(filename),
				file_modified_at: file.mtimeIso,
				filename,
				// An older version stored a large file under an id made of its path.
				former_id:
					(sizeBytes ?? 0) > DEFAULT_MAX_MEDIA_BYTES
						? formerPhotoId(file)
						: null,
				size_bytes: sizeBytes,
			});
			const hydration = await hydratePhotoOriginal({
				connectorId: CONNECTOR_ID,
				fileName: filename,
				filePath: file.path,
				isStored: (contentSha256, sizeBytes) => {
					const id = photoIdForContent(contentSha256);
					if (
						replacements.isAwaited(id) ||
						!uploads.isUnchanged(id, what(contentSha256, sizeBytes))
					) {
						return false;
					}
					replacements.leaveAsStored(id);
					return true;
				},
			});
			if (hydration === null) {
				latest = advanceCursor(latest, file.mtimeIso);
				continue;
			}
			if (hydration.hydrationStatus === "unavailable") {
				await reportBlobUploadGap();
			}
			const { contentSha256 } = hydration;
			if (contentSha256 === null) {
				// The content gives a photo its id. A record under any other id would
				// stay beside the photo's own one when a later run can read the file.
				unreadableFiles += 1;
				continue;
			}
			const record = buildPhotoRecord(file, filename, {
				...hydration,
				contentSha256,
			});
			if (hydration.sizeRefused) {
				sizeRefusedIds.push(record.id);
			} else if (hydration.hydrationStatus === "failed") {
				if (hydration.retryable) retryableUploads += 1;
				else rejectedUploads += 1;
			}
			latest = advanceCursor(latest, file.mtimeIso);
			// Older versions used a path+size id for originals over their cap.
			// Group each former id during the scan; only a hydrated, selected,
			// accepted replacement may release it after the scan has finished.
			const said = what(contentSha256, hydration.sizeBytes);
			const accepted = await replacements.emitRecord(
				record,
				said.former_id ?? undefined,
			);
			if (accepted) uploads.remember(record.id, said);
			else notStored.add(uploadKey(record.id));
		}

		unreadableFiles += unreadableStats.count;
		// An unreadable input cannot tell us which current ids it needs.
		// Keep the old records and existing checkpoint in that case.
		const replacing = unreadableFiles === 0 ? await replacements.finish() : {};
		if (Object.keys(replacing).length > 0) {
			await progress(
				`${Object.keys(replacing).length} older photo record(s) stay until their replacements can be stored.`,
				{ stream: "photos" },
			);
		}
		connectorDiagnostic("apple_photos", "emit_scan", {
			files_scanned: fileCount,
			final: true,
			pass: "emit",
			phase: "emit",
		});
		const pendingPhotoIds = [...new Set(sizeRefusedIds)].sort();
		if (pendingPhotoIds.length > 0) {
			await emit({
				type: "SKIP_RESULT",
				stream: "photos",
				reason: "photo_blob_upload_too_large",
				message:
					"Some photos or videos are larger than this service accepts, so their originals were not uploaded yet.",
				diagnostics: {
					record_ids: pendingPhotoIds,
					size_refused_count: pendingPhotoIds.length,
				},
				recovery_hint: { action: "retry_by_runtime", retryable: true },
			});
		}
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
					"Some Apple Photos files or folders could not be read. Retry to import them.",
				diagnostics: { unreadable_file_count: unreadableFiles },
				recovery_hint: { action: "retry_by_runtime", retryable: true },
			});
		}
		const hasHydrationGaps =
			retryableUploads +
				rejectedUploads +
				unreadableFiles +
				pendingPhotoIds.length >
			0;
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
			sizeRefusedUploads: pendingPhotoIds.length,
			unreadableFiles,
			reason:
				rejectedUploads > 0
					? "blob_upload_needs_attention"
					: pendingPhotoIds.length > 0
						? "blob_upload_too_large"
						: unreadableFiles > 0
							? "file_read_incomplete"
							: retryableUploads > 0
								? "blob_upload_incomplete"
								: count > 0
									? "unsupported_extensions"
									: "collected",
			status: hasHydrationGaps || count > 0 ? "partial" : "collected",
		});

		// Other gaps hold the place: the date and the refused ids stay as they
		// were saved. What is stored is saved all the same. Without it, the next
		// run would upload every photo again, and could not know that a record
		// now carries the name of another copy. A size refusal does not hold the
		// place: the refused ids are saved as pending, and because every run
		// re-reads the whole export snapshot those originals are retried next run
		// and drop off the list once they upload.
		const held = retryableUploads + rejectedUploads + unreadableFiles > 0;
		const fingerprints = uploads.toState();
		if (unreadableFiles > 0 && collectionMode !== "full_refresh") {
			// A photo that this run did not meet can be behind what it could not
			// read. One that it met and could not store is tried again.
			for (const [key, prints] of Object.entries(
				photosState.fingerprints ?? {},
			)) {
				if (!notStored.has(key)) fingerprints[key] ??= prints;
			}
		}
		const hydratedIds = replacements.hydratedIds();
		const owed = replacements.owed();
		const place = held ? photosState.last_modified : latest;
		const refusedIds = held
			? (photosState.pending_photo_ids ?? [])
			: pendingPhotoIds;
		const cursor: ApplePhotosState = {
			...(place === undefined ? {} : { last_modified: place }),
			...(Object.keys(fingerprints).length > 0 ? { fingerprints } : {}),
			...(hydratedIds.length > 0 ? { hydrated_ids: hydratedIds } : {}),
			...(Object.keys(owed).length > 0 ? { replacing: owed } : {}),
			...(refusedIds.length > 0 ? { pending_photo_ids: refusedIds } : {}),
		};
		if (held && Object.keys(cursor).length === 0) return;
		await emit({ type: "STATE", stream: "photos", cursor });
	},
});
