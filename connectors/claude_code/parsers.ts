// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Pure parsers for the Claude Code connector. Kept free of Node I/O so
// they can be unit-tested in isolation (see parsers.test.ts). The file
// walker and JSONL iterator live in index.ts.

import {
	safeTextPreview,
	stripForbiddenControlChars,
} from "@pdpp/connector-protocol/safe-text-preview";
import type {
	ContentPart,
	JsonlObject,
	ParsedFrontmatter,
	SessionAccumulator,
} from "./types.ts";

// ─── Constants ──────────────────────────────────────────────────────────

export const SHORT_PREVIEW_CHARS = 300;
export const ATTACHMENT_PREVIEW_CHARS = 500;
export const TOOL_RESULT_PREVIEW_CHARS = 500;
export const MESSAGE_CONTENT_PREVIEW_CHARS = 5000;
export const SKILL_BODY_MAX_CHARS = 20_000;
// Emit a PROGRESS every N lines to surface per-file progress on large transcripts.
export const LINE_PROGRESS_INTERVAL = 2000;
// Bytes per MB for size formatting.
export const BYTES_PER_MB = 1024 * 1024;
// Session dir names encode UUIDs; a plain regex matches the first two groups
// to avoid confusing projects dir contents with per-session subdirs.
export const SESSION_DIR_PREFIX_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-/;

// ─── Module-scoped regexes (Biome useTopLevelRegex) ─────────────────────

const CLAUDE_FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;
const CLAUDE_FM_LINE_RE = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/;
const CLAUDE_FM_COMMENT_RE = /^\s*#/;
const CLAUDE_FM_INDENT_RE = /^\s+\S/;
const CLAUDE_FM_LEADING_WS_RE = /^\s+/;
const CLAUDE_FM_QUOTED_DOUBLE_RE = /^"([\s\S]*)"$/;
const CLAUDE_FM_QUOTED_SINGLE_RE = /^'([\s\S]*)'$/;
const CLAUDE_FM_COLLAPSE_WS_RE = /\s+/g;
const CLAUDE_FM_LINE_SPLIT_RE = /\r?\n/;
const CLAUDE_MD_SUFFIX_RE = /\.md$/i;

// ─── Previews ───────────────────────────────────────────────────────────

/**
 * The words of a message, without the control characters that may not be stored,
 * such as the ESC of a terminal colour code.
 */
export function textPreview(
	s: unknown,
	max = SHORT_PREVIEW_CHARS,
): string | null {
	return safeTextPreview(
		typeof s === "string" ? stripForbiddenControlChars(s) : s,
		max,
	).preview;
}

export function truncateBody(
	body: string,
	max: number = SKILL_BODY_MAX_CHARS,
): string {
	if (body.length <= max) {
		return body;
	}
	const prefix = body.slice(0, max);
	const last = prefix.charCodeAt(prefix.length - 1);
	const next = body.charCodeAt(prefix.length);
	// Keep the existing UTF-16 budget without splitting an astral character.
	return last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff
		? prefix.slice(0, -1)
		: prefix;
}

// ─── Tool-block bodies ──────────────────────────────────────────────────

/**
 * The body of a `tool_use` or `tool_result` content block, stored as written:
 * tool input as JSON, a tool result as its text (JSON when it has no text).
 */
export function toolBlockBody(block: ContentPart): string {
	if (block.type === "tool_use") {
		return JSON.stringify(block.input ?? {});
	}
	return extractContent(block.content) ?? JSON.stringify(block.content ?? "");
}

// ─── Content extraction (messages + attachments) ────────────────────────

function extractFromArrayPart(p: unknown): string {
	if (typeof p === "string") {
		return p;
	}
	const part = p as ContentPart | null;
	if (part?.type === "text" && part.text) {
		return part.text;
	}
	if (part?.type === "tool_use") {
		return `[tool_use: ${part.name || "unknown"}]`;
	}
	if (part?.type === "tool_result") {
		return "[tool_result]";
	}
	return "";
}

