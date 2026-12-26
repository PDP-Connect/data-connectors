#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP Google Maps Timeline Connector (v0.1.0) — file-based.
 *
 * Auth: none. The owner exports Google Maps Timeline data from Google Maps /
 * Android settings or extracts a legacy Takeout archive into
 * GOOGLE_MAPS_TIMELINE_DIR (defaults to ~/.pdpp/imports/google_maps/).
 */

import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { opendir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { isMainModule } from "@pdpp/connector-protocol";
import { connectorDiagnostic } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import type { CollectContext } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	buildDetailCoverageMessage,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	GoogleMapsElementTooLargeError,
	type GoogleMapsStreamEvent,
	GoogleMapsUnsupportedShapeError,
	streamGoogleMapsExport,
} from "./archive-stream.ts";
import { parseGoogleMapsExportElement } from "./parsers.ts";
import { validateRecord } from "./schemas.ts";
import type {
	GoogleMapsState,
	TimelinePointRecord,
	TimelineSegmentRecord,
} from "./types.ts";

const POINT_PROGRESS_INTERVAL = 10_000;
const SEGMENT_PROGRESS_INTERVAL = 1000;
const SUPPORTED_FILE_NAMES = new Set([
	"location-history.json",
	"timeline.json",
	"records.json",
]);
/**
 * Takeout's visits by month, `Semantic Location History/2023/2023_JANUARY.json`.
 * Named, not imported: a record's id includes the format of its file, so next
 * to a Timeline.json of the same months every visit would be stored twice.
 */
const MONTHLY_FILE_RE = /^\d{4}_[a-z]+\.json$/i;
type DiscoveryIncompleteReason = "missing" | "read_error";

interface TimelineDiscovery {
	readonly complete: boolean;
	readonly files: string[];
	readonly incompleteReason: DiscoveryIncompleteReason | undefined;
	readonly monthlyFiles: number;
}

function isLikelyTimelineJson(path: string): boolean {
	const fileName = basename(path).toLowerCase();
	if (!SUPPORTED_FILE_NAMES.has(fileName)) {
		return false;
	}
	if (fileName !== "records.json") {
		return true;
	}
	const lowerPath = path.toLowerCase();
	return (
		lowerPath.includes("location history") ||
		lowerPath.includes("timeline") ||
		lowerPath.endsWith("/records.json")
	);
}

interface DiscoveryState {
	found: string[];
	incompleteReason: DiscoveryIncompleteReason | undefined;
	monthlyFiles: number;
}

function markDiscoveryIncomplete(
	state: DiscoveryState,
	reason: DiscoveryIncompleteReason,
): void {
	state.incompleteReason ??= reason;
}

/**
 * Walk the whole import tree with an explicit stack and streamed directory
 * entries, so neither nesting depth nor entry count can silently drop a
 * genuine export. Memory stays bounded by the pending-directory stack plus
 * the timeline files found. Symlinked directories are not followed
 * (`Dirent.isDirectory()` is false for a symlink), so link cycles cannot
 * make the walk diverge; a directory that cannot be read still fails
 * closed as `read_error`.
 */
async function walkDiscoveryDirectory(
	root: string,
	state: DiscoveryState,
): Promise<void> {
	const pending: string[] = [root];
	while (pending.length > 0) {
		const dir = pending.pop();
		if (dir === undefined) {
			break;
		}
		let handle: Awaited<ReturnType<typeof opendir>>;
		try {
			handle = await opendir(dir);
		} catch {
			markDiscoveryIncomplete(state, "read_error");
			continue;
		}
		try {
			for await (const entry of handle) {
				const path = join(dir, entry.name);
				if (entry.isDirectory()) {
					pending.push(path);
				} else if (entry.isFile() && isLikelyTimelineJson(path)) {
					state.found.push(path);
				} else if (entry.isFile() && MONTHLY_FILE_RE.test(entry.name)) {
					state.monthlyFiles += 1;
				}
			}
		} catch {
			markDiscoveryIncomplete(state, "read_error");
		}
	}
}

