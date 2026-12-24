// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Pure parsers for the Slack connector. Kept free of slackdump / sqlite /
// Node I/O so they can be unit-tested in isolation (see parsers.test.ts).
// The subprocess runtime, sqlite reads, and clock-dependent helpers live
// in index.ts.

import type { RecordData } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	type ChannelRow,
	epochToIso,
	parseBlob,
	type SlackDataBlob,
	tsToIso,
} from "../slack_browser/archive-records.ts";
import type { DmReadState } from "./slack-api.ts";
import type {
	CanvasRow,
	ChannelCanvasMeta,
	ChannelUserRow,
	SlackReminder,
	SlackStarItem,
	SlackUserGroup,
	TimeRangeLike,
} from "./types.ts";

// Records both Slack connectors collect are built in one place.
export {
	buildChannelRecord,
	buildFileRecord,
	buildMessageAttachmentRecords,
	buildMessageRecord,
	buildReactionRecords,
	buildUserRecord,
	buildWorkspaceRecord,
	epochToIso,
	type ParsedMessage,
	parseBlob,
	parseMessageRow,
	tsToIso,
} from "../slack_browser/archive-records.ts";

// ─── Module-scoped regexes (Biome useTopLevelRegex) ─────────────────────

const SLACK_TIME_FRAC = /\..+$/;
const SLACK_TIME_Z = /Z$/;

// ─── Time helpers ─────────────────────────────────────────────────────

/**
 * slackdump time format is 'YYYY-MM-DDTHH:MM:SS' (no Z, UTC implied).
 * Strip trailing fractional seconds and the trailing Z if present.
 */
export function toSlackTime(iso: string | null): string | null {
	return iso
		? iso.replace(SLACK_TIME_FRAC, "").replace(SLACK_TIME_Z, "")
		: null;
}

// ─── Record builders ────────────────────────────────────────────────────

/**
 * Channel stats observation record: sampled metrics keyed by
 * {channel_id}:{YYYY-MM-DD}. One record per channel per calendar day (UTC).
 * Idempotent within a day; accumulates a time series of member counts.
 */
export function buildChannelStatsRecord(
	r: ChannelRow,
	observedOn: string,
): RecordData {
	const d = parseBlob(r.data);
	return {
		id: `${r.id}:${observedOn}`,
		channel_id: r.id,
		observed_on: observedOn,
		num_members: d.num_members ?? null,
	};
}

export function buildChannelMembershipRecord(
	r: ChannelUserRow,
	// Collection time is the envelope's job (PDPP spec-core), not `data`'s.
	// Kept positionally so call sites and siblings stay stable.
	_emittedAt: string,
): RecordData {
	return {
		id: `${r.CHANNEL_ID}:${r.USER_ID}`,
		channel_id: r.CHANNEL_ID,
		user_id: r.USER_ID,
	};
}

/** How many reactions Slack counted on a message without naming the person. */
export function countUnlistedReactions(
	reactions: SlackDataBlob["reactions"],
): number {
	if (!Array.isArray(reactions)) {
		return 0;
	}
	let unlisted = 0;
	for (const reaction of reactions) {
		const listed = Array.isArray(reaction?.users) ? reaction.users.length : 0;
		unlisted += Math.max(0, (reaction?.count ?? 0) - listed);
	}
	return unlisted;
}

/**
 * Build channel_id → canvas-meta map from the latest-chunk CHANNEL rows.
 * Used by the canvases stream to surface is_empty / quip_thread_id that
 * sit on the channel record rather than the file record.
 */
export function buildChannelCanvasIndex(
	chanRows: readonly ChannelRow[],
): Map<string, ChannelCanvasMeta> {
	const idx = new Map<string, ChannelCanvasMeta>();
	for (const r of chanRows) {
		const d = parseBlob(r.data);
		const cv = d.properties?.canvas;
		if (cv?.file_id) {
			idx.set(cv.file_id, {
				channel_id: r.id,
				is_empty: cv.is_empty ?? null,
				quip_thread_id: cv.quip_thread_id || null,
			});
		}
	}
	return idx;
}

export function buildCanvasRecord(
	r: CanvasRow,
	channelCanvasIndex: ReadonlyMap<string, ChannelCanvasMeta>,
): RecordData {
	const d = parseBlob(r.data);
	const chanMeta = channelCanvasIndex.get(r.id);
	const createdSec = d.created ?? null;
	const updatedSec = d.updated ?? d.timestamp ?? null;
	return {
		id: r.id,
		file_id: r.id,
		channel_id: r.channel_id || chanMeta?.channel_id || null,
		message_id: r.message_id === null ? null : String(r.message_id),
		title: d.title ?? null,
		name: r.filename ?? d.name ?? null,
		author_id: d.user || null,
		is_empty: chanMeta?.is_empty ?? null,
		quip_thread_id: chanMeta?.quip_thread_id || null,
		content_bytes: d.size ?? null,
		content_markdown: null,
		mimetype: d.mimetype ?? null,
		filetype: d.filetype ?? null,
		pretty_type: d.pretty_type ?? null,
		created: createdSec,
		created_at: epochToIso(createdSec),
		updated: updatedSec,
		updated_at: epochToIso(updatedSec),
		permalink: d.permalink ?? null,
		url_private: d.url_private ?? r.url ?? null,
	};
}

