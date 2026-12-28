#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP Netflix Export Connector (v0.1.0) — file-based.
 *
 * Auth: none. Two distinct owner-provided sources are supported, and
 * neither is misread as the other (see parsers.ts detectViewingActivitySchema):
 *
 *   1. Immediate CSV — netflix.com/viewingactivity (Account > Profiles >
 *      Viewing activity), "Download all". Produces a `Title,Date` CSV
 *      instantly, per-profile, day-precision only.
 *   2. Full export — netflix.com/account/getmyinfo (up to 30 days to
 *      prepare; the account-wide fallback, e.g. for inactive accounts).
 *      The .zip contains CONTENT_INTERACTION/ViewingActivity.csv with
 *      Profile Name/Start Time (UTC)/Duration/Device Type/etc., full
 *      instant-precision timestamps.
 *
 * Streams:
 *   - viewing_activity
 *
 * Each import is a full snapshot, and the cursor is never used to skip rows:
 * the direct CSV is per profile while the cursor is one per stream, so a
 * second profile's CSV holds rows older than the first profile's newest, and
 * a later export can hold viewing dated before an earlier export's newest
 * row. Every row is emitted on every run; record ids derive from the row's
 * content, so a row imported before upserts itself. STATE still records the
 * latest viewing time seen.
 */

import {
	closeSync,
	existsSync,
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
	buildViewingActivityRecord,
	detectViewingActivitySchema,
	directHistoryOccurrences,
	extractViewingActivityArtifactFromFile,
	inferDirectHistoryDateOrderFromRows,
	parseCSVContentForValidation,
	parseCSVFile,
	resolveViewingActivityFile,
} from "./parsers.ts";
import { validateRecord } from "./schemas.ts";
import type {
	DirectHistoryDateOrder,
	NetflixExportState,
	StreamTimestampState,
	ViewingActivitySourceSchema,
} from "./types.ts";

const UPLOADED_ARTIFACT_RE = /\.(csv|zip)$/i;

/**
 * Find an owner-uploaded artifact (raw ViewingActivity.csv or the official
 * Netflix export zip) written flat into the import dir by the manual-upload
 * route. Falls back to null so callers can try the legacy pre-extracted
 * CONTENT_INTERACTION/ViewingActivity.csv directory layout.
 */
function findUploadedArtifact(importDir: string): string | null {
	try {
		// The newest first: a previous upload stays beside the new one, and its
		// name can sort first. The name settles a tie.
		const [newest] = readdirSync(importDir, { withFileTypes: true })
			.filter(
				(entry) => entry.isFile() && UPLOADED_ARTIFACT_RE.test(entry.name),
			)
			.map(({ name }) => ({
				name,
				mtimeMs: statSync(join(importDir, name)).mtimeMs,
			}))
			.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
		return newest?.name ?? null;
	} catch {
		return null;
	}
}

interface LoadedRows {
	malformedCount: number;
	rows: Record<string, string | undefined>[];
	schema: ViewingActivitySourceSchema;
}

interface LoadRowsSkip {
	message: string;
	reason:
		| "archive_security_violation"
		| "csv_parse_error"
		| "records_not_found"
		| "import_exceeds_bounded_read_policy"
		| "unrecognized_csv_schema"
		| "ambiguous_date_order";
}

/**
 * Detect which of Netflix's two CSV schemas a parse result's header row
 * matches. Returns a skip when headers are missing/unrecognized/mixed —
 * NEVER guesses at a schema, since silently misreading one shape as the
 * other would corrupt watched_at precision and drop fields that don't exist.
 */
function classifyBySchema(parseResult: {
	headers: string[];
	rows: Record<string, string | undefined>[];
	malformedCount: number;
}): LoadedRows | LoadRowsSkip {
	const schema = detectViewingActivitySchema(parseResult.headers);
	if (!schema) {
		return {
			reason: "unrecognized_csv_schema",
			message: `CSV header row does not match either known Netflix viewing-activity schema (direct "Title,Date" download, or the getmyinfo export's Profile Name/Start Time (UTC)/Duration/... columns).`,
		};
	}
	return {
		malformedCount: parseResult.malformedCount,
		rows: parseResult.rows,
		schema,
	};
}

/**
 * Reads the uploaded artifact via a file descriptor. For a .zip upload, the
 * archive is never buffered whole in memory (see
 * extractViewingActivityArtifactFromFile's doc comment for exactly what is
 * and isn't bounded — the .csv branch is still a whole-file read). Mirrors
 * the pre-existing "missing/unreadable file treated as empty, not thrown"
 * contract of the buffer-based path it replaces.
 */
function extractUploadedArtifactFromFile(
	canonicalImportDir: string,
	uploadedFileName: string,
) {
	const filePath = join(canonicalImportDir, uploadedFileName);
	let fd: number;
	try {
		fd = openSync(filePath, "r");
	} catch {
		return {
			ok: false as const,
			code: "file_unreadable" as const,
			message: "The uploaded file could not be read.",
		};
	}
	try {
		const fileSize = statSync(filePath).size;
		return extractViewingActivityArtifactFromFile(
			fd,
			fileSize,
			uploadedFileName,
		);
	} finally {
		closeSync(fd);
	}
}

