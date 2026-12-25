#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP Strava Connector (v1.0.0) — file-based.
 *
 * Auth: none. This reads the archive Strava produces when the owner asks for a
 * copy of their account (Settings → My Account → Download or Delete Your
 * Account → Request Your Archive). Strava emails a link within hours, or
 * several days for a long history.
 *
 * WHY AN IMPORT AND NOT AN API. Not a workaround — a different regime. Strava's
 * API Policy defines "Strava Data" by its SOURCE: data accessed or collected
 * from the Strava API. An archive Strava hands its own user was never accessed
 * from the API, so the Policy's restrictions do not attach to it, and the export
 * right is stated separately and left unconditioned. This is why the export is
 * not a loophole in the API terms: it is outside them.
 *
 * Those restrictions would, by contrast, defeat a Personal Server outright. The
 * Policy holds Strava Data to a short cache; forbids providing it to any third
 * party other than the Strava user of the application that fetched it, expressly
 * including where that user consents; forbids combining it with other data;
 * forbids accumulating a corpus through repeated authorized calls; and requires
 * deletion from all systems under the developer's control on request. A server
 * whose purpose is that other applications read it satisfies none of these, at
 * any tier, and the deletion warranty is one this architecture could not
 * discharge even in principle.
 *
 * DO NOT "IMPROVE" THIS BY AUTOMATING THE DOWNLOAD. `manual_or_upload` is
 * load-bearing, not a convenience. Strava's Terms of Service prohibit accessing
 * the site by any means other than an interface Strava provides, "regardless of
 * whether you are logged into a Strava account at the time". Driving the export
 * UI, scripting the login, or fetching the archive on the owner's behalf all
 * cross that line; the owner downloading their own archive and handing us the
 * file does not. The owner's manual step IS the compliance boundary.
 *
 * The export is also the better read for this product's fields: `activities.csv`
 * carries calories, which over the API needs a per-activity detail call. (Gear
 * does not — `SummaryActivity` carries `gear_id`, so that is one call per piece
 * of kit, not per activity. Stated precisely because an overstated engineering
 * argument discredits the sound legal one beside it.)
 *
 * Streams:
 *   - activities            one record per workout
 *
 * Freshness is `snapshot`, stated in the payload and not only in the manifest,
 * because a reader holds records rather than the manifest.
 */

import { isMainModule } from "@pdpp/connector-protocol";
import { createHash } from "node:crypto";
import {
	closeSync,
	openSync,
	readdirSync,
	realpathSync,
	statSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { connectorDiagnostic } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import type { CollectContext } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { runConnector } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	openFingerprintCursor,
	recordFingerprint,
} from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import { isOutsideTimeRange } from "../../packages/polyfill-connectors/src/time-range.ts";
import {
	ACTIVITIES_CSV,
	type ActivitiesCsvSource,
	streamActivitiesCsvFromFile,
} from "./artifact-stream.ts";
import {
	type ActivityRecord,
	buildActivityRecord,
	type ColumnIndex,
	canonicalStartCursor,
	resolveColumns,
	startIsAfter,
	startIsBefore,
	streamCsvRows,
} from "./parsers.ts";
import { validateRecord } from "./schemas.ts";

const ACTIVITIES_STREAM = "activities";
const UPLOADED_ARTIFACT_RE = /\.(csv|zip)$/i;
type CollectionReason = "collection_interrupted" | "records_unreadable";
const COLLECTION_SKIP_REASON: Record<CollectionReason, string> = {
	collection_interrupted: "collection_interrupted",
	records_unreadable: "records_unreadable",
};

/** What tells one export from another, and an older from a newer one. */
interface ExportIdentity {
	/** SHA-1 of its activities.csv: the same content is the same export. */
	digest: string;
	/** When the ZIP says activities.csv was written, without a time zone. */
	made_at?: string;
	/** The start of its newest activity, whether or not that one was in range. */
	newest_start: string;
}

