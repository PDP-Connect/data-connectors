// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Pure parsers for the Anthropic/Claude connector. No browser/network I/O —
 * takes the JSON payloads already extracted from the official Claude data
 * export ZIP and returns typed records for each stream. Unit-testable
 * offline (see parsers.test.ts).
 *
 * Acquisition (binding, from capability-map.json's `anthropic` source
 * entry): browser session -> official Claude data export (request, poll,
 * download ZIP) -> pure ZIP parser. This module is the "pure ZIP parser"
 * half; index.ts owns the browser-driven request/poll/download half.
 *
 * Export shape, per legacy prior art (READ ONLY):
 *   - connectors/anthropic/claude-export-ingest.cjs (normalizeConversation,
 *     normalizeProject, flattenMessageText)
 *   - connectors/anthropic/claude-export-playwright.js (same normalization,
 *     mirrored)
 *   - connectors/anthropic/__tests__/claude-export-ingest.test.cjs (fixture
 *     shapes: exportConversation, exportProject)
 *
 * `conversations.json` is a bare array of raw conversation objects, each
 * carrying `chat_messages[]`. `projects/*.json` is one file per project,
 * each a raw project object. Both are read directly from the export archive
 * by index.ts via bounded-zip-archive.ts and passed here as parsed JSON.
 *
 * VERIFIED against a real account's export (this lane, offline, against the
 * local part ZIPs already on disk at $PRIV/exports/anthropic/ — never
 * against an export_url; see report for the driver used and the "Multi-part
 * manifest export" section below for the full per-category layout):
 * `docs[]` elements carry exactly `uuid`, `filename`, `content`,
 * `created_at` — this parser's first-priority candidates for each field.
 * The other defensive candidates (`file_name`, `name`, `title`, `text`,
 * `body`, `filedata`) were never observed in this account's export; kept as
 * fallbacks in case a differently-shaped account surfaces them, but no
 * longer the primary evidence for this field mapping.
 */

import {
	type PdppSafeText,
	pdppSafeText,
} from "@pdpp/connector-protocol/pdpp-safe-text";
import {
	encodePdppSafeText,
	escapedLengthExceeds,
	INLINE_TEXT_MAX_UNITS,
} from "./safe-escape.ts";

export { INLINE_TEXT_MAX_UNITS };

// ─── Raw export shapes (unknown-in, narrowed defensively) ──────────────────

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | null {
	return typeof v === "string" && v.length > 0 ? v : null;
}

/** Shared with the incremental scan so omissions match parseMessage exactly. */
export function messageIdentity(raw: unknown): string | null {
	return isRecord(raw) ? str(raw.uuid) : null;
}

/** Raw time for omission eligibility, even when a message has no identity. */
export function messageOmissionTimestamp(raw: unknown): number | null {
	if (!isRecord(raw)) return null;
	for (const value of [raw.created_at, raw.updated_at]) {
		const time = typeof value === "string" ? Date.parse(value) : Number.NaN;
		if (Number.isFinite(time)) return time;
	}
	return null;
}

/**
 * Fields left absent from records, counted so the run can report one aggregate
 * (see `omittedFieldCountOf`). A field is left absent only when its text is
 * over the inline cap; it is never cut to a prefix.
 */
interface OmissionTally {
	fields: number;
}

const NO_FIELDS: ReadonlySet<string> = new Set();

const OMITTED_FIELDS = Symbol("anthropic.omittedFields");

/** How many text fields of `record` were left absent for passing the inline
 * cap. Not enumerable, so it never reaches an emitted record. */
export function omittedFieldCountOf(record: object): number {
	const count = (record as { [OMITTED_FIELDS]?: number })[OMITTED_FIELDS];
	return typeof count === "number" ? count : 0;
}

function withTally<T extends object>(record: T, tally: OmissionTally): T {
	if (tally.fields > 0)
		Object.defineProperty(record, OMITTED_FIELDS, { value: tally.fields });
	return record;
}

/** The record without its undefined (absent) fields. */
function compact<T extends object>(
	record: {
		[K in keyof T]: T[K] | undefined;
	},
): T {
	const out = record as Record<string, unknown>;
	for (const key of Object.keys(out))
		if (out[key] === undefined) delete out[key];
	return out as T;
}

/**
 * A source text field in the `pdpp-safe-escape-v1` encoding: lossless, so
 * control characters and lone surrogates are represented, not dropped. Null
 * when the source has no text. Undefined (field absent, tallied) when the
 * escaped text is over the inline cap: a prefix is never emitted.
 */
function encodedField(
	v: unknown,
	tally: OmissionTally,
): PdppSafeText | null | undefined {
	const s = str(v);
	if (s === null) {
		return null;
	}
	if (escapedLengthExceeds(s).exceeds) {
		tally.fields += 1;
		return undefined;
	}
	const result = pdppSafeText.safeParse(encodePdppSafeText(s));
	if (result.success) {
		return result.data;
	}
	tally.fields += 1;
	return undefined;
}

const OVERSIZE_TEXT = Symbol("anthropic.oversizeText");

/** The full RAW source text of a record whose escaped text passes the inline
 * cap, or null. The record's own text field is null then; the caller moves the
 * raw text into a blob (a JSON string, no escaping). Not enumerable, so it
 * never reaches an emitted record by accident. */
export function oversizeTextOf(record: object): string | null {
	const text = (record as { [OVERSIZE_TEXT]?: string })[OVERSIZE_TEXT];
	return typeof text === "string" ? text : null;
}

function withOversizeText<T extends object>(record: T, text: string): T {
	Object.defineProperty(record, OVERSIZE_TEXT, { value: text });
	return record;
}

/**
 * Body text of a record that may carry it as a blob. Within the inline cap it
 * is the encoded text; over it, `content` is null and the raw text rides along
 * for the caller to store as a blob.
 */
function bodyText(v: unknown): {
	content: PdppSafeText | null;
	overflow: string | null;
} {
	const s = str(v);
	if (s === null) {
		return { content: null, overflow: null };
	}
	if (escapedLengthExceeds(s).exceeds) {
		return { content: null, overflow: s };
	}
	const result = pdppSafeText.safeParse(encodePdppSafeText(s));
	return result.success
		? { content: result.data, overflow: null }
		: { content: null, overflow: s };
}

function bool(v: unknown): boolean | null {
	return typeof v === "boolean" ? v : null;
}

