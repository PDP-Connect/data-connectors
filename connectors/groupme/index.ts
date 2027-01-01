#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP GroupMe Connector (v0.1.0)
 *
 * Auth: OAuth 2.0 implicit grant (callback token) via GROUPME_ACCESS_TOKEN env
 * var, sent via X-Access-Token header (official documented auth).
 *
 * API: GroupMe v3 API at https://api.groupme.com/v3/
 * - Groups: GET /groups (list all), GET /groups/{id}/messages (messages)
 * - Direct messages: GET /chats (list conversations), GET /direct_messages
 * - Rate limits: Undocumented; conservative pacing (10s+ between requests).
 * - Response wrappers: messages use { count, messages/direct_messages };
 *   groups/chats use direct array.
 * - Attachments: URLs hydrated to blob storage if runtime available (origin-validated,
 *   redirect-safe). Undeliverable attachments logged but don't fail record emit.
 *
 * Fingerprint-cursor dedup ensures no duplicate record emission across runs.
 * Absence of a message on subsequent runs does not indicate deletion (API
 * provides no deletion signal); messages not re-fetched are retained in
 * state.
 *
 * group_messages persists a per-group durable CURSOR
 * (`state.group_messages.cursors`, keyed by group id → the id of the newest
 * message seen last run) and resumes with GroupMe's documented FORWARD
 * continuation primitive, `after_id`: "ascending order... easy to pick off
 * the last result for continued pagination" (dev.groupme.com/docs/v3) — the
 * API's own intended mechanism for exactly this "give me what's new since
 * X" case. The walk pages strictly forward, advancing the cursor to each
 * page's last message id, until a page shorter than the page size proves
 * the natural end. There is NO page-count ceiling anywhere in this walk (an
 * arbitrary cap would itself be a correctness bug — see `NonProgressError`'s
 * doc comment); the only non-natural exit is a typed failure when a page's
 * own cursor fails to advance, repeats one already used this walk, or
 * violates the endpoint's documented ordering, which correctly withholds
 * STATE for the boundary that walk never proved. A cold start (no persisted
 * cursor for a group), an earlier start date, or an explicit `START.collection_mode ===
 * "full_refresh"` (surfaced as `CollectContext.collectionMode`) walks
 * BACKWARD via `before_id` to the natural end instead — same no-ceiling,
 * same typed-failure-on-non-progress discipline — and rebuilds the forward
 * cursor from what that full walk observed, so the next ordinary run
 * resumes forward-incrementally again. That backward read of old messages
 * runs after the new messages of every group, and may stop at any page:
 * `state.group_messages.history_left` holds where each group goes on. See `GroupMessageCursors`'s doc
 * comment for why this replaced two earlier, rejected designs (a
 * timestamp-plus-overlap window, then a backward-anchor-search). The forward
 * read of new messages may stop at any page too: it has its own hour, the
 * cursor saved is the last page really read, and the next sync goes on from
 * there, so a very long list of new messages is divided over several syncs
 * instead of being read again from the start after every stop. After a
 * finished forward walk, `rereadRecentGroupMessages` reads the 100 messages
 * before the new ones again, so likes and edits on recent messages arrive. A
 * like on an older message needs a full refresh — see the design note at the
 * bottom of this file. direct_chat_messages has NO documented
 * ordering guarantee (the current GroupMe docs omit the direct-message index
 * contract), so it walks every chat backward to its natural end — an honest
 * full scan, not a pretend incremental walk — but that scan may also stop at
 * any page when the time of the sync runs out: `state.direct_chat_messages.history_left`
 * holds where each chat goes on, and a resumed sync reads the newest page
 * first so new direct messages are not held back by the older ones still to
 * read. No pagination walk in this connector has a page-count ceiling; the
 * non-natural exits are the time limit, a page failure that leaves the
 * position saved for the next sync, and the typed `NonProgressError` on a
 * non-advancing/repeated cursor. See collectDirectChatMessagesForChat's doc
 * comment.
 */