async function discoverTimelineFiles(
	importDir: string,
): Promise<TimelineDiscovery> {
	if (!existsSync(importDir)) {
		return {
			complete: false,
			files: [],
			incompleteReason: "missing",
			monthlyFiles: 0,
		};
	}
	const state: DiscoveryState = {
		found: [],
		incompleteReason: undefined,
		monthlyFiles: 0,
	};
	await walkDiscoveryDirectory(importDir, state);
	return {
		complete: state.incompleteReason === undefined,
		files: [...new Set(state.found)].sort(),
		incompleteReason: state.incompleteReason,
		monthlyFiles: state.monthlyFiles,
	};
}

async function emitRequestedSkip(
	ctx: CollectContext,
	reason: string,
	message: string,
): Promise<void> {
	for (const stream of ["timeline_points", "timeline_segments"]) {
		if (ctx.requested.has(stream)) {
			await ctx.emit({ type: "SKIP_RESULT", stream, reason, message });
		}
	}
}

interface LoadSummary {
	complete: boolean;
	latestPoint: string | undefined;
	latestSegment: string | undefined;
	pointCount: number;
	pointsEmitted: number;
	/**
	 * Point elements the artifact held that this run could NOT account for: the
	 * parser produced a record, but it carried no usable `id`/`timestamp`, so it
	 * can be neither emitted nor deduped. These are the artifact's own elements —
	 * they were considered. Counting them here (and NOT in `pointCount`) is what
	 * makes `covered < considered` read a real `partial` instead of the silent
	 * drop that previously reported a fabricated `considered === covered`.
	 */
	pointsUnaccounted: number;
	segmentCount: number;
	segmentsEmitted: number;
	/** Segment elements dropped for a missing `id`/`start_time`. See `pointsUnaccounted`. */
	segmentsUnaccounted: number;
	unrecognizedCount: number;
	unrecognizedKinds: Set<string>;
	/** Content hashes of every export file read this run. */
	fileHashes: string[];
	/** Oversized elements skipped this run; each one keeps the run incomplete. */
	oversizedCount: number;
	oversizedReported: boolean;
}

const GOOGLE_MAPS_EMISSION_ERROR = Symbol("google_maps_emission_error");
type GoogleMapsEmissionError = Error & {
	readonly [GOOGLE_MAPS_EMISSION_ERROR]: true;
};

function makeGoogleMapsEmissionError(cause: unknown): GoogleMapsEmissionError {
	const error = new Error("Google Maps protocol emission failed", { cause });
	Object.defineProperty(error, GOOGLE_MAPS_EMISSION_ERROR, { value: true });
	return error as GoogleMapsEmissionError;
}

function isGoogleMapsEmissionError(
	error: unknown,
): error is GoogleMapsEmissionError {
	return (
		error instanceof Error &&
		(error as GoogleMapsEmissionError)[GOOGLE_MAPS_EMISSION_ERROR] === true
	);
}

function maxTimestamp(current: string | undefined, candidate: string): string {
	return !current || candidate > current ? candidate : current;
}

async function emitRecordSafely(
	ctx: CollectContext,
	stream: string,
	record: Record<string, unknown>,
): Promise<void> {
	try {
		await ctx.emitRecord(stream, record);
	} catch (error) {
		throw makeGoogleMapsEmissionError(error);
	}
}

async function admitRecord(
	load: StreamLoadContext,
	stream: string,
	record: Record<string, unknown>,
): Promise<boolean> {
	const validation = validateRecord(stream, record);
	if (validation.ok) {
		return true;
	}
	load.summary.complete = false;
	const requested =
		stream === "timeline_points"
			? load.requestedPoints
			: load.requestedSegments;
	if (requested) {
		// Keep the runtime's SKIP_RESULT visible, but do not let this rejected
		// record enter the dedupe set or advance any coverage frontier.
		await emitRecordSafely(load.ctx, stream, record);
	}
	return false;
}

