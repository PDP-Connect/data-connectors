// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash, type Hash } from "node:crypto";
import {
	distinctiveTextFingerprint,
	smallestSamples,
	SENDER_LIMIT,
	type SenderSample,
	type SenderEvidence,
} from "./sender-identity.ts";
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

/** A message as chats are compared by: its time and text, without the author,
 *  because the person who exports can rename a contact at any time. */
export interface SampledMessage {
	fingerprint: string;
	/** `null` in samples saved by version 0.2.40, whose fingerprint is that of
	 *  the message id. */
	sent_at: string | null;
}

/** First and last message of a file, for each way to read its dates. */
export type ChatPeriods = Record<
	DateOrder,
	{ first: string | null; last: string | null }
>;

/** What a file shows about which chat it is. */
export interface ChatEvidence {
	/** `null` when the file never shows it: its dates cannot be read. */
	dateOrder: DateOrder | null;
	/** Best-effort reconciliation lookup key — see deriveChatIdentityKey. */
	identityKey: string;
	periods: ChatPeriods;
	/** Every message of this file that the saved chats have in their samples,
	 *  and when it was sent. */
	recognised: ReadonlyMap<string, string | null>;
}

/** The chats imported before, as far as reading a file needs them. */
export interface SavedChats {
	/** The date order that an earlier import of this chat showed. */
	dateOrderOf: (chat: ChatEvidence) => DateOrder | null;
	knownFingerprints: () => ReadonlySet<string>;
}

