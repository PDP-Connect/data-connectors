#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP Signal Desktop Connector (v0.1.0)
 *
 * Reads Signal Desktop's local encrypted `db.sqlite` through the `sigtop`
 * sidecar CLI (github.com/tbvdm/sigtop, ISC license) rather than a native
 * SQLCipher binding: Signal's DB key is protected by Electron's
 * `safeStorage` (OS-keychain-backed AES/PBKDF2 unwrap — KWallet/libsecret
 * on Linux, Keychain on macOS, DPAPI on Windows), and sigtop already
 * implements that unwrap correctly across all three platforms. This is the
 * same "arms-length subprocess" pattern the `slack` connector uses for its
 * own Go sidecar tool — a Go binary kept at a distance rather than
 * reimplemented or natively bound.
 *
 * `sigtop` binary resolution: `SIGTOP_BIN` env var, default `"sigtop"` on
 * PATH — mirrors the analogous `*_BIN`/`resolve*Bin` pattern the `slack`
 * connector uses for its own sidecar. Install:
 * `go install github.com/tbvdm/sigtop@latest` (Linux additionally needs
 * `libsecret-1-dev` + `pkg-config` at build time; see sigtop's README).
 *
 * ## sigtop CLI mechanics (verified directly against sigtop's Go source,
 * github.com/tbvdm/sigtop — a prior design pass assumed `query-database`
 * writes a SQLite file; it does not, and that assumption is corrected
 * here):
 *
 *   - `sigtop check-database` — fast-fail health check (SQLCipher
 *     cipher_integrity_check / integrity_check / foreign_key_check
 *     pragmas). Non-zero exit + failure lines on stdout when the DB fails
 *     a check.
 *   - `sigtop query-database [-o outfile] sql` — writes each result row as
 *     UNESCAPED pipe-delimited text (`strings.Join(columns, "|")`, one
 *     line per row) to `outfile` or stdout. There is no quoting: a column
 *     value containing a literal `|` (e.g. a message body) makes the row
 *     ambiguous to re-split. This connector therefore does NOT use
 *     query-database for anything containing free text.
 *   - `sigtop export-database [-B] [-d dir] file` — decrypts the FULL
 *     database to `file` as a real, regular plaintext SQLite database.
 *     `file` is a positional argument, not `-o`, and sigtop opens it with
 *     `O_EXCL` (fails if it already exists) — this connector always
 *     targets a freshly `mkdtemp`'d path it never pre-creates. This is
 *     the connector's PRIMARY data-access mechanism for `messages`,
 *     `conversations`, and `reactions`: opened read-only with
 *     `node:sqlite`'s `DatabaseSync`. One export, shared across all three
 *     streams, deleted at the end of the run.
 *   - `sigtop export-attachments -M [-i] <dir>` — writes one folder per
 *     conversation. `-M` gives each file its message's send time, which is
 *     how a file is tied to its message: a file's name is not unique and can
 *     change between exports. `-i`, used only for a folder the person chose
 *     and keeps, records what was exported in `<dir>/.incremental` and skips
 *     it next time. It exits non-zero when even one attachment could not be
 *     exported, after writing the others. Attachment BYTES are
 *     encrypted at rest by Signal Desktop itself (a per-attachment
 *     `localKey`); only sigtop knows how to decrypt them, so this
 *     connector never reads Signal's raw `attachments.noindex/` tree
 *     directly — it always goes through this export step first, then
 *     hydrates from sigtop's own (connector-controlled) decrypted output
 *     directory using the exact same TOCTOU-safe O_NOFOLLOW read
 *     primitive (`readAttachmentFileSync`, `resolveSafeAttachmentPath`)
 *     `imessage/index.ts` uses against its own Attachments tree — same
 *     threat model (untrusted path from a local tool's output, trusted
 *     root directory, check-then-read race), so it is imported rather
 *     than re-derived.
 *
 * Signal Desktop's own schema exposes `hasAttachments`/edit-history/
 * reactions only inside each message row's `json` TEXT column, not as
 * flat SQL columns (verified against sigtop's own
 * signal/{message,reaction,attachment}.go, which parses that same JSON
 * envelope for its own text/JSON export formats). `parsers.ts`'s
 * `parseMessageJson`/`extractReactionsFromMessageJson` decode exactly that
 * shape; this connector has no CLI subcommand that emits per-message
 * reaction or attachment-presence data as a flat row, so both are derived
 * here rather than queried directly.
 *
 * Per-attachment metadata (content_type, size, owning message id) comes
 * from Signal Desktop's `message_attachments` table (schema version >=
 * 1360 only — see sigtop's signal/attachment.go), read from the same
 * export-database SQLite file already opened for messages/conversations/
 * reactions. On an older schema lacking that table, attachments still
 * hydrate (bytes + hash) but message_id/content_type degrade to
 * best-effort/null rather than the run failing — the same
 * `tableExists`-gated schema-drift tolerance imessage applies to its own
 * optional tables.
 *
 * Complexity budget: this connector deliberately does NOT copy slack's
 * stall-vs-runtime-timeout budgets, sqlite-lock-race retry counts, scoped-
 * archive reconciliation, or 3-way resumed/failed/throttled outcome
 * machinery — all of that was earned by specific production incidents
 * that have no analog here yet (see slack/index.ts's own module doc for
 * that history). This connector starts at imessage's complexity budget:
 * one subprocess call per concern, schema-drift tolerance via `tableExists`.
 * Additional complexity is warranted only by a real observed failure, not
 * preemptively.
 *
 * Reachability probe and mock-mutation check are permanently and
 * correctly UNKNOWN for this connector: it has no network surface at all
 * (a local subprocess reading a local file), the same shape as
 * imessage/claude_code/whatsapp. That is not a gap the checklist expects
 * closed — see CONNECTOR-CHECKLIST.md's exemption rule and this repo's
 * docs/inbox/report-connector-coverage.md classification table.
 *
 * Target evidence level: Development — real collector, unverified against
 * a live account (CONNECTOR-CHECKLIST.md). No cross-platform testing claim
 * is made anywhere in this connector or its tests: sigtop's own docs and
 * source state the same subcommands/flags behave identically across
 * Linux/macOS/Windows, but only a Linux run (unit tests + a mocked
 * subprocess integration test) has actually been exercised while building
 * this — no real sigtop binary, no real Signal account, no macOS/Windows
 * run.
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import {
	closeSync,
	createReadStream,
	existsSync,
	constants as fsConstants,
	fstatSync,
	mkdtempSync,
	openSync,
	readSync,
	realpathSync,
	rmSync,
} from "node:fs";
import { mkdir, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isMainModule } from "@pdpp/connector-protocol";
import { makeBlobUploadGapReporter } from "../../packages/polyfill-connectors/src/blob-upload-gap.ts";
import { connectorDiagnostic } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import {
	buildDetailCoverageMessage,
	type CollectContext,
	type RecordData,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { recordFingerprint } from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import {
	makeReferenceBlobUploader,
	type ReferenceBlobRef,
	runtimeBlobUploadAvailable,
} from "../../packages/polyfill-connectors/src/reference-blob-uploader.ts";
import {
	buildConversationRecord,
	buildMessageRecord,
	buildReactionRecord,
	extractReactionsFromMessageJson,
	parseMessageJson,
	type SignalConversationRow,
	type SignalMessageRow,
} from "./parsers.ts";
import { validateRecord } from "./schemas.ts";

const PROGRESS_INTERVAL_ROWS = 10_000;
const ATTACHMENT_PROGRESS_INTERVAL = 25;
/**
 * Cap on the messages whose fingerprint is kept between syncs, so the saved
 * state cannot grow without limit. Older ones are only sent again each sync.
 */
const MAX_REMEMBERED_MESSAGES = 200_000;
/** 64 bits are enough to notice a change, and keep the saved state small. */
const FINGERPRINT_LENGTH = 16;

// Conservative default cap for local attachment reads, matching imessage's
// / Gmail's documented-default pattern (25 MiB). Operators can raise/lower
// with PDPP_SIGNAL_MAX_ATTACHMENT_BYTES; non-positive/non-numeric overrides
// are ignored so a misconfigured env var can never silently disable the cap.
export const DEFAULT_MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const MAX_ATTACHMENT_BYTES_ENV = "PDPP_SIGNAL_MAX_ATTACHMENT_BYTES";
const POSITIVE_INTEGER_PATTERN = /^\d+$/;

export function resolveMaxAttachmentBytes(
	env: NodeJS.ProcessEnv = process.env,
): number {
	const raw = env[MAX_ATTACHMENT_BYTES_ENV];
	if (!(raw && POSITIVE_INTEGER_PATTERN.test(raw))) {
		return DEFAULT_MAX_ATTACHMENT_BYTES;
	}
	const parsed = Number.parseInt(raw, 10);
	if (!Number.isFinite(parsed) || parsed <= 0) {
		return DEFAULT_MAX_ATTACHMENT_BYTES;
	}
	return parsed;
}

export function resolveSigtopBin(env: NodeJS.ProcessEnv = process.env): string {
	return env.SIGTOP_BIN || "sigtop";
}

/**
 * Environment variables the sigtop sidecar may inherit. sigtop decrypts Signal
 * Desktop's database with a key from the platform keyring (libsecret over the
 * session D-Bus on Linux, Keychain on macOS, DPAPI on Windows), so it needs the
 * user/home/session variables below. It must not inherit the rest of the
 * connector environment, which holds the run-scoped blob upload credential.
 */
const SIGTOP_ENV_ALLOWLIST: ReadonlySet<string> = new Set([
	"APPDATA",
	"DBUS_SESSION_BUS_ADDRESS",
	"DISPLAY",
	"HOME",
	"LANG",
	"LOCALAPPDATA",
	"LOGNAME",
	"PATH",
	"PROGRAMDATA",
	"SYSTEMROOT",
	"TEMP",
	"TMP",
	"TMPDIR",
	"USER",
	"USERNAME",
	"USERPROFILE",
	"WAYLAND_DISPLAY",
	"WINDIR",
]);
const SIGTOP_ENV_PREFIX_ALLOWLIST = ["LC_", "XDG_", "GNOME_KEYRING_"] as const;

export function sigtopChildEnv(
	env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
	const out: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(env)) {
		if (value === undefined) continue;
		const upper = key.toUpperCase();
		if (
			SIGTOP_ENV_ALLOWLIST.has(upper) ||
			SIGTOP_ENV_PREFIX_ALLOWLIST.some((prefix) => upper.startsWith(prefix))
		) {
			out[key] = value;
		}
	}
	return out;
}

