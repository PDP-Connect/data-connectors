// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Zod schemas for Slack stream records (13 manifest-declared streams,
 * 349k observed records).
 * Validation is permissive: Slack's API is well-structured, but we
 * prioritize coverage over strictness to avoid false positives.
 *
 * CRITICAL: messages.ts is a STRING-FORMATTED FLOAT (e.g. "1714032849.123456"),
 * NOT a number or ISO. Use regex: ^\d{10}\.\d{1,6}$.
 *
 * Slack ID prefixes vary widely (channels: C/D/G, users: U/W/B, files: F, etc.).
 * Use permissive regex ^[A-Z][A-Z0-9]+$ rather than strict prefix validation.
 *
 * The streams both Slack connectors collect have one schema, in
 * connectors/slack_browser/schemas.ts. This file holds only the others.
 */

import { pdppSafeText } from "@pdpp/connector-protocol/pdpp-safe-text";
import { z } from "zod";
import { makeValidateRecord } from "../../packages/polyfill-connectors/src/schema-registry.ts";
import {
	channelsSchema,
	filesSchema,
	messageAttachmentsSchema,
	messagesSchema,
	reactionsSchema,
	remindersSchema,
	starsSchema,
	userGroupsSchema,
	usersSchema,
	workspaceSchema,
} from "../slack_browser/schemas.ts";

// Text-field classification (docs/reference/binary-content-invariant-design-brief.md §4.4):
//   - Free-form text (message text, names, titles, body content) → pdppSafeText
//   - Regex-validated structural strings (Slack IDs, timestamps) → z.string().regex(...)

// Module-scoped regexes (Biome useTopLevelRegex).
const SLACK_ID_RE = /^[A-Z][A-Z0-9]+$/;
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;
const ISO_DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

// Shared field schemas (permissive).
const slackIdSchema = z.string().regex(SLACK_ID_RE).nullable();
const nullableIsoDatetimeSchema = z.string().regex(ISO_DATETIME_RE).nullable();
const nullableBoolSchema = z.boolean().nullable();
const nullableNonNegativeIntSchema = z.number().int().min(0).nullable();

// channel_stats stream: sampled metrics keyed by {channel_id}:{YYYY-MM-DD}.
// One record per channel per calendar day (UTC). Cursor: observed_on.
export const channelStatsSchema = z.object({
	id: z.string().min(3).max(300), // "{channel_id}:{YYYY-MM-DD}"
	channel_id: z.string().regex(SLACK_ID_RE),
	observed_on: z.string().regex(ISO_DATE_ONLY_RE),
	num_members: nullableNonNegativeIntSchema,
});

// channel_memberships stream: 5 records in sample
export const channelMembershipsSchema = z.object({
	id: z.string().min(3).max(300), // Composite: "channel_id:user_id"
	channel_id: z.string().regex(SLACK_ID_RE),
	user_id: z.string().regex(SLACK_ID_RE),
});

// canvases stream: 5 records in sample
export const canvasesSchema = z.object({
	id: z.string().regex(SLACK_ID_RE),
	file_id: z.string().regex(SLACK_ID_RE),
	channel_id: slackIdSchema,
	message_id: z.string().nullable(),
	title: pdppSafeText.nullable(),
	name: pdppSafeText.nullable(),
	author_id: slackIdSchema,
	is_empty: nullableBoolSchema,
	quip_thread_id: z.string().nullable(),
	content_bytes: nullableNonNegativeIntSchema,
	content_markdown: pdppSafeText.max(10_000_000).nullable(),
	mimetype: z.string().nullable(),
	filetype: z.string().nullable(),
	pretty_type: z.string().nullable(),
	created: z.number().int().nullable(),
	created_at: nullableIsoDatetimeSchema,
	updated: z.number().int().nullable(),
	updated_at: nullableIsoDatetimeSchema,
	permalink: z.string().nullable(),
	url_private: z.string().nullable(),
});

export const dmReadStatesSchema = z.object({
	id: z.string().min(1).max(300),
	channel_id: z.string(),
	last_read: nullableIsoDatetimeSchema,
	last_read_at: nullableIsoDatetimeSchema,
	unread_count: nullableNonNegativeIntSchema,
	unread_count_display: nullableNonNegativeIntSchema,
});

export {
	channelsSchema,
	filesSchema,
	messagesSchema,
	remindersSchema,
	starsSchema,
	userGroupsSchema,
};

/**
 * Stream→schema mapping. Single source of truth for manifest-declared streams.
 * Provides type-safety and shape validation before records reach the runtime.
 */
export const SCHEMAS: Record<string, z.ZodTypeAny> = {
	channels: channelsSchema,
	channel_stats: channelStatsSchema,
	users: usersSchema,
	messages: messagesSchema,
	reactions: reactionsSchema,
	files: filesSchema,
	message_attachments: messageAttachmentsSchema,
	channel_memberships: channelMembershipsSchema,
	canvases: canvasesSchema,
	workspace: workspaceSchema,
	stars: starsSchema,
	user_groups: userGroupsSchema,
	reminders: remindersSchema,
	dm_read_states: dmReadStatesSchema,
};

export const validateRecord = makeValidateRecord(SCHEMAS);
