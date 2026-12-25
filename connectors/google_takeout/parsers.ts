// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Pure parsers for the Google Takeout connector. Kept free of runtime I/O
// orchestration so they can be unit-tested in isolation (see parsers.test.ts).
// File-existence checks and the emit loop live in index.ts.

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { buildWatchHistoryRecord as sharedBuildWatchHistoryRecord } from "../../packages/polyfill-connectors/src/youtube-watch-history.ts";
import type {
	LocationPoint,
	LocationRecord,
	PhotoMetadataFile,
	PhotoRecord,
	SearchHistoryEntry,
	SearchRecord,
	WatchHistoryEntry,
	WatchHistoryRecord,
} from "./types.ts";

// E7-scaled geo coords from Google's Android location schema: multiply by 1e-7.
const GOOGLE_E7_DIVISOR = 1e7;
const GOOGLE_E7_MAX = 180 * GOOGLE_E7_DIVISOR;
// Length of sha256-derived record IDs — 24 hex chars = 96 bits of entropy.
const RECORD_ID_HASH_LENGTH = 24;

// Module-level regex (Biome useTopLevelRegex).
export const SEARCHED_FOR_PREFIX_RE = /^Searched for /;
const GOOGLE_HOST_RE = /^(?:www\.)?google\.[a-z]{2,3}(?:\.[a-z]{2})?$/;

export function hashId(s: string): string {
	return createHash("sha256")
		.update(s)
		.digest("hex")
		.slice(0, RECORD_ID_HASH_LENGTH);
}

/** An export file that is there but gave no data: cut off, or not readable. */
export class ExportFileError extends Error {
	readonly damaged: boolean;

	constructor(damaged: boolean) {
		super(
			damaged
				? "This file is damaged or incomplete. Download the export again."
				: "This file is in the export but could not be read, so nothing from it was imported.",
		);
		this.damaged = damaged;
	}
}

/** The file's JSON, or null when there is no such file. Throws ExportFileError for a file that is there but can't be read. */
export async function readJsonIf(path: string): Promise<unknown> {
	if (!existsSync(path)) {
		return null;
	}
	try {
		return JSON.parse(await readFile(path, "utf8")) as unknown;
	} catch (error) {
		throw new ExportFileError(error instanceof SyntaxError);
	}
}

/**
 * Resolve a Google location point's absolute timestamp (Unix ms). Google
 * exports use either `timestampMs` (older) or ISO `timestamp` (newer).
 * Returns null when neither is usable.
 */
export function locationTimestampMs(loc: LocationPoint): number | null {
	if (typeof loc.timestampMs === "string") {
		const n = Number.parseInt(loc.timestampMs, 10);
		return Number.isFinite(n) ? n : null;
	}
	if (loc.timestamp) {
		const n = Date.parse(loc.timestamp);
		return Number.isNaN(n) ? null : n;
	}
	return null;
}

/**
 * Some exports hold a negative coordinate as an unsigned 32-bit number, which
 * is above 180 degrees and so can't be a place.
 */
export function scaleE7(v: number | undefined): number | null {
	if (typeof v !== "number") return null;
	return (v > GOOGLE_E7_MAX ? v - 2 ** 32 : v) / GOOGLE_E7_DIVISOR;
}

/**
 * Build a location_history record from a raw LocationPoint at a given ISO
 * timestamp. Caller is responsible for the since-cursor filter.
 */
export function buildLocationRecord(
	loc: LocationPoint,
	iso: string,
): LocationRecord {
	const lat = scaleE7(loc.latitudeE7);
	const lon = scaleE7(loc.longitudeE7);
	return {
		id: hashId(`loc|${iso}|${lat}|${lon}`),
		timestamp: iso,
		latitude: lat,
		longitude: lon,
		accuracy_meters: loc.accuracy ?? null,
		activity_type: loc.activity?.[0]?.activity?.[0]?.type ?? null,
		velocity_mps: loc.velocity ?? null,
		altitude_m: loc.altitude ?? null,
	};
}

