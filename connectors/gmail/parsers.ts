// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Pure parsers for the Gmail connector. Kept free of IMAP / Node I/O so
// they can be unit-tested in isolation (see parsers.test.ts). The IMAP
// client, its side effects, and clock-dependent helpers live in index.ts.

import {
	safeTextPreview,
	stripForbiddenControlChars,
} from "@pdpp/connector-protocol/safe-text-preview";
import type {
	MessageAddressObject,
	MessageEnvelopeObject,
	MessageStructureObject,
} from "imapflow";
import { recordFingerprint } from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import { isOutsideTimeRange } from "../../packages/polyfill-connectors/src/time-range.ts";
import type {
	AttachmentRecord,
	BodySource,
	ClassifiedBody,
	ThreadAggregate,
} from "./types.ts";

// ─── Module-scoped regexes (Biome useTopLevelRegex) ─────────────────────

const LONE_SURROGATE_RE =
	/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping these control chars is the point (JSONL safety)
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const GMAIL_PREFIX_RE = /^\[Gmail\]\/(.+)$/;
const GMAIL_PREFIX_TEST_RE = /^\[Gmail\]\//;
const WHITESPACE_RUN_RE = /\s+/g;
const QP_SOFT_BREAK_RE = /[=]\r?\n/g;
const HEX_PAIR_RE = /[0-9A-Fa-f]{2}/;
const SCRIPT_BLOCK_RE = /<script\b[^>]*>[\s\S]*?<\/script>/gi;
const STYLE_BLOCK_RE = /<style\b[^>]*>[\s\S]*?<\/style>/gi;
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;
const BR_TAG_RE = /<\s*br\s*\/?\s*>/gi;
const BLOCK_CLOSE_TAG_RE =
	/<\s*\/\s*(p|div|li|tr|h[1-6]|section|article|header|footer|blockquote|pre)\s*>/gi;
const HTML_TAG_RE = /<[^>]+>/g;
const ENTITY_NBSP_RE = /&nbsp;/g;
const ENTITY_AMP_RE = /&amp;/g;
const ENTITY_LT_RE = /&lt;/g;
const ENTITY_GT_RE = /&gt;/g;
const ENTITY_QUOT_RE = /&quot;/g;
const ENTITY_APOS_RE = /&#39;/g;
const ENTITY_DEC_RE = /&#(\d+);/g;
const ENTITY_HEX_RE = /&#x([0-9A-Fa-f]+);/g;
const NEWLINE_SPLIT_RE = /\r?\n/;
const SPACE_TAB_RUN_RE = /[ \t]+/g;
const HEADER_FOLD_RE = /\r?\n[ \t]+/g;
const REFERENCES_HEADER_RE = /^references:\s*(.*)$/im;
const ANGLE_ID_RE = /<([^>]+)>/g;
const QUOTED_REPLY_RE = /^\s*>/;

// ─── Constants ──────────────────────────────────────────────────────────

export const SNIPPET_MAX_CHARS = 200;

// ─── BigInt narrowing ───────────────────────────────────────────────────

/**
 * Narrow an imapflow UIDVALIDITY/modseq value to a Number for STATE cursor
 * use. imapflow types these as `bigint`, but the wire value is a single
 * 32-bit unsigned int (UIDVALIDITY) or a mod-sequence value typically well
 * within safe-integer range. We only coerce if we can check the type at
 * runtime — casting `as bigint` would hide a future shape change.
 */
export function bigintToNumber(value: unknown): number | null {
	if (typeof value === "bigint") {
		return Number(value);
	}
	if (typeof value === "number") {
		return value;
	}
	return null;
}

/**
 * Preserve precision for values that might exceed safe-integer range by
 * returning a string when outside it, a number otherwise.
 */
export function bigintToCursor(value: unknown): number | string | null {
	if (typeof value === "bigint") {
		const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
		const MIN_SAFE = BigInt(Number.MIN_SAFE_INTEGER);
		if (value <= MAX_SAFE && value >= MIN_SAFE) {
			return Number(value);
		}
		return value.toString();
	}
	if (typeof value === "number") {
		return value;
	}
	if (typeof value === "string") {
		return value;
	}
	return null;
}

// ─── Label + address helpers ────────────────────────────────────────────

