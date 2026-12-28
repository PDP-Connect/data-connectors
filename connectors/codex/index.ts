#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP Codex CLI Connector (v0.2.0)
 *
 * Reads OpenAI Codex CLI's on-disk state. No auth required; runs against
 * local files under ~/.codex (overridable).
 *
 * Streams:
 *   sessions        — one record per thread. Source of truth is
 *                     `state_5.sqlite#threads` (title, archived, tokens_used,
 *                     first_user_message, sandbox_policy, approval_mode, …),
 *                     enriched with rollout-derived message/tool-call counts.
 *                     Falls back to rollout-only records for sessions that
 *                     are on disk but not in state_5.sqlite.
 *   messages        — user/assistant text messages (from rollout-*.jsonl).
 *   function_calls  — shell/tool invocations + outputs (from rollout-*.jsonl).
 *   rules           — personal trust-registry entries (~/.codex/rules/*.rules),
 *                     one record per rule line. The stream is intentionally
 *                     named after the real local directory rather than the
 *                     backlog shorthand "approval_rules".
 *   prompts         — user-authored prompts (~/.codex/prompts/*.md).
 *   skills          — user-authored skills (~/.codex/skills/<name>/SKILL.md).
 *
 * Incremental: rollout parsing uses an append-safe per-file cursor
 * (`file_cursors`: identity + committed byte offset + prefix integrity guard),
 * so a long-lived append-only rollout file is tailed from its last committed
 * boundary instead of fully reparsed on every append. Unchanged files are
 * skipped; new files parse in full; truncated/replaced files fall back to a
 * full reparse. The legacy whole-file `file_mtimes` cursor is still read for
 * backward compatibility (one-time reparse on upgrade). `state_5.sqlite` is
 * opened READ-ONLY so we never risk corrupting live Codex state.
 *
 * Env overrides:
 *   CODEX_HOME               default ~/.codex (parent of all paths below)
 *   CODEX_SESSIONS_DIR       default $CODEX_HOME/sessions
 *   CODEX_SESSIONS_ARCHIVE_DIR default $CODEX_HOME/sessions-archive
 *   CODEX_STATE_DB           default $CODEX_HOME/state_5.sqlite
 *   CODEX_RULES_DIR          default $CODEX_HOME/rules
 *   CODEX_PROMPTS_DIR        default $CODEX_HOME/prompts
 *   CODEX_SKILLS_DIR         default $CODEX_HOME/skills
 *
 * Three rollout roots, scanned and merged (see ARCHIVAL-CONTRACT.md):
 *   - `CODEX_SESSIONS_DIR`, where Codex writes and appends rollout files.
 *   - `$CODEX_HOME/archived_sessions`, a flat folder. Codex moves a session's
 *     file there when the session is archived, and back when it is restored.
 *   - `CODEX_SESSIONS_ARCHIVE_DIR`, filled by an external archival policy, not
 *     by Codex, with the same yyyy/mm/dd layout as the first root.
 * In each root a cold file can also be stored compressed, as `.jsonl.zst`.
 *
 * Rollout files are identified by the last UUID in their filename
 * (see `extractRolloutUuidFromFilename` in parsers.ts), never by path, so a
 * file that is moved or compressed is recognized as the same file and is
 * neither reparsed from scratch nor double-emitted.
 */

import { createHash } from "node:crypto";
import {
	createReadStream,
	type Dirent,
	mkdtempSync,
	rmSync,
	type Stats,
	statSync,
} from "node:fs";
import { lstat, open, readdir, readlink, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { StringDecoder } from "node:string_decoder";
import {
	type EmittedMessage,
	isMainModule,
	type RecordData,
	resourceSet,
	type StreamScope,
	stringifyForJsonl,
} from "@pdpp/connector-protocol";
import { stripForbiddenControlChars } from "@pdpp/connector-protocol/safe-text-preview";
import {
	type ArtifactCaptureContext,
	captureFileArtifact,
	type OpenedArtifactCapture,
	openArtifactCapture,
} from "../../packages/polyfill-connectors/src/artifact-capture.ts";
import {
	dateDirectoryInRange,
	type EnumerationScope,
	isPathWithinSourceRoots,
	readEnumerationScope,
	scopeBoundsEnumeration,
	shouldDescendIntoDirectory,
} from "../../packages/polyfill-connectors/src/collection-scope-enumeration.ts";
import { connectorDiagnostic } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import { flushAndExitAfterRuntimeAck } from "../../packages/polyfill-connectors/src/connector-exit.ts";
import {
	type CarryForwardCursor,
	type FingerprintCursor,
	openCarryForwardCursor,
	openFingerprintCursor,
} from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import {
	buildLocalCollectionCoverage,
	type LocalCollectionCoverage,
} from "../../packages/polyfill-connectors/src/local-collection-coverage.ts";
import { LocalJsonlMalformedLineError } from "../../packages/polyfill-connectors/src/local-jsonl-cursor.ts";
import { LocalJsonlFramer } from "../../packages/polyfill-connectors/src/local-jsonl-framing.ts";
import {
	buildLocalSourceInventory,
	type KnownLocalStore,
	listDirectoryInventory,
	openInventoryFingerprintCursor,
	reportLocalInventory,
} from "../../packages/polyfill-connectors/src/local-source-inventory.ts";
import { moreToCome } from "../../packages/polyfill-connectors/src/more-to-come.ts";
import { planRead } from "../../packages/polyfill-connectors/src/start-date.ts";
import {
	readZstdPlain,
	ZSTD_UNAVAILABLE,
} from "../../packages/polyfill-connectors/src/zstd-file.ts";
import { CodexArtifactLedger } from "./artifact-ledger.ts";
import {
	answeredText,
	askedQuestions,
	askedText,
	buildPromptRecord,
	buildRolloutOnlySessionRecord,
	buildRuleRecord,
	buildSkillRecord,
	buildThreadSessionRecord,
	extendTimestampRange,
	extractMessageText,
	extractRolloutUuidFromFilename,
	hasControlChars,
	isCompressedRolloutFile,
	isSkippableRulesLine,
	parseFrontmatter,
	payloadOutputPreview,
	RULES_SUFFIX_RE,
	rolloutFilenameDate,
	rolloutFilenameIdentity,
	type SessionCaptureState,
	selectRolloutFiles,
	splitRulesLines,
	type TimestampRange,
	TWO_DIGIT_DIR_RE,
	textPreview,
	YEAR_DIR_RE,
} from "./parsers.ts";
import { validateRecord } from "./schemas.ts";
import type {
	AskedQuestion,
	OpenCall,
	PendingCall,
	RolloutAggregate,
	RolloutFileCursor,
	RolloutJsonlGap,
	RolloutObject,
	RolloutPayload,
	RolloutSourceGap,
	StartMessage,
	ThreadFingerprint,
	ThreadRow,
} from "./types.ts";

// Literal values keep every emitted reason visible to the completeness scan.
const JSONL_GAP_SKIP_REASON: Record<RolloutJsonlGap["reason"], string> = {
	malformed_jsonl_line: "malformed_jsonl_line",
	non_object_jsonl_record: "non_object_jsonl_record",
	truncated_jsonl_tail: "truncated_jsonl_tail",
};

const DEFAULT_ACTIVE_ROLLOUT_QUIET_MS = 120_000;
const ACTIVE_ROLLOUT_QUIET_MS_ENV = "PDPP_CODEX_ACTIVE_ROLLOUT_QUIET_MS";

// The position is saved only at the end of a run, and a local collector stops a
// run at 10,000 batches of 100 records. A long history has more, so its first
// sync would start over forever. After this many records a run starts no new
// file, and the next run goes on from there. The default is about what the
// collector sends in one pass. The file being read is always finished; the
// largest one seen has 284,000 records.
const DEFAULT_MAX_RECORDS_PER_RUN = 100_000;
const MAX_RECORDS_PER_RUN_ENV = "PDPP_CODEX_MAX_RECORDS_PER_RUN";

// Bytes of file prefix covered by the rollout cursor integrity guard. Rollout
// files are append-only, so a changed first 64 KiB means the file was
// truncated/rotated/replaced and the stored byte offset is no longer valid.
// Bounded so the guard is O(1) regardless of how large the rollout file grows.
const GUARD_PREFIX_BYTES = 64 * 1024;
// The guard also covers this many bytes before the stored offset.
const GUARD_TAIL_BYTES = 4 * 1024;
// Enrollment / connector-version upgrades can arrive with only legacy file_mtimes
// state, and rotated/truncated/replaced rollout files fail the prefix-integrity
// guard. Both paths force a parse from byte offset 0, so unmatched
// function-call state must stay bounded in memory across full replay WITHOUT
// dropping the join: at most this many pending calls live in memory and the
// rest spill to keyed on-disk storage (see PendingCallStore).
const MAX_PENDING_FUNCTION_CALLS_IN_MEMORY = 1024;

// Validates a persisted `captured_sha256` before it is trusted as proof that a
// body is already held (Biome useTopLevelRegex).
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/** MIME type recorded for a captured rollout file. */
const ROLLOUT_MIME_TYPE = "application/jsonl";

let stdoutDrainPromise: Promise<void> | null = null;

const emit = (m: EmittedMessage): void => {
	const ok = process.stdout.write(stringifyForJsonl(m));
	if (!ok && stdoutDrainPromise === null) {
		stdoutDrainPromise = new Promise<void>((resolve) => {
			process.stdout.once("drain", () => {
				stdoutDrainPromise = null;
				resolve();
			});
		});
	}
};

async function waitForEmitDrain(): Promise<void> {
	if (stdoutDrainPromise !== null) {
		await stdoutDrainPromise;
	}
}

const flushAndExit = (code: number): void => {
	flushAndExitAfterRuntimeAck(code);
};
const fail = (m: string, r = false): void => {
	emit({
		type: "DONE",
		status: "failed",
		records_emitted: 0,
		error: { message: m, retryable: r },
	});
	flushAndExit(1);
};

export const CODEX_KNOWN_LOCAL_STORES: KnownLocalStore[] = [
	{
		store: "sessions",
		relativePath: "sessions",
		stream: "sessions",
		classification: "collect",
		reason: "declared rollout source",
	},
	{
		store: "sessions_archive",
		relativePath: "sessions-archive",
		stream: "sessions",
		classification: "collect",
		reason:
			"declared rollout source: the external archival policy's one-way relocation target for rollout files older than its threshold (see ARCHIVAL-CONTRACT.md); absence is normal on a host with nothing archived yet",
	},
	{
		store: "state_db",
		relativePath: "state_5.sqlite",
		stream: "sessions",
		classification: "collect",
		reason: "declared thread metadata source opened read-only",
	},
	{
		store: "rules",
		relativePath: "rules",
		stream: "rules",
		classification: "collect",
		reason: "declared user-authored rules source",
	},
	{
		store: "prompts",
		relativePath: "prompts",
		stream: "prompts",
		classification: "collect",
		reason: "declared user-authored prompts source",
	},
	{
		store: "skills",
		relativePath: "skills",
		stream: "skills",
		classification: "collect",
		reason: "declared user-authored skills source",
	},
	{
		store: "history",
		relativePath: "history.jsonl",
		stream: "history",
		classification: "inventory_only",
		reason: "metadata-only until prompt-history payload contract is approved",
	},
	{
		store: "session_index",
		relativePath: "session_index.jsonl",
		stream: "session_index",
		classification: "inventory_only",
		reason: "metadata-only until session-index payload contract is approved",
	},
	{
		store: "shell_snapshots",
		relativePath: "shell-snapshots",
		stream: "shell_snapshots",
		classification: "inventory_only",
		reason: "shell content requires redaction review before payload collection",
	},
	{
		store: "memories",
		relativePath: "memories",
		stream: null,
		classification: "inventory_only",
		reason:
			"deferred private local store; diagnostics only until a general Codex memory surface is approved",
	},
	{
		store: "context_mode",
		relativePath: "context-mode",
		stream: null,
		classification: "inventory_only",
		reason:
			"user-specific local convention; diagnostics only, not a general Codex stream",
	},
	{
		store: "config",
		relativePath: "config.toml",
		stream: "config_inventory",
		classification: "inventory_only",
		reason: "configuration is inventoried without payload content",
	},
	{
		store: "cache",
		relativePath: "cache",
		stream: "cache_inventory",
		classification: "inventory_only",
		reason: "raw cache payloads may contain sensitive tool output",
	},
	{
		store: "auth",
		relativePath: "auth.json",
		stream: null,
		classification: "exclude",
		reason: "auth-adjacent credential material is never emitted",
	},
];

// ─── JSONL line iteration (byte-offset aware) ───────────────────────────

export interface RolloutLineYield {
	/** Byte offset just past this line's terminating `\n`. This is the safe
	 *  append boundary: a parse that stops here has consumed only fully
	 *  newline-terminated lines, so a later run can resume from here without
	 *  re-reading or splitting a partial line. */
	committedOffset: number;
	/** Byte offset of this line's first byte. */
	lineOffset: number;
	obj: RolloutObject;
}

interface RolloutReadProgress {
	committedOffset: number;
	lineNumber: number;
}

class RolloutSourceError extends Error {
	readonly path: string;
	constructor(path: string, cause: unknown) {
		super("Codex rollout source could not be read", { cause });
		this.path = path;
	}
}

/** Bytes `start`..`end` (inclusive) of a compressed rollout's plain content. */
async function* readCompressedChunks(
	path: string,
	start: number,
	end?: number,
): AsyncGenerator<Buffer> {
	const handle = await open(path, "r");
	try {
		yield* readZstdPlain(handle, start, end);
	} finally {
		await handle.close();
	}
}

/** Only filesystem failures are wrapped; consumer/transport errors stay fatal. */
async function* readRolloutChunks(
	path: string,
	start: number,
	end?: number,
): AsyncGenerator<Buffer> {
	try {
		const chunks = isCompressedRolloutFile(path)
			? readCompressedChunks(path, start, end)
			: createReadStream(path, {
					start,
					...(end === undefined ? {} : { end }),
				});
		for await (const chunk of chunks) {
			yield chunk as Buffer;
		}
	} catch (error) {
		throw new RolloutSourceError(path, error);
	}
}

/**
 * Stream a rollout JSONL file from `startOffset` (bytes), yielding each
 * newline-terminated JSON object together with the byte offset just past its
 * terminator. A trailing chunk with no final `\n` (an in-flight append) is
 * NOT yielded and its bytes are NOT counted toward the committed offset — it
 * is re-read on a later run once the writer finishes the line. Memory stays
 * bounded: at most one line plus the current read chunk is held.
 *
 * Byte offsets are tracked over the raw bytes (Buffer length), not decoded
 * characters, so a multi-byte UTF-8 sequence advances the offset by its true
 * byte length and the resume offset always lands on a real byte boundary.
 * A malformed complete line throws unless the caller supplies an awaited gap
 * reporter. The collector discloses and persists each gap before checkpointing.
 */
export async function* iterJsonlLinesFromOffset(
	path: string,
	startOffset: number,
	options?: {
		onGap: (gap: RolloutJsonlGap) => Promise<void>;
		progress: RolloutReadProgress;
	},
): AsyncGenerator<RolloutLineYield> {
	const stream = readRolloutChunks(path, startOffset);
	const framer = new LocalJsonlFramer();
	// Byte offset (from file start) just past the last `\n` we have emitted.
	let committed = startOffset;
	for await (const chunk of stream) {
		for (const lineBuf of framer.push(chunk as Buffer)) {
			const lineStart = committed;
			committed += lineBuf.length; // the line with its `\n`
			if (options) {
				options.progress.lineNumber += 1;
				options.progress.committedOffset = committed;
			}
			const line = lineBuf.toString("utf8", 0, lineBuf.length - 1);
			const trimmed = line.trim();
			if (trimmed) {
				let parsed: unknown;
				let reason: RolloutJsonlGap["reason"] | null = null;
				try {
					parsed = JSON.parse(line);
				} catch (error) {
					if (!options) {
						throw new LocalJsonlMalformedLineError(committed, { cause: error });
					}
					reason = "malformed_jsonl_line";
				}
				if (
					reason === null &&
					(!parsed || typeof parsed !== "object" || Array.isArray(parsed))
				) {
					reason = "non_object_jsonl_record";
				}
				if (reason) {
					if (!options) throw new LocalJsonlMalformedLineError(committed);
					await options.onGap({
						path,
						line_number: options.progress.lineNumber,
						byte_offset: lineStart,
						reason,
					});
				} else {
					yield {
						obj: parsed as RolloutObject,
						committedOffset: committed,
						lineOffset: lineStart,
					};
				}
			}
		}
	}
	// Retain the entire unterminated tail for the next append, with explicit
	// coverage evidence. Even valid JSON is not committed until its newline.
	if (options && framer.incomplete()?.toString("utf8").trim()) {
		await options.onGap({
			path,
			line_number: options.progress.lineNumber + 1,
			byte_offset: committed,
			reason: "truncated_jsonl_tail",
		});
	}
}

// ─── Rollout file integrity guard ───────────────────────────────────────

/**
 * SHA-256 over the bytes of `path` from `start` up to `end`. Streamed, so the
 * range is never held in memory. Returns null if the file ends before `end`
 * (caller treats a short read as an integrity mismatch and full-reparses).
 * Read failures remain explicit source gaps.
 */
async function hashFileRange(
	path: string,
	start: number,
	end: number,
): Promise<string | null> {
	const hash = createHash("sha256");
	if (end <= start) return hash.digest("hex");
	let read = 0;
	for await (const chunk of readRolloutChunks(path, start, end - 1)) {
		read += chunk.length;
		hash.update(chunk);
	}
	return read >= end - start ? hash.digest("hex") : null;
}

const hashFileTail = (path: string, end: number) =>
	hashFileRange(path, Math.max(0, end - GUARD_TAIL_BYTES), end);

// ─── Rollout directory walking ──────────────────────────────────────────

type RolloutSymlinkHandler = (path: string) => Promise<void>;

async function isRolloutSymlink(
	path: string,
	onSymlink: RolloutSymlinkHandler,
	onError?: RolloutDirectoryErrorHandler,
): Promise<boolean> {
	let linked: boolean;
	try {
		linked = (await lstat(path)).isSymbolicLink();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		const sourceError = new RolloutSourceError(path, error);
		if (!onError) throw sourceError;
		await onError(sourceError);
		return true;
	}
	if (!linked) return false;
	await onSymlink(path);
	return true;
}

// Distinguish ENOENT (legitimate absence) from other errors (unreadable/permission failure)
async function listIfExists(
	dir: string,
	onError?: RolloutDirectoryErrorHandler,
	onSymlink?: RolloutSymlinkHandler,
): Promise<string[] | null> {
	if (onSymlink && (await isRolloutSymlink(dir, onSymlink, onError)))
		return null;
	try {
		return await readdir(dir);
	} catch (e) {
		const err = e as NodeJS.ErrnoException;
		if (err?.code === "ENOENT") {
			return null;
		}
		const error = new RolloutSourceError(dir, e);
		if (!onError) throw error;
		await onError(error);
		return null;
	}
}

type RolloutDirectoryErrorHandler = (
	error: RolloutSourceError,
) => Promise<void>;

/**
 * Whether a session file can hold something on or after the start date. Its
 * folder and name only tell when the session began: Codex adds to the same file
 * when a person resumes it later. When it compresses, archives or rewrites a
 * file, it keeps the time of the last change, so an older file that has not
 * changed since holds nothing newer.
 */
async function mayHoldInRange(
	path: string,
	begun: { day: string; month: string; year: string },
	scope?: EnumerationScope | null,
): Promise<boolean> {
	if (dateDirectoryInRange(begun, scope)) return true;
	try {
		return !((await lstat(path)).mtimeMs < Date.parse(scope?.since ?? ""));
	} catch {
		return true; // Reading it reports what is wrong.
	}
}

async function* walkDayFiles(
	dayPath: string,
	year: string,
	month: string,
	day: string,
	scope?: EnumerationScope | null,
	onDirectoryError?: RolloutDirectoryErrorHandler,
	onSymlink: RolloutSymlinkHandler = async () => {},
): AsyncGenerator<{
	path: string;
	year: string;
	month: string;
	day: string;
	file: string;
}> {
	const files = await listIfExists(dayPath, onDirectoryError, onSymlink);
	if (files === null) {
		return;
	}
	for (const f of selectRolloutFiles(files)) {
		if (!(await mayHoldInRange(join(dayPath, f), { day, month, year }, scope)))
			continue;
		if (await isRolloutSymlink(join(dayPath, f), onSymlink, onDirectoryError))
			continue;
		yield { path: join(dayPath, f), year, month, day, file: f };
	}
}

async function* walkMonthDays(
	monthPath: string,
	year: string,
	month: string,
	scope?: EnumerationScope | null,
	onDirectoryError?: RolloutDirectoryErrorHandler,
	onSymlink: RolloutSymlinkHandler = async () => {},
): AsyncGenerator<{
	path: string;
	year: string;
	month: string;
	day: string;
	file: string;
}> {
	const days = await listIfExists(monthPath, onDirectoryError, onSymlink);
	if (days === null) {
		return;
	}
	for (const d of days) {
		if (!TWO_DIGIT_DIR_RE.test(d)) {
			continue;
		}
		yield* walkDayFiles(
			join(monthPath, d),
			year,
			month,
			d,
			scope,
			onDirectoryError,
			onSymlink,
		);
	}
}

async function* walkYearMonths(
	yearPath: string,
	year: string,
	scope?: EnumerationScope | null,
	onDirectoryError?: RolloutDirectoryErrorHandler,
	onSymlink: RolloutSymlinkHandler = async () => {},
): AsyncGenerator<{
	path: string;
	year: string;
	month: string;
	day: string;
	file: string;
}> {
	const months = await listIfExists(yearPath, onDirectoryError, onSymlink);
	if (months === null) {
		return;
	}
	for (const m of months) {
		if (!TWO_DIGIT_DIR_RE.test(m)) {
			continue;
		}
		yield* walkMonthDays(
			join(yearPath, m),
			year,
			m,
			scope,
			onDirectoryError,
			onSymlink,
		);
	}
}

// Yield the rollout files of one root: those in its yyyy/mm/dd hierarchy, and
// those directly in it, which is how Codex lays out archived_sessions/.
export async function* walkRollouts(
	baseDir: string,
	scope?: EnumerationScope | null,
	onDirectoryError?: RolloutDirectoryErrorHandler,
	onSymlink: RolloutSymlinkHandler = async () => {},
): AsyncGenerator<{
	path: string;
	year: string;
	month: string;
	day: string;
	file: string;
}> {
	const years = await listIfExists(baseDir, onDirectoryError, onSymlink);
	if (years === null) {
		return;
	}
	for (const y of years) {
		if (!YEAR_DIR_RE.test(y)) {
			continue;
		}
		yield* walkYearMonths(
			join(baseDir, y),
			y,
			scope,
			onDirectoryError,
			onSymlink,
		);
	}
	for (const file of selectRolloutFiles(years)) {
		const date = rolloutFilenameDate(file);
		const path = join(baseDir, file);
		if (date && !(await mayHoldInRange(path, date, scope))) continue;
		if (await isRolloutSymlink(path, onSymlink, onDirectoryError)) continue;
		yield { day: "", month: "", year: "", ...date, path, file };
	}
}

/**
 * The rich per-file parse cursor's map key. Prefers the session UUID parsed
 * out of the filename (stable across a relocation between the sessions/ and
 * sessions-archive/ roots — see ARCHIVAL-CONTRACT.md) and falls back to the
 * full path only for a filename that doesn't carry the expected UUID suffix
 * (never observed on a real Codex install, but a malformed/legacy name
 * degrades to the pre-fix path-keyed behavior rather than dropping the
 * cursor silently).
 */
export function cursorKeyForEntry(entry: {
	file: string;
	path: string;
}): string {
	return extractRolloutUuidFromFilename(entry.file) ?? entry.path;
}

// ─── state_5.sqlite reader ─────────────────────────────────────────────

const THREADS_QUERY = `
  SELECT id, rollout_path, created_at, updated_at, source, model_provider,
         cwd, title, sandbox_policy, approval_mode, tokens_used,
         has_user_event, archived, archived_at, git_sha, git_branch,
         git_origin_url, cli_version, first_user_message, agent_nickname,
         agent_role, memory_mode, model, reasoning_effort
  FROM threads
`;

function openThreadsDb(dbPath: string): DatabaseSync | null {
	try {
		return new DatabaseSync(dbPath, { readOnly: true });
	} catch {
		connectorDiagnostic("codex", "state_db_unreadable", {
			fallback: "rollouts_only",
		});
		emit({
			type: "PROGRESS",
			message:
				"Codex thread index could not be read; reading session files only",
		});
		return null;
	}
}

function isThreadRow(row: unknown): row is ThreadRow {
	return (
		typeof row === "object" &&
		row !== null &&
		typeof (row as { id?: unknown }).id === "string"
	);
}

function* queryThreadsRows(
	db: DatabaseSync,
	coverage?: LocalCollectionCoverage,
): Iterable<ThreadRow> {
	try {
		for (const row of db.prepare(THREADS_QUERY).iterate()) {
			if (isThreadRow(row)) {
				yield row;
			}
		}
	} catch {
		coverage?.incomplete("sessions");
		connectorDiagnostic("codex", "state_db_query_failed", {
			fallback: "rollouts_only",
		});
		emit({
			type: "PROGRESS",
			message: "Codex thread index query failed; reading session files only",
		});
	}
}

// ─── Static-file streams ────────────────────────────────────────────────

interface LoadedFile {
	mtimeMs: number;
	size: number;
	text: string;
}

/**
 * Stream a static source file (rules / prompts / skills) in full and decode
 * it as UTF-8. A StringDecoder carries a multibyte character split across
 * chunk boundaries (including at 64 KiB) over to the next chunk instead of
 * corrupting it, and no prefix window cuts long contents to a preview: the
 * record a person reads is the complete file. Returns null on any read
 * error, matching the callers' coverage-incomplete handling.
 */
export async function readFullTextFile(path: string): Promise<string | null> {
	try {
		const decoder = new StringDecoder("utf8");
		let text = "";
		for await (const chunk of createReadStream(path)) {
			text += decoder.write(chunk as Buffer);
		}
		text += decoder.end();
		return text;
	} catch {
		return null;
	}
}

async function statAndRead(path: string): Promise<LoadedFile | null> {
	try {
		const st = await stat(path);
		const text = await readFullTextFile(path);
		if (text === null) {
			return null;
		}
		return { mtimeMs: Number(st.mtimeMs), size: Number(st.size), text };
	} catch {
		return null;
	}
}

async function emitRulesStream(
	rulesDir: string,
	emitRecord: (stream: string, data: RecordData) => void,
	coverage: LocalCollectionCoverage,
): Promise<void> {
	const entries = await listIfExists(rulesDir);
	if (entries === null) {
		return;
	}
	for (const f of entries) {
		if (!f.endsWith(".rules")) {
			continue;
		}
		const p = join(rulesDir, f);
		const loaded = await statAndRead(p);
		if (!loaded) {
			coverage.incomplete("rules");
			continue;
		}
		const mtime = Math.floor(loaded.mtimeMs / 1000);
		const ruleset = f.replace(RULES_SUFFIX_RE, "");
		let idx = 0;
		for (const raw of splitRulesLines(loaded.text)) {
			const line = raw.trim();
			if (isSkippableRulesLine(line)) {
				continue;
			}
			emitRecord(
				"rules",
				buildRuleRecord({ ruleset, line, index: idx, path: p, mtime }),
			);
			await waitForEmitDrain();
			idx += 1;
		}
	}
}

async function emitPromptsStream(
	promptsDir: string,
	emitRecord: (stream: string, data: RecordData) => void,
	coverage: LocalCollectionCoverage,
): Promise<void> {
	const entries = await listIfExists(promptsDir);
	if (entries === null) {
		return;
	}
	for (const f of entries) {
		if (!f.endsWith(".md")) {
			continue;
		}
		const p = join(promptsDir, f);
		const loaded = await statAndRead(p);
		if (!loaded) {
			coverage.incomplete("prompts");
			continue;
		}
		const { meta, body } = parseFrontmatter(loaded.text);
		emitRecord(
			"prompts",
			buildPromptRecord({
				fileName: f,
				meta,
				body,
				path: p,
				mtimeMs: loaded.mtimeMs,
			}),
		);
		await waitForEmitDrain();
	}
}

function shouldSkipSkillEntry(ent: Dirent): boolean {
	return ent.name.startsWith(".") || ent.name === "skills.backup";
}

async function isDirectoryPath(p: string): Promise<boolean> {
	try {
		const s = await stat(p);
		return s.isDirectory();
	} catch {
		return false;
	}
}

async function emitSkillsStream(
	skillsDir: string,
	emitRecord: (stream: string, data: RecordData) => void,
	coverage: LocalCollectionCoverage,
): Promise<void> {
	// Each skill is a subdirectory with SKILL.md at its root. Follows symlinks
	// (skills are often symlinked from dotfiles). Skips hidden dirs (.system).
	//
	// Fail closed on an unreadable directory, matching `emitRulesStream` and
	// `emitPromptsStream`, which already route through `listIfExists`. This
	// function previously swallowed EVERY error, so a permission failure on the
	// skills directory was indistinguishable from "this owner has no skills" —
	// the filesystem is the whole source of truth here, so an unreadable
	// directory is a source-boundary failure, not evidence of emptiness. ENOENT
	// (genuinely absent) remains a legitimate empty enumeration.
	let entries: Dirent[];
	try {
		entries = await readdir(skillsDir, { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
			return;
		}
		throw error;
	}
	for (const ent of entries) {
		if (shouldSkipSkillEntry(ent)) {
			continue;
		}
		const dirPath = join(skillsDir, ent.name);
		if (!(await isDirectoryPath(dirPath))) {
			continue;
		}
		const skillMdPath = join(dirPath, "SKILL.md");
		const loaded = await statAndRead(skillMdPath);
		if (!loaded) {
			coverage.incomplete("skills");
			continue;
		}
		const { meta, body } = parseFrontmatter(loaded.text);
		emitRecord(
			"skills",
			buildSkillRecord({
				dirName: ent.name,
				meta,
				body,
				path: skillMdPath,
				mtimeMs: loaded.mtimeMs,
			}),
		);
		await waitForEmitDrain();
	}
}

// ─── Per-run dependency bag ─────────────────────────────────────────────

/** Injected deps threaded through every per-line emit helper. Mirrors the
 *  amazon/chase/slack pattern: one stable bag so parseRolloutFile becomes
 *  pure orchestration and each helper is individually testable. */
export interface LineEmitDeps {
	emitRecord: (stream: string, data: RecordData) => void;
	/** Coarse progress hook fired every 2000 lines. Tests wire this to a
	 *  recorder; production wires it to the runtime `emit(PROGRESS)`. */
	progress: (message: string) => void;
	requested: Map<string, StreamScope>;
}

// ─── Per-file parse state ───────────────────────────────────────────────

export interface RolloutParseState {
	/** Set for a file that continues a session; see `lineKey`. */
	continuationId?: string | undefined;
	/** See `ParseRolloutFileArgs`. */
	messagesSentThroughLine?: number;
	resendEmptied?: boolean;
	resendThroughLine?: number;
	sharedLines?: ReadonlyMap<string, number>;
	/** Calls without an output so far, and those of them an earlier run sent. */
	openCalls: Map<string, OpenCall>;
	sentOpenCalls: Set<string>;
	/** What the open calls that ask the person something have asked. */
	openQuestions: Map<string, AskedQuestion[]>;
	/** Where the current line begins in the file. */
	lineOffset: number;
	firstTimestamp: string | null;
	functionCallCount: number;
	lastTimestamp: string | null;
	lineCount: number;
	messageCount: number;
	pendingCalls: PendingCallStore;
	sessionId: string | null;
	sessionMeta: RolloutPayload | null;
}

/** Optional seed for an append-only resume. Carries forward the parser
 *  counters and identity that an appended suffix continues, so suffix record
 *  keys (`${sessionId}:${lineCount}`) never collide with already-emitted keys
 *  and the resulting aggregate counts are cumulative (prior + delta). The
 *  appended suffix has no `session_meta` line, so seeding `sessionId` is what
 *  attributes the suffix response_items to the right session. */
export interface RolloutParseSeed {
	firstTimestamp: string | null;
	functionCallCount: number;
	lastTimestamp: string | null;
	lineCount: number;
	messageCount: number;
	sessionId: string | null;
}

export function makeRolloutParseState(
	seed?: RolloutParseSeed,
): RolloutParseState {
	return {
		sessionId: seed?.sessionId ?? null,
		sessionMeta: null,
		firstTimestamp: seed?.firstTimestamp ?? null,
		lastTimestamp: seed?.lastTimestamp ?? null,
		messageCount: seed?.messageCount ?? 0,
		functionCallCount: seed?.functionCallCount ?? 0,
		pendingCalls: new PendingCallStore(),
		openCalls: new Map(),
		sentOpenCalls: new Set(),
		openQuestions: new Map(),
		lineOffset: 0,
		lineCount: seed?.lineCount ?? 0,
	};
}

/**
 * Unresolved function-call joins, keyed by call identity.
 *
 * At most MAX_PENDING_FUNCTION_CALLS_IN_MEMORY calls are held in memory; older
 * unresolved calls spill to a temporary SQLite database keyed by call_id
 * (insertion sequence preserved for the EOF flush) instead of being evicted.
 * Eviction used to emit the oldest call unpaired and turn its late output
 * into a separate output-only record, losing the pairing whenever more than
 * 1,024 calls were waiting. Spilling keeps memory bounded by a constant
 * while every call still pairs with its output however late it arrives.
 * If the spill store cannot be opened, calls stay in memory: correct
 * pairing wins over the memory bound. The temp directory is removed on
 * clear() (the EOF flush).
 */
export class PendingCallStore {
	#memory = new Map<string, PendingCall>();
	#db: DatabaseSync | null = null;
	#dbDir: string | null = null;
	#dbCount = 0;
	#seq = 0;
	#spillFailed = false;

	get size(): number {
		return this.#memory.size + this.#dbCount;
	}

	/** Calls currently resident in memory (the bounded part). */
	get inMemorySize(): number {
		return this.#memory.size;
	}

	#openDb(): DatabaseSync | null {
		if (this.#db !== null || this.#spillFailed) {
			return this.#db;
		}
		try {
			this.#dbDir = mkdtempSync(join(tmpdir(), "pdpp-codex-pending-"));
			this.#db = new DatabaseSync(join(this.#dbDir, "pending.sqlite"));
			this.#db.exec(
				"CREATE TABLE pending (call_id TEXT PRIMARY KEY, seq INTEGER NOT NULL, record TEXT NOT NULL)",
			);
		} catch {
			this.#spillFailed = true;
			this.#db = null;
		}
		return this.#db;
	}

	#dbHas(callId: string): boolean {
		if (this.#db === null) {
			return false;
		}
		return (
			this.#db
				.prepare("SELECT 1 AS found FROM pending WHERE call_id = ?")
				.get(callId) !== undefined
		);
	}

	set(callId: string, call: PendingCall): void {
		if (this.#memory.has(callId)) {
			this.#memory.set(callId, call);
			return;
		}
		if (this.#dbHas(callId) && this.#db !== null) {
			this.#db
				.prepare("UPDATE pending SET record = ? WHERE call_id = ?")
				.run(JSON.stringify(call), callId);
			return;
		}
		if (this.#memory.size >= MAX_PENDING_FUNCTION_CALLS_IN_MEMORY) {
			const oldest = this.#memory.entries().next();
			const db = oldest.done ? null : this.#openDb();
			if (db !== null && !oldest.done) {
				const [oldestId, oldestCall] = oldest.value;
				db.prepare(
					"INSERT INTO pending (call_id, seq, record) VALUES (?, ?, ?)",
				).run(oldestId, this.#seq, JSON.stringify(oldestCall));
				this.#seq += 1;
				this.#dbCount += 1;
				this.#memory.delete(oldestId);
			}
		}
		this.#memory.set(callId, call);
	}

	get(callId: string): PendingCall | undefined {
		const resident = this.#memory.get(callId);
		if (resident !== undefined || this.#db === null) {
			return resident;
		}
		const row = this.#db
			.prepare("SELECT record FROM pending WHERE call_id = ?")
			.get(callId) as { record: string } | undefined;
		return row === undefined
			? undefined
			: (JSON.parse(row.record) as PendingCall);
	}

	delete(callId: string): boolean {
		if (this.#memory.delete(callId)) {
			return true;
		}
		if (this.#db === null) {
			return false;
		}
		const result = this.#db
			.prepare("DELETE FROM pending WHERE call_id = ?")
			.run(callId) as { changes: number };
		if (result.changes > 0) {
			this.#dbCount -= 1;
			return true;
		}
		return false;
	}

	/** Every unresolved call in registration order (spilled oldest first). */
	*values(): IterableIterator<PendingCall> {
		if (this.#db !== null) {
			// Stream the spilled rows: loading them all at once would put every
			// call past the memory bound back in memory. Callers read only and
			// do not change the store while iterating.
			for (const row of this.#db
				.prepare("SELECT record FROM pending ORDER BY seq")
				.iterate() as IterableIterator<{ record: string }>) {
				yield JSON.parse(row.record) as PendingCall;
			}
		}
		yield* this.#memory.values();
	}

	clear(): void {
		this.#memory.clear();
		this.#dbCount = 0;
		if (this.#db !== null) {
			this.#db.close();
			this.#db = null;
		}
		if (this.#dbDir !== null) {
			rmSync(this.#dbDir, { recursive: true, force: true });
			this.#dbDir = null;
		}
	}
}

// ─── Per-payload record builders (stateful over RolloutParseState) ──────

/** Record key of the current line. Lines are counted per file, so a file that
 *  continues a session also needs its own ID in the key. So does the first file
 *  on the lines where a later one may have left its messages; see `sharedLines`. */
function lineKey(state: RolloutParseState): string {
	const { continuationId, lineCount, sessionId } = state;
	const shared = state.sharedLines?.get(sessionId ?? "") ?? 0;
	const own = continuationId ?? (lineCount <= shared ? sessionId : undefined);
	return `${sessionId}${own ? `:${own}` : ""}:${lineCount}`;
}

/** When a session or a turn began: Codex gives them IDs that start with it. */
function idTime(id: string | null | undefined): number | null {
	const hex = /^([0-9a-f]{8})-([0-9a-f]{4})-7/.exec(id ?? "");
	return hex ? Number.parseInt(`${hex[1]}${hex[2]}`, 16) : null;
}

/** Copied lines are written when the fork is made, well within this time. */
const COPY_WRITTEN_WITHIN_MS = 5000;

/** Whether this call of a forked session is a copy from the original. If the
 *  fork does not say where its own part starts, a call is its own only if its
 *  turn began no earlier than the fork and its line was written after the copied
 *  ones. Without that proof it is a copy: one taken for the fork's own would take
 *  the place of the original call, the other mistake only stores a call twice. */
function isCopiedCall(
	state: RolloutParseState,
	payload: RolloutPayload,
	ts: string | null,
	ordinal: number | undefined,
): boolean {
	const meta = state.sessionMeta;
	if (!meta?.forked_from_id || meta.history_base) return false;
	const firstOwn = meta.subagent_history_start_ordinal ?? null;
	if (firstOwn !== null) return ordinal === undefined || ordinal < firstOwn;
	const turn = payload.internal_chat_message_metadata_passthrough?.turn_id;
	const forkedAt = idTime(state.sessionId);
	const turnAt = idTime(turn);
	if (forkedAt === null || turnAt === null || turnAt < forkedAt) return true;
	return !(Date.parse(ts ?? "") > forkedAt + COPY_WRITTEN_WITHIN_MS);
}

/** Whether this run has to send the message of the current line. */
function isMessageToSend(
	{ requested }: LineEmitDeps,
	state: RolloutParseState,
	payload: RolloutPayload,
): boolean {
	return (
		requested.has("messages") &&
		(state.lineCount > (state.messagesSentThroughLine ?? 0) ||
			state.lineCount <= (state.resendThroughLine ?? 0) ||
			Boolean(state.resendEmptied && hasControlChars(payload)))
	);
}

function emitMessageRecord(
	state: RolloutParseState,
	role: string | null,
	text: string | null,
	ts: string | null,
	emitRecord: (stream: string, data: RecordData) => void,
): void {
	const { sessionId } = state;
	if (!sessionId) {
		return;
	}
	emitRecord("messages", {
		id: lineKey(state),
		session_id: sessionId,
		role,
		type: "message",
		content: textPreview(text, 5000),
		timestamp: ts,
	});
}

const CALL_NAMES: Readonly<Record<string, string>> = {
	local_shell_call: "local_shell",
	tool_search_call: "tool_search",
	web_search_call: "web_search",
};

/** The tool that a call used and what it was given. Searches and shell calls
 *  have no name in the file, and are given JSON that is not text yet. */
function askedOf(
	payload: RolloutPayload,
): Pick<PendingCall, "arguments" | "name"> {
	const given = payload.arguments || payload.input || payload.action || null;
	return {
		name: payload.name || CALL_NAMES[payload.type ?? ""] || null,
		// Complete arguments, not a preview: output_preview is the labelled
		// display column, arguments is the content a person reads.
		arguments:
			given && typeof given !== "string" ? JSON.stringify(given) : given,
	};
}

/** A web search has no ID and never gets an output, so nothing waits for it. */
function emitWebSearch(
	state: RolloutParseState,
	payload: RolloutPayload,
	ts: string | null,
	emitRecord: (stream: string, data: RecordData) => void,
): void {
	const { sessionId } = state;
	if (!sessionId) {
		return;
	}
	emitRecord("function_calls", {
		id: lineKey(state),
		session_id: sessionId,
		call_id: null,
		...askedOf(payload),
		output_preview: null,
		timestamp: ts,
	});
}

function registerFunctionCall(
	state: RolloutParseState,
	payload: RolloutPayload,
	ts: string | null,
	ordinal: number | undefined,
	/** The ID an earlier run gave this call. It is not sent again until its
	 *  output arrives. */
	sentId?: string,
): void {
	const { sessionId } = state;
	if (!sessionId) {
		return;
	}
	const callId = payload.call_id || lineKey(state);
	// A fork's copy must not take the place of the original call.
	const id =
		sentId ??
		(isCopiedCall(state, payload, ts, ordinal)
			? `${sessionId}:${callId}`
			: callId);
	if (payload.call_id) {
		state.openCalls.set(callId, { id, offset: state.lineOffset });
		if (sentId === undefined) state.sentOpenCalls.delete(callId);
		else state.sentOpenCalls.add(callId);
	}
	// No eviction: PendingCallStore spills older unresolved calls to keyed
	// on-disk storage, so a late output still pairs with its call.
	state.pendingCalls.set(callId, {
		id,
		session_id: sessionId,
		call_id: callId,
		...askedOf(payload),
		output_preview: null,
		timestamp: ts,
	});
}

/** Keep a question until its answer arrives. It stays among the open calls, so
 *  that a later run finds it, whether or not calls are wanted. */
function noteQuestions(
	state: RolloutParseState,
	payload: RolloutPayload,
	asked: AskedQuestion[],
): void {
	const callId = payload.call_id;
	if (!callId) return;
	state.openQuestions.set(callId, asked);
	if (!state.openCalls.has(callId))
		state.openCalls.set(callId, { id: callId, offset: state.lineOffset });
}

/** A question to the person and the answer are part of the conversation too. */
function addQuestionMessage(
	{ deps, payload, state, ts }: ProcessResponseItemArgs,
	role: "assistant" | "user",
	text: string,
): void {
	state.messageCount += 1;
	if (isMessageToSend(deps, state, payload)) {
		const stored = stripForbiddenControlChars(text);
		emitMessageRecord(state, role, stored, ts, deps.emitRecord);
	}
}

function applyFunctionCallOutput(
	state: RolloutParseState,
	payload: RolloutPayload,
	ts: string | null,
	emitRecord: (stream: string, data: RecordData) => void,
): void {
	const { sessionId } = state;
	if (!sessionId) {
		return;
	}
	const callId = payload.call_id;
	const existing = callId ? state.pendingCalls.get(callId) : null;
	const previewResult = payloadOutputPreview(
		payload.tools ? JSON.stringify(payload.tools) : payload.output,
	);
	if (existing) {
		// Emit the merged call+output record NOW and drop the pending entry, rather
		// than mutating it in place and waiting for the EOF flush. Holding every
		// paired call in `pendingCalls` until end-of-file made the map grow to one
		// entry per call across the whole parse — O(file) memory, multi-GB on a
		// very large active Codex session. The "pendingCalls stays bounded across a
		// large parse" test in integration.test.ts pins this. The record shape is
		// identical to what flushPendingCalls produced; only the emit moment moves
		// earlier, so the stream still lands each call exactly once.
		existing.output_preview = previewResult.preview;
		if (previewResult.binaryReason) {
			existing.output_binary_reason = previewResult.binaryReason;
		}
		if (callId) {
			state.pendingCalls.delete(callId);
			state.openCalls.delete(callId);
		}
		emitRecord("function_calls", { ...existing });
		return;
	}
	emitRecord("function_calls", {
		id: `${lineKey(state)}:output`,
		session_id: sessionId,
		call_id: callId || null,
		name: null,
		arguments: null,
		output_preview: previewResult.preview,
		output_binary_reason: previewResult.binaryReason,
		timestamp: ts,
	});
}

// ─── Per-payload dispatcher ─────────────────────────────────────────────

export interface ProcessResponseItemArgs {
	deps: LineEmitDeps;
	ordinal?: number | undefined;
	payload: RolloutPayload;
	state: RolloutParseState;
	ts: string | null;
}

// Codex writes most commands as custom tool calls: the same as a function call,
// but with free text in `input` instead of JSON in `arguments`. The output of a
// shell call is a `function_call_output`.
const CALL_TYPES: ReadonlySet<unknown> = new Set([
	"function_call",
	"custom_tool_call",
	"local_shell_call",
	"tool_search_call",
]);
const CALL_OUTPUT_TYPES: ReadonlySet<unknown> = new Set([
	"function_call_output",
	"custom_tool_call_output",
	"tool_search_output",
]);

/**
 * Dispatch one response_item payload. Each record is gated by its stream in
 * `requested.has(...)`: a message payload, a question to the person and its
 * answer emit to `messages`; a call, a search or an output emits to
 * `function_calls`. `reasoning` payloads are
 * silently dropped — encrypted_content is opaque.
 *
 * Side effect on state: the messageCount / functionCallCount counters
 * advance unconditionally (so the session aggregate stays accurate even
 * when the corresponding record stream is gated off).
 */
export function processResponseItem(args: ProcessResponseItemArgs): void {
	const { deps, ordinal, payload, state, ts } = args;
	if (payload.type === "message") {
		state.messageCount += 1;
		if (isMessageToSend(deps, state, payload)) {
			const role = payload.role || null;
			const text = extractMessageText(payload);
			emitMessageRecord(state, role, text, ts, deps.emitRecord);
		}
		return;
	}
	if (payload.type === "web_search_call") {
		state.functionCallCount += 1;
		if (deps.requested.has("function_calls")) {
			emitWebSearch(state, payload, ts, deps.emitRecord);
		}
		return;
	}
	if (CALL_TYPES.has(payload.type)) {
		state.functionCallCount += 1;
		if (deps.requested.has("function_calls")) {
			registerFunctionCall(state, payload, ts, ordinal);
		}
		const asked = askedQuestions(payload);
		if (asked) {
			noteQuestions(state, payload, asked);
			addQuestionMessage(args, "assistant", askedText(asked));
		}
		return;
	}
	if (CALL_OUTPUT_TYPES.has(payload.type)) {
		const callId = payload.call_id ?? "";
		const asked = state.openQuestions.get(callId);
		// Without its question an answer is not shown: it may be secret.
		if (asked) {
			state.openQuestions.delete(callId);
			state.openCalls.delete(callId);
			const text = answeredText(asked, payload.output);
			if (text) addQuestionMessage(args, "user", text);
		}
		if (deps.requested.has("function_calls")) {
			applyFunctionCallOutput(state, payload, ts, deps.emitRecord);
		}
	}
	// reasoning is skipped — encrypted_content is opaque.
}

// ─── Per-line dispatcher ────────────────────────────────────────────────

export interface ProcessRolloutLineArgs {
	deps: LineEmitDeps;
	file: string;
	obj: RolloutObject;
	state: RolloutParseState;
}

const PROGRESS_EVERY = 2000;

export function shouldDeferActiveRolloutFile(input: {
	mtimeMs: number;
	nowMs: number;
	quietMs: number;
}): boolean {
	return input.quietMs > 0 && input.mtimeMs > input.nowMs - input.quietMs;
}

/**
 * Dispatch one JSONL line:
 *   - session_meta → install session id + metadata on state, but only
 *     from the FIRST session_meta line in the file. Forked rollouts
 *     emit additional session_meta lines describing the fork parent
 *     chain; those must NOT overwrite the canonical (child) session id,
 *     otherwise every response_item that follows would be attributed to
 *     the parent and the child session's message/function counts would
 *     stay null. A header of another session does mark this one as a fork:
 *     before Codex 0.88 nothing else did.
 *   - response_item → delegate to processResponseItem (iff sessionId seen).
 *   - anything else → silent no-op, line counter still advances.
 *
 * Fires a progress signal every PROGRESS_EVERY lines for large rollout
 * files. Timestamps extend the first/last range on every line regardless
 * of dispatch, so the session aggregate covers the full file span.
 */
export function processRolloutLine({
	deps,
	obj,
	state,
}: ProcessRolloutLineArgs): void {
	state.lineCount += 1;
	if (state.lineCount % PROGRESS_EVERY === 0) {
		connectorDiagnostic("codex", "lines_parsed", {
			lines_parsed: state.lineCount,
		});
		deps.progress(
			`Reading a large Codex session (${state.lineCount} lines so far)`,
		);
	}
	const ts = obj.timestamp || null;
	const range: TimestampRange = {
		firstTs: state.firstTimestamp,
		lastTs: state.lastTimestamp,
	};
	extendTimestampRange(range, ts);
	state.firstTimestamp = range.firstTs;
	state.lastTimestamp = range.lastTs;

	if (obj.type === "session_meta") {
		if (state.sessionId === null) {
			state.sessionMeta = obj.payload || {};
			state.sessionId = state.sessionMeta.id || null;
		} else if (
			obj.payload?.id &&
			obj.payload.id !== state.sessionId &&
			!state.sessionMeta?.forked_from_id
		) {
			state.sessionMeta = {
				...state.sessionMeta,
				forked_from_id: obj.payload.id,
			};
		}
		return;
	}
	if (!state.sessionId) {
		return;
	}
	if (obj.type !== "response_item") {
		return;
	}
	processResponseItem({
		ordinal: obj.ordinal,
		payload: obj.payload || {},
		ts,
		state,
		deps,
	});
}

// ─── End-of-file flush ──────────────────────────────────────────────────

/**
 * Emit any function_call that never saw a matching function_call_output.
 * A function_call payload registers a PendingCall in state.pendingCalls; a
 * matching function_call_output now emits the merged record and removes the
 * entry immediately (see applyFunctionCallOutput), so `pendingCalls` only ever
 * holds calls still awaiting their output. At EOF we drain whatever's left —
 * calls whose output never arrived in this parse window — with a null
 * output_preview, so the function_calls stream lands every call exactly once.
 * A call that an earlier run sent that way is not sent again.
 *
 * With `apart` such a call gets a key of its own, because the call may be stored
 * with an output that this file does not have any more.
 *
 * Because paired calls drain on their output line, this map is bounded by the
 * number of concurrently-open (unanswered) calls, NOT by the file size — which
 * is what keeps a multi-GB session parse memory-bounded.
 */
export function flushPendingCalls(
	state: RolloutParseState,
	deps: LineEmitDeps,
	apart = false,
): void {
	for (const call of state.pendingCalls.values()) {
		const id = apart ? `${call.id}:unanswered` : call.id;
		if (!state.sentOpenCalls.has(call.call_id))
			deps.emitRecord("function_calls", { ...call, id });
	}
	state.pendingCalls.clear();
}

// ─── Sessions pass (I/O-free) ───────────────────────────────────────────

export interface EmitSessionsFromMapsArgs {
	/**
	 * Shared carry-forward cursor over the per-thread `ThreadFingerprint`.
	 * This run's emitted sessions `note` a fresh fingerprint, and skipped
	 * sessions carry their prior fingerprint forward unchanged (the cursor
	 * seeds its next map from the prior). The caller serializes
	 * `cursor.toState()` into the next `sessions` STATE cursor so the chain
	 * stays intact across runs.
	 *
	 * The cursor owns two behaviors the connector relies on:
	 *   1. Lossy-overwrite repair: `cursor.prior(id)` supplies the prior
	 *      counts when this run did NOT parse the session's rollout file, so
	 *      a state_5-only update doesn't clobber a real `message_count` with
	 *      `null` (see `buildThreadSessionRecord` / `makeThreadFingerprint`).
	 *   2. Churn reduction: `shouldReemitThreadSession` skips emitting a
	 *      thread entirely when none of (a) rollout parsed this run,
	 *      (b) thread.updated_at moved, (c) the session id is new. No emit =
	 *      no new history version. The cursor still carries the fingerprint
	 *      forward so the next run can gate against it.
	 *
	 * Omitted by callers that don't need the cursor (e.g. unit tests pinning
	 * the legacy emit-everything contract); in that case every thread emits
	 * and no fingerprints are tracked.
	 */
	cursor?: CarryForwardCursor<ThreadFingerprint>;
	/**
	 * What durable state still vouches for, per session id — see
	 * `durableCaptureLookup`. Omitted by callers pinning the pre-reconciliation
	 * contract, in which case only this run's aggregates speak for the body.
	 */
	durableCapture?: (id: string) => SessionCaptureState | undefined;
	emitRecord: (stream: string, data: RecordData) => void;
	isSelected?: (stream: string, record: RecordData) => boolean;
	/** Sessions whose body reference changed without any count moving. */
	forceReemit?: ReadonlySet<string>;
	rolloutAggregates: Map<string, RolloutAggregate>;
	threadsMap: Map<string, ThreadRow>;
}

/**
 * Read a session's held-body digest out of the state this run is about to
 * persist, preferring what the run can say about the CURRENT file over what
 * history says about a file that is gone.
 *
 * Two sources, consulted in that order.
 *
 * 1. The rollout file cursors. This map is authoritative about the current
 *    generation because of the invariant every writer into it maintains: a
 *    `captured_sha256` is only ever written alongside a size and mtime the run
 *    has just confirmed. The skip path writes one after `decideRolloutAction`
 *    returned `skip` (size AND mtime equal) or after capturing the current
 *    bytes itself; the parse path writes either a fresh digest or
 *    `priorStillDescribesFile`, which tests the same equality. So "present in
 *    `newFileCursors`" already means "describes this file generation", and
 *    reconciliation does not restate that rule in a second place where the two
 *    copies could drift apart. The prior map answers only for a file this scan
 *    never reached (`newFileCursors` has no entry) — filtered out by an
 *    enumeration scope, or a run that skipped rollouts entirely.
 *
 * 2. The retained reference on the session's own fingerprint. A file cursor is
 *    scan state: when the source rollout is deleted from every watched root, a
 *    completed scan legitimately checkpoints a map without it, and after that
 *    neither cursor map can name the body. The bytes are still held, so the
 *    session's reference must be too — which is why it also lives in
 *    per-session state that no scan prunes.
 *
 * The ordering is what keeps history from outranking the present. A file the
 * scan DID reach and deliberately left unmarked (capture failed, bytes
 * rewritten, a new generation this run could not hold) is a present object
 * with no digest, and that ENDS the lookup: neither the stale prior map nor
 * the retained reference may rescue it. `artifactCaptureFields` then reports
 * this run's own outcome. The retained reference speaks only when the run has
 * nothing at all to say about the file — the source is gone.
 */
function durableCaptureLookup(args: {
	fileCursors: Record<string, RolloutFileCursor>;
	newFileCursors: Record<string, RolloutFileCursor>;
	retained: (id: string) => string | undefined;
}): (id: string) => SessionCaptureState | undefined {
	return (id: string): SessionCaptureState | undefined => {
		const cursor = args.newFileCursors[id] ?? args.fileCursors[id];
		if (cursor) {
			const sha256 = cursor.captured_sha256;
			if (sha256 !== undefined) return { sha256 };
			// The body of a compressed file is not saved, in this run or a later one.
			return cursor.compressed_bytes === undefined
				? undefined
				: { sha256: null };
		}
		const retained = args.retained(id);
		return retained === undefined ? undefined : { sha256: retained };
	};
}

/**
 * Decide whether a thread session needs to be re-emitted this run.
 * Returns true if any of:
 *   - The session id is new (no prior fingerprint).
 *   - This run parsed the session's rollout file (counts may have moved).
 *   - The thread's `updated_at` is strictly greater than the prior
 *     fingerprint's `updated_at` (state_5 actually changed for this row).
 *
 * Returns false when the row is byte-for-byte the same shape we'd build —
 * skipping the emit avoids a new history version downstream.
 */
export function shouldReemitThreadSession(
	thread: ThreadRow,
	agg: RolloutAggregate | undefined,
	priorFingerprint: ThreadFingerprint | undefined,
	captureReferenceChanged = false,
): boolean {
	if (!priorFingerprint) {
		return true;
	}
	if (agg) {
		return true;
	}
	// A backfill moves no count and no `updated_at` — the fingerprint this gate
	// compares is identical on both sides — but the stored row's body reference
	// is now wrong. Churn reduction must not suppress the one emit that repairs
	// it.
	if (captureReferenceChanged) {
		return true;
	}
	const priorUpdatedAt = priorFingerprint.updated_at ?? null;
	const currentUpdatedAt = thread.updated_at ?? null;
	if (currentUpdatedAt === null) {
		return priorUpdatedAt !== null;
	}
	if (priorUpdatedAt === null) {
		return true;
	}
	return currentUpdatedAt > priorUpdatedAt;
}

function makeThreadFingerprint(
	thread: Pick<ThreadRow, "updated_at">,
	agg: RolloutAggregate | undefined,
	priorFingerprint: ThreadFingerprint | undefined,
	durableCapture: SessionCaptureState | undefined,
): ThreadFingerprint {
	// Counts must follow the same fallback chain as buildThreadSessionRecord
	// — otherwise the fingerprint we persist would disagree with the record
	// we just emitted, and the next run would think state_5 hasn't moved
	// while the count field oscillates.
	const retained = retainedReference(agg, durableCapture);
	return {
		updated_at: thread.updated_at ?? null,
		message_count: agg?.messageCount ?? priorFingerprint?.message_count ?? null,
		function_call_count:
			agg?.functionCallCount ?? priorFingerprint?.function_call_count ?? null,
		// Omitted rather than written as null when there is no reference, so a
		// session that never had a body adds no key to STATE and the fingerprint
		// shape is unchanged for every pre-capture caller.
		...(retained === null ? {} : { retained_sha256: retained }),
	};
}

/**
 * The body reference to persist for this session, following exactly the
 * precedence the emitted record uses — the two must agree, or the row and the
 * state that defends it would drift.
 *
 *   1. This run captured the bytes: that digest is the reference.
 *   2. This run examined the file and did NOT end up holding it (capture
 *      failed or was unavailable): the session has no reference this run can
 *      vouch for. Clearing it is the point — a superseded or unheld
 *      generation must not leave history behind to be mistaken for the
 *      current body on a later metadata-only run. The retry obligation lives
 *      on the unmarked file cursor, as before.
 *   3. Otherwise take whatever `durableCaptureLookup` resolved. That single
 *      call is the only carry-forward path, and it has already applied the
 *      rule that a scanned-but-unmarked file ends the lookup — so a file the
 *      scan reached and left digestless cannot have its reference resurrected
 *      here either.
 */
function retainedReference(
	agg: RolloutAggregate | undefined,
	durableCapture: SessionCaptureState | undefined,
): string | null {
	if (agg?.artifactCapture) {
		return agg.artifactCapture === "captured"
			? (agg.artifactSha256 ?? null)
			: null;
	}
	return durableCapture?.sha256 ?? null;
}

/**
 * I/O-free sessions emitter: given a pre-loaded threads map (from
 * state_5.sqlite) and a map of rollout aggregates (from parseRolloutFile),
 * emit one `sessions` record per unique session id.
 *
 * Invariants:
 *   - Thread rows emit first, in threadsMap iteration order. Each thread
 *     is merged with its aggregate (so message_count / function_call_count
 *     reflect the on-disk rollout even when state_5 is canonical for the
 *     rest of the fields).
 *   - When prior fingerprints are supplied, threads whose `updated_at`
 *     hasn't advanced AND whose rollout wasn't parsed this run are
 *     skipped — this stops the state_5-mtime-only churn that was
 *     creating an excess record version per scan.
 *   - When a thread is emitted without a fresh aggregate, the prior
 *     fingerprint's counts fill in for `message_count` /
 *     `function_call_count`. Without this, a state_5-only update would
 *     overwrite a real count with `null` and grow history with a
 *     lossy version.
 *   - Rollout-only sessions (on disk but not in state_5) emit with nulls
 *     for state_5-only fields so the schema stays consistent, unless they
 *     were in state_5 before; see `emitUnlistedSessions`.
 *   - Dedup is on session id: a session present in both maps emits ONCE
 *     (thread-preferred). Tests pin this — a regression would double-emit.
 */
export function emitSessionsFromMaps({
	threadsMap,
	rolloutAggregates,
	emitRecord,
	cursor,
	isSelected,
	durableCapture,
	forceReemit,
}: EmitSessionsFromMapsArgs): void {
	for (const [id, t] of threadsMap) {
		const agg = rolloutAggregates.get(id);
		const prior = cursor?.prior(id);
		const durable = durableCapture?.(id);
		const record = buildThreadSessionRecord(id, t, agg, prior, durable);
		if (!(isSelected?.("sessions", record) ?? true)) continue;
		if (shouldReemitThreadSession(t, agg, prior, forceReemit?.has(id))) {
			emitRecord("sessions", record);
		}
		cursor?.note(id, makeThreadFingerprint(t, agg, prior, durable));
	}
	emitUnlistedSessions({
		rolloutAggregates: [...rolloutAggregates].filter(
			([id]) => !threadsMap.has(id),
		),
		emitRecord,
		cursor,
		durableCapture,
	});
}

/**
 * Sessions that were read from their files this run, but not from the index.
 *
 * One that was never in the index has only what its file holds. It has no
 * fingerprint and is sent whenever its file changes. One that was in the index
 * keeps its stored record: the title, tokens and more are known only there, and
 * a record without them would empty the stored ones. Its fingerprint takes the
 * new counts and forgets `updated_at`, so the record is sent when the index
 * lists the session again.
 */
function emitUnlistedSessions({
	rolloutAggregates,
	emitRecord,
	cursor,
	durableCapture,
}: {
	cursor: CarryForwardCursor<ThreadFingerprint> | undefined;
	durableCapture: EmitSessionsFromMapsArgs["durableCapture"] | undefined;
	emitRecord: EmitSessionsFromMapsArgs["emitRecord"];
	rolloutAggregates: Iterable<[string, RolloutAggregate]>;
}): void {
	for (const [id, agg] of rolloutAggregates) {
		const durable = durableCapture?.(id);
		const prior = cursor?.prior(id);
		if (prior) {
			const unlisted = { updated_at: null };
			cursor?.note(id, makeThreadFingerprint(unlisted, agg, prior, durable));
			continue;
		}
		emitRecord("sessions", buildRolloutOnlySessionRecord(id, agg, durable));
	}
}

interface EmitSessionsFromRowsArgs {
	coverage: LocalCollectionCoverage;
	cursor: CarryForwardCursor<ThreadFingerprint>;
	durableCapture: (id: string) => SessionCaptureState | undefined;
	emitRecord: (stream: string, data: RecordData) => void;
	/** What the saved positions counted in each session's files. */
	fileCounts: ReadonlyMap<string, ThreadFingerprint>;
	isSelected: (stream: string, record: RecordData) => boolean;
	/** Sessions whose body reference changed without any count moving. */
	forceReemit: ReadonlySet<string>;
	rolloutAggregates: Map<string, RolloutAggregate>;
	sendAll: boolean;
	threadsRows: Iterable<ThreadRow>;
}

function emitSessionsFromRows({
	coverage,
	threadsRows,
	rolloutAggregates,
	emitRecord,
	fileCounts,
	isSelected,
	cursor,
	durableCapture,
	forceReemit,
	sendAll,
}: EmitSessionsFromRowsArgs): void {
	for (const t of threadsRows) {
		const agg = rolloutAggregates.get(t.id);
		rolloutAggregates.delete(t.id);
		const prior = cursor.prior(t.id);
		// Listed for the first time: its file may have been read by earlier runs.
		const counts = prior ?? fileCounts.get(t.id);
		const durable = durableCapture(t.id);
		const record = buildThreadSessionRecord(t.id, t, agg, counts, durable);
		if (!isSelected("sessions", record)) continue;
		if (
			sendAll ||
			shouldReemitThreadSession(t, agg, prior, forceReemit.has(t.id))
		) {
			emitRecord("sessions", record);
		} else {
			coverage.unchanged("sessions", record);
		}
		cursor.note(t.id, makeThreadFingerprint(t, agg, counts, durable));
	}

	emitUnlistedSessions({
		rolloutAggregates,
		emitRecord,
		cursor,
		durableCapture,
	});
}

// ─── Rollout-file line processing ───────────────────────────────────────
// This wrapper still owns the JSONL iterator + the post-file
// rolloutAggregates write-back.

interface ParseRolloutFileArgs {
	/** Messages up to this line are already sent; count them, no more. */
	messagesSentThroughLine: number;
	/** Except those up to this line, which have to be sent under other keys. */
	resendThroughLine: number;
	/** And those that an earlier version stored empty; see
	 *  `RolloutFileCursor.messages_complete`. */
	resendEmptied: boolean;
	/** Send calls without an output under keys of their own; see
	 *  `RolloutFileCursor.rewritten`. */
	unansweredApart: boolean;
	/** By session, the lines whose shared keys a later file has used; see
	 *  `RolloutFileCursor.shared_lines`. */
	sharedLines: ReadonlyMap<string, number>;
	priorCursor: RolloutFileCursor | undefined;
	emitRecord: (stream: string, data: RecordData) => void;
	file: string;
	path: string;
	requested: Map<string, StreamScope>;
	rolloutAggregates: Map<string, RolloutAggregate>;
	/** Parser-state seed for an append tail (`undefined` for a full parse). */
	seed: RolloutParseSeed | undefined;
	/** Byte offset to start reading from. 0 for a full parse; the prior
	 *  committed offset for an append-only tail. */
	startOffset: number;
}

interface ParseRolloutFileResult {
	jsonlGaps: RolloutJsonlGap[];
	sourceLineCount: number;
	/** Byte offset past the last parsed or explicitly gapped complete line — the commit
	 *  boundary for this file's cursor. Equals `startOffset` when the suffix
	 *  contained no newline-terminated line. */
	committedOffset: number;
	firstTimestamp: string | null;
	forkedFromId: string | undefined;
	functionCallCount: number;
	lastTimestamp: string | null;
	lineCount: number;
	messageCount: number;
	openCalls: Record<string, OpenCall>;
	sessionId: string | null;
}

async function rolloutLineAt(
	path: string,
	offset: number,
): Promise<RolloutObject | undefined> {
	const onlyThisLine = {
		onGap: async () => {},
		progress: { committedOffset: offset, lineNumber: 0 },
	};
	for await (const { obj, lineOffset } of iterJsonlLinesFromOffset(
		path,
		offset,
		onlyThisLine,
	))
		return lineOffset === offset ? obj : undefined;
	return undefined;
}

/** Take up what an earlier run learned from the part of the file that this one
 *  does not read: what the session is, and the calls that had no output yet, so
 *  that an output added since still reaches its call. */
async function resumeRolloutState(
	path: string,
	state: RolloutParseState,
	openCalls: Record<string, OpenCall>,
	forkedFromId: string | undefined,
	callsRequested: boolean,
): Promise<void> {
	const header = await rolloutLineAt(path, 0);
	if (header?.type === "session_meta")
		state.sessionMeta = header.payload ?? null;
	if (forkedFromId)
		state.sessionMeta = { ...state.sessionMeta, forked_from_id: forkedFromId };
	for (const [callId, { id, offset }] of Object.entries(openCalls)) {
		const call = await rolloutLineAt(path, offset);
		if (call?.payload?.call_id !== callId) continue;
		state.lineOffset = offset;
		const ts = call.timestamp || null;
		if (callsRequested)
			registerFunctionCall(state, call.payload, ts, call.ordinal, id);
		const asked = askedQuestions(call.payload);
		if (asked) noteQuestions(state, call.payload, asked);
	}
}

async function parseRolloutFile(
	args: ParseRolloutFileArgs,
): Promise<ParseRolloutFileResult> {
	const state = makeRolloutParseState(args.seed);
	const identity = rolloutFilenameIdentity(args.file);
	state.continuationId = identity?.continuationId;
	state.messagesSentThroughLine = args.messagesSentThroughLine;
	state.resendThroughLine = args.resendThroughLine;
	state.resendEmptied = args.resendEmptied;
	state.sharedLines = args.sharedLines;
	if (args.priorCursor) {
		await resumeRolloutState(
			args.path,
			state,
			args.priorCursor.open_calls ?? {},
			args.priorCursor.forked_from_id,
			args.requested.has("function_calls"),
		);
	}
	const jsonlGaps = (args.priorCursor?.jsonl_gaps ?? []).filter(
		(gap) => gap.byte_offset < args.startOffset,
	);
	for (const gap of jsonlGaps) {
		await reportMalformedRolloutGap(args.requested, gap);
	}
	const progress: RolloutReadProgress = {
		committedOffset: args.startOffset,
		lineNumber: args.priorCursor?.source_line_count ?? 0,
	};
	// Legacy cursors count parsed objects, not physical lines. Count the bounded
	// prefix once on migration so blank lines cannot make gap locations lie.
	if (
		args.startOffset > 0 &&
		args.priorCursor?.source_line_count === undefined
	) {
		for await (const chunk of readRolloutChunks(
			args.path,
			0,
			args.startOffset - 1,
		)) {
			let newline = chunk.indexOf(0x0a);
			while (newline !== -1) {
				progress.lineNumber += 1;
				newline = chunk.indexOf(0x0a, newline + 1);
			}
		}
	}
	const deps: LineEmitDeps = {
		emitRecord: args.emitRecord,
		progress: (message: string): void => {
			emit({ type: "PROGRESS", message });
		},
		requested: args.requested,
	};
	for await (const { obj, lineOffset } of iterJsonlLinesFromOffset(
		args.path,
		args.startOffset,
		{
			progress,
			onGap: async (gap) => {
				jsonlGaps.push(gap);
				if (gap.reason !== "truncated_jsonl_tail") state.lineCount += 1;
				await reportMalformedRolloutGap(args.requested, gap);
			},
		},
	)) {
		// A damaged initial session_meta must not starve its remaining messages.
		// A valid metadata line still wins; only a preceding parse gap permits the
		// canonical rollout filename UUID to supply otherwise missing identity.
		// After such a gap, the header of another session is the one this file was
		// forked from.
		const isHeader = obj.type === "session_meta";
		if (
			state.sessionId === null &&
			(!isHeader || (identity && obj.payload?.id !== identity.sessionId)) &&
			jsonlGaps.some((gap) => gap.reason !== "truncated_jsonl_tail")
		)
			state.sessionId = identity?.sessionId ?? null;
		state.lineOffset = lineOffset;
		processRolloutLine({ obj, state, deps, file: args.file });
		await waitForEmitDrain();
	}
	flushPendingCalls(state, deps, args.unansweredApart);
	await waitForEmitDrain();
	if (state.sessionId) {
		args.rolloutAggregates.set(state.sessionId, {
			meta: state.sessionMeta || {},
			firstTs: state.firstTimestamp,
			lastTs: state.lastTimestamp,
			// Counts are cumulative: makeRolloutParseState seeded them from the
			// prior cursor on an append, so this is prior + delta, not suffix-only.
			messageCount: state.messageCount,
			functionCallCount: state.functionCallCount,
			rolloutPath: args.path,
		});
	}
	return {
		committedOffset: progress.committedOffset,
		sourceLineCount: progress.lineNumber,
		jsonlGaps,
		openCalls: Object.fromEntries(state.openCalls),
		forkedFromId: state.sessionMeta?.forked_from_id,
		sessionId: state.sessionId,
		lineCount: state.lineCount,
		messageCount: state.messageCount,
		functionCallCount: state.functionCallCount,
		firstTimestamp: state.firstTimestamp,
		lastTimestamp: state.lastTimestamp,
	};
}

// ─── Per-file append-safe decision ──────────────────────────────────────

export type RolloutAction =
	/** size+mtime match the cursor — nothing changed, skip the file. */
	| { kind: "skip" }
	/** No tracked cursor or legacy-mtime-only entry that changed — parse the
	 *  whole file from offset 0 and write a fresh cursor. */
	| { kind: "full" }
	/** Cursor present, file grew, prefix guard verified — tail the suffix from
	 *  the committed offset, seeding the parser to continue the sequence. */
	| { kind: "append"; startOffset: number; seed: RolloutParseSeed }
	/** Cursor present but file shrank / offset past EOF / prefix guard changed —
	 *  truncated or replaced, full reparse from offset 0 to avoid data loss. */
	| { kind: "unsafe_full" };

/**
 * Decide how to process one rollout file given its current stat and the prior
 * per-file cursor (if any). Pure + I/O-free over its inputs: the caller
 * supplies the recomputed prefix-guard hash (or null when the file is too
 * short / unreadable) so this stays unit-testable. `guardMatches` is only
 * consulted on the grow path — a verified prefix is required before tailing.
 */
export function decideRolloutAction(input: {
	cursor: RolloutFileCursor | undefined;
	guardMatches: boolean;
	mtimeMs: number;
	sizeBytes: number;
}): RolloutAction {
	const { cursor, sizeBytes, mtimeMs } = input;
	if (!cursor) {
		return { kind: "full" };
	}
	if (sizeBytes === cursor.size_bytes && mtimeMs === cursor.mtime_ms) {
		return { kind: "skip" };
	}
	// Anything that is not a clean forward-append over a verified prefix is
	// treated as truncation/replacement and reparsed in full — never tailed
	// from a stale offset, never silently skipped.
	if (
		sizeBytes < cursor.size_bytes ||
		cursor.offset_bytes > sizeBytes ||
		!input.guardMatches
	) {
		return { kind: "unsafe_full" };
	}
	if (sizeBytes > cursor.size_bytes) {
		return {
			kind: "append",
			startOffset: cursor.offset_bytes,
			seed: {
				sessionId: cursor.session_id,
				lineCount: cursor.line_count,
				messageCount: cursor.message_count,
				functionCallCount: cursor.function_call_count,
				firstTimestamp: cursor.first_ts,
				lastTimestamp: cursor.last_ts,
			},
		};
	}
	// Same size, different mtime, prefix intact: a touch with no new data.
	//
	// Unreachable from the production caller, which only recomputes the prefix
	// guard when the file GREW (`resolveRolloutAction`); a same-size file
	// therefore arrives with `guardMatches: false` and resolves to `unsafe_full`
	// above, reparsing in full. Kept because the guard is an input, not a fact
	// this function can establish: a caller that has verified the prefix by
	// other means gets the cheaper answer, and the unit test above pins that
	// contract. Do not read this branch as a description of what a touch does
	// in production — there, a touch reparses.
	return { kind: "skip" };
}

/** One rollout root to scan. `label` identifies it in progress/log messages
 *  only — it plays no role in cursor identity or record emission. */
interface RolloutRoot {
	baseDir: string;
	label: "sessions" | "archived_sessions" | "sessions_archive";
}

interface ScanRolloutsArgs {
	/** See `DEFAULT_MAX_RECORDS_PER_RUN`. */
	maxRecordsPerRun?: number;
	/** Messages and tool calls sent so far in this scan. */
	recordsSent: () => number;
	/** Paths in `sourceGaps` from earlier runs, by cursor key: a file can fail at
	 *  one path and then be archived or compressed to another. */
	priorGapPaths: ReadonlyMap<string, string[]>;
	sourceGaps: Record<string, RolloutSourceGap>;
	activeQuietMs: number;
	captureFile?: RolloutBodyCapture;
	captureContext?: ArtifactCaptureContext | null;
	/** Bodies still owed, kept off the committed cursor so they retry. */
	captureLedger?: CodexArtifactLedger | null;
	emitRecord: (stream: string, data: RecordData) => void;
	/** See `ParseRolloutFileArgs`. */
	sharedLines: ReadonlyMap<string, number>;
	fileCursors: Record<string, RolloutFileCursor>;
	fileMtimes: Record<string, number>;
	newFileCursors: Record<string, RolloutFileCursor>;
	newMtimes: Record<string, number>;
	requested: Map<string, StreamScope>;
	roots: readonly RolloutRoot[];
	rolloutAggregates: Map<string, RolloutAggregate>;
	scanStartedAtMs: number;
	/** Cursor keys (UUID, or path for a malformed filename) already processed
	 *  THIS scan — guards the mid-move race where the same rollout file is
	 *  briefly visible under both roots in one pass. Owned by the caller so it
	 *  spans every root's walk, not just one. */
	seenCursorKeysThisScan: Set<string>;
	scope?: EnumerationScope | null;
}

interface ScanRolloutsResult {
	deferredFiles?: number;
	functionCallsEmitted: number;
	functionCallsExamined: number;
	messagesEmitted: number;
	messagesExamined: number;
	parsedFiles: number;
	scanOutcome: "complete" | "unreadable" | "parse_error";
}

/** Report that the sessions folder is unreadable and return the empty scan result. */
async function reportMissingSessionsBase(
	scanOutcomeOnBaseError: "unreadable" | null,
): Promise<ScanRolloutsResult> {
	connectorDiagnostic("codex", "sessions_dir_unreadable", {
		scan_outcome: scanOutcomeOnBaseError ?? "missing",
	});
	emit({
		type: "PROGRESS",
		message: "Codex sessions folder not found or not readable",
	});
	await waitForEmitDrain();
	// If we caught an error, it's unreadable; if not, ENOENT = complete
	return {
		parsedFiles: 0,
		messagesEmitted: 0,
		messagesExamined: 0,
		functionCallsEmitted: 0,
		functionCallsExamined: 0,
		scanOutcome: scanOutcomeOnBaseError || "complete",
	};
}

/** The examined-record counts a rollout file's carried-forward cursor vouches for. */
function examinedCountsFromCursor(cursor: RolloutFileCursor | undefined): {
	functionCalls: number;
	messages: number;
} {
	return {
		functionCalls: cursor?.function_call_count ?? 0,
		messages: cursor?.message_count ?? 0,
	};
}

/**
 * Build (or rebuild) a rich cursor after a parse, hashing the committed prefix.
 *
 * Active-append safety: the file may grow while we parse it (Codex is actively
 * appending to the same long-lived rollout). The cursor MUST record a
 * `size_bytes` consistent with the bytes it actually vouches for, so we set
 * `size_bytes = offset_bytes = committedOffset` — the byte boundary the parse
 * actually reached — NOT the (possibly larger) on-disk size. Recording the live
 * size would let the next run see `size === cursor.size_bytes` for a file that
 * still has an uncommitted tail and SKIP it, losing the tail. With
 * `size_bytes == committedOffset`, any real growth makes the next run observe
 * `sizeBytes > cursor.size_bytes` and tail exactly the uncommitted+new suffix.
 *
 * `mtime_ms` is taken from a POST-parse re-stat (the pre-parse mtime is stale if
 * the file was appended to during the parse). A stale mtime would only cost a
 * spurious guard recomputation next run (which resolves to skip), never data
 * loss — but re-stat keeps the cursor honest. The guard hashes the committed
 * prefix, which is immutable on an append-only file, so it is stable across the
 * mid-parse growth.
 */
async function buildFileCursorAfterParse(
	path: string,
	result: ParseRolloutFileResult,
): Promise<RolloutFileCursor> {
	const guardBytes = Math.min(result.committedOffset, GUARD_PREFIX_BYTES);
	const head = await hashFileRange(path, 0, guardBytes);
	const tail = await hashFileTail(path, result.committedOffset);
	if (head === null || tail === null)
		throw new RolloutSourceError(
			path,
			new Error("Rollout prefix shortened during parsing"),
		);
	// Re-stat AFTER parsing; a source race must keep the old retry boundary.
	let mtimeMs = 0;
	try {
		({ mtimeMs } = statSync(path));
	} catch (error) {
		throw new RolloutSourceError(path, error);
	}
	return {
		mtime_ms: mtimeMs,
		source_line_count: result.sourceLineCount,
		jsonl_gaps: result.jsonlGaps,
		...(Object.keys(result.openCalls).length > 0
			? { open_calls: result.openCalls }
			: {}),
		...(result.forkedFromId ? { forked_from_id: result.forkedFromId } : {}),
		// Invariant: size_bytes == offset_bytes. The cursor vouches for exactly the
		// committed prefix; everything past it is re-read on a later run.
		size_bytes: result.committedOffset,
		offset_bytes: result.committedOffset,
		line_count: result.lineCount,
		head_sha256: head,
		guard_bytes: guardBytes,
		tail_sha256: tail,
		session_id: result.sessionId,
		message_count: result.messageCount,
		function_call_count: result.functionCallCount,
		first_ts: result.firstTimestamp,
		last_ts: result.lastTimestamp,
	};
}

/**
 * How many bytes of plain content a rollout holds, the unit every cursor size
 * and offset uses. A compressed file has to be read through to know that, so a
 * file unchanged since its cursor last measured it is answered from the cursor.
 */
async function plainRolloutSize(
	path: string,
	st: Stats,
	cursor: RolloutFileCursor | undefined,
): Promise<number> {
	if (!isCompressedRolloutFile(path)) return st.size;
	if (cursor?.compressed_bytes === st.size && cursor.mtime_ms === st.mtimeMs) {
		return cursor.size_bytes;
	}
	let size = 0;
	for await (const chunk of readRolloutChunks(path, 0)) size += chunk.length;
	return size;
}

/** Resolve the append-safe action for one file: recompute the prefix guard
 *  only when there is a cursor and the file grew (the only path that tails). */
async function resolveRolloutAction(
	path: string,
	st: Stats,
	cursor: RolloutFileCursor | undefined,
): Promise<RolloutAction> {
	if (!cursor) return { kind: "full" };
	const sizeBytes = await plainRolloutSize(path, st, cursor);
	let guardMatches = false;
	if (sizeBytes > cursor.size_bytes && cursor.offset_bytes <= sizeBytes) {
		guardMatches =
			(await hashFileRange(path, 0, cursor.guard_bytes)) ===
				cursor.head_sha256 &&
			(cursor.tail_sha256 === undefined ||
				(await hashFileTail(path, cursor.offset_bytes)) === cursor.tail_sha256);
	}
	return decideRolloutAction({
		cursor,
		sizeBytes,
		mtimeMs: st.mtimeMs,
		guardMatches,
	});
}

function isWholeStreamRequested(
	requested: ReadonlyMap<string, StreamScope>,
	stream: string,
): boolean {
	const scope = requested.get(stream);
	return scope !== undefined && !scope.resources?.length;
}

/** The lines of this file whose old keys other files of its session used too;
 *  see `RolloutFileCursor.shared_lines`. */
function sharedLinesOf(
	file: string,
	cursor: RolloutFileCursor | undefined,
	bySession: ReadonlyMap<string, number>,
): number {
	const identity = rolloutFilenameIdentity(file);
	if (identity?.continuationId)
		// An older position gives today's length. If the file was longer once, its
		// messages are still stored under the first file's keys, also after 0.3.29
		// or 0.3.30 moved what was left of it: count all lines.
		return cursor ? (cursor.shared_lines ?? Number.MAX_SAFE_INTEGER) : 0;
	const sessionId = cursor?.session_id ?? identity?.sessionId ?? "";
	return Math.max(bySession.get(sessionId) ?? 0, cursor?.shared_lines ?? 0);
}

/** For each session, how far its files shared keys, from the saved positions. */
function sharedLinesBySession(
	cursors: Record<string, RolloutFileCursor>,
	knownPaths: Iterable<string>,
): Map<string, number> {
	const files = new Map(
		[...knownPaths].map((path) => {
			const file = basename(path);
			return [cursorKeyForEntry({ file, path }), file];
		}),
	);
	const bySession = new Map<string, number>();
	// A later file that disappeared leaves only its path, which does not tell how
	// many lines it shared. Take all, unless the first file was settled before.
	for (const [key, file] of files) {
		const { continuationId, sessionId } = rolloutFilenameIdentity(file) ?? {};
		if (!(continuationId && sessionId) || cursors[key]) continue;
		if (cursors[sessionId]?.shared_lines === undefined)
			bySession.set(sessionId, Number.MAX_SAFE_INTEGER);
	}
	for (const [key, cursor] of Object.entries(cursors)) {
		const file = files.get(key) ?? "";
		// A file that is empty for now has only its name to tell the session.
		const id = cursor.session_id ?? rolloutFilenameIdentity(file)?.sessionId;
		if (!id) continue;
		const shared = sharedLinesOf(file, cursor, bySession);
		bySession.set(id, Math.max(shared, bySession.get(id) ?? 0));
	}
	return bySession;
}

async function processRolloutEntry(
	entry: {
		path: string;
		year: string;
		month: string;
		day: string;
		file: string;
	},
	args: ScanRolloutsArgs,
	rolloutOrdinal: number,
): Promise<
	"missing" | "parsed" | "skipped" | "duplicate" | "deferred" | "postponed"
> {
	let st: Stats;
	try {
		st = statSync(entry.path);
	} catch (error) {
		throw new RolloutSourceError(entry.path, error);
	}
	const mtime = st.mtimeMs;
	const cursorKey = cursorKeyForEntry(entry);

	// Mid-move race guard: the archival policy one-way-moves a file from
	// sessions/ to sessions-archive/ (see ARCHIVAL-CONTRACT.md). A scan that
	// lands mid-`mv` (rare, but the walk over two roots is not atomic) can see
	// the SAME session UUID under both roots in one pass — e.g. a `cp`-then-
	// `rm` style move briefly leaves both copies on disk, or a directory
	// listing race yields stale entries. Once this scan has already processed
	// a UUID (from whichever root it was walked first), a second sighting in
	// the same pass is the identical file re-appearing under its other root:
	// skip it outright rather than re-parsing or re-emitting. This is
	// never a "the file disappeared, therefore deleted" inference — it is the
	// same content encountered twice in one walk, using the same identity the
	// per-run cursor already trusts.
	//
	// This is distinct from a plain "skipped" (the legacy mtime fast path, or
	// an unchanged-file skip below): those carry a cursor whose examined counts
	// have NOT yet been added to this scan's totals, so the caller adds them.
	// A "duplicate" sighting's cursor was already counted at first sighting —
	// counting it again would double `messagesExamined`/`functionCallsExamined`
	// for a file that was only actually examined once.
	if (args.seenCursorKeysThisScan.has(cursorKey)) {
		return "duplicate";
	}
	args.seenCursorKeysThisScan.add(cursorKey);

	const cursor = args.fileCursors[cursorKey];
	const gapPaths = args.priorGapPaths.get(cursorKey) ?? [];
	// Stored once this run has read the file as far as it can, never on a
	// deferral: the same compressed bytes give the same result, so the next run
	// can trust the cursor without unpacking them.
	const measured = {
		compressed_bytes: isCompressedRolloutFile(entry.file) ? st.size : undefined,
	};

	// Legacy fast path: no rich cursor yet, but the legacy mtime matches — the
	// previously-emitted records stay valid. Carry the (absent) cursor forward.
	// This map stays PATH-keyed (its pre-existing semantics): a relocated file
	// has a new path, so it never spuriously hits this fast path — it falls
	// through to resolveRolloutAction, which is keyed by the stable UUID.
	//
	// A capture-enabled run may NOT take it. The path predates capture and
	// returns before any of it: a history carrying only `file_mtimes` entries
	// (enrollment, or a connector-version upgrade) has no rich cursor to hold a
	// `captured_sha256`, so an unchanged file would match the legacy mtime and
	// return here on EVERY run — never capturing, never writing the richer
	// marker, never even recording an obligation. Falling through costs one
	// reparse per legacy entry, after which the rich cursor exists and the
	// ordinary skip path takes over; a failed capture leaves no marker, so the
	// retry obligation is the same one every other path carries. When capture is
	// not configured there is nothing to gain by reparsing, so the old behaviour
	// stands unchanged.
	const legacyEntryNeedsCapture =
		args.captureLedger?.enabled === true && !cursor;
	const messagesRequested = isWholeStreamRequested(args.requested, "messages");
	const shared = sharedLinesOf(entry.file, cursor, args.sharedLines);
	// Nor may a file whose messages another file of its session may have replaced,
	// or whose tool calls are wanted: only a rich cursor tells they were read right.
	const messagesUnsettled =
		messagesRequested &&
		(shared > 0 || rolloutFilenameIdentity(entry.file)?.continuationId);
	const callsRequested = isWholeStreamRequested(
		args.requested,
		"function_calls",
	);
	const messagePlan = messagesRequested
		? planRead(cursor, args.requested.get("messages")?.time_range?.since)
		: undefined;
	const callPlan = callsRequested
		? planRead(
				cursor
					? cursor.calls_read_since === undefined
						? {}
						: { read_since: cursor.calls_read_since }
					: undefined,
				args.requested.get("function_calls")?.time_range?.since,
			)
		: undefined;
	const dateReplay = Boolean(messagePlan?.readAgain || callPlan?.readAgain);
	if (
		!cursor &&
		!legacyEntryNeedsCapture &&
		!messagesUnsettled &&
		!callsRequested &&
		gapPaths.length === 0 &&
		args.fileMtimes[entry.path] === mtime
	) {
		args.newMtimes[entry.path] = mtime;
		return "skipped";
	}

	let action = await resolveRolloutAction(entry.path, st, cursor);
	if (gapPaths.length > 0 && action.kind === "skip") action = { kind: "full" };
	// Earlier versions got some tool calls wrong, stored some messages empty, and
	// mixed up the messages of a session's files. Read such a file once more,
	// without sending again the messages that are right.
	const callsComplete = !cursor || cursor.calls_complete === 2;
	const messagesComplete = !cursor || cursor.messages_complete === true;
	const resendEmptied = messagesRequested && !messagesComplete;
	const resendThroughLine =
		cursor && messagesRequested && shared > (cursor.shared_lines ?? 0)
			? shared
			: 0;
	let messagesSentThroughLine = 0;
	if (
		cursor &&
		((callsRequested && !callsComplete) ||
			resendEmptied ||
			resendThroughLine > 0 ||
			dateReplay)
	) {
		if (!dateReplay && (action.kind === "skip" || action.kind === "append"))
			messagesSentThroughLine = cursor.line_count;
		if (action.kind !== "unsafe_full") action = { kind: "full" };
	}
	if (action.kind === "skip") {
		if (cursor?.sessions_unread && args.requested.has("sessions")) {
			await noteUnreadSession(args, entry.path, cursor);
			if (isWholeStreamRequested(args.requested, "sessions"))
				delete cursor.sessions_unread;
		}
		// An unchanged file is normally settled work. It is NOT settled when its
		// body is still owed: the prior run parsed the lines but did not durably
		// hold the bytes, so skipping on the offset alone would bury the retry
		// behind a cursor that only a source append could lift. Capturing here —
		// WITHOUT reparsing, since no new lines exist — is also what backfills
		// files whose cursors predate capture being configured.
		if (
			args.captureLedger?.enabled &&
			!args.captureLedger.isSettled(cursorKey, cursor?.captured_sha256)
		) {
			const captured = await captureRolloutBody(
				args,
				entry.path,
				cursorKey,
				undefined,
				{ size: st.size, mtimeMs: st.mtimeMs },
			);
			if (cursor) {
				args.newFileCursors[cursorKey] = {
					...cursor,
					...measured,
					...(captured !== undefined ? { captured_sha256: captured } : {}),
				};
				args.newMtimes[entry.path] = mtime;
				// No reparse happened, so no aggregate carries this outcome. Record
				// the backfill so the run still owes the session record its body
				// reference; without this the digest reaches only the cursor and the
				// stored row keeps saying nothing about the bytes now held.
				if (captured !== undefined) {
					args.captureLedger.noteBackfilled(cursorKey);
				}
				return "skipped";
			}
		}
		if (cursor) args.newFileCursors[cursorKey] = { ...cursor, ...measured };
		args.newMtimes[entry.path] = mtime;
		return "skipped";
	}

	if (
		args.recordsSent() >= (args.maxRecordsPerRun ?? DEFAULT_MAX_RECORDS_PER_RUN)
	) {
		// As below: keep the prior cursor and leave the mtime unstamped.
		if (cursor) args.newFileCursors[cursorKey] = cursor;
		return "postponed";
	}

	if (
		shouldDeferActiveRolloutFile({
			mtimeMs: mtime,
			nowMs: args.scanStartedAtMs,
			quietMs: args.activeQuietMs,
		})
	) {
		connectorDiagnostic("codex", "rollout_deferred", {
			backpressure: "active_rollout_deferred",
			item: rolloutOrdinal,
		});
		emit({
			type: "PROGRESS",
			message:
				"Skipping a Codex session that is still being written; it will be read next run",
		});
		await waitForEmitDrain();
		// Defer: the file is being actively written, so it must be reconsidered
		// next run once it goes quiet. Carry a prior RICH cursor forward (preserves
		// its committed offset) but do NOT write a fresh `newMtimes` entry: the
		// legacy fast path skips a file when `!cursor && fileMtimes[path] === mtime`,
		// so stamping the mtime of a deferred-but-unparsed new file would skip it
		// forever (silent data loss). For a file with a prior rich cursor the
		// newMtimes stamp is harmless (the fast path is gated on `!cursor`), but we
		// still avoid stamping it so the deferral is a pure no-op on this run's
		// record emission.
		if (cursor) {
			args.newFileCursors[cursorKey] = cursor;
		}
		return "deferred";
	}

	const isAppend = action.kind === "append";
	const rewritten =
		action.kind === "unsafe_full" ||
		cursor?.rewritten === true ||
		(!cursor && args.fileMtimes[entry.path] !== undefined);
	connectorDiagnostic("codex", "rollout_parse_started", {
		file_size_mb: (st.size / 1024 / 1024).toFixed(1),
		item: rolloutOrdinal,
		mode: isAppend ? "append" : "full",
	});
	emit({
		type: "PROGRESS",
		message: `Reading Codex session ${rolloutOrdinal}`,
	});
	await waitForEmitDrain();

	const result = await parseRolloutFile({
		messagesSentThroughLine,
		resendThroughLine,
		resendEmptied,
		unansweredApart: rewritten,
		sharedLines: args.sharedLines,
		priorCursor: isAppend ? cursor : undefined,
		path: entry.path,
		file: entry.file,
		requested: args.requested,
		emitRecord: args.emitRecord,
		rolloutAggregates: args.rolloutAggregates,
		startOffset: action.kind === "append" ? action.startOffset : 0,
		seed: action.kind === "append" ? action.seed : undefined,
	});

	const builtCursor = await buildFileCursorAfterParse(entry.path, result);
	// Capture the whole file after parsing. It may still include an uncommitted
	// tail; the cursor only advertises this digest if it proves the committed
	// prefix, so missing or mismatched proof can retry on the next run.
	const captured = await captureRolloutBody(
		args,
		entry.path,
		cursorKey,
		result.sessionId,
		{ size: builtCursor.offset_bytes, mtimeMs: builtCursor.mtime_ms },
	);
	// `captured_sha256` is the digest of the file's bytes up to `size_bytes`. The
	// prior one stays only if that is still true: `captureProof` hashes the bytes
	// this run committed and drops a digest that does not match, so appended or
	// rewritten bytes are never taken as held. A new modification time or a
	// compressed form does not change the bytes and keeps the digest.
	const marker = args.captureLedger?.capturedMarker(
		cursorKey,
		captured ?? cursor?.captured_sha256,
	);
	const neverSent =
		!cursor &&
		gapPaths.length === 0 &&
		args.fileMtimes[entry.path] === undefined;
	const isLaterFile = rolloutFilenameIdentity(entry.file)?.continuationId;
	let sharedLines = messagesRequested ? shared : cursor?.shared_lines;
	if (isLaterFile && !cursor) {
		if (neverSent) sharedLines = 0;
		else if (messagesRequested) sharedLines = Number.MAX_SAFE_INTEGER;
	}
	const oldKeys: "kept" | "moved" | undefined =
		isLaterFile && sharedLines !== undefined
			? "moved"
			: (cursor?.old_keys ?? (rewritten ? "kept" : undefined));
	// Also beside a line that could not be read: `jsonl_gaps` asks for that one.
	// A run of a few chosen records leaves the others of the lines it passed
	// unsent: without a note the next whole run reads the file again.
	const noteOf = (
		stream: string,
		plan: { finished: { read_since: string | null } } | undefined,
		before: string | null | undefined,
	) =>
		plan
			? plan.finished.read_since
			: args.requested.has(stream)
				? undefined
				: before;
	const readSince = noteOf("messages", messagePlan, cursor?.read_since);
	const callsReadSince = noteOf(
		"function_calls",
		callPlan,
		cursor?.calls_read_since,
	);
	args.newFileCursors[cursorKey] = {
		...builtCursor,
		...(readSince === undefined ? {} : { read_since: readSince }),
		...(callsReadSince === undefined ? {} : { calls_read_since: callsReadSince }),
		...(callsRequested && (!isAppend || callsComplete)
			? { calls_complete: 2 as const }
			: {}),
		...(messagesRequested && (!isAppend || messagesComplete)
			? { messages_complete: true as const }
			: {}),
		...(sharedLines === undefined ? {} : { shared_lines: sharedLines }),
		...(rewritten ? { rewritten } : {}),
		...(isWholeStreamRequested(args.requested, "sessions")
			? {}
			: { sessions_unread: true }),
		...(oldKeys ? { old_keys: oldKeys } : {}),
		...measured,
		...(await captureProof(entry.path, builtCursor.size_bytes, marker)),
	};
	args.newMtimes[entry.path] = mtime;
	for (const path of gapPaths) delete args.sourceGaps[path];
	return "parsed";
}

/** The session of a file that need not be read again, from what was saved of
 *  it and its first line. No message or tool call is read. */
async function noteUnreadSession(
	args: ScanRolloutsArgs,
	path: string,
	cursor: RolloutFileCursor,
): Promise<void> {
	if (!cursor.session_id) return;
	const header = await rolloutLineAt(path, 0);
	const meta = header?.type === "session_meta" ? (header.payload ?? {}) : {};
	args.rolloutAggregates.set(cursor.session_id, {
		meta: cursor.forked_from_id
			? { ...meta, forked_from_id: cursor.forked_from_id }
			: meta,
		firstTs: cursor.first_ts,
		lastTs: cursor.last_ts,
		// `addUpSessionFiles` totals the files of the session.
		messageCount: cursor.message_count,
		functionCallCount: cursor.function_call_count,
		rolloutPath: path,
	});
}

/** Each parse reports one file. Give a session the total of all its files,
 *  including those this run did not have to read. */
function addUpSessionFiles(args: ScanRolloutsArgs): void {
	const counted = new Set<string>();
	for (const cursor of Object.values(args.newFileCursors)) {
		const id = cursor.session_id;
		const total = id ? args.rolloutAggregates.get(id) : undefined;
		if (!id || !total) continue;
		if (!counted.has(id)) {
			counted.add(id);
			total.messageCount = 0;
			total.functionCallCount = 0;
		}
		total.messageCount += cursor.message_count;
		total.functionCallCount += cursor.function_call_count;
		extendTimestampRange(total, cursor.first_ts);
		extendTimestampRange(total, cursor.last_ts);
	}
}

function countsBySession(
	cursors: Record<string, RolloutFileCursor>,
): Map<string, ThreadFingerprint> {
	const bySession = new Map<string, ThreadFingerprint>();
	for (const cursor of Object.values(cursors)) {
		if (!cursor.session_id) continue;
		const sum = bySession.get(cursor.session_id);
		bySession.set(cursor.session_id, {
			updated_at: null,
			message_count: (sum?.message_count ?? 0) + cursor.message_count,
			function_call_count:
				(sum?.function_call_count ?? 0) + cursor.function_call_count,
		});
	}
	return bySession;
}

/**
 * Capture one rollout file's complete bytes, recording the outcome on the
 * ledger so an unheld body is retried rather than buried under a cursor.
 *
 * Returns the digest when the bytes are durably held, undefined otherwise.
 * Failures are reported, never thrown: one unreadable rollout must not abort a
 * whole scan, and the ledger keeps the obligation visible.
 */
function fileStillAtRolloutBoundary(
	path: string,
	boundary: { size: number; mtimeMs: number },
): boolean {
	try {
		const current = statSync(path);
		return (
			current.size === boundary.size && current.mtimeMs === boundary.mtimeMs
		);
	} catch {
		return false;
	}
}

async function captureRolloutBody(
	args: ScanRolloutsArgs,
	path: string,
	cursorKey: string,
	sessionId: string | null | undefined,
	boundary: { size: number; mtimeMs: number },
): Promise<string | undefined> {
	if (!args.captureLedger?.enabled) return undefined;
	// A stored body is the plain JSONL, so a compressed file is never one. The
	// session record says so; see `durableCaptureLookup`.
	if (isCompressedRolloutFile(path)) return undefined;
	if (!fileStillAtRolloutBoundary(path, boundary)) return undefined;
	const result = await (args.captureFile ?? captureFileArtifact)({
		context: args.captureContext ?? null,
		mimeType: ROLLOUT_MIME_TYPE,
		path,
		recordKey: cursorKey,
		stream: "sessions",
	});
	// A writer could append while capture streamed the path. Never settle the
	// ledger or publish a session digest for an observation that changed.
	if (!fileStillAtRolloutBoundary(path, boundary)) return undefined;
	args.captureLedger.record(cursorKey, result.status, result.sha256);
	// Surface the outcome on the session record. The aggregate is written during
	// the parse, which runs before capture, so this is the point at which the
	// answer exists.
	const aggregate = sessionId
		? args.rolloutAggregates.get(sessionId)
		: undefined;
	if (aggregate) {
		aggregate.artifactCapture = result.status;
		aggregate.artifactSha256 = result.sha256;
	}
	return result.status === "captured" && result.sha256
		? result.sha256
		: undefined;
}

/** Whether a root directory exists, distinguishing ENOENT from a real I/O
 *  error the same way `listIfExists` does. */
async function rootExists(
	baseDir: string,
	onDirectoryError: RolloutDirectoryErrorHandler,
	onSymlink: RolloutSymlinkHandler,
): Promise<{ exists: boolean; unreadable: boolean }> {
	try {
		return {
			exists: (await listIfExists(baseDir, undefined, onSymlink)) !== null,
			unreadable: false,
		};
	} catch (error) {
		if (!(error instanceof RolloutSourceError)) throw error;
		await onDirectoryError(error);
		return { exists: false, unreadable: true };
	}
}

/**
 * Scan every rollout root (`sessions/`, `archived_sessions/` and
 * `sessions-archive/`, see ARCHIVAL-CONTRACT.md) and merge their results into
 * one logical scan.
 *
 * Root existence is evaluated independently: a host that has never had
 * anything archived yet (sessions-archive/ absent) is normal, not an error —
 * only when EVERY root is absent does this report the legacy
 * `sessions_dir_readable=false` outcome. A single unreadable (not merely
 * absent) root still marks the overall scan `unreadable`, since that root's
 * content genuinely could not be examined.
 *
 * Cross-root de-duplication is `processRolloutEntry`'s job (via
 * `seenCursorKeysThisScan`, keyed by the UUID `cursorKeyForEntry` derives from
 * each entry's filename) — this function just walks every existing root in
 * turn and folds the counts together.
 */
export async function scanRollouts(
	input: Omit<
		ScanRolloutsArgs,
		"priorGapPaths" | "recordsSent" | "sharedLines"
	>,
): Promise<ScanRolloutsResult> {
	const priorGapPaths = new Map<string, string[]>();
	for (const path of Object.keys(input.sourceGaps)) {
		const key = cursorKeyForEntry({ path, file: basename(path) });
		priorGapPaths.set(key, [...(priorGapPaths.get(key) ?? []), path]);
	}
	let messagesEmitted = 0;
	let functionCallsEmitted = 0;
	const priorPaths = new Set([
		...Object.keys(input.fileMtimes),
		...Object.keys(input.sourceGaps),
		...Object.entries(input.fileCursors).flatMap(([key, cursor]) => [
			...(isAbsolute(key) ? [key] : []),
			...(cursor.jsonl_gaps ?? []).map((gap) => gap.path),
		]),
	]);
	const args: ScanRolloutsArgs = {
		...input,
		priorGapPaths,
		recordsSent: () => messagesEmitted + functionCallsEmitted,
		sharedLines: sharedLinesBySession(input.fileCursors, priorPaths),
	};
	const reportedCursorKeys = new Set<string>();
	const keyForPath = (path: string) =>
		cursorKeyForEntry({ path, file: basename(path) });
	const locatedKeys = new Set([...priorPaths].map(keyForPath));
	// Disappearance does not repair a declared line gap. Keep its evidence until
	// a successful scan of that file replaces it, including when all roots vanish.
	// A start date or a choice of folders leaves files out that a later scan can
	// include again, and only their positions tell what is still to be repaired.
	const bounded = scopeBoundsEnumeration(args.scope);
	for (const [key, cursor] of Object.entries(args.fileCursors)) {
		if (bounded || (cursor.jsonl_gaps?.length ?? 0) > 0)
			args.newFileCursors[key] = cursor;
	}
	let directoryFailed = false;
	const retainUnavailable = (unavailablePath: string) => {
		directoryFailed = true;
		for (const path of priorPaths) {
			if (path !== unavailablePath && !path.startsWith(unavailablePath + sep))
				continue;
			const key = keyForPath(path);
			const prior = args.fileCursors[key];
			if (prior && !args.newFileCursors[key]) args.newFileCursors[key] = prior;
		}
		// Older UUID-only cursors can lack every path hint. An unreadable subtree
		// cannot establish their absence, so preserve those boundaries conservatively.
		for (const [key, cursor] of Object.entries(args.fileCursors)) {
			if (!locatedKeys.has(key) && !args.newFileCursors[key])
				args.newFileCursors[key] = cursor;
		}
	};
	const onDirectoryError: RolloutDirectoryErrorHandler = async (error) => {
		retainUnavailable(error.path);
		await reportRolloutSourceGap(args.requested, buildRolloutSourceGap(error));
	};
	const skippedSymlinks = new Set<string>();
	const onSymlink: RolloutSymlinkHandler = async (path) => {
		if (!shouldDescendIntoDirectory(path, args.scope)) return;
		if (skippedSymlinks.has(path)) return;
		skippedSymlinks.add(path);
		retainUnavailable(path);
		let target: string;
		try {
			target = await readlink(path);
		} catch (error) {
			await onDirectoryError(new RolloutSourceError(path, error));
			return;
		}
		for (const stream of ["sessions", "messages", "function_calls"] as const) {
			if (args.requested.has(stream))
				emit({
					type: "SKIP_RESULT",
					stream,
					reason: "symlink_skipped",
					message: "Codex skipped a symbolic link without reading its target",
					diagnostics: { path, target_path: resolve(dirname(path), target) },
				});
		}
		await waitForEmitDrain();
	};
	const reportRetainedGaps = async () => {
		for (const [key, cursor] of Object.entries(args.newFileCursors)) {
			if (reportedCursorKeys.has(key)) continue;
			for (const gap of cursor.jsonl_gaps ?? [])
				await reportMalformedRolloutGap(args.requested, gap);
		}
	};
	// Sequential, not Promise.all: `args.roots` is a short, fixed list (the
	// primary root and the two archive roots), and each check is a single cheap
	// listIfExists(). No ordering or parallelism benefit is worth the added
	// concurrency surface.
	const rootChecks: Array<{
		exists: boolean;
		root: RolloutRoot;
		unreadable: boolean;
	}> = [];
	for (const root of args.roots) {
		rootChecks.push({
			root,
			...(await rootExists(root.baseDir, onDirectoryError, onSymlink)),
		});
	}
	const existingRoots = rootChecks.filter((r) => r.exists).map((r) => r.root);
	const anyUnreadable = rootChecks.some((r) => r.unreadable);

	if (existingRoots.length === 0) {
		await reportRetainedGaps();
		for (const gap of Object.values(args.sourceGaps)) {
			await reportRolloutSourceGap(args.requested, gap);
		}
		return await reportMissingSessionsBase(
			anyUnreadable ||
				directoryFailed ||
				Object.keys(args.sourceGaps).length > 0 ||
				Object.values(args.newFileCursors).some(
					(cursor) => (cursor.jsonl_gaps?.length ?? 0) > 0,
				)
				? "unreadable"
				: null,
		);
	}

	// Local wrapper to track emissions without mutating args
	const originalEmit = args.emitRecord;
	const countingEmit = (stream: string, data: RecordData): void => {
		if (stream === "messages") {
			messagesEmitted += 1;
		}
		if (stream === "function_calls") {
			functionCallsEmitted += 1;
		}
		originalEmit(stream, data);
	};

	const settled = new Map<string, { file: string; path: string }>();
	let totalRollouts = 0;
	let parsedRollouts = 0;
	let deferredFiles = 0;
	let postponedFiles = 0;
	let scanOutcome: "complete" | "unreadable" | "parse_error" = anyUnreadable
		? "unreadable"
		: "complete";
	let messagesExamined = 0;
	let functionCallsExamined = 0;

	for (const root of existingRoots) {
		try {
			for await (const entry of walkRollouts(
				root.baseDir,
				args.scope,
				onDirectoryError,
				onSymlink,
			)) {
				if (!isPathWithinSourceRoots(entry.path, args.scope)) {
					continue;
				}
				totalRollouts += 1;
				try {
					const result = await processRolloutEntry(
						entry,
						{ ...args, emitRecord: countingEmit },
						totalRollouts,
					);
					if (result === "deferred") deferredFiles += 1;
					if (result === "postponed") postponedFiles += 1;
					if (result === "parsed") {
						parsedRollouts += 1;
					}
					if (result === "parsed" || result === "skipped")
						settled.set(cursorKeyForEntry(entry), entry);
					// A "parsed" file was just examined; a "skipped" file may still carry
					// examined counts forward from a prior run's cursor — either way, the
					// cursor at this key (fresh or carried-forward) is the source of truth.
					// A "duplicate" (mid-move-race second sighting of the same UUID this
					// scan) contributes nothing: its cursor was already counted at first
					// sighting, so adding it again would double-count the file.
					if (
						result === "parsed" ||
						result === "skipped" ||
						result === "deferred" ||
						result === "postponed"
					) {
						const gaps =
							args.newFileCursors[cursorKeyForEntry(entry)]?.jsonl_gaps ?? [];
						if (gaps.length > 0) {
							scanOutcome = "parse_error";
							if (result !== "parsed") {
								for (const gap of gaps)
									await reportMalformedRolloutGap(args.requested, gap);
							}
						}
						const counts = examinedCountsFromCursor(
							args.newFileCursors[cursorKeyForEntry(entry)],
						);
						messagesExamined += counts.messages;
						functionCallsExamined += counts.functionCalls;
						reportedCursorKeys.add(cursorKeyForEntry(entry));
					}
				} catch (error) {
					if (!(error instanceof RolloutSourceError)) throw error;
					scanOutcome = "unreadable";
					// Preserve the retry boundary, including a partially emitted file.
					const key = cursorKeyForEntry(entry);
					// Not seen yet, then: another folder may hold a readable copy, as
					// when Codex archives the file while this scan runs.
					args.seenCursorKeysThisScan.delete(key);
					const prior = args.fileCursors[key];
					if (prior) args.newFileCursors[key] = prior;
					else delete args.newFileCursors[key];
					delete args.newMtimes[entry.path];
					args.sourceGaps[error.path] = buildRolloutSourceGap(error);
				}
			}
		} catch (error) {
			if (!(error instanceof RolloutSourceError)) throw error;
			// Enumeration error (e.g., directory traversal failure) makes scan incomplete
			scanOutcome = "unreadable";
			// Directory failures are reprobed each run; only file retry gaps belong
			// in the cursor ledger, since files have individual success boundaries.
			await onDirectoryError(error);
		}
	}
	await reportRetainedGaps();
	if (directoryFailed) scanOutcome = "unreadable";
	else if (
		Object.values(args.newFileCursors).some(
			(cursor) => (cursor.jsonl_gaps?.length ?? 0) > 0,
		)
	)
		scanOutcome = "parse_error";

	for (const gap of Object.values(args.sourceGaps)) {
		scanOutcome = "unreadable";
		await reportRolloutSourceGap(args.requested, gap);
	}
	addUpSessionFiles(args);
	if (postponedFiles > 0) {
		await reportPostponedRollouts(args.requested, postponedFiles, settled.size);
	}
	connectorDiagnostic("codex", "rollout_scan_summary", {
		parsed_items: parsedRollouts,
		total_items: totalRollouts,
	});
	emit({
		type: "PROGRESS",
		message: `Read ${parsedRollouts} of ${totalRollouts} Codex sessions`,
	});
	await waitForEmitDrain();

	return {
		deferredFiles: deferredFiles + postponedFiles,
		parsedFiles: parsedRollouts,
		messagesEmitted,
		messagesExamined,
		functionCallsEmitted,
		functionCallsExamined,
		scanOutcome,
	};
}

function buildRolloutSourceGap(error: RolloutSourceError): RolloutSourceGap {
	const cause = error.cause as NodeJS.ErrnoException | null;
	return {
		path: error.path,
		reason: "rollout_source_read_error",
		error_code: typeof cause?.code === "string" ? cause.code : null,
	};
}

async function reportRolloutSourceGap(
	requested: Map<string, StreamScope>,
	gap: RolloutSourceGap,
): Promise<void> {
	for (const stream of ["sessions", "messages", "function_calls"] as const) {
		if (requested.has(stream))
			emit({
				type: "SKIP_RESULT",
				stream,
				reason: "rollout_source_read_error",
				message:
					gap.error_code === ZSTD_UNAVAILABLE
						? "A compressed Codex session was not read, because that needs Node.js 22.15 or newer; other sessions continue"
						: "Codex could not read a rollout source; it will retry while other files continue",
				diagnostics: { ...gap },
			});
	}
	await waitForEmitDrain();
}

async function reportPostponedRollouts(
	requested: Map<string, StreamScope>,
	sessions: number,
	/** Session files read so far, by this run or an earlier one. */
	readFiles: number,
): Promise<void> {
	for (const stream of ["sessions", "messages", "function_calls"] as const) {
		if (!requested.has(stream)) continue;
		emit(
			moreToCome({
				stream,
				reason: "run_cap_deferred",
				message: `Your Codex history is too long for one sync. The next syncs read the other ${sessions} sessions.`,
				boundary: "session_files",
				// A postponed file keeps its earlier position in the STATE.
				positionSaved: true,
				read: readFiles,
			}),
		);
	}
	await waitForEmitDrain();
}

async function reportMalformedRolloutGap(
	requested: Map<string, StreamScope>,
	gap: RolloutJsonlGap,
): Promise<void> {
	for (const stream of ["sessions", "messages", "function_calls"] as const) {
		if (requested.has(stream)) {
			emit({
				type: "SKIP_RESULT",
				stream,
				reason: JSONL_GAP_SKIP_REASON[gap.reason],
				message:
					gap.reason !== "truncated_jsonl_tail"
						? "Codex skipped an invalid JSONL record and continued scanning"
						: "Codex retained an unterminated JSONL tail for the next append and continued scanning",
				diagnostics: { ...gap },
			});
		}
	}
	await waitForEmitDrain();
}

// ─── Session emission ───────────────────────────────────────────────────

interface EmitSessionsArgs {
	coverage: LocalCollectionCoverage;
	cursor: CarryForwardCursor<ThreadFingerprint>;
	durableCapture: (id: string) => SessionCaptureState | undefined;
	emitRecord: (stream: string, data: RecordData) => void;
	/** What the saved positions counted in each session's files. */
	fileCounts: ReadonlyMap<string, ThreadFingerprint>;
	isSelected: (stream: string, record: RecordData) => boolean;
	forceReemit: ReadonlySet<string>;
	rolloutAggregates: Map<string, RolloutAggregate>;
	sendAll: boolean;
	stateDbPath: string;
}

function emitSessions({
	coverage,
	stateDbPath,
	rolloutAggregates,
	emitRecord,
	fileCounts,
	isSelected,
	cursor,
	durableCapture,
	forceReemit,
	sendAll,
}: EmitSessionsArgs): void {
	// Sessions: prefer state_5.sqlite#threads; fall back to rollout-derived
	// fields only when state_5 doesn't have the session. Session PK stays the
	// thread/session id — the same UUID is used by both sources.
	const db = openThreadsDb(stateDbPath);
	if (!db) {
		coverage.incomplete("sessions");
		emitUnlistedSessions({
			rolloutAggregates,
			emitRecord,
			cursor,
			durableCapture,
		});
		return;
	}

	try {
		emitSessionsFromRows({
			coverage,
			threadsRows: queryThreadsRows(db, coverage),
			rolloutAggregates,
			emitRecord,
			fileCounts,
			isSelected,
			cursor,
			durableCapture,
			forceReemit,
			sendAll,
		});
	} finally {
		db.close();
	}
}

// ─── Start-message + state-cursor helpers ───────────────────────────────

async function readStartMessage(): Promise<StartMessage> {
	const rl = createInterface({ input: process.stdin, terminal: false });
	return await new Promise<StartMessage>((resolve, reject) =>
		rl.once("line", (l) => {
			try {
				resolve(JSON.parse(l) as StartMessage);
			} catch (e) {
				reject(e);
			}
		}),
	);
}

interface CodexDirs {
	archiveBaseDir: string;
	archivedSessionsDir: string;
	baseDir: string;
	codexHome: string;
	promptsDir: string;
	rulesDir: string;
	skillsDir: string;
	stateDbPath: string;
}

function resolveCodexDirs(): CodexDirs {
	const codexHome = process.env.CODEX_HOME || join(homedir(), ".codex");
	return {
		codexHome,
		baseDir: process.env.CODEX_SESSIONS_DIR || join(codexHome, "sessions"),
		// The external archival policy's destination root (see
		// ARCHIVAL-CONTRACT.md). Absence is normal — many hosts have nothing
		// old enough to have been archived yet — and is reported honestly via
		// the `sessions_archive` coverage store rather than failing readiness.
		archiveBaseDir:
			process.env.CODEX_SESSIONS_ARCHIVE_DIR ||
			join(codexHome, "sessions-archive"),
		// Where Codex itself moves a session that is archived, and from where it
		// moves it back. Not a coverage store of its own: the server checks the
		// store list as a fixed set, and an unreadable folder is reported anyway.
		archivedSessionsDir: join(codexHome, "archived_sessions"),
		stateDbPath:
			process.env.CODEX_STATE_DB || join(codexHome, "state_5.sqlite"),
		rulesDir: process.env.CODEX_RULES_DIR || join(codexHome, "rules"),
		promptsDir: process.env.CODEX_PROMPTS_DIR || join(codexHome, "prompts"),
		skillsDir: process.env.CODEX_SKILLS_DIR || join(codexHome, "skills"),
	};
}

/** The position in a file whose messages were never sent, only its calls. */
const fromTheStart = (cursor: RolloutFileCursor): RolloutFileCursor => ({
	...cursor,
	messages_complete: true,
	offset_bytes: 0,
	size_bytes: 0,
	compressed_bytes: undefined,
	guard_bytes: 0,
	head_sha256: createHash("sha256").digest("hex"),
	tail_sha256: undefined,
	line_count: 0,
	source_line_count: 0,
	message_count: 0,
	function_call_count: 0,
	first_ts: null,
	last_ts: null,
	jsonl_gaps: [],
	open_calls: {},
});

/**
 * A run saves its positions under `messages`, or under `function_calls` if only
 * those are asked for. The latter tell nothing about messages: if there are no
 * others, every file is read from its start. A run for calls alone goes on from
 * its own, else it would never see what the last one like it had done.
 */
function withOwnPositions(startMsg: StartMessage): StartMessage {
	const { state } = startMsg;
	if (!state?.function_calls) return startMsg;
	const calls = state.function_calls;
	const asked = buildRequestedMap(startMsg);
	if (!asked.has("messages")) {
		return asked.has("function_calls")
			? { ...startMsg, state: { ...state, messages: calls } }
			: startMsg;
	}
	if (state.messages) return startMsg;
	const cursors = Object.entries(readPriorFileCursors(startMsg));
	const messages = {
		...calls,
		file_mtimes: {},
		file_cursors: Object.fromEntries(
			cursors.map(([key, cursor]) => [key, fromTheStart(cursor)]),
		),
	};
	return { ...startMsg, state: { ...state, messages } };
}

function readFileMtimes(startMsg: StartMessage): Record<string, number> {
	const state = startMsg.state || {};
	// STATE is stream-keyed per Collection Profile: `state` is
	// { <stream>: <cursor>, ... }. This connector emits STATE with a
	// stream name (see cursorStream below), cursor={file_mtimes:{...}}.
	// Check all streams that might carry file_mtimes plus legacy top-level.
	return (
		state.messages?.file_mtimes ||
		state.function_calls?.file_mtimes ||
		state.sessions?.file_mtimes ||
		state.file_mtimes ||
		{}
	);
}

function readPriorSourceGaps(
	start: StartMessage,
): Record<string, RolloutSourceGap> {
	const raw =
		start.state?.messages?.source_gaps ??
		start.state?.function_calls?.source_gaps ??
		start.state?.sessions?.source_gaps;
	const gaps: Record<string, RolloutSourceGap> = {};
	if (!raw || typeof raw !== "object") return gaps;
	for (const value of Object.values(raw)) {
		if (
			value &&
			typeof value.path === "string" &&
			value.reason === "rollout_source_read_error"
		) {
			gaps[value.path] = {
				path: value.path,
				reason: value.reason,
				error_code:
					typeof value.error_code === "string" ? value.error_code : null,
			};
		}
	}
	return gaps;
}

function coerceRolloutFileCursor(value: unknown): RolloutFileCursor | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return null;
	}
	const v = value as Record<string, unknown>;
	const num = (x: unknown): number | null =>
		typeof x === "number" && Number.isFinite(x) ? x : null;
	const offset = num(v.offset_bytes);
	const size = num(v.size_bytes);
	const mtime = num(v.mtime_ms);
	const line = num(v.line_count);
	const guardBytes = num(v.guard_bytes);
	const head = typeof v.head_sha256 === "string" ? v.head_sha256 : null;
	// These six are load-bearing for the tail/skip/unsafe decision. A cursor
	// missing any of them is unusable — drop it so the file full-reparses once
	// (the same one-time cost as the legacy-mtime upgrade) rather than risk a
	// bad offset.
	if (
		offset === null ||
		size === null ||
		mtime === null ||
		line === null ||
		guardBytes === null ||
		head === null
	) {
		return null;
	}
	const gaps: RolloutJsonlGap[] = [];
	if (v.jsonl_gaps !== undefined) {
		if (!Array.isArray(v.jsonl_gaps)) return null;
		for (const gap of v.jsonl_gaps) {
			if (
				!gap ||
				typeof gap !== "object" ||
				typeof gap.path !== "string" ||
				!Number.isSafeInteger(gap.line_number) ||
				gap.line_number < 1 ||
				!Number.isSafeInteger(gap.byte_offset) ||
				gap.byte_offset < 0 ||
				(gap.reason !== "malformed_jsonl_line" &&
					gap.reason !== "non_object_jsonl_record" &&
					gap.reason !== "truncated_jsonl_tail")
			)
				return null;
			gaps.push({
				path: gap.path,
				line_number: gap.line_number,
				byte_offset: gap.byte_offset,
				reason: gap.reason,
			});
		}
	}
	const sourceLines = num(v.source_line_count);
	const compressedBytes = num(v.compressed_bytes);
	const sharedLines = num(v.shared_lines);
	const openCalls = Object.entries(v.open_calls ?? {}).filter(
		(entry): entry is [string, OpenCall] =>
			typeof entry[1]?.id === "string" &&
			Number.isSafeInteger(entry[1].offset) &&
			entry[1].offset >= 0,
	);
	// Absent (a pre-capture cursor, or a run with no spool) is a legitimate
	// state meaning "body state unknown", not corruption: unlike the six fields
	// above it is never load-bearing for the tail/skip decision, so a missing
	// or malformed value costs one backfill pass rather than dropping the
	// cursor and forcing a full reparse.
	const capturedSha =
		typeof v.captured_sha256 === "string" &&
		SHA256_HEX_RE.test(v.captured_sha256)
			? v.captured_sha256
			: null;
	return {
		...(sourceLines !== null &&
		Number.isSafeInteger(sourceLines) &&
		sourceLines >= 0
			? { source_line_count: sourceLines }
			: {}),
		...(v.calls_complete === 2 ? { calls_complete: 2 as const } : {}),
		...(v.messages_complete === true
			? { messages_complete: true as const }
			: {}),
		...(v.read_since === null ||
			(typeof v.read_since === "string" && Number.isFinite(Date.parse(v.read_since)))
			? { read_since: v.read_since }
			: {}),
		...(v.calls_read_since === null ||
			(typeof v.calls_read_since === "string" && Number.isFinite(Date.parse(v.calls_read_since)))
			? { calls_read_since: v.calls_read_since }
			: {}),
		...(openCalls.length > 0
			? { open_calls: Object.fromEntries(openCalls) }
			: {}),
		...(sharedLines !== null ? { shared_lines: sharedLines } : {}),
		...(v.sessions_unread === true ? { sessions_unread: true as const } : {}),
		...(v.rewritten === true || v.old_keys === "kept"
			? { rewritten: true as const }
			: {}),
		...(v.old_keys === "moved" || v.old_keys === "kept"
			? { old_keys: v.old_keys }
			: {}),
		...(typeof v.forked_from_id === "string"
			? { forked_from_id: v.forked_from_id }
			: {}),
		...(typeof v.tail_sha256 === "string"
			? { tail_sha256: v.tail_sha256 }
			: {}),
		...(capturedSha !== null ? { captured_sha256: capturedSha } : {}),
		...(v.jsonl_gaps !== undefined ? { jsonl_gaps: gaps } : {}),
		...(compressedBytes !== null ? { compressed_bytes: compressedBytes } : {}),
		mtime_ms: mtime,
		size_bytes: size,
		offset_bytes: offset,
		line_count: line,
		head_sha256: head,
		guard_bytes: guardBytes,
		session_id: typeof v.session_id === "string" ? v.session_id : null,
		message_count: num(v.message_count) ?? 0,
		function_call_count: num(v.function_call_count) ?? 0,
		first_ts: typeof v.first_ts === "string" ? v.first_ts : null,
		last_ts: typeof v.last_ts === "string" ? v.last_ts : null,
	};
}