async function emitProgressSafely(
	ctx: CollectContext,
	message: string,
	options: { stream: string },
): Promise<void> {
	try {
		await ctx.progress(message, options);
	} catch (error) {
		throw makeGoogleMapsEmissionError(error);
	}
}

interface StreamLoadContext {
	readonly ctx: CollectContext;
	pointSince: string | undefined;
	readonly requestedPoints: boolean;
	readonly requestedSegments: boolean;
	readonly seenPointIds: Set<string>;
	readonly seenSegmentIds: Set<string>;
	preferredPoints?: ReadonlyMap<string, string> | undefined;
	preferredSegments?: ReadonlyMap<string, string> | undefined;
	currentFile?: string;
	segmentSince: string | undefined;
	readonly summary: LoadSummary;
}

// The parser retains only the current source element, but exact cross-file
// dedupe intentionally retains one ID per accepted record for this run. The
// collector is therefore streaming with O(unique accepted IDs) dedupe state,
// not a constant-memory whole-run collector.

async function processPointRecords(
	load: StreamLoadContext,
	points: readonly TimelinePointRecord[],
): Promise<void> {
	for (const point of points) {
		const pointId = typeof point.id === "string" ? point.id : null;
		const timestamp =
			typeof point.timestamp === "string" ? point.timestamp : null;
		if (!(pointId && timestamp)) {
			// The artifact held this element and the parser produced it, but without a
			// stable id + timestamp it cannot be emitted or deduped. Count it as
			// considered-but-not-covered rather than dropping it silently: an element
			// the run could not account for must not be erased from the denominator.
			load.summary.pointsUnaccounted += 1;
			continue;
		}
		if ((load.preferredPoints?.has(pointId) && load.preferredPoints.get(pointId) !== load.currentFile) || load.seenPointIds.has(pointId)) {
			continue;
		}
		const record = { ...point };
		if (!(await admitRecord(load, "timeline_points", record))) {
			continue;
		}
		load.seenPointIds.add(pointId);
		load.summary.pointCount += 1;
		load.summary.latestPoint = maxTimestamp(
			load.summary.latestPoint,
			timestamp,
		);
		if (
			!load.requestedPoints ||
			(load.pointSince && timestamp <= load.pointSince)
		) {
			continue;
		}
		await emitRecordSafely(load.ctx, "timeline_points", record);
		load.summary.pointsEmitted += 1;
		if (load.summary.pointsEmitted % POINT_PROGRESS_INTERVAL === 0) {
			connectorDiagnostic("google_maps", "points_emit_progress", {
				phase: "emit",
				pass: "emit",
				stream: "timeline_points",
				emitted: load.summary.pointsEmitted,
				total: "streaming",
			});
			await emitProgressSafely(
				load.ctx,
				`Imported ${load.summary.pointsEmitted} location points so far`,
				{ stream: "timeline_points" },
			);
		}
	}
}

function recordUnrecognizedSegment(
	summary: LoadSummary,
	segment: TimelineSegmentRecord,
): void {
	if (segment.segment_kind !== "unrecognized") {
		return;
	}
	summary.unrecognizedCount += 1;
	summary.unrecognizedKinds.add(
		segment.unrecognized_kind ?? "(no payload key)",
	);
}

