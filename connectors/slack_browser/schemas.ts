// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The Slack source's record contracts, and the Web API answer shapes this
 * browser profile reads.
 *
 * The browser profile emits the same records as the archive profile for the
 * streams it declares: connectors/slack uses the record schemas below, and
 * index.test.ts asserts the two manifests carry identical stream contracts.
 *
 * The Web API schemas are deliberately loose: a message, channel or user
 * object keeps every field Slack sent, because the record builders in
 * archive-records.ts read the whole object as the data blob the archive
 * profile would have stored. Each schema pins only the fields this profile's own logic
 * branches on.
 */

import { pdppSafeText } from "@pdpp/connector-protocol/pdpp-safe-text";
import { z } from "zod";
import { makeValidateRecord } from "../../packages/polyfill-connectors/src/schema-registry.ts";
import { SLACK_DISPLAY_TEXT_LIMIT } from "./message-display-text.ts";

// Module-scoped regexes (Biome useTopLevelRegex).
const SLACK_TS_RE = /^\d{10}\.\d{1,6}$/; // "seconds.micros" format, not ISO
const SLACK_ID_RE = /^[A-Z][A-Z0-9]+$/;
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;

// ─── Records ────────────────────────────────────────────────────────────

// Shared field schemas (permissive).
const slackIdSchema = z.string().regex(SLACK_ID_RE).nullable();
const slackTsSchema = z.string().regex(SLACK_TS_RE).nullable();
const isoDatetimeSchema = z.string().regex(ISO_DATETIME_RE);
const nullableIsoDatetimeSchema = isoDatetimeSchema.nullable();
const nullableBoolSchema = z.boolean().nullable();
const nonNegativeIntSchema = z.number().int().min(0);
const nullableNonNegativeIntSchema = z.number().int().min(0).nullable();

// channels stream: structural and identity fields only.
// num_members (sampled metric) moved to channel_stats stream.
export const channelsSchema = z.object({
	id: z.string().regex(SLACK_ID_RE),
	name: pdppSafeText.nullable(),
	name_normalized: z.string().nullable(),
	is_channel: nullableBoolSchema,
	is_group: nullableBoolSchema,
	is_im: nullableBoolSchema,
	is_mpim: nullableBoolSchema,
	is_private: nullableBoolSchema,
	is_shared: nullableBoolSchema,
	is_ext_shared: nullableBoolSchema,
	is_org_shared: nullableBoolSchema,
	is_archived: nullableBoolSchema,
	is_general: nullableBoolSchema,
	is_member: nullableBoolSchema,
	is_read_only: nullableBoolSchema,
	creator: z.string().nullable(),
	created: z.number().int().nullable(), // Unix epoch seconds
	created_at: nullableIsoDatetimeSchema,
	topic: z.string().nullable(),
	topic_creator: z.string().nullable(),
	topic_last_set: z.number().int().min(0).nullable(),
	purpose: z.string().nullable(),
	purpose_creator: z.string().nullable(),
	purpose_last_set: z.number().int().min(0).nullable(),
	user: z.string().nullable(),
	shared_team_ids: z.array(z.string()).nullable(),
	context_team_id: z.string().nullable(),
	previous_names: z.array(z.string()).nullable(),
	has_canvas: nullableBoolSchema,
	canvas_file_id: slackIdSchema,
	posting_restricted: nullableBoolSchema,
	threads_restricted: nullableBoolSchema,
});

// users stream: 5 records in sample
export const usersSchema = z.object({
	id: z.string().regex(SLACK_ID_RE),
	team_id: slackIdSchema,
	name: pdppSafeText.nullable(),
	real_name: z.string().nullable(),
	real_name_normalized: z.string().nullable(),
	display_name: z.string().nullable(),
	display_name_normalized: z.string().nullable(),
	first_name: z.string().nullable(),
	last_name: z.string().nullable(),
	email: z.string().nullable(), // PII field but allowed
	phone: z.string().nullable(),
	title: pdppSafeText.nullable(),
	status_text: z.string().nullable(),
	status_emoji: z.string().nullable(),
	status_expiration: z.number().int().min(0).nullable(),
	tz: z.string().nullable(),
	tz_label: z.string().nullable(),
	tz_offset: z.number().int().nullable(), // Can be negative (e.g., -25200)
	color: z.string().nullable(),
	is_bot: nullableBoolSchema,
	is_admin: nullableBoolSchema,
	is_owner: nullableBoolSchema,
	is_primary_owner: nullableBoolSchema,
	is_restricted: nullableBoolSchema,
	is_ultra_restricted: nullableBoolSchema,
	is_stranger: nullableBoolSchema,
	is_invited_user: nullableBoolSchema,
	is_app_user: nullableBoolSchema,
	deleted: nullableBoolSchema,
	has_2fa: nullableBoolSchema,
	two_factor_type: z.string().nullable(),
	image_192_url: z.string().nullable(), // URL but don't enforce format
	enterprise_id: slackIdSchema,
	updated: z.number().int().nullable(), // Unix epoch seconds
});

