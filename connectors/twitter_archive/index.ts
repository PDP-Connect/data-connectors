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
 * prefix to get JSON. Expected files:
 *   data/tweets.js  (or data/tweet.js in older archives)
 *   data/direct-messages.js
 */

import { isMainModule } from "@pdpp/connector-protocol";
import { homedir } from "node:os";
import { join } from "node:path";
import { isMainModule } from "@pdpp/connector-protocol";
import { connectorDiagnostic } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import {
	type EmittedMessage,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { archiveExists, streamJsArchive } from "./archive-stream.ts";
import {
	advanceCursor,
	buildDmRecord,
	buildTweetRecord,
	isBeforeCursor,
	unwrapDmConversation,
	unwrapDmMessage,
	unwrapTweetEntry,
} from "./parsers.ts";
import { validateRecord } from "./schemas.ts";
import type { StreamState } from "./types.ts";

/**
 * Locate `tweets.js`, falling back to the older `tweet.js` filename some
 * archives use. Returns the streaming source path, or null when neither file
 * is present.
 */
function resolveTweetArchivePath(importDir: string): string | null {
	const modern = join(importDir, "data", "tweets.js");
	if (archiveExists(modern)) {
		return modern;
	}
	const legacy = join(importDir, "data", "tweet.js");
	return archiveExists(legacy) ? legacy : null;
}

interface TweetsContext {
	emit: (msg: EmittedMessage) => Promise<void>;
	emitRecord: (stream: string, rec: Record<string, unknown>) => Promise<void>;
	importDir: string;
	state: StreamState | undefined;
}

export async function runTweetsStream(ctx: TweetsContext): Promise<void> {
	const { emit, emitRecord, importDir, state } = ctx;
	const path = resolveTweetArchivePath(importDir);
	if (!path) {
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
	let itemOrdinal = 0;
<<<<<<< HEAD
	let unreadable = 0;
=======
	const iterator = streamJsArchive(path)[Symbol.asyncIterator]();
>>>>>>> origin/main
	try {
		for (;;) {
			let step: IteratorResult<unknown>;
			try {
				step = await iterator.next();
			} catch (err) {
				// Only advancing the archive iterator is an archive read failure.
				// A present-but-malformed archive (not a window.YTD assignment,
				// truncated, or non-array body) is reported as a missing archive,
				// matching the prior whole-file parser that returned null for any
				// non-array body. Delivery errors below propagate unchanged, so a
				// sink failure is never misreported as a bad archive and no STATE
				// cursor is emitted after it.
				await emit({
					type: "SKIP_RESULT",
					stream: "tweets",
					reason: "archive_not_found",
					message: `Twitter archive tweets data could not be parsed: ${(err as Error).message}`,
				});
				return;
			}
			if (step.done) {
				break;
			}
			const raw = step.value;
			itemOrdinal += 1;
			const tweet = unwrapTweetEntry(raw);
			const rec = buildTweetRecord(tweet);
			if (!rec?.id) {
				unreadable += 1;
				continue;
			}
			if (isBeforeCursor(rec.created_at, since)) {
				continue;
			}
			latest = advanceCursor(latest, rec.created_at);
			await emitRecord("tweets", { ...rec });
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
<<<<<<< HEAD
	} catch {
		await reportUnreadableArchive(emit, "tweets");
		return;
=======
	} finally {
		await iterator.return?.(undefined);
>>>>>>> origin/main
	}
	// Entries with no usable id or time cannot be ordered, so holding the
	// cursor would only repeat the same unreadable entries; report them.
	if (unreadable > 0) {
		await reportUnreadableRows(emit, "tweets", unreadable);
	}
	await emit({
		type: "STATE",
		stream: "tweets",
		cursor: { last_created_at: latest },
	});
}

type ArchiveStream = "tweets" | "direct_messages";

async function reportUnreadableArchive(
	emit: TweetsContext["emit"],
	stream: ArchiveStream,
): Promise<void> {
	await emit({
		type: "SKIP_RESULT",
		stream,
		reason: "archive_malformed",
		message: "The archive file is malformed. Retry with a complete export.",
	});
}

async function reportUnreadableRows(
	emit: TweetsContext["emit"],
	stream: ArchiveStream,
	unreadable: number,
): Promise<void> {
	await emit({
		type: "SKIP_RESULT",
		stream,
		reason: "archive_unreadable_rows",
		message: `Skipped ${unreadable} unreadable archive entries. Retry with a complete export.`,
		diagnostics: { unreadable_rows: unreadable, retryable: true },
	});
}

interface DmsContext {
	emit: (msg: EmittedMessage) => Promise<void>;
	emitRecord: (stream: string, rec: Record<string, unknown>) => Promise<void>;
	importDir: string;
	state: StreamState | undefined;
}

/** Cursor box threaded through the per-message loop. */
interface DmCursor {
	unreadable: number;
	latest: string | undefined;
	since: string | undefined;
}

async function emitDmConversation(
	rawConvo: unknown,
	cursor: DmCursor,
	emitRecord: DmsContext["emitRecord"],
): Promise<void> {
	const conversation = unwrapDmConversation(rawConvo);
	if (!conversation || (conversation.messages != null && !Array.isArray(conversation.messages))) {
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
			continue;
		}
		if (isBeforeCursor(rec.created_at, cursor.since)) {
			continue;
		}
		cursor.latest = advanceCursor(cursor.latest, rec.created_at);
		await emitRecord("direct_messages", { ...rec });
	}
}

export async function runDirectMessagesStream(ctx: DmsContext): Promise<void> {
	const { emit, emitRecord, importDir, state } = ctx;
	const path = join(importDir, "data", "direct-messages.js");
	if (!archiveExists(path)) {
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
	let conversationOrdinal = 0;
	const iterator = streamJsArchive(path)[Symbol.asyncIterator]();
	try {
		for (;;) {
			let step: IteratorResult<unknown>;
			try {
				step = await iterator.next();
			} catch (err) {
				// Only advancing the archive iterator is an archive read failure;
				// delivery errors below propagate unchanged and emit no STATE.
				await emit({
					type: "SKIP_RESULT",
					stream: "direct_messages",
					reason: "archive_not_found",
					message: `Twitter archive direct-message data could not be parsed: ${(err as Error).message}`,
				});
				return;
			}
			if (step.done) {
				break;
			}
			const rawConvo = step.value;
			conversationOrdinal += 1;
			await emitDmConversation(rawConvo, cursor, emitRecord);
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
<<<<<<< HEAD
	} catch {
		await reportUnreadableArchive(emit, "direct_messages");
		return;
=======
	} finally {
		await iterator.return?.(undefined);
>>>>>>> origin/main
	}
	if (cursor.unreadable > 0) {
		await reportUnreadableRows(emit, "direct_messages", cursor.unreadable);
	}
	await emit({
		type: "STATE",
		stream: "direct_messages",
		cursor: { last_created_at: cursor.latest },
	});
}

if (isMainModule(import.meta.url)) {
	runConnector({
		name: "twitter_archive",
		validateRecord,
		async collect({ state, requested, emit, emitRecord }) {
			const importDir =
				process.env.TWITTER_ARCHIVE_DIR ||
				join(homedir(), ".pdpp/imports/twitter_archive");
			const typedState = state as Record<string, StreamState | undefined>;

			if (requested.has("tweets")) {
				await runTweetsStream({
					importDir,
					state: typedState.tweets,
					emit,
					emitRecord,
				});
			}

			if (requested.has("direct_messages")) {
				await runDirectMessagesStream({
					importDir,
					state: typedState.direct_messages,
					emit,
					emitRecord,
				});
			}
		},
	});
}