async function processSegmentRecords(
	load: StreamLoadContext,
	segments: readonly TimelineSegmentRecord[],
): Promise<void> {
	for (const segment of segments) {
		const segmentId = typeof segment.id === "string" ? segment.id : null;
		const startTime =
			typeof segment.start_time === "string" ? segment.start_time : null;
		if (!(segmentId && startTime)) {
			// See `processPointRecords`: an unaccountable element stays in the
			// denominator so the artifact reconciliation reads `partial`, not a
			// silent `complete`.
			load.summary.segmentsUnaccounted += 1;
			continue;
		}
		if ((load.preferredSegments?.has(segmentId) && load.preferredSegments.get(segmentId) !== load.currentFile) || load.seenSegmentIds.has(segmentId)) {
			continue;
		}
		const record = { ...segment };
		if (!(await admitRecord(load, "timeline_segments", record))) {
			continue;
		}
		load.seenSegmentIds.add(segmentId);
		load.summary.segmentCount += 1;
		load.summary.latestSegment = maxTimestamp(
			load.summary.latestSegment,
			startTime,
		);
		recordUnrecognizedSegment(load.summary, segment);
		if (
			!load.requestedSegments ||
			(load.segmentSince && startTime <= load.segmentSince)
		) {
			continue;
		}
		await emitRecordSafely(load.ctx, "timeline_segments", record);
		load.summary.segmentsEmitted += 1;
		if (load.summary.segmentsEmitted % SEGMENT_PROGRESS_INTERVAL === 0) {
			connectorDiagnostic("google_maps", "segments_emit_progress", {
				phase: "emit",
				pass: "emit",
				stream: "timeline_segments",
				emitted: load.summary.segmentsEmitted,
				total: "streaming",
			});
			await emitProgressSafely(
				load.ctx,
				`Imported ${load.summary.segmentsEmitted} timeline segments so far`,
				{ stream: "timeline_segments" },
			);
		}
	}
}

async function processStreamEvent(
	load: StreamLoadContext,
	event: GoogleMapsStreamEvent,
): Promise<void> {
	if (event.kind === "shape") {
		return;
	}
	if (event.kind === "oversized") {
		// One element was too large to process safely and was skipped so the
		// rest of the file could still import. The run must not report
		// complete or advance STATE: the file is retried next run. Legacy and
		// timeline-object elements are blanked to an empty element that the
		// element branch below already counts as unaccounted; a semantic
		// segment or path point produces no element, so count it here.
		load.summary.complete = false;
		load.summary.oversizedCount += 1;
		if (event.format === "semantic_segments") {
			load.summary.segmentsUnaccounted += 1;
		}
		if (!load.summary.oversizedReported) {
			load.summary.oversizedReported = true;
			await emitRequestedSkip(
				load.ctx,
				"record_too_large",
				"A Google Maps Timeline export contains a record that is too large to process safely",
			);
		}
		return;
	}
	const parsed = parseGoogleMapsExportElement(event.format, event.value);
	// THE ARTIFACT BOUNDARY. One `element` event is exactly one element the
	// uploaded file contained, counted here — before the parser's verdict — so
	// the denominator is measured at the source, not recomputed from survivors.
	//
	// An element the parser yields nothing for (no point AND no segment) is the
	// silent drop this guards: an unkeyable `locations` entry with no
	// `timestampMs`, or a `semanticSegments` entry with no start time, both parse
	// to `{points:[],segments:[]}`. Attributing it to a stream requires the
	// element's own format, since a legacy `locations` element can only ever have
	// been a point and a `semanticSegments` element can only ever have been a
	// segment.
	if (parsed.points.length === 0 && parsed.segments.length === 0) {
		if (event.format === "legacy_records") {
			load.summary.pointsUnaccounted += 1;
		} else {
			load.summary.segmentsUnaccounted += 1;
		}
		return;
	}
	await processPointRecords(load, parsed.points);
	await processSegmentRecords(load, parsed.segments);
}

async function streamTimelineFile(
	load: StreamLoadContext,
	file: string,
): Promise<void> {
	await streamGoogleMapsExport(
		file,
		(event) => processStreamEvent(load, event),
		{ oversizedElement: "event" },
	);
}

async function reportSourceFailure(
	ctx: CollectContext,
	error: unknown,
): Promise<void> {
	const oversized = error instanceof GoogleMapsElementTooLargeError;
	const unsupportedShape = error instanceof GoogleMapsUnsupportedShapeError;
	let reason = "invalid_json";
	let message =
		"A Google Maps Timeline export file could not be parsed as JSON";
	if (oversized) {
		reason = "record_too_large";
		message =
			"A Google Maps Timeline export contains a record that is too large to process safely";
	} else if (unsupportedShape) {
		reason = "unsupported_shape";
		message =
			"A Google Maps Timeline export contains a recognized key whose value is not an array";
	}
	await emitRequestedSkip(ctx, reason, message);
}

