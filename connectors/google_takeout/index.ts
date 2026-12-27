#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP Google Takeout Connector (v0.1.0) — file-based.
 *
 * Auth: none. User goes to https://takeout.google.com/, requests an archive,
 * downloads the .zip, extracts it into GOOGLE_TAKEOUT_DIR (defaults to
 * ~/.pdpp/imports/google_takeout/).
 *
 * Streams:
 *   - location_history (Location History/Records.json). A current export
 *     whose Timeline is kept on the phone has only Timeline/Settings.json,
 *     which holds no location records; that is reported, not parsed.
 *   - youtube_watch_history (YouTube and YouTube Music/history/watch-history.json)
 *   - search_history (My Activity/Search/MyActivity.json; searches only)
 *   - photos (Google Photos/ directory tree; Photos/ in older exports)
 *
 * A Takeout archive is a full snapshot, and a later archive can hold entries
 * that are no newer than the newest entry of an earlier one: a device that
 * was offline uploads its history late, an old photo is uploaded or scanned
 * later, a shared album is joined later, and two entries can share a
 * timestamp. So every stream emits every entry of the archive on every run
 * and never filters on the saved cursor. Record ids are derived from the
 * entry's own content (a photo's from its file's content hash), so an entry
 * imported before upserts itself. STATE still carries the latest timestamp
 * seen, for continuity with saved state; nothing reads it to skip entries.
 */

import { createHash } from "node:crypto";
import { createReadStream, existsSync, statSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { makeBlobUploadGapReporter } from "../../packages/polyfill-connectors/src/blob-upload-gap.ts";
import { connectorDiagnostic } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import type { CollectContext } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	emitDetailCoverage,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	contentTypeForFileName,
	DEFAULT_MAX_MEDIA_BYTES,
	type MediaHydrationResult,
	sanitizeHydrationError,
} from "../../packages/polyfill-connectors/src/local-media-blob-hydration.ts";
import {
	ExportFileError,
	NoListError,
	readJsonList,
} from "../../packages/polyfill-connectors/src/json-list.ts";
import {
	makeReferenceBlobUploader,
	ReferenceBlobUploadFailure,
	runtimeBlobUploadAvailable,
} from "../../packages/polyfill-connectors/src/reference-blob-uploader.ts";
import {
	MAX_REPLACEMENT_BYTES,
	trackReplacements,
} from "../../packages/polyfill-connectors/src/replace-records.ts";
import {
	adsLeftOutMessage,
	isAdEntry,
} from "../../packages/polyfill-connectors/src/youtube-watch-history.ts";
import {
	buildLocationRecord,
	buildPhotoRecord,
	buildSearchRecord,
	buildWatchHistoryRecord,
	formerSidecarFilename,
	indexSidecars,
	isUsablePhotoTime,
	locationTimestampMs,
	matchSidecarFilename,
	PHOTO_EXTENSIONS_RE,
	photoEventTimeMs,
	photoIdForContent,
	readJsonIf,
	type SidecarIndex,
	searchQuery,
	sidecarNeedsTitle,
} from "./parsers.ts";
import { validateRecord } from "./schemas.ts";
import type {
	GoogleTakeoutState,
	LocationPoint,
	PhotoMetadataFile,
	PhotoRecord,
	PhotoReplacements,
	SearchHistoryEntry,
	StreamTimestampState,
	WatchHistoryEntry,
} from "./types.ts";

// Types the shared media table doesn't name.
const EXTRA_MEDIA_TYPES: Record<string, string> = {
	avif: "image/avif",
	dng: "image/x-adobe-dng",
	mpeg: "video/mpeg",
	mpg: "video/mpeg",
	tif: "image/tiff",
	tiff: "image/tiff",
};
// Module-scoped regex (Biome useTopLevelRegex).
const FILE_TYPE_RE = /\.([a-z0-9]{1,5})$/i;
const SIDECAR_JSON_SUFFIX_RE = /\.json$/i;
// `Takeout 2`, `Takeout (1)`, `takeout-20240101T000000Z-001`; not `Takeout`.
const EXTRA_EXPORT_RE = /^takeout[-_ ()\dTZ]+$/i;

const STREAM_LABELS: Record<string, string> = {
	location_history: "location history entries",
	photos: "photos",
	search_history: "search history entries",
	youtube_watch_history: "YouTube watch history entries",
};

/** A file's type for a report: its ending when that looks like a type, never other parts of its name. */
function fileType(name: string): string {
	return FILE_TYPE_RE.exec(name)?.[1]?.toLowerCase() ?? "other";
}

function streamLabel(stream: string): string {
	return STREAM_LABELS[stream] ?? "items";
}

async function emitCoverageProgress(
	emit: CollectContext["emit"],
	input: {
		items?: number;
		reason:
			| "collected"
			| "records_not_found"
			| "photo_event_time_missing"
			| "photo_shape_refused"
			| "photo_blob_upload_incomplete"
			| "photo_blob_upload_too_large"
			| "photo_blob_upload_needs_attention"
			| "photo_file_read_incomplete";
		status: "collected" | "missing" | "partial";
		stream: string;
		unsupportedFiles?: number;
	},
): Promise<void> {
	const items = input.items ?? 0;
	const unsupportedFiles = input.unsupportedFiles ?? 0;
	connectorDiagnostic("google_takeout", "coverage", {
		items,
		reason: input.reason,
		status: input.status,
		stream: input.stream,
		unsupported_files: unsupportedFiles,
	});
	const label = streamLabel(input.stream);
	const unsupportedNote =
		unsupportedFiles > 0
			? ` (${unsupportedFiles} ${unsupportedFiles === 1 ? "file" : "files"} not supported)`
			: "";
	await emit({
		type: "PROGRESS",
		stream: input.stream,
		message:
			input.status !== "missing"
				? `Found ${items} ${label} in your Takeout export${unsupportedNote}`
				: `No ${label} found in your Takeout export`,
	});
}