const ISO_DT_RE =
	/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/;

/** Complete ISO datetime with a valid Gregorian calendar date and clock. */
export function isIsoDateTime(value: string): boolean {
	const match = ISO_DT_RE.exec(value);
	if (match === null || match[0] !== value) return false;
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
	const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
	return (
		month >= 1 &&
		month <= 12 &&
		day >= 1 &&
		day <= (days[month - 1] ?? 0) &&
		Number(match[4]) <= 23 &&
		Number(match[5]) <= 59 &&
		Number(match[6]) <= 59 &&
		(match[7] === undefined || Number(match[7]) <= 23) &&
		(match[8] === undefined || Number(match[8]) <= 59)
	);
}

/** Claude export timestamps are already ISO-8601; pass through verbatim if
 * they parse as such, else null (D4: unparseable value is null, never
 * guessed — never re-derive/reformat a timestamp the source already got
 * right). */
export function isoOrNull(v: unknown): string | null {
	const s = str(v);
	if (s === null) {
		return null;
	}
	return isIsoDateTime(s) ? s : null;
}

// ─── conversations + messages (claude.conversations split) ─────────────────

// Index signatures are open so these types satisfy RecordData (the
// connector runtime's emitRecord parameter type) at the emit site, matching
// the amazon connector's established convention (connectors/amazon/types.ts).
export interface ConversationRecord {
	id: string;
	title?: PdppSafeText | null;
	create_time: string | null;
	update_time: string | null;
	project_id: string | null;
	model: string | null;
	message_count: number | null;
	is_starred: boolean | null;
	[field: string]: unknown;
}

export interface MessageRecord {
	id: string;
	conversation_id: string;
	role: string | null;
	sender_name: string | null;
	parent_id: string | null;
	content: PdppSafeText | null;
	model: string | null;
	create_time: string | null;
	update_time: string | null;
	attachments: Record<string, unknown>[] | null;
	[field: string]: unknown;
}

/**
 * Flatten a raw export message's content into plain text. Mirrors
 * `flattenMessageText` in claude-export-ingest.cjs exactly (same
 * precedence: `text` field first, then content-block join, then a bare
 * `content.text`), so the two normalizations stay interchangeable per the
 * legacy connector's own design note.
 */
export function flattenMessageText(raw: unknown): string {
	if (!isRecord(raw)) {
		return "";
	}
	const text = raw.text;
	if (typeof text === "string" && text.length > 0) {
		return text;
	}
	const content = raw.content;
	if (!content) {
		return "";
	}
	if (typeof content === "string") {
		return content;
	}
	if (Array.isArray(content)) {
		return content
			.map((part) => {
				if (!part) {
					return "";
				}
				if (typeof part === "string") {
					return part;
				}
				if (isRecord(part) && typeof part.text === "string") {
					return part.text;
				}
				if (isRecord(part) && typeof part.content === "string") {
					return part.content;
				}
				return "";
			})
			.filter(Boolean)
			.join("\n");
	}
	if (isRecord(content) && typeof content.text === "string") {
		return content.text;
	}
	return "";
}

function parseAttachments(raw: unknown): Record<string, unknown>[] | null {
	if (!Array.isArray(raw)) {
		return null;
	}
	// Every string key and value is in the pdpp-safe-escape-v1 encoding, so
	// an attachment with control characters is represented, not dropped.
	const encode = (value: unknown): unknown => {
		if (typeof value === "string") return encodePdppSafeText(value);
		if (Array.isArray(value)) return value.map(encode);
		if (isRecord(value))
			return Object.fromEntries(
				Object.entries(value).map(([key, item]) => [
					encodePdppSafeText(key),
					encode(item),
				]),
			);
		return value;
	};
	return raw
		.filter(isRecord)
		.map((item) => encode(item) as Record<string, unknown>);
}

/**
 * The name a person reads on a message row. Claude's own senders (human,
 * assistant) are internal. The owner is "You": the name in the export or the
 * browser menu reaches account_profile only when it is clearly the account
 * holder's, so messages do not borrow it. Any other sender has no name, so a
 * new sender never gets a wrong one.
 */
export function messageSenderName(sender: string | null): string | null {
	if (sender === "assistant") return "Claude";
	if (sender === "human") return "You";
	return null;
}

/**
 * Parse one raw export message (`conversation.chat_messages[]` element) into
 * a `messages` record. Field map (capability-map.json, claude.conversations
 * -> anthropic.messages): id<-uuid, role<-sender, parent_id<-
 * parent_message_uuid, create_time<-created_at, update_time<-updated_at,
 * content<-flattened content, attachments<-attachments.
 */
export function parseMessage(
	raw: unknown,
	conversationId: string,
): MessageRecord | null {
	if (!isRecord(raw)) {
		return null;
	}
	const id = messageIdentity(raw);
	if (id === null) {
		return null;
	}
	const body = bodyText(flattenMessageText(raw));
	const record: MessageRecord = {
		id,
		conversation_id: conversationId,
		role: str(raw.sender),
		sender_name: messageSenderName(str(raw.sender)),
		parent_id: str(raw.parent_message_uuid),
		content: body.content,
		// The export's per-message payload carries no model field (confirmed
		// by claude-export-ingest.cjs's normalizeMessage, which does not read
		// one); left null rather than guessed.
		model: null,
		create_time: isoOrNull(raw.created_at),
		update_time: isoOrNull(raw.updated_at),
		attachments: parseAttachments(raw.attachments),
	};
	return body.overflow === null
		? record
		: withOversizeText(record, body.overflow);
}

/**
 * Parse one raw export conversation object into a `conversations` record
 * plus its `messages` records. Field map (capability-map.json,
 * claude.conversations -> anthropic.conversations + anthropic.messages):
 * id<-uuid, title<-name (falling back to summary, matching legacy
 * normalizeConversation), create_time<-created_at, update_time<-updated_at,
 * project_id<-project_uuid, message_count<-derived count, is_starred<-
 * is_starred. `href` and `fetchError` are D3 envelope/derived fields and are
 * dropped (not carried into either record), matching the capability map's
 * dropped-fields list.
 */