/**
 * Decode the prior per-file rollout cursors from STATE. Tolerant of legacy
 * cursors (no `file_cursors` field), wrong types, and partially-corrupt
 * entries — a malformed entry is dropped (its file then full-reparses once)
 * rather than failing the run. Checks the rollout streams plus the sessions
 * stream so the lookup survives whichever stream carried the cursor.
 */
export function readPriorFileCursors(
	startMsg: StartMessage,
): Record<string, RolloutFileCursor> {
	const state = startMsg.state || {};
	const raw =
		state.messages?.file_cursors ||
		state.function_calls?.file_cursors ||
		state.sessions?.file_cursors ||
		null;
	const out: Record<string, RolloutFileCursor> = {};
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return out;
	}
	for (const [path, value] of Object.entries(raw)) {
		const cursor = coerceRolloutFileCursor(value);
		if (cursor) {
			// Earlier collectors used absolute paths. Normalize those aliases to
			// the current UUID key so a successful reread replaces their old gaps.
			const key = isAbsolute(path)
				? cursorKeyForEntry({ path, file: basename(path) })
				: path;
			if (path === key || !out[key]) out[key] = cursor;
		}
	}
	return out;
}

function resolveActiveRolloutQuietMs(
	env: NodeJS.ProcessEnv = process.env,
): number {
	const raw = env[ACTIVE_ROLLOUT_QUIET_MS_ENV];
	if (!raw) {
		return DEFAULT_ACTIVE_ROLLOUT_QUIET_MS;
	}
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed >= 0
		? parsed
		: DEFAULT_ACTIVE_ROLLOUT_QUIET_MS;
}

