#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP Google Messages Connector (v0.1.0) — subprocess-wraps `gmcli`
 * (github.com/johnlindquist/gmkit) and reads its `--json` query output.
 *
 * WHAT THIS IS: Google Messages (Android SMS/RCS), reached through a
 * QR-paired web-protocol session, NOT via ADB and NOT via any Google cloud
 * API (there is no public Google Messages API). `gmkit` is a Go CLI, beta,
 * single maintainer, first commit ~April 2026, that vendors mautrix's
 * pkg/libgm (the same low-level protocol client mautrix-gmessages uses for
 * its Matrix bridge) and wraps it in a scriptable command surface. This
 * connector never imports/vendors gmkit or libgm source — it spawns the
 * `gmcli` binary as an arms-length subprocess only, exactly like this
 * repo's Slack connector wraps its own AGPL-3.0 CLI dependency (see
 * connectors/slack/index.ts).
 *
 * LICENSE: gmkit is AGPL-3.0. We invoke it as a subprocess rather than
 * importing it as a Go/Node library; PDPP's codebase is not covered by the
 * copyleft under FSF's own "mere aggregation" interpretation of arms-length
 * subprocess invocation — the same posture and rationale already applied to
 * the Slack connector's own AGPL-3.0 dependency.
 *
 * Install: see github.com/johnlindquist/gmkit. Put `gmcli` on PATH or set
 * GMCLI_BIN to its absolute path.
 *
 * NEVER SEND-CAPABLE: this connector NEVER invokes `gmcli auth`, `gmcli serve`,
 * `gmcli mcp`, `gmcli sync --follow`, or any send-capable or streaming
 * subcommand. It invokes only the read-only local archive queries
 * (`chats list` and `messages list`). The owner pairs (`gmcli auth`) and syncs
 * gmcli separately; rows not in its archive cannot be copied.
 *
 * gmkit's internal/cmd/messages.go and internal/store/messages.go expose
 * inclusive millisecond --since/--until bounds ordered by timestamp, not an
 * offset. A full page is continued after separately completing its boundary
 * timestamp. Conversation listing has only a positive LIMIT, so read a
 * growing prefix until the command returns fewer rows than requested.
 * The cursor remembers delivered record fingerprints, not a sent-time high
 * water mark: the local archive can receive old or changed messages, and
 * gmcli supplies no archive-change cursor. Repeat runs re-read the archive
 * and emit only records whose contents are new or changed.
 *
 *   - Media attachments are NOT downloaded, only named by `has_media` and
 *     `mime_type`. gmcli has a `gmcli media download` subcommand; it is
 *     explicitly out of scope for this cut.
 *
 * FIELD PROVENANCE: gmcli's `--json` struct field names ARE independently
 * verified against gmkit's actual Go source (fetched from
 * raw.githubusercontent.com/johnlindquist/gmkit/main/internal/store/*.go —
 * not the CLI's live output, since no paired device/binary is available in
 * this environment). See schemas.ts's header comment for the exact structs
 * and field names this connector's schema is built from. No exotic fields
 * beyond what those structs declare are claimed; RCS-vs-SMS transport is
 * not a field gmcli's Message struct exposes (only `source_platform`,
 * which is honored as-is), and reactions arrive as an opaque
 * `reactions_json` string this connector does not attempt to parse.
 */

import { spawn } from "node:child_process";
import { isMainModule } from "@pdpp/connector-protocol";
import { connectorDiagnostic } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import {
	type CollectContext,
	emitDetailCoverage,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { openFingerprintCursor } from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import type { GmcliResult } from "./fixtures.ts";
import { validateRecord } from "./schemas.ts";

// ─── gmcli binary resolution + subprocess wrapping ─────────────────────

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
	return typeof error === "object" && error !== null && "code" in error;
}

export function resolveGmcliBin(): string {
	return process.env.GMCLI_BIN || "gmcli";
}