export function parseConversation(raw: unknown): {
	conversation: ConversationRecord;
	messages: MessageRecord[];
} | null {
	if (!isRecord(raw)) {
		return null;
	}
	const rawMessages = Array.isArray(raw.chat_messages) ? raw.chat_messages : [];
	const conversation = parseConversationHeader(raw, rawMessages.length);
	if (!conversation) return null;
	// Export messages carry no ordering index; sort by created_at, stable on
	// ties (matches legacy normalizeConversation exactly).
	const sorted = rawMessages
		.filter(isRecord)
		.slice()
		.sort((a, b) => {
			const ta = Date.parse(str(a.created_at) ?? "") || 0;
			const tb = Date.parse(str(b.created_at) ?? "") || 0;
			return ta - tb;
		});
	const messages = sorted
		.map((m) => parseMessage(m, conversation.id))
		.filter((m): m is MessageRecord => m !== null);
	return { conversation, messages };
}

/**
 * `overCap` names top-level string fields of an object read incrementally
 * whose value was far over the inline cap and so was not kept (see
 * oversize-conversation.ts). Such a title is left absent and counted; an
 * identity field that large makes the parent unparseable.
 */
export function parseConversationHeader(
	raw: unknown,
	messageCount: number,
	overCap: ReadonlySet<string> = NO_FIELDS,
): ConversationRecord | null {
	if (!isRecord(raw)) return null;
	if (overCap.has("uuid")) return null;
	const id = str(raw.uuid) ?? (overCap.has("id") ? null : str(raw.id));
	if (id === null) {
		return null;
	}
	const tally: OmissionTally = { fields: 0 };
	let title: PdppSafeText | null | undefined;
	if (str(raw.name) !== null) title = encodedField(raw.name, tally);
	else if (overCap.has("name")) {
		tally.fields += 1;
		title = undefined;
	} else if (str(raw.summary) !== null)
		title = encodedField(raw.summary, tally);
	else if (overCap.has("summary")) {
		tally.fields += 1;
		title = undefined;
	} else title = null;
	return withTally(
		compact<ConversationRecord>({
			id,
			title,
			create_time: isoOrNull(raw.created_at),
			update_time: isoOrNull(raw.updated_at),
			project_id: str(raw.project_uuid),
			// The export carries no per-conversation model field (confirmed by
			// claude-export-ingest.cjs's normalizeConversation); left null.
			model: null,
			message_count: messageCount,
			is_starred: bool(raw.is_starred),
		}),
		tally,
	);
}

export interface JsonArrayChunkEntry {
	name: string;
	size: number;
}

export type ReadJsonArrayChunk = (
	entryName: string,
	offset: number,
	length: number,
) => Promise<string>;

export const JSON_ENTRY_READ_CHUNK_UNITS = 120 * 1024;
export const JSON_ENTRY_READ_WINDOW = 4;

export interface ParseJsonArrayChunkOptions {
	/** The reader guarantees that the complete entry was valid JSON. */
	validatedEntry?: boolean;
	/** Stop retaining an object value after this many UTF-16 units. */
	maxBufferedObjectUnits?: number;
	onOversizedObject?: (
		prefix: string,
		value: {
			sizeUnits: number;
			startOffset: number;
			endOffset: number;
			serializedLowerBoundUnits: number;
		},
	) => Promise<void> | void;
}

/** Parse one top-level JSON array from bounded UTF-16 chunks. The parser
 * retains only the current array item; callers can emit and release each
 * item before the next read. */