const NO_SAVED_CHATS: SavedChats = {
	dateOrderOf: () => null,
	knownFingerprints: () => new Set(),
};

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
export interface WhatsAppChatSummary extends ChatEvidence {
	attachmentMessageCount: number;
	/** Provisional chatId, derived directly from identityKey with no salt —
	 *  the caller (index.ts) MUST resolve this through its persisted
	 *  reconciliation-alias cursor (index.ts's openChatIdentityCursor) before
	 *  treating it as final and driving streamWhatsAppChatMessages with it. */
	chatId: string;
	firstSentAt: string | null;
	lastSentAt: string | null;
	messageCount: number;
	/** Fixed-size UNIFORM RANDOM sample of all messages (reservoir sampling, not
	 *  fixed-stride) — see ReservoirSampler for why. */
	messageSample: SampledMessage[];
	/** Bounded candidate sender evidence. Uniqueness is verified in a second scan. */
	senderSamples?: ReadonlyMap<string, readonly SenderSample[]>;
	/** Order-sensitive digest of all parsed messages, not of the random sample. */
	transcriptDigest: string;
	participants: string[];
	title: string;
	/** Lines with words above the first message: in no message, so not read. */
	unreadLineCount: number;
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
/** The record holds no longer name, and none is: the words before the first
 *  colon are then a sentence of the text. */
const MAX_AUTHOR_LENGTH = 200;
const QUOTE_RE = /["“”„«»]/g;
const OPENS_QUOTE_AT_END_RE = /(?:^|\s)["“”„«»][^"“”„«»]+$/;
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
const INVISIBLE_MARKS_RE = /[\u200e\u200f]/g;
const MERIDIEM_LETTER_RE = /[ap](?=\.?\s?m)/i;
const NUMBER_RE = /\d+/g;
const TXT_EXT_RE = /\.txt$/i;
// An iPhone calls the chat `_chat.txt`. An Android phone calls it "WhatsApp Chat
// with Ana.txt" in its own language, "Chat de WhatsApp con Ana.txt". Names that
// start with a number are files that somebody sent.
const IPHONE_CHAT_FILE_RE = /^_chat\.txt$/i;
const ANDROID_CHAT_FILE_RE = /^\D*WhatsApp\b.*\.txt$/i;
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

/**
 * What a message is recognised by, as hashes that more text can be added to:
 * the name its id is made of, and the same without the author, to compare chats.
 */
class MessageHashes {
	private readonly name: Hash;
	private readonly text: Hash;

	constructor(name: Hash, text: Hash) {
		this.name = name;
		this.text = text;
	}

	static of(name: MessageName): MessageHashes {
		return new MessageHashes(hashName(name), hashName({ ...name, author: "" }));
	}

	copy(): MessageHashes {
		return new MessageHashes(this.name.copy(), this.text.copy());
	}

	addLine(line: string): void {
		this.name.update(`\n${line}`);
		this.text.update(`\n${line}`);
	}

	/** Equal messages have equal names; the count of those before tells them apart. */
	nameKey(): string {
		return this.name.copy().digest("hex");
	}

	nameFingerprint(occurrenceIndex: number): string {
		return fingerprintOf(this.name, occurrenceIndex);
	}

	textFingerprint(): string {
		return fingerprintOf(this.text, 0);
	}
}

export function nowIso(): string {
	return new Date().toISOString();
}

/** For the person: why a chat was not imported and what settles it. */
export const DATE_ORDER_UNKNOWN =
	"its dates can be read in more than one order, for example as day/month or as month/day, and nothing in the file shows which. Unless an earlier import of the same chat showed it, nothing is imported, to avoid storing wrong dates. Export this chat again once it has a message from the 13th of a month or later.";

/** Which comes first in this file's dates. One phone, so one per file. */
export type DateOrder = "day_first" | "month_first" | "year_first";

export function isDateOrder(value: unknown): value is DateOrder {
	return (
		value === "day_first" || value === "month_first" || value === "year_first"
	);
}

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
		return { day_first: date, month_first: date, year_first: date };
	}
	const year = c >= 100 ? c : c + (c >= 70 ? 1900 : 2000);
	return {
		day_first: realDate(year, b, a),
		month_first: realDate(year, a, b),
		year_first: c < 100 ? realDate(2000 + a, b, c) : null,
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

/** WhatsApp has no message from before it existed, nor from the future. */
const FIRST_WHATSAPP_YEAR = 2009;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

/** Sortable; the time of day is not in it. */
function dayNumber({ day, month, year }: CalendarDate): number {
	return year * 10_000 + month * 100 + day;
}

/**
 * How a file writes the start of its message lines. One phone wrote all of them
 * in one go, so they are alike to the comma; a line that differs is text that
 * someone pasted into a message. The first line of a file is always its own.
 */
class OwnLineStart {
	private like: string | null = null;
	/** Per number: is a single digit written with a zero? 12 does not show it. */
	private readonly zeroed: (boolean | undefined)[] = [];

	/** Whether no line was seen yet. */
	get isNew(): boolean {
		return this.like === null;
	}

	fits(start: string): boolean {
		return (
			this.like === null ||
			(this.like === likeness(start) &&
				zeroedNumbers(start).every(
					(zeroed, i) =>
						zeroed === undefined ||
						this.zeroed[i] === undefined ||
						zeroed === this.zeroed[i],
				))
		);
	}

	learn(start: string): void {
		this.like ??= likeness(start);
		for (const [i, zeroed] of zeroedNumbers(start).entries()) {
			this.zeroed[i] ??= zeroed;
		}
	}
}

/** `[1/14/24, 3:04 PM] ` and `[12/1/24, 11:59 AM] ` start alike. */
function likeness(start: string): string {
	return start
		.replace(INVISIBLE_MARKS_RE, "")
		.replace(MERIDIEM_LETTER_RE, "?")
		.replace(NUMBER_RE, (digits) => (digits.length > 2 ? "0000" : "0"));
}

function zeroedNumbers(start: string): (boolean | undefined)[] {
	return (start.match(NUMBER_RE) ?? []).map((digits) => {
		if (digits.length === 1) return false;
		return digits.startsWith("0") ? true : undefined;
	});
}

/**
 * Finds the one date order of a file. 03/04 alone says nothing; the file as a
 * whole usually does. First come dates that an order makes impossible: 13/04 has
 * no month 13, and no message is from the future. Only then steps back in time,
 * since an export runs forward; but a message can arrive late, so a single step
 * settles nothing. Only the file's own message lines count: a line without an
 * author may be text that someone wrote.
 */
class DateOrderEvidence {
	private readonly own = new OwnLineStart();
	private readonly impossible = { day_first: 0, month_first: 0, year_first: 0 };
	private readonly stepsBack = { day_first: 0, month_first: 0 };
	private readonly previous = { day_first: 0, month_first: 0 };
	private readonly tomorrow: number;
	private twoReadings = false;
	/** The outer numbers of dates such as 23/12/15. */
	private readonly outer = {
		first: new Set<string>(),
		last: new Set<string>(),
	};

	constructor() {
		const tomorrow = new Date(Date.now() + ONE_DAY_MS);
		this.tomorrow = dayNumber({
			day: tomorrow.getUTCDate(),
			month: tomorrow.getUTCMonth() + 1,
			year: tomorrow.getUTCFullYear(),
		});
	}

	pushLine(line: string): void {
		const head = readHead(line);
		if (
			head &&
			nameOf(head) &&
			(this.own.isNew || (head.author !== null && this.own.fits(head.start)))
		) {
			this.own.learn(head.start);
			this.push(head.date);
		}
	}

	private isPossible(date: CalendarDate | null): boolean {
		return (
			date !== null &&
			date.year >= FIRST_WHATSAPP_YEAR &&
			dayNumber(date) <= this.tomorrow
		);
	}

	private push(dateStr: string): void {
		const dates = readDate(dateStr);
		const possible = {
			day_first: this.isPossible(dates.day_first),
			month_first: this.isPossible(dates.month_first),
			year_first: this.isPossible(dates.year_first),
		};
		const goesBack = (order: "day_first" | "month_first"): boolean => {
			const date = dates[order] ?? dates.day_first ?? dates.month_first;
			const day = date ? dayNumber(date) : this.previous[order];
			const back = day < this.previous[order];
			this.previous[order] = day;
			return back && possible[order];
		};
		const back = {
			day_first: goesBack("day_first"),
			month_first: goesBack("month_first"),
		};
		// Impossible one way and a step back the other way: a line from elsewhere.
		if (
			(back.day_first && !possible.month_first) ||
			(back.month_first && !possible.day_first)
		) {
			return;
		}
		for (const order of ["day_first", "month_first", "year_first"] as const) {
			if (!possible[order]) this.impossible[order] += 1;
		}
		for (const order of ["day_first", "month_first"] as const) {
			if (back[order]) this.stepsBack[order] += 1;
		}
		const { day_first: d, month_first: m } = dates;
		if (dateStr.includes("/") && d && m && d.day !== m.day) {
			this.twoReadings ||= possible.day_first === possible.month_first;
		}
		const [first = "", , last = ""] = dateStr.split("/");
		if (first.length <= 2 && last.length === 2) {
			this.outer.first.add(first);
			this.outer.last.add(last);
		}
	}

	/** 23/12/15, 23/12/16: days in a row with the year first, or the same day of
	 *  two years with the day first. */
	private yearMayBeFirst(): boolean {
		return this.outer.first.size === 1 && this.outer.last.size > 1;
	}

	/** `null`: the file has dates with two readings and nothing decides. */
	decide(): DateOrder | null {
		const { day_first: day, month_first: month, year_first } = this.impossible;
		if (year_first < Math.min(day, month)) return "year_first";
		if (year_first === Math.min(day, month) && this.yearMayBeFirst()) {
			return null;
		}
		if (day !== month) return day < month ? "day_first" : "month_first";
		// No language writes the month first with dots or dashes (Unicode CLDR).
		if (!this.twoReadings) return "day_first";
		const lead = this.stepsBack.month_first - this.stepsBack.day_first;
		if (Math.abs(lead) < 2) return null;
		return lead > 0 ? "day_first" : "month_first";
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
	return filename
		.replace(TXT_EXT_RE, "")
		.replace(ZIP_EXT_RE, "")
		.replace(WHATSAPP_TITLE_PREFIX_RE, "");
}

export function looksLikeWhatsAppChatExport(text: string): boolean {
	return WHATSAPP_EXPORT_PROBE_RE.test(text);
}

export type WhatsAppChatArtifactFormat =
	| "whatsapp_chat_export"
	| "whatsapp_chat_export_zip";

export interface ExtractedWhatsAppChatArtifact {
	/** The file whose name says which chat this is: of an iPhone ZIP, the ZIP. */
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

/** Not a folder, nor what macOS adds to a ZIP. */
function isExportedFile({ name }: ZipEntry): boolean {
	const clean = name.replaceAll("\\", "/");
	return !(
		!clean ||
		clean.endsWith("/") ||
		clean.startsWith("__MACOSX/") ||
		clean.includes("/__MACOSX/")
	);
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

/** A ZIP with two chats. Which one was meant, only the person knows. */
export class WhatsAppSeveralChatsError extends Error {
	constructor() {
		super("This ZIP holds more than one chat. Import one chat per ZIP.");
		this.name = "WhatsAppSeveralChatsError";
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
	return entries.map((entry) => ({
		data: entry.data,
		filename: basename(entry.name),
	}));
}

/** The text files that can be the chat: those named as WhatsApp names one. Only
 *  a ZIP without such a name leaves it to what is in the files. */
function chatCandidates(files: readonly ZipEntry[]): ZipEntry[] {
	const texts = files.filter(({ name }) => TXT_EXT_RE.test(name));
	const named = texts.filter(({ name }) => {
		const file = basename(name);
		return IPHONE_CHAT_FILE_RE.test(file) || ANDROID_CHAT_FILE_RE.test(file);
	});
	return named.length > 0 ? named : texts;
}

/** Everything in the ZIP except the chat is a file somebody sent, a text file
 *  too. */
function findChatTextEntry(
	zipFileName: string,
	entries: readonly ZipEntry[],
): ExtractedWhatsAppChatArtifact | null {
	const files = entries.filter(isExportedFile);
	let chat: { bytes: Buffer; entry: ZipEntry } | null = null;
	for (const entry of chatCandidates(files)) {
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
		if (chat) throw new WhatsAppSeveralChatsError();
		chat = { bytes, entry };
	}
	if (!chat) return null;
	const { bytes, entry: chatEntry } = chat;
	const name = basename(chatEntry.name);
	const mediaFiles = lazyMediaFiles(files.filter((file) => file !== chatEntry));
	return {
		chatFileName: IPHONE_CHAT_FILE_RE.test(name) ? basename(zipFileName) : name,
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

function extractFromZip(
	fileName: string,
	bytes: Buffer,
): ExtractedWhatsAppChatArtifact | null {
	const entries = extractEntriesOrNull(() =>
		readZipEntries(bytes, whatsappZipPolicy()),
	);
	return entries ? findChatTextEntry(fileName, entries) : null;
}

/**
 * File-backed variant of {@link extractWhatsAppChatArtifact}'s zip path: the
 * archive is never buffered whole in memory. `fd` is caller-owned (this
 * function neither opens nor closes it). Use this for staged manual-upload
 * artifacts, where the archive already exists as a file on disk and there is
 * no reason to also hold it as a Buffer.
 */
export function extractWhatsAppChatArtifactFromFile(
	fileName: string,
	fd: number,
	fileSize: number,
): ExtractedWhatsAppChatArtifact | null {
	const entries = extractEntriesOrNull(() =>
		readZipEntriesFromFile(fd, fileSize, whatsappZipPolicy()),
	);
	return entries ? findChatTextEntry(fileName, entries) : null;
}

export function extractWhatsAppChatArtifact(
	filename: string,
	input: Buffer | Uint8Array | string,
): ExtractedWhatsAppChatArtifact | null {
	const bytes =
		typeof input === "string" ? Buffer.from(input, "utf8") : Buffer.from(input);
	if (ZIP_EXT_RE.test(filename) || hasZipLocalFileSignature(bytes)) {
		return extractFromZip(filename, bytes);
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
	/** Version 0.2.40 also began a message here. */
	startsStored: boolean;
}

/**
 * Version 0.2.40 took the lines it did not recognise for more text of the
 * message above. This is that message: stored under an id of its own if that
 * version imported the chat, and now replaced by the messages it held. Its
 * text can be thousands of lines long, so it is kept as a running hash.
 */
interface ReplacedMessage {
	hashes: MessageHashes;
	sent_at: string;
}

/** What one more line completed. */
interface CompletedMessages {
	message: RawWhatsAppMessage | null;
	replaced: ReplacedMessage | null;
	/** The replaced record is a part of this file's last message. */
	inLastMessage?: true;
}

interface LineHead {
	author: string | null;
	content: string;
	date: string;
	/** The line up to its author or text: date, time and what is around them. */
	start: string;
	time: string;
}

/** `Bob changed the subject to "Trip: May"`: the colon is not an author's. Not
 *  every language puts the quoted words last. */
function quotesItsFirstColon(text: string): boolean {
	const colon = text.indexOf(":");
	const before = text.slice(0, colon);
	return (
		(before.match(QUOTE_RE)?.length ?? 0) % 2 === 1 &&
		OPENS_QUOTE_AT_END_RE.test(before) &&
		text.slice(colon).match(QUOTE_RE) !== null
	);
}

function readHead(line: string): LineHead | null {
	const match = HEAD_RE.exec(line);
	if (!match) {
		return null;
	}
	const [, open, date = "", time = "", close, gap = "", text = ""] = match;
	const start = line.slice(0, line.length - text.length);
	const authored = AUTHORED_RE.exec(text);
	const author = (authored?.[1] ?? "").trim();
	if (
		authored &&
		author.length <= MAX_AUTHOR_LENGTH &&
		(open || !quotesItsFirstColon(text))
	) {
		return {
			author,
			content: authored[2] ?? "",
			date,
			start,
			time,
		};
	}
	// Text that merely starts with a date is no line of its own.
	return text && ((open && close) || SPACED_DASH_RE.test(gap))
		? { author: null, content: text, date, start, time }
		: null;
}

function readNamingHead(line: string): LineHead | null {
	const match = NAMING_RE.exec(line);
	return match
		? {
				author: (match[3] ?? "").trim(),
				content: match[4] ?? "",
				date: match[1] ?? "",
				start: "",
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

/** A line kept back: more text of the message above, or a message whose place
 *  in time only the next message proves. */
interface HeldLine {
	line: string;
	message?: { head: LineHead; name: MessageName; sentAt: string };
}

/**
 * Incremental line-consumption core: recognizes message boundaries
 * (timestamped lines) vs. continuation lines (folded into the current
 * message's content), and returns a message once it is fully known
 * -- either because the NEXT timestamped line started (mid-stream) or EOF
 * was reached (finish). Holds at most ONE pending message at a time -- never
 * an array sized by message count.
 *
 * A line that version 0.2.40 took for text of the message above becomes a
 * message only when that is proven, because the stored message it was part of is
 * then deleted. It must be written like the file's own lines. Without an author
 * it could still be a plan someone wrote down, so its time must also lie between
 * the messages before and after it.
 */
class RawWhatsAppLineReader {
	private current: RawWhatsAppMessage | null = null;
	private currentHadName = false;
	/** `null` when the current message is no proof of where in time we are. */
	private currentSentAt: string | null = null;
	private held: HeldLine[] = [];
	private replaced: ReplacedMessage | null = null;
	private readonly dateOrder: DateOrder | null;
	private readonly senderNames: ReadonlyMap<string, string>;
	private readonly own = new OwnLineStart();
	readonly participants = new Set<string>();
	/** Lines with words above the first message. */
	unreadLineCount = 0;
	/** As version 0.2.40 listed them: saved chat identities are made of these. */
	readonly namingParticipants = new Set<string>();

	/** With no known date order no line's place in time can be proven. */
	constructor(
		dateOrder: DateOrder | null,
		senderNames: ReadonlyMap<string, string> = new Map(),
	) {
		this.dateOrder = dateOrder;
		this.senderNames = senderNames;
	}

	pushLine(line: string): CompletedMessages[] {
		// A line can have a message's shape yet carry an impossible date (31/02,
		// year < 1970). Stamping nowIso() there would date the message to the
		// run -- non-deterministic, and `sent_at` is the manifest's semantic-time
		// source. Fold it into the preceding message instead, exactly as a
		// non-matching continuation line: the text survives, no date is invented.
		const namingHead = readNamingHead(line);
		const storedName = namingHead && nameOf(namingHead);
		const head = readHead(line) ?? namingHead;
		const rawName = storedName ?? (head && nameOf(head));
		const name = rawName && {
			...rawName,
			author:
				head?.author === rawName.author
					? (this.senderNames.get(rawName.author) ?? rawName.author)
					: rawName.author,
		};
		if (!(head && name)) {
			this.pushText(line);
			return [];
		}
		const isOwn = this.own.fits(head.start);
		const sentAt =
			isOwn && this.dateOrder
				? parseWhatsAppDateTime(head.date, head.time, this.dateOrder)
				: null;
		if (!storedName && this.current && !(isOwn && head.author !== null)) {
			if (sentAt) this.held.push({ line, message: { head, name, sentAt } });
			else this.pushText(line);
			return [];
		}
		if (isOwn) this.own.learn(head.start);
		return [
			...this.settleHeld(sentAt),
			this.begin(line, head, name, storedName !== null, sentAt),
		];
	}

	/** Nothing follows the held lines, so they stay text of the last message. An
	 *  earlier export may have ended before any of them and stored that message
	 *  without them; its whole text is in this one, so that record can go. */
	finish(): CompletedMessages[] {
		const shorter: CompletedMessages[] = [];
		for (const { line, message } of this.held) {
			if (message && this.current) {
				const { name } = this.current;
				shorter.push(
					{
						message: null,
						replaced: this.copyOfReplaced(),
						inLastMessage: true,
					},
					{
						message: null,
						inLastMessage: true,
						replaced: { hashes: MessageHashes.of(name), sent_at: name.sent_at },
					},
				);
			}
			this.appendText(line);
		}
		return [...shorter, { message: this.current, replaced: this.replaced }];
	}

	/** An export that ended between the held lines stored them as text of the
	 *  current message. Below a message that version 0.2.40 knew, `replaced` has
	 *  those records already. */
	private recordsOfShorterExports(
		held: readonly HeldLine[],
	): CompletedMessages[] {
		if (!this.current || this.currentHadName) return [];
		const { name } = this.current;
		const hashes = MessageHashes.of(name);
		return held.flatMap(({ line }, i) => {
			if (line.trim()) hashes.addLine(line);
			const mayEndHere = held[i + 1]?.message ?? i === held.length - 1;
			const replaced = { hashes: hashes.copy(), sent_at: name.sent_at };
			return mayEndHere ? [{ message: null, replaced }] : [];
		});
	}

	private copyOfReplaced(): ReplacedMessage | null {
		return (
			this.replaced && {
				...this.replaced,
				hashes: this.replaced.hashes.copy(),
			}
		);
	}

	private pushText(line: string): void {
		if (this.held.length > 0) this.held.push({ line });
		else this.appendText(line);
	}

	private appendText(line: string): void {
		if (!line.trim()) return;
		if (!this.current) {
			this.unreadLineCount += 1;
		} else {
			this.current.content += `\n${line}`;
			this.current.name.content += `\n${line}`;
			this.replaced?.hashes.addLine(line);
		}
	}

	/** `next`: when the message after the held lines was sent. */
	private settleHeld(next: string | null): CompletedMessages[] {
		const { currentSentAt: before, held } = this;
		this.held = [];
		const between = held.filter(
			({ message }) =>
				message &&
				before !== null &&
				next !== null &&
				before <= message.sentAt &&
				message.sentAt <= next,
		);
		const times = between.map(({ message }) => message?.sentAt ?? "");
		const runForward = times.every((time, i) => time >= (times[i - 1] ?? ""));
		const messages = new Set(runForward ? between : []);
		const completed: CompletedMessages[] =
			messages.size > 0 ? this.recordsOfShorterExports(held) : [];
		for (const heldLine of held) {
			const { line, message } = heldLine;
			if (message && messages.has(heldLine)) {
				const { head, name, sentAt } = message;
				completed.push(this.begin(line, head, name, false, sentAt));
			} else {
				this.appendText(line);
			}
		}
		return completed;
	}

	/** Starts the message of this line; what it ends is complete. */
	private begin(
		line: string,
		head: LineHead,
		name: MessageName,
		hadName: boolean,
		sentAt: string | null,
	): CompletedMessages {
		const completed: CompletedMessages = {
			message: this.current,
			replaced: null,
		};
		if (hadName) {
			completed.replaced = this.replaced;
			this.replaced = null;
			this.namingParticipants.add(name.author);
		} else {
			// An earlier, shorter export may have ended right here.
			completed.replaced = this.copyOfReplaced();
			if (!this.replaced && this.currentHadName && this.current) {
				const { name: above } = this.current;
				this.replaced = {
					hashes: MessageHashes.of(above),
					sent_at: above.sent_at,
				};
			}
			this.replaced?.hashes.addLine(line);
		}
		if (head.author !== null) this.participants.add(head.author);
		const { author, content, date, time } = head;
		this.current = {
			author,
			content,
			date,
			name: { ...name },
			startsStored: hadName,
			time,
		};
		this.currentHadName = hadName;
		this.currentSentAt = sentAt;
		return completed;
	}
}

/** Gives each message of a file its fingerprint. Equal messages are counted, so
 *  each of them gets its own. */
class MessageNames {
	private readonly messages = new Map<string, number>();
	private readonly replaced = new Map<string, number>();

	message(hashes: MessageHashes): string {
		const key = hashes.nameKey();
		const before = this.messages.get(key) ?? 0;
		this.messages.set(key, before + 1);
		return hashes.nameFingerprint(before);
	}

	/** What an earlier import called a record that is now replaced: it followed
	 *  the messages seen so far. */
	replacedRecord(hashes: MessageHashes): string {
		const key = hashes.nameKey();
		const before = this.replaced.get(key) ?? 0;
		this.replaced.set(key, before + 1);
		return hashes.nameFingerprint((this.messages.get(key) ?? 0) + before);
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
	private readonly names = new MessageNames();
	private readonly recognised = new Map<string, string | null>();
	private readonly messageSampler = new ReservoirSampler<SampledMessage>(
		MESSAGE_FINGERPRINT_SAMPLE_SIZE,
	);
	private readonly transcriptHash = createHash("sha256");
	private readonly senderSamples = new Map<string, SenderSample[]>();
	private messageCount = 0;
	private attachmentMessageCount = 0;
	private readonly periods: ChatPeriods = {
		day_first: { first: null, last: null },
		month_first: { first: null, last: null },
		year_first: { first: null, last: null },
	};
	private readonly dateOrder: DateOrder | null;
	private readonly knownFingerprints: ReadonlySet<string>;

	constructor(
		dateOrder: DateOrder | null,
		knownFingerprints: ReadonlySet<string>,
	) {
		this.dateOrder = dateOrder;
		this.knownFingerprints = knownFingerprints;
	}

	private recognise(sentAt: string | null, ...fingerprints: string[]): void {
		for (const fingerprint of fingerprints) {
			if (
				this.knownFingerprints.has(fingerprint) &&
				!this.recognised.get(fingerprint)
			) {
				this.recognised.set(fingerprint, sentAt);
			}
		}
	}

	push(completed: readonly CompletedMessages[]): void {
		for (const { message, replaced } of completed) {
			if (replaced) {
				this.recognise(
					null,
					this.names.replacedRecord(replaced.hashes),
					replaced.hashes.textFingerprint(),
				);
			}
			if (message) this.pushMessage(message);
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
		for (const order of ["day_first", "month_first", "year_first"] as const) {
			const period = this.periods[order];
			const sentAt = parseWhatsAppDateTime(message.date, message.time, order);
			if (sentAt && (period.first === null || sentAt < period.first)) {
				period.first = sentAt;
			}
			if (sentAt && (period.last === null || sentAt > period.last)) {
				period.last = sentAt;
			}
		}
		const { author, content, sent_at } = message.name;
		this.transcriptHash
			.update(JSON.stringify([author, sent_at, content]))
			.update("\n");
		const hashes = MessageHashes.of(message.name);
		const fingerprint = hashes.textFingerprint();
		const sentAt =
			this.dateOrder &&
			parseWhatsAppDateTime(message.date, message.time, this.dateOrder);
		this.recognise(sentAt, this.names.message(hashes), fingerprint);
		this.messageSampler.push({ fingerprint, sent_at: sentAt });
		if (message.author && message.author === author && sentAt) {
			const sample = this.senderSamples.get(author);
			if (sample || this.senderSamples.size < SENDER_LIMIT) {
				if (!sample) this.senderSamples.set(author, []);
				if (
					!sample ||
					sample.length < 32 ||
					fingerprint < (sample.at(-1)?.fingerprint ?? "")
				) {
					const text =
						!WHATSAPP_ATTACHMENT_RE.test(message.content) &&
						distinctiveTextFingerprint(message.content);
					if (text)
						this.senderSamples.set(
							author,
							smallestSamples([
								...(sample ?? []),
								{ fingerprint, sent_at: sentAt, text_fingerprint: text },
							]),
						);
				}
			}
		}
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
		const { dateOrder, periods, recognised } = this;
		const period = dateOrder && periods[dateOrder];
		return {
			attachmentMessageCount: this.attachmentMessageCount,
			chatId: mintChatId(identityKey, ""),
			dateOrder,
			firstSentAt: period?.first ?? null,
			identityKey,
			lastSentAt: period?.last ?? null,
			messageCount: this.messageCount,
			messageSample: this.messageSampler.toArray(),
			senderSamples: this.senderSamples,
			participants,
			periods,
			recognised,
			transcriptDigest: this.transcriptHash.digest("hex"),
			title: whatsappChatTitleFromFilename(filename),
			unreadLineCount: reader.unreadLineCount,
		};
	}
}

/**
 * Pass 1 of 2: determines chat identity and summary aggregates WITHOUT holding
 * every message in memory. Bounded state only (see ChatIdentityAccumulator): a
 * Set of participant names (realistically a few hundred entries at most, even
 * for a large group), a running min/max timestamp, a few counters, and a
 * fixed-size reservoir sample of message fingerprints. The message-count policy
 * cap (WhatsAppMessageLimitExceededError) is enforced here too, since this
 * pass already visits every message.
 *
 * The file is read once for its date order and once more to read its messages,
 * because which lines are messages depends on when they were sent. A file that
 * does not show its order is read again with the order that an earlier import of
 * the same chat showed. `readLines` starts at the first line on each call.
 *
 * Message ids assigned during this pass use the PROVISIONAL chatId (see
 * WhatsAppChatSummary.chatId) -- fine for fingerprinting (the fingerprint
 * itself does not depend on chatId), but the real per-message ids used for
 * actual record emission are assigned fresh in pass 2
 * (streamWhatsAppChatMessages), which is only ever driven with the FINAL,
 * reconciled chatId.
 *
 * A random sample of a long chat seldom hits a second random sample of the same
 * chat, so every message is checked against the fingerprints saved for `saved`.
 */
export function scanWhatsAppChatIdentity(
	filename: string,
	readLines: () => Iterable<string>,
	saved: SavedChats = NO_SAVED_CHATS,
): WhatsAppChatSummary {
	const known = saved.knownFingerprints();
	const summarize = (dateOrder: DateOrder | null): WhatsAppChatSummary => {
		const accumulator = new ChatIdentityAccumulator(dateOrder, known);
		const reader = new RawWhatsAppLineReader(dateOrder);
		for (const line of readLines()) {
			accumulator.push(reader.pushLine(line));
		}
		accumulator.push(reader.finish());
		return accumulator.toSummary(filename, reader);
	};
	const evidence = new DateOrderEvidence();
	for (const line of readLines()) {
		evidence.pushLine(line);
	}
	const summary = summarize(evidence.decide());
	const savedOrder = summary.dateOrder ? null : saved.dateOrderOf(summary);
	return savedOrder ? summarize(savedOrder) : summary;
}

/**
 * Async-iterable variant of scanWhatsAppChatIdentity, for a file-backed
 * line source (e.g. node:readline over fs.createReadStream) instead of a
 * pre-materialized string's lines. Only the loops' iteration protocol differs.
 */
export async function scanWhatsAppChatIdentityStream(
	filename: string,
	readLines: () => AsyncIterable<string>,
	saved: SavedChats = NO_SAVED_CHATS,
): Promise<WhatsAppChatSummary> {
	const known = saved.knownFingerprints();
	const summarize = async (
		dateOrder: DateOrder | null,
	): Promise<WhatsAppChatSummary> => {
		const accumulator = new ChatIdentityAccumulator(dateOrder, known);
		const reader = new RawWhatsAppLineReader(dateOrder);
		for await (const line of readLines()) {
			accumulator.push(reader.pushLine(line));
		}
		accumulator.push(reader.finish());
		return accumulator.toSummary(filename, reader);
	};
	const evidence = new DateOrderEvidence();
	for await (const line of readLines()) {
		evidence.pushLine(line);
	}
	const summary = await summarize(evidence.decide());
	const savedOrder = summary.dateOrder ? null : saved.dateOrderOf(summary);
	return savedOrder ? summarize(savedOrder) : summary;
}

/** Verify candidate and prior text uniqueness against the whole current file,
 * retaining only counters for at most the bounded sender samples. */
export async function scanSenderEvidence(
	lines: AsyncIterable<string> | Iterable<string>,
	dateOrder: DateOrder,
	samples: readonly SenderSample[],
): Promise<SenderEvidence> {
	const wantedText = new Set(samples.map((s) => s.text_fingerprint));
	const wanted = new Set(samples.map((s) => s.fingerprint));
	const textCounts = new Map<string, number>();
	const matches: SenderEvidence["matches"] = new Map();
	const reader = new RawWhatsAppLineReader(dateOrder);
	const inspect = (completed: readonly CompletedMessages[]) => {
		for (const { message } of completed) {
			if (!message) continue;
			const text = distinctiveTextFingerprint(message.content);
			if (text && wantedText.has(text))
				textCounts.set(text, Math.min(2, (textCounts.get(text) ?? 0) + 1));
			const fp = MessageHashes.of(message.name).textFingerprint();
			if (wanted.has(fp)) {
				const previous = matches.get(fp);
				matches.set(fp, {
					count: previous ? 2 : 1,
					text,
					author:
						message.author === message.name.author ? message.name.author : "",
				});
			}
		}
	};
	for await (const line of lines) inspect(reader.pushLine(line));
	inspect(reader.finish());
	return { textCounts, matches };
}

/** One step of pass 2. `replaced` is what an earlier import stored in place of
 *  this and later messages; it must go, or their text is stored twice.
 *  `inLastMessage`: it is a part of the file's last message, which another export
 *  may show to be more than one message; then the part was right. */
export type WhatsAppChatStep =
	| {
			kind: "message";
			message: ParsedWhatsAppMessage;
			/** No record of an earlier import holds this message and one above it. */
			startsStored: boolean;
	  }
	| {
			kind: "replaced";
			message: { id: string; sent_at: string };
			inLastMessage: boolean;
	  };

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
	private readonly names = new MessageNames();
	private messageCount = 0;
	private readonly chatId: string;
	private readonly dateOrder: DateOrder;

	constructor(chatId: string, dateOrder: DateOrder) {
		this.chatId = chatId;
		this.dateOrder = dateOrder;
	}

	from(completed: readonly CompletedMessages[]): WhatsAppChatStep[] {
		return completed.flatMap(({ message, replaced, inLastMessage = false }) => {
			const steps: WhatsAppChatStep[] = [];
			if (replaced) {
				const fingerprint = this.names.replacedRecord(replaced.hashes);
				steps.push({
					kind: "replaced",
					message: {
						id: `${this.chatId}:${fingerprint}`,
						sent_at: replaced.sent_at,
					},
					inLastMessage,
				});
			}
			if (message) {
				steps.push({
					kind: "message",
					message: this.finishMessage(message),
					startsStored: message.startsStored,
				});
			}
			return steps;
		});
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
			id: `${this.chatId}:${this.names.message(MessageHashes.of(raw.name))}`,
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
	senderNames?: ReadonlyMap<string, string>,
): void {
	const steps = new ChatMessageSteps(chatId, dateOrder);
	const reader = new RawWhatsAppLineReader(dateOrder, senderNames);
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
	senderNames?: ReadonlyMap<string, string>,
): Promise<void> {
	const steps = new ChatMessageSteps(chatId, dateOrder);
	const reader = new RawWhatsAppLineReader(dateOrder, senderNames);
	for await (const line of lines) {
		for (const step of steps.from(reader.pushLine(line))) {
			await onStep(step);
		}
	}
	for (const step of steps.from(reader.finish())) {
		await onStep(step);
	}
}