/** Technical start-of-import facts go to the run log. The total is absent for a history, which is counted as it is read. */
function diagnoseEmitStart(
	stream: string,
	totalItems?: number,
	unsupportedFiles?: number,
): void {
	connectorDiagnostic("google_takeout", "emit_start", {
		stream,
		total_items: totalItems,
		unsupported_files: unsupportedFiles,
	});
}

async function emitImportStep(
	emit: CollectContext["emit"],
	stream: string,
	imported: number,
	total: number,
): Promise<void> {
	connectorDiagnostic("google_takeout", "emit_step", {
		item: imported,
		stream,
		total_items: total,
	});
	await emit({
		type: "PROGRESS",
		stream,
		count: imported,
		total,
		message: `Imported ${imported} of ${total} ${streamLabel(stream)}`,
	});
}

/**
 * Find a file or folder in every export there is. Google's zip unpacks to a
 * `Takeout` folder, so the person's import folder can hold that folder, its
 * contents, or an earlier export's contents beside a later `Takeout`. The
 * later one comes last, so that its records replace the earlier ones.
 */
function findInExports(importDir: string, ...path: string[]): string[] {
	return [join(importDir, ...path), join(importDir, "Takeout", ...path)].filter(
		(candidate) => existsSync(candidate),
	);
}

/** What is known of a history's files while they are read. */
interface HistoryRead {
	bytesRead: number;
	/** Absent when the size of a file isn't known. */
	bytesTotal?: number;
	/** Files that are damaged or don't hold the list. */
	unreadable: number;
	/** Of those, the ones that are good JSON of another shape. */
	withoutList: number;
	entriesRead: number;
}

/** The size of all files; it only serves the words, so no error ends the import. */
function totalSize(paths: string[]): number | undefined {
	try {
		return paths.reduce((sum, path) => sum + statSync(path).size, 0);
	} catch {
		return undefined;
	}
}

function startHistoryRead(paths: string[]): HistoryRead {
	const bytesTotal = totalSize(paths);
	return {
		bytesRead: 0,
		...(bytesTotal === undefined ? {} : { bytesTotal }),
		unreadable: 0,
		withoutList: 0,
		entriesRead: 0,
	};
}

/**
 * Every entry of the files, one file after another and never a whole file in
 * memory. A file that can't be read to its end gives what comes before that
 * place and is counted in `read`; when it is the only file, its error is
 * thrown then. `key` names the field that holds the list, if one does.
 */
async function* readEntries<T>(
	paths: string[],
	read: HistoryRead,
	key?: string,
): AsyncGenerator<T, void> {
	for (const path of paths) {
		const before = read.bytesRead;
		try {
			for await (const entry of readJsonList(path, key, (bytes) => {
				read.bytesRead = before + bytes;
			})) {
				read.entriesRead += 1;
				yield entry as T;
			}
		} catch (error) {
			if (error instanceof NoListError) read.withoutList += 1;
			else if (!(error instanceof ExportFileError) || paths.length === 1)
				throw error;
			read.unreadable += 1;
		}
	}
}

/** Tells how far the reading is. The number of entries isn't known before the end. */
async function emitReadStep(
	emit: CollectContext["emit"],
	stream: string,
	imported: number,
	read: HistoryRead,
): Promise<void> {
	connectorDiagnostic("google_takeout", "emit_step", {
		bytes_read: read.bytesRead,
		bytes_total: read.bytesTotal,
		item: imported,
		stream,
	});
	const share =
		read.bytesTotal === undefined
			? ""
			: ` (${Math.min(100, Math.floor((100 * read.bytesRead) / Math.max(1, read.bytesTotal)))}% of the export read)`;
	await emit({
		type: "PROGRESS",
		stream,
		count: imported,
		message: `Imported ${imported} ${streamLabel(stream)}${share}`,
	});
}

async function reportUnreadableHistory(
	emit: CollectContext["emit"],
	stream: string,
	read: HistoryRead,
): Promise<void> {
	const partial = read.entriesRead > 0 ? " Some entries were read." : "";
	await emit({
		type: "SKIP_RESULT",
		stream,
		reason: "history_files_unreadable",
		message: `Google Takeout contained ${read.unreadable} unreadable history file(s).${partial} This import is incomplete. Retry with a complete export.`,
	});
}

/**
 * Name the folders that are not read: a computer unpacks a second zip to
 * `Takeout 2` or `Takeout (1)` when `Takeout` is already there. A name with
 * other words in it may be private and is not repeated.
 */
async function reportFoldersLeftOut(
	ctx: CollectContext,
	importDir: string,
): Promise<void> {
	const entries = await readdir(importDir, { withFileTypes: true }).catch(
		() => [],
	);
	const names = entries
		.filter((entry) => entry.isDirectory() && EXTRA_EXPORT_RE.test(entry.name))
		.map((entry) => entry.name)
		.sort();
	if (names.length === 0) return;
	await ctx.progress(
		`Not imported: ${names.join(", ")}. Only the folder named Takeout is read. Move what is in the others into it and import again.`,
	);
}

function findLocationFiles(importDir: string): string[] {
	return [
		...findInExports(importDir, "Location History", "Records.json"),
		...findInExports(importDir, "Location History (Timeline)", "Records.json"),
	];
}

