#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP anthropic_live Connector: Claude read live from the signed-in
 * claude.ai session.
 *
 * `connectors/anthropic` collects through Claude's official data export,
 * which can be requested once per 24 hours and emails the owner each time.
 * This connector is the second profile for the same source
 * (`sources/claude`), for continuous incremental collection. It requests no
 * export and sends no email. Every read is an in-page `fetch` from the
 * claude.ai document, the web app's own JSON endpoints:
 *
 *   GET /api/organizations                                  org, plan family
 *   GET /api/organizations/{org}/chat_conversations         list, newest first
 *   GET /api/organizations/{org}/chat_conversations/{id}    messages
 *   GET /api/organizations/{org}/subscription_details       plan dates
 *   GET /api/organizations/{org}/usage                      usage limits
 *   GET /api/account                                        profile name
 *   GET /api/organizations/{org}/projects                   project list
 *   GET /api/organizations/{org}/projects/{id}              project detail
 *   GET /api/organizations/{org}/projects/{id}/docs         project documents
 *
 * These are private endpoints with no stability promise. Their shapes (keys
 * and types, no values) were observed against a real signed-in session on
 * 2026-10-08. The connector was run that day against a real free-plan account
 * with one conversation. Attachments, list paging and the per-run cap have
 * not been exercised live. /api/account and the project endpoints (0.4.0)
 * have not yet been read by this connector in a live run; see VALIDATION.md.
 *
 * Streams:
 *   - conversations, messages: same field names as connectors/anthropic.
 *     Incremental on the list's `updated_at`, oldest change first. Each
 *     stream keeps its own cursor (ChatCursor) and window, so either can be
 *     requested, widened or added later without skipping its history.
 *   - account_plan: same fields as the chatgpt connector's account_plan.
 *   - usage_limits: the share of each usage limit used and its reset time.
 *   - account_profile, projects, project_documents: same fields and record
 *     ids as connectors/anthropic. Each run reads them whole (full
 *     inventory); a project's documents are read with it.
 *
 * Known limits:
 *   - claude.ai records the model on the conversation, not on a message.
 *     `messages.model` is the conversation's model when the message was
 *     collected (`model_source: "conversation"`); see parsers.ts.
 *   - Conversations and usage come from one organization per run: the one
 *     read before, else the first with the `chat` capability, the export
 *     connector's rule. An account that also belongs to a Team organization
 *     has that organization's conversations left out, and the run says so.
 *     account_plan covers every chat organization.
 *   - A conversation deleted on claude.ai is not retracted. Temporary chats
 *     are not listed by claude.ai and are not collected.
 *   - A run reads changed conversations until it has spent a budget, then
 *     stops between conversations and the next run resumes from the
 *     checkpoint. The budget is 15 minutes of reading and 40 MB of emitted
 *     records, because the collection service fails a whole run, losing
 *     everything, at 30 minutes (sign-in included) or 64 MB of emitted JSON.
 *     There is no count cap by default, so a typical account is read in one
 *     run. A list longer than MAX_LIST_PAGES pages drains over successive
 *     runs from a saved resume position (offset plus the last conversation
 *     listed before it, so a shifted list is detected); each run reports
 *     deferred until the whole list has been read, instead of skipping its
 *     oldest conversations. A run resuming a drain first reads a bounded
 *     pass from the head of the list, so a conversation that arrived or
 *     changed during the drain is read on that run, before the older
 *     history continues; a run that is not resuming makes no extra request.
 *   - Two conversation reads run at once, and their answers are used in list
 *     order. The first 429, 5xx or missing answer ends that: the rest of the
 *     run reads one at a time (see readInTurn).
 *   - A conversation whose messages cannot be read is stored without a message
 *     count, once. If an earlier run can have stored it with one, its record
 *     stays as it is until the messages are read, so a changed title waits too.
 *   - The list is paged by offset. A list of more than one page is read
 *     again until two reads agree, at most LIST_PASSES reads; then the run
 *     fails, retryable, with no checkpoint (see listConversations). An owner
 *     who changes conversations during every run delays collection.
 *
 * Reachability probe: permanently exempt. Every endpoint sits behind the
 * claude.ai login wall and there is no unauthenticated probe target.
 */