function extractFromArray(arr: unknown[]): string | null {
	const parts = arr.map(extractFromArrayPart).filter(Boolean);
	return parts.join("\n") || null;
}

function extractFromObject(obj: {
	content?: unknown;
	text?: unknown;
}): string | null {
	const nested = extractContent(obj.content);
	if (nested !== null) return nested;
	if (typeof obj.text === "string") {
		return obj.text;
	}
	return null;
}

export function extractContent(obj: unknown): string | null {
	if (!obj) {
		return null;
	}
	if (typeof obj === "string") {
		return obj;
	}
	if (Array.isArray(obj)) {
		return extractFromArray(obj);
	}
	if (typeof obj === "object") {
		return extractFromObject(obj as { content?: unknown; text?: unknown });
	}
	return null;
}

// ─── Questions to the person ────────────────────────────────────────────

interface AskedQuestion {
	options?: unknown;
	question?: unknown;
}

const listOf = (value: unknown): unknown[] =>
	Array.isArray(value) ? value : [];
const isText = (value: unknown): value is string =>
	typeof value === "string" && value.trim() !== "";

/** The questions Claude asks with this tool call, with the offered choices. */
function askedText(block: ContentPart): string | null {
	const { questions } = (block.input ?? {}) as { questions?: unknown };
	const asked = listOf(questions).flatMap((item) => {
		const { options, question } = (item ?? {}) as AskedQuestion;
		if (!isText(question)) return [];
		const choices = listOf(options).flatMap((option) => {
			const { description, label } = (option ?? {}) as {
				description?: unknown;
				label?: unknown;
			};
			if (!isText(label)) return [];
			return [`- ${label}${isText(description) ? `: ${description}` : ""}`];
		});
		return [[question, ...choices].join("\n")];
	});
	return asked.join("\n\n") || null;
}

/** The person's answers, each under its question, with their own words. */
function answeredText(result: unknown): string | null {
	const { annotations, answers, questions } = (result ?? {}) as {
		annotations?: Record<string, { notes?: unknown } | null> | null;
		answers?: Record<string, unknown> | null;
		questions?: unknown;
	};
	if (!Array.isArray(questions) || Array.isArray(answers)) return null;
	if (typeof answers !== "object") return null;
	const answered = Object.entries(answers ?? {}).flatMap(
		([question, answer]) => {
			const notes = annotations?.[question]?.notes;
			const lines = [
				...(isText(answer) ? [`Answer: ${answer}`] : []),
				...(isText(notes) ? [`Note: ${notes}`] : []),
			];
			return lines.length > 0 ? [[question, ...lines].join("\n")] : [];
		},
	);
	return answered.join("\n\n") || null;
}

const REFUSAL_WORDS_RE =
	/^The user doesn't want to proceed with this tool use\.[^\n]*?the user said:\s*(\S[\s\S]*)$/;

/** Claude Code can add this note for Claude after the person's words. */
const REFUSAL_NOTE_RE =
	/\s*Note: The user's next message may contain a correction or preference\.[^\n]*\s*$/;

/** What the person wrote when they refused a tool call. */
function refusalText(
	block: ContentPart & { is_error?: unknown },
): string | null {
	if (block.is_error !== true) return null;
	const words = REFUSAL_WORDS_RE.exec(
		(extractContent(block.content) ?? "").replace(REFUSAL_NOTE_RE, ""),
	);
	return words?.[1] ?? null;
}

/**
 * Claude Code writes a question to the person as a tool call and their answer
 * only as its result. Both are part of the conversation, so this gives the line
 * with their words as text; every other tool block stays as it is. A line
 * without such words comes back as the same object.
 */