export async function parseJsonArrayChunks(
	readChunk: ReadJsonArrayChunk,
	entry: JsonArrayChunkEntry,
	onValue: (value: unknown) => Promise<void> | void,
	chunkUnits = JSON_ENTRY_READ_CHUNK_UNITS,
	options: ParseJsonArrayChunkOptions = {},
): Promise<void> {
	if (!Number.isSafeInteger(entry.size) || entry.size < 0)
		throw new Error(`invalid size for JSON entry ${entry.name}`);
	if (
		!Number.isSafeInteger(chunkUnits) ||
		chunkUnits < 1 ||
		chunkUnits > 256 * 1024
	)
		throw new Error(
			"JSON chunk size must be between 1 and 262144 UTF-16 units",
		);

	let offset = 0;
	let rootStarted = false;
	let rootFinished = false;
	let expectingValue = true;
	let afterComma = false;
	let valueParts: string[] = [];
	let valuePrefix = "";
	let valueLength = 0;
	let valueStartOffset = 0;
	let valueActive = false;
	let valueBufferExceeded = false;
	let serializedLowerBoundUnits = 0;
	let numberToken = "";
	let unicodeEscapeDigits = 0;
	let currentChunk = "";
	let valueSegmentStart = 0;
	let valueKind: "container" | "primitive" | "string" | "" = "";
	let valueFinished = false;
	let inString = false;
	let escaped = false;
	let valueRoot: "object" | "other" = "other";
	let stack: string[] = [];
	const invalid = () => {
		throw Object.assign(
			new Error(`invalid JSON array in entry ${entry.name}`),
			{ code: "INVALID_JSON_ARRAY" },
		);
	};
	const isJsonWhitespace = (code: number) =>
		code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
	const isNumberCode = (code: number) =>
		(code >= 0x30 && code <= 0x39) ||
		code === 0x65 ||
		code === 0x45 ||
		code === 0x2b ||
		code === 0x2e ||
		code === 0x2d;
	const captureValueSegment = (end: number) => {
		const segmentUnits = end - valueSegmentStart;
		if (segmentUnits > 0) {
			if (!valueBufferExceeded) {
				const part = currentChunk.slice(valueSegmentStart, end);
				if (valuePrefix.length < 64 * 1024)
					valuePrefix += part.slice(0, 64 * 1024 - valuePrefix.length);
				if (
					valueRoot === "object" &&
					valueLength + segmentUnits >
						(options.maxBufferedObjectUnits ?? Number.MAX_SAFE_INTEGER)
				) {
					valueParts = [];
					valueBufferExceeded = true;
				} else {
					valueParts.push(part);
				}
			}
			valueLength += segmentUnits;
		}
		valueSegmentStart = end;
	};
	const finishValue = async (end: number) => {
		captureValueSegment(end);
		if (numberToken) {
			serializedLowerBoundUnits += JSON.stringify(Number(numberToken)).length;
			numberToken = "";
		}
		if (
			valueBufferExceeded &&
			valueRoot === "object" &&
			options.onOversizedObject
		) {
			if (!options.validatedEntry) invalid();
			await options.onOversizedObject(valuePrefix, {
				sizeUnits: valueLength,
				startOffset: valueStartOffset,
				endOffset: offset - currentChunk.length + end,
				serializedLowerBoundUnits,
			});
			expectingValue = false;
			valueLength = 0;
			valueActive = false;
			valueBufferExceeded = false;
			valuePrefix = "";
			valueKind = "";
			valueFinished = false;
			inString = false;
			escaped = false;
			valueRoot = "other";
			valueStartOffset = 0;
			serializedLowerBoundUnits = 0;
			numberToken = "";
			unicodeEscapeDigits = 0;
			stack = [];
			return;
		}
		const valueText = valueParts.join("");
		valueParts = [];
		if (!valueText.trim()) invalid();
		let parsed: unknown;
		try {
			parsed = JSON.parse(valueText);
		} catch {
			invalid();
		}
		await onValue(parsed);
		expectingValue = false;
		valueParts = [];
		valuePrefix = "";
		valueLength = 0;
		valueStartOffset = 0;
		valueActive = false;
		valueBufferExceeded = false;
		serializedLowerBoundUnits = 0;
		numberToken = "";
		unicodeEscapeDigits = 0;
		valueKind = "";
		valueFinished = false;
		inString = false;
		escaped = false;
		valueRoot = "other";
		stack = [];
	};

	while (offset < entry.size) {
		const length = Math.min(chunkUnits, entry.size - offset);
		const chunk = await readChunk(entry.name, offset, length);
		if (
			typeof chunk !== "string" ||
			chunk.length === 0 ||
			chunk.length > length
		)
			throw new Error(`invalid bounded read for JSON entry ${entry.name}`);
		offset += chunk.length;
		currentChunk = chunk;
		for (let i = 0; i < chunk.length; i += 1) {
			const code = chunk.charCodeAt(i);
			if (valueActive) {
				if (inString) {
					if (unicodeEscapeDigits > 0) unicodeEscapeDigits--;
					else if (escaped) {
						if (code === 0x75) {
							serializedLowerBoundUnits += 1;
							unicodeEscapeDigits = 4;
						} else if (code === 0x2f) serializedLowerBoundUnits += 1;
						else serializedLowerBoundUnits += 2;
					} else if (code !== 0x5c) serializedLowerBoundUnits += 1;
				} else {
					if (numberToken && !isNumberCode(code)) {
						serializedLowerBoundUnits += JSON.stringify(
							Number(numberToken),
						).length;
						numberToken = "";
					}
					if (numberToken || (code >= 0x30 && code <= 0x39) || code === 0x2d)
						numberToken += String.fromCharCode(code);
					else if (!isJsonWhitespace(code)) serializedLowerBoundUnits += 1;
				}
			}
			if (!rootStarted) {
				if (isJsonWhitespace(code)) continue;
				if (code !== 0x5b) invalid();
				rootStarted = true;
				continue;
			}
			if (rootFinished) {
				if (!isJsonWhitespace(code)) invalid();
				continue;
			}
			if (!valueActive) {
				if (isJsonWhitespace(code)) continue;
				if (expectingValue && code === 0x5d) {
					if (afterComma) invalid();
					rootFinished = true;
					expectingValue = false;
					continue;
				}
				if (!expectingValue) {
					if (code === 0x2c) {
						expectingValue = true;
						afterComma = true;
						continue;
					}
					if (code === 0x5d) {
						rootFinished = true;
						continue;
					}
					invalid();
				}
				afterComma = false;
				valueSegmentStart = i;
				valueStartOffset = offset - chunk.length + i;
				valueActive = true;
				if (code === 0x7b) {
					valueRoot = "object";
					valueKind = "container";
					stack.push("}");
				} else if (code === 0x5b) {
					valueKind = "container";
					stack.push("]");
				} else if (code === 0x22) {
					valueKind = "string";
					inString = true;
				} else {
					valueKind = "primitive";
					valueRoot = "other";
				}
				continue;
			}
			if (valueFinished) {
				if (isJsonWhitespace(code)) continue;
				if (code === 0x2c) {
					expectingValue = true;
					afterComma = true;
					continue;
				}
				if (code === 0x5d) {
					rootFinished = true;
					continue;
				}
				invalid();
			}
			if (
				valueKind === "primitive" &&
				!inString &&
				(code === 0x2c || code === 0x5d)
			) {
				await finishValue(i);
				i -= 1;
				continue;
			}
			if (inString) {
				if (escaped) escaped = false;
				else if (code === 0x5c) escaped = true;
				else if (code === 0x22) {
					inString = false;
					if (valueKind === "string") {
						valueFinished = true;
						await finishValue(i + 1);
					}
				}
				continue;
			}
			if (code === 0x22) {
				inString = true;
				continue;
			}
			if (valueKind === "container") {
				if (code === 0x7b) stack.push("}");
				else if (code === 0x5b) stack.push("]");
				else if (code === 0x7d || code === 0x5d) {
					if (stack.pop() !== String.fromCharCode(code)) invalid();
					if (stack.length === 0) valueFinished = true;
				}
			}
			if (valueFinished && valueKind !== "string") await finishValue(i + 1);
		}
		if (valueActive) {
			captureValueSegment(chunk.length);
			valueSegmentStart = 0;
		}
	}
	if (!rootStarted || !rootFinished || valueLength !== 0) invalid();
}

export class InvalidJsonEntryReadError extends Error {
	constructor() {
		super("invalid bounded JSON entry read");
	}
}

/** Start a bounded window of contiguous reads. Chunks are consumed in offset
 * order, while later bridge reads overlap the current parse. A host may return
 * fewer units at a surrogate boundary; stale speculative reads are drained and
 * the window restarts at the actual next offset. */
