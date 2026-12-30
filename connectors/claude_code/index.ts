#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP Claude Code Connector (v0.2.0)
 *
 * Parses ~/.claude/projects/<encoded-project-path>/*.jsonl — Claude Code's
 * on-disk session transcripts. No auth required; runs against local files.
 * A transcript can also be stored compressed, as `.jsonl.zst`; it is the same
 * transcript, so it keeps the path, position and keys of the plain file.
 *
 * Streams:
 *   sessions        — one record per session (derived from grouping jsonl lines by sessionId)
 *   messages        — user prompts + assistant responses (top-level *.jsonl + <sessionId>/subagents/*.jsonl)
 *   attachments     — hook outputs, tool uses, file snapshots, permission-mode changes,
 *                     and tool-results/*.txt blobs (event_type: "tool_result_file")
 *   memory_notes    — project-scoped memory notes under ~/.claude/projects/<project>/memory/*.md
 *   skills          — user-authored skills under ~/.claude/skills/<skill>/SKILL.md
 *   slash_commands  — user-authored slash commands under ~/.claude/commands/*.md
 *
 * Incremental via independent local-JSONL cursors. Each cursor commits an LF
 * byte boundary plus a full committed-prefix SHA-256; session aggregation and
 * child record emission stay separate so summaries can backfill without
 * re-emitting unchanged messages and attachments.
 *
 * Honors CLAUDE_CODE_PROJECTS_DIR override; defaults to ~/.claude/projects.
 * Skills/commands live under ~/.claude (overridable via CLAUDE_CODE_HOME).
 */