// messages stream: 5 records in sample, but 196k total (most populous).
// Be EXTRA permissive: ts is STRING "seconds.micros", sent_at is ISO.
export const messagesSchema = z.object({
	id: z.string().min(3), // "channel_id:ts" format
	channel_id: z.string().regex(SLACK_ID_RE),
	user_id: slackIdSchema,
	bot_id: slackIdSchema,
	team_id: slackIdSchema,
	client_msg_id: z.string().nullable(),
	ts: z.string().regex(SLACK_TS_RE), // CRITICAL: "seconds.micros", not ISO
	sent_at: isoDatetimeSchema, // Derived ISO, always present
	thread_ts: slackTsSchema,
	parent_user_id: slackIdSchema,
	is_thread_parent: z.boolean(),
	reply_count: nullableNonNegativeIntSchema,
	reply_user_ids: z.array(z.string()).nullable(),
	latest_reply: z.string().nullable(),
	subtype: z.string().nullable(), // "bot_message", "channel_join", etc. or null
	is_tombstone: z.boolean(),
	text: pdppSafeText.max(10_000_000).nullable(), // Very large messages allowed
	display_text: pdppSafeText
		.max(SLACK_DISPLAY_TEXT_LIMIT)
		.nullable()
		.optional(),
	edited_ts: slackTsSchema,
	edited_by: slackIdSchema,
	has_files: z.boolean(),
	file_count: nullableNonNegativeIntSchema,
	has_attachments: z.boolean(),
	attachment_count: nullableNonNegativeIntSchema,
	has_blocks: z.boolean(),
	reaction_count: nonNegativeIntSchema,
	is_pinned: z.boolean(),
	pinned_to: z.array(z.string()).nullable(),
	metadata_event_type: z.string().nullable(),
});

// reactions stream: 5 records in sample
export const reactionsSchema = z.object({
	id: z.string().min(3).max(300), // Composite: "message_id:emoji:user_id"
	message_id: z.string().min(3),
	channel_id: z.string().regex(SLACK_ID_RE),
	user_id: z.string().regex(SLACK_ID_RE),
	emoji: z.string().min(1).max(200), // Can be ":custom_name:" or plain "heart"
});

// files stream: 5 records in sample
export const filesSchema = z.object({
	id: z.string().regex(SLACK_ID_RE),
	name: pdppSafeText.nullable(),
	title: pdppSafeText.nullable(),
	mimetype: z.string().nullable(),
	filetype: z.string().nullable(),
	pretty_type: z.string().nullable(),
	size: nullableNonNegativeIntSchema,
	created: z.number().int().nullable(), // Unix epoch seconds
	created_at: nullableIsoDatetimeSchema,
	uploader_id: slackIdSchema,
	is_public: nullableBoolSchema,
	is_external: nullableBoolSchema,
	is_starred: nullableBoolSchema,
	external_type: z.string().nullable(),
	mode: z.string().nullable(),
	permalink: z.string().nullable(),
	url_private: z.string().nullable(),
	original_w: nullableNonNegativeIntSchema, // Nullable for non-images
	original_h: nullableNonNegativeIntSchema,
});

// message_attachments stream: 5 records in sample
export const messageAttachmentsSchema = z.object({
	id: z.string().min(3).max(300), // Composite: "message_id:att:index"
	message_id: z.string().min(3),
	channel_id: z.string().regex(SLACK_ID_RE),
	index: nonNegativeIntSchema,
	fallback: z.string().nullable(),
	service_name: z.string().nullable(),
	service_icon: z.string().nullable(),
	title: pdppSafeText.nullable(),
	title_link: z.string().nullable(),
	text: pdppSafeText.max(10_000_000).nullable(),
	from_url: z.string().nullable(),
	image_url: z.string().nullable(),
	thumb_url: z.string().nullable(),
	author_name: z.string().nullable(),
	author_link: z.string().nullable(),
	color: z.string().nullable(),
});

// workspace stream: 1 record in sample
export const workspaceSchema = z.object({
	id: z.string().regex(SLACK_ID_RE),
	name: pdppSafeText.nullable(),
	domain: z.string().nullable(),
	email_domain: z.string().nullable(),
	enterprise_id: slackIdSchema,
	enterprise_name: z.string().nullable(),
	url: z.string().nullable(),
	icon_url: z.string().nullable(),
	authenticated_user_id: slackIdSchema,
	authenticated_username: z.string().nullable(),
	authenticated_bot_id: slackIdSchema,
});