/**
 * Build a youtube_watch_history record from a raw WatchHistoryEntry. Returns
 * null if the entry is missing a timestamp.
 *
 * Delegates to the shared library module (src/youtube-watch-history.ts),
 * which the `youtube` connector's manual-import reads the same file format
 * through — see D9 in docs/migration/connector-cutover/CONTRACTS.md. Kept
 * as a re-export here so existing imports of `./parsers.ts` (this
 * connector's tests, index.ts) do not need to change.
 */
export function buildWatchHistoryRecord(
	e: WatchHistoryEntry,
): WatchHistoryRecord | null {
	return sharedBuildWatchHistoryRecord(e);
}

function queryFromSearchUrl(url: string | undefined): string | null {
	if (!url) {
		return null;
	}
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return null;
	}
	if (!GOOGLE_HOST_RE.test(parsed.hostname) || parsed.pathname !== "/search") {
		return null;
	}
	return parsed.searchParams.get("q") || null;
}

/**
 * The query of a My Activity → Search entry, or null when the entry is not
 * a search. The Search activity file also holds visited result pages
 * ("Visited …", linking to google.com/url), notification digests ("2
 * notifications") and Google notices, none of which is a query. An English
 * export titles a search "Searched for <query>"; any export links it to
 * google.<tld>/search?q=<query>, which also covers localized titles. The
 * English title wins when both exist, so ids of searches imported before
 * stay the same.
 */
export function searchQuery(e: SearchHistoryEntry): string | null {
	const title = e.title ?? "";
	if (SEARCHED_FOR_PREFIX_RE.test(title)) {
		return title.replace(SEARCHED_FOR_PREFIX_RE, "");
	}
	return queryFromSearchUrl(e.titleUrl);
}

/**
 * Build a search_history record from a raw SearchHistoryEntry. Returns null
 * if the entry is missing a timestamp or is not a search (see searchQuery).
 */
export function buildSearchRecord(e: SearchHistoryEntry): SearchRecord | null {
	const ts = e.time || null;
	if (!ts) {
		return null;
	}
	const query = searchQuery(e);
	if (query === null) {
		return null;
	}
	return {
		id: hashId(`gs|${ts}|${query}`),
		timestamp: ts,
		query,
		product: e.header || null,
	};
}

/** Keep event times inside the four-digit RFC 3339 year range. */
export function isUsablePhotoTime(ms: number): boolean {
	return (
		Number.isFinite(ms) && ms >= -62_167_219_200_000 && ms < 253_402_300_800_000
	);
}

/**
 * Parse one Takeout sidecar time object. Takeout writes `timestamp` as a
 * string of Unix seconds ("1717600000") beside a human-readable
 * `formatted` string. `Date.parse` reads a string of digits as NaN, so the
 * seconds are read first; an ISO 8601 `timestamp` is still accepted.
 */
function sidecarTimeMs(
	time: PhotoMetadataFile["photoTakenTime"],
): number | null {
	const ts = typeof time?.timestamp === "string" ? time.timestamp.trim() : "";
	if (!ts) {
		return null;
	}
	if (/^-?\d+$/.test(ts)) {
		const ms = Number(ts) * 1000;
		return isUsablePhotoTime(ms) && ms !== 0 ? ms : null;
	}
	const n = Date.parse(ts);
	return isUsablePhotoTime(n) ? n : null;
}

/**
 * Extract event timestamp from Google Takeout photo metadata.
 * Prefers photoTakenTime (EXIF) over creationTime (upload).
 * Returns null if neither is present or valid.
 */
export function photoEventTimeMs(meta: PhotoMetadataFile): number | null {
	return sidecarTimeMs(meta.photoTakenTime) ?? sidecarTimeMs(meta.creationTime);
}

/** The id of a photo whose bytes were read; its file is uploaded under it. */
export function photoIdForContent(contentSha256: string): string {
	return hashId(`photo|${contentSha256}`);
}