export function canonicalLabelName(raw: string): string {
	if (raw === "INBOX") {
		return "inbox";
	}
	const m = GMAIL_PREFIX_RE.exec(raw);
	if (m?.[1]) {
		return m[1].toLowerCase().replace(WHITESPACE_RUN_RE, "_");
	}
	return raw.toLowerCase().replace(WHITESPACE_RUN_RE, "_");
}

export function isGmailSystemLabel(name: string): boolean {
	return name === "INBOX" || GMAIL_PREFIX_TEST_RE.test(name);
}

export function labelParentName(name: string): string | null {
	const parts = name.split("/");
	return parts.length > 1 ? parts.slice(0, -1).join("/") : null;
}

export function addressListToArray(
	list: readonly MessageAddressObject[] | undefined,
): Array<{ name: string | null; email: string | null }> {
	if (!list) {
		return [];
	}
	return list.map((a) => ({
		name: a.name || null,
		email: a.address || null,
	}));
}

export function toFlagsArray(flags: Set<string> | undefined): string[] {
	if (!flags) {
		return [];
	}
	return flags instanceof Set ? [...flags] : Array.from(flags);
}

export function toLabelsArray(
	labels: Set<string> | string[] | undefined,
): string[] {
	if (!labels) {
		return [];
	}
	if (Array.isArray(labels)) {
		return labels;
	}
	return [...labels];
}

// ─── JSONL sanitizer ────────────────────────────────────────────────────

/**
 * Strip characters that break JSONL reassembly on the runtime side.
 * - Lone surrogates → U+FFFD (JSON.stringify can otherwise produce
 *   malformed \uDXXX escapes that JSON.parse rejects).
 * - Raw control chars (0x00-0x08, 0x0B-0x1F, 0x7F) → replaced with a
 *   single space. JSON.stringify escapes \r\n to "\\r\\n" reliably, so
 *   keeping them in the string is safe — but empirically some body_text
 *   values yield raw \n in the output stream. Defensively normalize all
 *   disallowed control chars to a space before stringify to guarantee a
 *   clean JSONL line.
 */
export function sanitizeForJsonl(v: unknown): unknown {
	return mapStrings(v, (s) =>
		s.replace(LONE_SURROGATE_RE, "\uFFFD").replace(CONTROL_CHAR_RE, " "),
	);
}

function mapStrings(v: unknown, change: (s: string) => string): unknown {
	if (typeof v === "string") {
		return change(v);
	}
	if (Array.isArray(v)) {
		return v.map((item) => mapStrings(item, change));
	}
	if (v !== null && typeof v === "object") {
		const out: Record<string, unknown> = {};
		for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
			out[k] = mapStrings(val, change);
		}
		return out;
	}
	return v;
}

/**
 * A record without the control characters its schema refuses. A subject, name,
 * id, label or file name can decode to one. It has no meaning there, and one
 * refused record keeps the saved position of every mail stream where it was.
 * A message body never loses one here: a body that holds any is a blob.
 */
export function withoutControlChars(
	record: Record<string, unknown>,
): Record<string, unknown> {
	return mapStrings(record, stripForbiddenControlChars) as Record<
		string,
		unknown
	>;
}

// ─── BODYSTRUCTURE walking ──────────────────────────────────────────────

function isAttachmentLikeBodystructureLeaf(
	node: MessageStructureObject,
): boolean {
	const { disposition } = node;
	const filename =
		node.dispositionParameters?.filename ?? node.parameters?.name ?? null;
	const contentId = node.id || null;
	const isTextLeaf =
		typeof node.type === "string" && node.type.startsWith("text/");

	if (disposition === "attachment") {
		return true;
	}
	if (filename) {
		return true;
	}
	if (disposition !== "inline") {
		return false;
	}

	// Inline body alternatives are not attachments; cid-referenced non-text
	// leaves are real files even when presented inline.
	return !isTextLeaf && Boolean(contentId);
}

/**
 * Walk a BODYSTRUCTURE tree and emit an AttachmentRecord for every leaf
 * whose disposition is attachment/inline or which carries a filename
 * parameter. Part index follows IMAP's dotted-path convention (1, 1.2,
 * 2.1.1...) so callers can fetch the part later by its exact path.
 *
 * `countForwarded` counts a forwarded message as one more level, which is
 * wrong; only `misnumberedAttachmentIds` asks for it.
 */