function loadUploadedArtifactRows(
	canonicalImportDir: string,
	uploadedFileName: string,
): LoadedRows | LoadRowsSkip {
	const artifact = extractUploadedArtifactFromFile(
		canonicalImportDir,
		uploadedFileName,
	);
	if (!artifact.ok) {
		// entry_too_large / total_too_large / too_many_entries: a real (or
		// plausibly real) export that tripped the decompression-bomb policy —
		// distinct SKIP_RESULT reason so this never reads as "not a Netflix
		// export" when it actually is one, just too large to safely process.
		const isSizePolicyRejection =
			artifact.code === "entry_too_large" ||
			artifact.code === "total_too_large" ||
			artifact.code === "too_many_entries";
		return {
			reason: isSizePolicyRejection
				? "import_exceeds_bounded_read_policy"
				: "csv_parse_error",
			message: isSizePolicyRejection
				? `Uploaded file '${uploadedFileName}' exceeds the safe read policy: ${artifact.message}`
				: artifact.code === "file_unreadable"
					? `Uploaded Netflix file ${JSON.stringify(uploadedFileName)} could not be read. Check that the file is available, then sync again.`
					: `Uploaded file '${uploadedFileName}' does not contain a recognizable ViewingActivity.csv (expected a raw CSV export or the official Netflix getmyinfo zip archive).`,
		};
	}
	const parseResult = parseCSVContentForValidation(artifact.csvText);
	if (parseResult.error) {
		return { reason: "csv_parse_error", message: parseResult.error };
	}
	return classifyBySchema(parseResult);
}

async function loadLegacyDirectoryRows(
	canonicalImportDir: string,
): Promise<LoadedRows | LoadRowsSkip> {
	const fileResult = resolveViewingActivityFile(canonicalImportDir);
	if (fileResult.error) {
		return { reason: "archive_security_violation", message: fileResult.error };
	}
	if (!fileResult.path) {
		return {
			reason: "records_not_found",
			message:
				"Netflix export ViewingActivity.csv was not found in the configured import directory (expected: CONTENT_INTERACTION/ViewingActivity.csv, or an uploaded ViewingActivity.csv/.zip)",
		};
	}
	const parseResult = await parseCSVFile(fileResult.path);
	if (parseResult.error) {
		return { reason: "csv_parse_error", message: parseResult.error };
	}
	return classifyBySchema(parseResult);
}

function isLoadRowsSkip(
	result: LoadedRows | LoadRowsSkip,
): result is LoadRowsSkip {
	return "reason" in result;
}

/**
 * True when at least one direct_history row's date is genuinely ambiguous
 * without a dataset-inferred order: no-order parsing fails, but at least
 * one explicit field order builds a record. Malformed dates that fail both
 * orders remain per-row skips rather than blocking the entire import.
 * Used only after inferDirectHistoryDateOrderFromRows already found no
 * disambiguating row, to distinguish "no ambiguous dates at all" (fine, the
 * whole file might just be empty/malformed for unrelated reasons) from
 * "genuinely all-ambiguous, needs a typed coverage gap."
 */
function hasAmbiguousDirectHistoryDates(
	rows: Record<string, string | undefined>[],
): boolean {
	return rows.some((row) => {
		const dateRaw = row.date;
		if (!dateRaw) {
			return false;
		}
		return (
			buildViewingActivityRecord(row, "direct_history", null) === null &&
			(buildViewingActivityRecord(row, "direct_history", "DMY") !== null ||
				buildViewingActivityRecord(row, "direct_history", "MDY") !== null)
		);
	});
}

/**
 * Resolve direct_history's dataset-level DD/MM-vs-MM/DD date order (see
 * inferDirectHistoryDateOrderFromRows). Returns the inferred order, or a
 * skip when the entire dataset is ambiguous — never guessed, never silently
 * dropped. No-op (null order) for full_export, whose timestamps have no
 * field-order ambiguity.
 */
function resolveDateOrder(
	schema: ViewingActivitySourceSchema,
	rows: Record<string, string | undefined>[],
): { order: DirectHistoryDateOrder | null } | LoadRowsSkip {
	if (schema !== "direct_history") {
		return { order: null };
	}
	const order = inferDirectHistoryDateOrderFromRows(rows);
	if (order || !hasAmbiguousDirectHistoryDates(rows)) {
		return { order };
	}
	// At least one date needs an order, but the dataset provides no consistent
	// evidence (none or conflicting). Never guess or silently drop rows:
	// surface a typed, actionable coverage gap instead.
	return {
		reason: "ambiguous_date_order",
		message:
			"Some dates in this Netflix viewing history CSV need DD/MM or MM/DD order, but the rows either do not establish an order or disagree. Re-export with unambiguous dates, or supply a file whose date-order evidence is consistent.",
	};
}

function isDateOrderSkip(
	result: { order: DirectHistoryDateOrder | null } | LoadRowsSkip,
): result is LoadRowsSkip {
	return "reason" in result;
}