export function withPersonsAnswers(obj: JsonlObject): JsonlObject {
	const message = obj.message as { content?: unknown } | null | undefined;
	if (!Array.isArray(message?.content)) return obj;
	const blocks = message.content as (ContentPart | string | null)[];
	const results = blocks.filter(
		(block) => typeof block === "object" && block?.type === "tool_result",
	);
	const content = blocks.map((block) => {
		if (typeof block !== "object" || block === null) return block;
		let text: string | null = null;
		if (block.type === "tool_use" && block.name === "AskUserQuestion") {
			text = askedText(block);
		} else if (block.type === "tool_result") {
			// `toolUseResult` belongs to the line, so to its only result.
			text =
				(results.length === 1 ? answeredText(obj.toolUseResult) : null) ??
				refusalText(block);
		}
		return text === null ? block : { type: "text", text };
	});
	if (content.every((block, index) => block === blocks[index])) return obj;
	return { ...obj, message: { ...message, content } };
}

/** The line holds a question to the person, their answer or their refusal. */
export function isAnswerCard(obj: JsonlObject): boolean {
	return withPersonsAnswers(obj) !== obj;
}

/** One of these stands in every line that `withPersonsAnswers` changes. */
const ANSWER_CARD_WORDS = ['"AskUserQuestion"', '"answers"', "the user said:"];

/** Cheap test of a line before it is parsed: `false` means no card. */
export function mayHoldAnswerCard(line: Buffer): boolean {
	return ANSWER_CARD_WORDS.some((words) => line.includes(words));
}

/** Tool calls, their results and thinking. A kind not known here may hold words. */
const WORDLESS_BLOCK_RE =
	/^(?:(?:redacted_)?thinking|(?:\w+_)?tool_(?:use|result))$/;

/**
 * Nobody says anything in this message: it is empty, or holds only tool calls,
 * their results or thinking. A question to the person, their answer and a
 * picture they sent are part of the conversation, so they count as words.
 */
export function isWordless(obj: JsonlObject): boolean {
	const says = (value: unknown) =>
		isText(value) && isText(stripForbiddenControlChars(value));
	if (Array.isArray(obj.imagePasteIds) && obj.imagePasteIds.length > 0)
		return false;
	const said = withPersonsAnswers(obj);
	const body = (said.message as { content?: unknown } | null | undefined)
		?.content;
	if (!Array.isArray(body)) return !says(extractContent(said.message || said));
	return body.every((part) => {
		if (typeof part !== "object" || part === null) return !says(part);
		const { text, type } = part as ContentPart;
		return type === "text" ? !says(text) : WORDLESS_BLOCK_RE.test(type ?? "");
	});
}

/** Up to 0.3.64 this message was stored without its words: they hold a control
 *  character that may not be stored. The names of tool calls are no words. */
export function wasStoredEmpty(message: JsonlObject): boolean {
	if (isWordless(message)) return false;
	const said = withPersonsAnswers(message);
	const words = extractContent(said.message || said) ?? "";
	const kept = stripForbiddenControlChars(words);
	return kept !== words && isText(kept);
}

// A control character as JSON writes it, or as it stands in the file.
const CONTROL_CHAR_RE = /\\(?:u00|[bf])|\x7f|\xc2[\x80-\x9f]/;

/** Cheap test of a line before it is parsed: `false` means no such message. */
export function mayHaveBeenStoredEmpty(line: Buffer): boolean {
	return CONTROL_CHAR_RE.test(line.toString("latin1"));
}

// User-type lines the CLI writes that no person typed.
const MACHINE_USER_TEXT_RE =
	/^(?:<(?:task-notification|local-command-stdout|local-command-stderr|command-name|command-message|command-args)>|\[Request interrupted by user(?: for tool use)?\]$)/;

function isMachineUserText(obj: JsonlObject, text: string): boolean {
	return obj.type === "user" && MACHINE_USER_TEXT_RE.test(text.trim());
}

/**
 * The text a person would search for in a message record: the user's typed
 * prompt or the assistant's text reply. Only `text` blocks (or a plain string
 * body) count, so tool calls, tool results and thinking blocks yield null, and
 * so do meta entries (`isMeta`), compaction summaries and other CLI-written
 * user lines (command echoes, task notifications, interrupt markers).
 */