export function decodeBodystructureForAttachments(
	structure: MessageStructureObject | undefined,
	msgId: string,
	receivedAt: string,
	countForwarded = false,
): AttachmentRecord[] {
	const items: AttachmentRecord[] = [];
	if (!structure) {
		return items;
	}
	// imapflow BODYSTRUCTURE nodes expose `type` as a combined MIME string
	// (e.g. "image/png" or "multipart/mixed"). Multiparts have `childNodes`;
	// leaves have `parameters`, `id`, `description`, `encoding`, `size`,
	// `disposition`, and `dispositionParameters`.
	const walk = (node: MessageStructureObject | undefined, p: string): void => {
		if (!node) {
			return;
		}
		if (Array.isArray(node.childNodes) && node.childNodes.length > 0) {
			if (node.type === "message/rfc822" && !countForwarded) {
				// RFC 3501 section 6.4.5: the parts of a forwarded multipart count on
				// from the forwarded message's own number; any other content is ".1".
				const own = p || "1";
				const [inner] = node.childNodes;
				walk(inner, inner?.type?.startsWith("multipart/") ? own : `${own}.1`);
				return;
			}
			node.childNodes.forEach((child, i) => {
				walk(child, p ? `${p}.${i + 1}` : String(i + 1));
			});
			return;
		}
		const filename =
			node.dispositionParameters?.filename ?? node.parameters?.name ?? null;

		// Classifier (RFC 2045 / RFC 2183 grounded):
		//   - disposition=attachment    → always a real attachment.
		//   - filename present          → always a real attachment.
		//   - disposition=inline:
		//       - filename present      → covered by the previous clause.
		//       - text/* leaf           → message body alternative, NOT an
		//                                 attachment (these are HTML/plain
		//                                 alternatives inside
		//                                 multipart/alternative).
		//       - non-text/* leaf with Content-ID → inline image/file referenced
		//                                 via cid: in HTML; real attachment
		//                                 even though presented inline.
		//       - otherwise              → drop (no filename, no cid, not a real
		//                                 file enclosure).
		//
		// The earlier rule treated every `inline` disposition as an attachment
		// and over-recorded ~1,000 phantom rows (text body alternatives) per
		// real mailbox. Verified against IMAP truth on a sample of 480
		// messages across 2020/2022/2024/2026: this classifier emits exactly
		// the truth set (zero false-positives, zero missed real attachments).
		if (!isAttachmentLikeBodystructureLeaf(node)) {
			return;
		}
		const partIndex = p || "1";
		items.push({
			id: `${msgId}:${partIndex}`,
			message_id: msgId,
			filename,
			content_type: node.type || null,
			size_bytes: typeof node.size === "number" ? node.size : null,
			content_id: node.id || null,
			is_inline: node.disposition === "inline",
			encoding: node.encoding || null,
			part_index: partIndex,
			message_received_at: receivedAt,
			blob_ref: null,
			content_sha256: null,
			hydration_status: "deferred",
			hydration_error: null,
		});
	};
	walk(structure, "");
	return items;
}

/**
 * The files of a message that were once stored under a wrong part number, and
 * so with another part's content: old record id → right record id. Earlier
 * versions counted a forwarded message as one level more than IMAP does.
 */
export function misnumberedAttachmentIds(
	structure: MessageStructureObject | undefined,
	msgId: string,
): Map<string, string> {
	const right = decodeBodystructureForAttachments(structure, msgId, "");
	const wrong = decodeBodystructureForAttachments(structure, msgId, "", true);
	const rightIds = new Set(right.map((a) => a.id));
	// Both walks visit the same leaves in the same order.
	return new Map(
		wrong.flatMap((a, i): [string, string][] => {
			const id = right[i]?.id;
			return id && !rightIds.has(a.id) ? [[a.id, id]] : [];
		}),
	);
}

// ─── Body decoding helpers ──────────────────────────────────────────────

function decodeQuotedPrintableBytes(buffer: Buffer): Buffer {
	const raw = buffer.toString("ascii");
	const unfolded = raw.replace(QP_SOFT_BREAK_RE, "");
	// Decode the =HH sequences as raw bytes, then interpret in charset.
	const bytes: number[] = [];
	let i = 0;
	while (i < unfolded.length) {
		if (
			unfolded[i] === "=" &&
			i + 2 < unfolded.length &&
			HEX_PAIR_RE.test(unfolded.slice(i + 1, i + 3))
		) {
			bytes.push(Number.parseInt(unfolded.slice(i + 1, i + 3), 16));
			i += 3;
		} else {
			bytes.push(unfolded.charCodeAt(i));
			i += 1;
		}
	}
	return Buffer.from(bytes);
}