interface ActivitiesState {
	last_start_time?: string;
	fingerprints?: Record<string, string>;
	/**
	 * The position from before fingerprints were kept. Any activity up to it may be saved, with
	 * values nobody noted. It is retained until a full, usable current export has been read.
	 */
	saved_through?: string;
	/** The newest export imported so far. */
	export?: ExportIdentity;
	/** Every optional column an imported export had, so a saved record may hold a value for it. */
	columns?: string[];
}

const RUN_FIELDS = ["exported_at"];

/** Record fields whose column an export may lack, in the order they are named. */
const OPTIONAL_COLUMNS = {
	calories_kcal: "calories",
	gear: "gear",
	moving_time_s: "movingTimeS",
	average_heartrate: "averageHeartRate",
	max_heartrate: "maxHeartRate",
	total_elevation_gain_m: "elevationGainM",
} as const satisfies Record<string, keyof ColumnIndex>;

const savedThrough = (state: ActivitiesState | undefined): string | null =>
	canonicalStartCursor(
		state?.saved_through ??
			(state?.fingerprints ? undefined : state?.last_start_time),
	);

/**
 * Why this file must not replace what is saved, or null when it may. A file older than the last
 * one imported holds older values. Its newest activity tells its age, or the date inside the ZIP;
 * the uploaded file's own date is only when it was copied here.
 */
function whyKeep(
	file: ExportIdentity | null,
	state: ActivitiesState | undefined,
): string | null {
	const OLDER = "this export is older than the last one you imported";
	const last = state?.export;
	if (!file) return null;
	if (!last) {
		// A position saved before exports were told apart: the file it was saved from is
		// usually still in the folder, with that position as its newest activity.
		const position = savedThrough(state);
		return position && startIsBefore(file.newest_start, position)
			? OLDER
			: null;
	}
	if (file.digest === last.digest) return null;
	if (file.made_at && last.made_at && file.made_at !== last.made_at) {
		return file.made_at < last.made_at ? OLDER : null;
	}
	if (startIsAfter(file.newest_start, last.newest_start)) return null;
	return startIsBefore(file.newest_start, last.newest_start)
		? OLDER
		: "this file does not show whether it is newer than the last export you imported. Import the ZIP Strava emailed you, or an export made after your next activity";
}

interface StravaState {
	activities?: ActivitiesState;
}

interface LoadFailure {
	readonly failed: true;
	readonly reason:
		| "strava_export_not_recognised"
		| "strava_export_columns_unexpected";
	readonly message: string;
}

/**
 * The archive's own file timestamp.
 *
 * This is the honest upper bound on the data's age and the value a reader
 * needs in order to say "your Strava last synced <date>" rather than
 * presenting a month-old reading as current. It is NOT a claim about the
 * instant Strava generated the archive — the export carries no such field
 * anywhere, and inventing one would be the kind of confident wrong value this
 * connector exists to avoid. What it states is: the records are no fresher
 * than this.
 */
function resolveExportedAt(filePath: string): string | null {
	try {
		return statSync(filePath).mtime.toISOString();
	} catch {
		return null;
	}
}

/**
 * The archive to read, newest first.
 *
 * Ordered by modification time rather than by name, and the reason is a real
 * failure rather than a preference: Strava's archives are date-stamped, the
 * host does not prune a previous upload, and an owner who re-exports after six
 * months leaves two files side by side. Alphabetical order picks the OLDER of
 * the two, so the refresh silently collects nothing new and the owner is told
 * their data is up to date as of a date that has already passed.
 */
function findUploadedArtifact(importDir: string): string | null {
	try {
		return (
			readdirSync(importDir, { withFileTypes: true })
				.filter(
					(entry) => entry.isFile() && UPLOADED_ARTIFACT_RE.test(entry.name),
				)
				.map((entry) => {
					let mtimeMs = 0;
					try {
						mtimeMs = statSync(join(importDir, entry.name)).mtimeMs;
					} catch {
						mtimeMs = 0;
					}
					return { mtimeMs, name: entry.name };
				})
				// Name is the tie-break so the choice stays deterministic when two
				// files share a timestamp, which a single unzip routinely produces.
				.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name))
				.at(0)?.name ?? null
		);
	} catch {
		return null;
	}
}