export function createPipelinedJsonEntryReader(
	readChunk: ReadJsonArrayChunk,
	entry: JsonArrayChunkEntry,
	startOffset = 0,
	endOffset = entry.size,
	chunkUnits = JSON_ENTRY_READ_CHUNK_UNITS,
	windowSize = JSON_ENTRY_READ_WINDOW,
): ReadJsonArrayChunk {
	if (
		!Number.isSafeInteger(startOffset) ||
		!Number.isSafeInteger(endOffset) ||
		startOffset < 0 ||
		endOffset < startOffset ||
		endOffset > entry.size ||
		!Number.isSafeInteger(chunkUnits) ||
		chunkUnits < 1 ||
		chunkUnits > 256 * 1024 ||
		!Number.isSafeInteger(windowSize) ||
		windowSize < 1 ||
		windowSize > 8
	)
		throw new Error("invalid pipelined JSON entry reader bounds");

	const pending = new Map<
		number,
		{
			requestedLength: number;
			result: Promise<{ text?: string; error?: unknown }>;
		}
	>();
	let scheduleOffset = startOffset;
	const fillWindow = () => {
		while (pending.size < windowSize && scheduleOffset < endOffset) {
			const offset = scheduleOffset;
			const requestedLength = Math.min(chunkUnits, endOffset - offset);
			scheduleOffset += requestedLength;
			const result = readChunk(entry.name, offset, requestedLength).then(
				(text) => ({ text }),
				(error: unknown) => ({ error }),
			);
			pending.set(offset, { requestedLength, result });
		}
	};

	return async (name, offset, length) => {
		if (name !== entry.name || offset < startOffset || offset >= endOffset)
			throw new Error("pipelined JSON entry read is out of range");
		fillWindow();
		const read = pending.get(offset);
		if (!read || read.requestedLength !== length)
			throw new Error("pipelined JSON entry reads are not contiguous");
		const result = await read.result;
		pending.delete(offset);
		if (result.error !== undefined) throw result.error;
		const text = result.text;
		if (!text || text.length > read.requestedLength)
			throw new InvalidJsonEntryReadError();
		if (text.length < read.requestedLength) {
			await Promise.all([...pending.values()].map((item) => item.result));
			pending.clear();
			scheduleOffset = offset + text.length;
		}
		fillWindow();
		return text;
	};
}

// ─── projects + project_documents (claude.projects split) ──────────────────

export interface ProjectRecord {
	id: string;
	name?: PdppSafeText;
	description?: PdppSafeText | null;
	create_time: string | null;
	update_time: string | null;
	is_archived: boolean | null;
	prompt_template?: PdppSafeText | null;
	creator: { uuid?: string; full_name?: string } | null;
	is_private: boolean | null;
	is_starter_project: boolean | null;
	archived_at?: string | null;
	raw_docs: Array<{
		uuid?: string;
		filename?: string;
		content?: string;
		created_at?: string;
		updated_at?: string;
	}>;
	[field: string]: unknown;
}

export interface ProjectDocumentRecord {
	id: string;
	project_id: string;
	filename?: PdppSafeText | null;
	content: PdppSafeText | null;
	create_time: string | null;
	update_time: string | null;
	[field: string]: unknown;
}

/**
 * Parse one raw export project-document object (`project.docs[]` element)
 * into a `project_documents` record. Field names are UNCONFIRMED against a
 * real export (see module header) — reads a defensive candidate list per
 * field and leaves a field null when no candidate is present, rather than
 * guessing (D4). `id` requires a `uuid` (matches the one confirmed key from
 * the legacy test fixture); a doc with no `uuid` is dropped, not fabricated
 * an id for.
 */
export function parseProjectDocument(
	raw: unknown,
	projectId: string,
): ProjectDocumentRecord | null {
	if (!isRecord(raw)) {
		return null;
	}
	const id = str(raw.uuid) ?? str(raw.id);
	if (id === null) {
		return null;
	}
	const filename =
		str(raw.filename) ?? str(raw.file_name) ?? str(raw.name) ?? str(raw.title);
	const content =
		str(raw.content) ?? str(raw.text) ?? str(raw.body) ?? str(raw.filedata);
	const tally: OmissionTally = { fields: 0 };
	const body = bodyText(content);
	const record = withTally(
		compact<ProjectDocumentRecord>({
			id,
			project_id: projectId,
			filename: encodedField(filename, tally),
			content: body.content,
			create_time: isoOrNull(raw.created_at),
			update_time: isoOrNull(raw.updated_at),
		}),
		tally,
	);
	return body.overflow === null
		? record
		: withOversizeText(record, body.overflow);
}

/**
 * Parse one raw export project object (one `projects/*.json` file's
 * contents) into a `projects` record plus its `project_documents` records.
 * Field map (capability-map.json, claude.projects -> anthropic.projects +
 * anthropic.project_documents): id<-uuid, name<-title (mapped from `name`
 * per legacy normalizeProject), create_time<-created_at, update_time<-
 * updated_at, is_archived<-derived from archived_at, prompt_template<-
 * detail.prompt_template, project_documents<-detail.docs[]. `label`, `href`,
 * The source preserves known raw detail fields alongside the normalized
 * values. Unknown project keys are excluded to prevent arbitrary data from
 * entering the manifest; raw docs retain the legacy detail fields even when
 * an entry has no id.
 *
 * Desktop exposed the raw project object as `detail`. This stream preserves
 * the known non-credential fields needed for production cutover.
 */
export function parseProject(raw: unknown): {
	project: ProjectRecord;
	documents: ProjectDocumentRecord[];
} | null {
	if (!isRecord(raw)) {
		return null;
	}
	const id = str(raw.uuid) ?? str(raw.id);
	if (id === null) {
		return null;
	}
	const docsRaw = Array.isArray(raw.docs) ? raw.docs.filter(isRecord) : [];
	const parsedDocuments = docsRaw.map((d) => parseProjectDocument(d, id));
	const documents = parsedDocuments.filter(
		(d): d is ProjectDocumentRecord => d !== null,
	);
	const creator = isRecord(raw.creator) ? raw.creator : null;
	const creatorUuid = creator === null ? null : str(creator.uuid);
	const creatorFullName = creator === null ? null : str(creator.full_name);
	const tally: OmissionTally = { fields: 0 };
	const creatorFullNameSafe = encodedField(creatorFullName, tally);
	// `name` is required, so a project with no name gets the same placeholder
	// as before. A name over the inline cap is left absent, never cut.
	const name = encodedField(str(raw.name) ?? "Untitled project", tally);

	return {
		project: withTally(
			compact<ProjectRecord>({
				id,
				name: name ?? undefined,
				description: encodedField(str(raw.description), tally),
				create_time: isoOrNull(raw.created_at),
				update_time: isoOrNull(raw.updated_at),
				// archived_at's presence/absence IS the archived signal in the export
				// (matches legacy normalizeProject's `Boolean(p?.archived_at)` exactly)
				// — a definite false, not an unknown, when the key is absent, null or empty.
				is_archived: Boolean(raw.archived_at),
				prompt_template: encodedField(str(raw.prompt_template), tally),
				creator:
					creator !== null
						? {
								...(creatorUuid !== null ? { uuid: creatorUuid } : {}),
								...(typeof creatorFullNameSafe === "string"
									? { full_name: creatorFullNameSafe }
									: {}),
							}
						: null,
				is_private: bool(raw.is_private),
				is_starter_project: bool(raw.is_starter_project),
				archived_at: encodedField(raw.archived_at, tally),
				raw_docs: docsRaw.map((doc, index) => {
					// Copies of the document's own fields. Text over the inline cap
					// lives in the document's record (as a blob) and is left out
					// here, never cut. Count the copy only if no document record exists.
					const copy: OmissionTally = { fields: 0 };
					const uuid = encodedField(doc.uuid, copy);
					const filename = encodedField(doc.filename, copy);
					const content = encodedField(doc.content, copy);
					const createdAt = encodedField(doc.created_at, copy);
					const updatedAt = encodedField(doc.updated_at, copy);
					if (parsedDocuments[index] === null) tally.fields += copy.fields;
					return {
						...(typeof uuid === "string" ? { uuid } : {}),
						...(typeof filename === "string" ? { filename } : {}),
						...(typeof content === "string" ? { content } : {}),
						...(typeof createdAt === "string" ? { created_at: createdAt } : {}),
						...(typeof updatedAt === "string" ? { updated_at: updatedAt } : {}),
					};
				}),
			}),
			tally,
		),
		documents,
	};
}