async function collectViewingActivity(
	ctx: CollectContext,
	importDir: string,
	streamState: StreamTimestampState | undefined,
): Promise<void> {
	const { emit, emitRecord } = ctx;
	const stream = "viewing_activity";

	let canonicalImportDir: string;
	try {
		canonicalImportDir = realpathSync(importDir);
	} catch (err) {
		await emit({
			type: "SKIP_RESULT",
			stream,
			reason: "archive_security_violation",
			recovery_hint: { action: "manual_action_required", retryable: false },
			message: `Failed to resolve import directory: ${err instanceof Error ? err.message : String(err)}`,
		});
		return;
	}

	const uploadedFileName = findUploadedArtifact(canonicalImportDir);
	const loaded = uploadedFileName
		? loadUploadedArtifactRows(canonicalImportDir, uploadedFileName)
		: await loadLegacyDirectoryRows(canonicalImportDir);

	if (isLoadRowsSkip(loaded)) {
		await emit({
			type: "SKIP_RESULT",
			stream,
			reason: loaded.reason,
			// A changed Netflix CSV layout needs a connector upgrade; every other
			// load failure is a file the owner must upload again.
			recovery_hint:
				loaded.reason === "unrecognized_csv_schema"
					? { action: "retry_on_connector_upgrade", retryable: false }
					: { action: "manual_action_required", retryable: false },
			message: loaded.message,
		});
		return;
	}

	const { rows, malformedCount, schema } = loaded;

	if (malformedCount > 0) {
		connectorDiagnostic("netflix_export", "malformed_rows", {
			phase: "emit",
			pass: "emit",
			stream: "viewing_activity",
			count: malformedCount,
		});
	}

	const dateOrderResult = resolveDateOrder(schema, rows);
	if (isDateOrderSkip(dateOrderResult)) {
		await emit({
			type: "SKIP_RESULT",
			stream,
			reason: dateOrderResult.reason,
			recovery_hint: { action: "retry_on_connector_upgrade", retryable: false },
			message: dateOrderResult.message,
		});
		return;
	}
	const { order: dateOrder } = dateOrderResult;

	let latest: string | undefined = streamState?.last_timestamp;
	let skippedCount = 0;
	let emittedCount = 0;

	connectorDiagnostic("netflix_export", "emit_start", {
		phase: "emit",
		pass: "emit",
		stream: "viewing_activity",
		source_schema: schema,
		total_items: rows.length,
		malformed: malformedCount,
	});
	await emit({
		type: "PROGRESS",
		stream,
		message: `Reading ${rows.length} Netflix viewing records`,
	});

	const occurrences =
		schema === "direct_history"
			? directHistoryOccurrences(rows, dateOrder)
			: [];
	for (const [index, row] of rows.entries()) {
		const rec = buildViewingActivityRecord(
			row,
			schema,
			dateOrder,
			occurrences[index] ?? 1,
		);

		// Skip rows that couldn't be parsed
		if (!rec) {
			skippedCount += 1;
			continue;
		}

		await emitRecord(stream, { ...rec });
		emittedCount += 1;

		if (!latest || rec.watched_at > latest) {
			latest = rec.watched_at;
		}

		if (emittedCount % 100 === 0) {
			connectorDiagnostic("netflix_export", "emit_counts", {
				phase: "emit",
				pass: "emit",
				stream: "viewing_activity",
				emitted: emittedCount,
				skipped: skippedCount,
			});
			await emit({
				type: "PROGRESS",
				stream,
				message: `Saved ${emittedCount} Netflix viewing records`,
			});
		}
	}

	if (malformedCount > 0) {
		await emit({
			type: "SKIP_RESULT",
			stream,
			reason: "csv_parse_error",
			recovery_hint: { action: "manual_action_required", retryable: false },
			message:
				"The end of the Netflix viewing history file could not be read. The readable rows were imported; retry with a complete export.",
		});
	}
	if (skippedCount > 0) {
		await emit({
			type: "SKIP_RESULT",
			stream,
			reason: "csv_parse_error",
			recovery_hint: { action: "retry_on_connector_upgrade", retryable: false },
			message: `Skipped ${skippedCount} of ${rows.length} Netflix viewing history rows because they could not be read.`,
		});
	}

	// Update state with the latest timestamp seen
	await emit({ type: "STATE", stream, cursor: { last_timestamp: latest } });
}

runConnector({
	name: "netflix_export",
	validateRecord,
	async collect(ctx) {
		const importDir =
			process.env.NETFLIX_EXPORT_DIR ||
			join(homedir(), ".pdpp", "imports", "netflix_export");

		if (!existsSync(importDir)) {
			connectorDiagnostic("netflix_export", "import_dir_not_found", {
				import_dir: importDir,
				env_var: "NETFLIX_EXPORT_DIR",
				default_dir: "~/.pdpp/imports/netflix_export/",
			});
			await ctx.emit({
				type: "PROGRESS",
				message: "No Netflix export found. Upload your Netflix data download.",
			});
			return;
		}

		const typedState = ctx.state as NetflixExportState | undefined;
		if (ctx.requested.has("viewing_activity")) {
			await collectViewingActivity(
				ctx,
				importDir,
				typedState?.viewing_activity,
			);
		}
	},
});