function resolveMaxRecordsPerRun(): number {
	const parsed = Number(process.env[MAX_RECORDS_PER_RUN_ENV]);
	return Number.isInteger(parsed) && parsed > 0
		? parsed
		: DEFAULT_MAX_RECORDS_PER_RUN;
}

function buildRequestedMap(startMsg: StartMessage): Map<string, StreamScope> {
	return new Map<string, StreamScope>(
		(startMsg.scope?.streams || []).map((s) => [s.name, s]),
	);
}

function buildResourceFilters(
	requested: Map<string, StreamScope>,
): Map<string, ReadonlySet<string> | null> {
	const resFilters = new Map<string, ReadonlySet<string> | null>();
	for (const [n, r] of requested) {
		resFilters.set(n, resourceSet(r));
	}
	return resFilters;
}

// Check if path is a readable directory; returns true/false/error code for distinction
async function isReadableDirectory(path: string): Promise<boolean> {
	try {
		const st = await stat(path);
		return st.isDirectory();
	} catch {
		return false;
	}
}

// Check if path exists as a directory and is readable; return error code if not
async function checkDirectoryReadable(
	path: string,
): Promise<"ok" | "not_found" | "unreadable"> {
	try {
		const st = await stat(path);
		if (st.isDirectory()) {
			return "ok";
		}
		return "unreadable"; // exists but is not a directory
	} catch (e) {
		const err = e as NodeJS.ErrnoException;
		if (err?.code === "ENOENT") {
			return "not_found";
		}
		return "unreadable"; // EACCES, EIO, etc.
	}
}