function discoveryFailureMessage(reason: DiscoveryIncompleteReason): string {
	switch (reason) {
		case "missing":
			return "The configured Google Maps Timeline import directory is missing, so the source boundary was not observed";
		case "read_error":
			return "The Google Maps Timeline import directory could not be fully read, so the source boundary was not observed";
		default:
			return "The Google Maps Timeline import tree could not be fully observed, so coverage is incomplete";
	}
}

function normalizePersistedCursor(value: unknown): string | undefined {
	// These frontiers are compared as strings, so only the canonical
	// UTC timestamp shape produced by the connector is ordered safely.
	if (
		typeof value !== "string" ||
		!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
	) {
		return undefined;
	}
	const milliseconds = Date.parse(value);
	return Number.isFinite(milliseconds) &&
		new Date(milliseconds).toISOString() === value
		? value
		: undefined;
}

function normalizeFileHashes(value: unknown): string[] {
	if (!Array.isArray(value)) {
		return [];
	}
	return [
		...new Set(
			value.filter(
				(entry): entry is string =>
					typeof entry === "string" && /^[0-9a-f]{64}$/.test(entry),
			),
		),
	];
}

/**
 * Raise this when the parser starts to read more from a file, so files that
 * are already imported are read again once. Record ids are stable, so that
 * read corrects stored records and adds the missing ones.
 */
const PARSER_REVISION = "2";

/**
 * Identify an export file by its content and by the parser that reads it,
 * streamed so a large export is never held in memory.
 */
async function hashTimelineFile(file: string): Promise<string> {
	const hash = createHash("sha256").update(PARSER_REVISION);
	for await (const chunk of createReadStream(file)) {
		hash.update(chunk);
	}
	return hash.digest("hex");
}

interface TimelineCandidate {
	file: string;
	hash: string | undefined;
	age: string | undefined;
	points: Map<string, string>;
	segments: Map<string, string>;
}

/** Last recorded time from the export, and only the ID/date metadata needed
 * to choose between valid overlapping rows. Never retain a full record here. */
async function inspectTimelineFile(file: string): Promise<TimelineCandidate> {
	const candidate: TimelineCandidate = { file, hash: undefined, age: undefined, points: new Map(), segments: new Map() };
	let latest: string | undefined;
	let unproven = false;
	candidate.hash = await hashTimelineFile(file);
	await streamGoogleMapsExport(
		file,
		async (event) => {
			if (event.kind === "shape") return;
			if (event.kind === "oversized") {
				unproven = true;
				return;
			}
			const parsed = parseGoogleMapsExportElement(event.format, event.value);
			for (const [stream, rows, dates] of [
				["timeline_points", parsed.points, candidate.points],
				["timeline_segments", parsed.segments, candidate.segments],
			] as const) {
				for (const row of rows) {
					const time = "timestamp" in row ? row.timestamp : row.end_time ?? row.start_time;
					const timestamp = normalizePersistedCursor(time);
					if (!timestamp) unproven = true;
					else {
						if (!latest || timestamp > latest) latest = timestamp;
						if (typeof row.id === "string" && validateRecord(stream, { ...row }).ok) {
							const prior = dates.get(row.id);
							if (!prior || timestamp > prior) dates.set(row.id, timestamp);
						}
					}
				}
			}
		},
		{ oversizedElement: "event" },
	);
	candidate.age = unproven ? undefined : latest;
	return candidate;
}

/** New artifacts win tied dates over earlier artifacts; preserve their
 * priority in the existing ordered hash list so repeats and renames are stable. */
