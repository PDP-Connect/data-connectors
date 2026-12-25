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
import { isOutsideTimeRange } from "../../packages/polyfill-connectors/src/time-range.ts";
import { archiveExists, streamJsArchive } from "./archive-stream.ts";
import {
	advanceCursor,
	buildDmRecord,
	buildTweetRecord,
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
	timeRange?: { since?: string; until?: string } | undefined;
}

export async function runTweetsStream(ctx: TweetsContext): Promise<void> {
	const { emit, emitRecord, importDir, state, timeRange } = ctx;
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
	let itemOrdinal = 0;
	let unreadable = 0;
	const iterator = streamJsArchive(path)[Symbol.asyncIterator]();
	try {
		for (;;) {
			let step: IteratorResult<unknown>;
			try {
				step = await iterator.next();
			} catch {
				// Only iteration failure is source data failure; sink failures still propagate.
				await emit({
					type: "SKIP_RESULT",
					stream: "tweets",
					reason: "archive_malformed",
					message:
						"The archive file is malformed. Retry with a complete export.",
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
			if (timeRange && isOutsideTimeRange(timeRange, rec.created_at)) {
				continue;
			}
			if (seenIds.has(String(rec.id))) {
				continue;
			}
			seenIds.add(String(rec.id));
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
	if (unreadable > 0) {
		// Report the unreadable rows without stopping the rest. Their ids are
		// not in seenIds, so a repaired export can still import them, while
		// the readable rows are checkpointed by id and never repeat.
		await reportUnreadableRows(emit, "tweets", unreadable);
	}
	await emit({
		type: "STATE",
		stream: "tweets",
		cursor: { last_created_at: latest, seen_ids: [...seenIds] },
	});
}

async function reportUnreadableRows(
	emit: TweetsContext["emit"],
	stream: "tweets" | "direct_messages",
	count: number,
): Promise<void> {
	const noun = stream === "tweets" ? "tweet" : "direct message";
	await emit({
		type: "SKIP_RESULT",
		stream,
		reason: "archive_unreadable_rows",
		message: `Skipped ${count} Twitter archive ${noun}${count === 1 ? "" : "s"} because ${count === 1 ? "the record" : "the records"} could not be read. Retry with a complete export.`,
		...(stream === "direct_messages"
			? { recovery_hint: { action: "manual_action_required", retryable: true } }
			: {}),
		diagnostics: { unreadable_rows: count, retryable: true },
	});
}

interface DmsContext {
	emit: (msg: EmittedMessage) => Promise<void>;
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
		cursor.seenIds.add(String(rec.id));
		cursor.latest = advanceCursor(cursor.latest, rec.created_at);
		await emitRecord("direct_messages", { ...rec });
	}
}

export async function runDirectMessagesStream(ctx: DmsContext): Promise<void> {
	const { emit, emitRecord, importDir, state, timeRange } = ctx;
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
	let conversationOrdinal = 0;
	const iterator = streamJsArchive(path)[Symbol.asyncIterator]();
	try {
		for (;;) {
			let step: IteratorResult<unknown>;
			try {
				step = await iterator.next();
			} catch {
				// Only iteration failure is source data failure; sink failures still propagate.
				await emit({
					type: "SKIP_RESULT",
					stream: "direct_messages",
					reason: "archive_malformed",
					message:
						"The archive file is malformed. Retry with a complete export.",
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
	if (cursor.unreadable > 0) {
		await reportUnreadableRows(emit, "direct_messages", cursor.unreadable);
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
		async collect({ state, requested, emit, emitRecord }) {
			const importDir =
				process.env.TWITTER_ARCHIVE_DIR ||
				join(homedir(), ".pdpp/imports/twitter_archive");
			const typedState = state as Record<string, StreamState | undefined>;

			if (requested.has("tweets")) {
				await runTweetsStream({
					importDir,
					state: typedState.tweets,
					timeRange: requested.get("tweets")?.time_range,
					emit,
					emitRecord,
				});
			}

			if (requested.has("direct_messages")) {
				await runDirectMessagesStream({
					importDir,
					state: typedState.direct_messages,
					timeRange: requested.get("direct_messages")?.time_range,
					emit,
					emitRecord,
				});
			}
		},
	});
}