async function isReadableFile(path: string): Promise<boolean> {
	try {
		const st = await stat(path);
		return st.isFile();
	} catch {
		return false;
	}
}

async function assertRequestedCodexSources(
	dirs: CodexDirs,
	requested: Map<string, StreamScope>,
): Promise<void> {
	// Distinguish ENOENT (legitimately absent) from EACCES/EIO (actual I/O failures).
	// ENOENT is an absent optional source, not an I/O failure.
	// EACCES/EIO is an actual error that should be reported.
	const unreadable: string[] = [];
	const needsRollouts =
		requested.has("messages") || requested.has("function_calls");

	// Link exclusion is reported by the rollout scan, including dangling roots.
	const linkedRoot =
		(await lstat(dirs.baseDir).catch(() => null))?.isSymbolicLink() ?? false;
	if (needsRollouts && !linkedRoot) {
		const status = await checkDirectoryReadable(dirs.baseDir);
		if (status === "unreadable") {
			unreadable.push(`CODEX_SESSIONS_DIR=${dirs.baseDir}`);
		}
	}
	if (requested.has("sessions") && !linkedRoot) {
		const hasRollouts = await isReadableDirectory(dirs.baseDir);
		const hasThreadsDb = await isReadableFile(dirs.stateDbPath);
		if (!(hasRollouts || hasThreadsDb)) {
			// Both missing — check if unreadable (not just absent)
			const rolloutStatus = await checkDirectoryReadable(dirs.baseDir);
			if (rolloutStatus === "unreadable") {
				unreadable.push(`CODEX_SESSIONS_DIR=${dirs.baseDir}`);
			}
		}
	}
	// rules/prompts/skills are optional, user-authored directories that Codex
	// itself never creates until the user writes one. Their emitters already
	// no-op safely when a directory is absent. Requiring them here was fatal
	// on every fresh install without manually-created empty directories. Only
	// actual I/O failures (not ENOENT) are errors.
	if (unreadable.length > 0) {
		throw new Error(
			`requested Codex local source path(s) are unreadable: ${unreadable.join(", ")}`,
		);
	}
}