async function orderTimelineFiles(
	files: readonly string[],
	priorHashes: ReadonlySet<string>,
): Promise<{ files: string[]; points?: Map<string, string>; segments?: Map<string, string>; hashes?: Map<string, string> }> {
	if (files.length < 2) return { files: [...files] };
	const ordered: TimelineCandidate[] = [];
	for (const file of files) {
		try {
			ordered.push(await inspectTimelineFile(file));
		} catch {
			// A partially inspected file cannot establish a winner. Normal parsing
			// reports the failure and holds the STATE.
			ordered.push({ file, hash: undefined, age: undefined, points: new Map(), segments: new Map() });
		}
	}
	const rank = new Map([...priorHashes].map((hash, index) => [hash, index]));
	// A file that could not be read has no age. It must not change the order of the others.
	const allAgesKnown = ordered.every(
		(entry) => entry.hash === undefined || entry.age !== undefined,
	);
	ordered.sort((a, b) => {
		if (
			allAgesKnown &&
			a.age !== undefined &&
			b.age !== undefined &&
			a.age !== b.age
		)
			return a.age > b.age ? -1 : 1;
		const aRank = a.hash === undefined ? Number.MAX_SAFE_INTEGER : rank.get(a.hash) ?? -1;
		const bRank = b.hash === undefined ? Number.MAX_SAFE_INTEGER : rank.get(b.hash) ?? -1;
		return aRank - bRank || (a.hash ?? a.file).localeCompare(b.hash ?? b.file);
	});
	const choose = (field: "points" | "segments"): Map<string, string> => {
		const winners = new Map<string, { file: string; age: string | undefined; date: string }>();
		for (const entry of ordered) {
			for (const [id, date] of entry[field]) {
				const previous = winners.get(id);
				// When export age cannot decide, use the date in the individual
				// record. Exact date ties follow the stable file priority above.
				if (!previous || ((!allAgesKnown || previous.age === entry.age) && date > previous.date))
					winners.set(id, { file: entry.file, age: entry.age, date });
			}
		}
		return new Map([...winners].map(([id, winner]) => [id, winner.file]));
	};
	return { files: ordered.map(entry => entry.file), points: choose("points"), segments: choose("segments"), hashes: new Map(ordered.flatMap(entry => entry.hash === undefined ? [] : [[entry.file, entry.hash] as const])) };
}

