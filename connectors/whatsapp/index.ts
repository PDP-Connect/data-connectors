#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP WhatsApp Connector (v0.1.0)
 *
 * Auth: none (file-based). User exports chats from the WhatsApp app
 * ("Chat" → menu → Export Chat → With or Without Media) and drops .txt
 * files or WhatsApp export .zip files into WHATSAPP_EXPORT_DIR.
 *
 * Uses the community-standard WhatsApp chat-export format. We parse
 * directly (no external dep for v1) — supports iPhone + Android formats.
 *
 * WHATSAPP_EXPORT_DIR defaults to ~/.pdpp/imports/whatsapp/
 */

import { isMainModule } from "@pdpp/connector-protocol";
import { createHash } from "node:crypto";
import {
	closeSync,
	createReadStream,
	existsSync,
	fstatSync,
	openSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { makeBlobUploadGapReporter } from "../../packages/polyfill-connectors/src/blob-upload-gap.ts";
import { ZipPolicyViolationError } from "../../packages/polyfill-connectors/src/bounded-zip-archive.ts";
import {
	buildDetailCoverageMessage,
	type CollectContext,
	type EmittedMessage,
	type ProgressExtra,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	decodeSenders,
	resolveSenders,
	type SenderIdentity,
} from "./sender-identity.ts";
import { openFingerprintCursor } from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import {
	makeReferenceBlobUploader,
	type ReferenceBlobRef,
	runtimeBlobUploadAvailable,
} from "../../packages/polyfill-connectors/src/reference-blob-uploader.ts";
import { UnchangedUploads } from "../../packages/polyfill-connectors/src/unchanged-uploads.ts";
import {
	attachmentNamesIn,
	type ChatEvidence,
	DATE_ORDER_UNKNOWN,
	type DateOrder,
	extractWhatsAppChatArtifactFromFile,
	isDateOrder,
	looksLikeWhatsAppChatExport,
	mintChatId,
	nowIso,
	type ParsedWhatsAppAttachment,
	type ParsedWhatsAppMessage,
	type SampledMessage,
	type SavedChats,
	sampleUniform,
	scanSenderEvidence,
	scanWhatsAppChatIdentity,
	scanWhatsAppChatIdentityStream,
	streamWhatsAppChatMessagesAsync,
	type WhatsAppChatSummary,
	WhatsAppMessageLimitExceededError,
	WhatsAppSeveralChatsError,
	WhatsAppZipPolicyRejection,
	ZIP_EXT_RE,
} from "./parsers.ts";
import { validateRecord } from "./schemas.ts";

// ─── Fingerprinted record emission ───────────────────────────────────────────

type EmitRecord = (
	stream: string,
	record: Record<string, unknown>,
) => Promise<void>;
type EmitEvent = (event: EmittedMessage) => Promise<void>;
type EmitProgress = (message: string, extra?: ProgressExtra) => Promise<void>;
type FingerprintCursor = ReturnType<typeof openFingerprintCursor>;
interface RequestedStreams {
	has: (stream: string) => boolean;
}
interface WhatsAppCursors {
	attachments: FingerprintCursor;
	chats: FingerprintCursor;
	messages: FingerprintCursor;
}
const SUPPORTED_EXPORT_EXTENSIONS = [".txt", ".zip"] as const;
const MESSAGE_PROGRESS_INTERVAL = 500;
const ATTACHMENT_PROGRESS_INTERVAL = 25;
const STREAM_PRIORITY = ["chats", "messages", "attachments"] as const;

function isSupportedExportFile(fileName: string): boolean {
	const lower = fileName.toLowerCase();
	return SUPPORTED_EXPORT_EXTENSIONS.some((extension) =>
		lower.endsWith(extension),
	);
}

function contentTypeForFileName(fileName: string): string {
	const lower = fileName.toLowerCase();
	if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) {
		return "image/jpeg";
	}
	if (lower.endsWith(".png")) {
		return "image/png";
	}
	if (lower.endsWith(".gif")) {
		return "image/gif";
	}
	if (lower.endsWith(".webp")) {
		return "image/webp";
	}
	if (lower.endsWith(".mp4")) {
		return "video/mp4";
	}
	if (lower.endsWith(".mov")) {
		return "video/quicktime";
	}
	if (lower.endsWith(".mp3")) {
		return "audio/mpeg";
	}
	if (lower.endsWith(".m4a")) {
		return "audio/mp4";
	}
	if (lower.endsWith(".ogg") || lower.endsWith(".opus")) {
		return "audio/ogg";
	}
	if (lower.endsWith(".pdf")) {
		return "application/pdf";
	}
	if (lower.endsWith(".txt")) {
		return "text/plain";
	}
	return "application/octet-stream";
}

function firstRequestedStream(requested: RequestedStreams): string {
	return STREAM_PRIORITY.find((stream) => requested.has(stream)) ?? "chats";
}

function uploadBlob(args: {
	bytes: Buffer;
	connectorId: string;
	mimeType: string;
	recordKey: string;
	stream: string;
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
		connectorId: args.connectorId,
		content: [args.bytes],
		mimeType: args.mimeType,
		recordKey: args.recordKey,
		stream: args.stream,
	});
}

// Iterative walk with no depth or entry-count cut: an export deep in a
// large folder tree is found, never silently skipped. Sequential readdir
// awaits (sequential file reads only); symlinked directories are not
// followed (Dirent.isDirectory() is false for them), so cycles cannot
// loop the walk. An unreadable directory throws, as before -- loud, not
// a silent gap -- so no bound remains that would need a reported skip.
async function discoverExportFiles(importDir: string): Promise<string[]> {
	const found: string[] = [];
	const stack: string[] = [importDir];
	while (stack.length > 0) {
		const dir = stack.pop() as string;
		const entries = await readdir(dir, { withFileTypes: true });
		for (const entry of entries) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) {
				stack.push(path);
			} else if (entry.isFile() && isSupportedExportFile(entry.name)) {
				found.push(path);
			}
		}
	}
	return [...new Set(found)].sort();
}

/** One chat, as all its exports of this run together show it. */
type ChatOverview = Pick<
	WhatsAppChatSummary,
	| "chatId"
	| "firstSentAt"
	| "lastSentAt"
	| "messageCount"
	| "participants"
	| "title"
>;

/** An old and a new export may lie side by side. The fuller one speaks for the
 *  chat, but no export hides what another one shows. */
function overviewOfBoth(a: ChatOverview, b: ChatOverview): ChatOverview {
	const [fuller, other] = b.messageCount > a.messageCount ? [b, a] : [a, b];
	const times = [a, b]
		.flatMap(({ firstSentAt, lastSentAt }) => [firstSentAt, lastSentAt])
		.filter((time) => time !== null)
		.sort();
	return {
		...fuller,
		firstSentAt: times[0] ?? null,
		lastSentAt: times.at(-1) ?? null,
		participants: [...new Set([...fuller.participants, ...other.participants])],
	};
}

/**
 * Stored records that messages of this run replace. An old and a new export of
 * one chat can disagree about such a record, so this is settled only once every
 * file was read.
 */
class ReplacedRecords {
	private readonly kept = new Set<string>();
	private readonly replaced = new Map<string, string>();
	private readonly partsOfLastMessages = new Map<string, string>();
	private readonly replacedByThisFile = new Map<string, string>();
	/** The records that the messages since the last `startsStored` replace. They
	 *  go only when each of those messages has a record: a stored message may
	 *  hold the text of all of them. */
	private readonly replacedByThese = new Map<string, string>();
	private readonly partsOfThisLastMessage = new Map<string, string>();
	private allOfTheseStored = true;

	/** `stored`: the record is usable and this sync may send it. */
	message(id: string, startsStored: boolean, stored: boolean): void {
		if (startsStored) this.settleThese();
		this.allOfTheseStored &&= stored;
		// A file can have a message again that it replaced further up.
		this.kept.add(id);
		this.replacedByThisFile.delete(id);
		this.replacedByThese.delete(id);
	}

	replace(id: string, sentAt: string, inLastMessage: boolean): void {
		const ids = inLastMessage
			? this.partsOfThisLastMessage
			: this.replacedByThese;
		ids.set(id, sentAt);
	}

	private settleThese(): void {
		if (this.allOfTheseStored) {
			for (const [id, sentAt] of this.replacedByThese) {
				this.replacedByThisFile.set(id, sentAt);
			}
		}
		this.replacedByThese.clear();
		this.allOfTheseStored = true;
	}

	endFile(): void {
		// The last message of the file is one of these.
		const lastStored = this.allOfTheseStored;
		this.settleThese();
		if (lastStored) {
			for (const [id, sentAt] of this.partsOfThisLastMessage) {
				this.partsOfLastMessages.set(id, sentAt);
			}
		}
		this.partsOfThisLastMessage.clear();
		for (const [id, sentAt] of this.replacedByThisFile) {
			this.replaced.set(id, sentAt);
		}
		this.replacedByThisFile.clear();
	}

	/** Ids and times. What stands in the last message of a file can be a message
	 *  of its own in another file: an export that goes on shows it, or the same
	 *  words were sent twice. So it goes only when every file was read and none
	 *  has it. */
	settle(everyFileRead: boolean): ReadonlyMap<string, string> {
		if (everyFileRead) {
			for (const [id, sentAt] of this.partsOfLastMessages) {
				if (!this.kept.has(id)) this.replaced.set(id, sentAt);
			}
		}
		return this.replaced;
	}
}