import { createHash } from "node:crypto";
import { isMainModule } from "@pdpp/connector-protocol";
import { RetryExhaustedError } from "@pdpp/connector-protocol/http-retry";
import { SaxesParser } from "saxes";
import { makeBlobUploadGapReporter } from "../../packages/polyfill-connectors/src/blob-upload-gap.ts";
import { connectorDiagnostic } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import {
	ConnectorRateLimitedError,
	createConnectorHttpGovernor,
} from "../../packages/polyfill-connectors/src/connector-http-governor.ts";
import {
	buildDetailCoverageMessage,
	buildDetailGap,
	buildFullScanCoverageMessage,
	type CollectContext,
	createConnectorFailure,
	type DetailCoverageMessage,
	type NormalizeTerminalError,
	type RecordData,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { openFingerprintCursor } from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import { moreToCome } from "../../packages/polyfill-connectors/src/more-to-come.ts";
import { notedMissing } from "../../packages/polyfill-connectors/src/noted-missing.ts";
import {
	keepsPlaceOfStoppedRun,
	NO_RUN_LIMIT,
} from "../../packages/polyfill-connectors/src/place-of-stopped-run.ts";
import { plainStops } from "../../packages/polyfill-connectors/src/plain-stop.ts";
import { groupmePacingProfile } from "../../packages/polyfill-connectors/src/provider-profile.ts";
import {
	makeReferenceBlobUploader,
	type ReferenceBlobRef,
	runtimeBlobUploadAvailable,
} from "../../packages/polyfill-connectors/src/reference-blob-uploader.ts";
import { RunBudget } from "../../packages/polyfill-connectors/src/run-budget.ts";
import {
	namedRunStopMs,
	startRunWallClockBudget,
} from "../../packages/polyfill-connectors/src/run-wall-clock-budget.ts";
import {
	planRead,
	type ReadSince,
} from "../../packages/polyfill-connectors/src/start-date.ts";
import { validateRecord } from "./schemas.ts";

let httpGovernor = createConnectorHttpGovernor({
	name: "groupme",
	// Retry transient 5xx/transport failures at the request boundary. This is
	// deliberately bounded and shared: a failed page is retried in place, so
	// successful chats are never replayed and the run is never replayed here.
	maxAttempts: 3,
	profile: groupmePacingProfile(),
});

/**
 * Test-only escape hatch: swap the module-level governor for one with pacing
 * disabled (`pacingInitialIntervalMs: 0`, zero-delay `sleep`), so unit tests
 * that exercise real multi-page/multi-group walks (the incremental-anchor
 * tests walk many pages by construction) don't pay GroupMe's production
 * pacing interval per request. Production `collect()` never calls
 * this — only test files import it. Restores the real, paced governor via
 * `resetHttpGovernorForTests()` so tests remain isolated from each other.
 */
export function __setZeroDelayHttpGovernorForTests(): void {
	httpGovernor = createConnectorHttpGovernor({
		name: "groupme",
		maxAttempts: 3,
		profile: groupmePacingProfile(),
		pacingInitialIntervalMs: 0,
		sleep: () => Promise.resolve(),
	});
}

/** Restore the real, production-paced governor after a test that called
 *  `__setZeroDelayHttpGovernorForTests()`. */
export function __resetHttpGovernorForTests(): void {
	httpGovernor = createConnectorHttpGovernor({
		name: "groupme",
		maxAttempts: 3,
		profile: groupmePacingProfile(),
	});
}

interface GroupMeGroup {
	archived?: boolean | null;
	avatar_url?: string | null;
	created_at?: number | null;
	description?: string | null;
	id: string;
	image_url?: string | null;
	members_count?: number | null;
	/**
	 * GroupMe's own documented per-group message envelope on `GET /groups`:
	 * `{ count, last_message_id, last_message_created_at, preview }`.
	 *
	 * The connector previously read only a FLAT `messages_count`, which is
	 * absent from that documented shape — and live evidence agrees: all 156
	 * of this owner's groups carry `messages_count: null` across every
	 * version ever collected, while the sibling `members_count` populates
	 * normally. So the flat field was never the real one.
	 */
	messages?: { count?: number | null } | null;
	messages_count?: number | null;
	muted?: boolean | null;
	name?: string | null;
	office_mode?: boolean | null;
	phone_number?: string | null;
	share_url?: string | null;
	show_full_last_message?: boolean | null;
	updated_at?: number | null;
}

/**
 * The provider-reported message count for one group, read from whichever
 * shape the API actually returned: the documented nested
 * `messages.count`, or the flat `messages_count` this connector has always
 * modelled.
 *
 * Returns `null` when NEITHER is present or usable. That distinction is
 * load-bearing: `null` means "the provider did not tell us", which is
 * different from `0` ("the provider says this group is empty"). A missing
 * count must never collapse into a zero denominator — that would assert an
 * empty group that was simply never reported on.
 *
 * Rejects non-integer, negative, and non-finite values rather than
 * coercing them, so a malformed provider value degrades to "unknown"
 * instead of silently becoming a fabricated anchor.
 */
export function providerMessageCount(group: GroupMeGroup): number | null {
	const candidate = group.messages?.count ?? group.messages_count;
	if (typeof candidate !== "number" || !Number.isFinite(candidate)) {
		return null;
	}
	if (!Number.isInteger(candidate) || candidate < 0) {
		return null;
	}
	return candidate;
}

interface GroupMeAttachment {
	charmap?: [number, number][] | null;
	file_id?: string | null;
	lat?: string | null;
	lng?: string | null;
	name?: string | null;
	picture_url?: string | null;
	/** On a `reply`: the message it answers, and the first one of that chain. */
	base_reply_id?: string | null;
	reply_id?: string | null;
	type: "image" | "file" | "location" | "emoji" | "reply";
	url?: string | null;
}

interface GroupMeMessage {
	attachments?: GroupMeAttachment[] | null;
	avatar_url?: string | null;
	created_at: number;
	favorited_by?: string[] | null;
	id: string;
	name?: string | null;
	system?: boolean | null;
	text?: string | null;
	user_id?: string | null;
}

interface GroupMeDirectChat {
	avatar_url?: string | null;
	created_at?: number | null;
	id?: string | null;
	last_message?:
		| string
		| {
				created_at?: number | null;
				text?: string | null;
		  }
		| null;
	last_message_at?: number | null;
	messages_count?: number | null;
	muted?: boolean | null;
	other_user?: {
		avatar_url?: string | null;
		id?: string | null;
		name?: string | null;
	} | null;
	updated_at?: number | null;
}

interface ProgressExtra {
	after_id?: string;
	before_id?: string;
	cursor_present?: boolean;
	item_count?: number;
	page?: number;
	phase?: string;
	rate_limit_pressure?: number;
	stream?: string;
	total_seen?: number;
}

const API_BASE = "https://api.groupme.com/v3";
const PAGE_SIZE = 100;

// Blob attachment fetch constraints
const APPROVED_BLOB_HOSTS = ["i.groupme.com"];
const BLOB_FETCH_TIMEOUT_MS = 30_000;
const BLOB_MAX_BYTES = 50 * 1024 * 1024; // 50 MiB hard limit

/**
 * Validates attachment URL origin, protocol, port, and auth.
 * Fails closed: only https://i.groupme.com (no port, no userinfo, no redirect).
 */
export function validateAttachmentUrl(urlString: string): {
	valid: boolean;
	reason?: string;
} {
	try {
		const url = new URL(urlString);

		// Require HTTPS (not http://)
		if (url.protocol !== "https:") {
			return {
				valid: false,
				reason: `protocol must be https, got ${url.protocol}`,
			};
		}

		// Require exact hostname (no subdomain lookalikes)
		if (!APPROVED_BLOB_HOSTS.includes(url.hostname)) {
			return { valid: false, reason: `hostname not approved: ${url.hostname}` };
		}

		// Require default HTTPS port (no arbitrary ports like :8080, :4443)
		if (url.port !== "") {
			return {
				valid: false,
				reason: `port must be default (empty), got ${url.port}`,
			};
		}

		// Reject userinfo (no username:password@)
		if (url.username || url.password) {
			return { valid: false, reason: "userinfo not allowed in attachment URL" };
		}

		return { valid: true };
	} catch (error) {
		return {
			valid: false,
			reason: `invalid URL: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

// Content-Types GroupMe's CDN is known to serve for image/file attachments.
// A header outside this set (or absent/malformed) falls back to the
// type-based guess rather than passing an arbitrary provider-supplied string
// through to blob storage.
const SAFE_ATTACHMENT_CONTENT_TYPES = new Set([
	"image/jpeg",
	"image/png",
	"image/gif",
	"image/webp",
	"image/heic",
	"application/octet-stream",
	"application/pdf",
]);

/**
 * Normalizes a raw Content-Type response header into a safe, known MIME
 * type, or null if the header is missing/malformed/not in the allowed set.
 * Strips parameters (e.g. `; charset=utf-8`) before matching.
 */
export function normalizeAttachmentContentType(
	rawHeader: string | null | undefined,
): string | null {
	if (!rawHeader) {
		return null;
	}
	const base = rawHeader.split(";")[0]?.trim().toLowerCase();
	if (!base) {
		return null;
	}
	return SAFE_ATTACHMENT_CONTENT_TYPES.has(base) ? base : null;
}

async function readAttachmentBody(
	res: Response,
	recordKey: string,
	maxBytes = BLOB_MAX_BYTES,
): Promise<{ buffer: Buffer; size: number } | "too_large" | null> {
	const chunks: Buffer[] = [];
	let totalBytes = 0;

	const reader = res.body?.getReader();
	if (!reader) {
		// eslint-disable-next-line no-console
		console.warn(`groupme: attachment body not readable (${recordKey})`);
		return null;
	}

	while (true) {
		const { done, value } = await reader.read();
		if (done) {
			break;
		}

		totalBytes += value.byteLength;
		if (totalBytes > maxBytes) {
			reader.cancel();
			// eslint-disable-next-line no-console
			console.warn(
				`groupme: attachment streaming exceeded limit (${recordKey}): ${totalBytes} > ${maxBytes}`,
			);
			return "too_large";
		}

		chunks.push(Buffer.from(value));
	}

	const buffer = Buffer.concat(chunks);
	return { buffer, size: buffer.length };
}

/**
 * Fetch and validate blob attachment with streaming byte cap.
 * Returns blob buffer on success, null on any validation/network/size failure.
 * Records the failure (caller must emit record even if blob fetch fails).
 */
export async function fetchAttachmentBlob(
	urlString: string,
	recordKey: string,
): Promise<{
	buffer: Buffer;
	contentType: string | null;
	size: number;
} | null> {
	const outcome = await fetchAttachmentBlobOutcome(urlString, recordKey);
	return outcome.kind === "available" ? outcome.blob : null;
}

export type AttachmentFetchOutcome =
	| {
			kind: "available";
			blob: { buffer: Buffer; contentType: string | null; size: number };
	  }
	| { kind: "failed"; reason: string }
	| { kind: "unavailable"; reason: AttachmentUnavailableReason };

/** Causes that another try cannot change. */
type AttachmentUnavailableReason =
	| "attachment_link_missing"
	| "attachment_too_large"
	| "attachment_url_invalid"
	| "provider_object_unavailable";

const GROUPME_PROVIDER_ERROR_MAX_BYTES = 16 * 1024;
const DECIMAL_HEADER_RE = /^\d+$/;
const GROUPME_PROVIDER_ERROR_FIELDS = new Set([
	"Code",
	"HostId",
	"Key",
	"Message",
	"RequestId",
	"Resource",
]);

function parseTerminalProviderErrorCode(
	xml: string,
): "AccessDenied" | "NoSuchKey" | null {
	let code = "";
	let codeCount = 0;
	let depth = 0;
	let invalid = false;
	let insideCode = false;
	let rootCount = 0;
	const seenFields = new Set<string>();
	const parser = new SaxesParser({ xmlns: false });

	parser.on("opentag", (tag) => {
		depth += 1;
		if (depth === 1) {
			rootCount += 1;
			invalid ||=
				tag.name !== "Error" || Object.keys(tag.attributes).length !== 0;
			return;
		}
		if (depth === 2) {
			if (
				!GROUPME_PROVIDER_ERROR_FIELDS.has(tag.name) ||
				seenFields.has(tag.name) ||
				Object.keys(tag.attributes).length !== 0
			) {
				invalid = true;
			}
			seenFields.add(tag.name);
			if (tag.name === "Code") {
				codeCount += 1;
				insideCode = true;
			}
			return;
		}
		invalid = true;
	});
	parser.on("text", (text) => {
		if (insideCode) {
			code += text;
		} else if (depth < 2 && text.trim()) {
			invalid = true;
		}
	});
	parser.on("closetag", (tag) => {
		if (depth === 2 && tag.name === "Code") {
			insideCode = false;
		}
		depth -= 1;
	});
	parser.on("cdata", () => {
		invalid = true;
	});
	parser.on("comment", () => {
		invalid = true;
	});
	parser.on("doctype", () => {
		invalid = true;
	});
	parser.on("processinginstruction", () => {
		invalid = true;
	});
	parser.on("error", () => {
		invalid = true;
	});

	try {
		parser.write(xml).close();
	} catch {
		return null;
	}
	const normalizedCode = code.trim();
	if (
		invalid ||
		rootCount !== 1 ||
		depth !== 0 ||
		insideCode ||
		codeCount !== 1
	) {
		return null;
	}
	return normalizedCode === "AccessDenied" || normalizedCode === "NoSuchKey"
		? normalizedCode
		: null;
}

async function readTerminalProviderErrorCode(
	response: Response,
): Promise<"AccessDenied" | "NoSuchKey" | null> {
	const contentType = response.headers
		.get("content-type")
		?.split(";")[0]
		?.trim()
		.toLowerCase();
	if (contentType !== "application/xml" && contentType !== "text/xml") {
		return null;
	}
	const declaredLengthHeader = response.headers.get("content-length");
	let declaredLength: number | null = null;
	if (declaredLengthHeader !== null) {
		if (!DECIMAL_HEADER_RE.test(declaredLengthHeader)) {
			return null;
		}
		declaredLength = Number(declaredLengthHeader);
		if (
			!Number.isSafeInteger(declaredLength) ||
			declaredLength < 1 ||
			declaredLength > GROUPME_PROVIDER_ERROR_MAX_BYTES
		) {
			return null;
		}
	}
	const body = await readAttachmentBody(
		response,
		"provider-error",
		GROUPME_PROVIDER_ERROR_MAX_BYTES,
	);
	if (
		!body ||
		body === "too_large" ||
		(declaredLength !== null && body.size !== declaredLength)
	) {
		return null;
	}
	return parseTerminalProviderErrorCode(body.buffer.toString("utf8").trim());
}

async function classifyAttachmentHttpFailure(
	response: Response,
	recordKey: string,
): Promise<AttachmentFetchOutcome> {
	const terminalCode = await readTerminalProviderErrorCode(response);
	const providerObjectUnavailable =
		(response.status === 403 && terminalCode === "AccessDenied") ||
		(response.status === 404 && terminalCode === "NoSuchKey");
	if (providerObjectUnavailable) {
		// eslint-disable-next-line no-console
		console.warn(
			`groupme: attachment is unavailable from the provider (${recordKey}): HTTP ${response.status}`,
		);
		return { kind: "unavailable", reason: "provider_object_unavailable" };
	}
	// eslint-disable-next-line no-console
	console.warn(
		`groupme: attachment fetch failed (${recordKey}): HTTP ${response.status}`,
	);
	return { kind: "failed", reason: `attachment_http_${response.status}` };
}

function canonicalAttachmentFetchUrl(urlString: string): string {
	try {
		const url = new URL(urlString);
		if (
			url.protocol === "http:" &&
			url.hostname === "i.groupme.com" &&
			url.port === "" &&
			!url.username &&
			!url.password
		) {
			url.protocol = "https:";
			return url.toString();
		}
	} catch {
		// The validator below owns the typed invalid-URL outcome.
	}
	return urlString;
}

/**
 * Preserve the distinction between a picture that can never be saved and a
 * fetch that may succeed later. Final: GroupMe's public CDN answers 403/404
 * with its terminal error code, the file is over the size limit, or the link
 * does not point to GroupMe's picture host. Every other failure stays
 * retryable/unproven.
 */
export async function fetchAttachmentBlobOutcome(
	urlString: string,
	recordKey: string,
): Promise<AttachmentFetchOutcome> {
	const fetchUrl = canonicalAttachmentFetchUrl(urlString);
	const validation = validateAttachmentUrl(fetchUrl);
	if (!validation.valid) {
		// eslint-disable-next-line no-console
		console.warn(
			`groupme: attachment validation failed (${recordKey}): ${validation.reason}`,
		);
		return { kind: "unavailable", reason: "attachment_url_invalid" };
	}

	const controller = new AbortController();
	const timeoutId = setTimeout(() => controller.abort(), BLOB_FETCH_TIMEOUT_MS);

	try {
		const res = await fetch(fetchUrl, {
			signal: controller.signal,
			redirect: "error", // Fail closed on any redirect
		});

		if (!res.ok) {
			return classifyAttachmentHttpFailure(res, recordKey);
		}

		// The header is optional: readAttachmentBody enforces the size limit on
		// the bytes themselves. A header that is there must be right.
		const contentLengthHeader = res.headers.get("content-length");
		const contentLength =
			contentLengthHeader === null ? null : Number(contentLengthHeader);
		if (
			contentLengthHeader !== null &&
			!(
				DECIMAL_HEADER_RE.test(contentLengthHeader) &&
				Number.isSafeInteger(contentLength)
			)
		) {
			// eslint-disable-next-line no-console
			console.warn(
				`groupme: attachment invalid content-length (${recordKey}): ${contentLengthHeader}`,
			);
			return { kind: "failed", reason: "attachment_content_length_invalid" };
		}

		if (contentLength !== null && contentLength > BLOB_MAX_BYTES) {
			// eslint-disable-next-line no-console
			console.warn(
				`groupme: attachment exceeds size limit (${recordKey}): ${contentLength} > ${BLOB_MAX_BYTES}`,
			);
			return { kind: "unavailable", reason: "attachment_too_large" };
		}

		const body = await readAttachmentBody(res, recordKey);
		if (!body) {
			return { kind: "failed", reason: "attachment_body_unreadable" };
		}
		if (body === "too_large") {
			return { kind: "unavailable", reason: "attachment_too_large" };
		}
		if (contentLength !== null && body.size !== contentLength) {
			// eslint-disable-next-line no-console
			console.warn(
				`groupme: attachment content-length mismatch (${recordKey}): ${body.size} != ${contentLength}`,
			);
			return { kind: "failed", reason: "attachment_content_length_mismatch" };
		}
		return {
			kind: "available",
			blob: {
				...body,
				contentType: normalizeAttachmentContentType(
					res.headers.get("content-type"),
				),
			},
		};
	} catch (error) {
		if (error instanceof TypeError && error.message.includes("redirect")) {
			// eslint-disable-next-line no-console
			console.warn(`groupme: attachment redirect rejected (${recordKey})`);
		} else {
			// eslint-disable-next-line no-console
			console.warn(
				`groupme: attachment fetch error (${recordKey}): ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		return { kind: "failed", reason: "attachment_fetch_failed" };
	} finally {
		clearTimeout(timeoutId);
	}
}

export function convertTimestamp(
	unixSeconds: number | undefined | null,
	context = "unknown",
): string {
	const timestamp = convertOptionalTimestamp(unixSeconds);
	if (timestamp === null)
		throw new Error(`groupme_missing_timestamp: ${context}`);
	return timestamp;
}

export function convertOptionalTimestamp(
	unixSeconds: number | undefined | null,
): string | null {
	if (!(unixSeconds && Number.isFinite(unixSeconds) && unixSeconds > 0))
		return null;
	const date = new Date(unixSeconds * 1000);
	return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

interface NormalizedAttachment {
	base_reply_id?: string;
	blob_id?: string | null;
	file_id?: string;
	lat?: number | null;
	lng?: number | null;
	name: string | null;
	reply_id?: string;
	type: GroupMeAttachment["type"];
	url: string | null;
}

/** Whether an attachment is a picture or file whose bytes belong in storage. */
function isSavable(att: Pick<GroupMeAttachment, "type">): boolean {
	return att.type === "image" || att.type === "file";
}

/** Where GroupMe serves one group message again: next to its neighbour. */
interface MessagePlace {
	after_id?: string;
	before_id?: string;
	/** When it was written: a page that reaches past it proves it is gone. */
	created_at: number;
	group_id: string;
	message_id: string;
}

type AttachmentRecordEmitter = (
	data: RecordData,
	place?: MessagePlace,
	/** Keep the row already sent for this file, if one was. */
	keepSent?: boolean,
) => Promise<void>;

export function attachmentContentType(att: GroupMeAttachment): string {
	return att.type === "image" ? "image/jpeg" : "application/octet-stream";
}

/**
 * Attachment record ids must be unique per attachment, not per type — the
 * prior `attachment:${type}` record key collapsed every image (or every
 * file) in a run onto one blob-upload record_key, which also meant every
 * hydration after the first for a given type silently overwrote the same
 * upstream record. Keyed on the owning message + the attachment's position
 * within that message's attachment array, which is stable across reruns of
 * the same message.
 */
export function attachmentRecordId(
	messageId: string,
	index: number,
	url: string | null,
): string {
	const urlHash = url
		? createHash("sha256").update(url).digest("hex").slice(0, 16)
		: "no-url";
	return `${messageId}:attachment:${index}:${urlHash}`;
}

export async function normalizeOneAttachment(
	att: GroupMeAttachment,
	index: number,
	messageId: string,
	messageStream: "group_messages" | "direct_chat_messages",
	uploader: BlobUploader | undefined,
	emitAttachmentRecord: AttachmentRecordEmitter | undefined,
): Promise<NormalizedAttachment> {
	const url = att.url || att.picture_url || null;
	const normalized: NormalizedAttachment = {
		type: att.type,
		url,
		name: att.name || null,
		...(att.lat && att.lng
			? { lat: Number.parseFloat(att.lat), lng: Number.parseFloat(att.lng) }
			: {}),
		...(att.file_id ? { file_id: att.file_id } : {}),
		...(att.reply_id ? { reply_id: att.reply_id } : {}),
		...(att.base_reply_id ? { base_reply_id: att.base_reply_id } : {}),
	};

	if (!isSavable(att)) {
		return normalized;
	}

	const contentType = attachmentContentType(att);
	const recordId = attachmentRecordId(messageId, index, url);
	let blobRef: ReferenceBlobRef | null = null;
	let hydrationStatus: HydrationStatus = "deferred";
	let hydrationError: string | null = null;

	if (!url) {
		// GroupMe named a file but gave no link to it. Say so instead of
		// dropping it: there is nothing to download now or on another try.
		({ hydrationError, hydrationStatus } = applyBlobUploadResult({
			kind: "unavailable",
			reason: "attachment_link_missing",
		}));
	} else if (uploader) {
		try {
			const uploadResult = await uploader(url, contentType, recordId);
			// Keep the exported normalization seam compatible with callers that
			// provide a direct blob uploader; the production uploader returns the
			// richer tagged outcome needed for unavailable-vs-failed accounting.
			const applied = applyBlobUploadResult(uploadResult);
			({ blobRef, hydrationError, hydrationStatus } = applied);
			if (blobRef) {
				normalized.blob_id = blobRef.blob_id;
			}
		} catch (error) {
			// Per-item failure: log but continue, don't fail the whole record
			hydrationStatus = "failed";
			hydrationError = error instanceof Error ? error.message : String(error);
			// eslint-disable-next-line no-console
			console.warn(
				`groupme: blob upload failed for ${att.type}: ${hydrationError}`,
			);
		}
	}

	if (emitAttachmentRecord) {
		await emitAttachmentRecord({
			id: recordId,
			message_id: messageId,
			message_stream: messageStream,
			type: att.type,
			content_type: blobRef?.mime_type ?? contentType,
			size_bytes: blobRef?.size_bytes ?? null,
			content_sha256: blobRef?.sha256 ?? null,
			hydration_status: hydrationStatus,
			hydration_error: hydrationError,
			blob_ref: blobRef,
		});
	}

	return normalized;
}

export async function normalizeAttachments(
	attachments: GroupMeAttachment[] | undefined | null,
	messageId: string,
	messageStream: "group_messages" | "direct_chat_messages",
	uploader: BlobUploader | undefined,
	emitAttachmentRecord: AttachmentRecordEmitter | undefined,
): Promise<NormalizedAttachment[]> {
	if (!(attachments && Array.isArray(attachments))) {
		return [];
	}

	const result: NormalizedAttachment[] = [];
	for (const [index, att] of attachments.entries()) {
		result.push(
			await normalizeOneAttachment(
				att,
				index,
				messageId,
				messageStream,
				uploader,
				emitAttachmentRecord,
			),
		);
	}
	return result;
}

/**
 * Thrown for HTTP 304 — documented explicitly for `GET /groups/:id/messages`
 * with `before_id`: "If no messages are found (e.g. when filtering with
 * `before_id`) we return code 304" (dev.groupme.com/docs/v3). GroupMe's docs
 * are SILENT on what `after_id`/`since_id` do when they reference a
 * deleted/invalid/nonexistent message id — no documented distinct error
 * code, status, or body shape exists for that case. Treating 304 as "empty
 * page" is the conservative reading: it's the one case the docs actually
 * describe, and applying the same interpretation to `after_id` costs
 * nothing if that endpoint never actually returns 304 (the branch simply
 * never fires). This is caught only at message-pagination call sites (see
 * `fetchMessagesPage`), never treated as a generic success by `makeRequest`
 * itself — a 304 on any other endpoint (e.g. `/groups`) still throws as an
 * ordinary unexpected-status error.
 */
class EmptyPageResponse extends Error {
	constructor() {
		super("groupme_messages_empty_page_304");
	}
}

/**
 * Thrown for any non-2xx, non-304, non-401/403 HTTP response from GroupMe.
 * Carries `status` as a STRUCTURED field — never parsed back out of the
 * message string — specifically so callers that need to distinguish status
 * classes (e.g. the invalid-resume-cursor fallback in
 * `collectGroupMessagesForwardFromCursor`, which must NOT trigger on a
 * transient 429/5xx) can do so reliably instead of pattern-matching
 * `error.message`, which is fragile and was the root cause of a P1: a prior
 * revision matched on `error.message.startsWith("groupme_http_")`, which is
 * true for EVERY status alike (400, 404, 429, 500, 502, 503), silently
 * misclassifying a transient server error as an invalid cursor and
 * triggering an expensive, unsignaled full backward rescan.
 */
class GroupMeHttpError extends Error {
	readonly status: number;
	constructor(status: number, body: string) {
		super(`groupme_http_${status}: ${body.slice(0, 200)}`);
		this.name = "GroupMeHttpError";
		this.status = status;
	}
}

async function makeRequest<T>(
	token: string,
	path: string,
	queryParams?: Record<string, string | number>,
): Promise<T> {
	const url = new URL(`${API_BASE}${path}`);
	if (queryParams) {
		for (const [key, value] of Object.entries(queryParams)) {
			url.searchParams.set(key, String(value));
		}
	}

	const r = await httpGovernor.request<
		{
			body: string;
			status: number;
			headers: Record<string, string | undefined>;
		},
		{
			body: string;
			status: number;
			headers: Record<string, string | undefined>;
		}
	>(
		async () => {
			const res = await fetch(url.toString(), {
				headers: {
					"X-Access-Token": token,
				},
			});
			return {
				body: await res.text().catch((): string => ""),
				headers: { "retry-after": res.headers.get("retry-after") ?? undefined },
				status: res.status,
			};
		},
		(resp) => ({ headers: resp.headers, status: resp.status, value: resp }),
	);
	const raw = r.value;

	if (raw.status === 401 || raw.status === 403) {
		throw createConnectorFailure("groupme_auth_failed", "groupme_auth_failed", {
			recoveryHint: {
				action:
					raw.status === 401 ? "refresh_credentials" : "manual_action_required",
				retryable: false,
			},
		});
	}
	if (raw.status === 304) {
		throw new EmptyPageResponse();
	}
	if (raw.status < 200 || raw.status >= 300) {
		throw new GroupMeHttpError(raw.status, raw.body);
	}

	const json = JSON.parse(raw.body) as { response: T };
	return json.response;
}

/**
 * Fetch one page of `GET /groups/:id/messages`, normalizing GroupMe's
 * documented 304-on-empty response (see `EmptyPageResponse`) into an
 * ordinary empty-messages shape so every walk's natural-end check
 * (`messages.length === 0`) handles it uniformly regardless of which
 * pagination parameter produced the empty result.
 */
async function fetchMessagesPage(
	token: string,
	groupId: string,
	params: Record<string, string | number>,
): Promise<GroupMessagesResponse> {
	try {
		return await makeRequest<GroupMessagesResponse>(
			token,
			`/groups/${groupId}/messages`,
			params,
		);
	} catch (error) {
		if (error instanceof EmptyPageResponse) {
			return { count: 0, messages: [] };
		}
		throw error;
	}
}

interface PaginatedListResult<T> {
	items: T[];
}

/**
 * Fully paginate a GroupMe list endpoint (`/groups`, `/chats`) using its
 * documented `page`/`per_page` query params, to the natural end: a page
 * shorter than `PAGE_SIZE` (including empty). No page-count ceiling — an
 * arbitrary cap silently prevents an owner with more groups/chats than the
 * cap from ever completing, which is itself a correctness bug, not a safe
 * truncation. The only non-natural exit is `NonProgressError`, thrown when
 * a full-size page contributes ZERO ids this walk hasn't already seen (a
 * provider bug re-serving the same content for a different `page` number,
 * or a list that has stopped growing while still returning full pages) —
 * caught by `runCollectionPass`'s existing catch, converted to an ordinary
 * `failed: true`.
 */
async function fetchPaginatedList<T extends { id?: string | null }>(
	token: string,
	path: string,
	stream: string,
	progressWithSignals: ProgressFn,
	identityOf: (item: T) => string = (item) =>
		item.id === null || item.id === undefined ? "" : String(item.id).trim(),
): Promise<PaginatedListResult<T>> {
	const items: T[] = [];
	const seenIds = new Set<string>();
	let page = 1;

	const listLabel = path === "/chats" ? "direct chats" : "groups";

	for (;;) {
		connectorDiagnostic("groupme", "list_fetch", { path, page, stream });
		await progressWithSignals(`Fetching your GroupMe ${listLabel}`, {
			stream,
			phase: "fetch",
			page,
			total_seen: items.length,
		});
		const pageItems = await makeRequest<T[]>(token, path, {
			page,
			per_page: PAGE_SIZE,
		});
		const newItems = pageItems.filter((item) => !seenIds.has(identityOf(item)));
		if (pageItems.length >= PAGE_SIZE && newItems.length === 0) {
			throw new NonProgressError(path, "forward", String(page));
		}
		for (const item of newItems) {
			const itemId = identityOf(item);
			if (!itemId) {
				throw new NonProgressError(path, "forward", String(page));
			}
			seenIds.add(itemId);
			items.push(item);
		}
		await progressWithSignals(`Fetched a page of ${listLabel}`, {
			stream,
			phase: "page",
			page,
			item_count: pageItems.length,
			total_seen: items.length,
		});

		if (pageItems.length < PAGE_SIZE) {
			return { items };
		}
		page += 1;
	}
}

function toGroupRecord(g: GroupMeGroup): RecordData {
	return {
		id: g.id,
		name: g.name ?? null,
		description: g.description ?? null,
		avatar_url: g.avatar_url ?? g.image_url ?? null,
		created_at: convertTimestamp(g.created_at),
		updated_at: convertTimestamp(g.updated_at),
		member_count: g.members_count ?? null,
		// Reads whichever shape the API returned. The prior flat-only read is
		// why all 156 of this owner's groups persisted `messages_count: null`.
		messages_count: providerMessageCount(g),
	};
}

async function toGroupMessageRecord(
	msg: GroupMeMessage,
	groupId: string,
	uploader: BlobUploader | undefined,
	emitAttachmentRecord: AttachmentRecordEmitter | undefined,
): Promise<RecordData> {
	return {
		id: msg.id,
		group_id: groupId,
		user_id: msg.user_id ?? null,
		name: msg.name ?? null,
		text: msg.text ?? null,
		avatar_url: msg.avatar_url ?? null,
		created_at: convertTimestamp(msg.created_at, `group message ${msg.id}`),
		attachments: await normalizeAttachments(
			msg.attachments,
			msg.id,
			"group_messages",
			uploader,
			emitAttachmentRecord,
		),
		like_count: msg.favorited_by ? msg.favorited_by.length : null,
		system: msg.system ?? null,
	};
}

function directChatIdentity(chat: GroupMeDirectChat): string {
	const chatId = chat.id?.trim() || chat.other_user?.id?.trim();
	if (!chatId) {
		throw new Error("groupme_direct_chat_missing_identity");
	}
	return chatId;
}

function toDirectChatRecord(chat: GroupMeDirectChat): RecordData {
	const chatId = directChatIdentity(chat);
	const lastMessage = chat.last_message;
	const lastMessageText =
		typeof lastMessage === "string" ? lastMessage : (lastMessage?.text ?? null);
	const lastMessageAt =
		chat.last_message_at ??
		(typeof lastMessage === "object" ? lastMessage?.created_at : null);
	return {
		id: chatId,
		other_user_id: chat.other_user?.id ?? null,
		other_user_name: chat.other_user?.name ?? null,
		avatar_url: chat.avatar_url ?? chat.other_user?.avatar_url ?? null,
		last_message: lastMessageText,
		last_message_at: convertOptionalTimestamp(lastMessageAt),
	};
}

async function toDirectChatMessageRecord(
	msg: GroupMeMessage,
	chatId: string,
	uploader: BlobUploader | undefined,
	emitAttachmentRecord: AttachmentRecordEmitter | undefined,
): Promise<RecordData> {
	return {
		id: msg.id,
		chat_id: chatId,
		user_id: msg.user_id ?? null,
		name: msg.name ?? null,
		text: msg.text ?? null,
		avatar_url: msg.avatar_url ?? null,
		created_at: convertTimestamp(msg.created_at, `direct message ${msg.id}`),
		attachments: await normalizeAttachments(
			msg.attachments,
			msg.id,
			"direct_chat_messages",
			uploader,
			emitAttachmentRecord,
		),
	};
}

type BlobHydrationOutcome =
	| { kind: "failed"; reason: string }
	| { kind: "hydrated"; blobRef: ReferenceBlobRef }
	| { kind: "unavailable"; reason: AttachmentUnavailableReason };
type BlobUploader = (
	url: string,
	mimeType: string,
	recordKey: string,
) => Promise<BlobHydrationOutcome | ReferenceBlobRef | null>;

function applyBlobUploadResult(
	uploadResult: BlobHydrationOutcome | ReferenceBlobRef | null,
): {
	blobRef: ReferenceBlobRef | null;
	hydrationError: string | null;
	hydrationStatus: HydrationStatus;
} {
	if (uploadResult === null) {
		return { blobRef: null, hydrationError: null, hydrationStatus: "deferred" };
	}
	const outcome: BlobHydrationOutcome =
		"kind" in uploadResult
			? uploadResult
			: { kind: "hydrated", blobRef: uploadResult };
	if (outcome.kind === "hydrated") {
		return {
			blobRef: outcome.blobRef,
			hydrationError: null,
			hydrationStatus: "hydrated",
		};
	}
	return {
		blobRef: null,
		hydrationError: outcome.reason,
		hydrationStatus: outcome.kind,
	};
}

type HydrationStatus = "deferred" | "failed" | "hydrated" | "unavailable";
type ProgressFn = (message: string, extra?: ProgressExtra) => Promise<void>;

/**
 * Prefers the Content-Type actually observed on the attachment fetch over
 * the pre-fetch type-based guess. `observedContentType` is already
 * normalized/allowlisted by `normalizeAttachmentContentType` upstream.
 */
export function resolveUploadMimeType(
	observedContentType: string | null,
	fallbackGuess: string,
): string {
	return observedContentType ?? fallbackGuess;
}

function makeUploader(): BlobUploader | undefined {
	if (!runtimeBlobUploadAvailable()) {
		return;
	}
	const rsUrl = process.env.PDPP_RS_URL || process.env.RS_URL;
	const uploadToken = process.env.PDPP_BLOB_UPLOAD_TOKEN;
	if (!(rsUrl && uploadToken)) {
		return;
	}
	const blobUploader = makeReferenceBlobUploader({
		connectorInstanceId: process.env.PDPP_CONNECTOR_INSTANCE_ID || null,
		uploadToken,
		rsUrl,
	});
	return async (
		url: string,
		mimeType: string,
		recordKey: string,
	): Promise<BlobHydrationOutcome> => {
		const fetched = await fetchAttachmentBlobOutcome(url, recordKey);
		if (fetched.kind !== "available") {
			return fetched;
		}
		const { blob } = fetched;
		const resolvedMimeType = resolveUploadMimeType(blob.contentType, mimeType);

		try {
			const blobRef = await blobUploader({
				connectorId: "groupme",
				connectorInstanceId: process.env.PDPP_CONNECTOR_INSTANCE_ID || null,
				content: [blob.buffer],
				mimeType: resolvedMimeType,
				recordKey,
				stream: "attachments",
			});
			return blobRef
				? { kind: "hydrated", blobRef }
				: { kind: "failed", reason: "attachment_blob_upload_failed" };
		} catch (error) {
			// eslint-disable-next-line no-console
			console.warn(
				`groupme: blob upload failed (${recordKey}): ${error instanceof Error ? error.message : String(error)}`,
			);
			return { kind: "failed", reason: "attachment_blob_upload_failed" };
		}
	};
}

interface GroupMessagesResponse {
	count: number;
	messages: GroupMeMessage[];
}

/**
 * Whether a message page ended the walk WITHOUT reaching a message the
 * provider still counts: the response served `messages: []` while its own
 * `count` field was greater than zero.
 *
 * WHAT `count` ACTUALLY MEANS — and what this predicate must NOT claim.
 * `count` is UNDOCUMENTED. GroupMe's API reference
 * (dev.groupme.com/docs/v3) shows it only inside a sample body for
 * `GET /groups/:id/messages` and never defines it in prose. All available
 * evidence says it is the conversation's LIFETIME TOTAL, not the size of
 * the page just served:
 *
 *   - `GET /groups` returns the same key as `messages.count`, sitting beside
 *     `last_message_id` — self-evidently a group total.
 *   - A per-page reading would make `count` exactly `messages.length`, i.e.
 *     carry no information at all.
 *   - Mature clients treat it as a total (Groupy binds it to
 *     `message_count` and returns it from `__len__`), and terminate
 *     pagination on 304 / empty / short pages — never on a `count`
 *     comparison.
 *
 * So an empty page against a non-zero total is NOT the provider
 * contradicting itself: the two fields answer different questions ("how
 * many has this group ever held" vs "what can I serve you from here"). A
 * total that exceeds what `before_id` pagination can reach is a documented
 * real-world state — GroupMe's own API support forum has a user walking
 * `before_id` to a 304 and reaching only 62k of a reported 70k messages,
 * with history stopping in Aug 2013, attributed to server-side retention.
 * This owner's data shows the SAME Aug-2013 floor (see
 * connectors/groupme/docs/groupme-message-count-shortfall.md).
 *
 * What the predicate therefore means, and all it means: this walk ran out
 * of servable history while the provider's total still implied more, so
 * the walk's boundary is UNPROVEN. It could be retention (old messages
 * counted but no longer stored), messages deleted without decrementing the
 * total, or a transient refusal — the response carries nothing that tells
 * them apart, so the connector names none of them.
 *
 * NOTE the two `count` values in play are from DIFFERENT endpoints and must
 * not be conflated: this predicate reads the per-response `count` from
 * `GET /groups/:id/messages`, while the shortfall arithmetic downstream
 * uses `providerMessageCount()` from the `/groups` listing.
 *
 * `count === 0` with an empty array is coherent and stays an ordinary
 * natural end. GroupMe's documented end-of-history signal — HTTP 304, "If
 * no messages are found (e.g. when filtering with `before_id`) we return
 * code 304" — is normalized to a synthetic `{count: 0, messages: []}` by
 * `fetchMessagesPage`, so the documented terminal page can never reach this
 * predicate as a false positive.
 */
export function pageEndedShortOfProviderCount(
	resp: GroupMessagesResponse,
): boolean {
	const served = (resp.messages || []).length;
	return served === 0 && typeof resp.count === "number" && resp.count > 0;
}

/**
 * Walks one group's message pages. Returns the raw item count enumerated
 * across pages (the "considered" contribution for this group) — never
 * aliased to the emitted count, since a page a caller filtered/suppressed
 * was still genuinely observed. Propagates fetch/parse failures to the
 * caller rather than swallowing them, so a mid-group failure cannot be
 * mistaken for "this group has no more messages."
 */
interface PerConversationWalkResult {
	/** The `id` of the newest message this walk fetched (page 1's first
	 *  message for a backward walk, or the last id reached for a forward
	 *  walk), or `undefined` if the group/chat returned no messages at all.
	 *  This becomes next run's cursor — an opaque, provider-issued boundary
	 *  marker, never a locally-computed time window. Undefined for walks that
	 *  don't track a cursor (direct chat messages, which have no documented
	 *  ordering to license one). */
	newestMessageId: string | undefined;
	/** The first new message of a forward walk: older messages are before it. */
	firstNewMessageId?: string | undefined;
	/** False when the walk stopped before its natural end — its hour ran out
	 *  or a page failed — and a later sync must go on from the last page read.
	 *  Absent means the walk finished. */
	finished?: boolean;
	/** The page failure that stopped the walk, when `finished` is false for
	 *  that reason rather than the hour. The pages before it were read and
	 *  their position is saved, so the next sync goes on from there. */
	error?: unknown;
	totalSeen: number;
	/**
	 * True when this walk RAN OUT OF SERVABLE HISTORY before reaching the
	 * provider's total (see `pageEndedShortOfProviderCount`) — an empty array
	 * served against a non-zero `count`, or (direct chats) a short or
	 * overlapping page whose distinct message ids fall short of `count`. The
	 * walk's boundary is then UNPROVEN:
	 * the remainder may be gone from the provider for good (retention), or it
	 * may be temporarily unserved, and the response carries nothing that tells
	 * them apart.
	 *
	 * Callers must not treat such a walk as proof of completeness. It is
	 * deliberately separate from `failed`: nothing errored, the request
	 * succeeded, and partial results already emitted stay valid — only the
	 * COMPLETENESS claim is withheld.
	 */
	unprovenBoundary: boolean;
}

/**
 * Thrown when ANY GroupMe pagination walk in this connector — group
 * messages (forward `after_id` or backward `before_id`), direct chat
 * messages (backward `before_id`), or the `/groups`/`/chats` list endpoints
 * (`page`/`per_page`) — cannot prove it made progress: a page's own
 * trailing cursor repeats one already used this walk, or a full-size list
 * page contributed zero ids not already seen. This is the ONLY page-loop
 * exit besides the natural short-page/empty-page boundary — there is
 * deliberately NO page-count ceiling anywhere in GroupMe's pagination (an
 * arbitrary cap is itself a correctness bug: it silently prevents an owner
 * with more history/groups/chats than the cap from ever completing, and —
 * the defect this design replaces — a truncated walk with no persisted
 * progress would replay the same window forever). A real non-progress
 * condition (a provider bug, a cursor that echoes back unchanged, a page
 * whose cursor repeats one already seen) is a genuine anomaly that must
 * fail the pass loudly rather than loop forever or silently under-report —
 * caught by `runCollectionPass`'s existing catch, converted to `failed:
 * true` exactly like any other fetch error, so STATE and the coverage claim
 * are withheld for the boundary this walk never proved.
 */
class NonProgressError extends Error {
	constructor(
		subject: string,
		direction: "forward" | "backward",
		cursor: string,
	) {
		super(
			`groupme: ${subject} ${direction} walk made no progress at cursor ${cursor} — refusing to loop`,
		);
		this.name = "NonProgressError";
	}
}

/**
 * Thrown ONLY when the very FIRST fetch of a resumed forward walk (using a
 * persisted `after_id` cursor) fails with an HTTP error response. GroupMe's
 * docs are silent on what happens when `after_id` references a
 * deleted/invalid/nonexistent message (see `EmptyPageResponse`'s doc
 * comment) — an HTTP error on the resume attempt is the most plausible
 * signal that the persisted cursor itself is no longer valid, since a mid-
 * walk error (any fetch after the first) is treated as an ordinary
 * transient failure instead (see `collectGroupMessagesForwardFromCursor`).
 * Caught by `collectOneGroupMessages`, which falls back to a fresh backward
 * walk to the natural end for JUST this group — bounded (one group, one
 * fallback attempt, no retry loop) and honest (the group's cursor is reset
 * to a real value only once that backward walk itself completes cleanly;
 * the group's own emitted records are unaffected since a genuine resend of
 * unchanged content still no-ops through the fingerprint cursor).
 */
class InvalidResumeCursorError extends Error {
	readonly groupId: string;
	readonly cursor: string;
	constructor(groupId: string, cursor: string, cause: unknown) {
		super(
			`groupme: group ${groupId}'s persisted cursor ${cursor} was rejected by the provider — falling back to a full backward walk for this group`,
			{ cause },
		);
		this.name = "InvalidResumeCursorError";
		this.groupId = groupId;
		this.cursor = cursor;
	}
}

/**
 * Applies a declared `since` boundary to one fetched page: counts and emits
 * only messages at-or-after `since`; a message before it is neither counted
 * (does not inflate `considered` with an out-of-scope row) nor emitted.
 *
 * `pageFullyOutOfScope` is true when EVERY message on this page is out of
 * scope — the conservative, ordering-agnostic stop signal every caller can
 * use safely: an entirely-out-of-scope page cannot contain a hidden in-scope
 * row regardless of intra-page order.
 */
function applySinceBoundToPage(
	messages: GroupMeMessage[],
	sinceEpochSeconds: number | null,
): { inScope: GroupMeMessage[]; pageFullyOutOfScope: boolean } {
	if (sinceEpochSeconds === null) {
		return { inScope: messages, pageFullyOutOfScope: false };
	}
	const inScope = messages.filter((msg) => msg.created_at >= sinceEpochSeconds);
	return { inScope, pageFullyOutOfScope: inScope.length === 0 };
}

/**
 * Whether a page is genuinely `created_at`-descending (non-increasing,
 * duplicates/ties allowed) — GroupMe's official `GET /groups/:id/messages`
 * documents this ordering and that `before_id` returns the page immediately
 * preceding it, so a page that actually satisfies this check licenses
 * stopping at the first out-of-scope row without walking the rest of the
 * page or the pages after it. Checked per page (not assumed) so a live
 * response that violates the documented contract is caught rather than
 * silently trusted.
 */
function isDescendingByCreatedAt(messages: readonly GroupMeMessage[]): boolean {
	for (let i = 1; i < messages.length; i += 1) {
		const prev = messages[i - 1];
		const curr = messages[i];
		if (prev && curr && curr.created_at > prev.created_at) {
			return false;
		}
	}
	return true;
}

/**
 * Per-group durable resumable cursor for `group_messages`' incremental walk.
 * Keyed by GroupMe group id, value is the `id` of the newest message
 * observed in that group's last clean run — an opaque, provider-issued
 * boundary marker, never a locally-computed time window. Lives alongside
 * `fingerprints` in `state.group_messages`, written only when
 * `collectGroupMessages`' overall pass is clean (see `CollectionOutcome`) —
 * the same all-or-nothing gate that already protects the fingerprint map.
 *
 * Resumed with GroupMe's documented FORWARD pagination primitive,
 * `after_id`: "messages that immediately follow a given message... in
 * ascending order (which makes it easy to pick off the last result for
 * continued pagination)" (dev.groupme.com/docs/v3). This is the API's own
 * intended continuation cursor for exactly this use case — advance the
 * cursor to each page's last message id and keep paging forward until a
 * page shorter than the page size proves the natural end. This replaces two
 * earlier, rejected designs: a locally-computed timestamp-plus-overlap
 * window (an ungrounded heuristic — no overlap size is provably sufficient,
 * and a time window cannot force re-observation of a row whose mutable
 * field changed without moving `created_at`), and a backward `before_id`
 * re-scan searching for this same id as an "anchor" (wastes work
 * proportional to everything posted since last run, and — the reason it was
 * rejected outright — a page-count ceiling on that backward search is
 * itself a correctness bug: a sufficiently large, still-growing group could
 * never converge within a fixed page cap).
 *
 * A cursor is a PURE RESUME POINT, not a search target: this walk never
 * re-derives "was this row already covered" by comparing ids against a
 * target — it trusts `after_id` to already start exactly one message past
 * where the prior run stopped, and it just keeps going until the API says
 * there's nothing left.
 */
export interface GroupMessageCursors {
	[groupId: string]: string;
}

/** Decode `state.group_messages.cursors` tolerantly: any missing/malformed
 *  shape yields an empty map (cold start — walk backward to the natural
 *  end instead), matching `decodePriorFingerprints`'s tolerance policy in
 *  fingerprint-cursor.ts. */
export function decodeGroupMessageCursors(
	priorState: unknown,
): GroupMessageCursors {
	const out: GroupMessageCursors = {};
	if (
		!priorState ||
		typeof priorState !== "object" ||
		Array.isArray(priorState)
	) {
		return out;
	}
	const raw = (priorState as Record<string, unknown>).cursors;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return out;
	}
	for (const [groupId, value] of Object.entries(
		raw as Record<string, unknown>,
	)) {
		if (typeof value === "string" && value.length > 0) {
			out[groupId] = value;
		}
	}
	return out;
}

// At most eight failed, distinct 100-message windows per listed group. A
// successful reread removes its anchor. This bounds work and state even when
// each successive burst has a different first new message.
const MAX_RECENT_LIKE_REREADS = 8;
type RecentLikeRereads = Record<string, string[]>;

function decodeRecentLikeRereads(priorState: unknown): RecentLikeRereads {
	const raw = (
		priorState as { recent_like_rereads?: unknown } | null | undefined
	)?.recent_like_rereads;
	const out: RecentLikeRereads = Object.create(null);
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
	for (const [groupId, value] of Object.entries(raw)) {
		if (!Array.isArray(value)) continue;
		const anchors = [
			...new Set(
				value.filter(
					(id): id is string => typeof id === "string" && id.length > 0,
				),
			),
		].slice(0, MAX_RECENT_LIKE_REREADS);
		if (anchors.length > 0) out[groupId] = anchors;
	}
	return out;
}

/** A group whose older messages are still to be read, wholly or in part. */
export interface HistoryLeft {
	/** Go on with the messages before this one; absent: from the newest. */
	before_id?: string;
	/** A full refresh began this read: also send stored messages that differ. */
	changed?: true;
	/**
	 * Also send the messages that are remembered as sent. An older version
	 * remembered messages that a later start date had held back, so its list
	 * cannot be trusted.
	 */
	send_again?: true;
}

/** Decode `state.group_messages.history_left`; any other shape is empty. */
export function decodeHistoryLeft(
	priorState: unknown,
): Record<string, HistoryLeft> {
	const raw = (priorState as { history_left?: unknown } | null | undefined)
		?.history_left;
	const out: Record<string, HistoryLeft> = {};
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return out;
	}
	for (const [groupId, value] of Object.entries(raw)) {
		const left = value as Partial<Record<keyof HistoryLeft, unknown>> | null;
		out[groupId] = {
			...(typeof left?.before_id === "string"
				? { before_id: left.before_id }
				: {}),
			...(left?.changed === true ? { changed: true } : {}),
			...(left?.send_again === true ? { send_again: true } : {}),
		};
	}
	return out;
}

/** Decode `state.direct_chat_messages.next_chat_id`; any other shape is none. */
function decodeNextChatId(priorState: unknown): string | undefined {
	const id = (priorState as { next_chat_id?: unknown } | null | undefined)
		?.next_chat_id;
	return typeof id === "string" ? id : undefined;
}

/** Every group's older messages are due again, from the newest one back. */
function allHistoryLeft(
	groupIds: Iterable<string>,
	prior: Record<string, HistoryLeft>,
	sendAgain: boolean,
): Record<string, HistoryLeft> {
	return Object.fromEntries(
		[...groupIds].map((groupId) => [
			groupId,
			{
				...withoutPlace(prior[groupId]),
				...(sendAgain ? { send_again: true } : {}),
			},
		]),
	);
}

/**
 * Which picture or file each attachment was saved as: attachment record id to
 * blob id, or `null` when nothing was saved. A re-read message is rebuilt from
 * this, so its pictures are neither downloaded again nor lost. `next` holds
 * only what this run read, which keeps the state as small as the re-read.
 */
export interface SavedAttachments {
	next: Record<string, string | null>;
	prior: Record<string, string | null>;
}

/** Decode `state.group_messages.saved_attachments`; any other shape is empty. */
export function openSavedAttachments(priorState?: unknown): SavedAttachments {
	const raw = (priorState as { saved_attachments?: unknown } | null | undefined)
		?.saved_attachments;
	const entries =
		raw && typeof raw === "object" && !Array.isArray(raw)
			? Object.entries(raw).filter(
					([, blobId]) => blobId === null || typeof blobId === "string",
				)
			: [];
	return { next: {}, prior: Object.fromEntries(entries) };
}

/** The savable attachments of one message record, with their record ids. */
function savableAttachments(
	record: RecordData,
): { attachment: NormalizedAttachment; id: string }[] {
	return (record.attachments as NormalizedAttachment[])
		.map((attachment, index) => ({
			attachment,
			id: attachmentRecordId(String(record.id), index, attachment.url),
		}))
		.filter(({ attachment }) => isSavable(attachment));
}

/**
 * Build one message record and send its file rows. `keepStored` says to leave
 * the stored message as it is: it may be stored with a picture that GroupMe does
 * not give now, and sending the message without it would erase it.
 */
async function recordWithFiles(
	build: (add: AttachmentRecordEmitter) => Promise<RecordData>,
	isStored: boolean,
	emitAttachmentRecord: AttachmentRecordEmitter | undefined,
	place?: MessagePlace,
): Promise<{ record: RecordData; keepStored: boolean }> {
	const files: RecordData[] = [];
	const record = await build((file) => {
		files.push(file);
		return Promise.resolve();
	});
	const keepStored =
		isStored && files.some((f) => f.hydration_status !== "hydrated");
	for (const file of files) {
		await emitAttachmentRecord?.(
			file,
			place,
			keepStored && file.hydration_status !== "hydrated",
		);
	}
	return { record, keepStored };
}

/**
 * What a page read does with messages that are remembered as sent:
 * - `changed`: send them when they differ;
 * - `missing`: pass over them, so their pictures are not downloaded again;
 * - `again`: send them once more.
 */
type StoredMessages = "again" | "changed" | "missing";

/** Emit the in-scope group messages of one page through the fingerprint
 *  cursor. Shared by both the forward (`after_id`) and backward (`before_id`)
 *  walks; `edge` is what the page was asked for. */
async function emitInScopeGroupMessages(
	messages: readonly GroupMeMessage[],
	groupId: string,
	edge: { after_id: string } | { before_id: string | undefined },
	stored: StoredMessages,
	cursor: ReturnType<typeof openFingerprintCursor>,
	uploader: BlobUploader | undefined,
	emitAttachmentRecord: AttachmentRecordEmitter | undefined,
	emitRecord: (stream: string, data: RecordData) => Promise<void>,
	sinceEpochSeconds: number | null,
	saved: SavedAttachments,
): Promise<void> {
	for (const [index, msg] of messages.entries()) {
		if (sinceEpochSeconds !== null && msg.created_at < sinceEpochSeconds) {
			continue;
		}
		const isStored = cursor.priorFingerprint(msg.id) !== undefined;
		if (isStored && stored === "missing") {
			continue;
		}
		const neighbour = messages[index - 1]?.id;
		const place: MessagePlace = {
			created_at: msg.created_at,
			group_id: groupId,
			message_id: msg.id,
			...("after_id" in edge
				? { after_id: neighbour ?? edge.after_id }
				: beforeMessage(neighbour ?? edge.before_id)),
		};
		const { record, keepStored } = await recordWithFiles(
			(add) => toGroupMessageRecord(msg, groupId, uploader, add),
			isStored,
			emitAttachmentRecord,
			place,
		);
		for (const { attachment, id } of savableAttachments(record)) {
			const before = saved.prior[id];
			if (!keepStored) saved.next[id] = attachment.blob_id ?? null;
			else if (before !== undefined) saved.next[id] = before;
		}
		if (keepStored) {
			continue;
		}
		if (cursor.shouldEmit(record) || (isStored && stored === "again")) {
			await emitRecord("group_messages", record);
		}
	}
}

/** The page of messages before this one, or the newest page without one. */
function beforeMessage(id: string | undefined): { before_id?: string } {
	return id === undefined ? {} : { before_id: id };
}

type RecentLikeRereadResult = number | "retry" | "failed" | "unavailable";

/**
 * Read the 100 messages before the new ones once more and emit those that
 * changed. The forward walk never sees a stored message again, but people
 * like a message after it was posted. One page per group and run; a like on an
 * older message needs a full refresh. Returns the number of messages read.
 *
 * The new messages are already read by then, so a page that fails is only
 * reported: the run goes on, keeping a bounded debt for a temporary read
 * failure with a fixed anchor. A reread of the newest page without an anchor
 * is covered by the next ordinary window.
 */
async function rereadRecentGroupMessages(
	token: string,
	groupId: string,
	firstNewMessageId: string | undefined,
	cursor: ReturnType<typeof openFingerprintCursor>,
	progressWithSignals: ProgressFn,
	emitRecord: (stream: string, data: RecordData) => Promise<void>,
	sinceEpochSeconds: number | null,
	saved: SavedAttachments,
	includeUnseen: boolean,
	uploader: BlobUploader | undefined,
	emitAttachmentRecord: AttachmentRecordEmitter | undefined,
	seen: Set<string>,
): Promise<RecentLikeRereadResult> {
	let resp: GroupMessagesResponse;
	try {
		resp = await fetchMessagesPage(token, groupId, {
			limit: PAGE_SIZE,
			...(firstNewMessageId ? { before_id: firstNewMessageId } : {}),
		});
	} catch (error) {
		connectorDiagnostic("groupme", "reread_failed", {
			group_id: groupId,
			message: error instanceof Error ? error.message : String(error),
		});
		await progressWithSignals(
			"Could not check one group's recent messages for new likes",
			{ stream: "group_messages", phase: "reread_failed" },
		);
		// Which of these belong to this group is not known, so keep them all.
		saved.next = { ...saved.prior, ...saved.next };
		// The governor already exhausted its normal retry budget. Record debt
		// only, never retry this request again here. It wraps terminal 429s
		// explicitly, and protocol RetryExhaustedError carries the response
		// or a fetch transport exception.
		if (error instanceof ConnectorRateLimitedError) return "retry";
		// A malformed successful response is also an uncompleted read.
		// Keep the existing debt; do not make an extra request here.
		if (error instanceof SyntaxError) return "retry";
		// A generic not-found response proves no reason or replacement anchor.
		// Distinguish it solely to report an unavailable previously owed read.
		if (error instanceof GroupMeHttpError && error.status === 404)
			return "unavailable";
		const cause =
			error instanceof RetryExhaustedError ? error.originalCause : undefined;
		if (cause instanceof TypeError) return "retry";
		return cause &&
			typeof cause === "object" &&
			"status" in cause &&
			typeof cause.status === "number" &&
			(cause.status === 408 ||
				cause.status === 429 ||
				(cause.status >= 500 && cause.status < 600))
			? "retry"
			: "failed";
	}
	const { inScope } = applySinceBoundToPage(
		resp.messages || [],
		sinceEpochSeconds,
	);
	// A message can appear behind the forward cursor after the history walk
	// finished. Recover unseen rows in this observed window using the same
	// attachment-aware emitter; an active history walk owns those rows instead.
	if (includeUnseen) {
		await emitInScopeGroupMessages(
			resp.messages || [],
			groupId,
			{ before_id: firstNewMessageId },
			"missing",
			cursor,
			uploader,
			emitAttachmentRecord,
			emitRecord,
			sinceEpochSeconds,
			saved,
		);
	}
	for (const msg of inScope) {
		if (seen.has(msg.id)) continue;
		seen.add(msg.id);
		if (cursor.priorFingerprint(msg.id) === undefined) {
			// Never sent: the read of older messages sends it, with its pictures.
			continue;
		}
		const record = await toGroupMessageRecord(
			msg,
			groupId,
			undefined,
			undefined,
		);
		const attachments = savableAttachments(record);
		if (attachments.some(({ id }) => saved.prior[id] === undefined)) {
			// Stored before saved pictures were remembered. Sending the message
			// without its blob id would erase the stored one, so leave it.
			continue;
		}
		for (const { attachment, id } of attachments) {
			const blobId = saved.prior[id] ?? null;
			saved.next[id] = blobId;
			if (blobId !== null) {
				attachment.blob_id = blobId;
			}
		}
		// Without its list of likes, the record would blank the stored count.
		if (Array.isArray(msg.favorited_by) && cursor.shouldEmit(record)) {
			await emitRecord("group_messages", record);
		}
	}
	return inScope.length;
}

/**
 * Whether a page is genuinely ascending by `created_at` (non-decreasing,
 * ties allowed) — the ordering contract GroupMe's docs state for an
 * `after_id`-paginated response. Checked per page, not assumed, mirroring
 * `isDescendingByCreatedAt`'s existing verify-don't-trust discipline for the
 * backward endpoint's documented order.
 */
function isAscendingByCreatedAt(messages: readonly GroupMeMessage[]): boolean {
	for (let i = 1; i < messages.length; i += 1) {
		const prev = messages[i - 1];
		const curr = messages[i];
		if (prev && curr && curr.created_at < prev.created_at) {
			return false;
		}
	}
	return true;
}

/**
 * A page failure another sync can pass: the network, a timeout, a rate
 * limit, or GroupMe's own server error, after the governor's retries. Any
 * other failure (a refused request, an answer that cannot be read) fails
 * the pass as before, so it is not retried silently forever.
 */
function isTransientPageFailure(error: unknown): boolean {
	if (
		error instanceof ConnectorRateLimitedError ||
		error instanceof RetryExhaustedError ||
		error instanceof TypeError
	) {
		return true;
	}
	return (
		error instanceof GroupMeHttpError &&
		(error.status === 408 || error.status === 429 || error.status >= 500)
	);
}

/** GroupMe no longer knows this one chat: it was deleted, or its person is gone. */
function isGoneChat(error: unknown): boolean {
	return error instanceof GroupMeHttpError && error.status === 404;
}

/**
 * Forward-resumes one group's message walk from a durable `after_id` cursor
 * using GroupMe's documented forward-continuation pagination — see
 * `GroupMessageCursors`'s doc comment for why this replaces a backward
 * anchor search. Pages strictly forward (oldest-of-the-new-messages first)
 * until a page shorter than `PAGE_SIZE` proves the natural end: no
 * page-count ceiling exists anywhere in this loop — the ONLY other exit is
 * `NonProgressError`, thrown if a page's own trailing cursor fails to
 * strictly advance past every cursor value already used this walk (a
 * provider bug, a stuck `after_id`, or a duplicate/repeated page). That
 * failure propagates to `runCollectionPass`'s existing catch and becomes an
 * ordinary `failed: true` outcome — STATE and the coverage claim are
 * withheld exactly as they are for any other fetch/parse failure.
 */
async function collectGroupMessagesForwardFromCursor(
	token: string,
	group: GroupMeGroup,
	startAfterId: string,
	cursor: ReturnType<typeof openFingerprintCursor>,
	uploader: BlobUploader | undefined,
	emitAttachmentRecord: AttachmentRecordEmitter | undefined,
	progressWithSignals: ProgressFn,
	emitRecord: (stream: string, data: RecordData) => Promise<void>,
	sinceEpochSeconds: number | null,
	saved: SavedAttachments,
	stopAt: number = Number.POSITIVE_INFINITY,
): Promise<PerConversationWalkResult> {
	let afterId = startAfterId;
	let totalSeen = 0;
	let newestMessageId: string | undefined;
	let firstNewMessageId: string | undefined;
	let isFirstFetch = true;
	const usedCursors = new Set<string>([startAfterId]);

	while (Date.now() < stopAt) {
		await progressWithSignals("Fetching group messages", {
			stream: "group_messages",
			phase: "fetch",
			after_id: afterId,
			total_seen: totalSeen,
		});

		let resp: GroupMessagesResponse;
		try {
			resp = await fetchMessagesPage(token, group.id, {
				limit: PAGE_SIZE,
				after_id: afterId,
			});
		} catch (error) {
			// Only the FIRST fetch of a resumed walk gets the invalid-cursor
			// fallback treatment — see InvalidResumeCursorError's doc comment. A
			// mid-walk failure (any fetch after the first) is an ordinary
			// transient error and propagates normally.
			//
			// The fallback trigger is INTENTIONALLY narrow: only a structured
			// GroupMeHttpError with status 400 or 404 — the closest thing
			// GroupMe's docs gesture at for "this identifier doesn't resolve"
			// (see EmptyPageResponse's doc comment on the docs' silence for
			// after_id specifically). This must NEVER match 401/403 (a separate,
			// unstructured "groupme_auth_failed" Error — auth failures propagate
			// untouched, the whole run is dead, not just this cursor), and must
			// NEVER match 429/5xx (a transient provider condition, not evidence
			// the cursor itself is invalid) — matching those would silently
			// convert a temporary blip into an expensive, unsignaled full
			// backward rescan with no retry and no operator-visible failure. A
			// prior revision matched on `error.message.startsWith("groupme_http_")`,
			// which is true for every status alike; this is the fix for that P1.
			if (
				isFirstFetch &&
				error instanceof GroupMeHttpError &&
				(error.status === 400 || error.status === 404)
			) {
				throw new InvalidResumeCursorError(group.id, afterId, error);
			}
			if (isAuthFailure(error) || !isTransientPageFailure(error)) {
				throw error;
			}
			// A page that fails stops this group here, like a page of older
			// messages: what was read stays read, the saved cursor is the last
			// page really read, and the next sync goes on from there instead of
			// reading the whole list of new messages again.
			return {
				totalSeen,
				newestMessageId,
				firstNewMessageId,
				unprovenBoundary: false,
				finished: false,
				error,
			};
		}
		isFirstFetch = false;

		const messages = resp.messages || [];
		if (!messages.length) {
			// NOT checked against the provider count here, unlike the backward
			// walk. This is a forward resume from a cursor, so `count` describes
			// the group's WHOLE history while this page describes only what is
			// NEW since that cursor. `count > 0` with an empty page is the normal,
			// coherent shape of an up-to-date incremental walk — applying the
			// backward walk's predicate here would flag every healthy incremental
			// run as unproven.
			return {
				totalSeen,
				newestMessageId,
				firstNewMessageId,
				unprovenBoundary: false,
				finished: true,
			};
		}
		if (!isAscendingByCreatedAt(messages)) {
			// The provider violated its own documented ordering contract for this
			// response — nothing about this page's cursor can be trusted to
			// safely resume from. Fail loudly rather than silently accept a page
			// that might have skipped or reordered messages.
			throw new NonProgressError(group.id, "forward", afterId);
		}

		totalSeen += messages.length;
		await progressWithSignals("Fetched group messages page", {
			stream: "group_messages",
			phase: "page",
			item_count: messages.length,
			total_seen: totalSeen,
		});

		await emitInScopeGroupMessages(
			messages,
			group.id,
			{ after_id: afterId },
			"changed",
			cursor,
			uploader,
			emitAttachmentRecord,
			emitRecord,
			sinceEpochSeconds,
			saved,
		);
		firstNewMessageId ??= messages[0]?.id;
		newestMessageId = messages.at(-1)?.id ?? newestMessageId;

		if (messages.length < PAGE_SIZE) {
			return {
				totalSeen,
				newestMessageId,
				firstNewMessageId,
				unprovenBoundary: false,
				finished: true,
			};
		}

		const nextAfterId = messages.at(-1)?.id;
		if (!nextAfterId || usedCursors.has(nextAfterId)) {
			throw new NonProgressError(group.id, "forward", afterId);
		}
		usedCursors.add(nextAfterId);
		afterId = nextAfterId;
	}
	// The hour for new messages ran out. The caller saves the cursor of the
	// last page read and says more are still to be read.
	return {
		totalSeen,
		newestMessageId,
		firstNewMessageId,
		unprovenBoundary: false,
		finished: false,
	};
}

/**
 * Whether a backward group-messages page ends the walk at its natural end:
 * every message was out of the declared `since` scope, a `since`-scoped
 * page excluded at least one row, or the page came back shorter than
 * `PAGE_SIZE`. Extracted purely to keep
 * `collectGroupMessagesBackwardToNaturalEnd`'s cognitive complexity within
 * the lint ceiling — no behavior change from inlining it.
 */
function backwardPageReachedNaturalEnd(
	messages: readonly GroupMeMessage[],
	inScope: readonly GroupMeMessage[],
	pageFullyOutOfScope: boolean,
	sinceEpochSeconds: number | null,
): boolean {
	if (pageFullyOutOfScope) {
		return true;
	}
	if (sinceEpochSeconds !== null && inScope.length < messages.length) {
		return true;
	}
	return messages.length < PAGE_SIZE;
}

/**
 * Backward-walks one group's ENTIRE message history via `before_id`, to the
 * natural end — used for a cold start (no persisted cursor) or an explicit
 * `full_refresh` run. It goes on from `walk.left` and notes every finished page
 * there, so what was read stays read when a later page fails or `mayGoOn` says
 * that the time is up. No page-count ceiling: the only exits are the natural
 * short/empty-page boundary or `NonProgressError` on a page that fails the
 * documented-descending check or whose trailing cursor repeats one already
 * used this walk. `applySinceBoundToPage` still layers an independent,
 * caller-declared `since` bound on top (an owner-narrowed collection
 * window — unrelated to this walk's own cursor bookkeeping); a page that
 * has since-excluded at least one row, verified genuinely descending, ends
 * the walk early since everything after it is out of the declared scope.
 */
async function collectGroupMessagesBackwardToNaturalEnd(
	token: string,
	group: GroupMeGroup,
	walk: GroupHistoryWalk,
	stored: StoredMessages,
	mayGoOn: () => boolean,
	cursor: ReturnType<typeof openFingerprintCursor>,
	uploader: BlobUploader | undefined,
	emitAttachmentRecord: AttachmentRecordEmitter | undefined,
	progressWithSignals: ProgressFn,
	emitRecord: (stream: string, data: RecordData) => Promise<void>,
	sinceEpochSeconds: number | null,
	saved: SavedAttachments,
): Promise<void> {
	const usedCursors = new Set<string>();

	while (mayGoOn()) {
		const beforeId = walk.left.before_id;
		await progressWithSignals("Fetching group messages", {
			stream: "group_messages",
			phase: "fetch",
			...beforeMessage(beforeId),
			total_seen: walk.totalSeen,
		});

		const resp = await fetchMessagesPage(token, group.id, {
			limit: PAGE_SIZE,
			...beforeMessage(beforeId),
		});

		const messages = resp.messages || [];
		if (!messages.length) {
			// An empty page ends the walk either way — there is no cursor to
			// continue from. What differs is whether that ending PROVES the group
			// was fully walked. An empty page served against a non-zero lifetime
			// total proves nothing (see `pageEndedShortOfProviderCount`), so the
			// boundary is reported as unproven instead of silently passing for
			// complete.
			walk.unprovenBoundary = pageEndedShortOfProviderCount(resp);
			walk.finished = true;
			return;
		}

		// GroupMe's docs guarantee GET /groups/:id/messages with `before_id` is
		// created_at-descending. A page that violates this is not safe to
		// continue from: the trailing `before_id` (`messages.at(-1)`) is only
		// guaranteed to be "the oldest on this page" if the page is genuinely
		// ordered — on a non-descending page that id could sit anywhere in
		// time, and paginating from it could silently skip or re-walk
		// messages. Fail loudly (caught by runCollectionPass, becomes an
		// ordinary `failed: true`) rather than trust an unverified cursor.
		// Checked BEFORE emitting so a page this connector cannot trust never
		// contributes to considered/emitted counts under a false "in scope"
		// read of its own now-unreliable ordering.
		if (!isDescendingByCreatedAt(messages)) {
			throw new NonProgressError(group.id, "backward", beforeId ?? "(start)");
		}

		const { inScope, pageFullyOutOfScope } = applySinceBoundToPage(
			messages,
			sinceEpochSeconds,
		);
		walk.totalSeen += inScope.length;
		await progressWithSignals("Fetched group messages page", {
			stream: "group_messages",
			phase: "page",
			item_count: inScope.length,
			total_seen: walk.totalSeen,
		});

		await emitInScopeGroupMessages(
			messages,
			group.id,
			{ before_id: beforeId },
			stored,
			cursor,
			uploader,
			emitAttachmentRecord,
			emitRecord,
			sinceEpochSeconds,
			saved,
		);
		if (beforeId === undefined) {
			walk.newestMessageId = messages[0]?.id;
		}

		if (
			backwardPageReachedNaturalEnd(
				messages,
				inScope,
				pageFullyOutOfScope,
				sinceEpochSeconds,
			)
		) {
			// A natural end reached on a page that DID serve messages: the
			// provider gave content right up to the boundary, so the boundary is
			// proven in the ordinary way.
			walk.finished = true;
			return;
		}

		const nextBeforeId = messages.at(-1)?.id;
		if (!nextBeforeId || usedCursors.has(nextBeforeId)) {
			throw new NonProgressError(group.id, "backward", beforeId ?? "(start)");
		}
		usedCursors.add(nextBeforeId);
		walk.left.before_id = nextBeforeId;
	}
}

/** The read of one group's older messages, kept up to date page by page. */
interface GroupHistoryWalk {
	finished: boolean;
	left: HistoryLeft;
	/** Set once the newest page was read: the next run's position. */
	newestMessageId?: string | undefined;
	totalSeen: number;
	unprovenBoundary: boolean;
}

/**
 * Whether a stream's collection pass reached its own clean end (`failed:
 * false`) or was cut short by a fetch/parse failure it never recovered from.
 * `considered` is the raw enumerated-boundary count, measured at each
 * fetch's response — independent of how many records `emitRecord` actually
 * received, so a run that filtered/suppressed everything still proves the
 * boundary it walked. The caller (`collect()`) uses `failed` to gate both
 * the STATE checkpoint and the DETAIL_COVERAGE proof: a failed pass must
 * commit neither, since it never fully walked the boundary it would be
 * claiming.
 */
export interface CollectionOutcome {
	considered: number;
	failed: boolean;
}

/**
 * Per-run honest coverage accounting for the `attachments` detail stream
 * (manifest `coverage_strategy: "parent_detail_accounting"` — see
 * evidence/coherence.ts's `strategyBoundsWindowRatherThanCounting`, which
 * deliberately excludes this strategy: it owes a per-item accounting, not a
 * bounded window, so `covered` must actually satisfy `considered`).
 *
 * Every attachment `normalizeOneAttachment` attempts to hydrate (an
 * image/file attachment with a URL) lands in `requiredKeys` — the
 * denominator — the moment its record reaches `emitAttachmentRecord`.
 * `hydrationStatus` then places it in exactly one outcome bucket:
 *   - `hydrated` -> `hydratedKeys` (the numerator: blob bytes actually
 *     committed to storage).
 *   - `unavailable` -> `unavailableKeys`: another try cannot save it (see
 *     `AttachmentUnavailableReason`). Metadata stays retained.
 *   - `failed` -> `failedKeys`: another run may still acquire the bytes.
 *   - `deferred` -> no other bucket: this runtime cannot save files.
 *
 * The runtime does not save a parent's position while a required key is
 * neither hydrated nor noted as a gap. So a file that can never be saved is
 * counted but not required: one deleted picture must not make every sync read
 * the whole history again. A `failed` file of a group message is noted as a gap
 * and tried again by itself (`retryFailedFiles`). Direct messages are all read
 * at every sync, so their `failed` files need no gap.
 */
export interface AttachmentDetailCoverage {
	failedKeys: string[];
	hydratedKeys: string[];
	requiredKeys: string[];
	unavailableKeys: string[];
}

type AttachmentParentStream = "direct_chat_messages" | "group_messages";

/** Fresh, empty accumulator for one run's attachments detail pass. */
export function makeAttachmentDetailCoverage(): AttachmentDetailCoverage {
	return {
		failedKeys: [],
		hydratedKeys: [],
		requiredKeys: [],
		unavailableKeys: [],
	};
}

interface AttachmentRecordEmitterDeps {
	attachmentCursor: ReturnType<typeof openFingerprintCursor>;
	coverageByParent: Record<AttachmentParentStream, AttachmentDetailCoverage>;
	emitRecord: CollectContext["emitRecord"];
	/** Called when an attachment had no upload attempted (hydration `deferred`). */
	reportBlobUploadGap: () => Promise<void>;
	/** Notes a file of a group message that a later run must try again. */
	reportFailedFile: (recordKey: string, place: MessagePlace) => Promise<void>;
}

function createAttachmentRecordEmitter(
	deps: AttachmentRecordEmitterDeps,
): AttachmentRecordEmitter {
	return async (data, place, keepSent): Promise<void> => {
		const parent = data.message_stream as AttachmentParentStream;
		recordAttachmentCoverage(deps.coverageByParent[parent], data);
		if (data.hydration_status === "failed" && place) {
			await deps.reportFailedFile(String(data.id), place);
		}
		if (data.hydration_status === "deferred") {
			await deps.reportBlobUploadGap();
		}
		const sent =
			keepSent &&
			deps.attachmentCursor.priorFingerprint(String(data.id)) !== undefined;
		if (!sent && deps.attachmentCursor.shouldEmit(data)) {
			await deps.emitRecord("attachments", data);
		}
	};
}

/**
 * Whether one requested attachment parent completed its own enumeration.
 * Coverage is emitted independently per parent, so a failed group-message
 * boundary does not erase a proven direct-message boundary (or vice versa).
 * An unrequested parent contributes no report. Extracted from `collect()` to
 * keep that function's cognitive complexity within the lint ceiling.
 */
function attachmentParentCompleted(
	requested: CollectContext["requested"],
	parent: AttachmentParentStream,
	outcome: CollectionOutcome | undefined,
): boolean {
	return requested.has(parent) && outcome?.failed === false;
}

/**
 * Record one attachment record reaching the `attachments` stream into the
 * coverage accumulator, keyed by its own `hydration_status`. Pure: mutates
 * the passed accumulator. `data.id`/`data.hydration_status` are read
 * defensively (RecordData is an index-signature type) since this runs on
 * the same record shape `emitRecord` will independently (re-)validate —
 * this accumulator must never assume the runtime accepted the record.
 */
export function recordAttachmentCoverage(
	coverage: AttachmentDetailCoverage,
	data: RecordData,
): void {
	const key = typeof data.id === "string" ? data.id : String(data.id ?? "");
	coverage.requiredKeys.push(key);
	if (data.hydration_status === "hydrated") {
		coverage.hydratedKeys.push(key);
	} else if (data.hydration_status === "unavailable") {
		coverage.unavailableKeys.push(key);
	} else if (data.hydration_status === "failed") {
		coverage.failedKeys.push(key);
	}
}

/**
 * Build one parent-bound attachment coverage report. Group and direct-message
 * cursors advance independently, so a shortfall must withhold only the parent
 * whose message walk produced the missing attachment.
 */
export function buildAttachmentDetailCoverageMessage(
	coverage: AttachmentDetailCoverage,
	stateStream: AttachmentParentStream,
): DetailCoverageMessage {
	// A message can be read twice in one run, so count each file once.
	const all = new Set(coverage.requiredKeys);
	const hydrated = new Set(coverage.hydratedKeys);
	const notHydrated = (keys: readonly string[]) =>
		new Set(keys.filter((key) => !hydrated.has(key)));
	const unavailable = notHydrated(coverage.unavailableKeys);
	const failed = notHydrated(coverage.failedKeys);
	const isGroup = stateStream === "group_messages";
	const isRequired = (key: string) =>
		!unavailable.has(key) && (isGroup || !failed.has(key));
	return buildDetailCoverageMessage({
		stream: "attachments",
		stateStream,
		requiredKeys: [...all].filter(isRequired),
		hydratedKeys: [...hydrated],
		gapKeys: isGroup ? [...failed] : [],
		considered: all.size,
		covered: hydrated.size + unavailable.size,
	});
}

async function emitAttachmentCoverageByParent(
	requested: CollectContext["requested"],
	coverageByParent: Record<AttachmentParentStream, AttachmentDetailCoverage>,
	outcomes: Record<AttachmentParentStream, CollectionOutcome | undefined>,
	emit: CollectContext["emit"],
): Promise<void> {
	if (
		attachmentParentCompleted(
			requested,
			"group_messages",
			outcomes.group_messages,
		)
	) {
		await emit(
			buildAttachmentDetailCoverageMessage(
				coverageByParent.group_messages,
				"group_messages",
			),
		);
	}
	if (
		attachmentParentCompleted(
			requested,
			"direct_chat_messages",
			outcomes.direct_chat_messages,
		)
	) {
		await emit(
			buildAttachmentDetailCoverageMessage(
				coverageByParent.direct_chat_messages,
				"direct_chat_messages",
			),
		);
	}
}

/**
 * Shared try/catch/outcome wrapper for a stream's top-level collection pass.
 * `body` runs the real fetch-and-emit work and returns the raw enumerated
 * "considered" count on a clean pass. Every GroupMe stream needs the exact
 * same shape here: auth failures propagate untouched (the whole run is dead,
 * not just this stream), any other error — including `NonProgressError` from
 * a walk that couldn't prove it made progress — is logged via
 * `progressWithSignals` and converted to `{ considered: 0, failed: true }`
 * rather than left to throw. There is no page-cap-truncation outcome
 * anymore: every walk in this connector either reaches its provider-defined
 * natural end or throws (see `NonProgressError`'s doc comment for why an
 * arbitrary page ceiling was removed entirely rather than kept as a
 * "truncated but not failed" outcome).
 */
async function runCollectionPass(
	stream: string,
	errorLabel: string,
	progressWithSignals: ProgressFn,
	body: () => Promise<{ considered: number }>,
	reportStreamFailure?: CollectContext["reportStreamFailure"],
): Promise<CollectionOutcome> {
	try {
		const { considered } = await body();
		return { considered, failed: false };
	} catch (error) {
		if (isAuthFailure(error)) {
			throw error;
		}
		connectorDiagnostic("groupme", "stream_fetch_error", {
			stream,
			label: errorLabel,
			error: error instanceof Error ? error.message : String(error),
		});
		await progressWithSignals(
			`Could not fetch GroupMe ${errorLabel}; will retry`,
			{
				stream,
				phase: "error",
			},
		);
		await reportStreamFailure?.(
			stream,
			`Error fetching ${errorLabel}: ${error instanceof Error ? error.message : String(error)}`,
			{ retryable: true },
		);
		return { considered: 0, failed: true };
	}
}

/** The token or the access is refused: the whole run is dead, not one page. */
function isAuthFailure(error: unknown): boolean {
	return error instanceof Error && error.message === "groupme_auth_failed";
}

export async function collectGroups(
	token: string,
	cursor: ReturnType<typeof openFingerprintCursor>,
	progressWithSignals: ProgressFn,
	emitRecord: (stream: string, data: RecordData) => Promise<void>,
	reportStreamFailure?: CollectContext["reportStreamFailure"],
): Promise<CollectionOutcome> {
	await progressWithSignals("Fetching GroupMe groups", {
		stream: "groups",
		phase: "start",
	});
	return await runCollectionPass(
		"groups",
		"groups",
		progressWithSignals,
		async () => {
			const { items: groups } = await fetchPaginatedList<GroupMeGroup>(
				token,
				"/groups",
				"groups",
				progressWithSignals,
			);

			for (const group of groups) {
				const record = toGroupRecord(group);
				if (cursor.shouldEmit(record)) {
					await emitRecord("groups", record);
				}
			}
			return { considered: groups.length };
		},
		reportStreamFailure,
	);
}

export async function collectDirectChats(
	token: string,
	cursor: ReturnType<typeof openFingerprintCursor>,
	progressWithSignals: ProgressFn,
	emitRecord: (stream: string, data: RecordData) => Promise<void>,
	reportStreamFailure?: CollectContext["reportStreamFailure"],
): Promise<CollectionOutcome> {
	await progressWithSignals("Fetching GroupMe direct chats", {
		stream: "direct_messages",
		phase: "start",
	});
	return await runCollectionPass(
		"direct_messages",
		"direct chats",
		progressWithSignals,
		async () => {
			const { items: chats } = await fetchPaginatedList<GroupMeDirectChat>(
				token,
				"/chats",
				"direct_messages",
				progressWithSignals,
				directChatIdentity,
			);

			for (const chat of chats) {
				const record = toDirectChatRecord(chat);
				if (cursor.shouldEmit(record)) {
					await emitRecord("direct_messages", record);
				}
			}
			return { considered: chats.length };
		},
		reportStreamFailure,
	);
}

interface DirectMessagesResponse {
	count: number;
	direct_messages: GroupMeMessage[];
}

/**
 * Walks one chat's message pages backward to the natural end, or to where
 * the time runs out or a page fails. Returns the raw item count enumerated
 * across pages (the "considered" contribution for this chat) — never aliased
 * to the emitted count, since a page a caller filtered/suppressed was still
 * genuinely observed. A stopped walk returns where it goes on (`left`), so
 * a mid-chat stop cannot be mistaken for "this chat has no more messages"
 * and the next sync does not read the whole chat again.
 *
 * Deliberately does NOT early-stop on a `since` boundary, and deliberately
 * does NOT attempt a forward incremental walk, the way `group_messages`
 * does with `after_id`. GroupMe's official docs make an explicit ordering +
 * pagination-adjacency contract for the GROUP messages endpoint
 * (`GET /groups/:id/messages`), but document no equivalent guarantee for
 * this DIRECT-message endpoint (`GET /direct_messages`). Absent that
 * authority, out-of-scope rows are filtered from counting/emission (so
 * `considered`/`covered` stay honest for a declared scope) and a finished
 * walk is an honest full scan, not a pretend incremental walk. The one
 * resume this walk does make is the same backward `before_id` place the
 * older messages of a group already save: stopping there and going on from
 * there divides a very long chat over several syncs without claiming the
 * scan was incremental, and a resumed sync reads the newest page first and
 * makes no coverage claim until a later full scan proves the whole chat.
 *
 * No page-count ceiling: matching `group_messages`' discipline, the exits
 * are the natural short/empty page, the time limit, a page failure that leaves
 * the place saved, and `NonProgressError`, thrown when a page's own
 * trailing cursor fails to advance or repeats one already used this walk —
 * a real anomaly that must fail the pass loudly (caught by
 * `runCollectionPass`, converted to `failed: true`) rather than loop
 * forever or silently under-report a truncated scan as complete.
 */
async function collectDirectChatMessagesForChat(
	token: string,
	chat: GroupMeDirectChat,
	cursor: ReturnType<typeof openFingerprintCursor>,
	uploader: BlobUploader | undefined,
	emitAttachmentRecord: AttachmentRecordEmitter | undefined,
	progressWithSignals: ProgressFn,
	emitRecord: (stream: string, data: RecordData) => Promise<void>,
	sinceEpochSeconds: number | null = null,
	left: HistoryLeft | undefined = undefined,
	stopAt: number = Number.POSITIVE_INFINITY,
): Promise<
	PerConversationWalkResult & { left?: HistoryLeft; unaccounted?: number }
> {
	let beforeId = left?.before_id;
	const resumed = beforeId !== undefined;
	let totalSeen = 0;
	// Provider `count` covers all history, including rows outside the requested time window.
	const providerMessageIds = new Set<string>();
	const usedCursors = new Set<string>();
	const otherUserId = chat.other_user?.id;
	const chatId = directChatIdentity(chat);
	if (!otherUserId) {
		throw new Error(`groupme_direct_chat_missing_other_user: ${chatId}`);
	}

	const emitPage = async (messages: GroupMeMessage[]): Promise<number> => {
		// In-scope-only accounting, same as the group_messages backward walk: a
		// page spanning the boundary must not credit its out-of-scope tail as
		// part of what was "considered". No early-stop on `pageFullyOutOfScope`
		// here — see the function doc comment: this endpoint's ordering is
		// undocumented, so the walk always continues to the natural end.
		const { inScope } = applySinceBoundToPage(messages, sinceEpochSeconds);
		// Boundary overlap does not prove that another message was served.
		for (const { id } of messages) {
			if (typeof id === "string" && id.trim().length > 0)
				providerMessageIds.add(id);
		}
		totalSeen += inScope.length;
		await progressWithSignals("Fetched direct messages page", {
			stream: "direct_chat_messages",
			phase: "page",
			item_count: inScope.length,
			total_seen: totalSeen,
		});
		for (const msg of inScope) {
			const { record, keepStored } = await recordWithFiles(
				(add) => toDirectChatMessageRecord(msg, chatId, uploader, add),
				cursor.priorFingerprint(msg.id) !== undefined,
				emitAttachmentRecord,
			);
			if (!keepStored && cursor.shouldEmit(record)) {
				await emitRecord("direct_chat_messages", record);
			}
		}
		return inScope.length;
	};

	const fetchPage = async (
		pageBeforeId: string | undefined,
	): Promise<DirectMessagesResponse> => {
		await progressWithSignals("Fetching direct messages", {
			stream: "direct_chat_messages",
			phase: "fetch",
			...(pageBeforeId ? { before_id: pageBeforeId } : {}),
			total_seen: totalSeen,
		});
		return await makeRequest<DirectMessagesResponse>(
			token,
			"/direct_messages",
			{
				other_user_id: otherUserId,
				limit: PAGE_SIZE,
				...(pageBeforeId ? { before_id: pageBeforeId } : {}),
			},
		);
	};

	const stopped = (error?: unknown) => ({
		totalSeen,
		newestMessageId: undefined,
		unprovenBoundary: false,
		finished: false,
		...(error === undefined ? {} : { error }),
		left: beforeMessage(beforeId),
	});

	if (resumed) {
		// New direct messages first, so the long read of older ones never
		// delays them. Anything between this page and where the older read
		// stopped is found by the next full scan, once the older read is
		// done; until then no coverage claim is made for this stream.
		if (Date.now() >= stopAt) {
			return stopped();
		}
		let newest: DirectMessagesResponse;
		try {
			newest = await fetchPage(undefined);
		} catch (error) {
			if (!isGoneChat(error) && !isTransientPageFailure(error)) {
				throw error;
			}
			return stopped(error);
		}
		const messages = newest.direct_messages || [];
		await emitPage(messages);
		if (messages.length < PAGE_SIZE) {
			// The whole chat fits in its newest page: nothing older is left.
			const unaccounted = Math.max(
				0,
				(Number.isSafeInteger(newest.count) ? newest.count : 0) -
					providerMessageIds.size,
			);
			return {
				totalSeen,
				newestMessageId: undefined,
				unprovenBoundary: unaccounted > 0,
				unaccounted,
				finished: true,
			};
		}
	}

	let placeIsUntried = resumed;
	while (Date.now() < stopAt) {
		let resp: DirectMessagesResponse;
		try {
			resp = await fetchPage(beforeId);
		} catch (error) {
			// GroupMe no longer knows the saved place: read the chat again from
			// its newest message instead of failing here on every sync.
			if (
				placeIsUntried &&
				error instanceof GroupMeHttpError &&
				(error.status === 400 || error.status === 404)
			) {
				placeIsUntried = false;
				beforeId = undefined;
				continue;
			}
			if (!isGoneChat(error) && !isTransientPageFailure(error)) {
				throw error;
			}
			// A page that fails stops this chat here, like a page of older
			// group messages: what was read stays read, the saved place is
			// where the next sync goes on, and the other chats still read.
			return stopped(error);
		}

		placeIsUntried = false;
		const messages = resp.direct_messages || [];
		if (!messages.length) {
			if (resumed) {
				return {
					totalSeen,
					newestMessageId: undefined,
					unprovenBoundary: false,
					finished: true,
				};
			}
			// Same short-of-total check as the group backward walk. This walk is
			// backward-to-natural-end, so the response's `count` and its served
			// page describe the same whole history, and a `count > 0` empty page
			// means this walk stopped before reaching everything the total implies.
			const unaccounted = Math.max(
				0,
				(Number.isSafeInteger(resp.count) ? resp.count : 0) -
					providerMessageIds.size,
			);
			return {
				totalSeen,
				newestMessageId: undefined,
				unaccounted,
				unprovenBoundary:
					unaccounted > 0 &&
					pageEndedShortOfProviderCount({
						count: resp.count,
						messages,
					}),
				finished: true,
			};
		}

		await emitPage(messages);

		if (messages.length < PAGE_SIZE) {
			if (resumed) {
				return {
					totalSeen,
					newestMessageId: undefined,
					unprovenBoundary: false,
					finished: true,
				};
			}
			const unaccounted = Math.max(
				0,
				(Number.isSafeInteger(resp.count) ? resp.count : 0) -
					providerMessageIds.size,
			);
			return {
				totalSeen,
				newestMessageId: undefined,
				unprovenBoundary: unaccounted > 0,
				unaccounted,
				finished: true,
			};
		}
		const nextBeforeId = messages.at(-1)?.id;
		if (!nextBeforeId || usedCursors.has(nextBeforeId)) {
			throw new NonProgressError(chatId, "backward", beforeId ?? "(start)");
		}
		usedCursors.add(nextBeforeId);
		beforeId = nextBeforeId;
	}
	// The time for direct messages ran out. The caller saves where this chat
	// goes on and says more are still to be read.
	return stopped();
}

interface DirectChatMessagesOutcome extends CollectionOutcome {
	/** Chats whose older direct messages a later sync must go on with.
	 *  Present only when some chat is left unfinished. */
	historyLeft?: Record<string, HistoryLeft>;
	/** The chat at which the time ran out: the next sync starts with it. */
	nextChatId?: string;
	/** Chats still to be read when this sync stopped. */
	unfinishedChatCount?: number;
	/** Chats that GroupMe answered with 404. `historyLeft` names them, and each
	 *  sync asks again as long as GroupMe lists them. */
	goneChatCount?: number;
	/** Chats this sync went on with from a saved place, so it made no
	 *  whole-chat coverage claim even where it finished them. */
	resumedChatCount?: number;
	unprovenBoundary?: true;
	unaccounted?: number;
}

export async function collectDirectChatMessages(
	token: string,
	cursor: ReturnType<typeof openFingerprintCursor>,
	uploader: BlobUploader | undefined,
	emitAttachmentRecord: AttachmentRecordEmitter | undefined,
	progressWithSignals: ProgressFn,
	emitRecord: (stream: string, data: RecordData) => Promise<void>,
	sinceEpochSeconds: number | null = null,
	reportStreamFailure?: CollectContext["reportStreamFailure"],
	options: {
		priorLeft?: Record<string, HistoryLeft>;
		startWith?: string | undefined;
		stopAt?: number;
	} = {},
): Promise<DirectChatMessagesOutcome> {
	await progressWithSignals("Fetching GroupMe direct messages", {
		stream: "direct_chat_messages",
		phase: "start",
	});
	let unprovenBoundary = false;
	let unaccounted = 0;
	const historyLeft: Record<string, HistoryLeft> = { ...options.priorLeft };
	let unfinishedChatCount = 0;
	let goneChatCount = 0;
	let resumedChatCount = 0;
	let nextChatId: string | undefined;
	const stopAt = options.stopAt ?? Number.POSITIVE_INFINITY;
	const outcome = await runCollectionPass(
		"direct_chat_messages",
		"direct messages",
		progressWithSignals,
		async () => {
			let considered = 0;
			let firstError: unknown;
			const { items: chats } = await fetchPaginatedList<GroupMeDirectChat>(
				token,
				"/chats",
				"direct_chat_messages",
				progressWithSignals,
				directChatIdentity,
			);
			// Every sync reads a finished chat whole again. When all of them do not
			// fit in one sync, go round from where the last sync stopped, in an
			// order that does not change, so that each chat gets its turn.
			const { startWith } = options;
			const ordered =
				startWith === undefined
					? chats
					: [...chats].sort((a, b) => {
							const [x, y] = [directChatIdentity(a), directChatIdentity(b)];
							const turn = Number(x < startWith) - Number(y < startWith);
							return turn || (x < y ? -1 : Number(x > y));
						});
			for (const chat of ordered) {
				const chatId = directChatIdentity(chat);
				const left = historyLeft[chatId];
				if (left?.before_id !== undefined) {
					resumedChatCount += 1;
				}
				if (Date.now() >= stopAt) {
					historyLeft[chatId] = left ?? {};
					unfinishedChatCount += 1;
					nextChatId ??= chatId;
					continue;
				}
				const chatResult = await collectDirectChatMessagesForChat(
					token,
					chat,
					cursor,
					uploader,
					emitAttachmentRecord,
					progressWithSignals,
					emitRecord,
					sinceEpochSeconds,
					left,
					stopAt,
				);
				considered += chatResult.totalSeen;
				if (chatResult.left !== undefined) {
					historyLeft[chatId] = chatResult.left;
					const gone = isGoneChat(chatResult.error);
					if (gone) goneChatCount += 1;
					else unfinishedChatCount += 1;
					if (chatResult.error !== undefined) {
						if (!gone) firstError ??= chatResult.error;
						connectorDiagnostic("groupme", "direct_chat_stopped", {
							chat_id: chatId,
							error:
								chatResult.error instanceof Error
									? chatResult.error.message
									: String(chatResult.error),
						});
					} else nextChatId ??= chatId;
				} else {
					delete historyLeft[chatId];
				}
				if (chatResult.unprovenBoundary) {
					unprovenBoundary = true;
					unaccounted += chatResult.unaccounted ?? 0;
				}
			}
			// One chat that fails must not undo what was read in the others.
			// With nothing read at all there is nothing to save, so say that
			// it failed, as the older group messages already do.
			if (firstError && considered === 0) {
				throw firstError;
			}
			return { considered };
		},
		reportStreamFailure,
	);
	if (outcome.failed) {
		return outcome;
	}
	return {
		...outcome,
		...(Object.keys(historyLeft).length > 0 ? { historyLeft } : {}),
		...(unfinishedChatCount > 0 ? { unfinishedChatCount } : {}),
		...(goneChatCount > 0 ? { goneChatCount } : {}),
		...(nextChatId === undefined ? {} : { nextChatId }),
		...(resumedChatCount > 0 ? { resumedChatCount } : {}),
		...(unprovenBoundary
			? { unprovenBoundary: true as const, unaccounted }
			: {}),
	};
}

/**
 * Result of `collectGroupMessages`: the ordinary `CollectionOutcome` plus the
 * next-run per-group cursor map. `nextCursors` is only meaningful when
 * `failed` is false — `collect()` must not persist it otherwise, same rule as
 * the fingerprint cursor's STATE emit (see `CollectionOutcome`'s doc comment).
 */
export interface GroupMessagesCollectionOutcome extends CollectionOutcome {
	/** Groups whose older messages a later run must go on with. */
	historyLeft: Record<string, HistoryLeft>;
	recentLikeRereads: RecentLikeRereads;
	nextCursors: GroupMessageCursors;
	/** Per-group provider-count reconciliation for this run. */
	shortfalls: GroupMessageShortfall[];
	/** A page of older messages failed, so not only the time stopped the read. */
	historyFailed: boolean;
	/** Groups whose walk could not be anchored because the provider reported no count. */
	unanchoredGroupIds: string[];
	/** How many of the listed groups are in `historyLeft`. */
	unfinishedGroupCount: number;
	/** Groups whose new messages are still to be read: their hour ran out or
	 *  a page failed, and the saved cursor is where the next sync goes on.
	 *  Present only when some group is left unfinished. */
	unfinishedNewGroupCount?: number;
}

/** One group where the provider reported MORE messages than the walk saw. */
export interface GroupMessageShortfall {
	groupId: string;
	providerCount: number;
	/**
	 * True when the walk that produced this shortfall ran out of servable
	 * history before reaching the provider's total (see
	 * `pageEndedShortOfProviderCount`) — so the shortfall is UNEXPLAINED: the
	 * connector cannot tell retention (the oldest messages are gone from the
	 * provider) from a transient refusal to serve them.
	 *
	 * Optional so existing constructions (and fixtures) stay valid; absent is
	 * read as `false`.
	 */
	unprovenBoundary?: boolean;
	walked: number;
}

/**
 * Split a run's shortfalls into the situations they conflate, so each can be
 * reported with its own reason and recovery hint.
 *
 * `unexplained` — the walk RAN OUT OF SERVABLE HISTORY before reaching the
 * provider's total: GroupMe served `messages: []` while stating `count > 0`
 * in the same body. Because `count` is a lifetime total (see
 * `pageEndedShortOfProviderCount`), this is not self-contradiction — but it
 * is still ambiguous as to CAUSE. Measured live, the response is
 * byte-identical (headers included, `content-length` aside) whether the
 * oldest messages are gone for good or the provider is declining to serve
 * them right now, and GroupMe emits no status code, `Retry-After`, or
 * rate-limit header to separate them. The connector therefore does NOT
 * claim to know which it is, and does not claim the group was proven walked.
 *
 * On this owner's real data the evidence points overwhelmingly at
 * retention: all 42 affected groups went dormant before Aug 2013, and no
 * stored message anywhere predates 2013-08-15 (see
 * connectors/groupme/docs/groupme-message-count-shortfall.md). But "overwhelmingly" is not
 * "provably", and one run's response cannot establish it per-group.
 *
 * A PRIOR REVISION of this function classified exactly this shape as
 * definitively `not_retriable`, keyed on `walked === 0`. That was
 * unsound: `walked === 0` IS the ambiguous signal, so keying the
 * "unrecoverable" verdict on it means the connector asserts unrecoverability
 * on the strength of a response that cannot support the claim. Whatever the
 * true cause on any given group, a connector must not convert an ambiguous
 * observation into a certain verdict.
 *
 * `partial` — the walk returned SOME messages but fewer than claimed, and
 * ended on a page the provider actually served. The shortfall is real and the
 * boundary evidence is coherent, so retrying is a meaningful suggestion.
 *
 * This is a classification split ONLY. NEITHER bucket is subtracted from the
 * missing total, and neither is counted as covered: an unserved message is
 * still an absent message, and saying so honestly is the whole point of the
 * anchor.
 */
export function partitionGroupMessageShortfalls(
	shortfalls: readonly GroupMessageShortfall[],
): {
	partial: GroupMessageShortfall[];
	unexplained: GroupMessageShortfall[];
} {
	const partial: GroupMessageShortfall[] = [];
	const unexplained: GroupMessageShortfall[] = [];
	for (const s of shortfalls) {
		if (s.unprovenBoundary === true) {
			unexplained.push(s);
		} else {
			partial.push(s);
		}
	}
	return { partial, unexplained };
}

/**
 * Compare one group's provider-reported message count against what this
 * run's walk actually enumerated.
 *
 * ONE-DIRECTIONAL ON PURPOSE. Only `providerCount > walked` is reported.
 * The reverse — we walked more than the provider now claims — is NOT a
 * defect: PDPP is a preservation product, so messages deleted from GroupMe
 * after we collected them legitimately make our holdings larger than the
 * provider's current count. Reporting that as a gap would flag successful
 * preservation as loss.
 *
 * Returns `null` when the provider reported no usable count: unknown is
 * not zero, and an absent count must never become a denominator.
 *
 * CEILING: this is a scalar, so it cannot distinguish "we are missing N
 * distinct messages" from "we collected N duplicates". GroupMe exposes no
 * cheap per-group message-id listing to make this a set comparison, so the
 * anchor detects magnitude only — see the connector README note.
 */
export function groupMessageShortfall(
	group: GroupMeGroup,
	walked: number,
	unprovenBoundary = false,
):
	| { kind: "ok" }
	| { kind: "short"; shortfall: GroupMessageShortfall }
	| { kind: "unanchored" } {
	const providerCount = providerMessageCount(group);
	if (providerCount === null) {
		return { kind: "unanchored" };
	}
	if (providerCount > walked) {
		return {
			kind: "short",
			shortfall: { groupId: group.id, providerCount, unprovenBoundary, walked },
		};
	}
	return { kind: "ok" };
}

interface NewGroupMessages extends PerConversationWalkResult {
	/** Stored messages looked at once more. */
	readAgain: number;
	rereadResult: RecentLikeRereadResult;
	rereadSeen: Set<string>;
}

/**
 * Read what is new in a group since its saved position, then its last stored
 * messages once more. Returns null when GroupMe does not know the position any
 * more: the group is then read like one without a position.
 */
async function collectNewGroupMessages(
	token: string,
	group: GroupMeGroup,
	priorCursor: string,
	cursor: ReturnType<typeof openFingerprintCursor>,
	uploader: BlobUploader | undefined,
	emitAttachmentRecord: AttachmentRecordEmitter | undefined,
	progressWithSignals: ProgressFn,
	emitRecord: (stream: string, data: RecordData) => Promise<void>,
	sinceEpochSeconds: number | null,
	saved: SavedAttachments,
	includeUnseen: boolean,
	stopAt: number = Number.POSITIVE_INFINITY,
): Promise<NewGroupMessages | null> {
	try {
		const walk = await collectGroupMessagesForwardFromCursor(
			token,
			group,
			priorCursor,
			cursor,
			uploader,
			emitAttachmentRecord,
			progressWithSignals,
			emitRecord,
			sinceEpochSeconds,
			saved,
			stopAt,
		);
		if (walk.finished === false) {
			// The recent-messages reread waits for the sync that finishes this
			// list; its window is kept as a debt anchor below, so likes on the
			// messages before the new ones are still checked then.
			saved.next = { ...saved.prior, ...saved.next };
			return {
				...walk,
				readAgain: 0,
				rereadResult: "retry",
				rereadSeen: new Set<string>(),
			};
		}
		const rereadSeen = new Set<string>();
		const rereadResult = await rereadRecentGroupMessages(
			token,
			group.id,
			walk.firstNewMessageId,
			cursor,
			progressWithSignals,
			emitRecord,
			sinceEpochSeconds,
			saved,
			includeUnseen,
			uploader,
			emitAttachmentRecord,
			rereadSeen,
		);
		return {
			...walk,
			readAgain: typeof rereadResult === "number" ? rereadResult : 0,
			rereadResult,
			rereadSeen,
		};
	} catch (error) {
		if (!(error instanceof InvalidResumeCursorError)) {
			throw error;
		}
		connectorDiagnostic("groupme", "resume_cursor_rejected", {
			group_id: error.groupId,
			cursor: error.cursor,
			message: error.message,
		});
		await progressWithSignals(
			"Re-reading a group's full history from the start",
			{
				stream: "group_messages",
				phase: "cursor_reset",
			},
		);
		return null;
	}
}

type DetailGap = CollectContext["detailGaps"][number];

/**
 * How long one sync may read older messages where the host has not said that it
 * keeps the place of a stopped run, counted from the first page of them.
 */
const HISTORY_READ_MS = 60 * 60 * 1000;

/** How long one sync may read new group messages: the same hour. */
const NEW_MESSAGES_READ_MS = 60 * 60 * 1000;

/**
 * Direct messages come last and may use what is left of the runtime's four
 * hours, counted from the start of the sync, with half an hour to spare for
 * the end. A finished chat is read whole again by every sync, so a shorter
 * limit would keep a long chat from ever being whole in one sync.
 */
const DIRECT_MESSAGES_STOP_MS = 3.5 * 60 * 60 * 1000;

/** Places are saved at the end of the sync, so no limit may pass the run's. */
const withinRun = (stopAt: number): number =>
	Math.min(stopAt, namedRunStopMs() ?? stopAt);

/**
 * Say how GroupMe's own message totals compare with what was read, and return
 * how many messages are missing.
 *
 * Not a SKIP_RESULT: the server would then not save the position, and a total
 * that is too high stays too high, so every sync would read everything again.
 * The missing messages go into the stream's coverage counts instead, and the
 * groups into the run log:
 *
 *  - `partial`: the walk ended on a page with messages, below the total;
 *  - `history_ended`: an empty page ended the walk while the total was not
 *    reached. Mostly GroupMe no longer stores the oldest messages, but the
 *    answer cannot rule out a temporary refusal;
 *  - `unanchored`: GroupMe gave no total, so nothing can be compared.
 *
 * Nothing is said for a group where holdings EXCEED the provider count: that
 * is preservation of messages GroupMe has since deleted, not loss.
 */
async function reportGroupMessageShortfalls(
	progress: ProgressFn,
	outcome: GroupMessagesCollectionOutcome,
): Promise<number> {
	const { partial, unexplained } = partitionGroupMessageShortfalls(
		outcome.shortfalls,
	);
	const missing = outcome.shortfalls.reduce(
		(sum, s) => sum + (s.providerCount - s.walked),
		0,
	);
	const unanchored = outcome.unanchoredGroupIds;
	if (missing > 0) {
		await progress(
			`GroupMe's totals count ${String(missing)} more ${missing === 1 ? "message" : "messages"} than it gave us, in ${countOf(outcome.shortfalls.length, "group")}`,
			{ stream: "group_messages" },
		);
	}
	if (unanchored.length > 0) {
		await progress(
			`GroupMe gave no message total for ${countOf(unanchored.length, "group")}, so we cannot tell whether everything was read`,
			{ stream: "group_messages" },
		);
	}
	if (missing > 0 || unanchored.length > 0) {
		connectorDiagnostic("groupme", "message_totals_not_reached", {
			partial_groups: partial.length,
			history_ended_groups: unexplained.length,
			unanchored_groups: unanchored.length,
			missing_message_total: missing,
		});
	}
	return missing;
}

function countOf(count: number, noun: string): string {
	return `${String(count)} ${noun}${count === 1 ? "" : "s"}`;
}

export async function collectGroupMessages(
	token: string,
	cursor: ReturnType<typeof openFingerprintCursor>,
	uploader: BlobUploader | undefined,
	emitAttachmentRecord: AttachmentRecordEmitter | undefined,
	progressWithSignals: ProgressFn,
	emitRecord: (stream: string, data: RecordData) => Promise<void>,
	sinceEpochSeconds: number | null = null,
	priorCursors: GroupMessageCursors = {},
	collectionMode: "full_refresh" | "incremental" = "incremental",
	reportStreamFailure?: CollectContext["reportStreamFailure"],
	saved: SavedAttachments = openSavedAttachments(),
	priorHistoryLeft: Record<string, HistoryLeft> = {},
	priorRecentLikeRereads: RecentLikeRereads = {},
	budget: Pick<RunBudget, "shouldStop"> = startRunWallClockBudget(),
): Promise<GroupMessagesCollectionOutcome> {
	await progressWithSignals("Fetching GroupMe group messages", {
		stream: "group_messages",
		phase: "start",
	});
	// Seeded from the prior cursors so a group absent from THIS run's listing
	// (deleted, or the account left it) still carries its last-known cursor
	// forward — mirrors the fingerprint cursor's carry-forward-by-default
	// policy, and is safe because collect() only persists this map when the
	// overall pass is clean (a group truly gone would simply never be walked
	// again; its stale cursor is inert, not harmful).
	const nextCursors: GroupMessageCursors = { ...priorCursors };
	const historyLeft: Record<string, HistoryLeft> = { ...priorHistoryLeft };
	const recentLikeRereads: RecentLikeRereads = Object.create(null);
	// Like the saved group positions, an absent group's debt stays inert.
	// Only an actual existing position can carry debt into a later sync.
	for (const [id, anchors] of Object.entries(priorRecentLikeRereads)) {
		if (
			Object.hasOwn(priorCursors, id) &&
			priorCursors[id] !== undefined &&
			anchors.length
		)
			recentLikeRereads[id] = anchors.slice(0, MAX_RECENT_LIKE_REREADS);
	}
	let unfinishedGroupCount = 0;
	let unfinishedNewGroupCount = 0;
	// full_refresh is an explicit owner/operator bypass (START.collection_mode
	// — see CollectContext.collectionMode's doc comment): every group is read
	// again from its newest message BACKWARD, regardless of any persisted
	// cursor. A long one takes several runs: a group whose full read an earlier
	// run began goes on from its place, whatever the mode of this run. The
	// cursor MAP is still rebuilt from what the full walk observes, so the next
	// ordinary run resumes forward-incrementally again.
	const beginsAgain = (groupId: string) =>
		collectionMode === "full_refresh" && !priorHistoryLeft[groupId]?.changed;
	// Older messages are read until the run's time is up. One page is always
	// read, so that they get on also when the new messages took all the time.
	let olderPages = 0;
	const mayGoOn = () => {
		olderPages += 1;
		return !budget.shouldStop() || olderPages === 1;
	};
	let historyFailed = false;
	const shortfalls: GroupMessageShortfall[] = [];
	const unanchoredGroupIds: string[] = [];
	const outcome = await runCollectionPass(
		"group_messages",
		"group messages",
		progressWithSignals,
		async () => {
			let considered = 0;
			const { items: groups } = await fetchPaginatedList<GroupMeGroup>(
				token,
				"/groups",
				"group_messages",
				progressWithSignals,
			);
			// New messages first, so the long read of old ones never delays them.
			// Their hour is their own: when it runs out, or a page fails, the
			// cursor of the last page read is saved and the next sync goes on
			// from there, as with the older messages below.
			const stopNewAt =
				collectionMode === "full_refresh"
					? Number.POSITIVE_INFINITY
					: withinRun(Date.now() + NEW_MESSAGES_READ_MS);
			let firstNewError: unknown;
			const newMessages = new Map<string, NewGroupMessages>();
			for (const group of groups) {
				const priorCursor = priorCursors[group.id];
				if (beginsAgain(group.id)) {
					historyLeft[group.id] = {
						...withoutPlace(historyLeft[group.id]),
						changed: true,
					};
					continue;
				}
				if (priorCursor === undefined) {
					historyLeft[group.id] ??= {};
					continue;
				}
				if (Date.now() >= stopNewAt) {
					// Which of these belong to this group is not known, so keep them all.
					saved.next = { ...saved.prior, ...saved.next };
					unfinishedNewGroupCount += 1;
					continue;
				}
				const walk = await collectNewGroupMessages(
					token,
					group,
					priorCursor,
					cursor,
					uploader,
					emitAttachmentRecord,
					progressWithSignals,
					emitRecord,
					sinceEpochSeconds,
					saved,
					historyLeft[group.id] === undefined,
					stopNewAt,
				);
				if (walk === null) {
					historyLeft[group.id] = withoutPlace(historyLeft[group.id]);
					continue;
				}
				newMessages.set(group.id, walk);
				considered += walk.totalSeen + walk.readAgain;
				if (walk.newestMessageId !== undefined) {
					nextCursors[group.id] = walk.newestMessageId;
				}
				if (walk.finished === false) {
					unfinishedNewGroupCount += 1;
					if (walk.error !== undefined) {
						firstNewError ??= walk.error;
						connectorDiagnostic("groupme", "group_new_stopped", {
							group_id: group.id,
							error:
								walk.error instanceof Error
									? walk.error.message
									: String(walk.error),
						});
					}
				}
			}

			// All forward walks have finished. Retry only the failed ordinary
			// windows of groups still being read, using the current scope. These
			// are like updates to stored records, not a new history import.
			let rereadOwed = false;
			let rereadOverflow = false;
			const olderRereadUnavailable = new Set<string>();
			for (const [groupId, walk] of newMessages) {
				const next: string[] = [];
				// Goes to the end, so that one window that never answers cannot
				// keep the others from their turn.
				const failedAgain: string[] = [];
				const anchor = walk.firstNewMessageId;
				const waiting = recentLikeRereads[groupId] ?? [];
				// A failed ordinary read has exhausted its normal retry allowance.
				// Do not add any older-window request after it in the same sync.
				let extraRead = typeof walk.rereadResult !== "number";
				for (const previous of waiting) {
					if (previous !== anchor && extraRead) {
						next.push(previous);
						continue;
					}
					const seenBefore = walk.rereadSeen.size;
					const result =
						previous === anchor
							? walk.rereadResult
							: await rereadRecentGroupMessages(
									token,
									groupId,
									previous,
									cursor,
									progressWithSignals,
									emitRecord,
									sinceEpochSeconds,
									saved,
									false,
									uploader,
									emitAttachmentRecord,
									walk.rereadSeen,
								);
					if (previous !== anchor) extraRead = true;
					if (result === "retry")
						(previous === anchor ? next : failedAgain).push(previous);
					else if (result === "unavailable")
						olderRereadUnavailable.add(groupId);
					else if (typeof result === "number" && previous !== anchor)
						considered += walk.rereadSeen.size - seenBefore;
				}
				next.push(...failedAgain);
				if (walk.rereadResult === "retry") {
					if (anchor === undefined) rereadOwed = true;
					else if (!next.includes(anchor)) {
						if (next.length < MAX_RECENT_LIKE_REREADS) next.push(anchor);
						else rereadOverflow = true;
					}
				}
				if (next.length) {
					recentLikeRereads[groupId] = next;
					rereadOwed = true;
				} else delete recentLikeRereads[groupId];
			}
			if (rereadOwed) {
				await progressWithSignals("The next sync checks them again", {
					stream: "group_messages",
					phase: "reread_failed",
				});
			}
			if (olderRereadUnavailable.size > 0) {
				await progressWithSignals(
					olderRereadUnavailable.size === 1
						? "Some older likes in one group could not be checked and may be out of date."
						: "Some older likes in multiple groups could not be checked and may be out of date.",
					{ stream: "group_messages", phase: "reread_failed" },
				);
			}
			if (rereadOverflow) {
				await progressWithSignals(
					"Some recent messages could not be checked for new likes after repeated read failures. A full refresh can check the missed messages",
					{ stream: "group_messages", phase: "reread_failed" },
				);
			}

			let firstError: unknown;
			for (const group of groups) {
				const left = historyLeft[group.id];
				if (left === undefined) {
					continue;
				}
				const fromNewest = left.before_id === undefined;
				const sentNow = fromNewest ? newMessages.get(group.id) : undefined;
				const walk: GroupHistoryWalk = {
					finished: false,
					left: {
						...left,
						...beforeMessage(left.before_id ?? sentNow?.firstNewMessageId),
					},
					totalSeen: 0,
					unprovenBoundary: false,
				};
				try {
					await collectGroupMessagesBackwardToNaturalEnd(
						token,
						group,
						walk,
						storedMessagesIn(left),
						mayGoOn,
						cursor,
						uploader,
						emitAttachmentRecord,
						progressWithSignals,
						emitRecord,
						sinceEpochSeconds,
						saved,
					);
				} catch (error) {
					if (isAuthFailure(error)) {
						throw error;
					}
					firstError ??= error;
					historyFailed = true;
					connectorDiagnostic("groupme", "group_history_stopped", {
						group_id: group.id,
						error: error instanceof Error ? error.message : String(error),
					});
				}
				considered += walk.totalSeen;
				if (walk.newestMessageId !== undefined) {
					nextCursors[group.id] = walk.newestMessageId;
				}
				if (!walk.finished) {
					historyLeft[group.id] = walk.left;
					unfinishedGroupCount += 1;
					continue;
				}
				delete historyLeft[group.id];
				// The provider count describes the group's WHOLE history, so it can
				// only be compared against a walk that covered the whole history from
				// the newest message, without a start date.
				if (fromNewest && sinceEpochSeconds === null) {
					const verdict = groupMessageShortfall(
						group,
						walk.totalSeen + (sentNow?.totalSeen ?? 0),
						walk.unprovenBoundary,
					);
					if (verdict.kind === "short") {
						shortfalls.push(verdict.shortfall);
					} else if (verdict.kind === "unanchored") {
						unanchoredGroupIds.push(group.id);
					}
				}
			}
			// One group that fails must not undo what was read in the others. With
			// nothing read at all there is nothing to save, so say that it failed.
			if (firstError && Object.keys(nextCursors).length === 0) {
				throw firstError;
			}
			if (firstNewError && considered === 0) {
				throw firstNewError;
			}
			return { considered };
		},
		reportStreamFailure,
	);
	return {
		...outcome,
		historyLeft: outcome.failed ? {} : historyLeft,
		recentLikeRereads: outcome.failed ? {} : { ...recentLikeRereads },
		nextCursors: outcome.failed ? {} : nextCursors,
		// A failed pass proves nothing about completeness — withhold both
		// findings exactly as the cursor map is withheld.
		shortfalls: outcome.failed ? [] : shortfalls,
		historyFailed,
		unanchoredGroupIds: outcome.failed ? [] : unanchoredGroupIds,
		unfinishedGroupCount: outcome.failed ? 0 : unfinishedGroupCount,
		...(!outcome.failed && unfinishedNewGroupCount > 0
			? { unfinishedNewGroupCount }
			: {}),
	};
}

function withoutPlace(left: HistoryLeft | undefined): HistoryLeft {
	const { before_id: _, ...rest } = left ?? {};
	return rest;
}

function storedMessagesIn(left: HistoryLeft): StoredMessages {
	if (left.send_again) {
		return "again";
	}
	return left.changed ? "changed" : "missing";
}

const FILE_GAP_KIND = "groupme.group_message_file";

/** The place a noted file belongs to, or null for any other gap. */
function placeOfGap(gap: DetailGap): MessagePlace | null {
	const at = gap.detail_locator;
	if (
		gap.stream !== "attachments" ||
		at?.kind !== FILE_GAP_KIND ||
		typeof at.created_at !== "number" ||
		typeof at.group_id !== "string" ||
		typeof at.message_id !== "string"
	) {
		return null;
	}
	return {
		created_at: at.created_at,
		group_id: at.group_id,
		message_id: at.message_id,
		...(typeof at.after_id === "string" ? { after_id: at.after_id } : {}),
		...(typeof at.before_id === "string" ? { before_id: at.before_id } : {}),
	};
}

/**
 * GroupMe lists the messages next to the asked one without a gap. So when the
 * page goes on past the time of the noted message and lacks it, it is gone. An
 * empty or shorter page proves nothing.
 */
function isGone(
	page: GroupMessagesResponse,
	{ after_id, created_at }: MessagePlace,
): boolean {
	return (page.messages ?? []).some((m) =>
		after_id === undefined
			? m.created_at < created_at
			: m.created_at > created_at,
	);
}

/**
 * Try the files of group messages again that an earlier run could not save.
 * Only their message is asked for, and it is sent again with its file.
 */
async function retryFailedFiles(
	token: string,
	gaps: CollectContext["detailGaps"],
	emit: CollectContext["emit"],
	cursor: ReturnType<typeof openFingerprintCursor>,
	uploader: BlobUploader,
	emitAttachmentRecord: AttachmentRecordEmitter,
	emitRecord: (stream: string, data: RecordData) => Promise<void>,
	saved: SavedAttachments,
	budget: Pick<RunBudget, "shouldStop">,
): Promise<void> {
	const byMessage = new Map<
		string,
		{ gaps: DetailGap[]; place: MessagePlace }
	>();
	for (const gap of gaps) {
		const place = placeOfGap(gap);
		if (place) {
			const entry = byMessage.get(place.message_id) ?? { gaps: [], place };
			entry.gaps.push(gap);
			byMessage.set(place.message_id, entry);
		}
	}
	for (const { gaps: noted, place } of byMessage.values()) {
		if (budget.shouldStop()) {
			return;
		}
		const { created_at: _, group_id, message_id, ...edge } = place;
		let page: GroupMessagesResponse;
		try {
			page = await fetchMessagesPage(token, group_id, {
				limit: PAGE_SIZE,
				...edge,
			});
		} catch (error) {
			if (isAuthFailure(error)) {
				throw error;
			}
			connectorDiagnostic("groupme", "file_retry_stopped", {
				group_id,
				error: error instanceof Error ? error.message : String(error),
			});
			continue;
		}
		const msg = (page.messages || []).find((m) => m.id === message_id);
		const close = async (gap: DetailGap) =>
			emit({
				type: "DETAIL_GAP_RECOVERED",
				reference_only: true,
				gap_id: gap.gap_id,
				...(gap.lease_id ? { lease_id: gap.lease_id } : {}),
				record_key: String(gap.record_key),
				stream: "attachments",
			});
		if (!msg) {
			// Nothing is left to ask for. The stored message stays.
			if (isGone(page, place)) for (const gap of noted) await close(gap);
			continue;
		}
		const stillFailed = new Set<string>();
		let allSaved = true;
		const record = await toGroupMessageRecord(
			msg,
			group_id,
			uploader,
			async (file) => {
				if (file.hydration_status === "failed") {
					stillFailed.add(String(file.id));
				}
				const unsaved = file.hydration_status !== "hydrated";
				if (unsaved) allSaved = false;
				await emitAttachmentRecord(file, place, unsaved);
			},
		);
		// As in the history read, a stored message is not sent with less.
		const keepStored =
			!allSaved && cursor.priorFingerprint(message_id) !== undefined;
		for (const { attachment, id } of savableAttachments(record)) {
			const before = saved.prior[id];
			if (!keepStored) saved.next[id] = attachment.blob_id ?? null;
			else if (before !== undefined) saved.next[id] = before;
		}
		if (!keepStored && cursor.shouldEmit(record)) {
			await emitRecord("group_messages", record);
		}
		for (const gap of noted) {
			if (!stillFailed.has(String(gap.record_key))) await close(gap);
		}
	}
}

/** What this run read of a message stream, and how much GroupMe did not give. */
function windowCoverage(
	stream: string,
	read: number,
	missing: number,
): DetailCoverageMessage {
	return buildDetailCoverageMessage({
		stream,
		stateStream: stream,
		requiredKeys: [],
		hydratedKeys: [],
		considered: read + missing,
		covered: read,
	});
}

/**
 * Parse a stream's declared `time_range.since` into epoch seconds for the
 * newest-first `before_id` walk to compare against `created_at` directly
 * (avoids a per-message ISO-string reparse). Returns `null` for an absent,
 * malformed, or unparseable bound — never throws, since a scope-less run
 * (the default) must behave exactly as before this stop condition existed.
 */
function parseSinceEpochSeconds(
	requested: CollectContext["requested"],
	stream: string,
): number | null {
	const since = requested.get(stream)?.time_range?.since;
	if (typeof since !== "string" || !since.trim()) {
		return null;
	}
	const parsed = Date.parse(since);
	return Number.isNaN(parsed) ? null : Math.floor(parsed / 1000);
}

/**
 * `collect()` writes each stream's fingerprint cursor under that stream's OWN
 * top-level `state.<stream>` key — `state.groups`, `state.group_messages`,
 * `state.direct_messages`, `state.direct_chat_messages`, `state.attachments`
 * — mirroring exactly what it reads back on the next run. This is the only
 * shape that survives the runtime's per-stream last-wins STATE projection
 * (`bufferedState[message.stream] = message.cursor` in collector-runner.ts):
 * a single unified emit under `stream: "groups"` would collide with
 * `groups`'s own per-stream STATE emit and get overwritten by it on every
 * run where `groups` succeeds, silently discarding the other four streams'
 * cursors. There is no prior persisted state to migrate — GroupMe has never
 * shipped a build that read these keys.
 */
export async function collect(
	{
		state,
		requested,
		credentials,
		emit,
		emitRecord,
		progress,
		reportStreamFailure,
		collectionMode,
		replacesLists,
		detailGaps,
		dropsPlaceBesideNotice,
	}: CollectContext,
	testDependencies: {
		budget?: Pick<RunBudget, "shouldStop">;
		uploader?: BlobUploader;
	} = {},
): Promise<void> {
	const attachmentsRequested = requested.has("attachments");
	const startedAt = Date.now();
	const keepsPlace = keepsPlaceOfStoppedRun({ dropsPlaceBesideNotice });
	let budget: Pick<RunBudget, "shouldStop"> = NO_RUN_LIMIT;
	if (keepsPlace) {
		budget = testDependencies.budget ?? startRunWallClockBudget();
	} else if (collectionMode !== "full_refresh") {
		budget = new RunBudget({
			maxWallClockMs: HISTORY_READ_MS,
			now: () => Date.now(),
		});
	}
	const progressWithSignals = progress as ProgressFn;
	const token = credentials.GROUPME_ACCESS_TOKEN;
	if (!token) {
		throw new Error("groupme_auth_failed");
	}
	// Absent collectionMode (a test harness or caller that predates the field)
	// must behave exactly as an ordinary incremental run — see
	// BaseCollectContext.collectionMode's doc comment.
	const effectiveCollectionMode =
		collectionMode === "full_refresh" ? "full_refresh" : "incremental";

	const uploader =
		"uploader" in testDependencies ? testDependencies.uploader : makeUploader();

	// Without their position, groups and direct chats are sent again, because
	// they were remembered as sent although the start date held them back. The
	// older messages of a group are read again after the new ones.
	const planOf = (stream: string) =>
		planRead(
			state[stream] as ReadSince | undefined,
			requested.get(stream)?.time_range?.since,
		);
	const groupsPlan = planOf("groups");
	const groupMessagesPlan = planOf("group_messages");
	const directChatsPlan = planOf("direct_messages");
	const groupCursor = openFingerprintCursor(groupsPlan.prior, {
		collectionMode,
	});
	const groupMessageCursor = openFingerprintCursor(state.group_messages);
	const directChatCursor = openFingerprintCursor(directChatsPlan.prior, {
		collectionMode,
	});
	const directChatMessageCursor = openFingerprintCursor(
		state.direct_chat_messages,
	);
	const attachmentCursor = openFingerprintCursor(state.attachments);

	// Messages copied while attachments were left out, or could not be saved,
	// have no attachment rows yet. The mark says to read them once more.
	const attachmentsUnread =
		attachmentsRequested && uploader ? {} : { attachments_unread: true };
	const attachmentCoverageByParent: Record<
		AttachmentParentStream,
		AttachmentDetailCoverage
	> = {
		direct_chat_messages: makeAttachmentDetailCoverage(),
		group_messages: makeAttachmentDetailCoverage(),
	};
	const emitAttachmentRecord = attachmentsRequested
		? createAttachmentRecordEmitter({
				attachmentCursor,
				coverageByParent: attachmentCoverageByParent,
				emitRecord,
				reportBlobUploadGap: makeBlobUploadGapReporter({
					connector: "groupme",
					emit,
					stream: "attachments",
				}),
				reportFailedFile: (recordKey, place) =>
					emit(
						buildDetailGap({
							stream: "attachments",
							parentStream: "group_messages",
							recordKey,
							reason: "temporary_unavailable",
							locator: { kind: FILE_GAP_KIND, ...place },
						}),
					),
			})
		: undefined;

	let groupsOutcome: CollectionOutcome | undefined;
	if (requested.has("groups")) {
		if (groupsPlan.readAgain) {
			await progress(groupsPlan.readAgain, { stream: "groups" });
		}
		groupsOutcome = await collectGroups(
			token,
			groupCursor,
			progressWithSignals,
			emitRecord,
			reportStreamFailure,
		);
	}
	let groupMessagesOutcome: GroupMessagesCollectionOutcome | undefined;
	const savedAttachments = openSavedAttachments(state.group_messages);
	let missingGroupMessages = 0;
	if (requested.has("group_messages")) {
		const cursors = decodeGroupMessageCursors(state.group_messages);
		let historyLeft = decodeHistoryLeft(state.group_messages);
		if (groupMessagesPlan.readAgain) {
			await progress(groupMessagesPlan.readAgain, { stream: "group_messages" });
			historyLeft = allHistoryLeft(
				new Set([...Object.keys(cursors), ...Object.keys(historyLeft)]),
				historyLeft,
				(state.group_messages as ReadSince).read_since === undefined,
			);
		}
		const unread = (
			state.group_messages as { attachments_unread?: boolean } | undefined
		)?.attachments_unread;
		if (attachmentsRequested && uploader && unread) {
			historyLeft = allHistoryLeft(
				new Set([...Object.keys(cursors), ...Object.keys(historyLeft)]),
				historyLeft,
				true,
			);
		}
		if (Object.keys(historyLeft).length > 0) {
			// The walk passes over stored messages, so keep what is known of them.
			savedAttachments.next = { ...savedAttachments.prior };
		}
		groupMessagesOutcome = await collectGroupMessages(
			token,
			groupMessageCursor,
			uploader,
			emitAttachmentRecord,
			progressWithSignals,
			emitRecord,
			parseSinceEpochSeconds(requested, "group_messages"),
			cursors,
			effectiveCollectionMode,
			reportStreamFailure,
			savedAttachments,
			historyLeft,
			groupMessagesPlan.prior?.read_since ===
				groupMessagesPlan.finished.read_since
				? decodeRecentLikeRereads(state.group_messages)
				: {},
			budget,
		);
		missingGroupMessages = await reportGroupMessageShortfalls(
			progressWithSignals,
			groupMessagesOutcome,
		);
		if (groupMessagesOutcome.unfinishedGroupCount > 0) {
			const message = `Older messages of ${countOf(groupMessagesOutcome.unfinishedGroupCount, "group")} are still to be read; the next sync goes on with them`;
			await progress(message, { stream: "group_messages" });
			// The server starts the next part by itself only after this message. A
			// failed page is no such stop: it waits for the next sync. A host that
			// has not said it keeps the place gets the progress line only.
			if (
				!groupMessagesOutcome.failed &&
				!groupMessagesOutcome.historyFailed &&
				keepsPlace
			) {
				await emit(
					moreToCome({
						stream: "group_messages",
						boundary: "older_group_messages",
						reason: "older_group_messages_deferred",
						message,
						positionSaved: true,
						read: groupMessagesOutcome.considered,
					}),
				);
			}
		}
		if ((groupMessagesOutcome.unfinishedNewGroupCount ?? 0) > 0) {
			await progress(
				`New messages of ${countOf(groupMessagesOutcome.unfinishedNewGroupCount ?? 0, "group")} are still to be read; the next sync goes on with them`,
				{ stream: "group_messages" },
			);
		}
		if (!groupMessagesOutcome.failed && uploader && emitAttachmentRecord) {
			await retryFailedFiles(
				token,
				detailGaps,
				emit,
				groupMessageCursor,
				uploader,
				emitAttachmentRecord,
				emitRecord,
				savedAttachments,
				budget,
			);
		}
	}
	let directChatsOutcome: CollectionOutcome | undefined;
	if (requested.has("direct_messages")) {
		if (directChatsPlan.readAgain) {
			await progress(directChatsPlan.readAgain, { stream: "direct_messages" });
		}
		directChatsOutcome = await collectDirectChats(
			token,
			directChatCursor,
			progressWithSignals,
			emitRecord,
			reportStreamFailure,
		);
	}
	let directChatMessagesOutcome: DirectChatMessagesOutcome | undefined;
	if (requested.has("direct_chat_messages")) {
		directChatMessagesOutcome = await collectDirectChatMessages(
			token,
			directChatMessageCursor,
			uploader,
			emitAttachmentRecord,
			progressWithSignals,
			emitRecord,
			parseSinceEpochSeconds(requested, "direct_chat_messages"),
			reportStreamFailure,
			effectiveCollectionMode === "full_refresh"
				? { stopAt: Number.POSITIVE_INFINITY }
				: {
						priorLeft: decodeHistoryLeft(state.direct_chat_messages),
						startWith: decodeNextChatId(state.direct_chat_messages),
						stopAt: withinRun(startedAt + DIRECT_MESSAGES_STOP_MS),
					},
		);
		if ((directChatMessagesOutcome.unfinishedChatCount ?? 0) > 0) {
			await progress(
				`Direct messages of ${countOf(directChatMessagesOutcome.unfinishedChatCount ?? 0, "chat")} are still to be read; the next sync goes on with them`,
				{ stream: "direct_chat_messages" },
			);
		}
	}

	// Chats that this sync names as missing. An app that replaces its lists would
	// also drop what it has of a chat that is only unfinished.
	const missingChats =
		(directChatMessagesOutcome?.goneChatCount ?? 0) +
		(replacesLists ? (directChatMessagesOutcome?.unfinishedChatCount ?? 0) : 0);
	const missingChatsNotice = (
		stream: "attachments" | "direct_chat_messages",
		covered: number,
		unaccounted = 0,
	) =>
		notedMissing({
			ctx: { collectionMode, replacesLists },
			stream,
			reason: "groupme_chat_not_given_deferred",
			message: `GroupMe did not give the direct messages of ${countOf(missingChats, "chat")}. A later sync asks again.`,
			// What such a chat holds is not known, so each counts as one.
			considered: covered + unaccounted + missingChats,
			covered,
			notedInState: true,
		});

	// Each stream owns its own top-level STATE key (`state.<stream>`) — the
	// only shape that survives the runtime's per-stream last-wins STATE
	// projection (see the `collect` doc comment above). A stream's own
	// checkpoint and coverage proof are gated on that stream's collection pass
	// having completed cleanly — a fetch/parse failure must commit neither a
	// STATE checkpoint nor a coverage claim for the boundary it never finished
	// walking (see CollectionOutcome). Withholding the emit on failure, rather
	// than emitting a stale/empty replacement, is also what preserves a failed
	// stream's prior cursor: its previously persisted top-level key is simply
	// untouched this run and is still readable next run.
	if (requested.has("groups") && groupsOutcome && !groupsOutcome.failed) {
		await emit({
			type: "STATE",
			stream: "groups",
			cursor: { fingerprints: groupCursor.toState(), ...groupsPlan.finished },
		});
		await emit(
			buildFullScanCoverageMessage("groups", groupsOutcome.considered),
		);
	}
	if (
		requested.has("group_messages") &&
		groupMessagesOutcome &&
		!groupMessagesOutcome.failed
	) {
		await emit({
			type: "STATE",
			stream: "group_messages",
			cursor: {
				fingerprints: groupMessageCursor.toState(),
				cursors: groupMessagesOutcome.nextCursors,
				history_left: groupMessagesOutcome.historyLeft,
				...(Object.keys(groupMessagesOutcome.recentLikeRereads).length
					? { recent_like_rereads: groupMessagesOutcome.recentLikeRereads }
					: {}),
				saved_attachments: savedAttachments.next,
				...attachmentsUnread,
				...groupMessagesPlan.finished,
			},
		});
		// An ordinary sync reads only what is new, so this is never a claim about
		// the whole stream. With messages still to read there is no total.
		if (
			groupMessagesOutcome.unfinishedGroupCount === 0 &&
			(groupMessagesOutcome.unfinishedNewGroupCount ?? 0) === 0
		) {
			await emit(
				windowCoverage(
					"group_messages",
					groupMessagesOutcome.considered,
					missingGroupMessages,
				),
			);
		}
	}
	if (
		requested.has("direct_messages") &&
		directChatsOutcome &&
		!directChatsOutcome.failed
	) {
		await emit({
			type: "STATE",
			stream: "direct_messages",
			cursor: {
				fingerprints: directChatCursor.toState(),
				...directChatsPlan.finished,
			},
		});
		await emit(
			buildFullScanCoverageMessage(
				"direct_messages",
				directChatsOutcome.considered,
			),
		);
	}
	if (
		requested.has("direct_chat_messages") &&
		directChatMessagesOutcome &&
		!directChatMessagesOutcome.failed
	) {
		await emit({
			type: "STATE",
			stream: "direct_chat_messages",
			cursor: {
				fingerprints: directChatMessageCursor.toState(),
				...(directChatMessagesOutcome.historyLeft
					? { history_left: directChatMessagesOutcome.historyLeft }
					: {}),
				...(directChatMessagesOutcome.nextChatId === undefined
					? {}
					: { next_chat_id: directChatMessagesOutcome.nextChatId }),
			},
		});
		if (missingChats > 0) {
			for (const message of missingChatsNotice(
				"direct_chat_messages",
				directChatMessagesOutcome.considered,
				directChatMessagesOutcome.unaccounted,
			)) {
				await emit(message);
			}
		} else if (
			(directChatMessagesOutcome.unfinishedChatCount ?? 0) > 0 ||
			(directChatMessagesOutcome.resumedChatCount ?? 0) > 0
		) {
			// Direct messages are still to be read, or this sync went on from
			// a saved place: no whole-stream claim until a later full scan.
		} else if (directChatMessagesOutcome.unprovenBoundary) {
			// Not a SKIP_RESULT, for the reason given at reportGroupMessageShortfalls.
			const missing = directChatMessagesOutcome.unaccounted ?? 0;
			if (missing > 0) {
				await progress(
					`GroupMe's totals count ${String(missing)} more direct ${missing === 1 ? "message" : "messages"} than it gave us`,
					{ stream: "direct_chat_messages" },
				);
			}
			await emit(
				windowCoverage(
					"direct_chat_messages",
					directChatMessagesOutcome.considered,
					missing,
				),
			);
		} else {
			await emit(
				buildFullScanCoverageMessage(
					"direct_chat_messages",
					directChatMessagesOutcome.considered,
				),
			);
		}
	}
	if (attachmentsRequested) {
		const parentOutcomes = {
			direct_chat_messages: directChatMessagesOutcome,
			group_messages: groupMessagesOutcome,
		};
		const anyParentCompleted = Object.entries(parentOutcomes).some(
			([parent, outcome]) =>
				attachmentParentCompleted(
					requested,
					parent as AttachmentParentStream,
					outcome,
				),
		);
		if (anyParentCompleted) {
			await emit({
				type: "STATE",
				stream: "attachments",
				cursor: { fingerprints: attachmentCursor.toState() },
			});
			await emitAttachmentCoverageByParent(
				requested,
				attachmentCoverageByParent,
				parentOutcomes,
				emit,
			);
		}
		if (
			replacesLists &&
			missingChats > 0 &&
			directChatMessagesOutcome?.failed === false
		) {
			// The files of those chats were not read either, so keep the saved ones.
			for (const message of missingChatsNotice("attachments", 0)) {
				await emit(message);
			}
		}
		// A failed parent already emitted its own stream_collection_failed result
		// in runCollectionPass. Do not also fail the shared attachments stream:
		// that would implicate the successful parent's independently proven cursor.
	}
}

/**
 * A stopped GroupMe sync gives DataConnect a reason it knows (a recovery hint)
 * and one plain sentence. A 401 asks for a new token and a 403 asks the person
 * to check their access, so the hint the failure already carries decides
 * between them. The thrown text goes to the run log.
 */
export const normalizeGroupMeTerminalError: NormalizeTerminalError = plainStops(
	"groupme",
	[
		{
			hint: "manual_action_required",
			match: /groupme_auth_failed[\s\S]*hint=manual_action_required/,
			sentence: "GroupMe refused this request, so check your GroupMe access.",
		},
		{
			hint: "refresh_credentials",
			match: /groupme_auth_failed/,
			sentence: "GroupMe did not accept the access token, so add a new one.",
		},
		{
			hint: "retry_by_runtime",
			match:
				/groupme_http_(?:429|5\d\d)|groupme_rate_limited|fetch failed|ECONN|ETIMEDOUT|retryable status \d+/i,
			sentence: "GroupMe did not respond, and the next sync will try again.",
		},
		{
			hint: "retry_on_connector_upgrade",
			match: /groupme_missing_timestamp|groupme_direct_chat_missing_/,
			sentence: "GroupMe sent an answer this connector cannot read.",
		},
		// The walk stalls at the same cursor on every try, so a retry cannot help.
		{
			hint: "retry_on_connector_upgrade",
			match: /walk made no progress/,
			sentence:
				"GroupMe returned the same messages again, so this connector needs an update.",
		},
	],
);

if (isMainModule(import.meta.url)) {
	runConnector({
		name: "groupme",
		normalizeTerminalError: normalizeGroupMeTerminalError,
		validateRecord,
		retryablePattern: /ECONN|fetch failed|rate_limited/i,
		auth: { kind: "env", required: ["GROUPME_ACCESS_TOKEN"] },
		collect,
	});
}

/**
 * DESIGN NOTE (scope closed vs. not): this fix closes exact FORWARD
 * incrementality for group_messages (no more repeated full-history
 * rescans), and every run re-reads the 100 messages before the new ones. It
 * does NOT close automatic repair of an older message's mutable field
 * (favorited_by/like_count) — hence `mutable_state` in the manifest, not
 * `immutable_log`. That repair currently requires an explicit
 * `collection_mode: "full_refresh"`; no periodic/automatic trigger for it
 * exists anywhere in this system today (verified against RI's START-build
 * path, not assumed). The generic, connector-agnostic primitive this
 * system would need to close that gap — a manifest-declared per-stream
 * repair cadence the SCHEDULER (not this connector) interprets — is
 * specified in docs/reference/periodic-full-refresh-repair.md, not
 * implemented here.
 */