async function collectLocationHistory(
	ctx: CollectContext,
	importDir: string,
	streamState: StreamTimestampState | undefined,
): Promise<void> {
	const { emit, emitRecord } = ctx;
	const stream = "location_history";
	const files = findLocationFiles(importDir);
	if (files.length === 0 && findInExports(importDir, "Timeline").length > 0) {
		// Google moved Timeline to the owner's phone: Maps keeps the data on
		// the device, with only an optional encrypted backup on Google's
		// servers. Takeout's Timeline folder then holds Timeline settings
		// (Settings.json) and no location records. Say so instead of
		// reporting that the records went missing.
		await emitCoverageProgress(emit, {
			reason: "records_not_found",
			status: "missing",
			stream,
		});
		await emit({
			type: "SKIP_RESULT",
			stream,
			reason: "timeline_kept_on_device",
			message:
				"This Google Takeout export has a Timeline folder with Timeline settings but no location records: Google Maps keeps Timeline on your phone, and Takeout does not include it",
		});
		return;
	}
	if (files.length === 0) {
		await emitCoverageProgress(emit, {
			reason: "records_not_found",
			status: "missing",
			stream,
		});
		await emit({
			type: "SKIP_RESULT",
			stream,
			reason: "records_not_found",
			message:
				"Google Takeout location records were not found in the configured import directory",
		});
		return;
	}
	let latest: string | undefined = streamState?.last_timestamp;
	diagnoseEmitStart(stream);
	const read = startHistoryRead(files);
	let itemOrdinal = 0;
	let unreadable = 0;
	for await (const loc of readEntries<LocationPoint>(
		files,
		read,
		"locations",
	)) {
		itemOrdinal += 1;
		const tsUnixMs =
			loc !== null && typeof loc === "object" ? locationTimestampMs(loc) : null;
		if (tsUnixMs === null || Math.abs(tsUnixMs) > 8.64e15) {
			unreadable += 1;
			continue;
		}
		const ts = new Date(tsUnixMs).toISOString();
		await emitRecord(stream, { ...buildLocationRecord(loc, ts) });
		if (itemOrdinal % 10_000 === 0) {
			await emitReadStep(emit, stream, itemOrdinal, read);
		}
		if (!latest || ts > latest) {
			latest = ts;
		}
	}
	if (read.withoutList === files.length) {
		await emit({
			type: "SKIP_RESULT",
			stream,
			reason: "location_records_malformed",
			message:
				"Google Takeout location records were not an array. Export the location records again and retry.",
		});
		return;
	}
	if (read.unreadable > 0) {
		// Readable files are useful, but one malformed discovered file leaves the source incomplete.
		await emit({
			type: "SKIP_RESULT",
			stream,
			reason: "history_files_unreadable",
			message: `Google Takeout contained ${read.unreadable} unreadable location file(s).${read.entriesRead > 0 ? " Some entries were read." : ""} This import is incomplete. Export the unreadable files again and retry.`,
		});
		return;
	}
	await emitCoverageProgress(emit, {
		items: itemOrdinal - unreadable,
		reason: "collected",
		status: "collected",
		stream,
	});
	if (unreadable > 0) {
		await emit({
			type: "SKIP_RESULT",
			stream,
			reason: "location_records_malformed",
			message: `Google Takeout contained ${unreadable} unreadable location record(s) with no usable timestamp`,
		});
	}
	await emit({ type: "STATE", stream, cursor: { last_timestamp: latest } });
}

async function collectYoutubeWatchHistory(
	ctx: CollectContext,
	importDir: string,
	streamState: StreamTimestampState | undefined,
): Promise<void> {
	const { emit, emitRecord } = ctx;
	const stream = "youtube_watch_history";
	const files = findInExports(
		importDir,
		"YouTube and YouTube Music",
		"history",
		"watch-history.json",
	);
	if (files.length === 0) {
		await emitCoverageProgress(emit, {
			reason: "records_not_found",
			status: "missing",
			stream,
		});
		await emit({
			type: "SKIP_RESULT",
			stream,
			reason: "history_not_found",
			message:
				"Google Takeout watch history was not found in the configured import directory",
		});
		return;
	}
	let latest: string | undefined = streamState?.last_timestamp;
	diagnoseEmitStart(stream);
	const read = startHistoryRead(files);
	let ads = 0;
	let itemOrdinal = 0;
	for await (const e of readEntries<WatchHistoryEntry>(files, read)) {
		itemOrdinal += 1;
		if (isAdEntry(e)) {
			ads += 1;
		}
		const record = buildWatchHistoryRecord(e);
		if (!record) {
			continue;
		}
		await emitRecord(stream, { ...record });
		if (itemOrdinal % 10_000 === 0) {
			await emitReadStep(emit, stream, itemOrdinal, read);
		}
		if (!latest || record.watched_at > latest) {
			latest = record.watched_at;
		}
	}
	if (read.unreadable === 0) {
		await emitCoverageProgress(emit, {
			items: itemOrdinal - ads,
			reason: "collected",
			status: "collected",
			stream,
		});
	}
	const adsLeftOut = adsLeftOutMessage(ads);
	if (adsLeftOut) {
		await emit({ type: "PROGRESS", stream, message: adsLeftOut });
	}
	if (read.unreadable > 0) {
		await reportUnreadableHistory(emit, stream, read);
		return;
	}
	await emit({ type: "STATE", stream, cursor: { last_timestamp: latest } });
}

async function collectSearchHistory(
	ctx: CollectContext,
	importDir: string,
	streamState: StreamTimestampState | undefined,
): Promise<void> {
	const { emit, emitRecord } = ctx;
	const stream = "search_history";
	const files = findInExports(
		importDir,
		"My Activity",
		"Search",
		"MyActivity.json",
	);
	if (files.length === 0) {
		await emitCoverageProgress(emit, {
			reason: "records_not_found",
			status: "missing",
			stream,
		});
		await emit({
			type: "SKIP_RESULT",
			stream,
			reason: "history_not_found",
			message:
				"Google Takeout search history was not found in the configured import directory",
		});
		return;
	}
	let latest: string | undefined = streamState?.last_timestamp;
	diagnoseEmitStart(stream);
	const read = startHistoryRead(files);
	let notSearches = 0;
	let itemOrdinal = 0;
	for await (const e of readEntries<SearchHistoryEntry>(files, read)) {
		// The Search activity file also holds visited pages, notification
		// digests and notices; only searches belong in this stream.
		if (searchQuery(e) === null) {
			notSearches += 1;
			continue;
		}
		itemOrdinal += 1;
		const record = buildSearchRecord(e);
		if (!record) {
			continue;
		}
		await emitRecord(stream, { ...record });
		if (itemOrdinal % 10_000 === 0) {
			await emitReadStep(emit, stream, itemOrdinal, read);
		}
		if (!latest || record.timestamp > latest) {
			latest = record.timestamp;
		}
	}
	connectorDiagnostic("google_takeout", "search_activity", {
		not_searches: notSearches,
		searches: itemOrdinal,
	});
	if (read.unreadable === 0) {
		await emitCoverageProgress(emit, {
			items: itemOrdinal,
			reason: "collected",
			status: "collected",
			stream,
		});
	}
	if (notSearches > 0) {
		await emit({
			type: "PROGRESS",
			stream,
			message: `Left out ${notSearches} other Search activity ${notSearches === 1 ? "entry" : "entries"}, such as visited pages and notifications`,
		});
	}
	if (read.unreadable > 0) {
		await reportUnreadableHistory(emit, stream, read);
		return;
	}
	await emit({ type: "STATE", stream, cursor: { last_timestamp: latest } });
}