async function emitChatRecord(
	summary: ChatOverview,
	chatsCursor: FingerprintCursor,
	emitRecord: EmitRecord,
): Promise<void> {
	const record = {
		id: summary.chatId,
		title: summary.title,
		participants: summary.participants,
		message_count: summary.messageCount,
		first_message_date: summary.firstSentAt,
		last_message_date: summary.lastSentAt,
	};
	if (chatsCursor.shouldEmit(record)) {
		await emitRecord("chats", record);
	}
}

/**
 * Links attachment records back to the message that referenced them. Built
 * INLINE during the same pass-2 message stream that emits message records, so
 * no message corpus is materialized: a message names at most one file in each
 * of the two shapes WhatsApp writes, and only a name this export really has
 * counts.
 */
class AttachmentMessageLinkIndex {
	private readonly messageIds = new Map<string, string | null>();

	constructor(attachments: readonly ParsedWhatsAppAttachment[]) {
		for (const { filename } of attachments) {
			this.messageIds.set(filename.toLowerCase(), null);
		}
	}

	/** Whether the message carries one of this export's files. */
	observe(message: ParsedWhatsAppMessage): boolean {
		if (this.messageIds.size === 0) {
			return false;
		}
		const names = attachmentNamesIn(message.content)
			.map((name) => name.toLowerCase())
			.filter((name) => this.messageIds.has(name));
		for (const name of names) {
			this.messageIds.set(name, this.messageIds.get(name) ?? message.id);
		}
		return names.length > 0;
	}

	messageIdFor(filename: string): string | null {
		return this.messageIds.get(filename.toLowerCase()) ?? null;
	}
}

interface MessageStreamSummary {
	attachmentLinkIndex: AttachmentMessageLinkIndex;
	emitted: number;
	processed: number;
}

/**
 * Pass 2's message emission: streams the chat's lines a second time (a
 * fresh read, not the pass-1 array) with the FINAL resolved chatId, and
 * emits one message record at a time -- at most one message's worth of
 * state (plus the bounded attachment-link index) is ever in memory.
 */
async function emitMessageRecords(
	chatId: string,
	dateOrder: DateOrder,
	lines: AsyncIterable<string> | Iterable<string>,
	attachments: readonly ParsedWhatsAppAttachment[],
	requestMessages: boolean,
	messagesCursor: FingerprintCursor,
	replacedRecords: ReplacedRecords,
	isRecordSelected: CollectContext["isRecordSelected"],
	emitRecord: EmitRecord,
	progress: EmitProgress,
	exportOrdinal: number,
	exportTotal: number,
	senderNames: ReadonlyMap<string, string>,
): Promise<MessageStreamSummary> {
	let emitted = 0;
	let processed = 0;
	const attachmentLinkIndex = new AttachmentMessageLinkIndex(attachments);

	await streamWhatsAppChatMessagesAsync(
		lines,
		chatId,
		dateOrder,
		async (step) => {
			if (step.kind === "replaced") {
				if (requestMessages) {
					const { id, sent_at } = step.message;
					replacedRecords.replace(id, sent_at, step.inLastMessage);
				}
				return;
			}
			const m = step.message;
			const carriesFile = attachmentLinkIndex.observe(m);
			processed += 1;
			if (requestMessages) {
				const record = {
					id: m.id,
					chat_id: chatId,
					author: m.author,
					content: m.content,
					has_attachment: carriesFile || !!m.has_attachment,
					sent_at: m.sent_at,
				};
				replacedRecords.message(
					m.id,
					step.startsStored,
					validateRecord("messages", record).ok &&
						(isRecordSelected?.("messages", record) ?? true),
				);
				if (messagesCursor.shouldEmit(record)) {
					await emitRecord("messages", record);
					emitted += 1;
				}
			}
			if (processed % MESSAGE_PROGRESS_INTERVAL === 0) {
				await progress(
					`Processed ${processed} WhatsApp messages from export ${exportOrdinal} of ${exportTotal}.`,
					{
						count: processed,
						stream: "messages",
						total: processed,
					},
				);
			}
		},
		senderNames,
	);
	replacedRecords.endFile();

	// Streaming means the TOTAL message count is only known once the stream
	// ends (unlike the old array-based design, which knew it upfront) -- a
	// final tick here guarantees a "count === total" completion signal even
	// when `processed` doesn't land on MESSAGE_PROGRESS_INTERVAL, matching
	// the pre-streaming contract's guaranteed last-tick-at-100%.
	if (processed % MESSAGE_PROGRESS_INTERVAL !== 0) {
		await progress(
			`Processed ${processed} of ${processed} WhatsApp messages from export ${exportOrdinal} of ${exportTotal}.`,
			{
				count: processed,
				stream: "messages",
				total: processed,
			},
		);
	}

	return { attachmentLinkIndex, emitted, processed };
}

/**
 * A successfully-recognized export, ready for two-pass processing.
 * `linesForPass` returns a FRESH line source each call -- pass 1
 * (identity scan) and pass 2 (message emission) each call it once, so
 * neither pass depends on the other having buffered anything. For the zip
 * path this decodes the chat entry line by line in chunks (no size gate);
 * for the .txt path it opens a fresh
 * createReadStream/readline pair over the file.
 */
interface ParsedExportSource {
	attachments: readonly ParsedWhatsAppAttachment[];
	/** Caller MUST call this once done consuming `attachments` (each
	 *  attachment's `data()` reads lazily from the underlying fd — closing it
	 *  before every attachment has been read would make those data() calls
	 *  fail). Safe to call even if no attachments were ever read. */
	closeSource: () => void;
	fileTitle: string;
	linesForPass: () => AsyncIterable<string> | Iterable<string>;
}

/**
 * Zip path: the archive is read via a file descriptor and
 * extractWhatsAppChatArtifactFromFile (bounded-zip-archive.ts's file-backed
 * reader) -- the archive's bytes are never buffered whole. The chat .txt
 * entry found inside is decoded line by line in chunks (parsers.ts), so
 * a very large chat imports instead of being skipped; media attachments
 * are returned lazily
 * (data() per entry, read one at a time during emission -- see
 * emitAttachmentRecords) and never held all at once.
 *
 * Opens a file descriptor for the zip and keeps it open across the return —
 * `artifact.mediaFiles[i].data()` (bounded-zip-archive.ts's lazy ZipEntry
 * accessor) reads from this SAME fd on demand, later, during attachment
 * emission. Closing the fd here (before every attachment has actually been
 * read) would make every data() call fail. `closeSource` is the caller's
 * signal to close it once attachment consumption for this export is fully
 * done.
 */
async function parseZipExportFile(
	fileName: string,
	emit: EmitEvent,
	exportOrdinal: number,
	exportTotal: number,
	skipStream: string,
): Promise<{ closeSource: () => void; source: ParsedExportSource | null }> {
	const fileSize = statSync(fileName).size;
	const fd = openSync(fileName, "r");
	const closeSource = () => closeSync(fd);
	let artifact: ReturnType<typeof extractWhatsAppChatArtifactFromFile>;
	try {
		artifact = extractWhatsAppChatArtifactFromFile(fileName, fd, fileSize);
	} catch (err) {
		if (err instanceof WhatsAppSeveralChatsError) {
			closeSource();
			await emit({
				message: `Skipped WhatsApp export ${exportOrdinal} of ${exportTotal}: ${err.message}`,
				reason: "several_chats_in_export",
				stream: skipStream,
				type: "SKIP_RESULT",
			});
			return { closeSource: () => undefined, source: null };
		}
		if (err instanceof WhatsAppZipPolicyRejection) {
			closeSource();
			await emit({
				message: `Skipped WhatsApp export ${exportOrdinal} of ${exportTotal}: exceeds the safe archive read policy (${err.message}).`,
				reason: "import_exceeds_bounded_read_policy",
				stream: skipStream,
				type: "SKIP_RESULT",
			});
			return { closeSource: () => undefined, source: null };
		}
		closeSource();
		throw err;
	}
	if (!artifact) {
		closeSource();
		await emit({
			message: `Skipped WhatsApp export ${exportOrdinal} of ${exportTotal}: not a supported chat export.`,
			reason: "unsupported_export",
			stream: skipStream,
			type: "SKIP_RESULT",
		});
		return { closeSource: () => undefined, source: null };
	}
	return {
		closeSource,
		source: {
			attachments: artifact.mediaFiles,
			closeSource,
			fileTitle: artifact.chatFileName,
			linesForPass: () => artifact.chatLines(),
		},
	};
}

type TxtParseOutcome =
	| { kind: "empty" }
	| { kind: "parsed"; source: ParsedExportSource; summary: WhatsAppChatSummary }
	| { kind: "too_large"; reason: string }
	| { kind: "unsupported" };

/**
 * Reads from a PINNED file descriptor, not a fresh path-based open. Pass 1
 * and pass 2 both call this against the SAME fd (opened once in
 * `parseTxtExportFile` and kept open for the export's whole lifetime, like
 * the zip path's `closeSource` fd) with an explicit `start: 0` so each call
 * independently reads the file from the beginning without depending on the
 * fd's OS-level cursor position left over from a prior read. Because both
 * passes read through one fd tied to one inode, there is no second
 * path-based lookup left to race: a concurrent rename/replace of the
 * staging path between passes cannot swap which file pass 2 reads (that
 * inode is already open), and `identitySnapshot`'s (size, mtimeMs) pin
 * (checked by the caller against a second fstat right before pass 2) closes
 * the remaining window where the SAME inode is mutated in place between
 * passes.
 */