interface EmitStateCursorsArgs {
	sentSessions: FingerprintCursor;
	sourceGaps: Record<string, RolloutSourceGap>;
	newFileCursors: Record<string, RolloutFileCursor>;
	newMtimes: Record<string, number>;
	nowIso: () => string;
	requested: Map<string, StreamScope>;
	sessionsSourceMtimeMs: number;
	threadFingerprints: CarryForwardCursor<ThreadFingerprint>;
}

function emitStateCursors({
	sentSessions,
	sourceGaps,
	requested,
	newFileCursors,
	newMtimes,
	nowIso,
	sessionsSourceMtimeMs,
	threadFingerprints,
}: EmitStateCursorsArgs): void {
	// After a run of a few chosen sessions the others are still owed.
	if (isWholeStreamRequested(requested, "sessions")) {
		emit({
			type: "STATE",
			stream: "sessions",
			cursor: {
				fetched_at: nowIso(),
				source_mtime_ms: sessionsSourceMtimeMs,
				thread_fingerprints: threadFingerprints.toState(),
				source_gaps: sourceGaps,
				fingerprints: sentSessions.toState(),
			},
		});
	}
	if (requested.has("messages") || requested.has("function_calls")) {
		const cursorStream = requested.has("messages")
			? "messages"
			: "function_calls";
		emit({
			type: "STATE",
			stream: cursorStream,
			// file_cursors is the append-safe per-file cursor; file_mtimes is kept
			// alongside it for backward compatibility with a downgraded collector
			// (and the legacy fast-path skip on files this connector hasn't yet
			// upgraded to a rich cursor).
			cursor: {
				file_mtimes: newMtimes,
				file_cursors: newFileCursors,
				source_gaps: sourceGaps,
				fetched_at: nowIso(),
			},
		});
	}
	for (const s of ["rules", "prompts", "skills"]) {
		if (requested.has(s)) {
			emit({ type: "STATE", stream: s, cursor: { fetched_at: nowIso() } });
		}
	}
	// Inventory streams (history, session_index, shell_snapshots,
	// config_inventory, cache_inventory) own their STATE inside the fingerprint
	// gate (emitLocalInventoryStreams) and must NOT get a bare clobbering STATE
}