export function extractProse(obj: JsonlObject): string | null {
	if (obj.isMeta === true || obj.isCompactSummary === true) {
		return null;
	}
	if (obj.type !== "user" && obj.type !== "assistant") {
		return null;
	}
	const body = (obj.message as { content?: unknown } | null | undefined)
		?.content;
	if (typeof body === "string") {
		return isMachineUserText(obj, body)
			? null
			: textPreview(body, MESSAGE_CONTENT_PREVIEW_CHARS);
	}
	if (!Array.isArray(body)) {
		return null;
	}
	const text = body
		.map((part) => {
			if (typeof part === "string") {
				return part;
			}
			const block = part as ContentPart | null;
			return block?.type === "text" ? (block.text ?? "") : "";
		})
		.filter(Boolean)
		.join("\n");
	return isMachineUserText(obj, text)
		? null
		: textPreview(text || null, MESSAGE_CONTENT_PREVIEW_CHARS);
}

// ─── Messages typed while Claude works ──────────────────────────────────

/**
 * The user message in a `queued_command` attachment line, or null. Claude Code
 * writes a prompt typed while it is working only as such a line, never as a
 * `user` line. The same line type also carries task notifications and messages
 * from other agents (`commandMode`, `isMeta`, `origin`), which no person typed.
 */
export function queuedUserMessage(obj: JsonlObject): JsonlObject | null {
	const queued = obj.attachment;
	if (obj.type !== "attachment" || queued?.type !== "queued_command") {
		return null;
	}
	const { prompt } = queued;
	if (
		obj.isMeta === true ||
		queued.isMeta === true ||
		(queued.commandMode ?? "prompt") !== "prompt" ||
		(queued.origin?.kind ?? "human") !== "human" ||
		!(typeof prompt === "string" || Array.isArray(prompt)) ||
		prompt.length === 0
	) {
		return null;
	}
	return {
		...obj,
		type: "user",
		message: { role: "user", content: prompt },
		imagePasteIds: queued.imagePasteIds,
	};
}

// ─── Frontmatter parsing ────────────────────────────────────────────────

function stripQuotes(value: string): string {
	return value
		.replace(CLAUDE_FM_QUOTED_DOUBLE_RE, "$1")
		.replace(CLAUDE_FM_QUOTED_SINGLE_RE, "$1")
		.trim();
}

function isBlockScalar(value: string): boolean {
	return value === ">" || value === "|" || value === ">-" || value === "|-";
}

interface BlockScalarResult {
	nextIndex: number;
	value: string;
}

function readBlockScalar(
	lines: string[],
	startIdx: number,
	marker: string,
): BlockScalarResult {
	const folded = marker.startsWith(">");
	const collected: string[] = [];
	let i = startIdx;
	while (i < lines.length) {
		const next = lines[i] ?? "";
		if (CLAUDE_FM_INDENT_RE.test(next) || next.trim() === "") {
			collected.push(next.replace(CLAUDE_FM_LEADING_WS_RE, ""));
			i += 1;
		} else {
			break;
		}
	}
	const value = folded
		? collected.join(" ").replace(CLAUDE_FM_COLLAPSE_WS_RE, " ").trim()
		: collected.join("\n").trim();
	return { nextIndex: i, value };
}

/**
 * Minimal YAML-ish frontmatter parser — no external deps.
 * Supports flat `key: value` pairs and folded multi-line values introduced
 * with `>` or `|`. Returns { frontmatter, body }.
 */