export function formatGmcliMissingError(bin: string): string {
	return [
		`gmcli binary not found: ${bin}`,
		"Install gmcli from github.com/johnlindquist/gmkit and either put it on PATH or set GMCLI_BIN to its absolute path.",
		"This connector never runs `gmcli auth` for you — pair your Android device manually first (see the gmkit README).",
	].join(" ");
}

/**
 * Redact token/session-shaped substrings from gmcli stdout/stderr before
 * surfacing it in a diagnostic. Mirrors slack/index.ts's redaction pattern
 * for its own AGPL-3.0 CLI dependency: strip known env-sourced secrets
 * first, then a conservative generic pattern for anything token/session-
 * shaped that slips through unexpected error text.
 */
const TOKEN_SHAPED_RE =
	/\b[a-z0-9_-]{24,}\.[a-z0-9_-]{6,}\.[a-z0-9_-]{6,}\b/giu;
const BEARER_LIKE_RE = /\b(session|token|bearer)[=:]\s*\S+/giu;
const BEARER_LIKE_KEY_SPLIT_RE = /[=:]/u;
const BARE_TOKEN_RE = /[A-Za-z0-9_-]{32,}/gu;

export function redactGmcliOutput(output: string): string {
	return output
		.replace(TOKEN_SHAPED_RE, "[REDACTED]")
		.replace(BARE_TOKEN_RE, "[REDACTED]")
		.replace(
			BEARER_LIKE_RE,
			(m) => `${m.split(BEARER_LIKE_KEY_SPLIT_RE)[0]}=[REDACTED]`,
		);
}

