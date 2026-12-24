// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash, type Hash } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import {
	hasZipLocalFileSignature,
	readZipEntries,
	readZipEntriesFromFile,
	type ZipEntry,
	ZipPolicyViolationError,
	type ZipReadPolicy,
	zipBasename,
} from "../../packages/polyfill-connectors/src/bounded-zip-archive.ts";

const GIB = 1024 * 1024 * 1024;

// maxEntryUncompressedBytes is the decompression-bomb gate — it bounds how
// much any ONE zip entry can inflate to, regardless of its declared size
// (see bounded-zip-archive.ts). It is NOT the same concern as "how large can
// a legitimate archive be": a single WhatsApp media attachment (photo,
// video, voice note) is never legitimately more than a few GiB, so this stays
// a real per-entry ratio guard.
//
// maxTotalUncompressedBytes is a SEPARATE, much larger ceiling on the sum
// across the whole archive — a real "export chat with media" covering years
// of history can legitimately contain many GiB of attachments. Conflating
// this with the per-entry bomb cap (as a single 1 GiB constant previously
// did) meant a real multi-GB export with ordinary-sized individual photos/
// videos was rejected outright, even though no single entry was suspicious.
// Configurable via WHATSAPP_MAX_ARCHIVE_BYTES so an operator can raise it for
// their deployment without a code change; defaults to a generous but bounded
// 20 GiB.
function resolveMaxTotalUncompressedBytes(): number {
	const raw = process.env.WHATSAPP_MAX_ARCHIVE_BYTES;
	const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
	return Number.isFinite(parsed) && parsed > 0 ? parsed : 20 * GIB;
}

function whatsappZipPolicy(): ZipReadPolicy {
	return {
		maxEntries: 20_000,
		maxEntryUncompressedBytes: 2 * GIB,
		maxTotalUncompressedBytes: resolveMaxTotalUncompressedBytes(),
	};
}

// The chat .txt entry itself is decoded line by line in chunks (see
// streamWhatsAppChatLinesFromBytes), so its size is not a gate: a chat over
// the former 200 MiB text cap imports like any other. The only remaining
// size bounds are the zip safety policy above (per-entry / total inflated
// bytes), which already surface as a named WhatsAppZipPolicyRejection skip
// rather than a silent gap. WHATSAPP_CHAT_TEXT_CHUNK_BYTES only sets the
// decode chunk size (same override pattern as WHATSAPP_MAX_ARCHIVE_BYTES);
// tests lower it so a small fixture spans many chunks, including a line and
// a multi-byte character split across a chunk boundary.
function resolveChatTextChunkBytes(): number {
	const raw = process.env.WHATSAPP_CHAT_TEXT_CHUNK_BYTES;
	const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
	return Number.isFinite(parsed) && parsed > 0 ? parsed : 1024 * 1024;
}

// Chat text is streamed line by line, but a genuinely large plain .txt
// upload (not zip-bounded at all) or a
// pathologically message-dense chat.txt can still build an unboundedly
// large parsed message ARRAY -- the parse RESULT, not raw text, and a
// completely separate memory cost. ~500 bytes/message measured for a
// realistic ParsedWhatsAppMessage object; 2,000,000 messages caps that
// array's overhead at roughly 1 GiB, comfortably below a default Node heap
// (~4.3 GiB) even alongside other server load, while remaining far beyond
// any real conversation (2M messages is 100+ years at 50 messages/day).
// Enforced as a real, catchable rejection DURING accumulation (see
// WhatsAppChatLineAccumulator.pushLine) rather than discovered only after
// the array has already grown past a safe size -- the whole point is to
// turn an uncontrolled V8 heap-OOM (which aborts the process, bypassing
// try/catch) into a normal thrown error the existing validation/collection
// error paths already handle. Configurable via WHATSAPP_MAX_MESSAGE_COUNT
// (same override pattern as WHATSAPP_MAX_ARCHIVE_BYTES above) so tests can
// exercise the real rejection path without writing millions of lines.
function resolveMaxMessageCount(): number {
	const raw = process.env.WHATSAPP_MAX_MESSAGE_COUNT;
	const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
	return Number.isFinite(parsed) && parsed > 0 ? parsed : 2_000_000;
}

/**
 * Thrown by WhatsAppChatLineAccumulator.pushLine once the message-count
 * policy is exceeded -- a real, catchable JS exception, not a crash. Mirrors
 * WhatsAppZipPolicyRejection's role: distinguishes "this is a real (or
 * plausibly real) export that tripped a resource policy" from "this isn't a
 * recognizable export at all," so callers report it as too_large, not
 * unsupported.
 */
export class WhatsAppMessageLimitExceededError extends Error {
	constructor(messageCount: number, maxMessageCount: number) {
		super(
			`WhatsApp export exceeds the maximum supported message count (${messageCount} > ${maxMessageCount})`,
		);
		this.name = "WhatsAppMessageLimitExceededError";
	}
}

export interface ParsedWhatsAppMessage {
	/** `null` for a line WhatsApp wrote itself ("Bob added Carl"). */
	author: string | null;
	content: string;
	has_attachment?: boolean;
	id: string;
	sent_at: string;
}

/**
 * A media attachment's bytes are read LAZILY via `data()`, never eagerly
 * materialized into this object. A "with media" export can legitimately
 * contain many GiB of attachments; holding every attachment's inflated bytes
 * in one array simultaneously (the previous shape: `{ bytes: Buffer }`)
 * meant total attachment memory scaled with archive size even though only
 * one attachment is ever being uploaded at a time. Callers must call
 * `data()` at most once and let the bytes go out of scope (e.g. immediately
 * after handing them to the blob uploader) before moving to the next
 * attachment.
 */
export interface ParsedWhatsAppAttachment {
	data: () => Buffer;
	filename: string;
}