/**
 * Where the photo was taken: what the camera wrote, or else the place that
 * Google Photos shows, which can be set by hand. Google writes "no place" as
 * zero degrees for both.
 */
function photoPlace(meta: PhotoMetadataFile | null | undefined) {
	return [meta?.geoDataExif, meta?.geoData].find(
		(geo) => geo && !(geo.latitude === 0 && geo.longitude === 0),
	);
}

/**
 * Google Takeout duplicates a photo's file + sidecar into every album folder
 * it belongs to (per-copy fields like creationTime/imageViews can differ
 * between copies of the same underlying photo — see connector-primary-
 * reconcile-0807.md §2). Filename + folder is therefore not a safe identity
 * key. Content sha256 is: identical bytes always mean the same underlying
 * asset, and it naturally collapses duplicate album copies to one record.
 */
export function buildPhotoRecord(
	filename: string,
	iso: string,
	contentSha256: string | null,
	metadata?: PhotoMetadataFile | null,
): Omit<
	PhotoRecord,
	"blob_ref" | "hydration_error" | "hydration_status" | "size_bytes"
> {
	const place = photoPlace(metadata);

	// Fall back to a filename+event_time identity when content bytes are
	// unavailable (e.g. the file could not be read) so the record can still
	// be emitted rather than dropped.
	const id = contentSha256
		? photoIdForContent(contentSha256)
		: hashId(`photo|${iso}|${filename}`);

	return {
		id,
		filename,
		event_time: iso,
		title: metadata?.title ?? null,
		description: metadata?.description ?? null,
		latitude: place?.latitude ?? null,
		longitude: place?.longitude ?? null,
		altitude: place?.altitude ?? null,
		content_sha256: contentSha256,
	};
}

// Google Takeout names a photo's sidecar in several ways. For `X.jpg`:
// `X.jpg.json` (older exports) or `X.jpg.supplemental-metadata.json`. The
// name before `.json` is cut at 46 characters, which can cut through
// "supplemental-metadata" or through the photo's own name. A numbered copy
// `X(1).jpg` has its number at the end: `X.jpg(1).json`,
// `X.jpg.supplemental-metadata(1).json`. An edited copy (`X-edited.jpg`, the
// word is in the account's language) and the video half of a live photo have
// no sidecar of their own and belong to the original's, whatever its file
// type. Any other photo needs a sidecar of its own type: `X.PNG` and `X.JPG`
// are two photos. A photo uploaded without a file type has `X.json`. Photos
// whose names start with the same 46 characters get sidecars that differ only
// in a number, which then says nothing about the photo: only the `title`
// inside, the photo's full name, tells them apart. The photo's own name on
// disk can be cut too, at 51.
const SIDECAR_JSON_RE = /\.json$/i;
const COPY_NUMBER_RE = /\((\d+)\)$/;
const EDITED_COPY_RE = /-\p{L}[\p{L}\p{M} ]*(?=(?:\(\d+\))?$)/u;
const FILE_TYPE_RE = /\.[^.]*$/;
const MEDIA_TYPE_RE = /\.[a-z0-9]{1,5}$/i;
const VIDEO_TYPES = "mp4|mov|mts|m4v|3gp|3g2|wmv|avi|mkv|flv|webm|mpg|mpeg";
const VIDEO_TYPE_RE = new RegExp(`\\.(${VIDEO_TYPES})$`, "i");
export const PHOTO_EXTENSIONS_RE = new RegExp(
	`\\.(jpg|jpeg|png|gif|bmp|webp|heic|heif|avif|tif|tiff|dng|${VIDEO_TYPES})$`,
	"i",
);
const SUPPLEMENTAL_SUFFIX = "supplemental-metadata";
const SIDECAR_NAME_LIMIT = 46;
const MEDIA_NAME_LIMIT = 51;