type CsvSourceResult =
	| {
			readonly ok: true;
			readonly exportedAt: string | null;
			readonly source: ActivitiesCsvSource;
	  }
	| { readonly ok: false; readonly message: string };

/**
 * Open the uploaded artifact as a UTF-8 stream. Bare CSVs stream directly from
 * the caller-owned file descriptor. ZIPs use the shared bounded extractor to
 * stream only `activities.csv` to a scratch file, then parse that file row by
 * row. Neither path materializes the CSV or retains its rows in memory.
 */
async function openActivitiesCsv(filePath: string): Promise<CsvSourceResult> {
	let fd: number;
	try {
		fd = openSync(filePath, "r");
	} catch {
		return { ok: false, message: "The uploaded file could not be opened." };
	}
	let handedOff = false;
	try {
		const size = statSync(filePath).size;
		const result = await streamActivitiesCsvFromFile(fd, filePath, size);
		if (!result.ok) {
			return result;
		}
		handedOff = true;
		return {
			ok: true,
			exportedAt: resolveExportedAt(filePath),
			source: {
				close: () => {
					result.source.close();
					closeSync(fd);
				},
				madeAt: result.source.madeAt,
				read: result.source.read,
			},
		};
	} catch (error) {
		return {
			ok: false,
			message: `The uploaded file could not be read: ${error instanceof Error ? error.message : String(error)}`,
		};
	} finally {
		if (!handedOff) {
			closeSync(fd);
		}
	}
}

/**
 * Match the runtime's full-date filtering on start_date_local locally. A null
 * local day is outside every range: the runtime withholds it too.
 */
function isOutsideRequestedTimeRange(
	localDay: string | null,
	timeRange: { since?: string; until?: string } | undefined,
): boolean {
	return (
		timeRange !== undefined && isOutsideTimeRange(timeRange, localDay, "date")
	);
}

const OPTIONAL_FIELDS = Object.keys(OPTIONAL_COLUMNS);
const missingFields = (columns: ColumnIndex): string[] =>
	Object.entries(OPTIONAL_COLUMNS)
		.filter(([, column]) => columns[column] === null)
		.map(([field]) => field);

interface ExportSurvey {
	/** Null for a file without a readable activity. */
	readonly identity: ExportIdentity | null;
	/** Index of a last row with fewer cells than the header: the file was cut inside it. */
	readonly cutRow: number | null;
}

/** Read the file once, saving nothing, to learn which export it is and whether it is whole. */
async function surveyExport(
	source: ActivitiesCsvSource,
): Promise<ExportSurvey> {
	const hash = createHash("sha1");
	async function* hashed() {
		for await (const chunk of source.read()) {
			hash.update(chunk);
			yield chunk;
		}
	}
	const found: {
		cutRow: number | null;
		header: ColumnIndex | null;
		index: number;
		newest: string | null;
		width: number;
	} = { cutRow: null, header: null, index: -1, newest: null, width: 0 };
	await streamCsvRows(hashed(), (row) => {
		found.index += 1;
		if (found.index === 0) {
			const resolved = resolveColumns(row);
			found.header = "occurrences" in resolved ? resolved : null;
			found.width = row.length;
			return;
		}
		if (!found.header || (row.length === 1 && row[0]?.trim() === "")) return;
		found.cutRow = row.length < found.width ? found.index : null;
		if (found.cutRow !== null) return;
		const start = canonicalStartCursor(
			buildActivityRecord(row, found.header, null)?.start_time,
		);
		if (start && (!found.newest || startIsAfter(start, found.newest))) {
			found.newest = start;
		}
	});
	const { cutRow, newest } = found;
	if (newest === null) return { cutRow, identity: null };
	// A day before its own newest activity, in every time zone, is not when the file was made.
	const { madeAt } = source;
	const plausible =
		madeAt !== null &&
		startIsAfter(`${madeAt.slice(0, 10)}T23:59:59-14:00`, newest);
	return {
		cutRow,
		identity: {
			digest: hash.digest("hex"),
			...(plausible ? { made_at: madeAt } : {}),
			newest_start: newest,
		},
	};
}

