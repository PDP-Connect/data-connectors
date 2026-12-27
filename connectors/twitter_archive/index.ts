#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP Twitter/X Archive Connector (v0.1.0)
 *
 * Auth: none. User requests their Twitter archive at
 *   https://twitter.com/settings/download_your_data
 * extracts the .zip into TWITTER_ARCHIVE_DIR (defaults
 * ~/.pdpp/imports/twitter_archive/), and runs this connector.
 *
 * The archive contains JS files that assign to a global — we strip the
 * prefix to get JSON. Expected files, each with `-part<N>` files beside it
 * in a large archive:
 *   data/tweets.js  (or data/tweet.js in older archives)
 *   data/note-tweet.js  (full text of long posts)
 *   data/direct-messages.js
 *   data/direct-messages-group.js
 *   data/manifest.js  (the archive's own list of its files)
 */

import { homedir } from "node:os";
import { basename, join } from "node:path";
import { isMainModule } from "@pdpp/connector-protocol";
import { connectorDiagnostic } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import {
	type CollectContext,
	type EmittedMessage,
	type ItemNotRead,
	itemNotRead,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { isOutsideTimeRange } from "../../packages/polyfill-connectors/src/time-range.ts";
import {
	archiveFiles,
	archiveGenerationTime,
	listedArchiveParts,
	missingArchiveFiles,
	streamArchiveFiles,
} from "./archive-stream.ts";
import {
	advanceCursor,
	archivedText,
	buildDmRecord,
	buildTweetRecord,
	LongTextMatcher,
	unwrapDmConversation,
	unwrapDmMessage,
	unwrapTweetEntry,
} from "./parsers.ts";
import { validateRecord } from "./schemas.ts";
import type { StreamState } from "./types.ts";
import { onRefused } from "../../packages/polyfill-connectors/src/refused-record.ts";

/** The tweets files, or the files under the older `tweet` name. */
function tweetArchiveFiles(importDir: string): string[] {
	const modern = archiveFiles(importDir, "tweets");
	return modern.length > 0 ? modern : archiveFiles(importDir, "tweet");
}

/**
 * The full text of each long post, by post id. Reads the tweets once ahead of
 * the import, because a pair is certain only when no other post fits it.
 */
async function readFullTexts(
	noteFiles: readonly string[],
	tweetFiles: readonly string[],
	emit: TweetsContext["emit"],
	checkCount: (path: string, count: number) => boolean,
): Promise<Map<string, string>> {
	if (noteFiles.length === 0) {
		return new Map();
	}
	const matcher = new LongTextMatcher();
	try {
		let countsAgree = true;
		for (const file of noteFiles) {
			let count = 0;
			for await (const raw of streamArchiveFiles([file])) {
				count += 1;
				matcher.addNote(raw);
			}
			if (!checkCount(file, count)) countsAgree = false;
		}
		if (!countsAgree) return new Map();
	} catch {
		await emit({
			type: "SKIP_RESULT",
			stream: "tweets",
			reason: "archive_malformed",
			message:
				"The archive file with your long posts is malformed, so they stay cut. Retry with a complete export.",
		});
		return new Map();
	}
	try {
		let countsAgree = true;
		for (const file of tweetFiles) {
			let count = 0;
			for await (const raw of streamArchiveFiles([file])) {
				count += 1;
				matcher.addTweet(unwrapTweetEntry(raw));
			}
			if (!checkCount(file, count)) countsAgree = false;
		}
		if (!countsAgree) return new Map();
	} catch {
		// The import reads the same files next and reports the damage.
		return new Map();
	}
	return matcher.fullTexts();
}

const UNREADABLE_ROWS = "unreadable_rows";

interface ReportContext {
	detailGaps?: CollectContext["detailGaps"] | undefined;
	emit: (msg: EmittedMessage) => Promise<void>;
	isRecordSelected?: CollectContext["isRecordSelected"];
	itemNotRead?: CollectContext["itemNotRead"];
}

interface TweetsContext extends ReportContext {
	emitRecord: (stream: string, rec: Record<string, unknown>) => Promise<void>;
	importDir: string;
	state: StreamState | undefined;
	timeRange?: { since?: string; until?: string } | undefined;
}

export async function runTweetsStream(ctx: TweetsContext): Promise<void> {
	const { emit, emitRecord, importDir, state, timeRange } = ctx;
	const files = tweetArchiveFiles(importDir);
	const mixedNames =
		archiveFiles(importDir, "tweets").length > 0 &&
		archiveFiles(importDir, "tweet").length > 0;
	if (files.length === 0) {
		await emit({
			type: "SKIP_RESULT",
			stream: "tweets",
			reason: "archive_not_found",
			message:
				"Twitter archive tweets data was not found in the configured import directory",
		});
		return;
	}
	const since = state?.last_created_at;
	let latest: string | undefined = since;
	// Identity is the stable source id, not time: a replacement or older
	// export may carry unique rows older than every row already imported.
	const seenIds = new Set<string>(state?.seen_ids ?? []);
	connectorDiagnostic("twitter_archive", "stream_started", {
		phase: "emit",
		pass: "emit",
		stream: "tweets",
	});
	await emit({
		type: "PROGRESS",
		stream: "tweets",
		message: "Reading your tweets",
	});
	// Reuse the existing manifest read for the missing-file and entry-count checks.
	const listedParts = await listedArchiveParts(importDir);
	const noteFiles = archiveFiles(importDir, "note-tweet");
	const partNames = new Set([...files, ...noteFiles].map(path => basename(path)));
	// A readable file inventory can identify leftovers in a reused folder.
	// With no inventory we have no proof that a particular part is unlisted.
	const listedNames = new Set(listedParts.map(part => part.fileName));
	const unlisted = new Set(listedParts.length > 0
		? [...partNames].filter(name => !listedNames.has(name)) : []);
	const counts = new Map(listedParts.flatMap(part =>
		part.count !== undefined && partNames.has(part.fileName) ? [[part.fileName, part.count] as const] : [],
	));
	const mismatched = new Set<string>();
	const checkCount = (path: string, count: number): boolean => {
		const name = basename(path);
		const expected = counts.get(name);
		if (expected === undefined || expected === count) return true;
		mismatched.add(name);
		return false;
	};
	const missing = await reportMissingFiles(emit, "tweets", importDir, [
		"tweets",
		"tweet",
		"note-tweet",
	], listedParts);
	if (mixedNames) {
		await emit({
			type: "SKIP_RESULT",
			stream: "tweets",
			reason: "archive_incomplete",
			message:
				"Both older and newer names of the tweets file are present. Import each complete archive separately.",
		});
	}
	// Without every file, a long text can seem to belong to the wrong post.
	const fullTexts = missing || unlisted.size > 0
		? new Map<string, string>()
		: await readFullTexts(noteFiles, files, emit, checkCount);
	// Counts of likes and reposts change. An archive made after the one last
	// read sends its posts again; any other one only adds what is not stored.
	const generatedAt = await archiveGenerationTime(importDir);
	const previousArchive = state?.archive_generated_at;
	const isNewerArchive =
		generatedAt !== undefined &&
		(previousArchive === undefined || generatedAt > previousArchive);
	// Versions before entry-count checking may have marked a mixed archive
	// as complete. Refresh that same generation once when counts are supplied.
	const refreshUnverified = timeRange === undefined &&
		generatedAt !== undefined && generatedAt === previousArchive &&
		counts.size > 0 && state?.archive_counts_checked_at !== generatedAt;
	// The stored posts may be better than a mixed folder, so nothing stored is
	// sent again before every file has proved to be complete.
	const refreshArchive = isNewerArchive || (refreshUnverified && !missing &&
		unlisted.size === 0 && mismatched.size === 0 &&
		await countsAgree(files, checkCount));
	// The first archive has no older posts that this sync could leave behind.
	const isFirst = seenIds.size === 0;
	let sentAll = timeRange === undefined;
	// A post imported before its full text was found, or before its codes were
	// decoded, is sent again, once.
	const fullTextIds = new Set<string>(state?.full_text_ids ?? []);
	const decodedIds = new Set<string>(state?.decoded_ids ?? []);
	let itemOrdinal = 0;
	let unreadable = 0;
	let malformedFile = false;
	for (const file of files) {
		let fileEntries = 0;
		const iterator = streamArchiveFiles([file])[Symbol.asyncIterator]();
		try {
			for (;;) {
				let step: IteratorResult<unknown>;
				try {
					step = await iterator.next();
				} catch {
					// Only iteration failure is source data failure; sink failures still propagate.
					malformedFile = true;
					break;
				}
				if (step.done) {
					checkCount(file, fileEntries);
					break;
				}
				const raw = step.value;
				// The manifest counts array entries, not distinct or accepted posts.
				fileEntries += 1;
				itemOrdinal += 1;
				const tweet = unwrapTweetEntry(raw);
				const rec = buildTweetRecord(tweet);
				if (!rec?.id) {
					unreadable += 1;
					continue;
				}
				if (timeRange && isOutsideTimeRange(timeRange, rec.created_at)) {
					continue;
				}
				const id = String(rec.id);
				const longRec = { ...rec, text: fullTexts.get(id) ?? null };
				// A full text that cannot be saved must not cost the post itself.
				const isLong =
					longRec.text !== null && validateRecord("tweets", longRec).ok;
				const isDecoded = rec.text !== archivedText(tweet);
				const wasSeen = seenIds.has(id);
				// A stale extra part may add unknown posts, but it has no
				// authority to update a post already read under the same id.
				if (wasSeen && unlisted.has(basename(file))) continue;
				const isRicher =
					(isLong && !fullTextIds.has(id)) ||
					(isDecoded && !decodedIds.has(id));
				// The full text of a post is never replaced by its short one.
				const losesText = fullTextIds.has(id) && !isLong;
				if (wasSeen && (losesText || !(isRicher || refreshArchive))) {
					continue;
				}
				const record = isLong ? longRec : { ...rec };
				// Only a stored tweet is remembered: one outside the selection, or
				// refused, is offered again by the next sync.
				if (ctx.isRecordSelected?.("tweets", record) ?? true) {
					const latestBefore = latest;
					onRefused(record, () => {
						seenIds.delete(id);
						fullTextIds.delete(id);
						decodedIds.delete(id);
						latest = latestBefore;
						sentAll = false;
					});
					seenIds.add(id);
					if (isLong) {
						fullTextIds.add(id);
					}
					if (isDecoded) {
						decodedIds.add(id);
					}
					latest = advanceCursor(latest, rec.created_at);
				} else {
					sentAll = false;
				}
				await emitRecord("tweets", record);
				if (itemOrdinal % 10_000 === 0) {
					connectorDiagnostic("twitter_archive", "stream_progress", {
						phase: "emit",
						pass: "emit",
						stream: "tweets",
						item: itemOrdinal,
					});
					await emit({
						type: "PROGRESS",
						stream: "tweets",
						message: `Read ${itemOrdinal} tweets`,
					});
				}
			}
		} finally {
			await iterator.return?.(undefined);
		}
	}
	if (mismatched.size > 0 || unlisted.size > 0) {
		await emit({
			type: "SKIP_RESULT",
			stream: "tweets",
			reason: "archive_incomplete",
			message: unlisted.size > 0
				? "Some files of your archive are not listed in its manifest, or have a different number of entries. Readable posts were imported; put the complete archive there and sync again."
				: "Some files of your archive have a different number of entries from its manifest. Readable posts were imported; put the complete archive there and sync again.",
			recovery_hint: { action: "manual_action_required", retryable: true },
			diagnostics: { mismatched_files: mismatched.size, unlisted_files: unlisted.size, retryable: true },
		});
	}
	if (malformedFile) {
		await emit({
			type: "SKIP_RESULT",
			stream: "tweets",
			reason: "archive_malformed",
			message:
				"An archive file is malformed. Readable files were imported; retry with a complete export.",
		});
		return;
	}
	// Their ids are not in seenIds, so a repaired export can still import them.
	await reportUnreadableRows(ctx, "tweets", unreadable);

	// A newer archive read only in part leaves other posts at their old counts,
	// so the earlier date stays and the next sync sends its posts again.
	const completeArchive = refreshArchive && !missing && mismatched.size === 0 &&
		unlisted.size === 0 && (sentAll || isFirst);
	const archiveDate = completeArchive ? generatedAt : previousArchive;
	// This says that the files belong together, not that every post was saved:
	// a refused post is not in seenIds, and the next sync offers it again.
	const isChecked = timeRange === undefined && archiveDate === generatedAt &&
		counts.size > 0 && !missing && mismatched.size === 0 && unlisted.size === 0;
	const checkedDate = isChecked ? generatedAt : state?.archive_counts_checked_at;
	await emit({
		type: "STATE",
		stream: "tweets",
		cursor: {
			last_created_at: latest,
			seen_ids: [...seenIds],
			...(fullTextIds.size > 0 ? { full_text_ids: [...fullTextIds] } : {}),
			...(decodedIds.size > 0 ? { decoded_ids: [...decodedIds] } : {}),
			...(archiveDate ? { archive_generated_at: archiveDate } : {}),
			...(checkedDate === archiveDate && checkedDate ? { archive_counts_checked_at: checkedDate } : {}),
		},
	});
}

/** Whether every file can be read and has the listed number of entries. */
async function countsAgree(
	files: readonly string[],
	checkCount: (path: string, count: number) => boolean,
): Promise<boolean> {
	try {
		for (const file of files) {
			let count = 0;
			for await (const _ of streamArchiveFiles([file])) count += 1;
			if (!checkCount(file, count)) return false;
		}
		return true;
	} catch {
		// The import reads the same files next and reports the damage.
		return false;
	}
}

/** The rows that are there are still imported; a complete archive adds the rest. */
async function reportMissingFiles(
	emit: TweetsContext["emit"],
	stream: "tweets" | "direct_messages",
	importDir: string,
	names: readonly string[],
	parts?: Awaited<ReturnType<typeof listedArchiveParts>>,
): Promise<boolean> {
	const missing = await missingArchiveFiles(importDir, names, parts);
	if (missing.length === 0) {
		return false;
	}
	await emit({
		type: "SKIP_RESULT",
		stream,
		reason: "archive_incomplete",
		message: `Files of your archive are missing from its data folder: ${missing.join(", ")}. Put the complete archive there and sync again.`,
		recovery_hint: { action: "manual_action_required", retryable: true },
		diagnostics: { missing_files: missing.length, retryable: true },
	});
	return true;
}

/**
 * Rows of a file that no later sync can read either. They are one item that was
 * not read, so a host that stores it saves the rows that were read, and does not
 * send the whole archive again at every sync. A complete export takes it back.
 */
async function reportUnreadableRows(
	{ detailGaps = [], emit, itemNotRead: report }: ReportContext,
	stream: "tweets" | "direct_messages",
	count: number,
): Promise<void> {
	if (count === 0) {
		for (const gap of detailGaps) {
			if (gap.stream !== stream || gap.record_key !== UNREADABLE_ROWS) continue;
			await emit({
				type: "DETAIL_GAP_RECOVERED",
				stream,
				record_key: UNREADABLE_ROWS,
				gap_id: gap.gap_id,
				...(gap.lease_id ? { lease_id: gap.lease_id } : {}),
				reference_only: true,
			});
		}
		return;
	}
	const noun = stream === "tweets" ? "tweet" : "direct message";
	const item: ItemNotRead = {
		stream,
		recordKey: UNREADABLE_ROWS,
		reason: "source_unrepresentable",
		message: `Skipped ${count} Twitter archive ${noun}${count === 1 ? "" : "s"} because ${count === 1 ? "the record" : "the records"} could not be read. Retry with a complete export.`,
		otherwise: {
			reason: "archive_unreadable_rows",
			recovery_hint: { action: "manual_action_required", retryable: true },
			diagnostics: { unreadable_rows: count, retryable: true },
		},
	};
	await (report ? report(item) : emit(itemNotRead(item, new Set())));
}

interface DmsContext extends ReportContext {
	emitRecord: (stream: string, rec: Record<string, unknown>) => Promise<void>;
	importDir: string;
	state: StreamState | undefined;
	timeRange?: { since?: string; until?: string } | undefined;
}

/** Cursor box threaded through the per-message loop. */
interface DmCursor {
	seenIds: Set<string>;
	timeRange?: { since?: string; until?: string } | undefined;
	unreadable: number;
	latest: string | undefined;
	since: string | undefined;
}

async function emitDmConversation(
	rawConvo: unknown,
	cursor: DmCursor,
	emitRecord: DmsContext["emitRecord"],
	isRecordSelected: DmsContext["isRecordSelected"],
): Promise<void> {
	const conversation = unwrapDmConversation(rawConvo);
	if (
		!conversation ||
		(conversation.messages != null && !Array.isArray(conversation.messages))
	) {
		cursor.unreadable += 1;
		return;
	}
	const convId = conversation.conversationId || null;
	for (const msg of conversation.messages ?? []) {
		const mm = unwrapDmMessage(msg);
		if (!mm) {
			cursor.unreadable += 1;
			continue;
		}
		const rec = buildDmRecord(mm, convId);
		if (!rec) {
			// Conversations may contain events other than messages. Count a
			// missing key or unreadable date only for wrapped or recognizable flat DMs.
			if (
				Object.hasOwn(msg, "messageCreate") ||
				Object.hasOwn(mm, "createdAt") ||
				Object.hasOwn(mm, "id") ||
				Object.hasOwn(mm, "senderId") ||
				Object.hasOwn(mm, "recipientId")
			) {
				cursor.unreadable += 1;
			}
			continue;
		}
		if (
			cursor.timeRange &&
			isOutsideTimeRange(cursor.timeRange, rec.created_at)
		) {
			continue;
		}
		if (cursor.seenIds.has(String(rec.id))) {
			continue;
		}
		const record = { ...rec };
		if (isRecordSelected?.("direct_messages", record) ?? true) {
			const id = String(rec.id);
			const latestBefore = cursor.latest;
			onRefused(record, () => {
				cursor.seenIds.delete(id);
				cursor.latest = latestBefore;
			});
			cursor.seenIds.add(id);
			cursor.latest = advanceCursor(cursor.latest, rec.created_at);
		}
		await emitRecord("direct_messages", record);
	}
}

export async function runDirectMessagesStream(ctx: DmsContext): Promise<void> {
	const { emit, emitRecord, importDir, state, timeRange } = ctx;
	const files = [
		...archiveFiles(importDir, "direct-messages"),
		...archiveFiles(importDir, "direct-messages-group"),
	];
	if (files.length === 0) {
		await emit({
			type: "SKIP_RESULT",
			stream: "direct_messages",
			reason: "archive_not_found",
			message:
				"Twitter archive direct-message data was not found in the configured import directory",
		});
		return;
	}
	const cursor: DmCursor = {
		seenIds: new Set<string>(state?.seen_ids ?? []),
		timeRange,
		unreadable: 0,
		since: state?.last_created_at,
		latest: state?.last_created_at,
	};
	connectorDiagnostic("twitter_archive", "stream_started", {
		phase: "emit",
		pass: "emit",
		stream: "direct_messages",
	});
	await emit({
		type: "PROGRESS",
		stream: "direct_messages",
		message: "Reading your direct messages",
	});
	const listedParts = await listedArchiveParts(importDir);
	await reportMissingFiles(emit, "direct_messages", importDir, [
		"direct-messages",
		"direct-messages-group",
	], listedParts);
	const counts = new Map(listedParts.flatMap(part => part.count === undefined
		? [] : [[part.fileName, part.count] as const]));
	let mismatched = false;
	let conversationOrdinal = 0;
	let malformedFile = false;
	for (const file of files) {
		let fileEntries = 0;
		const iterator = streamArchiveFiles([file])[Symbol.asyncIterator]();
		try {
			for (;;) {
				let step: IteratorResult<unknown>;
				try {
					step = await iterator.next();
				} catch {
					// Only iteration failure is source data failure; sink failures still propagate.
					malformedFile = true;
					break;
				}
				if (step.done) {
					const expected = counts.get(basename(file));
					if (expected !== undefined && expected !== fileEntries) mismatched = true;
					break;
				}
				const rawConvo = step.value;
				fileEntries += 1;
				conversationOrdinal += 1;
				await emitDmConversation(
					rawConvo,
					cursor,
					emitRecord,
					ctx.isRecordSelected,
				);
				if (conversationOrdinal % 1000 === 0) {
					connectorDiagnostic("twitter_archive", "stream_progress", {
						phase: "emit",
						pass: "emit",
						stream: "direct_messages",
						conversation: conversationOrdinal,
					});
					await emit({
						type: "PROGRESS",
						stream: "direct_messages",
						message: `Read ${conversationOrdinal} conversations`,
					});
				}
			}
		} finally {
			await iterator.return?.(undefined);
		}
	}
	if (mismatched) {
		// A notice only: unlike posts, messages have no archive generation
		// receipt. Do not change their saved-position or record eligibility.
		await emit({
			type: "PROGRESS",
			stream: "direct_messages",
			message: "Some files of your archive have a different number of entries from its manifest. Readable messages were imported; put the complete archive there and sync again.",
		});
	}
	await reportUnreadableRows(ctx, "direct_messages", cursor.unreadable);
	if (malformedFile) {
		await emit({
			type: "SKIP_RESULT",
			stream: "direct_messages",
			reason: "archive_malformed",
			message:
				"An archive file is malformed. Readable files were imported; retry with a complete export.",
		});
		return;
	}
	await emit({
		type: "STATE",
		stream: "direct_messages",
		cursor: {
			last_created_at: cursor.latest,
			seen_ids: [...cursor.seenIds],
		},
	});
}

if (isMainModule(import.meta.url)) {
	runConnector({
		name: "twitter_archive",
		validateRecord,
		async collect({ state, requested, emit, emitRecord, ...ctx }) {
			const importDir =
				process.env.TWITTER_ARCHIVE_DIR ||
				join(homedir(), ".pdpp/imports/twitter_archive");
			const typedState = state as Record<string, StreamState | undefined>;

			if (requested.has("tweets")) {
				await runTweetsStream({
					importDir,
					state: typedState.tweets,
					timeRange: requested.get("tweets")?.time_range,
					detailGaps: ctx.detailGaps,
					emit,
					emitRecord,
					...(ctx.isRecordSelected
						? { isRecordSelected: ctx.isRecordSelected }
						: {}),
					...(ctx.itemNotRead ? { itemNotRead: ctx.itemNotRead } : {}),
				});
			}

			if (requested.has("direct_messages")) {
				await runDirectMessagesStream({
					importDir,
					state: typedState.direct_messages,
					timeRange: requested.get("direct_messages")?.time_range,
					detailGaps: ctx.detailGaps,
					emit,
					emitRecord,
					...(ctx.isRecordSelected
						? { isRecordSelected: ctx.isRecordSelected }
						: {}),
					...(ctx.itemNotRead ? { itemNotRead: ctx.itemNotRead } : {}),
				});
			}
		},
	});
}