async function* pinnedFdLines(fd: number): AsyncGenerator<string> {
	const stream = createReadStream("", {
		autoClose: false,
		encoding: "utf8",
		fd,
		start: 0,
	});
	const lines = createInterface({
		crlfDelay: Number.POSITIVE_INFINITY,
		input: stream,
	});
	try {
		yield* lines;
	} finally {
		// A pass that ends early leaves a read under way, and the caller closes
		// the fd. That read then fails, which must not end the whole sync.
		lines.on("error", () => undefined);
	}
}

interface TxtFileIdentity {
	readonly mtimeMs: number;
	readonly size: number;
}

function txtFileIdentitySnapshot(fd: number): TxtFileIdentity {
	const stat = fstatSync(fd);
	return { mtimeMs: stat.mtimeMs, size: stat.size };
}

class TxtArtifactChangedError extends Error {
	constructor() {
		super(
			`A WhatsApp export changed on disk between the identity scan and message emission passes; refusing to emit against inconsistent content.`,
		);
		this.name = "TxtArtifactChangedError";
	}
}

/**
 * Test-only, opt-in synchronous barrier between pass 1 finishing and pass 2's
 * identity re-check. The test observes the ready marker, rewrites the staged
 * file, and creates the release marker. This makes the mutation land at the
 * exact boundary rather than guessing subprocess startup time. No-op in
 * production (PDPP_TEST_TXT_TOCTOU_BARRIER_DIR unset). Blocking (Atomics.wait),
 * not async, because `linesForPass` is a synchronous call in the production
 * API (mirrored by the zip path's sync `splitWhatsAppChatLines`); an async
 * version would leak into every caller's signature for a test-only concern.
 */
function testOnlyTxtToctouBarrier(): void {
	const barrierDir = process.env.PDPP_TEST_TXT_TOCTOU_BARRIER_DIR;
	if (!barrierDir) {
		return;
	}
	const readyPath = join(barrierDir, "pass-1-complete");
	const releasePath = join(barrierDir, "release-pass-2");
	writeFileSync(readyPath, `${String(process.pid)}\n`, { flag: "wx" });

	const deadline = Date.now() + 10_000;
	const waitCell = new Int32Array(new SharedArrayBuffer(4));
	while (!existsSync(releasePath)) {
		if (Date.now() >= deadline) {
			throw new Error(
				"timed out waiting for the WhatsApp .txt TOCTOU test barrier release",
			);
		}
		Atomics.wait(waitCell, 0, 0, 10);
	}
}

/**
 * .txt path: pass 1 (identity scan) streams line-by-line from disk via
 * readline over a createReadStream, never materializing the whole file as
 * one string. Zero-byte files and files with no parseable message line are
 * distinguished explicitly (empty vs. unsupported), matching the
 * pre-streaming contract.
 *
 * A single fd is opened here and kept open for the export's whole
 * lifetime (mirroring the zip path's `closeSource` contract exactly,
 * instead of the .txt path being a special case). Both
 * `scanWhatsAppChatIdentityStream` (pass 1, here) and pass 2's
 * `linesForPass()` (run later by the caller, via `pinnedFdLines`) read
 * from this SAME fd/inode with an explicit `start: 0` each time, closing
 * the TOCTOU window a fresh path-based `createReadStream(fileName)` per
 * pass would leave open: a concurrent re-upload reusing this staging
 * filename, or this connector's own boot sweep touching the staging
 * directory, could otherwise make pass 2 read different bytes than pass 1
 * scanned. `identitySnapshot` additionally pins (size, mtimeMs) at the end
 * of pass 1; the caller re-checks it against a fresh fstat immediately
 * before starting pass 2 and refuses to emit (TxtArtifactChangedError) if
 * the SAME inode was mutated in place between passes -- a lower-probability
 * residual the fd pin alone does not close, since fstat on an already-open
 * fd still reflects a concurrent write to that same file.
 */
async function parseTxtExportFile(
	fileName: string,
	savedChats: SavedChats,
): Promise<TxtParseOutcome> {
	if (statSync(fileName).size === 0) {
		return { kind: "empty" };
	}
	const fd = openSync(fileName, "r");
	const closeSource = () => closeSync(fd);
	let sawExportShapedLine = false;
	async function* sniffedLines(
		rawLines: AsyncIterable<string>,
	): AsyncGenerator<string> {
		for await (const line of rawLines) {
			if (!sawExportShapedLine && looksLikeWhatsAppChatExport(line)) {
				sawExportShapedLine = true;
			}
			yield line;
		}
	}
	try {
		const summary = await scanWhatsAppChatIdentityStream(
			basename(fileName),
			() => sniffedLines(pinnedFdLines(fd)),
			savedChats,
		);
		if (!sawExportShapedLine || summary.messageCount === 0) {
			closeSource();
			return { kind: "unsupported" };
		}
		const identitySnapshot = txtFileIdentitySnapshot(fd);
		let firstReadAfterScan = true;
		return {
			kind: "parsed",
			source: {
				attachments: [],
				closeSource,
				fileTitle: basename(fileName),
				linesForPass: () => {
					if (firstReadAfterScan) {
						testOnlyTxtToctouBarrier();
						firstReadAfterScan = false;
					}
					const current = txtFileIdentitySnapshot(fd);
					if (
						current.size !== identitySnapshot.size ||
						current.mtimeMs !== identitySnapshot.mtimeMs
					) {
						throw new TxtArtifactChangedError();
					}
					return pinnedFdLines(fd);
				},
			},
			summary,
		};
	} catch (err) {
		closeSource();
		if (err instanceof WhatsAppMessageLimitExceededError) {
			return { kind: "too_large", reason: err.message };
		}
		throw err;
	}
}

/** A chat summary whose dates can be read. */
type DatedChatSummary = WhatsAppChatSummary & { dateOrder: DateOrder };

function hasDateOrder(
	summary: WhatsAppChatSummary,
): summary is DatedChatSummary {
	return summary.dateOrder !== null;
}

interface ParseExportOutcome {
	closeSource: () => void;
	result: { source: ParsedExportSource; summary: DatedChatSummary } | null;
	/** Set when the file was read but its dates have two readings: what it
	 *  holds is known and counted, and only the person can settle it. */
	undated?: { attachments: number; messages: number };
}

async function finishParseExport(
	source: ParsedExportSource,
	summary: WhatsAppChatSummary,
	emit: EmitEvent,
	exportOrdinal: number,
	exportTotal: number,
	skipStream: string,
): Promise<ParseExportOutcome> {
	if (hasDateOrder(summary)) {
		return { closeSource: source.closeSource, result: { source, summary } };
	}
	source.closeSource();
	const skipped = await skipParseExport(
		emit,
		`Skipped WhatsApp export ${exportOrdinal} of ${exportTotal}: ${DATE_ORDER_UNKNOWN}`,
		"date_order_unknown",
		skipStream,
	);
	return {
		...skipped,
		undated: {
			attachments: source.attachments.length,
			messages: summary.messageCount + summary.unreadLineCount,
		},
	};
}

async function skipParseExport(
	emit: EmitEvent,
	message: string,
	reason: string,
	skipStream: string,
	closeSource: () => void = () => undefined,
): Promise<ParseExportOutcome> {
	await emit({ message, reason, stream: skipStream, type: "SKIP_RESULT" });
	return { closeSource, result: null };
}

async function parseZipExportOutcome(
	fileName: string,
	emit: EmitEvent,
	exportOrdinal: number,
	exportTotal: number,
	skipStream: string,
	savedChats: SavedChats,
): Promise<ParseExportOutcome> {
	const zipResult = await parseZipExportFile(
		fileName,
		emit,
		exportOrdinal,
		exportTotal,
		skipStream,
	);
	if (!zipResult.source) {
		return { closeSource: zipResult.closeSource, result: null };
	}
	const { fileTitle, linesForPass } = zipResult.source;
	// The zip path's identity scan runs over the already-bounded,
	// already-in-memory chat text (see parseZipExportFile) -- cheap to
	// re-split for pass 1 here, since it never re-reads the archive.
	// linesForPass()'s return type is widened to also cover the .txt path's
	// async source; the zip source always returns a plain sync Iterable in
	// practice, so this cast is safe.
	let summary: WhatsAppChatSummary;
	try {
		summary = scanWhatsAppChatIdentity(
			fileTitle,
			linesForPass as () => Iterable<string>,
			savedChats,
		);
	} catch (err) {
		zipResult.closeSource();
		if (err instanceof WhatsAppMessageLimitExceededError) {
			return skipParseExport(
				emit,
				`Skipped WhatsApp export ${exportOrdinal} of ${exportTotal}: ${err.message}.`,
				"import_exceeds_bounded_read_policy",
				skipStream,
			);
		}
		throw err;
	}
	if (summary.messageCount === 0) {
		zipResult.closeSource();
		return skipParseExport(
			emit,
			`Skipped WhatsApp export ${exportOrdinal} of ${exportTotal}: not a supported chat export.`,
			"unsupported_export",
			skipStream,
		);
	}
	return finishParseExport(
		zipResult.source,
		summary,
		emit,
		exportOrdinal,
		exportTotal,
		skipStream,
	);
}