function nullableFiniteNumber(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function coerceFingerprintEntry(value: unknown): ThreadFingerprint | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return null;
	}
	const v = value as Record<string, unknown>;
	return {
		updated_at: nullableFiniteNumber(v.updated_at),
		message_count: nullableFiniteNumber(v.message_count),
		function_call_count: nullableFiniteNumber(v.function_call_count),
		...(typeof v.retained_sha256 === "string" && v.retained_sha256.length > 0
			? { retained_sha256: v.retained_sha256 }
			: {}),
	};
}

function rawFingerprintMap(startMsg: unknown): Record<string, unknown> | null {
	if (!startMsg || typeof startMsg !== "object") {
		return null;
	}
	const { state } = startMsg as Record<string, unknown>;
	if (!state || typeof state !== "object") {
		return null;
	}
	const { sessions } = state as Record<string, unknown>;
	if (!sessions || typeof sessions !== "object" || Array.isArray(sessions)) {
		return null;
	}
	const { thread_fingerprints: raw } = sessions as Record<string, unknown>;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return null;
	}
	return raw as Record<string, unknown>;
}

/**
 * Parse the prior `sessions` STATE cursor's `thread_fingerprints` map.
 * Tolerant of legacy cursors (no fingerprints), missing field, wrong
 * types, or values from a partially-different schema — bad entries are
 * silently dropped rather than failing the whole run.
 */