async function loadExports(
	ctx: CollectContext,
	importDir: string,
	state: GoogleMapsState,
): Promise<LoadSummary> {
	const discovery = await discoverTimelineFiles(importDir);
	const { files } = discovery;
	const requestedPoints = ctx.requested.has("timeline_points");
	const requestedSegments = ctx.requested.has("timeline_segments");
	const pointSince = normalizePersistedCursor(
		state.timeline_points?.last_timestamp,
	);
	const segmentSince = normalizePersistedCursor(
		state.timeline_segments?.last_start_time,
	);
	const pointFileHashes = normalizeFileHashes(
		state.timeline_points?.file_hashes,
	);
	const segmentFileHashes = normalizeFileHashes(
		state.timeline_segments?.file_hashes,
	);
	const summary: LoadSummary = {
		complete: discovery.complete,
		latestPoint: pointSince,
		latestSegment: segmentSince,
		pointCount: 0,
		pointsEmitted: 0,
		pointsUnaccounted: 0,
		segmentCount: 0,
		segmentsEmitted: 0,
		segmentsUnaccounted: 0,
		unrecognizedCount: 0,
		unrecognizedKinds: new Set(),
		fileHashes: [],
		oversizedCount: 0,
		oversizedReported: false,
	};
	const load: StreamLoadContext = {
		ctx,
		pointSince,
		requestedPoints,
		requestedSegments,
		segmentSince,
		seenPointIds: new Set(),
		seenSegmentIds: new Set(),
		summary,
	};

	connectorDiagnostic("google_maps", "source_files_indexed", {
		phase: "index",
		pass: "index",
		source_files: files.length,
	});
	await ctx.progress(`Found ${files.length} Google Maps files to read`);
	if (discovery.monthlyFiles > 0) {
		await ctx.progress(
			`Monthly Timeline files from Google Takeout, named like 2023_JANUARY, can't be imported yet. Files left out: ${discovery.monthlyFiles}`,
		);
	}
	if (requestedPoints) {
		connectorDiagnostic("google_maps", "points_emit_started", {
			phase: "emit",
			pass: "emit",
			stream: "timeline_points",
			total_items: "streaming",
		});
		await ctx.progress("Importing location points", {
			stream: "timeline_points",
		});
	}
	if (requestedSegments) {
		connectorDiagnostic("google_maps", "segments_emit_started", {
			phase: "emit",
			pass: "emit",
			stream: "timeline_segments",
			total_items: "streaming",
		});
		await ctx.progress("Importing timeline segments", {
			stream: "timeline_segments",
		});
	}
	if (!discovery.complete && discovery.incompleteReason) {
		await emitRequestedSkip(
			ctx,
			"source_incomplete",
			discoveryFailureMessage(discovery.incompleteReason),
		);
	}

	let fileOrdinal = 0;
	const order = await orderTimelineFiles(files, new Set([...pointFileHashes, ...segmentFileHashes]));
	load.preferredPoints = order.points;
	load.preferredSegments = order.segments;
	for (const file of order.files) {
		load.currentFile = file;
		fileOrdinal += 1;
		connectorDiagnostic("google_maps", "source_file_parse", {
			phase: "parse",
			pass: "parse",
			source_file: `${fileOrdinal}/${files.length}`,
		});
		await ctx.progress(`Reading file ${fileOrdinal} of ${files.length}`);
		let fileHash: string;
		try {
			fileHash = await hashTimelineFile(file);
		} catch (error) {
			summary.complete = false;
			await reportSourceFailure(ctx, error);
			continue;
		}
		const inspectedHash = order.hashes?.get(file);
		if (inspectedHash !== undefined && inspectedHash !== fileHash) {
			summary.complete = false;
			await emitRequestedSkip(ctx, "source_incomplete", "A Timeline export changed while it was being read. The next sync will try it again.");
			continue;
		}
		summary.fileHashes.push(fileHash);
		// A file whose content hash a previous complete run already recorded
		// keeps the timestamp cursor. A newly added file is identified by its
		// hash, not its timestamps, so an older export uploaded after a newer
		// one still emits its unique entries (stable record ids dedupe any
		// overlap). A position with no recorded hashes cannot say which files it
		// covered, so every file is read in full.
		load.pointSince = pointFileHashes.includes(fileHash)
			? pointSince
			: undefined;
		load.segmentSince = segmentFileHashes.includes(fileHash)
			? segmentSince
			: undefined;
		try {
			await streamTimelineFile(load, file);
		} catch (error) {
			if (isGoogleMapsEmissionError(error)) {
				throw error.cause;
			}
			summary.complete = false;
			await reportSourceFailure(ctx, error);
		}
	}

	return summary;
}

function startDate(ctx: CollectContext, stream: string): string | undefined {
	return ctx.requested.get(stream)?.time_range?.since;
}

/**
 * The saved positions that still hold. A position is the last time seen in the
 * files, also when the run left out records before the chosen start date. With
 * another start date, or none, it would hide those records for good, so the
 * files are read in full once; stable record ids absorb what is sent again.
 */
function savedPositions(ctx: CollectContext): GoogleMapsState {
	const saved = ctx.state as GoogleMapsState;
	const { timeline_points: points, timeline_segments: segments } = saved;
	return {
		...(points && points.start_date === startDate(ctx, "timeline_points")
			? { timeline_points: points }
			: {}),
		...(segments && segments.start_date === startDate(ctx, "timeline_segments")
			? { timeline_segments: segments }
			: {}),
	};
}

/**
 * The saved position and the counts of one stream, for the files in the folder.
 *
 * `considered` is every element of the files, measured at the parse site;
 * `covered` is what this run could key and dedupe. An element without a usable
 * time or place makes the stream read `partial`. It is told as progress, not as
 * a skip: reading the file again can't repair the element, and a skip makes the
 * host drop this STATE, so every later run would send everything again.
 *
 * The counts never claim the whole stream. A file proves only what it contains;
 * a newer export can be shorter than the history stored from earlier ones.
 */