async function parseTxtExportOutcome(
	fileName: string,
	emit: EmitEvent,
	exportOrdinal: number,
	exportTotal: number,
	skipStream: string,
	savedChats: SavedChats,
): Promise<ParseExportOutcome> {
	const txtOutcome = await parseTxtExportFile(fileName, savedChats);
	const noopClose = () => undefined;
	if (txtOutcome.kind === "empty") {
		return skipParseExport(
			emit,
			`Skipped WhatsApp export ${exportOrdinal} of ${exportTotal}: the file is empty or unreadable.`,
			"empty_export",
			skipStream,
			noopClose,
		);
	}
	if (txtOutcome.kind === "too_large") {
		return skipParseExport(
			emit,
			`Skipped WhatsApp export ${exportOrdinal} of ${exportTotal}: ${txtOutcome.reason}.`,
			"import_exceeds_bounded_read_policy",
			skipStream,
			noopClose,
		);
	}
	if (txtOutcome.kind === "unsupported") {
		return skipParseExport(
			emit,
			`Skipped WhatsApp export ${exportOrdinal} of ${exportTotal}: not a supported chat export.`,
			"unsupported_export",
			skipStream,
			noopClose,
		);
	}
	return finishParseExport(
		txtOutcome.source,
		txtOutcome.summary,
		emit,
		exportOrdinal,
		exportTotal,
		skipStream,
	);
}

/**
 * `closeSource` MUST be called by the caller once done consuming the
 * returned source's attachments (see ParsedExportSource), whatever the file
 * type.
 */
async function parseExportFile(
	fileName: string,
	emit: EmitEvent,
	progress: EmitProgress,
	exportOrdinal: number,
	exportTotal: number,
	skipStream: string,
	savedChats: SavedChats,
): Promise<ParseExportOutcome> {
	await progress(
		`Reading WhatsApp export ${exportOrdinal} of ${exportTotal}.`,
		{
			count: exportOrdinal,
			total: exportTotal,
		},
	);
	let outcome: ParseExportOutcome;
	try {
		outcome = ZIP_EXT_RE.test(fileName)
			? await parseZipExportOutcome(
					fileName,
					emit,
					exportOrdinal,
					exportTotal,
					skipStream,
					savedChats,
				)
			: await parseTxtExportOutcome(
					fileName,
					emit,
					exportOrdinal,
					exportTotal,
					skipStream,
					savedChats,
				);
	} catch (err) {
		// The system refused to read this one file; the others may be fine.
		if ((err as NodeJS.ErrnoException)?.syscall) {
			return skipParseExport(
				emit,
				`Skipped WhatsApp export ${exportOrdinal} of ${exportTotal}: the file is empty or unreadable.`,
				"empty_export",
				skipStream,
			);
		}
		throw err;
	}
	if (!outcome.result) {
		return outcome;
	}
	await progress(
		`Parsed WhatsApp export ${exportOrdinal} of ${exportTotal}: ${outcome.result.summary.messageCount} messages and ${outcome.result.source.attachments.length} media file(s).`,
		{
			count: exportOrdinal,
			total: exportTotal,
		},
	);
	return outcome;
}

function attachmentRecordId(
	chatId: string,
	filename: string,
	bytes: Buffer,
): string {
	const sha = createHash("sha256").update(bytes).digest("hex");
	const suffix = createHash("sha256")
		.update(`${filename}:${sha}`)
		.digest("hex")
		.slice(0, 16);
	return `${chatId}:attachment:${suffix}`;
}

/**
 * Which media files are stored, so that importing a chat again uploads only what
 * is new or changed. An import need not hold every chat: what is saved for files
 * that are not in this one stays, because the server keeps those files too.
 */
class StoredMedia {
	readonly #isRecordSelected: CollectContext["isRecordSelected"];
	readonly #met = new Set<string>();
	readonly #saved: Record<string, unknown>;
	readonly #uploads: UnchangedUploads;

	constructor(
		state: Record<string, unknown>,
		isRecordSelected: CollectContext["isRecordSelected"],
		collectionMode: string | undefined,
	) {
		const saved = (state.attachments as { uploads?: unknown } | undefined)
			?.uploads;
		this.#isRecordSelected = isRecordSelected;
		this.#saved = { ...(saved && typeof saved === "object" ? saved : {}) };
		this.#uploads = new UnchangedUploads(saved, collectionMode);
	}

	isUnchanged(id: string, said: Record<string, unknown>): boolean {
		const key = mediaKey(id);
		this.#met.add(key);
		return this.#uploads.isUnchanged(key, said);
	}