export function readPriorThreadFingerprints(
	startMsg: unknown,
): Map<string, ThreadFingerprint> {
	const out = new Map<string, ThreadFingerprint>();
	const raw = rawFingerprintMap(startMsg);
	if (!raw) {
		return out;
	}
	for (const [id, value] of Object.entries(raw)) {
		const entry = coerceFingerprintEntry(value);
		if (entry) {
			out.set(id, entry);
		}
	}
	return out;
}

function fileMtimeMs(path: string): number {
	try {
		return statSync(path).mtimeMs;
	} catch {
		return 0;
	}
}

/** Emit one inventory stream's records under a fingerprint gate that excludes
 *  incidental `mtime_epoch`/`size_bytes`, then write a per-stream STATE cursor
 *  carrying the fingerprints forward. Inventory enumeration is a full scan, so
 *  stale ids are pruned: a store that disappears drops out and re-appears as a
 *  fresh emit. */
async function emitGatedInventoryStream(input: {
	collectionMode?: "full_refresh" | "incremental" | undefined;
	coverage: LocalCollectionCoverage;
	emitRecord: (stream: string, data: RecordData) => void;
	isSelected: (stream: string, record: RecordData) => boolean;
	nowIso: () => string;
	priorState: unknown;
	records: readonly RecordData[];
	stream: string;
}): Promise<void> {
	const cursor = openInventoryFingerprintCursor(input.priorState, input.collectionMode);
	const retained = new Map<string, string>();
	for (const record of input.records) {
		if (!input.isSelected(input.stream, record)) {
			const id = String(record.id);
			const previous = cursor.priorFingerprint(id);
			if (previous !== undefined) retained.set(id, previous);
			continue;
		}
		if (cursor.shouldEmit(record) || input.collectionMode === "full_refresh") {
			input.emitRecord(input.stream, record);
			await waitForEmitDrain();
		} else {
			input.coverage.unchanged(input.stream, record);
		}
	}
	cursor.dropUnseenIds();
	const inventoryCursor: Record<string, unknown> = {
		fetched_at: input.nowIso(),
	};
	const fingerprints = { ...Object.fromEntries(retained), ...cursor.toState() };
	if (Object.keys(fingerprints).length > 0)
		inventoryCursor.fingerprints = fingerprints;
	emit({ type: "STATE", stream: input.stream, cursor: inventoryCursor });
	await waitForEmitDrain();
}

