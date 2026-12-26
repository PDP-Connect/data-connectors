#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP Muse (Meta) connector: Meta's personal AI agent, read from the
 * signed-in muse.ai web app.
 *
 * Muse has no usable same-origin JSON API for its data. muse.ai's own
 * `/api/session` only describes the user's cloud VM; chats, memory, tasks and
 * files live on that VM and travel over an encrypted (Noise) WebSocket. The
 * web app talks to it through a request/response "gateway" client that it
 * exposes to React through a context provider. The connector finds that
 * client in the page (walking the React fiber tree for a provider value with
 * a `sendRequest` function and a `gatewayUrl` key, the factory recon's
 * locate script) and calls the same read methods the app calls, so the
 * app's own session does the encryption. Nothing is reverse-engineered on
 * the wire and no credential leaves the page.
 *
 * Read-only by construction: `assertReadOnlyCall` admits only the methods in
 * READ_METHODS, and `fs.raw` only for the five memory files at the workspace
 * root (MEMORY_FILE_NAMES). Every other method (credentials, callbacks,
 * deletes, updates, chat.stream, browser tasks, wallet, egress, sharing) and
 * every other path is refused before the page is touched.
 *
 * Streams and their end signals:
 *   - conversations: sessions.list {} plus {view:"archived"}, each paged to
 *     its end. Muse has no all-status view, so the inventory is proven by
 *     bracketing: active, archived, active, archived, complete only when
 *     both pairs list the same chat ids (see listSessions).
 *   - messages: chat.history per chat, child of conversations with
 *     parent_detail_accounting, paged back like the app does (`before_seq` =
 *     the smallest `seq` on the page) until `has_more: false`. A chat whose
 *     walk fails, repeats or stops moving back gets a DETAIL_GAP.
 *   - activities: activity.list {limit, before, capabilities}, newest first;
 *     `before` is the oldest activity's timestamp string as returned. Ends on
 *     a page with no activity, or once activity is older than the watermark.
 *   - goals: goals.list per source; complete only on has_next_page false.
 *   - scheduled_tasks: tasks.list {} (whole list).
 *   - memory_files: fs.list {path:""} then fs.raw for each memory file.
 *   - files: fs.library {preset:"recents"} paged by offset until has_more
 *     false, cross-checked against total.
 *   - connected_apps: connectors.list {surface:"settings"}, connected or
 *     needs-reauth services only.
 */