import { isMainModule } from "@pdpp/connector-protocol";
import { manualBrowserLogin } from "../../packages/polyfill-connectors/src/browser-handoff.ts";
import { connectorDiagnostic } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import {
	type BrowserCollectContext,
	buildFullScanCoverageMessage,
	type EnsureSessionArgs,
	nowIso,
	type ProbeSessionArgs,
	politeDelay,
	type RecordData,
	runConnector,
	type StreamScope,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { RunBudget } from "../../packages/polyfill-connectors/src/run-budget.ts";
import {
	isOutsideTimeRange,
	parseIsoInstant,
} from "../../packages/polyfill-connectors/src/time-range.ts";
import {
	buildAccountPlanRecord,
	buildAccountProfileRecord,
	buildConversationRecord,
	buildMessageRecord,
	buildProjectDocumentRecord,
	buildProjectRecord,
	buildUsageLimitRecords,
	hasReadablePlanOrganizationInventory,
	omissionsOf,
	usablePlanOrganizations,
} from "./parsers.ts";
import { INLINE_TEXT_MAX_UNITS } from "./safe-escape.ts";
import { validateRecord } from "./schemas.ts";
import type {
	RawConversation,
	RawMessage,
	RawOrganization,
	RawSubscriptionDetails,
} from "./types.ts";

const CLAUDE_ORIGIN = "https://claude.ai";
const CLAUDE_HOME_URL = `${CLAUDE_ORIGIN}/new`;
const CLAUDE_LOGIN_URL = `${CLAUDE_ORIGIN}/login`;
export const ANTHROPIC_LIVE_LOGIN_MESSAGE =
	"Sign in to Claude in the secure browser. The import continues automatically once Claude confirms you're signed in.";

const CONVERSATIONS_STREAM = "conversations";
const MESSAGES_STREAM = "messages";
const ACCOUNT_PLAN_STREAM = "account_plan";
const USAGE_LIMITS_STREAM = "usage_limits";
const ACCOUNT_PROFILE_STREAM = "account_profile";
const PROJECTS_STREAM = "projects";
const PROJECT_DOCUMENTS_STREAM = "project_documents";

const LIST_PAGE_SIZE = 50;
const MAX_LIST_PAGES = 400;
/** Reads of the whole list per run before a changing list fails the run. */
const LIST_PASSES = 4;
/** This many conversations in a row that cannot be read mean that Claude is
 *  failing, not the conversations: the run stops. */
const UNREADABLE_IN_A_ROW = 10;
/** The most conversations a cursor remembers as passed; it must stay small. */
const UNREAD_MAX = 50;
/** Conversations of earlier runs that one run tries to read again. */
const UNREAD_RETRIES = 10;
// Per-run budget (see the header). Read per call so tests can shorten them
// (the repo's timeout-override convention; see connectors/anthropic/index.ts).
const positiveEnv = (name: string, fallback: number): number => {
	const value = Number(process.env[name]);
	return Number.isFinite(value) && value > 0 ? value : fallback;
};
const DEFAULT_MAX_RUN_WALL_CLOCK_MS = 15 * 60 * 1000;
const DEFAULT_MAX_RUN_BYTES = 40 * 1024 * 1024;
const maxRunWallClockMs = () =>
	positiveEnv(
		"PDPP_ANTHROPIC_LIVE_MAX_RUN_WALL_CLOCK_MS",
		DEFAULT_MAX_RUN_WALL_CLOCK_MS,
	);
const maxRunBytes = () =>
	positiveEnv("PDPP_ANTHROPIC_LIVE_MAX_RUN_BYTES", DEFAULT_MAX_RUN_BYTES);
/** Opt-in; unset means no count cap. */
const maxConversationsPerRun = () => {
	const value = Number(
		process.env.PDPP_ANTHROPIC_LIVE_MAX_CONVERSATIONS_PER_RUN,
	);
	return Number.isSafeInteger(value) && value >= 1
		? value
		: Number.POSITIVE_INFINITY;
};
// Read per call so tests can shorten it (the repo's timeout-override
// convention; see connectors/anthropic/index.ts).
const detailDelayMs = () =>
	Number(process.env.PDPP_ANTHROPIC_LIVE_DETAIL_DELAY_MS) || 400;
const detailRetryDelayMs = () =>
	Number(process.env.PDPP_ANTHROPIC_LIVE_DETAIL_RETRY_DELAY_MS) || 3000;
/** A rate limit gets this many retry delays (30 s) before the read alone. */
const RATE_LIMIT_DELAYS = 10;
/** Light-rendering tries after the full rendering failed. */
const LIGHT_ATTEMPTS = 2;
/** How long one full-rendering read may run in the page. */
const fullReadDeadlineMs = () =>
	Number(process.env.PDPP_ANTHROPIC_LIVE_FULL_READ_DEADLINE_MS) || 90_000;
/** One wait on a running read; under the PageShim bridge's 30 s per call. */
const pollSliceMs = () =>
	Number(process.env.PDPP_ANTHROPIC_LIVE_POLL_SLICE_MS) || 20_000;
/** PageShim's limit on one bridge call. */
const BRIDGE_CALL_LIMIT_MS = 30_000;
/**
 * How long a settled read stays in the page for a poll to take. Any poll
 * after it settles takes it at once, so the one at risk is the first poll:
 * it can come one start call (under the bridge limit) after the read
 * settled, plus any gap the host leaves. The deadline and two slices on
 * top leave the host a gap of more than two minutes for a full read.
 */
const readExpiryMs = (deadlineMs: number) =>
	Number(process.env.PDPP_ANTHROPIC_LIVE_READ_EXPIRY_MS) ||
	BRIDGE_CALL_LIMIT_MS + deadlineMs + 2 * pollSliceMs();
/**
 * The in-page fetch gives up before the PageShim bridge's 30 s per-call
 * limit, so a slow answer is a status 0 this connector can retry instead of
 * a bridge timeout that fails the whole run (see strava_browser).
 */
const API_FETCH_TIMEOUT_MS = 25_000;
const DETAIL_QUERY = "tree=True&rendering_mode=messages&render_all_tools=true";
/** Without render_all_tools, tool calls come back as text blocks, not payloads. */
const LIGHT_DETAIL_QUERY = "tree=True&rendering_mode=messages";
const TRAILING_ZEROS_RE = /0+$/;

type Page = BrowserCollectContext["page"];

interface ApiResult {
	status: number;
	json: unknown;
}

class AuthError extends Error {
	constructor(status: number) {
		super(`anthropic_live_auth_failed: http ${status}`);
	}
}

/**
 * Whether Claude's API accepts this page's session. Read-only and never
 * navigates, so it is safe to repeat on the page the owner is signing in on.
 * A session cookie is not proof: a revoked or expired cookie stays in the
 * profile, and only the API says whether it still works.
 */
export async function hasClaudeSession(page: Page): Promise<boolean> {
	return (await readSession(page)) === "live";
}

/** "live", or the HTTP status that says it is not (0: no answer). */
async function readSession(page: Page): Promise<"live" | number> {
	try {
		if (!(await isOnClaude(page))) return 0;
		const orgs = await apiGet(page, "/api/organizations");
		return orgs.status === 200 && Array.isArray(orgs.json)
			? "live"
			: orgs.status;
	} catch {
		return 0;
	}
}

/**
 * Session check that may navigate: opens claude.ai first when the page is on
 * another origin. Used where no one is signing in, and by PageShim hosts.
 */
async function readSessionOnPage(page: Page): Promise<"live" | number> {
	if (!(await isOnClaude(page))) {
		await page.goto(CLAUDE_HOME_URL, { waitUntil: "domcontentloaded" });
	}
	return await readSession(page);
}

export async function probeAnthropicLiveSessionOnPage(
	page: Page,
): Promise<boolean> {
	return (await readSessionOnPage(page)) === "live";
}

export async function probeAnthropicLiveSession({
	page,
}: ProbeSessionArgs): Promise<boolean> {
	return await probeAnthropicLiveSessionOnPage(page);
}

async function isOnClaude(page: Page): Promise<boolean> {
	try {
		return (await page.evaluate(() => location.origin)) === CLAUDE_ORIGIN;
	} catch {
		return false;
	}
}

/**
 * Hand sign-in to the owner on the runtime-owned page. The readiness check
 * only asks Claude's API from that page; it never navigates away from the
 * sign-in form the owner is using.
 */
export async function ensureAnthropicLiveSession({
	assist,
	capture,
	completeAssistance,
	page,
	sendInteraction,
}: Pick<
	EnsureSessionArgs,
	"assist" | "capture" | "completeAssistance" | "page" | "sendInteraction"
>): Promise<void> {
	let session = await readSessionOnPage(page);
	// No answer can also be a page that was still on its way to the sign-in
	// form; the second read then gets Claude's refusal.
	if (session === 0) session = await readSessionOnPage(page);
	if (session === "live") return;
	// Claude failing or not answering, not refusing: signing in again would
	// not help. The message matches the runtime's retryable pattern. On
	// another site (a company sign-in) the owner still has to act.
	if (
		session === 429 ||
		session >= 500 ||
		(session === 0 && (await isOnClaude(page)))
	) {
		throw new Error(`anthropic_live_organizations_failed: http ${session}`);
	}
	await page.goto(CLAUDE_LOGIN_URL, { waitUntil: "domcontentloaded" });
	const ready = await manualBrowserLogin({
		assist,
		...(capture ? { capture } : {}),
		completeAssistance,
		isProbeSuccessful: (isLive: boolean) => isLive,
		message: ANTHROPIC_LIVE_LOGIN_MESSAGE,
		page,
		probe: () => probeAnthropicLiveSessionOnPage(page),
		readinessProbe: hasClaudeSession,
		readinessProbeOnHandoffPage: true,
		sendInteraction,
		timeoutSeconds: 1800,
	});
	if (!ready) throw new Error("anthropic_live_session_required");
}

/**
 * GET a claude.ai API path from the claude.ai document. Status 0 is a
 * network error or timeout. 401 and 403 are returned, not thrown: a caller
 * decides whether that means "signed out" or "not available on this plan".
 */
async function apiGet(page: Page, path: string): Promise<ApiResult> {
	try {
		return await evaluateGet(page, path);
	} catch {
		// A throw from the evaluate itself (a host bridge timeout, a page that
		// navigated away mid-call) is a network error, not the end of the run.
		return { status: 0, json: null };
	}
}

async function evaluateGet(page: Page, path: string): Promise<ApiResult> {
	return await page.evaluate(
		async ({ apiPath, timeoutMs }) => {
			if (location.origin !== "https://claude.ai") {
				return { status: 0, json: null };
			}
			const controller = new AbortController();
			const timeout = setTimeout(() => controller.abort(), timeoutMs);
			try {
				const res = await fetch(apiPath, {
					credentials: "include",
					headers: { accept: "application/json" },
					signal: controller.signal,
				});
				let json: unknown = null;
				try {
					json = await res.json();
				} catch {
					json = null;
				}
				return { status: res.status, json };
			} catch {
				return { status: 0, json: null };
			} finally {
				clearTimeout(timeout);
			}
		},
		{ apiPath: path, timeoutMs: API_FETCH_TIMEOUT_MS },
	);
}

/** The page-global map that holds detail reads between bridge calls. */
const PENDING_READS = "__pdppAnthropicLiveReads";

/**
 * Starts a conversation detail read in the page and returns its key. The
 * fetch runs on in the page after this bridge call returns, for up to
 * `deadlineMs`. Each message keeps only its text blocks before the body can
 * leave the page: the records use the text blocks alone (flattenMessageText),
 * and one tool result can carry tens of MB of `structured_content`.
 */
async function startDetailRead(
	page: Page,
	path: string,
	deadlineMs: number,
): Promise<string> {
	return await page.evaluate(
		({ apiPath, timeoutMs, slot, expiryMs }) => {
			const store = globalThis as unknown as Record<
				string,
				Map<string, Promise<{ status: number; json: unknown }>> | undefined
			>;
			const reads = store[slot] ?? new Map();
			store[slot] = reads;
			const key = `${Date.now()}-${Math.random()}`;
			const read = (async () => {
				if (location.origin !== "https://claude.ai") {
					return { status: 0, json: null };
				}
				const controller = new AbortController();
				const timeout = setTimeout(() => controller.abort(), timeoutMs);
				try {
					const res = await fetch(apiPath, {
						credentials: "include",
						headers: { accept: "application/json" },
						signal: controller.signal,
					});
					let json: unknown = null;
					try {
						json = await res.json();
					} catch {
						json = null;
					}
					const messages = (json as { chat_messages?: unknown } | null)
						?.chat_messages;
					if (Array.isArray(messages)) {
						for (const message of messages) {
							if (message && Array.isArray(message.content)) {
								message.content = message.content.filter(
									(block: { type?: unknown } | null) => block?.type === "text",
								);
							}
						}
					}
					return { status: res.status, json };
				} catch {
					return { status: 0, json: null };
				} finally {
					clearTimeout(timeout);
				}
			})();
			reads.set(key, read);
			// A read the host stops polling (a bridge call failed, or it gave up)
			// must not stay in the page: drop it once no poll can still come
			// (readExpiryMs). unref keeps a Node test host from waiting.
			void read.then(() => {
				const timer = setTimeout(() => reads.delete(key), expiryMs);
				(timer as { unref?: () => void }).unref?.();
			});
			return key;
		},
		{
			apiPath: path,
			timeoutMs: deadlineMs,
			slot: PENDING_READS,
			expiryMs: readExpiryMs(deadlineMs),
		},
	);
}

/**
 * Waits up to `sliceMs` (under the bridge's per-call limit) for a started
 * read. Null means it is still running.
 */
async function pollDetailRead(
	page: Page,
	key: string,
	sliceMs: number,
): Promise<ApiResult | null> {
	return await page.evaluate(
		async ({ readKey, waitMs, slot }) => {
			const store = globalThis as unknown as Record<
				string,
				Map<string, Promise<{ status: number; json: unknown }>> | undefined
			>;
			const read = store[slot]?.get(readKey);
			if (!read) return { status: 0, json: null };
			let timer: ReturnType<typeof setTimeout> | undefined;
			const pending = new Promise<null>((resolve) => {
				timer = setTimeout(() => resolve(null), waitMs);
			});
			const result = await Promise.race([read, pending]);
			clearTimeout(timer);
			if (result !== null) store[slot]?.delete(readKey);
			return result;
		},
		{ readKey: key, waitMs: sliceMs, slot: PENDING_READS },
	);
}

async function awaitDetailRead(
	page: Page,
	key: string,
	until: number,
): Promise<ApiResult> {
	const result = await pollDetailRead(page, key, pollSliceMs());
	if (result !== null) return result;
	// The in-page fetch aborts itself at the deadline; one more slice lets
	// that abort land before this gives up.
	if (Date.now() > until + pollSliceMs()) return { status: 0, json: null };
	return await awaitDetailRead(page, key, until);
}

/**
 * A detail read that can outlast one bridge call: a large conversation over
 * a slow proxy takes longer than the bridge allows a single evaluate.
 */
async function steppedDetailRead(
	page: Page,
	path: string,
	deadlineMs: number,
): Promise<ApiResult> {
	try {
		const key = await startDetailRead(page, path, deadlineMs);
		return await awaitDetailRead(page, key, Date.now() + deadlineMs);
	} catch {
		return { status: 0, json: null };
	}
}

/** A detail read, and whether it fell back to the light rendering. */
interface DetailRead extends ApiResult {
	light: boolean;
}

/**
 * Reads one conversation. The full rendering is read in steps, so it may take
 * longer than one bridge call. If it still fails with a network error or
 * timeout (status 0), the light rendering is read instead, retried a few
 * times with a growing pause. The light rendering turns tool calls into text
 * blocks, so that conversation's message text differs; the caller reports
 * it. One conversation that cannot be read in full no longer stops the
 * conversations changed after it. `earlier` is the full read's answer when it
 * was already made.
 */
async function readConversation(
	page: Page,
	path: string,
	earlier?: ApiResult,
): Promise<DetailRead> {
	const full = earlier ?? (await readFull(page, path));
	if (full.status !== 0) return { ...full, light: false };
	return {
		...(await readLight(page, `${path}?${LIGHT_DETAIL_QUERY}`)),
		light: true,
	};
}

async function readFull(page: Page, path: string): Promise<ApiResult> {
	return await steppedDetailRead(
		page,
		`${path}?${DETAIL_QUERY}`,
		fullReadDeadlineMs(),
	);
}

async function readLight(
	page: Page,
	path: string,
	attempt = 1,
): Promise<ApiResult> {
	const res = await steppedDetailRead(page, path, API_FETCH_TIMEOUT_MS);
	if (res.status !== 0 || attempt >= LIGHT_ATTEMPTS) return res;
	await politeDelay(detailRetryDelayMs() * attempt);
	return await readLight(page, path, attempt + 1);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRetryableStatus(status: number): boolean {
	return status === 0 || status === 429 || status >= 500;
}

/**
 * The export connector's rule: the organization read before, while it still has
 * chats, because Claude's order can change; else `chat`, then `claude_max`, then
 * the first.
 */
export function selectChatOrganization(
	orgs: unknown,
	readBefore?: string,
): RawOrganization | null {
	if (!Array.isArray(orgs)) return null;
	const valid = orgs.filter(
		(org): org is RawOrganization & { uuid: string } =>
			isRecord(org) && typeof org.uuid === "string",
	);
	const has = (org: RawOrganization, capability: string) =>
		Array.isArray(org.capabilities) && org.capabilities.includes(capability);
	return (
		usablePlanOrganizations(valid).find((org) => org.uuid === readBefore) ??
		valid.find((org) => has(org, "chat")) ??
		valid.find((org) => has(org, "claude_max")) ??
		valid[0] ??
		null
	);
}

type Ctx = Pick<
	BrowserCollectContext,
	| "collectionMode"
	| "emit"
	| "emitRecord"
	| "page"
	| "progress"
	| "reportStreamFailure"
	| "requested"
	| "state"
> & {
	/** UTF-8 JSON bytes of the records this run has emitted so far. */
	emittedBytes?: () => number;
};

/**
 * Counts the JSON bytes of every record the run emits, the measure the
 * collection service limits. Counted before the runtime's scope gate, so a
 * record the gate withholds still counts: the budget errs on the safe side.
 */
function meterEmits(ctx: Ctx): Ctx {
	// TextEncoder, not Buffer: PageShim runs this bundle in a page, which has no Buffer.
	const utf8 = new TextEncoder();
	let bytes = 0;
	return {
		...ctx,
		emitRecord: (stream, data) => {
			bytes += utf8.encode(JSON.stringify(data)).length;
			return ctx.emitRecord(stream, data);
		},
		emittedBytes: () => bytes,
	};
}

async function skip(
	ctx: Ctx,
	stream: string,
	reason: string,
	message: string,
	retryable: boolean,
	/** Only when this run stopped at its own limit and saved its position: how
	 *  many conversations it read. Without it DataConnect drops the position. */
	readBeforeLimit?: number,
): Promise<void> {
	await ctx.emit({
		type: "SKIP_RESULT",
		stream,
		reason,
		message,
		recovery_hint: retryable
			? { action: "retry_by_runtime", retryable: true }
			: { action: "not_retriable", retryable: false },
		...(readBeforeLimit === undefined
			? {}
			: {
					continuation: {
						boundary: "conversations",
						considered: readBeforeLimit,
						covered: readBeforeLimit,
						owner: "runtime" as const,
						remaining: true as const,
						slice_end: readBeforeLimit,
						slice_start: 0,
					},
				}),
	});
}

/**
 * Emit one account_plan record per chat organization. The run's organization
 * keeps the id account_plan; the others use account_plan:<organization id>.
 * Every subscription_details read must succeed before anything is emitted, so
 * a transient failure never replaces the last real inventory with a partial
 * one. 403/404 there means the organization has no readable subscription
 * (free plan, or a Team member without billing access): its record has null
 * dates.
 */
export async function runAccountPlanStream(
	ctx: Ctx,
	org: RawOrganization,
	organizations: RawOrganization[],
): Promise<void> {
	await ctx.progress("Fetching account plans", { stream: ACCOUNT_PLAN_STREAM });
	if (!hasReadablePlanOrganizationInventory(organizations)) {
		await skip(
			ctx,
			ACCOUNT_PLAN_STREAM,
			"parse_error",
			"The organization list contains an unreadable entry.",
			true,
		);
		return;
	}
	const usable = usablePlanOrganizations(organizations);
	// As in the export connector: the run's organization holds the id
	// account_plan, so an inventory without it is not the full inventory.
	if (!usable.some((candidate) => candidate.uuid === org.uuid)) {
		await skip(
			ctx,
			ACCOUNT_PLAN_STREAM,
			"organization_unavailable",
			"The selected organization has no readable chat plan.",
			true,
		);
		return;
	}
	const records: RecordData[] = [];
	for (const candidate of usable) {
		const res = await apiGet(
			ctx.page,
			`/api/organizations/${encodeURIComponent(String(candidate.uuid))}/subscription_details`,
		);
		if (res.status === 401) throw new AuthError(res.status);
		const unavailable = res.status === 403 || res.status === 404;
		if (res.status !== 200 && !unavailable) {
			await skip(
				ctx,
				ACCOUNT_PLAN_STREAM,
				"http_error",
				`subscription_details http ${res.status}`,
				isRetryableStatus(res.status),
			);
			return;
		}
		if (res.status === 200 && !isRecord(res.json)) {
			await skip(
				ctx,
				ACCOUNT_PLAN_STREAM,
				"parse_error",
				"subscription_details http 200 with no readable body",
				true,
			);
			return;
		}
		const record = buildAccountPlanRecord(
			candidate,
			unavailable ? null : (res.json as RawSubscriptionDetails),
			candidate.uuid === org.uuid,
		);
		if (!record || !validateRecord(ACCOUNT_PLAN_STREAM, record).ok) {
			await skip(
				ctx,
				ACCOUNT_PLAN_STREAM,
				"parse_error",
				"organization has no readable plan",
				true,
			);
			return;
		}
		records.push(record);
	}
	if (!records.length) {
		await skip(
			ctx,
			ACCOUNT_PLAN_STREAM,
			"no_chat_organization",
			"No usable chat account plan was found.",
			false,
		);
		return;
	}
	records.sort((a, b) => String(a.id).localeCompare(String(b.id)));
	// Stable synthetic ids and no run-clock field: an unchanged inventory is
	// not re-emitted. The last emitted inventory is kept in STATE (it holds no
	// secret) because the fingerprint cursor needs node:crypto, which the
	// PageShim host does not provide. Sorting keeps API order from causing churn.
	const prior = ctx.state[ACCOUNT_PLAN_STREAM] as
		| { emitted?: unknown }
		| undefined;
	const serialized = JSON.stringify(records);
	if (ctx.collectionMode === "full_refresh" || prior?.emitted !== serialized)
		for (const record of records)
			await ctx.emitRecord(ACCOUNT_PLAN_STREAM, record);
	await ctx.emit({
		type: "STATE",
		stream: ACCOUNT_PLAN_STREAM,
		cursor: { fetched_at: nowIso(), emitted: serialized },
	});
	await ctx.emit(
		buildFullScanCoverageMessage(ACCOUNT_PLAN_STREAM, records.length),
	);
}

/** Emit one usage_limits record per limit claude.ai reports. */
export async function runUsageLimitsStream(
	ctx: Ctx,
	orgPath: string,
): Promise<void> {
	await ctx.progress("Fetching usage limits", { stream: USAGE_LIMITS_STREAM });
	const res = await apiGet(ctx.page, `${orgPath}/usage`);
	if (res.status === 401) throw new AuthError(res.status);
	if (res.status === 403 || res.status === 404) {
		await skip(
			ctx,
			USAGE_LIMITS_STREAM,
			"not_available",
			`usage http ${res.status}`,
			false,
		);
		return;
	}
	if (res.status !== 200) {
		await skip(
			ctx,
			USAGE_LIMITS_STREAM,
			"http_error",
			`usage http ${res.status}`,
			isRetryableStatus(res.status),
		);
		return;
	}
	const records = buildUsageLimitRecords(res.json);
	if (
		records === null ||
		records.some((record) => !validateRecord(USAGE_LIMITS_STREAM, record).ok)
	) {
		await skip(
			ctx,
			USAGE_LIMITS_STREAM,
			"parse_error",
			"usage http 200 with no readable limits",
			true,
		);
		return;
	}
	for (const record of records) {
		await ctx.emitRecord(USAGE_LIMITS_STREAM, record);
	}
	await ctx.emit({
		type: "STATE",
		stream: USAGE_LIMITS_STREAM,
		cursor: { fetched_at: nowIso() },
	});
	await ctx.emit(
		buildFullScanCoverageMessage(USAGE_LIMITS_STREAM, records.length),
	);
}

/**
 * Whether a stream's scope asks for everything, so a full read of it may say
 * it covered the whole stream.
 */
function unrestricted(ctx: Ctx, stream: string): boolean {
	const scope = ctx.requested.get(stream);
	return (
		scope !== undefined &&
		scope.time_range === undefined &&
		scope.resources === undefined &&
		scope.fields === undefined
	);
}

/** Whether a record's create time is inside the stream's own window. */
function inStreamWindow(ctx: Ctx, stream: string, record: RecordData): boolean {
	const range = ctx.requested.get(stream)?.time_range;
	return range === undefined || !isOutsideTimeRange(range, record.create_time);
}

/**
 * Emit the account_profile record: the account's name from /api/account and
 * the run's organization, with the export's fields and id (see
 * buildAccountProfileRecord). Email and phone in that response are never read.
 */
export async function runAccountProfileStream(
	ctx: Ctx,
	org: RawOrganization,
): Promise<void> {
	await ctx.progress("Fetching account profile", {
		stream: ACCOUNT_PROFILE_STREAM,
	});
	const res = await apiGet(ctx.page, "/api/account");
	if (res.status === 401) throw new AuthError(res.status);
	if (res.status === 403 || res.status === 404) {
		await skip(
			ctx,
			ACCOUNT_PROFILE_STREAM,
			"not_available",
			`account http ${res.status}`,
			false,
		);
		return;
	}
	if (res.status !== 200) {
		await skip(
			ctx,
			ACCOUNT_PROFILE_STREAM,
			"http_error",
			`account http ${res.status}`,
			isRetryableStatus(res.status),
		);
		return;
	}
	const record = buildAccountProfileRecord(res.json, org);
	if (!record || !validateRecord(ACCOUNT_PROFILE_STREAM, record).ok) {
		await skip(
			ctx,
			ACCOUNT_PROFILE_STREAM,
			"parse_error",
			"account http 200 with no readable profile",
			true,
		);
		return;
	}
	if (record.metadata_status !== "valid") {
		connectorDiagnostic("anthropic_live", "account_profile_unverified", {
			metadata_status: String(record.metadata_status),
		});
	}
	await ctx.emitRecord(ACCOUNT_PROFILE_STREAM, record);
	await ctx.emit({
		type: "STATE",
		stream: ACCOUNT_PROFILE_STREAM,
		cursor: { fetched_at: nowIso() },
	});
	if (unrestricted(ctx, ACCOUNT_PROFILE_STREAM)) {
		await ctx.emit(buildFullScanCoverageMessage(ACCOUNT_PROFILE_STREAM, 1));
	}
}

type ProjectFailureReason = "not_available" | "http_error" | "parse_error";

/** A project read that did not succeed: the streams are skipped, not cut. */
class ProjectReadFailure extends Error {
	readonly reason: ProjectFailureReason;
	readonly retryable: boolean;
	constructor(
		reason: ProjectFailureReason,
		message: string,
		retryable: boolean,
	) {
		super(message);
		this.reason = reason;
		this.retryable = retryable;
	}
}

/** GET one project path; 401 ends the run, anything but 200 fails the read. */
async function projectGet(
	ctx: Ctx,
	path: string,
	what: string,
	unavailable: "not_available" | "http_error",
): Promise<unknown> {
	const res = await apiGet(ctx.page, path);
	if (res.status === 401) throw new AuthError(res.status);
	if (res.status === 403 || res.status === 404) {
		throw new ProjectReadFailure(
			unavailable,
			`${what} http ${res.status}`,
			unavailable !== "not_available",
		);
	}
	if (res.status !== 200) {
		throw new ProjectReadFailure(
			"http_error",
			`${what} http ${res.status}`,
			isRetryableStatus(res.status),
		);
	}
	return res.json;
}

interface ProjectRead {
	/** Null when `projects` is left out. */
	project: RecordData | null;
	documents: RecordData[];
}

/**
 * projects and project_documents, read whole every run (as in the export,
 * neither has a cursor). The list, each project's document list and, for
 * `projects`, its detail must all be read before anything is emitted, so a failed read never
 * replaces the last full inventory with part of one. A 403 or 404 on the
 * list means projects are not available to this account; on one project's
 * detail or documents (a project deleted while the run read it, say) it is a
 * retryable failure. Documents are read for `projects` too: its `raw_docs`
 * copies them, as in the export.
 */
export async function runProjectStreams(
	ctx: Ctx,
	orgPath: string,
): Promise<void> {
	const streams = [PROJECTS_STREAM, PROJECT_DOCUMENTS_STREAM].filter((stream) =>
		ctx.requested.has(stream),
	);
	const wantsProjects = ctx.requested.has(PROJECTS_STREAM);
	const fail = async (
		reason: ProjectFailureReason,
		message: string,
		retryable: boolean,
	) => {
		for (const stream of streams)
			await skip(
				ctx,
				stream,
				reason === "not_available"
					? "not_available"
					: reason === "parse_error"
						? "parse_error"
						: "http_error",
				message,
				retryable,
			);
	};
	const progressStream = streams[0] ?? PROJECTS_STREAM;
	await ctx.progress("Listing projects", { stream: progressStream });
	const reads: ProjectRead[] = [];
	try {
		const list = await projectGet(
			ctx,
			`${orgPath}/projects`,
			"projects",
			"not_available",
		);
		if (!Array.isArray(list)) {
			throw new ProjectReadFailure(
				"parse_error",
				"projects http 200 with no readable list",
				true,
			);
		}
		const ids = new Set<string>();
		for (const [index, item] of list.entries()) {
			const id = isRecord(item) ? item.uuid : null;
			if (typeof id !== "string" || !id || ids.has(id)) {
				throw new ProjectReadFailure(
					"parse_error",
					`project ${index + 1} of ${list.length} has no readable id`,
					true,
				);
			}
			ids.add(id);
			if (index > 0) await politeDelay(detailDelayMs());
			await ctx.progress(`Reading project ${index + 1} of ${list.length}`, {
				stream: progressStream,
			});
			const projectPath = `${orgPath}/projects/${encodeURIComponent(id)}`;
			// Only the project record needs the detail.
			const detail = wantsProjects
				? await projectGet(ctx, projectPath, "project", "http_error")
				: null;
			const docs = await projectGet(
				ctx,
				`${projectPath}/docs`,
				"project docs",
				"http_error",
			);
			if ((wantsProjects && !isRecord(detail)) || !Array.isArray(docs)) {
				throw new ProjectReadFailure(
					"parse_error",
					`project ${index + 1} of ${list.length} came back unreadable`,
					true,
				);
			}
			const project = wantsProjects
				? buildProjectRecord(
						{ ...item, ...(detail as Record<string, unknown>) },
						docs,
					)
				: null;
			const documents = docs.map((doc) => buildProjectDocumentRecord(doc, id));
			if (
				(wantsProjects &&
					(project === null || !validateRecord(PROJECTS_STREAM, project).ok)) ||
				documents.some(
					(doc) =>
						doc === null || !validateRecord(PROJECT_DOCUMENTS_STREAM, doc).ok,
				)
			) {
				throw new ProjectReadFailure(
					"parse_error",
					`project ${index + 1} of ${list.length} or one of its documents is unreadable`,
					true,
				);
			}
			reads.push({ project, documents: documents as RecordData[] });
		}
	} catch (error) {
		if (!(error instanceof ProjectReadFailure)) throw error;
		await fail(error.reason, error.message, error.retryable);
		return;
	}

	const omitted = { projectFields: 0, documentFields: 0, documentText: 0 };
	let documentCount = 0;
	for (const { project, documents } of reads) {
		documentCount += documents.length;
		if (project && inStreamWindow(ctx, PROJECTS_STREAM, project)) {
			omitted.projectFields += omissionsOf(project).exceedsInlineCap;
			await ctx.emitRecord(PROJECTS_STREAM, project);
		}
		if (!ctx.requested.has(PROJECT_DOCUMENTS_STREAM)) continue;
		for (const doc of documents) {
			if (!inStreamWindow(ctx, PROJECT_DOCUMENTS_STREAM, doc)) continue;
			omitted.documentFields += omissionsOf(doc).exceedsInlineCap;
			omitted.documentText += omissionsOf(doc).noBlobStore;
			await ctx.emitRecord(PROJECT_DOCUMENTS_STREAM, doc);
		}
	}
	for (const [stream, count, reason, what] of [
		[
			PROJECTS_STREAM,
			omitted.projectFields,
			"exceeds_inline_cap",
			"had a value too large to store; the record was imported without that value",
		],
		[
			PROJECT_DOCUMENTS_STREAM,
			omitted.documentFields,
			"exceeds_inline_cap",
			"had a value too large to store; the record was imported without that value",
		],
		[
			PROJECT_DOCUMENTS_STREAM,
			omitted.documentText,
			"host_blob_store_unavailable",
			"had text too large for this connector to store; the record was imported without the text",
		],
	] as const) {
		if (count === 0) continue;
		connectorDiagnostic("anthropic_live", "items_too_large", {
			stream,
			count,
			reason,
			max_units: INLINE_TEXT_MAX_UNITS,
		});
		await ctx.progress(
			`${count} ${count === 1 ? "item" : "items"} of ${stream} ${what}`,
			{ stream, count },
		);
	}
	const fetchedAt = nowIso();
	for (const [stream, considered] of [
		[PROJECTS_STREAM, reads.length],
		[PROJECT_DOCUMENTS_STREAM, documentCount],
	] as const) {
		if (!ctx.requested.has(stream)) continue;
		await ctx.emit({
			type: "STATE",
			stream,
			cursor: { fetched_at: fetchedAt },
		});
		if (unrestricted(ctx, stream)) {
			await ctx.emit(buildFullScanCoverageMessage(stream, considered));
		}
	}
}

/**
 * A conversation's place in the list order: its update time with every
 * fractional digit claude.ai reports, then its id to order equal times.
 */
interface ListKey {
	update_time: string;
	id: string;
}

interface ListedConversation extends ListKey {
	raw: RawConversation;
}

/**
 * Where a drain of an over-ceiling list resumes: `offset` is the next list
 * offset to read and `boundary` the last conversation listed before it, so
 * a list that shifted between runs is detected and re-aligned rather than
 * skipped. `segment_read_through` is the last conversation of the current
 * segment actually read (null for a fresh segment). `drain_through` is the
 * newest conversation the drain has covered: it starts as the head when
 * the drain started and moves only when a resumed run's bounded head pass
 * reaches it contiguously and every newer conversation in that pass was
 * read, so a gap at the head is never checkpointed past.
 */
interface ListResume {
	offset: number;
	boundary: ListKey;
	segment_read_through: ListKey | null;
	drain_through: ListKey;
}

function isListKey(value: unknown): value is ListKey {
	return (
		isRecord(value) &&
		isInstant(value.update_time) &&
		typeof value.id === "string" &&
		value.id !== ""
	);
}

/**
 * Order two RFC 3339 instants exactly. Date.parse keeps milliseconds only;
 * claude.ai reports microseconds. Callers pass values already parsed once.
 */
function compareInstants(left: string, right: string): number {
	const a = parseIsoInstant(left);
	const b = parseIsoInstant(right);
	if (a === null || b === null) {
		throw new Error("anthropic_live_unparsed_instant");
	}
	if (a.second !== b.second) return a.second - b.second;
	// With trailing zeros removed, decimal fractions order as strings.
	const fa = a.fraction.replace(TRAILING_ZEROS_RE, "");
	const fb = b.fraction.replace(TRAILING_ZEROS_RE, "");
	return fa < fb ? -1 : fa > fb ? 1 : 0;
}

function compareKeys(left: ListKey, right: ListKey): number {
	const byTime = compareInstants(left.update_time, right.update_time);
	if (byTime !== 0) return byTime;
	return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

/** A whole second before `instant`: earlier than it at any precision. */
function secondBefore(instant: string): string {
	const parsed = parseIsoInstant(instant);
	if (parsed === null) throw new Error("anthropic_live_unparsed_instant");
	return new Date(parsed.second - 1000).toISOString();
}

function isInstant(value: unknown): value is string {
	return parseIsoInstant(value) !== null;
}

/** The parts of a stream's START scope that decide what a cursor covers. */
interface ChatScope {
	since: string | null;
	until: string | null;
	resources: string[] | null;
	fields: string[] | null;
}

function chatScopeOf(scope: StreamScope | undefined): ChatScope {
	const strings = (value: unknown): string[] | null =>
		Array.isArray(value)
			? value.filter((v): v is string => typeof v === "string").sort()
			: null;
	return {
		since: scope?.time_range?.since ?? null,
		until: scope?.time_range?.until ?? null,
		resources: strings(scope?.resources),
		fields: strings(scope?.fields),
	};
}

/**
 * Whether records collected under `prior` include every record `current`
 * selects, apart from `until`, which resumeFrom handles by rewinding.
 */
function covers(prior: ChatScope, current: ChatScope): boolean {
	const subset = (had: string[] | null, wants: string[] | null) =>
		had === null || wants?.every((v) => had.includes(v)) === true;
	return (
		(prior.since === null ||
			(current.since !== null &&
				compareInstants(current.since, prior.since) >= 0)) &&
		subset(prior.resources, current.resources) &&
		subset(prior.fields, current.fields)
	);
}

/**
 * STATE of `conversations` and of `messages`, one per stream. Version 3:
 * version 2 cursors came from a list read that did not check for changes
 * between pages, so they can sit past a conversation that was never read.
 *
 * - read_through: every conversation listed at or before this key was read
 *   at that version, under `scope`, in `organization_id`.
 * - emitted_through (messages only): every in-scope message whose latest
 *   create/update time is at or before this instant was emitted. It moves
 *   only when a run reads every changed conversation, because a conversation
 *   left unread past read_through can hold messages older than it.
 * - list_resume: present only mid-drain of a list longer than one run
 *   lists (see ListResume). read_through does not advance during a drain,
 *   so it never sits past unseen older history; it advances to
 *   drain_through only when the drain completes. emitted_through never
 *   advances on drain completion, so messages of conversations read during
 *   the drain may be emitted again by a later run (duplicate upserts).
 *
 * - unread (messages only): conversations read_through passed although their
 *   messages could not be read (see UnreadConversation).
 *
 * Holds no record content and no credential.
 */
interface ChatCursor {
	version: 3;
	organization_id: string;
	scope: ChatScope;
	read_through: ListKey | null;
	emitted_through?: string | null;
	list_resume?: ListResume | null;
	unread?: UnreadConversation[];
}

/**
 * A conversation whose messages could not be read while others could. It must
 * not hold back everything newer, so the cursors pass it and later runs try
 * it again until it is read, or until Claude no longer lists it.
 */
interface UnreadConversation extends ListKey {
	/** The stream's emitted_through when the conversation was first passed: its
	 *  messages changed after this instant are not collected. */
	emitted_through: string | null;
	/** Its stored record can have a message count, so it stays as it is until
	 *  the messages are read. */
	counted?: true;
}

function isUnreadConversation(value: unknown): value is UnreadConversation {
	return (
		isListKey(value) &&
		"emitted_through" in value &&
		(value.emitted_through === null || isInstant(value.emitted_through))
	);
}

function parseCursor(value: unknown): ChatCursor | null {
	if (!isRecord(value) || value.version !== 3) return null;
	const { organization_id: org, scope, read_through: through } = value;
	const emitted = value.emitted_through ?? null;
	if (typeof org !== "string" || !isRecord(scope)) return null;
	if (
		through !== null &&
		!(
			isRecord(through) &&
			isInstant(through.update_time) &&
			typeof through.id === "string"
		)
	) {
		return null;
	}
	if (emitted !== null && !isInstant(emitted)) return null;
	const unread = value.unread ?? [];
	if (!Array.isArray(unread) || !unread.every(isUnreadConversation)) {
		return null;
	}
	const resume = value.list_resume ?? null;
	if (
		resume !== null &&
		!(
			isRecord(resume) &&
			Number.isInteger(resume.offset) &&
			(resume.offset as number) >= 0 &&
			(resume.offset as number) % LIST_PAGE_SIZE === 0 &&
			isListKey(resume.boundary) &&
			isListKey(resume.drain_through) &&
			(resume.segment_read_through === null ||
				isListKey(resume.segment_read_through))
		)
	) {
		// An unreadable resume position drops the whole cursor: re-reading
		// is safe, trusting part of it could skip conversations.
		return null;
	}
	const copyKey = (key: ListKey): ListKey => ({
		update_time: key.update_time,
		id: key.id,
	});
	const bound = (v: unknown) => (v === null ? null : isInstant(v) ? v : false);
	const since = bound(scope.since ?? null);
	const until = bound(scope.until ?? null);
	if (since === false || until === false) return null;
	const isString = (x: unknown): x is string => typeof x === "string";
	const list = (v: unknown) =>
		v === null || v === undefined
			? null
			: Array.isArray(v) && v.every(isString)
				? v.filter(isString)
				: false;
	const resources = list(scope.resources);
	const fields = list(scope.fields);
	if (resources === false || fields === false) return null;
	return {
		version: 3,
		organization_id: org,
		scope: { since, until, resources, fields },
		read_through:
			through === null
				? null
				: { update_time: String(through.update_time), id: String(through.id) },
		emitted_through: emitted,
		list_resume:
			resume === null
				? null
				: {
						offset: resume.offset as number,
						boundary: copyKey(resume.boundary as ListKey),
						segment_read_through:
							resume.segment_read_through === null
								? null
								: copyKey(resume.segment_read_through as ListKey),
						drain_through: copyKey(resume.drain_through as ListKey),
					},
		unread: unread.map((entry) => ({
			...copyKey(entry),
			emitted_through: entry.emitted_through,
			...(entry.counted === true ? { counted: true } : {}),
		})),
	};
}

/** One requested chat stream: its window and where this run resumes it. */
interface StreamPlan {
	stream: string;
	scope: ChatScope;
	timeRange: StreamScope["time_range"];
	readThrough: ListKey | null;
	emittedThrough: string | null;
	listResume: ListResume | null;
	unread: UnreadConversation[];
	/** What earlier runs read, also when this run reads it again. */
	before: Pick<ChatCursor, "read_through" | "list_resume">;
}

/**
 * Where a stream resumes. A full refresh, a 0.1 or version 2 cursor, another
 * organization or a wider selection starts over. A later `until` keeps the
 * cursor but rewinds it to before the old `until`: records at or after it
 * were left out, and only conversations updated since then can hold them.
 */
function planStream(
	ctx: Ctx,
	stream: string,
	organizationId: string,
): StreamPlan {
	const requested = ctx.requested.get(stream);
	const scope = chatScopeOf(requested);
	const plan: StreamPlan = {
		stream,
		scope,
		timeRange: requested?.time_range,
		readThrough: null,
		emittedThrough: null,
		listResume: null,
		unread: [],
		before: { read_through: null },
	};
	const prior = parseCursor(ctx.state[stream]);
	if (prior === null || prior.organization_id !== organizationId) return plan;
	plan.before = prior;
	if (!covers(prior.scope, scope)) return plan;
	if (ctx.collectionMode === "full_refresh") {
		// A full refresh ignores the read cursors, but a list drain in
		// progress still resumes where it stopped; otherwise a list over
		// the ceiling would restart (and re-read its newest segment) on
		// every refresh and never finish.
		plan.listResume = prior.list_resume ?? null;
		plan.unread = (prior.unread ?? []).map((entry) => ({
			...entry,
			emitted_through: null,
		}));
		return plan;
	}
	plan.readThrough = prior.read_through;
	plan.emittedThrough = prior.emitted_through ?? null;
	plan.listResume = prior.list_resume ?? null;
	plan.unread = prior.unread ?? [];
	const priorUntil = prior.scope.until;
	if (
		priorUntil !== null &&
		(scope.until === null || compareInstants(scope.until, priorUntil) > 0)
	) {
		const before = secondBefore(priorUntil);
		if (
			plan.readThrough &&
			compareInstants(plan.readThrough.update_time, before) > 0
		) {
			// "" orders before every id, so all conversations at `before` reread.
			plan.readThrough = { update_time: before, id: "" };
		}
		if (
			plan.emittedThrough &&
			compareInstants(plan.emittedThrough, before) > 0
		) {
			plan.emittedThrough = before;
		}
		plan.unread = plan.unread.map((entry) =>
			entry.emitted_through !== null &&
			compareInstants(entry.emitted_through, before) > 0
				? { ...entry, emitted_through: before }
				: entry,
		);
		// The window widened: a drain checkpointed under the old window
		// does not cover the newly included records.
		plan.listResume = null;
	}
	return plan;
}

/**
 * Whether `item` can hold a record this stream has not collected: listed
 * after its cursor, and updated at or after its `since` (a record's create
 * time is never later than its conversation's update time).
 */
function needs(plan: StreamPlan, item: ListKey): boolean {
	return (
		(plan.readThrough === null || compareKeys(item, plan.readThrough) > 0) &&
		(plan.scope.since === null ||
			compareInstants(item.update_time, plan.scope.since) >= 0)
	);
}

/** The oldest update time any conversation this stream needs can have. */
function oldestNeeded(plan: StreamPlan): string | null {
	const { readThrough, scope } = plan;
	if (readThrough === null) return scope.since;
	if (scope.since === null) return readThrough.update_time;
	return compareInstants(readThrough.update_time, scope.since) > 0
		? readThrough.update_time
		: scope.since;
}

/** The oldest update time any requested stream needs; null reads it all. */
function listFloor(plans: readonly StreamPlan[]): string | null {
	let floor: string | null = null;
	for (const plan of plans) {
		const oldest = oldestNeeded(plan);
		if (oldest === null) return null;
		if (floor === null || compareInstants(oldest, floor) < 0) floor = oldest;
	}
	return floor;
}

/**
 * Whether the stream's own window admits a record. The runtime applies the
 * same rule; checking first keeps a record at or after `until` from reaching
 * it, which would hold back every STATE of the run.
 */
function inWindow(plan: StreamPlan, record: RecordData): boolean {
	return (
		plan.timeRange === undefined ||
		!isOutsideTimeRange(plan.timeRange, record.create_time)
	);
}

function cursorOf(plan: StreamPlan, organizationId: string): ChatCursor {
	return {
		version: 3,
		organization_id: organizationId,
		scope: plan.scope,
		read_through: plan.readThrough,
		...(plan.stream === MESSAGES_STREAM
			? { emitted_through: plan.emittedThrough }
			: {}),
		...(plan.listResume ? { list_resume: plan.listResume } : {}),
		...(plan.unread.length > 0 ? { unread: plan.unread } : {}),
	};
}

/** A run stops on it with a stream failure and keeps its cursor. */
class ChatCollectionFailure extends Error {
	readonly retryable: boolean;
	constructor(message: string, retryable: boolean) {
		super(message);
		this.retryable = retryable;
	}
}

function listed(raw: unknown): ListedConversation | null {
	if (!isRecord(raw)) return null;
	const { uuid, updated_at: updatedAt } = raw;
	if (typeof uuid !== "string" || !uuid || !isInstant(updatedAt)) return null;
	return { raw, id: uuid, update_time: updatedAt };
}

/** Read one page of the conversation list; every entry must be readable. */
async function listPage(
	ctx: Ctx,
	orgPath: string,
	offset: number,
): Promise<ListedConversation[]> {
	const res = await apiGet(
		ctx.page,
		`${orgPath}/chat_conversations?limit=${LIST_PAGE_SIZE}&offset=${offset}`,
	);
	if (res.status === 401 || res.status === 403) {
		throw new AuthError(res.status);
	}
	// Claude failing or answering with something that is not a list affects
	// only the chat streams; the independent streams are already saved. A rate
	// limit (or any other status) keeps failing the whole run.
	if (res.status >= 500 || (res.status === 200 && !Array.isArray(res.json))) {
		throw new ChatCollectionFailure(
			`Claude's conversation list failed (${res.status === 200 ? "an unreadable answer" : `http ${res.status}`}) at offset ${offset}; nothing was checkpointed.`,
			true,
		);
	}
	if (res.status !== 200 || !Array.isArray(res.json)) {
		throw new Error(`anthropic_live_list_failed: http ${res.status}`);
	}
	const items = res.json.map(listed);
	if (items.some((item) => item === null)) {
		throw new ChatCollectionFailure(
			`Claude's conversation list had an entry without a readable id or update time at offset ${offset}; nothing was checkpointed past it.`,
			true,
		);
	}
	return items as ListedConversation[];
}

interface ListPass {
	items: ListedConversation[];
	pages: number;
	/** False when the page budget ran out before the end/floor: `items` is
	 *  one segment of the list, and `nextOffset`/`boundary` say where the
	 *  next run continues. */
	complete: boolean;
	nextOffset: number;
	boundary: ListKey | null;
}

/**
 * Page the list once (newest change first) from `startOffset` until a page
 * reaches a conversation updated before `oldest`, or the end. Running out
 * of pages first returns the segment read so far; the caller checkpoints
 * `nextOffset`/`boundary` and defers instead of failing the run.
 */
async function listPass(
	ctx: Ctx,
	orgPath: string,
	oldest: string | null,
	startOffset = 0,
): Promise<ListPass> {
	const items: ListedConversation[] = [];
	for (let pageIndex = 0; pageIndex < MAX_LIST_PAGES; pageIndex++) {
		const page = await listPage(
			ctx,
			orgPath,
			startOffset + pageIndex * LIST_PAGE_SIZE,
		);
		items.push(...page);
		const reachedOldest =
			oldest !== null &&
			page.some((item) => compareInstants(item.update_time, oldest) < 0);
		if (page.length < LIST_PAGE_SIZE || reachedOldest) {
			const last = items.at(-1);
			return {
				items,
				pages: pageIndex + 1,
				complete: true,
				nextOffset: startOffset + items.length,
				boundary: last ? { update_time: last.update_time, id: last.id } : null,
			};
		}
	}
	const last = items.at(-1);
	return {
		items,
		pages: MAX_LIST_PAGES,
		complete: false,
		nextOffset: startOffset + items.length,
		boundary: last ? { update_time: last.update_time, id: last.id } : null,
	};
}

/**
 * The id and update time of every listed conversation updated at or after
 * `oldest`. Null when an id is listed twice, or when an entry is newer than
 * the first one: it changed after the first page was read.
 */
function inventory(
	items: readonly ListedConversation[],
	oldest: string | null,
): Set<string> | null {
	const entries = new Set<string>();
	const ids = new Set<string>();
	const first = items[0];
	for (const item of items) {
		if (oldest !== null && compareInstants(item.update_time, oldest) < 0) {
			continue;
		}
		if (ids.has(item.id)) return null;
		if (first && compareInstants(item.update_time, first.update_time) > 0) {
			return null;
		}
		ids.add(item.id);
		entries.add(`${item.id} ${item.update_time}`);
	}
	return entries;
}

function sameInventory(a: Set<string>, b: Set<string>): boolean {
	return a.size === b.size && [...a].every((entry) => b.has(entry));
}

/**
 * The listed conversations a run reads from. The list is paged by offset
 * and can change between pages, and equal update times can come back in any
 * order, so one pass over several pages can miss a conversation. Such a pass
 * is used only when its inventory (see inventory()) is not null and equals
 * the inventory of the next full pass. A single page is one response and is used
 * as it is.
 *
 * Why that is enough. Let A and B be the two passes and t the time A read
 * its last page. B, read after t, lists every entry of A with the same
 * update time. Update times only grow and a deleted conversation does not
 * come back, so at t every entry of A still existed unchanged. A's entries
 * from the pages before its last are distinct, at or after `oldest`, and as
 * many as those pages' positions. At t they must fill exactly those
 * positions: anywhere else ahead of the first older entry, A's last page
 * would list them again. A's last page lists every other position ahead of
 * the first older entry. So A holds every conversation that existed
 * unchanged through A. A conversation updated or added after A read its
 * first page is newer than every entry A may hold, so B lists it, ahead of
 * A's entries, and the inventories differ. The read cursor never passes it.
 *
 * Assumptions: the list is in update-time order (equal times in any order),
 * each page is one consistent response, a change gets an update time later
 * than every one listed before it, and a deleted conversation does not come
 * back with its old update time.
 *
 * At most LIST_PASSES passes per run; a list that keeps changing fails the
 * run, retryable, keeping both cursors. A segment of an over-ceiling list
 * (from `startOffset`) is agreed the same way before it is used.
 */
async function listSegment(
	ctx: Ctx,
	orgPath: string,
	oldest: string | null,
	startOffset: number,
): Promise<ListPass> {
	let previous: Set<string> | null = null;
	for (let attempt = 0; attempt < LIST_PASSES; attempt++) {
		const pass = await listPass(ctx, orgPath, oldest, startOffset);
		if (pass.pages === 1) return pass;
		const current = inventory(pass.items, oldest);
		if (previous && current && sameInventory(previous, current)) {
			return pass;
		}
		previous = current;
	}
	throw new ChatCollectionFailure(
		`Claude's conversation list changed while it was read, in ${LIST_PASSES} reads; nothing was checkpointed and the next run reads it again.`,
		true,
	);
}

interface ParsedMessage {
	raw: RawMessage;
	id: string;
	createdAt: string;
	/** The later of created_at and updated_at. */
	changedAt: string;
}

interface ConversationDetail {
	raw: Record<string, unknown>;
	model: string | null;
	messages: ParsedMessage[];
}

/**
 * The detail's messages, or null when the body is not a conversation with a
 * readable `chat_messages` array of messages with an id and a create time.
 * An empty array is a readable, empty conversation.
 */
function readDetail(
	json: unknown,
	listedModel: unknown,
): ConversationDetail | null {
	if (!isRecord(json) || !Array.isArray(json.chat_messages)) return null;
	const messages: ParsedMessage[] = [];
	for (const raw of json.chat_messages) {
		if (!isRecord(raw)) return null;
		const { uuid, created_at: created, updated_at: updated } = raw;
		if (typeof uuid !== "string" || !uuid || !isInstant(created)) return null;
		if (updated !== undefined && updated !== null && !isInstant(updated)) {
			return null;
		}
		const changedAt =
			isInstant(updated) && compareInstants(updated, created) > 0
				? updated
				: created;
		messages.push({ raw, id: uuid, createdAt: created, changedAt });
	}
	messages.sort(
		(a, b) =>
			compareInstants(a.createdAt, b.createdAt) ||
			(a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
	);
	const model =
		typeof json.model === "string" && json.model
			? json.model
			: typeof listedModel === "string" && listedModel
				? listedModel
				: null;
	return { raw: json, model, messages };
}

/** Why one conversation's messages could not be read. */
interface UnreadableDetail {
	problem: string;
	notFound: boolean;
}

/**
 * Read one conversation's messages. A refused session or a rate limit ends
 * the run; any other answer may concern only this conversation.
 */
async function readMessagesOf(
	ctx: Ctx,
	orgPath: string,
	id: string,
	listedModel: unknown,
	label: string,
	read = () =>
		readConversation(ctx.page, `${orgPath}/chat_conversations/${id}`),
): Promise<ConversationDetail | UnreadableDetail> {
	await ctx.progress(`Reading ${label}`, { stream: MESSAGES_STREAM });
	const res = await read();
	if (res.status === 200 && res.light) {
		await ctx.progress(
			`${label[0]?.toUpperCase()}${label.slice(1)} was read without tool details: the full read did not finish`,
			{ stream: MESSAGES_STREAM },
		);
	}
	if (res.status === 401 || res.status === 403) {
		throw new AuthError(res.status);
	}
	if (res.status === 429) {
		throw new ChatCollectionFailure(
			`Claude conversation read failed with http 429 at ${label}; the next run resumes there.`,
			true,
		);
	}
	if (res.status !== 200) {
		return {
			problem: `http ${res.status}`,
			notFound: res.status === 404,
		};
	}
	return (
		readDetail(res.json, listedModel) ?? {
			problem: "no readable messages",
			notFound: false,
		}
	);
}

/**
 * conversations + messages, each with its own cursor (see ChatCursor). One
 * list read serves both. Conversations are read oldest change first until the
 * run budget is spent (checked between conversations, so each is emitted
 * whole; the first is always read, so a run makes progress), and each
 * stream's cursor moves past a conversation only after it was read. A changed
 * conversation emits only the messages changed after `emitted_through`, so a
 * message keeps the model it was first collected with unless a selection
 * change makes the run reread it. A conversation that cannot be read is
 * passed and remembered (see UnreadConversation).
 */
export async function runConversationStreams(
	ctx: Ctx,
	organizationId: string,
	orgPath: string,
): Promise<void> {
	const plans = [CONVERSATIONS_STREAM, MESSAGES_STREAM]
		.filter((stream) => ctx.requested.has(stream))
		.map((stream) => planStream(ctx, stream, organizationId));
	const conversations = plans.find((p) => p.stream === CONVERSATIONS_STREAM);
	const messages = plans.find((p) => p.stream === MESSAGES_STREAM);
	const saveState = async () => {
		for (const plan of plans) {
			await ctx.emit({
				type: "STATE",
				stream: plan.stream,
				cursor: { ...cursorOf(plan, organizationId) },
			});
		}
	};

	await ctx.progress("Listing conversations", {
		stream: plans[0]?.stream ?? CONVERSATIONS_STREAM,
	});
	let changed: ListedConversation[] = [];
	let batch: ListedConversation[] = [];
	let readCount = 0;
	// Set while this run drains one segment of an over-ceiling list.
	let drain: {
		resume: ListResume;
		participating: Set<string>;
		segmentComplete: boolean;
		segmentNextOffset: number;
		segmentBoundary: ListKey | null;
		segmentStart: number;
		/** Newer-than-`drain_through` conversations read first this run,
		 *  and the head they cover when the head pass was contiguous. */
		headCount: number;
		headThrough: ListKey | null;
	} | null = null;
	// Anchored before the list read: the budget covers the conversation phase.
	const budget = new RunBudget({ maxWallClockMs: maxRunWallClockMs() });
	budget.tripReason();
	const byteLimit = maxRunBytes();
	// Text fields left absent for passing the inline cap, counted for one
	// aggregate disclosure (no ids, no titles).
	const omitted = {
		conversationFields: 0,
		messageText: 0,
	};
	const emitMessages = async (
		plan: StreamPlan,
		conversationId: string,
		detail: ConversationDetail,
		emittedThrough: string | null,
	) => {
		for (const message of detail.messages) {
			if (
				emittedThrough !== null &&
				compareInstants(message.changedAt, emittedThrough) <= 0
			) {
				continue;
			}
			const record = buildMessageRecord(
				message.raw,
				conversationId,
				detail.model,
			);
			if (record && inWindow(plan, record)) {
				omitted.messageText += omissionsOf(record).noBlobStore;
				await ctx.emitRecord(MESSAGES_STREAM, record);
			}
		}
	};
	const emitConversation = async (
		plan: StreamPlan,
		raw: RawConversation,
		messageCount: number | null,
	) => {
		const record = buildConversationRecord(raw, messageCount);
		if (record && inWindow(plan, record)) {
			omitted.conversationFields += omissionsOf(record).exceedsInlineCap;
			await ctx.emitRecord(CONVERSATIONS_STREAM, record);
		}
	};
	const unreadEntry = (plan: StreamPlan, id: string) =>
		plan.unread.find((entry) => entry.id === id);
	const forget = (plan: StreamPlan, id: string) => {
		plan.unread = plan.unread.filter((entry) => entry.id !== id);
	};
	// Last in the list, so a run that tries only some starts with the others.
	const remember = (plan: StreamPlan, item: ListKey, counted = false) => {
		const prior = unreadEntry(plan, item.id);
		forget(plan, item.id);
		plan.unread.push({
			...(prior ?? {
				emitted_through: plan.emittedThrough,
				...(counted ? { counted: true } : {}),
			}),
			update_time: item.update_time,
			id: item.id,
		});
	};
	let resumedDrain = false;
	/** Whether an earlier run can have stored this conversation with its message
	 *  count: it existed at the position that run saved. */
	const mayBeStored = (item: ListedConversation): boolean => {
		if (!conversations) return false;
		const { read_through: read, list_resume: resume } = conversations.before;
		// A drain has not sent what lies after its resume position.
		const drained =
			resume && !(resumedDrain && compareKeys(item, resume.drain_through) <= 0)
				? resume.drain_through
				: null;
		const { created_at: created } = item.raw;
		return [read, drained].some(
			(key) =>
				key !== null &&
				!(isInstant(created) && compareInstants(created, key.update_time) > 0),
		);
	};
	const notFound = new Set<string>();
	let unreadableInARow = 0;
	let anyRead = false;
	/** Whether the next conversation's read may start before this one's ends. */
	let readAhead = true;
	/** The next conversation's full read. Null: it was not made. */
	let ahead: Promise<ApiResult | null> | null = null;
	const startRead = async (index: number, item: ListedConversation) => {
		if (index > 0) await politeDelay(detailDelayMs());
		return readAhead
			? await readFull(ctx.page, `${orgPath}/chat_conversations/${item.id}`)
			: null;
	};
	/**
	 * Read `batch[index]` while the next one is read too, never a third. Each
	 * read starts after the pause that follows the conversation two before it,
	 * so both lanes keep the pace of a single one. Called in batch order, and
	 * only this call's answer is used, so records and positions go out as if
	 * one conversation was read at a time.
	 *
	 * An answer that can mean "too much" (429, 5xx, none) ends reading ahead for
	 * this run. The conversation is read again with nothing else in flight,
	 * and that answer counts: a second 429 ends the run.
	 */
	const readInTurn = async (
		index: number,
		item: ListedConversation,
	): Promise<DetailRead> => {
		const started = ahead ?? (index === 0 ? startRead(index, item) : null);
		const next = batch[index + 1];
		ahead = readAhead && next ? startRead(index + 1, next) : null;
		const full = await started;
		let answer = full ?? undefined;
		if (!full) {
			await politeDelay(detailDelayMs());
		} else if (batch.length > 1 && isRetryableStatus(full.status)) {
			readAhead = false;
			await ahead;
			await politeDelay(
				detailRetryDelayMs() * (full.status === 429 ? RATE_LIMIT_DELAYS : 1),
			);
			// No answer: readConversation goes on to the light rendering.
			if (full.status !== 0) answer = undefined;
		}
		return await readConversation(
			ctx.page,
			`${orgPath}/chat_conversations/${item.id}`,
			answer,
		);
	};
	/** Listed conversations that no run stored yet: their messages failed. */
	const passed: ListedConversation[] = [];
	/** Try conversations that earlier runs passed. */
	const retryUnread = async (plan: StreamPlan) => {
		const tried = new Set(batch.map((item) => item.id));
		const waiting = plan.unread.filter((entry) => !tried.has(entry.id));
		unreadableInARow = 0;
		for (const entry of waiting.slice(0, UNREAD_RETRIES)) {
			if (budget.shouldStop() || unreadableInARow === UNREADABLE_IN_A_ROW) {
				return;
			}
			await politeDelay(detailDelayMs());
			const read = await readMessagesOf(
				ctx,
				orgPath,
				entry.id,
				null,
				"a conversation that an earlier run could not read",
			);
			if ("problem" in read) {
				unreadableInARow += 1;
				if (read.notFound) notFound.add(entry.id);
				remember(plan, entry);
				continue;
			}
			unreadableInARow = 0;
			// Its record has no message count, or an old one. Replace it only
			// with one that has every value the list gave.
			if (
				conversations &&
				["name", "created_at", "updated_at", "is_starred"].every(
					(field) => (read.raw[field] ?? null) !== null,
				) &&
				read.raw.uuid === entry.id &&
				"project_uuid" in read.raw
			) {
				await emitConversation(conversations, read.raw, read.messages.length);
			}
			await emitMessages(plan, entry.id, read, entry.emitted_through);
			forget(plan, entry.id);
			await saveState();
		}
	};
	/** "Not found" is no proof of a deletion; leaving the list is. Asked on
	 *  every run: a conversation that is still listed can be deleted later. */
	const dropDeleted = async (plan: StreamPlan) => {
		const missing = plan.unread.filter((entry) => notFound.has(entry.id));
		if (missing.length === 0) return;
		const oldest = missing.reduce((a, b) => (compareKeys(a, b) < 0 ? a : b));
		const list = await listSegment(ctx, orgPath, oldest.update_time, 0);
		if (!list.complete) return;
		const ids = new Set(list.items.map((item) => item.id));
		plan.unread = plan.unread.filter(
			(entry) => !missing.includes(entry) || ids.has(entry.id),
		);
	};
	try {
		const resumes = plans
			.map((plan) => plan.listResume)
			.filter((resume): resume is ListResume => resume !== null);
		let shared: ListResume | null = resumes[0] ?? null;
		if (
			resumes.length > 1 &&
			JSON.stringify(resumes[0]) !== JSON.stringify(resumes[1])
		) {
			// The streams disagree about the drain: restart it rather than
			// trust either position.
			shared = null;
		}
		const participating = new Set(
			plans
				.filter(
					(plan) =>
						shared !== null &&
						plan.listResume !== null &&
						JSON.stringify(plan.listResume) === JSON.stringify(shared),
				)
				.map((plan) => plan.stream),
		);
		if (shared !== null && shared.offset > 0) {
			// Verify the boundary still sits just before the resume offset.
			// A shifted list is re-aligned by searching nearby pages and
			// rounding down (never up, which could skip conversations); a
			// boundary that is gone restarts the drain from the head.
			const { boundary } = shared;
			const previous = await listPage(
				ctx,
				orgPath,
				shared.offset - LIST_PAGE_SIZE,
			);
			const last = previous.at(-1);
			if (
				!last ||
				last.id !== boundary.id ||
				last.update_time !== boundary.update_time
			) {
				let found = -1;
				for (const offset of [
					Math.max(0, shared.offset - 2 * LIST_PAGE_SIZE),
					shared.offset,
					shared.offset + LIST_PAGE_SIZE,
				]) {
					const page = await listPage(ctx, orgPath, offset);
					const index = page.findIndex((item) => item.id === boundary.id);
					if (index >= 0) {
						found = offset + index;
						break;
					}
				}
				shared =
					found >= 0
						? {
								...shared,
								offset:
									Math.floor((found + 1) / LIST_PAGE_SIZE) * LIST_PAGE_SIZE,
							}
						: null;
			}
		}
		resumedDrain = shared !== null;
		const segmentStart = shared?.offset ?? 0;
		const segment = await listSegment(
			ctx,
			orgPath,
			listFloor(plans),
			segmentStart,
		);
		let drainActive = shared !== null || !segment.complete;
		if (drainActive && shared === null) {
			// A drain starts at offset 0, so this segment's newest
			// conversation is the current head of the whole list.
			const newest = segment.items.reduce<ListedConversation | undefined>(
				(best, item) =>
					best === undefined || compareKeys(item, best) > 0 ? item : best,
				undefined,
			);
			if (!newest) {
				drainActive = false;
			} else {
				const key = { update_time: newest.update_time, id: newest.id };
				shared = {
					offset: 0,
					boundary: key,
					segment_read_through: null,
					drain_through: key,
				};
				for (const plan of plans) participating.add(plan.stream);
			}
		}
		if (drainActive && shared !== null) {
			// A resumed drain (not one starting now, whose segment already
			// is the head) also reads a bounded pass from the head, down
			// to `drain_through`, so new or updated conversations arrive
			// on this run instead of after the history finishes. The
			// historical position above is untouched by this pass.
			let headItems: ListedConversation[] = [];
			let headThrough: ListKey | null = null;
			if (resumedDrain) {
				const head = await listSegment(
					ctx,
					orgPath,
					shared.drain_through.update_time,
					0,
				);
				const newer = head.items.filter(
					(item) => compareKeys(item, shared.drain_through) > 0,
				);
				const contiguous =
					head.complete ||
					head.items.some(
						(item) => compareKeys(item, shared.drain_through) <= 0,
					);
				if (contiguous && newer.length > 0) {
					const newest = newer.reduce((best, item) =>
						compareKeys(item, best) > 0 ? item : best,
					);
					headThrough = {
						update_time: newest.update_time,
						id: newest.id,
					};
				}
				// Newest first, so a per-run cap or budget still reads the
				// newest arrival before the older history.
				headItems = newer
					.filter((item) => plans.some((plan) => needs(plan, item)))
					.sort((a, b) => compareKeys(b, a));
			}
			drain = {
				resume: shared,
				participating,
				segmentComplete: segment.complete,
				segmentNextOffset: segment.nextOffset,
				segmentBoundary: segment.boundary,
				segmentStart,
				headCount: headItems.length,
				headThrough,
			};
			for (const plan of plans) {
				if (participating.has(plan.stream)) {
					plan.listResume = { ...shared };
				}
			}
			const { drain_through, segment_read_through } = shared;
			const historical = segment.items
				.filter(
					(item) =>
						plans.some((plan) => needs(plan, item)) &&
						compareKeys(item, drain_through) <= 0 &&
						(segment_read_through === null ||
							compareKeys(item, segment_read_through) > 0),
				)
				.sort(compareKeys);
			changed = [...headItems, ...historical];
		} else {
			// The whole list fits in one segment again: any stale resume
			// position is cleared and the normal cursors govern.
			for (const plan of plans) plan.listResume = null;
			changed = segment.items
				.filter((item) => plans.some((plan) => needs(plan, item)))
				.sort(compareKeys);
		}
		// A full refresh ignores the cursor, so a cap or budget would re-read
		// the same oldest conversations on every run.
		const bounded = ctx.collectionMode !== "full_refresh";
		batch = bounded ? changed.slice(0, maxConversationsPerRun()) : changed;

		for (const [index, item] of batch.entries()) {
			if (
				bounded &&
				index > 0 &&
				(budget.shouldStop() || (ctx.emittedBytes?.() ?? 0) >= byteLimit)
			) {
				break;
			}
			let detail: ConversationDetail | null = null;
			if (messages) {
				const read = await readMessagesOf(
					ctx,
					orgPath,
					item.id,
					item.raw.model,
					`conversation ${index + 1} of ${batch.length}`,
					() => readInTurn(index, item),
				);
				if ("problem" in read) {
					unreadableInARow += 1;
					const known = unreadEntry(messages, item.id);
					if (
						unreadableInARow === UNREADABLE_IN_A_ROW ||
						(!known && messages.unread.length >= UNREAD_MAX)
					) {
						throw new ChatCollectionFailure(
							`Claude could not give conversation ${index + 1} of ${batch.length} (${read.problem}), after too many others; the next run reads them again.`,
							true,
						);
					}
					if (read.notFound) notFound.add(item.id);
					const counted = known ? known.counted === true : mayBeStored(item);
					if (needs(messages, item)) remember(messages, item, counted);
					if (conversations && needs(conversations, item) && !counted) {
						passed.push(item);
					}
				} else {
					unreadableInARow = 0;
					anyRead = true;
					detail = read;
				}
			}
			if (conversations) {
				// Without its messages a conversation has no message count. While
				// Claude gives nothing at all, keep the stored count instead.
				if (anyRead) {
					for (const { raw } of passed.splice(0)) {
						await emitConversation(conversations, raw, null);
					}
				}
				// `messages` never read this change, so a run that left them out can
				// have sent the record without a count: send it, past it or not.
				const read = messages?.before.read_through ?? null;
				const uncounted =
					detail !== null && (read === null || compareKeys(item, read) > 0);
				if (
					uncounted ||
					((detail || !messages) && needs(conversations, item))
				) {
					await emitConversation(
						conversations,
						item.raw,
						detail ? detail.messages.length : null,
					);
				}
			}
			if (detail && messages) {
				const entry = unreadEntry(messages, item.id);
				if (entry || needs(messages, item)) {
					await emitMessages(
						messages,
						item.id,
						detail,
						entry ? entry.emitted_through : messages.emittedThrough,
					);
				}
				forget(messages, item.id);
			}
			if (drain) {
				// Mid-drain, read_through must not advance: this segment is
				// newer than the unseen older history, so advancing would
				// skip it. Segment progress is checkpointed instead. A
				// head-pass conversation is not segment progress: it must
				// not move the historical position, and `drain_through`
				// moves only once the whole head pass was read (below),
				// so stopping mid-head re-reads it rather than skipping.
				if (compareKeys(item, drain.resume.drain_through) <= 0) {
					drain.resume.segment_read_through = {
						update_time: item.update_time,
						id: item.id,
					};
				}
				for (const plan of plans) {
					if (drain.participating.has(plan.stream)) {
						plan.listResume = { ...drain.resume };
					}
				}
			} else {
				// Every changed conversation up to this one has now been read.
				for (const plan of plans) {
					if (
						plan.readThrough === null ||
						compareKeys(item, plan.readThrough) > 0
					) {
						plan.readThrough = {
							update_time: item.update_time,
							id: item.id,
						};
					}
				}
			}
			readCount = index + 1;
			if (anyRead || !messages) await saveState();
		}
		if (unreadableInARow > 0 && !anyRead) {
			// Nothing shows that Claude can give any conversation now.
			throw new ChatCollectionFailure(
				`Claude could not give any of ${readCount} changed ${readCount === 1 ? "conversation" : "conversations"}; the next run reads them again.`,
				true,
			);
		}
		if (messages && readCount === changed.length) {
			try {
				await retryUnread(messages);
				await dropDeleted(messages);
			} catch (error) {
				// Everything new is read and saved. What earlier runs passed can
				// wait for the next run, also when Claude limits the rate now.
				if (
					!(
						error instanceof ChatCollectionFailure ||
						(error instanceof Error &&
							error.message.startsWith("anthropic_live_list_failed"))
					)
				) {
					throw error;
				}
			}
		}
	} catch (error) {
		if (!(error instanceof ChatCollectionFailure)) throw error;
		for (const plan of plans) {
			await ctx.reportStreamFailure?.(plan.stream, error.message, {
				retryable: error.retryable,
			});
		}
		return;
	} finally {
		// A stopped run starts no read that still waits for its pause.
		readAhead = false;
		for (const [stream, count, reason, what] of [
			[
				CONVERSATIONS_STREAM,
				omitted.conversationFields,
				"exceeds_inline_cap",
				"had a value too large to store; the record was imported without that value",
			],
			[
				MESSAGES_STREAM,
				omitted.messageText,
				"host_blob_store_unavailable",
				"had text too large for this connector to store; the record was imported without the text",
			],
		] as const) {
			if (count === 0) continue;
			connectorDiagnostic("anthropic_live", "items_too_large", {
				stream,
				count,
				reason,
				max_units: INLINE_TEXT_MAX_UNITS,
			});
			await ctx.progress(
				`${count} ${count === 1 ? "item" : "items"} of ${stream} ${what}`,
				{ stream, count },
			);
		}
	}

	if (drain) {
		const { resume, participating } = drain;
		// Head items come first in `changed`, so this many read means the
		// whole contiguous head pass was read and its head is covered.
		const coveredThrough =
			drain.headThrough !== null && readCount >= drain.headCount
				? drain.headThrough
				: resume.drain_through;
		const syncResume = (next: ListResume) => {
			for (const plan of plans) {
				if (participating.has(plan.stream)) plan.listResume = { ...next };
			}
		};
		if (changed.length > readCount) {
			// The detail budget stopped mid-segment: resume this segment,
			// past the last conversation actually read.
			syncResume({
				...resume,
				offset: drain.segmentStart,
				drain_through: coveredThrough,
			});
			for (const plan of plans) {
				await skip(
					ctx,
					plan.stream,
					"anthropic_live_list_deferred",
					`Read ${readCount} of ${changed.length} changed conversations; the rest remain for the next run.`,
					true,
					readCount,
				);
			}
		} else if (!drain.segmentComplete) {
			// This segment is read; more of the list remains beyond it.
			syncResume({
				offset: drain.segmentNextOffset,
				boundary: drain.segmentBoundary ?? resume.boundary,
				segment_read_through: null,
				drain_through: coveredThrough,
			});
			for (const plan of plans) {
				await skip(
					ctx,
					plan.stream,
					"anthropic_live_list_deferred",
					"More of your Claude conversation list remains to be read on later runs.",
					true,
					readCount,
				);
			}
		} else {
			// Drain complete: participating streams advance to the newest
			// head the drain covered. emitted_through never advances here, so
			// messages read during the drain may be emitted again later.
			for (const plan of plans) {
				if (!participating.has(plan.stream)) continue;
				plan.listResume = null;
				if (
					plan.readThrough === null ||
					compareKeys(coveredThrough, plan.readThrough) > 0
				) {
					plan.readThrough = { ...coveredThrough };
				}
			}
		}
	} else if (changed.length > readCount) {
		for (const plan of plans) {
			await skip(
				ctx,
				plan.stream,
				"anthropic_live_backlog_deferred",
				`Read ${readCount} of ${changed.length} changed conversations; the rest remain for the next run.`,
				true,
				readCount,
			);
		}
	} else if (messages) {
		// Every changed conversation was read: no message at or before the
		// newest one read is left unemitted.
		messages.emittedThrough =
			messages.readThrough?.update_time ?? messages.emittedThrough;
	}
	if (messages && messages.unread.length > 0 && readCount === changed.length) {
		// Only progress. For a SKIP_RESULT the server drops the position, and for
		// a DETAIL_COVERAGE with less covered than considered a phone does. Every
		// run would then start again before the conversations it can read.
		const unread = messages.unread.length;
		await ctx.progress(
			`${unread} ${unread === 1 ? "conversation" : "conversations"} could not be read; the next run tries again`,
			{ stream: MESSAGES_STREAM, count: unread },
		);
	}
	await saveState();
}

export async function collectAnthropicLive(ctx: Ctx): Promise<void> {
	const { page, requested } = ctx;
	if (requested.size === 0) return;
	const meter = meterEmits(ctx);
	if (!(await isOnClaude(page))) {
		await page.goto(CLAUDE_HOME_URL, {
			waitUntil: "domcontentloaded",
			timeout: 30_000,
		});
	}
	const orgs = await apiGet(page, "/api/organizations");
	if (orgs.status === 401 || orgs.status === 403) {
		throw new AuthError(orgs.status);
	}
	if (orgs.status !== 200) {
		throw new Error(`anthropic_live_organizations_failed: http ${orgs.status}`);
	}
	const org = selectChatOrganization(
		orgs.json,
		(
			parseCursor(ctx.state[CONVERSATIONS_STREAM]) ??
			parseCursor(ctx.state[MESSAGES_STREAM])
		)?.organization_id,
	);
	if (!org) {
		for (const stream of requested.keys()) {
			await skip(
				ctx,
				stream,
				"no_chat_organization",
				"No Claude organization with chat access was found.",
				false,
			);
		}
		return;
	}
	const orgPath = `/api/organizations/${String(org.uuid)}`;
	if (requested.has(ACCOUNT_PLAN_STREAM)) {
		await runAccountPlanStream(
			meter,
			org,
			Array.isArray(orgs.json) ? orgs.json : [org],
		);
	}
	if (requested.has(USAGE_LIMITS_STREAM)) {
		await runUsageLimitsStream(meter, orgPath);
	}
	if (requested.has(ACCOUNT_PROFILE_STREAM)) {
		await runAccountProfileStream(meter, org);
	}
	// Before conversations: their reading stops at the run's byte budget,
	// which then counts what the projects emitted.
	if (
		requested.has(PROJECTS_STREAM) ||
		requested.has(PROJECT_DOCUMENTS_STREAM)
	) {
		await runProjectStreams(meter, orgPath);
	}
	if (requested.has(CONVERSATIONS_STREAM) || requested.has(MESSAGES_STREAM)) {
		const others = usablePlanOrganizations(
			(orgs.json as unknown[]).filter(isRecord),
		).filter((other) => other.uuid !== org.uuid).length;
		if (others > 0) {
			await ctx.progress(
				`Your Claude account has ${others + 1} workspaces with chats. This sync copies one of them. ${others === 1 ? "The other one is" : `The other ${others} are`} not copied.`,
				{
					stream: requested.has(CONVERSATIONS_STREAM)
						? CONVERSATIONS_STREAM
						: MESSAGES_STREAM,
					count: others,
				},
			);
		}
		await runConversationStreams(meter, String(org.uuid), orgPath);
	}
}

// Guarded so `import "./index.ts"` in tests doesn't spin up the runtime.
if (isMainModule(import.meta.url)) {
	runConnector({
		name: "anthropic_live",
		browser: { profileName: "anthropic_live" },
		validateRecord,
		retryablePattern:
			/ECONN|fetch failed|anthropic_live_(?:list|organizations)_failed: http (?:0|429|5\d\d)/i,
		ensureSession: ensureAnthropicLiveSession,
		probeSession: probeAnthropicLiveSession,
		probeSessionIsAuthoritative: true,
		collect: collectAnthropicLive,
	});
}