interface DiscoveredPhotoFile {
	dir: string;
	name: string;
}

/** One folder's sidecar files; `index` is made when its first photo is read. */
interface FolderSidecars {
	index?: SidecarIndex;
	names: string[];
}

/** The title inside each sidecar whose name was cut; null for a damaged file. */
async function readCutSidecarTitles(
	dir: string,
	names: readonly string[],
): Promise<Map<string, string | null>> {
	const titles = new Map<string, string | null>();
	// One file at a time: a folder can hold thousands, and opening them all at
	// once runs out of file handles.
	for (const name of names.filter(sidecarNeedsTitle)) {
		try {
			const sidecar = (await readJsonIf(
				join(dir, name),
			)) as PhotoMetadataFile | null;
			titles.set(name, String(sidecar?.title ?? ""));
		} catch (error) {
			if (!(error instanceof ExportFileError)) {
				throw error;
			}
			titles.set(name, null);
		}
	}
	return titles;
}

async function resolveSidecarMetadata(
	file: DiscoveredPhotoFile,
	sidecarsByDir: Map<string, FolderSidecars>,
): Promise<PhotoMetadataFile | "damaged" | null> {
	const folder = sidecarsByDir.get(file.dir);
	if (!folder) {
		return null;
	}
	folder.index ??= indexSidecars(
		folder.names,
		await readCutSidecarTitles(file.dir, folder.names),
	);
	const sidecarName = matchSidecarFilename(file.name, folder.index);
	if (!sidecarName) {
		return null;
	}
	try {
		return (await readJsonIf(
			join(file.dir, sidecarName),
		)) as PhotoMetadataFile | null;
	} catch (error) {
		if (error instanceof ExportFileError) {
			return "damaged";
		}
		throw error;
	}
}

/**
 * Resolve a media file's event timestamp. Prefers sidecar metadata; falls
 * back to filesystem mtime (stable across re-runs) rather than "now" when
 * no sidecar or usable timestamp exists — a missing sidecar is expected
 * (edited variants, export gaps), not an error. A failed stat leaves the
 * discovered photo unread and must prevent the scan from checkpointing.
 * Return null only for an unusable mtime; never substitute the run clock.
 */