import { isMainModule } from "@pdpp/connector-protocol";
import { z } from "zod";
import { manualBrowserLogin } from "../../packages/polyfill-connectors/src/browser-handoff.ts";
import { connectorDiagnostic } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import {
	type BrowserCollectContext,
	buildFullScanCoverageMessage,
	createConnectorFailure,
	type EnsureSessionArgs,
	emitDetailCoverage,
	emitDetailGap,
	type ProbeSessionArgs,
	politeDelay,
	type RecordData,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { moreToCome } from "../../packages/polyfill-connectors/src/more-to-come.ts";
import {
	isOutsideTimeRange,
	parseIsoInstant,
} from "../../packages/polyfill-connectors/src/time-range.ts";
import {
	activityId,
	buildActivityRecord,
	buildConnectedAppRecord,
	buildConversationRecord,
	buildFileRecord,
	buildGoalRecord,
	buildMemoryFileRecord,
	buildMessageRecord,
	buildScheduledTaskRecord,
	cursorKey,
	isConnectedApp,
	isFinalEvent,
	MEMORY_FILE_NAMES,
	type MuseLibraryEntry,
	type MuseSession,
	memoryFileEntries,
	type PageCursor,
	parseActivities,
	parseConnectors,
	parseFsList,
	parseGoals,
	parseHistory,
	parseLibrary,
	parseRawText,
	parseSchedules,
	parseSessionGet,
	parseSessionsPage,
	TextTally,
	uniqueEvents,
	zonedIsoToIso,
} from "./parsers.ts";
import { validateRecord } from "./schemas.ts";

const MUSE_ORIGIN = "https://muse.ai";
const MUSE_HOME_URL = `${MUSE_ORIGIN}/`;
export const MUSE_LOGIN_MESSAGE =
	"Sign in to Muse in the secure browser. The import continues automatically once the Muse app has loaded.";

const CONVERSATIONS = "conversations";
const MESSAGES = "messages";
const ACTIVITIES = "activities";
const GOALS = "goals";
const SCHEDULED_TASKS = "scheduled_tasks";
const MEMORY_FILES = "memory_files";
const FILES = "files";
const CONNECTED_APPS = "connected_apps";

/** The app's own page size for chat.history. */
export const HISTORY_LIMIT = 50;
const MAX_HISTORY_PAGES = 2_000;
export const ACTIVITY_LIMIT = 30;
const MAX_ACTIVITY_PAGES = 500;
export const LIBRARY_LIMIT = 48;
const MAX_LIBRARY_PAGES = 500;
/** Complete library walks before a library that keeps changing fails the stream. */
const LIBRARY_WALKS = 3;
/** What the web app sends with activity.list. */
export const ACTIVITY_CAPABILITIES = [
	"ACTIVITY_FEED_GOALS",
	"ACTIVITY_FEED_PEER_CONVERSATIONS",
] as const;
/** The three goals.list calls the app makes. */
const GOAL_VARIANTS: ReadonlyArray<Record<string, string>> = [
	{ source: "user_goal" },
	{ source: "assistant_tracking" },
	{ status: "completed" },
];
const MAX_GOAL_PAGES = 200;
/** sessions.list page size, and pages per view before the walk fails. */
export const SESSIONS_LIMIT = 100;
const MAX_SESSION_PAGES = 1_000;

/**
 * Per-run page budgets, one per long list. A walk that stops at its budget
 * checkpoints a resume cursor (the next page cursor or offset, plus the
 * boundary record id last emitted) and stays incomplete; the next run
 * re-reads the head for new items, then continues from the resume cursor,
 * deduplicating by stable record id across the boundary. Tests lower these
 * budgets through this seam instead of building thousand-page fixtures.
 */
export interface MusePageBudgets {
	sessions?: number;
	history?: number;
	activity?: number;
	library?: number;
	goals?: number;
}

function pageBudget(value: number | undefined, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? Math.floor(value)
		: fallback;
}

/** Where a budget-stopped walk continues next run, and its boundary record. */
interface ResumeCursor {
	cursor: string | number;
	boundary_id: string;
}

interface HistoryResumeCursor extends ResumeCursor {
	/** First message of the contiguous prefix already copied. */
	head_id?: string;
	head_seq?: number;
	/** The chat's revision when the copying of this prefix began. */
	transcript_revision?: number;
}

function parseResumeCursor(value: unknown): ResumeCursor | null {
	if (typeof value !== "object" || value === null) return null;
	const v = value as Record<string, unknown>;
	if (
		(typeof v.cursor !== "string" && typeof v.cursor !== "number") ||
		typeof v.boundary_id !== "string"
	)
		return null;
	return { cursor: v.cursor, boundary_id: v.boundary_id };
}

/** Gateway client lookups before the app counts as not signed in / not loaded. */
const GATEWAY_WAIT_ATTEMPTS = 20;
const GATEWAY_WAIT_MS = 1_500;
const RPC_TIMEOUT_MS = 60_000;
const CURSOR_VERSION = 1;
/**
 * Version 2 of the activities cursor. Version 1 watermarks are not read back:
 * a run with a `resources` filter could advance them past activities the
 * runtime withheld.
 */
const ACTIVITY_CURSOR_VERSION = 2;
/**
 * Version 1 held a single update-time watermark. Version 2 marks did not
 * record the time window they were read under, and a bounded run could write
 * them over messages the runtime withheld. Neither is read back.
 */
const CHATS_CURSOR_VERSION = 3;
const FRACTION_RE = /\.\d+/;

type Page = BrowserCollectContext["page"];

/** What the gateway helpers need from a page: run a script string in it. */
export interface ScriptRunner {
	evaluate(script: string): Promise<unknown>;
}

// ─── The page's gateway client ──────────────────────────────────────────

/** The only gateway methods this connector may call. All are reads. */
export const READ_METHODS: ReadonlySet<string> = new Set([
	"sessions.list",
	"sessions.get",
	"chat.history",
	"activity.list",
	"goals.list",
	"tasks.list",
	"fs.list",
	"fs.raw",
	"fs.library",
	"connectors.list",
]);

/** Refuse anything but a read, and fs.raw of anything but a memory file. */
export function assertReadOnlyCall(
	method: string,
	params: Record<string, unknown>,
): void {
	if (!READ_METHODS.has(method)) {
		throw new Error(`muse_refused_call: ${method} is not a read method`);
	}
	if (method === "fs.raw") {
		const path = params.path;
		if (
			typeof path !== "string" ||
			!(MEMORY_FILE_NAMES as readonly string[]).includes(path)
		) {
			throw new Error("muse_refused_call: fs.raw is limited to memory files");
		}
	}
	if (method === "fs.list" && params.path !== "") {
		throw new Error("muse_refused_call: fs.list is limited to the root");
	}
}

/** A read of the user's Muse VM through the page's gateway client. */
export interface MuseGateway {
	call(method: string, params: Record<string, unknown>): Promise<unknown>;
}

/** The gateway answered with an error, timed out, or was not reachable. */
export class MuseRpcError extends Error {
	readonly code: string;
	constructor(code: string, message: string) {
		super(message);
		this.code = code;
	}
}

/**
 * Finds the app's gateway client and keeps it on `window` for later calls.
 * A plain string (not a function) so the bundler cannot inject helpers such
 * as `__name` that do not exist in the page.
 */
/**
 * Finds the app's gateway client: a React context value with `sendRequest` and `gatewayUrl`. It is
 * looked up fresh on every call (context values are replaced as the connection state changes), and
 * the one whose `isReady` is true wins: the client exists before its encrypted channel is up.
 */
const FIND_GATEWAY_FN = `function __pdppMuseFindGateway() {
  if (!document.body) return null;
  let fiber = null;
  const elements = [document.body, ...document.querySelectorAll("body *")].slice(0, 5000);
  for (const el of elements) {
    const key = Object.keys(el).find((k) => k.startsWith("__reactFiber$"));
    if (key) { fiber = el[key]; break; }
  }
  if (!fiber) return null;
  let root = fiber;
  while (root.return) root = root.return;
  const stack = [root];
  let visited = 0;
  let first = null;
  while (stack.length && visited < 400000) {
    const node = stack.pop();
    visited++;
    const value = node.memoizedProps && node.memoizedProps.value;
    if (value && typeof value === "object" && typeof value.sendRequest === "function" && "gatewayUrl" in value) {
      if (value.isReady === true) return value;
      if (!first) first = value;
    }
    if (node.child) stack.push(node.child);
    if (node.sibling) stack.push(node.sibling);
  }
  return first;
}`;

/** True once the client is found and its channel is ready; asks the app to connect when it is not. */
export const LOCATE_GATEWAY_SCRIPT = `(() => {
  try {
    ${FIND_GATEWAY_FN}
    const gateway = __pdppMuseFindGateway();
    if (!gateway) return false;
    if (gateway.isReady === true) return true;
    try { if (typeof gateway.ensureLiveConnection === "function") gateway.ensureLiveConnection(); } catch (e) {}
    return false;
  } catch (e) {
    return false;
  }
})()`;

/** Calls one gateway method in the page; resolves to a JSON string envelope. */
export function gatewayCallScript(
	method: string,
	params: Record<string, unknown>,
): string {
	return `(async () => {
  ${FIND_GATEWAY_FN}
  const gateway = __pdppMuseFindGateway();
  if (!gateway || gateway.isReady !== true) {
    return JSON.stringify({ ok: false, code: "not_ready" });
  }
  let timer = null;
  try {
    const timeout = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("timeout")), ${RPC_TIMEOUT_MS});
    });
    let value = await Promise.race([gateway.sendRequest(${JSON.stringify(method)}, ${JSON.stringify(params)}), timeout]);
    if (typeof Blob !== "undefined" && value instanceof Blob) value = { __blob_text: await value.text() };
    return JSON.stringify({ ok: true, value: value === undefined ? null : value });
  } catch (e) {
    const text = String((e && e.message) || e || "error");
    const raw = e && (e.status !== undefined ? e.status : e.statusCode !== undefined ? e.statusCode : e.code);
    const status = Number.isInteger(Number(raw)) ? Number(raw) : 0;
    const code = /timeout|timed out/i.test(text) ? "timeout"
      : /not connected/i.test(text) ? "not_ready"
      : status === 429 || /\\b429\\b|rate.?limit|too many requests/i.test(text) ? "rate_limited"
      : status >= 500 || /\\b5\\d\\d\\b|\\binternal\\b|service unavailable|bad gateway|gateway time-?out/i.test(text) ? "server_error"
      : status === 404 || /\\b404\\b|not found|no such/i.test(text) ? "not_found"
      : "rpc_error";
    return JSON.stringify({ ok: false, code, message: text.slice(0, 120) });
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
})()`;
}

const envelopeSchema = z.object({
	ok: z.boolean(),
	value: z.unknown().optional(),
	code: z.string().optional(),
	message: z.string().optional(),
});
type Envelope = z.infer<typeof envelopeSchema>;

function parseEnvelope(raw: unknown): Envelope {
	let parsed: unknown = null;
	if (typeof raw === "string") {
		try {
			parsed = JSON.parse(raw);
		} catch {
			parsed = null;
		}
	}
	const envelope = envelopeSchema.safeParse(parsed);
	if (!envelope.success) {
		throw new MuseRpcError("bad_answer", "muse_rpc_failed: unreadable answer");
	}
	return envelope.data;
}

async function isOnMuse(page: ScriptRunner): Promise<boolean> {
	try {
		return (await page.evaluate("location.origin")) === MUSE_ORIGIN;
	} catch {
		return false;
	}
}

async function locateGateway(page: ScriptRunner): Promise<boolean> {
	try {
		return (await page.evaluate(LOCATE_GATEWAY_SCRIPT)) === true;
	} catch {
		return false;
	}
}

/** Wait for the app to finish loading its gateway client. */
async function waitForGateway(
	page: ScriptRunner,
	attempts = GATEWAY_WAIT_ATTEMPTS,
): Promise<boolean> {
	for (let attempt = 0; attempt < attempts; attempt++) {
		if (await locateGateway(page)) return true;
		await politeDelay(GATEWAY_WAIT_MS);
	}
	return false;
}

function authFailure(): Error {
	return new Error(
		"muse_auth_failed: the Muse app's gateway client was not found on muse.ai; sign in to Muse and let the app load",
	);
}

/** The production gateway: the page's own client, read-only. */
export function pageGateway(page: ScriptRunner): MuseGateway {
	const once = async (
		method: string,
		params: Record<string, unknown>,
	): Promise<Envelope> =>
		parseEnvelope(await page.evaluate(gatewayCallScript(method, params)));
	return {
		async call(method, params) {
			assertReadOnlyCall(method, params);
			let answer = await once(method, params);
			for (
				let retry = 0;
				retry < 3 && !answer.ok && answer.code === "not_ready";
				retry++
			) {
				// The app replaced or dropped its client (reconnect, navigation).
				if (!(await waitForGateway(page))) throw authFailure();
				answer = await once(method, params);
			}
			if (answer.ok) return answer.value ?? null;
			const code = answer.code ?? "rpc_error";
			const detail = answer.message ? `: ${answer.message}` : "";
			throw new MuseRpcError(
				code,
				`muse_rpc_failed: ${method} ${code === "rpc_error" ? "error" : code}${detail}`,
			);
		},
	};
}

// ─── Session ────────────────────────────────────────────────────────────

/**
 * Runs scripts in the page's MAIN world. The app's React fiber keys are expando properties on its
 * DOM nodes, which an isolated world (patchright's default for evaluate) cannot see, so the
 * gateway client is only reachable from the main world.
 */
export function mainWorld(page: Page): ScriptRunner {
	const target = page as unknown as {
		evaluate(
			expression: string,
			arg: undefined,
			options: undefined,
			isolatedContext: false,
		): Promise<unknown>;
	};
	return {
		evaluate: (script) => target.evaluate(script, undefined, undefined, false),
	};
}

/** Whether this page is muse.ai with the app's gateway client loaded. Never navigates. */
export async function hasMuseSession(page: ScriptRunner): Promise<boolean> {
	return (await isOnMuse(page)) && (await locateGateway(page));
}

const PROBE_ATTEMPTS = 3;
const PROBE_WAIT_MS = 1_000;

/**
 * Session probe for hosts that pass a page (the mobile PageShim host). It
 * never navigates, so repeating it while the owner signs in is safe, and it
 * waits only a few seconds for the app's gateway client.
 */
export async function probeMuseSessionOnPage(page: Page): Promise<boolean> {
	const main = mainWorld(page);
	if (!(await isOnMuse(main))) return false;
	for (let attempt = 0; attempt < PROBE_ATTEMPTS; attempt++) {
		if (await locateGateway(main)) return true;
		await politeDelay(PROBE_WAIT_MS);
	}
	return false;
}

async function openMuse(page: Page): Promise<void> {
	if (!(await isOnMuse(mainWorld(page)))) {
		await page.goto(MUSE_HOME_URL, { waitUntil: "domcontentloaded" });
	}
}

export async function probeMuseSession({
	page,
}: ProbeSessionArgs): Promise<boolean> {
	await openMuse(page);
	return (
		(await isOnMuse(mainWorld(page))) && (await waitForGateway(mainWorld(page)))
	);
}

export async function ensureMuseSession({
	assist,
	capture,
	completeAssistance,
	page,
	sendInteraction,
}: Pick<
	EnsureSessionArgs,
	"assist" | "capture" | "completeAssistance" | "page" | "sendInteraction"
>): Promise<void> {
	await openMuse(page);
	if (
		(await isOnMuse(mainWorld(page))) &&
		(await waitForGateway(mainWorld(page)))
	)
		return;
	const ready = await manualBrowserLogin({
		assist,
		...(capture ? { capture } : {}),
		completeAssistance,
		isProbeSuccessful: (isLive: boolean) => isLive,
		message: MUSE_LOGIN_MESSAGE,
		page,
		probe: () => hasMuseSession(mainWorld(page)),
		readinessProbe: (p: Page) => hasMuseSession(mainWorld(p)),
		readinessProbeOnHandoffPage: true,
		sendInteraction,
		timeoutSeconds: 1800,
	});
	if (!ready) throw authFailure();
}

// ─── Collection ─────────────────────────────────────────────────────────

export type MuseCtx = Pick<
	BrowserCollectContext,
	| "collectionMode"
	| "detailGaps"
	| "emit"
	| "emitRecord"
	| "isRecordSelected"
	| "progress"
	| "recoveryOnly"
	| "reportStreamFailure"
	| "requested"
	| "state"
>;

/** A portable recovery hint (Collection Profile 5.5). */
type RecoveryHint = { action: string; retryable: boolean };

/**
 * A stream could not prove its end; it gets no STATE this run. A failure no
 * retry can fix (a page cap, text or a shape this connector cannot store)
 * says so with `retry_on_connector_upgrade` rather than the runtime's
 * default `retry_by_runtime`.
 */
class StreamFailure extends Error {
	readonly retryable: boolean;
	readonly recoveryHint: RecoveryHint;
	constructor(message: string, retryable = true) {
		super(message);
		this.retryable = retryable;
		this.recoveryHint = retryable
			? { action: "retry_by_runtime", retryable: true }
			: { action: "retry_on_connector_upgrade", retryable: false };
	}
}

/** The requested time window of one stream; a null bound is open. */
export interface TimeWindow {
	since: string | null;
	until: string | null;
}

export function requestedWindow(ctx: MuseCtx, stream: string): TimeWindow {
	const range = ctx.requested.get(stream)?.time_range;
	return {
		since: typeof range?.since === "string" ? range.since : null,
		until: typeof range?.until === "string" ? range.until : null,
	};
}

/** Whether the stream's scope names resources (the runtime filters by them). */
function hasResources(ctx: MuseCtx, stream: string): boolean {
	const resources = ctx.requested.get(stream)?.resources;
	return Array.isArray(resources) && resources.length > 0;
}

function boundMs(bound: string | null): number | null {
	if (bound === null) return null;
	const ms = Date.parse(bound);
	return Number.isFinite(ms) ? ms : Number.NaN;
}

/**
 * Whether what was read under `held` covers a read under `wanted`: `held`
 * starts no later and ends no earlier. An open bound covers everything on its
 * side; an unparseable one covers nothing.
 */
export function windowCovers(held: TimeWindow, wanted: TimeWindow): boolean {
	// The runtime's own instant comparison, at full fractional precision
	// (Date.parse drops digits past the millisecond).
	const valid = (bound: string) => parseIsoInstant(bound) !== null;
	const sinceOk =
		held.since === null ||
		(wanted.since !== null &&
			valid(held.since) &&
			valid(wanted.since) &&
			// held.since <= wanted.since
			!isOutsideTimeRange({ since: held.since }, wanted.since));
	const untilOk =
		held.until === null ||
		(wanted.until !== null &&
			valid(held.until) &&
			valid(wanted.until) &&
			// wanted.until <= held.until
			isOutsideTimeRange({ until: wanted.until }, held.until));
	return sinceOk && untilOk;
}

function isAuthError(error: unknown): boolean {
	return error instanceof Error && error.message.startsWith("muse_auth_failed");
}

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

async function failStreams(
	ctx: MuseCtx,
	streams: readonly string[],
	error: unknown,
): Promise<void> {
	if (isAuthError(error)) throw error;
	const retryable = error instanceof StreamFailure ? error.retryable : true;
	const recoveryHint: RecoveryHint =
		error instanceof StreamFailure
			? error.recoveryHint
			: { action: "retry_by_runtime", retryable: true };
	for (const stream of streams) {
		connectorDiagnostic("muse", "stream_failed", { stream, retryable });
		if (!ctx.reportStreamFailure) {
			throw createConnectorFailure("muse_stream_incomplete", describe(error), {
				retryable,
				recoveryHint,
			});
		}
		await ctx.reportStreamFailure?.(stream, describe(error), {
			retryable,
			recoveryHint,
		});
	}
}

/**
 * A walk that stopped at its per-run page budget and checkpointed where it
 * continues. This is a deferral the runtime retries, not a failure: the
 * phone host keeps a checkpoint only behind a skip whose reason ends in
 * `_deferred` with a retry-by-runtime hint, so a failure report here would
 * drop the resume point there. The app keeps it only when the skip also says
 * that the next sync goes on from it, which is true only when the place moved.
 * The stream still reads as incomplete.
 */
async function deferStreams(
	ctx: MuseCtx,
	streams: readonly string[],
	message: string,
	/** Leave it out where the next sync starts from the beginning again. */
	{ from, read, to }: { from: unknown; read: number; to: unknown } = {
		from: null,
		read: 0,
		to: null,
	},
): Promise<void> {
	const moved = JSON.stringify(from) !== JSON.stringify(to);
	for (const stream of streams) {
		connectorDiagnostic("muse", "stream_deferred", { stream });
		await ctx.emit(
			moved
				? moreToCome({
						stream,
						reason: "page_budget_deferred",
						message,
						boundary: streams[0] ?? stream,
						positionSaved: true,
						read,
					})
				: {
						type: "SKIP_RESULT",
						stream,
						reason: "page_budget_deferred",
						message,
						recovery_hint: { action: "retry_by_runtime", retryable: true },
					},
		);
	}
}

function unsafeTextCount(tally: TextTally, stream: string): number {
	return tally.byStream.get(stream) ?? 0;
}

/** Text replaced with null cannot be checkpointed as collected; not retryable. */
function unsafeTextFailure(tally: TextTally, stream: string): StreamFailure {
	return new StreamFailure(
		`${unsafeTextCount(tally, stream)} ${stream} text values hold characters that cannot be stored; they were imported as empty and ${stream} is not checkpointed as complete.`,
		false,
	);
}

async function emitBuilt(
	ctx: MuseCtx,
	tally: TextTally,
	stream: string,
	built: { record: RecordData; replaced: number },
): Promise<void> {
	tally.add(stream, built.replaced);
	await ctx.emitRecord(stream, built.record);
}

async function call(
	gateway: MuseGateway,
	method: string,
	params: Record<string, unknown>,
): Promise<unknown> {
	assertReadOnlyCall(method, params);
	return await gateway.call(method, params);
}

/**
 * What a complete read of one chat's messages saw, and the messages time
 * window it was read under (absent bounds are open: an unbounded read).
 */
export interface ChatMark {
	updated_at_ms: number;
	transcript_revision: number;
	since?: string;
	until?: string;
}

/**
 * conversations cursor: for each chat whose messages were read completely,
 * its list update time, its transcript revision at that read, and the
 * messages window of that read. Chat ids, two numbers and the window; no
 * credential. A chat is read again when either value changed or is unknown,
 * or when the mark's window does not cover the window asked for now (a
 * narrow run never hides older messages from a later wider one). A run with
 * a messages `resources` filter writes no new mark: the runtime withheld the
 * other messages of every chat it read.
 */
interface ConversationsCursor {
	version: typeof CHATS_CURSOR_VERSION;
	chats: Record<string, ChatMark>;
	/** Budget-stopped chat-list walks, per view, to continue next run. */
	resume?: { active?: ResumeCursor; archived?: ResumeCursor };
	/** Budget-stopped chat histories, by chat id, to continue next run. */
	history_resume?: Record<string, HistoryResumeCursor>;
}

function parseConversationsCursor(value: unknown): ConversationsCursor | null {
	if (typeof value !== "object" || value === null) return null;
	const v = value as Record<string, unknown>;
	if (v.version !== CHATS_CURSOR_VERSION) return null;
	if (typeof v.chats !== "object" || v.chats === null) return null;
	const chats: Record<string, ChatMark> = {};
	for (const [id, mark] of Object.entries(v.chats as Record<string, unknown>)) {
		if (typeof mark !== "object" || mark === null) continue;
		const m = mark as Record<string, unknown>;
		if (
			typeof m.updated_at_ms === "number" &&
			Number.isFinite(m.updated_at_ms) &&
			typeof m.transcript_revision === "number" &&
			Number.isFinite(m.transcript_revision)
		) {
			if (
				(m.since !== undefined && typeof m.since !== "string") ||
				(m.until !== undefined && typeof m.until !== "string")
			)
				continue;
			chats[id] = {
				updated_at_ms: m.updated_at_ms,
				transcript_revision: m.transcript_revision,
				...(typeof m.since === "string" ? { since: m.since } : {}),
				...(typeof m.until === "string" ? { until: m.until } : {}),
			};
		}
	}
	const resumeRaw =
		typeof v.resume === "object" && v.resume !== null
			? (v.resume as Record<string, unknown>)
			: null;
	const active = resumeRaw ? parseResumeCursor(resumeRaw.active) : null;
	const archived = resumeRaw ? parseResumeCursor(resumeRaw.archived) : null;
	const historyResume: Record<string, HistoryResumeCursor> = {};
	if (typeof v.history_resume === "object" && v.history_resume !== null) {
		for (const [id, value] of Object.entries(
			v.history_resume as Record<string, unknown>,
		)) {
			const parsed = parseResumeCursor(value);
			if (parsed !== null && typeof parsed.cursor === "number") {
				const head = (value as Record<string, unknown>).head_id;
				const seq = (value as Record<string, unknown>).head_seq;
				const revision = (value as Record<string, unknown>).transcript_revision;
				historyResume[id] = {
					...parsed,
					...(typeof head === "string" && head !== "" &&
						typeof seq === "number" && Number.isFinite(seq)
						? { head_id: head, head_seq: seq }
						: {}),
					...(typeof revision === "number" && Number.isFinite(revision)
						? { transcript_revision: revision }
						: {}),
				};
			}
		}
	}
	return {
		version: CHATS_CURSOR_VERSION,
		chats,
		...(active !== null || archived !== null
			? {
					resume: {
						...(active !== null ? { active } : {}),
						...(archived !== null ? { archived } : {}),
					},
				}
			: {}),
		...(Object.keys(historyResume).length > 0
			? { history_resume: historyResume }
			: {}),
	};
}

interface ListedSession {
	session: MuseSession;
	archivedView: boolean;
}

/**
 * sessions.list (active, archived) pair reads before a chat list that keeps
 * moving fails the chat streams: one bracket (two pairs) plus up to three
 * retries, each retry one more pair compared with the pair before it.
 */
const MAX_INVENTORY_PAIRS = 5;

/**
 * One view's chats, read page by page as the app does: `{ limit }`, then
 * `{ limit, cursor: <next_cursor> }`, until an answer has no next_cursor. A
 * repeated cursor, a page cap, or has_more with no cursor fails the list;
 * nothing is checkpointed from a list that did not end.
 */
interface ChatViewWalk {
	sessions: MuseSession[];
	complete: boolean;
	nextCursor: PageCursor | null;
	boundary_id: string;
}

async function readChatView(
	gateway: MuseGateway,
	archivedView: boolean,
	budget: number = MAX_SESSION_PAGES,
	resume: ResumeCursor | null = null,
): Promise<ChatViewWalk> {
	const label = archivedView ? "archived chat list" : "chat list";
	const out: MuseSession[] = [];
	const seen = new Set<string>();
	if (resume !== null) seen.add(resume.boundary_id);
	const cursors = new Set<string>();
	let cursor: PageCursor | null = null;
	let jumpToResume = resume !== null;
	for (let pageIndex = 0; ; pageIndex++) {
		const params: Record<string, unknown> = {
			limit: SESSIONS_LIMIT,
			...(archivedView ? { view: "archived" } : {}),
			...(cursor === null ? {} : { cursor }),
		};
		const page = parseSessionsPage(
			await call(gateway, "sessions.list", params),
		);
		if (page === null) {
			throw new StreamFailure(
				`Muse's ${label} came back in a shape the connector cannot read; nothing was checkpointed.`,
			);
		}
		let added = 0;
		for (const session of page.sessions) {
			if (seen.has(session.session_id)) continue;
			seen.add(session.session_id);
			out.push(session);
			added += 1;
		}
		if (page.moreWithoutCursor) {
			throw new StreamFailure(
				`Muse's ${label} says more chats follow but gives no cursor to read them; nothing was checkpointed.`,
			);
		}
		if (page.nextCursor === null)
			return {
				sessions: out,
				complete: true,
				nextCursor: null,
				boundary_id: out.at(-1)?.session_id ?? "",
			};
		if (added === 0 && !(resume !== null && pageIndex <= 1)) {
			throw new StreamFailure(
				`Muse's ${label} returned a page with no new chats while saying more follow; nothing was checkpointed.`,
			);
		}
		if (pageIndex + 1 >= budget) {
			return {
				sessions: out,
				complete: false,
				nextCursor:
					jumpToResume && resume !== null
						? (resume.cursor as PageCursor)
						: page.nextCursor,
				boundary_id:
					jumpToResume && resume !== null
						? resume.boundary_id
						: (out.at(-1)?.session_id ?? ""),
			};
		}
		if (jumpToResume && resume !== null && pageIndex === 0) {
			// Head re-read done; continue from the checkpoint cursor.
			cursor = resume.cursor as PageCursor;
			jumpToResume = false;
			continue;
		}
		if (cursors.has(cursorKey(page.nextCursor))) {
			throw new StreamFailure(
				`Muse's ${label} repeated a page cursor; nothing was checkpointed.`,
			);
		}
		cursors.add(cursorKey(page.nextCursor));
		cursor = page.nextCursor;
	}
}

function sameChatIds(
	a: readonly MuseSession[],
	b: readonly MuseSession[],
): boolean {
	if (a.length !== b.length) return false;
	const ids = new Set(a.map((s) => s.session_id));
	return b.every((s) => ids.has(s.session_id));
}

/** The chat list as read, and whether it is proven complete. */
interface ChatInventory {
	listed: ListedSession[];
	/** Two consecutive (active, archived) reads agreed on every chat id. */
	proven: boolean;
	pairs: number;
	/** Views that stopped at the page budget, to continue next run. */
	resume?: { active?: ResumeCursor; archived?: ResumeCursor };
}

/**
 * The chat inventory, proven by bracketing. Muse has no all-status view:
 * the app reads active (`{}`) and archived (`{view:"archived"}`) separately
 * and nothing records a total, so one pass over both views cannot rule out a
 * chat that moved from archived to active between the two reads. The
 * connector reads active, archived, active, archived, each view walked to
 * its end. When the second pair lists exactly the chat ids of the first in
 * each view, no chat was created, deleted or moved between the views during
 * that window, and active plus archived is the whole inventory. Otherwise
 * it reads one more pair and compares it with the one before, up to
 * MAX_INVENTORY_PAIRS. A list that never settles is returned unproven: its
 * chats are still imported, nothing is checkpointed.
 *
 * Residual: a chat that flips between the views at least three times, each
 * flip landing between two specific reads, could be absent from all four
 * reads of a bracket; nothing short of an all-status snapshot excludes that.
 *
 * Records come from the latest pair. A chat in both views is kept once,
 * as active.
 */
async function listSessions(
	gateway: MuseGateway,
	budget: number = MAX_SESSION_PAGES,
	resume: { active?: ResumeCursor; archived?: ResumeCursor } | null = null,
): Promise<ChatInventory> {
	let previous: { active: MuseSession[]; archived: MuseSession[] } | null =
		null;
	let pairs = 0;
	let proven = false;
	let active: MuseSession[] = [];
	let archived: MuseSession[] = [];
	let pendingResume: ChatInventory["resume"];
	while (pairs < MAX_INVENTORY_PAIRS) {
		const activeWalk = await readChatView(
			gateway,
			false,
			budget,
			resume?.active ?? null,
		);
		const archivedWalk = await readChatView(
			gateway,
			true,
			budget,
			resume?.archived ?? null,
		);
		active = activeWalk.sessions;
		archived = archivedWalk.sessions;
		pairs += 1;
		if (!activeWalk.complete || !archivedWalk.complete) {
			pendingResume = {
				...(activeWalk.complete
					? {}
					: {
							active: {
								cursor: activeWalk.nextCursor as string | number,
								boundary_id: activeWalk.boundary_id,
							},
						}),
				...(archivedWalk.complete
					? {}
					: {
							archived: {
								cursor: archivedWalk.nextCursor as string | number,
								boundary_id: archivedWalk.boundary_id,
							},
						}),
			};
			break;
		}
		// A resumed pair walked each view from its head and its checkpoint
		// to the end; with the pages copied on earlier runs that is the
		// whole list, so no bracket pair is read.
		if (resume !== null) {
			proven = true;
			break;
		}
		if (
			previous !== null &&
			sameChatIds(previous.active, active) &&
			sameChatIds(previous.archived, archived)
		) {
			proven = true;
			break;
		}
		previous = { active, archived };
	}
	const listed: ListedSession[] = [];
	const seen = new Set<string>();
	for (const [sessions, archivedView] of [
		[active, false],
		[archived, true],
	] as const) {
		for (const session of sessions) {
			if (seen.has(session.session_id)) continue;
			seen.add(session.session_id);
			listed.push({ session, archivedView });
		}
	}
	return {
		listed,
		proven,
		pairs,
		...(pendingResume ? { resume: pendingResume } : {}),
	};
}

/**
 * Gateway error codes that concern one chat, not the gateway as a whole.
 * Only "not found" is item-level evidence for parent lookups.
 */
const PER_ITEM_RPC_CODES: ReadonlySet<string> = new Set(["not_found"]);

// A history read already has a known parent. A server error on that
// specific history is an unread chat, not proof of deletion or completion.
const HISTORY_GAP_CODES: ReadonlySet<string> = new Set([
	"not_found",
	"server_error",
]);

type HistoryOutcome =
	| { kind: "hydrated"; revision: number | null }
	| {
			kind: "deferred";
			errorClass: string;
			message: string;
			resume: HistoryResumeCursor;
	  }
	| { kind: "gap"; errorClass: string; message: string };

/**
 * Read one chat's messages and emit them; say whether the chat is complete.
 * Pages back exactly as the app does: `before_seq` is the smallest `seq` on
 * the current page, until the source answers `has_more: false`.
 */
async function hydrateChat(
	ctx: MuseCtx,
	gateway: MuseGateway,
	tally: TextTally,
	sessionId: string,
	sinceMs: number | null = null,
	budget: number = MAX_HISTORY_PAGES,
	resume: HistoryResumeCursor | null = null,
): Promise<HistoryOutcome> {
	const seen = new Set<string>();
	let cursor: number | null = null;
	// Old checkpoints have no head anchor. Replay them instead of jumping
	// across a range we cannot prove was copied.
	let jumpToResume = resume?.head_id !== undefined && resume.head_seq !== undefined;
	let headId: string | undefined;
	let headSeq: number | undefined;
	// Set when an event was left out; the chat is then a gap, never hydrated.
	let notFinal = 0;
	let unsafe = 0;
	let revision: number | null = null;
	// The oldest revision that any part of this copy was read at. It becomes the
	// chat's mark, so a chat that changed between the syncs of one copy is read
	// once more after its end is reached. A new message must not send the walk
	// back to the top: an active long chat would then never reach its end.
	let copiedAt: number | null = null;
	let revisionMoved = false;
	let revisionUnseen = false;
	const finish = (): HistoryOutcome =>
		notFinal > 0
			? {
					kind: "gap",
					errorClass: "muse_history_not_final",
					message: "a message was still being generated",
				}
			: unsafe > 0
				? {
						kind: "gap",
						errorClass: "muse_history_unsafe_text",
						message: "a message body is not storable text",
					}
				: revisionMoved
					? {
							kind: "gap",
							errorClass: "muse_history_changed",
							message: "the chat changed while it was read",
						}
					: { kind: "hydrated", revision: copiedAt };
	for (let pageIndex = 0; pageIndex < budget; pageIndex++) {
		const params: Record<string, unknown> = {
			limit: HISTORY_LIMIT,
			session_id: sessionId,
		};
		if (cursor !== null) params.before_seq = cursor;
		let raw: unknown;
		try {
			raw = await call(gateway, "chat.history", params);
		} catch (error) {
			// Isolate known history failures; rate limits, timeouts and
			// unclassified errors still stop the walk for a runtime retry.
			if (
				!(error instanceof MuseRpcError) ||
				!HISTORY_GAP_CODES.has(error.code)
			)
				throw error;
			return {
				kind: "gap",
				errorClass: `muse_history_${error.code}`,
				message: "chat.history failed for this chat",
			};
		}
		const page = parseHistory(raw);
		if (page === null) {
			return {
				kind: "gap",
				errorClass: "muse_history_unreadable",
				message: "chat.history came back in an unreadable shape",
			};
		}
		// Compare known revisions only: a continuation page that omits it says
		// nothing about a change (a final probe below checks the chat then).
		if (pageIndex === 0) {
			revision = page.transcriptRevision;
			copiedAt = revision;
		} else if (page.transcriptRevision === null) revisionUnseen = true;
		else if (revision !== null && page.transcriptRevision !== revision)
			revisionMoved = true;
		const fresh = uniqueEvents(page.events).filter(
			(e) => !seen.has(e.message_id),
		);
		for (const event of fresh) {
			seen.add(event.message_id);
			const built = buildMessageRecord(event, sessionId);
			// A message the scope leaves out (before `since`, not a selected
			// resource) is neither stored nor a reason to gap the chat.
			if (ctx.isRecordSelected && !ctx.isRecordSelected(MESSAGES, built.record))
				continue;
			if (!isFinalEvent(event)) {
				notFinal += 1;
				continue;
			}
			if (built.replaced > 0) {
				unsafe += 1;
				continue;
			}
			await emitBuilt(ctx, tally, MESSAGES, built);
		}
		// chat.history runs newest first by seq. Once a whole page is older
		// than `since`, every page behind it is older too: the window's part
		// of the chat is read, and the walk stops as at the source's end.
		const pastSince =
			sinceMs !== null &&
			page.events.length > 0 &&
			page.events.every((e) => e.occurred_at_ms < sinceMs);
		if (
			fresh.length === 0 &&
			(page.events.length > 0 || page.hasMore)
		) {
			return {
				kind: "gap",
				errorClass: "muse_history_page_repeated",
				message:
					"chat.history returned no new messages on a nonempty or continuing page",
			};
		}
		if (!page.hasMore || pastSince) {
			// the source's end signal. When a continuation page did not report
			// the revision, one more first-page read confirms the chat did not
			// change while it was walked.
			if (revisionUnseen && revision !== null) {
				// Proven unchanged only when the final read reports the same
				// known revision; an unknown one is not proof.
				let latest: number | null;
				try {
					latest = await readRevision(gateway, sessionId);
				} catch (error) {
					if (
						!(error instanceof MuseRpcError) ||
						!HISTORY_GAP_CODES.has(error.code)
					)
						throw error;
					if (error.code === "not_found") latest = Number.NaN;
					else return {
						kind: "gap",
						errorClass: `muse_history_${error.code}`,
						message: "chat revision could not be confirmed",
					};
				}
				if (latest !== revision) revisionMoved = true;
			}
			return finish();
		}
		let smallest: number | null = null;
		let boundaryId = "";
		let greatest: number | null = null;
		let greatestId = "";
		for (const e of page.events) {
			if (typeof e.seq !== "number" || !Number.isFinite(e.seq)) {
				return {
					kind: "gap",
					errorClass: "muse_history_no_seq",
					message: "chat.history event without seq; cannot page back",
				};
			}
			if (smallest === null || e.seq < smallest) {
				smallest = e.seq;
				boundaryId = e.message_id;
			}
			if (greatest === null || e.seq > greatest) {
				greatest = e.seq;
				greatestId = e.message_id;
			}
		}
		if (headId === undefined && greatest !== null) {
			headId = greatestId;
			headSeq = greatest;
		}
		// Only jump after meeting a message from the copied prefix. If the
		// current page has already passed the old tail, keep walking from here.
		const joined =
			jumpToResume &&
			resume !== null &&
			page.events.some((event) =>
				event.message_id === resume.head_id && event.seq === resume.head_seq);
		if (joined) copiedAt = resume?.transcript_revision ?? null;
		const next = joined && smallest !== null && resume !== null
			? Math.min(smallest, resume.cursor as number)
			: smallest;
		if (next === null || (cursor !== null && next >= cursor)) {
			return {
				kind: "gap",
				errorClass: "muse_history_cursor_stuck",
				message: "chat.history paging cursor did not move back",
			};
		}
		if (pageIndex + 1 >= budget && smallest !== null) {
			// Persist only an otherwise clean history read stopped at its page budget.
			if (notFinal > 0 || unsafe > 0 || revisionMoved) return finish();
			return {
				kind: "deferred",
				errorClass: "muse_history_page_cap",
				message: `chat history is longer than ${budget} pages`,
				resume: {
					cursor: next,
					boundary_id: next !== smallest && resume !== null
						? resume.boundary_id
						: boundaryId,
					...(headId !== undefined && headSeq !== undefined
						? { head_id: headId, head_seq: headSeq }
						: {}),
					...(copiedAt !== null && !revisionUnseen ? { transcript_revision: copiedAt } : {}),
				},
			};
		}
		if (joined) {
			jumpToResume = false;
		}
		cursor = next;
	}
	return {
		kind: "gap",
		errorClass: "muse_history_page_cap",
		message: `chat history is longer than ${budget} pages`,
	};
}

/** The chat's current transcript revision from a one-message read; null when unknown. */
async function readRevision(
	gateway: MuseGateway,
	sessionId: string,
): Promise<number | null> {
	const raw = await call(gateway, "chat.history", {
		limit: 1,
		session_id: sessionId,
	});
	return parseHistory(raw)?.transcriptRevision ?? null;
}

/** Whether a chat's parent record was emitted, and so whether its messages may follow. */
type ParentOutcome =
	| { kind: "emitted" }
	/**
	 * No honest parent record could be emitted this run: sessions.get does not
	 * find the chat (even when it is absent from both fully read list views;
	 * deletion is never inferred), its archived flag is unknown, or its text
	 * is not storable.
	 */
	| { kind: "blocked"; reason: string };

/**
 * A run could not emit some chats' parent records. Nothing about those chats
 * (no message, gap or coverage key) may be emitted, and the host must keep
 * their pending gaps, so the messages stream fails for the run with no
 * DETAIL_COVERAGE: Collection Profile 5.6, "A missing coverage report or an
 * unaccounted required key makes that parent checkpoint ineligible to
 * commit", and 5.8 (a failed stream commits no checkpoint). Emitting no
 * coverage is what leaves the earlier gaps pending: the protocol rule that a
 * still-failing gap key is re-emitted applies to keys a coverage message
 * accounts for, and this run accounts for none.
 */
class ParentsBlocked extends StreamFailure {
	constructor(reasons: readonly string[]) {
		const kinds = [...new Set(reasons)];
		super(
			`muse_rpc_failed: ${reasons.length} pending Muse ${reasons.length === 1 ? "chat" : "chats"} could not be found or read as a conversation (${kinds.join(", ")}); ${reasons.length === 1 ? "its parent" : "their parents"} cannot be emitted, so messages stay pending and nothing was checkpointed.`,
			true,
		);
	}
}

/**
 * The conversation record of a gapped chat this run did not list (every
 * chat in a recovery-only run, and in a normal run one that moved or went
 * away), read with sessions.get and emitted before its messages. Anything
 * short of an honest record is a blocked parent (see ParentsBlocked); the
 * same rule holds in both runs.
 */
async function parentFromSessionsGet(
	ctx: MuseCtx,
	gateway: MuseGateway,
	tally: TextTally,
	sessionId: string,
	counts: { unsafe: number },
): Promise<ParentOutcome> {
	let raw: unknown;
	try {
		raw = await call(gateway, "sessions.get", { id: sessionId });
	} catch (error) {
		if (!(error instanceof MuseRpcError) || !PER_ITEM_RPC_CODES.has(error.code))
			throw error;
		// A not-found never clears a gap (deletion is never inferred), and
		// without a parent record nothing about the chat may be emitted.
		return { kind: "blocked", reason: "muse_parent_not_found" };
	}
	const session = parseSessionGet(raw);
	if (session === null || session.session_id !== sessionId) {
		throw new StreamFailure(
			"Muse's sessions.get came back in a shape the connector cannot read; nothing was checkpointed.",
		);
	}
	// Without the archived flag the record would have to guess it.
	if (typeof session.archived !== "boolean") {
		return { kind: "blocked", reason: "muse_parent_archived_unknown" };
	}
	const built = buildConversationRecord(session, session.archived);
	if (built.replaced > 0) {
		counts.unsafe += 1;
		return { kind: "blocked", reason: "muse_parent_unsafe_text" };
	}
	await emitBuilt(ctx, tally, CONVERSATIONS, built);
	return { kind: "emitted" };
}

/** DETAIL_GAP_RECOVERED for each gap an earlier run left for this chat. */
async function resolvePendingGaps(
	ctx: MuseCtx,
	pending: ReadonlyMap<string, readonly PendingGap[]>,
	sessionId: string,
): Promise<void> {
	for (const gap of pending.get(sessionId) ?? []) {
		await ctx.emit({
			type: "DETAIL_GAP_RECOVERED",
			reference_only: true,
			gap_id: gap.gapId,
			...(gap.leaseId ? { lease_id: gap.leaseId } : {}),
			stream: MESSAGES,
			record_key: sessionId,
		});
	}
}

/** A message gap the host carried over from an earlier run. */
interface PendingGap {
	gapId: string;
	leaseId?: string;
}

/** Message gaps the host carried over from earlier runs, by chat id. */
function pendingMessageGaps(ctx: MuseCtx): Map<string, PendingGap[]> {
	const byChat = new Map<string, PendingGap[]>();
	for (const gap of ctx.detailGaps ?? []) {
		if (gap.stream !== MESSAGES) continue;
		const raw = gap.record_key;
		const key =
			typeof raw === "string"
				? raw
				: typeof raw === "number"
					? String(raw)
					: "";
		if (key === "") continue;
		const list = byChat.get(key) ?? [];
		list.push({
			gapId: gap.gap_id,
			...(gap.lease_id ? { leaseId: gap.lease_id } : {}),
		});
		byChat.set(key, list);
	}
	return byChat;
}

/**
 * Read the given chats' messages, emit a DETAIL_GAP for each one that could
 * not be read completely, then the one DETAIL_COVERAGE for the
 * conversations boundary. Returns the chats read completely.
 */
async function hydrateChats(
	ctx: MuseCtx,
	gateway: MuseGateway,
	tally: TextTally,
	required: readonly string[],
	pending: ReadonlyMap<string, readonly PendingGap[]> = new Map(),
	beforeChat?: (sessionId: string) => Promise<ParentOutcome>,
	budgets: MusePageBudgets = {},
	historyResume: Record<string, HistoryResumeCursor> = {},
	deferred: Set<string> = new Set(),
	probeFailures: ReadonlyMap<string, string> = new Map(),
): Promise<Map<string, number | null>> {
	// Pushed down: a chat is read back only as far as the messages window.
	const sinceMs = boundMs(requestedWindow(ctx, MESSAGES).since);
	// A read cut at `since`, or one whose messages the runtime filters by
	// `resources`, is complete for this scope but not for the chat: it never
	// clears a gap an earlier run left. (A message withheld at or after
	// `until` already makes the runtime hold the recovery receipt.)
	const partialScope = sinceMs !== null ||
		requestedWindow(ctx, MESSAGES).until !== null || hasResources(ctx, MESSAGES) ||
		ctx.requested.get(MESSAGES)?.fields !== undefined;
	const hydrated: string[] = [];
	const revisions = new Map<string, number | null>();
	const gaps: string[] = [];
	const blocked: string[] = [];
	for (const [index, sessionId] of required.entries()) {
		await ctx.progress(`Reading chat ${index + 1} of ${required.length}`, {
			stream: MESSAGES,
		});
		// The chat's parent record, when the caller emits it here.
		const parent: ParentOutcome = beforeChat
			? await beforeChat(sessionId)
			: { kind: "emitted" };
		if (parent.kind === "blocked") {
			// No parent record this run: nothing about this chat is emitted.
			blocked.push(parent.reason);
			continue;
		}
		const probeFailure = probeFailures.get(sessionId);
		const outcome: HistoryOutcome = probeFailure !== undefined
			? { kind: "gap", errorClass: probeFailure, message: "chat revision could not be read" }
			: await hydrateChat(
					ctx,
					gateway,
					tally,
					sessionId,
					sinceMs,
					pageBudget(budgets.history, MAX_HISTORY_PAGES),
					partialScope ? null : (historyResume[sessionId] ?? null),
				);
		if (!partialScope && outcome.kind === "deferred") {
			// The phone host withholds a checkpoint if this run emits a detail gap.
			// A clean budget stop is a deferral, not an unreadable chat.
			historyResume[sessionId] = outcome.resume;
			deferred.add(sessionId);
			continue;
		}
		// Do not move the failed chat's saved place. The next successful
		// hydration still has to validate the saved revision and head.
		const temporaryHistoryError =
			outcome.kind === "gap" &&
			outcome.errorClass === "muse_history_server_error";
		if (!partialScope && probeFailure === undefined && !temporaryHistoryError)
			delete historyResume[sessionId];
		const pendingHere = pending.has(sessionId);
		if (outcome.kind === "hydrated" && !(partialScope && pendingHere)) {
			hydrated.push(sessionId);
			revisions.set(sessionId, outcome.revision);
			// Read completely: resolve the gaps an earlier run left for it.
			await resolvePendingGaps(ctx, pending, sessionId);
			continue;
		}
		// A pending gap read under a partial scope is still open: re-emitted.
		const error =
			outcome.kind === "hydrated"
				? {
						class: "muse_history_scope_partial",
						message:
							"the chat was read only within the requested window or resources",
					}
				: { class: outcome.errorClass, message: outcome.message };
		await emitDetailGap(ctx, {
			stream: MESSAGES,
			parentStream: CONVERSATIONS,
			recordKey: sessionId,
			reason: "temporary_unavailable",
			locator: { kind: "muse.chat_history", chat_id: sessionId },
			error,
		});
		gaps.push(sessionId);
	}
	if (blocked.length > 0) throw new ParentsBlocked(blocked);

	await emitDetailCoverage(ctx, {
		stream: MESSAGES,
		stateStream: CONVERSATIONS,
		// The host keeps no position while a required key is neither read nor a
		// stored gap. A paused chat is neither: its own saved position brings the
		// next run back to it. So it is counted below, and not listed here.
		requiredKeys: required.filter((id) => !deferred.has(id)),
		hydratedKeys: hydrated,
		gapKeys: gaps,
		...(deferred.size > 0
			? { considered: required.length, covered: hydrated.length }
			: {}),
	});
	if (gaps.length > 0) {
		connectorDiagnostic("muse", "message_gaps", { count: gaps.length });
	}
	return revisions;
}

/**
 * Whether a chat must be read again: no complete read is on record, its
 * list update time differs, or its transcript revision (read with a one-
 * message page) differs or is unknown. Update times are whole seconds, so
 * the revision catches a change within the same second.
 */
async function chatUnchanged(
	gateway: MuseGateway,
	id: string,
	updatedMs: number | null,
	mark: ChatMark | undefined,
	window: TimeWindow,
): Promise<boolean> {
	if (!mark || updatedMs === null || mark.updated_at_ms !== updatedMs)
		return false;
	// A mark read under a narrower window says nothing about the rest.
	if (
		!windowCovers(
			{ since: mark.since ?? null, until: mark.until ?? null },
			window,
		)
	)
		return false;
	let raw: unknown;
	try {
		raw = await call(gateway, "chat.history", { limit: 1, session_id: id });
	} catch (error) {
		// A chat the gateway cannot find is read (and gapped) like a changed
		// one; anything else stops the walk.
		if (error instanceof MuseRpcError && PER_ITEM_RPC_CODES.has(error.code))
			return false;
		throw error;
	}
	const revision = parseHistory(raw)?.transcriptRevision ?? null;
	return revision !== null && revision === mark.transcript_revision;
}

export async function runChatStreams(
	ctx: MuseCtx,
	gateway: MuseGateway,
	tally: TextTally,
	budgets: MusePageBudgets = {},
): Promise<void> {
	const wantConversations = ctx.requested.has(CONVERSATIONS);
	const wantMessages = ctx.requested.has(MESSAGES);
	if (!(wantConversations || wantMessages)) return;
	const pending = wantMessages
		? pendingMessageGaps(ctx)
		: new Map<string, PendingGap[]>();
	const historyDeferred = new Set<string>();
	const historyResume: Record<string, HistoryResumeCursor> = {
		...(ctx.collectionMode === "full_refresh"
			? {}
			: (parseConversationsCursor(ctx.state[CONVERSATIONS])?.history_resume ??
				{})),
	};
	const historyResumeBefore = JSON.stringify(historyResume);

	// Parent records come before their children. messages is collected only
	// together with conversations:
	// - Collection Profile 5.1: "A connector MUST emit records only for
	//   streams in scope.streams ... A connector that cannot apply a
	//   constraint MUST emit SKIP_RESULT with reason: "scope_not_supported"
	//   for that stream or fail the run. It MUST NOT silently broaden scope."
	//   A messages-only request cannot get its parent records without
	//   broadening scope, so messages is skipped as scope_not_supported
	//   (the manifest's messages description says it needs conversations).
	// - A normal run emits every conversation record below, before any
	//   message record, gap or coverage.
	// - A recovery-only run fetches each gapped chat with sessions.get and
	//   emits its conversation record right before that chat's messages or
	//   gap. In both kinds of run, a chat whose parent cannot be emitted (not
	//   found, even when absent from both fully read views; archived flag
	//   unknown; unsafe text) gets nothing emitted at all and fails messages
	//   for the run, retryable, with no coverage (see ParentsBlocked); its
	//   gap stays pending. A gap is resolved only after a full history read
	//   of that chat: deletion is never inferred.
	if (wantMessages && !wantConversations) {
		await ctx.emit({
			type: "SKIP_RESULT",
			stream: MESSAGES,
			reason: "scope_not_supported",
			message:
				"Muse messages are collected together with their conversations; request both streams.",
			recovery_hint: { action: "not_retriable", retryable: false },
		});
		return;
	}
	if (ctx.recoveryOnly) {
		if (pending.size === 0) return;
		const counts = { unsafe: 0 };
		try {
			await hydrateChats(
				ctx,
				gateway,
				tally,
				[...pending.keys()],
				pending,
				(id) => parentFromSessionsGet(ctx, gateway, tally, id, counts),
				budgets,
				historyResume,
				historyDeferred,
			);
			if (JSON.stringify(historyResume) !== historyResumeBefore) {
				const saved = parseConversationsCursor(ctx.state[CONVERSATIONS]);
				await ctx.emit({
					type: "STATE",
					stream: CONVERSATIONS,
					cursor: {
						version: CHATS_CURSOR_VERSION,
						chats: saved?.chats ?? {},
						...(saved?.resume ? { resume: saved.resume } : {}),
						...(Object.keys(historyResume).length > 0
							? { history_resume: historyResume }
							: {}),
					},
				});
			}
			if (historyDeferred.size > 0) {
				await deferStreams(
					ctx,
					[CONVERSATIONS, MESSAGES],
					"Some chat messages still need to be copied.",
					{
						from: historyResumeBefore,
						read: pending.size,
						to: JSON.stringify(historyResume),
					},
				);
			}
		} catch (error) {
			// A blocked parent fails messages (no coverage, gaps stay pending);
			// an unsafe parent fails conversations too.
			const streams =
				error instanceof ParentsBlocked && counts.unsafe === 0
					? [MESSAGES]
					: [CONVERSATIONS, MESSAGES];
			await failStreams(ctx, streams, error);
		}
		return;
	}

	if (!wantMessages && (await conversationsByResource(ctx, gateway, tally)))
		return;

	await ctx.progress("Listing chats", { stream: CONVERSATIONS });
	let inventory: ChatInventory;
	try {
		const storedBeforeList =
			ctx.collectionMode === "full_refresh"
				? null
				: parseConversationsCursor(ctx.state[CONVERSATIONS]);
		inventory = await listSessions(
			gateway,
			pageBudget(budgets.sessions, MAX_SESSION_PAGES),
			storedBeforeList?.resume ?? null,
		);
	} catch (error) {
		await failStreams(
			ctx,
			[CONVERSATIONS, MESSAGES].filter((s) => ctx.requested.has(s)),
			error,
		);
		return;
	}
	const { listed } = inventory;

	if (wantConversations) {
		for (const { session, archivedView } of listed) {
			await emitBuilt(
				ctx,
				tally,
				CONVERSATIONS,
				buildConversationRecord(session, archivedView),
			);
		}
	}

	const stored =
		ctx.collectionMode === "full_refresh"
			? null
			: parseConversationsCursor(ctx.state[CONVERSATIONS]);
	const prior = stored?.chats ?? {};
	const listedIds = new Set(listed.map(({ session }) => session.session_id));
	// Chats read again this run, and the transcript revision of each one read
	// completely (absent for a gapped chat).
	const changedIds = new Set<string>();
	let revisions = new Map<string, number | null>();
	const messagesWindow = requestedWindow(ctx, MESSAGES);
	if (wantMessages) {
		const chats = listed
			.map(({ session }) => ({
				id: session.session_id,
				updatedMs: listedUpdatedMs(session),
			}))
			.sort((a, b) => (a.updatedMs ?? 0) - (b.updatedMs ?? 0));
		const counts = { unsafe: 0 };
		const probeFailures = new Map<string, string>();
		try {
			for (const c of chats) {
				if (historyResume[c.id]) changedIds.add(c.id);
				try {
					if (
						!(await chatUnchanged(
							gateway,
							c.id,
							c.updatedMs,
							prior[c.id],
							messagesWindow,
						))
					)
						changedIds.add(c.id);
				} catch (error) {
					if (!(error instanceof MuseRpcError) ||
						(error.code !== "server_error" && error.code !== "bad_answer")) throw error;
					changedIds.add(c.id);
					probeFailures.set(c.id, `muse_history_${error.code}`);
				}
			}
			// Retry earlier gaps first, then every chat that changed. A gapped
			// chat the inventory did not list gets its parent from sessions.get
			// (it may have moved between the two views during the walk); it is
			// re-gapped (never resolved) when that also does not find it.
			const required = [
				...[...pending.keys()].filter((id) => !changedIds.has(id)),
				...changedIds,
			];
			revisions = await hydrateChats(
				ctx,
				gateway,
				tally,
				required,
				pending,
				(id) =>
					listedIds.has(id)
						? Promise.resolve<ParentOutcome>({ kind: "emitted" })
						: parentFromSessionsGet(ctx, gateway, tally, id, counts),
				budgets,
				historyResume,
				historyDeferred,
				probeFailures,
			);
		} catch (error) {
			await failStreams(
				ctx,
				[CONVERSATIONS, MESSAGES].filter((s) => ctx.requested.has(s)),
				error,
			);
			return;
		}
	}

	if (unsafeTextCount(tally, CONVERSATIONS) > 0) {
		await failStreams(
			ctx,
			[CONVERSATIONS, MESSAGES].filter((s) => ctx.requested.has(s)),
			unsafeTextFailure(tally, CONVERSATIONS),
		);
		return;
	}
	if (!inventory.proven) {
		if (inventory.resume) {
			// A view stopped at its page budget: checkpoint where it
			// continues, keeping the chat marks, and stay incomplete.
			await ctx.emit({
				type: "STATE",
				stream: CONVERSATIONS,
				cursor: {
					version: CHATS_CURSOR_VERSION,
					chats: prior,
					resume: inventory.resume,
					...(Object.keys(historyResume).length > 0
						? { history_resume: historyResume }
						: {}),
				},
			});
			await deferStreams(
				ctx,
				[CONVERSATIONS, MESSAGES].filter((s) => ctx.requested.has(s)),
				"Some chats have not been copied yet and will continue on the next sync.",
				{
					from: [stored?.resume, historyResumeBefore],
					read: listed.length,
					to: [inventory.resume, JSON.stringify(historyResume)],
				},
			);
			return;
		}
		// The views kept changing: an unknown chat may have moved between
		// them unseen. Keep records and per-parent detail accounting, but no
		// conversations coverage and no chat checkpoint. Retryable: a list
		// that settles proves itself on a later run.
		await failStreams(
			ctx,
			[CONVERSATIONS, MESSAGES].filter((s) => ctx.requested.has(s)),
			new StreamFailure(
				`Muse chat inventory is incomplete: the active and archived chat lists changed between every pair of reads (${inventory.pairs} reads of each), so no read proves every chat was listed. Readable chats were imported, but conversations and messages are not checkpointed as complete.`,
				true,
			),
		);
		return;
	}

	// Proven inventory: full conversations coverage, then the cursor. A chat
	// read completely this run (changed, or a pending gap) gets a new mark
	// carrying the messages window it was read under; an unchanged chat keeps
	// its mark; a gapped chat, or one whose revision or update time is
	// unknown, gets none and is read again next run. Under a messages
	// `resources` filter the runtime withheld the other messages of every
	// chat read, so no chat read this run gets a new mark: it keeps the mark
	// it had, if any (a mark from an earlier read stays true of that read).
	// Chats no longer listed drop out.
	const markable = !hasResources(ctx, MESSAGES) &&
		ctx.requested.get(MESSAGES)?.fields === undefined;
	const marks: Record<string, ChatMark> = {};
	for (const { session } of listed) {
		const id = session.session_id;
		if (revisions.has(id) || changedIds.has(id)) {
			const revision = revisions.get(id);
			const updatedMs = listedUpdatedMs(session);
			if (markable && typeof revision === "number" && updatedMs !== null) {
				marks[id] = {
					updated_at_ms: updatedMs,
					transcript_revision: revision,
					...(messagesWindow.since === null
						? {}
						: { since: messagesWindow.since }),
					...(messagesWindow.until === null
						? {}
						: { until: messagesWindow.until }),
				};
				continue;
			}
			const kept = prior[id];
			if (!markable && kept) marks[id] = kept;
			continue;
		}
		const mark = prior[id];
		if (mark) marks[id] = mark;
	}
	if (stored?.resume) {
		// Pages copied on earlier runs are not listed again; their marks stand.
		for (const [id, mark] of Object.entries(prior)) marks[id] ??= mark;
	}
	// A complete parent inventory is independent of a paused child walk.
	// A resumed list is not a fresh whole-stream inventory.
	if (!stored?.resume) {
		await ctx.emit(buildFullScanCoverageMessage(CONVERSATIONS, listed.length));
	}
	await ctx.emit({
		type: "STATE",
		stream: CONVERSATIONS,
		cursor: {
			version: CHATS_CURSOR_VERSION,
			chats: marks,
			...(Object.keys(historyResume).length > 0
				? { history_resume: historyResume }
				: {}),
		},
	});
	if (historyDeferred.size > 0) {
		await deferStreams(
			ctx,
			[CONVERSATIONS, MESSAGES],
			"Some chat messages still need to be copied.",
			{
				from: historyResumeBefore,
				read: listed.length,
				to: JSON.stringify(historyResume),
			},
		);
	}
}

/** At most this many named chats are fetched one by one instead of listing every chat. */
const MAX_RESOURCE_GETS = 20;

/**
 * conversations alone, filtered by `resources`: the filter is pushed down to
 * the source with one sessions.get per named chat instead of listing every
 * chat four times. A chat sessions.get does not find is not in the source,
 * so it yields no record. Returns false, with nothing emitted, when the
 * push-down does not apply (no or too many resources, or an answer without
 * the archived flag, which only the list views can supply); the caller then
 * lists as usual. A filtered read is not a full scan: it emits no full-
 * inventory coverage and no STATE, so the chat marks stay as they were.
 */
async function conversationsByResource(
	ctx: MuseCtx,
	gateway: MuseGateway,
	tally: TextTally,
): Promise<boolean> {
	const resources = ctx.requested.get(CONVERSATIONS)?.resources;
	if (
		!Array.isArray(resources) ||
		resources.length === 0 ||
		resources.length > MAX_RESOURCE_GETS
	)
		return false;
	await ctx.progress("Reading the requested chats", { stream: CONVERSATIONS });
	const built: Array<{ record: RecordData; replaced: number }> = [];
	try {
		for (const id of [...new Set(resources.map(String))]) {
			let raw: unknown;
			try {
				raw = await call(gateway, "sessions.get", { id });
			} catch (error) {
				if (error instanceof MuseRpcError && PER_ITEM_RPC_CODES.has(error.code))
					continue;
				throw error;
			}
			const session = parseSessionGet(raw);
			if (session === null || session.session_id !== id) {
				throw new StreamFailure(
					"Muse's sessions.get came back in a shape the connector cannot read; nothing was checkpointed.",
				);
			}
			if (typeof session.archived !== "boolean") return false;
			built.push(buildConversationRecord(session, session.archived));
		}
		for (const b of built) await emitBuilt(ctx, tally, CONVERSATIONS, b);
		if (unsafeTextCount(tally, CONVERSATIONS) > 0)
			throw unsafeTextFailure(tally, CONVERSATIONS);
	} catch (error) {
		await failStreams(ctx, [CONVERSATIONS], error);
	}
	return true;
}

function listedUpdatedMs(session: MuseSession): number | null {
	return typeof session.updated_at_ms === "number" &&
		Number.isFinite(session.updated_at_ms)
		? session.updated_at_ms
		: null;
}

/** One second after a zoned timestamp, in the same shape (`Z`, whole seconds unless the source had a fraction). */
function oneSecondAfter(raw: string, iso: string): string {
	const shifted = new Date(Date.parse(iso) + 1000).toISOString();
	return FRACTION_RE.test(raw) ? shifted : shifted.replace(".000Z", "Z");
}

/**
 * The `before` for the next activity.list page, or null when the walk cannot
 * go on without skipping activities.
 *
 * The app pages with `before` = the oldest timestamp on the page, which
 * leaves out any activity sharing that time beyond the page. So the
 * connector first asks for everything up to one second after the oldest
 * time: the activities tied at that time come back (already read ones are
 * deduplicated) together with older ones. Only when such a page brings
 * nothing new and is not full does it step strictly past that time, as the
 * app does. A full inclusive page can hide more activities at its oldest
 * time even when newer fractional timestamps also fill the page.
 * runActivities rejects that fallback, and a page filled entirely by one
 * timestamp fails here immediately.
 */
export function nextActivityCursor(input: {
	oldestRaw: string;
	oldestIso: string;
	freshCount: number;
	tiedFullPage: boolean;
	previous: string | null;
	/** The pushed-down `until`: no request reaches past it. */
	ceiling?: string | null;
}): string | null {
	if (input.tiedFullPage) return null;
	const after = oneSecondAfter(input.oldestRaw, input.oldestIso);
	const ceiling = input.ceiling ?? null;
	const inclusive =
		ceiling !== null && Date.parse(after) > Date.parse(ceiling)
			? ceiling
			: after;
	if (input.freshCount > 0 && input.previous !== inclusive) return inclusive;
	// Propose stepping strictly past the oldest time, unless already there.
	// The caller must establish that this page is not full before accepting
	// this fallback; no new identities alone is not exhaustion proof.
	if (input.previous === input.oldestRaw) return null;
	return input.oldestRaw;
}

/**
 * activities cursor: the newest activity time an unbounded complete walk has
 * emitted. Only an unbounded run (no time_range, no resources) moves it;
 * every activity at or before it was emitted by such a walk.
 */
function priorActivityWatermark(ctx: MuseCtx): string | null {
	if (ctx.collectionMode === "full_refresh") return null;
	const v = ctx.state[ACTIVITIES];
	if (typeof v !== "object" || v === null) return null;
	const c = v as Record<string, unknown>;
	if (c.version !== ACTIVITY_CURSOR_VERSION) return null;
	return zonedIsoToIso(c.newest_timestamp);
}

interface ActivityHead {
	ids: string[];
	oldest: string;
	newest: string;
}

interface ActivityHeadGap {
	cursor: string;
	head: ActivityHead;
	matched: boolean;
}

/** Only a saved head proves which newer part was already scanned. */
function parseActivityHead(value: unknown): ActivityHead | null {
	if (typeof value !== "object" || value === null) return null;
	const v = value as Record<string, unknown>;
	if (
		!Array.isArray(v.ids) ||
		v.ids.length === 0 ||
		v.ids.length > ACTIVITY_LIMIT ||
		!v.ids.every((id) => typeof id === "string" && id.length > 0)
	) return null;
	const oldest = zonedIsoToIso(v.oldest);
	const newest = zonedIsoToIso(v.newest);
	if (oldest === null || newest === null || oldest > newest) return null;
	return { ids: v.ids, oldest, newest };
}

function priorActivityWalk(ctx: MuseCtx): {
	head: ActivityHead;
	resume: ResumeCursor | null;
	headGap: ActivityHeadGap | null;
	tailReady: boolean;
} | null {
	if (ctx.collectionMode === "full_refresh") return null;
	const v = ctx.state[ACTIVITIES];
	if (typeof v !== "object" || v === null) return null;
	const c = v as Record<string, unknown>;
	if (c.version !== ACTIVITY_CURSOR_VERSION) return null;
	const head = parseActivityHead(c.activity_head);
	// Earlier resumes did not prove the head. Walk the same window again.
	if (head === null) return null;
	const resume = parseResumeCursor(c.resume);
	if (c.resume !== undefined &&
		(resume === null || typeof resume.cursor !== "string" || zonedIsoToIso(resume.cursor) === null))
		return null;
	let headGap: ActivityHeadGap | null = null;
	if (c.activity_head_gap !== undefined) {
		if (typeof c.activity_head_gap !== "object" || c.activity_head_gap === null) return null;
		const gap = c.activity_head_gap as Record<string, unknown>;
		const candidate = parseActivityHead(gap.head);
		if (typeof gap.cursor !== "string" || zonedIsoToIso(gap.cursor) === null ||
			candidate === null || typeof gap.matched !== "boolean") return null;
		headGap = { cursor: gap.cursor, head: candidate, matched: gap.matched };
	}
	return { head, resume, headGap, tailReady: c.activity_tail_ready === true && resume !== null && headGap === null };
}

/** A time bound in the shape activity.list takes: UTC `Z`, whole seconds unless the bound had a fraction. */
function activityBound(bound: string | null): string | null {
	if (bound === null) return null;
	const instant = parseIsoInstant(bound);
	if (instant === null) return null;
	// `before` is exclusive: a bound finer than a millisecond is rounded up,
	// never down, so nothing inside the window is cut off (anything the
	// round-up admits past `until` is the runtime's to withhold).
	const fraction = instant.fraction.padEnd(3, "0");
	const ms =
		instant.second +
		Number(fraction.slice(0, 3)) +
		(/[1-9]/.test(fraction.slice(3)) ? 1 : 0);
	const iso = new Date(ms).toISOString();
	return iso.endsWith(".000Z") ? iso.replace(".000Z", "Z") : iso;
}

export async function runActivities(
	ctx: MuseCtx,
	gateway: MuseGateway,
	tally: TextTally,
	budgets: MusePageBudgets = {},
): Promise<void> {
	if (!ctx.requested.has(ACTIVITIES)) return;
	// A bounded run (time window or resources) has activities the runtime
	// withheld, so it never moves the watermark: it writes the prior one back.
	const window = requestedWindow(ctx, ACTIVITIES);
	const ranged =
		Boolean(ctx.requested.get(ACTIVITIES)?.time_range) ||
		hasResources(ctx, ACTIVITIES);
	const prior = priorActivityWatermark(ctx);
	// Pushed down: the log runs newest first, so the walk starts at `until`
	// (activity.list's `before` is exclusive, as `until` is) and stops once it
	// is older than `since` or the watermark, whichever is later: everything
	// older than the watermark was emitted by an unbounded walk already.
	const sinceIso = window.since === null ? null : zonedIsoToIso(window.since);
	const stopAt =
		sinceIso !== null && (prior === null || sinceIso > prior)
			? sinceIso
			: prior;
	const ceiling = activityBound(window.until);
	await ctx.progress("Reading activity", { stream: ACTIVITIES });
	const seen = new Set<string>();
	let newest = prior;
	let before: string | null = ceiling;
	// A bounded run never checkpoints resume state it cannot prove covers
	// only its window; it keeps the prior watermark and resume untouched.
	const held = ranged ? null : priorActivityWalk(ctx);
	let resume = held?.resume ?? null;
	let head = held?.head ?? null;
	let phase: "head" | "tail" =
		held && !held.tailReady ? "head" : "tail";
	let newHead = held?.headGap?.head ?? null;
	let matched = held?.headGap?.matched ?? false;
	const freshHead = held === null || (phase === "head" && !held.headGap);
	let tailPages = 0;
	let incomplete = false;
	let needsHead = false;
	let boundaryId = resume?.boundary_id ?? "";
	if (phase === "head") before = held?.headGap?.cursor ?? ceiling;
	else if (resume) before = String(resume.cursor);
	if (head && (newest === null || head.newest > newest)) newest = head.newest;
	const budget = pageBudget(budgets.activity, MAX_ACTIVITY_PAGES);
	try {
		for (let pageIndex = 0; ; pageIndex++) {
			if (pageIndex >= budget) {
				incomplete = true;
				if (phase === "tail" && before !== null)
					resume = { cursor: before, boundary_id: boundaryId };
				break;
			}
			const params: Record<string, unknown> = {
				limit: ACTIVITY_LIMIT,
				before,
				capabilities: [...ACTIVITY_CAPABILITIES],
			};
			const items = parseActivities(
				await call(gateway, "activity.list", params),
			);
			if (items === null) {
				throw new StreamFailure(
					"Muse's activity log came back in a shape the connector cannot read; nothing was checkpointed.",
				);
			}
			// The source's end: a page with no days, so no time to page back from.
			if (items.length === 0) {
				if (phase === "head") head = newHead ?? head;
				resume = null;
				needsHead = head !== null && !freshHead;
				break;
			}
			if (phase === "tail") tailPages += 1;
			// A page with nothing new is expected after an inclusive request (see
			// nextActivityCursor), which decides whether the walk can go on.
			let freshCount = 0;
			for (const a of items) {
				const id = activityId(a);
				boundaryId = id;
				if (seen.has(id)) continue;
				seen.add(id);
				freshCount += 1;
				await emitBuilt(ctx, tally, ACTIVITIES, buildActivityRecord(a));
			}
			// The oldest activity across all days of the page.
			let oldestRaw: string | null = null;
			let oldestIso: string | null = null;
			for (const a of items) {
				const iso = zonedIsoToIso(a.timestamp);
				if (iso === null) continue;
				if (newest === null || iso > newest) newest = iso;
				if (oldestIso === null || iso < oldestIso) {
					oldestIso = iso;
					oldestRaw = a.timestamp;
				}
			}
			if (oldestRaw === null || oldestIso === null)
				throw new StreamFailure("Muse's activity page has no usable time; nothing was checkpointed.");
			const pageHead = {
				ids: items.map(activityId),
				oldest: oldestIso,
				newest: items.reduce((latest, item) => {
					const time = zonedIsoToIso(item.timestamp);
					return time !== null && time > latest ? time : latest;
				}, oldestIso),
			};
			if (phase === "head") {
				newHead ??= pageHead;
				matched ||= head !== null && pageHead.ids.some((id) => head?.ids.includes(id));
			} else if (head === null) head = pageHead;
			// Equality may split a timestamp bucket across pages. Drain it
			// through the normal inclusive cursor and deduplication checks;
			// only genuinely older activity proves we crossed the watermark.
			if (stopAt !== null && oldestIso < stopAt) {
				if (phase === "head") head = newHead ?? head;
				resume = null;
				needsHead = head !== null && !freshHead;
				break;
			}
			// Only jump after reading across the saved head, not just one page.
			// A timestamp tie is drained before it can settle that boundary.
			if (phase === "head" && head !== null && matched && oldestIso < head.oldest) {
				head = newHead ?? head;
				if (resume === null) {
					needsHead = !freshHead;
					break;
				}
				phase = "tail";
				before = String(resume.cursor);
				boundaryId = resume.boundary_id;
				continue;
			}
			const tiedFullPage =
				items.length >= ACTIVITY_LIMIT &&
				items.every((a) => zonedIsoToIso(a.timestamp) === oldestIso);
			const next = nextActivityCursor({
				oldestRaw,
				oldestIso,
				freshCount,
				tiedFullPage,
				previous: before,
				ceiling,
			});
			// No fresh identities on a full inclusive page does not prove the
			// boundary bucket is exhausted: newer fractional timestamps can
			// occupy its slots and hide another activity at the oldest time.
			if (
				next === null ||
				(items.length >= ACTIVITY_LIMIT && next === oldestRaw)
			) {
				throw new StreamFailure(
					"Muse's activity log has more activities at one time than a page holds, or did not page back; nothing was checkpointed.",
				);
			}
			before = next;
		}
		if (unsafeTextCount(tally, ACTIVITIES) > 0)
			throw unsafeTextFailure(tally, ACTIVITIES);
	} catch (error) {
		await failStreams(ctx, [ACTIVITIES], error);
		return;
	}
	if (incomplete || needsHead) {
		if (ranged || head === null) {
			await deferStreams(ctx, [ACTIVITIES], "Some activity was not copied within this sync's page budget.");
			return;
		}
		const cursor = {
			version: ACTIVITY_CURSOR_VERSION,
			newest_timestamp: prior,
			activity_head: head,
			...(resume ? { resume } : {}),
			...(incomplete && phase === "head" && before && newHead
				? { activity_head_gap: { cursor: before, head: newHead, matched } }
				: {}),
			...(incomplete && phase === "tail" && tailPages === 0
				? { activity_tail_ready: true }
				: {}),
		};
		await ctx.emit({ type: "STATE", stream: ACTIVITIES, cursor });
		await deferStreams(
			ctx,
			[ACTIVITIES],
			"Some activity has not been copied yet and will continue on the next sync.",
			{ from: ctx.state[ACTIVITIES] ?? null, read: seen.size, to: cursor },
		);
		return;
	}
	await ctx.emit({
		type: "STATE",
		stream: ACTIVITIES,
		cursor: ranged && ctx.state[ACTIVITIES] !== undefined
			? ctx.state[ACTIVITIES]
			: { version: ACTIVITY_CURSOR_VERSION, newest_timestamp: ranged ? prior : newest },
	});
}

/** Emit a full-inventory stream's STATE and its self-coverage. */
async function closeFullInventory(
	ctx: MuseCtx,
	tally: TextTally,
	stream: string,
	considered: number,
): Promise<void> {
	if (unsafeTextCount(tally, stream) > 0)
		throw unsafeTextFailure(tally, stream);
	await ctx.emit(buildFullScanCoverageMessage(stream, considered));
	await ctx.emit({
		type: "STATE",
		stream,
		cursor: { version: CURSOR_VERSION },
	});
}

export async function runGoals(
	ctx: MuseCtx,
	gateway: MuseGateway,
	tally: TextTally,
	budgets: MusePageBudgets = {},
): Promise<void> {
	if (!ctx.requested.has(GOALS)) return;
	await ctx.progress("Reading goals", { stream: GOALS });
	try {
		const seen = new Set<string>();
		const goalWindow = requestedWindow(ctx, GOALS);
		const partial = goalWindow.since !== null || goalWindow.until !== null ||
			hasResources(ctx, GOALS) || ctx.requested.get(GOALS)?.fields !== undefined;
		const budget = pageBudget(budgets.goals, MAX_GOAL_PAGES);
		let pagesUsed = 0;
		let pendingResume: {
			variant: number;
			cursor: string | number;
			boundary_id: string;
		} | null = null;
		const stored =
			ctx.collectionMode === "full_refresh" || partial ? null : ctx.state[GOALS];
		const storedResume =
			typeof stored === "object" && stored !== null
				? (stored as Record<string, unknown>).resume
				: null;
		const resume =
			typeof storedResume === "object" &&
			storedResume !== null &&
			typeof (storedResume as Record<string, unknown>).variant === "number"
				? {
						variant: (storedResume as Record<string, unknown>)
							.variant as number,
						...(parseResumeCursor(storedResume) ?? {
							cursor: "",
							boundary_id: "",
						}),
					}
				: null;
		for (const [variantIndex, variant] of GOAL_VARIANTS.entries()) {
			if (pendingResume !== null) break;
			const label = Object.values(variant).join(" ");
			const variantSeen = new Set<string>();
			const cursors = new Set<string>();
			let cursor: PageCursor | null = null;
			const headOnly = resume !== null && variantIndex < resume.variant;
			// Earlier head reconciliation may not consume the last available page
			// needed to advance the saved variant.
			if (headOnly && budget - pagesUsed <= (resume?.cursor ? 2 : 1)) continue;
			let jumpToResume = resume !== null && variantIndex === resume.variant && resume.cursor !== "";
			if (jumpToResume && resume !== null && budget - pagesUsed === 1) {
				cursor = resume.cursor as PageCursor;
				jumpToResume = false;
			}
			if (resume !== null && variantIndex === resume.variant && resume.boundary_id !== "") {
				seen.add(resume.boundary_id);
				variantSeen.add(resume.boundary_id);
			}
			for (let pageIndex = 0; ; pageIndex++) {
				if (pagesUsed >= budget) {
					pendingResume = {
						variant: variantIndex,
						cursor: cursor ?? "",
						boundary_id: [...variantSeen].at(-1) ?? "",
					};
					break;
				}
				pagesUsed += 1;
				const params =
					cursor === null ? { ...variant } : { ...variant, cursor };
				const page = parseGoals(await call(gateway, "goals.list", params));
				if (page === null) {
					throw new StreamFailure(
						`Muse's ${label} goals came back in a shape the connector cannot read; nothing was checkpointed.`,
					);
				}
				let added = 0;
				for (const goal of page.goals) {
					if (!variantSeen.has(goal.goal_id)) {
						variantSeen.add(goal.goal_id);
						added += 1;
					}
					if (seen.has(goal.goal_id)) continue;
					seen.add(goal.goal_id);
					await emitBuilt(
						ctx,
						tally,
						GOALS,
						buildGoalRecord(goal, variant.source ?? null),
					);
				}
				if (!page.hasNextPage) break;
				if (headOnly) break; // earlier variant: head re-read for new goals
				if (page.nextCursor === null) {
					throw new StreamFailure(
						`Muse reports more ${label} goals than one page holds but gives no cursor for the next page; the goals list is not checkpointed as complete.`,
						false,
					);
				}
				if (added === 0 && !jumpToResume) {
					throw new StreamFailure(
						`Muse's ${label} goals returned a page with no new goals while saying more follow; nothing was checkpointed.`,
					);
				}
				if (pagesUsed >= budget) {
					pendingResume = {
						variant: variantIndex,
						cursor: (jumpToResume && resume !== null
							? resume.cursor
							: page.nextCursor) as string | number,
						boundary_id:
							jumpToResume && resume !== null
								? resume.boundary_id
								: ([...variantSeen].at(-1) ?? ""),
					};
					break;
				}
				if (jumpToResume && resume !== null && pageIndex === 0) {
					// Head re-read done; continue from the checkpoint cursor.
					cursor = resume.cursor as PageCursor;
					jumpToResume = false;
					continue;
				}
				if (cursors.has(cursorKey(page.nextCursor))) {
					throw new StreamFailure(
						`Muse's ${label} goals repeated a page cursor; nothing was checkpointed.`,
					);
				}
				cursors.add(cursorKey(page.nextCursor));
				cursor = page.nextCursor;
			}
		}
		if (partial) {
			// A selected window cannot attest a whole variant was durably read.
			// Preserve the whole-list position instead of moving it past omitted rows.
			if (unsafeTextCount(tally, GOALS) > 0) throw unsafeTextFailure(tally, GOALS);
			if (pendingResume !== null)
				await deferStreams(ctx, [GOALS], "This goals window was not fully read; no new position was saved.");
			if (ctx.state[GOALS] !== undefined)
				await ctx.emit({ type: "STATE", stream: GOALS, cursor: ctx.state[GOALS] });
			return;
		}
		if (pendingResume !== null) {
			if (unsafeTextCount(tally, GOALS) > 0)
				throw unsafeTextFailure(tally, GOALS);
			await ctx.emit({
				type: "STATE",
				stream: GOALS,
				cursor: { version: CURSOR_VERSION, resume: pendingResume },
			});
			await deferStreams(
				ctx,
				[GOALS],
				"Some goals have not been copied yet and will continue on the next sync.",
				{ from: resume, read: seen.size, to: pendingResume },
			);
			return;
		}
		if (resume !== null) {
			// Earlier pages are not in this run, so do not assert a fresh
			// full inventory. A later complete, unresumed read can prove it.
			if (unsafeTextCount(tally, GOALS) > 0) throw unsafeTextFailure(tally, GOALS);
			await ctx.emit({ type: "STATE", stream: GOALS, cursor: { version: CURSOR_VERSION } });
		} else await closeFullInventory(ctx, tally, GOALS, seen.size);
	} catch (error) {
		await failStreams(ctx, [GOALS], error);
	}
}

export async function runScheduledTasks(
	ctx: MuseCtx,
	gateway: MuseGateway,
	tally: TextTally,
): Promise<void> {
	if (!ctx.requested.has(SCHEDULED_TASKS)) return;
	await ctx.progress("Reading scheduled tasks", { stream: SCHEDULED_TASKS });
	try {
		const schedules = parseSchedules(await call(gateway, "tasks.list", {}));
		if (schedules === null) {
			throw new StreamFailure(
				"Muse's scheduled tasks came back in a shape the connector cannot read; nothing was checkpointed.",
			);
		}
		const seen = new Set<string>();
		for (const s of schedules) {
			if (seen.has(s.id)) continue;
			seen.add(s.id);
			await emitBuilt(ctx, tally, SCHEDULED_TASKS, buildScheduledTaskRecord(s));
		}
		await closeFullInventory(ctx, tally, SCHEDULED_TASKS, seen.size);
	} catch (error) {
		await failStreams(ctx, [SCHEDULED_TASKS], error);
	}
}

export async function runMemoryFiles(
	ctx: MuseCtx,
	gateway: MuseGateway,
	tally: TextTally,
): Promise<void> {
	if (!ctx.requested.has(MEMORY_FILES)) return;
	await ctx.progress("Reading the agent's memory files", {
		stream: MEMORY_FILES,
	});
	try {
		const entries = parseFsList(await call(gateway, "fs.list", { path: "" }));
		if (entries === null) {
			throw new StreamFailure(
				"Muse's workspace listing came back in a shape the connector cannot read; nothing was checkpointed.",
			);
		}
		// Pushed down: a file the scope's resources or time window leaves out
		// is never read (the runtime's own gate decides, from its name and
		// modified time, before the body is fetched).
		const present = memoryFileEntries(entries).filter(
			(entry) =>
				ctx.isRecordSelected?.(MEMORY_FILES, {
					id: entry.name,
					modified_at: zonedIsoToIso(entry.modifiedAt),
				}) ?? true,
		);
		let failed = 0;
		for (const entry of present) {
			let text: string | null = null;
			try {
				text = parseRawText(
					await call(gateway, "fs.raw", { path: entry.name }),
				);
			} catch (error) {
				if (isAuthError(error)) throw error;
				text = null;
			}
			if (text === null) {
				failed += 1;
				continue;
			}
			const built = buildMemoryFileRecord(entry, text);
			// The body is the record: an unstorable one is not stored as null.
			if (built.replaced > 0) {
				failed += 1;
				continue;
			}
			await emitBuilt(ctx, tally, MEMORY_FILES, built);
		}
		if (failed > 0) {
			throw new StreamFailure(
				`${failed} of ${present.length} Muse memory files could not be read or are not storable text; the memory files are not checkpointed.`,
			);
		}
		await closeFullInventory(ctx, tally, MEMORY_FILES, present.length);
	} catch (error) {
		await failStreams(ctx, [MEMORY_FILES], error);
	}
}

const LIBRARY_CURSOR_VERSION = 2;
const LIBRARY_OVERLAP = Math.floor(LIBRARY_LIMIT / 2);
const libraryAnchor = (e: MuseLibraryEntry) =>
	`${e.path}\u0000${e.modified_ms ?? ""}`;
interface LibraryResume {
	cursor: number;
	boundary_id: string;
	anchors: string[];
	total: number | null;
}
function libraryResume(value: unknown): LibraryResume | null {
	if (!value || typeof value !== "object") return null;
	const saved = value as { version?: unknown; resume?: Partial<LibraryResume> };
	const r = saved.resume;
	if (
		saved.version !== LIBRARY_CURSOR_VERSION ||
		!r ||
		!Number.isSafeInteger(r.cursor) ||
		r.cursor! <= 0 ||
		typeof r.boundary_id !== "string" ||
		!Array.isArray(r.anchors) ||
		r.anchors.length === 0 ||
		r.anchors.length > LIBRARY_OVERLAP ||
		r.anchors.some((a) => typeof a !== "string") ||
		r.cursor! < r.anchors.length
	)
		return null;
	return {
		cursor: r.cursor!,
		boundary_id: r.boundary_id,
		anchors: r.anchors,
		total: Number.isSafeInteger(r.total) && r.total! >= 0 ? r.total! : null,
	};
}
interface LibraryWalk {
	entries: MuseLibraryEntry[];
	pages: number;
	complete: boolean;
	resumeOffset: number | null;
	boundary: string;
	total: number | null;
	continued: boolean;
	restart: boolean;
	anchors: string[];
}

/** A continuation overlaps its prior boundary. It is progress through a changing list, never a complete inventory. */
async function walkLibrary(
	gateway: MuseGateway,
	budget: number,
	resume: LibraryResume | null = null,
): Promise<LibraryWalk> {
	const entries: MuseLibraryEntry[] = [];
	const seen = new Set<string>();
	let total: number | null = null;
	let offset = resume ? Math.max(0, resume.cursor - LIBRARY_OVERLAP) : 0;
	for (let pageIndex = 0; ; pageIndex++) {
		const page = parseLibrary(
			await call(gateway, "fs.library", {
				preset: "recents",
				limit: LIBRARY_LIMIT,
				offset,
			}),
		);
		if (page === null) {
			throw new StreamFailure(
				"Muse's file library came back in a shape the connector cannot read; nothing was checkpointed.",
			);
		}
		total = page.total ?? total;
		if (pageIndex === 0 && resume) {
			const anchors = page.entries.map(libraryAnchor);
			const found = anchors.findIndex(
				(anchor, i) =>
					anchor === resume.anchors[0] &&
					resume.anchors.every((expected, j) => anchors[i + j] === expected),
			);
			if (found < 0) {
				// The old position can no longer be located. Keep what we read, but start
				// from the head on the next sync rather than skip an uncertain span.
				return {
					entries: page.entries,
					pages: 1,
					complete: false,
					resumeOffset: 0,
					boundary: "",
					total,
					continued: true,
					restart: true,
					anchors: [],
				};
			}
		}
		const fresh = page.entries.filter((e) => !seen.has(e.path));
		for (const entry of fresh) {
			seen.add(entry.path);
			entries.push(entry);
		}
		if (fresh.length === 0 && (page.entries.length > 0 || page.hasMore)) {
			throw new StreamFailure(
				"Muse's file library returned no new files on a nonempty or continuing page; nothing was checkpointed.",
			);
		}
		if (!page.hasMore) {
			if (!resume && total !== null && total !== entries.length) {
				throw new StreamFailure(
					`Muse's file library reported ${total} files but listed ${entries.length}; it changed while it was read, and nothing was checkpointed.`,
				);
			}
			return {
				entries,
				pages: pageIndex + 1,
				complete: true,
				resumeOffset: null,
				boundary: entries.at(-1)?.path ?? "",
				total,
				continued: !!resume,
				restart: false,
				anchors: [],
			};
		}
		if (pageIndex + 1 >= budget) {
			if (resume && offset + page.entries.length <= resume.cursor) {
				return {
					entries,
					pages: pageIndex + 1,
					complete: false,
					resumeOffset: 0,
					boundary: "",
					total,
					continued: true,
					restart: true,
					anchors: [],
				};
			}
			return {
				entries,
				pages: pageIndex + 1,
				complete: false,
				resumeOffset: offset + page.entries.length,
				boundary: entries.at(-1)?.path ?? "",
				total,
				continued: !!resume,
				restart: false,
				anchors: page.entries
					.slice(-Math.min(4, LIBRARY_OVERLAP))
					.map(libraryAnchor),
			};
		}
		offset += page.entries.length;
	}
}

/** Path and modified time of every file: what two walks must agree on. */
function libraryMembership(walk: LibraryWalk): string {
	return walk.entries
		.map((e) => `${e.path}\u0000${e.modified_ms ?? ""}`)
		.sort()
		.join("\u0001");
}

export async function runFiles(
	ctx: MuseCtx,
	gateway: MuseGateway,
	tally: TextTally,
	budgets: MusePageBudgets = {},
): Promise<void> {
	if (!ctx.requested.has(FILES)) return;
	await ctx.progress("Reading the file library", { stream: FILES });
	try {
		const budget = pageBudget(budgets.library, MAX_LIBRARY_PAGES);
		// Released offsets without an overlap are intentionally ignored. If a larger
		// budget can fit the saved total, try the original full-walk proof from the head.
		const saved =
			ctx.collectionMode === "full_refresh"
				? null
				: libraryResume(ctx.state[FILES]);
		let resume =
			saved && (saved.total === null || saved.total > budget * LIBRARY_LIMIT)
				? saved
				: null;
		let accepted: LibraryWalk | null = null;
		let previous: string | null = null;
		for (let attempt = 0; attempt < LIBRARY_WALKS; attempt++) {
			let walk = await walkLibrary(gateway, budget, resume);
			if (walk.restart) {
				// One bounded overlap probe failed. Restart at the head within the
				// ordinary page budget; never save a continuation for the failed probe.
				resume = null;
				walk = await walkLibrary(gateway, budget);
			}
			if (walk.continued || !walk.complete || walk.pages === 1) {
				accepted = walk;
				break;
			}
			const membership = libraryMembership(walk);
			if (membership === previous) {
				accepted = walk;
				break;
			}
			previous = membership;
		}
		if (accepted === null) {
			throw new StreamFailure(
				`Muse's file library changed during each of ${LIBRARY_WALKS} reads; nothing was checkpointed.`,
			);
		}
		let unsafePaths = 0;
		for (const entry of accepted.entries) {
			const built = buildFileRecord(entry);
			if (built === null) {
				unsafePaths += 1;
				continue;
			}
			await emitBuilt(ctx, tally, FILES, built);
		}
		if (unsafePaths > 0) {
			throw new StreamFailure(
				`${unsafePaths} Muse files have a path that is not storable text and were left out; the file list is not checkpointed as complete.`,
				false,
			);
		}
		if (unsafeTextCount(tally, FILES) > 0)
			throw unsafeTextFailure(tally, FILES);
		if (!accepted.complete) {
			const next = {
				cursor: accepted.resumeOffset!,
				boundary_id: accepted.boundary,
				anchors: accepted.anchors,
				total: accepted.total,
			};
			await ctx.emit({
				type: "STATE",
				stream: FILES,
				cursor: { version: LIBRARY_CURSOR_VERSION, resume: next },
			});
			await deferStreams(
				ctx,
				[FILES],
				`Your Muse file library is longer than one sync reads. This sync read ${accepted.entries.length} files; the next continues from an overlapping place.`,
				{ from: resume, read: accepted.entries.length, to: next },
			);
			return;
		}
		if (accepted.continued) {
			// A tail reached over several snapshots is not evidence that files were
			// absent or that every source entry was observed. Never replace inventory.
			// Clearing the cursor ends this pass; the next ordinary sync checks the head.
			await ctx.emit({
				type: "STATE",
				stream: FILES,
				cursor: { version: LIBRARY_CURSOR_VERSION },
			});
			return;
		}
		await closeFullInventory(ctx, tally, FILES, accepted.entries.length);
	} catch (error) {
		await failStreams(ctx, [FILES], error);
	}
}

export async function runConnectedApps(
	ctx: MuseCtx,
	gateway: MuseGateway,
	tally: TextTally,
): Promise<void> {
	if (!ctx.requested.has(CONNECTED_APPS)) return;
	await ctx.progress("Reading connected apps", { stream: CONNECTED_APPS });
	try {
		const connectors = parseConnectors(
			await call(gateway, "connectors.list", { surface: "settings" }),
		);
		if (connectors === null) {
			throw new StreamFailure(
				"Muse's connected apps came back in a shape the connector cannot read; nothing was checkpointed.",
			);
		}
		const seen = new Set<string>();
		for (const c of connectors.filter(isConnectedApp)) {
			if (seen.has(c.id)) continue;
			seen.add(c.id);
			await emitBuilt(ctx, tally, CONNECTED_APPS, buildConnectedAppRecord(c));
		}
		await closeFullInventory(ctx, tally, CONNECTED_APPS, seen.size);
	} catch (error) {
		await failStreams(ctx, [CONNECTED_APPS], error);
	}
}

/** Every requested stream, read through `gateway`. */
export async function collectMuseWith(
	ctx: MuseCtx,
	gateway: MuseGateway,
	budgets: MusePageBudgets = {},
): Promise<void> {
	const tally = new TextTally();
	// Standalone callers have no runtime reporter. Collect healthy siblings
	// before throwing, rather than silently treating an incomplete run as success.
	const failures: string[] = [];
	const hints = new Set<string>();
	let retryable = false;
	if (!ctx.reportStreamFailure) {
		ctx = {
			...ctx,
			reportStreamFailure: async (stream, message, options) => {
				failures.push(`${stream}: ${message}`);
				// The run can gain from a retry when any failed stream can.
				retryable ||= options?.retryable !== false;
				if (options?.recoveryHint) hints.add(options.recoveryHint.action);
			},
		};
	}
	try {
		await runChatStreams(ctx, gateway, tally, budgets);
		if (!ctx.recoveryOnly) {
			await runActivities(ctx, gateway, tally, budgets);
			await runGoals(ctx, gateway, tally, budgets);
			await runScheduledTasks(ctx, gateway, tally);
			await runMemoryFiles(ctx, gateway, tally);
			await runFiles(ctx, gateway, tally, budgets);
			await runConnectedApps(ctx, gateway, tally);
		}
		if (failures.length > 0) {
			// One hint for the run: a retry helps when any stream can gain from
			// it; otherwise the streams' own hint when they agree.
			const [only] = hints;
			throw createConnectorFailure(
				"muse_stream_incomplete",
				failures.join("; "),
				{
					retryable,
					recoveryHint: retryable
						? { action: "retry_by_runtime", retryable: true }
						: {
								action:
									hints.size === 1 && only
										? only
										: "retry_on_connector_upgrade",
								retryable: false,
							},
				},
			);
		}
	} finally {
		for (const [stream, count] of tally.byStream) {
			connectorDiagnostic("muse", "unsafe_text_replaced", { stream, count });
			await ctx.progress(
				`${count} ${count === 1 ? "text value" : "text values"} in ${stream} held characters that cannot be stored and ${count === 1 ? "was" : "were"} imported as empty`,
				{ stream, count },
			);
		}
	}
}

/**
 * Signals that the page is a bot challenge or an interstitial, not the app:
 * Cloudflare's "Just a moment" / "Attention Required" pages, its challenge
 * scripts, Turnstile frames and challenge containers, or a bare 5xx page.
 * The same markers as packages/polyfill-connectors/src/platform-probes.ts,
 * read with one page script so it also runs on the mobile host.
 */
export const CHALLENGE_SCRIPT = `(() => {
  try {
    const signals = [];
    const title = String(document.title || "");
    if (/^just a moment/i.test(title)) signals.push("title_just_a_moment");
    if (/^attention required/i.test(title)) signals.push("title_attention_required");
    if (/^(?:5\\d\\d\\b|service unavailable|bad gateway|gateway time-?out)/i.test(title)) signals.push("title_http_5xx");
    if (document.querySelector('script[src*="challenge-platform"]')) signals.push("challenge_platform_script");
    if (document.querySelector('iframe[src*="challenges.cloudflare.com"], iframe[src*="turnstile"]')) signals.push("turnstile_iframe");
    if (document.querySelector("#cf-challenge-running, #challenge-running, #cf-error-details, #challenge-form")) signals.push("cf_challenge_dom");
    return signals;
  } catch (e) {
    return [];
  }
})()`;

async function challengeSignals(page: ScriptRunner): Promise<string[]> {
	try {
		const value = await page.evaluate(CHALLENGE_SCRIPT);
		return Array.isArray(value)
			? value.filter((v): v is string => typeof v === "string")
			: [];
	} catch {
		return [];
	}
}

function challengeFailure(signals: readonly string[]): Error {
	return createConnectorFailure(
		"muse_bot_challenge",
		`muse_bot_challenge: muse.ai served a bot challenge or interstitial instead of the app (signals: ${signals.join(", ")}); complete it in the browser, then run again`,
		{
			retryable: false,
			recoveryHint: { action: "manual_action_required", retryable: false },
		},
	);
}

/**
 * Throws unless the page is muse.ai with the app's gateway client ready. A
 * challenge or interstitial page is reported as such before the missing
 * client is taken to mean the owner is signed out.
 */
export async function museReadiness(
	page: ScriptRunner,
	attempts = GATEWAY_WAIT_ATTEMPTS,
): Promise<void> {
	const early = await challengeSignals(page);
	if (early.length > 0) throw challengeFailure(early);
	if ((await isOnMuse(page)) && (await waitForGateway(page, attempts))) return;
	const late = await challengeSignals(page);
	if (late.length > 0) throw challengeFailure(late);
	throw authFailure();
}

export async function collectMuse(ctx: BrowserCollectContext): Promise<void> {
	if (ctx.requested.size === 0) return;
	await openMuse(ctx.page);
	const main = mainWorld(ctx.page);
	await museReadiness(main);
	await collectMuseWith(ctx, pageGateway(main));
}

// Guarded so `import "./index.ts"` in tests doesn't spin up the runtime.
if (isMainModule(import.meta.url)) {
	runConnector({
		name: "muse",
		browser: { profileName: "muse" },
		validateRecord,
		retryablePattern: /muse_rpc_failed|ECONN|fetch failed|net::ERR/i,
		ensureSession: ensureMuseSession,
		probeSession: probeMuseSession,
		probeSessionIsAuthoritative: true,
		collect: collectMuse,
	});
}