/** Split `X(1)` into its name and copy number. */
function splitCopyNumber(name: string): { copy: string; name: string } {
	return {
		copy: COPY_NUMBER_RE.exec(name)?.[1] ?? "",
		name: name.replace(COPY_NUMBER_RE, ""),
	};
}

/**
 * The photo names a sidecar's file name can stand for, and its copy number.
 * `cut` is the name when the photo's name may go on after it. `title` is the
 * title inside: null for a damaged file, absent when the name needs none.
 */
function parseSidecar(file: string, title?: string | null) {
	const { copy, name } = splitCopyNumber(
		file.normalize("NFC").replace(SIDECAR_JSON_RE, ""),
	);
	const dot = name.lastIndexOf(".");
	const names =
		dot > 0 && SUPPLEMENTAL_SUFFIX.startsWith(name.slice(dot + 1))
			? [name, name.slice(0, dot)]
			: [name];
	return {
		copy,
		// Google counts to 46; a name in another script can reach it in bytes.
		cut:
			names.length === 1 && Buffer.byteLength(name) >= SIDECAR_NAME_LIMIT
				? name
				: null,
		file,
		names,
		stems: names.flatMap((n) => [n, n.replace(FILE_TYPE_RE, "")]),
		title,
		titleStem: comparableName((title ?? "").replace(MEDIA_TYPE_RE, "")),
	};
}

type Sidecar = ReturnType<typeof parseSidecar>;

/**
 * One folder's sidecars by the names they can stand for, so that a photo is
 * compared with the few that resemble it and not with the whole folder.
 */
export interface SidecarIndex {
	byCut: Map<string, Sidecar[]>;
	byStem: Map<string, Sidecar[]>;
	cutLengths: number[];
}

/**
 * `titles` holds the title inside each sidecar that sidecarNeedsTitle names,
 * or null when it can't be read.
 */
export function indexSidecars(
	jsonFilenamesInDir: readonly string[],
	titles: ReadonlyMap<string, string | null>,
): SidecarIndex {
	const byCut = new Map<string, Sidecar[]>();
	const byStem = new Map<string, Sidecar[]>();
	const add = (map: typeof byCut, key: string, sidecar: Sidecar) => {
		const known = map.get(key);
		if (known) known.push(sidecar);
		else map.set(key, [sidecar]);
	};
	for (const file of jsonFilenamesInDir) {
		if (!SIDECAR_JSON_RE.test(file)) continue;
		const sidecar = parseSidecar(file, titles.get(file));
		if (sidecar.cut !== null) add(byCut, sidecar.cut, sidecar);
		for (const stem of new Set(sidecar.stems)) add(byStem, stem, sidecar);
	}
	const cutLengths = [...new Set([...byCut.keys()].map((cut) => cut.length))];
	return { byCut, byStem, cutLengths };
}

/** The sidecars whose cut name this name starts with. */
function sidecarsCutFrom(name: string, index: SidecarIndex): Sidecar[] {
	return index.cutLengths.flatMap((length) =>
		length <= name.length ? (index.byCut.get(name.slice(0, length)) ?? []) : [],
	);
}

/** Whether only the `title` inside a sidecar can say which photo it is for. */
export function sidecarNeedsTitle(file: string): boolean {
	return parseSidecar(file).cut !== null;
}

/** A file name can't hold every character of a title; Takeout writes `_`. */
function comparableName(name: string): string {
	return name.normalize("NFC").replace(/[^\p{L}\p{M}\p{N}]/gu, "_");
}

/** Whether the photo a sidecar names, by its file name or title, can be of this file type. */
type AllowsType = (sidecarPhotoName: string) => boolean;