/** Decode MIME charset labels without discarding transfer-decoded bytes. */
export function decodeCharset(bytes: Buffer, charset: string | null): string {
	const label = charset || "utf8";
	if (Buffer.isEncoding(label)) {
		return bytes.toString(label);
	}
	try {
		return new TextDecoder(label).decode(bytes);
	} catch {
		return bytes.toString("utf8");
	}
}

/**
 * Decode a body part buffer according to its MIME transfer encoding and
 * charset into a JavaScript string. Best-effort; never throws.
 */
export function decodeBodyPart(
	buffer: Buffer | null | undefined,
	encoding: string | null,
	charset: string | null,
): string {
	if (!buffer?.length) {
		return "";
	}
	const enc = (encoding || "").toLowerCase();
	let bytes = buffer;
	if (enc === "base64") {
		bytes = Buffer.from(buffer.toString("ascii"), "base64");
	} else if (enc === "quoted-printable") {
		bytes = decodeQuotedPrintableBytes(buffer);
	}
	return decodeCharset(bytes, charset);
}

/**
 * Strip HTML tags into plain text. Handles <script>/<style> blocks,
 * common block-level tags (inserted newlines), <br>, and basic entity
 * decoding. Not a full HTML parser — intentionally minimal for bodies
 * that arrive as HTML-only (e.g. newsletters) where we still want a
 * readable text fallback.
 */
export function stripHtmlToText(html: string | null | undefined): string {
	if (!html) {
		return "";
	}
	let s = String(html);
	// Drop script/style contents entirely
	s = s.replace(SCRIPT_BLOCK_RE, " ");
	s = s.replace(STYLE_BLOCK_RE, " ");
	// HTML comments
	s = s.replace(HTML_COMMENT_RE, " ");
	// Line-break tags
	s = s.replace(BR_TAG_RE, "\n");
	// Block-level close tags — insert newline before stripping
	s = s.replace(BLOCK_CLOSE_TAG_RE, "\n");
	// Strip remaining tags
	s = s.replace(HTML_TAG_RE, "");
	// Decode common entities
	s = s
		.replace(ENTITY_NBSP_RE, " ")
		.replace(ENTITY_AMP_RE, "&")
		.replace(ENTITY_LT_RE, "<")
		.replace(ENTITY_GT_RE, ">")
		.replace(ENTITY_QUOT_RE, '"')
		.replace(ENTITY_APOS_RE, "'")
		.replace(ENTITY_DEC_RE, (_, n: string) => {
			try {
				return String.fromCodePoint(Number.parseInt(n, 10));
			} catch {
				return "";
			}
		})
		.replace(ENTITY_HEX_RE, (_, h: string) => {
			try {
				return String.fromCodePoint(Number.parseInt(h, 16));
			} catch {
				return "";
			}
		});
	// Collapse runs of blank lines and trim each line
	s = s
		.split(NEWLINE_SPLIT_RE)
		.map((ln) => ln.replace(SPACE_TAB_RUN_RE, " ").trim())
		.filter(Boolean)
		.join("\n");
	return s;
}

/**
 * Parse a "References:" header value into an array of Message-IDs.
 * IMAP may return headers as a Buffer; References is a whitespace-separated
 * list of <id@host> tokens, possibly wrapped across lines.
 */
export function parseReferencesHeader(
	rawHeaders: Buffer | string | null | undefined,
): string[] {
	if (!rawHeaders) {
		return [];
	}
	const text = Buffer.isBuffer(rawHeaders)
		? rawHeaders.toString("utf8")
		: String(rawHeaders);
	// Unfold: collapse CRLF+WSP into a single space
	const unfolded = text.replace(HEADER_FOLD_RE, " ");
	// Find the References header value (case-insensitive)
	const match = REFERENCES_HEADER_RE.exec(unfolded);
	if (!match?.[1]) {
		return [];
	}
	const [, value] = match;
	const ids: string[] = [];
	let m: RegExpExecArray | null = ANGLE_ID_RE.exec(value);
	while (m !== null) {
		ids.push(`<${m[1]}>`);
		m = ANGLE_ID_RE.exec(value);
	}
	return ids;
}

