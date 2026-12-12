// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Pure parsers for the anthropic_live connector: claude.ai JSON -> records.
// No Playwright calls, so they are unit-tested in isolation.
//
// conversations and messages use the field names of connectors/anthropic
// (the export connector) so the two can be compared record for record.
// account_plan uses the field names of the chatgpt connector's account_plan.
// account_profile, projects and project_documents use the field names and
// record ids of connectors/anthropic too.

import { pdppSafeText } from "@pdpp/connector-protocol/pdpp-safe-text";
import type { RecordData } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { encodePdppSafeText, escapedLengthExceeds } from "./safe-escape.ts";
import type {
	RawAccount,
	RawConversation,
	RawMessage,
	RawOrganization,
	RawProject,
	RawProjectDoc,
	RawSubscriptionDetails,
	RawUsage,
	RawUsageLimit,
	RawUsageWindow,
} from "./types.ts";

const ISO_DT_RE =
	/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/;
const NON_SLUG_RE = /[^a-z0-9]+/g;
const SLUG_TRIM_RE = /^_+|_+$/g;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}

function bool(value: unknown): boolean | null {
	return typeof value === "boolean" ? value : null;
}

function num(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Complete ISO datetime with a valid Gregorian calendar date and clock,
 * a required zone, and sub-second precision preserved verbatim. Mirrors
 * connectors/anthropic/parsers.ts `isIsoDateTime` so both Claude connectors
 * apply one rule. */
export function isIsoDateTime(value: string): boolean {
	const match = ISO_DT_RE.exec(value);
	if (match === null || match[0] !== value) return false;
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
	const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
	return (
		month >= 1 &&
		month <= 12 &&
		day >= 1 &&
		day <= (days[month - 1] ?? 0) &&
		Number(match[4]) <= 23 &&
		Number(match[5]) <= 59 &&
		Number(match[6]) <= 59 &&
		(match[7] === undefined || Number(match[7]) <= 23) &&
		(match[8] === undefined || Number(match[8]) <= 59)
	);
}

export function isoOrNull(value: unknown): string | null {
	return typeof value === "string" && isIsoDateTime(value) ? value : null;
}

function safeText(value: unknown, max: number): string | null {
	const text = str(value);
	if (text === null) return null;
	const parsed = pdppSafeText.max(max).safeParse(text);
	return parsed.success ? parsed.data : null;
}

/** Why a record has a text field absent. Neither is a loss to the source: the
 * text was far over the inline cap, and this host has no blob store to carry
 * it. Counted, never cut to a prefix. */
export interface TextOmissions {
	/** A field whose escaped text passed the inline cap. */
	exceedsInlineCap: number;
	/** Message text over the inline cap; a blob would hold it, but this
	 * connector has no blob host. */
	noBlobStore: number;
}

const OMISSIONS = Symbol("anthropic_live.omissions");

/** What was left out of `record` (not enumerable, so it is never emitted). */
export function omissionsOf(record: object): TextOmissions {
	const found = (record as { [OMISSIONS]?: TextOmissions })[OMISSIONS];
	return found ?? { exceedsInlineCap: 0, noBlobStore: 0 };
}

/** A text field in the pdpp-safe-escape-v1 encoding (see safe-escape.ts), so
 * control characters are represented, not dropped. Null when the source has
 * no text; undefined (absent) when the escaped text is over the inline cap. */
function encodedText(value: unknown): string | null | undefined {
	const text = str(value);
	if (text === null) return null;
	if (escapedLengthExceeds(text).exceeds) return undefined;
	const encoded = encodePdppSafeText(text);
	return pdppSafeText.safeParse(encoded).success ? encoded : undefined;
}

function withOmissions<T extends object>(
	record: T,
	omissions: TextOmissions,
): T {
	if (omissions.exceedsInlineCap > 0 || omissions.noBlobStore > 0)
		Object.defineProperty(record, OMISSIONS, { value: omissions });
	return record;
}

function compact(record: Record<string, unknown>): Record<string, unknown> {
	for (const key of Object.keys(record))
		if (record[key] === undefined) delete record[key];
	return record;
}

/**
 * The name a person reads on a message row. Claude's own senders (human,
 * assistant) are internal. The owner is "You": the name in the export or the
 * browser menu reaches account_profile only when it is clearly the account
 * holder's, so messages do not borrow it. Any other sender has no name, so a
 * new sender never gets a wrong one.
 */
export function messageSenderName(sender: string | null): string | null {
	if (sender === "assistant") return "Claude";
	if (sender === "human") return "You";
	return null;
}

/**
 * `conversations` record. `message_count` is known only when the detail was
 * fetched (the list carries no count); pass null otherwise.
 */
export function buildConversationRecord(
	raw: RawConversation,
	messageCount: number | null,
): RecordData | null {
	const id = str(raw.uuid);
	if (id === null) return null;
	const title = encodedText(str(raw.name) ?? str(raw.summary));
	return withOmissions(
		compact({
			id,
			title,
			create_time: isoOrNull(raw.created_at),
			update_time: isoOrNull(raw.updated_at),
			project_id: str(raw.project_uuid),
			model: str(raw.model),
			message_count: messageCount,
			is_starred: bool(raw.is_starred),
		}) as RecordData,
		{ exceedsInlineCap: title === undefined ? 1 : 0, noBlobStore: 0 },
	);
}

/** Same precedence as the export parser: `text`, then the text blocks. */
export function flattenMessageText(raw: RawMessage): string {
	const text = str(raw.text);
	if (text !== null) return text;
	if (!Array.isArray(raw.content)) return "";
	return raw.content
		.map((block) =>
			isRecord(block) && block.type === "text" ? (str(block.text) ?? "") : "",
		)
		.filter(Boolean)
		.join("\n");
}

/** Every string key and value in the pdpp-safe-escape-v1 encoding. */
function encodeJson(value: unknown): unknown {
	if (typeof value === "string") return encodePdppSafeText(value);
	if (Array.isArray(value)) return value.map(encodeJson);
	if (isRecord(value))
		return Object.fromEntries(
			Object.entries(value).map(([key, item]) => [
				encodePdppSafeText(key),
				encodeJson(item),
			]),
		);
	return value;
}

/**
 * `messages` record. claude.ai records the model on the conversation, not
 * on a message (no rendering of the detail endpoint carries one), so `model`
 * is the conversation's model at the time this message was collected, on
 * assistant messages only, and `model_source` says so. It is wrong for a
 * message written before the model was switched in a conversation that was
 * first collected after the switch.
 */
export function buildMessageRecord(
	raw: RawMessage,
	conversationId: string,
	conversationModel: string | null,
): RecordData | null {
	const id = str(raw.uuid);
	if (id === null) return null;
	const role = str(raw.sender);
	const model = role === "assistant" ? conversationModel : null;
	const content = encodedText(flattenMessageText(raw));
	return withOmissions(
		compact({
			id,
			conversation_id: conversationId,
			role,
			sender_name: messageSenderName(role),
			parent_id: str(raw.parent_message_uuid),
			// Over the inline cap the text would be a blob; this connector has
			// no blob store, so the field is absent, never cut.
			content,
			model,
			model_source: model === null ? null : "conversation",
			create_time: isoOrNull(raw.created_at),
			update_time: isoOrNull(raw.updated_at),
			attachments: Array.isArray(raw.attachments)
				? raw.attachments.filter(isRecord).map(encodeJson)
				: null,
		}) as RecordData,
		{ exceedsInlineCap: 0, noBlobStore: content === undefined ? 1 : 0 },
	);
}

function capabilities(org: RawOrganization): string[] {
	return Array.isArray(org.capabilities)
		? org.capabilities.filter((c): c is string => typeof c === "string")
		: [];
}

/**
 * Plan family from the organization's capabilities. `claude_max` and `raven`
 * (Team/Enterprise) and `claude_pro` were observed. An organization with
 * only free-tier capabilities and no billing is "free"; claude.ai reports
 * that as `billing_type: "none"`. Anything else is null, never guessed.
 */
export function planTypeOf(org: RawOrganization): string | null {
	const caps = capabilities(org);
	if (caps.includes("claude_max")) return "max";
	if (caps.includes("claude_pro")) return "pro";
	if (caps.includes("raven")) return str(org.raven_type) ?? "team";
	const billing = str(org.billing_type);
	if (caps.includes("chat") && (billing === null || billing === "none")) {
		return "free";
	}
	return null;
}

const PAYMENT_COUNTRY_RE = /^[A-Z]{2}$/;

/**
 * The card-issuing country from `subscription_details.payment_method`, or null
 * when there is no card or the value is not two uppercase letters. Reads the
 * `country` member only; no other payment field is touched.
 */
export function paymentCountryOf(
	subscription: RawSubscriptionDetails | null,
): string | null {
	const method = subscription?.payment_method;
	if (!isRecord(method)) return null;
	const country = method.country;
	return typeof country === "string" && PAYMENT_COUNTRY_RE.test(country)
		? country
		: null;
}

/**
 * The single `account_plan` record, field for field the chatgpt connector's.
 * `subscription` is null when subscription_details was not readable; its
 * fields are then null. `cancels_at` and `scheduled_plan_change` have no
 * observed source and are always null. `payment_country` is the card-issuing
 * country code only, null without a card. `will_renew` is inferred for an
 * active subscription only: a next charge and no end date. Payment method and
 * billing identifiers other than that country are never read.
 */
export function buildAccountPlanRecord(
	org: RawOrganization,
	subscription: RawSubscriptionDetails | null,
	isDefault = true,
): RecordData | null {
	const accountId = str(org.uuid);
	if (accountId === null) return null;
	const status = subscription ? str(subscription.status) : null;
	const renewsAt = subscription ? isoOrNull(subscription.next_charge_at) : null;
	const expiresAt = subscription
		? isoOrNull(subscription.plan_ending_at)
		: null;
	return {
		id: isDefault ? "account_plan" : `account_plan:${accountId}`,
		is_default: isDefault,
		account_id: accountId,
		account_structure: capabilities(org).includes("raven")
			? "workspace"
			: "personal",
		account_created_at: isoOrNull(org.created_at),
		plan_type: planTypeOf(org),
		plan_display_name: safeText(org.plan_display_name, 120),
		subscription_plan: safeText(org.rate_limit_tier, 120),
		has_active_subscription: status === null ? null : status === "active",
		billing_period: subscription
			? safeText(subscription.billing_interval, 40)
			: null,
		// Only an active subscription says whether it renews; any other status
		// (e.g. the observed "past_due") leaves it unknown.
		will_renew:
			status === "active" ? renewsAt !== null && expiresAt === null : null,
		renews_at: renewsAt,
		expires_at: expiresAt,
		cancels_at: null,
		scheduled_plan_change: null,
		payment_country: paymentCountryOf(subscription),
	};
}

function slug(value: string): string {
	return value
		.toLowerCase()
		.replace(NON_SLUG_RE, "_")
		.replace(SLUG_TRIM_RE, "");
}

function limitRecord(raw: RawUsageLimit): RecordData | null {
	const kind = str(raw.kind);
	if (kind === null) return null;
	const scope = isRecord(raw.scope) ? raw.scope : null;
	const scopeModel =
		scope && isRecord(scope.model) ? str(scope.model.display_name) : null;
	const scopeSurface = scope ? str(scope.surface) : null;
	const suffix = [scopeModel, scopeSurface]
		.filter((part): part is string => part !== null)
		.map(slug)
		.join(":");
	return {
		id: suffix ? `${slug(kind)}:${suffix}` : slug(kind),
		kind: safeText(kind, 80),
		group: safeText(raw.group, 80),
		scope_model: safeText(scopeModel, 120),
		scope_surface: safeText(scopeSurface, 120),
		percent_used: num(raw.percent),
		severity: safeText(raw.severity, 40),
		is_active: bool(raw.is_active),
		resets_at: isoOrNull(raw.resets_at),
	};
}

function windowRecord(
	raw: unknown,
	kind: string,
	group: string,
): RecordData | null {
	if (!isRecord(raw)) return null;
	const window = raw as RawUsageWindow;
	const percent = num(window.utilization);
	if (percent === null) return null;
	return {
		id: kind,
		kind,
		group,
		scope_model: null,
		scope_surface: null,
		percent_used: percent,
		severity: null,
		is_active: null,
		resets_at: isoOrNull(window.resets_at),
	};
}

/**
 * `usage_limits` records: one per limit claude.ai reports. Claude reports
 * the share of each limit used and when it resets, never an absolute cap.
 * Reads `limits[]`; when a response has none, falls back to the older
 * `five_hour` / `seven_day` windows. Returns null for a non-usage body,
 * any unreadable limits entry or unreadable non-null legacy window, or duplicate
 * derived ids. A drifted response is a parse error, not "no limits" or a partial
 * inventory. Empty limits arrays and absent/null legacy windows remain empty;
 * existing derived id formatting is preserved.
 */
export function buildUsageLimitRecords(raw: unknown): RecordData[] | null {
	if (!isRecord(raw)) return null;
	const usage = raw as RawUsage;
	const records: RecordData[] = [];
	if (Array.isArray(usage.limits)) {
		for (const limit of usage.limits) {
			if (!isRecord(limit)) return null;
			const record = limitRecord(limit as RawUsageLimit);
			if (record === null) return null;
			records.push(record);
		}
	} else {
		if (!("five_hour" in raw || "seven_day" in raw)) return null;
		for (const [value, kind, group] of [
			[usage.five_hour, "session", "session"],
			[usage.seven_day, "weekly_all", "weekly"],
		] as const) {
			if (value === null || value === undefined) continue;
			const record = windowRecord(value, kind, group);
			if (record === null) return null;
			records.push(record);
		}
	}
	const ids = new Set(records.map((record) => record.id));
	return ids.size === records.length ? records : null;
}

/** Accounts with chat access only; never selects the conversation/export org. */
export function usablePlanOrganizations(
	orgs: RawOrganization[],
): RawOrganization[] {
	const seen = new Set<string>();
	return orgs.filter((org) => {
		if (
			typeof org.uuid !== "string" ||
			!org.uuid ||
			seen.has(org.uuid) ||
			!Array.isArray(org.capabilities) ||
			!org.capabilities.some((c) =>
				["chat", "claude_pro", "claude_max", "raven"].includes(c),
			)
		)
			return false;
		seen.add(org.uuid);
		return true;
	});
}

/** A full inventory is safe only when every raw entry can be classified. */
export function hasReadablePlanOrganizationInventory(orgs: unknown[]): boolean {
	return orgs.every((value) => {
		if (!value || typeof value !== "object" || Array.isArray(value))
			return false;
		const org = value as RawOrganization;
		return (
			typeof org.uuid === "string" &&
			org.uuid.length > 0 &&
			Array.isArray(org.capabilities) &&
			org.capabilities.every((c) => typeof c === "string")
		);
	});
}

/** The organization ids `GET /api/account` lists the account as a member of,
 * or null when the list is missing or has an unreadable entry. */
function membershipOrganizationIds(account: RawAccount): string[] | null {
	if (!Array.isArray(account.memberships)) return null;
	const ids: string[] = [];
	for (const membership of account.memberships) {
		const org = isRecord(membership) ? membership.organization : null;
		const id = isRecord(org) ? str(org.uuid) : null;
		if (id === null) return null;
		ids.push(id);
	}
	return ids;
}

/**
 * The `account_profile` record, field for field the export's, from
 * `GET /api/account` and the run's organization entry. `id` and
 * `organization_id` are the organization id, as in the export.
 *
 * `metadata_status` says what the account response gave for the name:
 * "valid" (a name), "absent" (no name), "malformed" (a name that is not
 * readable text), or "mismatch" (the account lists its memberships and the
 * run's organization is not one of them, so neither name nor plan is
 * attributed to it). `name_source` is "account_api" only when the name came
 * from that response. `plan` is the organization's `plan_display_name`, kept
 * only with a valid name, the same rule as the export. Returns null when the
 * organization has no id or the body is not an object.
 */
export function buildAccountProfileRecord(
	raw: unknown,
	org: RawOrganization,
): RecordData | null {
	const organizationId = str(org.uuid);
	if (organizationId === null || !isRecord(raw)) return null;
	const account = raw as RawAccount;
	const members = membershipOrganizationIds(account);
	let fullName: string | null = null;
	let status: "valid" | "absent" | "malformed" | "mismatch";
	if (members !== null && !members.includes(organizationId)) {
		status = "mismatch";
	} else if (account.full_name === undefined || account.full_name === null) {
		status = "absent";
	} else if (
		typeof account.full_name !== "string" ||
		!account.full_name.trim()
	) {
		status = "malformed";
	} else {
		const encoded = encodedText(account.full_name.trim());
		if (typeof encoded === "string") {
			fullName = encoded;
			status = "valid";
		} else {
			status = "malformed";
		}
	}
	const plan = fullName === null ? null : encodedText(org.plan_display_name);
	return {
		id: organizationId,
		organization_id: organizationId,
		full_name: fullName,
		plan: typeof plan === "string" ? plan : null,
		name_source: fullName === null ? "none" : "account_api",
		metadata_status: status,
	};
}

/** A project document's file name: `file_name` in the API, `filename` in the
 * export. */
function docFilename(raw: RawProjectDoc): unknown {
	return str(raw.file_name) ?? str(raw.filename);
}

/**
 * One `project_documents` record, field for field the export's. Text over
 * the inline cap is left absent, never cut: a long `content` would be a blob,
 * and this connector has no blob store (counted as noBlobStore).
 */
export function buildProjectDocumentRecord(
	raw: unknown,
	projectId: string,
): RecordData | null {
	if (!isRecord(raw)) return null;
	const doc = raw as RawProjectDoc;
	const id = str(doc.uuid);
	if (id === null) return null;
	const filename = encodedText(docFilename(doc));
	const content = encodedText(doc.content);
	return withOmissions(
		compact({
			id,
			project_id: projectId,
			filename,
			content,
			create_time: isoOrNull(doc.created_at),
			update_time: isoOrNull(doc.updated_at),
		}) as RecordData,
		{
			exceedsInlineCap: filename === undefined ? 1 : 0,
			noBlobStore: content === undefined ? 1 : 0,
		},
	);
}

/**
 * One `projects` record, field for field the export's parseProject:
 * a project with no name carries the placeholder "Untitled project",
 * `is_archived` is whether `archived_at` is set, and `raw_docs` copies each
 * document's own fields (a copy over the inline cap is left out, since the
 * document's record holds it). `docs` is the project's document list.
 */
export function buildProjectRecord(
	raw: unknown,
	docs: readonly unknown[],
): RecordData | null {
	if (!isRecord(raw)) return null;
	const project = raw as RawProject;
	const id = str(project.uuid);
	if (id === null) return null;
	let exceeds = 0;
	const text = (value: unknown) => {
		const encoded = encodedText(value);
		if (encoded === undefined) exceeds += 1;
		return encoded;
	};
	const creator = isRecord(project.creator) ? project.creator : null;
	const creatorUuid = creator === null ? null : str(creator.uuid);
	const creatorName = creator === null ? undefined : text(creator.full_name);
	const copy = (value: unknown) => {
		const encoded = encodedText(value);
		return typeof encoded === "string" ? encoded : undefined;
	};
	return withOmissions(
		compact({
			id,
			name: text(str(project.name) ?? "Untitled project"),
			description: text(project.description),
			create_time: isoOrNull(project.created_at),
			update_time: isoOrNull(project.updated_at),
			is_archived: Boolean(project.archived_at),
			prompt_template: text(project.prompt_template),
			creator:
				creator === null
					? null
					: {
							...(creatorUuid !== null ? { uuid: creatorUuid } : {}),
							...(typeof creatorName === "string"
								? { full_name: creatorName }
								: {}),
						},
			is_private: bool(project.is_private),
			is_starter_project: bool(project.is_starter_project),
			archived_at: text(project.archived_at),
			raw_docs: docs.filter(isRecord).map((value) => {
				const doc = value as RawProjectDoc;
				return compact({
					uuid: copy(doc.uuid),
					filename: copy(docFilename(doc)),
					content: copy(doc.content),
					created_at: copy(doc.created_at),
					updated_at: copy(doc.updated_at),
				});
			}),
		}) as RecordData,
		{ exceedsInlineCap: exceeds, noBlobStore: 0 },
	);
}