export const starsSchema = z.object({
	id: z.string().min(1).max(300),
	item_type: z.string().nullable(),
	target_id: z.string().nullable(),
	channel_id: z.string().nullable(),
	message_ts: z.string().nullable(),
	file_id: z.string().nullable(),
	user_id: z.string().nullable(),
	starred_at: nullableIsoDatetimeSchema,
});

export const userGroupsSchema = z.object({
	id: z.string().min(1).max(300),
	team_id: z.string().nullable(),
	handle: z.string().nullable(),
	name: pdppSafeText.nullable(),
	description: z.string().nullable(),
	is_external: nullableBoolSchema,
	is_subteam: nullableBoolSchema,
	member_ids: z.array(z.string()).nullable(),
	channel_ids: z.array(z.string()).nullable(),
	created: z.number().int().nullable(),
	created_at: nullableIsoDatetimeSchema,
	updated: z.number().int().nullable(),
	deleted: nullableBoolSchema,
});

export const remindersSchema = z.object({
	id: z.string().min(1).max(300),
	creator_id: z.string().nullable(),
	user_id: z.string().nullable(),
	text: pdppSafeText.max(10_000_000).nullable(),
	recurring: nullableBoolSchema,
	time: z.number().int().nullable(),
	scheduled_at: nullableIsoDatetimeSchema,
	complete_ts: z.number().int().nullable(),
	completed_at: nullableIsoDatetimeSchema,
});

export const SCHEMAS: Record<string, z.ZodTypeAny> = {
	workspace: workspaceSchema,
	channels: channelsSchema,
	users: usersSchema,
	messages: messagesSchema,
	message_attachments: messageAttachmentsSchema,
	reactions: reactionsSchema,
	files: filesSchema,
	user_groups: userGroupsSchema,
	reminders: remindersSchema,
	stars: starsSchema,
};

export const validateRecord = makeValidateRecord(SCHEMAS);

// ─── Web API answers ────────────────────────────────────────────────────

/** What every Web API method answers with, on top of its own payload. */
export const envelopeSchema = z.looseObject({
	ok: z.boolean(),
	error: z.string().optional(),
	response_metadata: z
		.looseObject({ next_cursor: z.string().optional() })
		.optional(),
});

/** One workspace the web client is signed in to, as read from its local config. The session token is never part of this. */
export const signedInTeamSchema = z.object({
	id: z.string().min(1),
	name: z.string(),
	domain: z.string(),
	url: z.string(),
});

export const signedInTeamsSchema = z.array(signedInTeamSchema);

export const authTestSchema = envelopeSchema.extend({
	url: z.string().optional(),
	team: z.string().optional(),
	user: z.string().optional(),
	team_id: z.string().optional(),
	user_id: z.string().optional(),
	bot_id: z.string().optional(),
	enterprise_id: z.string().optional(),
});

export const teamInfoSchema = envelopeSchema.extend({
	team: z
		.looseObject({
			id: z.string(),
			name: z.string().optional(),
			domain: z.string().optional(),
			enterprise_id: z.string().optional(),
		})
		.optional(),
});

export const userObjectSchema = z.looseObject({
	id: z.string(),
	name: z.string().optional(),
});

export const usersListSchema = envelopeSchema.extend({
	members: z.array(userObjectSchema).optional(),
});

export const conversationObjectSchema = z.looseObject({
	id: z.string(),
	name: z.string().optional(),
	is_im: z.boolean().optional(),
	is_mpim: z.boolean().optional(),
	is_private: z.boolean().optional(),
	is_archived: z.boolean().optional(),
});

export const conversationsListSchema = envelopeSchema.extend({
	channels: z.array(conversationObjectSchema).optional(),
});

export const messageFileSchema = z.looseObject({
	id: z.string().optional(),
	name: z.string().optional(),
	mode: z.string().optional(),
	url_private: z.string().optional(),
});

export const messageObjectSchema = z.looseObject({
	ts: z.string().regex(SLACK_TS_RE),
	text: z.string().optional(),
	thread_ts: z.string().optional(),
	reply_count: z.number().int().optional(),
	latest_reply: z.string().optional(),
	files: z.array(messageFileSchema).optional(),
});

export const historySchema = envelopeSchema.extend({
	messages: z.array(messageObjectSchema).optional(),
	has_more: z.boolean().optional(),
});

export const reactionsGetSchema = envelopeSchema.extend({
	message: z
		.looseObject({ reactions: z.array(z.unknown()).optional() })
		.optional(),
});