export function parseFrontmatter(text: string): ParsedFrontmatter {
	if (typeof text !== "string") {
		return { frontmatter: {}, body: text || "" };
	}
	const m = CLAUDE_FRONTMATTER_RE.exec(text);
	if (!m) {
		return { frontmatter: {}, body: text };
	}
	const rawFm = m[1] ?? "";
	const body = m[2] ?? "";
	const frontmatter: Record<string, string> = {};
	const lines = rawFm.split(CLAUDE_FM_LINE_SPLIT_RE);
	let i = 0;
	while (i < lines.length) {
		const line = lines[i] ?? "";
		if (!line.trim() || CLAUDE_FM_COMMENT_RE.test(line)) {
			i += 1;
			continue;
		}
		const kv = CLAUDE_FM_LINE_RE.exec(line);
		if (!kv) {
			i += 1;
			continue;
		}
		const key = kv[1] ?? "";
		const rawValue = kv[2] ?? "";
		if (isBlockScalar(rawValue)) {
			const { nextIndex, value } = readBlockScalar(lines, i + 1, rawValue);
			frontmatter[key] = value;
			i = nextIndex;
		} else {
			frontmatter[key] = stripQuotes(rawValue);
			i += 1;
		}
	}
	return { frontmatter, body };
}

// ─── Session accumulator construction ───────────────────────────────────

export function makeEmptySessionAccumulator(
	id: string,
	projectPath: string,
	kind: "session" | "subagent",
	parentSessionId: string | null,
): SessionAccumulator {
	return {
		id,
		project_path: projectPath,
		kind,
		parent_session_id: parentSessionId,
		cwd: null,
		git_branch: null,
		version: null,
		started_at: null,
		last_event_at: null,
		message_count: 0,
		title: null,
		user_type: null,
		entrypoint: null,
	};
}

interface ObservedFields {
	cwd: string | null;
	entrypoint: string | null;
	gitBranch: string | null;
	title: string | null;
	userType: string | null;
	version: string | null;
}

export function mergeSessionObservations(
	acc: SessionAccumulator,
	obs: ObservedFields,
): void {
	if (obs.cwd) {
		acc.cwd = obs.cwd;
	}
	if (obs.gitBranch) {
		acc.git_branch = obs.gitBranch;
	}
	if (obs.version) {
		acc.version = obs.version;
	}
	if (obs.userType) {
		acc.user_type = obs.userType;
	}
	if (obs.entrypoint) {
		acc.entrypoint = obs.entrypoint;
	}
	// First-non-null: Claude Code writes at most one `ai-title` row per
	// session (mirrors legacy `summarizeTranscript`'s `title = title || ...`).
	// A `custom-title` row replaces it where that row is read.
	if (obs.title && !acc.title) {
		acc.title = obs.title;
	}
}

export function widenSessionTimeRange(
	acc: SessionAccumulator,
	firstTimestamp: string | null,
	lastTimestamp: string | null,
): void {
	if (firstTimestamp && (!acc.started_at || firstTimestamp < acc.started_at)) {
		acc.started_at = firstTimestamp;
	}
	if (
		lastTimestamp &&
		(!acc.last_event_at || lastTimestamp > acc.last_event_at)
	) {
		acc.last_event_at = lastTimestamp;
	}
}

// ─── Skill / slash-command record builders ──────────────────────────────

export function buildSkillRecord(args: {
	name: string;
	frontmatter: Record<string, string>;
	body: string;
	path: string;
	mtimeMs: number;
}): Record<string, unknown> {
	return {
		id: `skills:${args.name}`,
		name: args.frontmatter.name || args.name,
		description: args.frontmatter.description || null,
		source: "user",
		path: args.path,
		content: truncateBody(args.body),
		frontmatter: args.frontmatter,
		mtime_epoch: Math.floor(args.mtimeMs / 1000),
	};
}

export function buildMemoryNoteRecord(args: {
	projectDir: string;
	relPath: string;
	frontmatter: Record<string, string>;
	body: string;
	path: string;
	mtimeMs: number;
}): Record<string, unknown> {
	const fallbackName = args.relPath.replace(CLAUDE_MD_SUFFIX_RE, "");
	return {
		id: `memory_notes:${args.projectDir}/${args.relPath}`,
		project_path: args.projectDir,
		note_path: args.relPath,
		name: args.frontmatter.name || args.frontmatter.title || fallbackName,
		description: args.frontmatter.description || null,
		path: args.path,
		content: truncateBody(args.body),
		frontmatter: args.frontmatter,
		mtime_epoch: Math.floor(args.mtimeMs / 1000),
	};
}