const GMCLI_TIMEOUT_MS = Number(process.env.GMCLI_TIMEOUT_MS) || 2 * 60 * 1000;
const NOT_PAIRED_OUTPUT_RE =
	/not[\s_-]?paired|no[\s_-]?session|please run ["'`]?gmcli auth|auth(entication)? required/iu;

/**
 * gmcli invocation errors carry a `kind` so callers can distinguish
 * "binary missing" / "not paired" / "other query failure" without
 * re-parsing message text.
 */
export class GmcliError extends Error {
	readonly kind: "not_installed" | "not_paired" | "query_failed";
	constructor(
		message: string,
		kind: "not_installed" | "not_paired" | "query_failed",
		options: { cause?: unknown } = {},
	) {
		super(
			message,
			options.cause === undefined ? undefined : { cause: options.cause },
		);
		this.name = "GmcliError";
		this.kind = kind;
	}
}

/**
 * Spawn `gmcli <args>` and collect stdout/stderr. Read-only query/sync
 * subcommands only — callers MUST NOT pass "auth", "serve", "mcp", or any
 * send-capable subcommand here.
 */
export function runGmcli(
	args: readonly string[],
	opts: { timeoutMs?: number } = {},
): Promise<GmcliResult> {
	const timeoutMs = opts.timeoutMs ?? GMCLI_TIMEOUT_MS;
	return new Promise((resolve, reject) => {
		const bin = resolveGmcliBin();
		const child = spawn(bin, [...args], { stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout?.setEncoding("utf8").on("data", (text: string) => {
			stdout += text;
		});
		child.stderr?.setEncoding("utf8").on("data", (text: string) => {
			stderr += text;
		});
		const timer = setTimeout(() => {
			child.kill();
			reject(
				new GmcliError(
					`gmcli timed out after ${String(timeoutMs)}ms running: ${args.join(" ")}`,
					"query_failed",
				),
			);
		}, timeoutMs);
		child.on("close", (code) => {
			clearTimeout(timer);
			if (code === 0) {
				resolve({ stdout, stderr, exitCode: code });
				return;
			}
			const combined = redactGmcliOutput(`${stderr}\n${stdout}`).slice(0, 400);
			if (NOT_PAIRED_OUTPUT_RE.test(combined)) {
				reject(
					new GmcliError(
						"Pair your phone with Google Messages for web, then try again.",
						"not_paired",
					),
				);
				return;
			}
			reject(
				new GmcliError(
					`gmcli exited ${String(code)}: ${combined}`,
					"query_failed",
				),
			);
		});
		child.on("error", (e) => {
			clearTimeout(timer);
			if (isErrnoException(e) && e.code === "ENOENT") {
				reject(new GmcliError(formatGmcliMissingError(bin), "not_installed"));
				return;
			}
			reject(new GmcliError(redactGmcliOutput(e.message), "query_failed"));
		});
	});
}

// ─── Parsing ─────────────────────────────────────────────────────────────
//
// `gmcli --json --full chats list` and `gmcli messages list --conv <id>
// --json --full` both serialize gmkit's `store.Message`/`store.Conversation`
// structs (github.com/johnlindquist/gmkit, internal/store/messages.go +
// conversations.go — verified from source, see schemas.ts's header comment
// for the exact struct quotes):
//   Conversation: conversation_id, name, is_group, last_message_time_ms, ...
//   Message: message_id, conversation_id, source_platform, sender_id,
//            body?, timestamp_ms, is_from_me, media_id?, mime_type?,
//            reactions_json?, reply_to_id?

interface ParsedGmcliChat {
	readonly id: string;
	readonly lastMessageTimeMs: number | null;
	readonly name: string | null;
}

interface ParsedGmcliMessage {
	readonly body: string;
	readonly chat_id: string;
	readonly chat_name: string | null;
	readonly direction: "incoming" | "outgoing";
	readonly has_media: boolean;
	readonly id: string;
	readonly mime_type: string | null;
	readonly sender_id: string | null;
	/** Null when the archive has no date for the message. gmcli stores 0 when
	 *  Google sent none. Such a message is reported, not copied. */
	readonly sent_at: string | null;
}

function asNullableString(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}

// A zero/negative timestamp_ms is gmcli reporting "no timestamp", not the
// epoch — null keeps 1970-01-01 off `sent_at` (the semantic-time source).
function isoFromEpochMs(value: unknown): string | null {
	const ms = nullableEpochMs(value);
	return ms === null ? null : new Date(ms).toISOString();
}

// The last time that a Date can hold; a larger one makes toISOString throw.
const MAX_EPOCH_MS = 8_640_000_000_000_000;

// Same "zero/negative/missing means no timestamp" rule as isoFromEpochMs,
// but returns the raw epoch-ms number (not an ISO string).
function nullableEpochMs(value: unknown): number | null {
	return typeof value === "number" && value > 0 && value <= MAX_EPOCH_MS
		? value
		: null;
}

/**
 * Parse `gmcli --json --full chats list` output into chat ids (+ optional
 * display name). Throws a typed GmcliError on malformed JSON/shape — never
 * silently returns a wrong-shape/empty result on a parse failure.
 */
export function parseGmcliChatsJson(stdout: string): ParsedGmcliChat[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout);
	} catch (err) {
		throw new GmcliError(
			`gmcli chats output was not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
			"query_failed",
			{ cause: err },
		);
	}
	if (!Array.isArray(parsed)) {
		throw new GmcliError(
			"gmcli chats output was not a JSON array",
			"query_failed",
		);
	}
	return parsed.map((raw) => {
		if (typeof raw !== "object" || raw === null) {
			throw new GmcliError(
				"gmcli chats output contained a non-object entry",
				"query_failed",
			);
		}
		const row = raw as Record<string, unknown>;
		const id =
			typeof row.conversation_id === "string" ? row.conversation_id : null;
		if (!id) {
			throw new GmcliError(
				"gmcli chat entry is missing conversation_id — schema drift from what this connector expects",
				"query_failed",
			);
		}
		return {
			id,
			name: asNullableString(row.name),
			lastMessageTimeMs: nullableEpochMs(row.last_message_time_ms),
		};
	});
}

/**
 * Convert one raw Message JSON row into a ParsedGmcliMessage, or null when a
 * required field is absent/wrong-typed.
 */
function parseGmcliMessageRow(
	row: Record<string, unknown>,
	chatName: string | null,
): ParsedGmcliMessage | null {
	const id = typeof row.message_id === "string" ? row.message_id : null;
	const chatId =
		typeof row.conversation_id === "string" ? row.conversation_id : null;
	// Go omitempty omits caption-less media bodies; the stream requires a string.
	const body =
		row.body === undefined || row.body === null
			? ""
			: typeof row.body === "string"
				? row.body
				: null;
	const isFromMe = typeof row.is_from_me === "boolean" ? row.is_from_me : null;
	if (
		!(id && chatId && body !== null && isFromMe !== null) ||
		typeof row.timestamp_ms !== "number"
	) {
		return null;
	}
	return {
		id,
		chat_id: chatId,
		chat_name: chatName,
		sender_id: asNullableString(row.sender_id),
		body,
		has_media: Boolean(row.media_id || row.mime_type),
		mime_type: asNullableString(row.mime_type),
		sent_at: isoFromEpochMs(row.timestamp_ms),
		direction: isFromMe ? "outgoing" : "incoming",
	};
}

interface ParsedGmcliMessages {
	readonly messages: ParsedGmcliMessage[];
	/** The oldest date of any row, readable or not. */
	readonly oldestMs: number;
	readonly rows: number;
	/** One key for each row that lacks a required field. */
	readonly unreadable: string[];
}

/**
 * Parse `gmcli messages list --conv <id> --json --full` output (Message
 * rows) for one conversation. A row that can't be read is listed, not thrown,
 * so it does not hide the rest of its conversation.
 */
export function parseGmcliMessagesJson(
	stdout: string,
	chatName: string | null = null,
): ParsedGmcliMessages {
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout);
	} catch (err) {
		throw new GmcliError(
			`gmcli messages output was not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
			"query_failed",
			{ cause: err },
		);
	}
	if (!Array.isArray(parsed)) {
		throw new GmcliError(
			"gmcli messages output was not a JSON array",
			"query_failed",
		);
	}
	const messages: ParsedGmcliMessage[] = [];
	const unreadable: string[] = [];
	let oldestMs = Number.POSITIVE_INFINITY;
	for (const raw of parsed) {
		const row = (typeof raw === "object" && raw !== null ? raw : {}) as Record<
			string,
			unknown
		>;
		oldestMs = Math.min(
			oldestMs,
			nullableEpochMs(row.timestamp_ms) ?? Number.POSITIVE_INFINITY,
		);
		const message = parseGmcliMessageRow(row, chatName);
		if (message) messages.push(message);
		else
			unreadable.push(asNullableString(row.message_id) ?? JSON.stringify(raw));
	}
	return { messages, oldestMs, rows: parsed.length, unreadable };
}

// Page size, not a history or run bound.
const MESSAGE_PAGE_SIZE = 500;
// A conversation that fails can take the whole helper-tool timeout (2 minutes).
// This many failures in a row mean that the helper tool itself has a problem.
const MAX_FAILED_CHATS_IN_A_ROW = 5;
const INITIAL_CHAT_PROBE = 200;

function growLimit(limit: number): number {
	const next = limit * 2;
	if (!Number.isSafeInteger(next))
		throw new Error("Could not prove the end of the local archive");
	return next;
}

/** Deterministic order for the local archive's conversation inventory. */
function compareChatIdAscending(
	a: ParsedGmcliChat,
	b: ParsedGmcliChat,
): number {
	if (a.id < b.id) {
		return -1;
	}
	if (a.id > b.id) {
		return 1;
	}
	return 0;
}

export function sortChatsByRecency(
	chats: readonly ParsedGmcliChat[],
): ParsedGmcliChat[] {
	return [...chats].sort((a, b) => {
		const aTime = a.lastMessageTimeMs ?? Number.NEGATIVE_INFINITY;
		const bTime = b.lastMessageTimeMs ?? Number.NEGATIVE_INFINITY;
		if (aTime !== bTime) {
			return bTime - aTime;
		}
		return compareChatIdAscending(a, b);
	});
}

// ─── Fetch + classify (extracted so `collect()` stays a thin dispatcher) ──

interface GmcliFetchOutcome {
	readonly message?: string;
	readonly parsed?: ParsedGmcliMessage[];
	readonly reason?: string;
	/** Conversations that could not be read, while others were. */
	readonly unreadChats?: number;
}

interface ArchiveScope {
	readonly since?: number;
	readonly until?: number;
}

function classifyGmcliFetchError(err: unknown): GmcliFetchOutcome {
	const message = err instanceof Error ? err.message : String(err);
	if (err instanceof GmcliError && err.kind === "not_installed") {
		return {
			reason: "gmcli_not_installed",
			message,
		};
	}
	if (err instanceof GmcliError && err.kind === "not_paired") {
		return {
			reason: "gmcli_not_paired",
			message,
		};
	}
	return {
		reason: "gmcli_query_failed",
		message,
	};
}

async function messagePage(
	invoke: GmcliInvoker,
	chat: ParsedGmcliChat,
	since: number | undefined,
	until: number | undefined,
	limit: number,
): Promise<ParsedGmcliMessages> {
	const args = [
		"messages",
		"list",
		"--conv",
		chat.id,
		"--json",
		"--full",
		"--limit",
		String(limit),
		"--order",
		"desc",
	];
	if (since !== undefined)
		args.push("--since", new Date(Math.max(since, 1)).toISOString());
	if (until !== undefined) args.push("--until", new Date(until).toISOString());
	const result = await invoke(args);
	const page = parseGmcliMessagesJson(result.stdout, chat.name);
	for (const row of page.messages) {
		// A message without a usable date is never copied, so it has no range.
		const at = row.sent_at === null ? null : Date.parse(row.sent_at);
		if (
			row.chat_id !== chat.id ||
			(at !== null &&
				((since !== undefined && at < since) ||
					(until !== undefined && at > until)))
		) {
			throw new Error(
				"The local archive did not honor the requested conversation and time range",
			);
		}
	}
	return page;
}

async function fetchChatMessages(
	invoke: GmcliInvoker,
	chat: ParsedGmcliChat,
	range: ArchiveScope,
): Promise<{ messages: ParsedGmcliMessage[]; unreadable: number }> {
	const since = range.since;
	// gmcli's bounds are inclusive; the grant's end is exclusive.
	let until = range.until === undefined ? undefined : range.until - 1;
	const messages = new Map<string, ParsedGmcliMessage>();
	const unreadable = new Set<string>();
	const keep = (page: ParsedGmcliMessages) => {
		for (const row of page.messages) messages.set(row.id, row);
		for (const key of page.unreadable) unreadable.add(key);
	};
	while (until === undefined || until >= (since ?? 1)) {
		const page = await messagePage(
			invoke,
			chat,
			since,
			until,
			MESSAGE_PAGE_SIZE,
		);
		keep(page);
		if (page.rows < MESSAGE_PAGE_SIZE) break;
		const boundary = page.oldestMs;
		// Messages without a date sort last, so only such messages are left.
		if (boundary === Number.POSITIVE_INFINITY) break;
		// SQLite does not promise a stable secondary order at the same ms.
		// Prove that the entire boundary bucket was read before moving past it.
		for (let limit = MESSAGE_PAGE_SIZE; ; limit = growLimit(limit)) {
			const tied = await messagePage(invoke, chat, boundary, boundary, limit);
			keep(tied);
			if (tied.rows < limit) break;
		}
		until = boundary - 1;
	}
	return { messages: [...messages.values()], unreadable: unreadable.size };
}

/**
 * Read conversations one at a time, handing each conversation's messages
 * to `onConversation` (and awaiting it) before querying the next one, so
 * peak memory is bounded by the largest single conversation rather than
 * the whole archive. A conversation is fetched in full before the
 * callback runs: if its query fails, no records or state for that
 * conversation have been emitted, and it is counted in `unreadChats` while
 * the others are read. The outcome has a `reason` only when the helper tool
 * can't be used or not one conversation could be read. Errors from the
 * callback itself propagate to the caller.
 */
export async function streamGmcliConversations(
	invoke: GmcliInvoker,
	range: ArchiveScope,
	onConversation: (
		chat: ParsedGmcliChat,
		messages: ParsedGmcliMessage[],
		unreadable: number,
	) => Promise<void>,
): Promise<GmcliFetchOutcome> {
	let chats: ParsedGmcliChat[] = [];
	for (let limit = INITIAL_CHAT_PROBE; ; limit = growLimit(limit)) {
		let result: GmcliResult;
		try {
			result = await invoke([
				"--json",
				"--full",
				"chats",
				"list",
				"--limit",
				String(limit),
			]);
		} catch (err) {
			return classifyGmcliFetchError(err);
		}
		try {
			chats = parseGmcliChatsJson(result.stdout);
		} catch (err) {
			return {
				reason: "gmcli_schema_drift",
				message: err instanceof Error ? err.message : String(err),
			};
		}
		if (chats.length < limit) break;
	}

	let read = 0;
	let failedInARow = 0;
	// Conversations that always fail must not hide the ones behind them: after
	// too many failures in a row the rest is read once from the other end, and
	// then once at random. So one that sits between two such blocks gets its
	// turn in some later sync.
	const ways = [
		() => waiting.shift(),
		() => waiting.pop(),
		() => waiting.splice(Math.floor(Math.random() * waiting.length), 1)[0],
	];
	const waiting = sortChatsByRecency(chats);
	while (waiting.length > 0) {
		const chat = ways[0]!()!;
		let found: Awaited<ReturnType<typeof fetchChatMessages>>;
		try {
			found = await fetchChatMessages(invoke, chat, range);
		} catch (err) {
			const failure = classifyGmcliFetchError(err);
			const unusable =
				failure.reason === "gmcli_not_installed" ||
				failure.reason === "gmcli_not_paired";
			failedInARow += 1;
			connectorDiagnostic("google_messages", "conversation_unread", {
				message: failure.message?.replaceAll(chat.id, "[conversation]"),
			});
			const tooMany = failedInARow === MAX_FAILED_CHATS_IN_A_ROW;
			const last = waiting.length === 0 || (tooMany && ways.length === 1);
			if (unusable || (last && read === 0)) return classifyGmcliFetchError(err);
			if (last) break;
			if (tooMany) {
				ways.shift();
				failedInARow = 0;
			}
			continue;
		}
		read += 1;
		failedInARow = 0;
		await onConversation(chat, found.messages, found.unreadable);
	}
	return { unreadChats: chats.length - read };
}

/** Fetch all local archive conversations, then read each message range. */
export async function fetchAndParseGmcliMessages(
	invoke: GmcliInvoker = runGmcli,
	range: ArchiveScope = {},
): Promise<GmcliFetchOutcome> {
	const parsed: ParsedGmcliMessage[] = [];
	const outcome = await streamGmcliConversations(
		invoke,
		range,
		async (_chat, messages) => {
			for (const row of messages) parsed.push(row);
		},
	);
	if (outcome.reason) return outcome;
	return { ...outcome, parsed };
}

// ─── Connector ─────────────────────────────────────────────────────────

export type GmcliInvoker = (args: readonly string[]) => Promise<GmcliResult>;

/**
 * The fingerprints a run may trust as "already sent". Versions up to 0.1.7
 * also saved one for each message the runtime then withheld, and nothing in
 * that state says which. State without the `sent_only` mark is therefore read
 * as empty: every message in the current choice is sent once more under its
 * own id, so the withheld ones arrive and the others are not duplicated.
 */
function sentFingerprints(state: unknown): unknown {
	return (state as { sent_only?: unknown } | null | undefined)?.sent_only ===
		true
		? state
		: undefined;
}

export async function collect(
	{
		state,
		collectionMode,
		requested,
		emit,
		emitRecord,
		progress,
		isRecordSelected,
	}: CollectContext,
	invoke: GmcliInvoker = runGmcli,
): Promise<void> {
	const selection = requested.get("messages");
	if (!selection) return;
	const since =
		selection.time_range?.since == null
			? undefined
			: Date.parse(selection.time_range.since);
	const until =
		selection.time_range?.until == null
			? undefined
			: Date.parse(selection.time_range.until);
	const scope = {
		...(since === undefined ? {} : { since }),
		...(until === undefined ? {} : { until }),
	};
	const valid = (x: unknown): x is number =>
		typeof x === "number" &&
		Number.isSafeInteger(x) &&
		Math.abs(x) < 8_640_000_000_000_000;
	if (
		(since !== undefined && !valid(since)) ||
		(until !== undefined && !valid(until))
	) {
		await emit({
			type: "SKIP_RESULT",
			stream: "messages",
			reason: "gmcli_query_failed",
			message: "The requested Google Messages time range could not be read.",
		});
		return;
	}
	// Stream conversation by conversation: each conversation's records
	// are emitted, then a STATE covering exactly the records emitted so
	// far, before the next conversation is even queried. The cursor is
	// seeded from the prior STATE and grows during the run (carry-forward;
	// pruning happens only at the end of a full scan), so each per-conversation STATE is a superset of the last
	// and the runtime's last-wins projection keeps the furthest progress.
	// If conversation N fails, the others keep their records and saved
	// progress, N emits nothing, and the next run re-reads the archive with
	// those fingerprints already saved.
	const cursor = openFingerprintCursor(sentFingerprints(state.messages), {
		collectionMode,
	});
	// Prior fingerprints of records the runtime will withhold this run.
	// They are merged back after the full-scan prune below so a withheld
	// record is not pruned as if it had vanished (which would re-send an
	// already-delivered message once the grant includes it again).
	const withheldFingerprints = new Map<string, string>();
	let considered = 0;
	let covered = 0;
	let emitted = 0;
	const outcome = await streamGmcliConversations(
		invoke,
		scope,
		async (_chat, messages, unreadableRows) => {
			considered += messages.length + unreadableRows;
			let chatEmitted = 0;
			for (const message of messages) {
				const record = { ...message };
				if (!validateRecord("messages", record).ok) {
					continue;
				}
				covered += 1;
				// The runtime withholds a message the grant leaves out. Hand it
				// over without fingerprinting it, or a later sync that includes
				// it would skip it as already sent. The archive is re-read
				// every run, so it arrives on the first sync that includes it.
				const selected = isRecordSelected?.("messages", record) ?? true;
				if (!selected) {
					const prior = cursor.priorFingerprint(record.id);
					if (prior !== undefined) {
						withheldFingerprints.set(record.id, prior);
					}
				}
				const changed = selected && cursor.shouldEmit(record);
				if (!selected || changed) {
					await emitRecord("messages", record);
				}
				if (changed) {
					emitted += 1;
					chatEmitted += 1;
				}
			}
			// Records always precede the STATE that covers them. A
			// conversation with nothing new needs no STATE: the prior
			// checkpoint already covers its unchanged records, and
			// skipping it avoids re-serializing the whole fingerprint
			// map for every unchanged conversation.
			if (chatEmitted > 0) {
				await emit({
					type: "STATE",
					stream: "messages",
					cursor: { fingerprints: cursor.toState(), sent_only: true },
				});
			}
		},
	);

	if (outcome.reason) {
		// outcome.reason/outcome.message are flat fields on GmcliFetchOutcome
		// (not a nested `skip: { reason, message }` object, and not spread from
		// one) specifically so this is a literal `reason:` property whose
		// value is a plain one-hop `x.reason` MemberExpression — the shape the
		// bounded, AST-based reason-emission scanner already resolves (see
		// packages/polyfill-connectors/src/reason-emission-scan.ts). A spread
		// (`...outcome.skip`) or a nested member chain (`outcome.skip.reason`)
		// both need resolution depth beyond that scanner's deliberately bounded
		// one hop, so every reason code emitted through either shape would
		// silently evade completeness checking.
		await emit({
			type: "SKIP_RESULT",
			stream: "messages",
			reason: outcome.reason,
			message:
				outcome.message ?? "Google Messages could not be read this time.",
		});
		return;
	}

	const unreadable = considered - covered;
	if (unreadable > 0 && covered === 0) {
		await emit({
			type: "SKIP_RESULT",
			stream: "messages",
			reason: "gmcli_query_failed",
			message:
				"Not one message could be copied, because the helper tool gave no dates or gave details we can't read.",
			diagnostics: { unreadable_messages: unreadable },
		});
		return;
	}
	const unreadChats = outcome.unreadChats ?? 0;

	const parsed = { length: considered };

	connectorDiagnostic("google_messages", "emit_started", {
		phase: "emit",
		pass: "emit",
		messages: parsed.length,
	});
	await progress(
		`Checking ${String(parsed.length)} ${parsed.length === 1 ? "message" : "messages"} from Google Messages`,
	);
	// Tallied per message rather than read off `parsed.length`. The runtime
	// drops a record that fails its shape check, so a message the validator
	// rejects was weighed but never accounted for — counting it would let a
	// schema drift that discards every message still report full coverage.
	connectorDiagnostic("google_messages", "emit_finished", {
		phase: "emit",
		pass: "emit",
		messages: parsed.length,
		emitted,
	});
	await progress(
		emitted === 0
			? "No new or changed Google Messages to save"
			: `Saved ${String(emitted)} new or changed ${emitted === 1 ? "message" : "messages"} from Google Messages`,
	);
	// Progress and the coverage below, not a SKIP_RESULT: a skip makes the
	// server drop the saved position, so every sync would send everything again.
	if (unreadable > 0) {
		await progress(
			`${String(unreadable)} ${unreadable === 1 ? "message" : "messages"} could not be copied, because the helper tool gave no date or gave details we can't read`,
		);
	}
	if (unreadChats > 0) {
		await progress(
			`${String(unreadChats)} ${unreadChats === 1 ? "conversation" : "conversations"} could not be read. The next sync tries again`,
		);
	}

	// STATE is written only after every fetched message has passed
	// through the cursor and any resulting RECORD has been handed to
	// emitRecord above — never before. The local-collector runtime only
	// durably commits a buffered STATE cursor after this run's record
	// batches have been enqueued (collector-runner.ts flushes pending
	// record batches before it drains the checkpoint), so a crash or
	// interruption between here and that commit leaves the prior
	// checkpoint (or none, on a first run) in place rather than a
	// checkpoint claiming coverage this run never durably queued.
	// Only a full, unbounded scan where every record validated proves an
	// unseen id is gone; prune then so the saved map tracks live messages.
	if (
		selection.time_range?.since == null &&
		selection.time_range?.until == null &&
		covered === considered &&
		unreadChats === 0
	) {
		cursor.dropUnseenIds();
	}
	await emit({
		type: "STATE",
		stream: "messages",
		cursor: {
			fingerprints: {
				...cursor.toState(),
				...Object.fromEntries(withheldFingerprints),
			},
			sent_only: true,
		},
	});

	// `messages` is this connector's only required stream and previously
	// never proved its own coverage, leaving it permanently unmeasured
	// even on a fully successful run. gmcli's per-conversation query
	// already gives an exact enumerated count (`parsed.length`) every
	// run, so that is the honest `considered`. `covered` is the separate
	// per-message tally above: a fetched-but-unchanged message still counts
	// (its prior emission already durably queued it), but one the shape
	// check rejects does not, because the runtime drops it. Counting both
	// from `parsed.length` made a shortfall unreportable by construction.
	// How many messages an unread conversation has is not known; it counts as
	// one that is missing.
	await emitDetailCoverage(
		{ emit },
		{
			stream: "messages",
			stateStream: "messages",
			requiredKeys: [],
			hydratedKeys: [],
			considered: parsed.length + unreadChats,
			covered,
		},
	);
}

runConnectorGuarded();

function runConnectorGuarded(): void {
	if (!isMainModule(import.meta.url)) {
		return;
	}
	runConnector({
		name: "google_messages",
		validateRecord,
		collect,
	});
}