export const userGroupObjectSchema = z.object({
	id: z.string(),
	team_id: z.string().optional(),
	handle: z.string().optional(),
	name: z.string().optional(),
	description: z.string().optional(),
	is_external: z.boolean().optional(),
	is_subteam: z.boolean().optional(),
	users: z.array(z.string()).optional(),
	prefs: z.object({ channels: z.array(z.string()).optional() }).optional(),
	date_create: z.number().optional(),
	date_update: z.number().optional(),
	date_delete: z.number().optional(),
});

export const userGroupsListSchema = envelopeSchema.extend({
	usergroups: z.array(userGroupObjectSchema).optional(),
});

export const reminderObjectSchema = z.object({
	id: z.string(),
	creator: z.string().optional(),
	user: z.string().optional(),
	text: z.string().optional(),
	recurring: z.boolean().optional(),
	time: z.number().optional(),
	complete_ts: z.number().optional(),
});

export const remindersListSchema = envelopeSchema.extend({
	reminders: z.array(reminderObjectSchema).optional(),
});

export const starObjectSchema = z.object({
	type: z.string().optional(),
	channel: z.string().optional(),
	date_create: z.number().optional(),
	file: z.object({ id: z.string().optional() }).optional(),
	message: z
		.object({ ts: z.string().optional(), user: z.string().optional() })
		.optional(),
});

export const starsListSchema = envelopeSchema.extend({
	items: z.array(starObjectSchema).optional(),
});

export const searchMatchSchema = z.looseObject({
	ts: z.string().optional(),
	permalink: z.string().optional(),
	channel: z.looseObject({ id: z.string() }).optional(),
});

export const searchMessagesSchema = envelopeSchema.extend({
	messages: z
		.looseObject({
			total: z.number().optional(),
			matches: z.array(searchMatchSchema).optional(),
			paging: z
				.looseObject({
					page: z.number().optional(),
					pages: z.number().optional(),
				})
				.optional(),
		})
		.optional(),
});

const historyContinuationSchema = z.object({
	latest: z.string(),
	oldest: z.number(),
	top: z.string(),
});

/** The `messages` stream's checkpoint, as this profile writes it. */
export const messagesCursorSchema = z.object({
	channel_last_ts: z.record(z.string(), z.string()),
	floor_ts: z.number(),
	format: z.literal(1),
	/**
	 * By workspace id, when the last run that read the workspace started, in Unix
	 * seconds: its thread replies before that were looked for. One number per
	 * workspace, kept as it is while the workspace is signed out. A run that goes
	 * on with `unfinished` keeps the start of the first part.
	 */
	replies_checked_by_team: z.record(z.string(), z.number()).optional(),
	/** The one time versions up to 0.1.32 wrote for all workspaces together; read, no longer written. */
	replies_checked_ts: z.number().optional(),
	/** A full refresh ran out of time: the next run goes on with it. */
	full_read: z.literal(true).optional(),
	/**
	 * Conversations a run had no time for, wholly or in part, by
	 * `<team>/<conversation>`: `missed` is how many runs in a row did not open
	 * it, `replies_since` the oldest reply time (Unix seconds) it owes a look
	 * for. The next run reads only these, those that waited longest first.
	 */
	unfinished: z
		.record(
			z.string(),
			z.object({
				missed: z.number(),
				replies_since: z.number(),
				/** Threads search named that this pass has read to their end. */
				threads_read: z.array(z.string()).optional(),
			}),
		)
		.optional(),
	/**
	 * Conversations whose history a run stopped reading (page cap or time), by
	 * `<team>/<conversation>`: `latest` is the oldest message reached (the next
	 * run resumes below it), `oldest` the floor of that walk, `top` the newest
	 * message read. The new-message watermark (channel_last_ts) does not move
	 * until the conversation is read down to its floor.
	 */
	history_continuations: z
		.record(
			z.string(),
			z.union([
				historyContinuationSchema,
				// More than one owed interval: a walk narrowed by a grant's until can
				// leave a part above it and a part below where it stopped.
				z.array(historyContinuationSchema).min(1),
			]),
		)
		.optional(),
	/**
	 * Thread replies still owed: `<team>/<conversation>` to parent ts to the
	 * last reply read, or to disjoint owed intervals (`after` the last reply
	 * read, before `latest` when set) when a temporary scope clipped a fetch
	 * and left the parts outside it owed separately.
	 */
	thread_continuations: z
		.record(
			z.string(),
			z.record(
				z.string(),
				z.union([
					z.string(),
					z
						.array(
							z.object({
								after: z.string(),
								latest: z.string().optional(),
							}),
						)
						.min(1),
				]),
			),
		)
		.optional(),
});