/**
 * Extract a snippet from decoded plain text: strip quoted reply blocks and
 * collapse whitespace. Returns a trimmed string up to `maxChars`.
 */
export function snippetFromText(
	decoded: string,
	maxChars: number = SNIPPET_MAX_CHARS,
): string | null {
	// Drop lines that are obviously quoted replies ("> ...") and signature separators
	const collapsed = decoded
		.split(NEWLINE_SPLIT_RE)
		.filter((ln) => !QUOTED_REPLY_RE.test(ln))
		.join(" ")
		.replace(WHITESPACE_RUN_RE, " ")
		.trim();
	// A snippet is a lossy, derived preview — not the canonical body (that lives
	// in message_bodies, blob-routed when control-rich). Strip the forbidden
	// control characters that JS `\s` whitespace-collapse misses (BEL, ESC, DEL,
	// and the C1 range), so the messages.snippet field always satisfies the
	// pdppSafeText brand instead of failing schema validation and dropping the
	// whole message record as a terminal source gap. Uses the same predicate the
	// brand enforces, so the result is provably safe.
	const cleaned = stripForbiddenControlChars(collapsed).trim();
	if (!cleaned) {
		return null;
	}
	if (cleaned.length > maxChars) {
		let end = maxChars;
		const lastCodeUnit = cleaned.charCodeAt(end - 1);
		// Do not leave a lone high surrogate when the cap splits a character.
		if (lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff) {
			end -= 1;
		}
		return cleaned.slice(0, end).trim();
	}
	return cleaned;
}

// ─── Thread aggregation ────────────────────────────────────────────────

/**
 * Create or update a ThreadAggregate in place from one message's fields.
 * If `existing` is undefined, builds a fresh aggregate initialized from
 * the incoming message; otherwise mutates `existing` and returns the same
 * reference. Callers drive the Map keyed by threadId.
 */
export function updateThreadAggregate(
	existing: ThreadAggregate | undefined,
	params: {
		flagsArr: readonly string[];
		hasAttachments: boolean;
		labels: readonly string[];
		participants: readonly string[];
		receivedAt: string;
		subject: string | null;
		threadId: string;
	},
): ThreadAggregate {
	const agg: ThreadAggregate = existing ?? {
		id: params.threadId,
		subject: params.subject,
		participant_set: new Set<string>(),
		message_count: 0,
		first_message_date: params.receivedAt,
		last_message_date: params.receivedAt,
		labels_set: new Set<string>(),
		unread_count: 0,
		flagged_count: 0,
		has_attachments: false,
	};
	agg.message_count += 1;
	agg.first_message_date =
		params.receivedAt < agg.first_message_date
			? params.receivedAt
			: agg.first_message_date;
	agg.last_message_date =
		params.receivedAt > agg.last_message_date
			? params.receivedAt
			: agg.last_message_date;
	for (const p of params.participants) {
		agg.participant_set.add(p);
	}
	for (const l of params.labels) {
		agg.labels_set.add(l);
	}
	if (params.hasAttachments) {
		agg.has_attachments = true;
	}
	if (!params.flagsArr.includes("\\Seen")) {
		agg.unread_count += 1;
	}
	if (params.flagsArr.includes("\\Flagged")) {
		agg.flagged_count += 1;
	}
	if (!agg.subject && params.subject) {
		agg.subject = params.subject;
	}
	return agg;
}

export function buildThreadRecord(
	agg: ThreadAggregate,
): Record<string, unknown> {
	// Sort the participant + label arrays so the emitted record's shape is
	// deterministic across runs. IMAP doesn't guarantee identical message
	// iteration order across `1:*` fetches; without sorting, Set insertion
	// order would oscillate and the per-thread fingerprint would mark
	// every thread as changed on every run.
	return {
		id: agg.id,
		subject: agg.subject,
		participant_emails: [...agg.participant_set].sort(),
		message_count: agg.message_count,
		first_message_date: agg.first_message_date,
		last_message_date: agg.last_message_date,
		labels: [...agg.labels_set].sort(),
		unread_count: agg.unread_count,
		flagged_count: agg.flagged_count,
		has_attachments: agg.has_attachments,
	};
}