// ─── Multi-part manifest export (2026 format) ──────────────────────────────
//
// Anthropic's UI-driven export (observed 2026-09-22 against Tim's own
// account manifest, private copy — never committed, contains one-shot
// signed URLs) returns a JSON manifest instead of a single `{nonce}`:
//   { version: "1.0", total_files: N,
//     data_files: [{ batch_index, category, part, filename, export_url }] }
// with `category` values `light_metadata`, `projects`, `memories`,
// `design_chats`, `conversations`, each `export_url` usable exactly once,
// downloading one ZIP per category (e.g. `conversations-000.zip`).
//
// VERIFIED inner layout (this lane, offline, against the real part ZIPs at
// $PRIV/exports/anthropic/{category}-000.zip — never against export_url,
// only the already-downloaded local files; see report for the driver used):
//
//   conversations-000.zip -> ONE entry `conversations.json`, a bare array of
//     raw conversation objects. Top-level keys observed on every element:
//     `uuid`, `name`, `summary`, `created_at`, `updated_at`, `account` (an
//     `{uuid}` object, NOT `project_uuid` — no account ever had a
//     `project_uuid` key in this export), `chat_messages[]`. `is_starred`
//     was NOT observed as a key on any element in this export (the field
//     the capability map's `starred` maps from does not appear at all here;
//     see CONTRACT-CHANGE-REQUEST candidate below — kept nullable, never
//     guessed). Each `chat_messages[]` element: `uuid`, `text`, `content[]`,
//     `sender` (`"human"`/`"assistant"`), `created_at`, `updated_at`,
//     `attachments`, `files` (unmapped, D3 dropped — not in the capability
//     map's field_map), `parent_message_uuid`. Exactly matches this parser's
//     pre-existing `chat_messages`/`sender`/`parent_message_uuid` field
//     names — no parser change required for this category.
//   projects-000.zip -> one JSON entry per project at
//     `projects/<uuid>.json`, each a bare top-level object (NOT wrapped in a
//     `detail` sub-object): `uuid`, `name`, `description`, `created_at`,
//     `updated_at`, `creator` ({uuid, full_name} — not in the capability
//     map's field_map, D3 dropped), `is_private`, `is_starter_project`,
//     `prompt_template`, `docs[]`. No project in this export ever carried an
//     `archived_at` key. `docs[]` elements: `uuid`, `filename`, `content`,
//     `created_at` — these are the exact first-priority candidates
//     `parseProjectDocument` already reads; the other defensive candidates
//     (`file_name`, `name`, `title`, `text`, `body`, `filedata`) were never
//     observed and can be treated as dead fallbacks pending a differently-
//     shaped account.
//   memories-000.zip -> ONE entry per account at `memories/<uuid>.json`, a
//     bare object `{ account_uuid, conversations_memory, memory_files[] }`.
//     `conversations_memory` is a single free-text markdown string (not an
//     array of discrete memory items); `memory_files[]` elements are
//     `{ path, content, updated_at }` (a virtual file tree of memory notes).
//     This shape has NO capability-map stream — see CONTRACT-CHANGE-REQUEST.
//   design_chats-000.zip -> one JSON entry per design chat at
//     `design_chats/<uuid>.json`: `uuid`, `title`, `created_at`,
//     `updated_at`, `project` ({uuid, name}), `messages[]` (NOT
//     `chat_messages` — a different key name from the conversations
//     category). `messages[]` elements: `uuid`, `role` (NOT `sender`),
//     `content`, `created_at`. This is conversation-SHAPED but uses
//     different field names than `conversations`/`chat_messages`, so
//     `looksLikeConversation`'s `chat_messages` check correctly does NOT
//     match it — these are a distinct sub-product (Claude's Artifacts/
//     "design" chat surface) with no capability-map stream. See
//     CONTRACT-CHANGE-REQUEST.
//   light_metadata-000.zip -> `users.json`, `login_history.json`. Only the
//     display name from `users.json` may reach account_profile when its
//     ownership is unambiguous. Login history is never emitted.
//
// Because `memories` and `design_chats` have no capability-map stream,
// `classifyManifestPartEntries` below classifies by MANIFEST CATEGORY
// first (an out-of-scope category never enters the conversation/project
// content-shape classifier at all, so its real per-item field names can
// never accidentally satisfy `looksLikeConversation`/`looksLikeProject` by
// coincidence), then applies content-shape classification only to
// `conversations` and `projects` category parts. `light_metadata` contributes
// only users.json to account_profile. Every other out-of-scope entry is reported back
// via `outOfScopeEntryNames` (grouped by category) so index.ts can log an
// honest "N entries in category X are out of this connector's declared
// scope" PROGRESS line — never silently dropped without a trace, but also
// never miscategorized as an unexplained parse failure.

