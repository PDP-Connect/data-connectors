// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Zod schemas of the Google Messages records; mirrors manifest.json. */

import { pdppSafeText } from "@pdpp/connector-protocol/pdpp-safe-text";
import { z } from "zod";
import { makeValidateRecord } from "../../packages/polyfill-connectors/src/schema-registry.ts";
import {
	EVENT_NAMES,
	SHORT_TEXT_MAX_UNITS,
	STATUS_NAMES,
	TEXT_MAX_UNITS,
} from "./records.ts";

const id = z.string().min(1).max(1024);
const shortText = pdppSafeText.max(SHORT_TEXT_MAX_UNITS).nullable();
const longText = pdppSafeText.max(TEXT_MAX_UNITS).nullable();
const dateTime = z.string().datetime({ offset: true });
const count = z.number().int().min(0);

export const accountProfileSchema = z.object({
	id: z.literal("account_profile"),
	phone_numbers: z.array(id),
	name: shortText,
});

export const participantsSchema = z.object({
	id,
	name: shortText,
	address: id,
	formatted: shortText,
	kind: z.enum(["phone", "short_code", "business", "other"]),
	is_me: z.boolean(),
});

export const conversationsSchema = z.object({
	id,
	name: shortText,
	kind: z.enum(["one_to_one", "group"]),
	transport: z.enum(["sms", "rcs"]).nullable(),
	participant_ids: z.array(id),
	last_message_at: dateTime.nullable(),
	folder: z.enum(["inbox", "archive", "spam_and_blocked"]),
	unread: z.boolean(),
	pinned: z.boolean(),
});

export const messagesSchema = z.object({
	id,
	conversation_id: id,
	kind: z.enum(["message", "event"]),
	event: z.enum(EVENT_NAMES).nullable(),
	from_me: z.boolean(),
	sender_id: id.nullable(),
	sender_name: shortText,
	sent_at: dateTime,
	text: longText,
	subject: shortText,
	transport: z.enum(["sms", "mms", "rcs", "other"]),
	status: z.enum(STATUS_NAMES).nullable(),
	reply_to_id: id.nullable(),
	reactions: z.array(
		z.object({ emoji: pdppSafeText, sender_ids: z.array(id) }),
	),
	link_url: shortText,
	link_title: shortText,
	link_description: shortText,
	attachment_count: count,
	attachment_types: z.array(z.string().min(1).max(200)),
});

export const attachmentsSchema = z.object({
	id,
	message_id: id,
	conversation_id: id,
	filename: z.string().min(1).max(1024).nullable(),
	content_type: z.string().min(1).max(200),
	size_bytes: count.nullable(),
	width: count.nullable(),
	height: count.nullable(),
	sent_at: dateTime,
	content_sha256: z.string().length(64).nullable(),
	hydration_status: z.enum(["failed", "hydrated", "missing", "too_large"]),
	hydration_error: z.string().max(200).nullable(),
	blob_ref: z
		.object({
			blob_id: z.string().min(1),
			mime_type: z.string().min(1),
			sha256: z.string().min(1),
			size_bytes: count,
		})
		.nullable(),
});

export const SCHEMAS: Record<string, z.ZodTypeAny> = {
	account_profile: accountProfileSchema,
	participants: participantsSchema,
	conversations: conversationsSchema,
	messages: messagesSchema,
	attachments: attachmentsSchema,
};

export const validateRecord = makeValidateRecord(SCHEMAS);