// ─── Direct Slack Web API record builders (stars/user_groups/reminders/dm_read_states) ──

/**
 * `stars.list` items carry no stable ID of their own — build a composite
 * key from the starred entity's own identifiers so repeated runs produce
 * the same `id` for the same star. Mirrors the manifest's declared
 * `target_id`/`channel_id`/`message_ts`/`file_id` fields.
 */
export function buildStarRecord(item: SlackStarItem): RecordData {
	const itemType = item.type ?? null;
	const channelId = item.channel ?? null;
	const messageTs = item.message?.ts ?? null;
	const fileId = item.file?.id ?? null;
	const targetId = fileId ?? messageTs ?? channelId;
	const idParts = [
		itemType ?? "star",
		channelId ?? "",
		messageTs ?? "",
		fileId ?? "",
	].filter((p) => p !== "");
	return {
		id: idParts.join(":"),
		item_type: itemType,
		target_id: targetId,
		channel_id: channelId,
		message_ts: messageTs,
		file_id: fileId,
		user_id: item.message?.user ?? null,
		starred_at: epochToIso(item.date_create),
	};
}

export function buildUserGroupRecord(g: SlackUserGroup): RecordData {
	return {
		id: g.id,
		team_id: g.team_id ?? null,
		handle: g.handle ?? null,
		name: g.name ?? null,
		description: g.description ?? null,
		is_external: g.is_external ?? null,
		is_subteam: g.is_subteam ?? null,
		member_ids: Array.isArray(g.users) ? g.users : null,
		channel_ids: Array.isArray(g.prefs?.channels) ? g.prefs.channels : null,
		created: g.date_create ?? null,
		created_at: epochToIso(g.date_create),
		updated: g.date_update ?? null,
		deleted: typeof g.date_delete === "number" ? g.date_delete > 0 : null,
	};
}

export function buildReminderRecord(r: SlackReminder): RecordData {
	return {
		id: r.id,
		creator_id: r.creator ?? null,
		user_id: r.user ?? null,
		text: r.text ?? null,
		recurring: r.recurring ?? null,
		time: r.time ?? null,
		scheduled_at: epochToIso(r.time),
		complete_ts: r.complete_ts ?? null,
		completed_at: r.complete_ts ? epochToIso(r.complete_ts) : null,
	};
}

/**
 * `conversations.info`'s `last_read` is a Slack "seconds.micros" ts string
 * (same format as message `ts`), not ISO — the manifest declares
 * `last_read`/`last_read_at` as `format: date-time`, so convert via
 * `tsToIso` (mirrors how the `messages` stream derives `sent_at` from `ts`).
 */
export function buildDmReadStateRecord(
	state: DmReadState,
	// Collection time is the envelope's job (PDPP spec-core), not `data`'s.
	// Kept positionally so call sites and siblings stay stable.
	_emittedAt: string,
): RecordData {
	const lastReadIso = tsToIso(state.lastRead);
	return {
		id: state.channelId,
		channel_id: state.channelId,
		last_read: lastReadIso,
		last_read_at: lastReadIso,
		unread_count: state.unreadCount,
		unread_count_display: state.unreadCountDisplay,
	};
}

// ─── Cursor selection ──────────────────────────────────────────────────

/**
 * Pick the committed `messages.last_ts` cursor, preserving the prior value
 * if nothing newer was seen this run (otherwise the cursor would go
 * backward on a no-op resume). Slack ts strings compare lexicographically
 * in the same order they compare numerically.
 */
export function selectCommittedMaxTs(
	priorMaxTs: string | null,
	runMaxTs: string | null,
): string | null {
	if (runMaxTs && (priorMaxTs === null || runMaxTs > priorMaxTs)) {
		return runMaxTs;
	}
	return priorMaxTs;
}

// ─── Time range extraction ─────────────────────────────────────────────

export function extractMessageTimeRange(timeRange: TimeRangeLike | undefined): {
	timeFrom: string | null;
	timeTo: string | null;
} {
	if (!timeRange) {
		return { timeFrom: null, timeTo: null };
	}
	return {
		timeFrom: timeRange.from || null,
		timeTo: timeRange.to || null,
	};
}
