// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Pure parsers for the Codex connector. Kept free of Node I/O so they can
// be unit-tested in isolation (see parsers.test.ts). The filesystem
// walker, sqlite reader, and JSONL iterator live in index.ts.

import {
	PDPP_PREVIEW_MAX_CHARS,
	safeTextPreview,
	stripForbiddenControlChars,
} from "@pdpp/connector-protocol/safe-text-preview";
import type {
	AskedQuestion,
	ParsedFrontmatter,
	RolloutAggregate,
	RolloutPayload,
	ThreadFingerprint,
	ThreadRow,
} from "./types.ts";

// ─── Constants & regexes (module-scope per Biome useTopLevelRegex) ──────

const FRONTMATTER_RE = /^---\s*\r?\n([\s\S]*?)\r?\n---\s*\r?\n?([\s\S]*)$/;
export const YEAR_DIR_RE = /^\d{4}$/;
export const TWO_DIGIT_DIR_RE = /^\d{2}$/;
const LINE_SPLIT_RE = /\r?\n/;
const FRONTMATTER_KV_RE = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/;
export const RULES_SUFFIX_RE = /\.rules$/;
export const MD_SUFFIX_RE = /\.md$/;

// ─── Text preview ───────────────────────────────────────────────────────

export function textPreview(
	s: unknown,
	max = PDPP_PREVIEW_MAX_CHARS,
): string | null {
	const r = safeTextPreview(s, max);
	return r.preview;
}

// ─── Rollout payload text extraction ────────────────────────────────────

function rawMessageText(payload: RolloutPayload): string | null {
	if (!(payload.content && Array.isArray(payload.content))) {
		return null;
	}
	const parts = payload.content.map((p) => p?.text).filter(Boolean);
	return parts.join("\n") || null;
}

/** The text of a message without the control characters that may not be stored,
 *  such as the ESC of a terminal colour code. */
export function extractMessageText(payload: RolloutPayload): string | null {
	return stripForbiddenControlChars(rawMessageText(payload) ?? "") || null;
}

/** Whether a message has such characters: up to 0.3.32 it was stored empty. */
export function hasControlChars(payload: RolloutPayload): boolean {
	return extractMessageText(payload) !== rawMessageText(payload);
}

// ─── Questions to the person ────────────────────────────────────────────