/** Inventory streams whose STATE cursor is owned by the fingerprint gate.
 *  These are the Codex `inventory_only`/`defer` stores plus the directory-
 *  listed `shell_snapshots`. `emitStateCursors` must NOT also write a bare
 *  `{ fetched_at }` STATE for these — that trailing write would clobber the
 *  fingerprint map and re-open the per-run churn the gate exists to close. */
export const CODEX_GATED_INVENTORY_STREAMS = [
	"history",
	"session_index",
	"shell_snapshots",
	"config_inventory",
	"cache_inventory",
] as const;

/** Resolve one gated inventory stream's records: `shell_snapshots` is a live
 *  directory listing; every other gated stream reads from the pre-built
 *  store inventory's `recordsByStream` map (empty for an absent store). */
async function resolveGatedInventoryRecords(
	stream: string,
	codexHome: string,
	inventory: Awaited<ReturnType<typeof buildLocalSourceInventory>>,
): Promise<readonly RecordData[]> {
	if (stream !== "shell_snapshots") {
		return inventory.recordsByStream.get(stream) ?? [];
	}
	return await listDirectoryInventory({
		tool: "codex",
		sourceHome: codexHome,
		relativeRoot: "shell-snapshots",
		store: "shell_snapshots",
		stream: "shell_snapshots",
		reason: "shell content requires redaction review before payload collection",
	});
}

async function emitLocalInventoryStreams(input: {
	collectionMode?: "full_refresh" | "incremental" | undefined;
	coverage: LocalCollectionCoverage;
	codexHome: string;
	emitRecord: (stream: string, data: RecordData) => void;
	isSelected: (stream: string, record: RecordData) => boolean;
	inventory: Awaited<ReturnType<typeof buildLocalSourceInventory>>;
	nowIso: () => string;
	requested: Map<string, StreamScope>;
	state: Record<string, unknown>;
}): Promise<void> {
	// `shell_snapshots` is enumerated via a directory listing rather than the
	// pre-built store inventory; everything else comes from `recordsByStream`
	// (empty for an absent store, which still produces a carry-forward STATE).
	for (const stream of CODEX_GATED_INVENTORY_STREAMS) {
		if (!input.requested.has(stream)) {
			continue;
		}
		const records = await resolveGatedInventoryRecords(
			stream,
			input.codexHome,
			input.inventory,
		);
		await emitGatedInventoryStream({
			collectionMode: input.collectionMode,
			coverage: input.coverage,
			emitRecord: input.emitRecord,
			isSelected: input.isSelected,
			nowIso: input.nowIso,
			priorState: input.state[stream],
			records,
			stream,
		});
	}
}

/** Factory: returns the emitRecord closure + a live-updating emitted-count ref. */
function makeCodexEmitRecord(deps: {
	coverage: LocalCollectionCoverage;
	emittedAt: string;
	resFilters: ReadonlyMap<string, ReadonlySet<string> | null>;
	/** The session rows as last sent. */
	sentSessions: FingerprintCursor;
	sendAllSessions: boolean;
}): {
	counters: { total: number };
	emitRecord: (s: string, d: RecordData) => void;
} {
	const { emittedAt, resFilters } = deps;
	const counters = { total: 0 };
	const emitRecord = (s: string, d: RecordData): void => {
		if (d.id == null) {
			return;
		}
		const resSet = resFilters.get(s);
		if (resSet && !resSet.has(String(d.id))) {
			return;
		}
		const validation = deps.coverage.validateRecord(s, d);
		if (!validation.ok) {
			const message = `${String(d.id)}: ${validation.issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`;
			emit({
				type: "SKIP_RESULT",
				stream: s,
				reason: "shape_check_failed",
				message,
			});
			return;
		}
		// A session is looked at for several reasons; send it only when it
		// differs from what was last sent.
		if (
			s === "sessions" &&
			!deps.sentSessions.shouldEmit(d) &&
			!deps.sendAllSessions
		)
			return;
		emit({
			type: "RECORD",
			stream: s,
			key: String(d.id),
			data: d,
			emitted_at: emittedAt,
		});
		counters.total += 1;
	};
	return { counters, emitRecord };
}

// ─── main ───────────────────────────────────────────────────────────────

async function main(): Promise<void> {
	const startMsg = await readStartMessage();
	if (startMsg.type !== "START") {
		return fail("Expected START");
	}

	const requested = buildRequestedMap(startMsg);
	if (!requested.size) {
		return fail("START.scope.streams is required");
	}

	// The artifact stores live with the collector runner that spawned this
	// process; `bin/collector-runner.ts` hands their locations over in the child
	// env. Null means this run has none (a fixture, or a caller that has not
	// opted in) and every body is honestly recorded `unavailable`.
	//
	// Acquired OUTSIDE the guarded span and released inside its `finally`, so the
	// handle is closed on every exit from the collection that opened it —
	// including the throwing ones, which previously ran past the close and leaked
	// the outbox handle for the whole life of a failing process.
	const openedCapture = openArtifactCapture({ connectorId: "codex" });
	try {
		await collect({ openedCapture, requested, startMsg });
	} finally {
		releaseArtifactStore(openedCapture);
	}
}

interface CollectArgs {
	openedCapture: OpenedArtifactCapture | null;
	requested: Map<string, StreamScope>;
	startMsg: StartMessage;
}

async function collect({
	openedCapture,
	requested,
	startMsg,
}: CollectArgs): Promise<void> {
	const resFilters = buildResourceFilters(requested);
	const isSelected = (stream: string, data: RecordData): boolean => {
		const resources = resFilters.get(stream);
		return data.id != null && (!resources || resources.has(String(data.id)));
	};
	const captureContext = openedCapture?.context ?? null;
	const captureLedger = new CodexArtifactLedger({
		enabled: captureContext !== null,
	});
	const coverage = buildLocalCollectionCoverage(
		validateRecord,
		(stream, data) => {
			const resources = resFilters.get(stream);
			return !resources || resources.has(String(data.id));
		},
		{ messages: "sessions", function_calls: "sessions" },
	);
	const dirs = resolveCodexDirs();
	const positions = withOwnPositions(startMsg);
	const fileMtimes = readFileMtimes(positions);
	const fileCursors = readPriorFileCursors(positions);
	// No sessions were ever saved, or all are asked again: every file read
	// before owes its session.
	const sendAllSessions = startMsg.collection_mode === "full_refresh";
	if (
		requested.has("sessions") &&
		(sendAllSessions || !positions.state?.sessions)
	) {
		for (const cursor of Object.values(fileCursors))
			cursor.sessions_unread = true;
	}

	const nowIso = (): string => new Date().toISOString();
	const emittedAt = nowIso();
	const sentSessions = openFingerprintCursor(positions.state?.sessions);
	const { counters, emitRecord } = makeCodexEmitRecord({
		coverage,
		emittedAt,
		resFilters,
		sentSessions,
		sendAllSessions,
	});

	const needRollouts =
		requested.has("sessions") ||
		requested.has("messages") ||
		requested.has("function_calls");

	// Rollout aggregates per session (so `sessions` can carry message_count /
	// function_call_count even when state_5 provides the canonical metadata).
	const rolloutAggregates = new Map<string, RolloutAggregate>();
	const newMtimes: Record<string, number> = { ...fileMtimes };
	// The scan retains declared gaps and boundaries hidden by unreadable
	// directories, then replaces successfully read entries. Ungapped deleted
	// files drop out; disappearance alone cannot resolve a saved line gap.
	const newFileCursors: Record<string, RolloutFileCursor> = {};
	const sourceGaps: Record<string, RolloutSourceGap> =
		readPriorSourceGaps(positions);
	const scanStartedAtMs = Date.now();
	const sessionsSourceMtimeMs = fileMtimeMs(dirs.stateDbPath);
	// Prior per-thread fingerprints (from last STATE cursor) gate which
	// thread sessions actually need to re-emit, and provide the count
	// fallback that prevents `message_count: null` overwrites when this
	// run didn't parse the matching rollout file. The shared carry-forward
	// cursor seeds its next map from the prior map (via openCarryForwardCursor),
	// so threads we deliberately don't re-emit carry their fingerprints
	// forward unchanged. The connector-specific decode + tolerant coercion of
	// the structured `ThreadFingerprint` shape stays in readPriorThreadFingerprints.
	const threadFingerprints = openCarryForwardCursor<ThreadFingerprint>(
		readPriorThreadFingerprints(startMsg),
	);
	const enumerationScope = readEnumerationScope(requested, [
		"sessions",
		"messages",
		"function_calls",
	]);
	const inventory = await buildLocalSourceInventory(
		"codex",
		dirs.codexHome,
		CODEX_KNOWN_LOCAL_STORES,
	);
	await emit({
		type: "PROGRESS",
		message: reportLocalInventory({
			inventory,
			source: "codex",
			toolLabel: "Codex",
		}),
	});

	await assertRequestedCodexSources(dirs, requested);

	// The owner-declared boundary rides on the stream scopes the runtime already
	// threads through. Applied at ENUMERATION: `since` skips the files of older
	// sessions that have not changed after it, and `source_roots` skips
	// out-of-root files, before they are opened.
	if (scopeBoundsEnumeration(enumerationScope)) {
		connectorDiagnostic("codex", "enumeration_bounded", {
			roots: enumerationScope?.source_roots?.length ?? 0,
			since: enumerationScope?.since ? "set" : "unset",
		});
		emit({
			type: "PROGRESS",
			message: "Limiting the Codex scan to your selected date range or folders",
		});
	}

	await emitLocalInventoryStreams({
		collectionMode: startMsg.collection_mode,
		coverage,
		codexHome: dirs.codexHome,
		emitRecord,
		isSelected,
		inventory,
		nowIso,
		requested,
		state: startMsg.state || {},
	});

	let rolloutScan: ScanRolloutsResult = {
		parsedFiles: 0,
		messagesEmitted: 0,
		messagesExamined: 0,
		functionCallsEmitted: 0,
		functionCallsExamined: 0,
		scanOutcome: "complete",
	};
	if (needRollouts) {
		rolloutScan = await scanRollouts({
			sourceGaps,
			activeQuietMs: resolveActiveRolloutQuietMs(),
			maxRecordsPerRun: resolveMaxRecordsPerRun(),
			captureContext,
			captureLedger,
			roots: [
				{ baseDir: dirs.baseDir, label: "sessions" },
				{ baseDir: dirs.archivedSessionsDir, label: "archived_sessions" },
				{ baseDir: dirs.archiveBaseDir, label: "sessions_archive" },
			],
			fileCursors,
			fileMtimes,
			newFileCursors,
			newMtimes,
			requested,
			emitRecord,
			rolloutAggregates,
			scanStartedAtMs,
			seenCursorKeysThisScan: new Set<string>(),
			scope: enumerationScope,
		});
	}

	// Capture-only backfills refresh the retained session reference even when
	// none of the thread's counts or metadata changed.
	const backfilledSessions = captureLedger.backfilled;
	// Read the source inventory on every measured pass. Fingerprints still
	// suppress unchanged records; a prior mtime alone cannot establish coverage.
	if (requested.has("sessions")) {
		emitSessions({
			coverage,
			stateDbPath: dirs.stateDbPath,
			rolloutAggregates,
			emitRecord,
			fileCounts: countsBySession(newFileCursors),
			isSelected,
			cursor: threadFingerprints,
			durableCapture: durableCaptureLookup({
				fileCursors,
				newFileCursors,
				retained: (id) =>
					threadFingerprints.prior(id)?.retained_sha256 ?? undefined,
			}),
			forceReemit: backfilledSessions,
			sendAll: sendAllSessions,
		});
		await waitForEmitDrain();
	}

	if (requested.has("rules")) {
		await emitRulesStream(dirs.rulesDir, emitRecord, coverage);
	}
	if (requested.has("prompts")) {
		await emitPromptsStream(dirs.promptsDir, emitRecord, coverage);
	}
	if (requested.has("skills")) {
		await emitSkillsStream(dirs.skillsDir, emitRecord, coverage);
	}

	emitStateCursors({
		sentSessions,
		sourceGaps,
		requested,
		newFileCursors,
		newMtimes,
		nowIso,
		sessionsSourceMtimeMs,
		threadFingerprints,
	});
	await waitForEmitDrain();

	// Both obligations are reported before DONE, and neither is implied by the
	// other: `outstanding` are bodies this run could not hold (their markers were
	// withheld, so the next run retries exactly them), while `awaiting_upload`
	// are bodies that ARE held locally but not yet delivered upstream — counted
	// at capture time, since no transport exists to discharge them
	// (see `hasUploadTransport` in src/artifact-capture.ts).
	if (captureLedger.size > 0) {
		connectorDiagnostic("codex", "artifact_bodies_outstanding", {
			artifact_bodies_outstanding: captureLedger.size,
		});
		emit({
			type: "PROGRESS",
			message:
				captureLedger.size === 1
					? "1 Codex session file could not be saved this time; it will be retried next run"
					: `${captureLedger.size} Codex session files could not be saved this time; they will be retried next run`,
		});
	}
	if (captureLedger.pendingUpload > 0) {
		connectorDiagnostic("codex", "artifact_bodies_awaiting_upload", {
			artifact_bodies_awaiting_upload: captureLedger.pendingUpload,
		});
		emit({
			type: "PROGRESS",
			message:
				captureLedger.pendingUpload === 1
					? "1 Codex session file saved locally, waiting to upload"
					: `${captureLedger.pendingUpload} Codex session files saved locally, waiting to upload`,
		});
	}
	await waitForEmitDrain();

	if (
		rolloutScan.scanOutcome !== "complete" ||
		(rolloutScan.deferredFiles ?? 0) > 0
	) {
		for (const stream of ["sessions", "messages", "function_calls"])
			coverage.incomplete(stream);
	}
	if (captureLedger.size > 0) coverage.incomplete("sessions");
	for (const message of coverage.messages(requested.keys())) emit(message);
	await waitForEmitDrain();
	emit({ type: "DONE", status: "succeeded", records_emitted: counters.total });
	flushAndExit(0);
}

/**
 * Release the artifact store without letting cleanup speak over a real failure.
 *
 * `finally` runs while a primary error is propagating, so a throw from `close()`
 * would REPLACE that error and report a cleanup symptom in place of the cause.
 * The close failure is made visible and then swallowed — the same rule
 * `claude_code` applies (data-connectors#100).
 */
function releaseArtifactStore(
	openedCapture: OpenedArtifactCapture | null,
): void {
	try {
		openedCapture?.close();
	} catch (closeError) {
		console.error(
			`codex: releasing the artifact store failed: ${
				closeError instanceof Error ? closeError.message : String(closeError)
			}`,
		);
	}
}

type RolloutBodyCapture = (
	input: Parameters<typeof captureFileArtifact>[0],
) => Promise<
	Pick<Awaited<ReturnType<typeof captureFileArtifact>>, "status" | "sha256">
>;

async function captureProof(
	path: string,
	committedBytes: number,
	candidate: string | undefined,
): Promise<{ captured_sha256?: string }> {
	if (candidate === undefined) return {};
	try {
		return (await hashFileRange(path, 0, committedBytes)) === candidate
			? { captured_sha256: candidate }
			: {};
	} catch {
		// A failed proof must not advance the capture marker or abort the scan.
		return {};
	}
}

// Guarded so `import "./index.ts"` in tests doesn't spin up the runtime
// and block the Node event loop on stdin. Only fires when this module
// IS the process entry point (i.e. `tsx connectors/codex/index.ts`).
if (isMainModule(import.meta.url)) {
	main().catch((e: unknown) => {
		const msg = e instanceof Error ? e.message : String(e);
		emit({
			type: "DONE",
			status: "failed",
			records_emitted: 0,
			error: { message: msg, retryable: false },
		});
		flushAndExit(1);
	});
}