export interface ManifestPartFile {
	/** Entry name inside the part ZIP (e.g. "conversations.json" or
	 * "projects/<uuid>.json" — verified, see module note above). */
	name: string;
	json: unknown;
}

export interface ClassifiedManifestPart {
	category: string;
	conversations: unknown[];
	projects: unknown[];
	userProfiles: unknown[];
	/** Entries not used by declared streams, including login_history.json —
	 * expected, not an anomaly. */
	outOfScopeEntryNames: string[];
	/** Entries from an in-scope category (`conversations`, `projects`) whose
	 * content matched neither known shape — a real anomaly, surfaced via
	 * PROGRESS, never silently dropped. */
	unclassifiedEntryNames: string[];
	/** In-scope entries whose content is a literal empty array: recognized
	 * content that holds no items (a real empty, not an unknown shape). */
	emptyEntryNames: string[];
}

/** Resolve a display name only when the browser profile belongs to this export. */
export function resolveExportedProfile(
	userFiles: readonly unknown[],
	browserName: string | null,
	browserProfileAppliesToExport: boolean,
): {
	fullName: string | null;
	nameSource: "browser_menu" | "users_json" | "none";
	metadataStatus: "valid" | "absent" | "malformed" | "ambiguous" | "mismatch";
} {
	const isObject = (candidate: unknown): candidate is Record<string, unknown> =>
		typeof candidate === "object" &&
		candidate !== null &&
		!Array.isArray(candidate);
	const browserFallback = (
		metadataStatus: "absent" | "malformed" | "ambiguous" | "mismatch",
	) => ({
		fullName:
			browserProfileAppliesToExport &&
			(metadataStatus === "absent" || metadataStatus === "malformed")
				? browserName
				: null,
		nameSource:
			browserProfileAppliesToExport &&
			browserName &&
			(metadataStatus === "absent" || metadataStatus === "malformed")
				? ("browser_menu" as const)
				: ("none" as const),
		metadataStatus,
	});
	if (userFiles.length === 0) return browserFallback("absent");
	if (userFiles.length !== 1) return browserFallback("ambiguous");
	const value = userFiles[0];
	const users = Array.isArray(value)
		? value
		: isObject(value) && Array.isArray(value.users)
			? value.users
			: isObject(value)
				? [value]
				: null;
	if (!users || users.length === 0) return browserFallback("malformed");
	if (users.length !== 1) return browserFallback("ambiguous");
	const user = users[0];
	if (
		!isObject(user) ||
		typeof user.full_name !== "string" ||
		!user.full_name.trim()
	) {
		return browserFallback("malformed");
	}
	const exportedName = user.full_name.trim();
	if (browserName && browserName !== exportedName)
		return browserFallback("mismatch");
	// A single roster entry or a matching display name cannot link a resumed
	// export to the current browser account.
	const attributableBrowserName =
		browserProfileAppliesToExport && browserName === exportedName
			? browserName
			: null;
	return {
		fullName: attributableBrowserName,
		nameSource: attributableBrowserName ? "browser_menu" : "none",
		metadataStatus: "valid",
	};
}

// ─── account_plan ─────────────────────────────────────────────────────────

/** The fields of one `/api/organizations` entry that account_plan reads. The
 * entry holds more (an organization name that can be a person's name, for one);
 * nothing else is read. */
export interface RawOrganization {
	uuid?: unknown;
	capabilities?: unknown;
	raven_type?: unknown;
	billing_type?: unknown;
	created_at?: unknown;
}