import { createHash } from "node:crypto";
import { createReadStream, type Dirent, type Stats, statSync } from "node:fs";
import { lstat, readdir, readlink, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { createInterface as createFileReader } from "node:readline";
import { canonicalJson } from "@pdpp/collector-runtime";
import { isMainModule } from "@pdpp/connector-protocol";
import {
	safeTextPreview,
	stripForbiddenControlChars,
} from "@pdpp/connector-protocol/safe-text-preview";
import {
	type ArtifactCaptureContext,
	ArtifactCaptureLedger,
	type ArtifactCaptureStatus,
	captureFileArtifact,
	captureInlineArtifact,
	openArtifactCapture,
} from "../../packages/polyfill-connectors/src/artifact-capture.ts";
import { readBoundedFilePreview } from "../../packages/polyfill-connectors/src/bounded-file-preview.ts";
import {
	type EnumerationScope,
	projectDirMatchesSourceRoots,
	readEnumerationScope,
	scopeBoundsEnumeration,
} from "../../packages/polyfill-connectors/src/collection-scope-enumeration.ts";
import { connectorDiagnostic } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import {
	type CollectContext,
	type RecordData,
	runConnector,
	type StreamScope,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	buildLocalCollectionCoverage,
	type LocalCollectionCoverage,
} from "../../packages/polyfill-connectors/src/local-collection-coverage.ts";
import {
	isLocalJsonlPhysicalCursorV1,
	type LocalJsonlPhysicalCursorV1,
	type LocalJsonlScanResult,
	LocalJsonlSourceReadError,
	LocalJsonlUnstableSourceError,
	scanLocalJsonl,
} from "../../packages/polyfill-connectors/src/local-jsonl-cursor.ts";
import {
	openLocalJsonl,
	plainJsonlBytes,
	plainJsonlName,
	selectJsonlFiles,
	statStoredJsonl,
} from "../../packages/polyfill-connectors/src/local-jsonl-file.ts";
import { LocalJsonlFramer } from "../../packages/polyfill-connectors/src/local-jsonl-framing.ts";
import {
	buildLocalSourceInventory,
	type KnownLocalStore,
	listDirectoryInventory,
	openInventoryFingerprintCursor,
	reportLocalInventory,
} from "../../packages/polyfill-connectors/src/local-source-inventory.ts";
import { moreToCome } from "../../packages/polyfill-connectors/src/more-to-come.ts";
import { isOutsideTimeRange } from "../../packages/polyfill-connectors/src/time-range.ts";
import { ZSTD_UNAVAILABLE } from "../../packages/polyfill-connectors/src/zstd-file.ts";
import {
	ATTACHMENT_PREVIEW_CHARS,
	applyProjectDirScope,
	BYTES_PER_MB,
	buildMemoryNoteRecord,
	buildSkillRecord,
	buildSlashCommandRecord,
	buildUsageRecord,
	extractContent,
	extractProse,
	isAnswerCard,
	isWordless,
	LINE_PROGRESS_INTERVAL,
	MESSAGE_CONTENT_PREVIEW_CHARS,
	makeEmptySessionAccumulator,
	mayHaveBeenStoredEmpty,
	mayHoldAnswerCard,
	mergeSessionObservations,
	parseCsvEnv,
	parseFrontmatter,
	queuedUserMessage,
	SESSION_DIR_PREFIX_RE,
	TOOL_RESULT_PREVIEW_CHARS,
	textPreview,
	wasStoredEmpty,
	toolBlockBody,
	widenSessionTimeRange,
	withPersonsAnswers,
} from "./parsers.ts";
import { validateRecord } from "./schemas.ts";
import {
	type SessionGroup,
	sessionGroups,
	sessionIdsOf,
} from "./session-groups.ts";
import type {
	ClaudeAnswerCards,
	ClaudeChildFileCursorV1,
	ClaudeChildStream,
	ClaudeCodeState,
	ClaudeJsonlGap,
	ClaudeMessagesCursorV1,
	ClaudeSessionFileCursorV1,
	ClaudeSourceGap,
	ContentPart,
	JsonlObject,
	JsonlObservations,
	SessionAccumulator,
} from "./types.ts";

export type { JsonlObservations } from "./types.ts";

// Literal values keep every emitted reason visible to the completeness scan.
const JSONL_GAP_SKIP_REASON: Record<ClaudeJsonlGap["reason"], string> = {
	malformed_jsonl_line: "malformed_jsonl_line",
	non_object_jsonl_record: "non_object_jsonl_record",
	truncated_jsonl_tail: "truncated_jsonl_tail",
};

const nowIso = (): string => new Date().toISOString();
const MD_FILE_RE = /\.md$/i;

export const CLAUDE_CODE_KNOWN_LOCAL_STORES: KnownLocalStore[] = [
	{
		store: "projects",
		relativePath: "projects",
		stream: "sessions",
		classification: "collect",
		reason: "declared transcript source",
	},
	{
		store: "skills",
		relativePath: "skills",
		stream: "skills",
		classification: "collect",
		reason: "declared user-authored skills source",
	},
	{
		store: "commands",
		relativePath: "commands",
		stream: "slash_commands",
		classification: "collect",
		reason: "declared user-authored slash commands source",
	},
	{
		store: "file_history",
		relativePath: "file-history",
		stream: "file_history",
		classification: "inventory_only",
		reason: "metadata-only until payload contract is approved",
	},
	{
		store: "context_mode",
		relativePath: "context-mode",
		stream: null,
		classification: "inventory_only",
		reason:
			"user-specific local convention; diagnostics only, not a general Claude Code stream",
	},
	{
		store: "cache",
		relativePath: "cache",
		stream: "cache_inventory",
		classification: "inventory_only",
		reason: "raw cache payloads may contain sensitive tool output",
	},
	{
		store: "backups",
		relativePath: "backups",
		stream: "backup_inventory",
		classification: "inventory_only",
		reason: "backup payloads require owner review before collection",
	},
	{
		store: "config",
		relativePath: "settings.json",
		stream: "config_inventory",
		classification: "inventory_only",
		reason: "configuration is inventoried without payload content",
	},
	{
		store: "stats_cache",
		relativePath: "stats-cache.json",
		stream: "usage",
		classification: "collect",
		reason: "declared aggregate usage-stats source",
	},
	{
		store: "auth",
		relativePath: "auth.json",
		stream: null,
		classification: "exclude",
		reason: "auth-adjacent credential material is never emitted",
	},
];

async function* iterJsonlLines(path: string): AsyncGenerator<JsonlObject> {
	const r = createFileReader({
		input: createReadStream(path, { encoding: "utf8" }),
		terminal: false,
	});
	for await (const line of r) {
		if (!line.trim()) {
			continue;
		}
		try {
			yield JSON.parse(line) as JsonlObject;
		} catch {
			/* skip malformed */
		}
	}
}

// ─── Per-file parse observations ────────────────────────────────────────

/** Running observations from a single JSONL file's lines. The session id
 *  tracks the current line unless a forced id is supplied for subagent files.
 *  Metadata is first-non-null within the file; timestamps widen to cover the
 *  full observed file span. */
export function makeJsonlObservations(
	forcedSessionId: string | null,
	subagentSessionId: string | null = null,
): JsonlObservations {
	return {
		sessionId: forcedSessionId || null,
		subagentSessionId,
		firstTimestamp: null,
		lastTimestamp: null,
		messageCount: 0,
		cwd: null,
		gitBranch: null,
		title: null,
		userType: null,
		entrypoint: null,
		version: null,
	};
}

/**
 * Fold one JSONL object into running observations. Pure, no emit. Top-level
 * agent JSONL files can contain lines for more than one session, so the
 * session id intentionally follows the current line unless a `forcedSessionId`
 * is set. Other metadata fields follow first-non-null semantics; timestamps
 * widen the observed [first, last] range.
 */
export function observeJsonlFields(
	obj: JsonlObject,
	obs: JsonlObservations,
	forcedSessionId: string | null,
): void {
	if (obj.sessionId && !forcedSessionId) {
		obs.sessionId = obj.sessionId;
	}
	if (obj.cwd && !obs.cwd) {
		obs.cwd = obj.cwd;
	}
	if (obj.gitBranch && !obs.gitBranch) {
		obs.gitBranch = obj.gitBranch;
	}
	if (obj.userType && !obs.userType) {
		obs.userType = obj.userType;
	}
	if (obj.entrypoint && !obs.entrypoint) {
		obs.entrypoint = obj.entrypoint;
	}
	if (obj.version && !obs.version) {
		obs.version = obj.version;
	}
	// `ai-title` is a session-scoped row (not a message), emitted at most once
	// per session by the CLI. Mirrors legacy `summarizeTranscript`'s
	// `type === 'ai-title' && row.aiTitle` first-non-null read.
	if (obj.type === "ai-title" && obj.aiTitle && !obs.title) {
		obs.title = obj.aiTitle;
	}
	if (obj.timestamp) {
		if (!obs.firstTimestamp || obj.timestamp < obs.firstTimestamp) {
			obs.firstTimestamp = obj.timestamp;
		}
		if (!obs.lastTimestamp || obj.timestamp > obs.lastTimestamp) {
			obs.lastTimestamp = obj.timestamp;
		}
	}
}

function updateSessionAccumulatorFromCurrentLine(
	sessionAccumulators: Map<string, SessionAccumulator>,
	projectDir: string,
	obs: JsonlObservations,
	obj: JsonlObject,
	messageCountDelta: number,
): void {
	if (!obs.sessionId) {
		return;
	}
	updateSessionAccumulator(sessionAccumulators, projectDir, {
		...obs,
		// `obs` goes on to the other sessions of the file. A title is about one.
		title: (obj.type === "ai-title" && obj.aiTitle) || null,
		firstTimestamp: obj.timestamp ?? null,
		lastTimestamp: obj.timestamp ?? null,
		messageCount: messageCountDelta,
	});
	// A name the person gave with `/rename` replaces any title; the last wins.
	const session = sessionAccumulators.get(
		obs.subagentSessionId ?? obs.sessionId,
	);
	if (session && obj.type === "custom-title" && obj.customTitle) {
		session.title = obj.customTitle;
	}
}

// ─── Type predicates ────────────────────────────────────────────────────

/**
 * Message cursor format. 2 = first format whose emitted messages carry
 * `prose`; a stored version 1 cursor forces one full re-read (see collect).
 * 3 = first format that states, for every file, which child streams have no
 * records for its committed lines (`unemitted_streams`, an empty list when
 * none). A version 2 cursor cannot say: a run that requested one stream
 * advanced the shared offset past lines the other never emitted. Its files
 * are replayed once for each requested stream (see `readChildFileCursors`).
 * 4 = first format whose messages include those typed while Claude works. It
 * made every version 3 file owe all its messages once more.
 * 5 = first format where a file can owe the typed messages alone. Two files can
 * hold the same message under two sessions, so sending one again can move it to
 * another conversation (see `readChildFileCursors`).
 * 6 = first format where a file can owe its question cards alone. A file that an
 * earlier format saved can hold cards that were sent without the person's words
 * (see `sendOwedCards`).
 * 7 = first format whose messages keep their words when these hold a control
 * character. Earlier formats stored such a message empty, so it is owed too.
 */
export const MESSAGES_CURSOR_VERSION = 7 as const;
const EMPTIED_MESSAGES_CURSOR_VERSION = 6 as const;
const CARDLESS_MESSAGES_CURSOR_VERSION = 5 as const;
const WHOLE_REPLAY_MESSAGES_CURSOR_VERSION = 4 as const;
const UNQUEUED_MESSAGES_CURSOR_VERSION = 3 as const;
const AMBIGUOUS_MESSAGES_CURSOR_VERSION = 2 as const;
/** Formats whose offsets a run that syncs messages can go on from. */
const MESSAGES_CURSOR_VERSIONS: ReadonlySet<unknown> = new Set([
	AMBIGUOUS_MESSAGES_CURSOR_VERSION,
	UNQUEUED_MESSAGES_CURSOR_VERSION,
	WHOLE_REPLAY_MESSAGES_CURSOR_VERSION,
	CARDLESS_MESSAGES_CURSOR_VERSION,
	EMPTIED_MESSAGES_CURSOR_VERSION,
	MESSAGES_CURSOR_VERSION,
]);

/**
 * Sessions cursor format. 2 = first format that read given names and counted
 * the messages typed while Claude works, but a given name could also reach
 * another session of the same file; 3 = the same for an automatic title; 4 =
 * first format without that fault. Older sessions are built from their files
 * once more. 5 = first format whose summaries were all sent: a place made from
 * the first format, change times alone, could hold some that never were. So
 * each summary beside an older format is sent once, without reading its files.
 */
const SESSIONS_CURSOR_VERSION = 5 as const;
/** Formats whose list of the summaries to make again can be believed. */
const SOUND_SESSIONS_CURSOR_VERSIONS: ReadonlySet<unknown> = new Set([
	4,
	SESSIONS_CURSOR_VERSION,
]);
const SESSIONS_CURSOR_VERSIONS: ReadonlySet<unknown> = new Set([
	1,
	2,
	3,
	...SOUND_SESSIONS_CURSOR_VERSIONS,
]);

export function isMessageType(type: string | undefined): boolean {
	return type === "user" || type === "assistant";
}

export function isAttachmentType(type: string | undefined): boolean {
	return (
		type === "attachment" ||
		type === "file-history-snapshot" ||
		type === "permission-mode" ||
		type === "last-prompt"
	);
}

// ─── Per-line record builders (pure) ────────────────────────────────────

/**
 * `imagePasteIds` is the CLI's own signal that a user message carries a
 * pasted image (see the `[Image #N]` placeholder convention in message
 * content parts). Legacy `hasPastedContent` read the equivalent signal
 * (`pastedContents`) off `history.jsonl`; transcripts carry it as this
 * array instead. A non-empty array means at least one paste; absence or an
 * empty array means none.
 */
function hasPastedContent(obj: JsonlObject): boolean {
	return Array.isArray(obj.imagePasteIds) && obj.imagePasteIds.length > 0;
}

export function buildMessageRecord(
	obj: JsonlObject,
	sessionId: string,
	uuid: string,
	subagentSessionId: string | null,
): RecordData {
	const said = withPersonsAnswers(obj);
	return {
		id: uuid,
		session_id: sessionId,
		parent_uuid: obj.parentUuid ?? null,
		role: obj.type ?? null,
		type: obj.type ?? null,
		content: textPreview(
			extractContent(said.message || said),
			MESSAGE_CONTENT_PREVIEW_CHARS,
		),
		prose: extractProse(said),
		timestamp: obj.timestamp || null,
		is_sidechain: obj.isSidechain ?? null,
		user_type: obj.userType ?? null,
		agent_id: obj.agentId ?? null,
		subagent_session_id: subagentSessionId,
		has_pasted_content: hasPastedContent(obj),
	};
}

/**
 * Full body for an inline attachment (tool_use/tool_result content already
 * resident in the parsed JSONL line), captured via `captureInlineArtifact`
 * the same way `emitToolResultFile` captures on-disk tool-result bodies. Null
 * capture context (no store wired) or empty content both return no blob_ref,
 * exactly as the file-backed path does — see artifact-capture.ts's own
 * `unavailable` status.
 */
async function captureAttachmentBody(
	content: string | null,
	recordKey: string,
	captureContext: ArtifactCaptureContext | null,
): Promise<{
	artifact_capture: ArtifactCaptureStatus | null;
	artifact_sha256: string | null;
	blob_ref: null;
}> {
	if (!content) {
		return { artifact_capture: null, artifact_sha256: null, blob_ref: null };
	}
	const captured = await captureInlineArtifact({
		content,
		context: captureContext,
		mimeType: "text/plain",
		recordKey,
		stream: "attachments",
	});
	return {
		artifact_capture: captured.status,
		artifact_sha256: captured.sha256,
		blob_ref: null,
	};
}

export async function buildAttachmentRecord(
	obj: JsonlObject,
	sessionId: string,
	uuid: string,
	captureContext: ArtifactCaptureContext | null = null,
): Promise<RecordData> {
	const att = obj.attachment || {};
	const content = extractContent(att) || extractContent(obj);
	const previewResult = safeTextPreview(content, ATTACHMENT_PREVIEW_CHARS);
	const capture = await captureAttachmentBody(content, uuid, captureContext);
	return {
		id: uuid,
		session_id: sessionId,
		parent_uuid: obj.parentUuid ?? null,
		event_type: obj.type ?? null,
		hook_name: att.hookName || null,
		tool_use_id: att.toolUseID || null,
		content_preview: previewResult.preview,
		content_binary_reason:
			previewResult.kind === "binary" ? previewResult.reason : null,
		content_bytes: null,
		timestamp: obj.timestamp || null,
		...capture,
	};
}

/**
 * One attachment record per `tool_use` / `tool_result` block in a message.
 * The message record keeps only a `[tool_use: Name]` placeholder; this record
 * holds the tool name, a preview, and the complete body in the artifact
 * spool. The id is stable per block, so a re-derivation upserts.
 */
async function buildToolBlockRecords(
	obj: JsonlObject,
	sessionId: string,
	uuid: string,
	captureContext: ArtifactCaptureContext | null,
): Promise<RecordData[]> {
	const content = (obj.message as { content?: unknown } | undefined)?.content;
	if (!Array.isArray(content)) {
		return [];
	}
	const records: RecordData[] = [];
	for (const [index, part] of content.entries()) {
		const block = part as ContentPart | null;
		if (block?.type !== "tool_use" && block?.type !== "tool_result") {
			continue;
		}
		const id = `${uuid}:${block.type}:${index}`;
		const body = toolBlockBody(block);
		const preview = safeTextPreview(body, ATTACHMENT_PREVIEW_CHARS);
		records.push({
			id,
			session_id: sessionId,
			parent_uuid: uuid,
			event_type: block.type,
			hook_name: null,
			tool_use_id:
				(block.type === "tool_use" ? block.id : block.tool_use_id) ?? null,
			tool_name: block.type === "tool_use" ? (block.name ?? null) : null,
			content_preview: preview.preview,
			content_binary_reason: preview.kind === "binary" ? preview.reason : null,
			content_bytes: Buffer.byteLength(body, "utf8"),
			timestamp: obj.timestamp || null,
			// One capture at a time: a block body can be many MB of tool output.
			...(await captureAttachmentBody(body, id, captureContext)),
		});
	}
	return records;
}

// ─── Per-line dispatcher ────────────────────────────────────────────────

/** Injected deps threaded through every per-line emit helper. Mirrors the
 *  codex/gmail pattern: one stable bag so parseJsonlFile becomes pure
 *  orchestration and the helper is individually testable. */
export interface LineEmitDeps {
	/** Artifact spool + outbox for full-fidelity attachment-body capture.
	 *  Null/omitted disables it — records still emit, with `artifact_capture:
	 *  "unavailable"` (see captureInlineArtifact). */
	captureContext?: ArtifactCaptureContext | null;
	/** Records which inline bodies remain owed. Null/omitted: none tracked. */
	captureLedger?: ArtifactCaptureLedger | null;
	emitRecord: (stream: string, data: RecordData) => Promise<void>;
	/** True for the id of a record that belongs to another transcript. */
	isElsewhere?: ((uuid: string) => boolean) | undefined;
	/** Count a message without words, but do not send it. */
	leaveOutWordless?: boolean;
	requested: Map<string, StreamScope>;
}

function isWordlessMessage(obj: JsonlObject): boolean {
	const message = isMessageType(obj.type) ? obj : queuedUserMessage(obj);
	return message !== null && isWordless(message);
}

/**
 * A message that holds only a tool call, its result or thinking leads to the
 * attachments. Without these it is noise, unless it was chosen by its ID.
 */
function leavesOutWordless(
	requested: ReadonlyMap<string, StreamScope>,
): boolean {
	return (
		isWholeKindRequested(requested, "messages") && !requested.has("attachments")
	);
}

export interface ProcessJsonlLineArgs {
	/**
	 * When `true`, update `obs` (including `obs.messageCount`) but do not
	 * emit message/attachment records. Used by the parent-first two-pass
	 * orchestration: pass 1 builds session accumulators silently, pass 2
	 * emits messages/attachments after sessions have landed.
	 */
	buildOnly?: boolean;
	deps: LineEmitDeps;
	obj: JsonlObject;
	obs: JsonlObservations;
}

/**
 * Dispatch one JSONL line. The caller is expected to have already folded
 * the object into `obs` via `observeJsonlFields` so `obs.sessionId` is
 * pinned before this runs.
 *
 * Invariants:
 *   - No session id yet (malformed rollout order) → no emits.
 *   - message types ("user", "assistant") → bump `obs.messageCount`
 *     unconditionally, emit only if the `messages` stream is requested. An
 *     attachment line that holds a message typed while Claude works counts
 *     as a user message too (see `queuedUserMessage`). With `leaveOutWordless`,
 *     a message without words is counted but not emitted.
 *   - attachment types (attachment, file-history-snapshot,
 *     permission-mode, last-prompt) → emit only if the `attachments`
 *     stream is requested.
 *   - Any other type → silent no-op (metadata-only lines like the
 *     `summary` header).
 *   - message lines also emit one attachment record per tool_use /
 *     tool_result block when the `attachments` stream is requested.
 *   - No uuid → no record (uuid is the emitted record id).
 *
 * Returns true when an attachment body from this line was not captured
 * although capture is enabled, so the caller must not settle the line.
 */
export async function processJsonlLine({
	buildOnly,
	deps,
	obj,
	obs,
}: ProcessJsonlLineArgs): Promise<boolean> {
	const { sessionId } = obs;
	if (!sessionId) {
		return false;
	}
	const { uuid, type } = obj;
	const isMessage = isMessageType(type);
	const message = isMessage ? obj : queuedUserMessage(obj);
	if (uuid && (isMessage || isAttachmentType(type)) && deps.isElsewhere?.(uuid))
		return false;
	if (message) {
		obs.messageCount += 1;
	}
	if (buildOnly || !uuid) {
		return false;
	}
	if (message && deps.requested.has("messages")) {
		if (!(deps.leaveOutWordless && isWordless(message)))
			await deps.emitRecord(
				"messages",
				buildMessageRecord(message, sessionId, uuid, obs.subagentSessionId),
			);
	}
	if (!deps.requested.has("attachments")) {
		return false;
	}
	const captureContext = deps.captureContext ?? null;
	const attachments = isMessage
		? await buildToolBlockRecords(obj, sessionId, uuid, captureContext)
		: isAttachmentType(type)
			? [await buildAttachmentRecord(obj, sessionId, uuid, captureContext)]
			: [];
	let bodyOwed = false;
	for (const record of attachments) {
		await deps.emitRecord("attachments", record);
		const status = record.artifact_capture as ArtifactCaptureStatus | null;
		if (status && deps.captureLedger) {
			deps.captureLedger.record(record.id as string, status);
			bodyOwed ||= deps.captureLedger.isOutstanding(record.id as string);
		}
	}
	return bodyOwed;
}

// ─── Sessions pass (I/O-free) ───────────────────────────────────────────

export interface EmitSessionsFromAccumulatorsArgs {
	emitRecord: (stream: string, data: RecordData) => Promise<void>;
	requested: Map<string, StreamScope>;
	sessionAccumulators: Map<string, SessionAccumulator>;
}

/**
 * I/O-free sessions emitter: given a fully-built accumulator map, emit
 * one `sessions` record per accumulator.
 *
 * Invariants:
 *   - Gated by `requested.has("sessions")` — no emit when off.
 *   - One record per session id; accumulator-map order is preserved so
 *     downstream sees sessions in insertion order (per-JS-Map semantics).
 *   - The record is a shallow copy — mutating the accumulator after this
 *     returns must not mutate the emitted record.
 */
export async function emitSessionsFromAccumulators({
	emitRecord,
	requested,
	sessionAccumulators,
}: EmitSessionsFromAccumulatorsArgs): Promise<void> {
	if (!requested.has("sessions")) {
		return;
	}
	for (const session of sessionAccumulators.values()) {
		await emitRecord("sessions", { ...session });
	}
}

// ─── Tool-results (attachments) ─────────────────────────────────────────

interface WalkToolResultsArgs {
	captureContext?: ArtifactCaptureContext | null;
	captureLedger?: ArtifactCaptureLedger | null;
	emit: CollectContext["emit"];
	emitRecord: (stream: string, data: RecordData) => Promise<void>;
	fileMtimes: Record<string, number>;
	newMtimes: Record<string, number>;
	projectDir: string;
	requested: Map<string, StreamScope>;
	sessionDir: string;
	sessionId: string;
}

export interface EmitToolResultFileArgs {
	captureContext?: ArtifactCaptureContext | null;
	/** Records which bodies remain owed, so their mtime is not checkpointed. */
	captureLedger?: ArtifactCaptureLedger | null;
	emitRecord: (stream: string, data: RecordData) => Promise<void>;
	full: string;
	projectDir: string;
	sessionId: string;
	st: Stats;
	toolResultsDir: string;
}

/**
 * Emit one tool-result attachment record, capturing its body when configured.
 *
 * Returns false when the source could not be read at all, so the caller can
 * withhold the checkpoint and let the next run retry. That signal is NOT the
 * same as the capture ledger: an unreadable file owes a retry even on a run
 * with no artifact stores wired, because not even the preview record was
 * emitted. Capture state alone cannot carry that, since the ledger is inert
 * when capture is disabled.
 */
export async function emitToolResultFile(
	args: EmitToolResultFileArgs,
): Promise<boolean> {
	// The bounded head prefix below is unchanged: it remains the record's
	// SEARCH PROJECTION, read without materialising a file that can be hundreds
	// of MB. What changes is that it is no longer the only copy — the complete
	// bytes now stream to the artifact spool and on to blob storage, so the
	// record is reconstructable rather than merely findable.
	const bounded = await readBoundedFilePreview(args.full);
	if (bounded === null) {
		// The file could not be read at all, so there is no preview to emit and no
		// capture to attempt. Returning silently here used to let the caller
		// checkpoint the file as enumerated, and a later readable run then skipped
		// it forever — the bytes were lost to a transient EACCES/EIO.
		//
		// Record the obligation explicitly instead. `unavailable` is the honest
		// status: nothing is durably held. The caller reads the ledger, withholds
		// this file's checkpoint, and the next run re-examines it. One unreadable
		// file still does not abort the session.
		args.captureLedger?.record(args.full, "unavailable");
		return false;
	}
	const rel = args.full.slice(args.toolResultsDir.length + 1);
	const previewResult = safeTextPreview(
		bounded.buffer,
		TOOL_RESULT_PREVIEW_CHARS,
	);
	const recordKey = `tool_result_file:${args.projectDir}/${args.sessionId}/${rel}`;
	// Capture before emit: a `blob_ref` is written only once the complete bytes
	// are durably held, so the record never claims a capture that is still in
	// flight.
	const captured = await captureFileArtifact({
		context: args.captureContext ?? null,
		mimeType: "application/octet-stream",
		path: args.full,
		recordKey,
		stream: "attachments",
	});
	// A body that is not durably held is still owed. The ledger keeps that
	// obligation off the file-mtime checkpoint so the next run retries it.
	args.captureLedger?.record(args.full, captured.status);
	await args.emitRecord("attachments", {
		id: recordKey,
		session_id: args.sessionId,
		parent_uuid: null,
		event_type: "tool_result_file",
		hook_name: null,
		tool_use_id: null,
		content_preview: previewResult.preview,
		content_binary_reason:
			previewResult.kind === "binary" ? previewResult.reason : null,
		content_bytes: args.st.size,
		timestamp: new Date(args.st.mtimeMs).toISOString(),
		artifact_capture: captured.status,
		artifact_sha256: captured.sha256,
	});
	return true;
}

interface ProcessToolResultArgs {
	captureContext?: ArtifactCaptureContext | null;
	captureLedger?: ArtifactCaptureLedger | null;
	emitRecord: (stream: string, data: RecordData) => Promise<void>;
	fileMtimes: Record<string, number>;
	full: string;
	newMtimes: Record<string, number>;
	projectDir: string;
	requested: Map<string, StreamScope>;
	sessionId: string;
	toolResultsDir: string;
}

async function processToolResultEntry(
	ent: Dirent,
	args: ProcessToolResultArgs,
): Promise<void> {
	if (!(ent.isFile() || ent.isSymbolicLink())) {
		return;
	}
	let st: Stats;
	try {
		st = statSync(args.full);
	} catch {
		return;
	}
	const mtime = st.mtimeMs;
	// An unchanged file is normally settled work. It is NOT settled when its
	// body is still owed: the prior run enumerated the preview but did not
	// durably hold the bytes, so skipping on mtime alone would bury the retry
	// behind a checkpoint that only a source rewrite could lift.
	//
	// The checkpoint VALUE, not its mere presence, is what answers this across
	// runs. The ledger is per-run, so a run that follows a failure starts with an
	// empty outstanding set; only a checkpoint that encodes "body durably held"
	// can prove the file is settled. A plain mtime — written by a run that had no
	// stores wired, or before this encoding existed — means the body state is
	// unknown, so the file is revisited ONCE and backfilled. See
	// `ArtifactCaptureLedger.isSettled`.
	const settled = args.captureLedger
		? args.captureLedger.isSettled(args.full, args.fileMtimes[args.full], mtime)
		: args.fileMtimes[args.full] === mtime;
	if (settled) {
		args.newMtimes[args.full] = args.fileMtimes[args.full] ?? mtime;
		return;
	}
	if (!args.requested.has("attachments")) {
		// This pass sends no attachments, so it must not mark the file as done: a
		// later run that includes them would skip it. Keep what was known before.
		const prior = args.fileMtimes[args.full];
		if (prior !== undefined) args.newMtimes[args.full] = prior;
		return;
	}
	const emitted = await emitToolResultFile({
		captureContext: args.captureContext ?? null,
		captureLedger: args.captureLedger ?? null,
		emitRecord: args.emitRecord,
		full: args.full,
		toolResultsDir: args.toolResultsDir,
		projectDir: args.projectDir,
		sessionId: args.sessionId,
		st,
	});
	if (!emitted) {
		// The source was unreadable, so nothing was enumerated and nothing was
		// captured. Leave NO checkpoint: the absent entry is the retry obligation,
		// and it survives a run with capture disabled, where the ledger is inert.
		return;
	}
	// Checkpoint only once the body is no longer owed. Withholding the value for
	// an outstanding artifact is what makes the next run retry this file while
	// every captured sibling stays settled.
	//
	// The value written must be the one `isSettled` accepts: a captured body gets
	// the stronger encoding, so the NEXT run recognises it and skips the file.
	// Writing the plain mtime here instead would make every successfully captured
	// file read as "body state unknown" forever, re-reading it on every run.
	if (!(args.captureLedger?.isOutstanding(args.full) ?? false)) {
		args.newMtimes[args.full] =
			args.captureLedger?.checkpointValue(args.full, mtime) ?? mtime;
	}
}

async function walkToolResults(args: WalkToolResultsArgs): Promise<void> {
	const {
		sessionDir,
		sessionId,
		projectDir,
		requested,
		emitRecord,
		fileMtimes,
		newMtimes,
	} = args;
	const toolResultsDir = join(sessionDir, "tool-results");
	try {
		await readdir(toolResultsDir);
	} catch {
		return;
	}
	const walk = async (dir: string): Promise<void> => {
		let items: Dirent[];
		try {
			items = await readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const ent of items) {
			const full = join(dir, ent.name);
			if (ent.isDirectory()) {
				await walk(full);
				continue;
			}
			await processToolResultEntry(ent, {
				captureContext: args.captureContext ?? null,
				captureLedger: args.captureLedger ?? null,
				full,
				toolResultsDir,
				projectDir,
				sessionId,
				requested,
				emitRecord,
				fileMtimes,
				newMtimes,
			});
		}
	};
	await walk(toolResultsDir);
}

// ─── Recursive file walking ─────────────────────────────────────────────

async function readFilesRecursively(
	rootDir: string,
	predicate: (ent: Dirent) => boolean,
	onDirectoryError?: DirectoryReadFailure,
	onSymlink?: SymlinkSkipped,
): Promise<Array<{ fullPath: string; relPath: string }>> {
	const out: Array<{ fullPath: string; relPath: string }> = [];
	const walk = async (dir: string, prefix: string): Promise<void> => {
		// Fail closed on an unreadable directory — see `readLocalDirOrFailClosed`.
		// A missing directory (ENOENT) is honestly empty; an unreadable one is a
		// source-boundary failure and must never be reported as "no files".
		let items: Dirent[] | null;
		let symlinkRoot = false;
		try {
			symlinkRoot = Boolean(onSymlink && (await lstat(dir)).isSymbolicLink());
			items = symlinkRoot ? null : await readLocalDirOrFailClosed(dir);
		} catch (error) {
			if (isRecord(error) && error.code === "ENOENT") return;
			if (!onDirectoryError) throw error;
			await onDirectoryError(dir, error);
			return;
		}
		if (symlinkRoot) {
			await onSymlink?.(dir);
			return;
		}
		if (items === null) {
			return;
		}
		for (const ent of items.sort((a, b) => a.name.localeCompare(b.name))) {
			if (ent.name.startsWith(".")) {
				continue;
			}
			const relPath = prefix ? `${prefix}/${ent.name}` : ent.name;
			const fullPath = join(dir, ent.name);
			if (onSymlink && ent.isSymbolicLink()) {
				await onSymlink(fullPath);
				continue;
			}
			if (ent.isDirectory()) {
				await walk(fullPath, relPath);
				continue;
			}
			if (predicate(ent)) {
				out.push({ fullPath, relPath });
			}
		}
	};
	await walk(rootDir, "");
	return out;
}

// ─── JSONL-file parsing ─────────────────────────────────────────────────

function updateSessionAccumulator(
	sessionAccumulators: Map<string, SessionAccumulator>,
	projectDir: string,
	obs: JsonlObservations,
): void {
	// A subagent transcript contributes to its OWN accumulator (keyed by the
	// file-basename-derived subagentSessionId), not the parent's — the parent
	// session's own accumulator is built from the parent's own top-level file.
	const sessionId = obs.subagentSessionId ?? obs.sessionId;
	if (!sessionId) {
		return;
	}
	const acc =
		sessionAccumulators.get(sessionId) ??
		makeEmptySessionAccumulator(
			sessionId,
			projectDir,
			obs.subagentSessionId ? "subagent" : "session",
			obs.subagentSessionId ? obs.sessionId : null,
		);
	mergeSessionObservations(acc, {
		cwd: obs.cwd,
		entrypoint: obs.entrypoint,
		gitBranch: obs.gitBranch,
		title: obs.title,
		userType: obs.userType,
		version: obs.version,
	});
	widenSessionTimeRange(acc, obs.firstTimestamp, obs.lastTimestamp);
	acc.message_count += obs.messageCount;
	sessionAccumulators.set(sessionId, acc);
}

interface ParseJsonlFileArgs {
	/** When true, line-level message/attachment emits are suppressed.
	 *  Used by the parent-first two-pass orchestration — pass 1 scans
	 *  to populate accumulators silently; pass 2 replays the scan to
	 *  emit the per-line records after sessions have landed. */
	buildOnly: boolean;
	emit: CollectContext["emit"];
	emitRecord: (stream: string, data: RecordData) => Promise<void>;
	forcedSessionId: string | null;
	path: string;
	projectDir: string;
	requested: Map<string, StreamScope>;
	sessionAccumulators: Map<string, SessionAccumulator>;
	/** File-basename-derived subagent session id (see JsonlObservations). */
	subagentSessionId: string | null;
}

async function parseJsonlFile(
	args: ParseJsonlFileArgs,
): Promise<string | null> {
	const {
		buildOnly,
		path,
		projectDir,
		requested,
		emit,
		emitRecord,
		sessionAccumulators,
		forcedSessionId,
		subagentSessionId,
	} = args;
	const obs: JsonlObservations = makeJsonlObservations(
		forcedSessionId,
		subagentSessionId,
	);
	let lineCount = 0;

	for await (const obj of iterJsonlLines(path)) {
		lineCount += 1;
		if (!buildOnly && lineCount % LINE_PROGRESS_INTERVAL === 0) {
			connectorDiagnostic("claude_code", "lines_parsed", {
				lines_parsed: lineCount,
			});
			await emit({
				type: "PROGRESS",
				message: `Reading a large Claude Code conversation (${lineCount} lines so far)`,
			});
		}
		const messageCountBeforeLine = obs.messageCount;
		observeJsonlFields(obj, obs, forcedSessionId);
		await processJsonlLine({
			buildOnly,
			deps: { emitRecord, requested },
			obj,
			obs,
		});
		if (buildOnly) {
			updateSessionAccumulatorFromCurrentLine(
				sessionAccumulators,
				projectDir,
				obs,
				obj,
				obs.messageCount - messageCountBeforeLine,
			);
		}
	}
	return obs.sessionId;
}

// ─── Skills + slash commands ────────────────────────────────────────────

interface EmitSkillsArgs {
	coverage?: LocalCollectionCoverage | undefined;
	claudeHome: string;
	emitRecord: (stream: string, data: RecordData) => Promise<void>;
	fileMtimes: Record<string, number>;
	newMtimes: Record<string, number>;
	requested: Map<string, StreamScope>;
}

/**
 * Read a local directory, distinguishing legitimate absence from failure.
 *
 * `null` means the directory genuinely does not exist (ENOENT) — an owner who
 * has no `~/.claude/skills` truly has no skills, and an empty enumeration is
 * the honest answer.
 *
 * Any OTHER error (EACCES, EPERM, ENOTDIR, EIO) means the enumeration did not
 * happen. The filesystem is this connector's entire source of truth, so an
 * unreadable directory is a source-boundary failure, not evidence of emptiness.
 * It THROWS rather than returning empty.
 *
 * WHY: reproduced before this guard — a `chmod 000` on a skills directory
 * holding a real skill produced 0 records, ZERO skips, no error, and a STATE
 * checkpoint carrying an empty cursor. The run silently recorded "this owner
 * has no skills" as fact. Never treat an unreadable directory as "zero files,
 * complete". This mirrors codex's `listIfExists`, which already fails closed.
 */
async function readLocalDirOrFailClosed(dir: string): Promise<Dirent[] | null> {
	try {
		return await readdir(dir, { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
			return null;
		}
		throw error;
	}
}

/**
 * Content-hash gate for the markdown streams (skills, slash_commands,
 * memory_notes).
 *
 * These files are small and already read in full to build their record, so
 * hashing the bytes we just read costs nothing extra and is strictly stronger
 * than the mtime equality this replaces.
 *
 * WHY mtime alone was wrong: mtime is owner-controlled metadata, not a content
 * fact. `git checkout` and `rsync --times` both restore a previous mtime onto
 * genuinely different bytes, and the old gate then skipped the file forever —
 * reproduced directly: a SKILL.md whose body changed completely, with its mtime
 * restored, emitted zero records on the next run. Silent data loss.
 *
 * The stored value stays a `number` so the existing `file_mtimes` cursor shape
 * is untouched: a 52-bit prefix of the SHA-256 is an exact integer in a double
 * and never collides in practice at these file counts. A cursor written by the
 * old mtime-based build simply mismatches the new hash once and the file is
 * re-emitted — a one-time re-read, never a miss.
 */
function contentGateValue(text: string): number {
	const digest = createHash("sha256").update(text, "utf8").digest();
	// Take 52 bits — the largest integer width a JS double holds exactly — by
	// dividing rather than shifting (Biome bans bitwise operators here).
	// `2n ** 12n` drops the low 12 bits of the leading 64.
	return Number(digest.readBigUInt64BE(0) / 4096n);
}

/**
 * Record this file's content gate and report whether it is unchanged since the
 * cursor. Callers MUST have the file's text already — the gate is a fact about
 * bytes, never about metadata.
 */
function markFileContentAndShouldSkip(
	fileMtimes: Record<string, number>,
	newMtimes: Record<string, number>,
	path: string,
	text: string,
): boolean {
	const gate = contentGateValue(text);
	newMtimes[path] = gate;
	return fileMtimes[path] === gate;
}

async function readBoundedUtf8(path: string): Promise<string | null> {
	const preview = await readBoundedFilePreview(path);
	// A record with a forbidden control character is refused, so such a file was
	// never stored. Without them its content gate differs, and it is sent once.
	return preview
		? stripForbiddenControlChars(preview.buffer.toString("utf8"))
		: null;
}

interface EmitUsageArgs {
	coverage?: LocalCollectionCoverage | undefined;
	claudeHome: string;
	emitRecord: (stream: string, data: RecordData) => Promise<void>;
	fileMtimes: Record<string, number>;
	newMtimes: Record<string, number>;
	requested: Map<string, StreamScope>;
}

/**
 * `stats-cache.json` re-derives its full aggregate on every write (the CLI
 * owns the file; the connector never sees a diff), so this follows the same
 * whole-file content-gate pattern as skills/slash_commands/memory_notes
 * rather than an incremental cursor — see §6 "per-record fingerprint
 * cursors" in the authoring guide (this is the single-record case of that
 * pattern: one record, gated on the one file's content).
 *
 * That one record holds all totals, so it is sent only from a file that was
 * read whole. Without a file there is nothing to send. Anything else that is
 * wrong with it throws, and the caller reports it and keeps the old position.
 */
async function emitUsage({
	coverage,
	claudeHome,
	requested,
	emitRecord,
	fileMtimes,
	newMtimes,
}: EmitUsageArgs): Promise<void> {
	if (!requested.has("usage")) return;
	const statsPath = join(claudeHome, "stats-cache.json");
	let raw = "";
	try {
		for await (const chunk of createReadStream(statsPath, "utf8")) raw += chunk;
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return;
		throw error;
	}
	const record = buildUsageRecord(JSON.parse(raw));
	if (markFileContentAndShouldSkip(fileMtimes, newMtimes, statsPath, raw)) {
		coverage?.unchanged("usage", record);
		return;
	}
	await emitRecord("usage", record);
}

async function emitSkills({
	coverage,
	claudeHome,
	requested,
	emitRecord,
	fileMtimes,
	newMtimes,
}: EmitSkillsArgs): Promise<void> {
	if (!requested.has("skills")) {
		return;
	}
	const skillsDir = join(claudeHome, "skills");
	const entries = await readLocalDirOrFailClosed(skillsDir);
	if (entries === null) {
		return;
	}
	for (const ent of entries) {
		if (!(ent.isDirectory() || ent.isSymbolicLink())) {
			continue;
		}
		if (ent.name.startsWith(".")) {
			continue;
		}
		const skillPath = join(skillsDir, ent.name, "SKILL.md");
		let st: ReturnType<typeof statSync>;
		let raw: string | null;
		try {
			st = statSync(skillPath);
		} catch {
			coverage?.incomplete("skills");
			continue;
		}
		// Read BEFORE gating: the gate is a fact about content, so the bytes must
		// be in hand to compute it. These files are small and were already read to
		// build the record, so this reorder costs no extra I/O.
		try {
			raw = await readBoundedUtf8(skillPath);
		} catch {
			coverage?.incomplete("skills");
			continue;
		}
		if (raw === null) {
			coverage?.incomplete("skills");
			continue;
		}
		const { frontmatter, body } = parseFrontmatter(raw);
		const record = buildSkillRecord({
			name: ent.name,
			frontmatter,
			body,
			path: skillPath,
			mtimeMs: st.mtimeMs,
		});
		if (markFileContentAndShouldSkip(fileMtimes, newMtimes, skillPath, raw)) {
			coverage?.unchanged("skills", record);
			continue;
		}
		await emitRecord("skills", record);
	}
}

interface ProcessSlashCommandArgs {
	coverage?: LocalCollectionCoverage | undefined;
	emitRecord: (stream: string, data: RecordData) => Promise<void>;
	fileMtimes: Record<string, number>;
	full: string;
	name: string;
	newMtimes: Record<string, number>;
	prefix: string;
}

async function processSlashCommandFile(
	args: ProcessSlashCommandArgs,
): Promise<void> {
	if (!args.name.endsWith(".md")) {
		return;
	}
	let st: ReturnType<typeof statSync>;
	let raw: string | null;
	try {
		st = statSync(args.full);
	} catch {
		args.coverage?.incomplete("slash_commands");
		return;
	}
	// Content gate, not mtime — see `markFileContentAndShouldSkip`. Read first.
	try {
		raw = await readBoundedUtf8(args.full);
	} catch {
		args.coverage?.incomplete("slash_commands");
		return;
	}
	if (raw === null) {
		args.coverage?.incomplete("slash_commands");
		return;
	}
	const { frontmatter, body } = parseFrontmatter(raw);
	const base = basename(args.name, ".md");
	const idPath = args.prefix ? `${args.prefix}/${base}` : base;
	const record = buildSlashCommandRecord({
		idPath,
		base,
		frontmatter,
		body,
		path: args.full,
		mtimeMs: st.mtimeMs,
	});
	if (
		markFileContentAndShouldSkip(
			args.fileMtimes,
			args.newMtimes,
			args.full,
			raw,
		)
	) {
		args.coverage?.unchanged("slash_commands", record);
		return;
	}
	await args.emitRecord("slash_commands", record);
}

async function emitSlashCommands({
	coverage,
	claudeHome,
	requested,
	emitRecord,
	fileMtimes,
	newMtimes,
}: EmitSkillsArgs): Promise<void> {
	if (!requested.has("slash_commands")) {
		return;
	}
	const commandsDir = join(claudeHome, "commands");
	const walk = async (dir: string, prefix: string): Promise<void> => {
		// Fail closed on an unreadable directory — see `readLocalDirOrFailClosed`.
		// A missing directory (ENOENT) is honestly empty; an unreadable one is a
		// source-boundary failure and must never be reported as "no files".
		const items = await readLocalDirOrFailClosed(dir);
		if (items === null) {
			return;
		}
		for (const ent of items) {
			if (ent.name.startsWith(".")) {
				continue;
			}
			const full = join(dir, ent.name);
			if (ent.isDirectory()) {
				await walk(full, prefix ? `${prefix}/${ent.name}` : ent.name);
				continue;
			}
			if (!(ent.isFile() || ent.isSymbolicLink())) {
				continue;
			}
			await processSlashCommandFile({
				coverage,
				full,
				name: ent.name,
				prefix,
				emitRecord,
				fileMtimes,
				newMtimes,
			});
		}
	};
	await walk(commandsDir, "");
}

// ─── Project memory notes ───────────────────────────────────────────────

interface EmitProjectMemoryNotesArgs {
	coverage?: LocalCollectionCoverage | undefined;
	emitRecord: (stream: string, data: RecordData) => Promise<void>;
	fileMtimes: Record<string, number>;
	newMtimes: Record<string, number>;
	projectDir: string;
	projectPath: string;
	requested: Map<string, StreamScope>;
}

async function emitProjectMemoryNotes({
	coverage,
	emitRecord,
	fileMtimes,
	newMtimes,
	projectDir,
	projectPath,
	requested,
}: EmitProjectMemoryNotesArgs): Promise<void> {
	if (!requested.has("memory_notes")) {
		return;
	}
	const memoryDir = join(projectPath, "memory");
	const files = await readFilesRecursively(
		memoryDir,
		(ent) =>
			(ent.isFile() || ent.isSymbolicLink()) && MD_FILE_RE.test(ent.name),
	);
	for (const { fullPath, relPath } of files) {
		let st: ReturnType<typeof statSync>;
		let raw: string | null;
		try {
			st = statSync(fullPath);
		} catch {
			coverage?.incomplete("memory_notes");
			continue;
		}
		// Content gate, not mtime — see `markFileContentAndShouldSkip`. Read first.
		try {
			raw = await readBoundedUtf8(fullPath);
		} catch {
			coverage?.incomplete("memory_notes");
			continue;
		}
		if (raw === null) {
			coverage?.incomplete("memory_notes");
			continue;
		}
		const { frontmatter, body } = parseFrontmatter(raw);
		const record = buildMemoryNoteRecord({
			projectDir,
			relPath,
			frontmatter,
			body,
			path: fullPath,
			mtimeMs: st.mtimeMs,
		});
		if (markFileContentAndShouldSkip(fileMtimes, newMtimes, fullPath, raw)) {
			coverage?.unchanged("memory_notes", record);
			continue;
		}
		await emitRecord("memory_notes", record);
	}
}

// ─── Projects directory scan ────────────────────────────────────────────

type SymlinkSkipped = (path: string) => Promise<void>;

type DirectoryReadFailure = (path: string, error: unknown) => Promise<void>;

export interface ScanProjectDirsArgs {
	coverage?: LocalCollectionCoverage | undefined;
	/** Artifact spool + outbox for full-fidelity body capture. Null disables it. */
	captureContext?: ArtifactCaptureContext | null;
	/** Bodies still owed, kept off the file-mtime checkpoint so they retry. */
	captureLedger?: ArtifactCaptureLedger | null;
	scope?: EnumerationScope | null;
	onSymlink?: SymlinkSkipped;
	onDirectoryError?: DirectoryReadFailure;
	baseDir: string;
	/** Threaded through to parseJsonlFile/processJsonlLine so pass 1 is
	 *  silent (accumulator-only) and pass 2 emits messages/attachments. */
	buildOnly: boolean;
	emit: CollectContext["emit"];
	emitRecord: (stream: string, data: RecordData) => Promise<void>;
	fileMtimes: Record<string, number>;
	memoryNoteMtimes?: Record<string, number>;
	newMemoryNoteMtimes?: Record<string, number>;
	newMtimes: Record<string, number>;
	requested: Map<string, StreamScope>;
	sessionAccumulators: Map<string, SessionAccumulator>;
	/** Use the established memory/tool-result walkers without re-reading JSONL. */
	skipJsonl?: boolean;
	/** Transcripts left for a later run; their tool results wait with them. */
	deferredTranscripts?: ReadonlySet<string>;
}

const JSONL_SUFFIX_RE = /\.jsonl$/;

interface ProcessJsonlFileArgs {
	args: ScanProjectDirsArgs;
	forcedSessionId: string | null;
	path: string;
	projectDir: string;
}

async function processJsonlFile({
	args,
	forcedSessionId,
	path,
	projectDir,
}: ProcessJsonlFileArgs): Promise<void> {
	let st: ReturnType<typeof statSync>;
	try {
		st = statSync(path);
	} catch {
		return;
	}
	const mtime = st.mtimeMs;
	if (args.fileMtimes[path] === mtime) {
		args.newMtimes[path] = mtime;
		return;
	}
	connectorDiagnostic("claude_code", "file_parse_started", {
		file_size_mb: (st.size / BYTES_PER_MB).toFixed(1),
		pass: args.buildOnly ? "index" : "emit",
	});
	await args.emit({
		type: "PROGRESS",
		message:
			st.size < BYTES_PER_MB / 10
				? "Reading a Claude Code conversation file"
				: `Reading a ${(st.size / BYTES_PER_MB).toFixed(1)} MB Claude Code conversation file`,
	});
	// A subagent file (forcedSessionId set) carries its own stable identity in
	// its basename (e.g. "agent-abc.jsonl" -> "agent-abc"), independent of any
	// sessionId value inside its JSONL lines — mirrors legacy listTranscripts'
	// `entry.replace(/\.jsonl$/, '')`.
	const subagentSessionId = forcedSessionId
		? basename(path).replace(JSONL_SUFFIX_RE, "")
		: null;
	await parseJsonlFile({
		buildOnly: args.buildOnly,
		emit: args.emit,
		emitRecord: args.emitRecord,
		subagentSessionId,
		forcedSessionId,
		path,
		projectDir,
		requested: args.requested,
		sessionAccumulators: args.sessionAccumulators,
	});
	args.newMtimes[path] = mtime;
}

async function processTopLevelJsonl(
	entries: Dirent[],
	projectPath: string,
	projectDir: string,
	args: ScanProjectDirsArgs,
): Promise<void> {
	const topJsonl = entries
		.filter((e) => e.isFile() && e.name.endsWith(".jsonl"))
		.map((e) => e.name);
	for (const f of topJsonl) {
		await processJsonlFile({
			args,
			forcedSessionId: null,
			path: join(projectPath, f),
			projectDir,
		});
	}
}

/**
 * A workflow run writes its steps to `subagents/workflows/<run>/journal.jsonl`,
 * beside the transcripts of its agents. It holds no conversation. Positions and
 * gaps saved for one by an earlier version are dropped where they are read.
 */
function isWorkflowJournal(path: string): boolean {
	return basename(path) === "journal.jsonl";
}

/** A link that stands for a transcript, plain or compressed, or for its folder. */
function isTranscriptLink(entry: Dirent): boolean {
	return (
		entry.isSymbolicLink() &&
		(plainJsonlName(entry.name) !== undefined ||
			SESSION_DIR_PREFIX_RE.test(entry.name))
	);
}

async function readSubagentFiles(
	subagentsDir: string,
	onDirectoryError?: DirectoryReadFailure,
	onSymlink?: SymlinkSkipped,
): Promise<string[]> {
	const links = new Set<string>();
	const files = await readFilesRecursively(
		subagentsDir,
		(ent) => ent.isFile() && plainJsonlName(ent.name) !== undefined,
		onDirectoryError,
		async (path) => {
			links.add(relative(subagentsDir, path));
			await onSymlink?.(path);
		},
	);
	// A transcript stored in both forms is one; one beside a link is the link's.
	const plain = files.map(({ relPath }) => plainJsonlName(relPath) as string);
	return [...new Set(plain)].filter(
		(relPath) => !(links.has(relPath) || isWorkflowJournal(relPath)),
	);
}

async function processSessionDir(
	sessEnt: Dirent,
	projectPath: string,
	projectDir: string,
	args: ScanProjectDirsArgs,
): Promise<void> {
	const sessionId = sessEnt.name;
	const sessionDir = join(projectPath, sessionId);

	if (!args.skipJsonl) {
		// subagents/*.jsonl → parse as messages belonging to this session.
		const subagentsDir = join(sessionDir, "subagents");
		const subFiles = await readSubagentFiles(
			subagentsDir,
			args.onDirectoryError,
			args.onSymlink,
		);
		for (const f of subFiles) {
			await processJsonlFile({
				args,
				forcedSessionId: sessionId,
				path: join(subagentsDir, f),
				projectDir,
			});
		}
	}

	// tool-results/*.txt → attachments with event_type=tool_result_file.
	await walkToolResults({
		captureContext: args.captureContext ?? null,
		captureLedger: args.captureLedger ?? null,
		sessionDir,
		sessionId,
		projectDir,
		requested: args.requested,
		emit: args.emit,
		emitRecord: args.emitRecord,
		fileMtimes: args.fileMtimes,
		newMtimes: args.newMtimes,
	});
}

async function scanProjectDir(
	projectDir: string,
	args: ScanProjectDirsArgs,
): Promise<void> {
	const projectPath = join(args.baseDir, projectDir);
	let entries: Dirent[];
	try {
		entries = await readdir(projectPath, { withFileTypes: true });
	} catch (error) {
		await args.onDirectoryError?.(projectPath, error);
		return;
	}
	for (const entry of entries)
		if (isTranscriptLink(entry))
			await args.onSymlink?.(join(projectPath, entry.name));
	if (
		args.requested.has("memory_notes") &&
		(args.buildOnly || args.skipJsonl)
	) {
		await emitProjectMemoryNotes({
			coverage: args.coverage,
			projectDir,
			projectPath,
			requested: args.requested,
			emitRecord: args.emitRecord,
			fileMtimes: args.memoryNoteMtimes ?? {},
			newMtimes: args.newMemoryNoteMtimes ?? {},
		});
	}
	if (!args.skipJsonl) {
		await processTopLevelJsonl(entries, projectPath, projectDir, args);
	}

	const sessionDirs = entries.filter(
		(e) => e.isDirectory() && SESSION_DIR_PREFIX_RE.test(e.name),
	);
	for (const sessEnt of sessionDirs) {
		const transcript = join(projectPath, `${sessEnt.name}.jsonl`);
		if (args.deferredTranscripts?.has(transcript)) continue;
		await processSessionDir(sessEnt, projectPath, projectDir, args);
	}
}

/** The person's folder options. An empty list leaves nothing out. */
const readProjectOptions = () => ({
	exclude: parseCsvEnv(process.env.CLAUDE_CODE_PROJECT_EXCLUDE),
	include: parseCsvEnv(process.env.CLAUDE_CODE_PROJECT_INCLUDE),
});

/** Whether the person's folder options take this project folder in. */
function isChosenProjectDir(name: string): boolean {
	const { exclude, include } = readProjectOptions();
	return applyProjectDirScope([name], include, exclude).length > 0;
}

async function listProjectDirs(
	baseDir: string,
	emit: CollectContext["emit"],
	onDirectoryError?: DirectoryReadFailure,
	onSymlink?: SymlinkSkipped,
	scope?: EnumerationScope | null,
): Promise<string[] | null> {
	let entries: Dirent[];
	let symlinkRoot = false;
	try {
		symlinkRoot = (await lstat(baseDir)).isSymbolicLink();
		entries = symlinkRoot
			? []
			: await readdir(baseDir, { withFileTypes: true });
	} catch (error) {
		if (onDirectoryError) {
			await onDirectoryError(baseDir, error);
			return [];
		}
		await emit({
			type: "SKIP_RESULT",
			stream: "sessions",
			reason: "claude_dir_not_found",
			message: "Claude Code projects directory not readable",
		});
		return null;
	}
	if (symlinkRoot) {
		await onSymlink?.(baseDir);
		return [];
	}
	const projectDirs: string[] = [];
	for (const entry of entries) {
		if (
			entry.name.startsWith(".") ||
			!isChosenProjectDir(entry.name) ||
			!projectDirMatchesSourceRoots(entry.name, scope)
		)
			continue;
		if (entry.isSymbolicLink()) {
			await onSymlink?.(join(baseDir, entry.name));
			continue;
		}
		projectDirs.push(entry.name);
	}
	return projectDirs;
}

export async function scanProjectDirs(
	args: ScanProjectDirsArgs,
): Promise<void> {
	const projectDirs = await listProjectDirs(
		args.baseDir,
		args.emit,
		args.onDirectoryError,
		args.onSymlink,
		args.scope,
	);
	if (projectDirs === null) {
		return;
	}
	const totalProjectDirs = projectDirs.length;
	connectorDiagnostic("claude_code", "project_dirs_found", {
		total_project_dirs: totalProjectDirs,
	});
	await args.emit({
		type: "PROGRESS",
		message: `Found ${totalProjectDirs} Claude Code projects`,
	});
	for (const projectDir of projectDirs) {
		await scanProjectDir(projectDir, args);
	}
}

// ─── Rich local-JSONL collection ────────────────────────────────────────

export interface ClaudeJsonlSource {
	forcedSessionId: string | null;
	/** Set for the file of a sub-agent. */
	mainPath?: string;
	path: string;
	projectDir: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readStringOrNull(value: unknown): string | null | undefined {
	return value === null || typeof value === "string" ? value : undefined;
}

function readJsonlObservations(value: unknown): JsonlObservations | undefined {
	if (!isRecord(value)) {
		return;
	}
	const sessionId = readStringOrNull(value.sessionId);
	// `subagentSessionId` is undefined (not null) on a cursor written before
	// this field existed; default to null (top-level session) rather than
	// rejecting the cursor, same backward-compat rule as `title` below.
	const subagentSessionId =
		value.subagentSessionId === undefined
			? null
			: readStringOrNull(value.subagentSessionId);
	const firstTimestamp = readStringOrNull(value.firstTimestamp);
	const lastTimestamp = readStringOrNull(value.lastTimestamp);
	const cwd = readStringOrNull(value.cwd);
	const gitBranch = readStringOrNull(value.gitBranch);
	// `title` is undefined (not null) on a cursor written before this field
	// existed. Default it to null rather than rejecting the whole cursor:
	// a persisted title is not itself a fact that needs a rebuild to recover,
	// unlike a field with no safe default.
	const title =
		value.title === undefined ? null : readStringOrNull(value.title);
	const userType = readStringOrNull(value.userType);
	const entrypoint = readStringOrNull(value.entrypoint);
	const version = readStringOrNull(value.version);
	if (
		sessionId === undefined ||
		subagentSessionId === undefined ||
		firstTimestamp === undefined ||
		lastTimestamp === undefined ||
		cwd === undefined ||
		gitBranch === undefined ||
		title === undefined ||
		userType === undefined ||
		entrypoint === undefined ||
		version === undefined ||
		typeof value.messageCount !== "number" ||
		!Number.isSafeInteger(value.messageCount) ||
		value.messageCount < 0
	) {
		return;
	}
	return {
		cwd,
		entrypoint,
		firstTimestamp,
		gitBranch,
		lastTimestamp,
		messageCount: value.messageCount,
		sessionId,
		subagentSessionId,
		title,
		userType,
		version,
	};
}

function readSessionAccumulator(
	value: unknown,
): SessionAccumulator | undefined {
	if (!isRecord(value)) {
		return;
	}
	const textFields = [
		"cwd",
		"entrypoint",
		"git_branch",
		"id",
		"last_event_at",
		"project_path",
		"started_at",
		"user_type",
		"version",
	];
	// `title` is undefined (not null) on an aggregate written before this field
	// existed; default it to null rather than rejecting the aggregate, so an
	// older cursor doesn't force a full session rebuild over one added field.
	const title =
		value.title === undefined ? null : readStringOrNull(value.title);
	// `kind`/`parent_session_id` are likewise undefined on a pre-existing
	// aggregate; default to the top-level-session shape rather than rejecting.
	const kind =
		value.kind === "session" || value.kind === "subagent"
			? value.kind
			: value.kind === undefined
				? "session"
				: undefined;
	const parentSessionId =
		value.parent_session_id === undefined
			? null
			: readStringOrNull(value.parent_session_id);
	if (
		textFields.some((field) => readStringOrNull(value[field]) === undefined) ||
		title === undefined ||
		kind === undefined ||
		parentSessionId === undefined ||
		typeof value.id !== "string" ||
		typeof value.project_path !== "string" ||
		typeof value.message_count !== "number" ||
		!Number.isSafeInteger(value.message_count) ||
		value.message_count < 0
	) {
		return;
	}
	return {
		cwd: value.cwd as string | null,
		entrypoint: value.entrypoint as string | null,
		git_branch: value.git_branch as string | null,
		id: value.id,
		kind,
		last_event_at: value.last_event_at as string | null,
		message_count: value.message_count,
		parent_session_id: parentSessionId,
		project_path: value.project_path,
		started_at: value.started_at as string | null,
		title,
		user_type: value.user_type as string | null,
		version: value.version as string | null,
	};
}

function hasValidJsonlGaps(cursor: Record<string, unknown>): boolean {
	if (cursor.jsonl_gaps === undefined) return true;
	return (
		Array.isArray(cursor.jsonl_gaps) &&
		cursor.jsonl_gaps.every(
			(gap) =>
				isRecord(gap) &&
				typeof gap.path === "string" &&
				typeof gap.line_number === "number" &&
				Number.isSafeInteger(gap.line_number) &&
				gap.line_number > 0 &&
				typeof gap.byte_offset === "number" &&
				Number.isSafeInteger(gap.byte_offset) &&
				gap.byte_offset >= 0 &&
				(gap.reason === "malformed_jsonl_line" ||
					gap.reason === "non_object_jsonl_record" ||
					gap.reason === "truncated_jsonl_tail"),
		)
	);
}

/** An owed offset past its cursor's committed prefix is not trusted. */
function isOwedOffset(
	value: unknown,
	committedOffsetBytes: number,
): value is number {
	return (
		typeof value === "number" &&
		Number.isSafeInteger(value) &&
		value >= 0 &&
		value < committedOffsetBytes
	);
}

const CHILD_STREAMS: readonly ClaudeChildStream[] = ["messages", "attachments"];

/**
 * Only a list of known stream names says what was covered; an empty list
 * says everything was. Anything else (absent, malformed, or written by a
 * format that did not record coverage) owes both streams: re-reading costs
 * duplicate upserts by stable record id, a wrong "covered" loses records.
 */
function readUnemittedStreams(
	value: unknown,
	trusted: boolean,
): ClaudeChildStream[] {
	if (!(trusted && Array.isArray(value))) return [...CHILD_STREAMS];
	const known = CHILD_STREAMS.filter((stream) => value.includes(stream));
	return known.length === value.length ? known : [...CHILD_STREAMS];
}

/**
 * What a file still owes `messages`, by the format that saved its position.
 *
 * A version 3 file whose messages were sent lacks only the typed ones. Version 4
 * made such a file owe all of them, and that debt stayed where the file could
 * not be read. A file that the last run did read can owe messages that no run
 * has ever sent (a sync of attachments alone), so there the whole debt stands.
 */
function readMessagesDebt(input: {
	messagesOwed: boolean;
	readByLastRun: boolean;
	typedOwed: boolean;
	version: unknown;
}): "all" | "typed" | "none" {
	const { messagesOwed, readByLastRun, typedOwed, version } = input;
	if (version === UNQUEUED_MESSAGES_CURSOR_VERSION)
		return messagesOwed ? "all" : "typed";
	if (messagesOwed)
		return version === WHOLE_REPLAY_MESSAGES_CURSOR_VERSION && !readByLastRun
			? "typed"
			: "all";
	return typedOwed ? "typed" : "none";
}

/** Format 1 owes nothing here: a run with messages reads its files again. */
function readAnswerCards(
	value: unknown,
	committedOffsetBytes: number,
	version: unknown,
): ClaudeAnswerCards | undefined {
	if (version === 1) return undefined;
	const isPlace = (offset: unknown): offset is number =>
		isOwedOffset(offset, committedOffsetBytes + 1);
	const unread = {
		answers_owed_to_bytes: committedOffsetBytes,
		owed_to_bytes: committedOffsetBytes,
	};
	if (version === EMPTIED_MESSAGES_CURSOR_VERSION) {
		// Its one place was that of the questions and answers.
		const place =
			value === undefined ? 0 : isRecord(value) && value.owed_to_bytes;
		return isPlace(place)
			? { ...unread, answers_owed_to_bytes: place }
			: unread;
	}
	if (version !== MESSAGES_CURSOR_VERSION) return unread;
	if (value === undefined) return undefined;
	if (!isRecord(value)) return unread;
	const {
		answers_owed_to_bytes: answersTo,
		ids,
		owed_to_bytes: owedTo,
	} = value;
	if (!(isPlace(answersTo) && isPlace(owedTo))) return unread;
	const owed = { answers_owed_to_bytes: answersTo, owed_to_bytes: owedTo };
	if (ids === undefined) return owed;
	return Array.isArray(ids) && ids.every((id) => typeof id === "string")
		? { ids, ...owed }
		: unread;
}

/** `readPaths` holds the files that the run which saved `value` has read. */
function readChildFileCursors(
	value: unknown,
	version: unknown,
	readPaths: Record<string, number>,
): Record<string, ClaudeChildFileCursorV1> {
	if (!isRecord(value)) {
		return {};
	}
	const out: Record<string, ClaudeChildFileCursorV1> = {};
	for (const [path, cursor] of Object.entries(value)) {
		if (
			!isWorkflowJournal(path) &&
			isRecord(cursor) &&
			isLocalJsonlPhysicalCursorV1(cursor) &&
			hasValidJsonlGaps(cursor) &&
			readStringOrNull(cursor.current_session_id) !== undefined
		) {
			const {
				answer_cards: savedCards,
				attachments_owed_from_bytes: owedFrom,
				messages_owed_from_bytes: messagesFrom,
				typed_messages_owed: typedOwed,
				unemitted_streams: unemitted,
				wordless_owed_from_bytes: wordlessFrom,
				...physical
			} = cursor;
			// Version 2 never recorded which streams its offsets cover.
			const owed = readUnemittedStreams(
				unemitted,
				version !== AMBIGUOUS_MESSAGES_CURSOR_VERSION,
			);
			const messagesDebt = readMessagesDebt({
				messagesOwed: owed.includes("messages"),
				readByLastRun: readPaths[path] !== undefined,
				typedOwed: typedOwed === true,
				version,
			});
			const cards = readAnswerCards(
				savedCards,
				cursor.committed_offset_bytes,
				version,
			);
			out[path] = {
				...physical,
				...(cards ? { answer_cards: cards } : {}),
				current_session_id: cursor.current_session_id as string | null,
				...(isOwedOffset(owedFrom, cursor.committed_offset_bytes)
					? { attachments_owed_from_bytes: owedFrom }
					: {}),
				...(messagesDebt === "all" &&
				isOwedOffset(messagesFrom, cursor.committed_offset_bytes)
					? { messages_owed_from_bytes: messagesFrom }
					: {}),
				...(messagesDebt === "typed" ? { typed_messages_owed: true } : {}),
				...(isOwedOffset(wordlessFrom, cursor.committed_offset_bytes)
					? { wordless_owed_from_bytes: wordlessFrom }
					: {}),
				unemitted_streams: owed.filter(
					(stream) => stream !== "messages" || messagesDebt === "all",
				),
			};
		}
	}
	return out;
}

/** The whole kind was asked for, not only a few chosen records of it. */
function isWholeKindRequested(
	requested: ReadonlyMap<string, StreamScope>,
	stream: string,
): boolean {
	const scope = requested.get(stream);
	return scope !== undefined && !scope.resources?.length;
}

/**
 * Messages and attachments come from the same files and share one place. It is
 * saved under `messages`, or under `attachments` when only those were asked for.
 * Each says what it still owes to the other.
 *
 * A sync with messages goes on from the place of the messages, if there is one.
 * The other place, saved by a sync of attachments alone, owes every message of a
 * file with new lines: to send them again could move a message that stands in
 * two files to the other conversation. Else the later place counts.
 */
function childPosition(
	state: ClaudeCodeState,
	requested: { has(stream: string): boolean },
): Partial<ClaudeMessagesCursorV1> | undefined {
	const { attachments, messages } = state;
	if (messages && requested.has("messages")) return messages;
	return (attachments?.fetched_at ?? "") > (messages?.fetched_at ?? "")
		? attachments
		: messages;
}

function readSessionFileCursors(value: unknown): {
	cursors: Record<string, ClaudeSessionFileCursorV1>;
	valid: boolean;
} {
	if (!isRecord(value)) {
		return { cursors: {}, valid: false };
	}
	const out: Record<string, ClaudeSessionFileCursorV1> = {};
	for (const [path, cursor] of Object.entries(value)) {
		if (isWorkflowJournal(path)) continue;
		const observation = isRecord(cursor)
			? readJsonlObservations(cursor.observation)
			: undefined;
		if (
			!(
				isRecord(cursor) &&
				isLocalJsonlPhysicalCursorV1(cursor) &&
				hasValidJsonlGaps(cursor) &&
				(cursor.session_ids === undefined ||
					(Array.isArray(cursor.session_ids) &&
						cursor.session_ids.every((id) => typeof id === "string"))) &&
				observation
			)
		) {
			return { cursors: {}, valid: false };
		}
		out[path] = { ...cursor, observation };
	}
	return { cursors: out, valid: true };
}

/**
 * Sessions whose summary must be made again; `null` when it can be any. A
 * position without the list is from a version whose summaries of sessions in
 * several files depend on which file grew last (see `foldSessions`).
 */
function readStaleSessionIds(
	saved: ClaudeCodeState["sessions"],
): readonly string[] | null {
	const ids: unknown = saved?.stale_session_ids;
	return SOUND_SESSIONS_CURSOR_VERSIONS.has(
		saved?.local_jsonl_cursor_version,
	) &&
		Array.isArray(ids) &&
		ids.every((id) => typeof id === "string")
		? ids
		: null;
}

function readSessionAggregates(value: unknown): {
	aggregates: Record<string, SessionAccumulator>;
	valid: boolean;
} {
	if (!isRecord(value)) {
		return { aggregates: {}, valid: false };
	}
	const out: Record<string, SessionAccumulator> = {};
	for (const [id, aggregate] of Object.entries(value)) {
		const parsed = readSessionAccumulator(aggregate);
		if (!(parsed && parsed.id === id)) {
			return { aggregates: {}, valid: false };
		}
		out[id] = parsed;
	}
	return { aggregates: out, valid: true };
}

function cloneObservations(
	observation: JsonlObservations,
	forcedSessionId: string | null,
): JsonlObservations {
	return {
		...observation,
		sessionId: forcedSessionId ?? observation.sessionId,
		subagentSessionId: observation.subagentSessionId,
	};
}

async function scanClaudeJsonl(input: {
	path: string;
	prior:
		| (LocalJsonlScanResult["cursor"] & { jsonl_gaps?: ClaudeJsonlGap[] })
		| undefined;
	onObject: (obj: JsonlObject, byteOffset: number) => Promise<void>;
}): Promise<
	LocalJsonlScanResult & {
		cursor: LocalJsonlScanResult["cursor"] & { jsonl_gaps: ClaudeJsonlGap[] };
	}
> {
	const gaps: ClaudeJsonlGap[] = [];
	const result = await scanLocalJsonl({
		path: input.path,
		prior: input.prior,
		trustFileIdentity: true,
		onLine: async (line, byteOffset, lineNumber) => {
			const text = line.toString("utf8");
			if (!text.trim()) return;
			let obj: unknown;
			try {
				obj = JSON.parse(text);
			} catch {
				gaps.push({
					path: input.path,
					line_number: lineNumber,
					byte_offset: byteOffset,
					reason: "malformed_jsonl_line",
				});
				return;
			}
			if (!isRecord(obj)) {
				gaps.push({
					path: input.path,
					line_number: lineNumber,
					byte_offset: byteOffset,
					reason: "non_object_jsonl_record",
				});
				return;
			}
			await input.onObject(obj, byteOffset);
		},
		onIncompleteLine: async (_line, byteOffset, lineNumber) => {
			gaps.push({
				path: input.path,
				line_number: lineNumber,
				byte_offset: byteOffset,
				reason: "truncated_jsonl_tail",
			});
		},
	});
	// Rewrites recompute gaps. Appends retain only committed-prefix gaps;
	// the pending tail is examined again and can now be complete.
	const retained =
		result.decision.kind === "rebuild"
			? []
			: (input.prior?.jsonl_gaps ?? []).filter(
					(gap) =>
						result.decision.kind === "fast_skip" ||
						gap.byte_offset < (input.prior?.committed_offset_bytes ?? 0),
				);
	return {
		...result,
		cursor: { ...result.cursor, jsonl_gaps: [...retained, ...gaps] },
	};
}

export interface LocalJsonlTelemetry {
	appendFiles: number;
	cursorStateBytes: number;
	fastSkipFiles: number;
	prefixBytesHashed: number;
	rebuildFiles: number;
	replayBytesRead: number;
	sessionRebuildAll: number;
	tailBytesParsed: number;
	transcriptRecordsEmitted: number;
	verifiedNoopFiles: number;
}

export function makeLocalJsonlTelemetry(): LocalJsonlTelemetry {
	return {
		appendFiles: 0,
		cursorStateBytes: 0,
		fastSkipFiles: 0,
		prefixBytesHashed: 0,
		rebuildFiles: 0,
		replayBytesRead: 0,
		sessionRebuildAll: 0,
		tailBytesParsed: 0,
		transcriptRecordsEmitted: 0,
		verifiedNoopFiles: 0,
	};
}

function observeLocalJsonlScan(
	telemetry: LocalJsonlTelemetry,
	result: LocalJsonlScanResult,
): void {
	telemetry.prefixBytesHashed += result.prefix_bytes_hashed;
	telemetry.tailBytesParsed += result.tail_bytes_parsed;
	switch (result.decision.kind) {
		case "append":
			telemetry.appendFiles += 1;
			break;
		case "fast_skip":
			telemetry.fastSkipFiles += 1;
			break;
		case "rebuild":
			telemetry.rebuildFiles += 1;
			break;
		case "verified_noop":
			telemetry.verifiedNoopFiles += 1;
			break;
		default:
			break;
	}
}

async function emitLocalJsonlTelemetry(
	emit: CollectContext["emit"],
	telemetry: LocalJsonlTelemetry,
): Promise<void> {
	connectorDiagnostic("claude_code", "local_jsonl_telemetry", {
		append_files: telemetry.appendFiles,
		cursor_state_bytes: telemetry.cursorStateBytes,
		fast_skip_files: telemetry.fastSkipFiles,
		prefix_bytes_hashed: telemetry.prefixBytesHashed,
		rebuild_files: telemetry.rebuildFiles,
		replay_bytes_read: telemetry.replayBytesRead,
		session_rebuild_all: telemetry.sessionRebuildAll,
		tail_bytes_parsed: telemetry.tailBytesParsed,
		transcript_records_emitted: telemetry.transcriptRecordsEmitted,
		verified_noop_files: telemetry.verifiedNoopFiles,
	});
	const checked =
		telemetry.fastSkipFiles +
		telemetry.verifiedNoopFiles +
		telemetry.appendFiles +
		telemetry.rebuildFiles;
	const changed = telemetry.appendFiles + telemetry.rebuildFiles;
	await emit({
		type: "PROGRESS",
		message: `Checked ${checked} conversation files; ${changed} had new activity`,
	});
}

/**
 * Enumerate the JSONL sources a run may read, bounded by the owner-declared
 * scope BEFORE any file is opened.
 *
 * The bound applied here is `source_roots` against the project directory, which
 * is exact: a project dir either is a selected root or it is not, so a pruned
 * subtree is never listed and its transcripts are never opened, read, or
 * parsed. That is the difference between a bounded run and a full-corpus scan
 * whose output is filtered afterwards.
 *
 * A `since` is deliberately NOT applied here. Claude Code's project layout does
 * not encode a date in the path, and a transcript's mtime is not a sound upper
 * bound on the timestamps its lines carry, so skipping a file on mtime would
 * risk silently not reading in-range owner data while still reporting the
 * stream as collected. Time bounding for this connector stays at the emission
 * gate, where it is correct; `source_roots` is what bounds the work.
 */
export async function discoverClaudeJsonlSources(
	baseDir: string,
	emit: CollectContext["emit"],
	scope?: EnumerationScope | null,
	onDirectoryError?: DirectoryReadFailure,
	onSymlink?: SymlinkSkipped,
): Promise<ClaudeJsonlSource[] | null> {
	let directoryFailed = false;
	const reportSkippedSymlink: SymlinkSkipped | undefined = onSymlink
		? async (path) => {
				directoryFailed = true;
				await onSymlink(path);
			}
		: undefined;
	const reportNestedDirectoryError: DirectoryReadFailure | undefined =
		onDirectoryError
			? async (path, error) => {
					directoryFailed = true;
					await onDirectoryError(path, error);
				}
			: undefined;
	const projectDirs = await listProjectDirs(
		baseDir,
		emit,
		reportNestedDirectoryError,
		reportSkippedSymlink,
		scope,
	);
	if (projectDirs === null) return null;
	const sources: ClaudeJsonlSource[] = [];
	for (const projectDir of projectDirs) {
		if (!projectDirMatchesSourceRoots(projectDir, scope)) {
			continue;
		}
		const projectPath = join(baseDir, projectDir);
		let entries: Dirent[];
		try {
			entries = await readdir(projectPath, { withFileTypes: true });
		} catch (error) {
			directoryFailed = true;
			await onDirectoryError?.(projectPath, error);
			continue;
		}
		for (const entry of entries)
			if (isTranscriptLink(entry)) {
				directoryFailed = true;
				await reportSkippedSymlink?.(join(projectPath, entry.name));
			}
		for (const name of selectJsonlFiles(entries).sort((a, b) =>
			a.localeCompare(b),
		)) {
			sources.push({
				forcedSessionId: null,
				path: join(projectPath, name),
				projectDir,
			});
		}
		for (const entry of entries
			.filter(
				(item) => item.isDirectory() && SESSION_DIR_PREFIX_RE.test(item.name),
			)
			.sort((a, b) => a.name.localeCompare(b.name))) {
			const subagentsDir = join(projectPath, entry.name, "subagents");
			for (const relPath of await readSubagentFiles(
				subagentsDir,
				reportNestedDirectoryError,
				reportSkippedSymlink,
			)) {
				sources.push({
					forcedSessionId: entry.name,
					mainPath: join(projectPath, `${entry.name}.jsonl`),
					path: join(subagentsDir, relPath),
					projectDir,
				});
			}
		}
	}
	// A declared root that selected NOTHING is almost always a mistyped or
	// wrongly-formatted path, not a genuinely empty project. Reporting it as a
	// clean bounded pass would commit `scoped: true` over an empty result set —
	// the fabricated watermark in its purest form. A SKIP_RESULT is the honest
	// outcome: the runtime already treats it as an unresolved attempt, so the
	// stream cannot reach `complete`, and the owner gets an actionable message
	// naming the expected root format.
	if (
		!directoryFailed &&
		sources.length === 0 &&
		(scope?.source_roots?.length ?? 0) > 0
	) {
		await emit({
			type: "SKIP_RESULT",
			stream: "sessions",
			reason: "scope_matched_no_sources",
			message:
				"Declared source_roots matched no Claude Code project directories, so nothing was collected. " +
				"Roots may be an absolute project path (/home/you/code/project), or a bare project directory name.",
			diagnostics: {
				declared_roots: scope?.source_roots?.length ?? 0,
				project_dirs_available: projectDirs.length,
			},
		});
		return sources;
	}
	return sources;
}

function readSourceGaps(value: unknown): Record<string, ClaudeSourceGap> {
	if (!isRecord(value)) return {};
	const gaps: Record<string, ClaudeSourceGap> = {};
	for (const [path, gap] of Object.entries(value)) {
		if (
			!isWorkflowJournal(path) &&
			isRecord(gap) &&
			gap.path === path &&
			gap.reason === "source_read_error" &&
			typeof gap.error_code === "string"
		) {
			gaps[path] = {
				path,
				reason: "source_read_error",
				error_code: gap.error_code,
			};
		}
	}
	return gaps;
}

async function tryScanTranscript<T>(
	path: string,
	gaps: Record<string, ClaudeSourceGap>,
	scan: () => Promise<T>,
): Promise<T | undefined> {
	try {
		const result = await scan();
		delete gaps[path];
		return result;
	} catch (error) {
		if (
			!(
				error instanceof LocalJsonlSourceReadError ||
				error instanceof LocalJsonlUnstableSourceError
			)
		)
			throw error;
		const cause = error.cause;
		gaps[path] = {
			path,
			reason: "source_read_error",
			error_code:
				isRecord(cause) && typeof cause.code === "string"
					? cause.code
					: error instanceof LocalJsonlUnstableSourceError
						? "SOURCE_CHANGED"
						: "UNKNOWN",
		};
		return undefined;
	}
}

/**
 * A subagent source (forcedSessionId set) carries its own stable identity in its
 * basename, independent of any sessionId value inside its JSONL lines — mirrors
 * processJsonlFile's derivation and legacy listTranscripts.
 */
function subagentSessionIdOf(source: ClaudeJsonlSource): string | null {
	return source.forcedSessionId
		? basename(source.path).replace(JSONL_SUFFIX_RE, "")
		: null;
}

/**
 * A sub-agent can start with messages of its main transcript. They stay there,
 * so the first read of a sub-agent leaves them out, and so does a read that
 * sends what an earlier run left owed. Later lines are its own.
 */
export function mainTranscripts(
	sources: readonly ClaudeJsonlSource[],
	telemetry: LocalJsonlTelemetry,
) {
	const paths = new Set(sources.map((source) => source.path));
	const mainPaths = new Set(sources.map((source) => source.mainPath));
	/** Of one project folder, where main transcripts come before sub-agents. */
	const known = new Map<string, ReadonlySet<string> | undefined>();
	let folder = "";
	const readIds = async (path: string) => {
		const ids = new Set<string>();
		const obs = makeJsonlObservations(null);
		const deps: LineEmitDeps = {
			emitRecord: async () => {
				// Build-only mode never calls this callback.
			},
			isElsewhere: (id) => !ids.add(id),
			requested: new Map(),
		};
		const onObject = async (obj: JsonlObject): Promise<void> => {
			observeJsonlFields(obj, obs, null);
			await processJsonlLine({ buildOnly: true, deps, obj, obs });
		};
		const result = await tryScanTranscript(path, {}, () =>
			scanClaudeJsonl({ path, prior: undefined, onObject }),
		);
		telemetry.tailBytesParsed += result?.tail_bytes_parsed ?? 0;
		return result && ids;
	};
	return async <T>(
		{ mainPath, path, projectDir }: ClaudeJsonlSource,
		isFirstSend: boolean,
		scan: (isElsewhere: LineEmitDeps["isElsewhere"]) => Promise<T>,
	): Promise<T> => {
		if (folder !== projectDir) known.clear();
		folder = projectDir;
		if (!isFirstSend) return scan(undefined);
		if (mainPath) {
			if (paths.has(mainPath) && !known.has(mainPath))
				known.set(mainPath, await readIds(mainPath));
			const ids = known.get(mainPath);
			return scan(ids && ((id) => ids.has(id)));
		}
		if (!mainPaths.has(path)) return scan(undefined);
		const ids = new Set<string>();
		// If this read fails, its messages are not sent, so none is held back.
		known.set(path, undefined);
		const result = await scan((id) => !ids.add(id));
		known.set(path, ids);
		return result;
	};
}

async function scanSessionSource(input: {
	cursor: ClaudeSessionFileCursorV1 | undefined;
	isElsewhere: LineEmitDeps["isElsewhere"];
	projectDir: string;
	sessionAccumulators: Map<string, SessionAccumulator>;
	source: ClaudeJsonlSource;
	telemetry: LocalJsonlTelemetry;
}): Promise<{
	cursor: ClaudeSessionFileCursorV1;
	rebuilt: boolean;
	sessionIds: Set<string>;
}> {
	const subagentSessionId = subagentSessionIdOf(input.source);
	const observation = input.cursor
		? cloneObservations(input.cursor.observation, input.source.forcedSessionId)
		: makeJsonlObservations(input.source.forcedSessionId, subagentSessionId);
	const sessionIds = new Set<string>();
	const pendingAggregates = new Map<string, SessionAccumulator>();
	const result = await scanClaudeJsonl({
		path: input.source.path,
		prior: input.cursor,
		onObject: async (obj) => {
			const before = observation.messageCount;
			observeJsonlFields(obj, observation, input.source.forcedSessionId);
			await processJsonlLine({
				buildOnly: true,
				deps: {
					emitRecord: async () => {
						// Build-only mode never calls this callback.
					},
					isElsewhere: input.isElsewhere,
					requested: new Map(),
				},
				obj,
				obs: observation,
			});
			const effectiveId =
				observation.subagentSessionId ?? observation.sessionId;
			if (effectiveId && !pendingAggregates.has(effectiveId)) {
				const prior = input.sessionAccumulators.get(effectiveId);
				if (prior) pendingAggregates.set(effectiveId, { ...prior });
			}
			updateSessionAccumulatorFromCurrentLine(
				pendingAggregates,
				input.projectDir,
				observation,
				obj,
				observation.messageCount - before,
			);
			if (effectiveId) {
				sessionIds.add(effectiveId);
			}
		},
	});
	const rebuilt = Boolean(input.cursor && result.decision.kind === "rebuild");
	// A failed snapshot must not leave partial counts in the shared fold. Nor
	// may a rewritten file, whose old lines are still in the totals: the caller
	// makes those sessions again.
	if (!rebuilt) {
		for (const [id, aggregate] of pendingAggregates)
			input.sessionAccumulators.set(id, aggregate);
	}
	observeLocalJsonlScan(input.telemetry, result);
	return {
		cursor: {
			...result.cursor,
			observation,
			session_ids: [
				...new Set([
					...(input.cursor && result.decision.kind !== "rebuild"
						? sessionIdsOf(input.cursor)
						: []),
					...sessionIds,
				]),
			],
		},
		rebuilt,
		sessionIds,
	};
}

async function hasInode(
	path: string,
	inode: number | undefined,
): Promise<boolean> {
	try {
		return inode !== undefined && (await statStoredJsonl(path)).ino === inode;
	} catch {
		return false;
	}
}

async function startsWithLinesOf(
	path: string,
	cursor: LocalJsonlPhysicalCursorV1,
): Promise<boolean> {
	const end = cursor.committed_offset_bytes;
	const hash = createHash("sha256");
	const buffer = Buffer.allocUnsafe(REPLAY_READ_CHUNK_BYTES);
	try {
		const file = await openLocalJsonl(path);
		try {
			for (let position = 0; position < end; ) {
				const length = Math.min(buffer.length, end - position);
				const { bytesRead } = await file.read(buffer, 0, length, position);
				if (bytesRead === 0) return false;
				hash.update(buffer.subarray(0, bytesRead));
				position += bytesRead;
			}
		} finally {
			await file.close();
		}
	} catch {
		return false;
	}
	return hash.digest("hex") === cursor.committed_prefix_sha256;
}

/**
 * True when a file that is gone is here under another path: a file without a
 * position, with its name or inode, that starts with the lines read from it.
 * A position without an inode, as older versions saved, leaves only the lines
 * to go by. Its lines would otherwise be counted at both paths.
 */
async function wasMoved(
	path: string,
	cursor: ClaudeSessionFileCursorV1,
	sources: readonly ClaudeJsonlSource[],
	cursors: Readonly<Record<string, ClaudeSessionFileCursorV1>>,
): Promise<boolean> {
	if (cursor.committed_offset_bytes === 0) return false;
	const name = basename(path);
	for (const source of sources) {
		if (cursors[source.path]) continue;
		if (
			(cursor.observed_ino === undefined ||
				basename(source.path) === name ||
				(await hasInode(source.path, cursor.observed_ino))) &&
			(await startsWithLinesOf(source.path, cursor))
		)
			return true;
	}
	return false;
}

/**
 * How much one run reads for the first time before it stops and saves its
 * position. A run that is stopped from outside loses all it did, so this bounds
 * the loss. The limit on records counts all streams, and stays under the million
 * at which the local collector ends a scan without taking its position.
 *
 * The parts keep the order of the files, and a run that stops at one file leaves
 * all later ones. Two files can hold the same message under two sessions, and
 * the one sent last keeps it, so another order would move messages.
 */
const RUN_LIMIT_BYTES =
	Number(process.env.PDPP_CLAUDE_CODE_RUN_LIMIT_BYTES) || 2_000_000_000;
const RUN_LIMIT_RECORDS =
	Number(process.env.PDPP_CLAUDE_CODE_RUN_LIMIT_RECORDS) || 500_000;

/** Plain bytes. A file that cannot be looked at is left out; its scan reports why. */
async function readFileSizes(
	sources: readonly ClaudeJsonlSource[],
	savedPosition: (path: string) => LocalJsonlPhysicalCursorV1 | undefined,
): Promise<Map<string, number>> {
	const sizes = new Map<string, number>();
	for (const { path } of sources) {
		try {
			sizes.set(path, await plainJsonlBytes(path, savedPosition(path)));
		} catch {
			// Reported by the scan of this file.
		}
	}
	return sizes;
}

/** What is left to read of a file; all of it when it is now shorter. */
function unreadBytes(
	size: number,
	cursor: LocalJsonlPhysicalCursorV1 | undefined,
): number {
	const read = cursor?.committed_offset_bytes ?? 0;
	return size >= read ? size - read : size;
}

/**
 * How much closer a run got to the end of a file. Only this counts for the
 * limit: what every run reads again, such as an unfinished last line, would
 * otherwise keep the files after it waiting for ever.
 */
function bytesGained(
	size: number,
	unreadBefore: number,
	cursor: LocalJsonlPhysicalCursorV1,
): number {
	// The file can have grown since its size was taken.
	const left = Math.max(0, size - cursor.committed_offset_bytes);
	return Math.max(0, unreadBefore - left);
}

/**
 * The summary of a session names the folder and version of its last file, and
 * the title of its first one. New lines in a file that is not the last must not
 * change that. Gives the summary as a full read would make it, or `undefined`
 * when only a full read can tell.
 */
function summaryAfterEarlierFile(
	id: string,
	before: SessionAccumulator | undefined,
	after: SessionAccumulator | undefined,
	prior: ClaudeSessionFileCursorV1 | undefined,
	next: ClaudeSessionFileCursorV1,
): SessionAccumulator | undefined {
	if (!(before && after && prior && sessionIdsOf(prior).includes(id))) return;
	const [was, is] = [prior.observation, next.observation];
	const saysTheSame =
		before.title === after.title &&
		was.title === is.title &&
		was.cwd === is.cwd &&
		was.entrypoint === is.entrypoint &&
		was.gitBranch === is.gitBranch &&
		was.userType === is.userType &&
		was.version === is.version;
	if (!saysTheSame) return;
	return {
		...after,
		cwd: before.cwd,
		entrypoint: before.entrypoint,
		git_branch: before.git_branch,
		user_type: before.user_type,
		version: before.version,
	};
}

/**
 * Bring the session totals up to date with the files. `aggregates`, `cursors`
 * and `staleIds` are changed in place. A session leaves `staleIds` only when its
 * total was made again from all of its files. One that could not be, because of
 * the limit or of an unreadable file, keeps its total and its place there.
 * `stalePaths` are files to read again from the start, or to forget.
 *
 * Every other session has the summary that one read of all files gives, however
 * its files grew.
 */
async function foldSessions(input: {
	aggregates: Map<string, SessionAccumulator>;
	cursors: Record<string, ClaudeSessionFileCursorV1>;
	isRemoved: (path: string) => boolean;
	limitBytes: number;
	sizes: ReadonlyMap<string, number>;
	sourceGaps: Record<string, ClaudeSourceGap>;
	sources: readonly ClaudeJsonlSource[];
	staleIds: Set<string>;
	stalePaths: Set<string>;
	telemetry: LocalJsonlTelemetry;
}): Promise<{ deferredPaths: Set<string>; groupsDeferred: boolean }> {
	const { aggregates, cursors, sources, staleIds, stalePaths, telemetry } =
		input;
	const startBytes = telemetry.tailBytesParsed;
	const atLimit = (): boolean =>
		telemetry.tailBytesParsed - startBytes >= input.limitBytes;
	const withMain = mainTranscripts(sources, telemetry);
	const scan = (
		source: ClaudeJsonlSource,
		cursor: ClaudeSessionFileCursorV1 | undefined,
		sessionAccumulators: Map<string, SessionAccumulator>,
	) =>
		tryScanTranscript(source.path, input.sourceGaps, () =>
			// The messages pass sends all of a rewritten file, so all of it counts.
			withMain(
				source,
				!(cursor || stalePaths.has(source.path)),
				(isElsewhere) =>
					scanSessionSource({
						cursor,
						isElsewhere,
						projectDir: source.projectDir,
						sessionAccumulators,
						source,
						telemetry,
					}),
			),
		);

	const sourceOrder = new Map(sources.map((source, i) => [source.path, i]));
	const blockedIds = new Set<string>();
	const block = (path: string): void => {
		const cursor = cursors[path];
		for (const id of cursor ? sessionIdsOf(cursor) : []) blockedIds.add(id);
	};
	for (const path of Object.keys(cursors)) {
		if (!(sourceOrder.has(path) || input.isRemoved(path))) block(path);
	}
	const groupsOf = (ids: Iterable<string>, paths: Iterable<string>) =>
		sessionGroups({ blockedIds, cursors, ids, paths });

	const madeAgain = new Set(
		groupsOf(staleIds, stalePaths).flatMap((group) => [...group.paths]),
	);
	/** The place of the last file with lines of each session. */
	const lastFile = new Map<string, number>();
	const noteFile = (path: string, ids: Iterable<string>): void => {
		const index = sourceOrder.get(path) ?? -1;
		for (const id of ids)
			lastFile.set(id, Math.max(index, lastFile.get(id) ?? -1));
	};
	for (const [path, cursor] of Object.entries(cursors))
		noteFile(path, sessionIdsOf(cursor));

	const deferredPaths = new Set<string>();
	let gained = 0;
	for (const [index, source] of sources.entries()) {
		const { path } = source;
		if (madeAgain.has(path)) continue;
		const size = input.sizes.get(path) ?? 0;
		const prior = cursors[path];
		const unread = unreadBytes(size, prior);
		if (deferredPaths.size > 0 || (unread > 0 && gained >= input.limitBytes)) {
			deferredPaths.add(path);
			continue;
		}
		const before = new Map(
			(prior ? sessionIdsOf(prior) : []).map((id) => [id, aggregates.get(id)]),
		);
		const scanned = await scan(source, prior, aggregates);
		if (!scanned) {
			block(path);
			continue;
		}
		if (scanned.rebuilt && prior) {
			for (const id of sessionIdsOf(prior)) staleIds.add(id);
			stalePaths.add(path);
			continue;
		}
		const { cursor } = scanned;
		cursors[path] = cursor;
		gained += bytesGained(size, unread, cursor);
		for (const id of scanned.sessionIds) {
			if ((lastFile.get(id) ?? -1) <= index) continue;
			const summary = summaryAfterEarlierFile(
				id,
				before.get(id),
				aggregates.get(id),
				prior,
				cursor,
			);
			if (summary) aggregates.set(id, summary);
			else staleIds.add(id);
		}
		noteFile(path, scanned.sessionIds);
	}

	const unreadablePaths = new Set<string>();
	/** False when a file could not be read; its sessions are then blocked. */
	const rebuildGroup = async (group: SessionGroup): Promise<boolean> => {
		const members = [...group.paths]
			.flatMap((path) => sourceOrder.get(path) ?? [])
			.sort((a, b) => a - b)
			.flatMap((index) => sources[index] ?? []);
		const fresh = new Map<string, SessionAccumulator>();
		const freshCursors: Record<string, ClaudeSessionFileCursorV1> = {};
		for (const source of members) {
			const scanned = await scan(source, undefined, fresh);
			if (!scanned) {
				unreadablePaths.add(source.path);
				block(source.path);
				return false;
			}
			freshCursors[source.path] = scanned.cursor;
		}
		// A rewritten file can hold lines of a session outside the group, whose
		// other files then belong to it as well.
		const joined = [...fresh.keys()].filter(
			(id) => !(group.ids.has(id) || blockedIds.has(id)) && aggregates.has(id),
		);
		if (joined.length > 0) {
			for (const id of joined) staleIds.add(id);
			const parts = [group, ...groupsOf(joined, [])];
			return rebuildGroup({
				ids: new Set(parts.flatMap((part) => [...part.ids])),
				paths: new Set(parts.flatMap((part) => [...part.paths])),
			});
		}
		for (const path of group.paths) {
			const prior = cursors[path];
			for (const id of prior ? sessionIdsOf(prior) : []) {
				if (blockedIds.has(id)) staleIds.add(id);
			}
			delete cursors[path];
			stalePaths.delete(path);
		}
		for (const id of group.ids) {
			aggregates.delete(id);
			staleIds.delete(id);
		}
		for (const [id, aggregate] of fresh) {
			if (blockedIds.has(id)) staleIds.add(id);
			else aggregates.set(id, aggregate);
		}
		Object.assign(cursors, freshCursors);
		return true;
	};
	const waiting = groupsOf(staleIds, stalePaths);
	let made = 0;
	for (const group of waiting) {
		const ids = [...group.ids].filter((id) => staleIds.has(id));
		const paths = [...group.paths].filter((path) => stalePaths.has(path));
		// An earlier group can have taken this one in.
		if (ids.length === 0 && paths.length === 0) continue;
		// One is always made: finding a rewritten file can use up the limit, and
		// the next run would find it again.
		if (made > 0 && atLimit()) return { deferredPaths, groupsDeferred: true };
		if (await rebuildGroup(group)) {
			made += 1;
			continue;
		}
		// What is left of the group without the file that could not be read.
		const readable = paths.filter((path) => !unreadablePaths.has(path));
		waiting.push(...groupsOf(ids, readable));
	}
	return { deferredPaths, groupsDeferred: false };
}

const REPLAY_READ_CHUNK_BYTES = 64 * 1024;

/** Filesystem failure, kept distinct from a failure in the emit callback. */
async function readSource<T>(
	path: string,
	operation: LocalJsonlSourceReadError["operation"],
	action: () => Promise<T>,
): Promise<T> {
	try {
		return await action();
	} catch (error) {
		throw new LocalJsonlSourceReadError(path, operation, error);
	}
}

type CommittedReplay =
	| {
			kind: "replayed";
			attachmentsOwedFrom: number | undefined;
			wordlessOwedFrom: number | undefined;
	  }
	| { kind: "lineage_changed" };

type DeliverLine = (line: Buffer, byteOffset: number) => Promise<void>;

/**
 * Open a file for reads of the lines an earlier run committed. `use` gets a
 * function that reads them all once and returns their hash; it gives
 * `undefined` when that is not the hash the cursor holds, and so does this for
 * a file that is now shorter. A file that changed in the meantime throws.
 */
async function withCommittedPrefix<T>(
	input: {
		cursor: ClaudeChildFileCursorV1;
		source: ClaudeJsonlSource;
		telemetry: LocalJsonlTelemetry;
	},
	use: (
		readPrefix: (deliver: DeliverLine | null) => Promise<string>,
	) => Promise<T | undefined>,
): Promise<T | undefined> {
	const { cursor, source } = input;
	const end = cursor.committed_offset_bytes;
	if (
		!isLocalJsonlPhysicalCursorV1(cursor) ||
		end > cursor.observed_size_bytes
	) {
		return undefined;
	}
	const handle = await readSource(source.path, "open", () =>
		openLocalJsonl(source.path),
	);
	let failed = false;
	try {
		const snapshot = await readSource(source.path, "stat", () => handle.stat());
		if (snapshot.size < end) return undefined;
		const readPrefix = async (deliver: DeliverLine | null): Promise<string> => {
			const hash = createHash("sha256");
			let position = 0;
			let lineStart = 0;
			const framer = new LocalJsonlFramer();
			while (position < end) {
				const buffer = Buffer.allocUnsafe(
					Math.min(REPLAY_READ_CHUNK_BYTES, end - position),
				);
				const { bytesRead } = await readSource(source.path, "read", () =>
					handle.read(buffer, 0, buffer.length, position),
				);
				if (bytesRead !== buffer.length) {
					throw new LocalJsonlUnstableSourceError(
						"local JSONL source ended during a committed-prefix read",
					);
				}
				input.telemetry.replayBytesRead += bytesRead;
				position += bytesRead;
				hash.update(buffer);
				if (!deliver) continue;
				for (const line of framer.push(buffer)) {
					await deliver(line.subarray(0, line.length - 1), lineStart);
					lineStart += line.length;
				}
			}
			if (framer.incomplete()) {
				throw new LocalJsonlUnstableSourceError(
					"local JSONL committed offset is not on a line boundary",
				);
			}
			return hash.digest("hex");
		};
		const result = await use(readPrefix);
		if (result === undefined) return undefined;
		const afterHandle = await readSource(source.path, "stat", () =>
			handle.stat(),
		);
		const afterPath = await readSource(source.path, "stat", () =>
			handle.statPath(),
		);
		if (
			afterHandle.dev !== snapshot.dev ||
			afterHandle.ino !== snapshot.ino ||
			afterPath.dev !== snapshot.dev ||
			afterPath.ino !== snapshot.ino ||
			afterHandle.size < snapshot.size ||
			(afterHandle.size === snapshot.size &&
				afterHandle.mtimeMs !== snapshot.mtimeMs)
		) {
			throw new LocalJsonlUnstableSourceError(
				"local JSONL committed prefix changed during a replay",
			);
		}
		return result;
	} catch (error) {
		failed = true;
		throw error;
	} finally {
		if (failed) await handle.close().catch(() => undefined);
		else await readSource(source.path, "close", () => handle.close());
	}
}

/**
 * Emit records from the lines an earlier run committed, `[0, committed)`:
 * messages when `messages` is set, attachments from `attachmentsFrom` on
 * (their uncaptured bodies, or a stream that run never requested). Lines
 * before `attachmentsFrom` are parsed only to carry the session id forward.
 *
 * The committed prefix is proven to be the same bytes the cursor describes
 * BEFORE anything is emitted, and the read stops at the committed offset, so
 * a file that was rotated, truncated or replaced reports `lineage_changed`
 * with nothing emitted (the scan that follows rebuilds it once), and bytes
 * appended since are left to that scan. The delivered bytes are hashed again
 * and the file re-checked afterwards: a source that changed under the replay
 * throws, so the cursor that owes the records is never settled.
 */
async function replayCommittedPrefix(input: {
	attachmentsFrom: number | undefined;
	cursor: ClaudeChildFileCursorV1;
	deps: LineEmitDeps;
	/**
	 * `typed` sends only the messages typed while Claude works; `cards`, only
	 * the owed cards with these ids before this byte; `fromByte`, only the
	 * messages from there on.
	 */
	messages:
		| "all"
		| "typed"
		| "none"
		| { fromByte: number }
		| { cards: ClaudeAnswerCards; ids: ReadonlySet<string> };
	/** From here on, also send the messages without words. */
	wordlessFrom?: number | undefined;
	source: ClaudeJsonlSource;
	subagentSessionId: string | null;
	telemetry: LocalJsonlTelemetry;
}): Promise<CommittedReplay> {
	const { cursor, source } = input;
	const only = (streams: readonly ClaudeChildStream[]): LineEmitDeps => ({
		...input.deps,
		requested: new Map(
			[...input.deps.requested].filter(([name]) =>
				streams.includes(name as ClaudeChildStream),
			),
		),
	});
	const messagesDeps =
		input.messages === "none" && input.wordlessFrom === undefined
			? undefined
			: only(["messages"]);
	const attachmentsDeps =
		input.attachmentsFrom === undefined ? undefined : only(["attachments"]);
	const bothDeps =
		messagesDeps && input.attachmentsFrom !== undefined
			? only(["messages", "attachments"])
			: undefined;
	const observation = makeJsonlObservations(
		source.forcedSessionId,
		input.subagentSessionId,
	);
	let owedFrom: number | undefined;
	let wordlessOwedFrom: number | undefined;
	const onLine = async (line: Buffer, byteOffset: number): Promise<void> => {
		let obj: unknown;
		try {
			obj = JSON.parse(line.toString("utf8"));
		} catch {
			return;
		}
		if (!isRecord(obj)) return;
		observeJsonlFields(obj, observation, source.forcedSessionId);
		const attachments =
			input.attachmentsFrom !== undefined &&
			byteOffset >= input.attachmentsFrom;
		const messages =
			input.messages === "all" ||
			(input.messages === "typed" && queuedUserMessage(obj) !== null) ||
			(typeof input.messages === "object" &&
				"fromByte" in input.messages &&
				byteOffset >= input.messages.fromByte) ||
			(typeof input.messages === "object" &&
				"cards" in input.messages &&
				input.messages.ids.has(answerCardId(obj) ?? "") &&
				isOwedCard(obj, byteOffset, input.messages.cards)) ||
			(input.wordlessFrom !== undefined &&
				byteOffset >= input.wordlessFrom &&
				isWordlessMessage(obj));
		const deps = messages
			? attachments
				? bothDeps
				: messagesDeps
			: attachments
				? attachmentsDeps
				: undefined;
		if (!deps) return;
		if (messages && deps.leaveOutWordless && isWordlessMessage(obj))
			wordlessOwedFrom ??= byteOffset;
		const owed = await processJsonlLine({ deps, obj, obs: observation });
		if (owed && attachments) owedFrom ??= byteOffset;
	};

	const replayed = await withCommittedPrefix(input, async (readPrefix) => {
		// Decide identity first: nothing is emitted for a file that is not the
		// one the cursor describes.
		if ((await readPrefix(null)) !== cursor.committed_prefix_sha256)
			return undefined;
		if ((await readPrefix(onLine)) !== cursor.committed_prefix_sha256) {
			throw new LocalJsonlUnstableSourceError(
				"local JSONL committed prefix changed during a replay",
			);
		}
		return true;
	});
	return replayed
		? { kind: "replayed", attachmentsOwedFrom: owedFrom, wordlessOwedFrom }
		: { kind: "lineage_changed" };
}

/** The id under which the message of this line is saved, if it is a card. */
function answerCardId(obj: JsonlObject): string | undefined {
	const isCard = isOwedCard(obj, 0, {
		answers_owed_to_bytes: 1,
		owed_to_bytes: 1,
	});
	return obj.uuid && isCard ? obj.uuid : undefined;
}

/** An earlier version sent the message of this line without its words. */
function isOwedCard(
	obj: JsonlObject,
	byteOffset: number,
	cards: Omit<ClaudeAnswerCards, "ids">,
): boolean {
	const message = isMessageType(obj.type) ? obj : queuedUserMessage(obj);
	return (
		message !== null &&
		byteOffset < cards.owed_to_bytes &&
		((byteOffset < cards.answers_owed_to_bytes && isAnswerCard(message)) ||
			wasStoredEmpty(message))
	);
}

/**
 * Look once through the lines an earlier run committed and note their question
 * cards. `undefined` when the file is not the one the cursor describes.
 */
async function findAnswerCards(
	cards: ClaudeAnswerCards,
	input: Parameters<typeof withCommittedPrefix>[0],
): Promise<ClaudeAnswerCards | undefined> {
	const ids = new Set<string>();
	let isOwed = false;
	return withCommittedPrefix(input, async (readPrefix) => {
		const hash = await readPrefix(async (line, byteOffset) => {
			if (!(mayHoldAnswerCard(line) || mayHaveBeenStoredEmpty(line))) return;
			let obj: unknown;
			try {
				obj = JSON.parse(line.toString("utf8"));
			} catch {
				return;
			}
			if (!isRecord(obj)) return;
			const id = answerCardId(obj);
			if (!id) return;
			ids.add(id);
			isOwed ||= isOwedCard(obj, byteOffset, cards);
		});
		if (hash !== input.cursor.committed_prefix_sha256) return undefined;
		return {
			...cards,
			ids: [...ids],
			owed_to_bytes: isOwed ? cards.owed_to_bytes : 0,
		};
	});
}

export async function scanChildSource(input: {
	captureContext?: ArtifactCaptureContext | null;
	captureLedger?: ArtifactCaptureLedger | null;
	cursor: ClaudeChildFileCursorV1 | undefined;
	emitRecord: (stream: string, data: RecordData) => Promise<void>;
	emitRecords: boolean;
	isElsewhere?: LineEmitDeps["isElsewhere"];
	requested: Map<string, StreamScope>;
	source: ClaudeJsonlSource;
	telemetry: LocalJsonlTelemetry;
}): Promise<{
	cursor: ClaudeChildFileCursorV1;
}> {
	const subagentSessionId = subagentSessionIdOf(input.source);
	const observation = makeJsonlObservations(
		input.source.forcedSessionId,
		subagentSessionId,
	);
	observation.sessionId =
		input.cursor?.current_session_id ?? observation.sessionId;
	const deps: LineEmitDeps = {
		captureContext: input.captureContext ?? null,
		captureLedger: input.captureLedger ?? null,
		emitRecord: async (stream, data) => {
			input.telemetry.transcriptRecordsEmitted += 1;
			await input.emitRecord(stream, data);
		},
		isElsewhere: input.isElsewhere,
		leaveOutWordless: leavesOutWordless(input.requested),
		requested: input.requested,
	};
	const isWhole = (stream: string) =>
		isWholeKindRequested(input.requested, stream);
	// Chosen records alone settle nothing that a file owes.
	const emitAttachments = isWhole("attachments");
	// A prior run advanced this offset without requesting a stream that is
	// requested now (or the cursor cannot say it did not): its records for the
	// committed lines were never emitted. Emit them first, for that stream
	// alone; the scan below handles new lines for every requested stream.
	const lateStreams = CHILD_STREAMS.filter(
		(stream) =>
			isWhole(stream) &&
			input.cursor?.unemitted_streams?.includes(stream),
	);
	// Attachments owed from a prior run's uncaptured bodies are retried the
	// same way, from their own offset, or from the start when the whole
	// stream is late.
	const priorOwedFrom = input.cursor?.attachments_owed_from_bytes;
	const attachmentsFrom = lateStreams.includes("attachments")
		? 0
		: emitAttachments
			? priorOwedFrom
			: undefined;
	const typedMessagesOwed = input.cursor?.typed_messages_owed === true;
	const messagesOwedFrom = input.cursor?.messages_owed_from_bytes;
	const replayMessages = lateStreams.includes("messages")
		? messagesOwedFrom === undefined
			? "all"
			: { fromByte: messagesOwedFrom }
		: typedMessagesOwed && isWhole("messages")
			? "typed"
			: "none";
	const priorWordlessFrom = input.cursor?.wordless_owed_from_bytes;
	const sendsWordless = isWhole("messages") && isWhole("attachments");
	const wordlessFrom = sendsWordless ? priorWordlessFrom : undefined;
	let replayOwedFrom: number | undefined;
	let replayWordlessFrom: number | undefined;
	let replaySkipped = false;
	if (
		input.cursor &&
		(replayMessages !== "none" ||
			attachmentsFrom !== undefined ||
			wordlessFrom !== undefined)
	) {
		const replay = await replayCommittedPrefix({
			attachmentsFrom,
			cursor: input.cursor,
			deps,
			messages: replayMessages,
			source: input.source,
			subagentSessionId,
			telemetry: input.telemetry,
			wordlessFrom,
		});
		if (replay.kind === "replayed") {
			replayOwedFrom = replay.attachmentsOwedFrom;
			replayWordlessFrom = replay.wordlessOwedFrom;
		} else replaySkipped = true;
	}
	let scanOwedFrom: number | undefined;
	let scanWordlessFrom: number | undefined;
	const newCards = new Set<string>();
	const result = await scanClaudeJsonl({
		path: input.source.path,
		prior: input.cursor,
		onObject: async (obj, byteOffset) => {
			const card = answerCardId(obj);
			if (card) newCards.add(card);
			observeJsonlFields(obj, observation, input.source.forcedSessionId);
			const owed = await processJsonlLine({
				buildOnly: !input.emitRecords,
				deps,
				obj,
				obs: observation,
			});
			if (owed) scanOwedFrom ??= byteOffset;
			if (
				input.emitRecords &&
				deps.leaveOutWordless &&
				scanWordlessFrom === undefined &&
				isWordlessMessage(obj)
			)
				scanWordlessFrom = byteOffset;
		},
	});
	observeLocalJsonlScan(input.telemetry, result);
	const rebuilt = result.decision.kind === "rebuild";
	// A replay that found a different file emitted nothing. The scan above
	// rebuilt it, which re-derived every line for every requested stream; if
	// it somehow did not (the file changed back in between), the debts stay.
	const debtsKept = replaySkipped && !rebuilt;
	// A rebuild re-derived every line, so earlier offsets no longer apply. A
	// run without the attachments stream leaves a prior obligation in place.
	const owedFrom = emitAttachments
		? rebuilt
			? scanOwedFrom
			: debtsKept
				? (priorOwedFrom ?? scanOwedFrom)
				: (replayOwedFrom ?? scanOwedFrom)
		: rebuilt
			? undefined
			: priorOwedFrom;
	// Where the first message without words stands that no run has sent. A rebuild
	// read every line, so earlier offsets no longer apply.
	const wordlessOwed = [
		...(rebuilt || (sendsWordless && !debtsKept) ? [] : [priorWordlessFrom]),
		...(rebuilt ? [] : [replayWordlessFrom]),
		scanWordlessFrom,
	].filter((from) => from !== undefined);
	// A stream this run did not request, or only a few records of, lacks records
	// of the lines the offset moved past, and keeps owing the ones an earlier run
	// skipped. One requested whole is settled by the replay or the rebuild above.
	const advanced =
		!input.cursor ||
		rebuilt ||
		result.cursor.committed_offset_bytes !==
			input.cursor.committed_offset_bytes;
	const unemittedStreams = CHILD_STREAMS.filter((stream) =>
		isWhole(stream)
			? debtsKept && lateStreams.includes(stream)
			: advanced || input.cursor?.unemitted_streams?.includes(stream),
	);
	// The typed messages are settled by their replay, by a rebuild, or by the
	// whole replay that the file owes instead.
	const typedStillOwed =
		typedMessagesOwed &&
		!rebuilt &&
		!unemittedStreams.includes("messages") &&
		(debtsKept || !isWhole("messages"));
	const priorCards = rebuilt ? undefined : input.cursor?.answer_cards;
	const cardIds =
		priorCards && !priorCards.ids
			? undefined
			: [...new Set([...(priorCards?.ids ?? []), ...newCards])];
	// Whoever owes all messages, or sent them all just now, owes no cards besides.
	const cardsOwedTo =
		replayMessages === "all" || unemittedStreams.includes("messages")
			? 0
			: (priorCards?.owed_to_bytes ?? 0);
	// The lines up to this run's start were sent, unless they owe something.
	const messagesNowOwedFrom =
		!unemittedStreams.includes("messages") || !input.cursor || rebuilt
			? undefined
			: input.cursor.unemitted_streams?.includes("messages")
				? messagesOwedFrom
				: typedMessagesOwed || (priorCards?.owed_to_bytes ?? 0) > 0
					? undefined
					: input.cursor.committed_offset_bytes;
	const {
		answer_cards: _cards,
		attachments_owed_from_bytes: _settled,
		messages_owed_from_bytes: _from,
		typed_messages_owed: _typed,
		unemitted_streams: _covered,
		wordless_owed_from_bytes: _wordless,
		...physical
	} = result.cursor as ClaudeChildFileCursorV1;
	return {
		cursor: {
			...physical,
			...(cardIds?.length === 0
				? {}
				: {
						answer_cards: {
							answers_owed_to_bytes: priorCards?.answers_owed_to_bytes ?? 0,
							...(cardIds ? { ids: cardIds } : {}),
							owed_to_bytes: cardsOwedTo,
						},
					}),
			current_session_id: observation.sessionId,
			...(owedFrom === undefined
				? {}
				: { attachments_owed_from_bytes: owedFrom }),
			...(messagesNowOwedFrom === undefined
				? {}
				: { messages_owed_from_bytes: messagesNowOwedFrom }),
			...(typedStillOwed ? { typed_messages_owed: true } : {}),
			unemitted_streams: unemittedStreams,
			...(wordlessOwed.length === 0
				? {}
				: { wordless_owed_from_bytes: Math.min(...wordlessOwed) }),
		},
	};
}

/**
 * Send the messages that an earlier version sent without their words (see
 * `ClaudeAnswerCards`), and nothing else. It comes last in a run and uses what is left of its
 * limit. Changes `cursors`; returns true when a later run has to go on.
 *
 * Two files can hold the same message under two sessions, and sending it again
 * could move it to the other conversation. So all files are looked through first
 * and only a card that stands in exactly one of them is sent. A file that cannot
 * be read, or is left out, holds back the cards of its own project folder alone:
 * a copy is made beside its original. Two cases stay, in which a message moves to
 * the other conversation: its copy is gone before the card is sent, or the copy
 * stands in another folder that nobody can look through yet.
 */
async function sendOwedCards(input: {
	cursors: Record<string, ClaudeChildFileCursorV1>;
	deps: LineEmitDeps;
	folderOf: (path: string) => string;
	isAtLimit: (bytesRead: number) => boolean;
	/** False for a run that does not ask for all messages: the debt stays. */
	isRequested: boolean;
	isUnavailable: (path: string) => boolean;
	sourceGaps: Record<string, ClaudeSourceGap>;
	sources: readonly ClaudeJsonlSource[];
	telemetry: LocalJsonlTelemetry;
}): Promise<boolean> {
	const { cursors, folderOf, sources, telemetry } = input;
	const setCards = (path: string, cards: ClaudeAnswerCards | undefined) => {
		const { answer_cards: _, ...cursor } =
			cursors[path] as ClaudeChildFileCursorV1;
		cursors[path] = cards ? { ...cursor, answer_cards: cards } : cursor;
	};
	/** All notes stay while any card still waits: its copy can be in any folder. */
	const dropNotes = () => {
		const all = Object.entries(cursors);
		if (all.some(([, cursor]) => cursor.answer_cards?.owed_to_bytes)) return;
		for (const [path, cursor] of all)
			if (cursor.answer_cards) setCards(path, undefined);
	};
	const present = new Set(sources.map((source) => source.path));
	/** Project folders with a file that nobody can look through now. */
	const held = new Set<string>();
	for (const [path, cursor] of Object.entries(cursors)) {
		if (!cursor.answer_cards || present.has(path)) continue;
		if (!input.isUnavailable(path)) setCards(path, undefined);
		else if (!cursor.answer_cards.ids) held.add(folderOf(path));
	}
	const isOwed = Object.values(cursors).some(
		(cursor) => cursor.answer_cards?.owed_to_bytes,
	);
	if (!isOwed) dropNotes();
	if (!(isOwed && input.isRequested)) return false;

	let bytesRead = 0;
	let isUnfinished = false;
	const look = async <T>(
		{ path }: ClaudeJsonlSource,
		read: (cursor: ClaudeChildFileCursorV1) => Promise<T | undefined>,
	): Promise<T | undefined> => {
		const cursor = cursors[path] as ClaudeChildFileCursorV1;
		const before = telemetry.replayBytesRead;
		// Its messages are all there, so a failure is not reported as a gap.
		const result = await tryScanTranscript(path, {}, () => read(cursor));
		// What was really read: a file that cannot be opened uses up no limit.
		bytesRead += telemetry.replayBytesRead - before;
		if (result === undefined) held.add(folderOf(path));
		return result;
	};
	for (const source of sources) {
		const cursor = cursors[source.path];
		if (!cursor) {
			if (input.sourceGaps[source.path]) held.add(folderOf(source.path));
			else isUnfinished = true;
			continue;
		}
		const cards = cursor.answer_cards;
		if (!cards || cards.ids) continue;
		if (input.isAtLimit(bytesRead)) return true;
		const found = await look(source, () =>
			findAnswerCards(cards, { cursor, source, telemetry }),
		);
		if (found) setCards(source.path, found.ids?.length ? found : undefined);
	}
	if (isUnfinished) return true;

	const filesWith = new Map<string, number>();
	for (const cursor of Object.values(cursors))
		for (const id of cursor.answer_cards?.ids ?? [])
			filesWith.set(id, (filesWith.get(id) ?? 0) + 1);
	for (const source of sources) {
		const cards = cursors[source.path]?.answer_cards;
		if (!(cards?.ids && cards.owed_to_bytes > 0)) continue;
		if (held.has(folderOf(source.path))) continue;
		const single = new Set(cards.ids.filter((id) => filesWith.get(id) === 1));
		if (single.size > 0) {
			if (input.isAtLimit(bytesRead)) return true;
			const sent = await look(source, async (cursor) => {
				const replay = await replayCommittedPrefix({
					attachmentsFrom: undefined,
					cursor,
					deps: input.deps,
					messages: { cards, ids: single },
					source,
					subagentSessionId: subagentSessionIdOf(source),
					telemetry,
				});
				return replay.kind === "replayed" ? true : undefined;
			});
			if (!sent) continue;
		}
		setCards(source.path, { ...cards, owed_to_bytes: 0 });
	}
	dropNotes();
	return false;
}

async function emitChangedSessions(input: {
	coverage: LocalCollectionCoverage;
	emitRecord: (stream: string, data: RecordData) => Promise<void>;
	next: Map<string, SessionAccumulator>;
	prior: Record<string, SessionAccumulator>;
	requested: Map<string, StreamScope>;
}): Promise<void> {
	if (!input.requested.has("sessions")) {
		return;
	}
	for (const [id, aggregate] of input.next) {
		if (
			!input.prior[id] ||
			canonicalJson(input.prior[id]) !== canonicalJson(aggregate)
		) {
			await input.emitRecord("sessions", { ...aggregate });
		} else {
			input.coverage.unchanged("sessions", { ...aggregate });
		}
	}
}

async function isReadableDirectory(path: string): Promise<boolean> {
	try {
		const st = await stat(path);
		return st.isDirectory();
	} catch {
		return false;
	}
}

/** A dangling link is present, so a broken `skills` link is not "no skills". */
async function isAbsent(path: string): Promise<boolean> {
	try {
		await lstat(path);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException)?.code === "ENOENT";
	}
}

/**
 * Claude Code creates neither `skills` nor `commands`: the person does, with
 * their first one. So inside a readable Claude home, a missing folder is empty.
 */
async function isUsableAuthoredDir(
	claudeHome: string,
	name: string,
): Promise<boolean> {
	const dir = join(claudeHome, name);
	return (
		(await isReadableDirectory(dir)) ||
		((await isReadableDirectory(claudeHome)) && (await isAbsent(dir)))
	);
}

async function assertRequestedClaudeSources(input: {
	baseDir: string;
	claudeHome: string;
	requested: Map<string, StreamScope>;
}): Promise<void> {
	const missing: string[] = [];
	const needsProjects =
		input.requested.has("sessions") ||
		input.requested.has("messages") ||
		input.requested.has("attachments") ||
		input.requested.has("memory_notes");

	if (needsProjects && !(await isReadableDirectory(input.baseDir))) {
		missing.push(`CLAUDE_CODE_PROJECTS_DIR=${input.baseDir}`);
	}
	if (
		input.requested.has("skills") &&
		!(await isUsableAuthoredDir(input.claudeHome, "skills"))
	) {
		missing.push(
			`CLAUDE_CODE_HOME skills directory=${join(input.claudeHome, "skills")}`,
		);
	}
	if (
		input.requested.has("slash_commands") &&
		!(await isUsableAuthoredDir(input.claudeHome, "commands"))
	) {
		missing.push(
			`CLAUDE_CODE_HOME commands directory=${join(input.claudeHome, "commands")}`,
		);
	}
	if (missing.length > 0) {
		throw new Error(
			`requested Claude Code local source path(s) are missing or unreadable: ${missing.join(", ")}`,
		);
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
	emit: CollectContext["emit"];
	emitRecord: (stream: string, data: RecordData) => Promise<void>;
	isSelected?: CollectContext["isRecordSelected"];
	priorState: unknown;
	records: readonly RecordData[];
	stream: string;
}): Promise<void> {
	const cursor = openInventoryFingerprintCursor(input.priorState, input.collectionMode);
	const retained = new Map<string, string>();
	for (const record of input.records) {
		if (!(input.isSelected?.(input.stream, record) ?? true)) {
			const id = String(record.id);
			const previous = cursor.priorFingerprint(id);
			if (previous !== undefined) retained.set(id, previous);
			await input.emitRecord(input.stream, record);
		} else if (cursor.shouldEmit(record) || input.collectionMode === "full_refresh") {
			await input.emitRecord(input.stream, record);
		} else {
			input.coverage.unchanged(input.stream, record);
		}
	}
	cursor.dropUnseenIds();
	const inventoryCursor: Record<string, unknown> = { fetched_at: nowIso() };
	const fingerprints = { ...Object.fromEntries(retained), ...cursor.toState() };
	if (Object.keys(fingerprints).length > 0) {
		inventoryCursor.fingerprints = fingerprints;
	}
	await input.emit({
		type: "STATE",
		stream: input.stream,
		cursor: inventoryCursor,
	});
}

async function emitLocalInventoryStreams(input: {
	collectionMode?: "full_refresh" | "incremental" | undefined;
	coverage: LocalCollectionCoverage;
	claudeHome: string;
	emit: CollectContext["emit"];
	emitRecord: (stream: string, data: RecordData) => Promise<void>;
	isSelected?: CollectContext["isRecordSelected"];
	inventory: Awaited<ReturnType<typeof buildLocalSourceInventory>>;
	requested: Map<string, StreamScope>;
	state: ClaudeCodeState;
}): Promise<void> {
	for (const [stream, records] of input.inventory.recordsByStream) {
		// file_history has both the store-root inventory record and its directory
		// entries. They must share one fingerprint cursor and one STATE write;
		// separate gated passes would prune one half of the other pass's cursor.
		if (stream === "file_history" || !input.requested.has(stream)) {
			continue;
		}
		await emitGatedInventoryStream({
			collectionMode: input.collectionMode,
			coverage: input.coverage,
			emit: input.emit,
			emitRecord: input.emitRecord,
			isSelected: input.isSelected,
			priorState: input.state[stream],
			records,
			stream,
		});
	}
	if (input.requested.has("file_history")) {
		const entries = await listDirectoryInventory({
			tool: "claude_code",
			sourceHome: input.claudeHome,
			relativeRoot: "file-history",
			store: "file_history",
			stream: "file_history",
			reason: "metadata-only until payload contract is approved",
		});
		await emitGatedInventoryStream({
			collectionMode: input.collectionMode,
			coverage: input.coverage,
			emit: input.emit,
			emitRecord: input.emitRecord,
			isSelected: input.isSelected,
			priorState: input.state.file_history,
			records: [
				...(input.inventory.recordsByStream.get("file_history") ?? []),
				...entries,
			],
			stream: "file_history",
		});
	}
}

// ─── collect() wrapper ──────────────────────────────────────────────────

async function runSkillsAndCommands(
	coverage: LocalCollectionCoverage,
	claudeHome: string,
	requested: Map<string, StreamScope>,
	emit: CollectContext["emit"],
	emitRecord: (stream: string, data: RecordData) => Promise<void>,
	state: {
		skillsMtimes: Record<string, number>;
		newSkillsMtimes: Record<string, number>;
		slashCommandMtimes: Record<string, number>;
		newSlashCommandMtimes: Record<string, number>;
		usageMtimes: Record<string, number>;
		newUsageMtimes: Record<string, number>;
	},
): Promise<void> {
	// A scan that FAILED must not checkpoint. The cursor is a claim about what
	// the source contained; writing one after a failed enumeration persists
	// "this owner has no skills" as fact and suppresses the files forever on
	// subsequent runs. Track each scan's outcome and gate its STATE on success.
	let skillsScanned = true;
	let slashCommandsScanned = true;
	let usageScanned = true;
	try {
		await emitSkills({
			coverage,
			claudeHome,
			requested,
			emitRecord,
			fileMtimes: state.skillsMtimes,
			newMtimes: state.newSkillsMtimes,
		});
	} catch {
		skillsScanned = false;
		connectorDiagnostic("claude_code", "scan_skipped", {
			stream: "skills",
		});
		await emit({
			type: "PROGRESS",
			message: "Could not read Claude Code skills; skipped",
		});
	}
	try {
		await emitSlashCommands({
			coverage,
			claudeHome,
			requested,
			emitRecord,
			fileMtimes: state.slashCommandMtimes,
			newMtimes: state.newSlashCommandMtimes,
		});
	} catch {
		slashCommandsScanned = false;
		connectorDiagnostic("claude_code", "scan_skipped", {
			stream: "slash_commands",
		});
		await emit({
			type: "PROGRESS",
			message: "Could not read Claude Code slash commands; skipped",
		});
	}
	try {
		await emitUsage({
			coverage,
			claudeHome,
			requested,
			emitRecord,
			fileMtimes: state.usageMtimes,
			newMtimes: state.newUsageMtimes,
		});
	} catch {
		usageScanned = false;
		connectorDiagnostic("claude_code", "scan_skipped", {
			stream: "usage",
		});
		await emit({
			type: "PROGRESS",
			message: "Could not read Claude Code usage data; skipped",
		});
	}
	if (requested.has("skills")) {
		if (skillsScanned) {
			await emit({
				type: "STATE",
				stream: "skills",
				cursor: { file_mtimes: state.newSkillsMtimes, fetched_at: nowIso() },
			});
		} else {
			await emit({
				type: "SKIP_RESULT",
				stream: "skills",
				reason: "source_unreadable",
				message:
					"The Claude Code skills directory could not be enumerated, so its contents are unknown for this run",
			});
		}
	}
	if (requested.has("slash_commands")) {
		if (slashCommandsScanned) {
			await emit({
				type: "STATE",
				stream: "slash_commands",
				cursor: {
					file_mtimes: state.newSlashCommandMtimes,
					fetched_at: nowIso(),
				},
			});
		} else {
			await emit({
				type: "SKIP_RESULT",
				stream: "slash_commands",
				reason: "source_unreadable",
				message:
					"The Claude Code commands directory could not be enumerated, so its contents are unknown for this run",
			});
		}
	}
	if (requested.has("usage")) {
		if (usageScanned) {
			await emit({
				type: "STATE",
				stream: "usage",
				cursor: { file_mtimes: state.newUsageMtimes, fetched_at: nowIso() },
			});
		} else {
			await emit({
				type: "SKIP_RESULT",
				stream: "usage",
				reason: "source_unreadable",
				message:
					"The Claude Code usage stats file could not be read, so usage totals are unknown for this run",
			});
		}
	}
}

function streamFileMtimes(
	state: ClaudeCodeState,
	stream:
		| "memory_notes"
		| "messages"
		| "sessions"
		| "skills"
		| "slash_commands"
		| "usage",
): Record<string, number> | undefined {
	return state[stream]?.file_mtimes;
}

/**
 * The change times to save beside `cursors`. A position holds the change time
 * of its own file, so only files without one are listed.
 */
function timesWithoutPosition(
	mtimes: Record<string, number>,
	cursors: Record<string, unknown>,
): Record<string, number> {
	return Object.fromEntries(
		Object.entries(mtimes).filter(([path]) => !Object.hasOwn(cursors, path)),
	);
}

/**
 * Read mtime-only transcript state for one stream's pre-v1 lineage. A legacy
 * mtime is only an eligibility hint: the scanner still reads the source and
 * returns a physical cursor before the migration can suppress its records.
 * Messages and sessions deliberately call this separately: a current mtime in
 * one stream is not proof that another stream was ever delivered.
 */
function readLegacyJsonlMtimes(value: unknown): Map<string, Set<number>> {
	const mtimes = new Map<string, Set<number>>();
	if (!isRecord(value)) {
		return mtimes;
	}
	for (const [path, mtime] of Object.entries(value)) {
		if (typeof mtime !== "number" || !Number.isFinite(mtime)) {
			continue;
		}
		const known = mtimes.get(path) ?? new Set<number>();
		known.add(mtime);
		mtimes.set(path, known);
	}
	return mtimes;
}

function matchesLegacyJsonlMtime(
	mtimes: Map<string, Set<number>>,
	path: string,
	observedMtimeMs: number,
): boolean {
	return mtimes.get(path)?.has(observedMtimeMs) ?? false;
}

// Guarded so `import "./index.ts"` in tests doesn't spin up the runtime
// and block the Node event loop on stdin. Only fires when this module
// IS the process entry point (i.e. `tsx connectors/claude_code/index.ts`).
if (isMainModule(import.meta.url)) {
	let isSelected: CollectContext["isRecordSelected"];
	const coverage = buildLocalCollectionCoverage(
		validateRecord,
		(stream, data) => isSelected?.(stream, data) ?? true,
		{ messages: "sessions", attachments: "sessions", memory_notes: "sessions" },
	);
	runConnector({
		name: "claude_code",
		validateRecord: coverage.validateRecord,
		async collect({
			collectionMode,
			state,
			requested,
			emit: rawEmit,
			emitRecord: rawEmitRecord,
			isRecordSelected,
		}) {
			isSelected = isRecordSelected;
			let recordsSent = 0;
			const emitRecord: CollectContext["emitRecord"] = async (...record) => {
				recordsSent += 1;
				await rawEmitRecord(...record);
			};
			const emit: CollectContext["emit"] = async (message) => {
				if (message.type === "SKIP_RESULT") coverage.incomplete(message.stream);
				await rawEmit(message);
			};
			const reportedGaps = new Set<string>();
			const claudeHome =
				process.env.CLAUDE_CODE_HOME || join(homedir(), ".claude");
			const projectsDir =
				process.env.CLAUDE_CODE_PROJECTS_DIR || join(claudeHome, "projects");
			const reportGaps = async (gaps: ClaudeJsonlGap[] | undefined) => {
				for (const gap of gaps ?? []) {
					const key = JSON.stringify(gap);
					if (reportedGaps.has(key) || isLeftOutPath(gap.path)) continue;
					reportedGaps.add(key);
					for (const stream of ["sessions", "messages", "attachments"]) {
						if (requested.has(stream))
							await emit({
								type: "SKIP_RESULT",
								stream,
								reason: JSONL_GAP_SKIP_REASON[gap.reason],
								message:
									gap.reason === "truncated_jsonl_tail"
										? "Claude Code deferred an unterminated JSONL tail; other source records were collected"
										: "Claude Code skipped an invalid JSONL record; other source records were collected",
								diagnostics: { ...gap },
							});
					}
				}
			};
			const reportSourceGaps = async (
				streams: string[],
				gaps: Record<string, ClaudeSourceGap>,
			) => {
				if (!streams.some((stream) => requested.has(stream))) return;
				for (const gap of Object.values(gaps)) {
					if (isLeftOutPath(gap.path)) continue;
					reportedGaps.add(JSON.stringify(gap));
					for (const stream of streams) {
						if (requested.has(stream))
							await emit({
								type: "SKIP_RESULT",
								stream,
								reason: "source_read_error",
								message:
									gap.error_code === ZSTD_UNAVAILABLE
										? "A compressed Claude Code session was not read, because that needs Node.js 22.15 or newer; other sessions continue"
										: "Claude Code could not read a transcript; its prior cursor is retained for retry",
								diagnostics: { ...gap },
							});
					}
				}
			};
			const failedDirectories = new Set<string>();
			const reportedDirectoryStreams = new Set<string>();
			const reportDirectoryError: DirectoryReadFailure = async (
				path,
				error,
			) => {
				failedDirectories.add(path);
				const gap = {
					path,
					reason: "source_directory_read_error",
					error_code:
						isRecord(error) && typeof error.code === "string"
							? error.code
							: "UNKNOWN",
				};
				for (const stream of [
					"sessions",
					"messages",
					"attachments",
					"memory_notes",
				]) {
					const key = `${path}\0${stream}`;
					if (!requested.has(stream) || reportedDirectoryStreams.has(key))
						continue;
					await emit({
						type: "SKIP_RESULT",
						stream,
						reason: "source_directory_read_error",
						message:
							"Claude Code could not enumerate a source directory; known file cursors are retained for retry",
						diagnostics: gap,
					});
					reportedDirectoryStreams.add(key);
					reportedGaps.add(JSON.stringify(gap));
				}
			};
			const skippedSymlinks = new Set<string>();
			const reportSymlink: SymlinkSkipped = async (path) => {
				if (skippedSymlinks.has(path)) return;
				skippedSymlinks.add(path);
				let target: string;
				try {
					target = await readlink(path);
				} catch (error) {
					await reportDirectoryError(path, error);
					return;
				}
				for (const stream of ["sessions", "messages", "attachments"]) {
					if (!requested.has(stream)) continue;
					await emit({
						type: "SKIP_RESULT",
						stream,
						reason: "symlink_skipped",
						message:
							"Claude Code skipped a symbolic link without reading its target",
						diagnostics: { path, target_path: resolve(dirname(path), target) },
					});
					reportedGaps.add(`symlink:${path}`);
				}
			};
			const projectFolderOf = (path: string): string | undefined => {
				// The setting can be relative or end with a slash.
				const root = resolve(projectsDir) + sep;
				const full = resolve(path);
				if (!full.startsWith(root)) return undefined;
				return full.slice(root.length).split(sep)[0];
			};
			/**
			 * In a project folder that the person's options leave out. It is not read
			 * and nothing of it is sent. The places of its messages, attachments and
			 * notes stay, so that taken in again it goes on where it was. Its places
			 * for the summaries go, as those of a deleted file do: a total holds only
			 * lines of folders that are read, and is made again when that changes.
			 */
			const isLeftOutPath = (path: string): boolean => {
				const name = projectFolderOf(path);
				return name !== undefined && !isChosenProjectDir(name);
			};
			const isUnreadablePath = (path: string): boolean =>
				[...failedDirectories, ...skippedSymlinks].some(
					(directory) => path === directory || path.startsWith(directory + sep),
				);
			const isUnavailablePath = (path: string): boolean =>
				isLeftOutPath(path) || isUnreadablePath(path);
			const retain = <T>(
				prior: Record<string, T>,
				next: Record<string, T>,
				isKept: (path: string) => boolean,
			): void => {
				for (const [path, value] of Object.entries(prior))
					if (isKept(path) && next[path] === undefined) next[path] = value;
			};

			// The artifact stores live with the collector runner that spawned this
			// process; `bin/collector-runner.ts` hands their locations over in the
			// child env. Null means this run has none (a fixture, or a caller that
			// has not opted in) and every body is honestly recorded `unavailable`.
			const openedCapture = openArtifactCapture({ connectorId: "claude_code" });
			// N4: the store is live from here, so its release guard starts here too.
			// Everything below — inventory build and the scan — can
			// reject, and a guard that only wrapped the final collection call would
			// leak the handle for every one of those earlier failures.
			try {
				const captureContext = openedCapture?.context ?? null;
				const captureLedger = new ArtifactCaptureLedger({
					enabled: captureContext !== null,
				});

				const baseDir = projectsDir;
				// Build the source inventory from path metadata. This walk never reads
				// payload, so it is safe on a partial or empty home.
				const enumerationScope = readEnumerationScope(requested, [
					"sessions",
					"messages",
					"attachments",
				]);
				const inventory = await buildLocalSourceInventory(
					"claude_code",
					claudeHome,
					CLAUDE_CODE_KNOWN_LOCAL_STORES,
				);
				await emit({
					type: "PROGRESS",
					message: reportLocalInventory({
						inventory,
						source: "claude_code",
						toolLabel: "Claude Code",
					}),
				});
				// The owner-declared boundary rides on the stream scopes the runtime
				// already threads through. Read once here and applied at ENUMERATION so a
				// bounded run does not open files it was never asked to collect.
				const { exclude, include } = readProjectOptions();
				if (
					scopeBoundsEnumeration(enumerationScope) ||
					exclude.length + include.length > 0
				) {
					const boundedRoots = enumerationScope?.source_roots?.length ?? 0;
					connectorDiagnostic("claude_code", "enumeration_bounded", {
						roots: boundedRoots,
					});
					await emit({
						type: "PROGRESS",
						message:
							"Limiting the Claude Code scan to your selected date range or folders",
					});
				}
				const typedState = state as ClaudeCodeState;
				const savedChildren = childPosition(typedState, requested);
				try {
					await assertRequestedClaudeSources({
						baseDir,
						claudeHome,
						requested,
					});
				} catch (error) {
					// A failed source preflight cannot prove older parse gaps repaired.
					await reportSourceGaps(
						["sessions"],
						readSourceGaps(typedState.sessions?.source_gaps),
					);
					await reportSourceGaps(
						["messages", "attachments"],
						readSourceGaps(savedChildren?.source_gaps),
					);
					if (requested.has("sessions")) {
						for (const cursor of Object.values(
							readSessionFileCursors(typedState.sessions?.file_cursors).cursors,
						))
							await reportGaps(cursor.jsonl_gaps);
					}
					if (requested.has("messages") || requested.has("attachments")) {
						for (const cursor of Object.values(
							readChildFileCursors(
								savedChildren?.file_cursors,
								MESSAGES_CURSOR_VERSION,
								{},
							),
						))
							await reportGaps(cursor.jsonl_gaps);
					}
					throw error;
				}
				// The runtime drops records before the start date, but the saved
				// positions pass them. An earlier start date, or none, therefore
				// needs what the positions skipped.
				const readSince = (stream: string): string | undefined =>
					requested.get(stream)?.time_range?.since;
				const startsEarlierThan = (
					prior: string | undefined,
					stream: string,
				): boolean => {
					if (prior === undefined || !requested.has(stream)) return false;
					const since = readSince(stream);
					return (
						since === undefined || isOutsideTimeRange({ since: prior }, since)
					);
				};
				const priorSessionsSince = typedState.sessions?.read_since;
				const priorChildSince = savedChildren?.read_since;
				const sessionsWidened = startsEarlierThan(
					priorSessionsSince,
					"sessions",
				);
				const childrenWidened = CHILD_STREAMS.some((stream) =>
					startsEarlierThan(priorChildSince?.[stream], stream),
				);
				// A stream this run does not ask for keeps the date it was read under.
				const childReadSince: ClaudeMessagesCursorV1["read_since"] = {};
				for (const stream of CHILD_STREAMS) {
					const since = requested.has(stream)
						? readSince(stream)
						: priorChildSince?.[stream];
					if (since) childReadSince[stream] = since;
				}
				// STATE is stream-keyed per Collection Profile. JSONL child emits and
				// session aggregation use separate cursors so sessions can backfill
				// without re-emitting unchanged child records. Fall back to top-level
				// for pre-stream-keyed message state.
				const messageFileMtimes: Record<string, number> = childrenWidened
					? {}
					: (savedChildren?.file_mtimes ??
						typedState.file_mtimes ??
						{});
				const sessionFileMtimes = sessionsWidened
					? {}
					: (streamFileMtimes(typedState, "sessions") ?? {});
				const skillsMtimes = streamFileMtimes(typedState, "skills") ?? {};
				const slashCommandMtimes =
					streamFileMtimes(typedState, "slash_commands") ?? {};
				const memoryNoteMtimes =
					streamFileMtimes(typedState, "memory_notes") ?? {};
				const usageMtimes = streamFileMtimes(typedState, "usage") ?? {};
				const newSkillsMtimes: Record<string, number> = { ...skillsMtimes };
				const newSlashCommandMtimes: Record<string, number> = {
					...slashCommandMtimes,
				};
				const newMemoryNoteMtimes: Record<string, number> = {
					...memoryNoteMtimes,
				};
				const newUsageMtimes: Record<string, number> = { ...usageMtimes };

				await emitLocalInventoryStreams({
					collectionMode,
					coverage,
					claudeHome,
					emit,
					emitRecord,
					isSelected: isRecordSelected,
					inventory,
					requested,
					state: typedState,
				});

				await runSkillsAndCommands(
					coverage,
					claudeHome,
					requested,
					emit,
					emitRecord,
					{
						skillsMtimes,
						newSkillsMtimes,
						slashCommandMtimes,
						newSlashCommandMtimes,
						usageMtimes,
						newUsageMtimes,
					},
				);

				// The parent-first state machine intentionally keeps the temporal
				// ordering visible here: session records/state, non-JSONL attachments,
				// then child records/state. Extracting those transitions
				// would hide the checkpoint barrier behind a shallow orchestration API.
				const collectProjectStreams = async (): Promise<void> => {
					// ---- sessions / messages / attachments ----
					const needsProjects =
						requested.has("sessions") ||
						requested.has("messages") ||
						requested.has("attachments") ||
						requested.has("memory_notes");
					if (!needsProjects) return;

					const messageRaw = savedChildren;
					const sessionsRaw = typedState.sessions;
					const sessionSourceGaps = readSourceGaps(sessionsRaw?.source_gaps);
					const childSourceGaps = readSourceGaps(messageRaw?.source_gaps);
					// Version 1 message cursors predate `messages.prose`: ignore their
					// byte offsets so each file is read once more and every message is
					// re-emitted with `prose`. They are not a pre-v1 lineage, so their
					// mtimes must not baseline (suppress) that re-read.
					const messageUsesLegacyJsonlMtimes =
						messageRaw?.local_jsonl_cursor_version !== 1 &&
						!MESSAGES_CURSOR_VERSIONS.has(
							messageRaw?.local_jsonl_cursor_version,
						);
					const sessionsUsesLegacyJsonlMtimes = !SESSIONS_CURSOR_VERSIONS.has(
						sessionsRaw?.local_jsonl_cursor_version,
					);
					const messageLegacyJsonlMtimes = readLegacyJsonlMtimes(
						messageUsesLegacyJsonlMtimes
							? (messageRaw?.file_mtimes ?? typedState.file_mtimes)
							: undefined,
					);
					const sessionLegacyJsonlMtimes = readLegacyJsonlMtimes(
						sessionsUsesLegacyJsonlMtimes
							? sessionsRaw?.file_mtimes
							: undefined,
					);
					// A v1 cursor stays usable (incremental) for a run that does not
					// sync messages; only a messages run ignores its offsets. A v2
					// cursor never recorded which streams its offsets cover, so its
					// files owe every requested stream one replay; files of the other
					// versions are believed only where they state their coverage.
					const messageCursorVersion = messageRaw?.local_jsonl_cursor_version;
					const priorChildCursors =
						!childrenWidened &&
						(MESSAGES_CURSOR_VERSIONS.has(messageCursorVersion) ||
							(messageCursorVersion === 1 &&
								!isWholeKindRequested(requested, "messages")))
							? readChildFileCursors(
									messageRaw?.file_cursors,
									messageCursorVersion,
									messageFileMtimes,
								)
							: {};
					const decodedSessionCursors = sessionsUsesLegacyJsonlMtimes
						? { cursors: {}, valid: false }
						: readSessionFileCursors(sessionsRaw?.file_cursors);
					const decodedSessionAggregates = sessionsUsesLegacyJsonlMtimes
						? { aggregates: {}, valid: false }
						: readSessionAggregates(sessionsRaw?.session_aggregates);
					const priorSessionCursors = decodedSessionCursors.cursors;
					const priorSessionAggregates = decodedSessionAggregates.aggregates;
					const sessionSnapshotIsValid =
						decodedSessionCursors.valid && decodedSessionAggregates.valid;
					const knownGaps = [sessionSourceGaps, childSourceGaps];
					const sources = await discoverClaudeJsonlSources(
						baseDir,
						emit,
						enumerationScope,
						reportDirectoryError,
						reportSymlink,
					);
					if (sources === null) {
						return;
					}
					const enumeratedPaths = new Set(sources.map((source) => source.path));
					// A file deleted between the listing and the read was reported once.
					// It can never be read, so it must not stay "to be read again".
					for (const gaps of knownGaps) {
						for (const path of Object.keys(gaps)) {
							if (
								!(enumeratedPaths.has(path) || isUnavailablePath(path)) &&
								(await isAbsent(path))
							)
								delete gaps[path];
						}
					}
					for (const path of Object.keys(sessionSourceGaps))
						if (isLeftOutPath(path)) delete sessionSourceGaps[path];
					const sourcePaths = new Set(enumeratedPaths);
					const unavailableSessionCursors: Record<
						string,
						ClaudeSessionFileCursorV1
					> = {};
					retain(
						priorSessionCursors,
						unavailableSessionCursors,
						isUnreadablePath,
					);
					// Absence cannot prove a saved parse gap repaired. Keep the original
					// boundary and evidence until this file can actually be read again,
					// here or where it was moved to.
					for (const [path, cursor] of Object.entries(priorSessionCursors)) {
						if (enumeratedPaths.has(path) || !cursor.jsonl_gaps?.length)
							continue;
						// In a folder that cannot be read now, so it need not be gone.
						if (unavailableSessionCursors[path] || isLeftOutPath(path))
							continue;
						// Without its gaps, the old position is that of any deleted file,
						// also in later runs, where the new path has a position too. What
						// the file still owes is in the position of the messages.
						if (await wasMoved(path, cursor, sources, priorSessionCursors))
							priorSessionCursors[path] = { ...cursor, jsonl_gaps: [] };
						else unavailableSessionCursors[path] = cursor;
					}
					for (const path of Object.keys(unavailableSessionCursors))
						sourcePaths.add(path);
					const telemetry = makeLocalJsonlTelemetry();
					// Rich cursor state is authoritative. Rebuild these compatibility maps
					// from discovered files and known files under unreadable directories;
					// prune paths only when their directories were successfully enumerated.
					const newMessageFileMtimes: Record<string, number> = {};
					const newSessionFileMtimes: Record<string, number> = {};
					retain(messageFileMtimes, newMessageFileMtimes, isUnavailablePath);
					retain(sessionFileMtimes, newSessionFileMtimes, isUnreadablePath);
					retain(memoryNoteMtimes, newMemoryNoteMtimes, isUnavailablePath);
					let nextSessionCursors: Record<string, ClaudeSessionFileCursorV1> = {
						...unavailableSessionCursors,
					};
					const nextChildCursors: Record<string, ClaudeChildFileCursorV1> = {};
					retain(priorChildCursors, nextChildCursors, isUnavailablePath);
					for (const [path, cursor] of Object.entries(priorChildCursors)) {
						if (!enumeratedPaths.has(path) && cursor.jsonl_gaps?.length)
							nextChildCursors[path] = cursor;
					}
					let stagedSessionCursor:
						| {
								file_cursors: Record<string, ClaudeSessionFileCursorV1>;
								file_mtimes: Record<string, number>;
								fetched_at: string;
								local_jsonl_cursor_version: typeof SESSIONS_CURSOR_VERSION;
								session_aggregates: Record<string, SessionAccumulator>;
								read_since?: string;
								source_gaps: Record<string, ClaudeSourceGap>;
								session_rebuild_required: boolean;
								stale_session_ids: string[];
						  }
						| undefined;

					const fileSizes = await readFileSizes(
						sources,
						(path) => priorSessionCursors[path] ?? priorChildCursors[path],
					);
					// The place of the sessions says that everything before it was sent.
					// A sync of a few chosen ones saves none, so it has none to
					// lose by reading on.
					const areSessionsChosen =
						requested.has("sessions") &&
						!isWholeKindRequested(requested, "sessions");
					let sessionsDeferred = false;
					// New files whose session is not summarised in this run: their
					// records wait too, so that a session comes before its messages.
					const unsummarisedPaths = new Set<string>();
					if (requested.has("sessions")) {
						const missingRichCursorForKnownFile = sources.some(
							(source) =>
								sessionFileMtimes[source.path] !== undefined &&
								!priorSessionCursors[source.path],
						);
						// Without a sound saved snapshot there are no totals to add to.
						const startOver =
							!sessionSnapshotIsValid || missingRichCursorForKnownFile;
						const sessionAccumulators = new Map<string, SessionAccumulator>(
							Object.entries(startOver ? {} : priorSessionAggregates).map(
								([id, aggregate]) => [id, { ...aggregate }],
							),
						);
						const staleSessionIds = new Set<string>();
						const stalePaths = new Set<string>();
						if (!startOver) {
							nextSessionCursors = { ...priorSessionCursors };
							const savedStaleIds = readStaleSessionIds(sessionsRaw);
							for (const id of savedStaleIds ??
								Object.keys(priorSessionAggregates))
								staleSessionIds.add(id);
							for (const [path, cursor] of Object.entries(
								priorSessionCursors,
							)) {
								const removed = !sourcePaths.has(path);
								if (!removed && savedStaleIds) continue;
								if (unavailableSessionCursors[path]) continue;
								stalePaths.add(path);
								for (const id of sessionIdsOf(cursor)) staleSessionIds.add(id);
							}
						}
						const folded = await foldSessions({
							aggregates: sessionAccumulators,
							cursors: nextSessionCursors,
							isRemoved: (path) => !sourcePaths.has(path),
							limitBytes:
								sessionLegacyJsonlMtimes.size > 0
									? Number.POSITIVE_INFINITY
									: areSessionsChosen
										? Number.POSITIVE_INFINITY
										: RUN_LIMIT_BYTES,
							sizes: fileSizes,
							sourceGaps: sessionSourceGaps,
							sources,
							staleIds: staleSessionIds,
							stalePaths,
							telemetry,
						});
						sessionsDeferred =
							folded.deferredPaths.size > 0 || folded.groupsDeferred;
						for (const source of sources) {
							const cursor = nextSessionCursors[source.path];
							if (cursor && !sessionSourceGaps[source.path]) {
								newSessionFileMtimes[source.path] = cursor.observed_mtime_ms;
							}
							if (!cursor && folded.deferredPaths.has(source.path)) {
								unsummarisedPaths.add(source.path);
							}
						}
						if (startOver) {
							telemetry.sessionRebuildAll += 1;
							// Keep the saved summary where an unreadable file makes the new
							// one incomplete. Unrelated sessions can advance.
							for (const path of new Set([
								...Object.keys(sessionSourceGaps),
								...Object.keys(unavailableSessionCursors),
							])) {
								const prior = priorSessionCursors[path];
								if (!prior) continue;
								nextSessionCursors[path] = prior;
								for (const id of sessionIdsOf(prior)) {
									const aggregate = priorSessionAggregates[id];
									if (!aggregate) continue;
									sessionAccumulators.set(id, { ...aggregate });
									staleSessionIds.add(id);
								}
							}
						}
						for (const cursor of Object.values(nextSessionCursors))
							await reportGaps(cursor.jsonl_gaps);
						await reportSourceGaps(["sessions"], sessionSourceGaps);
						// The saved summaries are whole, so only the sessions the earlier
						// start date left out have to be sent now.
						const sentSessionAggregates =
							sessionsWidened && priorSessionsSince
								? Object.fromEntries(
										Object.entries(priorSessionAggregates).filter(
											([, session]) =>
												!isOutsideTimeRange(
													{ since: priorSessionsSince },
													session.started_at,
												),
										),
									)
								: priorSessionAggregates;
						// The run limit can leave a total to be made again by the next run.
						// It still holds lines of a left-out folder, so it is not sent, nor
						// saved as if it was.
						for (const [path, cursor] of Object.entries(nextSessionCursors))
							if (isLeftOutPath(path))
								for (const id of sessionIdsOf(cursor))
									sessionAccumulators.delete(id);
						// Without a saved total, what was added now is only its new part.
						if (!startOver)
							for (const id of staleSessionIds)
								if (!priorSessionAggregates[id]) sessionAccumulators.delete(id);
						await emitChangedSessions({
							coverage,
							emitRecord,
							next: sessionAccumulators,
							prior:
								sessionsRaw?.local_jsonl_cursor_version ===
								SESSIONS_CURSOR_VERSION
									? sentSessionAggregates
									: {},
							requested,
						});
						const sessionAggregates = Object.fromEntries(sessionAccumulators);
						const sessionsSince = readSince("sessions");
						stagedSessionCursor = {
							file_cursors: nextSessionCursors,
							file_mtimes: newSessionFileMtimes,
							fetched_at: nowIso(),
							local_jsonl_cursor_version: SESSIONS_CURSOR_VERSION,
							session_aggregates: sessionAggregates,
							...(sessionsSince ? { read_since: sessionsSince } : {}),
							source_gaps: sessionSourceGaps,
							session_rebuild_required: staleSessionIds.size > 0,
							stale_session_ids: [...staleSessionIds],
						};
					}

					// Existing non-JSONL discovery remains responsible for memory notes and
					// tool-result attachments. Fresh JSONL mtimes make its old JSONL path a
					// no-op while retaining its established blob privacy policy.
					const scanLegacyNonJsonl = async (): Promise<void> => {
						// Read the acknowledged dual-write map, but write only current
						// discovery into the fresh map so deleted non-JSONL paths prune.
						// Attachments are sent with the messages position, so that map says
						// which of their files are done.
						const nonJsonlMtimeGate =
							requested.has("messages") || requested.has("attachments")
								? messageFileMtimes
								: sessionFileMtimes;
						await scanProjectDirs({
							coverage,
							baseDir,
							buildOnly: requested.has("memory_notes"),
							captureContext,
							captureLedger,
							emit,
							emitRecord,
							fileMtimes: nonJsonlMtimeGate,
							newMtimes: requested.has("sessions")
								? newSessionFileMtimes
								: newMessageFileMtimes,
							memoryNoteMtimes,
							newMemoryNoteMtimes,
							requested,
							sessionAccumulators: new Map(),
							skipJsonl: true,
							deferredTranscripts: unsummarisedPaths,
							onDirectoryError: reportDirectoryError,
							onSymlink: reportSymlink,
							scope: enumerationScope,
						});
						retain(messageFileMtimes, newMessageFileMtimes, isUnavailablePath);
						retain(sessionFileMtimes, newSessionFileMtimes, isUnreadablePath);
						retain(memoryNoteMtimes, newMemoryNoteMtimes, isUnavailablePath);
					};
					if (requested.has("sessions")) {
						await scanLegacyNonJsonl();
						// The attachment walker owns current non-JSONL discovery. Preserve
						// its mtime gate in both downgrade maps when both streams are in
						// scope, while retaining JSONL ownership in the rich cursors.
						if (requested.has("messages") || requested.has("attachments")) {
							for (const [path, mtime] of Object.entries(
								newSessionFileMtimes,
							)) {
								if (!sourcePaths.has(path)) {
									newMessageFileMtimes[path] = mtime;
								}
							}
						}
						if (stagedSessionCursor && !areSessionsChosen) {
							// Files of tool results are sent with the messages, and only
							// that position says which of them are done.
							stagedSessionCursor.file_mtimes = timesWithoutPosition(
								Object.fromEntries(
									Object.entries(newSessionFileMtimes).filter(([path]) =>
										path.endsWith(".jsonl"),
									),
								),
								stagedSessionCursor.file_cursors,
							);
							telemetry.cursorStateBytes += Buffer.byteLength(
								JSON.stringify(stagedSessionCursor),
								"utf8",
							);
							await emit({
								type: "STATE",
								stream: "sessions",
								cursor: stagedSessionCursor,
							});
						}
					}

					let childrenDeferred = false;
					let bytesReadByChildren = 0;
					if (requested.has("messages") || requested.has("attachments")) {
						/** Records of lines read before are due: the file is read again. */
						const owesRecords = (cursor: ClaudeChildFileCursorV1): boolean =>
							(cursor.unemitted_streams ?? []).some((stream) =>
								isWholeKindRequested(requested, stream),
							) ||
							(cursor.typed_messages_owed === true &&
								isWholeKindRequested(requested, "messages")) ||
							(cursor.attachments_owed_from_bytes !== undefined &&
								isWholeKindRequested(requested, "attachments")) ||
							(cursor.wordless_owed_from_bytes !== undefined &&
								isWholeKindRequested(requested, "messages") &&
								isWholeKindRequested(requested, "attachments"));
						const withMain = mainTranscripts(sources, telemetry);
						let gained = 0;
						for (const source of sources) {
							const prior = priorChildCursors[source.path];
							const size = fileSizes.get(source.path) ?? 0;
							const unread = unreadBytes(
								size,
								prior && owesRecords(prior) ? undefined : prior,
							);
							const atLimit =
								messageLegacyJsonlMtimes.size === 0 &&
								unread > 0 &&
								(gained >= RUN_LIMIT_BYTES ||
									(gained > 0 && recordsSent >= RUN_LIMIT_RECORDS));
							if (
								childrenDeferred ||
								atLimit ||
								unsummarisedPaths.has(source.path)
							) {
								childrenDeferred = true;
								if (prior) {
									nextChildCursors[source.path] = prior;
									newMessageFileMtimes[source.path] = prior.observed_mtime_ms;
								}
								continue;
							}
							// The lines sent late can be those of its main transcript too.
							const isFirstSend =
								!prior ||
								(source.mainPath !== undefined && owesRecords(prior));
							const candidateLegacyBaseline =
								messageUsesLegacyJsonlMtimes &&
								messageLegacyJsonlMtimes.has(source.path);
							let scanned = await tryScanTranscript(
								source.path,
								childSourceGaps,
								() =>
									withMain(source, isFirstSend, (isElsewhere) =>
										scanChildSource({
											captureContext,
											captureLedger,
											cursor: prior,
											emitRecord,
											emitRecords: !candidateLegacyBaseline,
											isElsewhere,
											requested,
											source,
											telemetry,
										}),
									),
							);
							if (!scanned) {
								if (prior) nextChildCursors[source.path] = prior;
								delete newMessageFileMtimes[source.path];
								continue;
							}
							// The scan, not a pre-scan stat, decides whether the old mtime
							// actually describes the bytes that were cursorized. A change in
							// the small interval before the open snapshot is replayed from
							// zero rather than being silently baselined.
							if (
								candidateLegacyBaseline &&
								!matchesLegacyJsonlMtime(
									messageLegacyJsonlMtimes,
									source.path,
									scanned.cursor.observed_mtime_ms,
								)
							) {
								scanned = await tryScanTranscript(
									source.path,
									childSourceGaps,
									() =>
										withMain(source, true, (isElsewhere) =>
											scanChildSource({
												captureContext,
												captureLedger,
												cursor: undefined,
												emitRecord,
												emitRecords: true,
												isElsewhere,
												requested,
												source,
												telemetry,
											}),
										),
								);
								if (!scanned) {
									if (prior) nextChildCursors[source.path] = prior;
									delete newMessageFileMtimes[source.path];
									continue;
								}
							}
							await reportGaps(scanned.cursor.jsonl_gaps);
							nextChildCursors[source.path] = scanned.cursor;
							if (!owesRecords(scanned.cursor))
								gained += bytesGained(size, unread, scanned.cursor);
							newMessageFileMtimes[source.path] =
								scanned.cursor.observed_mtime_ms;
						}
						bytesReadByChildren = gained;
					}

					if (requested.has("messages") || requested.has("attachments")) {
						for (const cursor of Object.values(nextChildCursors))
							await reportGaps(cursor.jsonl_gaps);
					}
					await reportSourceGaps(["messages", "attachments"], childSourceGaps);

					if (!requested.has("sessions")) {
						await scanLegacyNonJsonl();
					}
					if (requested.has("memory_notes")) {
						await emit({
							type: "STATE",
							stream: "memory_notes",
							cursor: {
								file_mtimes: newMemoryNoteMtimes,
								fetched_at: nowIso(),
							},
						});
					}
					// A sync of selected records or dates is no place to catch up.
					const messagesScope = requested.get("messages");
					const { since, until } = messagesScope?.time_range ?? {};
					const cardsDeferred = await sendOwedCards({
						cursors: nextChildCursors,
						deps: { emitRecord, requested },
						folderOf: (path) => projectFolderOf(path) ?? "",
						isAtLimit: (bytesRead) => {
							const read = bytesReadByChildren + bytesRead;
							return (
								read >= RUN_LIMIT_BYTES ||
								(read > 0 && recordsSent >= RUN_LIMIT_RECORDS)
							);
						},
						isRequested:
							messagesScope !== undefined &&
							!(messagesScope.resources?.length || since || until),
						isUnavailable: isUnavailablePath,
						sourceGaps: childSourceGaps,
						sources,
						telemetry,
					});
					if (requested.has("messages") || requested.has("attachments")) {
						const cursor = {
							file_cursors: nextChildCursors,
							read_since: childReadSince,
							source_gaps: childSourceGaps,
							file_mtimes: timesWithoutPosition(
								newMessageFileMtimes,
								nextChildCursors,
							),
							fetched_at: nowIso(),
							// Only a run that requested messages re-emitted them with
							// `prose`; an attachments-only run keeps a stored v1 so a later
							// messages run still does the one-time re-read.
							local_jsonl_cursor_version:
								isWholeKindRequested(requested, "messages") ||
								messageRaw?.local_jsonl_cursor_version !== 1
									? MESSAGES_CURSOR_VERSION
									: (1 as const),
						};
						telemetry.cursorStateBytes += Buffer.byteLength(
							JSON.stringify(cursor),
							"utf8",
						);
						// A host stores the place of a list only when it was asked for.
						await emit({
							type: "STATE",
							stream: requested.has("messages") ? "messages" : "attachments",
							cursor,
						});
					}
					const partMessage =
						"Part of your Claude Code history is not copied yet, and the rest will come on the next syncs.";
					// The local collector shows a person only this message.
					if (sessionsDeferred || childrenDeferred)
						await emit({ type: "PROGRESS", message: partMessage });
					else if (cardsDeferred)
						// Not `moreToCome`: every message is there, and one app would keep
						// the older place and begin the search again at each sync.
						await emit({
							type: "PROGRESS",
							message:
								"The words of some of your older Claude Code messages are not copied yet, and the rest will come on the next syncs.",
						});
					for (const stream of ["sessions", "messages", "attachments"]) {
						const deferred =
							stream === "sessions" ? sessionsDeferred : childrenDeferred;
						if (!(deferred && requested.has(stream))) continue;
						await emit(
							moreToCome({
								stream,
								reason: "transcript_budget_deferred",
								message: partMessage,
								boundary: "transcript_files",
								positionSaved: true,
								read: Object.keys(
									stream === "sessions" ? nextSessionCursors : nextChildCursors,
								).length,
							}),
						);
					}
					await emitLocalJsonlTelemetry(emit, telemetry);
				};
				await collectProjectStreams();
				if (captureLedger.size > 0) coverage.incomplete("attachments");
				for (const message of coverage.messages(requested.keys()))
					await emit(message);
				if (captureLedger.size > 0) {
					// Visible, and retried: these files' mtimes were withheld above, so
					// the next run re-examines exactly them.
					connectorDiagnostic("claude_code", "artifact_bodies_outstanding", {
						artifact_bodies_outstanding: captureLedger.size,
					});
					await emit({
						type: "PROGRESS",
						message:
							captureLedger.size === 1
								? "1 Claude Code attachment could not be saved this time; it will be retried next run"
								: `${captureLedger.size} Claude Code attachments could not be saved this time; they will be retried next run`,
					});
				}
				if (captureLedger.pendingUpload > 0) {
					// Bodies that ARE durably spooled but have not been delivered
					// upstream, because no upload transport is wired yet. Reported so
					// the partial state is legible rather than passing as complete:
					// local retention is done, remote delivery is still owed.
					connectorDiagnostic(
						"claude_code",
						"artifact_bodies_awaiting_upload",
						{ artifact_bodies_awaiting_upload: captureLedger.pendingUpload },
					);
					await emit({
						type: "PROGRESS",
						message: `${captureLedger.pendingUpload} Claude Code ${captureLedger.pendingUpload === 1 ? "attachment" : "attachments"} saved locally, waiting to upload`,
					});
				}
			} finally {
				// Releasing the outbox handle must not mask a collection failure.
				// `finally` runs while a primary error is propagating, so a throw from
				// close() here would REPLACE that error and report a cleanup symptom in
				// place of the real cause. Swallow only the close failure, and only
				// after making it visible.
				try {
					openedCapture?.close();
				} catch (closeError) {
					console.error(
						`claude_code: releasing the artifact store failed: ${
							closeError instanceof Error
								? closeError.message
								: String(closeError)
						}`,
					);
				}
			}
		},
	});
}
