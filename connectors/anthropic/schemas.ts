// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Zod schemas for Anthropic/Claude stream records. Shape-check-before-emit per
 * docs/connector-authoring-guide.md §3.
 *
 * Ground truth: the connector's acquisition path is the official Claude data
 * export (browser session -> POST export_data -> poll -> download ZIP ->
 * pure ZIP parser), per docs/migration/connector-cutover/capability-map.json
 * (`anthropic` source entry) and connectors/anthropic/claude-export-ingest.cjs
 * (legacy prior art, READ ONLY). These schemas encode the capability map's
 * binding field mapping for `claude.conversations` (-> conversations +
 * messages) and `claude.projects` (-> projects + project_documents).
 *
 * `id` fields are Claude UUIDs in the real export (confirmed by the legacy
 * ingester's `conv?.uuid`/`p?.uuid` extraction and its test fixtures), but
 * kept as bounded opaque strings rather than UUID-regex'd: the export's
 * `uuid` field has not been directly observed against a real account by this
 * lane (real-fixture proof is PENDING — see connector header comment and the
 * cut-anthropic report). Tightening to a UUID regex is a follow-up once a
 * real export lands.
 */

import { pdppSafeText } from "@pdpp/connector-protocol/pdpp-safe-text";
import { z } from "zod";
import { makeValidateRecord } from "../../packages/polyfill-connectors/src/schema-registry.ts";
import { isIsoDateTime } from "./parsers.ts";
import { INLINE_TEXT_MAX_UNITS } from "./safe-escape.ts";

// Text fields below carry the pdpp-safe-escape-v1 encoding (see
// safe-escape.ts), so control characters are represented, not dropped. The
// only length limit is the inline cap, measured on the escaped text; a value
// over it is left absent (or, for message and document content, is a blob).
const encodedText = pdppSafeText.max(INLINE_TEXT_MAX_UNITS);

const PLAN_TYPE_RE = /^[a-z][a-z_-]{0,39}$/;

// Opaque bounded id — tighten to UUID once a real export is observed.
const idSchema = z.string().min(1).max(128);
const isoDateTimeNullable = z
	.string()
	.refine(isIsoDateTime, "must be an ISO-8601 datetime")
	.nullable();
const blobRefSchema = z
	.object({
		blob_id: z.string().regex(/^sha256:[0-9a-f]{64}$/),
		mime_type: z.literal("application/json"),
		size_bytes: z.number().int().min(1).max(33_554_432),
		sha256: z.string().regex(/^[0-9a-f]{64}$/),
	})
	.strict()
	.refine((ref) => ref.blob_id === `sha256:${ref.sha256}`);

/**
 * conversations stream (manifest required: id). mutable_state, cursor
 * update_time. Capability map: conversations[].{id,title,createdAt,
 * updatedAt,projectId,messageCount} -> {id,title,create_time,update_time,
 * project_id,message_count}. `model` is not in the capability map's field
 * map (the export carries no per-conversation model field) and is left
 * nullable for forward compatibility; the parser never populates it today.
 */
export const conversationsSchema = z.object({
	id: idSchema,
	title: encodedText.nullable().optional(),
	create_time: isoDateTimeNullable,
	update_time: isoDateTimeNullable,
	project_id: idSchema.nullable(),
	model: z.string().min(1).max(128).nullable(),
	message_count: z.number().int().min(0).nullable(),
	is_starred: z.boolean().nullable(),
	// Absent when the raw source envelope passes the host blob cap.
	// TODO(pdpp-host-blob-cap): raw envelopes over max_blob_bytes are omitted; revisit if the protocol raises the cap or adds multi-part blobs.
	blob_ref: blobRefSchema.optional(),
});

/**
 * messages stream (manifest required: id, conversation_id). append_only,
 * cursor create_time. `content` is the full flattened message body ->
 * pdppSafeText. Capability map: messages[].{id,sender,parentId,createdAt,
 * updatedAt,content,attachments} -> {id,role,parent_id,create_time,
 * update_time,content,attachments}.
 */
export const messagesSchema = z.object({
	id: idSchema,
	conversation_id: idSchema,
	role: z.string().min(1).max(64).nullable(),
	// What a person reads as the sender; see messageSenderName.
	sender_name: z.string().min(1).max(64).nullable().optional(),
	parent_id: idSchema.nullable(),
	// Full message text up to the inline cap. Longer text is not cut: `content`
	// is null and `blob_ref` holds the full text (a JSON string, application/
	// json). Text whose encoding passes the host blob cap has `content` and
	// `blob_ref` both absent.
	content: encodedText.nullable().optional(),
	blob_ref: blobRefSchema.optional(),
	model: z.string().min(1).max(128).nullable(),
	create_time: isoDateTimeNullable,
	update_time: isoDateTimeNullable,
	attachments: z.array(z.record(z.string(), z.unknown())).nullable(),
});

/**
 * projects stream (manifest required: id, name). mutable_state, cursor
 * update_time. Capability map: projects[].{id,title,createdAt,updatedAt,
 * archived,detail.prompt_template} -> {id,name,create_time,update_time,
 * is_archived,prompt_template}. `description` is not in the capability
 * map's field map for this scope; kept nullable for forward compatibility
 * (the manifest already declared it before this lane and nothing in the
 * capability map says to remove it), but the parser leaves it null until a
 * real export confirms a project description field exists.
 */
export const projectsSchema = z.object({
	id: idSchema,
	// Absent only when the name's escaped text is over the inline cap (see
	// parseProject); a project with no name at all carries the placeholder.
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
	// Absent when the raw source envelope passes the host blob cap.
	// TODO(pdpp-host-blob-cap): raw envelopes over max_blob_bytes are omitted; revisit if the protocol raises the cap or adds multi-part blobs.
	blob_ref: blobRefSchema.optional(),
});

/**
 * project_documents stream (new; capability map requires
 * `projects[].detail.docs[] -> project_documents`, split per D3 since each
 * doc has its own identity). Not incremental: the legacy export's `docs[]`
 * shape (per claude-export-ingest.test.cjs's `exportProject.docs`) carries no
 * observed per-doc updatedAt/timestamp field, only `uuid`; the manifest
 * therefore declares this stream non-incremental (full_inventory) rather
 * than claiming a cursor_field that would be dishonest. `filename` and
 * `content` are included because the capability map requires naming any
 * detail sub-field carrying real user content that is not already typed —
 * Claude project docs are known (from the product surface, confirmed by
 * `project_files_list` in CLAUDE_CONNECTOR_PLAN.md's bundle findings) to
 * carry a filename and document body; the parser reads them defensively
 * (null when absent) since the exact export field names are UNCONFIRMED
 * pending a real export (see report PENDING section).
 */
export const projectDocumentsSchema = z.object({
	id: idSchema,
	project_id: idSchema,
	filename: encodedText.nullable().optional(),
	// Same rule as messages.content: over the inline cap the text is a blob.
	content: encodedText.nullable().optional(),
	blob_ref: blobRefSchema.optional(),
	create_time: isoDateTimeNullable,
	update_time: isoDateTimeNullable,
});

export const accountProfileSchema = z.object({
	id: idSchema,
	organization_id: idSchema,
	full_name: encodedText.nullable(),
	plan: encodedText.nullable(),
	// "account_api": the anthropic_live connector read it from /api/account.
	// The export never emits it; declared so both share one contract.
	name_source: z.enum(["browser_menu", "users_json", "account_api", "none"]),
	metadata_status: z.enum([
		"valid",
		"absent",
		"malformed",
		"ambiguous",
		"mismatch",
	]),
});

/**
 * account_plan stream. The claude source shares this stream with the
 * anthropic-live artifact, and a source declares one contract per stream name,
 * so this schema is the live one field for field (and the chatgpt connector's).
 * The export fills only what the account's organization entry gives it:
 * `account_id` (the organization id), `account_created_at` and `plan_type`. `id`
 * is the constant "account_plan", the key the live connector and chatgpt use,
 * so one connection holds one record.
 * Everything else stays null: no name, no email, no billing data.
 */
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
	// Declared so the export and live artifacts share one account_plan contract
	// (see anthropic_live). An export has no payment data: never emitted here.
	payment_country: z
		.string()
		.regex(/^[A-Z]{2}$/)
		.nullable()
		.optional(),
});

/**
 * Stream -> schema registry. Single source of truth for the streams this
 * connector declares and emits.
 */
export const SCHEMAS: Record<string, z.ZodTypeAny> = {
	account_profile: accountProfileSchema,
	account_plan: accountPlanSchema,
	conversations: conversationsSchema,
	messages: messagesSchema,
	projects: projectsSchema,
	project_documents: projectDocumentsSchema,
};

export const validateRecord = makeValidateRecord(SCHEMAS);