async function finishStream(
	ctx: CollectContext,
	stream: "timeline_points" | "timeline_segments",
	cursor: Record<string, unknown>,
	covered: number,
	unaccounted: number,
): Promise<void> {
	// A sync of chosen records only leaves the others out, and the position
	// would hide them from the next full sync.
	if (!ctx.requested.get(stream)?.resources?.length) {
		await ctx.emit({
			type: "STATE",
			stream,
			cursor: { ...cursor, start_date: startDate(ctx, stream) },
		});
	}
	const considered = covered + unaccounted;
	if (unaccounted > 0) {
		await ctx.progress(
			stream === "timeline_points"
				? `${unaccounted} of ${considered} location points have no usable time or place and were left out`
				: `${unaccounted} of ${considered} visits and trips have no usable start time and were left out`,
			{ stream },
		);
	}
	await ctx.emit(
		buildDetailCoverageMessage({
			stream,
			stateStream: stream,
			requiredKeys: [],
			hydratedKeys: [],
			considered,
			covered,
		}),
	);
}

async function finishPoints(
	ctx: CollectContext,
	summary: LoadSummary,
): Promise<void> {
	if (!summary.complete) {
		return;
	}
	await finishStream(
		ctx,
		"timeline_points",
		{
			last_timestamp: summary.latestPoint,
			file_hashes: [...new Set(summary.fileHashes)],
		},
		summary.pointCount,
		summary.pointsUnaccounted,
	);
}

async function finishSegments(
	ctx: CollectContext,
	summary: LoadSummary,
): Promise<void> {
	if (!summary.complete) {
		return;
	}
	if (summary.unrecognizedKinds.size > 0) {
		connectorDiagnostic("google_maps", "unrecognized_segments", {
			phase: "emit",
			pass: "emit",
			stream: "timeline_segments",
			unrecognized_segments: summary.unrecognizedCount,
			unrecognized_kinds: [...summary.unrecognizedKinds].sort().join(","),
		});
		await ctx.progress(
			"Some timeline entries have a type we do not fully understand yet",
			{ stream: "timeline_segments" },
		);
	}
	await finishStream(
		ctx,
		"timeline_segments",
		{
			last_start_time: summary.latestSegment,
			file_hashes: [...new Set(summary.fileHashes)],
		},
		summary.segmentCount,
		summary.segmentsUnaccounted,
	);
}

/** Actual production collector, with explicit import directory for isolated fixtures. */
export async function collectGoogleMaps(ctx: CollectContext, importDir: string): Promise<void> {
	const requestedPoints = ctx.requested.has("timeline_points");
	const requestedSegments = ctx.requested.has("timeline_segments");
	const summary = await loadExports(ctx, importDir, savedPositions(ctx));

	if (requestedPoints && summary.complete && summary.pointCount === 0) {
		await ctx.emit({
			type: "SKIP_RESULT",
			stream: "timeline_points",
			reason: "timeline_points_not_found",
			message:
				"Google Maps Timeline point records were not found in the configured import directory",
		});
	}
	if (requestedSegments && summary.complete && summary.segmentCount === 0) {
		await ctx.emit({
			type: "SKIP_RESULT",
			stream: "timeline_segments",
			reason: "timeline_segments_not_found",
			message:
				"Google Maps Timeline segment records were not found in the configured import directory",
		});
	}

	if (requestedPoints) {
		await finishPoints(ctx, summary);
	}
	if (requestedSegments) {
		await finishSegments(ctx, summary);
	}
}

if (isMainModule(import.meta.url)) {
	runConnector({
		name: "google_maps",
		validateRecord,
		collect: ctx => collectGoogleMaps(ctx, process.env.GOOGLE_MAPS_TIMELINE_DIR ||
			join(homedir(), ".pdpp/imports/google_maps")),
	});
}