export function formatSigtopMissingError(bin: string): string {
	return [
		`sigtop binary not found: ${bin}`,
		"Install sigtop (github.com/tbvdm/sigtop) and either put it on PATH or set SIGTOP_BIN to its absolute path.",
		"Linux builds additionally require libsecret-1-dev and pkg-config at build time (apt install libsecret-1-dev pkg-config) — see sigtop's README.",
	].join(" ");
}

interface SigtopRunResult {
	code: number | null;
	stderr: string;
	stdout: string;
}

const DEFAULT_SIGTOP_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Spawn `sigtop <args>` and collect its output. Deliberately simple: a
 * single total-runtime timeout, no stall-detection budget, no retry
 * machinery — see this file's module doc for why slack's heavier
 * subprocess runtime is not copied here. `check-database`/
 * `export-database`/`export-attachments` are all bounded, single-shot
 * operations against a local file, not a multi-hour network archive dump.
 */
export function runSigtop(
	args: string[],
	{ timeoutMs = DEFAULT_SIGTOP_TIMEOUT_MS }: { timeoutMs?: number } = {},
): Promise<SigtopRunResult> {
	const bin = resolveSigtopBin();
	return new Promise((resolve, reject) => {
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(bin, args, {
				env: sigtopChildEnv(),
				stdio: ["ignore", "pipe", "pipe"],
			});
		} catch (err) {
			reject(err instanceof Error ? err : new Error(String(err)));
			return;
		}
		let stdout = "";
		let stderr = "";
		let settled = false;
		const timer = setTimeout(() => {
			if (settled) {
				return;
			}
			settled = true;
			// Settle only once it is gone, so that the caller can delete what it
			// was writing.
			const fail = () =>
				reject(
					new Error(
						`sigtop_timeout: '${args[0] ?? ""}' did not complete within ${timeoutMs}ms`,
					),
				);
			if (child.exitCode !== null || child.signalCode !== null) fail();
			else child.once("exit", fail).kill("SIGKILL");
		}, timeoutMs);
		timer.unref?.();

		child.stdout?.on("data", (d: Buffer) => {
			stdout += d.toString();
		});
		child.stderr?.on("data", (d: Buffer) => {
			stderr += d.toString();
		});
		child.on("error", (err: NodeJS.ErrnoException) => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			if (err.code === "ENOENT") {
				reject(
					new Error(`sigtop_not_found: ${formatSigtopMissingError(bin)}`, {
						cause: err,
					}),
				);
				return;
			}
			reject(err);
		});
		child.on("close", (code) => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			resolve({ code, stderr, stdout });
		});
	});
}

// Returns true when `table` exists in the opened database. Signal
// Desktop's schema has changed columns/tables across app versions (e.g.
// `message_attachments` only exists from schema version 1360 onward — see
// sigtop's signal/attachment.go). A stream built on an absent table
// degrades to a best-effort/SKIP_RESULT outcome rather than crashing the
// whole run, mirroring imessage's identical `tableExists` gate.
function tableExists(db: DatabaseSync, table: string): boolean {
	const row = db
		.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
		.get(table);
	return row !== undefined;
}