export async function collectActivities(
	ctx: CollectContext,
	importDir: string,
	state: ActivitiesState | undefined,
): Promise<void> {
	const { emit, emitRecord } = ctx;
	const fullRefresh = ctx.collectionMode === "full_refresh";
	// Legacy naked/offset cursors remain usable. An unreadable old cursor cannot withhold a record.
	const since = fullRefresh
		? null
		: canonicalStartCursor(state?.last_start_time);
	const timeRange = ctx.requested.get(ACTIVITIES_STREAM)?.time_range;

	let canonicalDir: string;
	try {
		canonicalDir = realpathSync(importDir);
	} catch (error) {
		await emit({
			type: "SKIP_RESULT",
			stream: ACTIVITIES_STREAM,
			reason: "strava_export_not_recognised",
			recovery_hint: { action: "manual_action_required", retryable: false },
			message: `Failed to resolve import directory: ${error instanceof Error ? error.message : String(error)}`,
		});
		return;
	}

	const fileName = findUploadedArtifact(canonicalDir);
	if (!fileName) {
		await emit({
			type: "SKIP_RESULT",
			stream: ACTIVITIES_STREAM,
			reason: "strava_export_not_recognised",
			recovery_hint: { action: "manual_action_required", retryable: false },
			message: `No Strava export found in ${canonicalDir}. Upload the ZIP Strava emailed you, or the ${ACTIVITIES_CSV} from inside it.`,
		});
		// An owner who has not uploaded anything yet has not suffered a failure.
		// Reporting "some of your activities didn't arrive — import it again" for
		// a file that does not exist is the exact dishonesty this enum exists to
		// prevent: every value has to end in the right sentence.
		return;
	}

	const opened = await openActivitiesCsv(join(canonicalDir, fileName));
	if (!opened.ok) {
		await emit({
			type: "SKIP_RESULT",
			stream: ACTIVITIES_STREAM,
			reason: "strava_export_not_recognised",
			recovery_hint: { action: "manual_action_required", retryable: false },
			message: opened.message,
		});
		return;
	}

	const { source, exportedAt } = opened;
	// Strava activities are mutable at source: owners rename them, correct the
	// sport, and delete them. The stream is declared mutable_state and the
	// primary key is stable, so a corrected activity supersedes the saved one
	// rather than duplicating it. Deletions are not followed: an export may be
	// older than what is saved, so a missing row does not prove one.
	connectorDiagnostic("strava", "emit_start", {
		stream: ACTIVITIES_STREAM,
		source: fileName,
		mode: "streaming",
	});
	await emit({
		type: "PROGRESS",
		stream: ACTIVITIES_STREAM,
		message: "Reading your Strava activities",
	});

	let emitted = 0;
	// An activity is saved when it is new or differs from the saved one, whatever
	// its date: an edit in Strava does not move it in time. When the file was made
	// is not part of the activity. A full refresh saves the unchanged ones too.
	const saved = openFingerprintCursor(state, {
		excludeFromFingerprint: RUN_FIELDS,
		isRecordSelected: (data) =>
			ctx.isRecordSelected?.(ACTIVITIES_STREAM, data) ?? true,
	});
	const position = savedThrough(state);
	// Only a fingerprint establishes a known prior activity; the legacy date
	// merely preserves unknown values until a usable current export is read.
	const possiblyLegacy = (record: ActivityRecord): boolean =>
		position !== null && !startIsAfter(record.start_time, position);
	const hadColumns = state?.columns ?? (position ? OPTIONAL_FIELDS : []);
	let keep: string | null = null;
	let kept = 0;
	let uncertainLegacy = 0;
	let selectedOut = false;
	let refused = false;
	let unreadable = 0;
	// Rows a bounded import cannot place, because Activity Date gives no local day.
	let unplaced = 0;
	let earliest: string | null = null;
	let coveredLatest: string | null = null;
	let cursorLatest: string | null = since ?? null;
	const parseState: {
		columns: ColumnIndex | null;
		headerSeen: boolean;
		loadFailure: LoadFailure | null;
	} = { columns: null, headerSeen: false, loadFailure: null };
	let truncated = false;
	let survey: ExportSurvey | null = null;
	let rowIndex = -1;

	try {
		// Which export this is must be known before the first of its values is saved.
		survey = await surveyExport(source);
		keep = whyKeep(survey.identity, state);
		const parsed = await streamCsvRows(source.read(), async (row) => {
			rowIndex += 1;
			if (!parseState.headerSeen) {
				parseState.headerSeen = true;
				const resolved = resolveColumns(row);
				if (!("occurrences" in resolved)) {
					parseState.loadFailure = {
						failed: true,
						reason: "strava_export_columns_unexpected",
						message: resolved.message,
					};
					return;
				}
				parseState.columns = resolved;
				// A saved value is not replaced by none because this file has no column for it.
				const lost = missingFields(resolved).filter((field) =>
					hadColumns.includes(field),
				);
				if (keep === null && lost.length > 0) {
					keep = `this export has no ${lost.map((field) => field.replace(/_(?:kcal|s|m)$/, "").replaceAll("_", " ")).join(", ")}`;
				}
				return;
			}
			const resolvedColumns = parseState.columns;
			if (!resolvedColumns || parseState.loadFailure) {
				return;
			}
			if (row.length === 1 && row[0]?.trim() === "") {
				return; // trailing newline
			}
			if (rowIndex === survey?.cutRow) {
				return; // its last cells, and the end of the one before, are missing
			}
			const record: ActivityRecord | null = buildActivityRecord(
				row,
				resolvedColumns,
				exportedAt,
			);
			if (!record) {
				unreadable += 1;
				return;
			}
			if (timeRange && record.start_date_local === null) {
				unplaced += 1;
				return;
			}
			if (isOutsideRequestedTimeRange(record.start_date_local, timeRange)) {
				return;
			}
			const data = { ...record };
			if (ctx.isRecordSelected?.(ACTIVITIES_STREAM, data) === false) {
				selectedOut = true;
				return;
			}
			const prior = saved.priorFingerprint(record.id);
			if (keep !== null && prior !== undefined) {
				const same = prior === recordFingerprint(data, RUN_FIELDS);
				if (!same) kept += 1;
				if (!(same && fullRefresh)) return;
			} else if (keep !== null && possiblyLegacy(record)) {
				uncertainLegacy += 1;
				return;
			} else if (!saved.shouldEmit(data) && !fullRefresh) {
				return;
			}
			if (!validateRecord(ACTIVITIES_STREAM, data).ok) refused = true;
			// Apply the requested time range before emitRecord. The runtime repeats
			// this guard so emitted activities obey the requested period.
			await emitRecord(ACTIVITIES_STREAM, data);
			emitted += 1;
			if (!earliest || startIsBefore(record.start_time, earliest)) {
				earliest = record.start_time;
			}
			if (!coveredLatest || startIsAfter(record.start_time, coveredLatest)) {
				coveredLatest = record.start_time;
			}
			const checkpoint = canonicalStartCursor(record.start_time);
			if (
				checkpoint &&
				(!cursorLatest || startIsAfter(checkpoint, cursorLatest))
			) {
				cursorLatest = checkpoint;
			}
			if (emitted % 250 === 0) {
				connectorDiagnostic("strava", "emit_batch", {
					stream: ACTIVITIES_STREAM,
					emitted,
					unreadable,
				});
				await emit({
					type: "PROGRESS",
					stream: ACTIVITIES_STREAM,
					message: `Saved ${String(emitted)} Strava activities`,
					count: emitted,
				});
			}
		});
		truncated = Boolean(parsed.error) || survey.cutRow !== null;
	} catch (error) {
		await emit({
			type: "SKIP_RESULT",
			stream: ACTIVITIES_STREAM,
			reason: "strava_export_not_recognised",
			recovery_hint: { action: "manual_action_required", retryable: false },
			message: `The uploaded file could not be read: ${error instanceof Error ? error.message : String(error)}`,
		});
		return;
	} finally {
		source.close();
	}

	const resolvedColumns = parseState.columns;
	if (parseState.loadFailure || !resolvedColumns || !parseState.headerSeen) {
		const failure = parseState.loadFailure;
		if (failure?.reason === "strava_export_columns_unexpected") {
			await emit({
				type: "SKIP_RESULT",
				stream: ACTIVITIES_STREAM,
				reason: "strava_export_columns_unexpected",
				recovery_hint: {
					action: "retry_on_connector_upgrade",
					retryable: false,
				},
				message: failure.message,
			});
		} else {
			await emit({
				type: "SKIP_RESULT",
				stream: ACTIVITIES_STREAM,
				reason: "strava_export_not_recognised",
				recovery_hint: { action: "manual_action_required", retryable: false },
				message: failure?.message ?? `${ACTIVITIES_CSV} has no header row.`,
			});
		}
		return;
	}

	// Three outcomes that must not be conflated, because each ends in a different
	// sentence to the owner:
	//
	//   truncated     the file stopped mid-row, so activities exist beyond what we
	//                 read. Importing again can recover them.
	//   unreadable>0  the file was read to the end; some rows carried no usable id
	//                 or date. The owner can import a corrected export to recover them.
	//   emitted===0   nothing in range. Ordinary, and not a failure at all.
	let reason: CollectionReason | null = null;
	if (truncated) {
		reason = "collection_interrupted";
	} else if (unreadable > 0) {
		reason = "records_unreadable";
	}

	if (reason) {
		await emit({
			type: "SKIP_RESULT",
			stream: ACTIVITIES_STREAM,
			reason: COLLECTION_SKIP_REASON[reason],
			// Retrying the same bytes cannot recover a cut-off file or bad row.
			recovery_hint: { action: "manual_action_required", retryable: false },
			message: truncated
				? `${ACTIVITIES_CSV} ended mid-row, so an unknown number of activities were not read.`
				: `${String(unreadable)} row(s) in ${ACTIVITIES_CSV} had no usable activity id or date. Import a corrected export to recover them.`,
			diagnostics: { unreadable_rows: unreadable, truncated },
			// The position sent below still leaves these rows to a later export. Without
			// this, the app would drop it, and an older export could then overwrite this one.
			continuation: {
				boundary: "activities",
				considered: emitted + Math.max(1, unreadable),
				covered: emitted,
				owner: "runtime",
				remaining: true,
				slice_start: 0,
				slice_end: emitted,
			},
		});
	}

	if (unplaced > 0) {
		// The range's contents cannot be proven: these activities may be in it.
		await ctx.reportStreamFailure?.(
			ACTIVITIES_STREAM,
			`${unplaced === 1 ? "1 activity in your Strava export does" : `${String(unplaced)} activities in your Strava export do`} not say your local date, so ${unplaced === 1 ? "it" : "they"} cannot be matched to your date range and ${unplaced === 1 ? "was" : "were"} not saved. Choose all dates and import again.`,
		);
	}

	// Keep the source-coverage facts visible after removing the dedicated
	// coverage stream. This message contains only schema field names,
	// counts, and timestamps; it never includes activity content.
	const fieldsUnavailable = missingFields(resolvedColumns);
	const coverageStatus =
		truncated || unreadable > 0 || unplaced > 0 || fieldsUnavailable.length > 0
			? "partial"
			: emitted === 0
				? "empty"
				: "complete";
	connectorDiagnostic("strava", "coverage", {
		stream: ACTIVITIES_STREAM,
		status: coverageStatus,
		fields_unavailable: fieldsUnavailable.join(",") || "none",
		window_requested_from: timeRange?.since ?? since ?? "none",
		window_requested_to: timeRange?.until ?? "none",
		window_covered_from: earliest ?? "none",
		window_covered_to: coveredLatest ?? "none",
	});
	const partialReasons = [
		truncated ? "the export file was cut short" : null,
		unreadable > 0
			? `${String(unreadable)} ${unreadable === 1 ? "row" : "rows"} could not be read`
			: null,
		unplaced > 0
			? `${String(unplaced)} ${unplaced === 1 ? "activity has" : "activities have"} no local date to match the requested period`
			: null,
		fieldsUnavailable.length > 0
			? "some details were not in your export"
			: null,
	].filter((reason): reason is string => reason !== null);
	if (kept > 0) {
		await emit({
			type: "PROGRESS",
			stream: ACTIVITIES_STREAM,
			count: kept,
			message: `Kept ${String(kept)} saved Strava ${kept === 1 ? "activity" : "activities"} as before: ${String(keep)}.`,
		});
	}
	if (uncertainLegacy > 0) {
		await emit({
			type: "PROGRESS",
			stream: ACTIVITIES_STREAM,
			count: uncertainLegacy,
			message: `Kept ${String(uncertainLegacy)} Strava ${uncertainLegacy === 1 ? "activity" : "activities"} unchanged because it is not known whether they were saved before the update. Import your newest complete export to settle this.`,
		});
	}
	await emit({
		type: "PROGRESS",
		stream: ACTIVITIES_STREAM,
		count: emitted,
		message:
			coverageStatus === "partial"
				? `Finished Strava activities: ${String(emitted)} saved; ${partialReasons.join("; ")}`
				: `Finished Strava activities: ${String(emitted)} saved`,
	});

	const newest =
		survey?.identity && whyKeep(survey.identity, state) === null
			? survey.identity
			: state?.export;
	const completeCurrentExport =
		survey?.identity &&
		keep === null &&
		!truncated &&
		unreadable === 0 &&
		unplaced === 0 &&
		!refused &&
		!selectedOut &&
		!timeRange &&
		!ctx.requested.get(ACTIVITIES_STREAM)?.resources?.length &&
		fieldsUnavailable.length === 0;
	// An unread or unplaced activity may predate the newest good row.
	// Keep the previous cursor so a corrected export can recover it.
	await emit({
		type: "STATE",
		stream: ACTIVITIES_STREAM,
		cursor: {
			fingerprints: saved.toState(),
			...(position && !completeCurrentExport
				? { saved_through: position }
				: {}),
			...(newest ? { export: newest } : {}),
			columns: OPTIONAL_FIELDS.filter(
				(field) =>
					hadColumns.includes(field) || !fieldsUnavailable.includes(field),
			),
			last_start_time:
				truncated || unreadable > 0 || unplaced > 0
					? (since ?? null)
					: cursorLatest,
		},
	});
}