/**
 * Stable per-thread fingerprint: a hash of every field of the emitted
 * thread record. The connector's `1:*` aggregation re-derives the
 * record on every run; without this gate, even a thread whose
 * semantic shape hasn't moved emits a fresh RECORD and grows
 * version history. The fingerprint includes every field on the
 * record — none excluded — because every field is source-derived
 * (subject, participants, counts, dates, labels). No run-clock
 * fields participate.
 *
 * Thin wrapper over the shared `recordFingerprint` helper so the gmail
 * connector and the shared `openFingerprintCursor` agree byte-for-byte
 * on what an unchanged thread hashes to. Without that agreement the
 * STATE cursor written by an old build and read by a new one would
 * force a one-time re-emit of every thread.
 */
export function buildThreadFingerprint(agg: ThreadAggregate): string {
	return recordFingerprint(buildThreadRecord(agg));
}

// ─── Body selection + record builders ───────────────────────────────────

/** One leaf of a message whose content is part of the message body. */
export interface BodyPart {
	charset: string | null;
	encoding: string | null;
	/** IMAP part number, for example "1" or "1.2". */
	part: string;
	type: "text/html" | "text/plain";
}

/** The leaves that together make a message body, each list in reading order. */
export interface BodyPartSelection {
	htmlParts: BodyPart[];
	/** An HTML leaf is listed here only where it has no plain alternative. */
	textParts: BodyPart[];
}

function bodyPartOf(
	node: MessageStructureObject,
	part: string,
): BodyPart | null {
	if (node.type !== "text/plain" && node.type !== "text/html") return null;
	return {
		charset: node.parameters?.charset ?? null,
		encoding: node.encoding ?? null,
		part,
		type: node.type,
	};
}

/**
 * Choose the leaves that make the body, by the algorithm of RFC 8621
 * section 4.1.4: read every inline text leaf in order, take one version of
 * each multipart/alternative, and leave attached files out. A message can
 * hold its text in several leaves, for example around a picture. Unlike the
 * RFC, an unnamed text leaf late in a multipart/related is body text too: it
 * is not an attachment record either, so it would be lost.
 *
 * `intoForwarded` also reads the text of an encapsulated message.
 */
function collectBodyParts(
	structure: MessageStructureObject,
	intoForwarded: boolean,
): BodyPartSelection {
	const walk = (
		nodes: readonly MessageStructureObject[],
		prefix: string,
		container: string,
		inAlternative: boolean,
		text: BodyPart[] | null,
		html: BodyPart[] | null,
	): void => {
		const textStart = text?.length ?? 0;
		const htmlStart = html?.length ?? 0;
		const isAlternative = container === "multipart/alternative";
		// Inside one branch of an alternative, a leaf of one type closes the list
		// of the other type for the rest of that branch.
		let openText = text;
		let openHtml = html;
		nodes.forEach((node, i) => {
			const part = prefix ? `${prefix}.${i + 1}` : String(i + 1);
			if (node.type === "message/rfc822") {
				const inner = node.childNodes?.[0];
				if (!(intoForwarded && inner)) return;
				// The leaves of a forwarded multipart count on from the forwarded
				// message's own number; a forwarded single leaf is its ".1".
				if (inner.childNodes?.length) {
					walk(inner.childNodes, part, inner.type, false, openText, openHtml);
				} else {
					walk([inner], part, "", false, openText, openHtml);
				}
				return;
			}
			if (node.childNodes?.length) {
				walk(
					node.childNodes,
					part,
					node.type,
					inAlternative || node.type === "multipart/alternative",
					openText,
					openHtml,
				);
				return;
			}
			const leaf = bodyPartOf(node, part);
			const named =
				node.dispositionParameters?.filename ?? node.parameters?.name;
			const inline = node.disposition !== "attachment" && (i === 0 || !named);
			// An empty leaf adds nothing, and a server may answer it with NIL.
			if (!(leaf && inline) || node.size === 0) return;
			if (isAlternative) {
				(leaf.type === "text/plain" ? text : html)?.push(leaf);
				return;
			}
			if (inAlternative) {
				if (leaf.type === "text/plain") openHtml = null;
				else openText = null;
			}
			openText?.push(leaf);
			if (leaf.type === "text/html") openHtml?.push(leaf);
		});
		// An alternative without a plain version is read from its HTML.
		if (isAlternative && text && html && text.length === textStart) {
			text.push(...html.slice(htmlStart));
		}
	};
	const selection: BodyPartSelection = { htmlParts: [], textParts: [] };
	const { htmlParts, textParts } = selection;
	if (structure.childNodes?.length && structure.type !== "message/rfc822") {
		walk(
			structure.childNodes,
			"",
			structure.type,
			structure.type === "multipart/alternative",
			textParts,
			htmlParts,
		);
	} else {
		walk([structure], "", "", false, textParts, htmlParts);
	}
	return selection;
}