function columnExists(
	db: DatabaseSync,
	table: string,
	column: string,
): boolean {
	const rows = db
		.prepare(`PRAGMA table_info(${table})`)
		.iterate() as IterableIterator<{ name: string }>;
	for (const r of rows) {
		if (r.name === column) {
			return true;
		}
	}
	return false;
}

/**
 * Runs `fn` with a new folder only this user can read, and deletes it
 * whatever happens: what sigtop writes there is decrypted.
 */
async function withScratchFolder<T>(
	fn: (dir: string) => Promise<T>,
): Promise<T> {
	const dir = mkdtempSync(join(tmpdir(), "pdpp-signal-"));
	try {
		return await fn(dir);
	} finally {
		deleteFolders([dir]);
	}
}

/** Runs `fn` against a freshly exported and opened copy of Signal's database. */
function withExportedDatabase<T>(
	fn: (db: DatabaseSync) => Promise<T>,
): Promise<T> {
	return withScratchFolder(async (dir) => {
		// sigtop's export-database opens its target with O_EXCL and fails if it
		// already exists, so the file is never created here.
		const dbFile = join(dir, "export.sqlite");
		const result = await runSigtop(["export-database", dbFile]);
		if (result.code !== 0) {
			throw new Error(
				`sigtop_export_database_failed: sigtop could not export the Signal database (exit code ${String(result.code)}).`,
			);
		}
		const db = new DatabaseSync(dbFile, { readOnly: true });
		try {
			return await fn(db);
		} finally {
			db.close();
		}
	});
}

const SCRATCH_FOLDER = /^pdpp-signal-[A-Za-z0-9]{6}$/;
/** Versions up to 0.1.5 exported every sync's attachments here and kept them. */
const KEPT_ATTACHMENTS_FOLDER = /^pdpp-signal-attachments-[0-9a-f-]{36}$/;
/** Long enough that no running sync still uses the folder. */
const LEFTOVER_AGE_MS = 24 * 60 * 60 * 1000;

/** Temporary folders of earlier syncs that nothing deleted, for example because the process was killed. */
async function leftoverFolders(name: RegExp): Promise<string[]> {
	const out: string[] = [];
	const entries = await readdir(tmpdir(), { withFileTypes: true });
	for (const entry of entries) {
		if (!(entry.isDirectory() && name.test(entry.name))) continue;
		const dir = join(tmpdir(), entry.name);
		const info = await stat(dir).catch(() => null);
		if (info && Date.now() - info.mtimeMs > LEFTOVER_AGE_MS) out.push(dir);
	}
	return out;
}

/**
 * Deletes folders of decrypted copies. One that cannot be deleted is left for
 * a later sync; the system's own error names the chat, so it is not repeated.
 */
function deleteFolders(dirs: readonly string[]): void {
	for (const dir of dirs) {
		try {
			rmSync(dir, { force: true, maxRetries: 3, recursive: true });
		} catch {
			console.error(
				"signal: could not delete a temporary folder; a later sync tries again",
			);
		}
	}
}

/**
 * `sourceServiceId` is not a flat column on `messages` in any schema
 * version sigtop supports (verified against signal/message.go) — it is
 * obtained by joining the message's own sender identifier against
 * `conversations.serviceId`. Older schema versions use `source`/
 * `sourceUuid` instead of `sourceServiceId` on the message row itself;
 * this connector targets current (schema >= 88) Signal Desktop databases,
 * consistent with sigtop's own newest-first column preference, and
 * degrades `sender` to null on a database old enough to lack the
 * `sourceServiceId` column rather than failing the whole stream.
 *
 * `sender` resolves through `LEFT JOIN conversations AS c ON
 * m.sourceServiceId = c.serviceId`, selecting `c.id` rather than the raw
 * `sourceServiceId` — matching sigtop's own sender resolution (verified
 * against signal/message.go's schema>=88 query, which performs the
 * identical join and returns the same `conversations.id`). This is a
 * deliberate identity choice, not an incidental copy of sigtop's shape:
 * Signal Desktop's schema gives every contact exactly one 1:1
 * `conversations` row (a "recipient" and its "conversation" are the same
 * row), so `c.id` is that contact's own canonical identity row — the same
 * id this connector's own `conversations` stream emits as `id`. Joining
 * lets `messages.sender` actually foreign-key against `conversations.id`
 * (what a consumer joining sender -> conversations would need); the raw
 * `sourceServiceId` ACI/PNI UUID is a different identifier space that
 * matches nothing else this connector emits. On a database old enough to
 * lack `conversations.serviceId`, the join degrades to `NULL` the same way
 * a missing `messages.sourceServiceId` already does.
 */
function messagesSelect(db: DatabaseSync): string {
	const hasSourceServiceId = columnExists(db, "messages", "sourceServiceId");
	const hasReceivedAtMs = columnExists(db, "messages", "received_at_ms");
	const hasConversationServiceId = columnExists(
		db,
		"conversations",
		"serviceId",
	);
	let senderExpr = "NULL";
	if (hasSourceServiceId) {
		// With both columns present the join resolves the sender to a conversation
		// id; without `conversations.serviceId` the raw service id is the best the
		// schema can offer. Neither column means no sender at all.
		senderExpr = hasConversationServiceId ? "c.id" : "m.sourceServiceId";
	}
	const receivedExpr = hasReceivedAtMs ? "m.received_at_ms" : "NULL";
	const joinClause =
		hasSourceServiceId && hasConversationServiceId
			? "LEFT JOIN conversations AS c ON m.sourceServiceId = c.serviceId"
			: "";
	// Current Signal Desktop versions keep a message's attachments in their own
	// table and remove them from its json.
	const attachmentRowsExpr = tableExists(db, "message_attachments")
		? `EXISTS (SELECT 1 FROM message_attachments AS a WHERE ${ROOT_ATTACHMENT} AND a.messageId = m.id)`
		: "0";
	return `
    SELECT m.id AS id, m.conversationId AS conversationId, ${senderExpr} AS sourceServiceId,
           m.sent_at AS sentAt, ${receivedExpr} AS receivedAtMs, m.body AS body, m.type AS type,
           m.json AS json, ${attachmentRowsExpr} AS hasAttachmentRows
    FROM messages AS m
    ${joinClause}
    ORDER BY m.sent_at ASC
  `;
}

/** What sigtop exports: the message's own attachments, not those of its edits, quote or link preview. */
const ROOT_ATTACHMENT =
	"a.attachmentType = 'attachment' AND a.editHistoryIndex = -1";

function conversationsSelect(): string {
	return `
    SELECT id, type, name, e164, serviceId, groupId
    FROM conversations
    ORDER BY id ASC
  `;
}