export function buildSlashCommandRecord(args: {
	idPath: string;
	base: string;
	frontmatter: Record<string, string>;
	body: string;
	path: string;
	mtimeMs: number;
}): Record<string, unknown> {
	return {
		id: `commands:${args.idPath}`,
		name: args.frontmatter.name || args.base,
		description: args.frontmatter.description || null,
		path: args.path,
		content: truncateBody(args.body),
		frontmatter: args.frontmatter,
		mtime_epoch: Math.floor(args.mtimeMs / 1000),
	};
}

// ─── Project-dir scoping ────────────────────────────────────────────────

export function applyProjectDirScope(
	dirs: string[],
	include: readonly string[],
	exclude: readonly string[],
): string[] {
	let out = dirs;
	if (include.length) {
		out = out.filter((d) => include.some((s) => d.includes(s)));
	}
	if (exclude.length) {
		out = out.filter((d) => !exclude.some((s) => d.includes(s)));
	}
	return out;
}

export function parseCsvEnv(value: string | undefined): string[] {
	return (value || "")
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
}

// ─── Usage (stats-cache.json) ────────────────────────────────────────────

function readNonNegInt(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && value >= 0
		? Math.trunc(value)
		: null;
}

/** One damaged part would replace good stored totals, so there is no record. */
function damagedUsage(): TypeError {
	return new TypeError("The Claude Code usage file is not complete");
}

/** A counter that the file does not have is zero. One that is no number is damage. */
function readCounter(value: unknown): number {
	if (value === undefined) return 0;
	const count = readNonNegInt(value);
	if (count === null) throw damagedUsage();
	return count;
}

function readPart(value: unknown): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw damagedUsage();
	}
	return value as Record<string, unknown>;
}

function readDay(value: unknown): string {
	if (typeof value !== "string" || !isCalendarDate(value)) throw damagedUsage();
	return value;
}

function readStr(value: unknown): string | null {
	return typeof value === "string" ? value : null;
}

/** USD dollars (possibly fractional, from the CLI's own cost model) → cents. */
function usdToCents(value: unknown): number {
	if (value === undefined) return 0;
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		throw damagedUsage();
	}
	return Math.round(value * 100);
}

interface RawModelUsage {
	inputTokens?: unknown;
	outputTokens?: unknown;
	cacheReadInputTokens?: unknown;
	cacheCreationInputTokens?: unknown;
	webSearchRequests?: unknown;
	costUSD?: unknown;
	contextWindow?: unknown;
	maxOutputTokens?: unknown;
}

function buildModelUsageRecords(
	modelUsage: unknown,
): Record<string, unknown>[] {
	return Object.entries(readPart(modelUsage)).map(
		([model, raw]) => {
			const m: RawModelUsage = readPart(raw);
			return {
				model,
				input_tokens: readCounter(m.inputTokens),
				output_tokens: readCounter(m.outputTokens),
				cache_read_input_tokens: readCounter(m.cacheReadInputTokens),
				cache_creation_input_tokens: readCounter(
					m.cacheCreationInputTokens,
				),
				web_search_requests: readCounter(m.webSearchRequests),
				cost_usd_cents: usdToCents(m.costUSD),
				context_window: readNonNegInt(m.contextWindow),
				max_output_tokens: readNonNegInt(m.maxOutputTokens),
			};
		},
	);
}

const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A real Gregorian calendar date in YYYY-MM-DD form, not just its shape:
 * 2026-02-30 is unreadable, not a day activity happened on. */
function isCalendarDate(value: string): boolean {
	const match = YMD_RE.exec(value);
	if (match === null) return false;
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
	const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
	return month >= 1 && month <= 12 && day >= 1 && day <= (days[month - 1] ?? 0);
}

interface RawDailyActivity {
	date?: unknown;
	messageCount?: unknown;
	sessionCount?: unknown;
	toolCallCount?: unknown;
}