/**
 * Aggregate-only summary of a chat export: everything validation.ts and
 * index.ts's chat-identity resolution need to know WITHOUT holding every
 * message in memory at once. Produced by a single streaming pass
 * (scanWhatsAppChatIdentity) that maintains only bounded running state
 * (a Set of participant names, min/max timestamps, a few counters, and a
 * fixed-size reservoir sample of message fingerprints for
 * openChatIdentityCursor's overlap check) — never an array sized by
 * message count. Emitting actual message RECORDS is a SEPARATE streaming
 * pass (streamWhatsAppChatMessages) driven only after this summary's
 * chatId has been resolved through the persisted reconciliation cursor.
 */
export interface WhatsAppChatSummary {
	attachmentMessageCount: number;
	/** Provisional chatId, derived directly from identityKey with no salt —
	 *  the caller (index.ts) MUST resolve this through its persisted
	 *  reconciliation-alias cursor (index.ts's openChatIdentityCursor) before
	 *  treating it as final and driving streamWhatsAppChatMessages with it. */
	chatId: string;
	/** `null` when the file never shows it: its dates cannot be read. */
	dateOrder: DateOrder | null;
	firstSentAt: string | null;
	/** Best-effort reconciliation lookup key — see deriveChatIdentityKey. */
	identityKey: string;
	lastSentAt: string | null;
	messageCount: number;
	/** Every fingerprint of this file the caller already knew, then a fixed-size
	 *  UNIFORM RANDOM sample of all of them (reservoir sampling, not
	 *  fixed-stride) — see scanWhatsAppChatIdentity's doc comment for why
	 *  stride sampling was replaced. */
	messageFingerprintSample: string[];
	/** Order-sensitive digest of all parsed messages, not of the random sample. */
	transcriptDigest: string;
	participants: string[];
	title: string;
}

// WhatsApp export line formats:
//   iOS: [M/D/YY, H:MM:SS AM] Author: Message
//   iOS: [YYYY-MM-DD, HH:MM:SS] Author: Message
//   Android: M/D/YY, H:MM - Author: Message
//   Android: DD/MM/YYYY, HH:MM - Author: Message
//   Android: D/M/YY, H:MM p. m. - Author: Message
// iOS puts an invisible left-to-right mark before the bracket of some lines.
// A line WhatsApp wrote itself ("Bob added Carl") has no author.
const HEAD_RE =
	/^[\s\u200e\u200f]*(\[)?(\d{1,4}[/\-.]\d{1,2}[/\-.]\d{1,4}),?\s+(\d{1,2}:\d{2}(?::\d{2})?(?:\s?[ap](?:m|\.\s?m\.))?)(\])?(\s*[-–]?\s*)(.*)$/is;