/** A saved state value as an object; anything else reads as empty. */
function savedObject(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

/**
 * Says how many of a stream's items this sync could account for. When some are
 * missing it is said in words only: the local collector ends the run on a
 * coverage report with a shortfall, and a SKIP_RESULT that names a stream keeps
 * its position from being saved. One item that stays unreadable would then make
 * every sync fail, or forget what it sent.
 */
async function reportCoverage(
	{ emit, progress }: CollectContext,
	stream: string,
	considered: number,
	covered: number,
): Promise<void> {
	if (covered < considered) {
		await progress(
			`Only ${covered} of ${considered} ${stream} could be copied from Signal. The others are tried again at the next sync.`,
			{ stream },
		);
		return;
	}
	await emit(
		buildDetailCoverageMessage({
			stream,
			stateStream: stream,
			requiredKeys: [],
			hydratedKeys: [],
			considered,
			covered,
		}),
	);
}

/**
 * Sends messages that are new or changed since the last sync. Every sync
 * reads all rows, because an edit, a deletion or a late message can touch any
 * of them and no date tells which.
 */
class MessageSync {
	readonly #ctx: CollectContext;
	readonly #prior: Record<string, unknown>;
	readonly #next = new Map<string, unknown>();

	constructor(ctx: CollectContext) {
		this.#ctx = ctx;
		this.#prior = savedObject(savedObject(ctx.state.messages).fingerprints);
	}

	async send(record: RecordData): Promise<void> {
		const { collectionMode, emitRecord, isRecordSelected } = this.#ctx;
		const id = String(record.id);
		const prior = this.#prior[id];
		if (!(isRecordSelected?.("messages", record) ?? true)) {
			// Not sent, so not remembered as sent either.
			if (prior !== undefined) this.#next.set(id, prior);
			return;
		}
		const fingerprint = recordFingerprint(record).slice(0, FINGERPRINT_LENGTH);
		if (collectionMode === "full_refresh" || prior !== fingerprint) {
			await emitRecord("messages", record);
		}
		// A record that fails its check was reported, not stored.
		if (validateRecord("messages", record).ok) this.#next.set(id, fingerprint);
	}

	cursor(): Record<string, unknown> {
		return {
			fingerprints: Object.fromEntries(
				[...this.#next].slice(-MAX_REMEMBERED_MESSAGES),
			),
		};
	}
}

/**
 * Sends reactions that are new since the last sync, and deletes those that
 * were changed or taken back. A reaction is only deleted when its message is
 * there and lists its reactions without it, every one of them readable: the
 * unreadable one may be the one that seems to be missing. Every reaction that
 * is not deleted, or whose deletion this request leaves out, is remembered.
 *
 * Deletions wait for `finish`, right before the position. In a sync that stops
 * between the two, a deleted reaction would still be remembered as sent, and
 * it would not come back when the person sets it again.
 */
class ReactionSync {
	readonly #ctx: CollectContext;
	readonly #prior: Record<string, unknown>;
	readonly #next: Record<string, string[]> = {};
	readonly #gone: { id: string; removed: true }[] = [];
	considered = 0;
	unreadable = 0;

	constructor(ctx: CollectContext) {
		this.#ctx = ctx;
		this.#prior = savedObject(savedObject(ctx.state.reactions).by_message);
	}

	async send(messageId: string, rawJson: string | null): Promise<void> {
		const { collectionMode, emitRecord, isRecordSelected } = this.#ctx;
		const saved = this.#prior[messageId];
		const prior = new Set<unknown>(Array.isArray(saved) ? saved : []);
		const json = parseMessageJson(rawJson);
		const kept = new Set<string>();
		const listed = new Set<string>();
		const reactions = extractReactionsFromMessageJson(messageId, json);
		const listIsReadable =
			Array.isArray(json.reactions) && reactions.droppedCount === 0;
		this.considered += reactions.length + reactions.droppedCount;
		this.unreadable += reactions.droppedCount;
		for (const reaction of reactions) {
			const record = buildReactionRecord(reaction);
			const id = String(record.id);
			listed.add(id);
			if (!(isRecordSelected?.("reactions", record) ?? true)) continue;
			if (collectionMode === "full_refresh" || !prior.has(id)) {
				await emitRecord("reactions", record);
			}
			if (validateRecord("reactions", record).ok) kept.add(id);
		}
		for (const id of prior) {
			if (typeof id !== "string" || kept.has(id)) continue;
			const deletion = { id, removed: true } as const;
			if (
				listIsReadable &&
				!listed.has(id) &&
				(isRecordSelected?.("reactions", deletion) ?? true)
			) {
				this.#gone.push(deletion);
			} else {
				kept.add(id);
			}
		}
		if (kept.size > 0) this.#next[messageId] = [...kept];
	}

	/** Remembers what was sent for a message that this sync does not send. */
	keep(messageId: string): void {
		const saved = this.#prior[messageId];
		if (Array.isArray(saved)) {
			this.#next[messageId] = saved.filter((id) => typeof id === "string");
		}
	}

	/** Sends the deletions, and returns the position to save. */
	async finish(): Promise<Record<string, unknown>> {
		for (const deletion of this.#gone) {
			await this.#ctx.emitRecord("reactions", deletion);
		}
		return { by_message: this.#next };
	}
}

async function emitConversationRows(
	db: DatabaseSync,
	emitRecord: (stream: string, data: RecordData) => Promise<void>,
): Promise<number> {
	const rows = db
		.prepare(conversationsSelect())
		.iterate() as IterableIterator<SignalConversationRow>;
	let emitted = 0;
	for (const r of rows) {
		await emitRecord("conversations", buildConversationRecord(r));
		emitted += 1;
	}
	return emitted;
}

// ─── Attachment hydration (reused pattern from imessage/index.ts) ───────

interface SafeAttachmentPathResult {
	ok: boolean;
	path: string | null;
}

/**
 * Resolves `rawPath` (sigtop's own exported-attachment path) against
 * `root` (sigtop's export directory) and verifies the result genuinely
 * resolves inside `root` before returning it. Identical logic to
 * imessage's `resolveSafeAttachmentPath` — the threat model is the same
 * (untrusted path from a local tool's output, trusted root directory,
 * TOCTOU race between check and read) even though sigtop's export
 * directory is connector-controlled and arguably a stronger boundary than
 * imessage's user-owned Attachments tree.
 */
function resolveSafeAttachmentPath(
	rawPath: string,
	root: string,
): SafeAttachmentPathResult {
	let realRoot: string;
	try {
		realRoot = realpathSync(root);
	} catch {
		return { ok: false, path: null };
	}
	let realCandidate: string;
	try {
		realCandidate = realpathSync(rawPath);
	} catch {
		return { ok: false, path: null };
	}
	const withinRoot =
		realCandidate === realRoot || realCandidate.startsWith(realRoot + sep);
	if (!withinRoot) {
		return { ok: false, path: null };
	}
	return { ok: true, path: realCandidate };
}

export interface AttachmentHydrationResult {
	blobRef: ReferenceBlobRef | null;
	bytes: Buffer | null;
	contentSha256: string | null;
	hydrationError: string | null;
	hydrationStatus: "deferred" | "hydrated" | "failed" | "too_large" | "missing";
	sizeBytes: number | null;
}

function missingAttachmentResult(): AttachmentHydrationResult {
	return {
		blobRef: null,
		bytes: null,
		contentSha256: null,
		hydrationError:
			"attachment file is missing, unreadable, or was replaced with a symlink.",
		hydrationStatus: "missing",
		sizeBytes: null,
	};
}

/**
 * Bounded local read with the check-then-read (TOCTOU) window closed —
 * verbatim port of imessage/index.ts's `readAttachmentFileSync`. See that
 * file's doc comment for the full O_NOFOLLOW rationale; it applies
 * unchanged here since the threat model (canonicalize-then-verify
 * followed by a separate read syscall) is identical. Linux (this
 * connector's development/test platform) supports O_NOFOLLOW
 * unconditionally, and so do macOS/Windows (sigtop's other supported
 * platforms per Node's fs module) — untested here, see module doc.
 */
export function readAttachmentFileSync(
	localPath: string,
	maxBytes: number,
): AttachmentHydrationResult {
	let fd: number;
	try {
		// biome-ignore lint/suspicious/noBitwiseOperators: composing POSIX open() flags requires a bitmask OR, not logical OR.
		fd = openSync(localPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
	} catch {
		return missingAttachmentResult();
	}
	try {
		let size: number;
		try {
			({ size } = fstatSync(fd));
		} catch (err) {
			return {
				blobRef: null,
				bytes: null,
				contentSha256: null,
				hydrationError:
					err instanceof Error
						? err.message
						: "Failed to stat attachment file.",
				hydrationStatus: "failed",
				sizeBytes: null,
			};
		}
		if (size > maxBytes) {
			return {
				blobRef: null,
				bytes: null,
				contentSha256: null,
				hydrationError: `attachment exceeds max size: ${size} > ${maxBytes} bytes`,
				hydrationStatus: "too_large",
				sizeBytes: size,
			};
		}
		const buffer = Buffer.alloc(size);
		let offset = 0;
		try {
			while (offset < size) {
				const bytesRead = readSync(fd, buffer, offset, size - offset, offset);
				if (bytesRead === 0) {
					break;
				}
				offset += bytesRead;
			}
		} catch (err) {
			return {
				blobRef: null,
				bytes: null,
				contentSha256: null,
				hydrationError:
					err instanceof Error
						? err.message
						: "Failed to read attachment file.",
				hydrationStatus: "failed",
				sizeBytes: size,
			};
		}
		const bytes = offset === size ? buffer : buffer.subarray(0, offset);
		const contentSha256 = createHash("sha256").update(bytes).digest("hex");
		return {
			blobRef: null,
			bytes,
			contentSha256,
			hydrationError: null,
			hydrationStatus: "deferred",
			sizeBytes: bytes.byteLength,
		};
	} finally {
		try {
			closeSync(fd);
		} catch {
			// Nothing actionable: the read outcome above is already decided.
		}
	}
}

function uploadAttachmentBlob(args: {
	bytes: Buffer;
	mimeType: string;
	recordKey: string;
}): Promise<ReferenceBlobRef | null> {
	const rsUrl = process.env.PDPP_RS_URL || process.env.RS_URL;
	const uploadToken = process.env.PDPP_BLOB_UPLOAD_TOKEN;
	if (!(runtimeBlobUploadAvailable(process.env) && rsUrl && uploadToken)) {
		return Promise.resolve(null);
	}
	const uploader = makeReferenceBlobUploader({
		connectorInstanceId: process.env.PDPP_CONNECTOR_INSTANCE_ID || null,
		uploadToken,
		rsUrl,
	});
	return uploader({
		connectorId: "https://registry.pdpp.org/connectors/signal",
		content: [args.bytes],
		mimeType: args.mimeType,
		recordKey: args.recordKey,
		stream: "attachments",
	});
}

function sha256(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

/** The digest of a file of any size; null when it cannot be read. */
async function fileDigest(path: string): Promise<string | null> {
	const hash = createHash("sha256");
	try {
		for await (const chunk of createReadStream(path)) hash.update(chunk);
	} catch {
		return null;
	}
	return hash.digest("hex");
}

/**
 * The id of an exported attachment. In a folder the person keeps, its path
 * never changes, so the path is the id. A temporary folder is new each sync,
 * and the names in it change when a contact is renamed or an older message
 * expires; there the id is made of when the attachment was sent and what it
 * holds, and a counter for the same picture sent twice at once.
 */
class AttachmentIds {
	readonly #keptFolder: boolean;
	readonly #seen = new Map<string, number>();

	constructor(keptFolder: boolean) {
		this.#keptFolder = keptFolder;
	}

	/** Null when the id needs the content and that could not be read. */
	idFor(file: ExportedFile, digest: string | null): string | null {
		if (this.#keptFolder) return sha256(file.path);
		if (digest === null) return null;
		const sent = `${file.sentAtMs}:${digest}`;
		const count = this.#seen.get(sent) ?? 0;
		this.#seen.set(sent, count + 1);
		return sha256(`${sent}:${count}`);
	}
}

interface AttachmentRow {
	contentType: string | null;
	fileName: string | null;
	messageId: string;
	sentAt: number | null;
	size: number | null;
}

/** The one value all rows share, or null. */
function shared<T>(values: readonly (T | null)[]): T | null {
	const [first = null] = values;
	return values.every((value) => value === first) ? first : null;
}

/**
 * Ties exported files to their rows in Signal's own table (schema >= 1360
 * only, see this file's module doc). A file has its message's send time and
 * the row's size. In a folder the person keeps, files exported by an older
 * version do not have that time: there a name that only one message uses
 * will do. Where several messages fit, the file is tied to none.
 */
class AttachmentLinks {
	readonly #bySending = new Map<string, AttachmentRow[]>();
	readonly #byName = new Map<string, AttachmentRow[]>();

	constructor(db: DatabaseSync, keptFolder: boolean) {
		if (!tableExists(db, "message_attachments")) return;
		const rows = db
			.prepare(
				`SELECT a.messageId, a.contentType, a.fileName, a.size, m.sent_at AS sentAt
         FROM message_attachments AS a JOIN messages AS m ON m.id = a.messageId
         WHERE ${ROOT_ATTACHMENT}`,
			)
			.iterate() as IterableIterator<AttachmentRow>;
		const add = (
			index: Map<string, AttachmentRow[]>,
			key: string,
			row: AttachmentRow,
		) => {
			const known = index.get(key);
			if (known) known.push(row);
			else index.set(key, [row]);
		};
		for (const row of rows) {
			add(this.#bySending, `${row.sentAt ?? 0}:${row.size}`, row);
			if (keptFolder && row.fileName) add(this.#byName, row.fileName, row);
		}
	}

	find(file: ExportedFile): {
		contentType: string | null;
		messageId: string | null;
	} {
		const rows =
			this.#bySending.get(`${file.sentAtMs}:${file.size}`) ??
			this.#byName.get(basename(file.path)) ??
			[];
		const messageId = shared(rows.map((row) => row.messageId));
		return {
			contentType: shared(rows.map((row) => row.contentType)),
			messageId,
		};
	}
}

interface ExportedFile {
	path: string;
	/** The file's time, which sigtop set to the message's send time. */
	sentAtMs: number;
	size: number;
}

/** sigtop's own list of what it exported, in a folder used with `-i`. */
const INCREMENTAL_MARKER = ".incremental";

interface ExportedFiles {
	files: ExportedFile[];
	/** Folders and files that could not be read, so `files` is not complete. */
	unread: number;
}

/**
 * Recursively lists every regular file under `dir`. sigtop's
 * `export-attachments` lays files out in a nested directory structure (one
 * subdirectory per conversation), so a flat `readdirSync` is not enough.
 * Symlinks encountered during the walk are not traversed (Node's
 * `withFileTypes` reports them as `isSymbolicLink()`, which this function
 * skips) — the eventual read still goes through
 * `resolveSafeAttachmentPath` + `readAttachmentFileSync`'s O_NOFOLLOW gate
 * regardless, but skipping them here avoids walking into an
 * attacker-controlled subtree during enumeration itself.
 */
async function listExportedAttachmentFiles(
	dir: string,
): Promise<ExportedFiles> {
	const files: ExportedFile[] = [];
	let unread = 0;
	async function walk(current: string): Promise<void> {
		let entries: Dirent[];
		try {
			entries = await readdir(current, { withFileTypes: true });
		} catch {
			unread += 1;
			return;
		}
		for (const entry of entries) {
			const full = join(current, entry.name);
			if (entry.isDirectory()) {
				await walk(full);
			} else if (entry.isFile() && entry.name !== INCREMENTAL_MARKER) {
				const info = await stat(full).catch(() => null);
				if (info) {
					files.push({
						path: full,
						sentAtMs: Math.round(info.mtimeMs),
						size: info.size,
					});
				} else {
					unread += 1;
				}
			}
		}
	}
	await walk(dir);
	return { files, unread };
}

/**
 * What this sync stored, by chat folder and content together: the same
 * picture in another chat is another record.
 */
class StoredFiles {
	readonly #exportRoot: string;
	readonly #sentAtMs = new Map<string, number[]>();
	readonly #waiting = new Set<string>();

	constructor(exportRoot: string) {
		this.#exportRoot = exportRoot;
	}

	static key(root: string, path: string, digest: string): string {
		return `${relative(root, dirname(path))}/${digest}`;
	}

	add(
		file: ExportedFile,
		digest: string,
		status: AttachmentHydrationResult["hydrationStatus"],
	): void {
		const key = StoredFiles.key(this.#exportRoot, file.path, digest);
		if (status === "hydrated") {
			const sent = this.#sentAtMs.get(key);
			if (sent) sent.push(file.sentAtMs);
			else this.#sentAtMs.set(key, [file.sentAtMs]);
		} else if (status !== "too_large") {
			this.#waiting.add(key);
		}
	}

	/** How many were stored with their file, of those sent before `timeMs`. */
	sentBefore(key: string, timeMs: number): number {
		const sent = this.#sentAtMs.get(key) ?? [];
		return sent.filter((at) => at <= timeMs).length;
	}

	/** Whether a file of this kind could not be uploaded, so a later sync may store it. */
	waitsFor(key: string): boolean {
		return this.#waiting.has(key);
	}
}

function readExportedAttachment(
	localPath: string,
	maxBytes: number,
	exportRoot: string,
): AttachmentHydrationResult {
	const safe = resolveSafeAttachmentPath(localPath, exportRoot);
	if (safe.ok && safe.path) return readAttachmentFileSync(safe.path, maxBytes);
	return {
		...missingAttachmentResult(),
		hydrationError:
			"attachment file is missing, unreadable, or outside the trusted export root.",
	};
}

async function uploadExportedAttachment(
	local: AttachmentHydrationResult,
	contentType: string,
	id: string,
	reportBlobUploadGap: () => Promise<void>,
): Promise<AttachmentHydrationResult> {
	if (!(local.hydrationStatus === "deferred" && local.bytes)) {
		return local;
	}
	try {
		await reportBlobUploadGap();
		const blobRef = await uploadAttachmentBlob({
			bytes: local.bytes,
			mimeType: contentType,
			recordKey: id,
		});
		return {
			...local,
			blobRef,
			contentSha256: blobRef?.sha256 ?? local.contentSha256,
			hydrationStatus: blobRef ? "hydrated" : "deferred",
			sizeBytes: blobRef?.size_bytes ?? local.sizeBytes,
		};
	} catch (err) {
		return {
			...local,
			blobRef: null,
			hydrationError:
				err instanceof Error ? err.message : "Attachment blob upload failed.",
			hydrationStatus: "failed",
		};
	}
}

/**
 * The ids of the attachments that were stored with their file. A record
 * without its file must never replace one of these: once the message has
 * expired in Signal, no sync can bring the file back.
 *
 * Beside the ids stands what each record said when it was stored, for the
 * files of this export. An ordinary sync uploads a file only when it is new or
 * something in its record changed. A full refresh uploads all of them again;
 * that is how a file that the server lost comes back.
 */
class StoredWithFile {
	readonly #fullRefresh: boolean;
	readonly #ids: Set<unknown>;
	readonly #next = new Map<string, string>();
	readonly #prior: Record<string, unknown>;

	constructor(ctx: CollectContext) {
		const saved = savedObject(ctx.state.attachments);
		this.#fullRefresh = ctx.collectionMode === "full_refresh";
		this.#ids = new Set(Array.isArray(saved.with_file) ? saved.with_file : []);
		this.#prior = savedObject(saved.fingerprints);
	}

	has(id: string): boolean {
		return this.#ids.has(id.slice(0, FINGERPRINT_LENGTH));
	}

	/** Whether this file is stored and its record says the same as then. */
	isUnchanged(id: string, fingerprint: string): boolean {
		const key = id.slice(0, FINGERPRINT_LENGTH);
		const unchanged =
			!this.#fullRefresh &&
			this.#ids.has(key) &&
			this.#prior[key] === fingerprint;
		if (unchanged) this.#next.set(key, fingerprint);
		return unchanged;
	}

	add(record: RecordData, fingerprint: string): void {
		const key = String(record.id).slice(0, FINGERPRINT_LENGTH);
		this.#ids.add(key);
		// A record that fails its check was reported, not stored.
		if (validateRecord("attachments", record).ok) {
			this.#next.set(key, fingerprint);
		}
	}

	/** Older versions read `with_file` as this list, so it keeps its shape. */
	cursor(): { fingerprints: Record<string, string>; with_file: unknown[] } {
		return {
			fingerprints: Object.fromEntries(this.#next),
			with_file: [...this.#ids],
		};
	}
}

/**
 * Sends one record per exported file. Returns how many files could not be
 * read, and how many could be read but not stored.
 */
async function emitAttachmentRows({
	ctx,
	exportRoot,
	files,
	ids,
	links,
	stored,
	withFile,
}: {
	ctx: CollectContext;
	exportRoot: string;
	files: readonly ExportedFile[];
	ids: AttachmentIds;
	links: AttachmentLinks;
	stored: StoredFiles;
	withFile: StoredWithFile;
}): Promise<{ refused: number; unread: number }> {
	const { emit, emitRecord, isRecordSelected, progress } = ctx;
	const maxBytes = resolveMaxAttachmentBytes(process.env);
	const reportBlobUploadGap = makeBlobUploadGapReporter({
		connector: "signal",
		emit,
		stream: "attachments",
	});
	let checked = 0;
	let refused = 0;
	let unread = 0;
	for (const file of files) {
		// Before the work, so that files with nothing new count too.
		if (checked > 0 && checked % ATTACHMENT_PROGRESS_INTERVAL === 0) {
			connectorDiagnostic("signal", "stage_progress", {
				phase: "emit",
				pass: "emit",
				stream: "attachments",
				item: checked,
			});
			await progress(`Checked ${checked} of ${files.length} attachments`, {
				stream: "attachments",
			});
		}
		checked += 1;
		const local = readExportedAttachment(file.path, maxBytes, exportRoot);
		const digest = local.contentSha256 ?? (await fileDigest(file.path));
		if (digest === null) unread += 1;
		const id = ids.idFor(file, digest);
		if (id === null) continue;
		const link = links.find(file);
		const contentType = link.contentType || "application/octet-stream";
		// The content is named here because a kept folder's id is only the path.
		const fingerprint = recordFingerprint({
			message_id: link.messageId,
			filename: basename(file.path),
			content_type: contentType,
			size_bytes: local.sizeBytes ?? file.size,
			content_sha256: digest,
		}).slice(0, FINGERPRINT_LENGTH);
		if (digest !== null && withFile.isUnchanged(id, fingerprint)) {
			stored.add(file, digest, "hydrated");
			continue;
		}
		const result = await uploadExportedAttachment(
			local,
			contentType,
			id,
			reportBlobUploadGap,
		);
		if (digest !== null) stored.add(file, digest, result.hydrationStatus);
		if (result.blobRef === null && withFile.has(id)) continue;
		if (digest !== null && result.hydrationStatus === "failed") refused += 1;

		const record = {
			id,
			message_id: link.messageId,
			conversation_id: null,
			filename: basename(file.path),
			content_type: contentType,
			size_bytes: result.sizeBytes ?? file.size,
			content_sha256: result.contentSha256,
			hydration_status: result.hydrationStatus,
			hydration_error: result.hydrationError,
			blob_ref: result.blobRef,
		};
		await emitRecord("attachments", record);
		if (result.blobRef && (isRecordSelected?.("attachments", record) ?? true)) {
			withFile.add(record, fingerprint);
		}
	}
	return { refused, unread };
}

/**
 * Versions up to 0.1.5 stored every attachment again on each sync, under an
 * id made of its path in that sync's own temporary folder. Where the folder
 * is still there, those ids are known exactly. Those of one chat and one
 * content are deleted only when this sync stored at least as many that the
 * old one can have seen: with fewer, one of them is of an attachment that
 * Signal no longer has, and nothing tells which, so all of them stay.
 *
 * Returns whether a later sync has nothing more to do with the folder.
 */
async function deleteDoubledCopies(
	folder: string,
	stored: StoredFiles,
	exportComplete: boolean,
	emitRecord: CollectContext["emitRecord"],
): Promise<boolean> {
	const { files, unread } = await listExportedAttachmentFiles(folder);
	if (unread > 0) return false;
	const copies = new Map<string, ExportedFile[]>();
	for (const file of files) {
		const digest = await fileDigest(file.path);
		if (digest === null) return false;
		const key = StoredFiles.key(folder, file.path, digest);
		const same = copies.get(key);
		if (same) same.push(file);
		else copies.set(key, [file]);
	}
	if (existsSync(join(folder, INCREMENTAL_MARKER))) {
		// Those versions stored sigtop's own list as an attachment too.
		const id = sha256(join(folder, INCREMENTAL_MARKER));
		await emitRecord("attachments", { id, removed: true });
	}
	let settled = true;
	for (const [key, same] of copies) {
		// These files do not carry their message's time, but that of the export.
		const exportedAt = Math.min(...same.map((file) => file.sentAtMs));
		if (stored.sentBefore(key, exportedAt) < same.length) {
			if (!exportComplete || stored.waitsFor(key)) settled = false;
			continue;
		}
		for (const { path } of same) {
			await emitRecord("attachments", { id: sha256(path), removed: true });
		}
	}
	return settled;
}

/** sigtop's line for an attachment that Signal Desktop has not downloaded. */
const NOT_DOWNLOADED =
	/skipping (?:pending attachment|attachment without path) \(conversation: /;
/** sigtop's lines for an attachment it exported under a name without a type. */
const EXPORTED =
	/no filename extension for content type|attachment without content type/;

/** Folders to delete once the server has stored this sync. */
const foldersToDelete: string[] = [];

async function collectAttachments(ctx: CollectContext): Promise<void> {
	const keptFolder = process.env.SIGNAL_ATTACHMENTS_EXPORT_DIR;
	if (keptFolder) {
		await mkdir(keptFolder, { recursive: true });
		await collectAttachmentsInto(keptFolder, true, ctx);
		return;
	}
	await withScratchFolder((dir) => collectAttachmentsInto(dir, false, ctx));
}

async function collectAttachmentsInto(
	exportRoot: string,
	keptFolder: boolean,
	ctx: CollectContext,
): Promise<void> {
	const { emit, emitRecord, progress } = ctx;
	connectorDiagnostic("signal", "stage_progress", {
		phase: "index",
		pass: "index",
		stream: "attachments",
		detail: "exporting via sigtop",
	});
	await progress("Exporting your Signal attachments", {
		stream: "attachments",
	});
	const result = await runSigtop([
		"export-attachments",
		"-M",
		...(keptFolder ? ["-i"] : []),
		exportRoot,
	]);
	const { files, unread: unlisted } =
		await listExportedAttachmentFiles(exportRoot);
	// No line is repeated anywhere: they can hold a chat's name or phone number.
	const lines = result.stderr.trim().split("\n");
	const notDownloaded = lines.filter((line) => NOT_DOWNLOADED.test(line));
	const exportFailed =
		result.code !== 0 &&
		lines.some((line) => !(NOT_DOWNLOADED.test(line) || EXPORTED.test(line)));
	if (files.length === 0 && exportFailed) {
		throw new Error(
			`sigtop_export_attachments_failed: sigtop could not export any attachment (exit code ${String(result.code)}). Run "sigtop export-attachments" in a terminal to see why.`,
		);
	}
	if (files.length === 0 && unlisted > 0) {
		throw new Error(
			"signal_attachments_unreadable: the folder with the exported attachments could not be read.",
		);
	}
	const links = await withExportedDatabase((db) =>
		Promise.resolve(new AttachmentLinks(db, keptFolder)),
	);

	connectorDiagnostic("signal", "stage_progress", {
		phase: "emit",
		pass: "emit",
		stream: "attachments",
		detail: "hydrating rows",
	});
	await progress("Importing your Signal attachments", {
		stream: "attachments",
	});
	const stored = new StoredFiles(exportRoot);
	const withFile = new StoredWithFile(ctx);
	const { refused, unread } = await emitAttachmentRows({
		ctx,
		exportRoot,
		files,
		ids: new AttachmentIds(keptFolder),
		links,
		stored,
		withFile,
	});
	await reportCoverage(
		ctx,
		"attachments",
		// How many a failed export left out is not known; it is at least one.
		files.length + unlisted + notDownloaded.length + (exportFailed ? 1 : 0),
		files.length - unread - refused,
	);
	if (files.length === 0) {
		await emit({
			type: "SKIP_RESULT",
			stream: "attachments",
			reason: "no_attachments_exported",
			message: "sigtop export-attachments produced no files for this account.",
		});
	}
	const scope = ctx.requested.get("attachments");
	if (!(scope?.resources || scope?.time_range)) {
		// A narrower request may leave out the new record or the old one's
		// deletion, so the folders wait for a full one.
		const exportComplete = !exportFailed && unlisted + unread === 0;
		for (const folder of await leftoverFolders(KEPT_ATTACHMENTS_FOLDER)) {
			if (
				await deleteDoubledCopies(folder, stored, exportComplete, emitRecord)
			) {
				foldersToDelete.push(folder);
			}
		}
	}
	// The position from before stays: this export showed nothing.
	if (files.length === 0) return;
	await emit({
		type: "STATE",
		stream: "attachments",
		cursor: {
			synced_at: new Date().toISOString(),
			...withFile.cursor(),
		},
	});
}

/**
 * Runs the messages/reactions pass against an already-open exported
 * database: one pass over the message rows feeds both streams (reactions live
 * inside each message's own json, not in a table — see parsers.ts), and only
 * the requested ones are sent.
 */
async function collectMessagesAndReactions(
	db: DatabaseSync,
	ctx: CollectContext,
): Promise<void> {
	const { emit, progress, requested } = ctx;
	const messages = requested.has("messages") ? new MessageSync(ctx) : null;
	const reactions = requested.has("reactions") ? new ReactionSync(ctx) : null;
	connectorDiagnostic("signal", "stage_progress", {
		phase: "index",
		pass: "index",
		stream: "messages",
		detail: "querying rows",
	});
	await progress("Reading your Signal messages", { stream: "messages" });

	let considered = 0;
	let undated = 0;
	try {
		const rows = db
			.prepare(messagesSelect(db))
			.iterate() as IterableIterator<SignalMessageRow>;
		for (const row of rows) {
			considered += 1;
			const { record } = buildMessageRecord(row);
			if (record.sent_at === null) {
				// Neither sent_at nor received_at_ms is usable: report it rather
				// than make up a date.
				undated += 1;
				reactions?.keep(row.id);
				continue;
			}
			await messages?.send(record);
			await reactions?.send(row.id, row.json);
			if (considered % PROGRESS_INTERVAL_ROWS === 0) {
				connectorDiagnostic("signal", "stage_progress", {
					phase: "emit",
					pass: "emit",
					stream: "messages",
					item: considered,
				});
				await progress(`Read ${considered} messages`, { stream: "messages" });
			}
		}
	} catch (err: unknown) {
		const msg = err instanceof Error ? err.message : String(err);
		throw new Error(`signal_db_query_failed: ${msg}`, { cause: err });
	}

	if (reactions) {
		await reportCoverage(
			ctx,
			"reactions",
			reactions.considered,
			reactions.considered - reactions.unreadable,
		);
		await emit({
			type: "STATE",
			stream: "reactions",
			cursor: await reactions.finish(),
		});
	}

	if (messages) {
		// Signal Desktop is a linked device: this covers every message it holds,
		// not those it never received.
		await reportCoverage(ctx, "messages", considered, considered - undated);
		await emit({
			type: "STATE",
			stream: "messages",
			cursor: messages.cursor(),
		});
	}
}

async function collectConversations(
	db: DatabaseSync,
	ctx: CollectContext,
): Promise<void> {
	const { emit, emitRecord, progress } = ctx;
	connectorDiagnostic("signal", "stage_progress", {
		phase: "index",
		pass: "index",
		stream: "conversations",
		detail: "querying rows",
	});
	await progress("Reading your Signal conversations", {
		stream: "conversations",
	});
	try {
		await emitConversationRows(db, emitRecord);
	} catch (err: unknown) {
		const msg = err instanceof Error ? err.message : String(err);
		throw new Error(`signal_db_query_failed: ${msg}`, { cause: err });
	}
	await emit({
		type: "STATE",
		stream: "conversations",
		cursor: { synced_at: new Date().toISOString() },
	});
}

async function collectMessagesConversationsReactions(
	ctx: CollectContext,
): Promise<void> {
	const { requested } = ctx;
	const fromMessages = requested.has("messages") || requested.has("reactions");
	if (!(fromMessages || requested.has("conversations"))) {
		return;
	}
	await withExportedDatabase(async (db) => {
		if (fromMessages) {
			await collectMessagesAndReactions(db, ctx);
		}
		if (requested.has("conversations")) {
			await collectConversations(db, ctx);
		}
	});
}

async function runHealthCheck(ctx: CollectContext): Promise<void> {
	connectorDiagnostic("signal", "stage_progress", {
		phase: "index",
		pass: "index",
		detail: "sigtop check-database",
	});
	await ctx.progress("Checking the Signal database", {});
	const health = await runSigtop(["check-database"]);
	if (health.code !== 0) {
		throw new Error(
			`signal_db_check_failed: sigtop found a problem in the Signal database (exit code ${String(health.code)}). Run "sigtop check-database" in a terminal to see it.`,
		);
	}
}

// Guarded so importing this module (e.g. from a unit test) never starts the
// stdin-driven Collection Profile protocol loop — that only happens when
// this file is the actual process entry point. See is-main-module.ts.
if (isMainModule(import.meta.url)) {
	runConnector({
		name: "signal",
		validateRecord,
		isTombstone: (_stream, data) => data.removed === true,
		onDurableCommit: () => deleteFolders(foldersToDelete),
		async collect(ctx) {
			deleteFolders(await leftoverFolders(SCRATCH_FOLDER));
			await runHealthCheck(ctx);
			await collectMessagesConversationsReactions(ctx);
			if (ctx.requested.has("attachments")) {
				await collectAttachments(ctx);
			}
		},
	});
}