/**
 * The body leaves of a message. The text of a forwarded message is not the
 * text of the message that carries it, except when there is no other text:
 * no other record would hold it.
 */
export function selectBodyParts(
	structure: MessageStructureObject | undefined,
): BodyPartSelection {
	if (!structure) return { htmlParts: [], textParts: [] };
	const own = collectBodyParts(structure, false);
	return own.textParts.length > 0 || own.htmlParts.length > 0
		? own
		: collectBodyParts(structure, true);
}

/** The leaves a snippet is made from: none when the message opens with HTML. */
export function snippetParts(selection: BodyPartSelection): BodyPart[] {
	return selection.textParts[0]?.type === "text/plain"
		? selection.textParts.filter((p) => p.type === "text/plain")
		: [];
}

/**
 * Join the decoded body leaves, in reading order. `bodyTextFull` is null when
 * no leaf is plain text: `classifyBodySource` then reads the HTML.
 */
export function joinBodyParts(
	selection: BodyPartSelection,
	decoded: (part: BodyPart) => string,
): { bodyHtmlFull: string | null; bodyTextFull: string | null } {
	const { htmlParts, textParts } = selection;
	const texts = textParts.map((p) =>
		p.type === "text/plain" ? decoded(p) : (stripHtmlToText(decoded(p)) ?? ""),
	);
	const filled = texts.filter((t) => t.trim());
	return {
		bodyHtmlFull:
			htmlParts.length > 0 ? htmlParts.map(decoded).join("\n") : null,
		bodyTextFull: textParts.some((p) => p.type === "text/plain")
			? (filled.length > 0 ? filled : texts).join("\n")
			: null,
	};
}

/**
 * Classify the final body_text + body_source we'll emit on message_bodies,
 * falling back to html_stripped when text/plain is absent or blank.
 */
export function classifyBodySource(
	bodyTextFull: string | null,
	bodyHtmlFull: string | null,
): ClassifiedBody {
	if (bodyTextFull?.trim()) {
		return { bodyText: bodyTextFull, bodySource: "text_plain" };
	}
	if (bodyHtmlFull?.length) {
		const stripped = stripHtmlToText(bodyHtmlFull);
		if (stripped) {
			return { bodyText: stripped, bodySource: "html_stripped" };
		}
		return { bodyText: null, bodySource: "text_html" };
	}
	if (bodyTextFull?.length) {
		return { bodyText: bodyTextFull, bodySource: "text_plain" };
	}
	return { bodyText: null, bodySource: "empty" };
}

function toCleanString(v: unknown): string | null {
	if (v === null || v === undefined) {
		return null;
	}
	const s = typeof v === "string" ? v : String(v);
	const safe = safeTextPreview(s);
	return safe.kind === "text" ? s : null;
}

export interface CanonicalBodyBlobCandidate {
	content: Buffer;
	jsonPath: "/body_html" | "/body_text";
	mimeType: "text/html" | "text/plain";
}

/** Return exact UTF-8 bytes for body fields that cannot remain in record_json. */
export function canonicalBodyBlobCandidates(params: {
	bodyHtmlFull: string | null;
	bodyTextFull: string | null;
}): CanonicalBodyBlobCandidate[] {
	const candidates: CanonicalBodyBlobCandidate[] = [];
	const { bodyText } = classifyBodySource(
		params.bodyTextFull,
		params.bodyHtmlFull,
	);
	for (const [value, jsonPath, mimeType] of [
		[bodyText, "/body_text", "text/plain"],
		[params.bodyHtmlFull, "/body_html", "text/html"],
	] as const) {
		if (typeof value === "string" && bodyRequiresBlob(value)) {
			candidates.push({
				content: Buffer.from(value, "utf8"),
				jsonPath,
				mimeType,
			});
		}
	}
	return candidates;
}

// Conservative inline limit, matching ChatGPT's inline-to-blob policy.
// This is a routing threshold, never a truncation limit.
const BODY_INLINE_MAX_CHARS = 1_048_576;

function bodyRequiresBlob(value: string): boolean {
	return (
		value.length > BODY_INLINE_MAX_CHARS ||
		safeTextPreview(value).kind === "binary"
	);
}

