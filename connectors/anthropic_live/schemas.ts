// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Zod schemas for anthropic_live stream records. Shape-check-before-emit per
 * docs/connector-authoring-guide.md §3; mirrors manifest.json.
 *
 * conversations and messages follow connectors/anthropic/schemas.ts, without
 * `blob_ref` (there is no export envelope) and with `model_source` on
 * messages. account_plan follows connectors/chatgpt/schemas.ts field for
 * field. account_profile, projects and project_documents follow
 * connectors/anthropic/schemas.ts, without `blob_ref`: this connector has no
 * blob store, so text over the inline cap is left absent.
 */

import { pdppSafeText } from "@pdpp/connector-protocol/pdpp-safe-text";
import { z } from "zod";
import { makeValidateRecord } from "../../packages/polyfill-connectors/src/schema-registry.ts";
import { isIsoDateTime } from "./parsers.ts";
import { INLINE_TEXT_MAX_UNITS } from "./safe-escape.ts";

// Text fields carry the pdpp-safe-escape-v1 encoding (see safe-escape.ts). The
// only length limit is the inline cap, measured on the escaped text; a value
// over it is left absent, never cut.
const encodedText = pdppSafeText.max(INLINE_TEXT_MAX_UNITS);

const PLAN_TYPE_RE = /^[a-z][a-z_-]{0,39}$/;

const idSchema = z.string().min(1).max(128);
const isoDateTimeNullable = z
	.string()
	.refine(isIsoDateTime, "must be an ISO-8601 datetime")
	.nullable();

export const conversationsSchema = z.object({
	id: idSchema,
	title: encodedText.nullable().optional(),
	create_time: isoDateTimeNullable,
	update_time: isoDateTimeNullable,
	project_id: idSchema.nullable(),
	model: z.string().min(1).max(128).nullable(),
	message_count: z.number().int().min(0).nullable(),
	is_starred: z.boolean().nullable(),
});

export const messagesSchema = z.object({
	id: idSchema,
	conversation_id: idSchema,
	role: z.string().min(1).max(64).nullable(),
	// What a person reads as the sender; see messageSenderName.
	sender_name: z.string().min(1).max(64).nullable().optional(),
	parent_id: idSchema.nullable(),
	content: encodedText.nullable().optional(),
	model: z.string().min(1).max(128).nullable(),
	// "conversation": the conversation's model when the message was collected.
	model_source: z.literal("conversation").nullable(),
	create_time: isoDateTimeNullable,
	update_time: isoDateTimeNullable,
	attachments: z.array(z.record(z.string(), z.unknown())).nullable(),
});

export const accountPlanSchema = z.object({
	id: z.string().min(1).max(141),
	is_default: z.boolean().optional(),
	account_id: idSchema.nullable(),
	// "personal" / "workspace"
	account_structure: pdppSafeText.max(80).nullable(),
	account_created_at: isoDateTimeNullable,
	// "free" / "pro" / "max" / "team" / "enterprise"
	plan_type: pdppSafeText.max(80).nullable(),
	plan_display_name: pdppSafeText.max(120).nullable(),
	subscription_plan: pdppSafeText.max(120).nullable(),
	has_active_subscription: z.boolean().nullable(),
	billing_period: pdppSafeText.max(40).nullable(),
	will_renew: z.boolean().nullable(),
	renews_at: isoDateTimeNullable,
	expires_at: isoDateTimeNullable,
	cancels_at: isoDateTimeNullable,
	// Always null here; kept strict and identical to chatgpt's account_plan.
	scheduled_plan_change: z
		.object({
			plan_type: z.string().regex(PLAN_TYPE_RE).nullable(),
			changes_at: isoDateTimeNullable,
		})
		.strict()
		.nullable(),
	// Country that issued the card on file; not the holder's address. Null
	// without a card. Country is coarse, but with other fields it can narrow
	// who a person is, so consumers should treat it as identifying.
	payment_country: z
		.string()
		.regex(/^[A-Z]{2}$/)
		.nullable()
		.optional(),
});

export const usageLimitsSchema = z.object({
	id: idSchema,
	kind: pdppSafeText.max(80).nullable(),
	group: pdppSafeText.max(80).nullable(),
	scope_model: pdppSafeText.max(120).nullable(),
	scope_surface: pdppSafeText.max(120).nullable(),
	percent_used: z.number().min(0).nullable(),
	severity: pdppSafeText.max(40).nullable(),
	is_active: z.boolean().nullable(),
	resets_at: isoDateTimeNullable,
});

export const accountProfileSchema = z.object({
	id: idSchema,
	organization_id: idSchema,
	full_name: encodedText.nullable(),
	plan: encodedText.nullable(),
	name_source: z.enum(["browser_menu", "users_json", "account_api", "none"]),
	metadata_status: z.enum([
		"valid",
		"absent",
		"malformed",
		"ambiguous",
		"mismatch",
	]),
});

export const projectsSchema = z.object({
	id: idSchema,
	// Absent only when the name's escaped text is over the inline cap; a
	// project with no name carries the placeholder.
	name: encodedText.optional(),
	description: encodedText.nullable().optional(),
	create_time: isoDateTimeNullable,
	update_time: isoDateTimeNullable,
	is_archived: z.boolean().nullable(),
	prompt_template: encodedText.nullable().optional(),
	creator: z
		.object({ uuid: z.string().optional(), full_name: z.string().optional() })
		.strict()
		.nullable(),
	is_private: z.boolean().nullable(),
	is_starter_project: z.boolean().nullable(),
	archived_at: z.string().nullable().optional(),
	raw_docs: z.array(
		z
			.object({
				uuid: z.string().optional(),
				filename: z.string().optional(),
				content: z.string().optional(),
				created_at: z.string().optional(),
				updated_at: z.string().optional(),
			})
			.strict(),
	),
});

export const projectDocumentsSchema = z.object({
	id: idSchema,
	project_id: idSchema,
	filename: encodedText.nullable().optional(),
	// Over the inline cap the text would be a blob; with no blob store here the
	// field is absent, never cut.
	content: encodedText.nullable().optional(),
	create_time: isoDateTimeNullable,
	update_time: isoDateTimeNullable,
});

/** Stream → schema registry. Single source of truth for emitted streams. */
export const SCHEMAS: Record<string, z.ZodTypeAny> = {
	conversations: conversationsSchema,
	messages: messagesSchema,
	account_plan: accountPlanSchema,
	usage_limits: usageLimitsSchema,
	account_profile: accountProfileSchema,
	projects: projectsSchema,
	project_documents: projectDocumentsSchema,
};

export const validateRecord = makeValidateRecord(SCHEMAS);
