#!/usr/bin/env node

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP Anthropic/Claude Connector.
 *
 * Acquisition (binding, per docs/migration/connector-cutover/
 * capability-map.json's `anthropic` source entry): browser session ->
 * official Claude data export (request, poll, download) -> pure ZIP
 * parser. This mirrors the legacy `claude-export-playwright.js` connector
 * (READ ONLY prior art at connectors/anthropic/, root of the repo) for the
 * OLD single-ZIP export format, reimplemented on the modern runtime's
 * seams (download-queue.ts, playwright-download.ts, bounded-zip-
 * archive.ts) instead of the legacy runner's bespoke
 * `page.captureDownload`/`page.extractZipEntries` methods.
 *
 * Streams: account_profile, conversations, messages (claude.conversations
 * split per D3), projects, project_documents (claude.projects split per D3). See
 * parsers.ts for the pure JSON -> record mapping and schemas.ts for the
 * capability-map field-mapping documentation.
 *
 * ── TWO EXPORT FORMATS ──────────────────────────────────────────────────
 *
 * `POST export_data` has been observed to return two different response
 * shapes, and this connector must handle both (evidence-gated: only kept
 * where a real observation backs it — see cut-anthropic-export report):
 *
 * 1. OLD single-ZIP format (`{ nonce }`) — the legacy connector's
 *    documented behavior: one nonce, one ZIP at
 *    `/export/{org}/download/{nonce}`, containing top-level
 *    `conversations.json` and `projects/*.json` entries. Evidence: legacy
 *    `claude-export-playwright.js` (prior art) AND a live run by the
 *    predecessor lane (2026-09-22, nonce `550cfd0a...`) that got this exact
 *    response shape from the real API.
 * 2. NEW multi-part manifest format (`{ version, total_files,
 *    data_files: [{ batch_index, category, part, filename, export_url }] }`)
 *    — observed 2026-09-22 in Tim's own UI-driven export manifest (private
 *    copy, never committed — contains one-shot signed URLs). Categories seen:
 *    `light_metadata`, `projects`, `memories`, `design_chats`,
 *    `conversations`. Each `export_url` downloads exactly ONE ZIP and is
 *    usable exactly once ("Each export URL can only be used once" per the
 *    manifest's own `instructions` field).
 *
 * Both formats are handled by inspecting the `POST export_data` JSON body
 * at runtime (`nonce` string -> old path; `data_files` array -> new path)
 * rather than by a feature flag, since which format a given account/session
 * gets is presumably server-controlled, not something this connector
 * chooses.
 *
 * The INNER layout of each multi-part category ZIP is now VERIFIED — this
 * lane read Tim's real, already-downloaded local part ZIPs offline (never
 * an export_url) and confirmed every category's exact entry names and
 * top-level JSON keys; see `parsers.ts`'s module comment above
 * `classifyManifestPartEntries` for the full per-category layout and the
 * report for the driver used. `classifyManifestPartEntries` classifies each
 * `conversations`/`projects` part's JSON entries by CONTENT SHAPE (matching
 * the verified real keys), and treats any other category (`memories`,
 * `design_chats`) as out-of-scope by category before
 * content inspection — those categories have no capability-map stream (see
 * report's CONTRACT-CHANGE-REQUEST). Their parts are skipped and reported
 * via PROGRESS. `light_metadata` only
 * contributes `users.json` to account_profile; login history is ignored.
 *
 * ── RESUMABILITY: OLD vs NEW FORMAT DIFFERS ─────────────────────────────
 *
 * Old format: the nonce is a stable, repeatedly-pollable reference —
 * checkpointed to STATE, resumed across runs without a new POST (see below).
 *
 * New format: each `export_url` is ONE-SHOT and, per
 * spec-collection-profile.md §5's "does not store secrets in STATE" rule,
 * is NEVER persisted to STATE. Consequently a multi-part job is only
 * resumable WITHIN the run that received the manifest — if that run is
 * interrupted after downloading some parts but not others, the
 * not-yet-downloaded parts' URLs are lost when the process exits (STATE
 * never had them), and any already-downloaded-but-not-yet-consumed part
 * bytes are discarded too (nothing durable to resume from). The next run
 * has no pending-manifest STATE to resume — it starts fresh and must
 * request an entirely new export. This is a real behavior difference from
 * the old format, not an oversight: there is no way to make one-shot,
 * secret, short-lived URLs resumable across process restarts without
 * violating the no-secrets-in-STATE rule.
 *
 * Async-export resumability for the OLD format (the crux of the original
 * implementation): the export is prepared by an async job on Anthropic's
 * side. A run:
 *   1. Checks STATE for a pending export reference (org id + nonce +
 *      requested-at) from a prior run. If present, resumes polling with
 *      the SAME nonce — never requests a second export while one is
 *      already pending (that would abandon the first job and waste the
 *      owner's rate-limit budget).
 *   2. If no pending reference, discovers the chat-capable org and POSTs
 *      export_data to request a new export, then persists the pending
 *      reference to STATE immediately (before polling), so a crash mid-poll
 *      still leaves a resumable checkpoint.
 *   3. Polls the download URL within a bounded run budget. If the export
 *      becomes ready, downloads the ZIP and clears the pending STATE as soon
 *      as the archive is recognized, then parses it, emits records, and
 *      emits a fresh STATE with `synced_at`.
 *   4. If the run budget expires before the export is ready, emits a
 *      RETRYABLE SKIP_RESULT (recovery_hint: retry_by_runtime) per
 *      requested stream and leaves the pending STATE in place for the next
 *      run to resume — no data loss, no abandoned job, no duplicate
 *      request.
 *   5. Claude gives out each download link only once. If the runtime
 *      reports that the link of a resumed export (pending or consumed) was
 *      already used (`EXPORT_LINK_SPENT`), the run drops that reference
 *      from STATE and requests a fresh export in the same run. If the link
 *      of an export requested in this run is spent, the run fails.
 *
 * Tested surfaces: process-level protocol tests against a fake page/context
 * (integration.test.ts) for both formats, and pure-parser tests against
 * SYNTHETIC fixtures for both formats, PLUS an offline driver run against
 * the real local part ZIPs (see report) exercising the actual
 * parse/classify/validate path end-to-end — the manifest-format's real
 * record counts and schema validation are now proven (see report). NO live
 * BROWSER run (request export -> poll -> download) has completed against a
 * real account this format was never observed to originate from a live
 * connector run, only from Tim's own UI-driven export already on disk.
 *
 * Known untested / unconfirmed against a real account:
 *   - The exact `/api/organizations` capability field used to select the
 *     chat-capable org (mirrors legacy: `capabilities.includes('chat')`,
 *     falling back to `capabilities.includes('claude_pro')`, then the
 *     first org).
 *   - Whether claude.ai's download endpoints still gate on
 *     `Sec-Fetch-Dest: document` (the legacy connector's documented reason
 *     for needing a real navigation/download event rather than in-page
 *     `fetch()`) — this connector navigates via `page.goto` on each
 *     download URL and captures the resulting `download` event via
 *     `attachDownloadQueue`, matching that constraint.
 *   - `docs[]` sub-field names and the multi-part category ZIP layout are
 *     NOW VERIFIED (see parsers.ts header comment) — removed from this list.
 * Host blob limit (32 MiB per blob). Each selected conversation or project
 * raw envelope is stored whole as a Core blob, streamed into the spool chunk
 * by chunk while its size and SHA-256 are computed (an object too large to
 * buffer is reread from the export by offset; nothing but one message is held
 * at a time). Message and document text over the 10M-character inline cap is
 * not truncated: `content` is null and `blob_ref` holds the full text. Nothing
 * is replaced by a stand-in. Content the host cannot store (an envelope or a
 * text whose encoding is over 32 MiB) leaves its `blob_ref` (envelope) or
 * `content` (text) field ABSENT on a record that is still emitted, so every
 * key is accounted and every stream still proves; the run reports only an
 * aggregate count and reason (no ids or titles) in a diagnostic and a PROGRESS
 * note. A real account had one 79 MiB conversation.
 *
 * The nonce download can itself be a split-export manifest: on 2026-09-22 a
 * real account's download was a `manifest-<org>-...json` file (the same
 * `data_files` shape as format 2), not a ZIP. `readManifestDownload`
 * detects it, and the run then downloads each part as in format 2. The
 * nonce stays checkpointed until the parts are read, so a failed part
 * retries the same nonce and does not request a new export.
 */