function buildDailyActivityRecords(
	dailyActivity: unknown,
): Record<string, unknown>[] {
	if (!Array.isArray(dailyActivity)) throw damagedUsage();
	return dailyActivity.map((raw) => {
		const d: RawDailyActivity = readPart(raw);
		return {
			date: readDay(d.date),
			message_count: readCounter(d.messageCount),
			session_count: readCounter(d.sessionCount),
			tool_call_count: readCounter(d.toolCallCount),
		};
	});
}

interface RawDailyModelTokens {
	date?: unknown;
	tokensByModel?: unknown;
}

function buildDailyModelTokensRecords(
	dailyModelTokens: unknown,
): Record<string, unknown>[] {
	if (!Array.isArray(dailyModelTokens)) throw damagedUsage();
	return dailyModelTokens.map((raw) => {
		const d: RawDailyModelTokens = readPart(raw);
		return {
			date: readDay(d.date),
			tokens_by_model: readCounters(d.tokensByModel),
		};
	});
}

/** Counters by name, such as by model or by hour. */
function readCounters(counters: unknown): Record<string, number> {
	if (counters === undefined) return {};
	return Object.fromEntries(
		Object.entries(readPart(counters)).map(([name, count]) => [
			name,
			readCounter(count),
		]),
	);
}

interface RawLongestSession {
	sessionId?: unknown;
	duration?: unknown;
	messageCount?: unknown;
	timestamp?: unknown;
}

function buildLongestSession(
	longestSession: unknown,
): Record<string, unknown> | null {
	if (!longestSession || typeof longestSession !== "object") {
		return null;
	}
	const l = longestSession as RawLongestSession;
	const durationMs = readNonNegInt(l.duration);
	return {
		session_id: readStr(l.sessionId),
		duration_seconds:
			durationMs === null ? null : Math.round(durationMs / 1000),
		message_count: readNonNegInt(l.messageCount),
		timestamp: readStr(l.timestamp),
	};
}

interface RawStatsCache {
	dailyActivity?: unknown;
	dailyModelTokens?: unknown;
	firstSessionDate?: unknown;
	hourCounts?: unknown;
	lastComputedDate?: unknown;
	longestSession?: unknown;
	modelUsage?: unknown;
	totalMessages?: unknown;
	totalSessions?: unknown;
	totalSpeculationTimeSavedMs?: unknown;
}

/** Build the `usage` record from a parsed `stats-cache.json`. All totals are one
 *  record, so a file without one of the main parts, or with a damaged date or
 *  counter, would put zeros over good stored totals. It makes no record. */
export function buildUsageRecord(raw: unknown): Record<string, unknown> {
	const stats = (raw ?? {}) as RawStatsCache;
	const totalSessions = readNonNegInt(stats.totalSessions);
	const totalMessages = readNonNegInt(stats.totalMessages);
	if (totalSessions === null || totalMessages === null) throw damagedUsage();
	const days = buildDailyActivityRecords(stats.dailyActivity);
	const dayTokens = buildDailyModelTokensRecords(stats.dailyModelTokens);
	const models = buildModelUsageRecords(stats.modelUsage);
	const totalCostUsdCents = models.reduce(
		(sum, m) => sum + (m.cost_usd_cents as number),
		0,
	);
	return {
		id: "usage:aggregate",
		total_sessions: totalSessions,
		total_messages: totalMessages,
		first_session_date: readStr(stats.firstSessionDate),
		last_computed_date: readStr(stats.lastComputedDate),
		total_speculation_time_saved_ms: readNonNegInt(
			stats.totalSpeculationTimeSavedMs,
		),
		total_cost_usd_cents: totalCostUsdCents,
		currency: "USD",
		models,
		daily_activity: days,
		daily_model_tokens: dayTokens,
		hour_counts: readCounters(stats.hourCounts),
		longest_session: buildLongestSession(stats.longestSession),
		source: "stats-cache",
	};
}