const SPACED_DASH_RE = /^\s+[-–]\s+$/;
const AUTHORED_RE = /^([^:]+?):\s?(.*)$/s;
const QUOTE_RE = /["“”„«»]/g;
const ENDS_QUOTED_RE = /["“”„«»]\W*$/;
// How version 0.2.40 read a line. Stored message ids were made from that
// reading, so it stays the rule that names a message. Never "improve" it.
const NAMING_RE =
	/^\s*(?:\[)?(\d{1,4}[/\-.]\d{1,2}[/\-.]\d{1,4}),?\s+(\d{1,2}:\d{2}(?::\d{2})?(?:\s?[APap][Mm])?)(?:\])?\s*[-–]?\s*([^:]+?):\s?(.*)$/;
export const WHATSAPP_ATTACHMENT_RE =
	/<attached: |\(file attached\)|<Media omitted>|image omitted|video omitted|audio omitted|document omitted/i;
// The two shapes that name an attached file. The words around the name are in
// the phone's language, so only the shape is read:
//   Android: IMG-1.jpg (file attached)     iOS: <attached: 1-PHOTO.jpg>
const ANDROID_ATTACHMENT_NAME_RE = /^[\u200e\u200f]*(.+) \([^()\n]+\)(?:\n|$)/;
const IOS_ATTACHMENT_NAME_RE = /<[^<>:\n]+: ([^<>\n]+)>/;
const TXT_EXT_RE = /\.txt$/i;
export const ZIP_EXT_RE = /\.zip$/i;
const WHATSAPP_TITLE_PREFIX_RE = /^WhatsApp Chat - /;
const WHATSAPP_LINE_SPLIT_RE = /\r?\n/;
const WHATSAPP_EXPORT_PROBE_RE =
	/\d{1,4}[/\-.]\d{1,2}[/\-.]\d{1,4}.*(?:-|]).*?:/;
const DATE_RE = /^(\d+)([/\-.])(\d+)\2(\d+)$/;
const basename = zipBasename;
const WHATSAPP_TIME_RE =
	/^(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*([ap])\.?\s?m\.?)?$/i;

// WhatsApp .txt/.zip exports carry NO native, durable chat identifier at
// all — not in the file format, not in the filename (which the OS/WhatsApp
// itself mutate on re-export: "(1)" suffixes, date suffixes, to avoid
// overwriting). Every available signal is imperfect:
//   - filename: changes on every re-export, so it cannot be the id itself.
//   - participant set: the most stable content signal across re-exports of
//     THE SAME chat (date-range/history differences don't change who's in
//     it), but it is NOT a unique key — two different group chats can
//     legitimately share an identical member list (e.g. a group is left and
//     an unrelated new group is created with the same people), membership
//     can change over the chat's life (an export spanning a membership
//     change may show different participant sets for different date
//     windows of the SAME chat), and a export bounded to a narrower date
//     range than the full chat history could in principle omit a
//     participant who only spoke outside that window (WhatsApp's own export
//     is not known to truncate by date, but this module does not assume
//     that as a hard guarantee).
//
// Given no fact in the file is a defensible unique key, this module does
// NOT claim one. It derives a best-effort IDENTITY KEY (this function) from
// the strongest available signal (sorted participant set) -- but this key
// is a LOOKUP key, not the final chatId, and it is NOT assumed unique: two
// distinct chats can share an identical participant list. Resolving it to
// an actual chatId, and detecting (rather than silently merging) that
// same-participants-different-chat case, is index.ts's job -- see its
// chatIdentityCursor / openChatIdentityCursor doc comment for the full
// alias + content-overlap design. This module only guarantees: the SAME
// identityKey for the SAME participant set, deterministically, across any
// number of parses -- nothing about uniqueness. `deriveChatIdentityKey` is
// exported so index.ts's reconciliation layer and tests can reason about it
// directly.
const CHAT_ID_HASH_LENGTH = 16;
const MESSAGE_ID_HASH_LENGTH = 16;

/**
 * Best-effort identity LOOKUP key — NOT a claimed unique id (see the
 * module-level comment above). Two distinct chats with identical
 * participant sets produce the SAME identityKey; that is expected and
 * handled by index.ts's alias-based reconciliation cursor, which uses
 * message CONTENT overlap (not this key alone) to decide whether two
 * exports sharing a key are the same chat (reuse) or genuinely distinct
 * chats (kept separate, surfaced as ambiguous) — see
 * openChatIdentityCursor's doc comment for the full design. This function
 * only guarantees the key itself is deterministic for a given participant
 * set; it makes no uniqueness claim and must not be used as if it did.
 */
export function deriveChatIdentityKey(participants: readonly string[]): string {
	const key = [...participants].sort().join("");
	return createHash("sha256")
		.update(key)
		.digest("hex")
		.slice(0, CHAT_ID_HASH_LENGTH);
}

/** Mint a fresh chatId for an identity key seen for the first time. Never
 *  called directly by parseWhatsAppChatFile — see index.ts's reconciliation
 *  cursor, which looks up an existing mapping before minting a new one. */
export function mintChatId(identityKey: string, salt: string): string {
	return createHash("sha256")
		.update(`${identityKey}${salt}`)
		.digest("hex")
		.slice(0, CHAT_ID_HASH_LENGTH);
}

/**
 * Content-addressed message identity: hash of author+sent_at+content, NOT
 * array position. Index-based ids shift on any reordering or prepended
 * history in a re-export (common — WhatsApp exports aren't guaranteed
 * stable-ordered across exports), which makes the fingerprint cursor treat
 * unchanged messages as new. A duplicate consecutive message (same author,
 * same minute, same text) collides by design — see occurrenceIndex below,
 * which disambiguates true duplicates without reintroducing position-based
 * fragility for the common (non-duplicate) case.
 */
/** What a message id is made from. */
export interface MessageName {
	author: string;
	content: string;
	sent_at: string;
}

/**
 * The chat-independent content fingerprint used as BOTH the message id's
 * suffix (see deriveMessageId) AND, separately, the overlap-detection
 * signal the reconciliation-alias system (index.ts) uses to decide whether
 * two exports sharing an identityKey are the SAME chat (their message
 * fingerprints overlap) or two DISTINCT chats that merely share a
 * participant list (zero overlap). Exported so index.ts never needs to
 * recompute it or reach into message.id's string shape.
 */
export function messageContentFingerprint(
	message: MessageName,
	occurrenceIndex: number,
): string {
	return fingerprintOf(hashName(message), occurrenceIndex);
}

function fingerprintOf(nameHash: Hash, occurrenceIndex: number): string {
	return nameHash
		.copy()
		.update(String(occurrenceIndex))
		.digest("hex")
		.slice(0, MESSAGE_ID_HASH_LENGTH);
}

/** Hash of a message's name; preserve the legacy concatenation exactly. */
function hashName({ author, sent_at, content }: MessageName): Hash {
	return createHash("sha256").update(`${author}${sent_at}${content}`);
}

export function nowIso(): string {
	return new Date().toISOString();
}

/** For the person: why a chat was not imported and what settles it. */
export const DATE_ORDER_UNKNOWN =
	"its dates can be read as day/month or as month/day, and nothing in the file shows which. To avoid storing wrong dates, nothing was imported. Export this chat again once it has a message from the 13th of a month or later.";

/** Which comes first in this file's dates. One phone, so one per file. */
export type DateOrder = "day_first" | "month_first";

interface CalendarDate {
	day: number;
	month: number;
	year: number;
}

function realDate(year: number, month: number, day: number) {
	// Independent of local DST gaps.
	const calendar = new Date(Date.UTC(year, month - 1, day));
	return year >= 1970 &&
		calendar.getUTCFullYear() === year &&
		calendar.getUTCMonth() === month - 1 &&
		calendar.getUTCDate() === day
		? { day, month, year }
		: null;
}

/** Every way to read a written date; `null` where it is no real date. */
function readDate(dateStr: string): Record<DateOrder, CalendarDate | null> {
	const [, first = "", , second, third] = DATE_RE.exec(dateStr) ?? [];
	const [a, b, c] = [Number(first), Number(second), Number(third)];
	if (first.length === 4) {
		const date = realDate(a, b, c);
		return { day_first: date, month_first: date };
	}
	const year = c >= 100 ? c : c + (c >= 70 ? 1900 : 2000);
	return {
		day_first: realDate(year, b, a),
		month_first: realDate(year, a, b),
	};
}

function parseWhatsAppTimeParts(
	timeStr: string,
): { hour: number; minute: number; second: number } | null {
	const match = WHATSAPP_TIME_RE.exec(timeStr.trim());
	if (!match) {
		return null;
	}
	let hour = Number(match[1]);
	const minute = Number(match[2]);
	const second = match[3] === undefined ? 0 : Number(match[3]);
	const meridiem = match[4]?.toLowerCase();
	if (
		!(
			Number.isInteger(hour) &&
			Number.isInteger(minute) &&
			Number.isInteger(second)
		)
	) {
		return null;
	}
	if (meridiem) {
		if (hour < 1 || hour > 12) {
			return null;
		}
		if (meridiem === "p" && hour !== 12) {
			hour += 12;
		} else if (meridiem === "a" && hour === 12) {
			hour = 0;
		}
	}
	if (
		hour < 0 ||
		hour > 23 ||
		minute < 0 ||
		minute > 59 ||
		second < 0 ||
		second > 59
	) {
		return null;
	}
	return { hour, minute, second };
}

/** A date the file's order makes impossible is read the only way it can be. */
export function parseWhatsAppDateTime(
	dateStr: string,
	timeStr: string,
	order: DateOrder,
): string | null {
	const dates = readDate(dateStr);
	const date = dates[order] ?? dates.day_first ?? dates.month_first;
	const time = parseWhatsAppTimeParts(timeStr);
	if (!(date && time)) {
		return null;
	}
	// Preserve local-time interpretation, including Date's gap/repeat handling.
	return new Date(
		date.year,
		date.month - 1,
		date.day,
		time.hour,
		time.minute,
		time.second,
	).toISOString();
}

/**
 * Finds the one date order of a file. 03/04 alone says nothing; the file as a
 * whole usually does. Evidence against an order is a date it makes impossible
 * (13/04 has no month 13) or a step back in time, since an export runs forward.
 * A line that contradicts both orders is a quoted or late one and says nothing.
 */
class DateOrderEvidence {
	private readonly against = { day_first: 0, month_first: 0 };
	private readonly previous = { day_first: 0, month_first: 0 };
	private twoReadings = false;
	private slashed = false;

	push(dateStr: string): void {
		const dates = readDate(dateStr);
		const contradicts = (order: DateOrder): boolean => {
			const date = dates[order] ?? dates.day_first ?? dates.month_first;
			if (!date) {
				return false;
			}
			const day = date.year * 10_000 + date.month * 100 + date.day;
			const stepsBack = day < this.previous[order];
			this.previous[order] = day;
			return stepsBack || !dates[order];
		};
		const day = contradicts("day_first");
		const month = contradicts("month_first");
		if (day !== month) {
			this.against[day ? "day_first" : "month_first"] += 1;
		}
		const { day_first: d, month_first: m } = dates;
		if (d && m && d.day !== m.day) {
			this.twoReadings = true;
			this.slashed ||= dateStr.includes("/");
		}
	}

	/** `null`: the file has dates with two readings and nothing decides. */
	decide(): DateOrder | null {
		const { day_first: day, month_first: month } = this.against;
		if (day !== month) {
			return day < month ? "day_first" : "month_first";
		}
		// No language writes the month first with dots or dashes (Unicode CLDR).
		return this.twoReadings && this.slashed ? null : "day_first";
	}
}

/** The file names a message may refer to, whatever the phone's language. */
export function attachmentNamesIn(content: string): string[] {
	return [
		ANDROID_ATTACHMENT_NAME_RE.exec(content)?.[1],
		IOS_ATTACHMENT_NAME_RE.exec(content)?.[1],
	].filter((name) => name !== undefined);
}

/** Splits an already-in-memory chat-text string into lines for the sync
 *  scan/stream APIs below. Zip chat entries and plain buffers go through
 *  streamWhatsAppChatLinesFromBytes instead, so no whole-text string or
 *  line array is materialized for them. */
export function splitWhatsAppChatLines(content: string): string[] {
	return content.split(WHATSAPP_LINE_SPLIT_RE);
}

/**
 * Yields chat lines by decoding `bytes` in chunks, never materializing the
 * whole text or a line array. Yields exactly the sequence
 * splitWhatsAppChatLines(bytes.toString("utf8")) would: split on "\n",
 * strip a "\r" only when it precedes that "\n", and always yield the final
 * segment (empty after a trailing newline, and a lone trailing "\r" kept).
 * Record ids therefore do not change for chats that import today. The
 * inflated entry Buffer itself is still bounded by the zip safety policy
 * above; what streaming removes is the extra whole-string/line-array copy
 * and the former size gate on the chat text.
 */
export function* streamWhatsAppChatLinesFromBytes(
	bytes: Buffer,
): Iterable<string> {
	const chunkBytes = resolveChatTextChunkBytes();
	const decoder = new StringDecoder("utf8");
	let pending = "";
	for (let offset = 0; offset < bytes.length; offset += chunkBytes) {
		pending += decoder.write(bytes.subarray(offset, offset + chunkBytes));
		let newline = pending.indexOf("\n");
		while (newline !== -1) {
			const line = pending.slice(0, newline);
			yield line.endsWith("\r") ? line.slice(0, -1) : line;
			pending = pending.slice(newline + 1);
			newline = pending.indexOf("\n");
		}
	}
	pending += decoder.end();
	yield pending;
}

export function whatsappChatTitleFromFilename(filename: string): string {
	return filename.replace(TXT_EXT_RE, "").replace(WHATSAPP_TITLE_PREFIX_RE, "");
}

export function looksLikeWhatsAppChatExport(text: string): boolean {
	return WHATSAPP_EXPORT_PROBE_RE.test(text);
}

export type WhatsAppChatArtifactFormat =
	| "whatsapp_chat_export"
	| "whatsapp_chat_export_zip";

export interface ExtractedWhatsAppChatArtifact {
	chatFileName: string;
	format: WhatsAppChatArtifactFormat;
	mediaFileCount: number;
	mediaFiles: ParsedWhatsAppAttachment[];
	/**
	 * Media entries present in the zip's central directory but withheld from
	 * mediaFiles because extracting them would violate WHATSAPP_ZIP_POLICY
	 * (oversized, or the shared decompression budget was exhausted). Nonzero
	 * means real attachment coverage is missing from this parse — the caller
	 * MUST surface this (see index.ts), not treat mediaFiles.length as the
	 * true attachment count.
	 */
	skippedMediaCount: number;
	/** Fresh line source per call (pass 1 / pass 2 each call it once);
	 *  lines are decoded in chunks, so chat size is not a gate. */
	chatLines: () => Iterable<string>;
}

function isProbablyMediaEntry(name: string): boolean {
	const clean = name.replaceAll("\\", "/");
	if (
		!clean ||
		clean.endsWith("/") ||
		clean.startsWith("__MACOSX/") ||
		clean.includes("/__MACOSX/")
	) {
		return false;
	}
	return !TXT_EXT_RE.test(clean);
}

/**
 * Thrown instead of returning null when the zip archive itself (not a media
 * entry inside it) violates WHATSAPP_ZIP_POLICY — e.g. too many entries, or
 * the shared decompression budget is exhausted before any chat text can even
 * be located. Distinguishes "this is a real export that's too large to
 * safely process" from extractWhatsAppChatArtifact returning null, which
 * means "this isn't a recognizable WhatsApp export at all." Callers
 * (validation.ts) MUST preserve this distinction — collapsing both into
 * "unsupported" hides an actionable signal from the owner.
 */
export class WhatsAppZipPolicyRejection extends Error {
	readonly code: InstanceType<typeof ZipPolicyViolationError>["code"];
	constructor(cause: InstanceType<typeof ZipPolicyViolationError>) {
		super(cause.message, { cause });
		this.name = "WhatsAppZipPolicyRejection";
		this.code = cause.code;
	}
}

/**
 * Builds the lazy media-attachment list from zip entries WITHOUT calling
 * `data()` on any of them. Whether a "media" entry is actually extractable
 * (not oversized, not corrupt) is only known once `data()` is called — a
 * caller that only wants the count (mediaFileCount) or is skipping
 * attachments entirely (e.g. the `attachments` stream was not requested)
 * never pays the inflation cost for entries it never reads.
 */
function lazyMediaFiles(
	entries: readonly ZipEntry[],
): ParsedWhatsAppAttachment[] {
	return entries
		.filter((e) => isProbablyMediaEntry(e.name))
		.map((entry) => ({
			data: entry.data,
			filename: basename(entry.name),
		}));
}

function findChatTextEntry(
	entries: readonly ZipEntry[],
	mediaFiles: ParsedWhatsAppAttachment[],
): ExtractedWhatsAppChatArtifact | null {
	const textEntries = entries.filter((entry) => TXT_EXT_RE.test(entry.name));
	let chat: { bytes: Buffer; name: string } | null = null;
	for (const entry of textEntries) {
		// No chat-text size gate: an entry of any size the zip safety policy
		// admitted is decoded line by line below. An entry past that policy
		// never reaches here -- readZipEntries* throws, converted to the
		// named WhatsAppZipPolicyRejection skip by extractEntriesOrNull.
		let bytes: Buffer;
		try {
			bytes = entry.data();
		} catch {
			continue;
		}
		// Probe lazily, line by line, stopping at the first export-shaped
		// line instead of sniffing a whole-text string.
		let recognized = false;
		for (const line of streamWhatsAppChatLinesFromBytes(bytes)) {
			if (looksLikeWhatsAppChatExport(line)) {
				recognized = true;
				break;
			}
		}
		if (!recognized) continue;
		if (chat) {
			throw new Error(
				"Unsupported WhatsApp export layout: upload one chat per ZIP.",
			);
		}
		chat = { bytes, name: basename(entry.name) };
	}
	if (!chat) return null;
	const { bytes, name } = chat;
	return {
		chatFileName: name,
		format: "whatsapp_chat_export_zip",
		mediaFileCount: mediaFiles.length,
		mediaFiles,
		// Skips from the lazy media readers are counted during attachment emission.
		skippedMediaCount: 0,
		chatLines: () => streamWhatsAppChatLinesFromBytes(bytes),
	};
}

// Both the buffer-backed and file-backed entrypoints throw
// ZipPolicyViolationError the same way (their shared readZipEntries* core),
// so both funnel through this: convert that into WhatsAppZipPolicyRejection
// (a real export that tripped the policy — MUST propagate) and swallow any
// other error into `null` (not a zip this parser recognizes).
function extractEntriesOrNull(
	readEntries: () => ZipEntry[],
): ZipEntry[] | null {
	try {
		return readEntries();
	} catch (err) {
		if (err instanceof ZipPolicyViolationError) {
			throw new WhatsAppZipPolicyRejection(err);
		}
		return null;
	}
}

function extractFromZip(bytes: Buffer): ExtractedWhatsAppChatArtifact | null {
	const entries = extractEntriesOrNull(() =>
		readZipEntries(bytes, whatsappZipPolicy()),
	);
	return entries ? findChatTextEntry(entries, lazyMediaFiles(entries)) : null;
}

/**
 * File-backed variant of {@link extractWhatsAppChatArtifact}'s zip path: the
 * archive is never buffered whole in memory. `fd` is caller-owned (this
 * function neither opens nor closes it). Use this for staged manual-upload
 * artifacts, where the archive already exists as a file on disk and there is
 * no reason to also hold it as a Buffer.
 */
export function extractWhatsAppChatArtifactFromFile(
	fd: number,
	fileSize: number,
): ExtractedWhatsAppChatArtifact | null {
	const entries = extractEntriesOrNull(() =>
		readZipEntriesFromFile(fd, fileSize, whatsappZipPolicy()),
	);
	return entries ? findChatTextEntry(entries, lazyMediaFiles(entries)) : null;
}

export function extractWhatsAppChatArtifact(
	filename: string,
	input: Buffer | Uint8Array | string,
): ExtractedWhatsAppChatArtifact | null {
	const bytes =
		typeof input === "string" ? Buffer.from(input, "utf8") : Buffer.from(input);
	if (ZIP_EXT_RE.test(filename) || hasZipLocalFileSignature(bytes)) {
		return extractFromZip(bytes);
	}
	for (const line of streamWhatsAppChatLinesFromBytes(bytes)) {
		if (looksLikeWhatsAppChatExport(line)) {
			return {
				chatFileName: filename,
				format: "whatsapp_chat_export",
				mediaFileCount: 0,
				mediaFiles: [],
				skippedMediaCount: 0,
				chatLines: () => streamWhatsAppChatLinesFromBytes(bytes),
			};
		}
	}
	return null;
}

/**
 * A message as the file has it: `id` depends on the final, reconciled chatId
 * (see WhatsAppChatSummary.chatId's doc comment) and `sent_at` on the file's
 * date order, both only known after a full pass. Both streaming passes
 * (scanWhatsAppChatIdentity, streamWhatsAppChatMessages) drive the SAME
 * `RawWhatsAppLineReader` core so the message-boundary/continuation-line
 * logic is defined in exactly one place; only the per-message ACTION
 * differs (summarize vs. assign-id-and-emit).
 */
interface RawWhatsAppMessage {
	author: string | null;
	content: string;
	date: string;
	/** What its id is made from: this message as version 0.2.40 read it. */
	name: MessageName;
	time: string;
}

/**
 * Version 0.2.40 took the lines it did not recognise for more text of the
 * message above. This is that message: stored under an id of its own if that
 * version imported the chat, and now replaced by the messages it held. Its
 * text can be thousands of lines long, so it is kept as a running hash.
 */
interface ReplacedMessage {
	nameHash: Hash;
	sent_at: string;
}

/** What one more line completed. */
interface CompletedMessages {
	message: RawWhatsAppMessage | null;
	replaced: ReplacedMessage | null;
}

interface LineHead {
	author: string | null;
	content: string;
	date: string;
	time: string;
}

/** `Bob changed the subject to "Trip: May"`: the colon is not an author's. */
function quotesItsFirstColon(text: string): boolean {
	const before = text.slice(0, text.indexOf(":"));
	return (
		(before.match(QUOTE_RE)?.length ?? 0) % 2 === 1 && ENDS_QUOTED_RE.test(text)
	);
}

function readHead(line: string): LineHead | null {
	const match = HEAD_RE.exec(line);
	if (!match) {
		return null;
	}
	const [, open, date = "", time = "", close, gap = "", text = ""] = match;
	const authored = AUTHORED_RE.exec(text);
	if (authored && (open || !quotesItsFirstColon(text))) {
		return {
			author: (authored[1] ?? "").trim(),
			content: authored[2] ?? "",
			date,
			time,
		};
	}
	// Text that merely starts with a date is no line of its own.
	return text && ((open && close) || SPACED_DASH_RE.test(gap))
		? { author: null, content: text, date, time }
		: null;
}

function readNamingHead(line: string): LineHead | null {
	const match = NAMING_RE.exec(line);
	return match
		? {
				author: (match[3] ?? "").trim(),
				content: match[4] ?? "",
				date: match[1] ?? "",
				time: match[2] ?? "",
			}
		: null;
}

/** Version 0.2.40 read every date month first where it could. Names keep that:
 *  they must not depend on what a file shows about its order. */
function nameOf(head: LineHead): MessageName | null {
	const sentAt = parseWhatsAppDateTime(head.date, head.time, "month_first");
	return sentAt
		? { author: head.author ?? "", content: head.content, sent_at: sentAt }
		: null;
}

/**
 * Incremental line-consumption core: recognizes message boundaries
 * (timestamped lines) vs. continuation lines (folded into the current
 * message's content), and returns a message once it is fully known
 * -- either because the NEXT timestamped line started (mid-stream) or EOF
 * was reached (finish). Holds at most ONE pending message at a time -- never
 * an array sized by message count.
 */
class RawWhatsAppLineReader {
	private current: RawWhatsAppMessage | null = null;
	private currentHadName = false;
	private replaced: ReplacedMessage | null = null;
	readonly participants = new Set<string>();
	/** As version 0.2.40 listed them: saved chat identities are made of these. */
	readonly namingParticipants = new Set<string>();

	pushLine(line: string): CompletedMessages | null {
		// A line can have a message's shape yet carry an impossible date (31/02,
		// year < 1970). Stamping nowIso() there would date the message to the
		// run -- non-deterministic, and `sent_at` is the manifest's semantic-time
		// source. Fold it into the preceding message instead, exactly as a
		// non-matching continuation line: the text survives, no date is invented.
		const namingHead = readNamingHead(line);
		const storedName = namingHead && nameOf(namingHead);
		const head = readHead(line) ?? namingHead;
		const name = storedName ?? (head && nameOf(head));
		if (!(head && name)) {
			if (this.current && line.trim()) {
				this.current.content += `\n${line}`;
				this.current.name.content += `\n${line}`;
				this.replaced?.nameHash.update(`\n${line}`);
			}
			return null;
		}
		const completed: CompletedMessages = {
			message: this.current,
			replaced: null,
		};
		if (storedName) {
			completed.replaced = this.replaced;
			this.replaced = null;
			this.namingParticipants.add(storedName.author);
		} else {
			// An earlier, shorter export may have ended right here.
			completed.replaced = this.replaced && {
				...this.replaced,
				nameHash: this.replaced.nameHash.copy(),
			};
			if (!this.replaced && this.currentHadName && this.current) {
				const { name } = this.current;
				this.replaced = { nameHash: hashName(name), sent_at: name.sent_at };
			}
			this.replaced?.nameHash.update(`\n${line}`);
		}
		if (head.author !== null) this.participants.add(head.author);
		this.current = { ...head, name: { ...name } };
		this.currentHadName = storedName !== null;
		return completed;
	}

	finish(): CompletedMessages {
		const completed = { message: this.current, replaced: this.replaced };
		this.current = null;
		this.replaced = null;
		return completed;
	}
}

/** Counts equal messages, so each of them gets its own name. */
class OccurrenceCounter {
	private readonly seen = new Map<string, number>();

	fingerprint(nameHash: Hash): string {
		const key = nameHash.copy().digest("hex");
		const occurrenceIndex = this.seen.get(key) ?? 0;
		this.seen.set(key, occurrenceIndex + 1);
		return fingerprintOf(nameHash, occurrenceIndex);
	}
}

/** Reservoir sampling (Algorithm R): maintains a fixed-size UNIFORM RANDOM
 *  sample of an arbitrarily long stream, seen exactly once, without ever
 *  holding more than `capacity` items. Replaces the previous fixed-STRIDE
 *  sampling (evenly spaced indices across the full array), which required
 *  the full array to exist first (incompatible with streaming) and, per an
 *  independent review, could systematically miss a genuine overlap window
 *  narrower than the stride on a multi-million-message chat -- reservoir
 *  sampling has no such blind spot: every item seen so far has an equal
 *  probability of being in the final sample, regardless of where in the
 *  stream it appeared. */
class ReservoirSampler<T> {
	private seen = 0;
	private readonly items: T[] = [];
	private readonly capacity: number;
	constructor(capacity: number) {
		this.capacity = capacity;
	}

	push(item: T): void {
		this.seen += 1;
		if (this.items.length < this.capacity) {
			this.items.push(item);
			return;
		}
		const replaceIndex = Math.floor(Math.random() * this.seen);
		if (replaceIndex < this.capacity) {
			this.items[replaceIndex] = item;
		}
	}

	toArray(): T[] {
		return [...this.items];
	}
}

const MESSAGE_FINGERPRINT_SAMPLE_SIZE = 40;

/**
 * One-shot uniform-random sample of an already-in-memory (small) array down
 * to `capacity` items, via the same reservoir-sampling algorithm as the
 * streaming scanner above. Exported for index.ts's chat-identity
 * reconciliation cursor, which needs to re-sample a GROWN fingerprint set
 * (this run's sample plus a previously-persisted alias's sample, both
 * already <= MESSAGE_FINGERPRINT_SAMPLE_SIZE) back down to the cap -- using
 * the same unbiased algorithm here, not a fixed-stride shortcut, avoids
 * reintroducing the exact narrow-overlap-window blind spot the streaming
 * scanner's reservoir sampling was built to close.
 */
export function sampleUniform<T>(items: readonly T[], capacity: number): T[] {
	const sampler = new ReservoirSampler<T>(capacity);
	for (const item of items) {
		sampler.push(item);
	}
	return sampler.toArray();
}

/** Shared bounded-state accumulator for pass 1, driven by both the sync
 *  and async wrappers below so the aggregate-tracking logic (min/max
 *  timestamps, counters, reservoir sample) exists in exactly one place. */
class ChatIdentityAccumulator {
	private readonly maxMessageCount = resolveMaxMessageCount();
	private readonly occurrences = new OccurrenceCounter();
	private readonly replacedOccurrences = new OccurrenceCounter();
	private readonly dateOrder = new DateOrderEvidence();
	private readonly recognised = new Set<string>();
	private readonly fingerprintSampler = new ReservoirSampler<string>(
		MESSAGE_FINGERPRINT_SAMPLE_SIZE,
	);
	private readonly transcriptHash = createHash("sha256");
	private messageCount = 0;
	private attachmentMessageCount = 0;
	private readonly range: Record<
		DateOrder,
		{ first: string | null; last: string | null }
	> = {
		day_first: { first: null, last: null },
		month_first: { first: null, last: null },
	};
	private readonly knownFingerprints: ReadonlySet<string>;

	constructor(knownFingerprints: ReadonlySet<string>) {
		this.knownFingerprints = knownFingerprints;
	}

	private recognise(fingerprint: string): void {
		if (this.knownFingerprints.has(fingerprint)) {
			this.recognised.add(fingerprint);
		}
	}

	push(completed: CompletedMessages | null): void {
		if (completed?.replaced) {
			this.recognise(
				this.replacedOccurrences.fingerprint(completed.replaced.nameHash),
			);
		}
		if (completed?.message) {
			this.pushMessage(completed.message);
		}
	}

	private pushMessage(message: RawWhatsAppMessage): void {
		this.messageCount += 1;
		if (this.messageCount > this.maxMessageCount) {
			throw new WhatsAppMessageLimitExceededError(
				this.messageCount,
				this.maxMessageCount,
			);
		}
		if (WHATSAPP_ATTACHMENT_RE.test(message.content)) {
			this.attachmentMessageCount += 1;
		}
		this.dateOrder.push(message.date);
		for (const order of ["day_first", "month_first"] as const) {
			const range = this.range[order];
			const sentAt = parseWhatsAppDateTime(message.date, message.time, order);
			if (sentAt && (range.first === null || sentAt < range.first)) {
				range.first = sentAt;
			}
			if (sentAt && (range.last === null || sentAt > range.last)) {
				range.last = sentAt;
			}
		}
		const { author, content, sent_at } = message.name;
		this.transcriptHash
			.update(JSON.stringify([author, sent_at, content]))
			.update("\n");
		const fingerprint = this.occurrences.fingerprint(hashName(message.name));
		this.recognise(fingerprint);
		this.fingerprintSampler.push(fingerprint);
	}

	toSummary(
		filename: string,
		reader: RawWhatsAppLineReader,
	): WhatsAppChatSummary {
		const participants = [...reader.participants];
		const identityKey = deriveChatIdentityKey(
			reader.namingParticipants.size > 0
				? [...reader.namingParticipants]
				: participants,
		);
		const dateOrder = this.dateOrder.decide();
		const range = dateOrder && this.range[dateOrder];
		return {
			attachmentMessageCount: this.attachmentMessageCount,
			chatId: mintChatId(identityKey, ""),
			dateOrder,
			firstSentAt: range?.first ?? null,
			identityKey,
			lastSentAt: range?.last ?? null,
			messageCount: this.messageCount,
			messageFingerprintSample: [
				...new Set([...this.recognised, ...this.fingerprintSampler.toArray()]),
			],
			transcriptDigest: this.transcriptHash.digest("hex"),
			participants,
			title: whatsappChatTitleFromFilename(filename),
		};
	}
}

/**
 * Pass 1 of 2: a single streaming read that determines chat identity and
 * summary aggregates WITHOUT holding every message in memory. Bounded
 * state only (see ChatIdentityAccumulator): a Set of participant names
 * (realistically a few hundred entries at most, even for a large group), a
 * running min/max timestamp, a few counters, and a fixed-size reservoir
 * sample of message fingerprints. The message-count policy cap
 * (WhatsAppMessageLimitExceededError) is enforced here too, since this
 * pass already visits every message.
 *
 * Message ids assigned during this pass use the PROVISIONAL chatId (see
 * WhatsAppChatSummary.chatId) -- fine for fingerprinting (the fingerprint
 * itself does not depend on chatId), but the real per-message ids used for
 * actual record emission are assigned fresh in pass 2
 * (streamWhatsAppChatMessages), which is only ever driven with the FINAL,
 * reconciled chatId.
 *
 * `knownFingerprints` are the ones saved for already imported chats. A random
 * sample of a long chat seldom hits a second random sample of the same chat,
 * so every message is checked against them.
 */
export function scanWhatsAppChatIdentity(
	filename: string,
	lines: Iterable<string>,
	knownFingerprints: ReadonlySet<string> = new Set(),
): WhatsAppChatSummary {
	const accumulator = new ChatIdentityAccumulator(knownFingerprints);
	const reader = new RawWhatsAppLineReader();
	for (const line of lines) {
		accumulator.push(reader.pushLine(line));
	}
	accumulator.push(reader.finish());
	return accumulator.toSummary(filename, reader);
}

/**
 * Async-iterable variant of scanWhatsAppChatIdentity, for a file-backed
 * line source (e.g. node:readline over fs.createReadStream) instead of a
 * pre-materialized string's lines. Shares ChatIdentityAccumulator with the
 * sync variant above -- only the loop's iteration protocol differs.
 */
export async function scanWhatsAppChatIdentityStream(
	filename: string,
	lines: AsyncIterable<string>,
	knownFingerprints: ReadonlySet<string> = new Set(),
): Promise<WhatsAppChatSummary> {
	const accumulator = new ChatIdentityAccumulator(knownFingerprints);
	const reader = new RawWhatsAppLineReader();
	for await (const line of lines) {
		accumulator.push(reader.pushLine(line));
	}
	accumulator.push(reader.finish());
	return accumulator.toSummary(filename, reader);
}

/** One step of pass 2. `replaced` is what version 0.2.40 stored in place of
 *  this and later messages; it must go, or their text is stored twice. */
export type WhatsAppChatStep =
	| { kind: "message"; message: ParsedWhatsAppMessage }
	| { kind: "replaced"; message: { id: string; sent_at: string } };

/**
 * Turns completed messages into steps: assigns the real content-addressed id
 * and the date the file's order gives.
 *
 * Re-enforces WHATSAPP_MAX_MESSAGE_COUNT independently of pass 1
 * (ChatIdentityAccumulator). Pass 1 and pass 2 read the file separately;
 * normally that's harmless because pass 2 re-reads the exact same
 * already-validated bytes pass 1 scanned, but a caller whose two passes are
 * NOT provably reading the same content (e.g. a source that changed between
 * passes) would otherwise let pass 2's message count grow unbounded with no
 * policy backstop of its own -- a silent bypass of a cap that is supposed to
 * be memory-bounding, not merely a pass-1 formality.
 */
class ChatMessageSteps {
	private readonly maxMessageCount = resolveMaxMessageCount();
	private readonly occurrences = new OccurrenceCounter();
	private readonly replacedOccurrences = new OccurrenceCounter();
	private messageCount = 0;
	private readonly chatId: string;
	private readonly dateOrder: DateOrder;

	constructor(chatId: string, dateOrder: DateOrder) {
		this.chatId = chatId;
		this.dateOrder = dateOrder;
	}

	from(completed: CompletedMessages | null): WhatsAppChatStep[] {
		const steps: WhatsAppChatStep[] = [];
		if (completed?.replaced) {
			const fingerprint = this.replacedOccurrences.fingerprint(
				completed.replaced.nameHash,
			);
			steps.push({
				kind: "replaced",
				message: {
					id: `${this.chatId}:${fingerprint}`,
					sent_at: completed.replaced.sent_at,
				},
			});
		}
		if (completed?.message) {
			steps.push({
				kind: "message",
				message: this.finishMessage(completed.message),
			});
		}
		return steps;
	}

	private finishMessage(raw: RawWhatsAppMessage): ParsedWhatsAppMessage {
		this.messageCount += 1;
		if (this.messageCount > this.maxMessageCount) {
			throw new WhatsAppMessageLimitExceededError(
				this.messageCount,
				this.maxMessageCount,
			);
		}
		return {
			author: raw.author,
			content: raw.content,
			has_attachment: WHATSAPP_ATTACHMENT_RE.test(raw.content),
			id: `${this.chatId}:${this.occurrences.fingerprint(hashName(raw.name))}`,
			sent_at:
				parseWhatsAppDateTime(raw.date, raw.time, this.dateOrder) ??
				raw.name.sent_at,
		};
	}
}

/**
 * Pass 2 of 2: re-streams the SAME chat text, now with the FINAL, already-
 * reconciled chatId (see WhatsAppChatSummary.chatId's doc comment) and the
 * file's date order, and calls `onStep` once per message -- never
 * materializing a message array. `onStep` is called synchronously in file
 * order; a caller needing async work per message (e.g. emitRecord) uses
 * streamWhatsAppChatMessagesAsync below.
 *
 * Not on any production call path today (index.ts only drives the async
 * variant below) but kept in lockstep.
 */
export function streamWhatsAppChatMessages(
	lines: Iterable<string>,
	chatId: string,
	dateOrder: DateOrder,
	onStep: (step: WhatsAppChatStep) => void,
): void {
	const steps = new ChatMessageSteps(chatId, dateOrder);
	const reader = new RawWhatsAppLineReader();
	for (const line of lines) {
		steps.from(reader.pushLine(line)).forEach(onStep);
	}
	steps.from(reader.finish()).forEach(onStep);
}

/**
 * Async variant of streamWhatsAppChatMessages: `onStep` may return a
 * Promise (e.g. to await emitRecord before the next message is parsed),
 * and is awaited in strict file order -- at most one message's emission is
 * ever in flight, which is what keeps this bounded rather than racing
 * ahead and buffering results.
 */
export async function streamWhatsAppChatMessagesAsync(
	lines: AsyncIterable<string> | Iterable<string>,
	chatId: string,
	dateOrder: DateOrder,
	onStep: (step: WhatsAppChatStep) => Promise<void> | void,
): Promise<void> {
	const steps = new ChatMessageSteps(chatId, dateOrder);
	const reader = new RawWhatsAppLineReader();
	for await (const line of lines) {
		for (const step of steps.from(reader.pushLine(line))) {
			await onStep(step);
		}
	}
	for (const step of steps.from(reader.finish())) {
		await onStep(step);
	}
}
