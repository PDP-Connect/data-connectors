#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP iMessage Connector (v0.1.0)
 *
 * Reads ~/Library/Messages/chat.db (macOS only by default). SQLite is
 * read-only opened via `node:sqlite`'s `DatabaseSync` (unflagged since
 * Node 22.13, and this repo's minimum supported engine) — deliberately not
 * `better-sqlite3`, a native compiled dependency: this connector must ship in
 * the published `@pdpp/local-collector` npx bundle (see
 * `packages/local-collector/scripts/validate-package.ts`'s forbidden-pattern
 * list), and a native module can't. User may override with IMESSAGE_DB_PATH
 * env var (useful for copying chat.db off a machine and running the
 * connector on Linux).
 *
 * Incremental for `messages`: a run reads the rows that were added since the
 * last run (by ROWID, because iCloud can add old messages late) and reads the
 * last days again (by message.date, Apple epoch: seconds/nanos since
 * 2001-01-01), because messages can change. `chats` and `participants`
 * are full resnapshots each run (mutable_state); a chat whose record is
 * unchanged is not sent again, and a full refresh sends every chat.
 * `attachments` reads every row and every file again on each run, but
 * uploads and sends one only when it is new or something in its record
 * changed; a full refresh sends all of them. Neither query has an incremental
 * cursor (see manifests/imessage.json's incremental:false on both streams).
 *
 * Attachment bytes are only ever read from inside a trusted root directory
 * (default ~/Library/Messages/Attachments, override via
 * IMESSAGE_ATTACHMENTS_ROOT — same override pattern as IMESSAGE_DB_PATH).
 * Every candidate path is canonicalized and verified to resolve inside that
 * root before any read; `../` traversal, an absolute path outside the root,
 * and a symlink that escapes the root are all rejected the same way a
 * missing file is: hydration_status="missing", no local path in the
 * diagnostic. This connector never reads attachment bytes from outside that
 * root, no matter what chat.db's attachment.filename column claims.
 *
 * That canonicalize-then-verify check and the eventual read are two
 * separate syscalls with a window between them (check-then-use / TOCTOU):
 * something with local write access to the Attachments tree could in
 * principle swap the final path component for an escaping symlink after
 * the check passes but before the read happens. readAttachmentFileSync()
 * closes that window by opening the already-canonical path with
 * O_NOFOLLOW and doing every subsequent operation (fstat, byte-cap check,
 * read) through that single fd — the kernel resolves the name to an inode
 * exactly once, and a symlink swapped in after the check causes the open
 * itself to fail rather than being silently followed. macOS (this
 * connector's only supported platform) provides O_NOFOLLOW unconditionally.
 * readAttachmentFileSync is exported (alongside resolveMaxAttachmentBytes
 * and resolveAttachmentsRoot, the existing pattern for this module's
 * independently-testable internals) specifically so a test can call this
 * exact primitive directly against a final-component symlink and assert
 * O_NOFOLLOW is what rejects it — no env-var backdoor that mutates a real
 * user's filesystem, no timing race, no source-text inspection.
 *
 * `chat.db`'s schema (message/handle/chat/chat_message_join/
 * chat_handle_join/attachment/message_attachment_join tables) is entirely
 * reverse-engineered by the open-source forensics/backup community — Apple
 * publishes no documentation of it anywhere. This connector must never claim
 * Apple-official support for that schema, and never infer deletion support:
 * chat.db exposes no reliable tombstone/deletion signal.
 */

import { createHash } from "node:crypto";
import {
	closeSync,
	existsSync,
	constants as fsConstants,
	fstatSync,
	openSync,
	readSync,
	realpathSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isMainModule } from "@pdpp/connector-protocol";
import { makeBlobUploadGapReporter } from "../../packages/polyfill-connectors/src/blob-upload-gap.ts";
import { connectorDiagnostic } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import {
	type RecordData,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	makeReferenceBlobUploader,
	type ReferenceBlobRef,
	runtimeBlobUploadAvailable,
} from "../../packages/polyfill-connectors/src/reference-blob-uploader.ts";
import {
	planRead,
	type ReadSince,
} from "../../packages/polyfill-connectors/src/start-date.ts";
import { UnchangedUploads } from "../../packages/polyfill-connectors/src/unchanged-uploads.ts";
import { readAttributedBody } from "./attributed-body.ts";
import { validateRecord } from "./schemas.ts";

export interface MessageRow {
	attributed_body: Uint8Array | null;
	cache_has_attachments: number | null;
	chat_id: number | null;
	date: string | null;
	date_read: string | null;
	guid: string | null;
	handle: string | null;
	id: number;
	is_from_me: number;
	service: string | null;
	text: string | null;
}

interface ChatRow {
	chat_identifier: string | null;
	display_name: string | null;
	id: number;
	service_name: string | null;
	style: number | null;
}

interface ParticipantRow {
	chat_id: number;
	handle: string | null;
}

interface AttachmentRow {
	chat_id: number | null;
	filename: string | null;
	message_guid: string | null;
	message_id: number;
	message_rowid: number;
	mime_type: string | null;
	rowid: number;
	total_bytes: number | null;
}

// Apple cocoa epoch offset: seconds from 1970 to 2001-01-01 UTC.
const APPLE_EPOCH_SEC = 978_307_200;
const APPLE_NANOS_THRESHOLD = 10_000_000_000n;
const NANOS_PER_MS = 1_000_000n;
const NANOS_PER_SEC = 1_000_000_000n;
const MS_PER_SEC = 1000n;
const MAX_SQLITE_INTEGER = 9_223_372_036_854_775_807n;
// Messages of the last days are read again on every run. Apple allows edits
// for 15 minutes and "undo send" for 2 minutes after sending; read times come
// later. The window ends at the newest message, not at the clock.
const REREAD_WINDOW_NANOS = 7n * 86_400n * NANOS_PER_SEC;
// Messages are a lightweight row scan (no I/O beyond the SQLite read), so a
// wide interval keeps PROGRESS noise low on large histories. Attachments
// each do a stat + read + network blob upload — much more expensive per
// item — so a narrower interval keeps progress visible during a slow batch.
const PROGRESS_INTERVAL_ROWS = 10_000;
const ATTACHMENT_PROGRESS_INTERVAL = 25;

// Conservative default cap for local attachment reads, matching Gmail's
// documented-default pattern (25 MiB). Operators can raise/lower with
// PDPP_IMESSAGE_MAX_ATTACHMENT_BYTES; non-positive/non-numeric overrides are
// ignored so a misconfigured env var can never silently disable the cap.
export const DEFAULT_MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const MAX_ATTACHMENT_BYTES_ENV = "PDPP_IMESSAGE_MAX_ATTACHMENT_BYTES";
const POSITIVE_INTEGER_PATTERN = /^\d+$/;

export function resolveMaxAttachmentBytes(
	env: NodeJS.ProcessEnv = process.env,
): number {
	const raw = env[MAX_ATTACHMENT_BYTES_ENV];
	if (!(raw && POSITIVE_INTEGER_PATTERN.test(raw))) {
		return DEFAULT_MAX_ATTACHMENT_BYTES;
	}
	const parsed = Number.parseInt(raw, 10);
	if (!Number.isFinite(parsed) || parsed <= 0) {
		return DEFAULT_MAX_ATTACHMENT_BYTES;
	}
	return parsed;
}

// Attachment bytes are only ever read from inside this root. Default matches
// the well-known macOS Messages Attachments directory; operators can
// override with IMESSAGE_ATTACHMENTS_ROOT for the same reason
// IMESSAGE_DB_PATH is overridable — copying chat.db (and its Attachments
// tree) off the originating machine, or pointing the connector at a fixture
// root in tests. This is deliberately an env var, matching the existing
// IMESSAGE_DB_PATH/WHATSAPP_EXPORT_DIR pattern, not a new configuration
// mechanism.
const ATTACHMENTS_ROOT_ENV = "IMESSAGE_ATTACHMENTS_ROOT";

export function resolveAttachmentsRoot(
	env: NodeJS.ProcessEnv = process.env,
): string {
	return (
		env[ATTACHMENTS_ROOT_ENV] || join(homedir(), "Library/Messages/Attachments")
	);
}

interface SafeAttachmentPathResult {
	ok: boolean;
	path: string | null;
}

// Resolves `rawPath` (chat.db's raw attachment.filename column, `~`-prefixed
// or absolute) against `root` and verifies the result is genuinely inside
// `root` before returning it — the one and only gate attachment bytes pass
// through before being read.
//
// realpathSync() is the load-bearing call: it fully resolves `..` segments
// AND symlinks (both the path's own components and the root's), so a
// candidate that traverses out via `../../etc/passwd`, an absolute path
// recorded outside the root, or a symlink placed inside the root that
// points outside it, all collapse to the same real filesystem location —
// and that location is then string-prefix-checked against the root's own
// real location. A path that doesn't exist (ENOENT) or can't be resolved
// (permissions, a symlink cycle) fails closed with ok:false, same as a
// path that resolves outside the root; no exception ever propagates past
// this function, and the raw/resolved path is never included in the
// result — callers must not log `rawPath` on an ok:false result.
function resolveSafeAttachmentPath(
	rawPath: string,
	root: string,
): SafeAttachmentPathResult {
	const expanded = rawPath.startsWith("~")
		? join(homedir(), rawPath.slice(1))
		: rawPath;
	let realRoot: string;
	try {
		realRoot = realpathSync(root);
	} catch {
		// The trusted root itself doesn't exist or isn't reachable — every
		// attachment fails closed, since there is nothing safe to compare
		// against.
		return { ok: false, path: null };
	}
	let realCandidate: string;
	try {
		realCandidate = realpathSync(expanded);
	} catch {
		return { ok: false, path: null };
	}
	const withinRoot =
		realCandidate === realRoot || realCandidate.startsWith(realRoot + sep);
	if (!withinRoot) {
		return { ok: false, path: null };
	}
	return { ok: true, path: realCandidate };
}

function parseAppleInteger(raw: unknown): bigint | null {
	if (typeof raw === "number" && !Number.isSafeInteger(raw)) return null;
	if (
		typeof raw !== "number" &&
		typeof raw !== "bigint" &&
		(typeof raw !== "string" || !/^-?\d{1,19}$/.test(raw))
	)
		return null;
	const value = BigInt(raw);
	return value >= -MAX_SQLITE_INTEGER - 1n && value <= MAX_SQLITE_INTEGER
		? value
		: null;
}

function appleDateInNanos(value: bigint): bigint {
	const nanos = value > APPLE_NANOS_THRESHOLD ? value : value * NANOS_PER_SEC;
	return nanos > MAX_SQLITE_INTEGER
		? MAX_SQLITE_INTEGER
		: nanos < -MAX_SQLITE_INTEGER - 1n
			? -MAX_SQLITE_INTEGER - 1n
			: nanos;
}

export function appleDateToIso(
	raw: number | bigint | string | null | undefined,
): string | null {
	// Preserve the historical display-only conversion for numeric callers.
	// Database rows and exact cursor values go through the integer path.
	if (
		typeof raw === "number" &&
		Number.isFinite(raw) &&
		!Number.isSafeInteger(raw)
	) {
		const seconds =
			raw > Number(APPLE_NANOS_THRESHOLD) ? raw / Number(NANOS_PER_SEC) : raw;
		const date = new Date((APPLE_EPOCH_SEC + seconds) * Number(MS_PER_SEC));
		return Number.isFinite(date.valueOf()) ? date.toISOString() : null;
	}
	const value = parseAppleInteger(raw);
	if (value === null || value === 0n) return null;
	const ms =
		value > APPLE_NANOS_THRESHOLD ? value / NANOS_PER_MS : value * MS_PER_SEC;
	const date = new Date(Number(BigInt(APPLE_EPOCH_SEC) * MS_PER_SEC + ms));
	return Number.isFinite(date.valueOf()) ? date.toISOString() : null;
}

// Returns true when `table` exists in the opened database. chat.db's schema
// has drifted across macOS releases (e.g. chat_handle_join predates some
// early schema versions; attachment column names have shifted). Streams
// built on an absent table degrade to SKIP_RESULT rather than crashing the
// whole run — the `messages` stream must keep working even if group-chat or
// attachment tables are missing/renamed on a given macOS version.
function tableExists(db: DatabaseSync, table: string): boolean {
	const row = db
		.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
		.get(table);
	return row !== undefined;
}

function tableColumns(db: DatabaseSync, table: string): Set<string> {
	const rows = db
		.prepare("SELECT name FROM pragma_table_info(?)")
		.iterate(table) as IterableIterator<{ name: string }>;
	return new Set(Array.from(rows, (row) => row.name));
}

export interface MessageRangeQuery {
	order: string;
	params: bigint[];
	where: string;
}

/**
 * The three message groups, each filtered and ordered on the raw `m.date`
 * column so SQLite can use the date index. A normalizing CASE in WHERE or
 * ORDER BY hides the column from the index and makes every resume scan the
 * whole table. Seconds and nanoseconds live in the same column, so each unit
 * gets its own raw range; the caller merges them by normalized time.
 */
export function messageRangeQueries(
	since: bigint,
	afterRowid: bigint = MAX_SQLITE_INTEGER,
): {
	late: MessageRangeQuery;
	nanoseconds: MessageRangeQuery;
	seconds: MessageRangeQuery;
	unusable: MessageRangeQuery;
} {
	const sinceNanos = appleDateInNanos(since);
	// A seconds row is read when date * 1e9 >= since, that is date >= ceil(since / 1e9).
	const secondsSince =
		sinceNanos / NANOS_PER_SEC + (sinceNanos % NANOS_PER_SEC > 0n ? 1n : 0n);
	const nanosFloor =
		sinceNanos > APPLE_NANOS_THRESHOLD
			? sinceNanos
			: APPLE_NANOS_THRESHOLD + 1n;
	const order = "m.date ASC, m.ROWID ASC";
	return {
		// Missing and non-positive dates have no cursor position; they are read
		// only so they can be reported.
		unusable: {
			where: "m.date IS NULL OR m.date <= 0",
			order: "m.ROWID ASC",
			params: [],
		},
		// Rows that were added after the last run, but are dated before `since`.
		// The unary plus keeps SQLite on the row ids: few rows are new.
		late: {
			where: `m.ROWID > ? AND ((+m.date > 0 AND +m.date <= ${APPLE_NANOS_THRESHOLD} AND +m.date < ?) OR (+m.date > ${APPLE_NANOS_THRESHOLD} AND +m.date < ?))`,
			order: "m.ROWID ASC",
			params: [afterRowid, secondsSince, nanosFloor],
		},
		seconds: {
			where: `m.date > 0 AND m.date <= ${APPLE_NANOS_THRESHOLD} AND m.date >= ?`,
			order,
			params: [secondsSince],
		},
		nanoseconds: {
			where: `m.date > ${APPLE_NANOS_THRESHOLD} AND m.date >= ?`,
			order,
			params: [nanosFloor],
		},
	};
}

/** Old dated rows newly read since the last receipt watermark. Disjoint
 * from the ordinary recent-time and new-ROWID ranges. Both raw units retain
 * their own inclusive lower and upper bounds. */
function oldReadReceiptQuery(
	since: bigint,
	afterRowid: bigint,
	bounds: { lower: bigint; upper: bigint },
): MessageRangeQuery {
	const start = appleDateInNanos(since);
	const secondsSince =
		start / NANOS_PER_SEC + (start % NANOS_PER_SEC > 0n ? 1n : 0n);
	const nanosFloor =
		start > APPLE_NANOS_THRESHOLD ? start : APPLE_NANOS_THRESHOLD + 1n;
	const readSeconds =
		bounds.lower / NANOS_PER_SEC +
		(bounds.lower % NANOS_PER_SEC > 0n ? 1n : 0n);
	return {
		where: `m.ROWID <= ? AND ((m.date > 0 AND m.date <= ${APPLE_NANOS_THRESHOLD} AND m.date < ?) OR (m.date > ${APPLE_NANOS_THRESHOLD} AND m.date < ?)) AND ((m.date_read > 0 AND m.date_read <= ${APPLE_NANOS_THRESHOLD} AND m.date_read >= ? AND m.date_read <= ?) OR (m.date_read > ${APPLE_NANOS_THRESHOLD} AND m.date_read >= ? AND m.date_read <= ?))`,
		order: "m.ROWID ASC",
		params: [
			afterRowid,
			secondsSince,
			nanosFloor,
			readSeconds,
			bounds.upper / NANOS_PER_SEC,
			bounds.lower,
			bounds.upper,
		],
	};
}

/**
 * The chat of a message. When a person deletes a message, Messages takes its
 * pair out of chat_message_join and keeps it in chat_recoverable_message_join
 * while the message is in "Recently Deleted". The message row itself stays.
 */
function chatIdSql(hasChatJoin: boolean, hasRecentlyDeleted: boolean): string {
	if (!hasChatJoin) return "NULL";
	return hasRecentlyDeleted
		? "COALESCE(cmj.chat_id, (SELECT MIN(r.chat_id) FROM chat_recoverable_message_join r WHERE r.message_id = m.ROWID))"
		: "cmj.chat_id";
}

export function messageRowsSql(
	hasChatJoin: boolean,
	query: MessageRangeQuery,
	hasAttributedBody = false,
	hasRecentlyDeleted = false,
): string {
	return `
        SELECT m.ROWID as id, m.guid, m.handle_id, m.service, m.is_from_me,
               m.text, ${hasAttributedBody ? "CASE WHEN m.text IS NULL OR m.text = '' THEN m.attributedBody END" : "NULL"} AS attributed_body,
               CAST(CASE WHEN m.date > 0 THEN m.date END AS TEXT) AS date, CAST(m.date_read AS TEXT) AS date_read, m.cache_has_attachments,
               h.id as handle,
               ${chatIdSql(hasChatJoin, hasRecentlyDeleted)} as chat_id
        FROM message m
        LEFT JOIN handle h ON m.handle_id = h.ROWID
        ${hasChatJoin ? "LEFT JOIN chat_message_join cmj ON cmj.message_id = m.ROWID" : ""}
        WHERE ${query.where}
        ORDER BY ${query.order}
      `;
}

function messageSortKey(row: MessageRow): [bigint, number] {
	const date = parseAppleInteger(row.date);
	return [date === null ? 0n : appleDateInNanos(date), row.id];
}

/** Merge two streams that are each in (time, row id) order, without buffering them. */
function* mergeByTimeAndId(
	first: IterableIterator<MessageRow>,
	second: IterableIterator<MessageRow>,
): IterableIterator<MessageRow> {
	let a = first.next();
	let b = second.next();
	while (!(a.done || b.done)) {
		const [aTime, aId] = messageSortKey(a.value);
		const [bTime, bId] = messageSortKey(b.value);
		if (aTime < bTime || (aTime === bTime && aId <= bId)) {
			yield a.value;
			a = first.next();
		} else {
			yield b.value;
			b = second.next();
		}
	}
	for (; !a.done; a = first.next()) yield a.value;
	for (; !b.done; b = second.next()) yield b.value;
}

// Returns a lazy row iterator instead of materializing the whole result set.
// `.iterate(since)` streams one row at a time so process memory is bounded by a
// single row plus emitted-record bounds, never by the size of `chat.db`. The
// SQL/query error surfaces on the first `.next()` (statement preparation is
// eager but row stepping is lazy); the caller wraps stepping to preserve the
// `imessage_db_query_failed` failure contract.
//
// The `unusable` group is deliberate: SQLite's `NULL > ?` is NULL (falsy), so
// a plain `WHERE m.date > ?` silently excludes null-date rows from every
// run — the caller would never even see them to report a diagnostic. Making
// them visible here lets emitMessageRows() report them instead of
// the row vanishing from the connector's output with no trace. The
// tradeoff: a null-date row is re-selected (and re-skipped) on every run,
// since there's no date value to gate it out of a future `since` window —
// that's still strictly better than never surfacing it at all.
export function queryMessageRows(
	db: DatabaseSync,
	since: bigint,
	hasChatJoin: boolean,
	afterRowid?: bigint,
	readChanges?: { lower: bigint; upper: bigint },
): IterableIterator<MessageRow> {
	const queries = messageRangeQueries(since, afterRowid);
	const hasAttributedBody =
		db
			.prepare(
				"SELECT 1 FROM pragma_table_info('message') WHERE name = 'attributedBody'",
			)
			.get() !== undefined;
	const hasRecentlyDeleted = tableExists(db, "chat_recoverable_message_join");
	const read = (query: MessageRangeQuery) =>
		db
			.prepare(
				messageRowsSql(
					hasChatJoin,
					query,
					hasAttributedBody,
					hasRecentlyDeleted,
				),
			)
			.iterate(...query.params) as IterableIterator<MessageRow>;
	return (function* () {
		yield* read(queries.unusable);
		yield* read(queries.late);
		if (
			afterRowid !== undefined &&
			readChanges &&
			readChanges.lower <= readChanges.upper
		)
			yield* read(oldReadReceiptQuery(since, afterRowid, readChanges));
		yield* mergeByTimeAndId(read(queries.seconds), read(queries.nanoseconds));
	})();
}

// One row per (chat, handle) membership pair — NOT one row per message, so
// group-chat participants don't duplicate the messages stream.
// chat_handle_join lists the other people in a chat; the owner is an implicit
// participant, not a missing one.
function queryParticipantRows(
	db: DatabaseSync,
): IterableIterator<ParticipantRow> {
	return db
		.prepare(
			`
        SELECT chj.chat_id as chat_id, h.id as handle
        FROM chat_handle_join chj
        JOIN handle h ON h.ROWID = chj.handle_id
        ORDER BY chj.chat_id ASC, h.id ASC
      `,
		)
		.iterate() as IterableIterator<ParticipantRow>;
}

// One row per attachment, joined to its owning message + chat via
// message_attachment_join and chat_message_join. `filename` is chat.db's
// raw local filesystem path (e.g. `~/Library/Messages/Attachments/.../IMG.jpg`)
// — never exposed to emitted records or diagnostics; only its basename and a
// hash of the full path travel downstream.
function queryAttachmentRows(
	db: DatabaseSync,
	hasChatJoin: boolean,
): IterableIterator<AttachmentRow> {
	const chatId = chatIdSql(
		hasChatJoin,
		tableExists(db, "chat_recoverable_message_join"),
	);
	const chatJoin = hasChatJoin
		? "LEFT JOIN chat_message_join cmj ON cmj.message_id = m.ROWID"
		: "";
	return db
		.prepare(
			`
        SELECT a.ROWID as rowid, a.filename, a.mime_type, a.total_bytes,
               maj.message_id as message_rowid, m.ROWID as message_id, m.guid as message_guid,
               ${chatId} as chat_id
        FROM attachment a
        JOIN message_attachment_join maj ON maj.attachment_id = a.ROWID
        JOIN message m ON m.ROWID = maj.message_id
        ${chatJoin}
        ORDER BY a.ROWID ASC
      `,
		)
		.iterate() as IterableIterator<AttachmentRow>;
}

async function emitMessageRows({
	emitRecord,
	latest,
	progress,
	rows,
}: {
	emitRecord: (stream: string, data: RecordData) => Promise<void>;
	progress: (message: string, extra?: Record<string, unknown>) => Promise<void>;
	latest: bigint;
	rows: Iterable<MessageRow>;
}): Promise<bigint> {
	let latestApple = latest;
	let itemOrdinal = 0;
	const skippedNullDate = new Set<number>();
	const unreadableText = new Set<number>();
	let emitted = 0;
	let lastProgress = -1;
	for (const r of rows) {
		itemOrdinal += 1;
		const appleDate = parseAppleInteger(r.date);
		const isoDate = appleDateToIso(appleDate);
		if (isoDate === null) {
			// The query re-reads missing and non-positive dates for diagnostics.
			// They have no honest cursor position. Substituting the run's wall
			// clock (new Date()) would be non-deterministic: the same row would
			// get a different `date` on every run, and since the cursor only
			// advances from `r.date` (never from the fallback), the row would
			// also never age out of future `since` windows. Skip it with a
			// diagnostic instead of fabricating a timestamp.
			skippedNullDate.add(r.id);
			continue;
		}
		const decoded = r.attributed_body && readAttributedBody(r.attributed_body);
		if (r.attributed_body && decoded === null) unreadableText.add(r.id);
		await emitRecord("messages", {
			id: r.guid || String(r.id),
			chat_id: r.chat_id ? String(r.chat_id) : null,
			handle: r.handle ?? null,
			service: r.service ?? null,
			is_from_me: Boolean(r.is_from_me),
			text: decoded || (r.text ?? null),
			date: isoDate,
			date_read: appleDateToIso(r.date_read),
			has_attachments: Boolean(r.cache_has_attachments),
		});
		emitted += 1;
		// A date in the future (a wrong clock) is no position: until then no edit
		// of a recent message would be noticed.
		if (
			appleDate !== null &&
			appleDateInNanos(appleDate) > appleDateInNanos(latestApple) &&
			Date.parse(isoDate) <= Date.now()
		) {
			latestApple = appleDate;
		}
		if (itemOrdinal % PROGRESS_INTERVAL_ROWS === 0) {
			connectorDiagnostic("imessage", "stage_progress", {
				phase: "emit",
				pass: "emit",
				stream: "messages",
				item: itemOrdinal,
			});
			lastProgress = emitted;
			await progress(`Imported ${emitted} messages`, {
				stream: "messages",
			});
		}
	}
	if (itemOrdinal > 0 && lastProgress !== emitted) {
		await progress(`Imported ${emitted} messages`, { stream: "messages" });
	}
	// Only progress. For a SKIP_RESULT the server would drop the position, and
	// every run would read the whole history again; for a DETAIL_COVERAGE the
	// local collector stops the run.
	const undated = skippedNullDate.size;
	const noText = unreadableText.size;
	if (noText > 0) {
		await progress(
			noText === 1
				? "Saved 1 message without its text, because the text could not be read"
				: `Saved ${noText} messages without their text, because the text could not be read`,
			{ stream: "messages" },
		);
	}
	if (undated > 0) {
		await progress(
			`Skipped ${undated} ${undated === 1 ? "message" : "messages"} without a usable date`,
			{ stream: "messages" },
		);
	}
	return latestApple;
}

/**
 * Which messages the rows up to `rowid` are, for the saved position. Another
 * database can have more rows than the one that the position came from, so the
 * number alone does not say that its rows were read: the guid must match too.
 * The undated-row signature notices changes even when their count is equal.
 */
function knownRows(
	db: DatabaseSync,
	rowid: bigint,
): { last_guid: string | null; undated: number; undated_signature: string } {
	const last = db
		.prepare("SELECT guid FROM message WHERE ROWID = ?")
		.get(rowid) as { guid: string | null } | undefined;
	const signature = createHash("sha256");
	let undated = 0;
	const rows = db
		.prepare(
			"SELECT CAST(ROWID AS TEXT) AS marker FROM message WHERE (date IS NULL OR date <= 0) AND +ROWID <= ? ORDER BY ROWID",
		)
		.iterate(rowid) as IterableIterator<{ marker: string }>;
	for (const row of rows) {
		undated += 1;
		signature.update(row.marker + "\n");
	}
	return {
		last_guid: last?.guid ?? null,
		undated,
		undated_signature: signature.digest("hex"),
	};
}

/** Count rows at both boundaries in one metadata-only query. New rows above
 * the old boundary cannot masquerade as restored history below it. */
function prefixCounts(db: DatabaseSync, prior: bigint, newest: bigint) {
	return db
		.prepare(
			"SELECT CAST(COUNT(*) AS TEXT) AS newest_count, CAST(COALESCE(SUM(CASE WHEN ROWID <= ? THEN 1 ELSE 0 END), 0) AS TEXT) AS prior_count FROM message WHERE ROWID <= ?",
		)
		.get(prior, newest) as { newest_count: string; prior_count: string };
}

/** A tie is identified by its row membership rather than only by its time.
 * This detects a new receipt with the same timestamp without repeatedly
 * resending an unchanged boundary. No message content is read or stored. */
function readBoundarySignature(db: DatabaseSync, nanos: bigint): string {
	const signature = createHash("sha256");
	if (nanos > 0n) {
		const seconds = nanos % NANOS_PER_SEC === 0n ? nanos / NANOS_PER_SEC : -1n;
		const rows = db
			.prepare(
				`SELECT CAST(ROWID AS TEXT) AS marker FROM message WHERE (date_read > ${APPLE_NANOS_THRESHOLD} AND date_read = ?) OR (date_read > 0 AND date_read <= ${APPLE_NANOS_THRESHOLD} AND date_read = ?) ORDER BY ROWID`,
			)
			.iterate(nanos, seconds) as IterableIterator<{ marker: string }>;
		for (const row of rows) signature.update(row.marker + "\n");
	}
	return signature.digest("hex");
}

function readReceiptPosition(db: DatabaseSync, prior: bigint, now: bigint) {
	const raw = db
		.prepare(
			`SELECT CAST(MAX(CASE WHEN date_read > 0 AND date_read <= ${APPLE_NANOS_THRESHOLD} AND date_read <= ? THEN date_read END) AS TEXT) AS seconds, CAST(MAX(CASE WHEN date_read > ${APPLE_NANOS_THRESHOLD} AND date_read <= ? THEN date_read END) AS TEXT) AS nanos FROM message`,
		)
		.get(now / NANOS_PER_SEC, now) as {
		seconds: string | null;
		nanos: string | null;
	};
	const seconds = (parseAppleInteger(raw.seconds) ?? 0n) * NANOS_PER_SEC;
	const nanos = parseAppleInteger(raw.nanos) ?? 0n;
	const highest = [prior, seconds, nanos].reduce((a, b) => (a > b ? a : b), 0n);
	return {
		last_read_nanos: highest.toString(),
		read_boundary_signature: readBoundarySignature(db, highest),
	};
}

async function emitParticipantRows({
	db,
	emitRecord,
}: {
	db: DatabaseSync;
	emitRecord: (stream: string, data: RecordData) => Promise<void>;
}): Promise<number> {
	if (!tableExists(db, "chat_handle_join")) {
		return 0;
	}
	const rows = queryParticipantRows(db);
	let emitted = 0;
	for (const r of rows) {
		await emitRecord("participants", {
			id: `${r.chat_id}:${r.handle ?? "unknown"}`,
			chat_id: String(r.chat_id),
			handle: r.handle ?? null,
			// In a message the owner sent, handle_id is the person it went to.
			// It never says that this person is the owner.
			is_from_me: false,
		});
		emitted += 1;
	}
	return emitted;
}

/** Every row of the chat table. A column that is missing here reads as null. */
function readChatRows(db: DatabaseSync): IterableIterator<ChatRow> {
	const columns = tableColumns(db, "chat");
	const column = (name: string) => (columns.has(name) ? `c.${name}` : "NULL");
	return db
		.prepare(
			`
        SELECT c.ROWID as id, ${column("display_name")} as display_name,
               ${column("chat_identifier")} as chat_identifier,
               ${column("service_name")} as service_name,
               ${column("style")} as style
        FROM chat c
        ORDER BY c.ROWID ASC
      `,
		)
		.iterate() as IterableIterator<ChatRow>;
}

/** The other people in each chat, sorted, each once. */
function readChatHandles(db: DatabaseSync): Map<number, Set<string>> {
	const handles = new Map<number, Set<string>>();
	if (!(tableExists(db, "chat_handle_join") && tableExists(db, "handle"))) {
		return handles;
	}
	for (const { chat_id, handle } of queryParticipantRows(db)) {
		if (!handle) continue;
		const chat = handles.get(chat_id) ?? new Set();
		handles.set(chat_id, chat.add(handle));
	}
	return handles;
}

// SQLite can hold any type in a column, whatever its declared type is.
function nonEmpty(value: unknown): string | null {
	return typeof value === "string" && value.trim() ? value : null;
}

function chatRecords(db: DatabaseSync): (RecordData & { id: string })[] {
	const handles = readChatHandles(db);
	return Array.from(readChatRows(db), (row) => ({
		id: String(row.id),
		title:
			nonEmpty(row.display_name) ??
			nonEmpty([...(handles.get(row.id) ?? [])].join(", ")) ??
			nonEmpty(row.chat_identifier),
		service: nonEmpty(row.service_name),
		is_group: row.style === 43 ? true : row.style === 45 ? false : null,
	}));
}

async function emitChatRecords({
	chats,
	emitRecord,
	isRecordSelected,
	uploads,
}: {
	chats: (RecordData & { id: string })[];
	emitRecord: (stream: string, data: RecordData) => Promise<void>;
	isRecordSelected: ((stream: string, data: RecordData) => boolean) | undefined;
	uploads: UnchangedUploads;
}): Promise<void> {
	for (const chat of chats) {
		if (uploads.isUnchanged(chat.id, chat)) continue;
		await emitRecord("chats", chat);
		if (
			isRecordSelected?.("chats", chat) !== false &&
			validateRecord("chats", chat).ok
		) {
			uploads.remember(chat.id, chat);
		}
	}
}

// Keyed by `attachment.ROWID` alone (not message/chat context): the `id`
// intentionally identifies the underlying attachment row, which is the
// unit chat.db actually deduplicates on disk. If the same attachment row is
// joined to more than one message (e.g. a forwarded image), every join
// re-emits the same `id` — by design, since primary_key: ["id"] makes that
// an idempotent re-assertion of the same attachment, not a duplicate.
function attachmentRecordId(filename: string, rowid: number): string {
	return createHash("sha256").update(`${filename}:${rowid}`).digest("hex");
}

function uploadAttachmentBlob(args: {
	bytes: Buffer;
	mimeType: string;
	recordKey: string;
}): Promise<ReferenceBlobRef | null> {
	const rsUrl = process.env.PDPP_RS_URL || process.env.RS_URL;
	const uploadToken = process.env.PDPP_BLOB_UPLOAD_TOKEN;
	if (!(runtimeBlobUploadAvailable(process.env) && rsUrl && uploadToken)) {
		return Promise.resolve(null);
	}
	const uploader = makeReferenceBlobUploader({
		connectorInstanceId: process.env.PDPP_CONNECTOR_INSTANCE_ID || null,
		uploadToken,
		rsUrl,
	});
	return uploader({
		connectorId: "https://registry.pdpp.dev/connectors/imessage",
		content: [args.bytes],
		mimeType: args.mimeType,
		recordKey: args.recordKey,
		stream: "attachments",
	});
}

/** The attachments whose bytes this connector has delivered: eight characters
 * of each hashed id, no name and no content. A later record without bytes must
 * not replace such a record, because the file may only have moved to iCloud. */
class DeliveredBytes {
	private readonly marks: Set<string>;

	constructor(saved: unknown) {
		this.marks = new Set(
			typeof saved === "string" ? saved.match(/[\w-]{8}/gu) : [],
		);
	}

	private static mark(id: string): string {
		return Buffer.from(id.slice(0, 12), "hex").toString("base64url");
	}

	add(id: string): void {
		this.marks.add(DeliveredBytes.mark(id));
	}

	has(id: string): boolean {
		return this.marks.has(DeliveredBytes.mark(id));
	}

	toString(): string {
		return [...this.marks].join("");
	}
}

export interface AttachmentHydrationResult {
	blobRef: ReferenceBlobRef | null;
	bytes: Buffer | null;
	contentSha256: string | null;
	hydrationError: string | null;
	hydrationStatus: "deferred" | "hydrated" | "failed" | "too_large" | "missing";
	sizeBytes: number | null;
}

// O_NOFOLLOW makes `openSync` fail with the same class of error (ENOENT for
// a genuinely missing file, ELOOP if the final component turned out to be
// a symlink) — both map to the same hydration_status="missing" outcome, so
// there is no need or benefit to distinguishing them in the diagnostic; the
// message is deliberately generic in both directions of that ambiguity.
function missingAttachmentResult(): AttachmentHydrationResult {
	return {
		blobRef: null,
		bytes: null,
		contentSha256: null,
		hydrationError:
			"attachment file is missing, unreadable, or was replaced with a symlink.",
		hydrationStatus: "missing",
		sizeBytes: null,
	};
}

// Bounded local read with the check-then-read (TOCTOU) window closed: the
// caller (resolveAttachmentHydration) has already canonicalized `localPath`
// via realpathSync and verified it resolves inside the trusted root — but
// between that check and any subsequent open, an attacker with local write
// access to the Attachments tree could swap the final path component for a
// symlink pointing outside the root (classic check-then-use race). Opening
// with O_NOFOLLOW closes that window for the final component: if it has
// become a symlink by the time this call runs, the open itself fails
// (ELOOP) instead of silently following it. Every subsequent operation
// (fstat, byte-cap check, read) happens through the SAME fd, so there is no
// second path-based lookup left to race — the kernel resolved the name to
// an inode exactly once. macOS (this connector's only supported platform)
// supports O_NOFOLLOW; this primitive is not conditionally guarded.
export function readAttachmentFileSync(
	localPath: string,
	maxBytes: number,
): AttachmentHydrationResult {
	let fd: number;
	try {
		fd = openSync(localPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
	} catch {
		return missingAttachmentResult();
	}
	try {
		let size: number;
		try {
			({ size } = fstatSync(fd));
		} catch (err) {
			return {
				blobRef: null,
				bytes: null,
				contentSha256: null,
				hydrationError:
					err instanceof Error
						? err.message
						: "Failed to stat attachment file.",
				hydrationStatus: "failed",
				sizeBytes: null,
			};
		}
		if (size > maxBytes) {
			return {
				blobRef: null,
				bytes: null,
				contentSha256: null,
				hydrationError: `attachment exceeds max size: ${size} > ${maxBytes} bytes`,
				hydrationStatus: "too_large",
				sizeBytes: size,
			};
		}
		const buffer = Buffer.alloc(size);
		let offset = 0;
		try {
			while (offset < size) {
				const bytesRead = readSync(fd, buffer, offset, size - offset, offset);
				if (bytesRead === 0) {
					// The file shrank mid-read (concurrent truncation) — stop rather
					// than spin; the truncated buffer below is sliced to what was
					// actually read, never padded with stale zero bytes claimed as
					// real content.
					break;
				}
				offset += bytesRead;
			}
		} catch (err) {
			return {
				blobRef: null,
				bytes: null,
				contentSha256: null,
				hydrationError:
					err instanceof Error
						? err.message
						: "Failed to read attachment file.",
				hydrationStatus: "failed",
				sizeBytes: size,
			};
		}
		const bytes = offset === size ? buffer : buffer.subarray(0, offset);
		const contentSha256 = createHash("sha256").update(bytes).digest("hex");
		return {
			blobRef: null,
			bytes,
			contentSha256,
			hydrationError: null,
			hydrationStatus: "deferred",
			sizeBytes: bytes.byteLength,
		};
	} finally {
		// Reliable close: runs whether the try block returned normally or an
		// exception propagated past one of the inner try/catch blocks above
		// (none currently do, but this guarantees the fd is never leaked if
		// that changes). A close failure is not itself a hydration failure —
		// the read already succeeded or failed on its own terms — so it's
		// swallowed rather than overwriting a real result.
		try {
			closeSync(fd);
		} catch {
			// Nothing actionable: the read outcome above is already decided.
		}
	}
}

// The bounded local read of one attachment row, gated by
// resolveSafeAttachmentPath. The upload is a step of its own, because a file
// that is stored already needs only this one.
function readAttachment(
	r: AttachmentRow,
	maxBytes: number,
	attachmentsRoot: string,
): AttachmentHydrationResult {
	if (!r.filename) {
		return {
			blobRef: null,
			bytes: null,
			contentSha256: null,
			hydrationError: "attachment row has no local filename recorded.",
			hydrationStatus: "missing",
			sizeBytes: r.total_bytes,
		};
	}
	// This connector runs against a `local_device`-bound chat.db on the same
	// machine that wrote it (per the manifest binding). chat.db's own
	// attachment.filename column is untrusted input from that connector's
	// point of view: it is never used directly as a filesystem path.
	// resolveSafeAttachmentPath canonicalizes it and verifies the result is
	// genuinely inside attachmentsRoot — rejecting `../` traversal, an
	// absolute path outside the root (including a stale path from a
	// different machine/user), and a symlink that escapes the root, all with
	// the same fail-closed outcome as a missing file. We do not log the raw
	// or resolved path in any diagnostic (standing PDPP no-local-path-leak
	// rule); operators debugging a rejected attachment must consult
	// IMESSAGE_ATTACHMENTS_ROOT and the Attachments directory directly.
	const safe = resolveSafeAttachmentPath(r.filename, attachmentsRoot);
	if (!(safe.ok && safe.path)) {
		return {
			blobRef: null,
			bytes: null,
			contentSha256: null,
			hydrationError:
				"attachment file is missing, unreadable, or outside the trusted attachments root.",
			hydrationStatus: "missing",
			sizeBytes: null,
		};
	}
	return readAttachmentFileSync(safe.path, maxBytes);
}

async function uploadAttachment(
	local: AttachmentHydrationResult,
	contentType: string,
	id: string,
	reportBlobUploadGap: () => Promise<void>,
): Promise<AttachmentHydrationResult> {
	if (!(local.hydrationStatus === "deferred" && local.bytes)) {
		return local;
	}
	try {
		await reportBlobUploadGap();
		const blobRef = await uploadAttachmentBlob({
			bytes: local.bytes,
			mimeType: contentType,
			recordKey: id,
		});
		return {
			...local,
			blobRef,
			contentSha256: blobRef?.sha256 ?? local.contentSha256,
			hydrationStatus: blobRef ? "hydrated" : "deferred",
			sizeBytes: blobRef?.size_bytes ?? local.sizeBytes,
		};
	} catch (err) {
		return {
			...local,
			blobRef: null,
			hydrationError:
				err instanceof Error ? err.message : "Attachment blob upload failed.",
			hydrationStatus: "failed",
		};
	}
}

async function emitAttachmentRows({
	attachmentsRoot,
	db,
	delivered,
	emitRecord,
	isRecordSelected,
	maxBytes,
	progress,
	replacesLists,
	reportBlobUploadGap,
	uploads,
}: {
	attachmentsRoot: string;
	db: DatabaseSync;
	delivered: DeliveredBytes;
	emitRecord: (stream: string, data: RecordData) => Promise<void>;
	isRecordSelected: ((stream: string, data: RecordData) => boolean) | undefined;
	maxBytes: number;
	replacesLists: boolean;
	reportBlobUploadGap: () => Promise<void>;
	progress: (message: string, extra?: Record<string, unknown>) => Promise<void>;
	uploads: UnchangedUploads;
}): Promise<number> {
	if (
		!(
			tableExists(db, "attachment") &&
			tableExists(db, "message_attachment_join")
		)
	) {
		return 0;
	}
	const hasChatJoin = tableExists(db, "chat_message_join");
	const rows = queryAttachmentRows(db, hasChatJoin);
	let checked = 0;
	const reportProgress = async () => {
		connectorDiagnostic("imessage", "stage_progress", {
			phase: "emit",
			pass: "emit",
			stream: "attachments",
			item: checked,
		});
		await progress(`Checked ${checked} attachments`, {
			stream: "attachments",
		});
	};
	for (const r of rows) {
		// Before the work, so that files with nothing new count too.
		if (checked > 0 && checked % ATTACHMENT_PROGRESS_INTERVAL === 0) {
			await reportProgress();
		}
		checked += 1;
		const filename = r.filename
			? basename(r.filename)
			: `attachment-${r.rowid}`;
		const contentType = r.mime_type || "application/octet-stream";
		const id = attachmentRecordId(r.filename ?? `rowid:${r.rowid}`, r.rowid);
		const local = readAttachment(r, maxBytes, attachmentsRoot);
		const said = {
			message_id: r.message_guid || String(r.message_id),
			chat_id: r.chat_id ? String(r.chat_id) : null,
			filename,
			content_type: contentType,
			size_bytes: local.sizeBytes,
			content_sha256: local.contentSha256,
		};
		if (local.bytes && delivered.has(id) && uploads.isUnchanged(id, said)) {
			continue;
		}
		const result = await uploadAttachment(
			local,
			contentType,
			id,
			reportBlobUploadGap,
		);
		if (!result.blobRef && !replacesLists && delivered.has(id)) {
			// The stored record has the bytes; the file is tried again next time.
			continue;
		}

		const record: RecordData = {
			...said,
			id,
			size_bytes: result.sizeBytes,
			content_sha256: result.contentSha256,
			hydration_status: result.hydrationStatus,
			hydration_error: result.hydrationError,
			blob_ref: result.blobRef,
		};
		await emitRecord("attachments", record);
		// One that the person did not choose is not sent, so it has no bytes there.
		if (result.blobRef && isRecordSelected?.("attachments", record) !== false) {
			delivered.add(id);
			// A record that fails its check was reported, not stored.
			if (validateRecord("attachments", record).ok) {
				uploads.remember(id, said);
			}
		}
	}
	if (checked > 0) await reportProgress();
	return checked;
}

// Guarded so importing this module (e.g. from a unit test that only wants
// readAttachmentFileSync or the other exported helpers) never starts the
// stdin-driven Collection Profile protocol loop — that only happens when
// this file is the actual process entry point. See is-main-module.ts.
if (isMainModule(import.meta.url)) {
	runConnector({
		name: "imessage",
		validateRecord,
		async collect({
			collectionMode,
			state,
			requested,
			emit,
			emitRecord,
			progress,
			isRecordSelected,
			replacesLists,
		}) {
			const dbPath =
				process.env.IMESSAGE_DB_PATH ||
				join(homedir(), "Library/Messages/chat.db");
			if (!existsSync(dbPath)) {
				throw new Error(
					"imessage_db_not_found: the Messages database is missing or cannot be read. On this Mac, allow Full Disk Access for this app in System Settings > Privacy & Security. To read a copy of the database, set IMESSAGE_DB_PATH.",
				);
			}

			const db = new DatabaseSync(dbPath, { readOnly: true });
			let hasChatJoin: boolean | undefined;
			const canReadConversationLinks = () =>
				(hasChatJoin ??= tableExists(db, "chat_message_join"));

			if (requested.has("messages")) {
				const saved = state.messages as
					| (ReadSince & {
							last_apple_date?: string | number;
							last_guid?: string | null;
							last_rowid?: string;
							known_row_count?: string;
							last_read_nanos?: string;
							read_boundary_signature?: string;
							undated?: number;
							undated_signature?: string;
					  })
					| undefined;
				const plan = planRead(
					collectionMode === "full_refresh" ? undefined : saved,
					requested.get("messages")?.time_range?.since,
				);
				if (plan.readAgain) {
					await progress(plan.readAgain, { stream: "messages" });
				}
				const latest = parseAppleInteger(plan.prior?.last_apple_date);
				const lastRowid = parseAppleInteger(plan.prior?.last_rowid);
				connectorDiagnostic("imessage", "stage_progress", {
					phase: "index",
					pass: "index",
					stream: "messages",
					detail: "querying rows",
				});
				await progress("Reading your iMessage messages", {
					stream: "messages",
				});

				// Row iteration is lazy: query errors surface while stepping the iterator,
				// so the emit loop runs inside the failure boundary that maps any query
				// failure to `imessage_db_query_failed` (and leaves STATE unemitted).
				let latestApple: bigint;
				let newestRowid: bigint;
				let known: ReturnType<typeof knownRows>;
				let counts: ReturnType<typeof prefixCounts>;
				let readPosition: ReturnType<typeof readReceiptPosition>;
				try {
					// Read before the rows: a row that is added meanwhile stays new.
					newestRowid =
						parseAppleInteger(
							db
								.prepare(
									"SELECT CAST(MAX(ROWID) AS TEXT) AS newest FROM message",
								)
								.get()?.newest,
						) ?? 0n;
					known = knownRows(db, newestRowid);
					counts = prefixCounts(db, lastRowid ?? newestRowid, newestRowid);
					const priorCount = parseAppleInteger(plan.prior?.known_row_count);
					const priorRead = parseAppleInteger(plan.prior?.last_read_nanos);
					const now =
						BigInt(Date.now() - APPLE_EPOCH_SEC * 1000) * NANOS_PER_MS;
					// Capture the watermark before emission: later writes stay new.
					const validPriorRead =
						priorRead !== null && priorRead >= 0n && priorRead <= now
							? priorRead
							: 0n;
					readPosition = readReceiptPosition(db, validPriorRead, now);
					const sameTie =
						plan.prior?.read_boundary_signature ===
						readBoundarySignature(db, validPriorRead);
					const readChanges = {
						lower: validPriorRead + (sameTie ? 1n : 0n),
						upper: now,
					};
					// Without a full position, in another database, or when an undated
					// message got its date, read everything again; the ids are stable.
					const before = lastRowid !== null && knownRows(db, lastRowid);
					const resume =
						latest !== null &&
						lastRowid !== null &&
						before &&
						priorCount !== null &&
						BigInt(counts.prior_count) <= priorCount &&
						priorRead !== null &&
						priorRead === validPriorRead &&
						typeof plan.prior?.read_boundary_signature === "string" &&
						before.last_guid === plan.prior?.last_guid &&
						before.undated === plan.prior?.undated &&
						// An older position has no signature; none is needed for none.
						(before.undated === 0 ||
							before.undated_signature === plan.prior?.undated_signature);
					const rows = resume
						? queryMessageRows(
								db,
								appleDateInNanos(latest) - REREAD_WINDOW_NANOS,
								canReadConversationLinks(),
								lastRowid,
								readChanges,
							)
						: queryMessageRows(db, 0n, canReadConversationLinks());
					connectorDiagnostic("imessage", "stage_progress", {
						phase: "emit",
						pass: "emit",
						stream: "messages",
						detail: "streaming rows",
					});
					await progress("Importing your iMessage messages", {
						stream: "messages",
					});
					latestApple = await emitMessageRows({
						emitRecord,
						progress,
						rows,
						latest: latest ?? 0n,
					});
				} catch (err: unknown) {
					const msg = err instanceof Error ? err.message : String(err);
					throw new Error(`imessage_db_query_failed: ${msg}`, { cause: err });
				}

				// Rows read without their conversation link carry a null chat_id. The
				// cursor stays put so a later run, with the table back, re-reads them.
				if (canReadConversationLinks()) {
					await emit({
						type: "STATE",
						stream: "messages",
						cursor: {
							last_apple_date: latestApple.toString(),
							last_rowid: newestRowid.toString(),
							known_row_count: counts.newest_count,
							...readPosition,
							...known,
							...plan.finished,
						},
					});
				}
			}

			if (!canReadConversationLinks()) {
				for (const stream of [
					"messages",
					"participants",
					"attachments",
				] as const) {
					if (!requested.has(stream)) continue;
					await emit({
						type: "SKIP_RESULT",
						stream,
						reason: "chat_message_join_table_missing",
						message:
							stream === "participants"
								? "Conversation links could not be read from this message archive."
								: "Records were read without their conversation links and will be read again on the next run.",
						recovery_hint: { action: "retry_by_runtime", retryable: true },
					});
				}
			}

			if (requested.has("chats")) {
				connectorDiagnostic("imessage", "stage_progress", {
					phase: "index",
					pass: "collect",
					stream: "chats",
					detail: "querying rows",
				});
				await progress("Reading your iMessage chats", { stream: "chats" });
				let chats: ReturnType<typeof chatRecords> | undefined;
				const hasTable = tableExists(db, "chat");
				if (hasTable) {
					try {
						chats = chatRecords(db);
					} catch {
						// The list is only a view of the messages. It never stops them.
					}
				}
				if (!chats) {
					await emit({
						type: "SKIP_RESULT",
						stream: "chats",
						reason: hasTable ? "chat_table_unreadable" : "chat_table_missing",
						message: hasTable
							? "The list of conversations could not be read from this chat.db. The other kinds of data are not affected."
							: "This chat.db does not expose a chat table; conversation modeling is unavailable on this schema version.",
					});
				} else {
					const saved = state.chats as { fingerprints?: unknown } | undefined;
					const uploads = new UnchangedUploads(
						saved?.fingerprints,
						collectionMode,
					);
					await emitChatRecords({
						chats,
						emitRecord,
						isRecordSelected,
						uploads,
					});
					await emit({
						type: "STATE",
						stream: "chats",
						cursor: {
							synced_at: new Date().toISOString(),
							fingerprints: uploads.toState(),
						},
					});
				}
			}

			if (requested.has("participants") && canReadConversationLinks()) {
				connectorDiagnostic("imessage", "stage_progress", {
					phase: "index",
					pass: "index",
					stream: "participants",
					detail: "querying rows",
				});
				await progress("Reading chat participants", { stream: "participants" });
				const emitted = await emitParticipantRows({ db, emitRecord });
				if (emitted === 0 && !tableExists(db, "chat_handle_join")) {
					await emit({
						type: "SKIP_RESULT",
						stream: "participants",
						reason: "chat_handle_join_table_missing",
						message:
							"This chat.db does not expose a chat_handle_join table; group-chat participant modeling is unavailable on this schema version.",
					});
				}
				await emit({
					type: "STATE",
					stream: "participants",
					cursor: { synced_at: new Date().toISOString() },
				});
			}

			if (requested.has("attachments")) {
				const maxBytes = resolveMaxAttachmentBytes(process.env);
				const attachmentsRoot = resolveAttachmentsRoot(process.env);
				connectorDiagnostic("imessage", "stage_progress", {
					phase: "index",
					pass: "index",
					stream: "attachments",
					detail: "querying rows",
				});
				await progress("Reading attachments", { stream: "attachments" });
				const hasAttachmentTables =
					tableExists(db, "attachment") &&
					tableExists(db, "message_attachment_join");
				// Also read for a full refresh: it cannot bring back bytes that left
				// this Mac.
				const saved = state.attachments as
					| { fingerprints?: unknown; with_bytes?: unknown }
					| undefined;
				const delivered = new DeliveredBytes(saved?.with_bytes);
				const uploads = new UnchangedUploads(
					saved?.fingerprints,
					collectionMode,
				);
				const checked = await emitAttachmentRows({
					attachmentsRoot,
					db,
					delivered,
					emitRecord,
					isRecordSelected,
					maxBytes,
					progress,
					replacesLists: replacesLists === true,
					reportBlobUploadGap: makeBlobUploadGapReporter({
						connector: "imessage",
						emit,
						stream: "attachments",
					}),
					uploads,
				});
				if (checked === 0 && !hasAttachmentTables) {
					await emit({
						type: "SKIP_RESULT",
						stream: "attachments",
						reason: "attachment_tables_missing",
						message:
							"This chat.db does not expose attachment/message_attachment_join tables; attachment hydration is unavailable on this schema version.",
					});
				}
				if (canReadConversationLinks()) {
					await emit({
						type: "STATE",
						stream: "attachments",
						cursor: {
							synced_at: new Date().toISOString(),
							fingerprints: uploads.toState(),
							with_bytes: delivered.toString(),
						},
					});
				}
			}
		},
	});
}