/** Among the sidecars with a cut name, the one whose title is this photo's name. */
function matchByTitle(
	photo: { copy: string; stem: string; type: string },
	index: SidecarIndex,
	allowsType: AllowsType,
): Sidecar | undefined {
	const name = photo.stem + photo.type;
	const group = [
		...sidecarsCutFrom(name, index),
		...(index.byStem.get(photo.stem) ?? []).filter(
			(s) => s.cut !== null && !name.startsWith(s.cut),
		),
	];
	const wanted = comparableName(photo.stem);
	let matches = group.filter(
		(s) => s.titleStem === wanted && allowsType(s.title ?? ""),
	);
	if (
		matches.length === 0 &&
		Buffer.byteLength(photo.stem) >= SIDECAR_NAME_LIMIT &&
		name.length <= MEDIA_NAME_LIMIT
	) {
		matches = group.filter(
			(s) => s.titleStem.startsWith(wanted) && allowsType(s.title ?? ""),
		);
	}
	// The numbers count the photos of one name only when no other name shares
	// the group.
	if (matches.length === group.length) {
		return matches.find((s) => s.copy === photo.copy);
	}
	return matches.length === 1 && photo.copy === "" ? matches[0] : undefined;
}

/**
 * Pick the sidecar JSON that belongs to a media file from those in the same
 * folder. Returns null when none does: a missing sidecar is expected, and
 * another photo's date and place are worse than none.
 */
export function matchSidecarFilename(
	mediaFilename: string,
	index: SidecarIndex,
): string | null {
	const fullName = mediaFilename.normalize("NFC");
	const type = FILE_TYPE_RE.exec(fullName)?.[0] ?? "";
	const fullStem = fullName.replace(FILE_TYPE_RE, "");
	const { copy, name: stem } = splitCopyNumber(fullStem);
	const original = splitCopyNumber(fullStem.replace(EDITED_COPY_RE, ""));
	const named = (name: string) => index.byStem.get(name) ?? [];

	const anyType: AllowsType = () => true;
	const sameType: AllowsType = (name) => {
		const other = PHOTO_EXTENSIONS_RE.exec(name)?.[0];
		return !other || other.toLowerCase() === type.toLowerCase();
	};
	const find = (
		photo: { copy: string; name: string },
		allowsType: AllowsType,
	): Sidecar | undefined =>
		matchByTitle(
			{ copy: photo.copy, stem: photo.name, type },
			index,
			allowsType,
		) ??
		named(photo.name).find(
			(s) =>
				s.cut === null &&
				s.copy === photo.copy &&
				allowsType(s.names.at(-1) ?? ""),
		);

	const match =
		named(fullName).find((s) => !s.copy && s.names[0] === fullName) ??
		named(fullName).find((s) => !s.copy && s.names.includes(fullName)) ??
		named(stem + type).find(
			(s) => s.copy === copy && s.names.includes(stem + type),
		) ??
		find({ copy, name: stem }, sameType) ??
		(VIDEO_TYPE_RE.test(type)
			? find({ copy, name: stem }, anyType)
			: undefined) ??
		(EDITED_COPY_RE.test(fullStem)
			? (find(original, sameType) ?? find(original, anyType))
			: undefined) ??
		// Damaged, so nobody can say whose it is; returned to be reported.
		sidecarsCutFrom(fullName, index).find((s) => s.title === null);
	return match?.file ?? null;
}

/**
 * The sidecar that imports took before names were matched as above: the exact
 * name, or else the one that shares the longest beginning. Its date is part of
 * the id that a file too large to read got then; see formerLargeFileRecord.
 */
export function formerSidecarFilename(
	mediaFilename: string,
	jsonFilenamesInDir: readonly string[],
): string | null {
	const exact = `${mediaFilename}.json`;
	if (jsonFilenamesInDir.includes(exact)) return exact;
	let best: string | null = null;
	let bestLength = Math.min(8, mediaFilename.length) - 1;
	for (const candidate of jsonFilenamesInDir) {
		let shared = 0;
		while (
			shared < mediaFilename.length &&
			mediaFilename[shared] === candidate[shared]
		) {
			shared += 1;
		}
		if (shared > bestLength) {
			bestLength = shared;
			best = candidate;
		}
	}
	return best;
}
