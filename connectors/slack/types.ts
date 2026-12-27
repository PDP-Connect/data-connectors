// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ReadSince } from "../../packages/polyfill-connectors/src/start-date.ts";

// Shapes for the Slack connector. Extracted from index.ts so parsers.ts
// and tests can import them without pulling in the slackdump subprocess
// runtime entry.

import type {
	FileRow,
	SlackDataBlob,
} from "../slack_browser/archive-records.ts";

export type {
	ChannelRow,
	FileRow,
	MessageRow,
	SlackDataBlob,
	UserRow,
	WorkspaceRow,
} from "../slack_browser/archive-records.ts";

// ─── SQLite row shapes (from slackdump's sqlite archive) ────────────────

export interface ChannelUserRow {
	CHANNEL_ID: string;
	USER_ID: string;
}

export interface CanvasRow extends FileRow {
	channel_id: string | null;
	message_id: number | null;
}

// ─── Parsed Slack JSON shapes ───────────────────────────────────────────

export interface SlackdumpRunResult {
	stderr: string;
	stdout: string;
}

export interface MessagesState extends ReadSince {
	/** Team and user this position belongs to (`slackAccountKey`). */
	account?: string;
	archive_dir?: string;
	channel_last_ts?: Record<string, string>;
	/** Last completed daily check of the base archive, keyed by archive path. */
	deep_checked_at?: Record<string, string>;
	last_ts?: string | null;
	observed_channel_ids?: string[];
	/** True once an earlier sync saved messages of another sign-in under this
	 * connection; only deleting that data ends it. */
	other_account_data?: boolean;
	/** Messages (`messageKey`) whose full reaction list Slack still owes. */
	owed_reactions?: string[];
	/** Newest archive chunk already read, keyed by archive path. */
	read_chunk_ids?: Record<string, number>;
	/**
	 * The detail streams (reactions, message_attachments) that were read for the
	 * messages up to this position, each with its channels, or null for all of
	 * them. A stream that is missing here was not read, or an older version saved
	 * the position without saying so.
	 */
	read_with?: Record<string, string[] | null>;
	/**
	 * Last time (ISO timestamp) a scoped archive at this path had `slackdump
	 * resume` actually invoked against it, keyed by archive path. Lets
	 * reconcileMessageSourceCache throttle a scoped archive's own resume calls
	 * to at most once per SLACK_LOOKBACK_DAYS: since `resume -lookback pNd`
	 * cannot discover anything older than `now - N days` regardless of how
	 * often it runs, invoking it more often than every N days cannot recover
	 * data a less-frequent invocation would miss — the deferred backlog is
	 * caught in one call once the throttle window elapses. Without this, a
	 * scoped archive whose covering channel is permanently and actively
	 * missing from the main archive (e.g. member-only exclusion after leaving
	 * a still-active channel) gets a full `resume` re-sync of its ENTIRE
	 * recorded channel set on every run forever, with cost scaling with the
	 * archive's total accumulated size, not with genuinely new/owed data.
	 */
	scoped_archive_resumed_at?: Record<string, string>;
}

export interface ChannelCanvasMeta {
	channel_id: string;
	is_empty: boolean | null;
	quip_thread_id: string | null;
}

/** Stream-scope time_range slice we consume. Kept local so parsers.ts
 * doesn't depend on the connector runtime. */
export interface TimeRangeLike {
	from?: string | null;
	to?: string | null;
}

/** One emoji on a message. Slack may list fewer `users` than `count`. */
export type SlackReaction = NonNullable<SlackDataBlob["reactions"]>[number];

// ─── Slack Web API response shapes (direct-API gap streams) ────────────
// stars/user_groups/reminders/dm_read_states are not producible from the
// slackdump archive (see openspec/changes/complete-slack-bundled-connector-coverage);
// these shapes mirror the JSON `rusq/slack`'s Go client parses for the same
// endpoints, permissive on optional fields per Slack's API conventions.

export interface SlackAuthTestResponse {
	error?: string;
	ok: boolean;
	team_id?: string;
	user_id?: string;
}

export interface SlackReactionsGetResponse {
	error?: string;
	message?: { reactions?: SlackReaction[] };
	ok: boolean;
}

export interface SlackApiError {
	error?: string;
	ok: boolean;
}

export interface SlackStarItem {
	channel?: string;
	date_create?: number;
	file?: { id?: string };
	message?: { ts?: string; user?: string };
	type?: string;
}

export interface SlackStarsListResponse extends SlackApiError {
	items?: SlackStarItem[];
	response_metadata?: { next_cursor?: string };
}

export interface SlackUserGroup {
	auto_type?: string | null;
	channel_count?: number;
	created_by?: string;
	date_create?: number;
	date_delete?: number;
	date_update?: number;
	description?: string;
	handle?: string;
	id: string;
	is_external?: boolean;
	is_subteam?: boolean;
	name?: string;
	prefs?: { channels?: string[] };
	team_id?: string;
	user_count?: number;
	users?: string[];
}

export interface SlackUserGroupsListResponse extends SlackApiError {
	usergroups?: SlackUserGroup[];
}

export interface SlackReminder {
	complete_ts?: number;
	creator?: string;
	id: string;
	recurring?: boolean;
	text?: string;
	time?: number;
	user?: string;
}

export interface SlackRemindersListResponse extends SlackApiError {
	reminders?: SlackReminder[];
}

export interface SlackConversationInfoResponse extends SlackApiError {
	channel?: {
		id: string;
		last_read?: string;
		unread_count?: number;
		unread_count_display?: number;
	};
}