if (isMainModule(import.meta.url)) runConnector({
	name: "strava",
	validateRecord,
	// Without this the runtime falls back to a field named "date", which these
	// records do not have, and any connection carrying an owner-declared time
	// scope fails the whole run instead of filtering.
	async collect(ctx) {
		const importDir =
			process.env.STRAVA_EXPORT_DIR ||
			join(homedir(), ".pdpp", "imports", "strava");

		const state = ctx.state as StravaState | undefined;

		let isImportDirectory = false;
		try {
			isImportDirectory = statSync(importDir).isDirectory();
		} catch {
			// A missing or unreadable path cannot be used as an import directory.
		}
		if (!isImportDirectory) {
			// This is the commonest first-run state, and it used to emit a bare
			// PROGRESS and return — the requested activity stream would look healthy
			// despite collecting nothing.
			if (ctx.requested.has(ACTIVITIES_STREAM)) {
				await ctx.emit({
					type: "SKIP_RESULT",
					stream: ACTIVITIES_STREAM,
					reason: "strava_export_not_recognised",
					recovery_hint: { action: "manual_action_required", retryable: false },
					message: `No Strava import directory at ${importDir}. Set STRAVA_EXPORT_DIR, or put the archive in ~/.pdpp/imports/strava/`,
				});
			}
			return;
		}

		if (!ctx.requested.has(ACTIVITIES_STREAM)) {
			return;
		}
		await collectActivities(ctx, importDir, state?.activities);
	},
});