import { closeSync, openSync, readFileSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HOST_BLOB_MAX_BYTES, isMainModule } from "@pdpp/connector-protocol";
import type { BrowserContext } from "playwright";
import {
	readZipEntriesFromFile,
	type ZipReadPolicy,
} from "../../packages/polyfill-connectors/src/bounded-zip-archive.ts";
import {
	DEADLINE_TIMEOUT,
	manualAction,
	manualBrowserLogin,
	withDeadline,
} from "../../packages/polyfill-connectors/src/browser-handoff.ts";
import { connectorDiagnostic } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import {
	type BrowserCollectContext,
	buildFullScanCoverageMessage,
	type EmittedMessage,
	type EnsureSessionArgs,
	nowIso,
	type ProbeSessionArgs,
	politeDelay,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { attachDownloadQueue } from "../../packages/polyfill-connectors/src/download-queue.ts";
import { savePlaywrightDownload } from "../../packages/polyfill-connectors/src/playwright-download.ts";
import {
	createExportVerificationDeadline,
	type ExportVerificationClock,
} from "./export-verification-deadline.ts";
import {
	BufferMeter,
	InvalidConversationObjectError,
	scanConversation,
} from "./oversize-conversation.ts";
import {
	buildAccountPlanRecord,
	classifyManifestPartEntries,
	createPipelinedJsonEntryReader,
	hasReadablePlanOrganizationInventory,
	InvalidJsonEntryReadError,
	JSON_ENTRY_READ_CHUNK_UNITS,
	type ManifestPartFile,
	messageOmissionTimestamp,
	omittedFieldCountOf,
	oversizeTextOf,
	type ParsedExport,
	parseClassifiedExport,
	parseConversation,
	parseConversationHeader,
	parseExport,
	parseJsonArrayChunks,
	parseMessage,
	parseProject,
	parseProjectDocument,
	type RawOrganization,
	resolveExportedProfile,
	type SourceRecordEnvelope,
	usablePlanOrganizations,
} from "./parsers.ts";
import { encodePdppSafeText } from "./safe-escape.ts";
import { validateRecord } from "./schemas.ts";
import {
	type SpooledBlob,
	spoolEnvelopeFromChunks,
	spoolEnvelopeText,
	spoolJsonText,
} from "./source-blob.ts";

const SESSION_COOKIE = /sessionKey|__Secure-next-auth.session-token/;
const CLAUDE_ORIGIN = "https://claude.ai";
const CLAUDE_HOME_URL = `${CLAUDE_ORIGIN}/new`;
const CLAUDE_PRIVACY_URL = `${CLAUDE_ORIGIN}/settings/data-privacy-controls`;
const EXPORT_VERIFICATION_INSTRUCTION =
	"Claude needs to confirm it's you. Tap Export data, then enter the code Claude emails you.";
// The owner needs time to retrieve and enter the code, and the run must end
// even if nobody acts.
const EXPORT_VERIFICATION_WAIT_MS = 10 * 60_000;
const EXPORT_VERIFICATION_POLL_MS = 10_000;
const EXPORT_CODE_MESSAGE =
	"Claude emailed you an 8-digit code to approve this export. Enter it to start the export.";
const EXPORT_CODE_RETRY_MESSAGE =
	"Claude did not accept that code. Enter the 8-digit code from Claude's latest email.";
const EXPORT_CODE_NOT_ENTERED =
	"Claude emailed an 8-digit code to approve this export, and no code it accepted was entered. Start the export again to get a new code.";
// Claude allows five tries per code.
const EXPORT_CODE_ATTEMPTS = 3;
// Allow the browser's fetch deadline to elapse, then give the evaluation
// result one PageShim bridge-call budget to reach the connector. Desktop
// evaluate has no transport deadline of its own.
const EXPORT_POST_RECEIPT_TRANSPORT_MS = 30_000;
export const ANTHROPIC_BROWSER_LOGIN_ASSISTANCE_MESSAGE =
	"Sign in to Claude in the secure browser. The import continues automatically once Claude confirms you're signed in.";

/**
 * Probe the browser's Claude session. A cookie is not proof: an expired one
 * stays in the profile, and only Claude's API says whether it still works.
 * Claude failing (no answer, 429, 5xx) is not Claude refusing, so the session
 * then counts as live and collect() reports the failure. A dead session also
 * leaves Claude's sign-in origin open so the runtime's manual-action handoff
 * has a useful page. Navigation errors intentionally propagate; a blank-page
 * handoff is not a successful recovery path.
 */
export async function probeAnthropicSession({
	context,
	page,
}: ProbeSessionArgs): Promise<boolean> {
	const hasCookie = await hasAnthropicSessionCookie(context);
	if (!hasCookie || !(await isOnClaude(page))) {
		await page.goto(CLAUDE_HOME_URL, { waitUntil: "domcontentloaded" });
	}
	return hasCookie && !isSessionRefused(await fetchOrganizations(page));
}

/** Whether the owner finished signing in. Never navigates: the owner is using
 * the page, which may be another site's sign-in form at that moment. */
async function isAnthropicSignInDone(
	context: BrowserContext,
	page: BrowserCollectContext["page"],
): Promise<boolean> {
	return (
		(await hasAnthropicSessionCookie(context)) &&
		(await isOnClaude(page)) &&
		(await fetchOrganizations(page)).status === 200
	);
}

async function isOnClaude(
	page: BrowserCollectContext["page"],
): Promise<boolean> {
	try {
		return (await page.evaluate(() => location.origin)) === CLAUDE_ORIGIN;
	} catch {
		return false;
	}
}

async function hasAnthropicSessionCookie(
	context: BrowserContext,
): Promise<boolean> {
	const cookies = await context.cookies(`${CLAUDE_ORIGIN}/`);
	return cookies.some(
		(cookie) => SESSION_COOKIE.test(cookie.name) && Boolean(cookie.value),
	);
}

export async function ensureAnthropicSession({
	assist,
	autoProbeIntervalMs,
	autoProbeWindowMs,
	capture,
	completeAssistance,
	context,
	now,
	page,
	sendInteraction,
}: Pick<
	EnsureSessionArgs,
	| "assist"
	| "capture"
	| "completeAssistance"
	| "context"
	| "page"
	| "sendInteraction"
> & {
	readonly autoProbeIntervalMs?: number;
	readonly autoProbeWindowMs?: number;
	readonly now?: () => number;
}): Promise<void> {
	await manualBrowserLogin({
		assist,
		...(autoProbeIntervalMs === undefined ? {} : { autoProbeIntervalMs }),
		...(autoProbeWindowMs === undefined ? {} : { autoProbeWindowMs }),
		...(capture ? { capture } : {}),
		completeAssistance,
		isProbeSuccessful: (isLive: boolean) => isLive,
		message: ANTHROPIC_BROWSER_LOGIN_ASSISTANCE_MESSAGE,
		...(now ? { now } : {}),
		page,
		probe: () => probeAnthropicSession({ context, page }),
		readinessProbe: (handoffPage) =>
			isAnthropicSignInDone(context, handoffPage),
		readinessProbeOnHandoffPage: true,
		sendInteraction,
		timeoutSeconds: 1800,
	});
}

/** The signed-in user's menu was the legacy collector's name and plan source. */
async function readBrowserProfile(
	page: BrowserCollectContext["page"],
): Promise<{
	name: string | null;
	plan: string | null;
}> {
	try {
		return await page.evaluate(() => {
			const clean = (value: string | null | undefined) =>
				value?.replace(/\s+/g, " ").trim() || null;
			const button = document.querySelector(
				'button[data-testid="user-menu-button"]',
			);
			const name = clean(button?.querySelector("span")?.textContent);
			const plan =
				Array.from(button?.querySelectorAll("span") ?? [])
					.map((span) => clean(span.textContent))
					.find((value) => value !== null && value !== name) ?? null;
			return { name, plan };
		});
	} catch {
		return { name: null, plan: null };
	}
}

// Bounded run budget for the export-poll loop. Generous but finite: a
// connector run must not block forever (spec-collection-profile.md §5:
// "a connector running unattended must either complete or emit a clear
// signal; it must not hang"). If the export isn't ready inside this
// budget, the run checkpoints and returns a retryable SKIP_RESULT rather
// than blocking past it. Mirrors the legacy connector's MAX_WAIT_MS.
//
// Env-overridable (matching the repo's existing timeout-override
// convention — see connectors/google_messages/index.ts,
// connectors/slack/index.ts) so integration tests can drive the
// never-ready path in milliseconds instead of the real 10-minute budget.
const MAX_POLL_WAIT_MS =
	Number(process.env.PDPP_ANTHROPIC_MAX_POLL_WAIT_MS) || 10 * 60 * 1000;
const POLL_INTERVAL_MS =
	Number(process.env.PDPP_ANTHROPIC_POLL_INTERVAL_MS) || 15_000;
const DOWNLOAD_TIMEOUT_MS =
	Number(process.env.PDPP_ANTHROPIC_DOWNLOAD_TIMEOUT_MS) || 180_000;

/** A conversation larger than this many UTF-16 units is read incrementally
 * instead of being buffered whole. */
const OVERSIZE_PARENT_UNITS = 16 * 1024 * 1024;
/** Top-level conversation fields read from an oversized parent. */
const CONVERSATION_SCAN_FIELDS: ReadonlySet<string> = new Set([
	"uuid",
	"id",
	"name",
	"summary",
	"created_at",
	"updated_at",
	"project_uuid",
	"is_starred",
]);

const CONVERSATIONS_STREAM = "conversations";
const ACCOUNT_PROFILE_STREAM = "account_profile";
const ACCOUNT_PLAN_STREAM = "account_plan";
const MESSAGES_STREAM = "messages";
const PROJECTS_STREAM = "projects";
const PROJECT_DOCUMENTS_STREAM = "project_documents";
export type AnthropicZipEntryChunkReader = (
	entryName: string,
	offset: number,
	length: number,
) => Promise<string>;

/** Why a raw source envelope has no blob: its UTF-8 size is over the host
 * blob cap. Named in the run diagnostic. */
const ENVELOPE_OMITTED_REASON = "source_envelope_exceeds_host_blob_cap";
const TEXT_ABSENT_CAP_REASON = "content_exceeds_host_blob_cap";
const TEXT_ABSENT_NO_HOST_BLOB_REASON = "host_blob_store_unavailable";
/** A text field passed the inline cap on a record that has no blob for it. */
const FIELD_ABSENT_REASON = "exceeds_inline_cap";

/** The buffered source envelope as a blob, or null when it passes the host
 * blob cap. */
function spoolSourceRecord(
	source: SourceRecordEnvelope,
	maxBytes = HOST_BLOB_MAX_BYTES,
): Promise<SpooledBlob | null> {
	return spoolEnvelopeText(
		source.stream,
		source.record_key,
		JSON.stringify(source),
		maxBytes,
	);
}

/** Text chunks of `[start, end)` of one export entry. */
async function* entryRangeChunks(
	readChunk: AnthropicZipEntryChunkReader,
	entry: { name: string; size: number },
	start: number,
	end: number,
): AsyncGenerator<string> {
	const reader = createPipelinedJsonEntryReader(readChunk, entry, start, end);
	for (let offset = start; offset < end; ) {
		const text = await reader(
			entry.name,
			offset,
			Math.min(JSON_ENTRY_READ_CHUNK_UNITS, end - offset),
		);
		if (!text || text.length > end - offset)
			throw new Error("invalid bounded conversation reread");
		yield text;
		offset += text.length;
	}
}

const ALL_STREAMS = [
	ACCOUNT_PROFILE_STREAM,
	ACCOUNT_PLAN_STREAM,
	CONVERSATIONS_STREAM,
	MESSAGES_STREAM,
	PROJECTS_STREAM,
	PROJECT_DOCUMENTS_STREAM,
];
const EXPORT_STREAMS = ALL_STREAMS.filter(
	(stream) => stream !== ACCOUNT_PLAN_STREAM,
);

const EXPORT_ZIP_POLICY: ZipReadPolicy = {
	// The official export can legitimately hold many project files plus one
	// conversations.json; generous but bounded, matching the legacy
	// connector's documented real-world size (33 MB for 442 conversations).
	maxEntries: 20_000,
	maxEntryUncompressedBytes: 512 * 1024 * 1024,
	maxTotalUncompressedBytes: 2 * 1024 * 1024 * 1024,
};

// ─── STATE shape ────────────────────────────────────────────────────────
//
// Only the OLD (single-nonce) export format is resumable across runs via
// STATE — see the module header's "RESUMABILITY: OLD vs NEW FORMAT
// DIFFERS" note. The new manifest format's per-part `export_url` values
// are one-shot secrets and are NEVER written to STATE
// (spec-collection-profile.md §5), so there is no `pending_manifest`
// STATE shape to resume from; a manifest is fully consumed or fully lost
// within the run that requested it.

interface PendingExportState {
	organization_id: string;
	nonce: string;
	requested_at: string;
}

interface AnthropicCursorState {
	pending_export?: PendingExportState;
	/** The export whose archive was last parsed successfully. */
	consumed_export?: PendingExportState;
	/** When this connector last sent `POST export_data` (each one emails
	 * the user). Drives the EXPORT_REQUEST_MIN_INTERVAL_MS rate limit. */
	last_export_requested_at?: string;
	/** Set from a 429 Retry-After: no `POST export_data` before this time. */
	export_retry_not_before?: string;
	/** The workspaces whose exports were requested, the latest one last. */
	export_workspaces?: string[];
	synced_at?: string;
}

/** After this time a request that gave no file is replaced. Claude can take
 * more than a day to prepare an export, and the link then works for 24 h
 * (https://support.claude.com/en/articles/9450526-export-your-claude-data). */
const EXPORT_REPLACE_AFTER_MS = 48 * 60 * 60 * 1000;

/** Claude emails the user for every export request, so request at most
 * once per 24 h. A pending export is still resumed at any time. */
const EXPORT_REQUEST_MIN_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Dev-only override of the request interval, in ms, for manual testing.
 * Off by default. Ignored when `PDPP_RUN_ID` is set: every host-supervised
 * run (Desktop dev or stable, the reference server) sets it and passes a
 * cleared environment, so the override can only apply to a hand-run
 * connector process. */
export const DEV_EXPORT_MIN_INTERVAL_ENV =
	"PDPP_ANTHROPIC_DEV_EXPORT_MIN_INTERVAL_MS";

export function exportRequestMinIntervalMs(
	env: NodeJS.ProcessEnv = process.env,
): number {
	const override = env[DEV_EXPORT_MIN_INTERVAL_ENV];
	if (override === undefined || override === "" || env.PDPP_RUN_ID?.trim()) {
		return EXPORT_REQUEST_MIN_INTERVAL_MS;
	}
	const ms = Number(override);
	return Number.isFinite(ms) && ms >= 0 ? ms : EXPORT_REQUEST_MIN_INTERVAL_MS;
}

function readStreamCursor(
	state: Record<string, unknown>,
	stream: string,
): AnthropicCursorState {
	const cursor = state[stream];
	if (typeof cursor !== "object" || cursor === null || Array.isArray(cursor)) {
		return {};
	}
	return cursor as AnthropicCursorState;
}

/** One export serves every stream, but hosts take a position only for a
 * requested one. So the request is saved with the first requested stream here,
 * and is read back from wherever the latest one stands. */
const EXPORT_CURSOR_STREAMS = [
	CONVERSATIONS_STREAM,
	MESSAGES_STREAM,
	PROJECTS_STREAM,
	PROJECT_DOCUMENTS_STREAM,
	ACCOUNT_PROFILE_STREAM,
];

function readExportCursor(
	state: Record<string, unknown>,
	saveStream: string,
): AnthropicCursorState {
	const time = (value: string | undefined) => Date.parse(value ?? "") || 0;
	// Oldest first; the sort is stable, so `conversations` wins an equal time.
	const cursors = EXPORT_CURSOR_STREAMS.map((stream) =>
		readStreamCursor(state, stream),
	)
		.reverse()
		.map((cursor) => ({
			cursor,
			requestedAt: Math.max(
				time(cursor.last_export_requested_at),
				time(readExportReference(cursor.pending_export)?.requested_at),
			),
		}))
		.sort((a, b) => a.requestedAt - b.requestedAt)
		.map(({ cursor }) => cursor);
	const { synced_at: _syncedAt, ...latest } = cursors.at(-1) ?? {};
	const retryNotBefore = cursors
		.map((cursor) => cursor.export_retry_not_before)
		.sort((a, b) => time(a) - time(b))
		.at(-1);
	const workspaces = cursors.reduce<string[]>(
		(seen, cursor) =>
			[
				...(Array.isArray(cursor.export_workspaces)
					? cursor.export_workspaces
					: []),
				readExportReference(cursor.consumed_export)?.organization_id,
				readExportReference(cursor.pending_export)?.organization_id,
			].reduce(withLatestWorkspace, seen),
		[],
	);
	const syncedAt = readStreamCursor(state, saveStream).synced_at;
	return {
		...latest,
		...(retryNotBefore === undefined
			? {}
			: { export_retry_not_before: retryNotBefore }),
		...(workspaces.length === 0 ? {} : { export_workspaces: workspaces }),
		...(syncedAt === undefined ? {} : { synced_at: syncedAt }),
	};
}

function withLatestWorkspace(seen: string[], id: unknown): string[] {
	return typeof id === "string" && id
		? [...seen.filter((other) => other !== id), id]
		: seen;
}

function cursorWithoutExportRefs(
	cursor: AnthropicCursorState,
): AnthropicCursorState {
	const copy = { ...cursor };
	delete copy.pending_export;
	delete copy.consumed_export;
	return copy;
}

function readExportReference(
	ref: PendingExportState | undefined,
): PendingExportState | null {
	if (
		!ref ||
		typeof ref.organization_id !== "string" ||
		typeof ref.nonce !== "string" ||
		typeof ref.requested_at !== "string"
	) {
		return null;
	}
	return ref;
}

// ─── Claude API calls (in-page, cookie-authenticated) ───────────────────

interface ClaudeOrganization extends RawOrganization {
	uuid: string;
	capabilities?: string[];
}

/** Claude's answer to "which organizations can this session use". */
interface OrganizationsRead {
	/** HTTP status; 0 when Claude did not answer. */
	status: number;
	/** Null when the answer holds no organization list. */
	organizations: ClaudeOrganization[] | null;
}

async function fetchOrganizations(
	page: BrowserCollectContext["page"],
): Promise<OrganizationsRead> {
	const result = await page
		.evaluate(async () => {
			try {
				const res = await fetch("https://claude.ai/api/organizations", {
					credentials: "include",
					headers: { accept: "application/json" },
				});
				const json = res.ok ? ((await res.json()) as unknown) : null;
				return { status: res.status, json };
			} catch {
				return { status: 0, json: null };
			}
		})
		.catch(() => ({ status: 0, json: null }));
	return {
		status: result.status,
		organizations: Array.isArray(result.json)
			? (result.json as ClaudeOrganization[])
			: null,
	};
}

/** Claude refused the session itself: only signing in again helps. */
function isSessionRefused({ status }: OrganizationsRead): boolean {
	return status === 401 || status === 403;
}

async function fetchAccountId(
	page: BrowserCollectContext["page"],
): Promise<string | null> {
	return page
		.evaluate(async () => {
			try {
				const response = await fetch("https://claude.ai/api/account", {
					credentials: "include",
					headers: { accept: "application/json" },
				});
				if (!response.ok) return null;
				const account = (await response.json()) as { uuid?: unknown } | null;
				return typeof account?.uuid === "string" && account.uuid
					? account.uuid
					: null;
			} catch {
				return null;
			}
		})
		.catch(() => null);
}

/**
 * The live project count for an organization, or null when it cannot be
 * read. Claude's split export omits the projects category for an account
 * with no projects, so a complete export without that category is only an
 * empty account once the live count agrees.
 */
async function fetchProjectCount(
	page: BrowserCollectContext["page"],
	organizationId: string,
): Promise<number | null> {
	const result = await page.evaluate(async (orgId: string) => {
		try {
			const res = await fetch(
				`https://claude.ai/api/organizations/${encodeURIComponent(orgId)}/projects/count`,
				{ credentials: "include", headers: { accept: "application/json" } },
			);
			if (!res.ok) return null;
			const json = (await res.json()) as { count?: unknown } | null;
			return typeof json?.count === "number" ? json.count : null;
		} catch {
			return null;
		}
	}, organizationId);
	return typeof result === "number" &&
		Number.isSafeInteger(result) &&
		result >= 0
		? result
		: null;
}

/** Selects the chat-capable org, mirroring the legacy connector's
 * documented selection (chat, then claude_pro, then first org) — an
 * account can have several orgs, e.g. a separate API-only org, and the
 * chat/export surface only exists on the chat-capable one. */
function selectChatOrganization(
	orgs: ClaudeOrganization[],
	/** Exported before, the latest one last. The service's order can change, so
	 * the latest one still in the list goes first. */
	exportedBefore: readonly string[] = [],
): ClaudeOrganization | null {
	if (orgs.length === 0) {
		return null;
	}
	const usable = new Set(usablePlanOrganizations(orgs).map((org) => org.uuid));
	const before = exportedBefore.findLast((id) => usable.has(id));
	const read = before && orgs.find((org) => org?.uuid === before);
	if (read) return read;
	return (
		orgs.find((o) => o.capabilities?.includes("chat")) ??
		orgs.find((o) => o.capabilities?.includes("claude_pro")) ??
		orgs[0] ??
		null
	);
}

/** One entry of a new-format manifest's `data_files[]`. */
interface ManifestDataFile {
	batch_index: number;
	category: string;
	part: number;
	filename: string;
	export_url: string;
}

interface ExportManifest {
	version: string;
	total_files: number;
	data_files: ManifestDataFile[];
}

type RequestExportResult =
	| { ok: true; status: number; format: "old"; nonce: string }
	| { ok: true; status: number; format: "new"; manifest: ExportManifest }
	| {
			ok: false;
			/** HTTP status; 0 when fetch threw (network error). */
			status: number;
			format: null;
			/** Raw Retry-After header, when the response had one. */
			retryAfter?: string;
			verificationRequired?: true;
			/** Claude's "confirm it's you" challenge for this refusal. */
			challengeId?: string;
			/** The emailed-code step ran and no accepted code came back. */
			verificationCodeMissing?: true;
			requestTimedOut?: true;
			exportMayHaveStarted?: true;
			pendingNonce?: string;
			/** Top-level key names (never values) of a 2xx JSON body that
			 * had neither `nonce` nor `data_files`. */
			bodyKeys?: string[];
	  };

function isManifestDataFile(v: unknown): v is ManifestDataFile {
	return (
		isPlainObject(v) &&
		typeof v.batch_index === "number" &&
		typeof v.category === "string" &&
		typeof v.part === "number" &&
		typeof v.filename === "string" &&
		typeof v.export_url === "string"
	);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * POST export_data and classify the response as the OLD single-nonce
 * format or the NEW multi-part manifest format (see module header). Both
 * are real, evidence-backed shapes — this dispatches on the response body
 * rather than assuming one, since which shape a given request gets is
 * server-controlled.
 */
async function requestExport(
	page: BrowserCollectContext["page"],
	organizationId: string,
	timeoutMs?: number,
): Promise<RequestExportResult> {
	const performRequest = async ({
		orgId,
		expiresAt,
	}: {
		orgId: string;
		expiresAt: number | undefined;
	}): Promise<RequestExportResult> => {
		const remaining =
			expiresAt === undefined
				? undefined
				: expiresAt - (performance.timeOrigin + performance.now());
		if (remaining !== undefined && remaining <= 0)
			return { ok: false, status: 0, format: null };
		const controller = new AbortController();
		const timer =
			remaining === undefined
				? undefined
				: setTimeout(() => controller.abort(), remaining);
		try {
			const res = await fetch(
				`https://claude.ai/api/organizations/${orgId}/export_data`,
				{
					method: "POST",
					credentials: "include",
					headers: { "content-type": "application/json", accept: "*/*" },
					body: "{}",
					signal: controller.signal,
				},
			);
			if (!res.ok) {
				if (res.status === 403) {
					const body: unknown = await res.json().catch(() => null);
					const error =
						typeof body === "object" && body && "error" in body
							? body.error
							: null;
					const details =
						typeof error === "object" && error && "details" in error
							? error.details
							: null;
					if (
						typeof details === "object" &&
						details &&
						"error_code" in details &&
						details.error_code === "action_verification_required"
					) {
						const challengeId =
							"challenge_id" in details &&
							typeof details.challenge_id === "string" &&
							/^[A-Za-z0-9_-]{8,64}$/.test(details.challenge_id)
								? details.challenge_id
								: undefined;
						return {
							ok: false,
							status: 403,
							format: null,
							verificationRequired: true,
							...(challengeId === undefined ? {} : { challengeId }),
						};
					}
				}
				const retryAfter = res.headers.get("retry-after");
				return {
					ok: false as const,
					status: res.status,
					format: null,
					...(retryAfter === null ? {} : { retryAfter }),
				};
			}
			let json: unknown;
			try {
				json = await res.json();
			} catch {
				return {
					ok: false as const,
					status: res.status,
					format: null,
					bodyKeys: [],
				};
			}
			if (
				typeof json === "object" &&
				json !== null &&
				typeof (json as { nonce?: unknown }).nonce === "string"
			) {
				return {
					ok: true as const,
					status: res.status,
					format: "old" as const,
					nonce: (json as { nonce: string }).nonce,
				};
			}
			if (
				typeof json === "object" &&
				json !== null &&
				Array.isArray((json as { data_files?: unknown }).data_files)
			) {
				return {
					ok: true as const,
					status: res.status,
					format: "new" as const,
					manifest: json as ExportManifest,
				};
			}
			return {
				ok: false as const,
				status: res.status,
				format: null,
				bodyKeys:
					typeof json === "object" && json !== null && !Array.isArray(json)
						? Object.keys(json).sort()
						: [],
			};
		} catch {
			return {
				ok: false,
				status: 0,
				format: null,
				exportMayHaveStarted: true,
				...(controller.signal.aborted ? { requestTimedOut: true } : {}),
			};
		} finally {
			clearTimeout(timer);
		}
	};
	return page.evaluate(performRequest, {
		orgId: organizationId,
		expiresAt:
			timeoutMs === undefined
				? undefined
				: performance.timeOrigin + performance.now() + timeoutMs,
	});
}

/**
 * POST one step of Claude's "confirm it's you" challenge from the page:
 * `start` emails the owner an 8-digit code, `verify` with `{code}` turns it
 * into a grant. Resolves whether Claude answered 2xx and, for `verify`,
 * reported the challenge verified.
 */
async function postExportChallenge(
	page: BrowserCollectContext["page"],
	challengeId: string,
	step: "start" | "verify",
	timeoutMs: number,
	code?: string,
): Promise<boolean> {
	const answered = await withDeadline(
		page.evaluate(
			async ({ id, step, code, timeoutMs }) => {
				try {
					const res = await fetch(
						`https://claude.ai/api/auth/action_verification/challenges/${id}/${step}`,
						{
							method: "POST",
							credentials: "include",
							headers: { "content-type": "application/json", accept: "*/*" },
							body: JSON.stringify(code === undefined ? {} : { code }),
							signal: AbortSignal.timeout(timeoutMs),
						},
					);
					if (!res.ok) return false;
					if (step === "start") return true;
					const body: unknown = await res.json().catch(() => null);
					return (
						typeof body === "object" &&
						body !== null &&
						"status" in body &&
						body.status === "verified"
					);
				} catch {
					return false;
				}
			},
			{ id: challengeId, step, code, timeoutMs },
		),
		timeoutMs + EXPORT_POST_RECEIPT_TRANSPORT_MS,
	).catch(() => false);
	return answered === true;
}

/** Retry-After is delta-seconds or an HTTP-date (RFC 9110 §10.2.3). */
function parseRetryAfterSeconds(
	value: string | undefined,
	nowMs: number,
): number | null {
	if (value === undefined) return null;
	const trimmed = value.trim();
	let seconds: number;
	if (/^\d+$/.test(trimmed)) {
		seconds = Number(trimmed);
	} else {
		const dateMs = Date.parse(trimmed);
		if (Number.isNaN(dateMs)) return null;
		seconds = Math.max(0, Math.ceil((dateMs - nowMs) / 1000));
	}
	// A huge value would overflow Date; no wait is honored past 7 days.
	return Math.min(seconds, MAX_RETRY_AFTER_SECONDS);
}

const MAX_RETRY_AFTER_SECONDS = 7 * 24 * 60 * 60;

interface ExportRequestFailure {
	reason:
		| "export_rate_limited"
		| "export_auth_rejected"
		| "export_verification_required"
		| "export_response_unrecognized"
		| "export_request_failed";
	message: string;
	recoveryHint: { action: string; retryable: boolean };
	diagnostics: Record<string, number | string | string[]>;
	/** ISO time before which no new export may be requested. */
	retryNotBefore?: string;
	/** Claude answered 2xx, so it may have started an export and emailed
	 * the owner: the request counts for the 24 h interval. */
	exportMayHaveStarted?: boolean;
}

/** Map a failed `POST export_data` to a reason code and safe structured
 * diagnostics, so a rate limit, an auth rejection and a changed response
 * shape are distinguishable without reading the message text. */
export function classifyExportRequestFailure(
	req: Extract<RequestExportResult, { ok: false }>,
	nowMs: number,
): ExportRequestFailure {
	const status = req.status;
	if (req.verificationRequired) {
		return {
			reason: "export_verification_required",
			message: req.verificationCodeMissing
				? EXPORT_CODE_NOT_ENTERED
				: EXPORT_VERIFICATION_INSTRUCTION,
			recoveryHint: { action: "retry_by_runtime", retryable: true },
			diagnostics: { http_status: status },
		};
	}
	if (status === 429) {
		const retryAfter = parseRetryAfterSeconds(req.retryAfter, nowMs);
		if (retryAfter === null) {
			// No Retry-After: wait the normal request interval, not zero.
			const retryNotBefore = new Date(
				nowMs + EXPORT_REQUEST_MIN_INTERVAL_MS,
			).toISOString();
			return {
				reason: "export_rate_limited",
				message:
					"Claude rate-limited the export request (HTTP 429) and gave no " +
					`Retry-After. A new one is not sent before ${retryNotBefore}.`,
				recoveryHint: { action: "retry_by_runtime", retryable: true },
				diagnostics: { http_status: status, retry_not_before: retryNotBefore },
				retryNotBefore,
			};
		}
		const retryNotBefore = new Date(nowMs + retryAfter * 1000).toISOString();
		return {
			reason: "export_rate_limited",
			message:
				"Claude rate-limited the export request (HTTP 429). A new one is " +
				`not sent before ${retryNotBefore}.`,
			recoveryHint: { action: "retry_by_runtime", retryable: true },
			diagnostics: {
				http_status: status,
				retry_after: retryAfter,
				retry_not_before: retryNotBefore,
			},
			retryNotBefore,
		};
	}
	if (status === 401 || status === 403) {
		return {
			reason: "export_auth_rejected",
			message: `Claude rejected the export request (HTTP ${status}).`,
			recoveryHint: { action: "refresh_credentials", retryable: false },
			diagnostics: { http_status: status },
		};
	}
	if (req.bodyKeys !== undefined) {
		return {
			reason: "export_response_unrecognized",
			message:
				`Claude answered the export request (HTTP ${status}) with a body ` +
				"that has neither nonce nor data_files.",
			recoveryHint: { action: "retry_on_connector_upgrade", retryable: false },
			diagnostics: { http_status: status, body_keys: req.bodyKeys },
			exportMayHaveStarted: status >= 200 && status < 300,
		};
	}
	return {
		reason: "export_request_failed",
		message: req.requestTimedOut
			? "Claude did not answer the export request in time. A later sync can try again."
			: `Could not start the Claude export (HTTP ${status}).`,
		recoveryHint: { action: "retry_by_runtime", retryable: true },
		diagnostics: { http_status: status },
	};
}

function exportDownloadUrl(organizationId: string, nonce: string): string {
	return `${CLAUDE_ORIGIN}/export/${organizationId}/download/${nonce}`;
}

// ─── Download + parse ────────────────────────────────────────────────────

interface ExportAttemptResult {
	ready: boolean;
	zipPath?: string;
	cleanup?: () => Promise<void>;
	/** The provider refused the link because it was already used. */
	linkSpent?: Error;
}

/**
 * A runtime's download binding sets this `code` on the error it throws when
 * Claude refuses an export link because it was already used. Claude issues
 * each link once, so that export can never be downloaded again. Desktop
 * Playwright cannot tell this apart from "not ready yet" and never sets it.
 */
export const EXPORT_LINK_SPENT = "export_link_spent";

function isExportLinkSpent(error: unknown): error is Error {
	return (
		error instanceof Error &&
		(error as Error & { code?: unknown }).code === EXPORT_LINK_SPENT
	);
}

/**
 * One poll attempt: navigate to the download URL and wait briefly for a
 * `download` event. If the export isn't ready yet, Claude's SPA re-renders
 * the shell instead of firing a download — `ready: false`, caller polls
 * again. Uses attachDownloadQueue + savePlaywrightDownload (the runtime's
 * download seams) rather than hand-rolled fetch+fs, per the task's
 * "don't reinvent" instruction.
 */
async function attemptDownload(
	page: BrowserCollectContext["page"],
	downloadUrl: string,
): Promise<ExportAttemptResult> {
	const queue = attachDownloadQueue(page);
	try {
		const navigation = page
			.goto(downloadUrl, { waitUntil: "commit", timeout: DOWNLOAD_TIMEOUT_MS })
			.catch((): undefined => undefined);
		const download = await queue
			.waitForNextDownload({ timeoutMs: DOWNLOAD_TIMEOUT_MS })
			.catch((): null => null);
		await navigation;
		if (!download) {
			return { ready: false };
		}
		const dir = await mkdtemp(join(tmpdir(), "pdpp-anthropic-export-"));
		const zipPath = join(dir, "export.zip");
		try {
			await savePlaywrightDownload(download, zipPath);
		} catch (error) {
			await rm(dir, { recursive: true, force: true });
			if (isExportLinkSpent(error)) return { ready: false, linkSpent: error };
			throw error;
		}
		return {
			ready: true,
			zipPath,
			cleanup: () => rm(dir, { recursive: true, force: true }),
		};
	} finally {
		queue.detach();
	}
}

interface ProjectZipFile {
	name: string;
	json: unknown;
}

function isManifestContentCategory(category: string | undefined) {
	return category === "conversations" || category === "projects";
}

/** Which source could contain records this connector reads? Content parts
 * are classified by JSON shape. A flat archive has fixed entry names. */
function exportEntrySource(name: string, category?: string) {
	if (category === "light_metadata" || category === undefined) {
		if (name === "users.json") return "light_metadata";
		if (category !== undefined) return undefined;
		if (name === "conversations.json") return "conversations";
		if (name.startsWith("projects/") && name.endsWith(".json"))
			return "projects";
	}
	if (isManifestContentCategory(category)) return category;
	return undefined;
}

const completeZipDirectory = { requireCompleteCentralDirectory: true };

type ExportZipEntry = ReturnType<typeof readZipEntriesFromFile>[number] & {
	size?: number;
};

function zipEntryJson(entry: ExportZipEntry): unknown {
	return safeJsonParse(entry.data().toString("utf8"));
}

function zipEntryDescriptor(entry: ExportZipEntry) {
	return { name: entry.name, size: entry.size ?? entry.uncompressedSize };
}

async function chunkedZipEntryJson(
	entry: ExportZipEntry,
	readChunk: AnthropicZipEntryChunkReader,
): Promise<unknown> {
	const descriptor = zipEntryDescriptor(entry);
	const reader = createPipelinedJsonEntryReader(readChunk, descriptor);
	const parts: string[] = [];
	try {
		for (let offset = 0; offset < descriptor.size; ) {
			const length = Math.min(
				JSON_ENTRY_READ_CHUNK_UNITS,
				descriptor.size - offset,
			);
			const part = await reader(entry.name, offset, length);
			parts.push(part);
			offset += part.length;
		}
	} catch (error) {
		if (!(error instanceof InvalidJsonEntryReadError)) throw error;
		return null;
	}
	return safeJsonParse(parts.join(""));
}

/** Exported for the offline real-export driver (see report) and tests only
 * — never called from a network/network-adjacent code path outside index.ts
 * itself. Reads local ZIP bytes; no I/O beyond the given file descriptor. */
export function readExportZip(zipPath: string): {
	conversationsJson: unknown;
	projectFiles: ProjectZipFile[];
	userFiles: unknown[];
	/** True only when root `conversations.json` exists and parses to an
	 * array. A missing entry is NOT an empty account. */
	recognized: boolean;
	/** Every entry name in the archive (names only, never content). */
	entryNames: string[];
} {
	const fd = openSync(zipPath, "r");
	try {
		const fileSize = statSync(zipPath).size;
		const entries = readZipEntriesFromFile(
			fd,
			fileSize,
			EXPORT_ZIP_POLICY,
			completeZipDirectory,
		);
		const conversationsEntry = entries.find(
			(e) => exportEntrySource(e.name) === "conversations",
		);
		const conversationsJson = conversationsEntry
			? zipEntryJson(conversationsEntry)
			: null;
		const projectFiles = entries
			.filter((e) => exportEntrySource(e.name) === "projects")
			.map((e) => ({
				name: e.name,
				json: zipEntryJson(e),
			}));
		const usersEntry = entries.find(
			(e) => exportEntrySource(e.name) === "light_metadata",
		);
		return {
			conversationsJson,
			projectFiles,
			userFiles: usersEntry ? [zipEntryJson(usersEntry)] : [],
			recognized: Array.isArray(conversationsJson),
			entryNames: entries.map((e) => e.name),
		};
	} finally {
		closeSync(fd);
	}
}

/** PageShim supplies archive metadata and a bounded reader instead of JSON
 * values. Keep this adapter here so the collector stays independent of the
 * host bridge; Desktop continues to use readExportZip above. */
async function readExportZipMetadata(
	zipPath: string,
	readChunk: AnthropicZipEntryChunkReader,
): Promise<{
	conversationsEntry: { name: string; size: number } | null;
	projectFiles: ProjectZipFile[];
	userFiles: unknown[];
	entryNames: string[];
}> {
	const fd = openSync(zipPath, "r");
	try {
		const entries = readZipEntriesFromFile(
			fd,
			statSync(zipPath).size,
			EXPORT_ZIP_POLICY,
			completeZipDirectory,
		);
		const conversationsEntry = entries.find(
			(entry) => exportEntrySource(entry.name) === "conversations",
		);
		const projectFiles: ProjectZipFile[] = [];
		for (const entry of entries) {
			if (exportEntrySource(entry.name) === "projects") {
				projectFiles.push({
					name: entry.name,
					json: await chunkedZipEntryJson(entry, readChunk),
				});
			}
		}
		const usersEntry = entries.find(
			(entry) => exportEntrySource(entry.name) === "light_metadata",
		);
		return {
			conversationsEntry: conversationsEntry
				? zipEntryDescriptor(conversationsEntry)
				: null,
			projectFiles,
			userFiles: usersEntry
				? [await chunkedZipEntryJson(usersEntry, readChunk)]
				: [],
			entryNames: entries.map((entry) => entry.name),
		};
	} finally {
		closeSync(fd);
	}
}

/**
 * Read every `.json` entry out of one downloaded multi-part manifest ZIP.
 * Unlike `readExportZip` (old format), this does not assume a single fixed
 * entry name — a content category ZIP holds one or more `.json` entries (verified
 * layout per category in parsers.ts's module comment). Every `.json` entry
 * is returned for `classifyManifestPartEntries` to sort by category and
 * content shape.
 *
 * Exported for the offline real-export driver (see report) and tests only
 * — see readExportZip's note above.
 */
export function readManifestPartZip(
	zipPath: string,
	category?: string,
): ManifestPartFile[] {
	const fd = openSync(zipPath, "r");
	try {
		const fileSize = statSync(zipPath).size;
		const entries = readZipEntriesFromFile(
			fd,
			fileSize,
			EXPORT_ZIP_POLICY,
			completeZipDirectory,
		);
		return entries
			.filter((entry) =>
				category === undefined
					? entry.name.endsWith(".json")
					: exportEntrySource(entry.name, category),
			)
			.map((entry) => ({
				name: entry.name,
				json: entry.name.endsWith(".json") ? zipEntryJson(entry) : null,
			}));
	} finally {
		closeSync(fd);
	}
}

/** PageShim entries have metadata only; read their JSON through the active
 * shell handle instead of the ZIP compatibility entry's empty `data()` stub. */
async function readManifestPartZipChunks(
	zipPath: string,
	readChunk: AnthropicZipEntryChunkReader,
	category: string,
): Promise<ManifestPartFile[]> {
	const fd = openSync(zipPath, "r");
	try {
		const entries = readZipEntriesFromFile(
			fd,
			statSync(zipPath).size,
			EXPORT_ZIP_POLICY,
			completeZipDirectory,
		);
		const result: ManifestPartFile[] = [];
		for (const entry of entries) {
			if (!exportEntrySource(entry.name, category)) continue;
			result.push({
				name: entry.name,
				json: entry.name.endsWith(".json")
					? await chunkedZipEntryJson(entry, readChunk)
					: null,
			});
		}
		return result;
	} finally {
		closeSync(fd);
	}
}

/** A nonce download larger than this is never a manifest. */
const MAX_MANIFEST_BYTES = 1024 * 1024;

/**
 * Claude's nonce download can deliver the split-export manifest JSON
 * (`{ data_files: [...] }`) instead of one ZIP. The owner's 2026-09-22
 * export arrived this way: a `manifest-<org>-...json` file plus one ZIP per
 * category. Returns the manifest, or null when the file is a ZIP or any
 * other content. Exported for tests only.
 */
export function readManifestDownload(path: string): ExportManifest | null {
	const size = statSync(path).size;
	if (size === 0 || size > MAX_MANIFEST_BYTES) {
		return null;
	}
	const bytes = readFileSync(path);
	if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
		return null;
	}
	const json = safeJsonParse(bytes.toString("utf8"));
	if (!isPlainObject(json) || !Array.isArray(json.data_files)) {
		return null;
	}
	return json as unknown as ExportManifest;
}

function safeJsonParse(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

// ─── Multi-part manifest download (new format) ─────────────────────────

type ManifestPartDownloadResult = { category: string } & (
	| { outcome: "downloaded"; entries: ManifestPartFile[] }
	| { outcome: "download_failed"; entries: readonly [] }
);

/** Both content categories feed all four content streams by shape. */
function manifestPartFeedsStream(category: string, stream: string): boolean {
	if (category === "light_metadata") return stream === ACCOUNT_PROFILE_STREAM;
	return (
		isManifestContentCategory(category) &&
		(stream === CONVERSATIONS_STREAM ||
			stream === MESSAGES_STREAM ||
			stream === PROJECTS_STREAM ||
			stream === PROJECT_DOCUMENTS_STREAM)
	);
}

/**
 * A content category is the source of its own two streams. Records of the other
 * group can turn up in it, but a run that left its own two out does not need it.
 */
function manifestPartIsNeeded(
	category: string,
	requested: Map<string, unknown>,
): boolean {
	if (category === "conversations") {
		return (
			requested.has(CONVERSATIONS_STREAM) || requested.has(MESSAGES_STREAM)
		);
	}
	if (category === "projects") {
		return (
			requested.has(PROJECTS_STREAM) || requested.has(PROJECT_DOCUMENTS_STREAM)
		);
	}
	return true;
}

/**
 * Download and read one manifest part. Each `export_url` is one-shot
 * (navigating to an already-used or expired one is expected to 403 or
 * simply not fire a `download` event) — that is a normal, anticipated
 * outcome here, not a bug, and is reported as `download_failed` rather
 * than thrown.
 */
async function downloadManifestPart(
	page: BrowserCollectContext["page"],
	dataFile: ManifestDataFile,
	readChunk?: AnthropicZipEntryChunkReader,
	hasPartialArchive?: (path: string) => boolean,
): Promise<ManifestPartDownloadResult> {
	const { category } = dataFile;
	const failed = { category, outcome: "download_failed", entries: [] } as const;
	try {
		const attempt = await attemptDownload(page, dataFile.export_url);
		try {
			if (
				!attempt.ready ||
				!attempt.zipPath ||
				hasPartialArchive?.(attempt.zipPath)
			)
				return failed;
			const entries = readChunk
				? await readManifestPartZipChunks(attempt.zipPath, readChunk, category)
				: readManifestPartZip(attempt.zipPath, category);
			return { category, outcome: "downloaded", entries };
		} finally {
			await attempt.cleanup?.();
		}
	} catch (error) {
		if (readChunk && !(error instanceof HostArchiveReadError)) throw error;
		// An unreadable part proves no boundary. Keep its URL, path and contents private.
		return failed;
	}
}

// ─── Retryable SKIP_RESULT helpers ───────────────────────────────────────

async function emitPendingSkip(
	emit: (msg: EmittedMessage) => Promise<void>,
	requested: Map<string, unknown>,
	message: string,
): Promise<void> {
	for (const stream of EXPORT_STREAMS) {
		if (!requested.has(stream)) {
			continue;
		}
		await emit({
			type: "SKIP_RESULT",
			stream,
			reason: "export_pending",
			message,
			recovery_hint: { action: "retry_by_runtime", retryable: true },
		});
	}
}

/** At most this many entry names go into one PROGRESS event: names from an
 * unknown layout can hold user-written titles, and an archive can hold
 * thousands of entries. */
const MAX_REPORTED_ENTRY_NAMES = 50;

function hasReadableProfileMetadata(
	status: ReturnType<typeof resolveExportedProfile>["metadataStatus"],
): boolean {
	return status !== "absent" && status !== "malformed";
}

function unverifiedProfileSkip(
	delivered: boolean,
): Extract<EmittedMessage, { type: "SKIP_RESULT" }> {
	const outcome = delivered
		? "The profile is partial and was not checkpointed."
		: "The profile was not imported or checkpointed.";
	return {
		type: "SKIP_RESULT",
		stream: ACCOUNT_PROFILE_STREAM,
		reason: "account_profile_unverified",
		message: `The exported user could not be matched to the signed-in Claude account. ${outcome}`,
		recovery_hint: { action: "retry_by_runtime", retryable: true },
	};
}

/**
 * The downloaded archive has no entry this connector recognizes. A missing
 * `conversations.json` is not an empty account, so skip every selected
 * export stream, including account_profile, and emit no `synced_at`. Only entry NAMES
 * are reported, never content.
 */
async function emitLayoutUnrecognizedSkip(
	emit: (msg: EmittedMessage) => Promise<void>,
	progress: BrowserCollectContext["progress"],
	requested: Map<string, unknown>,
	entryNames: readonly string[],
	profileIdentityUnverified = false,
): Promise<void> {
	const shown = entryNames.slice(0, MAX_REPORTED_ENTRY_NAMES);
	const hidden = entryNames.length - shown.length;
	connectorDiagnostic("anthropic", "export_layout_unrecognized", {
		entry_count: entryNames.length,
		entry_names: shown.join(", ") || "(none)",
		hidden_entry_count: hidden,
	});
	await progress(
		"The Claude export did not contain conversations or projects in a format we recognize",
		{
			stream: CONVERSATIONS_STREAM,
		},
	);
	for (const stream of EXPORT_STREAMS) {
		if (!requested.has(stream)) {
			continue;
		}
		await emit(
			stream === ACCOUNT_PROFILE_STREAM && profileIdentityUnverified
				? unverifiedProfileSkip(false)
				: {
						type: "SKIP_RESULT",
						stream,
						reason: "export_layout_unrecognized",
						message:
							"The Claude export archive has no recognized conversations or projects content. " +
							"No data from the archive was imported.",
						recovery_hint: { action: "retry_by_runtime", retryable: true },
					},
		);
	}
}

/**
 * One or more manifest parts failed to download this run (one-shot URL
 * already used/expired, or the download never fired). Since the manifest
 * itself is never persisted to STATE (see module header), there is no
 * "resume the same manifest" option — the recovery hint is still
 * retryable, but the next run must request an entirely new export.
 */
async function emitManifestPartFailureSkip(
	emit: (msg: EmittedMessage) => Promise<void>,
	requested: Map<string, unknown>,
	skipped: Set<string>,
	failedParts: readonly ManifestPartDownloadResult[],
	resumableByNonce: boolean,
): Promise<void> {
	const next = resumableByNonce
		? "The export request is checkpointed, so the next run downloads the same export again if Claude still serves it."
		: "A fresh export must be requested on a later run — these part URLs cannot be reused.";
	for (const stream of EXPORT_STREAMS) {
		const relevant = failedParts.filter(({ category }) =>
			manifestPartFeedsStream(category, stream),
		);
		if (
			!requested.has(stream) ||
			skipped.has(stream) ||
			relevant.length === 0
		) {
			continue;
		}
		skipped.add(stream);
		await emit({
			type: "SKIP_RESULT",
			stream,
			reason: "export_part_download_failed",
			message: `${relevant.length} ${relevant.length === 1 ? "part" : "parts"} needed by ${stream} could not be downloaded or read. ${next}`,
			recovery_hint: { action: "retry_by_runtime", retryable: true },
		});
	}
}

// ─── Connector ────────────────────────────────────────────────────────────

// Keep the boundary between unavailable host bytes and available but invalid JSON.
class HostArchiveReadError extends Error {
	constructor() {
		super("The phone could not read the downloaded Claude archive.");
		this.name = "HostArchiveReadError";
	}
}

/**
 * The connector's full collect() logic, exported (not inlined in
 * runConnector()) so integration tests can drive it directly against a
 * fake page/context without a real browser or the stdio protocol
 * subprocess — see integration.test.ts.
 */
export async function collectAnthropic({
	page,
	requested,
	state,
	emit: hostEmit,
	emitRecord,
	isRecordSelected,
	recoveryOnly,
	detailGaps,
	progress,
	sendInteraction,
	setExportCover,
	requestEmailedCode,
	readZipEntryChunk: readHostChunk,
	hasPartialArchive,
	entriesValidated,
	storeSourceRecords = true,
	bufferMeter = new BufferMeter(),
	testOverrides,
}: BrowserCollectContext & {
	readZipEntryChunk?: AnthropicZipEntryChunkReader;
	hasPartialArchive?: (path: string) => boolean;
	entriesValidated?: boolean;
	storeSourceRecords?: boolean;
	/** Phone's native cover while the export request is in progress. */
	setExportCover?: (screen: "waiting" | "hidden") => Promise<void>;
	/** Asks the owner for the code Claude emailed. Rejects when nobody
	 * answers in `timeoutSeconds` or nobody can be asked. */
	requestEmailedCode?: (prompt: {
		message: string;
		timeoutSeconds: number;
	}) => Promise<string>;
	/** Records the largest text the oversize-parent reader held at once. */
	bufferMeter?: BufferMeter;
	/** Per-collection test seam. Production calls use the real limits and delay. */
	testOverrides?: {
		maxBufferedObjectUnits?: number;
		maxBlobBytes?: number;
		inlineTextMaxUnits?: number;
		initialDelayMs?: number;
		exportVerificationWaitMs?: number;
		exportVerificationClock?: ExportVerificationClock;
	};
}): Promise<void> {
	if (requested.size === 0) {
		return;
	}

	// For a skip without a continuation DataConnect drops the position of its
	// stream. The position of a skipped `exportStream` holds the export request
	// only, never `synced_at`, so keeping it passes over no data. Without it
	// every run would request another export, and each request emails the owner.
	// A refused sign-in needs the owner, so that skip stays a plain one.
	let exportRequestSaved = false;
	const exportStream =
		EXPORT_CURSOR_STREAMS.find((stream) => requested.has(stream)) ??
		CONVERSATIONS_STREAM;
	const emit = (message: EmittedMessage): Promise<void> =>
		hostEmit(
			exportRequestSaved &&
				message.type === "SKIP_RESULT" &&
				message.stream === exportStream &&
				typeof message.recovery_hint === "object" &&
				message.recovery_hint.action !== "refresh_credentials"
				? {
						...message,
						continuation: {
							boundary: "export request",
							considered: 0,
							covered: 0,
							owner: "runtime",
							remaining: true,
							slice_end: 0,
							slice_start: 0,
						},
					}
				: message,
		);

	const readZipEntryChunk: AnthropicZipEntryChunkReader | undefined =
		readHostChunk
			? async (name, offset, length) => {
					try {
						return await readHostChunk(name, offset, length);
					} catch (error) {
						if (error instanceof InvalidJsonEntryReadError) throw error;
						throw new HostArchiveReadError();
					}
				}
			: undefined;

	await page
		.goto(CLAUDE_HOME_URL, {
			waitUntil: "domcontentloaded",
			timeout: 30_000,
		})
		.catch((): undefined => undefined);
	const initialDelayMs = testOverrides?.initialDelayMs ?? 1500;
	if (initialDelayMs > 0) await politeDelay(initialDelayMs);
	const browserProfile = await readBrowserProfile(page);
	// One read of the signed-in account's organizations, shared by the
	// account_plan stream (plan family, creation time) and the export request
	// (which organization to export). It runs here, on the claude.ai page and
	// before any download navigation. It also says whether Claude still accepts
	// the session: without one a saved export never downloads, which looks the
	// same as an export that is not ready yet.
	const [organizationsRead, accountId] = await Promise.all([
		fetchOrganizations(page),
		requested.has(ACCOUNT_PROFILE_STREAM) ? fetchAccountId(page) : null,
	]);
	const organizations = organizationsRead.organizations ?? [];
	// The saved export request. The run updates it when it drops a spent export
	// reference or reads an export, so later STATE builds on it.
	let priorCursor = readExportCursor(state, exportStream);
	/** The other workspaces with chats: those in the list now, and those whose
	 * chats an earlier sync brought. One export holds none of them. */
	const otherWorkspaces = (organizationId: string) => {
		const listed = usablePlanOrganizations(organizations)
			.map((org) => org.uuid)
			.filter((id) => id !== organizationId);
		const readBefore = (priorCursor.export_workspaces ?? []).filter(
			(id) => id !== organizationId,
		);
		return {
			listed: listed.length,
			any:
				organizationsRead.organizations === null ||
				!hasReadablePlanOrganizationInventory(organizations) ||
				listed.length + readBefore.length > 0,
		};
	};
	const matchesExportRoster = (userFiles: readonly unknown[]): boolean => {
		if (accountId === null || userFiles.length !== 1) return false;
		const roster = userFiles[0];
		const users = isPlainObject(roster) ? roster.users : roster;
		if (!Array.isArray(users) || users.length !== 1) return false;
		const user: unknown = users[0];
		// The export request is scoped to the organization. The roster's UUID
		// also has to match the authenticated account before proving its profile.
		return isPlainObject(user) && user.uuid === accountId;
	};
	// The legacy key stays bound to the actual export org (or unchanged selector
	// in a plan-only run). Enumerating plans must never request another export.
	const emitAccountPlan = async (organizationId: string): Promise<void> => {
		if (!hasReadablePlanOrganizationInventory(organizations)) {
			await emit({
				type: "SKIP_RESULT",
				stream: ACCOUNT_PLAN_STREAM,
				reason: "parse_error",
				message: "The organization list contains an unreadable entry.",
				recovery_hint: { action: "retry_by_runtime", retryable: true },
			});
			return;
		}
		const usable = usablePlanOrganizations(organizations);
		if (!usable.some((org) => org.uuid === organizationId)) {
			await emit({
				type: "SKIP_RESULT",
				stream: ACCOUNT_PLAN_STREAM,
				reason: "organization_unavailable",
				message: "The exported organization has no readable chat plan.",
				recovery_hint: { action: "retry_by_runtime", retryable: true },
			});
			return;
		}
		// The stream claims full inventory coverage, so emit every plan or none.
		const plans = usable.map((org) =>
			buildAccountPlanRecord(org, org.uuid === organizationId),
		);
		if (
			plans.some(
				(plan) => !plan || !validateRecord(ACCOUNT_PLAN_STREAM, plan).ok,
			)
		) {
			await emit({
				type: "SKIP_RESULT",
				stream: ACCOUNT_PLAN_STREAM,
				reason: "parse_error",
				message: "An organization has no readable plan.",
				recovery_hint: { action: "retry_by_runtime", retryable: true },
			});
			return;
		}
		for (const plan of plans as Record<string, unknown>[]) {
			if (plan.plan_type === null || plan.account_created_at === null) {
				connectorDiagnostic("anthropic", "account_plan_incomplete", {
					plan_type: plan.plan_type === null ? "absent" : "read",
					account_created_at:
						plan.account_created_at === null ? "absent" : "read",
				});
			}
			await emitRecord(ACCOUNT_PLAN_STREAM, plan);
		}
		await emit(buildFullScanCoverageMessage(ACCOUNT_PLAN_STREAM, plans.length));
	};
	// The plan needs no export. A run that asks for nothing else must not request
	// one: each request emails the account owner.
	if (![...requested.keys()].some((stream) => stream !== ACCOUNT_PLAN_STREAM)) {
		const planOrganization = selectChatOrganization(
			organizations,
			priorCursor.export_workspaces,
		);
		if (isSessionRefused(organizationsRead)) {
			await skipSignedOut();
		} else if (organizationsRead.organizations === null) {
			await skipWithoutOrganizations();
		} else if (planOrganization) {
			await emitAccountPlan(planOrganization.uuid);
		} else {
			await emit({
				type: "SKIP_RESULT",
				stream: ACCOUNT_PLAN_STREAM,
				reason: "no_chat_organization",
				message:
					"No chat-capable Claude organization could be resolved from the session.",
				recovery_hint: { action: "refresh_credentials", retryable: false },
			});
		}
		return;
	}

	const wantsConversations = requested.has(CONVERSATIONS_STREAM);
	const wantsMessages = requested.has(MESSAGES_STREAM);
	const wantsProjects = requested.has(PROJECTS_STREAM);
	const wantsDocuments = requested.has(PROJECT_DOCUMENTS_STREAM);
	// The already-acquired export is selected by each record's creation time.
	// A parent's update timestamp is not proof of a child's creation time,
	// and may be missing or stale. Leave selection to the runtime at emission;
	// never use that timestamp to discard valid children or parents.
	// A sibling conversation scope must not widen messages' omission window.
	// Only a child's own usable time locates it at a point. An undated
	// child could fall anywhere between the parent's creation and update;
	// missing or invalid endpoints leave that side of the interval unbounded.
	const messagesWindow = requested.get(MESSAGES_STREAM)?.time_range;
	const messagesSinceMs = Date.parse(messagesWindow?.since ?? "");
	const messagesUntilMs = Date.parse(messagesWindow?.until ?? "");
	const messageOmissionAffectsScope = (
		childTime: number | null,
		parent: Record<string, unknown>,
	): boolean => {
		if (childTime !== null) {
			return (
				(!Number.isFinite(messagesSinceMs) || childTime >= messagesSinceMs) &&
				(!Number.isFinite(messagesUntilMs) || childTime <= messagesUntilMs)
			);
		}
		const parentCreatedMs =
			typeof parent.created_at === "string"
				? Date.parse(parent.created_at)
				: Number.NaN;
		const parentUpdatedMs =
			typeof parent.updated_at === "string"
				? Date.parse(parent.updated_at)
				: Number.NaN;
		return !(
			(Number.isFinite(messagesSinceMs) &&
				Number.isFinite(parentUpdatedMs) &&
				parentUpdatedMs < messagesSinceMs) ||
			(Number.isFinite(messagesUntilMs) &&
				Number.isFinite(parentCreatedMs) &&
				parentCreatedMs > messagesUntilMs)
		);
	};
	if ((wantsConversations || wantsProjects) && !isRecordSelected) {
		throw new Error(
			"Anthropic host blob collection requires the runtime record selector",
		);
	}

	// Source identities and delivered identities are measured independently.
	// beforeEmit is called only after runtime selection and validation; an
	// awaited emitRecord alone can also mean silently filtered or rejected.
	const rawMessageIds = new Set<string>();
	const rawConversationIds = new Set<string>();
	const deliveredMessageIds = new Set<string>();
	let completeMessages = true;
	let conversationsBoundary = false;
	let conversationsExact = true;
	let projectsExact = true;
	let documentsExact = true;
	/** What the export holds of project documents and this run could not read. */
	const unreadDocuments = { documents: 0, lists: 0 };
	let projectsExplicitEmpty = false;
	let ambiguousClassification = false;
	const rawCoverageConversationIds = new Set<string>();
	const rawProjectIds = new Set<string>();
	const rawDocumentIds = new Set<string>();
	const deliveredConversationIds = new Set<string>();
	const deliveredProjectIds = new Set<string>();
	const deliveredDocumentIds = new Set<string>();
	const unrestrictedStream = (stream: string) => {
		if (recoveryOnly || detailGaps?.length) {
			return false;
		}
		const scope = requested.get(stream);
		return (
			scope !== undefined &&
			scope.time_range === undefined &&
			scope.resources === undefined &&
			scope.fields === undefined
		);
	};
	const accountConversationIdentity = (
		parent: ReturnType<typeof parseConversationHeader>,
		hasDocs: boolean,
	) => {
		// A conversation that also carries docs is ambiguous for every stream
		// of this export, so it is noted whichever streams were requested.
		if (hasDocs) {
			ambiguousClassification = true;
		}
		if (!wantsConversations) {
			return;
		}
		if (!parent || rawCoverageConversationIds.has(parent.id)) {
			conversationsExact = false;
			return;
		}
		rawCoverageConversationIds.add(parent.id);
	};
	const accountRawConversationSource = (raw: unknown) => {
		accountConversationIdentity(
			isPlainObject(raw) && Array.isArray(raw.chat_messages)
				? parseConversationHeader(raw, 0)
				: null,
			isPlainObject(raw) && Object.hasOwn(raw, "docs"),
		);
	};
	const accountRawProject = (raw: unknown) => {
		// A project that also carries chat_messages is ambiguous the same way.
		if (isPlainObject(raw) && Object.hasOwn(raw, "chat_messages")) {
			ambiguousClassification = true;
		}
		if (!wantsProjects && !wantsDocuments) {
			return;
		}
		const parsed = isPlainObject(raw) ? parseProject(raw) : null;
		if (!isPlainObject(raw) || !parsed) {
			projectsExact = false;
			documentsExact = false;
			return;
		}
		const projectId = parsed.project.id;
		if (rawProjectIds.has(projectId)) {
			projectsExact = false;
			documentsExact = false;
			return;
		}
		rawProjectIds.add(projectId);
		// A missing, null or malformed child list is unknown, never empty.
		if (!Array.isArray(raw.docs)) {
			documentsExact = false;
			if (raw.docs !== undefined) unreadDocuments.lists += 1;
			return;
		}
		for (const rawDocument of raw.docs) {
			const document = isPlainObject(rawDocument)
				? parseProjectDocument(rawDocument, projectId)
				: null;
			if (!document || rawDocumentIds.has(document.id)) {
				documentsExact = false;
				if (!document) unreadDocuments.documents += 1;
				continue;
			}
			rawDocumentIds.add(document.id);
		}
	};
	const unrestrictedMessages = () => {
		if (recoveryOnly || detailGaps?.length) {
			return false;
		}
		for (const stream of [CONVERSATIONS_STREAM, MESSAGES_STREAM]) {
			const scope = requested.get(stream);
			if (
				scope &&
				(scope.time_range !== undefined ||
					scope.resources !== undefined ||
					scope.fields !== undefined)
			) {
				return false;
			}
		}
		return wantsMessages;
	};
	/** The message-proof side of one conversation: its identity and whether
	 * `chat_messages` is an array. Children follow via accountMessageChild. */
	const accountMessageParent = (
		parent: ReturnType<typeof parseConversationHeader>,
		chatMessagesIsArray: boolean,
	): boolean => {
		if (!wantsMessages) {
			return false;
		}
		if (!(chatMessagesIsArray && parent)) {
			completeMessages = false;
			return false;
		}
		if (rawConversationIds.has(parent.id)) {
			completeMessages = false;
		}
		rawConversationIds.add(parent.id);
		return true;
	};
	const accountMessageChild = (
		message: ReturnType<typeof parseMessage> | null,
	) => {
		if (!wantsMessages) {
			return;
		}
		if (!message || rawMessageIds.has(message.id)) {
			completeMessages = false;
			return;
		}
		rawMessageIds.add(message.id);
	};
	const accountRawConversation = async (raw: unknown) => {
		accountRawConversationSource(raw);
		if (!(wantsMessages && isPlainObject(raw))) {
			if (wantsMessages) completeMessages = false;
			return;
		}
		const { chat_messages } = raw;
		const parent = parseConversationHeader(raw, 0);
		const messagesAccounted = accountMessageParent(
			parent,
			Array.isArray(chat_messages),
		);
		if (!parent) return;
		let omittedMessages =
			!Array.isArray(chat_messages) && messageOmissionAffectsScope(null, raw);
		if (messagesAccounted && Array.isArray(chat_messages)) {
			for (const child of chat_messages) {
				const message = parseMessage(child, parent.id);
				accountMessageChild(message);
				if (
					!message &&
					messageOmissionAffectsScope(messageOmissionTimestamp(child), raw)
				)
					omittedMessages = true;
			}
		}
		if (omittedMessages)
			await reportConversationOmission(parent.id, [MESSAGES_STREAM]);
	};
	const markDelivered = (
		delivered: Set<string>,
		id: string,
		kind: "c" | "p" | "d",
	) => {
		if (delivered.has(id)) {
			if (kind === "c") conversationsExact = false;
			else if (kind === "p") projectsExact = false;
			else documentsExact = false;
		}
		delivered.add(id);
	};
	// Records whose raw envelope or text has no blob, counted per stream for
	// the run's aggregate disclosure (no ids, no titles).
	const omittedEnvelopes = { conversations: 0, projects: 0 };
	const absentText = {
		messages: { cap: 0, host: 0 },
		project_documents: { cap: 0, host: 0 },
	};
	// Text fields left absent for passing the inline cap (never cut to a
	// prefix); counted per stream as records are emitted.
	const omittedFields = {
		conversations: 0,
		projects: 0,
		messages: 0,
		project_documents: 0,
	};
	/**
	 * Emit one record whose text may pass the inline cap. The text is never
	 * truncated: over the inline cap `content` is null and the full text is a
	 * Core blob; text the host cannot store as a blob (over the cap, or no blob
	 * store) leaves `content` absent. The record is emitted in every case.
	 */
	const emitTextRecord = async (
		stream: typeof MESSAGES_STREAM | typeof PROJECT_DOCUMENTS_STREAM,
		record: { id: string; content: unknown },
		afterSelected: () => void,
	) => {
		const text = oversizeTextOf(record);
		const omitted = omittedFieldCountOf(record);
		if (text === null) {
			await emitRecord(stream, record, {
				beforeEmit: () => {
					afterSelected();
					omittedFields[stream] += omitted;
					return Promise.resolve();
				},
			});
			return;
		}
		const { content: _inline, ...rest } = record;
		let blob: SpooledBlob | null = null;
		if (!storeSourceRecords) {
			absentText[stream].host += 1;
		} else if (isRecordSelected?.(stream, record) !== false) {
			blob = await spoolJsonText(
				stream,
				record.id,
				text,
				testOverrides?.maxBlobBytes,
			);
			// TODO(pdpp-host-blob-cap): text over max_blob_bytes is omitted; revisit if the protocol raises the cap or adds multi-part blobs.
			if (!blob) absentText[stream].cap += 1;
		}
		await emitRecord(
			stream,
			blob ? { ...rest, content: null, blob_ref: blob.blob_ref } : rest,
			{
				beforeEmit: () => {
					afterSelected();
					omittedFields[stream] += omitted;
					return blob ? emit(blob.event) : Promise.resolve();
				},
			},
		);
	};
	const emitMessage = async (
		message: NonNullable<ReturnType<typeof parseMessage>>,
	) => {
		if (isRecordSelected?.(MESSAGES_STREAM, message) === false) return;
		await emitTextRecord(MESSAGES_STREAM, message, () => {
			if (deliveredMessageIds.has(message.id)) {
				completeMessages = false;
			}
			deliveredMessageIds.add(message.id);
		});
	};
	const emitSourceRecord = async (
		stream: typeof CONVERSATIONS_STREAM | typeof PROJECTS_STREAM,
		record: { id: string },
		blob: SpooledBlob | null,
		onSelected: () => void,
	) => {
		const omitted = omittedFieldCountOf(record);
		await emitRecord(
			stream,
			blob ? { ...record, blob_ref: blob.blob_ref } : record,
			{
				beforeEmit: () => {
					onSelected();
					omittedFields[stream] += omitted;
					return blob ? emit(blob.event) : Promise.resolve();
				},
			},
		);
	};
	/** The raw envelope as a blob, or null when this host stores no blobs or
	 * the envelope passes the host cap (then counted for the run report). */
	const spoolEnvelope = async (
		stream: typeof CONVERSATIONS_STREAM | typeof PROJECTS_STREAM,
		source: () => Promise<SpooledBlob | null>,
	): Promise<SpooledBlob | null> => {
		if (!storeSourceRecords) return null;
		const blob = await source();
		// TODO(pdpp-host-blob-cap): raw envelopes over max_blob_bytes are omitted; revisit if the protocol raises the cap or adds multi-part blobs.
		if (!blob) omittedEnvelopes[stream] += 1;
		return blob;
	};
	/** Aggregate disclosure of the above: run diagnostics and one owner-facing
	 * note per stream, with counts only. Not a gap and not a skip: every record
	 * is still emitted and accounted. */
	const reportOmissions = async () => {
		const plural = (n: number) => (n === 1 ? "item" : "items");
		const rows: Array<[string, number, string, string]> = [
			[
				CONVERSATIONS_STREAM,
				omittedEnvelopes.conversations,
				ENVELOPE_OMITTED_REASON,
				"too large to keep a raw copy of; the {record} imported without {it}",
			],
			[
				PROJECTS_STREAM,
				omittedEnvelopes.projects,
				ENVELOPE_OMITTED_REASON,
				"too large to keep a raw copy of; the {record} imported without {it}",
			],
			[
				MESSAGES_STREAM,
				absentText.messages.cap,
				TEXT_ABSENT_CAP_REASON,
				"too large to store; the {record} imported without the text",
			],
			[
				PROJECT_DOCUMENTS_STREAM,
				absentText.project_documents.cap,
				TEXT_ABSENT_CAP_REASON,
				"too large to store; the {record} imported without the text",
			],
			[
				MESSAGES_STREAM,
				absentText.messages.host,
				TEXT_ABSENT_NO_HOST_BLOB_REASON,
				"too large for this device to store; the {record} imported without the text",
			],
			[
				PROJECT_DOCUMENTS_STREAM,
				absentText.project_documents.host,
				TEXT_ABSENT_NO_HOST_BLOB_REASON,
				"too large for this device to store; the {record} imported without the text",
			],
			...(
				[
					CONVERSATIONS_STREAM,
					PROJECTS_STREAM,
					MESSAGES_STREAM,
					PROJECT_DOCUMENTS_STREAM,
				] as const
			).map((stream): [string, number, string, string] => [
				stream,
				omittedFields[stream],
				FIELD_ABSENT_REASON,
				"had a value too large to store; the {record} imported without that value",
			]),
		];
		for (const [stream, count, reason, what] of rows) {
			if (count === 0) continue;
			connectorDiagnostic("anthropic", "export_items_too_large", {
				stream,
				count,
				reason,
				max_bytes: HOST_BLOB_MAX_BYTES,
			});
			const label = stream.replaceAll("_", " ");
			await progress(
				`${count} ${plural(count)} of ${label} in the export ${count === 1 ? "was" : "were"} ${what
					.replace("{record}", count === 1 ? "record was" : "records were")
					.replace("{it}", count === 1 ? "it" : "them")}`,
				{ stream, count },
			);
		}
		omittedEnvelopes.conversations = 0;
		omittedEnvelopes.projects = 0;
		absentText.messages = { cap: 0, host: 0 };
		absentText.project_documents = { cap: 0, host: 0 };
		omittedFields.conversations = 0;
		omittedFields.projects = 0;
		omittedFields.messages = 0;
		omittedFields.project_documents = 0;
	};

	const persistExportRequest = async ({
		synced_at: _syncedAt,
		...bookkeeping
	}: AnthropicCursorState) => {
		// Request bookkeeping cannot change the collection watermark.
		const update = {
			type: "STATE" as const,
			stream: exportStream,
			cursor: {
				...bookkeeping,
				...(priorCursor.synced_at === undefined
					? {}
					: { synced_at: priorCursor.synced_at }),
			},
			export_request_only: true,
		};
		await emit(update);
		exportRequestSaved = true;
		priorCursor = update.cursor;
	};

	// Actual conversation omissions must also block successful checkpoints,
	// not merely withhold full-scan coverage. Successfully streamed records
	// (including envelopes too large for a raw blob) are unaffected.
	const conversationSkipped = new Set<string>();
	const reportConversationOmission = async (
		conversationId: string | null,
		streams: readonly string[],
		startOffset?: number,
	) => {
		for (const stream of streams) {
			if (!requested.has(stream)) continue;
			conversationSkipped.add(stream);
			if (stream === CONVERSATIONS_STREAM) conversationsExact = false;
			if (stream === MESSAGES_STREAM) completeMessages = false;
			await emit({
				type: "SKIP_RESULT",
				stream,
				reason:
					startOffset === undefined
						? "export_conversation_incomplete"
						: "export_oversized_conversation_incomplete",
				message:
					`Conversation ${conversationId ?? "(identity unavailable)"} could not be fully read, ` +
					`so ${stream} is incomplete and was not checkpointed.`,
				recovery_hint: {
					action: "retry_by_runtime",
					retryable: true,
				},
				diagnostics: {
					...(conversationId === null
						? {}
						: { conversation_id: conversationId }),
					...(startOffset === undefined ? {} : { source_offset: startOffset }),
				},
			});
		}
	};

	/**
	 * Emit the parsed export. Callers must first confirm the archive layout
	 * was recognized; only then is an empty result real evidence of an empty
	 * account, and only then may `synced_at` be checkpointed.
	 */
	async function emitParsed(
		parsed: ParsedExport,
		organizationId: string,
		userFiles: readonly unknown[],
		browserProfileAppliesToExport: boolean,
		exportBookkeeping: Pick<
			AnthropicCursorState,
			"consumed_export" | "last_export_requested_at" | "pending_export"
		>,
		/** In-scope manifest entries whose content matched no known shape,
		 * counted by the parent stream they would have fed. */
		unclassifiedEntries: { conversations: number; projects: number } = {
			conversations: 0,
			projects: 0,
		},
		/** The manifest has no recognized conversations source. That is not
		 * an empty account, so conversations and messages are skipped. */
		conversationsSourceMissing = false,
		/** The conversations category has no complete contiguous partition. */
		conversationsBoundaryMissing = false,
		/** The manifest has no complete projects partition. That is not proof
		 * of an empty account, so projects and project_documents are skipped. */
		projectsBoundaryMissing = false,
		manifestIncompleteStreams: readonly string[] = [],
		failedParts: readonly ManifestPartDownloadResult[] = [],
		resumableByNonce = false,
	): Promise<void> {
		const skipped = new Set(conversationSkipped);
		if (failedParts.length > 0) {
			await emitManifestPartFailureSkip(
				emit,
				requested,
				skipped,
				failedParts,
				resumableByNonce,
			);
		}
		const selectedConversations: Array<{
			record: (typeof parsed.conversations)[number];
			source: SourceRecordEnvelope;
		}> = [];
		const selectedProjects: Array<{
			record: (typeof parsed.projects)[number];
			source: SourceRecordEnvelope;
		}> = [];
		for (const [index, record] of parsed.conversations.entries()) {
			if (wantsConversations) {
				const source = parsed.conversationSources[index];
				if (!source || source.record_key !== record.id)
					throw new Error("Anthropic conversation source alignment failed");
				if (isRecordSelected?.(CONVERSATIONS_STREAM, record))
					selectedConversations.push({ record, source });
			}
		}
		if (wantsProjects) {
			for (const [index, record] of parsed.projects.entries()) {
				const source = parsed.projectSources[index];
				if (!source || source.record_key !== record.id)
					throw new Error("Anthropic project source alignment failed");
				if (isRecordSelected?.(PROJECTS_STREAM, record))
					selectedProjects.push({ record, source });
			}
		}
		let profileDelivered = false;
		if (
			requested.has(ACCOUNT_PROFILE_STREAM) &&
			!skipped.has(ACCOUNT_PROFILE_STREAM)
		) {
			const identityVerified = matchesExportRoster(userFiles);
			const profileAppliesToExport =
				browserProfileAppliesToExport || identityVerified;
			const profile = resolveExportedProfile(
				userFiles,
				browserProfile.name,
				profileAppliesToExport,
			);
			if (
				profile.metadataStatus !== "valid" ||
				!profileAppliesToExport ||
				profile.fullName === null
			) {
				connectorDiagnostic("anthropic", "account_profile_unverified", {
					metadata_status: profile.metadataStatus,
					name_source: profile.nameSource,
					outcome: !profileAppliesToExport
						? "resumed_export_owner_not_verified_browser_name_and_plan_omitted"
						: profile.fullName === null
							? "export_owner_not_verified_name_and_plan_omitted"
							: "browser_profile_belongs_to_new_export",
				});
				await progress(
					!profileAppliesToExport
						? "The signed-in Claude profile may not belong to this export, so its name and plan were not used"
						: profile.fullName === null
							? "Could not confirm which Claude account this export belongs to; profile name and plan were left out"
							: "Claude account details for this export could not be fully verified",
					{
						stream: ACCOUNT_PROFILE_STREAM,
					},
				);
			}
			await emitRecord(
				ACCOUNT_PROFILE_STREAM,
				{
					id: organizationId,
					organization_id: organizationId,
					full_name:
						profile.fullName === null
							? null
							: encodePdppSafeText(profile.fullName),
					plan:
						profileAppliesToExport &&
						profile.metadataStatus !== "mismatch" &&
						profile.metadataStatus !== "ambiguous" &&
						profile.fullName !== null &&
						browserProfile.plan !== null
							? encodePdppSafeText(browserProfile.plan)
							: null,
					name_source: profile.nameSource,
					metadata_status: profile.metadataStatus,
				},
				{
					beforeEmit: () => {
						profileDelivered = true;
						return Promise.resolve();
					},
				},
			);
			if (
				identityVerified &&
				profile.metadataStatus === "valid" &&
				profileDelivered &&
				unrestrictedStream(ACCOUNT_PROFILE_STREAM) &&
				!manifestIncompleteStreams.includes(ACCOUNT_PROFILE_STREAM)
			) {
				await emit(buildFullScanCoverageMessage(ACCOUNT_PROFILE_STREAM, 1));
			}
			if (
				!identityVerified &&
				hasReadableProfileMetadata(profile.metadataStatus) &&
				!manifestIncompleteStreams.includes(ACCOUNT_PROFILE_STREAM)
			) {
				skipped.add(ACCOUNT_PROFILE_STREAM);
				await emit(unverifiedProfileSkip(profileDelivered));
			}
		}
		if (wantsConversations) {
			for (const { record: conversation, source } of selectedConversations) {
				const blob = await spoolEnvelope(CONVERSATIONS_STREAM, () =>
					spoolSourceRecord(source, testOverrides?.maxBlobBytes),
				);
				await emitSourceRecord(CONVERSATIONS_STREAM, conversation, blob, () =>
					markDelivered(deliveredConversationIds, conversation.id, "c"),
				);
			}
		}
		if (wantsMessages) {
			for (const message of parsed.messages) {
				await emitMessage(message);
			}
		}
		if (wantsProjects) {
			for (const { record: project, source } of selectedProjects) {
				const blob = await spoolEnvelope(PROJECTS_STREAM, () =>
					spoolSourceRecord(source, testOverrides?.maxBlobBytes),
				);
				await emitSourceRecord(PROJECTS_STREAM, project, blob, () =>
					markDelivered(deliveredProjectIds, project.id, "p"),
				);
			}
		}
		if (wantsDocuments) {
			for (const doc of parsed.projectDocuments) {
				await emitTextRecord(PROJECT_DOCUMENTS_STREAM, doc, () =>
					markDelivered(deliveredDocumentIds, doc.id, "d"),
				);
			}
		}
		await reportOmissions();
		// A dropped parent item also drops its child items (a conversation's
		// messages, a project's documents). An unparseable item skips the
		// parent and child streams: a skipped stream keeps its prior snapshot
		// and gets no synced_at. A large item is not dropped: see
		// reportOmissions.
		const dropGroups: Array<[readonly string[], number]> = [
			[
				[CONVERSATIONS_STREAM, MESSAGES_STREAM],
				parsed.droppedConversations + unclassifiedEntries.conversations,
			],
			[
				[PROJECTS_STREAM, PROJECT_DOCUMENTS_STREAM],
				parsed.droppedProjects + unclassifiedEntries.projects,
			],
		];
		const deliveredCounts = new Map<string, number>([
			[ACCOUNT_PROFILE_STREAM, Number(profileDelivered)],
			[CONVERSATIONS_STREAM, deliveredConversationIds.size],
			[MESSAGES_STREAM, deliveredMessageIds.size],
			[PROJECTS_STREAM, deliveredProjectIds.size],
			[PROJECT_DOCUMENTS_STREAM, deliveredDocumentIds.size],
		]);
		const importOutcome = (stream: string) =>
			deliveredCounts.get(stream)
				? `${stream} is partial and was not checkpointed.`
				: `${stream} was not imported and was not checkpointed.`;
		for (const stream of manifestIncompleteStreams) {
			if (!requested.has(stream) || skipped.has(stream)) {
				continue;
			}
			skipped.add(stream);
			await emit({
				type: "SKIP_RESULT",
				stream,
				reason: "export_manifest_incomplete",
				message:
					"The Claude export manifest is incomplete or inconsistent, so " +
					importOutcome(stream),
				recovery_hint: {
					action: "retry_by_runtime",
					retryable: true,
				},
			});
		}
		if (conversationsSourceMissing || conversationsBoundaryMissing) {
			for (const stream of [CONVERSATIONS_STREAM, MESSAGES_STREAM]) {
				if (!requested.has(stream) || skipped.has(stream)) {
					continue;
				}
				skipped.add(stream);
				const missing = conversationsSourceMissing;
				await emit({
					type: "SKIP_RESULT",
					stream,
					reason: missing
						? "export_conversations_missing"
						: "export_conversations_incomplete",
					message:
						(missing
							? "The Claude export has no recognized conversations entry, so "
							: "The Claude export has no complete conversations partition, so ") +
						importOutcome(stream),
					recovery_hint: {
						action: "retry_by_runtime",
						retryable: true,
					},
				});
			}
		}
		if (projectsBoundaryMissing) {
			for (const stream of [PROJECTS_STREAM, PROJECT_DOCUMENTS_STREAM]) {
				if (!requested.has(stream) || skipped.has(stream)) {
					continue;
				}
				skipped.add(stream);
				await emit({
					type: "SKIP_RESULT",
					stream,
					reason: "export_projects_missing",
					message:
						"The Claude export has no complete projects category, so " +
						importOutcome(stream),
					recovery_hint: {
						action: "retry_by_runtime",
						retryable: true,
					},
				});
			}
		}
		// Only told, no SKIP_RESULT: that would hold back the list's saved time
		// for as long as the export holds one such document.
		for (const [count, one, many] of [
			[
				unreadDocuments.documents,
				"1 project document in the export could not be read and was not imported",
				"project documents in the export could not be read and were not imported",
			],
			[
				unreadDocuments.lists,
				"The documents of 1 project in the export could not be read and were not imported",
				"projects in the export have documents that could not be read and were not imported",
			],
		] as const) {
			if (!wantsDocuments || count === 0) continue;
			await progress(count === 1 ? one : `${count} ${many}`, {
				stream: PROJECT_DOCUMENTS_STREAM,
				count,
			});
		}
		for (const [streams, count] of dropGroups) {
			if (count === 0) {
				continue;
			}
			const [parent] = streams;
			const parentLabel = (parent ?? CONVERSATIONS_STREAM).replaceAll("_", " ");
			await progress(
				`${count} ${count === 1 ? "item" : "items"} of ${parentLabel} in the export could not be read and ${count === 1 ? "was" : "were"} not imported`,
				{ stream: parent ?? CONVERSATIONS_STREAM, count },
			);
			for (const stream of streams) {
				if (!requested.has(stream) || skipped.has(stream)) {
					continue;
				}
				skipped.add(stream);
				await emit({
					type: "SKIP_RESULT",
					stream,
					reason: "export_items_unparseable",
					recovery_hint: {
						action: "retry_by_runtime",
						retryable: true,
					},
					message: `${count} ${parent} item(s) in the export could not be parsed, so ${stream} is incomplete and was not checkpointed.`,
					diagnostics: { dropped_count: count },
				});
			}
		}
		// An export holds one workspace, so it proves nothing about the others.
		const others = otherWorkspaces(organizationId);
		if (others.listed > 0) {
			await progress(
				`Your Claude account has ${others.listed + 1} workspaces with chats. This sync copies one of them. ${others.listed === 1 ? "The other one is" : `The other ${others.listed} are`} not copied.`,
				{ stream: exportStream, count: others.listed },
			);
		}
		if (
			!others.any &&
			unrestrictedMessages() &&
			conversationsBoundary &&
			completeMessages &&
			!ambiguousClassification &&
			!skipped.has(MESSAGES_STREAM) &&
			rawMessageIds.size === deliveredMessageIds.size &&
			[...rawMessageIds].every((id) => deliveredMessageIds.has(id))
		) {
			await emit(
				buildFullScanCoverageMessage(MESSAGES_STREAM, rawMessageIds.size),
			);
		}
		const sameIds = (
			raw: ReadonlySet<string>,
			delivered: ReadonlySet<string>,
		) =>
			raw.size === delivered.size && [...raw].every((id) => delivered.has(id));
		// Coverage is self-measured from raw source items and the records the
		// runtime actually accepted; it is emitted once, after the stream's
		// last record.
		const conversationsProven =
			!others.any &&
			wantsConversations &&
			unrestrictedStream(CONVERSATIONS_STREAM) &&
			!ambiguousClassification &&
			conversationsBoundary &&
			conversationsExact &&
			!skipped.has(CONVERSATIONS_STREAM) &&
			sameIds(rawCoverageConversationIds, deliveredConversationIds);
		// The export's project list is whole. Documents need that much of it
		// even when `projects` is left out: then only the sending is missing, so
		// each record must still pass the check that sending would make.
		const projectListWhole =
			!others.any &&
			!ambiguousClassification &&
			projectsExact &&
			(rawProjectIds.size > 0 || projectsExplicitEmpty) &&
			(wantsProjects ||
				parsed.projects.every(
					(project) => validateRecord(PROJECTS_STREAM, project).ok,
				));
		const projectsProven =
			projectListWhole &&
			wantsProjects &&
			unrestrictedStream(PROJECTS_STREAM) &&
			!skipped.has(PROJECTS_STREAM) &&
			sameIds(rawProjectIds, deliveredProjectIds);
		const documentsProven =
			wantsDocuments &&
			(wantsProjects ? projectsProven : projectListWhole) &&
			unrestrictedStream(PROJECT_DOCUMENTS_STREAM) &&
			documentsExact &&
			!skipped.has(PROJECT_DOCUMENTS_STREAM) &&
			sameIds(rawDocumentIds, deliveredDocumentIds);
		if (conversationsProven) {
			await emit(
				buildFullScanCoverageMessage(
					CONVERSATIONS_STREAM,
					rawCoverageConversationIds.size,
				),
			);
		}
		if (projectsProven) {
			await emit(
				buildFullScanCoverageMessage(PROJECTS_STREAM, rawProjectIds.size),
			);
		}
		if (documentsProven) {
			await emit(
				buildFullScanCoverageMessage(
					PROJECT_DOCUMENTS_STREAM,
					rawDocumentIds.size,
				),
			);
		}
		const syncedAt = nowIso();
		// Documents are collected with their projects, so they are checkpointed
		// with them. An account with no projects then reports both as complete.
		for (const stream of EXPORT_CURSOR_STREAMS) {
			if (!requested.has(stream) || skipped.has(stream)) continue;
			// The profile has no position of its own.
			if (stream === ACCOUNT_PROFILE_STREAM && stream !== exportStream)
				continue;
			await emit({
				type: "STATE",
				stream,
				cursor: {
					...(stream === exportStream
						? {
								...cursorWithoutExportRefs(priorCursor),
								...exportBookkeeping,
							}
						: {}),
					synced_at: syncedAt,
				},
			});
		}
	}

	async function emitStreamingConversations(
		entry: { name: string; size: number },
		entryNames: string[],
		organizationId: string,
		userFiles: readonly unknown[],
		browserProfileAppliesToExport: boolean,
		exportBookkeeping: Pick<
			AnthropicCursorState,
			"consumed_export" | "last_export_requested_at"
		>,
		parsedProjects: ParsedExport,
		projectsBoundaryMissing: boolean,
		archiveIncomplete: boolean,
	): Promise<void> {
		if (!readZipEntryChunk)
			throw new Error("Anthropic incremental export reader is unavailable");
		const readChunk = readZipEntryChunk;
		// The conversations entry is not a JSON array. Projects do not depend
		// on it, so they still import; only an archive with no projects either
		// is unrecognized.
		const emitProjectsWithoutConversations = async () => {
			if (
				!archiveIncomplete &&
				parsedProjects.projects.length === 0 &&
				!matchesExportRoster(userFiles)
			) {
				await emitLayoutUnrecognizedSkip(
					emit,
					progress,
					requested,
					entryNames,
					hasReadableProfileMetadata(
						resolveExportedProfile(userFiles, null, false).metadataStatus,
					),
				);
				return;
			}
			conversationsBoundary = false;
			await emitParsed(
				parsedProjects,
				organizationId,
				userFiles,
				browserProfileAppliesToExport,
				exportBookkeeping,
				undefined,
				true,
				false,
				projectsBoundaryMissing,
				archiveIncomplete ? EXPORT_STREAMS : [],
			);
		};
		if (!entriesValidated) {
			try {
				// Validation consumes its own forward-only reader. Record emission
				// starts with a fresh reader even when the validated array is empty.
				await parseJsonArrayChunks(
					createPipelinedJsonEntryReader(readChunk, entry),
					entry,
					() => {},
					JSON_ENTRY_READ_CHUNK_UNITS,
				);
			} catch (error) {
				if (
					!(error instanceof InvalidJsonEntryReadError) &&
					(error as { code?: string })?.code !== "INVALID_JSON_ARRAY"
				)
					throw error;
				await emitProjectsWithoutConversations();
				return;
			}
		}
		conversationsBoundary = true;
		let droppedConversations = 0;
		const processConversation = async (raw: unknown) => {
			await accountRawConversation(raw);
			const parsed = parseConversation(raw);
			if (!parsed) {
				droppedConversations += 1;
				return;
			}
			const source: SourceRecordEnvelope = {
				format: "anthropic-source-record-v1",
				stream: "conversations",
				record_key: parsed.conversation.id,
				payload: raw as Record<string, unknown>,
			};
			if (wantsMessages) {
				for (const message of parsed.messages) await emitMessage(message);
			}
			if (
				wantsConversations &&
				isRecordSelected?.(CONVERSATIONS_STREAM, parsed.conversation)
			) {
				const blob = await spoolEnvelope(CONVERSATIONS_STREAM, () =>
					spoolSourceRecord(source, testOverrides?.maxBlobBytes),
				);
				await emitSourceRecord(
					CONVERSATIONS_STREAM,
					parsed.conversation,
					blob,
					() =>
						markDelivered(
							deliveredConversationIds,
							parsed.conversation.id,
							"c",
						),
				);
			}
		};
		/**
		 * A conversation object too large to buffer. Its fields are read in one
		 * tokenizer pass, wherever they sit in the object; its messages are
		 * reread one at a time by offset, in created_at order; its raw envelope
		 * is copied to the blob spool chunk by chunk. Nothing but one message
		 * is held at once, whatever the parent's size.
		 */
		const processOversizedConversation = async (value: {
			startOffset: number;
			endOffset: number;
		}) => {
			const chunks = (start: number, end: number) =>
				entryRangeChunks(readChunk, entry, start, end);
			let scan: Awaited<ReturnType<typeof scanConversation>>;
			try {
				scan = await scanConversation(
					chunks(value.startOffset, value.endOffset),
					value.startOffset,
					CONVERSATION_SCAN_FIELDS,
					bufferMeter,
					testOverrides?.inlineTextMaxUnits,
				);
			} catch (error) {
				// Do not swallow host/read failures or downstream sink errors.
				if (!(error instanceof InvalidConversationObjectError)) throw error;
				await reportConversationOmission(
					error.conversationId,
					[CONVERSATIONS_STREAM, MESSAGES_STREAM],
					value.startOffset,
				);
				return;
			}
			const header = Object.fromEntries(scan.fields);
			const chatMessagesIsArray = scan.chatMessages === "array";
			const conversation = parseConversationHeader(
				header,
				chatMessagesIsArray ? scan.messageCount : null,
				scan.overCap,
			);
			accountConversationIdentity(
				chatMessagesIsArray
					? parseConversationHeader(header, 0, scan.overCap)
					: null,
				scan.hasDocs,
			);
			const messagesAccounted = accountMessageParent(
				conversation,
				chatMessagesIsArray,
			);
			if (messagesAccounted && scan.omittedMessageTimes.length > 0)
				completeMessages = false;
			// The scan already saw every child. Account omissions here,
			// without rereading out-of-window messages.
			if (
				wantsMessages &&
				((!chatMessagesIsArray && messageOmissionAffectsScope(null, header)) ||
					scan.omittedMessageTimes.some((time) =>
						messageOmissionAffectsScope(time, header),
					))
			)
				await reportConversationOmission(
					conversation?.id ?? null,
					[MESSAGES_STREAM],
					value.startOffset,
				);
			if (!conversation) {
				droppedConversations += 1;
				return;
			}
			if (wantsMessages) {
				const ordered = [...scan.messageKeys].sort(
					(a, b) => a.sortTime - b.sortTime || a.index - b.index,
				);
				for (const key of ordered) {
					const parts: string[] = [];
					let units = 0;
					for await (const part of chunks(key.start, key.end)) {
						parts.push(part);
						units += part.length;
						bufferMeter.note(scan.retainedUnits + units);
					}
					// The parts and their joined copy are alive together.
					bufferMeter.note(scan.retainedUnits + 2 * units);
					const message = parseMessage(
						JSON.parse(parts.join("")),
						conversation.id,
					);
					if (messagesAccounted) accountMessageChild(message);
					if (message) await emitMessage(message);
				}
			}
			if (
				wantsConversations &&
				isRecordSelected?.(CONVERSATIONS_STREAM, conversation)
			) {
				const blob = await spoolEnvelope(CONVERSATIONS_STREAM, () =>
					spoolEnvelopeFromChunks(
						CONVERSATIONS_STREAM,
						conversation.id,
						chunks(value.startOffset, value.endOffset),
						testOverrides?.maxBlobBytes,
					),
				);
				await emitSourceRecord(CONVERSATIONS_STREAM, conversation, blob, () =>
					markDelivered(deliveredConversationIds, conversation.id, "c"),
				);
			}
		};
		try {
			await parseJsonArrayChunks(
				createPipelinedJsonEntryReader(readChunk, entry),
				entry,
				processConversation,
				JSON_ENTRY_READ_CHUNK_UNITS,
				{
					validatedEntry: Boolean(entriesValidated),
					...(entriesValidated
						? {
								maxBufferedObjectUnits:
									testOverrides?.maxBufferedObjectUnits ??
									OVERSIZE_PARENT_UNITS,
							}
						: {}),
					onOversizedObject: async (_prefix, value) => {
						await processOversizedConversation(value);
					},
				},
			);
		} catch (error) {
			if (
				!(error instanceof InvalidJsonEntryReadError) &&
				(error as { code?: string })?.code !== "INVALID_JSON_ARRAY"
			)
				throw error;
			await emitProjectsWithoutConversations();
			return;
		}
		parsedProjects.droppedConversations = droppedConversations;
		await emitParsed(
			parsedProjects,
			organizationId,
			userFiles,
			browserProfileAppliesToExport,
			exportBookkeeping,
			undefined,
			false,
			false,
			projectsBoundaryMissing,
			archiveIncomplete ? EXPORT_STREAMS : [],
		);
	}

	// Resume a pending OLD-format export from a prior run — NEVER request a
	// second export while one is already pending (would abandon the first
	// job's budget and waste Anthropic's rate limit on this account). The
	// NEW manifest format has no equivalent resume path (see module header)
	// — STATE only ever holds an old-format pending reference.
	//
	// When Claude reports the link of a resumed export as already used, or the
	// export gave no file in 48 h, the run requests a fresh export below. The
	// 24 h request interval does not apply then, unless a later request may have
	// started: without a fresh export the run has nothing to import. Claude's
	// own 429 back-off still applies.
	const pending = readExportReference(priorCursor.pending_export);
	let resumedLinkDead = false;

	if (isSessionRefused(organizationsRead)) {
		await skipSignedOut();
		return;
	}

	if (pending) {
		if ((await pollAndEmitOldFormat(pending, false)) === "done") return;
		resumedLinkDead = true;
	}

	const retryNotBefore = priorCursor.export_retry_not_before;
	if (retryNotBefore && Date.now() < Date.parse(retryNotBefore)) {
		for (const stream of ALL_STREAMS) {
			if (!requested.has(stream)) {
				continue;
			}
			await emit({
				type: "SKIP_RESULT",
				stream,
				reason: "export_rate_limited",
				message:
					"Claude rate-limited the last export request. A new one is not " +
					`sent before ${retryNotBefore}.`,
				recovery_hint: { action: "retry_by_runtime", retryable: true },
				diagnostics: { retry_not_before: retryNotBefore },
			});
		}
		return;
	}

	const lastRequestedAt = priorCursor.last_export_requested_at;
	const requestedSincePending =
		pending !== null &&
		lastRequestedAt !== undefined &&
		Date.parse(lastRequestedAt) > Date.parse(pending.requested_at);
	if (lastRequestedAt && (!resumedLinkDead || requestedSincePending)) {
		const elapsedMs = Date.now() - Date.parse(lastRequestedAt);
		const minIntervalMs = exportRequestMinIntervalMs();
		if (elapsedMs >= 0 && elapsedMs < minIntervalMs) {
			// The last export is still inside the request window. Download it
			// again instead of skipping: this costs no new email, and a run
			// that skipped a stream last time can finish it.
			const consumed = readExportReference(priorCursor.consumed_export);
			if (consumed) {
				if ((await pollAndEmitOldFormat(consumed, false)) === "done") return;
			} else {
				const nextAt = new Date(
					Date.parse(lastRequestedAt) + minIntervalMs,
				).toISOString();
				for (const stream of ALL_STREAMS) {
					if (!requested.has(stream)) {
						continue;
					}
					await emit({
						type: "SKIP_RESULT",
						stream,
						reason: "export_recently_requested",
						message:
							`A Claude export was already requested at ${lastRequestedAt}. ` +
							"Each request sends you an email, so a new one is not sent " +
							`before ${nextAt}.`,
						recovery_hint: { action: "retry_by_runtime", retryable: true },
					});
				}
				return;
			}
		}
	}

	if (organizationsRead.organizations === null) {
		await skipWithoutOrganizations();
		return;
	}
	const org = selectChatOrganization(
		organizations,
		priorCursor.export_workspaces,
	);
	if (!org) {
		await skipEveryStream((stream) => ({
			type: "SKIP_RESULT",
			stream,
			reason: "no_chat_organization",
			message:
				"No chat-capable Claude organization could be resolved from the session.",
			recovery_hint: { action: "refresh_credentials", retryable: false },
		}));
		return;
	}
	const organizationId = org.uuid;
	priorCursor.export_workspaces = withLatestWorkspace(
		priorCursor.export_workspaces ?? [],
		organizationId,
	);

	await progress("Requesting Claude data export...", {
		stream: CONVERSATIONS_STREAM,
	});
	const req = await requestExportWithVerification(organizationId);
	if (!req.ok) {
		const failure = classifyExportRequestFailure(req, Date.now());
		const exportMayHaveStarted =
			failure.exportMayHaveStarted || req.exportMayHaveStarted;
		if (failure.retryNotBefore || exportMayHaveStarted) {
			const requestedAt = nowIso();
			await persistExportRequest({
				...(req.pendingNonce === undefined
					? priorCursor
					: cursorWithoutExportRefs(priorCursor)),
				...(failure.retryNotBefore
					? { export_retry_not_before: failure.retryNotBefore }
					: {}),
				...(exportMayHaveStarted
					? { last_export_requested_at: requestedAt }
					: {}),
				...(req.pendingNonce === undefined
					? {}
					: {
							pending_export: {
								organization_id: organizationId,
								nonce: req.pendingNonce,
								requested_at: requestedAt,
							},
						}),
			});
		}
		// Claude's organization list still supplies the plan after an export refusal.
		if (requested.has(ACCOUNT_PLAN_STREAM))
			await emitAccountPlan(organizationId);
		for (const stream of EXPORT_STREAMS) {
			if (!requested.has(stream)) {
				continue;
			}
			await emit({
				type: "SKIP_RESULT",
				stream,
				reason: failure.reason,
				message: failure.message,
				recovery_hint: failure.recoveryHint,
				diagnostics: failure.diagnostics,
			});
		}
		return;
	}

	if (req.format === "old") {
		const newPending: PendingExportState = {
			organization_id: org.uuid,
			nonce: req.nonce,
			requested_at: nowIso(),
		};
		// Save the nonce so a poll that ends before the export is ready can
		// resume the same request on the next run.
		await persistExportRequest({
			...cursorWithoutExportRefs(priorCursor),
			pending_export: newPending,
			last_export_requested_at: newPending.requested_at,
		});
		await pollAndEmitOldFormat(newPending, true);
		return;
	}

	// ── NEW multi-part manifest format ──────────────────────────────────
	// No pending-STATE checkpoint here — the manifest's export_url values
	// are one-shot secrets and are never persisted (see module header). A
	// crash between here and full consumption loses this job; the next run
	// starts over with a fresh POST export_data (after the rate limit).
	const manifestRequestedAt = nowIso();
	await persistExportRequest({
		...cursorWithoutExportRefs(priorCursor),
		last_export_requested_at: manifestRequestedAt,
	});
	if (requested.has(ACCOUNT_PLAN_STREAM)) await emitAccountPlan(organizationId);
	await downloadAndEmitManifest(
		req.manifest,
		organizationId,
		{ last_export_requested_at: manifestRequestedAt },
		true,
		false,
	);

	async function skipSignedOut(): Promise<void> {
		await skipEveryStream((stream) => ({
			type: "SKIP_RESULT",
			stream,
			reason: "session_expired",
			message:
				"Claude no longer accepts this sign-in. Sign in to Claude again.",
			recovery_hint: { action: "refresh_credentials", retryable: false },
			diagnostics: { http_status: organizationsRead.status },
		}));
	}

	async function skipWithoutOrganizations(): Promise<void> {
		await skipEveryStream((stream) => ({
			type: "SKIP_RESULT",
			stream,
			reason: "organizations_unavailable",
			message: "Claude did not give your account's organizations.",
			recovery_hint: { action: "retry_by_runtime", retryable: true },
			diagnostics: { http_status: organizationsRead.status },
		}));
	}

	/** Every requested stream is skipped: a stream with no record and no skip
	 * counts as complete and empty. */
	async function skipEveryStream(
		skip: (stream: string) => EmittedMessage,
	): Promise<void> {
		for (const stream of ALL_STREAMS) {
			if (requested.has(stream)) {
				await emit(skip(stream));
			}
		}
	}

	async function requestExportWithVerification(
		orgId: string,
	): Promise<RequestExportResult> {
		const budget = createExportVerificationDeadline(
			testOverrides?.exportVerificationWaitMs ?? EXPORT_VERIFICATION_WAIT_MS,
			testOverrides?.exportVerificationClock,
		);
		let deadlineFailure: Extract<RequestExportResult, { ok: false }> = {
			ok: false,
			status: 0,
			format: null,
			requestTimedOut: true,
		};
		// On the phone, ConnectRun owns the cover controller and passes it to
		// that run's PageShim. The sheet listens to run.cover, so delayed
		// commands on this run's bridge can only change this run's cover.
		const cover = setExportCover;
		let coverUpdates = Promise.resolve();
		const showCover = (screen: "waiting" | "hidden") => {
			if (cover)
				coverUpdates = coverUpdates.then(() => cover(screen)).catch(() => {});
		};
		const verificationAbort = new AbortController();
		const signal = verificationAbort.signal;
		let dispatched: Promise<RequestExportResult> | undefined;
		const post = async () => {
			const result = await budget.wait((timeout) => {
				const uncertain: RequestExportResult = {
					ok: false,
					status: 0,
					format: null,
					requestTimedOut: true,
				};
				dispatched = withDeadline(
					requestExport(page, orgId, timeout),
					timeout + EXPORT_POST_RECEIPT_TRANSPORT_MS,
				).then(
					(receipt) => (receipt === DEADLINE_TIMEOUT ? uncertain : receipt),
					() => uncertain,
				);
				return dispatched;
			}, signal);
			if (!result.ok && result.requestTimedOut)
				throw new Error("Claude export request outcome is uncertain");
			return result;
		};

		async function run(): Promise<RequestExportResult> {
			showCover("waiting");
			const first = await post();
			if (first.ok || !first.verificationRequired) return first;
			deadlineFailure = first;
			if (requestEmailedCode && first.challengeId) {
				deadlineFailure = { ...first, verificationCodeMissing: true };
				return confirmWithEmailedCode(first.challengeId, requestEmailedCode);
			}

			await budget.wait((timeout) =>
				page.goto(CLAUDE_PRIVACY_URL, {
					waitUntil: "domcontentloaded",
					timeout: Math.min(30_000, timeout),
				}),
			);
			await budget.wait(() =>
				progress(EXPORT_VERIFICATION_INSTRUCTION, {
					stream: CONVERSATIONS_STREAM,
				}),
			);
			showCover("hidden");

			const retry = async () => {
				await budget.wait(
					(timeout) =>
						page.waitForTimeout(Math.min(EXPORT_VERIFICATION_POLL_MS, timeout)),
					signal,
				);
				const result = await post();
				return !result.ok && result.status === 0 && !result.exportMayHaveStarted
					? first
					: result;
			};
			const poll = async (): Promise<RequestExportResult> => {
				let result: RequestExportResult = first;
				while (!result.ok && result.verificationRequired && !signal.aborted) {
					result = await retry();
				}
				return result;
			};

			if (cover) {
				const result = await poll();
				if (result.ok) showCover("waiting");
				return result;
			}
			// The Desktop prompt can finish independently of the provider poll.
			// Only a successful provider response needs the host acknowledgment.
			const interaction = budget
				.wait(
					() =>
						manualAction(
							{ page, message: EXPORT_VERIFICATION_INSTRUCTION },
							(request) =>
								budget.wait((timeout) => {
									return sendInteraction({
										...request,
										timeout_seconds: Math.ceil(timeout / 1000),
									});
								}, signal),
						),
					signal,
				)
				.then((response) => {
					if (response.status !== "success")
						throw new Error(
							"Claude export verification interaction did not complete",
						);
				});
			const result = poll();
			return Promise.race([
				result.then(async (value) => {
					if (value.ok) await interaction;
					return value;
				}),
				interaction.then(() => result),
			]);
		}

		// Claude emails the code when the challenge starts. The owner's code
		// becomes a grant, and the same export request is then accepted.
		async function confirmWithEmailedCode(
			challengeId: string,
			ask: NonNullable<typeof requestEmailedCode>,
		): Promise<RequestExportResult> {
			showCover("hidden");
			const sent = await budget.wait(
				(timeout) => postExportChallenge(page, challengeId, "start", timeout),
				signal,
			);
			if (!sent) throw new Error("Claude did not send the verification code");
			for (let attempt = 0; attempt < EXPORT_CODE_ATTEMPTS; attempt += 1) {
				const message =
					attempt === 0 ? EXPORT_CODE_MESSAGE : EXPORT_CODE_RETRY_MESSAGE;
				await budget.wait(
					() => progress(message, { stream: CONVERSATIONS_STREAM }),
					signal,
				);
				const code = await budget.wait(
					(timeout) =>
						ask({ message, timeoutSeconds: Math.floor(timeout / 1000) }),
					signal,
				);
				const entered = code.replace(/[\s-]/g, "");
				if (
					entered &&
					(await budget.wait(
						(timeout) =>
							postExportChallenge(
								page,
								challengeId,
								"verify",
								timeout,
								entered,
							),
						signal,
					))
				) {
					const { verificationCodeMissing: _, ...verified } = deadlineFailure;
					deadlineFailure = verified;
					showCover("waiting");
					return post();
				}
			}
			throw new Error("Claude did not accept the verification code");
		}

		try {
			return await run();
		} catch {
			verificationAbort.abort();
			// The only POST sent was the refused one: no code was accepted.
			if (!dispatched || deadlineFailure.verificationCodeMissing)
				return deadlineFailure;
			// Wait for the bounded receipt of the POST already sent.
			const acknowledged = await dispatched;
			if (acknowledged.ok) {
				return {
					...deadlineFailure,
					exportMayHaveStarted: true,
					...(acknowledged.format === "old"
						? { pendingNonce: acknowledged.nonce }
						: {}),
				};
			}
			if (acknowledged.requestTimedOut || acknowledged.exportMayHaveStarted)
				return { ...deadlineFailure, exportMayHaveStarted: true };
			if (acknowledged.status !== 0) return acknowledged;
			return deadlineFailure;
		} finally {
			verificationAbort.abort();
			// Cover commands stay ordered without holding the provider result.
			showCover("hidden");
		}
	}

	/** Returns "link_dead" when a resumed export can no longer be
	 * downloaded and the caller should request a fresh one. */
	async function pollAndEmitOldFormat(
		pendingExport: PendingExportState,
		pendingExportWasCreatedThisRun: boolean,
	): Promise<"done" | "link_dead"> {
		const downloadUrl = exportDownloadUrl(
			pendingExport.organization_id,
			pendingExport.nonce,
		);
		const waitStart = Date.now();
		// An expired link and an export that is not ready look the same in the
		// browser. The link is only created once the export is ready, so an old
		// request is still tried, but once: there is nothing to wait for.
		const linkExpired =
			!pendingExportWasCreatedThisRun &&
			waitStart - Date.parse(pendingExport.requested_at) >=
				EXPORT_REPLACE_AFTER_MS;
		let attempt: ExportAttemptResult = { ready: false };
		for (;;) {
			const elapsedSeconds = Math.round((Date.now() - waitStart) / 1000);
			await progress(
				elapsedSeconds === 0
					? "Waiting for Claude to prepare your export..."
					: `Still preparing your export (${elapsedSeconds}s elapsed)...`,
				{ stream: CONVERSATIONS_STREAM },
			);
			attempt = await attemptDownload(page, downloadUrl);
			if (attempt.ready || attempt.linkSpent || linkExpired) {
				break;
			}
			if (Date.now() - waitStart > MAX_POLL_WAIT_MS) {
				break;
			}
			await politeDelay(POLL_INTERVAL_MS);
		}

		if (attempt.linkSpent || (linkExpired && !attempt.ready)) {
			// A nonce requested in this run has no older export to fall back
			// from. Retrying it can never succeed, so drop it and fail the run.
			if (pendingExportWasCreatedThisRun) {
				await persistExportRequest({
					...cursorWithoutExportRefs(priorCursor),
					last_export_requested_at: pendingExport.requested_at,
				});
				throw attempt.linkSpent;
			}
			// A saved one stays in STATE until Claude accepts a new request.
			await progress(
				attempt.linkSpent
					? "Claude already gave out the download link for the saved export. " +
							"Requesting a new export..."
					: "The saved export gave no file in 48 hours. " +
							"Requesting a new export...",
				{ stream: CONVERSATIONS_STREAM },
			);
			return "link_dead";
		}
		if (requested.has(ACCOUNT_PLAN_STREAM)) {
			await emitAccountPlan(pendingExport.organization_id);
		}

		if (!attempt.ready || !attempt.zipPath) {
			// A saved nonce stays pending so the next run can check it again.
			await emitPendingSkip(
				emit,
				requested,
				"Claude's export was not ready within this run's poll budget. " +
					"The next sync will check the same export again.",
			);
			return "done";
		}

		try {
			await progress("Reading downloaded export...", {
				stream: CONVERSATIONS_STREAM,
			});
			const manifest = readManifestDownload(attempt.zipPath);
			if (manifest) {
				// No STATE until the parts are read: pending_export stays, so a
				// failed part download retries this nonce, not a new export.
				await downloadAndEmitManifest(
					manifest,
					pendingExport.organization_id,
					{
						consumed_export: pendingExport,
						last_export_requested_at: pendingExport.requested_at,
					},
					pendingExportWasCreatedThisRun,
					true,
				);
				return "done";
			}
			const archiveIncomplete = hasPartialArchive?.(attempt.zipPath) === true;
			const streamedArchive = readZipEntryChunk
				? await readExportZipMetadata(attempt.zipPath, readZipEntryChunk)
				: null;
			const {
				conversationsJson,
				projectFiles,
				userFiles,
				recognized,
				entryNames,
			} = streamedArchive
				? {
						conversationsJson: null,
						projectFiles: streamedArchive.projectFiles,
						userFiles: streamedArchive.userFiles,
						recognized: streamedArchive.conversationsEntry !== null,
						entryNames: streamedArchive.entryNames,
					}
				: readExportZip(attempt.zipPath);
			// Projects are read from their own entries, so a missing or
			// unreadable conversations entry does not hide them.
			if (
				!archiveIncomplete &&
				!recognized &&
				projectFiles.length === 0 &&
				!matchesExportRoster(userFiles)
			) {
				// No STATE: pending_export stays so the same export is reused.
				await emitLayoutUnrecognizedSkip(
					emit,
					progress,
					requested,
					entryNames,
					hasReadableProfileMetadata(
						resolveExportedProfile(userFiles, null, false).metadataStatus,
					),
				);
				return "done";
			}
			const projectsBoundaryMissing = projectFiles.length === 0;
			for (const file of projectFiles) accountRawProject(file.json);
			if (streamedArchive?.conversationsEntry) {
				// The streaming reader establishes the conversations boundary.
				const parsedProjects = parseExport(
					[],
					projectFiles.map((file) => file.json),
				);
				await emitStreamingConversations(
					streamedArchive.conversationsEntry,
					streamedArchive.entryNames,
					pendingExport.organization_id,
					userFiles,
					pendingExportWasCreatedThisRun,
					{
						consumed_export: pendingExport,
						last_export_requested_at: pendingExport.requested_at,
					},
					parsedProjects,
					projectsBoundaryMissing,
					archiveIncomplete,
				);
				return "done";
			}
			if (Array.isArray(conversationsJson)) {
				conversationsBoundary = true;
				for (const raw of conversationsJson) {
					await accountRawConversation(raw);
				}
			}
			const parsed = parseExport(
				conversationsJson,
				projectFiles.map((f) => f.json),
			);
			await emitParsed(
				parsed,
				pendingExport.organization_id,
				userFiles,
				pendingExportWasCreatedThisRun,
				{
					consumed_export: pendingExport,
					last_export_requested_at: pendingExport.requested_at,
				},
				undefined,
				!Array.isArray(conversationsJson),
				false,
				projectsBoundaryMissing,
				archiveIncomplete ? EXPORT_STREAMS : [],
			);
			return "done";
		} catch (error) {
			if (!(error instanceof HostArchiveReadError)) throw error;
			await emitPendingSkip(
				emit,
				requested,
				"The phone could not read the downloaded Claude archive. A later run can retry.",
			);
			return "done";
		} finally {
			await attempt.cleanup?.();
		}
	}

	async function downloadAndEmitManifest(
		manifest: ExportManifest,
		exportOrganizationId: string,
		exportBookkeeping: Pick<
			AnthropicCursorState,
			"consumed_export" | "last_export_requested_at"
		>,
		browserProfileAppliesToExport: boolean,
		/** The manifest came from a checkpointed nonce, so the next run can
		 * download it again. */
		resumableByNonce: boolean,
	): Promise<void> {
		const dataFiles = manifest.data_files.filter(isManifestDataFile);
		const outOfScopeCategories = new Set<string>();
		const partsToDownload = dataFiles.filter(({ category }) => {
			if (
				!EXPORT_STREAMS.some((stream) =>
					manifestPartFeedsStream(category, stream),
				)
			) {
				outOfScopeCategories.add(category);
				return false;
			}
			return EXPORT_STREAMS.some(
				(stream) =>
					requested.has(stream) && manifestPartFeedsStream(category, stream),
			);
		});
		await progress(`Downloading ${partsToDownload.length} export part(s)...`, {
			stream: CONVERSATIONS_STREAM,
		});

		const results: ManifestPartDownloadResult[] = [];
		// Sequential, not Promise.all: each export_url is one-shot and this
		// keeps at most one in-flight download per navigation, matching
		// attemptDownload's single-page navigate+wait pattern (no-await-in-
		// loops allowlisted below, same as the old poll loop's sequential
		// awaits — see scripts/no-await-in-loops-allowlist.ts).
		for (const dataFile of partsToDownload) {
			const result = await downloadManifestPart(
				page,
				dataFile,
				readZipEntryChunk,
				hasPartialArchive,
			);
			results.push(result);
			await politeDelay(500);
		}

		const failed = results.filter(
			(r) =>
				r.outcome === "download_failed" &&
				manifestPartIsNeeded(r.category, requested),
		);
		const contentPartFailed = failed.some(({ category }) =>
			isManifestContentCategory(category),
		);
		// Also a part nobody needs can hold records of the kept kinds, so with it
		// unread no list is whole. A host may replace its stored list with a
		// list that is called whole.
		if (
			results.some(
				(r) =>
					r.outcome === "download_failed" &&
					isManifestContentCategory(r.category),
			)
		) {
			conversationsExact = false;
			completeMessages = false;
			projectsExact = false;
			documentsExact = false;
		}

		// Only accept present, contiguous category-local parts starting at 0.
		// The real part-numbering contract is not captured in our fixtures;
		// other numbering schemes fail closed. No zero-part boundary exists.
		const categoryBoundary = (category: string) => {
			const parts = dataFiles
				.filter((part) => part.category === category)
				.map((part) => part.part)
				.sort((a, b) => a - b);
			return (
				parts.length > 0 &&
				parts.every((part, index) => part === index) &&
				results.every(
					(result) =>
						result.category !== category ||
						(result.outcome === "downloaded" && result.entries.length > 0),
				)
			);
		};
		const conversationsManifestBoundary = categoryBoundary("conversations");
		let projectsManifestBoundary = categoryBoundary("projects");
		const metadataManifestBoundary = categoryBoundary("light_metadata");
		const manifestInventoryComplete =
			manifest.version === "1.0" &&
			Number.isSafeInteger(manifest.total_files) &&
			manifest.total_files === dataFiles.length &&
			dataFiles.length === manifest.data_files.length &&
			dataFiles.every(
				(part) =>
					Number.isSafeInteger(part.batch_index) && part.batch_index >= 0,
			) &&
			new Set(dataFiles.map((part) => part.export_url)).size ===
				dataFiles.length &&
			new Set(dataFiles.map((part) => part.filename)).size === dataFiles.length;
		if (
			!contentPartFailed &&
			manifestInventoryComplete &&
			!dataFiles.some((part) => part.category === "projects") &&
			(requested.has(PROJECTS_STREAM) ||
				requested.has(PROJECT_DOCUMENTS_STREAM)) &&
			(await fetchProjectCount(page, exportOrganizationId)) === 0
		) {
			projectsManifestBoundary = true;
			projectsExplicitEmpty = true;
		}
		projectsExact &&= projectsManifestBoundary;
		const rawConversations: unknown[] = [];
		const rawProjects: unknown[] = [];
		const rawUserProfiles: unknown[] = [];
		const unclassified: string[] = [];
		const unclassifiedEntries = { conversations: 0, projects: 0 };
		let recognizedPart = false;
		// Like the nonce reader, only a conversations source proves the
		// conversations stream: a conversation item, or a literal `[]` entry
		// in a conversations part.
		let conversationsSourceFound = false;
		for (const result of results) {
			if (
				result.outcome === "download_failed" ||
				(contentPartFailed && isManifestContentCategory(result.category))
			)
				continue;
			const accountedMalformedConversations = new Set<unknown>();
			// In a conversations part, a project discriminator or unmatched shape
			// must not hide a missing or malformed conversation child list.
			for (const entry of result.entries) {
				const items = Array.isArray(entry.json) ? entry.json : [entry.json];
				if (result.category === "conversations") {
					for (const item of items) {
						if (isPlainObject(item) && !Array.isArray(item.chat_messages)) {
							// Report the named omission before shape classification can
							// divert this conversation to projects or leave it unmatched.
							await accountRawConversation(item);
							accountedMalformedConversations.add(item);
						}
					}
				}
				if (
					result.category !== "light_metadata" &&
					items.some(
						(item) =>
							isPlainObject(item) &&
							Object.hasOwn(item, "chat_messages") &&
							!Array.isArray(item.chat_messages),
					)
				) {
					completeMessages = false;
					conversationsExact = false;
				}
			}
			const classified = classifyManifestPartEntries(
				result.category,
				result.entries,
			);
			if (
				result.category === "projects" &&
				classified.emptyEntryNames.length > 0
			) {
				projectsExplicitEmpty = true;
			}
			// Cross-classified records still reach the sink, but cannot enlarge
			// another category's measured boundary or prove an empty stream.
			if (result.category === "conversations") {
				for (const raw of classified.conversations) {
					if (!accountedMalformedConversations.has(raw))
						await accountRawConversation(raw);
				}
			} else if (classified.conversations.length > 0) {
				conversationsExact = false;
				completeMessages = false;
			}
			if (result.category === "projects") {
				for (const raw of classified.projects) {
					accountRawProject(raw);
				}
			} else if (classified.projects.length > 0) {
				projectsExact = false;
				documentsExact = false;
			}
			rawConversations.push(...classified.conversations);
			rawProjects.push(...classified.projects);
			rawUserProfiles.push(...classified.userProfiles);
			unclassified.push(...classified.unclassifiedEntryNames);
			// A part is recognized by its classified content, never by its
			// category name alone.
			if (
				classified.conversations.length > 0 ||
				classified.projects.length > 0 ||
				classified.emptyEntryNames.length > 0
			) {
				recognizedPart = true;
			}
			if (
				classified.conversations.length > 0 ||
				(result.category === "conversations" &&
					classified.emptyEntryNames.length > 0)
			) {
				conversationsSourceFound = true;
			}
			// A member we could not classify can contain records for either
			// content group, just like an unreadable part.
			const unread = classified.unclassifiedEntryNames.length;
			if (manifestPartFeedsStream(result.category, CONVERSATIONS_STREAM))
				unclassifiedEntries.conversations += unread;
			if (manifestPartFeedsStream(result.category, PROJECTS_STREAM))
				unclassifiedEntries.projects += unread;
		}

		if (outOfScopeCategories.size > 0) {
			connectorDiagnostic("anthropic", "export_categories_without_stream", {
				categories: [...outOfScopeCategories].join(", "),
			});
			await progress(
				"Part of the Claude export is not supported yet and was skipped",
				{
					stream: CONVERSATIONS_STREAM,
				},
			);
		}

		if (unclassified.length > 0) {
			connectorDiagnostic("anthropic", "export_entries_unrecognized", {
				count: unclassified.length,
				entries: unclassified.join(", "),
			});
			await progress(
				`${unclassified.length} export item(s) were not recognized and were skipped`,
				{
					stream: CONVERSATIONS_STREAM,
				},
			);
		}

		if (
			failed.length === 0 &&
			!recognizedPart &&
			rawUserProfiles.length === 0 &&
			manifestInventoryComplete
		) {
			await emitLayoutUnrecognizedSkip(
				emit,
				progress,
				requested,
				results.flatMap((r) => r.entries.map((e) => `${r.category}/${e.name}`)),
			);
			return;
		}

		conversationsBoundary =
			conversationsManifestBoundary && conversationsSourceFound;
		const parsed = parseClassifiedExport(rawConversations, rawProjects);
		const { consumed_export, ...requestBookkeeping } = exportBookkeeping;
		await emitParsed(
			parsed,
			exportOrganizationId,
			rawUserProfiles,
			browserProfileAppliesToExport,
			// A healthy conversations checkpoint must keep the nonce while a
			// sibling stream still needs the export.
			failed.length > 0 && resumableByNonce && consumed_export
				? { ...requestBookkeeping, pending_export: consumed_export }
				: exportBookkeeping,
			unclassifiedEntries,
			!conversationsSourceFound,
			!conversationsManifestBoundary,
			!projectsManifestBoundary,
			!manifestInventoryComplete
				? EXPORT_STREAMS
				: metadataManifestBoundary
					? []
					: [ACCOUNT_PROFILE_STREAM],
			failed,
			resumableByNonce,
		);
	}
}

// Guarded so `import "./index.ts"` in tests doesn't spin up the runtime and
// block the Node event loop on stdin. Only fires when this module IS the
// process entry point (i.e. `tsx connectors/anthropic/index.ts`). Mirrors
// connectors/amazon/index.ts's isMainModule guard.
if (isMainModule(import.meta.url)) {
	runConnector({
		name: "anthropic",
		browser: { profileName: "anthropic" },
		validateRecord,
		retryablePattern: /ECONN|fetch failed|rate_limited|export_pending/i,
		ensureSession: ensureAnthropicSession,
		probeSession: probeAnthropicSession,
		probeSessionIsAuthoritative: true,
		collect: collectAnthropic,
	});
}