function nonEmptyString(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * Plan family from an organization entry, as anthropic_live reads it
 * (connectors/anthropic_live/parsers.ts `planTypeOf`): `claude_max` and
 * `claude_pro` capabilities, `raven` for Team and Enterprise, and "free" for a
 * chat organization with no billing. Anything else is null, never a guess.
 */
export function planTypeOf(org: RawOrganization): string | null {
	const caps = Array.isArray(org.capabilities)
		? org.capabilities.filter((c): c is string => typeof c === "string")
		: [];
	if (caps.includes("claude_max")) return "max";
	if (caps.includes("claude_pro")) return "pro";
	if (caps.includes("raven")) return nonEmptyString(org.raven_type) ?? "team";
	const billing = nonEmptyString(org.billing_type);
	if (caps.includes("chat") && (billing === null || billing === "none")) {
		return "free";
	}
	return null;
}

/**
 * The account_plan record for one organization, or null when the entry has no
 * id. It names the organization (`account_id`), its creation time and its plan
 * family, and nothing else: every other field of the stream is null.
 */
export function buildAccountPlanRecord(
	org: RawOrganization,
	isDefault = true,
): Record<string, unknown> | null {
	const organizationId = nonEmptyString(org.uuid);
	if (organizationId === null) return null;
	return {
		// Keep the exported/default account at the legacy key.
		id: isDefault ? "account_plan" : `account_plan:${organizationId}`,
		is_default: isDefault,
		account_id: organizationId,
		account_structure: null,
		account_created_at: isoOrNull(org.created_at),
		plan_type: planTypeOf(org),
		plan_display_name: null,
		subscription_plan: null,
		has_active_subscription: null,
		billing_period: null,
		will_renew: null,
		renews_at: null,
		expires_at: null,
		cancels_at: null,
		scheduled_plan_change: null,
	};
}

/** Manifest `category` values this connector has a stream for. Any other
 * category (including ones not yet observed) is out-of-scope by default —
 * an allowlist, not a denylist, so a new unrecognized category never
 * silently flows into content-shape classification. */
const IN_SCOPE_CATEGORIES = new Set(["conversations", "projects"]);

function looksLikeConversation(v: unknown): boolean {
	return isRecord(v) && Array.isArray(v.chat_messages);
}

function looksLikeProject(v: unknown): boolean {
	return (
		isRecord(v) && ("docs" in v || "prompt_template" in v || "archived_at" in v)
	);
}

/**
 * Classify one manifest part's extracted JSON entries. Category first
 * (`memories`/`design_chats`/anything else undeclared -> out-of-scope;
 * `light_metadata` contributes only users.json), then content shape for
 * `conversations`/`projects` categories (see module note above for why
 * content shape, not filename, is still the dispatch within an in-scope
 * category — an in-scope category ZIP can, in principle, mix shapes).
 */
export function classifyManifestPartEntries(
	category: string,
	entries: readonly ManifestPartFile[],
): ClassifiedManifestPart {
	const conversations: unknown[] = [];
	const projects: unknown[] = [];
	const userProfiles: unknown[] = [];
	const outOfScopeEntryNames: string[] = [];
	const unclassifiedEntryNames: string[] = [];
	const emptyEntryNames: string[] = [];

	if (category === "light_metadata") {
		for (const entry of entries) {
			if (entry.name === "users.json") userProfiles.push(entry.json);
			else outOfScopeEntryNames.push(entry.name);
		}
		return {
			category,
			conversations,
			projects,
			userProfiles,
			outOfScopeEntryNames,
			unclassifiedEntryNames,
			emptyEntryNames,
		};
	}

	if (!IN_SCOPE_CATEGORIES.has(category)) {
		for (const entry of entries) {
			outOfScopeEntryNames.push(entry.name);
		}
		return {
			category,
			conversations,
			projects,
			userProfiles,
			outOfScopeEntryNames,
			unclassifiedEntryNames,
			emptyEntryNames,
		};
	}

	for (const entry of entries) {
		if (Array.isArray(entry.json) && entry.json.length === 0) {
			emptyEntryNames.push(entry.name);
			continue;
		}
		const items = Array.isArray(entry.json) ? entry.json : [entry.json];
		const unmatched: unknown[] = [];
		for (const item of items) {
			if (looksLikeConversation(item)) {
				conversations.push(item);
			} else if (looksLikeProject(item)) {
				projects.push(item);
			} else {
				unmatched.push(item);
			}
		}
		if (unmatched.length === items.length) {
			unclassifiedEntryNames.push(entry.name);
			continue;
		}
		// The entry is recognized, so an unmatched item belongs to the
		// entry's own category. The parser then imports it or counts it as
		// dropped; it is never lost silently.
		(category === "conversations" ? conversations : projects).push(
			...unmatched,
		);
	}

	return {
		category,
		conversations,
		projects,
		userProfiles,
		outOfScopeEntryNames,
		unclassifiedEntryNames,
		emptyEntryNames,
	};
}

// ─── Whole-archive parse ─────────────────────────────────────────────────

export interface ParsedExport {
	conversations: ConversationRecord[];
	conversationSources: SourceRecordEnvelope[];
	messages: MessageRecord[];
	projects: ProjectRecord[];
	projectSources: SourceRecordEnvelope[];
	projectDocuments: ProjectDocumentRecord[];
	/** Raw items present in the archive that did not parse and were dropped. */
	droppedConversations: number;
	droppedProjects: number;
}

/** Lossless upstream record; the consumer owns any legacy projection. */
export interface SourceRecordEnvelope {
	format: "anthropic-source-record-v1";
	stream: "conversations" | "projects";
	record_key: string;
	payload: Record<string, unknown>;
}

/**
 * Parse the export archive's two JSON inputs into every stream's records.
 * `conversationsJson` is the parsed contents of `conversations.json` (a bare
 * array); `projectFiles` is one parsed JSON value per `projects/*.json`
 * entry found in the archive. Pure — no I/O; index.ts reads the archive
 * bytes via bounded-zip-archive.ts and passes the parsed JSON here.
 */
export function parseExport(
	conversationsJson: unknown,
	projectFiles: readonly unknown[],
): ParsedExport {
	const conversations: ConversationRecord[] = [];
	const conversationSources: SourceRecordEnvelope[] = [];
	const messages: MessageRecord[] = [];
	let droppedConversations = 0;
	let droppedProjects = 0;
	const rawConversations = Array.isArray(conversationsJson)
		? conversationsJson
		: [];
	for (const rawConv of rawConversations) {
		const parsed = parseConversation(rawConv);
		if (!parsed) {
			droppedConversations += 1;
			continue;
		}
		conversations.push(parsed.conversation);
		conversationSources.push({
			format: "anthropic-source-record-v1",
			stream: "conversations",
			record_key: parsed.conversation.id,
			payload: rawConv as Record<string, unknown>,
		});
		messages.push(...parsed.messages);
	}

	const projects: ProjectRecord[] = [];
	const projectSources: SourceRecordEnvelope[] = [];
	const projectDocuments: ProjectDocumentRecord[] = [];
	for (const rawProject of projectFiles) {
		const parsed = parseProject(rawProject);
		if (!parsed) {
			droppedProjects += 1;
			continue;
		}
		projects.push(parsed.project);
		projectSources.push({
			format: "anthropic-source-record-v1",
			stream: "projects",
			record_key: parsed.project.id,
			payload: rawProject as Record<string, unknown>,
		});
		projectDocuments.push(...parsed.documents);
	}

	return {
		conversations,
		conversationSources,
		messages,
		projectDocuments,
		projects,
		projectSources,
		droppedConversations,
		droppedProjects,
	};
}

/**
 * Same as `parseExport`, but for the multi-part manifest format: takes
 * already-classified raw conversation/project objects (pooled across
 * however many category parts contributed them — see
 * `classifyManifestPartEntries`) instead of the old format's
 * `conversationsJson` bare-array + `projectFiles` per-file split. The
 * underlying per-item field mapping is identical; only how the raw items
 * were extracted from the archive differs.
 */
export function parseClassifiedExport(
	rawConversations: readonly unknown[],
	rawProjects: readonly unknown[],
): ParsedExport {
	return parseExport(rawConversations, rawProjects);
}

/** Accounts with chat access only; never selects the conversation/export org. */
export function usablePlanOrganizations(
	orgs: RawOrganization[],
): RawOrganization[] {
	const seen = new Set<string>();
	return orgs.filter((org) => {
		if (
			typeof org.uuid !== "string" ||
			!org.uuid ||
			seen.has(org.uuid) ||
			!Array.isArray(org.capabilities) ||
			!org.capabilities.some((c) =>
				["chat", "claude_pro", "claude_max", "raven"].includes(c),
			)
		)
			return false;
		seen.add(org.uuid);
		return true;
	});
}

/** A full inventory is safe only when every raw entry can be classified. */
export function hasReadablePlanOrganizationInventory(orgs: unknown[]): boolean {
	return orgs.every((value) => {
		if (!value || typeof value !== "object" || Array.isArray(value))
			return false;
		const org = value as RawOrganization;
		return (
			typeof org.uuid === "string" &&
			org.uuid.length > 0 &&
			Array.isArray(org.capabilities) &&
			org.capabilities.every((c) => typeof c === "string")
		);
	});
}
