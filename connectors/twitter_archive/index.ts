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
	let skippedCount = 0;
	const iterator = streamJsArchive(path)[Symbol.asyncIterator]();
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
			if (!rec) {
				skippedCount += 1;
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
	} finally {
		await iterator.return?.(undefined);
	}
	if (skippedCount > 0) {
		await emit({
			type: "SKIP_RESULT",
			stream: "tweets",
			reason: "invalid_record",
			message: `Skipped ${skippedCount} Twitter archive tweet${skippedCount === 1 ? "" : "s"} because the record could not be read.`,
		});
	}
	await emit({
		type: "STATE",
		stream: "tweets",
		cursor: { last_created_at: latest },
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
	latest: string | undefined;
	since: string | undefined;
	skippedCount: number;
}

async function emitDmConversation(
	rawConvo: unknown,
	cursor: DmCursor,
	emitRecord: DmsContext["emitRecord"],
): Promise<void> {
	const conversation = unwrapDmConversation(rawConvo);
	const convId = conversation.conversationId || null;
	for (const msg of conversation.messages || []) {
		const mm = unwrapDmMessage(msg);
		const rec = buildDmRecord(mm, convId);
		if (!rec) {
			cursor.skippedCount += 1;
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
		since: state?.last_created_at,
		latest: state?.last_created_at,
		skippedCount: 0,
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
	} finally {
		await iterator.return?.(undefined);
	}
	if (cursor.skippedCount > 0) {
		await emit({
			type: "SKIP_RESULT",
			stream: "direct_messages",
			reason: "invalid_record",
			message: `Skipped ${cursor.skippedCount} Twitter archive direct message${cursor.skippedCount === 1 ? "" : "s"} because the record could not be read.`,
		});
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