	/** After the record was sent, or was found to be the stored one. */
	remember(
		record: Record<string, unknown>,
		said: Record<string, unknown>,
	): void {
		if (
			record.blob_ref &&
			(this.#isRecordSelected?.("attachments", record) ?? true) &&
			// A record that fails its check was reported, not stored.
			validateRecord("attachments", record).ok
		) {
			this.#uploads.remember(mediaKey(String(record.id)), said);
		}
	}

	toState(): Record<string, unknown> {
		const notMet = Object.entries(this.#saved).filter(
			([key]) => !this.#met.has(key),
		);
		return { ...Object.fromEntries(notMet), ...this.#uploads.toState() };
	}
}

/** `UnchangedUploads` tells files apart by the first 16 characters. In a record
 *  id those are the chat, so all files of a chat would be one. */
function mediaKey(id: string): string {
	return createHash("sha256").update(id).digest("hex").slice(0, 16);
}

/**
 * Reads, uploads, and builds the record for ONE attachment. Returns why not
 * if the attachment's data() throws (oversized per policy, or damaged) —
 * that is a per-attachment skip, not a whole-export failure. Bytes are read
 * here and go out of scope once this function returns; attachments are
 * handled strictly one at a time, so memory use is bounded by the largest
 * single attachment, not the sum of every attachment in the archive.
 */
async function buildAttachmentRecord(
	chatId: string,
	attachment: ParsedWhatsAppAttachment,
	attachmentLinkIndex: AttachmentMessageLinkIndex,
	storedMedia: StoredMedia,
	reportBlobUploadGap: () => Promise<void>,
): Promise<
	| { record: Record<string, unknown>; said: Record<string, unknown> }
	| "damaged"
	| "too_large"
	| "unchanged"
> {
	let bytes: Buffer;
	try {
		bytes = attachment.data();
	} catch (err) {
		return err instanceof ZipPolicyViolationError ? "too_large" : "damaged";
	}
	const id = attachmentRecordId(chatId, attachment.filename, bytes);
	const contentType = contentTypeForFileName(attachment.filename);
	const said = {
		id,
		chat_id: chatId,
		content_sha256: createHash("sha256").update(bytes).digest("hex"),
		content_type: contentType,
		filename: attachment.filename,
		message_id: attachmentLinkIndex.messageIdFor(attachment.filename),
		size_bytes: bytes.byteLength,
	};
	if (storedMedia.isUnchanged(id, said)) {
		return "unchanged";
	}
	let blobRef: ReferenceBlobRef | null = null;
	let hydrationStatus: "deferred" | "failed" | "hydrated" = "deferred";
	let hydrationError: string | null = null;
	try {
		await reportBlobUploadGap();
		blobRef = await uploadBlob({
			bytes,
			connectorId: "https://registry.pdpp.dev/connectors/whatsapp",
			mimeType: contentType,
			recordKey: id,
			stream: "attachments",
		});
		if (blobRef) {
			hydrationStatus = "hydrated";
		}
	} catch (err) {
		hydrationStatus = "failed";
		hydrationError =
			err instanceof Error ? err.message : "Attachment blob upload failed.";
	}
	const record = {
		...said,
		blob_ref: blobRef,
		content_sha256: blobRef?.sha256 ?? said.content_sha256,
		content_type: blobRef?.mime_type ?? contentType,
		hydration_error: hydrationError,
		hydration_status: hydrationStatus,
		size_bytes: blobRef?.size_bytes ?? bytes.byteLength,
	};
	return { record, said };
}

async function emitAttachmentRecords(
	chatId: string,
	attachments: readonly ParsedWhatsAppAttachment[],
	attachmentLinkIndex: AttachmentMessageLinkIndex,
	attachmentsCursor: FingerprintCursor,
	storedMedia: StoredMedia,
	emitRecord: EmitRecord,
	progress: EmitProgress,
	exportOrdinal: number,
	exportTotal: number,
	emit: EmitEvent,
	reportBlobUploadGap: () => Promise<void>,
): Promise<{ covered: number; emitted: number; processed: number }> {
	let emitted = 0;
	let refused = 0;
	const skipped = { damaged: 0, too_large: 0 };
	for (let index = 0; index < attachments.length; index += 1) {
		const attachment = attachments[index];
		if (!attachment) {
			continue;
		}
		const built = await buildAttachmentRecord(
			chatId,
			attachment,
			attachmentLinkIndex,
			storedMedia,
			reportBlobUploadGap,
		);
		if (built === "damaged" || built === "too_large") {
			skipped[built] += 1;
			continue;
		}
		if (built !== "unchanged") {
			const { record, said } = built;
			if (record.hydration_status === "failed") {
				refused += 1;
			}
			if (attachmentsCursor.shouldEmit(record)) {
				await emitRecord("attachments", record);
				emitted += 1;
			}
			storedMedia.remember(record, said);
		}
		const processed = index + 1;
		if (
			processed % ATTACHMENT_PROGRESS_INTERVAL === 0 ||
			processed === attachments.length
		) {
			await progress(
				`Processed ${processed} of ${attachments.length} WhatsApp media file(s) from export ${exportOrdinal} of ${exportTotal}.`,
				{
					count: processed,
					stream: "attachments",
					total: attachments.length,
				},
			);
		}
	}
	if (skipped.damaged > 0) {
		await emit({
			type: "SKIP_RESULT",
			stream: "attachments",
			reason: "media_damaged",
			message: `${skipped.damaged} media file(s) in WhatsApp export ${exportOrdinal} of ${exportTotal} are damaged and were not imported.`,
		});
	}
	if (skipped.too_large > 0) {
		await emit({
			type: "SKIP_RESULT",
			stream: "attachments",
			reason: "media_exceeds_bounded_read_policy",
			message: `${skipped.too_large} media file(s) in WhatsApp export ${exportOrdinal} of ${exportTotal} exceeded the archive read policy and were not imported.`,
		});
	}
	// `covered` excludes media that could not be read. The runtime's coverage
	// contract is explicit that a weighed-but-dropped item belongs to neither the
	// collected nor the covered count, so counting the raw discovered length here
	// would report a chat with skipped media as fully covered. The same goes for a
	// file whose upload was refused.
	return {
		covered:
			attachments.length - skipped.damaged - skipped.too_large - refused,
		emitted,
		processed: attachments.length,
	};
}

/**
 * An attachment record without its file never replaces a stored record: that one
 * may have the file, and an upload that is not possible today says nothing about
 * it. A saved fingerprint proves that a record is stored.
 */
export function neverEmptying(cursor: FingerprintCursor): FingerprintCursor {
	const left = new Map<string, string>();
	const sentWithFile = new Set<string>();
	return {
		...cursor,
		shouldEmit(record) {
			const id = String(record.id);
			if (record.blob_ref) {
				sentWithFile.add(id);
				return cursor.shouldEmit(record);
			}
			const stored = cursor.priorFingerprint(id);
			if (stored) left.set(id, stored);
			return !stored && !sentWithFile.has(id) && cursor.shouldEmit(record);
		},
		// A later text-only export is not evidence an earlier attachment was
		// deleted. Keep its fingerprint to protect an already hydrated blob.
		dropUnseenIds: () => {},
		// A successful current file supersedes the prior fallback fingerprint.
		toState: () => ({ ...Object.fromEntries(left), ...cursor.toState() }),
	};
}

function openWhatsAppCursors(
	state: Record<string, unknown>,
	isRecordSelected: CollectContext["isRecordSelected"],
	collectionMode?: CollectContext["collectionMode"],
): WhatsAppCursors {
	// The runtime withholds a record the grant leaves out. Pass it on without
	// fingerprinting it, or a later sync that includes it would skip it as
	// already sent.
	const openCursor = (stream: keyof WhatsAppCursors): FingerprintCursor => {
		const cursor = openFingerprintCursor(state[stream], {
			// Attachments may be a poorer fallback when blob hydration fails.
			collectionMode: stream === "attachments" ? undefined : collectionMode,
		});
		return {
			...cursor,
			shouldEmit: (record) =>
				!(isRecordSelected?.(stream, record) ?? true) ||
				cursor.shouldEmit(record),
		};
	};
	return {
		attachments: neverEmptying(openCursor("attachments")),
		chats: openCursor("chats"),
		messages: openCursor("messages"),
	};
}

// ─── Chat identity reconciliation (STATE-persisted, connection-owned) ──────
//
// See parsers.ts's module comment above deriveChatIdentityKey for why no
// content-only signal is a defensible unique chat id.
//
// A FIRST DRAFT of this cursor mapped identityKey -> ONE chatId directly
// (first-seen wins, every later export sharing that identityKey reused the
// same chatId). That is wrong: two DIFFERENT chats can share an identical
// participant list (e.g. a group is left and an unrelated new group is
// created with the same people), and that draft would have SILENTLY MERGED
// their records under one chatId -- a confidently-wrong data corruption,
// not a stability fix. Caught before shipping.
//
// This cursor instead keeps a list of ALIASES per identityKey. Each alias
// remembers the chatId it was minted for AND a bounded sample of message
// fingerprints (time and text, see parsers.ts's SampledMessage) already
// seen under that chatId. Resolving a new export:
//   1. Compute this export's own message fingerprints.
//   2. For each existing alias, count how much of its stored sample this
//      export has.
//   3. Several messages, and most of the sample that falls in this export's
//      period -> STRONG match -> reuse that alias's chatId. This is the
//      common re-export case: filename changed, date range changed, but
//      the chat's actual message content overlaps with what was seen
//      before. One shared message is not enough: a person can send the same
//      few lines to two groups in the same minute. Two are enough only when
//      nothing speaks against it (see partsOfOneChat): messages that disappear
//      after a while can leave no more than that in common.
//      The participant list changes too, when a new person speaks or a
//      contact is renamed, so aliases of OTHER keys are looked at as well.
//   4. No such overlap with ANY existing alias (including zero prior
//      aliases, i.e. first sight) -> mint a NEW, DISTINCT alias/chatId. If
//      this identityKey already had at least one other alias, this is the
//      ambiguous same-participants-different-chat case -- surfaced via
//      `ambiguous` on the resolution result rather than merged silently.
//
// This does not (and cannot, from file content alone) prove two exports
// are the same chat with certainty -- it proves EITHER "definite content
// overlap" (safe to merge) OR "no evidence of overlap, kept distinct,
// flagged" (safe default: never merge on absence of evidence). If a chat's
// content genuinely never overlaps across exports (e.g. two completely
// disjoint date-range exports of the same real chat, no shared message),
// this design conservatively treats them as distinct aliases rather than
// guessing -- an honest limitation, not silently resolved.
//
// Sampling: fingerprint samples (both the initial per-export sample from
// parsers.ts's scanWhatsAppChatIdentity and the grown sample below, when an
// existing alias picks up new fingerprints from a matching run) use
// RESERVOIR sampling (parsers.ts's sampleUniform/ReservoirSampler) -- an
// unbiased uniform-random sample, not the fixed-STRIDE sampling this module
// used before. Fixed-stride picks evenly-spaced INDICES; on a large chat
// with a genuine but narrow overlap window (e.g. only messages 500-520 out
// of 2M are shared between two exports), a fixed stride can land on none of
// them, producing a FALSE NEGATIVE -- two exports of the same real chat get
// treated as distinct, unmerged aliases. Reservoir sampling gives every
// message an equal chance of being in the sample regardless of position,
// closing that blind spot.
//
// Alias-list growth: capped at MAX_ALIASES_PER_IDENTITY_KEY (see below) --
// every reservoir-sampling false negative (a real re-export that, by bad
// luck, shares no fingerprint with the persisted sample) would otherwise
// append a new alias FOREVER, growing STATE size without bound and making
// resolution cost scale with alias count. Once the cap is hit, an export
// that finds no overlap is treated as ambiguous (kept as its own chatId,
// diagnostic emitted) but does NOT mint yet another alias -- see resolve()'s
// cap check.
const MESSAGE_FINGERPRINT_SAMPLE_SIZE = 40;
const MAX_ALIASES_PER_IDENTITY_KEY = 20;
const MIN_SHARED_MESSAGES = 3;

interface ChatIdentityAlias {
	readonly chatId: string;
	/** Absent in what version 0.2.40 saved. */
	readonly dateOrder: DateOrder | null;
	readonly sample: readonly SampledMessage[];
}

function decodeSample(raw: readonly unknown[]): SampledMessage[] {
	return raw.flatMap((entry): SampledMessage[] => {
		// Version 0.2.40 saved the fingerprint alone.
		if (typeof entry === "string")
			return [{ fingerprint: entry, sent_at: null }];
		const { fingerprint, sent_at } = (entry ?? {}) as Partial<SampledMessage>;
		return typeof fingerprint === "string" && typeof sent_at === "string"
			? [{ fingerprint, sent_at }]
			: [];
	});
}

/** One entry per message; the first one given stays. */
function uniqueMessages(sample: readonly SampledMessage[]): SampledMessage[] {
	const seen = new Set<string>();
	return sample.filter(
		({ fingerprint }) => !seen.has(fingerprint) && seen.add(fingerprint),
	);
}

function decodeAliasList(raw: unknown): ChatIdentityAlias[] {
	if (!Array.isArray(raw)) {
		return [];
	}
	const aliases: ChatIdentityAlias[] = [];
	for (const entry of raw) {
		if (
			entry &&
			typeof entry === "object" &&
			typeof (entry as { chat_id?: unknown }).chat_id === "string" &&
			Array.isArray(
				(entry as { fingerprint_sample?: unknown }).fingerprint_sample,
			)
		) {
			const { date_order } = entry as { date_order?: unknown };
			aliases.push({
				chatId: (entry as { chat_id: string }).chat_id,
				dateOrder: isDateOrder(date_order) ? date_order : null,
				sample: decodeSample(
					(entry as { fingerprint_sample: unknown[] }).fingerprint_sample,
				),
			});
		}
	}
	return aliases;
}

function mergeAliasMapFrom(
	map: Map<string, ChatIdentityAlias[]>,
	cursorState: unknown,
): void {
	if (!cursorState || typeof cursorState !== "object") {
		return;
	}
	const chatIdentity = (cursorState as { chat_identity?: unknown })
		.chat_identity;
	if (!chatIdentity || typeof chatIdentity !== "object") {
		return;
	}
	const raw = (chatIdentity as { aliases?: unknown }).aliases;
	if (!raw || typeof raw !== "object") {
		return;
	}
	for (const [identityKey, aliasListRaw] of Object.entries(
		raw as Record<string, unknown>,
	)) {
		// An empty (or wholly invalid) decoded list carries no evidence:
		// never store it, or it would shadow valid aliases for the same
		// identityKey saved under a later stream and the chat would be
		// minted a new id. Valid sibling lists merge instead of
		// first-stream-wins, deduped by chatId; a repeated chatId keeps
		// the union of its fingerprint samples.
		const decoded = decodeAliasList(aliasListRaw);
		if (decoded.length === 0) {
			continue;
		}
		const existing = map.get(identityKey) ?? [];
		for (const alias of decoded) {
			const priorIndex = existing.findIndex(
				(candidate) => candidate.chatId === alias.chatId,
			);
			const prior = existing[priorIndex];
			if (!prior) {
				existing.push(alias);
				continue;
			}
			existing[priorIndex] = {
				chatId: prior.chatId,
				dateOrder: prior.dateOrder ?? alias.dateOrder,
				sample: uniqueMessages([...prior.sample, ...alias.sample]),
			};
		}
		map.set(identityKey, existing);
	}
}

/**
 * The reconciliation map can have been written under ANY of the three
 * streams' cursor objects (see emitRequestedState's fallback -- which
 * stream last happened to be requested when it was written). Every prior
 * run's state is checked so a run that only requests "messages" still finds
 * aliases a PRIOR run wrote under "chats" (or vice versa).
 */
function decodeAliasesByIdentityKey(
	state: Record<string, unknown>,
): Map<string, ChatIdentityAlias[]> {
	const map = new Map<string, ChatIdentityAlias[]>();
	for (const stream of STREAM_PRIORITY) {
		mergeAliasMapFrom(map, state[stream]);
	}
	return map;
}

/**
 * Whether two shared messages prove one chat of the same people. Lines sent to
 * two groups at once share a minute, and each group has messages of its own
 * around them. So the two must be from different minutes, and in the time that
 * both have, neither may have a message that the other lacks.
 */
function partsOfOneChat(
	chat: ChatEvidence,
	fileSample: readonly SampledMessage[],
	alias: ChatIdentityAlias,
	period: { first: string; last: string },
): boolean {
	const shared = alias.sample
		.filter(({ fingerprint }) => chat.recognised.has(fingerprint))
		.map((m) => m.sent_at ?? chat.recognised.get(m.fingerprint) ?? null);
	const sharedTimes = new Set(shared.filter((time) => time !== null));
	const minutes = new Set([...sharedTimes].map((time) => time.slice(0, 16)));
	if (minutes.size < 2) return false;
	const savedTimes = new Set([
		...sharedTimes,
		...alias.sample.flatMap(({ sent_at }) => sent_at ?? []),
	]);
	const saved = [...savedTimes].sort();
	const savedFirst = saved[0] ?? "";
	const savedLast = saved.at(-1) ?? "";
	// The ends do not count: another message of the same minute may be cut off.
	const missingInFile = alias.sample.some(
		({ fingerprint, sent_at }) =>
			sent_at !== null &&
			!chat.recognised.has(fingerprint) &&
			period.first < sent_at &&
			sent_at < period.last,
	);
	// A full sample does not hold every message of its chat.
	const wholeChatSaved = alias.sample.length < MESSAGE_FINGERPRINT_SAMPLE_SIZE;
	const missingInSaved =
		wholeChatSaved &&
		fileSample.some(
			({ sent_at }) =>
				sent_at !== null &&
				!savedTimes.has(sent_at) &&
				savedFirst < sent_at &&
				sent_at < savedLast,
		);
	return !(missingInFile || missingInSaved);
}

export interface ChatIdentityResolution {
	readonly ambiguous: boolean;
	readonly chatId: string;
}

export interface ChatIdentityCursor extends SavedChats {
	resolve: (summary: DatedChatSummary) => ChatIdentityResolution;
	senderState: (chatId: string) => readonly SenderIdentity[];
	saveSenders: (chatId: string, senders: SenderIdentity[]) => void;
	toState: () => {
		aliases: Record<string, unknown>;
		synced_at: string;
		senders?: Record<string, SenderIdentity[]>;
	};
}
export function openChatIdentityCursor(
	state: Record<string, unknown>,
): ChatIdentityCursor {
	const aliasesByKey = decodeAliasesByIdentityKey(state);
	const sendersByChat = new Map<string, SenderIdentity[]>();
	const senderTimes = new Map<string, string>();
	// A newer completed cursor carries the latest current-name assignment.
	for (const stream of STREAM_PRIORITY) {
		const cursor = (state[stream] as { chat_identity?: unknown } | undefined)
			?.chat_identity;
		if (!cursor || typeof cursor !== "object") continue;
		const { senders, synced_at } = cursor as {
			senders?: unknown;
			synced_at?: unknown;
		};
		if (
			!senders ||
			typeof senders !== "object" ||
			typeof synced_at !== "string"
		)
			continue;
		for (const [chatId, raw] of Object.entries(senders)) {
			if ((senderTimes.get(chatId) ?? "") > synced_at) continue;
			const decoded = decodeSenders(raw);
			if (decoded.length === 0) continue;
			sendersByChat.set(chatId, decoded);
			senderTimes.set(chatId, synced_at);
		}
	}

	/** How many messages a file shares with a saved chat, or 0 when that does not
	 *  prove they are one chat. */
	function provenOverlap(
		chat: ChatEvidence,
		alias: ChatIdentityAlias,
		sameNames: boolean,
		fileSample: readonly SampledMessage[],
	): number {
		// The order its sample was read with, whatever this file shows.
		const order = alias.dateOrder ?? chat.dateOrder;
		const period = order && chat.periods[order];
		if (!(period?.first && period.last)) return 0;
		const { first, last } = period;
		// A file with a part of the chat can only have that part of the sample.
		// Version 0.2.40 saved no times: there, with the same names, a message
		// that is not in this file may be from another part.
		const expected = alias.sample.filter(({ fingerprint, sent_at }) =>
			sent_at
				? first <= sent_at && sent_at <= last
				: !sameNames || chat.recognised.has(fingerprint),
		);
		const shared = expected.filter(({ fingerprint }) =>
			chat.recognised.has(fingerprint),
		).length;
		// A chat with the same names can be shorter than three messages.
		const several = sameNames
			? Math.min(MIN_SHARED_MESSAGES, alias.sample.length)
			: MIN_SHARED_MESSAGES;
		const enough =
			shared >= several ||
			(sameNames &&
				shared === 2 &&
				partsOfOneChat(chat, fileSample, alias, { first, last }));
		return enough && shared * 2 > expected.length ? shared : 0;
	}

	/** The saved chat this export overlaps most; its own participant list
	 *  wins a tie. */
	function findMatch(
		chat: ChatEvidence,
		fileSample: readonly SampledMessage[] = [],
	): { alias: ChatIdentityAlias; key: string } | null {
		const sameNames = (key: string) => key === chat.identityKey;
		const [best] = [...aliasesByKey]
			.flatMap(([key, aliases]) =>
				aliases.map((alias) => ({
					alias,
					key,
					overlap: provenOverlap(chat, alias, sameNames(key), fileSample),
				})),
			)
			.filter(({ overlap }) => overlap > 0)
			.sort(
				(a, b) =>
					b.overlap - a.overlap ||
					Number(sameNames(b.key)) - Number(sameNames(a.key)),
			);
		return best ?? null;
	}

	return {
		senderState: (chatId) => sendersByChat.get(chatId) ?? [],
		saveSenders: (chatId, senders) => {
			if (
				senders.length &&
				[...aliasesByKey.values()].some((list) =>
					list.some((alias) => alias.chatId === chatId),
				)
			)
				sendersByChat.set(chatId, senders);
		},
		// The dates of the shared messages are written alike in both exports, or
		// their fingerprints would differ, so both have the same order.
		dateOrderOf: (chat) => findMatch(chat)?.alias.dateOrder ?? null,
		knownFingerprints: () =>
			new Set(
				[...aliasesByKey.values()].flatMap((aliases) =>
					aliases.flatMap((alias) => alias.sample.map((m) => m.fingerprint)),
				),
			),
		resolve(summary) {
			const {
				chatId: provisionalChatId,
				dateOrder,
				identityKey,
				messageSample,
				transcriptDigest,
			} = summary;
			const existingAliases = aliasesByKey.get(identityKey) ?? [];
			const match = findMatch(summary, messageSample);
			if (match) {
				// Strong match: grow the alias's sample with new messages from
				// this run (bounded, reservoir-sampled -- see the module comment
				// above), so future overlap checks stay accurate as the known
				// content for this chat grows across runs. Entries read with another
				// date order, or saved without a time, go.
				const { alias: matched, key } = match;
				const grownSample = sampleUniform(
					uniqueMessages([
						...(matched.dateOrder === dateOrder ? matched.sample : []),
						...messageSample,
					]),
					MESSAGE_FINGERPRINT_SAMPLE_SIZE,
				);
				aliasesByKey.set(
					key,
					(aliasesByKey.get(key) ?? []).map((alias) =>
						alias === matched
							? { chatId: alias.chatId, dateOrder, sample: grownSample }
							: alias,
					),
				);
				return { ambiguous: false, chatId: matched.chatId };
			}
			// Not enough overlap with any existing alias for this identityKey. Once
			// MAX_ALIASES_PER_IDENTITY_KEY is reached, stop minting NEW aliases
			// (STATE would grow without bound otherwise -- see the module
			// comment above) -- fall back to a deterministic, non-persisted
			// "overflow" chatId for this identityKey instead. Not persisting it
			// means a later export with the SAME content this run couldn't
			// match will independently re-derive the SAME overflow chatId
			// (deterministic salt), so overflow exports still get stable,
			// idempotent ids across runs -- they just don't get their own
			// tracked alias slot. The collector always passes its full digest.
			if (existingAliases.length >= MAX_ALIASES_PER_IDENTITY_KEY) {
				return {
					ambiguous: true,
					chatId: mintChatId(identityKey, `overflow:${transcriptDigest}`),
				};
			}
			// provisionalChatId (mintChatId(identityKey, "")) alone would collide
			// with a future alias minted for the SAME identityKey (both derive
			// from the same key with no salt) -- append this alias's own ordinal
			// as a salt so multiple distinct chats sharing an identityKey get
			// distinct chatIds, not silently the same one.
			const newChatId =
				existingAliases.length === 0
					? provisionalChatId
					: mintChatId(identityKey, String(existingAliases.length));
			aliasesByKey.set(identityKey, [
				...existingAliases,
				{
					chatId: newChatId,
					dateOrder,
					sample: uniqueMessages(messageSample),
				},
			]);
			// ambiguous=true only when this identityKey ALREADY had at least one
			// other alias -- i.e. this really is the same-participants-different-
			// chat case, not merely "first time we've seen this chat".
			return { ambiguous: existingAliases.length > 0, chatId: newChatId };
		},
		toState() {
			const aliases: Record<string, unknown> = {};
			for (const [identityKey, aliasList] of aliasesByKey) {
				aliases[identityKey] = aliasList.map((alias) => ({
					chat_id: alias.chatId,
					...(alias.dateOrder && { date_order: alias.dateOrder }),
					// Without a time, exactly as version 0.2.40 saved it.
					fingerprint_sample: alias.sample.map((message) =>
						message.sent_at === null ? message.fingerprint : message,
					),
				}));
			}
			return {
				aliases,
				synced_at: nowIso(),
				...(sendersByChat.size && {
					senders: Object.fromEntries(sendersByChat),
				}),
			};
		},
	};
}

async function discoverImportFilesOrThrow(
	importDir: string,
): Promise<string[]> {
	try {
		return await discoverExportFiles(importDir);
	} catch (err) {
		throw new Error(
			"import_dir_not_found: set WHATSAPP_EXPORT_DIR or create the directory",
			{
				cause: err,
			},
		);
	}
}

async function emitNoExports(
	emit: EmitEvent,
	skipStream: string,
): Promise<void> {
	await emit({
		message:
			"No WhatsApp .txt or .zip exports are available for this source. Add an export and run again.",
		reason: "no_exports_found",
		stream: skipStream,
		type: "SKIP_RESULT",
	});
}

async function emitParsedExport(
	chatId: string,
	summary: DatedChatSummary,
	source: ParsedExportSource,
	requested: RequestedStreams,
	cursors: WhatsAppCursors,
	storedMedia: StoredMedia,
	replacedRecords: ReplacedRecords,
	isRecordSelected: CollectContext["isRecordSelected"],
	emit: EmitEvent,
	emitRecord: EmitRecord,
	progress: EmitProgress,
	exportOrdinal: number,
	exportTotal: number,
	reportBlobUploadGap: () => Promise<void>,
	senderNames: ReadonlyMap<string, string>,
): Promise<{
	attachments: number;
	attachmentsCovered: number;
	messages: number;
	records: number;
}> {
	let records = 0;
	let attachmentsCovered = 0;
	// Pass 2 (message re-stream) is only needed if messages OR attachments
	// are requested -- attachments need it too, for the message-link index
	// (see AttachmentMessageLinkIndex), not just for message records
	// themselves.
	if (requested.has("messages") || requested.has("attachments")) {
		const messageSummary = await emitMessageRecords(
			chatId,
			summary.dateOrder,
			source.linesForPass(),
			source.attachments,
			requested.has("messages"),
			cursors.messages,
			replacedRecords,
			isRecordSelected,
			emitRecord,
			progress,
			exportOrdinal,
			exportTotal,
			senderNames,
		);
		records += messageSummary.emitted;

		if (requested.has("attachments")) {
			const attachmentSummary = await emitAttachmentRecords(
				chatId,
				source.attachments,
				messageSummary.attachmentLinkIndex,
				cursors.attachments,
				storedMedia,
				emitRecord,
				progress,
				exportOrdinal,
				exportTotal,
				emit,
				reportBlobUploadGap,
			);
			records += attachmentSummary.emitted;
			attachmentsCovered += attachmentSummary.covered;
		}
	}

	await emit({
		message: `Imported WhatsApp export ${exportOrdinal} of ${exportTotal}: ${summary.messageCount} messages and ${source.attachments.length} media file(s).`,
		count: exportOrdinal,
		total: exportTotal,
		type: "PROGRESS",
	});
	return {
		attachments: source.attachments.length,
		attachmentsCovered,
		messages: summary.messageCount,
		records,
	};
}

function pruneRequestedCursors(
	requested: RequestedStreams,
	cursors: WhatsAppCursors,
): void {
	for (const [stream, cursor] of Object.entries(cursors)) {
		if (requested.has(stream)) {
			cursor.dropUnseenIds();
		}
	}
}

async function emitStateForCursor(
	stream: string,
	cursor: FingerprintCursor,
	emit: EmitEvent,
	extra: Record<string, unknown> = {},
	deleted: ReadonlyMap<string, string> = new Map(),
): Promise<void> {
	const cursorState: Record<string, unknown> = {
		synced_at: nowIso(),
		...extra,
	};
	// An export that has a deleted record can come back alone: then send it again.
	const fingerprints = Object.entries(cursor.toState()).filter(
		([id]) => !deleted.has(id),
	);
	if (fingerprints.length > 0) {
		cursorState.fingerprints = Object.fromEntries(fingerprints);
	}
	await emit({ cursor: cursorState, stream, type: "STATE" });
}

/**
 * The chat-identity reconciliation map (see openChatIdentityCursor) is NOT a
 * real emitted-record stream, so it cannot be its own STATE.stream value --
 * the runtime hard-rejects any STATE for a stream not declared in the
 * manifest (`Connector emitted STATE for undeclared stream`), failing the
 * whole run. Instead it rides inside the "messages" stream's own cursor
 * object, alongside its `fingerprints` field: `messages` is the stream whose
 * emitted record ids actually depend on the resolved chatId, and identity
 * resolution must work even when a caller requests `messages` without
 * `chats` (chat-scoped id derivation is not the only reason messages need a
 * stable chatId). If `messages` is not requested this run, the map rides under
 * the first stream that is, so a messages-only run later still finds it.
 *
 * A map that an earlier run saved under `chats` stays there too: a host can keep
 * the new position of `chats` and not the one of `messages`, and the map would
 * be gone.
 *
 * `chats` sends no position in a run that names a problem on it.
 */
async function emitRequestedState(
	requested: RequestedStreams,
	chatsNamed: boolean,
	cursors: WhatsAppCursors,
	storedMedia: StoredMedia,
	identityCursor: ChatIdentityCursor,
	identityWasInChats: boolean,
	deletedMessages: ReadonlyMap<string, string>,
	emit: EmitEvent,
): Promise<void> {
	const identityStream = requested.has("messages")
		? "messages"
		: firstRequestedStream(requested);
	for (const [stream, cursor] of Object.entries(cursors)) {
		if (!requested.has(stream) || (stream === "chats" && chatsNamed)) {
			continue;
		}
		await emitStateForCursor(
			stream,
			cursor,
			emit,
			{
				...((stream === identityStream ||
					(stream === "chats" && identityWasInChats)) && {
					chat_identity: identityCursor.toState(),
				}),
				...(stream === "attachments" && { uploads: storedMedia.toState() }),
			},
			stream === "messages" ? deletedMessages : undefined,
		);
	}
}

function hasChatIdentity(cursorState: unknown): boolean {
	return Boolean(
		(cursorState as { chat_identity?: unknown } | undefined)?.chat_identity,
	);
}

/** Trying again does not help: only another export does. */
const NEEDS_ANOTHER_EXPORT: ReadonlySet<string> = new Set([
	"date_order_unknown",
	"media_damaged",
	"media_exceeds_bounded_read_policy",
	"several_chats_in_export",
]);

/**
 * A skip holds back the saved position of the stream it names. In `messages`
 * and `attachments` that position says which chat is which and which files are
 * stored, for every chat, so one bad file must not hold it back. What is missing
 * there shows as not covered. The position of `chats` only saves sending a few
 * records again, unless `messages` is not requested: then it says which chat is
 * which, and the problem is told without a skip.
 */
function namedOnChats(
	event: EmittedMessage,
	requested: RequestedStreams,
): EmittedMessage {
	if (event.type !== "SKIP_RESULT") return event;
	if (!(requested.has("chats") && requested.has("messages"))) {
		return { message: event.message, type: "PROGRESS" };
	}
	return {
		...event,
		recovery_hint: NEEDS_ANOTHER_EXPORT.has(event.reason)
			? { action: "manual_action_required", retryable: false }
			: { action: "retry_by_runtime", retryable: true },
		stream: "chats",
	};
}

export async function collectWhatsApp(
	importDir: string,
	{ requested, state, emit, emitRecord, isRecordSelected, progress, collectionMode }: Pick<CollectContext, "requested" | "state" | "emit" | "emitRecord" | "isRecordSelected" | "progress" | "collectionMode">,
): Promise<void> {

		// Per-record fingerprint cursors — one per stream — seeded from the prior
		// run's STATE. WhatsApp re-parses all exported .txt files on every run
		// (file-based, no incremental API). Without fingerprint gating, every
		// unchanged message produces a fresh RECORD version each run, accumulating
		// unbounded churn downstream. The cursor skips records whose content has
		// not changed and carries unchanged fingerprints forward into the next
		// STATE write so they are not re-emitted on the following run either.
		const cursors = openWhatsAppCursors(state, isRecordSelected, collectionMode);
		const storedMedia = new StoredMedia(state, isRecordSelected, collectionMode);
		const identityCursor = openChatIdentityCursor(state);
		const skipStream = firstRequestedStream(requested);
		// One gap per run, across every chat export, not one per attachment.
		const reportBlobUploadGap = makeBlobUploadGapReporter({
			connector: "whatsapp",
			emit,
			stream: "attachments",
		});

		const files = await discoverImportFilesOrThrow(importDir);
		await progress(
			`Found ${files.length} WhatsApp export file(s) to inspect.`,
			{
				count: files.length,
				total: files.length,
			},
		);
		if (!files.length) {
			await emitNoExports(emit, skipStream);
			return;
		}

		// The discovery walk is the chat coverage boundary. Every export file is
		// considered even when parsing later rejects it; only successfully parsed
		// exports are covered.
		const consideredExports = files.length;
		const chats = new Map<string, ChatOverview>();
		const replacedRecords = new ReplacedRecords();
		let chatsNamed = false;
		const emitForExport: EmitEvent = (event) => {
			const named = namedOnChats(event, requested);
			if (named.type === "SKIP_RESULT") chatsNamed = true;
			return emit(named);
		};
		let importedExports = 0;
		let unreadAttachments = 0;
		let unreadMessages = 0;
		let totalAttachments = 0;
		let totalAttachmentsCovered = 0;
		let totalMessages = 0;
		let totalRecords = 0;
		for (let index = 0; index < files.length; index += 1) {
			const f = files[index];
			if (!f) {
				continue;
			}
			const exportOrdinal = index + 1;
			const { closeSource, result, undated } = await parseExportFile(
				f,
				emitForExport,
				progress,
				exportOrdinal,
				files.length,
				skipStream,
				identityCursor,
			);
			if (!result) {
				// Of a file that could not be read at all, only this much is known:
				// something in it is missing.
				unreadMessages += undated?.messages ?? 1;
				unreadAttachments +=
					undated?.attachments ?? (ZIP_EXT_RE.test(f) ? 1 : 0);
				closeSource();
				continue;
			}
			const { source, summary: chatSummary } = result;
			try {
				// Resolve this export's provisional (identityKey-derived) chatId
				// against the connection's persisted reconciliation-alias map.
				// Content overlap (not identityKey alone) decides reuse -- see
				// openChatIdentityCursor's doc comment. `ambiguous: true` means
				// this identityKey (participant set) already had a DIFFERENT,
				// non-overlapping chat under it; this export is kept as its own
				// distinct chatId rather than merged, and surfaced as a SKIP_RESULT
				// diagnostic so the owner has visibility into the ambiguity instead
				// of it being silently absorbed. The overlap uses a bounded sample;
				// new overflow ids use a separate digest of the full parsed transcript.
				// Neither requires holding all messages in memory.
				const { ambiguous, chatId } = identityCursor.resolve(chatSummary);
				if (ambiguous) {
					// Not a skip -- this chat IS imported, under its own distinct
					// chatId. PROGRESS (not SKIP_RESULT) is the honest signal: no
					// data was dropped, but the owner should know this export was
					// NOT merged into a same-participants chat seen before, because
					// the two do not share enough message content.
					await emit({
						message: `WhatsApp export ${exportOrdinal} of ${files.length} shares its participant list with a different, already-imported chat but has too few messages in common with it — imported as a separate chat rather than merged. If this should be the same chat, re-export with more overlapping history.`,
						type: "PROGRESS",
					});
				}
				const summary = { ...chatSummary, chatId };
				const priorSenders = identityCursor.senderState(chatId);
				const candidates = summary.senderSamples ?? new Map();
				const evidence = await scanSenderEvidence(
					source.linesForPass(),
					summary.dateOrder,
					[
						...priorSenders.flatMap((sender) => sender.sample),
						...[...candidates.values()].flat(),
					],
				);
				const resolvedSenders = resolveSenders(
					chatId,
					priorSenders,
					new Set(summary.participants),
					candidates,
					evidence,
					{ first: summary.firstSentAt, last: summary.lastSentAt },
				);
				identityCursor.saveSenders(chatId, resolvedSenders.entries);
				const sameChat = chats.get(chatId);
				chats.set(
					chatId,
					sameChat ? overviewOfBoth(sameChat, summary) : summary,
				);
				const emitSummary = await emitParsedExport(
					chatId,
					summary,
					source,
					requested,
					cursors,
					storedMedia,
					replacedRecords,
					isRecordSelected,
					emitForExport,
					emitRecord,
					progress,
					exportOrdinal,
					files.length,
					reportBlobUploadGap,
					resolvedSenders.names,
				);
				importedExports += 1;
				totalAttachments += emitSummary.attachments;
				totalAttachmentsCovered += emitSummary.attachmentsCovered;
				totalMessages += emitSummary.messages;
				unreadMessages += chatSummary.unreadLineCount;
				totalRecords += emitSummary.records;
			} finally {
				// Every attachment's data() has now been read (or skipped) by
				// emitParsedExport -> emitAttachmentRecords; safe to release the
				// zip file descriptor this export's attachments were lazily reading
				// from (see ZipParseResult's doc comment).
				closeSource();
			}
		}

		const everyFileRead = importedExports === consideredExports;
		const deletedMessages = replacedRecords.settle(everyFileRead);
		for (const [id, sent_at] of deletedMessages) {
			// Sent whether or not this source stored it: a sync that saved no STATE
			// leaves no trace of it, and removing an absent record does nothing.
			await emitRecord("messages", { id, replaced: true, sent_at });
		}
		if (requested.has("chats")) {
			for (const chat of chats.values()) {
				await emitChatRecord(chat, cursors.chats, emitRecord);
				totalRecords += 1;
			}
		}

		// `importedExports` counts the files that yielded a chat, measured at the
		// discovery walk above rather than from the emit count, so a steady-state
		// run whose chats were all fingerprint-suppressed still reads covered.
		// Files rejected by `parseExportFile` emit their own SKIP_RESULT: they
		// remain in the enumeration denominator but stay out of `covered`, so a
		// rejected export correctly reads partial.
		if (requested.has("chats")) {
			await emit(
				buildDetailCoverageMessage({
					stream: "chats",
					stateStream: "chats",
					requiredKeys: [],
					hydratedKeys: [],
					considered: consideredExports,
					covered: importedExports,
				}),
			);
		}

		// `totalMessages` is the parsed message count summed across exports
		// (`parsed.messages.length`), not the emitted count — every parsed message
		// is either emitted or suppressed as unchanged by the fingerprint cursor.
		if (requested.has("messages")) {
			await emit(
				buildDetailCoverageMessage({
					stream: "messages",
					stateStream: "messages",
					requiredKeys: [],
					hydratedKeys: [],
					considered: totalMessages + unreadMessages,
					covered: totalMessages,
				}),
			);
		}

		if (requested.has("attachments")) {
			await emit(
				buildDetailCoverageMessage({
					stream: "attachments",
					stateStream: "attachments",
					requiredKeys: [],
					hydratedKeys: [],
					considered: totalAttachments + unreadAttachments,
					// Media dropped by the bounded-read policy is discovered but not
					// collected, so it must not inflate `covered` into a false complete.
					covered: totalAttachmentsCovered,
				}),
			);
		}

		// A rejected export may contain records in the prior fingerprint map: keep
		// those. The rest is saved all the same, or the other chats of this run
		// would lose their place for as long as that file is there.
		if (everyFileRead) {
			pruneRequestedCursors(requested, cursors);
		}
		await emitRequestedState(
			requested,
			chatsNamed,
			cursors,
			storedMedia,
			identityCursor,
			hasChatIdentity(state.chats),
			deletedMessages,
			emit,
		);
		await progress(
			`Finished WhatsApp import: ${importedExports} export(s), ${totalMessages} messages, ${totalAttachments} media file(s).`,
			{
				count: totalRecords,
				total: totalRecords,
			},
		);
}

if (isMainModule(import.meta.url)) runConnector({
	name: "whatsapp",
	validateRecord,
	isTombstone: (stream, data) =>
		stream === "messages" && data.replaced === true,
	async collect(ctx) {
		const importDir = process.env.WHATSAPP_EXPORT_DIR ||
			join(homedir(), ".pdpp/imports/whatsapp");
		await collectWhatsApp(importDir, ctx);
	},
});