function parsedJson(text: unknown): unknown {
	if (typeof text !== "string") return undefined;
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/** The questions of a call that asks the person something. */
export function askedQuestions(
	payload: RolloutPayload,
): AskedQuestion[] | null {
	if (payload.type !== "function_call" || payload.name !== "request_user_input")
		return null;
	const given = parsedJson(payload.arguments) as {
		questions?: unknown;
	} | null;
	if (!Array.isArray(given?.questions)) return null;
	const asked = given.questions.flatMap((q) =>
		typeof q?.id === "string" && typeof q.question === "string"
			? [
					{
						id: q.id,
						// When in doubt, keep the answer private.
						isSecret: Boolean(q.isSecret),
						options: (Array.isArray(q.options) ? q.options : []).filter(
							(o: { label?: unknown } | null) => typeof o?.label === "string",
						),
						question: q.question,
					},
				]
			: [],
	);
	return asked.length > 0 ? asked : null;
}

/** Each question with its choices, as the person saw them. */
export function askedText(asked: AskedQuestion[]): string {
	return asked
		.map((q) =>
			[
				q.question,
				...q.options.map((o) =>
					typeof o.description === "string" && o.description
						? `- ${o.label}: ${o.description}`
						: `- ${o.label}`,
				),
			].join("\n"),
		)
		.join("\n\n");
}

/** What the person chose or typed. Null if the output holds no answer, as when
 *  Codex could not ask. */
export function answeredText(
	asked: AskedQuestion[],
	output: unknown,
): string | null {
	const given = parsedJson(output) as {
		answers?: Record<string, { answers?: unknown } | undefined>;
	} | null;
	const parts = asked.flatMap((q) => {
		const answers = given?.answers?.[q.id]?.answers;
		const said = Array.isArray(answers) ? answers.filter((a) => typeof a === "string" && a) : [];
		if (said.length === 0) return [];
		const shown = q.isSecret ? "(kept private)" : said.join(", ");
		return [`${q.question}\nAnswer: ${shown}`];
	});
	return parts.join("\n\n") || null;
}

/** The text of an output that Codex wrote as a list of parts. A part without
 *  text, such as an image, is named by its type. */
function outputText(output: unknown): string | null {
	if (!Array.isArray(output) || output.length === 0) return null;
	const parts = output.map((part) => part?.text ?? `[${part?.type}]`);
	return parts.join("\n");
}

export function payloadOutputPreview(
	output: unknown,
	max = PDPP_PREVIEW_MAX_CHARS,
): { preview: string | null; binaryReason: string | null } {
	let toPreview: unknown = output;
	if (typeof output !== "string" && output !== null && output !== undefined) {
		toPreview = outputText(output) ?? JSON.stringify(output);
	}
	// Terminal output has colour codes, whose ESC may not be stored. A U+0000
	// means the output is not text, so that one stays without a preview.
	if (typeof toPreview === "string" && !toPreview.includes("\u0000")) {
		toPreview = stripForbiddenControlChars(toPreview);
	}
	const r = safeTextPreview(toPreview, max);
	return {
		preview: r.preview,
		binaryReason: r.kind === "binary" ? r.reason : null,
	};
}

// ─── Epoch / ISO conversion ─────────────────────────────────────────────

export function epochToIso(sec: number | null | undefined): string | null {
	if (typeof sec !== "number" || !Number.isFinite(sec) || sec <= 0) {
		return null;
	}
	const date = new Date(sec * 1000);
	const year = date.getUTCFullYear();
	return Number.isFinite(year) && year <= 9999 ? date.toISOString() : null;
}

const ZONED_TIMESTAMP_RE =
	/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;

function timestampToIso(value: string | null | undefined): string | null {
	if (typeof value !== "string") {
		return null;
	}
	const match = ZONED_TIMESTAMP_RE.exec(value);
	if (!match) {
		return null;
	}
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	const hour = Number(match[4]);
	const minute = Number(match[5]);
	const second = Number(match[6] ?? "0");
	if (
		month < 1 ||
		month > 12 ||
		day < 1 ||
		hour > 23 ||
		minute > 59 ||
		second > 59
	) {
		return null;
	}
	// setUTCFullYear preserves years 0–99; Date.UTC remaps them to 1900–1999.
	const calendar = new Date(0);
	calendar.setUTCFullYear(year, month - 1, day);
	if (
		calendar.getUTCFullYear() !== year ||
		calendar.getUTCMonth() !== month - 1 ||
		calendar.getUTCDate() !== day
	) {
		return null;
	}
	const ms = Date.parse(value);
	return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

// ─── Frontmatter parsing ────────────────────────────────────────────────

function stripSurroundingQuotes(value: string): string {
	if (
		(value.startsWith('"') && value.endsWith('"')) ||
		(value.startsWith("'") && value.endsWith("'"))
	) {
		return value.slice(1, -1);
	}
	return value;
}

function parseFrontmatterLine(
	line: string,
	meta: Record<string, string>,
): void {
	const kv = line.match(FRONTMATTER_KV_RE);
	if (!kv) {
		return;
	}
	const [, key] = kv;
	if (!key) {
		return;
	}
	meta[key] = stripSurroundingQuotes((kv[2] ?? "").trim());
}

export function parseFrontmatter(text: string): ParsedFrontmatter {
	const m = text.match(FRONTMATTER_RE);
	if (!m) {
		return { meta: {}, body: text };
	}
	const meta: Record<string, string> = {};
	for (const line of (m[1] ?? "").split(LINE_SPLIT_RE)) {
		parseFrontmatterLine(line, meta);
	}
	return { meta, body: m[2] ?? "" };
}

// ─── Rollout directory filtering ────────────────────────────────────────

const COMPRESSED_ROLLOUT_SUFFIX = ".zst";

/** Codex can rewrite a cold rollout as `<name>.jsonl.zst` in the same folder. */
export function isCompressedRolloutFile(name: string): boolean {
	return name.endsWith(COMPRESSED_ROLLOUT_SUFFIX);
}

export function isRolloutFile(name: string): boolean {
	return (
		name.startsWith("rollout-") &&
		(name.endsWith(".jsonl") ||
			name.endsWith(`.jsonl${COMPRESSED_ROLLOUT_SUFFIX}`))
	);
}

/**
 * The rollout files among one folder's entries. While Codex compresses or
 * unpacks a rollout both forms can be present; the plain one is the one Codex
 * appends to, so it wins, as it does in Codex itself.
 */
export function selectRolloutFiles(names: readonly string[]): string[] {
	const present = new Set(names);
	return names.filter(
		(name) =>
			isRolloutFile(name) &&
			!(
				isCompressedRolloutFile(name) &&
				present.has(name.slice(0, -COMPRESSED_ROLLOUT_SUFFIX.length))
			),
	);
}

const ROLLOUT_FILENAME_DATE_RE = /^rollout-(\d{4})-(\d{2})-(\d{2})T/;

/** The date in a rollout filename, equal to its yyyy/mm/dd folder in sessions/. */
export function rolloutFilenameDate(
	name: string,
): { day: string; month: string; year: string } | null {
	const [, year, month, day] = name.match(ROLLOUT_FILENAME_DATE_RE) ?? [];
	return year && month && day ? { day, month, year } : null;
}

// A real on-disk rollout filename looks like
// `rollout-2026-07-31T14-01-26-019fb98d-807f-7f62-9cbf-5950178318cc.jsonl`.
// The UUID is the session's. When a person goes back to an earlier turn, Codex
// leaves that file as it is and continues the session in a new one, named
// `<session UUID>_<rollout UUID>`; both files name the same session inside.
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const ROLLOUT_FILENAME_UUID_RE = new RegExp(
	`-(${UUID})(?:_(${UUID}))?\\.jsonl(?:\\.zst)?$`,
	"i",
);

/** The session a rollout file belongs to and, for a file that continues it,
 *  that file's own ID. Null for a name without a UUID. */
export function rolloutFilenameIdentity(
	name: string,
): { sessionId: string; continuationId?: string } | null {
	const match = name.toLowerCase().match(ROLLOUT_FILENAME_UUID_RE);
	if (!match?.[1]) return null;
	return {
		sessionId: match[1],
		...(match[2] ? { continuationId: match[2] } : {}),
	};
}

/** The file's own ID, which is the session's for a first file. It is the key of
 *  the saved position, so that survives a move or compression of the file (see
 *  ARCHIVAL-CONTRACT.md). */
export function extractRolloutUuidFromFilename(name: string): string | null {
	const identity = rolloutFilenameIdentity(name);
	return identity?.continuationId ?? identity?.sessionId ?? null;
}

// ─── Session record builders ────────────────────────────────────────────

/**
 * What durable state knows about a session's captured body, for a run that
 * built no fresh aggregate for it.
 *
 * Supplied by the caller from the cursor this run is about to persist, which
 * only ever carries a `captured_sha256` describing the CURRENT file generation
 * (every path that writes one has just proved size and mtime match, or has just
 * captured the bytes itself). This type is the reconciliation input, not a
 * second place to re-derive that rule.
 */
export interface SessionCaptureState {
	/** Null when it is known that the body is not held. */
	sha256: string | null;
}

export function buildThreadSessionRecord(
	id: string,
	t: ThreadRow,
	agg: RolloutAggregate | undefined,
	priorFingerprint?: ThreadFingerprint | null,
	durableCapture?: SessionCaptureState | undefined,
): Record<string, unknown> {
	// Counts source-of-truth precedence:
	//   1. Aggregate from THIS run's rollout parse (most accurate).
	//   2. Last-known count from the prior cursor — preserves real values
	//      across runs where state_5 mtime changed but the rollout file
	//      did not, so we don't overwrite a non-null count with null.
	//   3. null (genuinely unknown — session has no rollout history yet).
	const messageCount =
		agg?.messageCount ?? priorFingerprint?.message_count ?? null;
	const functionCallCount =
		agg?.functionCallCount ?? priorFingerprint?.function_call_count ?? null;
	return {
		id,
		cwd: t.cwd || null,
		originator: t.source || null,
		cli_version: t.cli_version || null,
		model_provider: t.model_provider || null,
		git_commit: t.git_sha || null,
		git_branch: t.git_branch || null,
		repository_url: t.git_origin_url || null,
		started_at:
			epochToIso(t.created_at) ||
			timestampToIso(agg?.meta?.timestamp) ||
			timestampToIso(agg?.firstTs),
		last_event_at: epochToIso(t.updated_at) || timestampToIso(agg?.lastTs),
		message_count: messageCount,
		function_call_count: functionCallCount,
		// Codex can stuff large assistant output into `title` and
		// `first_user_message`; cap to keep records reasonable.
		title: textPreview(t.title || null, 500),
		archived: t.archived === 1 || t.archived === true,
		tokens_used: t.tokens_used ?? null,
		first_user_message: textPreview(t.first_user_message || null, 2000),
		sandbox_policy: t.sandbox_policy || null,
		approval_mode: t.approval_mode || null,
		rollout_path: t.rollout_path || agg?.rolloutPath || null,
		...artifactCaptureFields(agg, durableCapture),
	};
}

/**
 * The capture fields a session record carries.
 *
 * Precedence mirrors the counts above: this run's own capture outcome first,
 * then what durable state still vouches for. The second source is what keeps a
 * metadata-only re-emit from ERASING the body reference — the server upserts
 * `record_json = excluded.record_json`, so a record rebuilt without these
 * fields does not merely omit them, it drops the digest off the stored row.
 *
 * Omitted entirely (rather than written as nulls) when neither source has an
 * answer — a run that never examined the file and holds no durable digest must
 * not assert anything about its body, and the schema's `.optional()` is what
 * makes that legal. A failed or unavailable capture this run is reported as
 * itself and never papered over with a durable digest, since the digest would
 * describe bytes this run could not confirm it still holds.
 */
function artifactCaptureFields(
	agg: RolloutAggregate | undefined,
	durableCapture?: SessionCaptureState | undefined,
): Record<string, unknown> {
	if (agg?.artifactCapture) {
		return {
			artifact_capture: agg.artifactCapture,
			artifact_sha256: agg.artifactSha256 ?? null,
		};
	}
	if (durableCapture) {
		return {
			artifact_capture: durableCapture.sha256 ? "captured" : "unavailable",
			artifact_sha256: durableCapture.sha256,
		};
	}
	return {};
}

export function buildRolloutOnlySessionRecord(
	id: string,
	agg: RolloutAggregate,
	durableCapture?: SessionCaptureState | undefined,
): Record<string, unknown> {
	const meta = agg.meta || {};
	return {
		id,
		cwd: meta.cwd || null,
		originator: meta.originator || null,
		cli_version: meta.cli_version || null,
		model_provider: meta.model_provider || null,
		git_commit: meta.git?.commit_hash || null,
		git_branch: meta.git?.branch || null,
		repository_url: meta.git?.repository_url || null,
		started_at: timestampToIso(meta.timestamp) || timestampToIso(agg.firstTs),
		last_event_at: timestampToIso(agg.lastTs),
		message_count: agg.messageCount,
		function_call_count: agg.functionCallCount,
		title: null,
		archived: null,
		tokens_used: null,
		first_user_message: null,
		sandbox_policy: null,
		approval_mode: null,
		rollout_path: agg.rolloutPath || null,
		...artifactCaptureFields(agg, durableCapture),
	};
}

// ─── Rules / prompts / skills line helpers ──────────────────────────────

export function splitRulesLines(text: string): string[] {
	return text.split(LINE_SPLIT_RE);
}

export function isSkippableRulesLine(line: string): boolean {
	return !line || line.startsWith("#");
}

export function buildRuleRecord(args: {
	ruleset: string;
	line: string;
	index: number;
	path: string;
	mtime: number;
}): Record<string, unknown> {
	return {
		id: `rules:${args.ruleset}:${args.index}`,
		ruleset: args.ruleset,
		rule_text: args.line,
		rule_index: args.index,
		path: args.path,
		mtime_epoch: args.mtime,
	};
}

export function buildPromptRecord(args: {
	fileName: string;
	meta: Record<string, string>;
	body: string;
	path: string;
	mtimeMs: number;
}): Record<string, unknown> {
	const name = args.meta.name || args.fileName.replace(MD_SUFFIX_RE, "");
	return {
		id: `prompts:${args.fileName}`,
		name,
		description: args.meta.description || null,
		content: args.body,
		path: args.path,
		mtime_epoch: Math.floor(args.mtimeMs / 1000),
	};
}

export function buildSkillRecord(args: {
	dirName: string;
	meta: Record<string, string>;
	body: string;
	path: string;
	mtimeMs: number;
}): Record<string, unknown> {
	return {
		id: `skills:${args.dirName}`,
		name: args.meta.name || args.dirName,
		description: args.meta.description || null,
		content: args.body,
		path: args.path,
		mtime_epoch: Math.floor(args.mtimeMs / 1000),
	};
}

// ─── Rollout aggregate timestamp update ─────────────────────────────────

export interface TimestampRange {
	firstTs: string | null;
	lastTs: string | null;
}

function compareTimestampInstants(
	left: string,
	leftIso: string,
	right: string | null,
	rightIso: string,
): number {
	const milliseconds = Date.parse(leftIso) - Date.parse(rightIso);
	if (milliseconds !== 0) return milliseconds;
	// Integral-minute offsets leave digits below a millisecond unchanged.
	const tail = (value: string | null) =>
		(/\.(\d+)(?:Z|[+-]\d{2}:?\d{2})$/.exec(value ?? "")?.[1] ?? "").slice(3);
	const l = tail(left);
	const r = tail(right);
	for (let i = 0; i < Math.max(l.length, r.length); i++) {
		const difference = (l.charCodeAt(i) || 48) - (r.charCodeAt(i) || 48);
		if (difference !== 0) return difference;
	}
	return 0;
}

export function extendTimestampRange(
	range: TimestampRange,
	ts: string | null,
): void {
	const iso = timestampToIso(ts);
	if (ts === null || iso === null) {
		return;
	}
	const first = timestampToIso(range.firstTs);
	const last = timestampToIso(range.lastTs);
	if (
		first === null ||
		compareTimestampInstants(ts, iso, range.firstTs, first) < 0
	) {
		range.firstTs = ts;
	}
	if (
		last === null ||
		compareTimestampInstants(ts, iso, range.lastTs, last) > 0
	) {
		range.lastTs = ts;
	}
}