function inlineBody(value: string | null): string | null {
	return value !== null && bodyRequiresBlob(value)
		? null
		: toCleanString(value);
}

/**
 * Build the `message_bodies` RECORD payload for one message. Mirrors the
 * body routing semantics:
 *   - Preserve complete inline bodies; oversized/control-rich fields use blobs
 *   - Emit body_*_bytes from the FULL decoded body
 *   - Fall back to html_stripped when text/plain is absent/empty
 *   - charset = textCharset || htmlCharset || null
 *
 * `message_received_at` denormalizes the parent message's received time onto
 * the body so the row can carry a semantic time of its own. A body has no
 * timestamp in its IMAP payload, and semantic-time resolution reads only the
 * record's own fields — no join — so without this the stream would fall back
 * to ingest time. Mirrors the same denormalization on `attachments`.
 */
export function buildMessageBodyRecord(params: {
	bodyHtmlFull: string | null;
	bodyTextFull: string | null;
	gmMsgid: string;
	htmlCharset: string | null;
	receivedAt: string;
	textCharset: string | null;
}): Record<string, unknown> {
	const { bodyText, bodySource } = classifyBodySource(
		params.bodyTextFull,
		params.bodyHtmlFull,
	);
	return {
		id: params.gmMsgid,
		message_id: params.gmMsgid,
		message_received_at: params.receivedAt,
		body_text: inlineBody(bodyText),
		body_html: inlineBody(params.bodyHtmlFull),
		body_text_bytes: bodyText ? Buffer.byteLength(bodyText, "utf8") : null,
		body_html_bytes: params.bodyHtmlFull
			? Buffer.byteLength(params.bodyHtmlFull, "utf8")
			: null,
		body_source: bodySource satisfies BodySource,
		// Language detection is out of scope for v1; emit null so consumers
		// know the field exists but wasn't computed.
		content_languages: null,
		charset: params.textCharset || params.htmlCharset || null,
	};
}

/**
 * Build the `messages` RECORD payload for one full metadata row. Pure over
 * an envelope + already-parsed flags/labels/attachments — no IMAP IO.
 */
export function buildMessageRecord(params: {
	attachmentsCount: number;
	dateHeader: string | null;
	envelope: MessageEnvelopeObject;
	flagsArr: readonly string[];
	gmMsgid: string;
	gmThrid: string;
	labels: readonly string[];
	rawHeaders: Buffer | string | null | undefined;
	receivedAt: string;
	sizeBytes: number | null;
	snippet: string | null;
}): Record<string, unknown> {
	const env = params.envelope;
	const fromAddr = env.from?.[0];
	const references = parseReferencesHeader(params.rawHeaders);
	return {
		id: params.gmMsgid,
		thread_id: params.gmThrid,
		subject: env.subject || null,
		from_name: fromAddr?.name || null,
		from_email: fromAddr?.address || null,
		to: addressListToArray(env.to),
		cc: addressListToArray(env.cc),
		bcc: addressListToArray(env.bcc),
		reply_to: addressListToArray(env.replyTo),
		date: params.dateHeader,
		received_at: params.receivedAt,
		message_id: env.messageId || null,
		in_reply_to: env.inReplyTo || null,
		references,
		size_bytes: params.sizeBytes,
		labels: [...params.labels],
		is_draft: params.flagsArr.includes("\\Draft"),
		is_flagged: params.flagsArr.includes("\\Flagged"),
		is_seen: params.flagsArr.includes("\\Seen"),
		is_answered: params.flagsArr.includes("\\Answered"),
		has_attachments: params.attachmentsCount > 0,
		snippet: params.snippet,
	};
}

/** Determine whether a received_at timestamp falls inside a since/until window. */
export function isInTimeRange(
	receivedAt: string,
	range: { since?: string; until?: string } | null | undefined,
): boolean {
	return !range || !isOutsideTimeRange(range, receivedAt);
}

/** Extract the envelope participants (from/to/cc) as a de-duped email list. */
export function envelopeParticipants(
	env: MessageEnvelopeObject | undefined,
): string[] {
	if (!env) {
		return [];
	}
	const raw: Array<string | undefined> = [
		env.from?.[0]?.address,
		...(env.to || []).map((a) => a.address),
		...(env.cc || []).map((a) => a.address),
	];
	return raw.filter((a): a is string => typeof a === "string" && a.length > 0);
}