async function resolvePhotoEventTimeMs(
	file: DiscoveredPhotoFile,
	metadata: PhotoMetadataFile | null,
): Promise<number | "unreadable" | null> {
	const fromMetadata = metadata ? photoEventTimeMs(metadata) : null;
	if (fromMetadata !== null) {
		return fromMetadata;
	}
	// Only a file-level filesystem failure is skippable; an unrelated
	// exception or process-wide resource failure must stop the scan.
	try {
		const stats = await stat(join(file.dir, file.name));
		return isUsablePhotoTime(stats.mtimeMs) ? stats.mtimeMs : null;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | null)?.code;
		if (
			code &&
			[
				"ENOENT",
				"EACCES",
				"EPERM",
				"EIO",
				"ENOTDIR",
				"EISDIR",
				"ELOOP",
				"ESTALE",
			].includes(code)
		) {
			return "unreadable";
		}
		throw error;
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
 * it sends. There is no local size threshold to strand a large original.
 * A 413 from the deployment is reported as its own size refusal, distinct
 * from other upload failures, so the caller can name it and save the item
 * for the next run.
 */
async function hydratePhotoOriginal(args: {
	connectorId: string;
	fileName: string;
	filePath: string;
}): Promise<PhotoOriginalHydration> {
	try {
		// A file that vanished or cannot be statted is an unreadable file (an
		// incomplete scan), not an upload failure.
		await stat(args.filePath);
		const hash = createHash("sha256");
		let sizeBytes = 0;
		for await (const chunk of createReadStream(args.filePath, {
			highWaterMark: 1024 * 1024,
		})) {
			const bytes = chunk as Buffer;
			hash.update(bytes);
			sizeBytes += bytes.byteLength;
		}
		const contentSha256 = hash.digest("hex");
		const rsUrl = process.env.PDPP_RS_URL || process.env.RS_URL;
		const uploadToken = process.env.PDPP_BLOB_UPLOAD_TOKEN;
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
						mimeType:
							EXTRA_MEDIA_TYPES[fileType(args.fileName)] ??
							contentTypeForFileName(args.fileName),
						// The server serves a file only through the record it belongs to.
						recordKey: photoIdForContent(contentSha256),
						stream: "photos",
					})
				: null;
			return {
				blobRef,
				contentSha256,
				hydrationError: null,
				hydrationStatus: blobRef ? "hydrated" : "unavailable",
				sizeBytes,
			};
		} catch (err) {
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

/** The parts of a record that a delete needs. */
type FormerRecord = Pick<PhotoRecord, "event_time" | "id">;

// Only identifiers and the former record's actual timestamp belong in a position.
const PHOTO_ID_RE = /^[0-9a-f]{24}$/;
function savedPhotoReplacements(value: unknown): PhotoReplacements {
	const kept: PhotoReplacements = {};
	if (!value || typeof value !== "object" || Array.isArray(value)) return kept;
	for (const [id, pair] of Object.entries(value)) {
		if (!PHOTO_ID_RE.test(id) || !Array.isArray(pair) || pair.length !== 2)
			continue;
		const [eventTime, by] = pair;
		if (
			typeof eventTime !== "string" ||
			!Number.isFinite(Date.parse(eventTime)) ||
			new Date(eventTime).toISOString() !== eventTime ||
			!Array.isArray(by) ||
			!by.length ||
			!by.every(
				(next) =>
					typeof next === "string" && PHOTO_ID_RE.test(next) && next !== id,
			)
		)
			continue;
		kept[id] = [eventTime, [...new Set<string>(by)]];
	}
	return kept;
}

/**
 * A file over 25 MiB was once not read, so its record got an id made from its
 * date and name instead of its content. That record has to be deleted, or the
 * file is there twice. The date is the one that such an import took.
 */
async function formerLargeFileRecord(
	file: DiscoveredPhotoFile,
	sidecars: readonly string[],
): Promise<FormerRecord | null> {
	const sidecarName = formerSidecarFilename(file.name, sidecars);
	const sidecar = sidecarName
		? await readJsonIf(join(file.dir, sidecarName)).catch(() => null)
		: null;
	const ms = await resolvePhotoEventTimeMs(
		file,
		sidecar as PhotoMetadataFile | null,
	);
	return typeof ms === "number"
		? buildPhotoRecord(file.name, new Date(ms).toISOString(), null)
		: null;
}

/** What a photo gets from its details file only. Without one, all are null. */
const DETAIL_FIELDS = [
	"title",
	"description",
	"latitude",
	"longitude",
	"altitude",
];

/**
 * Build one photos record for a discovered media file: locate its sidecar
 * (best-effort, tolerant of missing/mismatched-suffix sidecars), resolve
 * event time, and stream the original bytes to a blob, however large. Null when the
 * file has no resolvable event time (see resolvePhotoEventTimeMs).
 */
async function buildPhotoRecordForFile(
	file: DiscoveredPhotoFile,
	sidecarsByDir: Map<string, FolderSidecars>,
	reportBlobUploadGap: () => Promise<void>,
): Promise<
	| {
			detailsDamaged: boolean;
			formerRecord: FormerRecord | null;
			hasDetails: boolean;
			record: PhotoRecord;
			retryableUpload: boolean;
			ownerActionUpload: boolean;
			sizeRefused: boolean;
	  }
	| "unreadable"
	| null
> {
	const sidecar = await resolveSidecarMetadata(file, sidecarsByDir);
	const metadata = sidecar === "damaged" ? null : sidecar;
	const tsMs = await resolvePhotoEventTimeMs(file, metadata);
	if (tsMs === null || tsMs === "unreadable") {
		return tsMs;
	}
	const ts = new Date(tsMs).toISOString();
	const hydration = await hydratePhotoOriginal({
		connectorId: "https://registry.pdpp.dev/connectors/google-takeout",
		fileName: file.name,
		filePath: join(file.dir, file.name),
	});
	// A valid sidecar can bypass a timestamp stat. If the media disappears
	// before the hydration read, this is still an incomplete scan.
	if (
		hydration.hydrationStatus === "failed" &&
		hydration.contentSha256 === null
	) {
		return "unreadable";
	}
	if (hydration.hydrationStatus === "unavailable") {
		await reportBlobUploadGap();
	}

	const base = buildPhotoRecord(
		file.name,
		ts,
		hydration.contentSha256,
		metadata,
	);
	return {
		detailsDamaged: sidecar === "damaged",
		formerRecord:
			(hydration.sizeBytes ?? 0) > DEFAULT_MAX_MEDIA_BYTES
				? await formerLargeFileRecord(
						file,
						sidecarsByDir.get(file.dir)?.names ?? [],
					)
				: null,
		hasDetails: metadata !== null,
		retryableUpload:
			hydration.retryable === true && hydration.sizeRefused !== true,
		ownerActionUpload:
			hydration.hydrationStatus === "failed" &&
			hydration.retryable !== true &&
			hydration.sizeRefused !== true,
		sizeRefused: hydration.sizeRefused === true,
		record: {
			...base,
			blob_ref: hydration.blobRef,
			content_sha256: hydration.blobRef?.sha256 ?? hydration.contentSha256,
			hydration_error: hydration.hydrationError,
			hydration_status: hydration.hydrationStatus,
			size_bytes: hydration.blobRef?.size_bytes ?? hydration.sizeBytes,
		},
	};
}

const REPORTED_UPLOADS_MAX = 20;

async function emitPhotos(
	ctx: CollectContext,
	mediaEntries: DiscoveredPhotoFile[],
	sidecarsByDir: Map<string, FolderSidecars>,
	savedLatest: string | undefined,
	storedWithDetails: Set<string>,
	replacing: PhotoReplacements,
): Promise<{
	latest: string | undefined;
	processedItems: number;
	missingTimeCount: number;
	refusedPhotos: number;
	retryableUploads: number;
	reportedRetryableUploads: number;
	owedUploadIds: string[];
	ownerActionUploads: number;
	sizeRefusedIds: string[];
	unreadableFiles: number;
	damagedDetails: number;
}> {
	const { emit } = ctx;
	const stream = "photos";
	const replacements = trackReplacements(ctx, validateRecord, stream);
	let latest: string | undefined = savedLatest;
	let processedItems = 0;
	let missingTimeCount = 0;
	let retryableUploads = 0;
	let reportedRetryableUploads = 0;
	const owedUploadIds = new Set<string>();
	const recoveredUploadIds = new Set<string>();
	let ownerActionUploads = 0;
	const sizeRefusedIds: string[] = [];
	let unreadableFiles = 0;
	let damagedDetails = 0;
	// An album holds a second copy of a photo, often without the details file.
	const idsWithDetails = new Set<string>();
	const currentIds = new Set<string>();
	const mismatchedFormerDates = new Set<string>();
	// Old ids of files that have no details file, so the old record has none of
	// its own that could get lost.
	const formerWithoutDetails = new Set<string>();
	const formerWithDetails = new Set<string>();
	let refusedPhotos = 0;
	const reportBlobUploadGap = makeBlobUploadGapReporter({
		connector: "google_takeout",
		emit,
		stream,
	});

	for (const file of mediaEntries) {
		processedItems += 1;
		const result = await buildPhotoRecordForFile(
			file,
			sidecarsByDir,
			reportBlobUploadGap,
		);
		if (result === "unreadable") {
			unreadableFiles += 1;
			continue;
		}
		if (!result) {
			missingTimeCount += 1;
			continue;
		}

		const { record, retryableUpload, ownerActionUpload, sizeRefused } = result;
		currentIds.add(record.id);
		// Join every candidate for one old id before asking the shared guard.
		// Selection, shape, and the richer-copy rule may all hold a target back.
		const former = result.formerRecord;
		if (former && former.id !== record.id) {
			const [eventTime, by] = replacing[former.id] ?? [former.event_time, []];
			if (eventTime !== former.event_time) mismatchedFormerDates.add(former.id);
			replacing[former.id] = [eventTime, [...new Set([...by, record.id])]];
			(result.hasDetails || result.detailsDamaged
				? formerWithDetails
				: formerWithoutDetails
			).add(former.id);
		}
		// A record that breaks a limit is refused, so its details aren't stored.
		const valid = validateRecord(stream, { ...record }).ok;
		const fits =
			Buffer.byteLength(JSON.stringify(record)) + 4096 <= MAX_REPLACEMENT_BYTES;
		const detailsAccepted = result.hasDetails && valid && fits;
		if (detailsAccepted) {
			idsWithDetails.add(record.id);
		} else if (idsWithDetails.has(record.id)) {
			continue;
		}
		if (retryableUpload) retryableUploads += 1;
		if (ownerActionUpload) ownerActionUploads += 1;
		if (sizeRefused) sizeRefusedIds.push(record.id);
		// A record is replaced whole, so this copy would take away the details an
		// earlier import stored. Its file has been uploaded, or counted above.
		if (!result.hasDetails && storedWithDetails.has(record.id)) continue;
		if (result.detailsDamaged) damagedDetails += 1;
		// Do not send a record outside the person's selection. The archive is
		// reread next time; a withheld record must not hold the waiting pairs back.
		const selected = ctx.isRecordSelected?.(stream, { ...record }) !== false;
		if (selected) {
			if (
				retryableUpload &&
				valid &&
				fits &&
				record.content_sha256 &&
				ctx.itemNotRead &&
				// Many at once is an outage: one notice for all, and the place waits.
				reportedRetryableUploads < REPORTED_UPLOADS_MAX
			) {
				await ctx.itemNotRead({
					stream,
					recordKey: record.id,
					reason: "temporary_unavailable",
					locator: { kind: "google_takeout.photo_original" },
					message:
						"A photo original could not be uploaded. Retry to upload its bytes.",
					otherwise: {
						reason: "photo_blob_upload_incomplete",
						diagnostics: { retryable_upload_count: 1 },
						recovery_hint: { action: "retry_by_runtime", retryable: true },
					},
				});
				reportedRetryableUploads += 1;
				owedUploadIds.add(record.id);
			}
			// A refused record is not sent: the runtime's notice would cost this
			// stream its STATE. The next run reads the whole archive again.
			if (valid) {
				// Without its details or its bytes this copy must not replace one that
				// has them. An uploaded export has no memory of an earlier one.
				const missingFields = [
					...(result.hasDetails ? [] : DETAIL_FIELDS),
					...(record.blob_ref ? [] : ["blob_ref"]),
				];
				await replacements.emitRecord(
					{ ...record },
					{ incomplete: retryableUpload, missingFields },
				);
				if (detailsAccepted) storedWithDetails.add(record.id);
				if (fits && record.hydration_status === "hydrated" && record.blob_ref)
					recoveredUploadIds.add(record.id);
			} else refusedPhotos += 1;
		}

		if (processedItems % 10_000 === 0) {
			await emitImportStep(emit, stream, processedItems, mediaEntries.length);
		}

		if (!latest || record.event_time > latest) {
			latest = record.event_time;
		}
	}
	// Recover only this connector's selected original gap.
	for (const gap of ctx.detailGaps ?? []) {
		if (
			gap.stream !== stream ||
			gap.detail_locator?.kind !== "google_takeout.photo_original" ||
			!recoveredUploadIds.has(String(gap.record_key)) ||
			owedUploadIds.has(String(gap.record_key))
		)
			continue;
		await emit({
			type: "DETAIL_GAP_RECOVERED",
			stream,
			gap_id: gap.gap_id,
			reference_only: true,
			...(gap.lease_id ? { lease_id: gap.lease_id } : {}),
		});
	}
	// Some current id is itself a former id: never delete it, even if its
	// current record was filtered or the poorer copy was not sent today.
	for (const id of currentIds) delete replacing[id];
	// Unknown files could still require an old identity. Only settle pairs
	// after a readable inventory, and only after all new emissions.
	if (unreadableFiles === 0 && missingTimeCount === 0) {
		for (const [id, [event_time, by]] of Object.entries(replacing)) {
			// The old record may hold details that this archive does not have.
			const oldHasNone =
				formerWithoutDetails.has(id) && !formerWithDetails.has(id);
			const losesDetails =
				!oldHasNone && !by.every((next) => storedWithDetails.has(next));
			if (
				!mismatchedFormerDates.has(id) &&
				!losesDetails &&
				// It has no file either: it was over the size limit of that time.
				(await replacements.replace(
					{ deleted: true, event_time, id },
					by,
					oldHasNone,
				))
			)
				delete replacing[id];
		}
	}
	const waiting = Object.keys(replacing).length;
	if (waiting > 0) {
		await emit({
			type: "PROGRESS",
			stream,
			message: `${waiting} older photo record(s) stay until all their replacements can be stored.`,
		});
	}

	return {
		latest,
		processedItems,
		missingTimeCount,
		refusedPhotos,
		retryableUploads,
		reportedRetryableUploads,
		owedUploadIds: [...owedUploadIds],
		ownerActionUploads,
		sizeRefusedIds,
		unreadableFiles,
		damagedDetails,
	};
}

/**
 * Enumerate each export's photos tree once, splitting entries into candidate
 * photo/video files and per-directory JSON filename lists (sidecars).
 * Non-media, non-JSON files (e.g. per-album metadata.json is included in the
 * JSON list; genuinely unsupported extensions are counted by type, never
 * per-file diagnostics that could carry a real filename).
 */
async function discoverPhotoFiles(photosDirs: readonly string[]): Promise<{
	mediaEntries: DiscoveredPhotoFile[];
	sidecarsByDir: Map<string, FolderSidecars>;
	unsupportedTypes: Record<string, number>;
}> {
	const trees = await Promise.all(
		photosDirs.map((dir) =>
			readdir(dir, { recursive: true, withFileTypes: true }),
		),
	);
	const mediaEntries: DiscoveredPhotoFile[] = [];
	const sidecarsByDir = new Map<string, FolderSidecars>();
	const unsupportedTypes: Record<string, number> = {};

	for (const entry of trees.flat()) {
		if (!entry.isFile()) {
			continue;
		}
		// Already the full path of the entry's folder; it needs no join.
		const { parentPath } = entry;
		if (SIDECAR_JSON_SUFFIX_RE.test(entry.name)) {
			const folder = sidecarsByDir.get(parentPath);
			if (folder) {
				folder.names.push(entry.name);
			} else {
				sidecarsByDir.set(parentPath, { names: [entry.name] });
			}
			continue;
		}
		if (PHOTO_EXTENSIONS_RE.test(entry.name)) {
			mediaEntries.push({ dir: parentPath, name: entry.name });
		} else {
			const type = fileType(entry.name);
			unsupportedTypes[type] = (unsupportedTypes[type] ?? 0) + 1;
		}
	}

	return { mediaEntries, sidecarsByDir, unsupportedTypes };
}

/**
 * A current English Takeout export puts Google Photos under
 * "Google Photos/"; older exports used "Photos/". Localized folder names
 * are not handled: this change has no evidence for them.
 */
function findPhotosDirs(importDir: string): string[] {
	return [
		...findInExports(importDir, "Photos"),
		...findInExports(importDir, "Google Photos"),
	];
}

async function collectPhotos(
	ctx: CollectContext,
	importDir: string,
	streamState: StreamTimestampState | undefined,
): Promise<void> {
	const { emit } = ctx;
	const stream = "photos";
	const photosDirs = findPhotosDirs(importDir);

	if (photosDirs.length === 0) {
		await emitCoverageProgress(emit, {
			reason: "records_not_found",
			status: "missing",
			stream,
		});
		await emit({
			type: "SKIP_RESULT",
			stream,
			reason: "photos_not_found",
			message:
				"No Google Photos (or Photos) folder was found in the configured Google Takeout import directory",
		});
		return;
	}

	const savedLatest = streamState?.last_timestamp;

	let discovered: Awaited<ReturnType<typeof discoverPhotoFiles>>;
	try {
		discovered = await discoverPhotoFiles(photosDirs);
	} catch (err) {
		// Directory errors can contain local paths; never forward them verbatim.
		await emit({
			type: "SKIP_RESULT",
			stream,
			reason: "directory_read_failed",
			message: `Google Takeout Photos directory could not be read: ${sanitizeHydrationError(err instanceof Error ? err.message : String(err))}`,
			recovery_hint: { action: "retry_by_runtime", retryable: true },
		});
		return;
	}
	const { sidecarsByDir, mediaEntries, unsupportedTypes } = discovered;
	const unsupportedCount = Object.values(unsupportedTypes).reduce(
		(sum, count) => sum + count,
		0,
	);
	diagnoseEmitStart(stream, mediaEntries.length, unsupportedCount);

	const storedWithDetails = new Set(streamState?.ids_with_details);
	const replacing = savedPhotoReplacements(streamState?.replacing);
	const {
		latest,
		missingTimeCount,
		refusedPhotos,
		retryableUploads,
		reportedRetryableUploads,
		owedUploadIds,
		ownerActionUploads,
		sizeRefusedIds,
		unreadableFiles,
		damagedDetails,
	} = await emitPhotos(
		ctx,
		mediaEntries,
		sidecarsByDir,
		savedLatest,
		storedWithDetails,
		replacing,
	);
	// Told as progress, not as a skip: a skip makes the host drop this stream's
	// STATE, and with it `ids_with_details` and `pending_photo_ids`. The host
	// takes STREAM_EVIDENCE only for a stream with a parent, which this has not.
	if (unsupportedCount > 0) {
		const types = Object.entries(unsupportedTypes)
			.sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
			.map(([type, count]) => `${type} (${count})`)
			.join(", ");
		await emit({
			type: "PROGRESS",
			stream,
			message:
				unsupportedCount === 1
					? `1 file in your Google Photos export was not imported because its type is not supported: ${types}.`
					: `${unsupportedCount} files in your Google Photos export were not imported because their type is not supported: ${types}.`,
		});
	}
	if (damagedDetails > 0) {
		await emit({
			type: "PROGRESS",
			stream,
			message: `${damagedDetails} ${damagedDetails === 1 ? "photo or video was" : "photos or videos were"} imported without date taken, place and description, because the file with these details is damaged. Download the export again.`,
		});
	}
	// These files stay as they are, so a skip would cost the STATE on every run.
	if (missingTimeCount > 0) {
		await emit({
			type: "PROGRESS",
			stream,
			message: `${missingTimeCount} ${missingTimeCount === 1 ? "photo or video was" : "photos or videos were"} not imported, because Google Takeout gave no usable date for ${missingTimeCount === 1 ? "it" : "them"}.`,
		});
	}
	if (refusedPhotos > 0) {
		await emit({
			type: "PROGRESS",
			stream,
			message: `${refusedPhotos} ${refusedPhotos === 1 ? "photo or video was" : "photos or videos were"} not imported with ${refusedPhotos === 1 ? "its" : "their"} details, because the details in the export have an unexpected form.`,
		});
	}
	const pendingPhotoIds = [...new Set(sizeRefusedIds)].sort();
	if (pendingPhotoIds.length > 0) {
		await emit({
			type: "PROGRESS",
			stream,
			message: `${pendingPhotoIds.length} ${pendingPhotoIds.length === 1 ? "photo or video is" : "photos or videos are"} larger than this service accepts, so the original was not uploaded. The next import tries again.`,
		});
	}
	if (retryableUploads > reportedRetryableUploads) {
		await emit({
			type: "SKIP_RESULT",
			stream,
			reason: "photo_blob_upload_incomplete",
			message:
				"Some Google Takeout photos or videos could not be uploaded. Retry to upload their bytes.",
			diagnostics: {
				retryable_upload_count: retryableUploads - reportedRetryableUploads,
			},
			recovery_hint: { action: "retry_by_runtime", retryable: true },
		});
	}
	if (ownerActionUploads > 0) {
		await emit({
			type: "SKIP_RESULT",
			stream,
			reason: "photo_blob_upload_needs_attention",
			message:
				"Some Google Takeout photos or videos could not be uploaded. Check the upload setup before trying again.",
			diagnostics: { owner_action_upload_count: ownerActionUploads },
			recovery_hint: { action: "manual_action_required", retryable: false },
		});
	}
	if (unreadableFiles > 0) {
		await emit({
			type: "SKIP_RESULT",
			stream,
			reason: "photo_file_read_incomplete",
			message:
				"Some Google Takeout photos or videos could not be read. Retry to import them.",
			diagnostics: { unreadable_file_count: unreadableFiles },
			recovery_hint: { action: "retry_by_runtime", retryable: true },
		});
	}
	const reason =
		unreadableFiles > 0
			? "photo_file_read_incomplete"
			: pendingPhotoIds.length > 0
				? "photo_blob_upload_too_large"
				: retryableUploads > 0
					? "photo_blob_upload_incomplete"
					: ownerActionUploads > 0
						? "photo_blob_upload_needs_attention"
						: missingTimeCount > 0
							? "photo_event_time_missing"
							: refusedPhotos > 0
								? "photo_shape_refused"
								: "collected";
	const partial = reason !== "collected";
	await emitCoverageProgress(emit, {
		items:
			mediaEntries.length - missingTimeCount - refusedPhotos - unreadableFiles,
		reason,
		status: partial ? "partial" : "collected",
		stream,
		unsupportedFiles: unsupportedCount,
	});
	const leftBehind = missingTimeCount + refusedPhotos;
	if (leftBehind > 0 || owedUploadIds.length > 0) {
		await emitDetailCoverage(ctx, {
			stream,
			stateStream: stream,
			requiredKeys: owedUploadIds,
			hydratedKeys: [],
			considered: mediaEntries.length,
			covered: Math.max(
				0,
				mediaEntries.length -
					leftBehind -
					unreadableFiles -
					reportedRetryableUploads,
			),
		});
	}
	// Unknown files and unreported or owner-action failures still hold the place.
	// A durable item gap can coexist with metadata memory; a host without gap
	// support receives the existing plain skip and retains its old place.
	const holdsCheckpoint =
		unreadableFiles > 0 ||
		retryableUploads > reportedRetryableUploads ||
		ownerActionUploads > 0;
	if (!holdsCheckpoint) {
		await emit({
			type: "STATE",
			stream,
			cursor: {
				last_timestamp: latest,
				...(storedWithDetails.size > 0
					? { ids_with_details: [...storedWithDetails].sort() }
					: {}),
				...(pendingPhotoIds.length > 0
					? { pending_photo_ids: pendingPhotoIds }
					: {}),
				...(Object.keys(replacing).length > 0 ? { replacing } : {}),
			},
		});
	}
}

/** Run one stream's import; a file that is there but can't be read is said so, and the other streams go on. */
async function collectStream(
	ctx: CollectContext,
	stream: string,
	collect: () => Promise<void>,
): Promise<void> {
	if (!ctx.requested.has(stream)) {
		return;
	}
	try {
		await collect();
	} catch (error) {
		if (!(error instanceof ExportFileError)) {
			throw error;
		}
		await ctx.emit({
			type: "SKIP_RESULT",
			stream,
			reason: error.damaged ? "export_file_damaged" : "export_file_unreadable",
			message:
				error.damaged && error.partly
					? "Some entries were read before the damage; this import is incomplete. Download the export again."
					: error.message,
		});
	}
}

runConnector({
	name: "google_takeout",
	validateRecord,
	isTombstone: (stream, data) => stream === "photos" && data.deleted === true,
	async collect(ctx) {
		const importDir =
			process.env.GOOGLE_TAKEOUT_DIR ||
			join(homedir(), ".pdpp/imports/google_takeout");
		const state = ctx.state as GoogleTakeoutState;
		await reportFoldersLeftOut(ctx, importDir);
		await collectStream(ctx, "location_history", () =>
			collectLocationHistory(ctx, importDir, state.location_history),
		);
		await collectStream(ctx, "youtube_watch_history", () =>
			collectYoutubeWatchHistory(ctx, importDir, state.youtube_watch_history),
		);
		await collectStream(ctx, "search_history", () =>
			collectSearchHistory(ctx, importDir, state.search_history),
		);
		await collectStream(ctx, "photos", () =>
			collectPhotos(ctx, importDir, state.photos),
		);
	},
});
