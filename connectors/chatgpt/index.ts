#!/usr/bin/env node

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP ChatGPT Connector (v0.2.0)
 * Change note: conversation detail hydration reads ChatGPT's capped batch
 * endpoint, the only one that returns a conversation's full mapping. A
 * conversation a lane batch does not return is requested in a batch of its
 * own; `GET /conversation/{id}` is read only for its status, because it leaves
 * out hidden nodes.
 *
 * Uses an isolated Patchright profile under the deployment-owned profile root
 * (host default `~/.pdpp/profiles/chatgpt/`) via `acquireIsolatedBrowser`. Initial credentialing happens through the
 * connector's auto-login flow (`src/auto-login/chatgpt.ts`), which drives
 * login + 2FA via `INTERACTION kind=credentials`/`kind=otp` from a normal
 * connector run. All subsequent fetches happen via page.evaluate(fetch)
 * inside the browser context to preserve Cloudflare TLS fingerprint.
 *
 * Extracts bearer token from #client-bootstrap, device ID from oai-did
 * cookie. Walks conversation tree from root → current_node for each
 * conversation. Incremental via update_time cursor.
 */

import { isMainModule } from "@pdpp/connector-protocol";
import {
	RetryExhaustedError,
	retryAfterMsFromHeaders,
	retryHttp,
	TerminalHttpStatusError,
} from "@pdpp/connector-protocol/http-retry";
import type { Page } from "playwright";
import {
	type AdaptiveLane,
	AdaptiveLaneCancelledError,
	type AdaptiveLaneEvent,
	type AdaptiveLaneRunContext,
	createAdaptiveLane,
} from "../../packages/polyfill-connectors/src/adaptive-lane.ts";
import {
	checkSessionWithRetry,
	ensureChatGptSession,
} from "../../packages/polyfill-connectors/src/auto-login/chatgpt.ts";
import {
	type BrowserCollectContext,
	buildDetailCoverageMessage,
	buildDetailGap,
	buildFullScanCoverageMessage,
	type CollectContext,
	type CollectionRateProgress,
	type DetailCoverageMessage,
	type DetailGapMessage,
	type EmittedMessage,
	type NormalizeTerminalError,
	nowIso,
	type ProviderBudgetProgress,
	type RecordData,
	runConnector,
	type ValidateRecord,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { openFingerprintCursor } from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import type { CaptureSession } from "../../packages/polyfill-connectors/src/fixture-capture.ts";
import { moreToCome } from "../../packages/polyfill-connectors/src/more-to-come.ts";
import {
	keepsPlaceOfStoppedRun,
} from "../../packages/polyfill-connectors/src/place-of-stopped-run.ts";
import { plainStops } from "../../packages/polyfill-connectors/src/plain-stop.ts";
import {
	type ProviderBudgetCircuitTransition,
	ProviderBudgetController,
	type ProviderBudgetGate,
	retryBudgetCapacityFromRequestCap,
} from "../../packages/polyfill-connectors/src/provider-budget.ts";
import { createRepairBudget } from "../../packages/polyfill-connectors/src/repair-budget.ts";
import { RunBudget } from "../../packages/polyfill-connectors/src/run-budget.ts";
import { startRunWallClockBudget } from "../../packages/polyfill-connectors/src/run-wall-clock-budget.ts";
import {
	planRead,
	type ReadSince,
} from "../../packages/polyfill-connectors/src/start-date.ts";
import { isOutsideTimeRange } from "../../packages/polyfill-connectors/src/time-range.ts";
import {
	advanceDetailProgress,
	CONVERSATION_BACKFILL_PER_RUN,
	countRowsRead,
	type DetailProgress,
	detailListCursor,
	encodeDetailProgress,
	planDetailReads,
	readDetailProgress,
} from "./conversation-detail-progress.ts";
import { drainDetailWindows } from "./detail-lane-drain.ts";
import {
	DetailNotFoundTracker,
	type NotFoundTable,
} from "./detail-not-found.ts";
import {
	blobSpoolDir,
	type MessageBlobRef,
	measureMessageBlob,
	spoolMessageBlob,
} from "./message-blob.ts";
import {
	buildAccountPlanRecords,
	buildConversationRecord,
	buildCustomInstructionsRecord,
	buildGizmoRecord,
	buildMemoryRecord,
	buildSharedConversationRecord,
	type ConversationDetail,
	extractMessageWithBlob,
	extractRawMessageText,
	flattenTreeCurrentBranch,
	maxUpdateTimeIso,
	messageRecordId,
	minUpdateTimeIso,
	reconcileEmittedBranchMessages,
	toMessageRecord,
	tsToIso,
} from "./parsers.ts";
import { validateRecord as validateRecordRaw } from "./schemas.ts";
import {
	isSourceUnrepresentable,
	SOURCE_UNREPRESENTABLE_OUTCOME,
	type SourceUnrepresentableOutcome,
} from "./source-unrepresentable.ts";
import type {
	ChatGptApi,
	ChatGptAuth,
	ChatGptFetchResult,
	ChatGptJson,
	ChatGptNode,
	ChatGptUsageProjection,
	ConversationListItem,
	RawAccountsCheckBody,
	RawCustomInstructionsBody,
	RawMemoryEntry,
	RawSharedConversation,
} from "./types.ts";
import {
	chatGptUsageFetchInBrowser,
	usageCaptureBody,
	usageCaptureRoute,
} from "./usage.ts";
import { runUsageStreams, type UsageStreamHooks } from "./usage-stream.ts";

// schemas.js is a plain-JS Zod validator; cast at the boundary to the
// runtime's ValidateRecord contract. The JS module's safeParse already
// returns { ok, data, issues } in the shape the runtime expects.
const validateRecord = validateRecordRaw as ValidateRecord;

const CHATGPT_TERMINAL_DIAGNOSTIC_MAX = 240;
// The trailing boundary is `(?:$|[^A-Za-z0-9])`, not `\b`. The leading class
// already treats `_` as a separator, but `\b` does not close inside an
// identifier — `_` is a word character — so `chatgpt_credentials_missing`
// entered at the `_` before `credentials` and then failed to terminate before
// the `_` after it. The ONE error shape this connector actually throws for a
// missing credential therefore fell through to the generic branch and was
// labelled `retry_on_connector_upgrade`, telling the owner to await a code
// release for something only re-entering a credential can fix.
//
// `session_failed` is deliberately NOT an auth token. The runtime prefixes
// EVERY sign-in failure with `chatgpt_session_failed:` (session-establish.ts),
// so matching it turned a hidden email input, a fill timeout, or an
// unexpected login page into `refresh_credentials` (2026-10-02). The inner
// cause decides: an explicit 401/403, a missing credential, or a session the
// owner must renew.
const CHATGPT_AUTH_FAILURE_RE =
	/(?:^|[^A-Za-z0-9])(?:401|403|auth_missing|session_required|unauthorized|forbidden|credentials|CHATGPT_USERNAME\/PASSWORD not set)(?:$|[^A-Za-z0-9])/iu;
const CHATGPT_MANUAL_ACTION_RE =
	/(?:^|[^A-Za-z0-9_])(?:chatgpt_login_unexpected_ui|chatgpt_login_no_password_field|chatgpt_login_post_submit_failed|cloudflare|challenge|captcha|manual_action|2fa|verification code)(?:$|[^A-Za-z0-9_])/iu;
const CHATGPT_SENSITIVE_DIAGNOSTIC_FIELD_RE =
	/(\b(?:conversation[_-]?id|request[_-]?id|message[_-]?id|user[_-]?id|share[_-]?id|gizmo[_-]?id|id|cursor|query)\b\s*[:=]\s*)["']?[^,;\s}"')]+/giu;

function scrubChatGptTerminalDiagnostic(message: string): string {
	return message
		.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/giu, "[redacted-email]")
		.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/giu, "Bearer [redacted]")
		.replace(
			/access[_-]?token["']?\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]+/giu,
			"access_token=[redacted]",
		)
		.replace(/https?:\/\/\S+/giu, "[redacted-url]")
		.replace(CHATGPT_SENSITIVE_DIAGNOSTIC_FIELD_RE, "$1[redacted]")
		.replace(
			/([?&](?:conversation[_-]?id|request[_-]?id|message[_-]?id|user[_-]?id|share[_-]?id|gizmo[_-]?id|id|cursor|query)=)[^&\s)"'<>]*/giu,
			"$1[redacted]",
		)
		.replace(
			/\/(?:api\/|backend-api\/|(?:conversation|conversations|memories|gizmos|user_system_messages|custom_instructions|shared_conversations|accounts|settings|cdn-cgi|me|tasks)(?:[/?]|$))[^\s)"'<>]*/giu,
			"[redacted-path]",
		)
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, CHATGPT_TERMINAL_DIAGNOSTIC_MAX);
}

/**
 * A stopped ChatGPT sync gives DataConnect a reason it knows (a recovery hint)
 * and one plain sentence. The thrown text, scrubbed, goes to the run log.
 * Auth and login challenges are durable owner actions; a failure no rule
 * names keeps its retry claim.
 */
export const normalizeChatGptTerminalError: NormalizeTerminalError = plainStops(
	"chatgpt",
	[
		{
			code: "credential_rejected",
			hint: "refresh_credentials",
			match: /chatgpt_stored_credential_rejected/u,
			retryable: false,
			sentence: "ChatGPT did not accept the saved sign-in, so sign in again.",
		},
		{
			hint: "retry_by_runtime",
			match: /chatgpt_unreachable/u,
			sentence: "ChatGPT could not be reached, and it will be tried again.",
		},
		{
			hint: "refresh_credentials",
			match: CHATGPT_AUTH_FAILURE_RE,
			retryable: false,
			sentence: "Sign in to ChatGPT again.",
		},
		{
			hint: "manual_action_required",
			match: CHATGPT_MANUAL_ACTION_RE,
			retryable: false,
			sentence: "Finish the ChatGPT check in the secure browser.",
		},
		{
			hint: "retry_by_runtime",
			match: /[\s\S]*/u,
			sentence:
				"ChatGPT could not finish this sync, and it will be tried again.",
			whenRetryable: true,
		},
		{
			hint: "retry_on_connector_upgrade",
			match: /[\s\S]*/u,
			sentence: "ChatGPT could not finish this sync.",
			whenRetryable: false,
		},
	],
	{ scrub: scrubChatGptTerminalDiagnostic },
);

// ─── Browser auth ───────────────────────────────────────────────────────

const CHATGPT_AUTH_EXTRACTION_EXPRESSION = `
(async () => {
  const asRecord = (value) => (value && typeof value === "object" ? value : {});
  const pickAccessToken = (value) => {
    const record = asRecord(value);
    const session = asRecord(record.session);
    const candidate = [record.accessToken, record.access_token, session.accessToken, session.access_token].find(
      (item) => typeof item === "string" && item.length > 0
    );
    return candidate || null;
  };

  const readSessionEndpointToken = async () => {
    const res = await fetch("/api/auth/session", {
      cache: "no-store",
      credentials: "include",
    });
    return res.ok ? pickAccessToken(await res.json()) : null;
  };
  const readBootstrapToken = () => {
    const el = document.getElementById("client-bootstrap");
    if (!el) {
      return null;
    }
    try {
      return pickAccessToken(JSON.parse(el.textContent || "{}"));
    } catch {
      return null;
    }
  };
  const readNextDataToken = () => {
    const nextDataText = document.getElementById("__NEXT_DATA__")?.textContent;
    if (!nextDataText) {
      return null;
    }
    const nextData = asRecord(JSON.parse(nextDataText));
    const props = asRecord(nextData.props);
    const pageProps = asRecord(props.pageProps);
    return pickAccessToken(pageProps.session);
  };
  const readDeviceId = () => {
    const match = (document.cookie || "").match(/oai-did=([^;]+)/);
    return match?.[1] ? decodeURIComponent(match[1]) : null;
  };

  const accessToken =
    (await readSessionEndpointToken().catch(() => null)) ?? readBootstrapToken() ?? readNextDataToken();
  const deviceId = readDeviceId();
  return { accessToken, deviceId };
})()
`;

async function getAuthFromPage(page: Page): Promise<ChatGptAuth> {
	const currentUrl = await page
		.evaluate(() => window.location.href)
		.catch((): null => null);
	let alreadyOnChatGpt = false;
	try {
		alreadyOnChatGpt =
			typeof currentUrl === "string" &&
			new URL(currentUrl).origin === "https://chatgpt.com";
	} catch {
		// Unknown or non-HTTP locations must navigate before reading ChatGPT auth.
	}
	if (!alreadyOnChatGpt) {
		await page.goto("https://chatgpt.com/", {
			waitUntil: "domcontentloaded",
			timeout: 30_000,
		});
	}
	// Wait for client bootstrap to appear
	await page
		.waitForFunction(
			() => {
				const el = document.getElementById("client-bootstrap");
				return el?.textContent && el.textContent.length > 10;
			},
			null,
			{ timeout: 20_000 },
		)
		.catch((): undefined => undefined);

	const auth = (await page.evaluate(
		CHATGPT_AUTH_EXTRACTION_EXPRESSION,
	)) as ChatGptAuth;

	return auth;
}

/**
 * Build a ChatGPT API client bound to this run's page + capture session.
 *
 * The client closes over page + capture so call sites read like plain HTTP:
 *     const res = await api.fetch('/conversations?offset=0');
 *
 * Auth is cached inside the closure — no module-level mutable state. Every
 * successful response is auto-captured when PDPP_CAPTURE_FIXTURES=1.
 *
 * Retry policy:
 *   - Retryable: 429, 408, 5xx, browser-level network errors
 *   - Terminal: 401/403 (auth dead)
 *   - Non-retryable 4xx return to stream code for SKIP_RESULT handling
 *   - Caller decides what to do with a successful response body
 */
const CHATGPT_RATE_LIMIT_MAX_ATTEMPTS = 12;
const CHATGPT_RATE_LIMIT_BASE_DELAY_MS = 2000;
const CHATGPT_RATE_LIMIT_MAX_DELAY_MS = 15 * 60_000;
const CHATGPT_RATE_LIMIT_MAX_RETRY_AFTER_MS = 15 * 60_000;
const CHATGPT_LONG_SLEEP_PROGRESS_THRESHOLD_MS = 5000;
const CHATGPT_CONVERSATION_BATCH_MAX_IDS = 10;
const CHATGPT_BATCH_INITIAL_PARALLELISM = 2;
// Batch requests in flight at most. The reference connector measured no
// throttling up to three in a short burst and runs four.
const CHATGPT_BATCH_MAX_PARALLELISM = 4;
const CHATGPT_BATCH_MAX_PARALLELISM_ENV = "PDPP_CHATGPT_BATCH_MAX_PARALLELISM";
const CHATGPT_BATCH_MAX_PARALLELISM_CEILING = 8;
// Clean requests needed to add one more in flight: two full rounds at the
// current width, as in the reference connector's two clean waves.
const CHATGPT_BATCH_CLEAN_WAVES_TO_RAMP = 2;
// Consecutive failed batch requests before the rest of the pass uses single
// fetches. One failure only falls back for that request's conversations.
const CHATGPT_BATCH_FAILURES_TO_DISABLE = 3;
const CHATGPT_DETAIL_PROGRESS_EVERY = 25;
// Source-pressure fast-open. The live A/B probe (2026-06-02) showed ChatGPT's
// private detail endpoint returns BARE 429s — no `Retry-After` — and that the
// throttle is per-account, recovering over minutes, not per-conversation. A
// bare 429 is therefore a signal about the whole account/source bucket, not the
// one conversation in hand. Retrying the same conversation up to the full
// `CHATGPT_RATE_LIMIT_MAX_ATTEMPTS` budget would spend ~23–70 min of jittered
// exponential backoff hammering an already-hot account before the connector's
// upstream-pressure circuit opens and defers the rest as DETAIL_GAP.
//
// So a bare 429 (429 WITHOUT `Retry-After`) exhausts retryHttp after only
// `CHATGPT_BARE_429_FAST_OPEN_ATTEMPTS` attempts. That throws the same
// `RetryExhaustedError` the full budget would, opening the existing
// observed-pressure circuit fast: the rest of the tranche is deferred to
// resumable DETAIL_GAP records instead of grinding the hot bucket.
//
// A 429 that DOES carry `Retry-After`, plus 408/5xx, keep the full budget:
// those are bounded transient waits we should respect, not blind hammering.
const CHATGPT_BARE_429_FAST_OPEN_ATTEMPTS = 3;

// ─── Cumulative 429-density wait-resume (bounded-fallback defer) ──────────
//
// The existing upstream-pressure circuit (observedRecoverablePressure) only
// opens when a SINGLE conversation exhausts its retry budget (a thrown
// ChatGptRecoverableRetryExhaustedError). That catches the hard-throttled
// case, but NOT the slow-bleed case the 2026-06-02 429-efficiency audit
// measured: an account that serves a 429, honors a Retry-After, then SUCCEEDS
// — over and over. Each conversation "succeeds", so nothing ever throws, yet
// the run pays ~30–50s of served backoff per conversation and can grind for
// hours against a pressured account before finishing (or before a later
// conversation finally exhausts).
//
// This density stop counts served 429s ACROSS the run (each one already
// surfaces to the detail lane as a `rate_limited` cooldown event). The count is
// a SIGNAL that the account is hot — NOT a terminator. SLVP-ideal control-system
// verdict (docs/research/slvp-ideal-control-system-verdict-2026-06-11.md): the
// correct RESPONSE to source heat is to WAIT OUT the account's minutes-long
// cool-down IN-RUN and CONTINUE draining — the throttle is per-account and
// recovers in minutes while still serving, so stopping is "unnecessary lag." So
// once the cumulative count crosses the threshold the lane sleeps one bounded
// cool-down, RESETS this accumulator (the wait discharged the hot bucket), and
// resumes the SAME conversation, as long as the run has time. Lose-nothing is preserved exactly: nothing is
// gapped at the wait; anything still unfetched at a GENUINE run end (work-drained
// / run-budget / abort) is durably gapped by the existing tail paths.
//
// BOUNDED FALLBACK (the lose-nothing guard against a hostile account): the number
// of cool-down waits in a run is capped by CHATGPT_CIRCUIT_WAIT_OUT_MAX_CYCLES,
// and each wait is bounded by the remaining run budget. Past that cap — or with
// no run budget left — the lane falls back to the OLD behavior: it opens the
// SAME defer circuit the exhaustion path uses and emits the remaining tail as
// resumable DETAIL_GAP records (reason "upstream_pressure"), so a persistently-hot
// account converges to a bounded, lossless stop rather than spinning forever.
//
// Default 8: at the measured ~30–50s per served 429 that is ~4–7 min of
// cumulative honored backoff between waits — enough that the threshold reflects a
// genuinely hot account, far short of the multi-hour grind. Owner-tunable via
// env; set to 0 (or any value < 1) to disable the density stop entirely and fall
// back to exhaustion-only behavior.
const CHATGPT_RATE_LIMIT_DENSITY_STOP_DEFAULT = 8;
const CHATGPT_RATE_LIMIT_DENSITY_STOP_ENV =
	"PDPP_CHATGPT_DETAIL_RATE_LIMIT_STOP_AFTER";

/**
 * Resolve the cumulative served-429 count at which the detail lane treats the
 * account as hot and WAITS OUT a bounded cool-down before resuming (deferring the
 * tail as upstream_pressure DETAIL_GAP records only on the bounded-wait fallback).
 * Unset/invalid → the conservative default. An explicit value < 1 disables the
 * density stop (returns Infinity), preserving exhaustion-only behavior.
 */
export function resolveChatGptRateLimitDensityStop(
	env: NodeJS.ProcessEnv = process.env,
): number {
	const trimmed = env[CHATGPT_RATE_LIMIT_DENSITY_STOP_ENV]?.trim();
	if (trimmed === undefined || trimmed === "") {
		return CHATGPT_RATE_LIMIT_DENSITY_STOP_DEFAULT;
	}
	const parsed = Number(trimmed);
	if (!Number.isInteger(parsed)) {
		return CHATGPT_RATE_LIMIT_DENSITY_STOP_DEFAULT;
	}
	// An explicit non-positive value is the documented disable escape hatch.
	return parsed < 1 ? Number.POSITIVE_INFINITY : parsed;
}

/**
 * Tiny run-scoped accumulator for served 429s. Pure and lane-agnostic so the
 * stop decision is unit-testable without standing up the adaptive lane: feed it
 * the lane's `rate_limited` cooldown events, ask `shouldStop()` before each
 * launch. `threshold` of Infinity (the disable sentinel) never trips.
 *
 * `initialCount` seeds the accumulator with served 429s the run already absorbed
 * BEFORE the detail lane started — list pagination and the other streams run
 * their fetches OUTSIDE any adaptive lane, so their served 429s never reach the
 * lane's cooldown event. Carrying that pre-detail pressure into the tracker lets
 * the detail phase wait out the account's cool-down sooner on an account the run
 * has already shown to be hot, instead of resetting to zero and grinding up to
 * `threshold` more served 429s before the first wait. Strictly safer: a higher
 * starting count can only ever make the lane pause-to-cool sooner, never launch
 * more requests into a hot account.
 */
export class ChatGptRateLimitDensityTracker {
	private rateLimitedCount: number;
	readonly threshold: number;

	constructor(threshold: number, initialCount = 0) {
		this.threshold = threshold;
		this.rateLimitedCount = Math.max(0, Math.trunc(initialCount));
	}

	/** Record one served 429 (a `rate_limited` cooldown reported by the lane). */
	recordRateLimited(): void {
		this.rateLimitedCount += 1;
	}

	get count(): number {
		return this.rateLimitedCount;
	}

	/** True once cumulative served 429s have reached the stop threshold. */
	shouldStop(): boolean {
		return this.rateLimitedCount >= this.threshold;
	}

	/**
	 * Discharge the accumulator after the lane has WAITED OUT the account's
	 * cool-down in-run (SLVP-ideal density wait-resume). The wait paid down the
	 * hot bucket, so the lane re-earns its way to the next stop from zero — exactly
	 * as a fresh run would. Does NOT change the threshold.
	 */
	resetAfterWaitOut(): void {
		this.rateLimitedCount = 0;
	}
}

// ─── Bounded-run budget (provider requests / wall-clock per run) ───────────
//
// DEFAULT BEHAVIOR: BOTH CAPS ARE OFF. When neither env var is set (the normal
// case), both `maxDetailFetchesPerRun` and `maxRunWallClockMs` resolve to
// `Infinity`. A run terminates on genuine work-drained (all gaps + forward-walk
// exhausted) or on real source pressure (density stop). These caps are NOT
// safety invariants and NOT the default throttle. The single authored safety
// number is the rate ceiling (PDPP_CHATGPT_PACING_MIN_INTERVAL_MS, L320–327).
//
// When an owner opts in (sets either env var to a positive finite value), this
// budget bounds that run by SIZE and/or TIME, independent of source pressure.
// In this lane one admitted conversation-detail hydration maps to one provider
// request budget unit. When the run has admitted `maxDetailFetchesPerRun`
// conversation-detail requests, or has spent `maxRunWallClockMs` of wall-clock
// in the detail phase, it stops launching new detail fetches and defers the
// remaining tail as resumable DETAIL_GAP records — the SAME deferral the
// density stop and the per-conversation exhaustion path use, so a later run
// recovers the gaps first and walks forward. Strictly safer than today: it can
// only ever make a run stop EARLIER, never fetch more. A run that stops due to
// these opt-in caps does NOT affect 100% convergence — the gap substrate and
// scheduler cadence drain the backlog over compounding runs regardless.
//
// Crucially this is NOT a source-pressure signal — the account did not throttle
// us, the run chose to stop. So the deferred gaps carry reason
// `retry_exhausted` (resumable, does NOT arm the cross-run source-pressure
// cooldown governor) with a distinct `run_cap_deferred` error class, rather
// than `upstream_pressure` (which would falsely tell the governor the source is
// hot). The records already collected stay valid and the cursor still commits
// the hydrated prefix.
//
// ChatGPT ships an adaptive provider-control profile by default: conservative
// cold-start pacing, AIMD speed-up on clean success, retry-budget protection,
// and source-pressure deferral on real throttling. The size cap is an explicit
// OPT-IN owner/system envelope (default Infinity = off). The time cap is the
// shared 18 minutes of `startRunWallClockBudget`, because positions are saved
// only when a run ends: a run that is cut short loses them. See
// `openChatGptRunBudget`.
const CHATGPT_MAX_DETAIL_FETCHES_PER_RUN_ENV =
	"PDPP_CHATGPT_MAX_DETAIL_FETCHES_PER_RUN";
const CHATGPT_MAX_RUN_WALL_CLOCK_MS_ENV = "PDPP_CHATGPT_MAX_RUN_WALL_CLOCK_MS";
const CHATGPT_MAX_TAIL_DEFERRAL_GAPS_PER_RUN_ENV =
	"PDPP_CHATGPT_MAX_TAIL_DEFERRAL_GAPS_PER_RUN";
// When only a fetch/wall-clock cap is set (no explicit tail bound), derive a
// sane finite chunk so an owner who opts into a run cap also gets a bounded
// tail materialization. `max(fetchCap, 50)` keeps a small fetch cap from
// shrinking the per-run drain rate below a useful floor.
const CHATGPT_DERIVED_TAIL_DEFERRAL_GAPS_FLOOR = 50;
const CHATGPT_PACING_INITIAL_INTERVAL_MS_ENV =
	"PDPP_CHATGPT_PACING_INITIAL_INTERVAL_MS";
const CHATGPT_PACING_MIN_INTERVAL_MS_ENV =
	"PDPP_CHATGPT_PACING_MIN_INTERVAL_MS";
const CHATGPT_PACING_BURST_TOLERANCE_MS_ENV =
	"PDPP_CHATGPT_PACING_BURST_TOLERANCE_MS";
const CHATGPT_PACING_RECOVERY_GAIN_ENV = "PDPP_CHATGPT_PACING_RECOVERY_GAIN";
const CHATGPT_PACING_MAX_INTERVAL_MS_ENV =
	"PDPP_CHATGPT_PACING_MAX_INTERVAL_MS";
const CHATGPT_RETRY_BUDGET_CAPACITY_ENV = "PDPP_CHATGPT_RETRY_BUDGET_CAPACITY";
const CHATGPT_RETRY_BUDGET_INITIAL_TOKENS_ENV =
	"PDPP_CHATGPT_RETRY_BUDGET_INITIAL_TOKENS";
const CHATGPT_CIRCUIT_BREAKER_ENV = "PDPP_CHATGPT_CIRCUIT_BREAKER";
// Cold-start DISCOVERY seed (ms), used ONLY when no fresh learned interval is
// restored from durable state (see warm-start below). It is a one-time entry to
// the AIMD ramp, NOT a hand-authored operating point: warm-start persists the
// learned interval across runs so the descent compounds. Lowered from the legacy
// 2500ms so a genuine cold start is "safe but not glacial" (the SLVP ideal) while
// staying well above the ceiling. The circuit breaker + density stop + DETAIL_GAP
// deferral absorb any cold-start pressure exactly as before.
const CHATGPT_DEFAULT_PACING_INITIAL_INTERVAL_MS = 1000;
// THE ONE OWNER NUMBER: the rate ceiling. The fastest inter-request interval
// (= maximum sustained rate) the additive-increase loop may ever reach — the
// operator's risk tolerance, set below the provider's estimated behavioral
// flagging threshold. It cannot be discovered by probing without risking the
// account, so it is the single fixed prior the controller never crosses. Tune via
// PDPP_CHATGPT_PACING_MIN_INTERVAL_MS. Every other pacing constant is a derived
// horizon or an AIMD shape; this is the only behavioral safety number.
const CHATGPT_DEFAULT_PACING_MIN_INTERVAL_MS = 250;
// Hard ceiling on how far plain throttle can push the inter-request interval.
// Bounds the blast radius of a burst of 429s to ~30s max, keeping recovery
// time bounded (from 30s back to operating point) without crossing the safety
// ceiling (minIntervalMs). Tune via PDPP_CHATGPT_PACING_MAX_INTERVAL_MS.
const CHATGPT_DEFAULT_PACING_MAX_INTERVAL_MS = 30_000;
// Retry-budget defaults (adaptive give-up for the three wait-out regimes).
// capacity=100  — how much a healthy account can bank. A run that keeps
//                 succeeding refills toward 100 and is never artificially
//                 limited: 5 successes earn back 1 token (refillPerSuccess=0.2),
//                 so 500 successes bank the full ceiling. A healthy, busy account
//                 effectively drains forever.
// initialTokens=8 — how many wait-outs a COLD/DEAD account gets before depletion.
//                  Matches the old fixed densityWaitCycles=8 dead-account ceiling
//                  exactly: a dead account never succeeds, never refills, depletes
//                  from 8, and gives up gracefully (the lose-nothing durable defer).
// refillPerSuccess=0.2 — Finagle-validated ratio: 5 successes repair 1 retry.
// Override via PDPP_CHATGPT_RETRY_BUDGET_CAPACITY / PDPP_CHATGPT_RETRY_BUDGET_INITIAL_TOKENS.
const CHATGPT_DEFAULT_RETRY_BUDGET_CAPACITY = 100;
const CHATGPT_DEFAULT_RETRY_BUDGET_INITIAL_TOKENS = 8;
const CHATGPT_DEFAULT_CIRCUIT_BREAKER_RESET_TIMEOUT_MS = 5 * 60_000;
// Forward-progress guard for the wait-out-circuit loop. A `circuit_open` gate is
// a TRANSIENT back-off, not budget exhaustion: the lane waits out the circuit's
// cool-down (bounded by the remaining run budget) and re-admits rather than
// deferring all remaining work and quitting (the live `run_1781150455121` 136s
// early-exit defect). This caps how many consecutive cool-down waits a single
// admit may pay before it gives up and defers the tail — so a circuit that keeps
// re-opening (the provider is genuinely hostile, not transiently busy) still
// converges to a durable defer instead of looping forever within budget. The
// real budget (wall-clock / detail-fetch) is the primary stop; this is the
// belt-and-braces ceiling on a pathological re-open storm. With the 5-min
// default reset, 8 cool-downs is ~40 min of waiting — far beyond any normal run
// envelope, so a budgeted run hits its wall-clock cap first and this guard never
// fires; it exists only to bound an uncapped (Infinity wall-clock) run.
//
// No-forward-progress pathology verdict: this guard is SUFFICIENT. A
// slow-but-successful crawl (every request succeeds, but slowly) never trips
// the circuit and is bounded by the scheduler cadence — each run commits its
// hydrated prefix before the next dispatch arrives, so nothing is lost and the
// wall-clock cap is never the load-bearing stop for a genuinely progressing
// run. The pathological case (circuit keeps re-opening = hostile provider, not
// merely slow) is exactly what this constant bounds.
const CHATGPT_CIRCUIT_WAIT_OUT_MAX_CYCLES = 8;
// Floor for a single cool-down wait. The circuit reports its exact remaining
// cool-down; this guarantees each wait cycle yields to the event loop and makes
// forward progress even when the reported cool-down has already elapsed to ~0
// (the next probe half-opens the circuit), so the wait loop can never spin.
const CHATGPT_CIRCUIT_WAIT_OUT_MIN_TICK_MS = 50;

/**
 * Resolve the maximum conversation-detail provider requests a single run may
 * admit before deferring the remaining tail as resumable DETAIL_GAP records.
 *
 * **Default: `Infinity` (off).** Unset or any value < 1 returns Infinity — the
 * cap is inactive and the run terminates on work-drained or source pressure.
 * This is an OPT-IN unattended-scheduling envelope, NOT a safety invariant.
 * The single authored safety number is the rate ceiling
 * (PDPP_CHATGPT_PACING_MIN_INTERVAL_MS). A positive integer opts into this
 * envelope. The env var keeps its legacy detail-fetch name because this lane
 * has a one-detail-fetch-to-one-provider-request mapping.
 */
export function resolveChatGptMaxDetailFetchesPerRun(
	env: NodeJS.ProcessEnv = process.env,
): number {
	const trimmed = env[CHATGPT_MAX_DETAIL_FETCHES_PER_RUN_ENV]?.trim();
	if (trimmed === undefined || trimmed === "") {
		return Number.POSITIVE_INFINITY;
	}
	const parsed = Number(trimmed);
	if (!Number.isInteger(parsed) || parsed < 1) {
		return Number.POSITIVE_INFINITY;
	}
	return parsed;
}

/**
 * Resolve the maximum wall-clock (ms) the conversation-detail phase may spend
 * before deferring the remaining tail as resumable DETAIL_GAP records.
 *
 * Unset or any value <= 0 returns Infinity. `openChatGptRunBudget` puts the
 * shared 18 minutes in place of an unset value; a value <= 0 turns the limit
 * off. The single authored safety number is the rate ceiling
 * (PDPP_CHATGPT_PACING_MIN_INTERVAL_MS). The budget spans the gap-recovery pass and the forward-walk pass
 * of a single run.
 */
export function resolveChatGptMaxRunWallClockMs(
	env: NodeJS.ProcessEnv = process.env,
): number {
	const trimmed = env[CHATGPT_MAX_RUN_WALL_CLOCK_MS_ENV]?.trim();
	if (trimmed === undefined || trimmed === "") {
		return Number.POSITIVE_INFINITY;
	}
	const parsed = Number(trimmed);
	if (!Number.isFinite(parsed) || parsed <= 0) {
		return Number.POSITIVE_INFINITY;
	}
	return Math.floor(parsed);
}

/**
 * The time and size limit of one run. Without a setting of its own it is the
 * limit that the other long imports share, counted from the start of the run.
 *
 * The chats a stopped run leaves are DETAIL_GAPs. A host that has not said that
 * it stores them starts the next run at the newest chat again and would never
 * get past the same part, so there the run goes on to the end.
 */
export function openChatGptRunBudget(
	host: Pick<CollectContext, "dropsPlaceBesideNotice">,
	env: NodeJS.ProcessEnv = process.env,
	wallClock: RunBudget = startRunWallClockBudget(),
): ChatGptRunBudget {
	const isSet = Boolean(env[CHATGPT_MAX_RUN_WALL_CLOCK_MS_ENV]?.trim());
	return new ChatGptRunBudget({
		maxFetches: resolveChatGptMaxDetailFetchesPerRun(env),
		...(isSet || !keepsPlaceOfStoppedRun(host)
			? { maxWallClockMs: resolveChatGptMaxRunWallClockMs(env) }
			: { wallClock }),
	});
}

/**
 * Resolve the maximum number of per-key `DETAIL_GAP` rows a single run may write
 * for the cap-tail deferral before folding the remaining older tail into ONE
 * durable backlog gap (carrying a content-derived `before_update_time`
 * watermark the next run re-lists from). This bounds the *foreground burn* of a
 * cap trip: a huge cold account no longer spends a long run writing thousands of
 * gap rows after it has already stopped fetching details.
 *
 * Resolution:
 * - explicit `PDPP_CHATGPT_MAX_TAIL_DEFERRAL_GAPS_PER_RUN` (positive integer) wins;
 * - unset but a fetch cap is configured → derived `max(fetchCap, 50)` so an owner
 *   who set only a fetch cap still gets a bounded tail;
 * - otherwise (no fetch cap either) → `Infinity`: today's per-key behavior is
 *   byte-for-byte preserved. The bound is never used for a wall-clock cap.
 * A time cap always writes one gap per chat. The date-based search backlog
 * cannot recover a chat shown only in the main list or without a date.
 */
export function resolveChatGptMaxTailDeferralGapsPerRun(
	env: NodeJS.ProcessEnv = process.env,
): number {
	const trimmed = env[CHATGPT_MAX_TAIL_DEFERRAL_GAPS_PER_RUN_ENV]?.trim();
	if (trimmed !== undefined && trimmed !== "") {
		const parsed = Number(trimmed);
		if (Number.isInteger(parsed) && parsed >= 1) {
			return parsed;
		}
		// Non-integer / non-positive explicit value is a disable sentinel.
		return Number.POSITIVE_INFINITY;
	}
	const fetchCap = resolveChatGptMaxDetailFetchesPerRun(env);
	if (Number.isFinite(fetchCap)) {
		return Math.max(fetchCap, CHATGPT_DERIVED_TAIL_DEFERRAL_GAPS_FLOOR);
	}
	return Number.POSITIVE_INFINITY;
}

function resolveChatGptRetryBudgetCapacity(
	env: NodeJS.ProcessEnv,
	maxRequests: number,
): number | null {
	const trimmed = env[CHATGPT_RETRY_BUDGET_CAPACITY_ENV]?.trim();
	if (trimmed === undefined || trimmed === "") {
		// Default ON with capacity=100. A healthy account banks tokens up to this ceiling
		// (5 successes refill 1 token via refillPerSuccess=0.2) so it can sustain
		// CHATGPT_DEFAULT_RETRY_BUDGET_CAPACITY wait-outs before depletion — effectively
		// unlimited for a live account. A dead/heavily-throttled account that never
		// succeeds starts at initialTokens=8 (CHATGPT_DEFAULT_RETRY_BUDGET_INITIAL_TOKENS)
		// and gives up gracefully after 8 wait-outs (matches the prior fixed
		// densityWaitCycles=8 ceiling). Override via PDPP_CHATGPT_RETRY_BUDGET_CAPACITY.
		// An explicit fetch-cap overrides the ceiling with a proportionally derived cap.
		return Number.isFinite(maxRequests)
			? retryBudgetCapacityFromRequestCap({ maxRequests })
			: CHATGPT_DEFAULT_RETRY_BUDGET_CAPACITY;
	}
	const parsed = Number(trimmed);
	if (!Number.isFinite(parsed) || parsed <= 0) {
		return null;
	}
	return Math.floor(parsed);
}

function resolveChatGptRetryBudgetInitialTokens(
	env: NodeJS.ProcessEnv,
): number {
	const trimmed = env[CHATGPT_RETRY_BUDGET_INITIAL_TOKENS_ENV]?.trim();
	if (trimmed === undefined || trimmed === "") {
		return CHATGPT_DEFAULT_RETRY_BUDGET_INITIAL_TOKENS;
	}
	const parsed = Number(trimmed);
	return Number.isFinite(parsed) && parsed > 0
		? Math.floor(parsed)
		: CHATGPT_DEFAULT_RETRY_BUDGET_INITIAL_TOKENS;
}

function resolveChatGptCircuitBreakerEnabled(env: NodeJS.ProcessEnv): boolean {
	const trimmed = env[CHATGPT_CIRCUIT_BREAKER_ENV]?.trim().toLowerCase();
	return trimmed !== "0" && trimmed !== "false" && trimmed !== "off";
}

function resolvePositiveFiniteMs(
	env: NodeJS.ProcessEnv,
	key: string,
): number | null {
	const trimmed = env[key]?.trim();
	if (trimmed === undefined || trimmed === "") {
		return null;
	}
	const parsed = Number(trimmed);
	if (!Number.isFinite(parsed) || parsed <= 0) {
		return null;
	}
	return Math.floor(parsed);
}

/**
 * Resolve the distance-proportional pacing recovery gain (see
 * ProviderPacing.recoveryGain). Unset → `null` so ProviderPacing applies its own
 * theory-tuned default (0.1). A finite, non-negative override wins; an invalid
 * value falls back to `null` (the default). The gain shapes how fast a transient
 * over-backoff unwinds toward the operating point WITHOUT changing the gentle
 * base step near the rate ceiling — it is an AIMD-shape tunable, never the
 * safety ceiling (that stays PDPP_CHATGPT_PACING_MIN_INTERVAL_MS).
 */
function resolveChatGptPacingRecoveryGain(
	env: NodeJS.ProcessEnv,
): number | null {
	const trimmed = env[CHATGPT_PACING_RECOVERY_GAIN_ENV]?.trim();
	if (trimmed === undefined || trimmed === "") {
		return null;
	}
	const parsed = Number(trimmed);
	if (!Number.isFinite(parsed) || parsed < 0) {
		return null;
	}
	return parsed;
}

/**
 * Resolve the hard ceiling on plain-throttle blast radius (see
 * PacingOptions.maxIntervalMs). Unset → CHATGPT_DEFAULT_PACING_MAX_INTERVAL_MS
 * (30s). An env override wins when it is a valid positive finite ms value; an
 * invalid value falls back to the default.
 */
function resolveChatGptPacingMaxIntervalMs(env: NodeJS.ProcessEnv): number {
	const override = resolvePositiveFiniteMs(
		env,
		CHATGPT_PACING_MAX_INTERVAL_MS_ENV,
	);
	return override ?? CHATGPT_DEFAULT_PACING_MAX_INTERVAL_MS;
}

/**
 * Build the ProviderPacing warm-start fields from the raw persisted pacing.
 * Returns `restoredIntervalMs` when a usable interval was persisted, plus the
 * §10-E staleness inputs (`restoredAtMs` + the 6h `maxWarmStartAgeMs`) when the
 * persist also recorded WHEN it was learned — so ProviderPacing cold-starts a
 * stale interval rather than bursting into a possibly-tightened quota. Returns
 * an empty object (cold start) when nothing usable was persisted.
 */
function chatGptWarmStartPacingFields(
	persistedPacing?:
		| { intervalMs: number; recordedAtMs?: number }
		| number
		| null,
): {
	restoredIntervalMs?: number;
	restoredAtMs?: number;
	maxWarmStartAgeMs?: number;
} {
	const persisted =
		typeof persistedPacing === "number"
			? { intervalMs: persistedPacing }
			: (persistedPacing ?? null);
	if (
		persisted === null ||
		!Number.isFinite(persisted.intervalMs) ||
		persisted.intervalMs <= 0
	) {
		return {};
	}
	const { recordedAtMs } = persisted;
	if (typeof recordedAtMs !== "number" || !Number.isFinite(recordedAtMs)) {
		return { restoredIntervalMs: persisted.intervalMs };
	}
	return {
		restoredIntervalMs: persisted.intervalMs,
		restoredAtMs: recordedAtMs,
		maxWarmStartAgeMs: CHATGPT_PACING_STATE_STALENESS_MS,
	};
}

export function resolveChatGptProviderBudget(
	env: NodeJS.ProcessEnv = process.env,
	// Warm-start: the RAW persisted pacing from durable connector state
	// (`{ intervalMs, recordedAtMs }`) or null/a bare interval. The staleness
	// guard is NOT applied here — it lives in ProviderPacing (§10-E), the shared
	// primitive, so every connector that warm-starts gets cold re-entry by
	// construction rather than each re-implementing the check. A bare number is
	// accepted for back-compat (no timestamp → caller-owned freshness).
	persistedPacing?:
		| { intervalMs: number; recordedAtMs?: number }
		| number
		| null,
): ProviderBudgetController | null {
	const pacingInitialOverride =
		env[CHATGPT_PACING_INITIAL_INTERVAL_MS_ENV]?.trim();
	const initialIntervalMs =
		pacingInitialOverride === undefined || pacingInitialOverride === ""
			? CHATGPT_DEFAULT_PACING_INITIAL_INTERVAL_MS
			: resolvePositiveFiniteMs(env, CHATGPT_PACING_INITIAL_INTERVAL_MS_ENV);
	const maxRequests = resolveChatGptMaxDetailFetchesPerRun(env);
	const retryBudgetCapacity = resolveChatGptRetryBudgetCapacity(
		env,
		maxRequests,
	);
	const hasRetryBudget = retryBudgetCapacity !== null;
	const retryBudgetInitialTokens = resolveChatGptRetryBudgetInitialTokens(env);
	const hasCircuitBreaker = resolveChatGptCircuitBreakerEnabled(env);
	if (initialIntervalMs === null && !hasRetryBudget && !hasCircuitBreaker) {
		return null;
	}
	const minIntervalMs =
		resolvePositiveFiniteMs(env, CHATGPT_PACING_MIN_INTERVAL_MS_ENV) ??
		CHATGPT_DEFAULT_PACING_MIN_INTERVAL_MS;
	const burstToleranceMs =
		initialIntervalMs === null
			? null
			: (resolvePositiveFiniteMs(env, CHATGPT_PACING_BURST_TOLERANCE_MS_ENV) ??
				2 * initialIntervalMs);
	const recoveryGain = resolveChatGptPacingRecoveryGain(env);
	const maxIntervalMs = resolveChatGptPacingMaxIntervalMs(env);
	// The adaptive lane is the SOLE send governor; pacing rides as a
	// `launchDelayHint` (pacingMode: "signal"). The cold `initialIntervalMs` is a
	// one-time discovery seed; the restored interval (warm-start) lets the AIMD
	// descent compound across runs (SLVP ideal §5.2). ProviderPacing applies the
	// §10-E staleness guard from the warm-start fields below.
	const warmStart = chatGptWarmStartPacingFields(persistedPacing);
	return new ProviderBudgetController({
		...(hasCircuitBreaker
			? {
					circuitBreaker: {
						resetTimeoutMs: CHATGPT_DEFAULT_CIRCUIT_BREAKER_RESET_TIMEOUT_MS,
					},
				}
			: {}),
		...(initialIntervalMs === null
			? {}
			: {
					pacing: {
						...(burstToleranceMs === null ? {} : { burstToleranceMs }),
						initialIntervalMs,
						minIntervalMs,
						maxIntervalMs,
						...(recoveryGain === null ? {} : { recoveryGain }),
						...warmStart,
					},
				}),
		pacingMode: "signal",
		...(hasRetryBudget
			? {
					retryBudget: {
						capacity: retryBudgetCapacity,
						initialTokens: retryBudgetInitialTokens,
						refillPerSuccess: 0.2,
					},
				}
			: {}),
	});
}

// ─── Warm-start persistence (learned rate across runs) ───────────────────
//
// The controller's learned inter-request interval is persisted to the durable
// `messages` STATE cursor so the AIMD descent compounds across runs instead of
// resetting to the cold discovery seed every boundary (the ephemeral-state
// binding constraint, adaptive-floor-diagnosis §C). The cursor already rides the
// connector's durable state substrate; this adds two sibling fields next to
// `last_update_time`. A staleness guard discards a learned interval older than
// the guard window so a long-idle resume does not start aggressive against a
// possibly-reset provider quota.
const CHATGPT_PACING_STATE_INTERVAL_KEY = "pacing_interval_ms";
const CHATGPT_PACING_STATE_RECORDED_AT_KEY = "pacing_recorded_at_ms";
// Staleness guard: discard a learned interval older than this. Provider quotas
// reset on hour/day scales and scheduled runs are spaced hours apart, so a
// learned interval is meaningful for hours. 6 hours covers typical quota-reset
// cadences and expected run spacing while still discarding arbitrarily old rates.
const CHATGPT_PACING_STATE_STALENESS_MS = 6 * 60 * 60 * 1000; // 6 hours

interface ChatGptPersistedPacing {
	intervalMs: number;
	recordedAtMs: number;
}

/** Read the persisted learned interval from the messages cursor, if present. */
export function readChatGptPersistedPacing(
	state: CollectContext["state"] | undefined,
): ChatGptPersistedPacing | null {
	const messages = (state as { messages?: Record<string, unknown> } | undefined)
		?.messages;
	if (!messages || typeof messages !== "object") {
		return null;
	}
	const intervalMs = (messages as Record<string, unknown>)[
		CHATGPT_PACING_STATE_INTERVAL_KEY
	];
	const recordedAtMs = (messages as Record<string, unknown>)[
		CHATGPT_PACING_STATE_RECORDED_AT_KEY
	];
	if (
		typeof intervalMs !== "number" ||
		!Number.isFinite(intervalMs) ||
		intervalMs <= 0
	) {
		return null;
	}
	if (typeof recordedAtMs !== "number" || !Number.isFinite(recordedAtMs)) {
		return null;
	}
	return { intervalMs, recordedAtMs };
}

// NOTE: the warm-start staleness guard (§10-E) is no longer applied here. The
// raw persisted pacing (`readChatGptPersistedPacing`) is passed straight to
// `resolveChatGptProviderBudget`, which hands `restoredAtMs` + the 6h
// `maxWarmStartAgeMs` to ProviderPacing — the shared primitive owns the
// cold-re-entry decision so every connector inherits it, not just ChatGPT.

/**
 * Build the STATE event fields that persist the controller's final learned
 * interval alongside the messages cursor, so the next run warm-starts from it.
 * Returns an empty object when there is nothing to persist (no pacing).
 *
 * SEED-POISONING GUARD: the persisted interval is CAPPED at the cold-start
 * baseline (`initialIntervalMs`). Warm-start exists only to let the next run
 * START FASTER than a cold start by reusing a learned healthy operating rate — it
 * must never make the next run start SLOWER than cold. A run that ended deep in
 * throttle (e.g. a multi-second interval the AIMD backed off to, or a provider
 * Retry-After spike) would otherwise persist that transient backoff as the seed,
 * and the next run would crawl back toward the ceiling from an interval worse than
 * cold-start — the descent compounding across runs we observed live (a 14.3s seed
 * needing ~140 successful fetches just to re-reach the ceiling). Capping at
 * cold-start means a healthy run persists its fast learned interval (faster next
 * start) while a throttled run persists at most the cold-start baseline (a clean
 * cold re-entry, no poisoning). The within-run backoff still protects the live
 * account; only the CROSS-run seed is floored.
 */
export function buildChatGptPacingStateFields(
	providerBudget: ProviderBudgetController | null | undefined,
	now: () => number = Date.now,
): Record<string, number> {
	const snapshot = providerBudget?.snapshotPacing();
	if (!snapshot) {
		return {};
	}
	const persistedIntervalMs = Math.min(
		snapshot.intervalMs,
		snapshot.initialIntervalMs,
	);
	return {
		[CHATGPT_PACING_STATE_INTERVAL_KEY]: persistedIntervalMs,
		[CHATGPT_PACING_STATE_RECORDED_AT_KEY]: now(),
	};
}

/**
 * Run-scoped budget for the ChatGPT connector's bounded-run budget. Thin adapter
 * over the shared `RunBudget` that preserves the connector-specific API
 * (`maxFetches`, `recordDetailFetch`, `reason`) for backward compat with
 * existing tests and call sites. New code should use `RunBudget` directly.
 */
export class ChatGptRunBudget {
	readonly maxFetches: number;
	readonly maxWallClockMs: number;
	private readonly inner: RunBudget;
	/** The time limit, when it counts from the start of the run. */
	private readonly wallClock: RunBudget | null;

	constructor(
		options: {
			maxFetches?: number;
			maxWallClockMs?: number;
			now?: () => number;
			wallClock?: RunBudget;
		} = {},
	) {
		this.wallClock = options.wallClock ?? null;
		this.maxFetches = options.maxFetches ?? Number.POSITIVE_INFINITY;
		this.maxWallClockMs =
			options.maxWallClockMs ??
			options.wallClock?.maxWallClockMs ??
			Number.POSITIVE_INFINITY;
		this.inner = new RunBudget({
			...(options.maxFetches === undefined
				? {}
				: { maxRequests: options.maxFetches }),
			...(options.maxWallClockMs === undefined
				? {}
				: { maxWallClockMs: options.maxWallClockMs }),
			...(options.now === undefined ? {} : { now: options.now }),
		});
	}

	/** Record one admitted conversation-detail request against the run budget. */
	recordDetailFetch(): void {
		this.inner.recordRequest();
	}

	get count(): number {
		return this.inner.count;
	}

	/** Wall-clock spent since the budget was first consulted, in ms. */
	elapsedMs(): number {
		return (this.wallClock ?? this.inner).elapsedMs();
	}

	/**
	 * Wall-clock budget still available before the time cap trips, in ms
	 * (`Infinity` when uncapped). Lets a transient back-off — e.g. waiting out an
	 * open upstream-pressure circuit — bound its sleep by the time the run truly
	 * has left, so a provider slow-down is never mistaken for budget exhaustion.
	 */
	remainingWallClockMs(): number {
		return (this.wallClock ?? this.inner).remainingWallClockMs();
	}

	/** Returns the trip reason or null. Anchors clock on first call. */
	reason(): "max_detail_fetches" | "max_wall_clock" | null {
		const trip = this.inner.tripReason() ?? this.wallClock?.tripReason();
		if (trip === "max_requests") {
			return "max_detail_fetches";
		}
		if (trip === "max_wall_clock") {
			return "max_wall_clock";
		}
		return null;
	}

	/** True once any cap has been reached. */
	shouldStop(): boolean {
		return this.reason() !== null;
	}
}

export const CHATGPT_RETRYABLE_ERROR_PATTERN =
	/ECONN|ETIMEDOUT|fetch failed|429|retry budget exhausted/i;
// Only a known retry prefix can justify rereading a generic legacy error.
// Numbers in a URL (for example cursor=4290) never classify auth or bugs.
const CHATGPT_SEARCH_RETRY_ERROR_PATTERN =
	/^(?:apiFetch )?(?:ECONN[A-Z]*|ETIMEDOUT|fetch failed|retry budget exhausted)\b/i;
const CHATGPT_BACKEND_FETCH_TIMEOUT_ENV =
	"PDPP_CHATGPT_BACKEND_FETCH_TIMEOUT_MS";
const CHATGPT_BACKEND_FETCH_TIMEOUT_MS = 45_000;
const CHATGPT_BACKEND_EVALUATE_TIMEOUT_BUFFER_MS = 5000;
const CHATGPT_SIDE_EFFECT_PROBE_ENV = "PDPP_CHATGPT_SIDE_EFFECT_PROBE";
const CHATGPT_CONVERSATION_DETAIL_PATH_PATTERN =
	/^\/conversation\/[^/?#]+(?:[?#].*)?$/;
const URL_QUERY_OR_FRAGMENT_PATTERN = /[?#].*$/;

export type ChatGptRunCapReason =
	| "circuit_open"
	| "max_detail_fetches"
	| "max_wall_clock"
	| "provider_retry_budget";

export type ChatGptRetryExhaustedClass =
	| "rate_limited"
	| "temporary_unavailable"
	| "upstream_pressure";

export interface ChatGptNetworkPressureDiagnostic {
	attempt?: number;
	endpoint_route: string;
	error_class: string;
	max_attempts?: number;
	method: string;
	retry_after_ms?: number;
	safe_headers?: Record<string, string | number>;
	status?: number;
}

export class ChatGptRecoverableRetryExhaustedError extends Error {
	readonly class: ChatGptRetryExhaustedClass;
	readonly httpStatus: number | null;
	readonly hasStructuredResponse: boolean;
	readonly networkPressure: ChatGptNetworkPressureDiagnostic | undefined;

	constructor(
		message: string,
		details: {
			class: ChatGptRetryExhaustedClass;
			httpStatus?: number | null;
			hasStructuredResponse?: boolean;
			networkPressure?: ChatGptNetworkPressureDiagnostic;
		},
	) {
		super(message);
		this.name = "ChatGptRecoverableRetryExhaustedError";
		this.class = details.class;
		this.httpStatus = details.httpStatus ?? null;
		this.hasStructuredResponse = details.hasStructuredResponse === true;
		this.networkPressure = details.networkPressure;
	}
}

export class ChatGptPlannedProviderBudgetDeferredError extends Error {
	readonly gate: (ProviderBudgetGate & { ok: false }) | null;
	readonly reason: ChatGptRunCapReason;

	constructor(
		message: string,
		reason: ChatGptRunCapReason,
		gate: (ProviderBudgetGate & { ok: false }) | null = null,
	) {
		super(message);
		this.name = "ChatGptPlannedProviderBudgetDeferredError";
		this.reason = reason;
		this.gate = gate;
	}
}

interface ChatGptBackendFetchArgs {
	auth: ChatGptAuth;
	body?: unknown;
	method: string;
	measureProviderFetch?: boolean;
	parseJson?: boolean;
	path: string;
	timeoutMs: number;
}

export function resolveChatGptBackendFetchTimeoutMs(
	env: NodeJS.ProcessEnv = process.env,
): number {
	const raw = env[CHATGPT_BACKEND_FETCH_TIMEOUT_ENV]?.trim();
	if (!raw) {
		return CHATGPT_BACKEND_FETCH_TIMEOUT_MS;
	}
	const parsed = Number(raw);
	if (!Number.isFinite(parsed) || parsed <= 0) {
		return CHATGPT_BACKEND_FETCH_TIMEOUT_MS;
	}
	return Math.ceil(parsed);
}

export async function chatGptBackendFetchInBrowser({
	auth,
	body,
	method,
	measureProviderFetch = false,
	parseJson = true,
	path,
	timeoutMs,
}: ChatGptBackendFetchArgs): Promise<ChatGptFetchResult> {
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const headers: Record<string, string> = {
			accept: "*/*",
			authorization: `Bearer ${auth.accessToken}`,
			"oai-language": "en-US",
			"content-type": "application/json",
		};
		if (auth.deviceId) {
			headers["oai-device-id"] = auth.deviceId;
		}
		// Build RequestInit with body only when present — under
		// exactOptionalPropertyTypes, spreading {body: undefined} doesn't
		// match BodyInit | null. This is what the old @ts-expect-error
		// was papering over.
		const init: RequestInit = {
			method,
			credentials: "include",
			headers,
			signal: controller.signal,
		};
		if (body) {
			init.body = JSON.stringify(body);
		}
		const providerFetchStarted = measureProviderFetch ? performance.now() : 0;
		const res = await fetch(`https://chatgpt.com/backend-api${path}`, init);
		const { status } = res;
		const retryAfter = res.headers.get("retry-after");
		const mitigated = status === 403 ? res.headers.get("cf-mitigated") : null;
		let json: unknown = null;
		if (parseJson) {
			try {
				json = await res.json();
			} catch {
				json = null;
			}
		}
		const providerFetchMs = measureProviderFetch
			? performance.now() - providerFetchStarted
			: undefined;
		return {
			...(providerFetchMs === undefined ? {} : { providerFetchMs }),
			status,
			...(status === 403
				? { hasAuthChallenge: res.headers.has("www-authenticate") }
				: {}),
			json: json as ChatGptFetchResult["json"],
			...(retryAfter ||
			(status === 403 && retryAfter !== null) ||
			mitigated !== null
				? {
						headers: {
							...(retryAfter !== null ? { "retry-after": retryAfter } : {}),
							...(mitigated !== null ? { "cf-mitigated": mitigated } : {}),
						},
					}
				: {}),
		};
	} catch (err) {
		if (controller.signal.aborted) {
			throw new Error(`chatgpt_backend_fetch_timeout after ${timeoutMs}ms`, {
				cause: err,
			});
		}
		throw err;
	} finally {
		clearTimeout(timeout);
	}
}

async function withTimeout<T>(
	promise: Promise<T>,
	timeoutMs: number,
	message: string,
): Promise<T> {
	let timeout: NodeJS.Timeout | null = null;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timeout = setTimeout(() => reject(new Error(message)), timeoutMs);
			}),
		]);
	} finally {
		if (timeout) {
			clearTimeout(timeout);
		}
	}
}

/**
 * Technical detail for the run log. PROGRESS messages are shown to the owner
 * verbatim (the Vana mobile sheet renders `PROGRESS.message` as-is), so counts,
 * lanes, codes and concurrency go here, to the run log (console.error), instead. The protocol has no
 * LOG event; tests replace the sink to read these lines.
 */
type ChatGptDiagnosticSink = (line: string) => void;

const defaultChatGptDiagnosticSink: ChatGptDiagnosticSink = (line) => {
	// `console.error`, not `process.stderr`: the PageShim host passes a bare
	// `process` with no stderr, so a stderr write would throw there.
	console.error(`[chatgpt-diagnostic] ${line}`);
};

let chatGptDiagnosticSink: ChatGptDiagnosticSink = defaultChatGptDiagnosticSink;

export function setChatGptDiagnosticSink(
	sink: ChatGptDiagnosticSink | undefined,
): void {
	chatGptDiagnosticSink = sink ?? defaultChatGptDiagnosticSink;
}

function chatGptDiagnostic(line: string): void {
	chatGptDiagnosticSink(line);
}

/**
 * Reduce a batch detail failure to a fixed vocabulary plus an optional HTTP
 * status. Error text can quote page content, ids and tokens, so the message is
 * only matched against, never copied into the result.
 */
export function classifyChatGptBatchFailure(err: unknown): string {
	if (err instanceof ChatGptRecoverableRetryExhaustedError) {
		return err.httpStatus === null
			? "kind=http"
			: `kind=http status=${err.httpStatus}`;
	}
	const message = err instanceof Error ? err.message : String(err);
	const status =
		/\bstatus=(\d{3})\b/u.exec(message)?.[1] ??
		/\bapiFetch got (\d{3}) on\b/u.exec(message)?.[1];
	if (status) return `kind=http status=${status}`;
	if (/chatgpt_backend_fetch_timeout/u.test(message)) return "kind=timeout";
	if (
		/network error|ECONNRESET|ECONNREFUSED|ENOTFOUND|fetch failed/iu.test(
			message,
		)
	)
		return "kind=network";
	if (err instanceof SyntaxError || /\bJSON\b|__NEXT_DATA__/u.test(message))
		return "kind=parse";
	return "kind=unknown";
}

/** Plain-English wait for owner-facing PROGRESS text ("30 seconds", "2 minutes"). */
function formatUserWait(ms: number): string {
	const seconds = Math.max(1, Math.ceil(ms / 1000));
	if (seconds < 60) {
		return `${seconds} second${seconds === 1 ? "" : "s"}`;
	}
	const minutes = Math.round(seconds / 60);
	return `${minutes} minute${minutes === 1 ? "" : "s"}`;
}

const CHATGPT_DEFER_NEXT_RUN_MESSAGE =
	"ChatGPT is limiting requests. Saved what we could; the rest will be fetched next time";

function formatSleepDuration(ms: number): string {
	if (ms < 1000) {
		return `${ms}ms`;
	}
	const seconds = Math.ceil(ms / 1000);
	if (seconds < 60) {
		return `${seconds}s`;
	}
	const minutes = Math.floor(seconds / 60);
	const remainderSeconds = seconds % 60;
	return remainderSeconds ? `${minutes}m ${remainderSeconds}s` : `${minutes}m`;
}

/**
 * `retryHttp` early-stop predicate implementing the bare-429 source-pressure
 * fast-open. Returns `false` (stop retrying, exhaust now) once a bare 429 —
 * status 429 with no `Retry-After` — has been seen on
 * `CHATGPT_BARE_429_FAST_OPEN_ATTEMPTS` attempts. Every other retryable
 * response (429 + `Retry-After`, 408, 5xx) keeps the full budget.
 *
 * Exported for direct unit testing of the boundary; `retryHttp` owns the
 * exhaustion accounting and error shape.
 */
export function shouldKeepRetryingChatGptDetail({
	attempt,
	response,
	retryAfterMs,
}: {
	attempt: number;
	response: { status: number };
	retryAfterMs: number | null;
}): boolean {
	const isBare429 = response.status === 429 && retryAfterMs === null;
	if (isBare429 && attempt >= CHATGPT_BARE_429_FAST_OPEN_ATTEMPTS) {
		return false;
	}
	return true;
}

export function consumeChatGptProviderRetryBudget(
	providerBudget?: ProviderBudgetController | null,
): ChatGptPlannedProviderBudgetDeferredError | null {
	const retryGate = providerBudget?.consumeRetry();
	if (!retryGate || retryGate.ok) {
		return null;
	}
	const reason = chatGptRunCapReasonFromProviderGate(retryGate);
	return new ChatGptPlannedProviderBudgetDeferredError(
		`ChatGPT provider retry budget exhausted (${retryGate.reason}); deferring remaining conversation details`,
		reason,
		retryGate,
	);
}

async function admitChatGptProviderBudgetAttempt(
	providerBudget?: ProviderBudgetController | null,
): Promise<ChatGptPlannedProviderBudgetDeferredError | null> {
	const providerGate = await providerBudget?.beforeRequest();
	if (!providerGate) {
		return null;
	}
	if (providerGate.ok) {
		providerBudget?.recordRequest();
		return null;
	}
	const reason = chatGptRunCapReasonFromProviderGate(providerGate);
	return new ChatGptPlannedProviderBudgetDeferredError(
		`ChatGPT provider budget gate closed (${providerGate.reason}); deferring remaining conversation details`,
		reason,
		providerGate,
	);
}

/**
 * Whether a planned provider-budget defer is a TRANSIENT upstream-pressure
 * circuit trip (`circuit_open`) rather than genuine budget exhaustion
 * (`max_wall_clock` / `max_detail_fetches` / `provider_retry_budget`). The
 * former is a "slow down, then continue" signal the run should wait out within
 * its remaining budget; the latter is a "stop" signal that defers the tail. The
 * live `run_1781150455121` defect was conflating the two — quitting after 136s
 * of a 900s budget because a circuit trip was treated as exhaustion.
 */
function isChatGptTransientCircuitDefer(
	err: unknown,
): err is ChatGptPlannedProviderBudgetDeferredError {
	return (
		err instanceof ChatGptPlannedProviderBudgetDeferredError &&
		err.reason === "circuit_open"
	);
}

function classifyRetryExhaustedStatus(
	status: number | null,
): ChatGptRetryExhaustedClass {
	if (status === 429) {
		return "rate_limited";
	}
	if (status === 408 || (status !== null && status >= 500 && status < 600)) {
		return "temporary_unavailable";
	}
	return "upstream_pressure";
}

/** Listing and detail recovery share the same cycle and wall-clock envelope.
 * Apply remaining time last so even a sub-floor budget is a hard ceiling. */
function chatGptCircuitWaitMs(
	providerBudget: ProviderBudgetController | null | undefined,
	runBudget: ChatGptRunBudget,
	consecutiveWaits: number,
	fallbackCooldownMs = 0,
): number | null {
	const providerRunBudget = providerBudget?.runBudget;
	const remaining = Math.min(
		runBudget.remainingWallClockMs(),
		providerRunBudget?.remainingWallClockMs() ?? Number.POSITIVE_INFINITY,
	);
	if (
		runBudget.shouldStop() ||
		providerRunBudget?.shouldStop() ||
		remaining <= 0 ||
		consecutiveWaits >= CHATGPT_CIRCUIT_WAIT_OUT_MAX_CYCLES
	)
		return null;
	return Math.min(
		Math.max(
			CHATGPT_CIRCUIT_WAIT_OUT_MIN_TICK_MS,
			providerBudget?.circuitCooldownMs() ?? 0,
			fallbackCooldownMs,
		),
		remaining,
	);
}

function isChatGptRetryableStatus(status: number | undefined): boolean {
	return (
		status === 429 ||
		status === 408 ||
		(status !== undefined && status >= 500 && status < 600)
	);
}

function providerBudgetRetryTokensForProgress(
	value: number,
): number | "unbounded" | undefined {
	if (value === Number.POSITIVE_INFINITY) {
		return "unbounded";
	}
	return Number.isFinite(value) ? value : undefined;
}

function providerBudgetTransitionProgress(
	transition: ProviderBudgetCircuitTransition,
): ProviderBudgetProgress {
	const retryTokensRemaining = providerBudgetRetryTokensForProgress(
		transition.retryTokensRemaining,
	);
	const progress: ProviderBudgetProgress = {
		circuit: {
			previous_state: transition.previousState,
			reason: transition.reason,
			state: transition.state,
			trigger: transition.trigger,
		},
		elapsed_ms: transition.elapsedMs,
		object: "provider_budget_circuit_transition" as const,
		request_count: transition.requestCount,
	};
	if (retryTokensRemaining !== undefined) {
		progress.retry_tokens_remaining = retryTokensRemaining;
	}
	return progress;
}

async function emitChatGptProviderBudgetTransitions({
	emit,
	providerBudget,
}: {
	emit?: CollectContext["emit"] | undefined;
	providerBudget?: ProviderBudgetController | null | undefined;
}): Promise<void> {
	if (!(emit && providerBudget)) {
		providerBudget?.drainCircuitTransitions();
		return;
	}
	for (const transition of providerBudget.drainCircuitTransitions()) {
		chatGptDiagnostic(
			`provider-budget circuit ${transition.previousState} -> ${transition.state} (${transition.reason})`,
		);
		await emit({
			type: "PROGRESS",
			message:
				transition.state === "open"
					? "ChatGPT is limiting requests; slowing down"
					: transition.state === "closed"
						? "ChatGPT is responding normally again"
						: "Checking whether ChatGPT is ready to continue",
			provider_budget: providerBudgetTransitionProgress(transition),
		});
	}
}

/** Requests/min from an interval (ms); 0 interval reads as 0 rate (never ∞). */
function chatGptRatePerMin(intervalMs: number): number {
	return intervalMs > 0 ? Math.round(60_000 / intervalMs) : 0;
}

/**
 * Build the operator-legible `collection_rate` progress from the controller's
 * pacing snapshot. PURE; carries no account content — only rate numbers and the
 * last back-off reason (SLVP ideal §5: the controller's state is legible).
 */
export function buildChatGptCollectionRateProgress(
	providerBudget: ProviderBudgetController | null | undefined,
): CollectionRateProgress | null {
	const snapshot = providerBudget?.snapshotPacing();
	if (!snapshot) {
		return null;
	}
	return {
		ceiling_interval_ms: snapshot.minIntervalMs,
		ceiling_rate_per_min: chatGptRatePerMin(snapshot.minIntervalMs),
		current_interval_ms: snapshot.intervalMs,
		effective_rate_per_min: chatGptRatePerMin(snapshot.intervalMs),
		last_backoff: snapshot.lastBackoff
			? {
					at_interval_ms: snapshot.lastBackoff.atIntervalMs,
					reason: snapshot.lastBackoff.reason,
				}
			: null,
		object: "collection_rate",
	};
}

/** Estimate whole minutes remaining from the observed average detail rate. */
export function estimateChatGptDetailMinutesRemaining(
	completed: number,
	total: number,
	elapsedMs: number,
): number | null {
	const remaining = Math.max(0, total - completed);
	if (remaining === 0) return 0;
	if (completed <= 0) return null;
	return Math.ceil((remaining * Math.max(1, elapsedMs)) / (completed * 60_000));
}

/**
 * Emit a `collection_rate` progress event when the controller's interval has
 * changed since the last emission (a speed-up or back-off TRANSITION), so the
 * run trace shows the adaptation without one event per request. Returns the
 * interval just emitted so the caller can track the last-seen value.
 */
async function emitChatGptCollectionRateOnChange(
	providerBudget: ProviderBudgetController | null | undefined,
	lastEmittedIntervalMs: number | null,
	progress: CollectContext["progress"] | undefined,
	completed: number,
	total: number,
	elapsedMs: number,
): Promise<number | null> {
	if (!progress) {
		return lastEmittedIntervalMs;
	}
	const rate = buildChatGptCollectionRateProgress(providerBudget);
	const minutes = estimateChatGptDetailMinutesRemaining(
		completed,
		total,
		elapsedMs,
	);
	await progress(
		`Fetching conversation details: ${completed} of ${total}${minutes === null ? " (estimating…)" : ` (about ${minutes} min left)`}`,
		{ stream: "messages", count: completed, total },
	);
	if (!rate || rate.current_interval_ms === lastEmittedIntervalMs) {
		return lastEmittedIntervalMs;
	}
	console.error("[chatgpt-debug] collection rate", rate);
	return rate.current_interval_ms;
}

function chatGptEndpointRoute(path: string): string {
	if (CHATGPT_CONVERSATION_DETAIL_PATH_PATTERN.test(path)) {
		return "/conversation/{conversation_id}";
	}
	return path.replace(URL_QUERY_OR_FRAGMENT_PATTERN, "");
}

function makeChatGptNetworkPressureDiagnostic({
	attempts,
	cause,
	method,
	path,
}: {
	attempts?: number;
	cause: unknown;
	method: string;
	path: string;
}): ChatGptNetworkPressureDiagnostic {
	const response =
		cause && typeof cause === "object"
			? (cause as { headers?: Record<string, string>; status?: number })
			: {};
	const status =
		typeof response.status === "number" ? response.status : undefined;
	const retryAfterMs = retryAfterMsFromHeaders(response.headers);
	return {
		endpoint_route: `${method} ${chatGptEndpointRoute(path)}`,
		error_class: status === undefined ? "network_error" : `http_${status}`,
		method,
		...(attempts === undefined
			? {}
			: { attempt: attempts, max_attempts: attempts }),
		...(status === undefined ? {} : { status }),
		...(retryAfterMs === null
			? {}
			: {
					retry_after_ms: retryAfterMs,
					safe_headers: { "retry-after-ms": retryAfterMs },
				}),
	};
}

/**
 * Route one retry's source pressure. retryHttp already slept `delayMs` inside
 * the request, so the lane report is marked `absorbedByRequestWait` to avoid
 * double-paying the backoff on the next launch. In-lane 429s are counted by the
 * lane's cooldown event; 429s OUTSIDE any lane (list pagination, non-detail
 * streams) are surfaced to the run-scoped accumulator so the detail phase can
 * inherit pressure the run already absorbed. Extracted to keep `onRetry` simple.
 *
 * Part A (one backoff per pressure event): `onRetry` fires once PER RETRY
 * ATTEMPT, but a single logical pressure event is ONE HTTP request that ended
 * up throttled — regardless of how many internal attempts it took to clear.
 * `providerBudget.recordThrottle` multiplies the pacing interval by
 * 1/multiplicativeDecreaseFactor (×2) on every call, so recording it per
 * attempt makes ONE 429 that retried 3× inflate the interval ×8. The caller
 * passes `recordPacingThrottle: true` for only the FIRST report of a given
 * request and `false` thereafter, so the interval-affecting throttle is
 * recorded AT MOST ONCE per request. The per-attempt density signal
 * (`laneContext.reportPressure`), the unlaned-429 accumulator, and the
 * circuit-transition emit stay PER ATTEMPT — only the multiplicative pacing
 * decrease is coalesced.
 */
async function reportChatGptRetryPressure({
	delayMs,
	emit,
	onUnlanedRateLimited,
	laneContext,
	providerBudget,
	recordPacingThrottle,
	response,
	retryAfterMs,
}: {
	delayMs: number;
	emit?: CollectContext["emit"] | undefined;
	onUnlanedRateLimited?:
		| ((retryAfterWaitMs: number | undefined) => void)
		| undefined;
	laneContext?: AdaptiveLaneRunContext | undefined;
	providerBudget?: ProviderBudgetController | null | undefined;
	recordPacingThrottle: boolean;
	response?: { status?: number } | undefined;
	retryAfterMs?: number | undefined;
}): Promise<void> {
	if (recordPacingThrottle && isChatGptRetryableStatus(response?.status)) {
		providerBudget?.recordThrottle({
			retryAfterAlreadySlept: true,
			...(retryAfterMs === undefined ? {} : { retryAfterMs }),
		});
		await emitChatGptProviderBudgetTransitions({ emit, providerBudget });
	}
	await laneContext?.reportPressure({
		absorbedByRequestWait: true,
		delayMs,
		kind: response?.status === 429 ? "rate_limited" : "transient_error",
		...(retryAfterMs === undefined ? {} : { retryAfterMs }),
	});
	if (laneContext === undefined && response?.status === 429) {
		onUnlanedRateLimited?.(retryAfterMs === undefined ? undefined : delayMs);
	}
}

export function createChatGptApi({
	capture,
	emit,
	onUnlanedRateLimited,
	page,
	providerBudget,
}: {
	capture: CaptureSession | null;
	emit?: CollectContext["emit"];
	// Invoked once per served 429 that happens OUTSIDE an adaptive lane run
	// context (list pagination, memories, custom_gpts, shared_conversations).
	// In-lane 429s are already counted by the detail lane's cooldown event, so
	// they intentionally do NOT call this — avoiding a double count. Lets the run
	// carry pre-detail source pressure into the detail-phase density stop.
	// `retryAfterWaitMs` is the wait before the retry when the server sent
	// Retry-After.
	onUnlanedRateLimited?: (retryAfterWaitMs: number | undefined) => void;
	page: Page;
	providerBudget?: ProviderBudgetController | null;
}): ChatGptApi {
	let authCache: ChatGptAuth | null = null;
	// One extraction at a time. Each reauth starts a new generation, and only
	// the current generation may fill the cache, so an older extraction that
	// finishes late cannot replace a newer token.
	let authLoading: Promise<ChatGptAuth> | null = null;
	let authGeneration = 0;
	// The reauth in progress, so concurrent 401s wait for its token.
	let refreshing: Promise<ChatGptAuth> | null = null;
	function loadAuth(): Promise<ChatGptAuth> {
		const generation = authGeneration;
		const pending = (async (): Promise<ChatGptAuth> => {
			const fresh = await getAuthFromPage(page);
			if (!fresh.accessToken) {
				throw new Error(
					"chatgpt_auth_missing: could not extract bearer token from #client-bootstrap",
				);
			}
			if (generation === authGeneration) authCache = fresh;
			return authCache ?? fresh;
		})();
		authLoading = pending;
		pending
			.finally(() => {
				if (authLoading === pending) authLoading = null;
			})
			.catch(() => undefined);
		return pending;
	}
	function auth(): Promise<ChatGptAuth> {
		if (authCache) return Promise.resolve(authCache);
		return authLoading ?? loadAuth();
	}

	// Re-extract the page's CURRENT bearer token, discarding the cached one. The
	// ChatGPT web `access_token` is a short-lived JWT that the browser rotates
	// silently; a run can outlive the token it cached at start. Clearing the cache
	// and re-reading `/api/auth/session` first, then DOM bootstrap fallback,
	// picks up the live token when the browser session is still valid.
	function reauth(): Promise<ChatGptAuth> {
		authCache = null;
		authGeneration += 1;
		const pending = loadAuth();
		refreshing = pending;
		pending
			.finally(() => {
				if (refreshing === pending) refreshing = null;
			})
			.catch(() => undefined);
		return pending;
	}

	// Run-scoped cap on credentialed reauth attempts, shared across every path
	// (stream, page, retry) that calls fetchOnce through this one createChatGptApi
	// instance — see repair-budget.ts. Without this, a repeatedly-stale session
	// (the page keeps handing back a DIFFERENT token that is still unauthorized,
	// e.g. a rotating-but-revoked refresh) re-extracts on every single 401 across
	// the whole run instead of self-healing once and then failing honestly.
	const repairBudget = createRepairBudget();

	async function fetchOnce(
		path: string,
		{
			method,
			body,
			parseJson = true,
			projection,
		}: {
			method: string;
			body?: unknown;
			parseJson?: boolean;
			projection?: ChatGptUsageProjection | undefined;
		},
	): Promise<ChatGptFetchResult> {
		const timeoutMs = resolveChatGptBackendFetchTimeoutMs();
		const measureProviderFetch =
			(/^\/conversation\//.test(path) || path === "/conversations/batch") &&
			typeof (
				globalThis as typeof globalThis & {
					__pdppPageshimDetailFetched?: unknown;
				}
			).__pdppPageshimDetailFetched === "function";
		const evaluate = (a: ChatGptAuth): Promise<ChatGptFetchResult> =>
			withTimeout(
				projection
					? page.evaluate(chatGptUsageFetchInBrowser, {
							path,
							method,
							body,
							projection,
							auth: a,
							timeoutMs,
						})
					: page.evaluate(chatGptBackendFetchInBrowser, {
							path,
							method,
							body,
							parseJson,
							...(measureProviderFetch ? { measureProviderFetch: true } : {}),
							auth: a,
							timeoutMs,
						}),
				timeoutMs + CHATGPT_BACKEND_EVALUATE_TIMEOUT_BUFFER_MS,
				`chatgpt_backend_fetch_evaluate_timeout after ${timeoutMs + CHATGPT_BACKEND_EVALUATE_TIMEOUT_BUFFER_MS}ms`,
			);
		const usedAuth = await auth();
		const result = await evaluate(usedAuth);
		// Stale-token self-heal: a 401 on the cached token is almost always a
		// rotated/expired JWT, not a dead session. Re-extract the page's current
		// token ONCE PER RUN and retry — but only if it actually CHANGED (a
		// different token means the page rotated; an identical token means the
		// session is genuinely unauthorized, so retrying would just loop). If the
		// retry still 401s, the token is unchanged, or this run's repair budget is
		// already spent, the result flows on to `shouldAbort` → terminal auth error,
		// which §10-C routes to a reconnect prompt rather than a silent fail or a
		// repeated credentialed reauth loop.
		if (result.status !== 401) return result;
		// Requests run concurrently. A request whose token another request already
		// replaced, or is replacing, retries with the replacement without
		// spending the repair budget. Until `pending` is set this runs without
		// awaiting, so two 401s cannot both start a reauth.
		let pending = refreshing;
		if (!pending) {
			if (
				authCache?.accessToken &&
				authCache.accessToken !== usedAuth.accessToken
			) {
				return evaluate(authCache);
			}
			if (!repairBudget.tryConsume()) return result;
			pending = reauth();
		}
		const refreshed = await pending;
		if (
			refreshed.accessToken &&
			refreshed.accessToken !== usedAuth.accessToken
		) {
			return evaluate(refreshed);
		}
		return result;
	}

	function fetchWithRetry(
		path: string,
		{
			body,
			captureResult,
			laneContext,
			method,
			parseJson,
			projection,
		}: {
			body?: unknown;
			captureResult: boolean;
			laneContext?: AdaptiveLaneRunContext | undefined;
			method: string;
			parseJson: boolean;
			projection?: ChatGptUsageProjection | undefined;
		},
	): Promise<ChatGptFetchResult> {
		let plannedProviderBudgetDefer: ChatGptPlannedProviderBudgetDeferredError | null =
			null;
		// Part A: a single fetchWithRetry call is ONE logical pressure event. Record
		// the interval-affecting pacing throttle at most once across all of this
		// request's retry attempts (the first retryable report), so a 429 that
		// retries N times causes ONE ×2 backoff, not N. Reset per request because
		// this closure is fresh each call.
		let pacingThrottleRecordedForThisRequest = false;
		return retryHttp({
			baseDelayMs: CHATGPT_RATE_LIMIT_BASE_DELAY_MS,
			beforeAttempt: async () => {
				plannedProviderBudgetDefer =
					await admitChatGptProviderBudgetAttempt(providerBudget);
				await emitChatGptProviderBudgetTransitions({ emit, providerBudget });
				if (plannedProviderBudgetDefer) {
					throw plannedProviderBudgetDefer;
				}
			},
			maxAttempts: CHATGPT_RATE_LIMIT_MAX_ATTEMPTS,
			maxDelayMs: CHATGPT_RATE_LIMIT_MAX_DELAY_MS,
			maxRetryAfterMs: CHATGPT_RATE_LIMIT_MAX_RETRY_AFTER_MS,
			// Fast-open the source-pressure circuit on a bare 429 (no Retry-After):
			// a few short attempts, then exhaust so the lane defers the rest as
			// resumable DETAIL_GAP instead of burning the full 12-attempt budget
			// (~23–70 min of backoff) against an already-throttled account.
			// NOTE: we do NOT consume the give-up budget here. Per-request retries are
			// normal backoff — consuming the give-up budget on every retry attempt
			// depleted it during healthy throttled drains (the run_1781302239264 bug).
			// The give-up signal is now progress-based (consecutiveWaitOutsWithoutSuccess).
			shouldKeepRetrying: (input) => shouldKeepRetryingChatGptDetail(input),
			onRetry: async ({
				attempt,
				delayMs,
				maxAttempts,
				response,
				retryAfterMs,
			}) => {
				// retryHttp sleeps `delayMs` itself immediately after this callback,
				// inside the same (serialized) detail attempt. Route the pressure to
				// either the active detail lane or the run-scoped accumulator (extracted
				// so this callback stays simple); see reportChatGptRetryPressure.
				//
				// Part A: only the FIRST retryable report for this request applies the
				// multiplicative pacing backoff (one logical pressure event = one ×2
				// decrease). Consume the once-token only when the status is actually
				// retryable, so a leading network error doesn't waste the token before
				// the real 429 arrives.
				const recordPacingThrottle =
					!pacingThrottleRecordedForThisRequest &&
					isChatGptRetryableStatus(response?.status);
				if (recordPacingThrottle) {
					pacingThrottleRecordedForThisRequest = true;
				}
				await reportChatGptRetryPressure({
					delayMs,
					emit,
					onUnlanedRateLimited,
					laneContext,
					providerBudget,
					recordPacingThrottle,
					response,
					retryAfterMs,
				});
				if (delayMs < CHATGPT_LONG_SLEEP_PROGRESS_THRESHOLD_MS) {
					return;
				}
				const status = response?.status
					? `HTTP ${response.status}`
					: "network error";
				const policy =
					retryAfterMs === undefined
						? `jittered exponential backoff, capped at ${formatSleepDuration(CHATGPT_RATE_LIMIT_MAX_DELAY_MS)}`
						: `server Retry-After, capped at ${formatSleepDuration(CHATGPT_RATE_LIMIT_MAX_RETRY_AFTER_MS)}`;
				chatGptDiagnostic(
					`rate limit/backoff on ${method} ${chatGptEndpointRoute(path)}: ${status}; waiting ${formatSleepDuration(delayMs)} before ${attempt + 1 === maxAttempts ? "final " : ""}retry ${attempt + 1}/${maxAttempts} (${policy})`,
				);
				await emit?.({
					type: "PROGRESS",
					message: `ChatGPT is slowing down requests; waiting ${formatUserWait(delayMs)} before continuing`,
				});
			},
			request: async () => {
				try {
					const result = await fetchOnce(path, {
						method,
						body,
						parseJson,
						projection,
					});
					if (
						captureResult &&
						capture &&
						!isChatGptRetryableStatus(result.status)
					) {
						// Projected usage reads name provider ids in the path; capture
						// them under a route template so no raw id reaches a fixture.
						const capturePath = projection ? usageCaptureRoute(path) : path;
						// Their bodies carry raw ids too (the connector needs them in
						// memory); capture a copy with ids and cursors replaced.
						const captureBody = projection
							? usageCaptureBody(result.json)
							: result.json;
						capture.captureHttp(`${method}-${capturePath}`, captureBody, {
							status: result.status,
							path: capturePath,
							method,
						});
					}
					return result;
				} catch (err) {
					const m = err instanceof Error ? err.message : String(err);
					throw new Error(`apiFetch network error on ${method} ${path}: ${m}`, {
						cause: err,
					});
				}
			},
			// A feature-specific refusal can be classified by the memories stream.
			// retryHttp does not retry a 403 even when shouldAbort returns false.
			shouldAbort: (result) =>
				result.status === 401 ||
				(result.status === 403 &&
					!(
						method === "GET" &&
						path === MEMORIES_PATH &&
						isOrdinaryMemoriesRefusal(result)
					)),
		}).catch((err: unknown) => {
			if (err instanceof TerminalHttpStatusError) {
				throw new Error(
					`apiFetch got ${err.status} on ${method} ${path} (auth - not retryable)`,
				);
			}
			if (err instanceof RetryExhaustedError) {
				if (plannedProviderBudgetDefer) {
					throw plannedProviderBudgetDefer;
				}
				const cause = err.originalCause;
				const status =
					cause &&
					typeof cause === "object" &&
					"status" in cause &&
					typeof cause.status === "number"
						? cause.status
						: null;
				throw new ChatGptRecoverableRetryExhaustedError(
					status
						? `apiFetch got ${status} on ${method} ${path} after retry budget exhausted`
						: `apiFetch retry budget exhausted on ${method} ${path}: ${err.message}`,
					{
						class: classifyRetryExhaustedStatus(status),
						httpStatus: status,
						hasStructuredResponse:
							typeof cause === "object" &&
							cause !== null &&
							"json" in cause &&
							isChatGptJsonObject(cause.json),
						networkPressure: makeChatGptNetworkPressureDiagnostic({
							attempts: err.attempts,
							cause,
							method,
							path,
						}),
					},
				);
			}
			throw err;
		});
	}

	return {
		auth,
		fetch(
			path: string,
			{
				method = "GET",
				body,
				laneContext,
				projection,
			}: {
				method?: string;
				body?: unknown;
				laneContext?: AdaptiveLaneRunContext | undefined;
				projection?: ChatGptUsageProjection | undefined;
			} = {},
		): Promise<ChatGptFetchResult> {
			return fetchWithRetry(path, {
				method,
				body,
				laneContext,
				parseJson: true,
				captureResult: true,
				projection,
			});
		},
		async fetchBatch(
			ids: readonly string[],
			{
				laneContext,
			}: { laneContext?: AdaptiveLaneRunContext | undefined } = {},
		): Promise<ChatGptFetchResult[]> {
			const conversationIds = Array.from(ids);
			if (conversationIds.length > CHATGPT_CONVERSATION_BATCH_MAX_IDS) {
				throw new Error(
					`chatgpt_batch_detail_over_cap: got ${conversationIds.length} ids, max ${CHATGPT_CONVERSATION_BATCH_MAX_IDS}`,
				);
			}
			if (conversationIds.length === 0) {
				return [];
			}
			const result = await fetchWithRetry("/conversations/batch", {
				// The full mapping, hidden nodes included. The web app sends
				// `false` when it needs only the conversation's metadata.
				body: { conversation_ids: conversationIds, include_full_history: true },
				captureResult: true,
				laneContext,
				method: "POST",
				parseJson: true,
			});
			const json = result.json as unknown;
			if (result.status !== 200 || !Array.isArray(json)) {
				throw new Error(
					`chatgpt_batch_detail_unavailable: status=${result.status}`,
				);
			}
			return json
				.filter(
					(item): item is ChatGptFetchResult["json"] =>
						item !== null && typeof item === "object" && !Array.isArray(item),
				)
				.map((item) => ({
					...(result.headers ? { headers: result.headers } : {}),
					json: item,
					...(result.providerFetchMs === undefined
						? {}
						: { providerFetchMs: result.providerFetchMs / json.length }),
					status: result.status,
				}));
		},
		async fetchStatus(
			path: string,
			{ method = "GET", body }: { method?: string; body?: unknown } = {},
		): Promise<Pick<ChatGptFetchResult, "headers" | "status">> {
			const result = await fetchWithRetry(path, {
				method,
				body,
				parseJson: false,
				captureResult: false,
			});
			return {
				status: result.status,
				...(result.headers ? { headers: result.headers } : {}),
			};
		},
	};
}

function isChatGptSideEffectProbeEnabled(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	const value = env[CHATGPT_SIDE_EFFECT_PROBE_ENV]?.trim().toLowerCase();
	return value === "1" || value === "true" || value === "only";
}

interface ChatGptConversationProbeItem {
	create_time: number | null;
	current_node: string | null;
	id: string | null;
	index: number;
	update_time: number | null;
}

interface ChatGptSideEffectProbeResult {
	after1?: ChatGptConversationProbeItem[];
	after2?: ChatGptConversationProbeItem[];
	before?: ChatGptConversationProbeItem[];
	detail?: {
		create_time: number | null;
		current_node: string | null;
		status: number;
		update_time: number | null;
	};
	ok: boolean;
	stage?: string;
	status?: number;
	target_id?: string | null;
}

function sameOrder(
	a: ChatGptConversationProbeItem[],
	b: ChatGptConversationProbeItem[],
): boolean {
	return (
		a.map((item) => item.id).join("\n") === b.map((item) => item.id).join("\n")
	);
}

function findProbeItem(
	items: ChatGptConversationProbeItem[] | undefined,
	id: string | null | undefined,
): ChatGptConversationProbeItem | null {
	if (!id) {
		return null;
	}
	return items?.find((item) => item.id === id) ?? null;
}

function formatProbeFailure(result: ChatGptSideEffectProbeResult): string {
	const status = result.status ? ` (HTTP ${result.status})` : "";
	return `ChatGPT side-effect probe could not complete at ${result.stage ?? "unknown"}${status}`;
}

function formatProbeValue(value: number | string | boolean | null): string {
	return value === null ? "null" : String(value);
}

function formatProbeIndex(value: number | null): string {
	return value === null ? "missing" : String(value);
}

function probeValueChanged<T>(before: T, after1: T, after2: T): boolean {
	return before !== after1 || before !== after2;
}

function getProbeTargets(result: ChatGptSideEffectProbeResult): {
	after1Target: ChatGptConversationProbeItem | null;
	after2Target: ChatGptConversationProbeItem | null;
	beforeTarget: ChatGptConversationProbeItem | null;
	targetId: string | null;
} {
	const before = result.before ?? [];
	const targetId = result.target_id ?? before[0]?.id ?? null;
	return {
		targetId,
		beforeTarget: findProbeItem(before, targetId),
		after1Target: findProbeItem(result.after1, targetId),
		after2Target: findProbeItem(result.after2, targetId),
	};
}

export function summarizeChatGptSideEffectProbe(
	result: ChatGptSideEffectProbeResult,
): string {
	if (!result.ok) {
		return formatProbeFailure(result);
	}

	const before = result.before ?? [];
	const after1 = result.after1 ?? [];
	const after2 = result.after2 ?? [];
	const { after1Target, after2Target, beforeTarget, targetId } =
		getProbeTargets(result);
	const beforeUpdate = beforeTarget?.update_time ?? null;
	const after1Update = after1Target?.update_time ?? null;
	const after2Update = after2Target?.update_time ?? null;
	const beforeNode = beforeTarget?.current_node ?? null;
	const after1Node = after1Target?.current_node ?? null;
	const after2Node = after2Target?.current_node ?? null;
	const detailNode = result.detail?.current_node ?? null;
	const orderChangedAfter1 = !sameOrder(before, after1);
	const orderChangedAfter2 = !sameOrder(before, after2);
	const indexBefore = beforeTarget?.index ?? null;
	const indexAfter1 = after1Target?.index ?? null;
	const indexAfter2 = after2Target?.index ?? null;
	const updateChanged = probeValueChanged(
		beforeUpdate,
		after1Update,
		after2Update,
	);
	const nodeChanged = probeValueChanged(beforeNode, after1Node, after2Node);

	return [
		"ChatGPT side-effect probe result:",
		`target=${targetId ?? "none"}`,
		`detail_http=${result.detail?.status ?? "none"}`,
		`index=${formatProbeIndex(indexBefore)}>${formatProbeIndex(indexAfter1)}>${formatProbeIndex(indexAfter2)}`,
		`update_time=${formatProbeValue(beforeUpdate)}>${formatProbeValue(after1Update)}>${formatProbeValue(after2Update)}`,
		`current_node=${formatProbeValue(beforeNode)}>${formatProbeValue(after1Node)}>${formatProbeValue(after2Node)}`,
		`detail_current_node=${detailNode ?? "null"}`,
		`order_changed=${orderChangedAfter1 || orderChangedAfter2}`,
		`update_time_changed=${updateChanged}`,
		`current_node_changed=${nodeChanged}`,
	].join(" ");
}

async function runChatGptSideEffectProbe({
	api,
	emit,
	page,
}: {
	api: ChatGptApi;
	emit: CollectContext["emit"];
	page: Page;
}): Promise<void> {
	await emit({
		type: "PROGRESS",
		stream: "conversations",
		message: "Running a read-only ChatGPT check instead of collecting data",
	});
	chatGptDiagnostic(
		"side-effect probe enabled; running one GET-only list/detail/list comparison and skipping collection",
	);
	const auth = await api.auth();
	const result = (await page.evaluate(`(async () => {
    const accessToken = ${JSON.stringify(auth.accessToken)};
    const deviceId = ${JSON.stringify(auth.deviceId)};
    const metadata = (value, index) => {
      const item = value && typeof value === "object" ? value : {};
      return {
        index,
        id: typeof item.id === "string" ? item.id : null,
        create_time: typeof item.create_time === "number" ? item.create_time : null,
        update_time: typeof item.update_time === "number" ? item.update_time : null,
        current_node: typeof item.current_node === "string" ? item.current_node : null,
      };
    };
    const pickList = (json) => {
      const body = json && typeof json === "object" ? json : {};
      const items = Array.isArray(body.items) ? body.items : [];
      return items.slice(0, 5).map((item, index) => metadata(item, index));
    };
    const getJson = async (path) => {
      const headers = {
        accept: "*/*",
        authorization: "Bearer " + accessToken,
        "oai-language": "en-US",
      };
      if (deviceId) {
        headers["oai-device-id"] = deviceId;
      }
      const res = await fetch("https://chatgpt.com/backend-api" + path, {
        credentials: "include",
        headers,
        method: "GET",
      });
      let json = null;
      if (res.ok) {
        try {
          json = await res.json();
        } catch {
          json = null;
        }
      }
      return { status: res.status, json };
    };

    if (!accessToken) {
      return { ok: false, stage: "auth_extract" };
    }

    const beforeRes = await getJson("/conversations?offset=0&limit=5&order=updated");
    if (beforeRes.status !== 200) {
      return { ok: false, stage: "before_list", status: beforeRes.status };
    }
    const before = pickList(beforeRes.json);
    const target = before[0];
    if (!target || !target.id) {
      return { ok: false, stage: "select_target", before };
    }

    const detailRes = await getJson("/conversation/" + encodeURIComponent(target.id));
    const detailBody = detailRes.json && typeof detailRes.json === "object" ? detailRes.json : {};
    const detail = {
      status: detailRes.status,
      create_time: typeof detailBody.create_time === "number" ? detailBody.create_time : null,
      update_time: typeof detailBody.update_time === "number" ? detailBody.update_time : null,
      current_node: typeof detailBody.current_node === "string" ? detailBody.current_node : null,
    };

    const after1Res = await getJson("/conversations?offset=0&limit=5&order=updated");
    if (after1Res.status !== 200) {
      return {
        ok: false,
        stage: "after1_list",
        status: after1Res.status,
        before,
        detail,
        target_id: target.id,
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const after2Res = await getJson("/conversations?offset=0&limit=5&order=updated");
    if (after2Res.status !== 200) {
      return {
        ok: false,
        stage: "after2_list",
        status: after2Res.status,
        before,
        after1: pickList(after1Res.json),
        detail,
        target_id: target.id,
      };
    }

    return {
      ok: true,
      before,
      after1: pickList(after1Res.json),
      after2: pickList(after2Res.json),
      detail,
      target_id: target.id,
    };
  })()`)) as ChatGptSideEffectProbeResult;

	chatGptDiagnostic(summarizeChatGptSideEffectProbe(result));
	await emit({
		type: "PROGRESS",
		stream: "conversations",
		message: "ChatGPT check finished",
	});
}

// ─── Per-stream helpers ────────────────────────────────────────────────

/**
 * Messages whose text exists but cannot be stored, by reason. The record is
 * emitted with `content` and `blob_ref` absent (a field-level omission): no gap,
 * no skip key, and nothing withheld. The run discloses the aggregate count.
 */
export interface OmittedMessageContentTally {
	/** Over the inline cap on a host with no blob spool (PageShim). */
	host_blob_unavailable: number;
	/** JSON-encoded text over the 32 MiB blob cap, which no host can store. */
	exceeds_host_blob_cap: number;
}

export function createOmittedMessageContentTally(): OmittedMessageContentTally {
	return { host_blob_unavailable: 0, exceeds_host_blob_cap: 0 };
}

function reportOmittedMessageContent(tally: OmittedMessageContentTally): void {
	const total = tally.host_blob_unavailable + tally.exceeds_host_blob_cap;
	if (total === 0) return;
	chatGptDiagnostic(
		`message_content_omitted: ${total} message(s) were emitted without content because the text cannot be stored ` +
			`(host_blob_unavailable=${tally.host_blob_unavailable}, exceeds_host_blob_cap=${tally.exceeds_host_blob_cap})`,
	);
}

/** Per-run dependency bag threaded through every emit-path helper. Mirrors
 *  the amazon/chase pattern: one stable bag so collect() becomes pure
 *  orchestration and the helpers are individually testable. */
export {
	NOT_FOUND_ID_MAX_LENGTH,
	NOT_FOUND_TRACKED_MAX,
} from "./detail-not-found.ts";

export interface StreamDeps {
	api: ChatGptApi;
	checkMemoriesSession?: () => Promise<boolean>;
	/**
	 * The run's `emittedAt` (read once per run), used for every STATE
	 * timestamp. Replay returns recorded clock values in read order, so a fresh
	 * clock read late in a run gets a different value whenever replay reads the
	 * clock a different number of times, and `final_state` stops matching.
	 */
	emittedAt?: string;
	/** Optional clock seam for deterministic list retry tests. */
	sleep?: (milliseconds: number) => Promise<void>;
	detailGaps?: CollectContext["detailGaps"];
	emit: CollectContext["emit"];
	emitRecord: (
		stream: string,
		data: RecordData,
		options?: { beforeEmit?: () => Promise<void> },
	) => Promise<void>;
	/** Mirrors the runtime's resource/time selection gate before metadata is built. */
	isRecordSelected?: CollectContext["isRecordSelected"];
	/** Chats this run set out to read and those it did read, over all its passes. */
	chatReads?: { listed: Set<string>; read: Set<string> };
	/** Rows a start date or the saved position kept out of the search list. */
	leftOutBySearch?: {
		old: Set<string>;
		undated: Map<string, ConversationListItem>;
	};
	/** Message record ids (`messageRecordId`) already emitted by earlier detail work in this run. */
	emittedMessageIdsThisRun?: Set<string>;
	/** Run-scoped count of messages emitted without `content` (see OmittedMessageContentTally). */
	omittedMessageContent?: OmittedMessageContentTally;
	/** Source parent node id each message was emitted with this run, by record id; a run keeps the first one. */
	emittedMessageParentsThisRun?: Map<string, string | null>;
	/** The run's 404/410 detail answers and the obligations it inherited; see detail-not-found.ts. */
	detailNotFound?: DetailNotFoundTracker;
	// Run-scoped accumulator for served 429s seen OUTSIDE the detail lane (list
	// pagination + the non-detail streams). Read once when the detail phase starts
	// to seed its density tracker, so the run carries pre-detail source pressure
	// forward instead of resetting the budget to zero. A holder object (not a bare
	// number) so the count `createChatGptApi` increments is visible by reference.
	preDetailPressure?: ChatGptPreDetailPressure;
	/** Search pages pipelined on a full list walk. Unset or 1 walks strictly in order. */
	conversationSearchPrefetchPages?: number;
	/** Replaces CONVERSATION_LIST_LIMIT in a test of a list that never ends. */
	conversationListLimit?: number;
	/** One pressure envelope across forward cursors, verification, and backlog re-list. */
	searchRecovery?: ReturnType<typeof conversationSearchRecovery>;
	progress: CollectContext["progress"];
	providerBudget?: ProviderBudgetController | null;
	/**
	 * SLVP-ideal §4.3: when true, `runConversationsAndMessagesStreams` MUST run
	 * the gap-recovery pass then return before any forward walk / list-phase
	 * fetches. Prevents the recovery lane from re-pressuring the source the
	 * source-pressure cooldown is protecting (§4.4 mandatory sequencing guard).
	 * Threaded from CollectContext.recoveryOnly → collect() → StreamDeps.
	 */
	recoveryOnly?: boolean;
	requestDetailGapPage?: CollectContext["requestDetailGapPage"];
	requested: CollectContext["requested"];
	// Run-scoped bounded-run cap shared across the gap-recovery pass and the
	// forward-walk pass, so a large recovery backlog plus new conversations are
	// bounded together. Absent means helpers fall back to the connector defaults;
	// tests can pass an empty budget object to exercise the no-cap primitive.
	runBudget?: ChatGptRunBudget;
	/** Run-scoped latch so the batch-fallback diagnostic logs once per run, not once per detail pass. */
	batchFallbackLog?: ChatGptBatchFallbackLog;
	/**
	 * Set by `conversationDetailOnlyDeps`: the detail is fetched only to fill the
	 * `conversations` record (branch message count, model counts). No message
	 * record, blob or `messages` DETAIL_GAP is produced from it.
	 */
	conversationDetailOnly?: boolean;
	/**
	 * Set with `conversationDetailOnly`: told, per conversation, whether its
	 * detail is settled (read, or a definite 404/410) or must be retried by a
	 * later run (any other failure to read it). A conversation the pass never
	 * reached (a deferral) is reported as neither.
	 */
	reportConversationDetail?: (
		c: ConversationListItem,
		outcome: "settled" | "retry",
	) => Promise<void>;
}

/** The `fetched_at` a STATE cursor stores: the run's emittedAt. */
function stateFetchedAt(deps: Pick<StreamDeps, "emittedAt">): string {
	return deps.emittedAt ?? nowIso();
}

/**
 * The clock the messages STATE reads for `pacing_recorded_at_ms`: the run's
 * emittedAt, for the reason `StreamDeps.emittedAt` gives. The warm-start
 * staleness guard then measures from the start of the run that learned the
 * interval, which can only make a learned interval look older, never fresher.
 */
function statePacingClock(deps: Pick<StreamDeps, "emittedAt">): () => number {
	const emittedAtMs =
		deps.emittedAt === undefined ? Number.NaN : Date.parse(deps.emittedAt);
	return Number.isFinite(emittedAtMs) ? () => emittedAtMs : Date.now;
}

/** Mutable holder shared by the recovery and forward detail passes of one run. */
export interface ChatGptBatchFallbackLog {
	logged: boolean;
}

/** Mutable holder for the run-scoped served 429s outside the detail lane. */
export interface ChatGptPreDetailPressure {
	rateLimited: number;
	// When the latest server Retry-After wait among them ends (Date.now() ms).
	retryAfterUntilMs?: number;
}

/** Counts one served 429 outside the detail lane and keeps its Retry-After. */
export function recordChatGptUnlanedRateLimit(
	pressure: ChatGptPreDetailPressure,
	retryAfterWaitMs: number | undefined,
): void {
	pressure.rateLimited += 1;
	if (retryAfterWaitMs === undefined) return;
	pressure.retryAfterUntilMs = Math.max(
		pressure.retryAfterUntilMs ?? 0,
		Date.now() + retryAfterWaitMs,
	);
}

const MEMORIES_PATH = "/memories?include_memory_entries=true";

function isOrdinaryMemoriesRefusal(result: ChatGptFetchResult): boolean {
	if (
		result.hasAuthChallenge ||
		result.headers?.["retry-after"] !== undefined ||
		result.headers?.["cf-mitigated"] !== undefined ||
		!isChatGptJsonObject(result.json)
	) {
		return false;
	}
	const { error } = result.json;
	const errorEnvelope = isChatGptJsonObject(error) ? error : null;
	const nestedDetails = [result.json.details, errorEnvelope?.details].filter(
		isChatGptJsonObject,
	);
	const codes = [result.json, errorEnvelope, ...nestedDetails]
		.flatMap((envelope) => {
			const type = envelope?.type;
			const neutralType =
				type === "error" ||
				type === "api_error" ||
				type === "invalid_request_error";
			return [
				envelope?.code,
				envelope?.error_code,
				neutralType ? undefined : type,
			];
		})
		.filter((code) => code !== undefined && code !== null);
	const isPolicyCode = (code: unknown) =>
		typeof code === "string" &&
		/^(?:memory|memories)_(?:disabled|not_enabled|blocked_by_policy)$/u.test(
			code,
		);
	// A competing concrete code keeps the refusal on the connection failure path.
	if (codes.length > 0) return codes.every(isPolicyCode);

	const message = errorEnvelope ? errorEnvelope.message : error;
	if (typeof message !== "string") return false;
	const description = message.replace(/[_-]+/gu, " ");
	if (
		CHATGPT_MANUAL_ACTION_RE.test(description) ||
		/\b(?:two factor|manual action|verification|authentication|auth required|insufficient scope|credentials?|signed out|security check|unauthori[sz]ed|(?:sign|log) ?in required|(?:invalid|expired|missing) token|token (?:is )?(?:expired|invalid|missing|required)|session (?:has |is )?(?:expired|invalid|required)|throttl\w*|rate limit\w*|too many requests)\b/iu.test(
			description,
		)
	) {
		return false;
	}

	return /\b(?:(?:memor(?:y|ies)) (?:is |are )?(?:disabled|not enabled)|blocked by (?:workspace|account) (?:security )?policy|memor(?:y|ies) (?:is |are )?blocked for this account)\b/iu.test(
		message,
	);
}

/**
 * Fetch /memories and emit one record per entry.
 *
 * Invariants:
 *   - On http !== 200, emits a SKIP_RESULT and no records, no STATE, no coverage.
 *   - On a 200 whose body fails to parse or has the wrong shape, emits a
 *     `parse_error` SKIP_RESULT — distinct from `http_error` — and no
 *     records, no STATE, no coverage: an unreadable/wrong-shape body is not a
 *     proven-empty list.
 *   - On success, emits records in list order, then a STATE heartbeat and a
 *     DETAIL_COVERAGE. `considered` counts every raw entry the source listed;
 *     `covered` counts only entries actually emitted — a listed entry with no
 *     usable id (`buildMemoryRecord` returns `null`) is neither emitted nor
 *     suppressed-as-unchanged (there is no fingerprint gate here), so it is
 *     NOT counted toward `covered`. This deliberately leaves
 *     `considered > covered` on a run with any rejected entry, so the run
 *     reads `partial` rather than falsely `complete`
 *     (`DetailCoverageParams.covered`'s documented contract) — a bounded
 *     `shape_check_failed` PROGRESS diagnostic is also emitted per rejected entry so
 *     the drop is diagnosable, not silent.
 */
export async function runMemoriesStream(deps: StreamDeps): Promise<void> {
	deps.emit({
		type: "PROGRESS",
		stream: "memories",
		message: "Fetching memories",
	});
	let response: ChatGptFetchResult;
	try {
		response = await deps.api.fetch(MEMORIES_PATH);
	} catch (error) {
		// A structured server error for this read is local to memories.
		// Keep ambiguous replies, rate limits and session errors run-wide.
		if (
			!(error instanceof ChatGptRecoverableRetryExhaustedError) ||
			error.httpStatus === null ||
			error.httpStatus < 500 ||
			error.httpStatus >= 600 ||
			!error.hasStructuredResponse ||
			error.networkPressure?.retry_after_ms !== undefined
		) {
			throw error;
		}
		response = { status: error.httpStatus, json: null };
	}
	if (response.status === 403) {
		const stillSignedIn =
			isOrdinaryMemoriesRefusal(response) &&
			(await deps.checkMemoriesSession?.().catch(() => false));
		if (stillSignedIn !== true) {
			throw new Error(
				`apiFetch got 403 on GET ${MEMORIES_PATH} (auth - not retryable)`,
			);
		}
		deps.emit({
			type: "SKIP_RESULT",
			stream: "memories",
			reason: "not_available",
			message: "Memories are unavailable through the current connection",
			recovery_hint: { action: "retry_by_runtime", retryable: true },
			diagnostics: { http_status: 403 },
		});
		return;
	}
	const classified = classifyChatGptListPage<RawMemoryEntry>(response, {
		stream: "memories",
		endpointLabel: "memories fetch",
		page: 0,
		listKeys: ["memories", "items"],
	});
	if (!classified.ok) {
		deps.emit(classified.skip);
		return;
	}
	const { items: entries } = classified;
	let covered = 0;
	for (const m of entries) {
		const rec = buildMemoryRecord(m);
		if (rec) {
			await deps.emitRecord("memories", rec);
			covered += 1;
		} else {
			emitChatGptShapeCheckFailed("memories", m, "missing id");
		}
	}
	deps.emit({
		type: "STATE",
		stream: "memories",
		cursor: { fetched_at: stateFetchedAt(deps) },
	});
	deps.emit(
		buildChatGptRejectAwareFullScanCoverageMessage(
			"memories",
			entries.length,
			covered,
		),
	);
}

/**
 * Fetch for a stream the account may not offer. The live client throws on 403
 * and on an exhausted retry budget. These streams run before conversations, so
 * those end this stream only: the skip is reported and the answer is null. A
 * 401 or a planned budget deferral still ends the run.
 */
async function fetchOptionalStream(
	deps: StreamDeps,
	stream: string,
	endpointLabel: string,
	path: string,
): Promise<ChatGptFetchResult | null> {
	try {
		return await deps.api.fetch(path);
	} catch (err) {
		const forbidden =
			err instanceof Error && /^apiFetch got 403 /.test(err.message);
		if (!forbidden && !(err instanceof ChatGptRecoverableRetryExhaustedError))
			throw err;
		deps.emit({
			type: "SKIP_RESULT",
			stream,
			reason: forbidden ? "not_available" : "http_error",
			message: `${endpointLabel} ${err.message}`,
			recovery_hint: forbidden
				? { action: "not_retriable", retryable: false }
				: { action: "retry_by_runtime", retryable: true },
		});
		return null;
	}
}

/**
 * Fetch /user_system_messages and emit at most one custom_instructions
 * record (there is only one per user). 404/403 → SKIP "not_available";
 * other non-200 → SKIP "http_error".
 *
 * A 200 with an unreadable body (see isUnreadableJsonBody) is NOT a genuine
 * "user cleared their instructions" state: `buildCustomInstructionsRecord`
 * treats `res.json` as `{}` when it's falsy, so a malformed body previously
 * built the exact same all-null-field record a real cleared-instructions
 * account would produce — and that synthetic record would pass the
 * fingerprint gate, advance STATE, and (on a second run) silently prune the
 * prior fingerprint as if the clear were genuinely observed. A `parse_error`
 * SKIP_RESULT now short-circuits before any of that: no record, no
 * fingerprint/STATE advancement. A genuinely empty/cleared body (a real 200
 * whose fields are actually null/absent) still builds and evaluates the
 * record exactly as before — it remains representable and, via the
 * fingerprint gate, distinguishable from a byte-identical no-op re-emit.
 */
export async function runCustomInstructionsStream(
	deps: StreamDeps,
	state: CollectContext["state"] = {},
): Promise<void> {
	deps.emit({
		type: "PROGRESS",
		stream: "custom_instructions",
		message: "Fetching custom instructions",
	});
	const res = await fetchOptionalStream(
		deps,
		"custom_instructions",
		"user_system_messages",
		"/user_system_messages",
	);
	if (!res) return;
	if (res.status === 404 || res.status === 403) {
		deps.emit({
			type: "SKIP_RESULT",
			stream: "custom_instructions",
			reason: "not_available",
			message: `user_system_messages http ${res.status}`,
			recovery_hint: { action: "not_retriable", retryable: false },
		});
		return;
	}
	if (res.status !== 200) {
		deps.emit({
			type: "SKIP_RESULT",
			stream: "custom_instructions",
			reason: "http_error",
			message: `user_system_messages http ${res.status}`,
			recovery_hint: { action: "retry_by_runtime", retryable: true },
			diagnostics: { http_status: res.status },
		});
		return;
	}
	if (isUnreadableJsonBody(res)) {
		deps.emit({
			type: "SKIP_RESULT",
			stream: "custom_instructions",
			reason: "parse_error",
			message: "user_system_messages http 200 with an unreadable body",
			recovery_hint: { action: "retry_by_runtime", retryable: true },
			diagnostics: { http_status: res.status },
		});
		return;
	}
	// `/user_system_messages` returns the full custom-instructions body every run.
	// The record carries a stable synthetic id and no run-clock field, so a
	// per-record fingerprint over the whole body is the exact "did the source
	// move?" gate. Without it, this single record re-versions on every run even
	// when the user never edits their instructions (the dashboard's
	// custom_instructions churn was 100% byte-identical no-op re-emit).
	const fingerprintCursor = openFingerprintCursor(state.custom_instructions);
	const record = buildCustomInstructionsRecord(
		res.json as RawCustomInstructionsBody,
	);
	if (fingerprintCursor.shouldEmit(record)) {
		await deps.emitRecord("custom_instructions", record);
	}
	deps.emit({
		type: "STATE",
		stream: "custom_instructions",
		cursor: {
			fetched_at: stateFetchedAt(deps),
			fingerprints: fingerprintCursor.toState(),
		},
	});
	// A singleton full scan: the account has exactly one custom-instructions
	// boundary, and reaching here means it was successfully observed (readable
	// 200, not merely absent per the not_available/http_error/parse_error
	// returns above). `covered` is 1 whether this run emitted a fresh record
	// or the fingerprint gate suppressed it as byte-identical to last run —
	// both are genuinely-observed outcomes, same contract as the fingerprinted
	// full-scan streams above. Without this the console had no DETAIL_COVERAGE
	// for this stream at all and rendered "Coverage · unknown" even on a
	// clean, successful run (run_1786336482583: conversations/messages/
	// memories/shared_conversations all reported complete while this stream
	// reported nothing).
	deps.emit(buildFullScanCoverageMessage("custom_instructions", 1));
}

const ACCOUNTS_CHECK_PATH = "/accounts/check/v4-2023-04-27";
// Set by the PageShim (mobile) entry, which added the plan when that host had
// no node:crypto, so the fingerprint gate had nothing to hash with there: the
// plan is emitted on every run without a fingerprint STATE.
const CHATGPT_ACCOUNT_PLAN_STATELESS_ENV =
	"PDPP_CHATGPT_ACCOUNT_PLAN_STATELESS";

/**
 * Fetch the accounts/check body the web app loads at startup and emit at most
 * one account_plan record per usable account: plan, renewal/expiry dates, and any
 * scheduled plan change. 404/403 → SKIP "not_available"; other non-200 →
 * SKIP "http_error".
 *
 * A 200 that is unreadable, or that names no account, is a `parse_error`:
 * no record and no fingerprint/STATE advancement, so a drifted response
 * shape never overwrites the last real plan with an all-null one.
 */
export async function runAccountPlanStream(
	deps: StreamDeps,
	state: CollectContext["state"] = {},
): Promise<void> {
	deps.emit({
		type: "PROGRESS",
		stream: "account_plan",
		message: "Fetching account plan",
	});
	const res = await fetchOptionalStream(
		deps,
		"account_plan",
		"accounts_check",
		ACCOUNTS_CHECK_PATH,
	);
	if (!res) return;
	if (res.status === 404 || res.status === 403) {
		deps.emit({
			type: "SKIP_RESULT",
			stream: "account_plan",
			reason: "not_available",
			message: `accounts_check http ${res.status}`,
			recovery_hint: { action: "not_retriable", retryable: false },
		});
		return;
	}
	if (res.status !== 200) {
		deps.emit({
			type: "SKIP_RESULT",
			stream: "account_plan",
			reason: "http_error",
			message: `accounts_check http ${res.status}`,
			recovery_hint: { action: "retry_by_runtime", retryable: true },
			diagnostics: { http_status: res.status },
		});
		return;
	}
	const records = isUnreadableJsonBody(res)
		? null
		: buildAccountPlanRecords(res.json as RawAccountsCheckBody);
	// The only place this stream decides between a complete inventory and a
	// skip. A record the schema would reject (e.g. an over-long id) is dropped
	// by emitRecord; without this check STATE and coverage would still claim it.
	if (
		!records ||
		records.some((record) => !validateRecord("account_plan", record).ok)
	) {
		deps.emit({
			type: "SKIP_RESULT",
			stream: "account_plan",
			reason: "parse_error",
			message: "accounts_check http 200 with no readable account",
			recovery_hint: { action: "retry_by_runtime", retryable: true },
			diagnostics: { http_status: res.status },
		});
		return;
	}
	if (process.env[CHATGPT_ACCOUNT_PLAN_STATELESS_ENV] === "1") {
		for (const record of records) await deps.emitRecord("account_plan", record);
		deps.emit(buildFullScanCoverageMessage("account_plan", records.length));
		return;
	}
	// Same gate as custom_instructions: a stable synthetic id and no run-clock
	// field, so the fingerprint suppresses a byte-identical re-emit.
	const fingerprintCursor = openFingerprintCursor(state.account_plan);
	for (const record of records) {
		if (fingerprintCursor.shouldEmit(record))
			await deps.emitRecord("account_plan", record);
	}
	deps.emit({
		type: "STATE",
		stream: "account_plan",
		cursor: {
			fetched_at: stateFetchedAt(deps),
			fingerprints: fingerprintCursor.toState(),
		},
	});
	deps.emit(buildFullScanCoverageMessage("account_plan", records.length));
}

/**
 * Reconcile the current branch we walked against the branch the conversation
 * actually declares, and surface a shortfall as a gap rather than a silent pass.
 *
 * ChatGPT does NOT hand us an independent provider total. The conversation
 * count is derived from the detail mapping, while message records pass through
 * runtime selection and schema validation. `processConversationDetail` now
 * builds both outputs from the records that pass those same gates. This count
 * check is therefore a local consistency invariant, not provider completeness
 * evidence.
 *
 * The real provider assertion is structural: `current_node` plus each node's
 * `parent` pointer declare a chain, and `flattenTreeCurrentBranch` walks it by
 * following parents until one is absent from the mapping. That walk STOPS
 * SILENTLY on a missing parent. A truncated payload therefore yields a short
 * branch. The connector records a bounded filter note when its own output
 * omits branch nodes and points `current_node` to the emitted tip. This check
 * still catches an upstream truncation because it walks the original provider
 * mapping, before the connector applies its output filters.
 *
 * So the reconciliation is against the graph's own claims:
 *   - `current_node` must be present in the mapping. If the tip is absent, the
 *     branch we walked is not the branch the conversation says it is on.
 *   - The chain must terminate at a real root (a node with no parent), not at a
 *     dangling pointer into a node the payload did not include.
 *
 * Both are provider-asserted facts measured at the payload boundary. Live
 * reconciliation over 5,821 collected conversations:
 * counting on-branch messages matched the declared count for 5,815 exactly and
 * NEVER exceeded it, so equality is the right contract and a shortfall is real.
 *
 * Each finding is reported as a record-level diagnostic, the same as
 * `empty_detail`, and returns true so the caller records a durable
 * `branch_structurally_incomplete` DETAIL_GAP: a successful fetch of a graph
 * that declares missing earlier history is not a hydrated conversation. It is
 * not a SKIP_RESULT: a stream-level skip tells the host the whole `messages`
 * stream is unavailable, and Desktop then drops every message of the run
 * because of one conversation.
 */
async function emitBranchReconciliation(
	mapping: Record<string, ChatGptNode>,
	currentNode: string | null | undefined,
	emittedBranchCount: number,
): Promise<boolean> {
	if (!currentNode) {
		return false;
	}
	// Measured at the payload boundary, independently of what was emitted: does
	// the graph contain the tip it claims to be on?
	if (!mapping[currentNode]) {
		chatGptDiagnostic(
			`branch_tip_missing: a conversation declares a current_node its mapping does not contain; the branch is truncated (emitted_on_branch=${emittedBranchCount}, node_count=${Object.keys(mapping).length})`,
		);
		return true;
	}
	// Walk the declared parent chain to its end. A chain that ends on a node
	// whose `parent` names an id the mapping lacks was cut short upstream — the
	// branch continues in the provider's data but not in ours.
	const danglingParent = findDanglingBranchParent(mapping, currentNode);
	if (danglingParent === BRANCH_PARENT_CYCLE) {
		chatGptDiagnostic(
			`branch_cycle: a conversation's current-branch parent links form a cycle; the branch has no root (emitted_on_branch=${emittedBranchCount}, node_count=${Object.keys(mapping).length})`,
		);
		return true;
	}
	if (danglingParent !== null) {
		// The diagnostic carries no conversation or node id (the same form as
		// `empty_detail`).
		chatGptDiagnostic(
			`branch_truncated: a conversation has a current-branch node whose parent is absent from the mapping; earlier messages on this branch were not delivered (emitted_on_branch=${emittedBranchCount}, node_count=${Object.keys(mapping).length})`,
		);
		return true;
	}
	return false;
}

/**
 * Follow the current branch root-ward and return the first parent id the
 * mapping does not contain, or null when the chain terminates cleanly. Mirrors
 * `flattenTreeCurrentBranch`'s traversal — including its cycle guard — so the
 * two agree on what "the current branch" means.
 *
 * A parentless root needs no special case: `id = parent` sets `id` falsy and
 * the loop condition ends the walk, returning null. An explicit root check was
 * tried and removed as dead code — it changed the result on none of the 1,029
 * enumerated parent graphs over three nodes.
 */
function findDanglingBranchParent(
	mapping: Record<string, ChatGptNode>,
	currentNode: string,
): string | null {
	const visited = new Set<string>();
	let id: string | null | undefined = currentNode;
	while (id && mapping[id]) {
		// A revisited node means the parent links loop and never reach a root.
		if (visited.has(id)) return BRANCH_PARENT_CYCLE;
		visited.add(id);
		const parent: string | null | undefined = mapping[id]?.parent;
		if (parent && !mapping[parent]) {
			return parent;
		}
		id = parent;
	}
	return null;
}

/** Sentinel for `findDanglingBranchParent`: not a real node id. */
const BRANCH_PARENT_CYCLE = "\u0000branch-parent-cycle";

/**
 * Process a single fetched conversation detail payload: emit the merged
 * conversation record first, then emit messages along the current branch
 * (if the messages stream was requested).
 *
 * Parent-first emit order per Tranche C decision 2026-04-23 — matches the
 * rest of the connector fleet (amazon, chase, usaa, slack, codex). Consumers
 * that upsert conversations + messages see the conversation row before any
 * of its messages.
 *
 * When `detail.status !== 200` or the mapping is missing, emits a
 * record-level PROGRESS diagnostic on the messages stream (not a stream
 * SKIP_RESULT, which would drop every message of the run) and falls back to a
 * list-only conversation record (null detail) so the conversation itself
 * still lands downstream.
 */
export async function processConversationDetail(
	deps: StreamDeps,
	c: ConversationListItem,
	detail: ChatGptFetchResult,
	emitConversation: (
		c: ConversationListItem,
		detail: ConversationDetail | null,
	) => Promise<void>,
): Promise<ConversationDetailOutcome> {
	const processingStarted = performance.now();
	const reportProcessingTime = (): void => {
		(
			globalThis as typeof globalThis & {
				__pdppPageshimDetailProcessed?: (
					conversationId: string,
					processingMs: number,
				) => void;
			}
		).__pdppPageshimDetailProcessed?.(
			c.id,
			performance.now() - processingStarted,
		);
	};
	if (detail.fullHistoryUnavailable) {
		// The source answered for the conversation, but only with the view that
		// leaves out hidden nodes. Emit no message from it: the retryable gap
		// keeps the whole conversation owed.
		reportProcessingTime();
		await emitConversation(c, null);
		const reason = "detail_full_history_unavailable";
		if (!deps.conversationDetailOnly) {
			await deps.emit(makeIncompleteConversationDetailGap(c, reason));
		}
		return { complete: false, reason };
	}
	if (detail.status !== 200 || !detail.json?.mapping) {
		chatGptDiagnostic(
			`${detail.status === 200 ? "missing_mapping" : "http_error"}: a conversation detail returned http ${detail.status}`,
		);
		// Fall back to list-only conversation record. The record is not
		// hydrated: the retryable gap keeps the missing messages owed.
		reportProcessingTime();
		await emitConversation(c, null);
		const reason =
			detail.status === 200 ? "detail_mapping_missing" : "detail_http_error";
		if (!deps.conversationDetailOnly) {
			await deps.emit(makeIncompleteConversationDetailGap(c, reason));
		}
		return { complete: false, reason };
	}
	const { mapping } = detail.json;
	const currentNode = detail.json.current_node || c.current_node;
	const currentBranch = flattenTreeCurrentBranch(mapping, currentNode);
	const currentBranchIds = new Set(currentBranch.map((x) => x.nodeId));
	const branchOrder = new Map(
		currentBranch.map((entry, index) => [entry.nodeId, index]),
	);
	// `alreadyEmitted` rows were emitted earlier in this run. They still count
	// toward unrepresentable-content accounting and conversation metadata; only
	// the record emit is skipped, so a repeat detail cannot blank the branch tip.
	const candidates: {
		blob: { ref: MessageBlobRef; spoolDir: string } | null;
		nodeId: string;
		msg: RecordData;
		onBranch: boolean;
		alreadyEmitted: boolean;
	}[] = [];
	const candidateIds = new Set<string>();
	let filteredBranchCount = 0;
	let filteredBySelection = 0;
	let filteredByShape = 0;
	let filteredAsDuplicate = 0;
	let filteredAsNonMessage = 0;
	let rejectedByShapeAnywhere = 0;
	const omitted =
		deps.omittedMessageContent ?? createOmittedMessageContentTally();
	// A detail fetched only for the conversations stream builds the same branch
	// counts from the same filters, but selects, spools and emits no message.
	const emitMessages = deps.conversationDetailOnly !== true;
	// Messages the source cannot represent: the unknown-shape fallback cut (see
	// source-unrepresentable.ts).
	// TODO(pdpp-runtime-permanent-gap): replace with DETAIL_GAP{retryable:false, reason:"source_unrepresentable"} + gap_keys once the build loop's runtime change lands.
	let unrepresentableMessages = 0;
	let currentNodeFilteredReason:
		| "selection"
		| "shape"
		| "duplicate"
		| "non_message"
		| null = null;
	const alreadyEmittedIds = deps.emittedMessageIdsThisRun ?? new Set<string>();
	const emittedParents =
		deps.emittedMessageParentsThisRun ?? new Map<string, string | null>();
	for (const [nodeId, node] of Object.entries(mapping)) {
		const onBranch = currentBranchIds.has(nodeId);
		const extracted = extractMessageWithBlob(nodeId, node, c.id, onBranch);
		const msg = extracted.record;
		if (!msg?.role) {
			if (onBranch) {
				filteredBranchCount += 1;
				filteredAsNonMessage += 1;
				if (nodeId === currentNode) currentNodeFilteredReason = "non_message";
			}
			continue;
		}

		// A node id can recur in another conversation (forks copy nodes), so the
		// run-wide "already emitted" identity is the record id, which is scoped by
		// conversation.
		const messageId =
			typeof msg.id === "string" ? messageRecordId(c.id, msg.id) : null;
		if (messageId && candidateIds.has(messageId)) {
			if (onBranch) {
				filteredBranchCount += 1;
				filteredAsDuplicate += 1;
				if (nodeId === currentNode) currentNodeFilteredReason = "duplicate";
			}
			continue;
		}
		if (
			emitMessages &&
			deps.isRecordSelected &&
			!deps.isRecordSelected("messages", toMessageRecord(msg, c.id))
		) {
			if (onBranch) {
				filteredBranchCount += 1;
				filteredBySelection += 1;
				if (nodeId === currentNode) currentNodeFilteredReason = "selection";
			}
			continue;
		}
		const alreadyEmitted =
			messageId !== null && alreadyEmittedIds.has(messageId);
		// Text over the inline cap is stored whole as a Core blob, never truncated.
		// Text no host can store (no blob spool, or over the 32 MiB blob cap) is
		// omitted as a FIELD: the record is emitted with `content` and `blob_ref`
		// absent and the run counts it. A message emitted earlier in this run is
		// not emitted again, so it is neither measured nor counted again.
		let blob: { ref: MessageBlobRef; spoolDir: string } | null = null;
		let omission: keyof OmittedMessageContentTally | null = null;
		if (emitMessages && extracted.oversize && !alreadyEmitted) {
			const spoolDir = blobSpoolDir();
			// The text is measured here and dropped; the spool step re-derives it.
			const ref =
				spoolDir === null
					? null
					: measureMessageBlob(extractRawMessageText(node) ?? "");
			if (spoolDir !== null && ref !== null) {
				blob = { ref, spoolDir };
				msg.blob_ref = ref;
			} else {
				delete msg.content;
				omission =
					spoolDir === null ? "host_blob_unavailable" : "exceeds_host_blob_cap";
			}
		}
		const validation = validateRecord("messages", toMessageRecord(msg, c.id));
		if (validation && !validation.ok) {
			rejectedByShapeAnywhere += 1;
			if (onBranch) {
				filteredBranchCount += 1;
				filteredByShape += 1;
				if (nodeId === currentNode) currentNodeFilteredReason = "shape";
			}
			continue;
		}
		if (extracted.sourceUnrepresentable) {
			unrepresentableMessages += 1;
		}
		if (omission) omitted[omission] += 1;
		candidates.push({ blob, nodeId, msg, onBranch, alreadyEmitted });
		if (messageId) candidateIds.add(messageId);
	}

	// The legacy projection walks parent_id from current_node and rejects a
	// branch if any emitted on-branch record is unreachable. Compact the retained
	// branch across filtered nodes, preserving the root's original parent when it
	// is synthetic or otherwise outside the emitted branch.
	const retainedBranch = candidates
		.filter((candidate) => candidate.onBranch)
		.sort(
			(a, b) =>
				(branchOrder.get(a.nodeId) ?? -1) - (branchOrder.get(b.nodeId) ?? -1),
		);
	const reconciledBranch = reconcileEmittedBranchMessages(
		retainedBranch.map((candidate) => candidate.msg),
	);
	for (let index = 0; index < retainedBranch.length; index += 1) {
		const retained = retainedBranch[index];
		const reconciled = reconciledBranch.messages[index];
		if (retained && reconciled) {
			retained.msg.parent_id = reconciled.parent_id;
		}
	}
	// A message already emitted in this run keeps its payload. A
	// repeat detail whose repair would relink it keeps the emitted parent and
	// reports the conversation as structurally incomplete instead.
	let emittedParentConflict = false;
	for (const candidate of retainedBranch) {
		const id =
			typeof candidate.msg.id === "string"
				? messageRecordId(c.id, candidate.msg.id)
				: null;
		if (!id || !candidate.alreadyEmitted || !emittedParents.has(id)) continue;
		const emittedParent = emittedParents.get(id) ?? null;
		if (candidate.msg.parent_id !== emittedParent) {
			candidate.msg.parent_id = emittedParent;
			emittedParentConflict = true;
		}
	}
	if (emittedParentConflict) {
		chatGptDiagnostic(
			"branch_parent_changed: a repeat detail would relink an already-emitted message; the emitted parent_id was kept",
		);
	}
	const emittedCurrentNode = reconciledBranch.currentNode;
	const emittedBranchCount = reconciledBranch.count;
	const emittedMapping: Record<string, ChatGptNode> = {};
	for (const candidate of candidates) {
		const sourceNode = mapping[candidate.nodeId];
		if (!sourceNode) continue;
		emittedMapping[candidate.nodeId] = candidate.onBranch
			? { ...sourceNode, parent: candidate.msg.parent_id as string | null }
			: sourceNode;
	}
	const conversationDetail: ConversationDetail = {
		...(detail.json as ConversationDetail),
		mapping: emittedMapping,
		current_node: emittedCurrentNode,
	};
	reportProcessingTime();
	// Keep the established parent-first record order. The metadata now comes
	// from the same selected, schema-valid records that will be emitted below.
	await emitConversation(c, conversationDetail);
	if (filteredBranchCount > 0) {
		chatGptDiagnostic(
			`branch_message_filtered: current_node and branch count reflect emitted messages ` +
				`(filtered=${filteredBranchCount}, selection=${filteredBySelection}, ` +
				`shape=${filteredByShape}, duplicate=${filteredAsDuplicate}, ` +
				`non_message=${filteredAsNonMessage}, ` +
				`current_node_filtered=${currentNodeFilteredReason ?? "no"})`,
		);
	}
	for (const candidate of emitMessages ? candidates : []) {
		const { msg } = candidate;
		if (candidate.alreadyEmitted) continue;
		const messageId =
			typeof msg.id === "string" ? messageRecordId(c.id, msg.id) : null;
		if (messageId) {
			alreadyEmittedIds.add(messageId);
			emittedParents.set(messageId, (msg.parent_id as string | null) ?? null);
		}
		const { blob } = candidate;
		const sourceNode = mapping[candidate.nodeId];
		// The blob is spooled only after the runtime's selection and validation
		// gates pass (beforeEmit), so a suppressed record leaves no orphan file,
		// and the text is re-derived here rather than held per candidate.
		await deps.emitRecord(
			"messages",
			toMessageRecord(msg, c.id),
			blob && messageId && sourceNode
				? {
						beforeEmit: () =>
							deps.emit(
								spoolMessageBlob(
									blob.spoolDir,
									messageId,
									extractRawMessageText(sourceNode) ?? "",
									blob.ref,
								),
							),
					}
				: undefined,
		);
	}
	const branchStructurallyIncomplete = await emitBranchReconciliation(
		mapping,
		currentNode,
		emittedBranchCount,
	);
	// A schema-rejected node means the emitted messages are not the source's
	// full conversation. Say so durably instead of letting the caller count the
	// conversation as hydrated.
	const incompleteReason: ConversationDetailIncompleteReason | null =
		rejectedByShapeAnywhere > 0
			? "message_shape_rejected"
			: branchStructurallyIncomplete || emittedParentConflict
				? "branch_structurally_incomplete"
				: null;
	if (incompleteReason && emitMessages) {
		await deps.emit(makeIncompleteConversationDetailGap(c, incompleteReason));
	}
	if (candidates.length === 0) {
		// Completeness guard. A 200-with-mapping detail whose graph contains NO
		// message-bearing node leaves a bare conversation row with zero messages
		// and, without this, no signal at all — indistinguishable downstream from
		// data loss. This is the silent-empty class the dataconnect completeness
		// audit (2026-06-02) flagged as recommendation #5: "a 200-response whose
		// mapping yields zero kept nodes for a conversation with a non-empty title
		// should be flagged, not emitted as an empty conversation."
		//
		// It is NOT a fetch failure (the conversation record still emitted and the
		// conversation still counts as hydrated/covered — we successfully reached
		// it), so this is not a DETAIL_GAP. It is also NOT a SKIP_RESULT: a
		// stream-level SKIP_RESULT tells the host that the whole `messages` stream
		// is unavailable, and Desktop then drops every message of the run because
		// of one odd conversation. This fact is about one record, so it is a
		// diagnostic line. It carries no conversation id. The `node_count` lets a
		// reviewer distinguish a genuinely empty graph (0) from one whose every
		// node was synthetic/role-less (>0).
		chatGptDiagnostic(
			`empty_detail: a conversation returned http 200 with a mapping but no message-bearing nodes (node_count=${Object.keys(mapping).length})`,
		);
	}
	if (incompleteReason) {
		return { complete: false, reason: incompleteReason };
	}
	if (unrepresentableMessages > 0) {
		// TODO(pdpp-runtime-permanent-gap): replace with DETAIL_GAP{retryable:false, reason:"source_unrepresentable"} + gap_keys once the build loop's runtime change lands.
		return SOURCE_UNREPRESENTABLE_OUTCOME;
	}
	return { complete: true };
}

/**
 * Conversations one walk of a list may read. It only stops a list that never
 * ends. Reading a list is cheap (up to 100 conversations per request) next to
 * reading each conversation, which has no such limit. So a real account is
 * always listed to its end in one run: a run that stops before the end has to
 * read the listed conversations again.
 */
const CONVERSATION_LIST_LIMIT = 100_000;

/**
 * A 200 whose body failed to parse arrives as `res.json === null` (the api
 * layer swallows the parse error). `runCustomInstructionsStream` is a
 * single-fetch, non-list endpoint outside `classifyChatGptListPage`'s shared
 * list-item machinery, so it needs this same parse-validity check on its own:
 * does NOT decide http-status handling (the caller has its own
 * not_available/http_error shape) — only "is this 200 body readable at all?".
 */
function isUnreadableJsonBody(res: ChatGptFetchResult): boolean {
	return res.status === 200 && !res.json;
}

/**
 * A classified list-endpoint response, or the reason it never arrived.
 * Separating "did this response arrive intact?" from "walk the pages" keeps
 * every enumeration loop in this file able to treat every failure
 * identically: stop, and prove nothing.
 */
type ChatGptListPage<T> =
	| { ok: true; items: T[]; json: Record<string, unknown> }
	| { ok: false; skip: Extract<EmittedMessage, { type: "SKIP_RESULT" }> };

/**
 * True when `value` is a JSON object — not `null`, not an array, not a bare
 * string/number/boolean. `res.json` is typed as `ChatGptJson | null`, but that
 * type is an unchecked cast over whatever `JSON.parse` actually returned (see
 * `chatGptBackendFetchInBrowser`) — a 200 response can legitimately parse to
 * any JSON value, and reading `.items` off a string/number/array/boolean does
 * NOT throw in JS (it silently evaluates to `undefined`), so without this
 * guard those shapes would sail through the same `?? []` fallback a genuinely
 * empty `{ items: [] }` page does.
 */
function isChatGptJsonObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Bounded, non-PII description of what kind of JSON value a body parsed to. */
function chatGptJsonBodyType(value: ChatGptJson | null): string {
	if (value === null) {
		return "null";
	}
	if (Array.isArray(value)) {
		return "array";
	}
	return typeof value;
}

/**
 * Classify one fetch result from a ChatGPT list endpoint. Shared by every
 * caller that reads `res.json` off a `ChatGptFetchResult` and lists items off
 * it — `custom_gpts`, `shared_conversations`, `conversations`/`messages`
 * listing, and `memories` all hit the same failure shapes:
 *
 *   - 404/403 → `not_available` (feature disabled for this account), only
 *     when the endpoint supports that distinction (`notAvailableOn404`).
 *   - any other non-200 → `http_error`.
 *   - a 200 whose body failed to parse arrives as `json: null` (the browser
 *     fetch shim swallows the parse error) → `parse_error`.
 *   - a 200 whose body parsed to valid JSON of the WRONG SHAPE — a bare
 *     string/number/boolean, a top-level array, or an object missing every
 *     key in `listKeys`, or where the first present `listKeys` entry is not
 *     itself an array — is ALSO `parse_error`, not a genuinely empty page.
 *     `res.json === null` is only one way an "unreadable body" can arrive;
 *     `res.json === "maintenance"` or `res.json === {}` (a key rename, an
 *     upstream contract change, a maintenance-mode body) are others, and all
 *     three previously collapsed to the same `[]` a real empty list produces.
 *     Genuine empty requires the expected array key to be PRESENT and equal
 *     to `[]` — an object missing the key entirely is a shape mismatch, not
 *     evidence of zero items.
 *
 * `listKeys` is the per-endpoint ordered list of acceptable container keys
 * (e.g. `["items", "gizmos"]` for `/gizmos/mine`, which uses either name
 * depending on tenant); the first key present on the object wins. It only
 * runs after the object-shape check above passes.
 */
function classifyChatGptListPage<T>(
	res: ChatGptFetchResult,
	opts: {
		stream: string;
		endpointLabel: string;
		page: number;
		notAvailableOn404?: boolean;
		listKeys: readonly string[];
	},
): ChatGptListPage<T> {
	const { stream, endpointLabel, page, notAvailableOn404, listKeys } = opts;
	if (notAvailableOn404 && (res.status === 404 || res.status === 403)) {
		return {
			ok: false,
			skip: {
				type: "SKIP_RESULT",
				stream,
				reason: "not_available",
				message: `${endpointLabel} http ${res.status} (feature may be disabled for this account)`,
				recovery_hint: { action: "not_retriable", retryable: false },
			},
		};
	}
	if (res.status !== 200) {
		return {
			ok: false,
			skip: {
				type: "SKIP_RESULT",
				stream,
				reason: "http_error",
				message: `${endpointLabel} http ${res.status}`,
				recovery_hint: { action: "retry_by_runtime", retryable: true },
				diagnostics: { http_status: res.status },
			},
		};
	}
	const { json } = res;
	if (!(json && isChatGptJsonObject(json))) {
		return {
			ok: false,
			skip: {
				type: "SKIP_RESULT",
				stream,
				reason: "parse_error",
				message: `${endpointLabel} http 200 with an unreadable body`,
				recovery_hint: { action: "retry_by_runtime", retryable: true },
				diagnostics: {
					http_status: res.status,
					page,
					// Bounded, non-PII shape fact: what kind of value arrived, never
					// its content (a bare string/number body could itself carry
					// upstream-echoed request data).
					body_type: chatGptJsonBodyType(json),
				},
			},
		};
	}
	const listKey = listKeys.find((key) => key in json);
	if (listKey === undefined || !Array.isArray(json[listKey])) {
		return {
			ok: false,
			skip: {
				type: "SKIP_RESULT",
				stream,
				reason: "parse_error",
				message:
					listKey === undefined
						? `${endpointLabel} http 200 body is missing every expected list key (${listKeys.join(", ")})`
						: `${endpointLabel} http 200 body's "${listKey}" key is not an array`,
				// A 200 body without the expected list shape is response drift; a
				// rerun gets the same body.
				recovery_hint: {
					action: "retry_on_connector_upgrade",
					retryable: false,
				},
				diagnostics: {
					http_status: res.status,
					page,
					expected_keys: listKeys,
					present_keys: Object.keys(json),
				},
			},
		};
	}
	return { ok: true, items: json[listKey] as T[], json };
}

/**
 * Emit a bounded, non-PII `shape_check_failed` diagnostic for a raw list item
 * a full-scan stream's builder rejected (returned `null` for — typically a
 * missing/unusable id). This is a CONNECTOR-OWNED diagnostic, not routed
 * through `emitRecord`/`validateRecord`: `emitRecord` silently no-ops on
 * `data.id == null` (see `makeEmitRecord` in `connector-runtime.ts`), so a
 * genuinely id-less record can never reach the runtime's shape-check gate —
 * the very case this diagnostic exists to surface would otherwise produce
 * zero signal of any kind. `rawKeys` carries only the STRUCTURE of the
 * rejected item (its top-level key names), never its values — raw ChatGPT
 * list items can carry free-text content (`content`, `title`,
 * `highlighted_text`, display names), so the diagnostic must not echo the
 * item body.
 */
function emitChatGptShapeCheckFailed(
	stream: string,
	raw: unknown,
	reason: string,
): void {
	const rawKeys =
		raw && typeof raw === "object" && !Array.isArray(raw)
			? Object.keys(raw as Record<string, unknown>)
			: null;
	// Record-level: one rejected item must not mark the whole stream skipped.
	// The caller decides whether the rejection leaves its scan unproven.
	chatGptDiagnostic(
		`shape_check_failed: ${stream} list item rejected: ${reason} (raw_type=${raw === null ? "null" : typeof raw}, raw_keys=${rawKeys === null ? "null" : rawKeys.join(",")})`,
	);
}

/**
 * Build the per-run DETAIL_COVERAGE for a full-scan stream whose builder can
 * REJECT a listed item (return `null`) — a third outcome
 * `buildFullScanCoverageMessage`'s `covered: considered` model cannot express
 * (see that helper's doc comment: it assumes every considered item is either
 * emitted or suppressed-as-unchanged; a builder reject is neither). `covered`
 * here is the caller-tracked count of items that were actually emitted or
 * fingerprint-suppressed-as-unchanged — NOT `considered` — so a rejected item
 * correctly leaves `considered > covered` and the runtime reads the run
 * `partial`, per `DetailCoverageParams.covered`'s documented contract.
 */
function buildChatGptRejectAwareFullScanCoverageMessage(
	stream: string,
	considered: number,
	covered: number,
): DetailCoverageMessage {
	return buildDetailCoverageMessage({
		stream,
		stateStream: stream,
		requiredKeys: [],
		hydratedKeys: [],
		considered,
		covered,
	});
}

function reportOwnedListStalled(
	deps: StreamDeps,
	stream: "custom_gpts" | "shared_conversations",
): void {
	deps.emit({
		type: "SKIP_RESULT",
		stream,
		reason: "owned_list_stalled",
		message:
			"The source did not provide a verifiable full list, so this run will be retried.",
		recovery_hint: { action: "retry_by_runtime", retryable: true },
	});
}

export async function runCustomGptsStream(deps: StreamDeps): Promise<void> {
	deps.emit({
		type: "PROGRESS",
		stream: "custom_gpts",
		message: "Fetching custom GPTs",
	});
	let cursor: string | null = null;
	let pages = 0;
	let anyError = false;
	const ids = new Set<string>();
	const cursors = new Set<string>();
	let rejected = 0;
	let consecutiveEmptyPages = 0;
	do {
		const qs = cursor
			? `?cursor=${encodeURIComponent(cursor)}&limit=100`
			: "?limit=100";
		const res = await fetchOptionalStream(
			deps,
			"custom_gpts",
			"gizmos/mine",
			`/gizmos/mine${qs}`,
		);
		if (!res) {
			anyError = true;
			break;
		}
		const page = classifyChatGptListPage<unknown>(res, {
			stream: "custom_gpts",
			endpointLabel: "gizmos/mine",
			page: pages,
			notAvailableOn404: true,
			// `cuts` is a third observed tenant shape for this same array-of-gizmos
			// container (alongside `items`/`gizmos`) — see UAT run
			// run_1786336482583, where a 200 body's only top-level keys were
			// `cuts`, `workspace_filtered`, `locale`. `workspace_filtered`/`locale`
			// are envelope metadata with no analog in the `items`/`gizmos` shapes;
			// they carry no per-gizmo data and are intentionally not read.
			listKeys: ["items", "gizmos", "cuts"],
		});
		if (!page.ok) {
			deps.emit(page.skip);
			anyError = true;
			break;
		}
		const before = ids.size;
		const rejectedBefore = rejected;
		for (const raw of page.items) {
			const rec = buildGizmoRecord(raw);
			if (typeof rec?.id !== "string" || !rec.id.trim()) {
				rejected += 1;
				emitChatGptShapeCheckFailed("custom_gpts", raw, "missing id");
				continue;
			}
			if (ids.has(rec.id)) continue;
			ids.add(rec.id);
			await deps.emitRecord("custom_gpts", rec);
		}
		const next = page.json.cursor;
		if (
			next != null &&
			next !== "" &&
			(typeof next !== "string" || !next.trim())
		) {
			reportOwnedListStalled(deps, "custom_gpts");
			anyError = true;
			break;
		}
		cursor = typeof next === "string" && next ? next : null;
		// Let one empty page recover, but fresh tokens alone do not prove progress.
		consecutiveEmptyPages =
			page.items.length === 0 ? consecutiveEmptyPages + 1 : 0;
		pages += 1;
		if (
			(cursor !== null && cursors.has(cursor)) ||
			(cursor !== null && consecutiveEmptyPages >= 2) ||
			(page.items.length > 0 &&
				ids.size === before &&
				(cursor !== null || rejected === rejectedBefore))
		) {
			reportOwnedListStalled(deps, "custom_gpts");
			anyError = true;
			break;
		}
		if (cursor !== null) cursors.add(cursor);
	} while (cursor);
	if (!anyError && rejected > 0) {
		reportOwnedListStalled(deps, "custom_gpts");
		anyError = true;
	}
	if (!anyError) {
		deps.emit({
			type: "STATE",
			stream: "custom_gpts",
			cursor: { fetched_at: stateFetchedAt(deps) },
		});
		// A clean walk counts each owned ID once.
		deps.emit(
			buildChatGptRejectAwareFullScanCoverageMessage(
				"custom_gpts",
				ids.size,
				ids.size,
			),
		);
	}
}

export async function runSharedConversationsStream(
	deps: StreamDeps,
	state: CollectContext["state"] = {},
): Promise<void> {
	deps.emit({
		type: "PROGRESS",
		stream: "shared_conversations",
		message: "Fetching shared conversations",
	});
	// `/shared_conversations` is re-listed in full every run; each share record
	// carries a stable id and no run-clock field, so a per-record fingerprint
	// over the whole body is the exact "did this share move?" gate. Without it
	// every still-present share re-versions on every run even when nothing
	// changed (the dashboard's shared_conversations churn was 100%
	// byte-identical no-op re-emit). This is a full scan, so stale ids (shares
	// the user deleted on the source) are pruned from the carry-forward map
	// after a clean pass.
	const fingerprintCursor = openFingerprintCursor(state.shared_conversations);
	let offset = 0;
	const limit = 100;
	let sawError = false;
	let sawRejected = false;
	let crossedEmptyPage = false;
	let consecutiveEmptyPages = 0;
	let maxTotal: number | null = null;
	let page = 0;
	const seenShareIds = new Set<string>();
	for (;;) {
		const reply = await fetchOptionalStream(
			deps,
			"shared_conversations",
			"shared_conversations",
			`/shared_conversations?offset=${offset}&limit=${limit}&order=created`,
		);
		if (!reply) {
			sawError = true;
			break;
		}
		const classified = classifyChatGptListPage<RawSharedConversation>(reply, {
			stream: "shared_conversations",
			endpointLabel: "shared_conversations",
			page,
			notAvailableOn404: true,
			listKeys: ["items"],
		});
		page += 1;
		if (!classified.ok) {
			deps.emit(classified.skip);
			sawError = true;
			break;
		}
		const { items } = classified;
		const total = classified.json.total;
		const usableTotal =
			typeof total === "number" && Number.isSafeInteger(total) && total >= 0;
		// Absent total is a legacy response shape. A present but malformed
		// total cannot turn a short page into evidence that the list ended.
		const malformedTotal =
			Object.hasOwn(classified.json, "total") && !usableTotal;
		if (usableTotal) {
			// A weaker later total cannot erase evidence of remaining inventory.
			maxTotal = Math.max(maxTotal ?? 0, total);
		}
		const more = maxTotal !== null && offset + items.length < maxTotal;
		if (!items.length && !malformedTotal) {
			if (more) {
				// Shared links use offset/limit and report the inventory total.
				// An empty page below that total is not the end of the inventory.
				crossedEmptyPage = true;
				consecutiveEmptyPages += 1;
				if (consecutiveEmptyPages >= 2) break;
				offset += limit;
				continue;
			}
			break;
		}
		consecutiveEmptyPages = 0;
		// A share listed again on a later page (the list shifted under the
		// walk) is counted once. A page with no new share means the offset
		// did not advance, so the walk cannot prove it reached the end.
		let fresh = 0;
		let repeated = 0;
		for (const s of items) {
			const rec =
				s && typeof s === "object" ? buildSharedConversationRecord(s) : null;
			if (!rec) {
				sawRejected = true;
				emitChatGptShapeCheckFailed(
					"shared_conversations",
					s,
					"missing id/share_id",
				);
				continue;
			}
			const id = String(rec.id);
			if (seenShareIds.has(id)) {
				repeated += 1;
				continue;
			}
			seenShareIds.add(id);
			fresh += 1;
			if (fingerprintCursor.shouldEmit(rec)) {
				await deps.emitRecord("shared_conversations", rec);
			}
		}
		if (malformedTotal) {
			reportOwnedListStalled(deps, "shared_conversations");
			sawError = true;
			break;
		}
		if (fresh === 0 && (repeated > 0 || items.length >= limit || more)) {
			deps.emit({
				type: "SKIP_RESULT",
				stream: "shared_conversations",
				reason: "shared_conversations_page_repeated",
				message:
					"shared_conversations listed a page of shares it had already read; the list did not advance",
				recovery_hint: { action: "retry_by_runtime", retryable: true },
				diagnostics: { offset, page, repeated },
			});
			sawError = true;
			break;
		}
		if (!more && items.length < limit) break;
		offset += items.length;
	}
	// Salvage prefix rows, but a hole or an offset that counted duplicates
	// cannot prove exhaustive coverage of the reported distinct inventory.
	if (
		!sawError &&
		(sawRejected ||
			crossedEmptyPage ||
			(maxTotal !== null && seenShareIds.size < maxTotal))
	) {
		reportOwnedListStalled(deps, "shared_conversations");
		sawError = true;
	}
	if (!sawError) {
		// Prune stale IDs only after an exhaustive, readable scan.
		fingerprintCursor.dropUnseenIds();
		deps.emit({
			type: "STATE",
			stream: "shared_conversations",
			cursor: {
				fetched_at: stateFetchedAt(deps),
				fingerprints: fingerprintCursor.toState(),
			},
		});
		// An unchanged fingerprint is still evidence that the ID was seen.
		deps.emit(
			buildChatGptRejectAwareFullScanCoverageMessage(
				"shared_conversations",
				seenShareIds.size,
				seenShareIds.size,
			),
		);
	}
}

// ─── Conversations + messages ──────────────────────────────────────────

/**
 * The result of one `listConversationsSinceCursor` walk: the items collected
 * and whether every needed page arrived and parsed. `truncated` means a page
 * failed, watermark probes disagreed, or the safety cap stopped the walk.
 * `backfill` records the update-time and IDs at the reached boundary; its
 * numeric position is only a hint that is replayed with overlap and confirmed.
 */
interface ConversationListResult {
	backfill: ConversationBackfill | null;
	backfillItems?: ConversationListItem[];
	// Verified resume progress, including the terminal replay anchor while the head is unfinished.
	verifiedSuffixProgress?: ConversationBackfill;
	items: ConversationListItem[];
	truncated: boolean;
}

/** A position hint is safe only when tied to the time and IDs at its boundary. */
interface ConversationBackfill {
	boundary_ids: string[];
	oldest_update_time: string | null;
	position_hint: number;
}

function readConversationBackfill(value: unknown): ConversationBackfill | null {
	// Migrate legacy offsets by restarting from the beginning. The old state has
	// no identity boundary that could make its offset safe to resume.
	if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
		return { position_hint: 0, oldest_update_time: null, boundary_ids: [] };
	}
	if (!isChatGptJsonObject(value)) {
		return null;
	}
	const { position_hint, oldest_update_time, boundary_ids } = value;
	if (
		position_hint === undefined &&
		oldest_update_time === undefined &&
		boundary_ids === undefined &&
		typeof value.cursor === "number" &&
		Number.isSafeInteger(value.cursor) &&
		value.cursor >= 0
	) {
		return { position_hint: 0, oldest_update_time: null, boundary_ids: [] };
	}
	if (
		typeof position_hint !== "number" ||
		!Number.isSafeInteger(position_hint) ||
		position_hint < 0 ||
		!(typeof oldest_update_time === "string" || oldest_update_time === null) ||
		!Array.isArray(boundary_ids) ||
		(boundary_ids.length === 0 &&
			(position_hint !== 0 || oldest_update_time !== null)) ||
		!boundary_ids.every((id) => typeof id === "string" && id.length > 0)
	) {
		return null;
	}
	return { position_hint, oldest_update_time, boundary_ids };
}

const CONVERSATION_PAGE_SIZE = 30;

const PRIMARY_CONVERSATION_PAGE_SIZE = 100;
const CONVERSATION_ENUMERATION_VERSION = 1;

/** Independent offset walk. `total` can be offset + count + 1: a lower bound,
 * never a snapshot size. Only a repeated empty page ends this walk. */
async function listPrimaryConversations(
	deps: StreamDeps,
	resume: ConversationBackfill | null,
): Promise<ConversationListResult> {
	const rows = new Map<string, ConversationListItem>();
	let offset = resume
		? Math.max(0, resume.position_hint - PRIMARY_CONVERSATION_PAGE_SIZE)
		: 0;
	let boundarySeen = resume === null || resume.boundary_ids.length === 0;
	const recovery = conversationSearchRecovery(
		deps,
		(position) => `/conversations?offset=${position}&limit=100&order=updated`,
	);
	const incomplete = (): ConversationListResult => ({
		items: [...rows.values()],
		truncated: true,
		backfill:
			resume && rows.size > 0 && !boundarySeen
				? { position_hint: 0, oldest_update_time: null, boundary_ids: [] }
				: rows.size > 0
					? conversationBackfillAt(rows.values(), offset)
					: (resume ?? {
							position_hint: 0,
							oldest_update_time: null,
							boundary_ids: [],
						}),
	});
	const listLimit = deps.conversationListLimit ?? CONVERSATION_LIST_LIMIT;
	let emptyReads = 0;
	let pages = 0;
	while (pages * PRIMARY_CONVERSATION_PAGE_SIZE < listLimit) {
		let response: ChatGptFetchResult;
		try {
			response = await recovery.fetch(offset);
		} catch (error) {
			if (!isConversationSearchDeferred(error)) {
				throw error;
			}
			await emitConversationSearchDeferred(
				deps,
				error,
				offset,
				boundarySeen ? rows.size : 0,
			);
			return incomplete();
		}
		const classified = classifyChatGptListPage<unknown>(response, {
			stream: "conversations",
			endpointLabel: "conversations primary list",
			page: pages,
			listKeys: ["items"],
		});
		if (!classified.ok) {
			for (const stream of ["conversations", "messages"]) {
				if (deps.requested.has(stream)) {
					deps.emit({ ...classified.skip, stream });
				}
			}
			return incomplete();
		}
		const pageRows: ConversationListItem[] = [];
		for (const raw of classified.items) {
			const id = isChatGptJsonObject(raw)
				? (raw.id ?? raw.conversation_id)
				: null;
			if (
				!isChatGptJsonObject(raw) ||
				typeof id !== "string" ||
				id.length === 0
			) {
				emitConversationListUnstable(
					deps,
					"ChatGPT primary list returned an item without a usable id",
					{ offset },
				);
				return incomplete();
			}
			pageRows.push({ ...raw, id } as ConversationListItem);
		}
		if (pageRows.length > PRIMARY_CONVERSATION_PAGE_SIZE) {
			emitConversationListUnstable(
				deps,
				"ChatGPT primary list exceeded its page size",
				{ offset },
			);
			return incomplete();
		}
		if (pageRows.length === 0) {
			emptyReads += 1;
			if (emptyReads < 2) {
				// API admission applies provider pacing to the confirmation read too.
				continue;
			}
			if (!boundarySeen) {
				// The saved place is gone, so the next run lists from the top.
				emitConversationListDeferred(deps, rows.size, {
					offset,
					boundary_lost: true,
				});
				return {
					...incomplete(),
					backfill: {
						position_hint: 0,
						oldest_update_time: null,
						boundary_ids: [],
					},
				};
			}
			return { items: [...rows.values()], truncated: false, backfill: null };
		}
		emptyReads = 0;
		for (const item of pageRows) {
			rows.set(item.id, item);
		}
		if (resume && conversationBackfillBoundarySeen(rows.values(), resume)) {
			boundarySeen = true;
		}
		offset += pageRows.length;
		pages += 1;
	}
	if (boundarySeen) {
		emitConversationListDeferred(deps, rows.size, { offset });
	} else {
		emitConversationListUnstable(
			deps,
			"ChatGPT primary list reached the per-run pagination cap before its backfill boundary",
			{ offset },
		);
	}
	return incomplete();
}

function logConversationListPageShape(
	items: readonly unknown[],
	page: number,
): void {
	const dateFieldsByItem: string[][] = [];
	const allDateFields = new Set<string>();
	for (const raw of items) {
		if (!isChatGptJsonObject(raw)) {
			dateFieldsByItem.push([]);
			continue;
		}
		const fields = Object.keys(raw)
			.filter((key) =>
				/(?:date|time|created|updated|modified|timestamp)/i.test(key),
			)
			.sort();
		for (const field of fields) allDateFields.add(field);
		dateFieldsByItem.push(fields);
	}
	const shapeCounts = new Map<string, number>();
	for (const fields of dateFieldsByItem) {
		const shape = fields.join("+") || "none";
		shapeCounts.set(shape, (shapeCounts.get(shape) ?? 0) + 1);
	}
	const orderField = [
		"update_time",
		"updated_at",
		"last_updated",
		"modified_at",
		"update_date",
		"created_time",
		"create_time",
		"created_at",
		"create_date",
	].find((field) => allDateFields.has(field));
	let sawAscendingPair = false;
	let comparablePairs = 0;
	let previous: string | null = null;
	for (const raw of items) {
		const updateTime =
			orderField && isChatGptJsonObject(raw) && raw[orderField]
				? tsToIso(raw[orderField])
				: null;
		if (!updateTime) continue;
		if (previous !== null) {
			comparablePairs += 1;
			if (updateTime > previous) sawAscendingPair = true;
		}
		previous = updateTime;
	}
	const order =
		comparablePairs === 0
			? "unknown"
			: sawAscendingPair
				? "not-newest-first"
				: "newest-first";
	const shapes = [...shapeCounts]
		.map(([fields, count]) => `${fields}:${count}`)
		.join(",");
	console.error(
		`[chatgpt-list-shape] page=${page} items=${items.length} dateFields=${[...allDateFields].sort().join(",") || "none"} itemShapes=${shapes} order=${order}`,
	);
}

function conversationIsAtOrBeforeBackfillBoundary(
	conversation: ConversationListItem,
	backfill: ConversationBackfill,
): boolean {
	if (backfill.oldest_update_time === null) {
		return true;
	}
	const updateTime = conversation.update_time
		? tsToIso(conversation.update_time)
		: null;
	return updateTime === null || updateTime <= backfill.oldest_update_time;
}

function conversationBackfillAt(
	items: Iterable<ConversationListItem>,
	positionHint: number,
): ConversationBackfill {
	const rows = [...items];
	const timed = rows.flatMap((item) => {
		const updateTime = item.update_time ? tsToIso(item.update_time) : null;
		return updateTime ? [{ id: item.id, updateTime }] : [];
	});
	const oldestUpdateTime = timed.reduce<string | null>(
		(oldest, row) =>
			oldest === null || row.updateTime < oldest ? row.updateTime : oldest,
		null,
	);
	const boundaryIds = oldestUpdateTime
		? [
				...timed
					.filter((row) => row.updateTime === oldestUpdateTime)
					.map((row) => row.id),
				...rows
					.filter((item) => !item.update_time || !tsToIso(item.update_time))
					.map((row) => row.id),
			]
		: rows.slice(-CONVERSATION_PAGE_SIZE).map((row) => row.id);
	return {
		position_hint: positionHint,
		oldest_update_time: oldestUpdateTime,
		boundary_ids: [...new Set(boundaryIds)],
	};
}

function conversationBackfillBoundarySeen(
	items: Iterable<ConversationListItem>,
	backfill: ConversationBackfill,
): boolean {
	const seen = new Set([...items].map((item) => item.id));
	return backfill.boundary_ids.every((id) => seen.has(id));
}

/**
 * Walk /conversations/search cursor pages and collect the list items we still
 * need to sync. Provider pages are not guaranteed to be newest-first, so a
 * single old row never stops pagination. Incremental/window walks stop only
 * after several complete pages contain timestamps that all fall before the
 * requested boundary; missing timestamps reset that evidence.
 *
 * A failed or unreadable page (see classifyChatGptListPage) marks the
 * result `truncated: true` instead of ending the walk silently, so the caller
 * emits honest retryable/gap evidence instead of fabricating coverage over a
 * partial prefix it never proved complete.
 */
/** Follow every server cursor; short pages are valid while a continuation exists. */
async function listConversationsSinceCursor(
	deps: StreamDeps,
	priorCursor: string | null,
	startCursor = 0,
	resumeBackfill?: ConversationBackfill,
	recovery = deps.searchRecovery ?? conversationSearchRecovery(deps),
): Promise<ConversationListResult> {
	const requestedSince =
		deps.requested.get("conversations")?.time_range?.since ??
		deps.requested.get("messages")?.time_range?.since;
	deps.emit({
		type: "PROGRESS",
		stream: "conversations",
		message: priorCursor
			? "Checking for new and updated conversations"
			: "Listing your conversations",
	});
	const width = deps.conversationSearchPrefetchPages ?? 1;
	// Only a full walk from the top prefetches. Windowed and incremental walks
	// can stop on old pages, and a resumed backfill starts mid-list without a
	// first-page baseline, so those keep the exact in-order request sequence.
	// Concurrent requests could pass a run's request cap together.
	const requestCapped = Number.isFinite(
		deps.providerBudget?.runBudget?.maxRequests ?? Number.POSITIVE_INFINITY,
	);
	if (
		width <= 1 ||
		requestCapped ||
		priorCursor !== null ||
		requestedSince !== undefined ||
		resumeBackfill !== undefined ||
		startCursor !== 0
	) {
		return walkConversationSearch(
			deps,
			priorCursor,
			startCursor,
			resumeBackfill,
			inOrderConversationSearchPages(recovery),
		);
	}
	const pages = prefetchingConversationSearchPages(
		deps,
		width,
		recovery,
		startCursor,
	);
	// Hold this pass's skips until the list is verified, so a discarded pass
	// never reports a failure that the in-order walk then contradicts.
	const heldSkips: Parameters<StreamDeps["emit"]>[0][] = [];
	const listed = await walkConversationSearch(
		{
			...deps,
			emit: (message) => {
				if (message.type !== "SKIP_RESULT") {
					return deps.emit(message);
				}
				heldSkips.push(message);
				return Promise.resolve();
			},
		},
		priorCursor,
		startCursor,
		resumeBackfill,
		pages,
	);
	try {
		await pages.settle();
	} catch (error) {
		if (!isConversationSearchDeferred(error)) throw error;
		// Unverified speculation cannot authorize coverage. The shared recovery
		// latch keeps this conservative serial fallback within the same bounds.
		return walkConversationSearch(
			deps,
			priorCursor,
			startCursor,
			resumeBackfill,
			inOrderConversationSearchPages(recovery),
		);
	}
	// A page that stayed short may have been short only because of the burst
	// it was read in. Read each one once more, alone, now that the walk is
	// over, and keep any rows it adds.
	const reread = pages.prefetched()
		? await rereadShortConversationSearchPages(pages, listed)
		: listed;
	// Pages read together are trusted only if they are disjoint (a row under
	// two cursors means a page was misplaced, and full disjoint pages up to a
	// confirmed end cover the list) and if the first page, read again after
	// every other read settled, shows no row added or updated since the walk
	// began (out-of-order reads can lose a row across a list change).
	const discardReason = pages.prefetched()
		? reread === null
			? "a short page could not be read again"
			: pages.overlapped()
				? "a row appeared under two cursors"
				: conversationSearchFirstPageUnchanged(
							await readConversationSearchFirstPage(deps, recovery),
							pages.firstPageNewest(),
							reread.items,
						)
					? null
					: "the list changed or the first page could not be read again"
		: null;
	if (discardReason === null) {
		await Promise.all(heldSkips.map((message) => deps.emit(message)));
		return reread ?? listed;
	}
	console.error(
		`[chatgpt-list-prefetch] ${discardReason} during the prefetched walk; walking again in order`,
	);
	return walkConversationSearch(
		deps,
		priorCursor,
		startCursor,
		resumeBackfill,
		inOrderConversationSearchPages(recovery),
	);
}

async function walkConversationSearch(
	deps: StreamDeps,
	priorCursor: string | null,
	startCursor: number,
	resumeBackfill: ConversationBackfill | undefined,
	pages: ConversationSearchPages,
): Promise<ConversationListResult> {
	const conversationsById = new Map<string, ConversationListItem>();
	const backfillTailById = new Map<string, ConversationListItem>();
	const savedBoundaryIds = new Set(resumeBackfill?.boundary_ids ?? []);
	let resumeBoundarySeen = resumeBackfill?.boundary_ids.length === 0;
	// Replay one complete page before the saved hint. The hint alone is not a
	// continuation: the saved boundary IDs must be encountered again before a
	// clean terminal can clear this state.
	let cursor = resumeBackfill
		? Math.max(0, resumeBackfill.position_hint - CONVERSATION_PAGE_SIZE)
		: startCursor;
	const resumeStartCursor = cursor;
	const pageSize = CONVERSATION_PAGE_SIZE;
	const listLimit = deps.conversationListLimit ?? CONVERSATION_LIST_LIMIT;
	const requestedSince =
		deps.requested.get("conversations")?.time_range?.since ??
		deps.requested.get("messages")?.time_range?.since;
	// Every next cursor must be the expected successor of the one before it.
	// A jump leaves the rows between unread, so the walk cannot claim the end.
	let contiguous = true;
	/** The next run can go on from the last row of this walk. */
	const placeIsGood = (): boolean =>
		contiguous && (!resumeBackfill || resumeBoundarySeen);
	const complete = (): ConversationListResult => {
		if (!contiguous) {
			emitConversationListUnstable(
				deps,
				"ChatGPT conversation search skipped cursor positions, so the list was not read contiguously",
				{ cursor },
			);
			return {
				items: [...conversationsById.values()],
				truncated: true,
				backfillItems: [...conversationsById.values()],
				backfill: conversationBackfillAt(conversationsById.values(), cursor),
			};
		}
		if (resumeBackfill && !resumeBoundarySeen) {
			// The saved place is gone, so the next run lists from the top. A plain
			// skip would keep the lost place, and each sync would look for it again.
			emitConversationListDeferred(deps, conversationsById.size, {
				cursor,
				boundary_lost: true,
			});
			const observedBackfill =
				conversationsById.size === 0
					? {
							position_hint: 0,
							oldest_update_time: null,
							boundary_ids: [],
						}
					: {
							...conversationBackfillAt(conversationsById.values(), cursor),
							// A missing boundary found during a resumed suffix scan does not
							// establish anything about the skipped prefix. Force the next
							// attempt to read from the start before accepting this new anchor.
							position_hint: resumeStartCursor > 0 ? 0 : cursor,
						};
			return {
				items: [...conversationsById.values()],
				truncated: true,
				backfillItems: [...conversationsById.values()],
				backfill: observedBackfill,
			};
		}
		return {
			items: [...conversationsById.values()],
			truncated: false,
			backfill: null,
			...(resumeBackfill
				? {
						backfillItems: [...backfillTailById.values()],
						verifiedSuffixProgress: conversationBackfillAt(
							conversationsById.values(),
							cursor,
						),
					}
				: {}),
		};
	};
	const maxPageAttempts = 3;
	const deferred = (): ConversationListResult => ({
		items: [...conversationsById.values()],
		truncated: true,
		...(resumeBackfill &&
		contiguous &&
		resumeBoundarySeen &&
		conversationsById.size > 0
			? {
					verifiedSuffixProgress: conversationBackfillAt(
						conversationsById.values(),
						cursor,
					),
				}
			: {}),
		backfill:
			conversationsById.size > 0
				? conversationBackfillAt(conversationsById.values(), cursor)
				: (resumeBackfill ?? {
						position_hint: 0,
						oldest_update_time: null,
						boundary_ids: [],
					}),
	});
	const readPage = async (
		attempt: number,
	): Promise<ChatGptFetchResult | null> => {
		try {
			return await pages.fetch(cursor, attempt);
		} catch (error) {
			if (!isConversationSearchDeferred(error)) throw error;
			await emitConversationSearchDeferred(
				deps,
				error,
				cursor,
				placeIsGood() ? conversationsById.size : 0,
			);
			return null;
		}
	};
	const maxConsecutiveOldPages = 3;
	let consecutiveOldPages = 0;
	let page = 0;
	while (true) {
		const attempts: ConversationListItem[][] = [];
		let logicalPageEntirelyOld = true;
		let nextCursor: number | null = null;
		let cursorDisagreed = false;
		let shouldProbeAgain = false;
		for (let attempt = 0; attempt < maxPageAttempts; attempt += 1) {
			if (attempt > 0) {
				await waitForConversationListRetry(deps, 400);
			}
			const response = await readPage(attempt);
			if (response === null) return deferred();
			const classified = classifyChatGptListPage<unknown>(response, {
				stream: "conversations",
				endpointLabel: "conversations search",
				page,
				listKeys: ["items"],
			});
			page += 1;
			if (!classified.ok) {
				deps.emit(classified.skip);
				return deferred();
			}
			logConversationListPageShape(classified.items, page);
			const pageItems: ConversationListItem[] = [];
			const items: ConversationListItem[] = [];
			let malformedItem = false;
			let responseEntirelyOld = classified.items.length === pageSize;
			for (const raw of classified.items) {
				if (!isChatGptJsonObject(raw)) {
					malformedItem = true;
					break;
				}
				const id = typeof raw.id === "string" ? raw.id : raw.conversation_id;
				if (typeof id !== "string" || id.length === 0) {
					malformedItem = true;
					break;
				}
				const item = { ...raw, id } as ConversationListItem;
				pageItems.push(item);
				const updateIso = item.update_time ? tsToIso(item.update_time) : null;
				// Compared as instants: a since bound can carry any offset.
				const beforeSince =
					requestedSince !== undefined &&
					updateIso !== null &&
					isOutsideTimeRange({ since: requestedSince }, updateIso);
				const isOld =
					updateIso !== null &&
					((priorCursor !== null && updateIso <= priorCursor) || beforeSince);
				if (isOld) deps.leftOutBySearch?.old.add(id);
				else responseEntirelyOld = false;
				if (priorCursor && updateIso && updateIso <= priorCursor) {
					continue;
				}
				// The provider can return rows out of date order. Filter old rows from
				// details, but keep walking every cursor so a later row is never lost.
				if (requestedSince && updateIso === null) {
					deps.leftOutBySearch?.undated.set(id, item);
					continue;
				}
				if (beforeSince) {
					continue;
				}
				items.push(item);
			}
			if (malformedItem) {
				for (const stream of ["conversations", "messages"] as const) {
					if (deps.requested.has(stream)) {
						deps.emit({
							type: "SKIP_RESULT",
							stream,
							reason: "parse_error",
							message:
								"conversations search returned an item without a usable id",
							recovery_hint: { action: "retry_by_runtime", retryable: true },
							diagnostics: { page },
						});
					}
				}
				return {
					items: [...conversationsById.values()],
					truncated: true,
					backfill: conversationBackfillAt(conversationsById.values(), cursor),
				};
			}
			if (pageItems.length > pageSize) {
				emitConversationListUnstable(
					deps,
					"ChatGPT conversation search returned more than one cursor page",
					{ cursor, item_count: items.length },
				);
				return {
					items: [...conversationsById.values()],
					truncated: true,
					backfill: conversationBackfillAt(conversationsById.values(), cursor),
				};
			}
			attempts.push(pageItems);
			logicalPageEntirelyOld &&= responseEntirelyOld;
			for (const item of items) {
				conversationsById.set(item.id, item);
			}
			if (resumeBackfill) {
				// The saved time is the stable boundary. IDs at that time were
				// already collected before interruption; every other equal-time
				// item remains eligible even if it moved before a saved ID.
				for (const item of items) {
					if (
						conversationIsAtOrBeforeBackfillBoundary(item, resumeBackfill) &&
						!savedBoundaryIds.has(item.id)
					) {
						backfillTailById.set(item.id, item);
					}
				}
				if (
					!resumeBoundarySeen &&
					conversationBackfillBoundarySeen(
						conversationsById.values(),
						resumeBackfill,
					)
				) {
					resumeBoundarySeen = true;
				}
			}
			const responseNextCursor = conversationSearchNextCursor(
				response.json,
				cursor,
				pageItems.length,
				pageSize,
			);
			if (attempt === 0) {
				nextCursor = responseNextCursor;
			} else if (responseNextCursor !== nextCursor) {
				cursorDisagreed = true;
			}
			// Page ordering is not stable. Require several complete old pages before
			// stopping, so an old row cannot hide a later in-window row on the same
			// page or one of the next pages. A missing timestamp is never old-page
			// evidence. Full scans and resumable backfills do not use this shortcut.
			if (pageItems.length >= pageSize) {
				break;
			}
			if (pageItems.length === 0 && responseNextCursor === null) {
				shouldProbeAgain = true;
				break;
			}
			if (responseNextCursor !== null) {
				if (attempt === maxPageAttempts - 1) break;
				continue;
			}
			if (cursorDisagreed) {
				break;
			}
		}
		if (cursorDisagreed) {
			emitConversationListUnstable(
				deps,
				"ChatGPT conversation search returned disagreeing cursor probes",
				{
					cursor,
					checks: attempts.length,
					item_counts: attempts.map((items) => items.length),
				},
			);
			return {
				items: [...conversationsById.values()],
				truncated: true,
				backfill: conversationBackfillAt(conversationsById.values(), cursor),
			};
		}
		if (shouldProbeAgain) {
			await waitForConversationListRetry(deps, 400);
			const response = await readPage(maxPageAttempts);
			if (response === null) return deferred();
			const classified = classifyChatGptListPage<unknown>(response, {
				stream: "conversations",
				endpointLabel: "conversations search",
				page,
				listKeys: ["items"],
			});
			page += 1;
			if (!classified.ok) {
				deps.emit(classified.skip);
				return deferred();
			}
			if (
				classified.items.length === 0 &&
				conversationSearchNextCursor(response.json, cursor, 0, pageSize) ===
					null
			) {
				// An empty response cannot prove a true end: a stable false terminal
				// page from this endpoint is indistinguishable from a real end without
				// an independent source boundary. This is an inherent client limit.
				return {
					...complete(),
				};
			}
			// A delayed re-probe found more data or a continuation. Revisit this
			// cursor on the next iteration so no ids from the probe are lost.
			if (classified.items.length > 0) {
				for (const raw of classified.items) {
					if (isChatGptJsonObject(raw)) {
						const id =
							typeof raw.id === "string" ? raw.id : raw.conversation_id;
						if (typeof id === "string" && id.length > 0)
							conversationsById.set(id, { ...raw, id });
					}
				}
			}
			nextCursor = conversationSearchNextCursor(
				response.json,
				cursor,
				classified.items.length,
				pageSize,
			);
		}
		if (!resumeBackfill && (priorCursor !== null || requestedSince)) {
			consecutiveOldPages = logicalPageEntirelyOld
				? consecutiveOldPages + 1
				: 0;
			if (consecutiveOldPages >= maxConsecutiveOldPages) {
				return complete();
			}
		}
		if (nextCursor === null) {
			// A non-empty short page with no explicit continuation is still followed
			// on the endpoint's fixed numeric cursor grid.
			if (attempts.some((items) => items.length > 0))
				nextCursor = cursor + pageSize;
			else
				return {
					...complete(),
				};
		}
		const readCount = Math.max(0, ...attempts.map((items) => items.length));
		if (
			nextCursor !== cursor + pageSize &&
			(readCount === 0 || nextCursor !== cursor + readCount)
		) {
			contiguous = false;
		}
		cursor = nextCursor;
		if (cursor - resumeStartCursor >= listLimit) {
			const positionSaved = placeIsGood();
			const slice = {
				cursor,
				start_cursor: resumeStartCursor,
				collected: conversationsById.size,
			};
			if (positionSaved) {
				emitConversationListDeferred(deps, conversationsById.size, slice);
			} else {
				emitConversationListUnstable(
					deps,
					`conversations search reached its ${listLimit}-position slice without a place to go on from`,
					slice,
				);
			}
			return {
				items: [...conversationsById.values()],
				truncated: true,
				backfill: positionSaved
					? conversationBackfillAt(conversationsById.values(), cursor)
					: (resumeBackfill ?? conversationBackfillAt([], 0)),
				...(resumeBackfill && contiguous && resumeBoundarySeen
					? {
							verifiedSuffixProgress: conversationBackfillAt(
								conversationsById.values(),
								cursor,
							),
						}
					: {}),
			};
		}
	}
}

/**
 * Pages pipelined ahead of a full search walk. Six matches the reference
 * connector, which measured no throttling at that width.
 */
export const CONVERSATION_SEARCH_PREFETCH_PAGES = 6;

/**
 * Where the walk gets each search response. `attempt` 0 is the first read of
 * a cursor; later attempts are retries of a short page or the end re-probe.
 */
interface ConversationSearchPages {
	fetch(cursor: number, attempt: number): Promise<ChatGptFetchResult>;
}

function conversationSearchPath(cursor: number): string {
	return `/conversations/search?query=&cursor=${cursor}`;
}

function isConversationSearchDeferred(
	error: unknown,
): error is
	| ChatGptPlannedProviderBudgetDeferredError
	| ChatGptRecoverableRetryExhaustedError {
	return (
		error instanceof ChatGptPlannedProviderBudgetDeferredError ||
		error instanceof ChatGptRecoverableRetryExhaustedError
	);
}

function isConversationSearchRetryError(error: unknown): boolean {
	return (
		error instanceof Error &&
		CHATGPT_SEARCH_RETRY_ERROR_PATTERN.test(error.message)
	);
}

/**
 * The list walk stopped with a place to go on from. A plain SKIP_RESULT stops
 * the server from saving that place, and the next sync would list the same
 * conversations again.
 */
function emitConversationListDeferred(
	deps: StreamDeps,
	read: number,
	diagnostics: Record<string, unknown>,
): void {
	for (const stream of ["conversations", "messages"]) {
		if (!deps.requested.has(stream)) continue;
		deps.emit(
			moreToCome({
				stream,
				reason: "conversation_list_deferred",
				message:
					"This sync did not get through your whole ChatGPT conversation list, and the next one goes on with it",
				boundary: "conversations",
				positionSaved: true,
				read,
				diagnostics,
			}),
		);
	}
}

/** This run's time is up, and not some other limit or a busy account. */
function timeIsUp(deps: StreamDeps): boolean {
	return deps.runBudget?.reason() === "max_wall_clock";
}

/**
 * The run's time was up before every chat was opened. The rest is noted, chat
 * by chat; without this message the server waits for the next scheduled check.
 */
async function emitChatsDeferred(
	deps: StreamDeps,
	stream: "conversations" | "messages",
	read: number,
): Promise<void> {
	await deps.emit(
		moreToCome({
			stream,
			reason: "conversation_details_deferred",
			message:
				"This sync did not get through all of your ChatGPT chats, and the next one goes on with the rest",
			boundary: "conversation_details",
			positionSaved: true,
			read,
		}),
	);
}

/** `read` is how many rows the next run can go on after; 0 when it can't. */
async function emitConversationSearchDeferred(
	deps: StreamDeps,
	error:
		| ChatGptPlannedProviderBudgetDeferredError
		| ChatGptRecoverableRetryExhaustedError,
	cursor: number,
	read: number,
): Promise<void> {
	const diagnostics = {
		cursor,
		reason:
			error instanceof ChatGptPlannedProviderBudgetDeferredError
				? error.reason
				: error.class,
	};
	if (read > 0) {
		emitConversationListDeferred(deps, read, diagnostics);
		return;
	}
	await Promise.all(
		["conversations", "messages"]
			.filter((stream) => deps.requested.has(stream))
			.map((stream) =>
				deps.emit({
					type: "SKIP_RESULT",
					stream,
					reason: "upstream_pressure",
					message: "Conversation listing is deferred until the next run",
					recovery_hint: { action: "retry_by_runtime", retryable: true },
					diagnostics,
				}),
			),
	);
}

/** Only the consumer waits/probes. Speculative reads retain their errors and
 * drain before recovery; they never start independent cooldown loops. */
function conversationSearchRecovery(
	deps: StreamDeps,
	pathForCursor: (cursor: number) => string = conversationSearchPath,
) {
	const runBudget = deps.runBudget ?? new ChatGptRunBudget();
	let consecutiveWaits = 0;
	let pressured = false;
	let exhausted:
		| ChatGptPlannedProviderBudgetDeferredError
		| ChatGptRecoverableRetryExhaustedError
		| null = null;
	const request = async (cursor: number): Promise<ChatGptFetchResult> => {
		if (exhausted) {
			throw exhausted;
		}
		const capReason = runBudget.reason();
		if (capReason === "max_wall_clock") {
			throw new ChatGptPlannedProviderBudgetDeferredError(
				"Conversation listing reached the run limit",
				capReason,
			);
		}
		const response = await deps.api.fetch(pathForCursor(cursor));
		if (response.status === 200) {
			consecutiveWaits = 0;
			// Listing owns this response's success observation; detail pacing keeps
			// its existing additive increase policy, without listing accelerating it.
			deps.providerBudget?.recordSuccess({ suppressAdditiveIncrease: true });
			await emitChatGptProviderBudgetTransitions({
				emit: deps.emit,
				providerBudget: deps.providerBudget,
			});
		}
		return response;
	};
	const wait = async (
		error: unknown,
		drainedErrors: readonly unknown[] = [],
	): Promise<void> => {
		if (
			!(
				isChatGptTransientCircuitDefer(error) ||
				error instanceof ChatGptRecoverableRetryExhaustedError
			)
		) {
			throw error;
		}
		pressured = true;
		// Pay the largest provider delay once after draining, rather than starting
		// an independent cooldown loop for every speculative pressure report.
		const fallbackCooldownMs = Math.max(
			0,
			...[error, ...drainedErrors].map((pressure) =>
				pressure instanceof ChatGptRecoverableRetryExhaustedError
					? (pressure.networkPressure?.retry_after_ms ??
						(deps.providerBudget?.circuitCooldownMs()
							? 0
							: CHATGPT_DEFAULT_CIRCUIT_BREAKER_RESET_TIMEOUT_MS))
					: 0,
			),
		);
		const waitMs = exhausted
			? null
			: chatGptCircuitWaitMs(
					deps.providerBudget,
					runBudget,
					consecutiveWaits,
					fallbackCooldownMs,
				);
		if (waitMs === null) {
			exhausted = error;
			throw error;
		}
		consecutiveWaits += 1;
		await deps.emit({
			type: "PROGRESS",
			stream: "conversations",
			message: `ChatGPT is slowing down requests; waiting ${formatUserWait(waitMs)} before continuing`,
		});
		await waitForConversationListRetry(deps, waitMs);
	};
	return {
		request,
		wait,
		pressured: () => pressured,
		async fetch(cursor: number): Promise<ChatGptFetchResult> {
			for (;;) {
				try {
					return await request(cursor);
				} catch (error) {
					await wait(error);
				}
			}
		},
	};
}

function inOrderConversationSearchPages(
	recovery: ReturnType<typeof conversationSearchRecovery>,
): ConversationSearchPages {
	return {
		fetch: (cursor) => recovery.fetch(cursor),
	};
}

type SettledSearchPage =
	| { ok: true; response: ChatGptFetchResult }
	| { ok: false; error?: unknown };

/**
 * Requests the first read of the next `width` grid cursors at once, but hands
 * each response to the walk only when the walk asks for that cursor, in walk
 * order. Retries of a short page and the end re-probe are fresh requests sent
 * alone, once no prefetched read is in flight. A failed read is never used:
 * it is requested again alone. Any failure or new rate limiting stops further
 * prefetching for this walk. A short page with no continuation only pauses it:
 * the provider returns such pages mid-list, and the next page that does not
 * end the list resumes reading ahead.
 */
function prefetchingConversationSearchPages(
	deps: StreamDeps,
	width: number,
	recovery: ReturnType<typeof conversationSearchRecovery>,
	startCursor: number,
): ConversationSearchPages & {
	/** Waits until no prefetched read is still in flight. */
	settle(): Promise<void>;
	/** True once any read was requested before the walk reached its cursor. */
	prefetched(): boolean;
	/** Newest update time on the first-page reads, taken before any prefetch. */
	firstPageNewest(): string | null;
	/** True if a row came back under two different cursors. */
	overlapped(): boolean;
	/** Cursors whose answers, together, held fewer rows than a full page. */
	shortPages(): number[];
	/** Reads a cursor alone and checks its rows; null if the read failed. */
	readAgain(cursor: number): Promise<ChatGptFetchResult | null>;
} {
	const inFlight = new Map<number, Promise<SettledSearchPage>>();
	// Counts reads until they settle, including reads for cursors the walk
	// skipped, so at most `width` requests are ever in flight.
	let outstanding = 0;
	const rateLimitedAtStart = deps.preDetailPressure?.rateLimited ?? 0;
	let enabled = true;
	// Set while the newest page handed to the walk looked like the last one.
	let paused = false;
	let prefetched = false;
	let overlapped = false;
	const cursorById = new Map<string, number>();
	// Rows the walk was handed, by cursor.
	const pageRows = new Map<number, Set<string>>();
	const handed = (
		cursor: number,
		response: ChatGptFetchResult,
	): ChatGptFetchResult => {
		const items = isChatGptJsonObject(response.json)
			? response.json.items
			: undefined;
		const rows = pageRows.get(cursor) ?? new Set<string>();
		pageRows.set(cursor, rows);
		for (const raw of Array.isArray(items) ? items : []) {
			const id = isChatGptJsonObject(raw)
				? typeof raw.id === "string"
					? raw.id
					: raw.conversation_id
				: undefined;
			if (typeof id === "string") {
				rows.add(id);
			}
		}
		return response;
	};
	let firstPageNewest: string | null = null;
	const handledPressure = new Set<unknown>();
	const settle = async (currentError?: unknown): Promise<void> => {
		// Settled reads stay usable: the walk may still reach those cursors.
		const settled = await Promise.all(inFlight.values());
		const errors = settled.flatMap((result) =>
			!result.ok && result.error !== undefined ? [result.error] : [],
		);
		if (currentError !== undefined) errors.push(currentError);
		for (const error of errors) {
			if (
				!isConversationSearchDeferred(error) &&
				!isConversationSearchRetryError(error)
			)
				throw error;
		}
		if (
			currentError instanceof ChatGptPlannedProviderBudgetDeferredError &&
			!isChatGptTransientCircuitDefer(currentError)
		)
			throw currentError;
		const pressures = errors.filter(
			(error) =>
				!handledPressure.has(error) &&
				(isChatGptTransientCircuitDefer(error) ||
					error instanceof ChatGptRecoverableRetryExhaustedError),
		);
		if (pressures.length > 0) {
			enabled = false;
			for (const error of pressures) handledPressure.add(error);
			await recovery.wait(pressures[0], pressures);
			inFlight.clear();
		}
	};
	const noteRows = (cursor: number, response: ChatGptFetchResult): void => {
		const items = isChatGptJsonObject(response.json)
			? response.json.items
			: undefined;
		if (!Array.isArray(items)) {
			return;
		}
		const inResponse = new Set<string>();
		for (const raw of items) {
			if (!isChatGptJsonObject(raw)) {
				continue;
			}
			const id = typeof raw.id === "string" ? raw.id : raw.conversation_id;
			if (typeof id !== "string") {
				continue;
			}
			// A repeat inside one page can make a short page look full.
			if (inResponse.has(id)) {
				overlapped = true;
			}
			inResponse.add(id);
			const seenAt = cursorById.get(id);
			if (seenAt === undefined) {
				cursorById.set(id, cursor);
			} else if (seenAt !== cursor) {
				overlapped = true;
			}
		}
	};
	const alone = async (cursor: number): Promise<ChatGptFetchResult> => {
		enabled = false;
		await settle();
		if (recovery.pressured()) {
			inFlight.clear();
		}
		return recovery.fetch(cursor);
	};
	// A read sent while prefetched reads were in flight may have failed only
	// because of the burst. Send it again alone, as the in-order walk would.
	const read = async (
		cursor: number,
	): Promise<{ response: ChatGptFetchResult; crowded: boolean }> => {
		const crowded = outstanding > 0;
		try {
			const response = await recovery.request(cursor);
			if (response.status === 200 || !crowded) {
				return { response, crowded };
			}
		} catch (error) {
			if (isConversationSearchDeferred(error)) {
				enabled = false;
				await settle(error);
				inFlight.clear();
				return { response: await alone(cursor), crowded: false };
			}
			if (!crowded || !isConversationSearchRetryError(error)) {
				throw error;
			}
		}
		return { response: await alone(cursor), crowded: false };
	};
	const request = (cursor: number): Promise<SettledSearchPage> => {
		outstanding += 1;
		const failed = (error?: unknown): SettledSearchPage => {
			// Failures count toward the run's pressure budget: stop at the first.
			enabled = false;
			return { ok: false, error };
		};
		return recovery
			.request(cursor)
			.then((response): SettledSearchPage => {
				if (response.status !== 200) {
					return failed();
				}
				// Check every answer, used or not: a misplaced page can make
				// the walk skip the cursor whose rows it repeats.
				noteRows(cursor, response);
				return { ok: true, response };
			}, failed)
			.finally(() => {
				outstanding -= 1;
			});
	};
	const noteFirstPage = (response: ChatGptFetchResult): void => {
		const items = isChatGptJsonObject(response.json)
			? response.json.items
			: undefined;
		if (!Array.isArray(items)) {
			return;
		}
		for (const raw of items) {
			const updateIso =
				isChatGptJsonObject(raw) && raw.update_time
					? tsToIso(raw.update_time)
					: null;
			if (
				updateIso &&
				(firstPageNewest === null || updateIso > firstPageNewest)
			) {
				firstPageNewest = updateIso;
			}
		}
	};
	return {
		async fetch(cursor, attempt) {
			if (recovery.pressured()) {
				enabled = false;
			}
			if ((deps.preDetailPressure?.rateLimited ?? 0) > rateLimitedAtStart) {
				enabled = false;
			}
			if (cursor === 0) {
				// The first page is the baseline for the end check, so it is read
				// before anything is prefetched.
				const response = await recovery.fetch(0);
				noteFirstPage(response);
				noteRows(0, response);
				return handed(0, response);
			}
			if (attempt > 0) {
				// Retries of a short page and the end re-probe go alone, as in the
				// in-order walk: crowded reads must not decide what a page holds.
				await settle();
				const response = await recovery.fetch(cursor);
				noteRows(cursor, response);
				paused = conversationSearchPageEnds(response);
				return handed(cursor, response);
			}
			if (enabled && !paused) {
				// A read of this cursor that is not prefetched is sent below.
				const limit = inFlight.has(cursor) ? width : width - 1;
				for (let ahead = 1; ahead < width; ahead += 1) {
					const next = cursor + ahead * CONVERSATION_PAGE_SIZE;
					if (
						outstanding >= limit ||
						next - startCursor >=
							(deps.conversationListLimit ?? CONVERSATION_LIST_LIMIT)
					) {
						break;
					}
					if (inFlight.has(next)) {
						continue;
					}
					inFlight.set(next, request(next));
					prefetched = true;
				}
			}
			const pending = inFlight.get(cursor);
			inFlight.delete(cursor);
			let response: ChatGptFetchResult;
			let crowded = true;
			if (pending) {
				const settled = await pending;
				if (!settled.ok && settled.error !== undefined) {
					enabled = false;
					await settle(settled.error);
					inFlight.clear();
					if (
						!isConversationSearchDeferred(settled.error) &&
						!isConversationSearchRetryError(settled.error)
					) {
						throw settled.error;
					}
				}
				response = settled.ok ? settled.response : await alone(cursor);
				crowded = settled.ok;
			} else {
				({ response, crowded } = await read(cursor));
			}
			// Only a lone read may move the walk off the 30-row grid.
			if (crowded && conversationSearchLeavesGrid(cursor, response)) {
				response = await alone(cursor);
			}
			noteRows(cursor, response);
			// A short page with no continuation may be the last one. Pause
			// reading ahead, so the end re-probe does not wait on reads past it.
			paused = conversationSearchPageEnds(response);
			return handed(cursor, response);
		},
		settle,
		prefetched: () => prefetched,
		firstPageNewest: () => firstPageNewest,
		overlapped: () => overlapped,
		shortPages: () =>
			[...pageRows]
				.filter(
					([, rows]) => rows.size > 0 && rows.size < CONVERSATION_PAGE_SIZE,
				)
				.map(([cursor]) => cursor)
				.sort((a, b) => a - b),
		async readAgain(cursor) {
			await settle();
			try {
				const response = await recovery.fetch(cursor);
				if (response.status !== 200) {
					return null;
				}
				noteRows(cursor, response);
				return response;
			} catch (error) {
				if (
					!(
						isConversationSearchDeferred(error) ||
						isConversationSearchRetryError(error)
					)
				) {
					throw error;
				}
				return null;
			}
		},
	};
}

/**
 * Reads each short page once more, one at a time, and adds the rows it now
 * holds. Returns null if a read failed: the pass then proves nothing.
 */
async function rereadShortConversationSearchPages(
	pages: Pick<
		ReturnType<typeof prefetchingConversationSearchPages>,
		"readAgain" | "shortPages"
	>,
	listed: ConversationListResult,
): Promise<ConversationListResult | null> {
	const byId = new Map(listed.items.map((item) => [item.id, item]));
	for (const cursor of pages.shortPages()) {
		const response = await pages.readAgain(cursor);
		if (response === null) return null;
		const items = isChatGptJsonObject(response.json)
			? response.json.items
			: undefined;
		for (const raw of Array.isArray(items) ? items : []) {
			if (!isChatGptJsonObject(raw)) continue;
			const id = typeof raw.id === "string" ? raw.id : raw.conversation_id;
			if (typeof id === "string" && id.length > 0 && !byId.has(id))
				byId.set(id, { ...raw, id } as ConversationListItem);
		}
	}
	return byId.size === listed.items.length
		? listed
		: { ...listed, items: [...byId.values()] };
}

function conversationSearchLeavesGrid(
	cursor: number,
	response: ChatGptFetchResult,
): boolean {
	if (!isChatGptJsonObject(response.json)) return false;
	const next = response.json.next_cursor ?? response.json.nextCursor;
	if (next === null || next === undefined) return false;
	return Number(next) !== cursor + CONVERSATION_PAGE_SIZE;
}

function conversationSearchPageEnds(response: ChatGptFetchResult): boolean {
	if (!isChatGptJsonObject(response.json)) return false;
	const { items } = response.json;
	const next = response.json.next_cursor ?? response.json.nextCursor;
	return (
		Array.isArray(items) &&
		items.length < CONVERSATION_PAGE_SIZE &&
		(next === null || next === undefined) &&
		response.json.has_more !== true
	);
}

/**
 * Reads the first page again after a prefetched walk, with the walk's own
 * rule for short pages: up to three reads 400 ms apart, stopping at a full
 * page, rows unioned. Returns null if a read fails.
 */
async function readConversationSearchFirstPage(
	deps: StreamDeps,
	recovery: ReturnType<typeof conversationSearchRecovery>,
): Promise<unknown[] | null> {
	const rows: unknown[] = [];
	try {
		for (let read = 0; read < 3; read += 1) {
			if (read > 0) {
				await waitForConversationListRetry(deps, 400);
			}
			const response = await recovery.fetch(0);
			const page =
				response.status === 200 && isChatGptJsonObject(response.json)
					? response.json.items
					: undefined;
			if (!Array.isArray(page)) {
				return null;
			}
			rows.push(...page);
			if (page.length >= CONVERSATION_PAGE_SIZE) {
				break;
			}
		}
	} catch (error) {
		if (
			!(
				isConversationSearchDeferred(error) ||
				isConversationSearchRetryError(error)
			)
		) {
			throw error;
		}
		return null;
	}
	return rows;
}

/**
 * A first-page row that is newer than the first-page reads before the walk,
 * or newer than when the walk saw it, means the list changed while pages were
 * in flight. An unreadable or empty first page proves nothing.
 */
function conversationSearchFirstPageUnchanged(
	items: readonly unknown[] | null,
	firstPageNewest: string | null,
	listed: readonly ConversationListItem[],
): boolean {
	if (items === null || (items.length === 0 && listed.length > 0)) return false;
	const seenUpdate = new Map(
		listed.map((item) => [
			item.id,
			item.update_time ? tsToIso(item.update_time) : null,
		]),
	);
	return items.every((raw) => {
		if (!isChatGptJsonObject(raw)) return false;
		const id = typeof raw.id === "string" ? raw.id : raw.conversation_id;
		if (typeof id !== "string") return false;
		const updateIso = raw.update_time ? tsToIso(raw.update_time) : null;
		if (!seenUpdate.has(id))
			return (
				updateIso !== null &&
				firstPageNewest !== null &&
				updateIso < firstPageNewest
			);
		const seen = seenUpdate.get(id) ?? null;
		return updateIso === null
			? seen === null
			: seen !== null && updateIso <= seen;
	});
}

function conversationSearchNextCursor(
	json: unknown,
	cursor: number,
	itemCount: number,
	pageSize: number,
): number | null {
	if (!isChatGptJsonObject(json))
		return itemCount > 0 ? cursor + pageSize : null;
	const raw = json.next_cursor ?? json.nextCursor;
	if (typeof raw === "number" && Number.isSafeInteger(raw) && raw > cursor)
		return raw;
	if (typeof raw === "string" && /^\d+$/.test(raw)) {
		const parsed = Number(raw);
		if (Number.isSafeInteger(parsed) && parsed > cursor) return parsed;
	}
	if (raw === null || json.has_more === false) return null;
	if (typeof json.has_more === "boolean")
		return json.has_more ? cursor + pageSize : null;
	return itemCount > 0 ? cursor + pageSize : null;
}

function emitConversationListUnstable(
	deps: StreamDeps,
	message: string,
	diagnostics: Record<string, unknown>,
): void {
	for (const stream of ["conversations", "messages"] as const) {
		if (!deps.requested.has(stream)) {
			continue;
		}
		deps.emit({
			type: "SKIP_RESULT",
			stream,
			reason: "conversation_list_unstable",
			message: `${message}; retry this stream`,
			recovery_hint: { action: "retry_by_runtime", retryable: true },
			diagnostics,
		});
	}
}

function waitForConversationListRetry(
	deps: StreamDeps,
	milliseconds: number,
): Promise<void> {
	const waitMs = Math.min(
		milliseconds,
		deps.runBudget?.remainingWallClockMs() ?? Number.POSITIVE_INFINITY,
		deps.providerBudget?.runBudget?.remainingWallClockMs() ??
			Number.POSITIVE_INFINITY,
	);
	return waitMs > 0
		? (deps.sleep?.(waitMs) ?? Promise.resolve())
		: Promise.resolve();
}

function conversationIsAfterCursor(
	c: ConversationListItem,
	priorCursor: string | null,
): boolean {
	if (!priorCursor) {
		return true;
	}
	const updateIso = c.update_time ? tsToIso(c.update_time) : null;
	return !updateIso || updateIso > priorCursor;
}

function oldestConversationCursor(
	a: string | null,
	b: string | null,
): string | null {
	if (!(a && b)) {
		return null;
	}
	return a <= b ? a : b;
}

function oldestAvailableConversationCursor(
	a: string | null,
	b: string | null,
): string | null {
	if (!a) return b;
	if (!b) return a;
	return a <= b ? a : b;
}

function newestConversationCursor(
	a: string | null,
	b: string | null,
): string | null {
	if (!(a && b)) return a || b;
	return a >= b ? a : b;
}

type ConversationListForCursor = (
	cursor: string | null,
) => Promise<ConversationListResult>;

async function selectConversationListsForRequestedStreams({
	wantsConversations,
	wantsMessages,
	priorConversationsCursor,
	priorMessagesCursor,
	listForCursor,
}: {
	wantsConversations: boolean;
	wantsMessages: boolean;
	priorConversationsCursor: string | null;
	priorMessagesCursor: string | null;
	listForCursor: ConversationListForCursor;
}): Promise<{
	conversationsToSync: ConversationListItem[];
	messageDetailConversations: ConversationListItem[];
	backfill: ConversationBackfill | null;
	// Whether the list backing THAT stream's selection was truncated by a
	// failed/unreadable page. When `wantsConversations && wantsMessages` share
	// one underlying list call, a truncation of that shared call truncates both
	// — the walk stopped before it could prove it saw everything newer than
	// either cursor, so neither cursor may advance and neither stream may claim
	// coverage this run.
	conversationsListTruncated: boolean;
	messagesListTruncated: boolean;
	// Rows only a resumed list continuation reached: no run has emitted them.
	conversationsBackfillIds: ReadonlySet<string>;
}> {
	if (wantsConversations && wantsMessages) {
		const sharedCursor = oldestConversationCursor(
			priorConversationsCursor,
			priorMessagesCursor,
		);
		const sharedList = await listForCursor(sharedCursor);
		const backfillIds = new Set(
			(sharedList.backfillItems ?? []).map((c) => c.id),
		);
		return {
			conversationsToSync: sharedList.items.filter(
				(c) =>
					backfillIds.has(c.id) ||
					conversationIsAfterCursor(c, priorConversationsCursor),
			),
			messageDetailConversations: sharedList.items.filter(
				(c) =>
					backfillIds.has(c.id) ||
					conversationIsAfterCursor(c, priorMessagesCursor),
			),
			backfill: sharedList.backfill,
			conversationsListTruncated: sharedList.truncated,
			messagesListTruncated: sharedList.truncated,
			conversationsBackfillIds: backfillIds,
		};
	}
	if (wantsConversations) {
		const list = await listForCursor(priorConversationsCursor);
		const backfillIds = new Set((list.backfillItems ?? []).map((c) => c.id));
		return {
			conversationsToSync: list.items.filter(
				(c) =>
					backfillIds.has(c.id) ||
					conversationIsAfterCursor(c, priorConversationsCursor),
			),
			messageDetailConversations: [],
			backfill: list.backfill,
			conversationsListTruncated: list.truncated,
			messagesListTruncated: false,
			conversationsBackfillIds: backfillIds,
		};
	}
	if (wantsMessages) {
		const list = await listForCursor(priorMessagesCursor);
		const backfillIds = new Set((list.backfillItems ?? []).map((c) => c.id));
		return {
			conversationsToSync: [],
			messageDetailConversations: list.items.filter(
				(c) =>
					backfillIds.has(c.id) ||
					conversationIsAfterCursor(c, priorMessagesCursor),
			),
			backfill: list.backfill,
			conversationsListTruncated: false,
			messagesListTruncated: list.truncated,
			conversationsBackfillIds: new Set(),
		};
	}
	return {
		conversationsToSync: [],
		messageDetailConversations: [],
		backfill: null,
		conversationsListTruncated: false,
		messagesListTruncated: false,
		conversationsBackfillIds: new Set(),
	};
}

// ε ANTI-PHASE-LOCK JITTER, NOT a rate floor. The lane waits
// `max(launchDelay≈εjitter, cooldown, pacingDelayHint())`; the GCRA rate-AIMD
// (pacingDelayHint) is the SOLE rate authority. These bounds are a sub-second
// ±ε noise band — a single serial collector has no competing flows for which a
// jitter *floor* has any convergence role, so jitter survives only to break
// timing patterns, never to cap throughput below the controller's learned rate.
// (Legacy 1500/3000 was a hand-tuned manual throttle that overrode the
// controller from below — the single biggest delete per the SLVP ideal.)
const CONVO_DETAIL_PAUSE_MIN_MS = 0;
const CONVO_DETAIL_PAUSE_MAX_MS = 150;
const CONVO_DETAIL_INITIAL_CONCURRENCY = 1;
// Concurrency is a HARD, NON-ADAPTIVE ceiling of 1 — not a second control
// dimension. With max === initial === 1 the lane's concurrency-AIMD
// (maybeIncreaseConcurrency) is inert dead code (`currentConcurrency >=
// maxConcurrency` is always true); rate is the single adaptive variable.
const CONVO_DETAIL_MAX_CONCURRENCY = 1;

// ─── Cold-state A/B probe overrides (DEFAULTS FROZEN) ────────────────────
//
// The detail-lane concurrency MUST stay at `1` in production until a
// genuinely cold-state live run produces clean evidence — see
// openspec/changes/add-connector-adaptive-lanes (design.md "Live Evidence":
// "ChatGPT `maxConcurrency` MUST stay at `1`...") and its Tasks §6 owner-only
// gate. The 2026-06-02 A/B probe showed even the minimal serial lane hits
// ~38% bare-429 on a hot account, so raising request rate is unsafe while
// hot and only justified from a cold start.
//
// These resolvers exist solely to let the OWNER run that cold-state A/B
// against the REAL connector lane (with real DETAIL_GAP/cursor semantics)
// without hand-editing — and committing — the frozen constants. They are
// PROBE-ONLY knobs: when the env vars are unset/invalid the production
// defaults (concurrency 1 / 1, ε-jitter 0ms / 150ms) hold exactly. The pause
// knobs now tune the ε anti-phase-lock band, NOT a rate floor — the GCRA
// rate-AIMD is the rate authority. Do NOT set the concurrency probe in a
// production environment; setting concurrency > 1 against a hot account
// increases 429 pressure.
const CHATGPT_DETAIL_INITIAL_CONCURRENCY_ENV =
	"PDPP_CHATGPT_DETAIL_INITIAL_CONCURRENCY_PROBE";
const CHATGPT_DETAIL_MAX_CONCURRENCY_ENV =
	"PDPP_CHATGPT_DETAIL_MAX_CONCURRENCY_PROBE";
const CHATGPT_DETAIL_PAUSE_MIN_MS_ENV =
	"PDPP_CHATGPT_DETAIL_PAUSE_MIN_MS_PROBE";
const CHATGPT_DETAIL_PAUSE_MAX_MS_ENV =
	"PDPP_CHATGPT_DETAIL_PAUSE_MAX_MS_PROBE";
// Hard ceiling on the probe override. Even a cold-state A/B should not fan out
// beyond dataconnect's own batch size (5); anything higher is not an A/B, it is
// a different, untested posture.
const CHATGPT_DETAIL_PROBE_MAX_CONCURRENCY_CEILING = 5;

/**
 * Most `/conversations/batch` requests in flight at once. Defaults to 4, the
 * reference connector's measured width; an override is capped at 8.
 */
export function resolveChatGptBatchMaxParallelism(
	env: NodeJS.ProcessEnv = process.env,
): number {
	return resolvePositiveIntOverride(
		env[CHATGPT_BATCH_MAX_PARALLELISM_ENV],
		CHATGPT_BATCH_MAX_PARALLELISM,
		CHATGPT_BATCH_MAX_PARALLELISM_CEILING,
	);
}

function resolvePositiveIntOverride(
	raw: string | undefined,
	fallback: number,
	ceiling: number,
): number {
	const trimmed = raw?.trim();
	if (!trimmed) {
		return fallback;
	}
	const parsed = Number(trimmed);
	if (!Number.isInteger(parsed) || parsed < 1) {
		return fallback;
	}
	return Math.min(parsed, ceiling);
}

function resolvePositiveMsOverride(
	raw: string | undefined,
	fallback: number,
): number {
	const trimmed = raw?.trim();
	if (!trimmed) {
		return fallback;
	}
	const parsed = Number(trimmed);
	if (!Number.isFinite(parsed) || parsed < 0) {
		return fallback;
	}
	return Math.floor(parsed);
}

export interface ChatGptDetailLaneTuning {
	initialConcurrency: number;
	maxConcurrency: number;
	pauseMaxMs: number;
	pauseMinMs: number;
}

/**
 * Resolve the conversation-detail lane tuning. With no probe env vars set this
 * returns the frozen production defaults; the OpenSpec concurrency constraint is
 * therefore preserved by default. Invalid values fall back to the default for
 * that knob. `maxConcurrency` is capped at `CHATGPT_DETAIL_PROBE_MAX_CONCURRENCY_CEILING`
 * and clamped to be >= `initialConcurrency`; `pauseMaxMs` is clamped to be >=
 * `pauseMinMs` so the lane's jitter window is always valid.
 */
export function resolveChatGptDetailLaneTuning(
	env: NodeJS.ProcessEnv = process.env,
): ChatGptDetailLaneTuning {
	const initialConcurrency = resolvePositiveIntOverride(
		env[CHATGPT_DETAIL_INITIAL_CONCURRENCY_ENV],
		CONVO_DETAIL_INITIAL_CONCURRENCY,
		CHATGPT_DETAIL_PROBE_MAX_CONCURRENCY_CEILING,
	);
	const maxConcurrency = Math.max(
		initialConcurrency,
		resolvePositiveIntOverride(
			env[CHATGPT_DETAIL_MAX_CONCURRENCY_ENV],
			CONVO_DETAIL_MAX_CONCURRENCY,
			CHATGPT_DETAIL_PROBE_MAX_CONCURRENCY_CEILING,
		),
	);
	const pauseMinMs = resolvePositiveMsOverride(
		env[CHATGPT_DETAIL_PAUSE_MIN_MS_ENV],
		CONVO_DETAIL_PAUSE_MIN_MS,
	);
	const pauseMaxMs = Math.max(
		pauseMinMs,
		resolvePositiveMsOverride(
			env[CHATGPT_DETAIL_PAUSE_MAX_MS_ENV],
			CONVO_DETAIL_PAUSE_MAX_MS,
		),
	);
	return { initialConcurrency, maxConcurrency, pauseMinMs, pauseMaxMs };
}

// ─── Cold-state preflight source-pressure classifier ────────────────────
//
// The cold-state A/B (PDPP_CHATGPT_DETAIL_MAX_CONCURRENCY_PROBE > 1) is the
// owner-only test that decides whether ChatGPT detail concurrency may ever rise
// above the frozen serial default. The 2026-06-02 evidence showed the throttle
// is per-ACCOUNT and time-varying: the same serial lane saw ~38% bare-429 while
// hot, then 0% hours later once cold. Raising concurrency is only safe from a
// genuinely cold start; firing a faster posture into a hot account is exactly
// the escalation the prior probe declined.
//
// This preflight closes that gap WITHOUT touching production. When the owner
// opts into the A/B by raising probe concurrency, the connector first fires a
// few SERIAL, content-free GET detail probes to classify the account. The
// request necessarily targets a conversation id, but the probe never parses or
// captures bodies and never emits bodies, titles, ids, or tokens. If any probe
// 429s, the run is forced back to the frozen serial posture (1/1) for safety
// and the faster posture is abandoned for this run. Only a clean preflight lets
// the requested faster tuning through.
//
// Invariants:
//   - Skipped entirely when maxConcurrency === 1 (production). No extra requests
//     on a normal run; the OpenSpec serial constraint holds byte-for-byte.
//   - Fails SAFE: any probe error or 429 → serial. It can only ever make a run
//     MORE conservative, never less.
//   - Reads only HTTP status. Emits no records and no sensitive strings.
const CHATGPT_PREFLIGHT_PROBE_COUNT = 3;

export interface ChatGptSourcePressureClassification {
	attempted: number;
	classification: "cold" | "pressured";
	rateLimited: number;
}

function isChatGptPressureStatus(status: number | undefined): boolean {
	return isChatGptRetryableStatus(status);
}

function rateLimitedCountForPreflightError(error: unknown): number {
	return error instanceof ChatGptRecoverableRetryExhaustedError ? 1 : 0;
}

function fetchChatGptPressureProbeStatus(
	deps: Pick<StreamDeps, "api">,
	id: string,
): Promise<Pick<ChatGptFetchResult, "headers" | "status">> {
	if (!deps.api.fetchStatus) {
		throw new Error("ChatGPT status-only preflight is unavailable");
	}
	return deps.api.fetchStatus(`/conversation/${encodeURIComponent(id)}`);
}

async function classifyChatGptSerialPressure(
	deps: Pick<StreamDeps, "api">,
	ids: readonly string[],
): Promise<ChatGptSourcePressureClassification> {
	let attempted = 0;
	let rateLimited = 0;
	for (const id of ids) {
		attempted += 1;
		let status: number;
		try {
			const res = await fetchChatGptPressureProbeStatus(deps, id);
			({ status } = res);
		} catch (err) {
			rateLimited += rateLimitedCountForPreflightError(err);
			return { attempted, classification: "pressured", rateLimited };
		}
		if (isChatGptPressureStatus(status)) {
			rateLimited += 1;
			return { attempted, classification: "pressured", rateLimited };
		}
	}
	return { attempted, classification: "cold", rateLimited };
}

async function classifyChatGptBurstPressure(
	deps: Pick<StreamDeps, "api">,
	probeIds: readonly string[],
	burstConcurrency: number,
): Promise<ChatGptSourcePressureClassification> {
	const burstSize = Math.max(0, Math.floor(burstConcurrency));
	const ids = probeIds.slice(0, Math.min(probeIds.length, burstSize));
	if (ids.length <= 1) {
		return { attempted: 0, classification: "cold", rateLimited: 0 };
	}
	const results = await Promise.allSettled(
		ids.map((id) => fetchChatGptPressureProbeStatus(deps, id)),
	);
	let rateLimited = 0;
	for (const result of results) {
		if (result.status === "rejected") {
			rateLimited += rateLimitedCountForPreflightError(result.reason);
			return {
				attempted: results.length,
				classification: "pressured",
				rateLimited,
			};
		}
		if (isChatGptPressureStatus(result.value.status)) {
			rateLimited += 1;
			return {
				attempted: results.length,
				classification: "pressured",
				rateLimited,
			};
		}
	}
	return { attempted: results.length, classification: "cold", rateLimited };
}

/**
 * Fire up to `probeCount` SERIAL, content-free detail probes and classify the
 * account, then optionally replay the same ids as one bounded burst canary that
 * matches the requested raised concurrency. Any 429 (or required-detail HTTP
 * failure) marks the account `pressured`; an all-200 sweep marks it `cold`.
 * Stops at the first serial 429 — one rate-limit signal is enough to force the
 * conservative posture, and continuing would add load to an already-pressured
 * bucket.
 *
 * Probes reuse the connector's own `api.fetchStatus` (so they ride the same
 * browser transport, auth, and `retryHttp`/fast-open path the real lane uses).
 * The browser fetch does not parse response JSON; only `status` is inspected.
 */
export async function classifyChatGptSourcePressure(
	deps: Pick<StreamDeps, "api">,
	probeIds: readonly string[],
	probeCount = CHATGPT_PREFLIGHT_PROBE_COUNT,
	burstConcurrency = 1,
): Promise<ChatGptSourcePressureClassification> {
	if (!deps.api.fetchStatus) {
		return { attempted: 0, classification: "pressured", rateLimited: 0 };
	}
	const ids = probeIds.slice(0, Math.max(0, probeCount));
	const serial = await classifyChatGptSerialPressure(deps, ids);
	if (serial.classification === "pressured") {
		return serial;
	}
	const burst = await classifyChatGptBurstPressure(
		deps,
		probeIds,
		burstConcurrency,
	);
	if (burst.classification === "pressured") {
		return {
			attempted: serial.attempted + burst.attempted,
			classification: "pressured",
			rateLimited: serial.rateLimited + burst.rateLimited,
		};
	}
	return {
		attempted: serial.attempted + burst.attempted,
		classification: "cold",
		rateLimited: 0,
	};
}

/** The frozen serial posture a pressured preflight forces a run back to. */
const CHATGPT_SERIAL_TUNING: ChatGptDetailLaneTuning = {
	initialConcurrency: CONVO_DETAIL_INITIAL_CONCURRENCY,
	maxConcurrency: CONVO_DETAIL_MAX_CONCURRENCY,
	pauseMinMs: CONVO_DETAIL_PAUSE_MIN_MS,
	pauseMaxMs: CONVO_DETAIL_PAUSE_MAX_MS,
};

/**
 * Decide the effective detail-lane tuning for this run. When the requested
 * tuning is the serial production default (maxConcurrency === 1) this is a
 * no-op: it returns the requested tuning without firing any probe, so a normal
 * run is byte-for-byte unchanged. When the owner has opted into a faster A/B
 * posture (maxConcurrency > 1), it runs a content-free serial preflight and
 * forces the run back to serial if the account is pressured.
 */
export async function applyChatGptColdStatePreflight(
	deps: StreamDeps,
	convosToSync: readonly ConversationListItem[],
	requestedTuning: ChatGptDetailLaneTuning,
): Promise<ChatGptDetailLaneTuning> {
	if (requestedTuning.maxConcurrency <= 1) {
		return requestedTuning;
	}
	const probeIds = convosToSync
		.slice(0, CHATGPT_PREFLIGHT_PROBE_COUNT)
		.map((c) => c.id);
	if (!probeIds.length) {
		return requestedTuning;
	}
	chatGptDiagnostic(
		`cold-state preflight: probing source pressure with ${probeIds.length} serial detail request(s) before raising detail concurrency to ${requestedTuning.maxConcurrency}`,
	);
	deps.emit({
		type: "PROGRESS",
		stream: "messages",
		message:
			"Checking how much ChatGPT will allow before fetching conversations",
	});
	const result = await classifyChatGptSourcePressure(
		deps,
		probeIds,
		CHATGPT_PREFLIGHT_PROBE_COUNT,
		requestedTuning.maxConcurrency,
	);
	if (result.classification === "pressured") {
		chatGptDiagnostic(
			`cold-state preflight: source is pressured (rate_limited=${result.rateLimited}/${result.attempted}); holding detail lane at serial concurrency=1 for this run`,
		);
		deps.emit({
			type: "PROGRESS",
			stream: "messages",
			message: "ChatGPT is busy; fetching conversations one at a time this run",
		});
		return CHATGPT_SERIAL_TUNING;
	}
	chatGptDiagnostic(
		`cold-state preflight: source is cold (${result.attempted}/${result.attempted} ok); allowing requested detail concurrency=${requestedTuning.maxConcurrency}`,
	);
	deps.emit({
		type: "PROGRESS",
		stream: "messages",
		message: "ChatGPT is responding well; fetching conversations",
	});
	return requestedTuning;
}

interface ConversationDetailPacingOptions {
	// Cumulative served-429 count at which the lane treats the account as hot and
	// waits out a bounded cool-down before resuming (deferring the tail as
	// upstream_pressure DETAIL_GAP records only on the bounded-wait fallback).
	// Defaults to resolveChatGptRateLimitDensityStop(); tests inject a small value
	// to exercise the trip without standing up real backoff.
	densityStopThreshold?: number;
	// Served 429s the run absorbed before this detail pass (list pagination + the
	// non-detail streams). Seeds the density tracker so pre-detail source pressure
	// carries forward. Defaults to the run-scoped accumulator on `deps`; tests
	// inject a fixed value to exercise the seed without a real list phase.
	preDetailRateLimited?: number;
	// Connector-agnostic provider budget controller. When present it owns
	// inter-request pacing for the detail lane, so the lane's ordinary launch
	// delay is neutralized to avoid stacking two pacing controllers.
	providerBudget?: ProviderBudgetController | null;
	random?: () => number;
	// Bounded-run budget for this detail pass. Tests inject a ChatGptRunBudget
	// (with a fake clock and/or a small request budget) to exercise the budget
	// deterministically without a real multi-hour run. Defaults to the run-scoped
	// budget on `deps`, and falls back to an env-resolved budget so production honors
	// PDPP_CHATGPT_MAX_DETAIL_FETCHES_PER_RUN / PDPP_CHATGPT_MAX_RUN_WALL_CLOCK_MS.
	runBudget?: ChatGptRunBudget;
	sleep?: (ms: number) => Promise<void> | void;
	// Max per-key DETAIL_GAP rows a run-cap tail materializes before folding the
	// older remainder into one backlog gap. Tests inject a small value to exercise
	// the bounded tail writer + backlog-cursor recovery without thousands of rows.
	// Defaults to resolveChatGptMaxTailDeferralGapsPerRun() (Infinity = unbounded
	// per-key behavior preserved). Time caps and source-pressure deferrals stay per-key.
	tailGapBound?: number;
	tuning?: ChatGptDetailLaneTuning;
	// Most batch requests in flight. Defaults to
	// resolveChatGptBatchMaxParallelism().
	batchMaxParallelism?: number;
}

interface ConversationDetailCoverage {
	// When a cap-tail deferral folds the older tail into a backlog gap, this is
	// that backlog gap's synthetic record_key. The forward-pass coverage must list
	// it as a required key so the commit gate sees it backed by a durable gap; the
	// older tail conversations are intentionally NOT required keys this run (they
	// become required when a later run re-lists and materializes them). Absent
	// (undefined) when the run materialized every tail conversation per-key.
	backlogGapKey?: string;
	/** True once a deferral (pressure, circuit, run cap) stopped this pass short. */
	deferred: boolean;
	/** Gaps left only because the wall clock stopped this pass. */
	wallClockDeferredKeys?: Array<string | number>;
	gapKeys: Array<string | number>;
	hydratedKeys: Array<string | number>;
	// Conversations the source cannot represent (source-unrepresentable.ts). A
	// refetch cannot undo it, so these are neither hydrated nor gapped but
	// explicitly skipped.
	// TODO(pdpp-runtime-permanent-gap): replace with DETAIL_GAP{retryable:false, reason:"source_unrepresentable"} + gap_keys once the build loop's runtime change lands.
	sourceUnrepresentableKeys: Array<string | number>;
	// Listed conversations whose detail answered 404/410 this run (see
	// `skipNotFoundConversation`), and the ones the messages cursor still owes.
	// Reported skipped until a run reads their detail (detail-not-found.ts).
	notFoundKeys: Array<string | number>;
}

function sleepMs(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function shouldEmitConversationDetailLaneProgress(
	event: AdaptiveLaneEvent,
): boolean {
	if (event.type === "queued" || event.outcome === "ok") {
		return false;
	}
	if (
		event.type === "completed" &&
		event.outcome === "terminal" &&
		event.reason === "upstream_pressure_deferred"
	) {
		return false;
	}
	return true;
}

function formatConversationDetailLaneProgress(
	event: AdaptiveLaneEvent,
): string {
	const parts = [
		`conversation-detail lane ${event.type}`,
		`active=${event.activeCount}`,
		`queued=${event.queueSize}`,
		`concurrency=${event.concurrency}/${event.maxConcurrency}`,
	];
	if (event.attempt !== undefined) {
		parts.push(`attempt=${event.attempt}`);
	}
	if (event.outcome !== undefined) {
		parts.push(`outcome=${event.outcome}`);
	}
	if (event.delayMs !== undefined) {
		parts.push(`delay_ms=${event.delayMs}`);
	}
	if (event.retryAfterMs !== undefined) {
		parts.push(`retry_after_ms=${event.retryAfterMs}`);
	}
	if (event.errorName !== undefined) {
		parts.push(`error=${event.errorName}`);
	}
	return parts.join(" ");
}

function safeConversationListItemHint(
	c: ConversationListItem,
): Record<string, string | number | boolean | null> {
	return {
		id: c.id,
		title: typeof c.title === "string" ? c.title : null,
		create_time:
			typeof c.create_time === "string" || typeof c.create_time === "number"
				? c.create_time
				: null,
		update_time:
			typeof c.update_time === "string" || typeof c.update_time === "number"
				? c.update_time
				: null,
		current_node: typeof c.current_node === "string" ? c.current_node : null,
		gizmo_id: typeof c.gizmo_id === "string" ? c.gizmo_id : null,
		is_archived: typeof c.is_archived === "boolean" ? c.is_archived : null,
		is_starred: typeof c.is_starred === "boolean" ? c.is_starred : null,
		workspace_id: typeof c.workspace_id === "string" ? c.workspace_id : null,
	};
}

function conversationListItemFromGap(
	gap: CollectContext["detailGaps"][number],
): ConversationListItem | null {
	const locator = gap.detail_locator;
	if (locator?.kind !== "chatgpt.conversation") {
		return null;
	}
	const hint = locator.list_item;
	if (!hint || typeof hint !== "object" || Array.isArray(hint)) {
		return null;
	}
	const id =
		typeof locator.conversation_id === "string"
			? locator.conversation_id
			: null;
	if (!id) {
		return null;
	}
	return { ...(hint as Record<string, unknown>), id } as ConversationListItem;
}

export type ConversationDetailIncompleteReason =
	| "branch_structurally_incomplete"
	| "detail_full_history_unavailable"
	| "detail_http_error"
	| "detail_mapping_missing"
	| "message_shape_rejected";

/** What `processConversationDetail` proved about one conversation's messages. */
export type ConversationDetailOutcome =
	| { complete: true }
	| { complete: false; reason: ConversationDetailIncompleteReason }
	// The source cannot represent a body (unknown-shape fallback cut): a refetch
	// returns the same bytes, so no retryable gap is owed.
	| SourceUnrepresentableOutcome
	| ConversationNotFoundOutcome;

/**
 * A listed conversation whose detail answered 404 or 410. The conversation may
 * be gone, but ChatGPT also answers 404 transiently or for a session in another
 * account or workspace context, so one answer does not settle it: the run skips
 * it, and the messages cursor owes it a read on later runs (detail-not-found.ts).
 */
type ConversationNotFoundOutcome = { complete: false; notFound: true };

const CONVERSATION_NOT_FOUND_OUTCOME: ConversationNotFoundOutcome = {
	complete: false,
	notFound: true,
};

function isConversationNotFound(
	outcome: object,
): outcome is ConversationNotFoundOutcome {
	return "notFound" in outcome;
}

/**
 * The messages pass's answer to a 404/410 detail. The conversation keeps its
 * list-only record, no message is emitted, and no DETAIL_GAP is written (a host
 * that does not serve gaps back would lose it; the cursor carries the retry
 * instead). The caller declares the key skipped in DETAIL_COVERAGE, so the
 * stream reads as covered short of it, not complete.
 */
async function skipNotFoundConversation(
	c: ConversationListItem,
	status: number,
	emitConversation: (
		c: ConversationListItem,
		detail: ConversationDetail | null,
	) => Promise<void>,
): Promise<ConversationNotFoundOutcome> {
	chatGptDiagnostic(
		`conversation_not_found: a listed conversation's detail returned http ${status}; its messages are skipped this run`,
	);
	await emitConversation(c, null);
	return CONVERSATION_NOT_FOUND_OUTCOME;
}

/**
 * Retryable gap for a conversation whose detail arrived but whose messages are
 * not the source's full content. The next run re-fetches it; until the same
 * conversation comes back clean the gap stays pending.
 */
function makeIncompleteConversationDetailGap(
	c: ConversationListItem,
	reason: ConversationDetailIncompleteReason,
): DetailGapMessage {
	// `reason` is a closed protocol enum; `retry_exhausted` arms no source
	// cooldown (this is not source pressure). The specific cause rides in the
	// locator so recovery and reviewers can tell the defect classes apart.
	return buildDetailGap({
		stream: "messages",
		recordKey: c.id,
		reason: "retry_exhausted",
		locator: {
			kind: "chatgpt.conversation",
			conversation_id: c.id,
			incomplete_reason: reason,
			list_item: safeConversationListItemHint(c),
		},
	});
}

function makeConversationDetailGap(
	c: ConversationListItem,
	error: ChatGptRecoverableRetryExhaustedError,
): DetailGapMessage {
	const networkPressure = omitAttemptBudget(error.networkPressure);
	return buildDetailGap({
		stream: "messages",
		recordKey: c.id,
		reason: error.class,
		locator: {
			kind: "chatgpt.conversation",
			conversation_id: c.id,
			list_item: safeConversationListItemHint(c),
		},
		error: {
			class: error.class,
			...(error.httpStatus === null ? {} : { httpStatus: error.httpStatus }),
			...(networkPressure === undefined ? {} : { networkPressure }),
		},
	});
}

function omitAttemptBudget(
	diagnostic: ChatGptNetworkPressureDiagnostic | undefined,
): ChatGptNetworkPressureDiagnostic | undefined {
	if (!diagnostic) {
		return;
	}
	const {
		attempt: _attempt,
		max_attempts: _maxAttempts,
		...safeDiagnostic
	} = diagnostic;
	return safeDiagnostic;
}

function makeDeferredConversationDetailGap(
	c: ConversationListItem,
	observedPressure: ChatGptRecoverableRetryExhaustedError,
): DetailGapMessage {
	const networkPressure = omitAttemptBudget(observedPressure.networkPressure);
	return buildDetailGap({
		stream: "messages",
		recordKey: c.id,
		reason: "upstream_pressure",
		locator: {
			kind: "chatgpt.conversation",
			conversation_id: c.id,
			list_item: safeConversationListItemHint(c),
		},
		error: {
			class: "upstream_pressure_deferred",
			...(observedPressure.httpStatus === null
				? {}
				: { httpStatus: observedPressure.httpStatus }),
			...(networkPressure === undefined ? {} : { networkPressure }),
		},
	});
}

/**
 * Synthesize the same recoverable-pressure error the per-conversation
 * exhaustion path throws, so the cumulative-429-density BOUNDED-WAIT FALLBACK
 * (a persistently-hot account that stayed hot across every cool-down wait) opens
 * the EXISTING upstream-pressure defer circuit and emits identical DETAIL_GAP
 * shapes rather than introducing a parallel deferral mechanism. NOT the primary
 * density response — that is wait-out-and-resume; this fires only once the
 * bounded wait budget is spent. No HTTP status: the trip is a run-level density
 * signal, not a single bad response.
 */
function makeRateLimitDensityPressureError(
	observedRateLimited: number,
): ChatGptRecoverableRetryExhaustedError {
	return new ChatGptRecoverableRetryExhaustedError(
		`ChatGPT conversation-detail lane stayed hot across the bounded cool-down waits after ${observedRateLimited} served 429s; deferring the remaining details as resumable gaps`,
		{
			class: "upstream_pressure",
			networkPressure: {
				endpoint_route: "/conversation/{id}",
				error_class: "rate_limit_density",
				method: "GET",
			},
		},
	);
}

/**
 * Build a resumable DETAIL_GAP for a conversation deferred because this run hit
 * its bounded-run cap (size or time), NOT because the source pressured us. The
 * wire `reason` is `retry_exhausted` — resumable and retryable next run, but it
 * does NOT arm the cross-run source-pressure cooldown governor the way
 * `upstream_pressure` / `rate_limited` would. A distinct `run_cap_deferred`
 * error class keeps the cap visibly separate from a source-pressure defer so
 * the console never reads a self-imposed bound as "the service is busy". No HTTP
 * status: nothing failed — the run simply stopped at its budget.
 */
function chatGptRunCapReasonFromProviderGate(
	gate: ProviderBudgetGate & { ok: false },
): ChatGptRunCapReason {
	if (gate.reason === "max_wall_clock") {
		return "max_wall_clock";
	}
	if (gate.reason === "retry_budget") {
		return "provider_retry_budget";
	}
	if (gate.reason === "circuit_open") {
		return "circuit_open";
	}
	return "max_detail_fetches";
}

function makeRunCapDeferredConversationDetailGap(
	c: ConversationListItem,
	capReason: ChatGptRunCapReason,
): DetailGapMessage {
	return buildDetailGap({
		stream: "messages",
		recordKey: c.id,
		reason: "retry_exhausted",
		locator: {
			kind: "chatgpt.conversation",
			conversation_id: c.id,
			list_item: safeConversationListItemHint(c),
		},
		error: {
			class: "run_cap_deferred",
			networkPressure: {
				endpoint_route: "/conversation/{id}",
				error_class: capReason,
				method: "GET",
			},
		},
	});
}

// Synthetic, stable record_key for the single backlog DETAIL_GAP a capped run
// folds its un-materialized older tail into. Stable so a rewrite (an older
// watermark) targets the same coverage slot; the durable row itself is replaced
// run-over-run (old resolved, fresh emitted) because the gap-store natural key
// includes detail_locator_json, which carries the watermark.
const CHATGPT_CONVERSATION_BACKLOG_RECORD_KEY =
	"__chatgpt_conversation_backlog__";
const CHATGPT_CONVERSATION_BACKLOG_LOCATOR_KIND =
	"chatgpt.conversation_backlog";

/**
 * Build the ONE durable backlog `DETAIL_GAP` that represents a capped run's
 * un-materialized older conversation tail. It carries a content-derived
 * `before_update_time` watermark (ISO) the next run re-lists from — NEVER an
 * offset — plus the count of conversations still owed. Same resumable
 * `retry_exhausted` / `run_cap_deferred` contract as the per-key cap gaps, so it
 * never arms the source-pressure cooldown. The `list_cursor` mirror is set for
 * protocol honesty even though recovery reads the watermark from the locator
 * (the recovery start-entry round-trips `detail_locator`, not `list_cursor`).
 */
function makeRunCapBacklogConversationDetailGap(
	beforeUpdateTimeIso: string,
	remaining: number,
	capReason: ChatGptRunCapReason,
): DetailGapMessage {
	return buildDetailGap({
		stream: "messages",
		recordKey: CHATGPT_CONVERSATION_BACKLOG_RECORD_KEY,
		reason: "retry_exhausted",
		listCursor: { before_update_time: beforeUpdateTimeIso },
		locator: {
			kind: CHATGPT_CONVERSATION_BACKLOG_LOCATOR_KIND,
			before_update_time: beforeUpdateTimeIso,
			remaining,
		},
		error: {
			class: "run_cap_deferred",
			networkPressure: {
				endpoint_route: "/conversations",
				error_class: capReason,
				method: "GET",
			},
		},
	});
}

/** The inclusive watermark a backlog-gap recovery re-lists from, or null if absent/invalid. */
function backlogGapBeforeUpdateTime(
	gap: CollectContext["detailGaps"][number],
): string | null {
	const locator = gap.detail_locator;
	if (!locator || locator.kind !== CHATGPT_CONVERSATION_BACKLOG_LOCATOR_KIND) {
		return null;
	}
	const before = (locator as { before_update_time?: unknown })
		.before_update_time;
	return typeof before === "string" && before !== "" ? before : null;
}

function makeConversationDetailCoverage(
	requiredKeys: Array<string | number>,
	coverage: ConversationDetailCoverage,
): DetailCoverageMessage {
	// The server saves no `messages` position while a required key is not
	// read. A conversation that is gone or can't be stored stays that way, so it
	// is not required: it shows as `considered` above `covered`.
	// The report names `messages`' own place. That is the one a chat not read
	// must hold back, and the Personal Server keeps no place of `messages` when
	// its report names another stream.
	const unreadable = new Set(
		[...coverage.sourceUnrepresentableKeys, ...coverage.notFoundKeys].map(
			String,
		),
	);
	return buildDetailCoverageMessage({
		stream: "messages",
		stateStream: "messages",
		requiredKeys: requiredKeys.filter((key) => !unreadable.has(String(key))),
		hydratedKeys: coverage.hydratedKeys,
		gapKeys: coverage.gapKeys,
		considered: requiredKeys.length,
		covered: coverage.hydratedKeys.length,
	});
}

/**
 * A scoped receipt for a run with no forward coverage to report: the owed
 * conversations, counted but not covered, with no messages this run.
 */
function makeOwedOnlyCoverage(owed: readonly string[]): DetailCoverageMessage {
	return makeConversationDetailCoverage([...owed], {
		deferred: false,
		gapKeys: [],
		hydratedKeys: [],
		sourceUnrepresentableKeys: [],
		notFoundKeys: [...owed],
	});
}

function makeConversationListCoverage(
	considered: number,
	covered = considered,
): DetailCoverageMessage {
	return buildDetailCoverageMessage({
		stream: "conversations",
		stateStream: "conversations",
		requiredKeys: [],
		hydratedKeys: [],
		considered,
		covered,
	});
}

/**
 * Fetch details one-at-a-time. ChatGPT's private detail endpoint appears to
 * throttle per authenticated account/session, and parallel retry loops keep
 * pressure on the same hot bucket. Prefer predictable low pressure over a
 * faster first-run that fails near the end and cannot commit its cursor.
 */
export async function runMessagesAndConversationsWithDetail(
	deps: StreamDeps,
	convosToSync: ConversationListItem[],
	emitConversation: (
		c: ConversationListItem,
		detail: ConversationDetail | null,
	) => Promise<void>,
	pacing: ConversationDetailPacingOptions = {},
): Promise<ConversationDetailCoverage> {
	const detailStartedAt = Date.now();
	let completedDetails = 0;
	const chatReads = deps.chatReads ?? { listed: new Set(), read: new Set() };
	for (const c of convosToSync) chatReads.listed.add(c.id);
	const detailDeps = deps.emittedMessageIdsThisRun
		? deps
		: {
				...deps,
				emittedMessageIdsThisRun: new Set<string>(),
				emittedMessageParentsThisRun: new Map<string, string | null>(),
			};
	const random = pacing.random ?? Math.random;
	const sleep = pacing.sleep ?? sleepMs;
	const providerBudget = pacing.providerBudget ?? deps.providerBudget ?? null;
	// Defaults are the frozen production values (1 / 1 / 1500ms / 3000ms). A
	// cold-state A/B probe may override them via PDPP_CHATGPT_DETAIL_*_PROBE env
	// vars; see resolveChatGptDetailLaneTuning. Tests may also inject `tuning`.
	const rawRequestedTuning = pacing.tuning ?? resolveChatGptDetailLaneTuning();
	// The adaptive lane is the SOLE send governor. Pacing (when present) rides as
	// a `launchDelayHint` — one pre-flight wait, no stacking. Calibrated
	// 2026-06-11 (run_1781139968889): 14,721 records committed, upstream-pressure
	// circuit opened and deferred cleanly, zero stacking.
	const requestedTuning = rawRequestedTuning;
	// Cold-state preflight: only when the owner has opted into the faster A/B
	// posture (maxConcurrency > 1). Production (maxConcurrency === 1) skips this
	// entirely — no extra requests, frozen serial behavior preserved byte-for-byte.
	// A pressured account forces the run back to serial so the faster posture is
	// never fired into a hot bucket.
	const tuning = await applyChatGptColdStatePreflight(
		deps,
		convosToSync,
		requestedTuning,
	);
	const coverage: ConversationDetailCoverage = {
		deferred: false,
		gapKeys: [],
		hydratedKeys: [],
		// TODO(pdpp-runtime-permanent-gap): replace with DETAIL_GAP{retryable:false, reason:"source_unrepresentable"} + gap_keys once the build loop's runtime change lands.
		sourceUnrepresentableKeys: [],
		notFoundKeys: [],
	};
	// Cumulative served-429 density signal. Each `rate_limited` cooldown the lane
	// surfaces (one per served 429, success-after-backoff included) bumps the
	// tracker; once it crosses threshold the lane WAITS OUT the account's cool-down
	// in-run and resumes (SLVP-ideal), discharging the tracker so it re-earns its
	// way to the next wait. It opens the same upstream-pressure defer circuit the
	// per-conversation exhaustion path uses only on the bounded-wait fallback (a
	// persistently-hot account). Strictly safer than grinding: it never adds
	// requests into a hot account.
	//
	// Seed the tracker with served 429s the run already absorbed BEFORE this
	// detail pass — list pagination and the non-detail streams fetch outside any
	// lane, so their 429s never reached the lane's cooldown counter. `pacing`
	// wins for tests; production reads the run-scoped accumulator on `deps`.
	const seededRateLimited =
		pacing.preDetailRateLimited ?? deps.preDetailPressure?.rateLimited ?? 0;
	const densityTracker = new ChatGptRateLimitDensityTracker(
		pacing.densityStopThreshold ?? resolveChatGptRateLimitDensityStop(),
		seededRateLimited,
	);
	// Bounded-run budget. `pacing` wins for tests; production reads the run-scoped
	// budget on `deps` (shared across the recovery + forward passes); if neither
	// is supplied, fall back to an env-resolved budget so a single-pass call still
	// honors the connector defaults and env overrides. Non-positive env values are
	// explicit disable sentinels for owner-supervised probes.
	const runBudget =
		pacing.runBudget ??
		deps.runBudget ??
		new ChatGptRunBudget({
			maxFetches: resolveChatGptMaxDetailFetchesPerRun(),
			maxWallClockMs: resolveChatGptMaxRunWallClockMs(),
		});
	// Max per-key DETAIL_GAP rows a run-cap tail may materialize before folding
	// the older remainder into one backlog gap. `pacing` wins for tests; otherwise
	// env-resolved (Infinity = today's unbounded per-key behavior). This bounds the
	// FOREGROUND WRITE burn of a cap trip; it does not change fetching.
	const tailGapBound =
		pacing.tailGapBound ?? resolveChatGptMaxTailDeferralGapsPerRun();
	let emittedConversationDetailLaneStart = false;
	const lane = createAdaptiveLane<ChatGptFetchResult>({
		name: "chatgpt.conversationDetail",
		initialConcurrency: tuning.initialConcurrency,
		maxConcurrency: tuning.maxConcurrency,
		maxDelayMs: tuning.pauseMaxMs,
		maxQueueSize: Math.max(1, convosToSync.length),
		minConcurrency: 1,
		minDelayMs: tuning.pauseMinMs,
		// Fold GCRA pacing into the lane's single launch wait: exactly one pre-flight
		// gate. The controller computes the delay without sleeping (signal mode);
		// the lane takes max(launchDelay, cooldown, hint).
		...(providerBudget
			? {
					launchDelayHint: (): number => providerBudget.pacingDelayHint(),
				}
			: {}),
		pressureMaxDelayMs: CHATGPT_RATE_LIMIT_MAX_DELAY_MS,
		pressureMinDelayMs: CHATGPT_RATE_LIMIT_BASE_DELAY_MS,
		classifyOutcome: ({ result }) => {
			if (!result) {
				return { kind: "retryable" };
			}
			if (result.deferredDueToPressure) {
				return { kind: "terminal", reason: "upstream_pressure_deferred" };
			}
			if (isChatGptRetryableStatus(result.status)) {
				return { kind: "rate_limited" };
			}
			return { kind: "ok" };
		},
		random,
		sleep,
		emitProgress: (event) => {
			// A `cooldown` event with a `rate_limited` outcome is the lane surfacing a
			// served 429 (reported by the per-request onRetry, whether or not the
			// request later succeeds). Count it for the cumulative density stop.
			if (event.type === "cooldown" && event.outcome === "rate_limited") {
				densityTracker.recordRateLimited();
			}
			if (event.type === "started") {
				if (emittedConversationDetailLaneStart) {
					return;
				}
				emittedConversationDetailLaneStart = true;
			}
			if (!shouldEmitConversationDetailLaneProgress(event)) {
				return;
			}
			chatGptDiagnostic(formatConversationDetailLaneProgress(event));
			return deps.emit({
				type: "PROGRESS",
				stream: "messages",
				message:
					event.type === "started"
						? "Fetching conversation details"
						: "ChatGPT is slowing down; retrying some conversations",
			});
		},
	});
	let observedRecoverablePressure: ChatGptRecoverableRetryExhaustedError | null =
		null;
	let runCapDeferReason: ChatGptRunCapReason | null = null;
	// Last collection-rate interval surfaced to the run trace, so the controller's
	// state is emitted on speed-up/back-off TRANSITIONS, not once per request.
	let lastEmittedRateIntervalMs: number | null = null;
	const gapKeys = new Set<string>();
	const hydratedKeys = new Set<string>();
	const batchDetailCache = new Map<string, ChatGptFetchResult>();
	const batchDetailCacheHits = new Set<string>();
	const conversationIndexById = new Map(
		convosToSync.map((conversation, index) => [conversation.id, index]),
	);
	// Start index of the next batch request; requests cover aligned chunks.
	let nextBatchStart = 0;
	const pendingBatches = new Map<number, Promise<void>>();
	// Index of the conversation the serial lane works on.
	let laneIndex = 0;
	let batchEndpointUnavailable = false;
	let consecutiveBatchFailures = 0;
	const batchMaxParallelism =
		pacing.batchMaxParallelism ?? resolveChatGptBatchMaxParallelism();
	const batchFallbackLog = deps.batchFallbackLog ?? { logged: false };
	// Once run-cap or source-pressure deferral trips, all later conversation
	// details are local bookkeeping: emit durable DETAIL_GAP rows for the tail,
	// then abort queued lane work. With the launch-jitter floor deleted (now an ε
	// band), draining the tail through the lane costs sub-ms per item, so this
	// abort is a micro-optimization (queued tasks reject immediately), no longer
	// the load-bearing mechanism that made tail iteration affordable.
	const tailStopController = new AbortController();

	async function recordConversationDetailProviderSuccess(): Promise<void> {
		providerBudget?.recordSuccess(
			deps.recoveryOnly === true
				? { suppressAdditiveIncrease: true }
				: undefined,
		);
		await emitChatGptProviderBudgetTransitions({
			emit: deps.emit,
			providerBudget,
		});
	}

	async function reportConversationDetailHydrated(): Promise<void> {
		completedDetails += 1;
		// One progress update per conversation costs a host round trip each on
		// mobile; report the first, every 25th and the last instead.
		if (
			completedDetails !== 1 &&
			completedDetails !== convosToSync.length &&
			completedDetails % CHATGPT_DETAIL_PROGRESS_EVERY !== 0
		) {
			return;
		}
		lastEmittedRateIntervalMs = await emitChatGptCollectionRateOnChange(
			providerBudget,
			lastEmittedRateIntervalMs,
			deps.progress,
			completedDetails,
			convosToSync.length,
			Date.now() - detailStartedAt,
		);
	}

	// Batch requests cover only conversations the run cap can still hydrate.
	// The lane hydrates in list order and spends one unit of the cap per
	// hydration, so that is the first `remaining` conversations of this pass,
	// fixed here when the pass starts. Reading the cap again when each batch is
	// sent made a batch's ids depend on how far the lane had got by then: the
	// same run sent different batches depending on response timing, and its
	// recording could not be replayed. A conversation past this end that the
	// lane still reaches (an earlier one did not spend the cap) is read alone.
	const batchBudgetEnd = Number.isFinite(runBudget.maxFetches)
		? Math.max(0, runBudget.maxFetches - runBudget.count)
		: convosToSync.length;

	function cachedBatchDetailId(
		detail: ChatGptFetchResult,
		chunkIdSet: ReadonlySet<string>,
	): string | null {
		if (detail.status !== 200 || !detail.json || Array.isArray(detail.json)) {
			return null;
		}
		const id = typeof detail.json.id === "string" ? detail.json.id : null;
		return id && chunkIdSet.has(id) ? id : null;
	}

	function cacheBatchConversationDetails(
		details: readonly ChatGptFetchResult[],
		chunkIds: readonly string[],
	): number {
		const chunkIdSet = new Set(chunkIds);
		let cached = 0;
		for (const detail of details) {
			const id = cachedBatchDetailId(detail, chunkIdSet);
			if (id) {
				batchDetailCache.set(id, detail);
				cached += 1;
			}
		}
		return cached;
	}

	let batchParallelism = Math.min(
		batchMaxParallelism,
		(deps.preDetailPressure?.rateLimited ?? 0) > 0
			? 1
			: CHATGPT_BATCH_INITIAL_PARALLELISM,
	);
	let cleanBatches = 0;
	// Batch requests take their pacing turn one after another.
	let batchPacingTurn: Promise<void> = Promise.resolve();

	// Stops queued batch requests when the tail is deferred or the pass ends.
	const batchStopController = new AbortController();
	tailStopController.signal.addEventListener(
		"abort",
		() => batchStopController.abort(),
		{ once: true },
	);

	function batchRequestsStopped(): boolean {
		return (
			batchStopController.signal.aborted ||
			observedRecoverablePressure !== null ||
			runCapDeferReason !== null ||
			runBudget.shouldStop()
		);
	}

	/**
	 * Stops queued batch requests and waits for those already sent, so no
	 * batch request outlives the pass.
	 */
	async function stopBatchRequests(): Promise<void> {
		batchStopController.abort();
		await Promise.allSettled(pendingBatches.values());
	}

	/** Sleeps `ms`, or until batch requests stop. */
	async function sleepUntilBatchesStop(ms: number): Promise<void> {
		const { signal } = batchStopController;
		if (signal.aborted) return;
		let onStop: () => void = () => undefined;
		await Promise.race([
			sleep(ms),
			new Promise<void>((resolve) => {
				onStop = () => resolve();
				signal.addEventListener("abort", onStop, { once: true });
			}),
		]);
		signal.removeEventListener("abort", onStop);
	}

	/**
	 * Waits out the server Retry-After that a batch or list request was
	 * served, including extensions served during the wait.
	 */
	async function waitOutBatchCooldown(): Promise<void> {
		const untilMs = deps.preDetailPressure?.retryAfterUntilMs ?? 0;
		if (untilMs <= Date.now() || batchRequestsStopped()) return;
		await sleepUntilBatchesStop(untilMs - Date.now());
		// An unchanged deadline has passed. Comparing deadlines rather than the
		// clock also ends the wait when an injected sleep does not advance time.
		if ((deps.preDetailPressure?.retryAfterUntilMs ?? 0) !== untilMs) {
			await waitOutBatchCooldown();
		}
	}

	function batchChunkStart(index: number): number {
		return index - (index % CHATGPT_CONVERSATION_BATCH_MAX_IDS);
	}

	/**
	 * Keeps up to `batchParallelism` batch requests in flight ahead of the
	 * serial lane, so download and processing overlap. A request starts only
	 * within `batchParallelism + 1` chunks of the lane, which bounds the
	 * details held in memory.
	 */
	function pumpConversationDetailBatches(): void {
		const { fetchBatch } = deps.api;
		if (!fetchBatch) return;
		while (
			!batchEndpointUnavailable &&
			!batchRequestsStopped() &&
			pendingBatches.size < batchParallelism &&
			nextBatchStart < convosToSync.length &&
			nextBatchStart <
				batchChunkStart(laneIndex) +
					(batchParallelism + 1) * CHATGPT_CONVERSATION_BATCH_MAX_IDS
		) {
			const start = nextBatchStart;
			nextBatchStart = start + CHATGPT_CONVERSATION_BATCH_MAX_IDS;
			const chunkIds = convosToSync
				.slice(start, Math.min(nextBatchStart, batchBudgetEnd))
				.map((conversation) => conversation.id);
			if (chunkIds.length === 0) continue;
			const request = fetchConversationDetailBatch(
				fetchBatch,
				chunkIds,
			).finally(() => {
				pendingBatches.delete(start);
				pumpConversationDetailBatches();
			});
			pendingBatches.set(start, request);
		}
	}

	async function fetchConversationDetailBatch(
		fetchBatch: NonNullable<ChatGptApi["fetchBatch"]>,
		chunkIds: string[],
	): Promise<void> {
		// No batch request starts while a Retry-After wait runs, including one
		// that starts during this request's pacing delay.
		const turn = batchPacingTurn.then(async () => {
			await waitOutBatchCooldown();
			const delayMs = providerBudget?.pacingDelayHint() ?? 0;
			if (delayMs > 0) await sleepUntilBatchesStop(delayMs);
			await waitOutBatchCooldown();
		});
		batchPacingTurn = turn.catch(() => undefined);
		let rateLimitedBefore = deps.preDetailPressure?.rateLimited ?? 0;
		let clean = true;
		let batchStarted = performance.now();
		const setTimingConversation = (
			globalThis as typeof globalThis & {
				__pdppPageshimSetTimingConversation?: (
					conversationIds: string[] | null,
				) => void;
			}
		).__pdppPageshimSetTimingConversation;
		try {
			await turn;
			// The tail may have been deferred, or the budget spent, during the turn.
			if (batchRequestsStopped()) return;
			rateLimitedBefore = deps.preDetailPressure?.rateLimited ?? 0;
			batchStarted = performance.now();
			setTimingConversation?.(chunkIds);
			const details = await fetchBatch(chunkIds);
			const elapsedPerDetail =
				details.length > 0
					? (performance.now() - batchStarted) / details.length
					: 0;
			const recordDetailTiming = (
				globalThis as typeof globalThis & {
					__pdppPageshimDetailFetched?: (
						conversationId: string,
						detailMs: number,
						providerFetchMs: number,
					) => void;
				}
			).__pdppPageshimDetailFetched;
			const chunkIdSet = new Set(chunkIds);
			for (const detail of details) {
				const id = cachedBatchDetailId(detail, chunkIdSet);
				if (id) {
					recordDetailTiming?.(
						id,
						elapsedPerDetail,
						detail.providerFetchMs ?? elapsedPerDetail,
					);
				}
			}
			if (cacheBatchConversationDetails(details, chunkIds) !== chunkIds.length)
				clean = false;
			consecutiveBatchFailures = 0;
			await recordConversationDetailProviderSuccess();
		} catch (err) {
			// Batch results are an optimization: the lane fetches this request's
			// conversations one at a time.
			clean = false;
			// A planned provider deferral never reached the endpoint, so it says
			// nothing about whether batch requests work.
			if (!(err instanceof ChatGptPlannedProviderBudgetDeferredError)) {
				// Log a bounded classification once per run, never the error text;
				// it can carry private page content.
				if (!batchFallbackLog.logged) {
					batchFallbackLog.logged = true;
					chatGptDiagnostic(
						`batch conversation-detail fetch failed (${classifyChatGptBatchFailure(err)}); fetching its conversation details one at a time`,
					);
				}
				consecutiveBatchFailures += 1;
				if (consecutiveBatchFailures >= CHATGPT_BATCH_FAILURES_TO_DISABLE) {
					batchEndpointUnavailable = true;
				}
			}
		} finally {
			setTimingConversation?.(null);
		}
		// A short or failed batch, or a 429 served while it was in flight, sends
		// the next requests one at a time.
		if (
			!clean ||
			(deps.preDetailPressure?.rateLimited ?? 0) > rateLimitedBefore
		) {
			batchParallelism = 1;
			cleanBatches = 0;
			return;
		}
		cleanBatches += 1;
		if (
			cleanBatches >= CHATGPT_BATCH_CLEAN_WAVES_TO_RAMP * batchParallelism &&
			batchParallelism < batchMaxParallelism
		) {
			batchParallelism += 1;
			cleanBatches = 0;
		}
	}

	async function emitConversationDetailGapOnce(
		c: ConversationListItem,
		gap: DetailGapMessage,
	): Promise<void> {
		if (gapKeys.has(c.id) || hydratedKeys.has(c.id)) {
			return;
		}
		gapKeys.add(c.id);
		await deps.emit(gap);
		coverage.gapKeys.push(c.id);
	}

	async function emitTailConversationDetailGaps(
		from: ConversationListItem,
		makeGap: (
			item: ConversationListItem,
			indexFromTailStart: number,
		) => DetailGapMessage,
	): Promise<ChatGptFetchResult> {
		const start = Math.max(
			0,
			convosToSync.findIndex((item) => item.id === from.id),
		);
		const tail = convosToSync.slice(start);
		coverage.deferred = true;
		for (const [index, item] of tail.entries()) {
			await emitConversationDetailGapOnce(item, makeGap(item, index));
		}
		tailStopController.abort();
		return { deferredDueToPressure: true, status: 0, json: null };
	}

	// Bounded run-cap tail writer, for a fetch cap only. A stop for time notes
	// every chat by itself: the date-based search backlog would lose some.
	// A capped run stopped FETCHING at its budget;
	// this stops it from spending a long foreground stretch WRITING one durable
	// gap row per remaining conversation. It materializes at most `tailGapBound`
	// per-key `run_cap_deferred` gaps (newest of the tail — these recover first
	// next run via their `list_item` hint), then folds every OLDER conversation
	// into ONE durable backlog gap carrying a content-derived `before_update_time`
	// watermark (the newest un-materialized update_time). A later run's recovery
	// re-lists at-or-older than that inclusive watermark and drains the next bounded chunk, so a
	// huge history converges oldest-ward over several bounded runs while each run
	// writes ≤ bound + 1 durable rows. NOT source pressure — same resumable
	// `retry_exhausted` / `run_cap_deferred` contract, no cooldown armed.
	//
	// `tailGapBound === Infinity` (no cap configured, or only this path's default)
	// collapses to the per-key behavior: the backlog branch is never taken and the
	// output is byte-for-byte identical to the unbounded writer above.
	async function emitRunCapTailConversationDetailGaps(
		from: ConversationListItem,
		capReason: ChatGptRunCapReason,
	): Promise<ChatGptFetchResult> {
		const start = Math.max(
			0,
			convosToSync.findIndex((item) => item.id === from.id),
		);
		const tail = convosToSync.slice(start);
		coverage.deferred = true;
		const bounded = capReason !== "max_wall_clock" && Number.isFinite(tailGapBound);
		const perKey = bounded ? tail.slice(0, tailGapBound) : tail;
		const backlog = bounded ? tail.slice(tailGapBound) : [];
		const noteWallClockGap = (key: string): void => {
			if (
				capReason === "max_wall_clock" &&
				!gapKeys.has(key) &&
				!hydratedKeys.has(key)
			) {
				(coverage.wallClockDeferredKeys ??= []).push(key);
			}
		};
		for (const item of perKey) {
			noteWallClockGap(item.id);
			await emitConversationDetailGapOnce(
				item,
				makeRunCapDeferredConversationDetailGap(item, capReason),
			);
		}
		if (backlog.length) {
			// Watermark: the NEWEST update_time in the un-materialized backlog. Recovery
			// re-lists conversations `update_time <= watermark` — an INCLUSIVE upper
			// bound. Using the backlog's own newest boundary (rather than the accounted
			// set's oldest) is stranding-proof at a tie: if a boundary update_time is
			// shared between an accounted item and a backlog item, the inclusive filter
			// re-lists the tied accounted item and the bounded writer simply re-defers
			// it — wasteful by at most a tie group, never lost. Convergence holds: the
			// next watermark is the next backlog's newest, strictly older than the
			// current chunk's oldest accounted item.
			const watermark = maxUpdateTimeIso(backlog) ?? minUpdateTimeIso(backlog);
			if (watermark) {
				coverage.backlogGapKey = CHATGPT_CONVERSATION_BACKLOG_RECORD_KEY;
				await deps.emit(
					makeRunCapBacklogConversationDetailGap(
						watermark,
						backlog.length,
						capReason,
					),
				);
			} else {
				// Pathological: no usable timestamp anywhere in the backlog. Rather than
				// silently drop the older tail (non-convergent), fall back to per-key gaps.
				for (const item of backlog) {
					await emitConversationDetailGapOnce(
						item,
						makeRunCapDeferredConversationDetailGap(item, capReason),
					);
				}
			}
		}
		tailStopController.abort();
		return { deferredDueToPressure: true, status: 0, json: null };
	}

	// Cumulative-429 density: the slow-bleed pressure SIGNAL (the account served
	// enough 429s that it is now hot). SLVP-ideal control-system verdict
	// (docs/research/slvp-ideal-control-system-verdict-2026-06-11.md): the correct
	// RESPONSE to source heat is to WAIT OUT the account's minutes-long cool-down
	// IN-RUN and CONTINUE — not to terminate the run and defer the whole tail.
	// ChatGPT throttle is per-account and recovers in minutes while still serving;
	// stopping is "unnecessary lag." So when density trips we sleep one bounded
	// cool-down, RESET the density accumulator (the wait discharged the hot
	// bucket), and return null so the SAME conversation is fetched and the lane
	// keeps draining. Lose-nothing is preserved exactly as before: nothing is
	// gapped here — any conversation still unfetched when the run GENUINELY ends
	// (work-drained or a real run-budget/abort) is durably gapped by the existing
	// run-cap / forward-walk tail paths.
	//
	// Bounds (mirror the circuit wait-out so a genuinely-hostile account cannot
	// loop forever): each density wait is bounded by the remaining run budget, and
	// the give-up is PROGRESS-BASED — a density wait only counts toward the cap
	// when there is no successful fetch between it and the previous wait. A healthy
	// account that succeeds between density trips keeps draining; each success resets
	// the shared progress counter. Past the cap, OR with no run budget left, we fall
	// back to the durable defer (the old behavior) so the run converges bounded.
	// `densityWaitCycles` is a per-density-path display counter only (for the
	// progress message); it does NOT govern give-up and is never reset on success.
	let densityWaitCycles = 0;
	// Progress-based give-up counter: increments on each wait-out across ALL three
	// wait-out regimes (density, retry-exhausted, circuit-open); resets to 0 on
	// each successful conversation-detail fetch. Give-up fires when this reaches
	// CHATGPT_CIRCUIT_WAIT_OUT_MAX_CYCLES consecutive wait-outs with no success
	// in between — meaning a genuinely-dead account, not a healthy throttled drain.
	// A run that alternates throttle→success→throttle→success never gives up here
	// because each success resets the counter, regardless of how many retries
	// happened inside retryHttp (those are per-request backoff, not account-death
	// evidence). This is the fix for run_1781302239264: 65 successes should drain
	// to zero, not quit after ~21 give-up tokens were spent by per-request retries.
	// Safe for density: density trips only on 429s (recordRateLimited), not on
	// successes; after resetAfterWaitOut() the tracker must re-accumulate real 429s
	// to trip again, so a success-reset cannot cause an infinite loop.
	let consecutiveWaitOutsWithoutSuccess = 0;
	async function maybeWaitOutRateLimitDensity(
		from: ConversationListItem,
	): Promise<ChatGptFetchResult | null> {
		if (!densityTracker.shouldStop()) {
			return null;
		}
		const remainingRunBudgetMs = runBudget.remainingWallClockMs();
		// Density give-up uses the SAME progress-based bound as Gates B and C: N
		// consecutive wait-outs with no successful fetch in between → dead account.
		// A healthy account that earns a success between density trips resets the
		// counter and keeps draining — density can only re-trip via new 429s, not
		// through successes, so progress-reset is safe and never causes an infinite
		// loop (verified: shouldStop() is driven solely by recordRateLimited() calls).
		const exhaustedWaitBudget =
			runBudget.shouldStop() ||
			remainingRunBudgetMs <= 0 ||
			consecutiveWaitOutsWithoutSuccess >= CHATGPT_CIRCUIT_WAIT_OUT_MAX_CYCLES;
		if (exhaustedWaitBudget) {
			// Hostile/persistent density pressure or run budget gone: fall back to the
			// durable defer so the run stops bounded and lossless (the prior behavior).
			observedRecoverablePressure = makeRateLimitDensityPressureError(
				densityTracker.count,
			);
			chatGptDiagnostic(
				`conversation-detail lane: source still hot after ${densityWaitCycles} cool-down wait(s); deferring remaining conversation details as resumable DETAIL_GAP records (${formatWaitBound(consecutiveWaitOutsWithoutSuccess)})`,
			);
			await deps.emit({
				type: "PROGRESS",
				stream: "messages",
				message: CHATGPT_DEFER_NEXT_RUN_MESSAGE,
			});
			return emitTailConversationDetailGaps(from, (item) =>
				makeDeferredConversationDetailGap(
					item,
					observedRecoverablePressure as ChatGptRecoverableRetryExhaustedError,
				),
			);
		}
		densityWaitCycles += 1;
		consecutiveWaitOutsWithoutSuccess += 1;
		const servedCount = densityTracker.count;
		// The cool-down: prefer the provider-budget circuit's measured cool-down when
		// one is reported; otherwise the default reset timeout. The remaining run
		// budget is a HARD ceiling — apply it LAST so a tiny positive budget caps the
		// wait even below the floor tick (the floor only raises a sub-tick desired
		// wait; it never overrides the budget). `remainingRunBudgetMs > 0` is
		// guaranteed by the exhaustedWaitBudget check above.
		const cooldownMs = providerBudget?.circuitCooldownMs() ?? 0;
		const desiredWaitMs = Math.max(
			CHATGPT_CIRCUIT_WAIT_OUT_MIN_TICK_MS,
			cooldownMs > 0
				? cooldownMs
				: CHATGPT_DEFAULT_CIRCUIT_BREAKER_RESET_TIMEOUT_MS,
		);
		const waitMs = Math.min(desiredWaitMs, remainingRunBudgetMs);
		chatGptDiagnostic(
			`conversation-detail lane hot after ${servedCount} served 429s; waiting ${formatSleepDuration(waitMs)} for the account to cool down, then resuming detail collection (${formatWaitBound(consecutiveWaitOutsWithoutSuccess)})`,
		);
		await deps.emit({
			type: "PROGRESS",
			stream: "messages",
			message: `ChatGPT is slowing down requests; waiting ${formatUserWait(waitMs)} before continuing`,
		});
		await sleep(waitMs);
		// The wait discharged the hot bucket — reset the accumulator so the lane
		// re-earns its way to the next stop, exactly as a fresh run would.
		densityTracker.resetAfterWaitOut();
		return null;
	}

	async function maybeDeferForRunBudget(
		from: ConversationListItem,
	): Promise<ChatGptFetchResult | null> {
		const capReason = runBudget.reason();
		if (!capReason) {
			return null;
		}
		runCapDeferReason = capReason;
		const budgetDescription =
			capReason === "max_wall_clock"
				? `wall-clock budget after ${runBudget.elapsedMs()}ms elapsed`
				: `provider-request budget after ${runBudget.count} conversation-detail request(s)`;
		chatGptDiagnostic(
			`conversation-detail lane reached its per-run ${budgetDescription}; deferring the remaining conversation details as resumable DETAIL_GAP records for the next run`,
		);
		await deps.emit({
			type: "PROGRESS",
			stream: "messages",
			message:
				"Reached the limit for this run. Saved what we could; the rest will be fetched next time",
		});
		return emitRunCapTailConversationDetailGaps(from, capReason);
	}

	function formatWaitBound(noProgressCount: number): string {
		return `no-progress waits: ${noProgressCount}/${CHATGPT_CIRCUIT_WAIT_OUT_MAX_CYCLES} (resets on the next successful fetch)`;
	}

	async function maybeDeferForFetchError(
		from: ConversationListItem,
		err: unknown,
	): Promise<ChatGptFetchResult | null> {
		if (err instanceof ChatGptPlannedProviderBudgetDeferredError) {
			runCapDeferReason = err.reason;
			const providerBudgetReason = err.gate?.reason ?? err.reason;
			chatGptDiagnostic(
				`conversation-detail lane reached its per-run provider budget (${providerBudgetReason}); deferring remaining conversation details as resumable DETAIL_GAP records`,
			);
			await deps.emit({
				type: "PROGRESS",
				stream: "messages",
				message:
					"Reached the limit for this run. Saved what we could; the rest will be fetched next time",
			});
			return emitRunCapTailConversationDetailGaps(from, err.reason);
		}
		if (err instanceof ChatGptRecoverableRetryExhaustedError) {
			providerBudget?.recordThrottle({ retryAfterAlreadySlept: true });
			await emitChatGptProviderBudgetTransitions({
				emit: deps.emit,
				providerBudget,
			});
			lastEmittedRateIntervalMs = await emitChatGptCollectionRateOnChange(
				providerBudget,
				lastEmittedRateIntervalMs,
				deps.progress,
				completedDetails,
				convosToSync.length,
				Date.now() - detailStartedAt,
			);

			// SLVP-ideal: wait out the cooldown in-run and re-fetch the SAME
			// conversation, exactly like the circuit-open and density regimes —
			// instead of immediately latching and dumping the tranche.
			// Progress-based give-up: N consecutive wait-outs with no successful
			// fetch in between → account is genuinely dead → durable defer.
			const remainingRunBudgetMs = runBudget.remainingWallClockMs();
			const waitBudgetExhausted =
				runBudget.shouldStop() ||
				remainingRunBudgetMs <= 0 ||
				consecutiveWaitOutsWithoutSuccess >=
					CHATGPT_CIRCUIT_WAIT_OUT_MAX_CYCLES;
			if (!waitBudgetExhausted) {
				consecutiveWaitOutsWithoutSuccess += 1;
				const cooldownMs = providerBudget?.circuitCooldownMs() ?? 0;
				const desiredWaitMs = Math.max(
					CHATGPT_CIRCUIT_WAIT_OUT_MIN_TICK_MS,
					cooldownMs > 0
						? cooldownMs
						: CHATGPT_DEFAULT_CIRCUIT_BREAKER_RESET_TIMEOUT_MS,
				);
				const waitMs = Math.min(desiredWaitMs, remainingRunBudgetMs);
				chatGptDiagnostic(
					`conversation-detail lane hit a recoverable rate limit on this conversation; waiting ${formatSleepDuration(waitMs)} for the account to cool down, then resuming the SAME conversation (${formatWaitBound(consecutiveWaitOutsWithoutSuccess)})`,
				);
				await deps.emit({
					type: "PROGRESS",
					stream: "messages",
					message: `ChatGPT is slowing down requests; waiting ${formatUserWait(waitMs)} before continuing`,
				});
				await sleep(waitMs);
				densityTracker.resetAfterWaitOut();
				// Return null: caller retries fetchConversationDetailWaitingOutCircuit
				// on the SAME conversation. Do NOT latch; do NOT dump the tranche.
				return null;
			}

			// Bounded envelope spent → existing latch + lose-nothing tail defer:
			observedRecoverablePressure = err;
			chatGptDiagnostic(
				"conversation-detail lane opened upstream-pressure circuit; deferring remaining conversation details as DETAIL_GAP records",
			);
			await deps.emit({
				type: "PROGRESS",
				stream: "messages",
				message: CHATGPT_DEFER_NEXT_RUN_MESSAGE,
			});
			return emitTailConversationDetailGaps(from, (item, index) =>
				index === 0
					? makeConversationDetailGap(item, err)
					: makeDeferredConversationDetailGap(item, err),
			);
		}
		return null;
	}

	// Fetch one conversation detail with wait-out-and-resume for recoverable rate
	// limits (ChatGptRecoverableRetryExhaustedError). Uses the shared
	// consecutiveWaitOutsWithoutSuccess counter via maybeDeferForFetchError: if the
	// error handler waited and returned null, retry the same conversation; if it
	// returned a durable-defer result, propagate it. Non-recoverable errors re-throw.
	async function fetchConversationDetailWithRecoverableRetry(
		c: ConversationListItem,
		laneContext: AdaptiveLaneRunContext,
	): Promise<ChatGptFetchResult> {
		for (;;) {
			try {
				return await fetchConversationDetailWaitingOutCircuit(c, laneContext);
			} catch (err) {
				const fetchErrorDefer = await maybeDeferForFetchError(c, err);
				if (fetchErrorDefer) {
					return fetchErrorDefer;
				}
				if (!(err instanceof ChatGptRecoverableRetryExhaustedError)) {
					throw err;
				}
				// null return + ChatGptRecoverableRetryExhaustedError: waited out,
				// re-fetch the SAME conversation on the next loop iteration.
			}
		}
	}

	// Fetch one conversation detail, treating a `circuit_open` provider-budget
	// defer as a TRANSIENT back-off rather than budget exhaustion. The upstream-
	// pressure circuit auto-transitions open→half_open after its reset timeout, so
	// instead of deferring the whole tail and quitting (the live
	// `run_1781150455121` defect: 136s exit, ~13 min budget unused), wait out the
	// circuit's exact cool-down — bounded by the remaining run budget — then retry
	// the SAME conversation. Forward progress is guaranteed: each wait advances
	// real wall-clock toward the cap AND decrements a bounded cycle guard, so a
	// circuit that keeps re-opening (a genuinely hostile provider, not a transient
	// burst) converges to a durable defer instead of looping. Genuine budget
	// exhaustion (`max_wall_clock` / `max_detail_fetches`) is never waited out:
	// that planned defer propagates immediately to the run-cap tail path. This is
	// "adapt down fast, up slow, inside a fixed envelope you never probe" — the
	// circuit already dropped the rate; one half-open success resumes it.
	// Handle a single transient circuit-open error inside the wait-out loop.
	// Returns the computed `remainingRunBudgetMs` when the wait was performed
	// (caller should continue the loop), or re-throws `err` when the wait is not
	// allowed (budget depleted / run budget exhausted / non-transient error).
	async function handleCircuitOpenForWaitOut(
		err: unknown,
	): Promise<{ remainingRunBudgetMs: number }> {
		if (!isChatGptTransientCircuitDefer(err)) {
			throw err;
		}
		const remainingRunBudgetMs = runBudget.remainingWallClockMs();
		const waitMs = chatGptCircuitWaitMs(
			providerBudget,
			runBudget,
			consecutiveWaitOutsWithoutSuccess,
		);
		if (waitMs === null) {
			throw err;
		}
		consecutiveWaitOutsWithoutSuccess += 1;
		chatGptDiagnostic(
			`upstream-pressure circuit open; waiting ${formatSleepDuration(waitMs)} for the provider to cool down, then resuming conversation-detail collection within the remaining run budget (${formatWaitBound(consecutiveWaitOutsWithoutSuccess)})`,
		);
		await deps.emit({
			type: "PROGRESS",
			stream: "messages",
			message: `ChatGPT is slowing down requests; waiting ${formatUserWait(waitMs)} before continuing`,
		});
		await sleep(waitMs);
		return { remainingRunBudgetMs };
	}

	async function fetchConversationDetailWaitingOutCircuit(
		c: ConversationListItem,
		laneContext: AdaptiveLaneRunContext,
	): Promise<ChatGptFetchResult> {
		const conversationIndex = conversationIndexById.get(c.id);
		const pendingBatch =
			conversationIndex === undefined
				? undefined
				: pendingBatches.get(batchChunkStart(conversationIndex));
		const coveredByBatch =
			pendingBatch !== undefined || batchDetailCache.has(c.id);
		await pendingBatch;
		const batchDetail = batchDetailCache.get(c.id);
		if (batchDetail) {
			batchDetailCache.delete(c.id);
			batchDetailCacheHits.add(c.id);
			return batchDetail;
		}
		if (coveredByBatch) {
			// The lane skipped its launch pacing for a conversation the batch did
			// not return, so this single request takes its own pacing turn.
			const delayMs = providerBudget?.pacingDelayHint() ?? 0;
			if (delayMs > 0) await sleep(delayMs);
		}
		// Progress-based give-up: the shared consecutiveWaitOutsWithoutSuccess
		// counter (incremented in handleCircuitOpenForWaitOut, reset on each
		// successful fetch) bounds this loop. A dead account gives up after
		// CHATGPT_CIRCUIT_WAIT_OUT_MAX_CYCLES consecutive waits with no success.
		for (;;) {
			try {
				return await fetchConversationDetailAlone(c, laneContext);
			} catch (err) {
				await handleCircuitOpenForWaitOut(err);
			}
		}
	}

	/**
	 * Read one conversation's full detail outside a lane batch: a batch
	 * request for this id alone.
	 *
	 * `GET /conversation/{id}` is not a full detail. It leaves out the hidden
	 * nodes (system and context messages, hidden tool calls) and relinks the
	 * remaining nodes' parents across the gaps; nothing in the response says
	 * so. Live, it returned 3 of 18 nodes for one conversation the batch
	 * returned whole. It is read only for its status when the batch does not
	 * return the conversation: 404 or 410 means the conversation is gone, any
	 * other failure stays a failure, and a 200 marks the detail
	 * `fullHistoryUnavailable` so the conversation is reported incomplete
	 * instead of emitted short.
	 *
	 * An API without `fetchBatch` (test fakes only; the production API has
	 * it) keeps the single read.
	 */
	async function fetchConversationDetailAlone(
		c: ConversationListItem,
		laneContext: AdaptiveLaneRunContext,
	): Promise<ChatGptFetchResult> {
		const singlePath = `/conversation/${encodeURIComponent(c.id)}`;
		const { fetchBatch } = deps.api;
		if (!fetchBatch) {
			return deps.api.fetch(singlePath, { laneContext });
		}
		let batchServed = true;
		try {
			const ownId = new Set([c.id]);
			const detail = (await fetchBatch([c.id], { laneContext })).find(
				(item) => cachedBatchDetailId(item, ownId) !== null,
			);
			if (detail) return detail;
		} catch (err) {
			// Source pressure and planned deferrals keep their own handling (wait
			// out, or defer the tail). Any other failure is a batch the source did
			// not serve, as in a lane batch.
			if (
				err instanceof ChatGptRecoverableRetryExhaustedError ||
				err instanceof ChatGptPlannedProviderBudgetDeferredError
			) {
				throw err;
			}
			batchServed = false;
		}
		const single = await deps.api.fetch(singlePath, { laneContext });
		if (single.status !== 200) return single;
		chatGptDiagnostic(
			`full_history_unavailable: a conversation the ${batchServed ? "batch endpoint did not return" : "batch endpoint failed for"} answered the single read; its detail is reported incomplete, not emitted without its hidden nodes`,
		);
		return { status: 200, json: null, fullHistoryUnavailable: true };
	}

	// Request batches before the lane's first launch, and again as each
	// conversation finishes, so the next one finds its batch requested.
	const pumpingBatches =
		(
			task: (
				c: ConversationListItem,
				laneContext: AdaptiveLaneRunContext,
			) => Promise<ChatGptFetchResult>,
		) =>
		async (
			c: ConversationListItem,
			laneContext: AdaptiveLaneRunContext,
		): Promise<ChatGptFetchResult> => {
			try {
				return await task(c, laneContext);
			} finally {
				laneIndex = Math.max(
					laneIndex,
					(conversationIndexById.get(c?.id) ?? -1) + 1,
				);
				pumpConversationDetailBatches();
			}
		};
	pumpConversationDetailBatches();
	await runLaneUntilTailStopped(
		lane,
		convosToSync,
		tailStopController.signal,
		pumpingBatches(async (c, laneContext) => {
			if (!c) {
				return { status: 404, json: null };
			}
			if (observedRecoverablePressure) {
				return emitTailConversationDetailGaps(c, (item) =>
					makeDeferredConversationDetailGap(
						item,
						observedRecoverablePressure as ChatGptRecoverableRetryExhaustedError,
					),
				);
			}
			// Bounded-run budget already tripped earlier in this pass. Any later task that
			// managed to start before the abort is local-only: materialize its tail as
			// resumable run-cap gaps and stop queued lane work.
			if (runCapDeferReason) {
				return emitRunCapTailConversationDetailGaps(
					c,
					runCapDeferReason as ChatGptRunCapReason,
				);
			}
			// Cumulative 429-density trip (the slow-bleed "succeeds after backoff, over
			// and over, for hours" regime the exhaustion-only circuit never trips on).
			// Source-heat is a SIGNAL, not a terminator: wait out the account's cool-down
			// IN-RUN and continue draining (SLVP-ideal). Only falls back to a durable
			// defer when the bounded wait budget is exhausted (hostile/persistent
			// pressure) — see maybeWaitOutRateLimitDensity. A non-null result means we
			// genuinely deferred the tail; null means we waited and the lane continues.
			const densityResult = await maybeWaitOutRateLimitDensity(c);
			if (densityResult) {
				return densityResult;
			}
			// Bounded-run budget trip. Independent of source pressure: when the run has
			// spent its provider-request budget, or spent its wall-clock budget, stop
			// launching new fetches and defer this + every later conversation as a
			// resumable run-cap DETAIL_GAP. NOT a source failure — `reason` stays
			// `retry_exhausted` so no source-pressure cooldown is armed. The ChatGPT
			// default has no fixed size/time cap; this branch is for explicit envelopes.
			const runBudgetDefer = await maybeDeferForRunBudget(c);
			if (runBudgetDefer) {
				return runBudgetDefer;
			}
			const setTimingConversation = (
				globalThis as typeof globalThis & {
					__pdppPageshimSetTimingConversation?: (
						conversationIds: string[] | null,
					) => void;
				}
			).__pdppPageshimSetTimingConversation;
			setTimingConversation?.([c.id]);
			try {
				const detailStarted = performance.now();
				const detail = await fetchConversationDetailWithRecoverableRetry(
					c,
					laneContext,
				);
				const detailMs = performance.now() - detailStarted;
				if (detail.deferredDueToPressure) {
					// fetchConversationDetailWithRecoverableRetry surfaced a durable-defer
					// result from maybeDeferForFetchError — propagate it directly.
					return detail;
				}
				// A detail fetched only for the conversations stream feeds two optional
				// fields. One conversation's own failure (a 404 for a conversation
				// deleted mid-run) leaves that record list-only (null fields); it
				// does not fail the run. The messages path skips a conversation the
				// source says is gone (404/410) and records it as skipped, and leaves a
				// DETAIL_GAP for one it cannot read for another reason (400, 422), so
				// that chat is asked for again and the others are still collected.
				const isOwnFailure = isPerConversationDetailFailure(detail.status);
				const conversationGone =
					deps.conversationDetailOnly !== true &&
					isDeletedConversationStatus(detail.status);
				if (deps.conversationDetailOnly !== true) {
					deps.detailNotFound?.recordDetail(c.id, detail.status);
				}
				if (detail.status !== 200 && !isOwnFailure) {
					providerBudget?.recordFailure();
					await emitChatGptProviderBudgetTransitions({
						emit: deps.emit,
						providerBudget,
					});
					throw new Error(
						`required conversation detail ${c.id} failed with http ${detail.status}`,
					);
				}
				const recordDetailTiming = (
					globalThis as typeof globalThis & {
						__pdppPageshimDetailFetched?: (
							conversationId: string,
							detailMs: number,
							providerFetchMs: number,
						) => void;
					}
				).__pdppPageshimDetailFetched;
				recordDetailTiming?.(
					c.id,
					detailMs,
					detail.providerFetchMs ?? detailMs,
				);
				const detailOutcome = conversationGone
					? await skipNotFoundConversation(c, detail.status, emitConversation)
					: await processConversationDetail(
							detailDeps,
							c,
							detail,
							emitConversation,
						);
				// §10-D: suppress additive-decrease during the cooldown-exempt recovery
				// lane so the shared pacer interval is not un-learned. Throttles still
				// fire (recovery may decelerate, never accelerate the pacer).
				const servedFromBatchCache = batchDetailCacheHits.delete(c.id);
				if (!servedFromBatchCache) {
					await recordConversationDetailProviderSuccess();
				}
				await reportConversationDetailHydrated();
				// Reset the progress-based give-up counter: any successful fetch proves the
				// account is alive, so N consecutive no-progress waits restarts from 0.
				consecutiveWaitOutsWithoutSuccess = 0;
				if (deps.conversationDetailOnly) {
					await deps.reportConversationDetail?.(
						c,
						detailOutcome.complete ||
							isSourceUnrepresentable(detailOutcome) ||
							isDeletedConversationStatus(detail.status)
							? "settled"
							: "retry",
					);
				}
				if (detailOutcome.complete) {
					hydratedKeys.add(c.id);
					coverage.hydratedKeys.push(c.id);
					deps.detailNotFound?.recordRead(c.id);
					chatReads.read.add(c.id);
				} else if (isSourceUnrepresentable(detailOutcome)) {
					// TODO(pdpp-runtime-permanent-gap): replace with DETAIL_GAP{retryable:false, reason:"source_unrepresentable"} + gap_keys once the build loop's runtime change lands.
					coverage.sourceUnrepresentableKeys.push(c.id);
					deps.detailNotFound?.recordRead(c.id);
					chatReads.read.add(c.id);
				} else if (isConversationNotFound(detailOutcome)) {
					coverage.notFoundKeys.push(c.id);
				} else {
					// processConversationDetail already emitted the DETAIL_GAP.
					gapKeys.add(c.id);
					coverage.gapKeys.push(c.id);
				}
				// Count this hydration against the bounded-run cap. Done after a successful
				// fetch so deferred/failed conversations never consume the size budget; the
				// next `reason()` check (this pass or the forward pass sharing the budget)
				// sees the updated count.
				runBudget.recordDetailFetch();
				// A chat that is gone or could not be read is not a synced one, and a
				// second pass goes on from the first one's count.
				const synced = chatReads.read.size;
				const total = chatReads.listed.size;
				if (
					completedDetails === 1 ||
					completedDetails % CHATGPT_DETAIL_PROGRESS_EVERY === 0 ||
					completedDetails === convosToSync.length
				) {
					const progressMsg = {
						type: "PROGRESS",
						stream: "messages",
						message: `Synced ${synced} / ${total} conversations`,
						count: synced,
						total,
					} as const;
					deps.emit(progressMsg);
				}
				return { status: detail.status, json: null };
			} finally {
				setTimingConversation?.(null);
			}
		}),
		// A conversation covered by a batch request needs no request of its own,
		// so it skips the per-launch pacing that protects the provider.
		(c) => {
			const index = conversationIndexById.get(c.id);
			return (
				batchDetailCache.has(c.id) ||
				(index !== undefined && pendingBatches.has(batchChunkStart(index)))
			);
		},
	).finally(stopBatchRequests);
	return coverage;
}

/**
 * Run `task` over every item via `lane.runAll`, but treat an abort on
 * `tailStopSignal` as a CLEAN early stop rather than a failure.
 *
 * The bounded-run and upstream-pressure paths abort this signal after they have
 * materialized durable local DETAIL_GAP rows for the remaining listed tail.
 * Draining those no-op tail items through the serial lane would pay a 1.5-3s
 * launch delay per item (the idle-active hang seen live in run_1780693320152).
 * Aborting rejects queued-but-not-started tasks immediately, before their launch
 * delay, so `runAll` settles right after the local tail is represented.
 *
 * Only the abort WE triggered is swallowed. Any other AdaptiveLaneCancelledError
 * (e.g. an external cancel) or unrelated failure still propagates.
 */
async function runLaneUntilTailStopped(
	lane: AdaptiveLane<ChatGptFetchResult>,
	items: ConversationListItem[],
	tailStopSignal: AbortSignal,
	task: (
		c: ConversationListItem,
		context: AdaptiveLaneRunContext,
	) => Promise<ChatGptFetchResult>,
	isLocalItem?: (c: ConversationListItem) => boolean,
): Promise<void> {
	try {
		await drainDetailWindows(items, (window) =>
			lane.runAll(window, task, {
				signal: tailStopSignal,
				...(isLocalItem ? { isLocalItem } : {}),
			}),
		);
	} catch (err) {
		if (tailStopSignal.aborted && err instanceof AdaptiveLaneCancelledError) {
			return;
		}
		throw err;
	}
}

async function recoverPendingConversationDetailGaps(
	deps: StreamDeps,
	emitConversation: (
		c: ConversationListItem,
		detail: ConversationDetail | null,
	) => Promise<void>,
	pacing: ConversationDetailPacingOptions = {},
): Promise<{ recovered: number; stoppedWithPending: boolean }> {
	// CONTINUOUS DRAIN (SLVP-ideal "run = worker session draining a durable
	// work-list, NOT a completeness boundary"): keep requesting fresh pending-gap
	// pages and recovering them IN THIS RUN until the work-list is genuinely empty
	// — re-attacking the still-pending tail across pages instead of ending the run
	// the first time a page only partially hydrates.
	//
	// A page's `stoppedWithPending` is the NORMAL mid-drain state (a wait/defer
	// happened: density waited out, or the circuit/bounded-wait fallback durably
	// re-deferred some items as fresh `pending` gaps). It is NOT a terminator on
	// its own. The runtime re-reads fresh `pending` rows on every
	// requestDetailGapPage call, and `recovered`/`terminal` statuses are sticky, so
	// each loop either RECOVERS gaps (monotonic progress toward empty) or durably
	// RE-DEFERS them — the work-list strictly shrinks or churns the same hostile
	// tail. We stop on a GENUINE bound only:
	//   1. work-list empty (page.length === 0) — the drain is complete;
	//   2. run budget exhausted (runBudget.shouldStop()) — leave the rest durable
	//      for the next run;
	//   3. single-pass mode (no requestDetailGapPage) — can't re-page;
	//   4. ZERO-PROGRESS round — a full page recovered nothing new, meaning every
	//      remaining item is durably deferred by the bounded-wait fallback (a
	//      persistently-hot account). Re-attacking would spin, so we stop and leave
	//      them as durable `pending` gaps. Lose-nothing holds: nothing recovered is
	//      ever lost (records persisted, gap marked recovered); nothing un-recovered
	//      is dropped (it stays a durable pending gap).
	let recovered = 0;
	let page = deps.detailGaps ?? [];
	let stoppedWithPending = false;

	while (page.length > 0) {
		const result = await recoverPendingConversationDetailGapPage(
			deps,
			page,
			emitConversation,
			pacing,
		);
		recovered += result.recovered;
		({ stoppedWithPending } = result);

		// Bound 3: single-pass mode — honor the page's own stop signal verbatim.
		if (!deps.requestDetailGapPage) {
			return { recovered, stoppedWithPending };
		}
		// Bound 2: a genuine run-budget envelope tripped — stop and leave the rest
		// durable for the next run (the un-recovered tail is already pending gaps).
		if (deps.runBudget?.shouldStop()) {
			return { recovered, stoppedWithPending };
		}
		// Bound 4: a stopped page that recovered NOTHING means the remaining work is
		// all durably deferred (hostile account exhausted the bounded wait) — further
		// re-paging would spin on the same tail. Stop; the tail stays durable pending.
		if (result.stoppedWithPending && result.recovered === 0) {
			return { recovered, stoppedWithPending: true };
		}

		// Otherwise keep draining: re-read the fresh pending work-list. The page that
		// partially hydrated made progress, so its un-hydrated tail (now re-written as
		// `pending`) comes back here to be re-attacked in the SAME run.
		page = await deps.requestDetailGapPage({ streams: ["messages"] });
	}

	// Bound 1: the work-list drained to empty — the run recovered everything it
	// could reach. `stoppedWithPending` is false: nothing is owed.
	return { recovered, stoppedWithPending: false };
}

/**
 * Expand a single cap-tail backlog gap: re-list the parent conversation list and
 * materialize the next bounded chunk of conversations at-or-older than the
 * backlog's inclusive `before_update_time` watermark, then resolve the backlog
 * gap. The same bounded `runMessagesAndConversationsWithDetail` writer runs over
 * that window, so it hydrates what the shared run budget allows and folds ITS
 * remainder into a fresh backlog gap carrying a new content-derived watermark —
 * draining the history oldest-ward over runs, ≤ bound + 1 durable rows per run.
 * No offset arithmetic: the boundary is a content-derived `update_time`
 * watermark, re-listed each run.
 *
 * Returns `expanded: true` so the caller STOPS this run's recovery before any
 * forward walk — the freshly-rewritten backlog gap is attacked on the NEXT run,
 * never re-expanded inside the same run.
 */
async function expandBacklogConversationDetailGap(
	deps: StreamDeps,
	gap: CollectContext["detailGaps"][number],
	beforeUpdateTime: string,
	emitConversation: (
		c: ConversationListItem,
		detail: ConversationDetail | null,
	) => Promise<void>,
	pacing: ConversationDetailPacingOptions = {},
): Promise<{ recovered: number; expanded: boolean }> {
	// `listConversationsSinceCursor` returns the parent list `order=updated`
	// descending (newest-first), preserving source order. Keep conversations at or
	// older than the backlog watermark (`<= watermark`, the backlog's own newest
	// boundary) — that is the un-materialized older window. The inclusive bound is
	// stranding-proof at a tie; an already-accounted tie is harmlessly re-deferred.
	// No re-sort: source order is already the descending order the bounded writer
	// expects (materialize the newest of the window per-key, fold the rest).
	const listed = await listConversationsSinceCursor(deps, null);
	if (listed.truncated) {
		// A failed/unreadable page stopped the re-list before it could prove the
		// backlog window was fully re-observed. An empty `olderWindow` from a
		// truncated list is NOT proof the backlog drained — it may just be proof
		// the list never got far enough to find the older items. Leave the gap
		// pending (no DETAIL_GAP_RECOVERED, not expanded) so the next run re-lists
		// it rather than silently discarding un-recovered history.
		return { recovered: 0, expanded: false };
	}
	const olderWindow = listed.items.filter((c) => {
		const iso = c.update_time ? tsToIso(c.update_time) : null;
		return iso !== null && iso <= beforeUpdateTime;
	});
	if (!olderWindow.length) {
		// The backlog is fully drained: nothing older remains. Resolve the gap.
		await deps.emit({
			type: "DETAIL_GAP_RECOVERED",
			reference_only: true,
			gap_id: gap.gap_id,
			stream: "messages",
			record_key: CHATGPT_CONVERSATION_BACKLOG_RECORD_KEY,
		});
		return { recovered: 1, expanded: false };
	}
	const coverage = await runMessagesAndConversationsWithDetail(
		deps,
		olderWindow,
		emitConversation,
		pacing,
	);
	// The old backlog gap is now superseded: its window was re-listed and the run
	// either hydrated/per-key-gapped a bounded chunk and emitted a FRESH backlog
	// gap (older watermark) for the remainder, or accounted the whole window. Mark
	// it recovered so it is never re-served; the fresh backlog gap (if any) carries
	// the remainder forward.
	await deps.emit({
		type: "DETAIL_GAP_RECOVERED",
		reference_only: true,
		gap_id: gap.gap_id,
		stream: "messages",
		record_key: CHATGPT_CONVERSATION_BACKLOG_RECORD_KEY,
	});
	return { recovered: coverage.hydratedKeys.length, expanded: true };
}

async function recoverPendingConversationDetailGapPage(
	deps: StreamDeps,
	detailGaps: readonly CollectContext["detailGaps"][number][],
	emitConversation: (
		c: ConversationListItem,
		detail: ConversationDetail | null,
	) => Promise<void>,
	pacing: ConversationDetailPacingOptions = {},
): Promise<{ recovered: number; stoppedWithPending: boolean }> {
	const messagesGaps = detailGaps.filter((gap) => gap.stream === "messages");
	// Per-key conversation gaps recover FIRST — they are the newest deferred slice
	// (the cap chunk and prior per-record exhaustions) and self-hydrate from their
	// stored `list_item` hint. A backlog gap is only expanded once every per-key
	// gap on this page is drained AND the shared run budget still allows fetching,
	// so the older window is never re-listed while newer per-key gaps remain owed
	// (which would strand the chunk).
	const servedItems = messagesGaps
		.map((gap) => ({ gap, conversation: conversationListItemFromGap(gap) }))
		.filter(
			(
				item,
			): item is {
				gap: CollectContext["detailGaps"][number];
				conversation: ConversationListItem;
			} => item.conversation !== null,
		);
	// A gap whose detail answered 404/410 earlier in this run stays pending, so a
	// later page serves it again: do not refetch it.
	const recoveryItems = servedItems.filter(
		(item) =>
			deps.detailNotFound?.answeredNotFound(item.conversation.id) !== true,
	);
	if (recoveryItems.length === 0 && servedItems.length > 0) {
		return { recovered: 0, stoppedWithPending: true };
	}

	let recovered = 0;
	let stoppedWithPending = false;
	if (recoveryItems.length) {
		const coverage = await runMessagesAndConversationsWithDetail(
			deps,
			recoveryItems.map((item) => item.conversation),
			emitConversation,
			pacing,
		);
		const hydrated = new Set(coverage.hydratedKeys.map(String));
		// A source-unrepresentable body cannot change on refetch, so its stale
		// retryable gap is settled, not owed.
		// TODO(pdpp-runtime-permanent-gap): replace with DETAIL_GAP{retryable:false, reason:"source_unrepresentable"} + gap_keys once the build loop's runtime change lands.
		const settled = new Set([
			...hydrated,
			...coverage.sourceUnrepresentableKeys.map(String),
		]);
		// A 404/410 does not settle the gap: it stays pending, and the messages
		// cursor owes the conversation too (detail-not-found.ts).
		const notFound = new Set(coverage.notFoundKeys.map(String));
		for (const { gap, conversation } of recoveryItems) {
			if (!settled.has(conversation.id)) {
				continue;
			}
			await deps.emit({
				type: "DETAIL_GAP_RECOVERED",
				reference_only: true,
				gap_id: gap.gap_id,
				stream: "messages",
				record_key: conversation.id,
			});
		}
		recovered = hydrated.size;
		// A backlog gap may itself have been (re)written into this coverage's
		// accounted set when the recovery run capped; if so the older window is
		// already represented and re-expanding here would double-list. Stop when any
		// per-key gap remains owed OR the recovery run capped (signalled by a fresh
		// backlog key), so the rewritten backlog is attacked next run.
		stoppedWithPending =
			settled.size + notFound.size < recoveryItems.length ||
			coverage.backlogGapKey !== undefined;
		if (stoppedWithPending) {
			return { recovered, stoppedWithPending };
		}
	}

	// Every per-key gap on this page recovered and the run did not cap. If a backlog
	// gap is present, expand exactly one: re-list the older window and drain its
	// next bounded chunk, then stop the run so the rewritten backlog waits for the
	// next run rather than being re-expanded in place.
	const backlogGap = messagesGaps.find(
		(gap) => backlogGapBeforeUpdateTime(gap) !== null,
	);
	if (backlogGap) {
		const beforeUpdateTime = backlogGapBeforeUpdateTime(backlogGap);
		if (beforeUpdateTime) {
			const result = await expandBacklogConversationDetailGap(
				deps,
				backlogGap,
				beforeUpdateTime,
				emitConversation,
				pacing,
			);
			return {
				recovered: recovered + result.recovered,
				stoppedWithPending: result.expanded,
			};
		}
	}

	return { recovered, stoppedWithPending };
}

/**
 * Run gap recovery before the forward walk. Returns void: recovery stopping with
 * pending items (a transient source-pressure circuit trip) is NOT a reason to
 * terminate the run — the un-hydrated recovery items are already durable
 * `DETAIL_GAP` records and will be re-attempted next run. The caller decides
 * whether to proceed to the forward walk based on the RUN BUDGET, not on
 * recovery's transient stop (drain-within-budget, recovery-early-exit-diagnosis
 * §5). The intra-recovery `stoppedWithPending` paging guard inside
 * `recoverPendingConversationDetailGapPage` is unchanged; only this inter-phase
 * decision changes.
 */
async function recoverPendingMessageDetailGapsBeforeForwardRun(
	deps: StreamDeps,
	wantsMessages: boolean,
	emitConversation: (
		c: ConversationListItem,
		detail: ConversationDetail | null,
	) => Promise<void>,
	pacing: ConversationDetailPacingOptions = {},
): Promise<void> {
	if (!wantsMessages) {
		return;
	}
	const recovery = await recoverPendingConversationDetailGaps(
		deps,
		emitConversation,
		pacing,
	);
	if (recovery.stoppedWithPending) {
		chatGptDiagnostic(
			"gap recovery stopped short with retryable gaps still pending; they remain durable DETAIL_GAP records and the run continues its forward walk while budget remains",
		);
		await deps.emit({
			type: "PROGRESS",
			stream: "messages",
			message:
				"Some conversations are still pending; they will be fetched next time",
		});
	}
}

/**
 * Emit a messages STATE event that carries ONLY the controller's learned pacing
 * interval (cursor unchanged), so warm-start survives a run that defers before
 * the forward walk wrote its own messages STATE. No-op when there is no pacing
 * state to persist.
 */
function persistChatGptPacingStateOnly(
	deps: StreamDeps,
	cursor: object,
	// True when the run changed the 404 obligations, so the cursor must be saved.
	obligationsChanged: boolean,
): void {
	const pacingFields = buildChatGptPacingStateFields(
		deps.providerBudget,
		statePacingClock(deps),
	);
	if (Object.keys(pacingFields).length === 0 && !obligationsChanged) {
		return;
	}
	deps.emit({
		type: "STATE",
		stream: "messages",
		cursor: { ...cursor, ...pacingFields },
	});
}

function notFoundCursorFields(table: NotFoundTable | null | undefined): {
	detail_not_found?: NotFoundTable;
} {
	return table && table.length > 0 ? { detail_not_found: table } : {};
}

/**
 * Close this run's 404 obligations (detail-not-found.ts) once every messages
 * detail pass is done: the table for the cursor, and the owed ids to report
 * skipped. Throws, before any messages STATE, on a session failure.
 */
async function finishDetailNotFound(
	deps: StreamDeps,
	tracker: DetailNotFoundTracker,
): Promise<{ table: NotFoundTable; missing: string[] }> {
	const { table, dropped } = tracker.finish();
	if (dropped > 0) {
		await deps.progress(
			`${dropped} ${dropped === 1 ? "chat" : "chats"} that ChatGPT lists but can't open will not be tried again`,
			{ stream: "messages" },
		);
	}
	const missing = [...table];
	if (missing.length > 0) {
		chatGptDiagnostic(
			`conversation_not_found_owed: ${missing.length} listed conversation(s) still answer their detail with http 404/410 or were not retried; their messages are owed to a later run`,
		);
	}
	return { table, missing };
}

/** Add keys this run looked at outside the forward walk to its coverage, as skipped. */
function addMissingNotFoundKeys(
	coverage: ConversationDetailCoverage,
	missing: readonly string[],
	alreadyRequired: ReadonlySet<string>,
): string[] {
	const accounted = new Set([
		...alreadyRequired,
		...[
			...coverage.hydratedKeys,
			...coverage.gapKeys,
			...coverage.sourceUnrepresentableKeys,
			...coverage.notFoundKeys,
		].map(String),
	]);
	const added = missing.filter((id) => !accounted.has(id));
	coverage.notFoundKeys.push(...added);
	return added;
}

/**
 * After the gap-recovery pass, decide whether to SKIP the forward walk. Two cases:
 *   1. §4.3/§4.4 recoveryOnly — the source-pressure cooldown is active, so the
 *      list phase MUST NOT fire (it would re-pressure the source the cooldown
 *      protects). Recovery fetches already rode the same pacer/circuit, so they
 *      backed off on 429s and re-deferred; nothing is lost.
 *   2. The RUN BUDGET is exhausted — defer the forward walk to the next run
 *      (drain-within-budget, recovery-early-exit-diagnosis §5).
 * Otherwise the forward walk proceeds: its list phase advances the cursor and
 * discovers new conversations even when the detail endpoint is under pressure.
 */
function shouldSuppressForwardWalkAfterRecovery(deps: StreamDeps): boolean {
	return deps.recoveryOnly === true || deps.runBudget?.shouldStop() === true;
}

export async function runConversationsAndMessagesStreams(
	deps: StreamDeps,
	state: CollectContext["state"],
	options: {
		detailPacing?: ConversationDetailPacingOptions;
		/** History conversations to read per run; see `CONVERSATION_BACKFILL_PER_RUN`. */
		detailBackfillLimit?: number;
	} = {},
): Promise<void> {
	const omittedMessageContent =
		deps.omittedMessageContent ?? createOmittedMessageContentTally();
	try {
		await walkConversationsAndMessages(
			{ ...deps, omittedMessageContent },
			state,
			options,
		);
	} finally {
		reportOmittedMessageContent(omittedMessageContent);
	}
}

/**
 * A `messages` position that asks for the whole list again. The list position
 * says how new the read conversations are, not which older messages a start
 * date left out of them. Dropping `enumeration_version` is how a messages
 * cursor asks for every conversation; the 404 obligations and pacing stay.
 */
function withoutListPosition(saved: object): Record<string, unknown> {
	const {
		enumeration_version: _enumeration,
		backfill: _backfill,
		primary_backfill: _primaryBackfill,
		...messages
	} = saved as Record<string, unknown>;
	return messages;
}

/**
 * Two start dates can leave messages out: the runtime drops messages by their
 * own, and the conversation list follows the conversations' date when there is
 * one. `list_read_since` is saved only when it is not the same as `read_since`.
 */
interface MessagesReadSince extends ReadSince {
	list_read_since?: string | null;
}

function planMessagesRead(
	saved: MessagesReadSince | undefined,
	requested: StreamDeps["requested"],
): {
	readAgain: string | null;
	finished: MessagesReadSince;
	unfinished: MessagesReadSince;
} {
	const own = requested.get("messages")?.time_range?.since;
	const list = requested.get("conversations")?.time_range?.since ?? own;
	const savedList =
		saved?.list_read_since === undefined
			? saved?.read_since
			: saved.list_read_since;
	const ownPlan = planRead(saved, own);
	const listPlan = planRead(
		saved && savedList !== undefined ? { read_since: savedList } : saved,
		list,
	);
	const finished: MessagesReadSince = {
		...ownPlan.finished,
		...(list === own ? {} : { list_read_since: list ?? null }),
	};
	return {
		readAgain: ownPlan.readAgain ?? listPlan.readAgain,
		finished,
		unfinished: saved
			? {
					...(saved.read_since === undefined
						? {}
						: { read_since: saved.read_since }),
					...(saved.list_read_since === undefined
						? {}
						: { list_read_since: saved.list_read_since }),
				}
			: finished,
	};
}

/**
 * The saved positions a full refresh starts from: none, so everything is read
 * and sent again. What the connector learned about ChatGPT stays: the request
 * pace, the chats it could not open and the start dates.
 */
export function stateForFullRefresh(
	state: CollectContext["state"],
): CollectContext["state"] {
	if (!isChatGptJsonObject(state.messages)) return {};
	const { last_update_time: _position, ...messages } = withoutListPosition(
		state.messages,
	);
	return { messages };
}

async function walkConversationsAndMessages(
	inputDeps: StreamDeps,
	savedState: CollectContext["state"],
	options: {
		detailPacing?: ConversationDetailPacingOptions;
		/** History conversations to read per run; see `CONVERSATION_BACKFILL_PER_RUN`. */
		detailBackfillLimit?: number;
	} = {},
): Promise<void> {
	const savedMessages: MessagesReadSince | undefined = isChatGptJsonObject(
		savedState.messages,
	)
		? savedState.messages
		: undefined;
	const plan = planMessagesRead(savedMessages, inputDeps.requested);
	const readAgain = inputDeps.requested.has("messages") ? plan.readAgain : null;
	const state =
		readAgain && savedMessages
			? { ...savedState, messages: withoutListPosition(savedMessages) }
			: savedState;
	let primaryList: ConversationListResult | null = null;
	const leftOutBySearch = {
		old: new Set<string>(),
		undated: new Map<string, ConversationListItem>(),
	};
	const deps: StreamDeps = {
		...inputDeps,
		chatReads: { listed: new Set(), read: new Set() },
		leftOutBySearch,
		emit: (message) => {
			if (
				message.type !== "STATE" ||
				(message.stream !== "conversations" && message.stream !== "messages") ||
				!isChatGptJsonObject(message.cursor)
			) {
				return inputDeps.emit(message);
			}
			const previous = state[message.stream];
			if (primaryList === null) {
				// Recovery-only/budget exits did not run enumeration. Keep its
				// independent continuation when persisting learned detail pacing.
				const stored = isChatGptJsonObject(previous) ? previous : {};
				const savedPrimary = readConversationBackfill(stored.primary_backfill);
				return inputDeps.emit({
					...message,
					cursor: {
						...message.cursor,
						...(stored.enumeration_version === CONVERSATION_ENUMERATION_VERSION
							? { enumeration_version: CONVERSATION_ENUMERATION_VERSION }
							: {}),
						...(savedPrimary === null
							? {}
							: { primary_backfill: savedPrimary }),
						...(message.stream === "messages" ? plan.unfinished : {}),
					},
				});
			}
			const previousWatermark = isChatGptJsonObject(previous)
				? previous.last_update_time
				: null;
			const migrationStarted =
				!primaryList.truncated ||
				primaryList.items.length > 0 ||
				(isChatGptJsonObject(previous) &&
					previous.enumeration_version === CONVERSATION_ENUMERATION_VERSION);
			return inputDeps.emit({
				...message,
				cursor: {
					...message.cursor,
					...(migrationStarted
						? { enumeration_version: CONVERSATION_ENUMERATION_VERSION }
						: {}),
					...(primaryList.backfill === null
						? {}
						: { primary_backfill: primaryList.backfill }),
					// A failed primary walk cannot authorize a newer stream watermark.
					...(primaryList.truncated
						? { last_update_time: previousWatermark ?? null }
						: {}),
					...(message.stream === "messages"
						? migrationStarted
							? plan.finished
							: plan.unfinished
						: {}),
				},
			});
		},
	};
	const listingRecovery =
		deps.searchRecovery ?? conversationSearchRecovery(deps);
	const runDeps: StreamDeps = {
		...deps,
		emittedMessageIdsThisRun: new Set<string>(),
		emittedMessageParentsThisRun: new Map<string, string | null>(),
		batchFallbackLog: deps.batchFallbackLog ?? { logged: false },
		searchRecovery: listingRecovery,
	};
	const conversationsCursor = state.conversations as
		| {
				last_update_time?: string | null;
				backfill?: unknown;
				primary_backfill?: unknown;
				enumeration_version?: unknown;
		  }
		| undefined;
	const messagesCursor = state.messages as
		| {
				last_update_time?: string | null;
				backfill?: unknown;
				primary_backfill?: unknown;
				enumeration_version?: unknown;
				detail_not_found?: unknown;
		  }
		| undefined;
	const wantsConversations = deps.requested.has("conversations");
	const wantsMessages = deps.requested.has("messages");
	const detailNotFound = wantsMessages
		? new DetailNotFoundTracker(messagesCursor?.detail_not_found)
		: undefined;
	if (detailNotFound) {
		runDeps.detailNotFound = detailNotFound;
	}
	// What the cursor says has had its detail read (model counts). A cursor in
	// the published shape keeps its watermark and says no history is read.
	let priorDetailProgress = readDetailProgress(conversationsCursor);
	const requestedSince = Date.parse(
		deps.requested.get("conversations")?.time_range?.since ??
			deps.requested.get("messages")?.time_range?.since ??
			"",
	);
	// Nothing at or below this is listed, so history that reaches it is complete.
	const floorMs = Number.isNaN(requestedSince) ? null : requestedSince - 1;
	// The list is walked strictly after this cursor, one millisecond below the
	// watermark, so conversations that tie the watermark are listed again.
	let priorConversationsCursor = detailListCursor(priorDetailProgress, floorMs);
	const priorMessagesCursor = messagesCursor?.last_update_time || null;
	const migrateConversations =
		wantsConversations &&
		conversationsCursor?.enumeration_version !==
			CONVERSATION_ENUMERATION_VERSION;
	const migrateMessages =
		wantsMessages &&
		messagesCursor?.enumeration_version !== CONVERSATION_ENUMERATION_VERSION;
	const primaryBackfills = [
		wantsConversations
			? readConversationBackfill(conversationsCursor?.primary_backfill)
			: null,
		wantsMessages
			? readConversationBackfill(messagesCursor?.primary_backfill)
			: null,
	].filter((value): value is ConversationBackfill => value !== null);
	const primaryBackfill =
		primaryBackfills.sort((a, b) => a.position_hint - b.position_hint)[0] ??
		null;
	const primaryCatchup =
		migrateConversations || migrateMessages || primaryBackfill !== null;
	const savedBackfills = [
		wantsConversations
			? readConversationBackfill(conversationsCursor?.backfill)
			: null,
		wantsMessages ? readConversationBackfill(messagesCursor?.backfill) : null,
	].filter((backfill): backfill is ConversationBackfill => backfill !== null);
	const savedBackfill =
		savedBackfills.sort((a, b) => a.position_hint - b.position_hint)[0] ?? null;
	const listedByCursor = new Map<string, Promise<ConversationListResult>>();
	const listForCursor = (
		cursor: string | null,
	): Promise<ConversationListResult> => {
		const key = cursor ?? "";
		const existing = listedByCursor.get(key);
		if (existing) {
			return existing;
		}
		const listed = (async (): Promise<ConversationListResult> => {
			const forward = await listConversationsSinceCursor(
				deps,
				cursor,
				0,
				undefined,
				listingRecovery,
			);
			if (savedBackfill === null) {
				return forward;
			}
			// Collect the incremental frontier first, then resume the incomplete
			// full-list walk. The update-time watermark and paging continuation are
			// independent: one finds arrivals; the other drains older unseen pages.
			const backfill = await listConversationsSinceCursor(
				deps,
				null,
				0,
				savedBackfill,
				listingRecovery,
			);
			const merged = new Map<string, ConversationListItem>();
			for (const item of backfill.items) {
				merged.set(item.id, item);
			}
			for (const item of forward.items) {
				merged.set(item.id, item);
			}
			const suffixProgress = backfill.verifiedSuffixProgress;
			const nextBackfill = forward.truncated
				? suffixProgress &&
					suffixProgress.position_hint > savedBackfill.position_hint
					? suffixProgress
					: savedBackfill
				: backfill.backfill;
			return {
				items: [...merged.values()],
				truncated: forward.truncated || backfill.truncated,
				backfill: nextBackfill,
				backfillItems: backfill.backfillItems ?? backfill.items,
			};
		})().then((search): ConversationListResult => {
			if (primaryList === null) {
				return search;
			}
			const since =
				deps.requested.get("conversations")?.time_range?.since ??
				deps.requested.get("messages")?.time_range?.since;
			const primaryItems = primaryList.items.filter((item) => {
				const time = item.update_time ? tsToIso(item.update_time) : null;
				if (since && time === null) {
					return !leftOutBySearch.old.has(item.id);
				}
				if (since && isOutsideTimeRange({ since }, time)) {
					return false;
				}
				return primaryCatchup || conversationIsAfterCursor(item, cursor);
			});
			const merged = new Map(primaryItems.map((item) => [item.id, item]));
			// Neither list dates this chat, so only the chat itself can say whether
			// it is inside the start date. It is read, and the runtime's date check
			// then keeps or drops each record. An unfinished main list may still
			// date it; its position is held, so a later sync asks again.
			if (!primaryList.truncated) {
				const inPrimary = new Set(primaryList.items.map((item) => item.id));
				for (const [id, item] of leftOutBySearch.undated) {
					if (!inPrimary.has(id)) merged.set(id, item);
				}
			}
			for (const item of search.items) {
				merged.set(item.id, item);
			}
			return {
				...search,
				items: [...merged.values()],
				truncated: search.truncated || primaryList.truncated,
				backfillItems: [
					...(search.backfillItems ?? []),
					...(primaryCatchup ? primaryItems : []),
				],
			};
		});
		listedByCursor.set(key, listed);
		return listed;
	};
	const emitConversation = async (
		c: ConversationListItem,
		detail: ConversationDetail | null,
	): Promise<void> => {
		if (!wantsConversations) {
			return;
		}
		await deps.emitRecord("conversations", buildConversationRecord(c, detail));
	};
	// A row from the list alone has fewer fields than one with its details, and
	// would replace it. So it is sent only for a conversation that no earlier
	// sync can have stored: there was none, or it began after the last one.
	const storedUpTo = [
		conversationsCursor?.last_update_time,
		messagesCursor?.last_update_time,
	]
		.filter((time): time is string => typeof time === "string")
		.sort()
		.at(-1);
	const neverStored = (c: ConversationListItem): boolean => {
		if (!(state.conversations || state.messages)) return true;
		const began = c.create_time ? tsToIso(c.create_time) : null;
		return storedUpTo !== undefined && began !== null && began > storedUpTo;
	};
	const emitDetailedConversation = async (
		c: ConversationListItem,
		detail: ConversationDetail | null,
	): Promise<void> => {
		if (detail !== null || neverStored(c)) await emitConversation(c, detail);
	};

	await recoverPendingMessageDetailGapsBeforeForwardRun(
		runDeps,
		wantsMessages,
		emitDetailedConversation,
		options.detailPacing,
	);
	if (shouldSuppressForwardWalkAfterRecovery(deps)) {
		// Forward walk suppressed; persist the learned interval so warm-start
		// survives, then return — deferred work stays durable DETAIL_GAPs for the
		// next run. (See shouldSuppressForwardWalkAfterRecovery for the two cases.)
		let notFoundTable: NotFoundTable | null = null;
		let read = deps.chatReads?.read.size ?? 0;
		if (detailNotFound) {
			const settlement = await finishDetailNotFound(deps, detailNotFound);
			if (settlement.missing.length > 0) {
				await deps.emit(makeOwedOnlyCoverage(settlement.missing));
				read = 0;
			}
			if (detailNotFound.prior.size > 0 || settlement.table.length > 0) {
				notFoundTable = settlement.table;
			}
		}
		// A run without `messages` knows nothing new about them: `savedBackfill`
		// and `notFoundTable` above do not come from their cursor, so keep it.
		persistChatGptPacingStateOnly(
			deps,
			wantsMessages
				? {
						last_update_time: priorMessagesCursor,
						...(savedBackfill === null ? {} : { backfill: savedBackfill }),
						...notFoundCursorFields(notFoundTable),
					}
				: (messagesCursor ?? { last_update_time: null }),
			notFoundTable !== null,
		);
		if (wantsMessages && deps.recoveryOnly !== true && timeIsUp(deps)) {
			await emitChatsDeferred(deps, "messages", read);
		}
		return;
	}
	if (readAgain) await deps.progress(readAgain, { stream: "messages" });
	// Finish search's saved suffix before restarting primary, so primary
	// cannot consume the request budget and repeatedly starve search.
	// A skipped primary pass leaves its interval unread: hold the existing
	// watermark until a real primary pass covers it.
	primaryList =
		savedBackfill !== null && !primaryCatchup
			? { items: [], truncated: true, backfill: null }
			: await listPrimaryConversations(deps, primaryBackfill);
	// Existing search-only completed ranges do not establish primary history.
	// Reopen that range once, then persist ordinary exact-key/detail progress on
	// every checkpoint. Budgeted runs continue from independent source anchors.
	if (migrateConversations && primaryList.items.length > 0) {
		priorDetailProgress = {
			...priorDetailProgress,
			frontier: priorDetailProgress.watermark,
		};
		priorConversationsCursor = detailListCursor(priorDetailProgress, floorMs);
	}

	const {
		conversationsToSync,
		messageDetailConversations,
		backfill,
		conversationsListTruncated,
		messagesListTruncated,
		conversationsBackfillIds,
	} = await selectConversationListsForRequestedStreams({
		wantsConversations,
		wantsMessages,
		priorConversationsCursor,
		priorMessagesCursor:
			migrateMessages &&
			(primaryList.items.length > 0 ||
				(state !== savedState && !primaryList.truncated))
				? null
				: priorMessagesCursor,
		listForCursor,
	});
	if (wantsConversations) {
		const foundProgressMsg = {
			type: "PROGRESS",
			stream: "conversations",
			message: `Found ${conversationsToSync.length} conversations to sync`,
			count: conversationsToSync.length,
			total: conversationsToSync.length,
		} as const;
		deps.emit(foundProgressMsg);
	}

	let messageDetailDeferred = false;
	if (wantsMessages) {
		const foundMessageDetailProgressMsg = {
			type: "PROGRESS",
			stream: "messages",
			message: `Found ${messageDetailConversations.length} conversations to fetch messages for`,
			count: messageDetailConversations.length,
			total: messageDetailConversations.length,
		} as const;
		deps.emit(foundMessageDetailProgressMsg);
		const coverage = await runMessagesAndConversationsWithDetail(
			runDeps,
			messageDetailConversations,
			emitDetailedConversation,
			options.detailPacing,
		);
		const notFound = detailNotFound
			? await readOwedNotFoundConversations(runDeps, detailNotFound, {
					coverage,
					forward: messageDetailConversations,
					emitConversation: emitDetailedConversation,
					pacing: options.detailPacing,
				})
			: null;
		messageDetailDeferred = coverage.deferred;
		const wallClockDeferred =
			messageDetailDeferred && !messagesListTruncated && timeIsUp(deps);
		const report = await emitMessagesCoverageAndState(deps, {
			messageDetailConversations,
			wallClockDeferred,
			coverage,
			messagesListTruncated,
			backfill,
			priorMessagesCursor,
			extraRequiredKeys: notFound?.extraRequiredKeys ?? [],
			notFoundTable: notFound?.table ?? null,
		});
		// A list that stopped part way has said so itself.
		if (wallClockDeferred) {
			await emitChatsDeferred(deps, "messages", report?.covered ?? 0);
		}
	}

	if (wantsConversations) {
		// Rows the message-detail pass already took are done: it read their detail,
		// or left a durable `messages` DETAIL_GAP that recovery fills in.
		const takenByMessages = new Set(
			messageDetailConversations.map((c) => c.id),
		);
		const stateInput = {
			rows: conversationsToSync,
			backfill,
			conversationsListTruncated,
			floorMs,
			prior: priorDetailProgress,
		};
		// Fresh conversations first, then retries, then a bounded slice of history,
		// newest first. A row already read is neither fetched nor emitted again, so
		// a retry cannot overwrite its counts with null.
		const plan = planDetailReads(conversationsToSync, priorDetailProgress, {
			floorMs,
			backfillLimit:
				options.detailBackfillLimit ?? CONVERSATION_BACKFILL_PER_RUN,
			taken: takenByMessages,
			newToStream: conversationsBackfillIds,
		});
		// The rows get their detail here, so `conversations` carries the branch
		// message count and model counts even when `messages` is not requested.
		// A fresh row whose detail could not be fetched is still emitted list-only
		// (null counts) and a later run reads it again. A history row already has a
		// record from an earlier run, so it is emitted only when it is read.
		const outcome = await emitConversationsWithDetail(
			runDeps,
			plan,
			emitConversation,
			options.detailPacing ?? {},
			{
				// A messages pass that deferred shared an account under pressure or a
				// spent run budget; do not send a second pass into it.
				fetchDetail: !messageDetailDeferred,
				checkpoint: (read, failed) =>
					emitConversationsState(deps, {
						...stateInput,
						settled: new Set([...takenByMessages, ...read]),
						failed,
					}),
			},
		);
		const { progress, settled } = emitConversationsState(deps, {
			...stateInput,
			settled: new Set([...takenByMessages, ...outcome.settled]),
			failed: outcome.failed,
		});
		const notOpened = plan.toRead.some(
			(c) => !(outcome.settled.has(c.id) || outcome.failed.has(c.id)),
		);
		const wallClockDeferred =
			notOpened &&
			!messageDetailDeferred &&
			!conversationsListTruncated &&
			timeIsUp(deps);
		const covered = countRowsRead(conversationsToSync, progress, settled);
		// A chat given up on after its last try counts as read in `covered`.
		const stillFailing = [...outcome.failed].filter(
			(id) => !settled.has(id),
		).length;
		if (wallClockDeferred) {
			await emitChatsDeferred(deps, "conversations", covered);
		}
		// A truncated list proved it did not see everything newer than
		// priorConversationsCursor, so `conversationsToSync.length` is a prefix,
		// not the true boundary — claiming it as `considered === covered` would
		// fabricate completion the same way the malformed-200 defect did upstream.
		// Rows still owed a detail read are considered but not covered.
		if (!conversationsListTruncated) {
			await deps.emit(
				makeConversationListCoverage(
					wallClockDeferred ? covered + stillFailing : conversationsToSync.length,
					covered,
				),
			);
		}
	}
}

/**
 * After the forward walk, read the conversations the cursor still owes after a
 * 404, close the run's obligations, and fold every owed key into its coverage
 * as skipped. Returns the keys to add to the required set and the table for the
 * cursor.
 */
async function readOwedNotFoundConversations(
	runDeps: StreamDeps,
	tracker: DetailNotFoundTracker,
	{
		coverage,
		forward,
		emitConversation,
		pacing,
	}: {
		coverage: ConversationDetailCoverage;
		forward: readonly ConversationListItem[];
		emitConversation: (
			c: ConversationListItem,
			detail: ConversationDetail | null,
		) => Promise<void>;
		pacing: ConversationDetailPacingOptions | undefined;
	},
): Promise<{ extraRequiredKeys: string[]; table: NotFoundTable }> {
	const forwardIds = new Set(forward.map((c) => c.id));
	const extraRequiredKeys: string[] = [];
	// A deferred forward pass met source pressure or a spent budget: do not
	// send more requests into it. The obligations wait, unchanged.
	const owed =
		coverage.deferred || runDeps.runBudget?.shouldStop() === true
			? []
			: tracker.owed(forwardIds);
	if (owed.length > 0) {
		const owedCoverage = await runMessagesAndConversationsWithDetail(
			runDeps,
			owed,
			// The cursor keeps only the id. A clean read emits the record from its
			// detail; a failed one emits nothing (the first 404 already emitted the
			// list-only record).
			(c, detail) =>
				detail === null ? Promise.resolve() : emitConversation(c, detail),
			pacing,
		);
		coverage.hydratedKeys.push(...owedCoverage.hydratedKeys);
		coverage.gapKeys.push(...owedCoverage.gapKeys);
		if (owedCoverage.wallClockDeferredKeys?.length) {
			(coverage.wallClockDeferredKeys ??= []).push(
				...owedCoverage.wallClockDeferredKeys,
			);
		}
		coverage.sourceUnrepresentableKeys.push(
			...owedCoverage.sourceUnrepresentableKeys,
		);
		coverage.notFoundKeys.push(...owedCoverage.notFoundKeys);
		coverage.deferred ||= owedCoverage.deferred;
		extraRequiredKeys.push(...owed.map((c) => c.id));
	}
	const settlement = await finishDetailNotFound(runDeps, tracker);
	extraRequiredKeys.push(
		...addMissingNotFoundKeys(
			coverage,
			settlement.missing,
			new Set([...forwardIds, ...extraRequiredKeys]),
		),
	);
	return { extraRequiredKeys, table: settlement.table };
}

/**
 * A detail response that says only "this conversation cannot be read": a
 * non-retryable 4xx. Auth failures (401/403) and pressure (408/429) speak for
 * the whole account, so they never count. The live client already throws on
 * 401/403 and on an exhausted retry budget; this guards a client that returns
 * those statuses instead.
 */
function isPerConversationDetailFailure(status: number): boolean {
	return (
		status >= 400 &&
		status < 500 &&
		status !== 401 &&
		status !== 403 &&
		status !== 408 &&
		status !== 429
	);
}

/**
 * The one answer that proves a conversation is gone: 404 or 410. Its counts stay
 * null for good. Every other failure to read a detail is retried by a later run.
 */
function isDeletedConversationStatus(status: number): boolean {
	return status === 404 || status === 410;
}

/**
 * `deps` for a detail pass that serves only the `conversations` stream. The pass
 * rides the same lane, pacing, circuit and run budget as the messages path, but
 * `messages` is not requested here: a `DETAIL_GAP` would name an unrequested
 * stream, and the lane's progress would be filed under it. Progress moves to
 * `conversations` and gaps are dropped. What a later run still owes is carried
 * by the `conversations` cursor instead (see `emitConversationsState`).
 */
function conversationDetailOnlyDeps(
	deps: StreamDeps,
	reportConversationDetail: NonNullable<StreamDeps["reportConversationDetail"]>,
): StreamDeps {
	return {
		...deps,
		conversationDetailOnly: true,
		reportConversationDetail,
		emit: (message) => {
			if (message.type === "DETAIL_GAP") return Promise.resolve();
			if (message.type === "PROGRESS" && message.stream === "messages") {
				return deps.emit({ ...message, stream: "conversations" });
			}
			return deps.emit(message);
		},
		progress: (message, extra) =>
			deps.progress(
				message,
				extra?.stream === "messages"
					? { ...extra, stream: "conversations" }
					: extra,
			),
	};
}

/** Settled rows between two checkpoints of the `conversations` cursor. */
const CONVERSATION_CHECKPOINT_EVERY = 25;

/**
 * Fetch each conversation's detail once and emit the merged `conversations`
 * record, without emitting messages. A detail that arrives (200) fills the
 * record. A conversation that is gone (404/410) stays list-only for good. Any
 * other per-conversation failure (a different 4xx, a 200 with no mapping) also
 * leaves the row list-only but is reported as failed, and a deferral for
 * pressure, a circuit or the run budget leaves the rest unreached. Failures that
 * speak for the whole account (401/403, an exhausted retry budget) still throw.
 *
 * `plan.toRead` is read in order. What the pass finished is kept by the caller
 * (see `conversation-detail-progress.ts`), so a pass that dies or defers keeps
 * it and the next run asks only for the rest. A row in `plan.listOnly` that was
 * not read is emitted without detail.
 */
async function emitConversationsWithDetail(
	deps: StreamDeps,
	plan: { toRead: ConversationListItem[]; listOnly: ConversationListItem[] },
	emitConversation: (
		c: ConversationListItem,
		detail: ConversationDetail | null,
	) => Promise<void>,
	pacing: ConversationDetailPacingOptions,
	{
		fetchDetail,
		checkpoint,
	}: {
		fetchDetail: boolean;
		checkpoint: (
			settled: ReadonlySet<string>,
			failed: ReadonlySet<string>,
		) => void;
	},
): Promise<{ settled: Set<string>; failed: Set<string> }> {
	const settled = new Set<string>();
	const failed = new Set<string>();
	const listOnly = new Set(plan.listOnly.map((c) => c.id));
	const emitted = new Set<string>();
	// A row with no detail is emitted only if it is new to the stream.
	const emitOnce = async (
		c: ConversationListItem,
		detail: ConversationDetail | null,
	): Promise<void> => {
		if (detail === null && !listOnly.has(c.id)) return;
		emitted.add(c.id);
		await emitConversation(c, detail);
	};
	if (fetchDetail && plan.toRead.length > 0) {
		let settledAtCheckpoint = 0;
		await runMessagesAndConversationsWithDetail(
			conversationDetailOnlyDeps(deps, (c, outcome) => {
				if (outcome === "retry") {
					failed.add(c.id);
					return Promise.resolve();
				}
				settled.add(c.id);
				if (
					settled.size - settledAtCheckpoint >=
					CONVERSATION_CHECKPOINT_EVERY
				) {
					settledAtCheckpoint = settled.size;
					checkpoint(settled, failed);
				}
				return Promise.resolve();
			}),
			plan.toRead,
			emitOnce,
			pacing,
		);
	}
	for (const c of plan.listOnly) {
		if (!emitted.has(c.id)) {
			await emitOnce(c, null);
		}
	}
	return { settled, failed };
}

/**
 * Emit detail coverage only when the list walk completed. On a partial walk,
 * pin the update-time watermark to the oldest reached row. The backfill token
 * separately confirms that identity boundary before the list can complete.
 */
async function emitMessagesCoverageAndState(
	deps: StreamDeps,
	{
		messageDetailConversations,
		wallClockDeferred,
		coverage,
		messagesListTruncated,
		backfill,
		priorMessagesCursor,
		extraRequiredKeys,
		notFoundTable,
	}: {
		messageDetailConversations: ConversationListItem[];
		wallClockDeferred: boolean;
		coverage: ConversationDetailCoverage;
		messagesListTruncated: boolean;
		backfill: ConversationBackfill | null;
		priorMessagesCursor: string | null;
		// Keys read outside the forward walk this run (owed 404s, recovery 404s).
		extraRequiredKeys: readonly string[];
		// The messages cursor's 404 obligations after this run.
		notFoundTable: NotFoundTable | null;
	},
): Promise<DetailCoverageMessage | undefined> {
	let report: DetailCoverageMessage | undefined;
	if (!messagesListTruncated) {
		// Required keys are the set the run ACCOUNTED FOR: every hydrated and
		// per-key-gapped conversation, plus — when a cap-tail deferral folded the
		// older tail into a backlog gap — that backlog gap's synthetic key (backed
		// by its durable row). Without a backlog gap this is exactly
		// `messageDetailConversations` (byte-identical to today). With one, the
		// older tail conversations are intentionally NOT required this run; the
		// backlog gap represents them and a later run re-lists + materializes them,
		// so the commit gate passes with a bounded row count instead of one
		// required key per conversation.
		const requiredKeys: Array<string | number> = coverage.backlogGapKey
			? [
					...coverage.hydratedKeys,
					...coverage.gapKeys,
					// TODO(pdpp-runtime-permanent-gap): replace with DETAIL_GAP{retryable:false, reason:"source_unrepresentable"} + gap_keys once the build loop's runtime change lands.
					...coverage.sourceUnrepresentableKeys,
					...coverage.notFoundKeys,
					coverage.backlogGapKey,
				]
			: [...messageDetailConversations.map((c) => c.id), ...extraRequiredKeys];
		// Durable wall-clock tail gaps still exist, but are outside this part's
		// coverage boundary. Genuine failures and other cap reasons stay counted.
		const left = new Set(
			wallClockDeferred
				? (coverage.wallClockDeferredKeys ?? []).map(String)
				: [],
		);
		report = makeConversationDetailCoverage(
			requiredKeys.filter((key) => !left.has(String(key))),
			{
				...coverage,
				gapKeys: coverage.gapKeys.filter((key) => !left.has(String(key))),
			},
		);
		await deps.emit(report);
	} else if (notFoundTable && notFoundTable.length > 0) {
		// A truncated walk saw a prefix, so it claims no forward coverage, but
		// the owed conversations are still reported missing.
		report = makeOwedOnlyCoverage(notFoundTable);
		await deps.emit(report);
	}
	const maxMessagesUpdate = messagesListTruncated
		? oldestAvailableConversationCursor(
				minUpdateTimeIso(messageDetailConversations),
				priorMessagesCursor,
			)
		: newestConversationCursor(
				maxUpdateTimeIso(messageDetailConversations),
				priorMessagesCursor,
			);
	deps.emit({
		type: "STATE",
		stream: "messages",
		// Persist the controller's learned interval alongside the cursor so the
		// next run warm-starts from it (warm-start, SLVP ideal §5.2). The backfill
		// continuation is stored beside the newest-seen watermark on a complete
		// walk or the oldest reached update-time watermark on a partial walk.
		cursor: {
			last_update_time: maxMessagesUpdate,
			...(backfill === null ? {} : { backfill }),
			...notFoundCursorFields(notFoundTable),
			...buildChatGptPacingStateFields(
				deps.providerBudget,
				statePacingClock(deps),
			),
		},
	});
	return report;
}

/**
 * Emit the `conversations` cursor: the watermark, the history frontier, the
 * exact ids done at the boundaries, the retry table and the list continuation
 * (see `conversation-detail-progress.ts`). `settled` is every listed row whose
 * detail needs no further read this run; `failed` the rows asked for and not
 * read. Also called mid-pass as a checkpoint, so a run that dies keeps what it
 * finished. Returns the progress it stored and the rows now settled, including
 * those left list-only after the retry limit.
 */
function emitConversationsState(
	deps: StreamDeps,
	{
		rows,
		settled,
		failed,
		prior,
		backfill,
		conversationsListTruncated,
		floorMs,
	}: {
		rows: ConversationListItem[];
		settled: ReadonlySet<string>;
		failed: ReadonlySet<string>;
		prior: DetailProgress;
		backfill: ConversationBackfill | null;
		conversationsListTruncated: boolean;
		floorMs: number | null;
	},
): { progress: DetailProgress; settled: Set<string> } {
	const { progress, released } = advanceDetailProgress({
		prior,
		rows,
		settled,
		failed,
		// A list that is truncated, or still has older pages to drain, proved
		// nothing about the rows between the ones it saw.
		listComplete: !conversationsListTruncated && backfill === null,
		floorMs,
	});
	if (released.size > 0) {
		chatGptDiagnostic(
			"conversation_detail_unavailable: a conversation detail could not be read in several runs; its counts stay null",
		);
	}
	deps.emit({
		type: "STATE",
		stream: "conversations",
		cursor: {
			...encodeDetailProgress(progress),
			...(backfill === null ? {} : { backfill }),
		},
	});
	return { progress, settled: new Set([...settled, ...released]) };
}

/**
 * ChatGPT-specific wrapper: unstringifiable values (bad Date, circular refs)
 * historically crashed the whole run when the runtime's shape-check tried to
 * serialize them into a SKIP_RESULT diagnostic. Guard here so
 * "Invalid time value" points at the offending row instead of killing the run.
 */
export function makeEmitRecord(
	baseEmitRecord: CollectContext["emitRecord"],
): CollectContext["emitRecord"] {
	return (stream, data, options): Promise<void> => {
		if (data?.id !== null && data?.id !== undefined) {
			try {
				JSON.stringify(data);
			} catch (err) {
				const m = err instanceof Error ? err.message : String(err);
				process.stderr.write(
					`[chatgpt-debug] emit failed for ${stream} id=${String(data.id)}: ${m}\n`,
				);
				return Promise.resolve();
			}
		}
		// Forward the options: `beforeEmit` is what emits a message's BLOB event
		// after the runtime's gates and before its RECORD.
		return baseEmitRecord(stream, data, options);
	};
}

export async function collectChatGpt(
	ctx: CollectContext | BrowserCollectContext,
): Promise<void> {
	const {
		requested,
		emit,
		emitRecord: baseEmitRecord,
		progress,
		capture,
	} = ctx;
	const state =
		ctx.collectionMode === "full_refresh"
			? stateForFullRefresh(ctx.state)
			: ctx.state;
	const { page } = ctx as BrowserCollectContext;
	const messageResources = requested.get("messages")?.resources;
	if (
		Array.isArray(messageResources) &&
		messageResources.some((resource) => !String(resource).includes(":"))
	) {
		throw new Error(
			"Unsupported unscoped ChatGPT message resource selector; message resources must use conversation_id:node_id",
		);
	}

	// Run-scoped accumulator for served 429s seen outside the detail lane
	// (list pagination + the non-detail streams). createChatGptApi bumps it
	// via onUnlanedRateLimited; the detail phase reads it to seed its density
	// stop so pre-detail source pressure defers the tail earlier.
	const preDetailPressure: ChatGptPreDetailPressure = { rateLimited: 0 };

	// Run-scoped bounded-run envelope, created once so the gap-recovery pass
	// and the forward-walk pass share one budget.
	const runBudget = openChatGptRunBudget(ctx);
	// Warm-start: pass the RAW persisted pacing (interval + when it was
	// learned) so ProviderPacing can apply the §10-E staleness guard itself —
	// a stale interval (idle > 6h) cold-starts instead of bursting into a
	// possibly-tightened quota. The descent compounds across fresh runs.
	const providerBudget = resolveChatGptProviderBudget(
		process.env,
		readChatGptPersistedPacing(state),
	);

	// API client closes over page + capture — no module-level mutable state,
	// auth cached inside the closure for the run's lifetime.
	const api = createChatGptApi({
		page,
		capture,
		emit,
		onUnlanedRateLimited: (retryAfterWaitMs) =>
			recordChatGptUnlanedRateLimit(preDetailPressure, retryAfterWaitMs),
		providerBudget,
	});
	const emitRecord = makeEmitRecord(baseEmitRecord);

	// Verify session (extract bearer token for /backend-api calls)
	const auth = await api.auth();
	chatGptDiagnostic(
		`authenticated (device_id=${auth.deviceId ? `${auth.deviceId.slice(0, 8)}…` : "unknown"})`,
	);
	progress("Signed in to ChatGPT");

	const deps: StreamDeps = {
		api,
		checkMemoriesSession: async () =>
			new URL(page.url()).origin === "https://chatgpt.com" &&
			(
				await withTimeout(
					checkSessionWithRetry(page),
					10_000,
					"ChatGPT session probe timed out",
				)
			).active,
		emittedAt: ctx.emittedAt,
		sleep: (milliseconds) =>
			new Promise((resolve) => setTimeout(resolve, milliseconds)),
		detailGaps: ctx.detailGaps,
		emit,
		emitRecord,
		isRecordSelected: ctx.isRecordSelected,
		preDetailPressure,
		conversationSearchPrefetchPages: CONVERSATION_SEARCH_PREFETCH_PAGES,
		progress,
		providerBudget,
		// §4.3: thread recoveryOnly from the CollectContext (sourced from the
		// START message's recovery_only field) into the dep bag so
		// runConversationsAndMessagesStreams can gate the forward walk. Normalize
		// to a concrete boolean (CollectContext.recoveryOnly is optional).
		recoveryOnly: ctx.recoveryOnly === true,
		requested,
		requestDetailGapPage: ctx.requestDetailGapPage,
		runBudget,
	};

	if (isChatGptSideEffectProbeEnabled()) {
		await runChatGptSideEffectProbe({ api, emit, page });
		return;
	}

	if (requested.has("memories")) {
		await runMemoriesStream(deps);
	}
	if (requested.has("custom_gpts")) {
		await runCustomGptsStream(deps);
	}
	if (requested.has("custom_instructions")) {
		await runCustomInstructionsStream(deps, state);
	}
	if (requested.has("shared_conversations")) {
		await runSharedConversationsStream(deps, state);
	}
	if (requested.has("account_plan")) {
		await runAccountPlanStream(deps, state);
	}
	if (requested.has("conversations") || requested.has("messages")) {
		await runConversationsAndMessagesStreams(deps, state);
	}
	if (requested.has("account_profile") || requested.has("usage_summary")) {
		await runUsageStreams(deps, state, chatGptUsageHooks);
	}
}

/** Wires the usage streams (usage-stream.ts) to this file's error classes. */
export const chatGptUsageHooks: UsageStreamHooks = {
	classifyError: (err) => {
		if (
			err instanceof ChatGptPlannedProviderBudgetDeferredError ||
			err instanceof ChatGptRecoverableRetryExhaustedError
		)
			return "deferred";
		const message = err instanceof Error ? err.message : "";
		if (/^apiFetch got 401 /.test(message)) return "auth";
		if (/^apiFetch got 403 /.test(message)) return "forbidden";
		return "other";
	},
	accountsCheckPath: ACCOUNTS_CHECK_PATH,
};

// ─── Entry ─────────────────────────────────────────────────────────────

// Guarded so `import "./index.ts"` in tests doesn't spin up the runtime
// and block the Node event loop on stdin. Only fires when this module
// IS the process entry point (i.e. `tsx connectors/chatgpt/index.ts`).
if (isMainModule(import.meta.url)) {
	runConnector({
		name: "chatgpt",
		validateRecord,
		// See the chase declaration: without this the runtime resolves `{}`, never
		// raises the `credentials` INTERACTION, and the no-credential branch opens
		// an interactive browser login without ever saying a credential was
		// expected.
		auth: { kind: "env", required: ["CHATGPT_USERNAME", "CHATGPT_PASSWORD"] },
		// ChatGPT authenticates primarily through this connection's own browser
		// profile; the stored username/password is a SECONDARY repair aid. A
		// scheduled run has nobody to answer the `credentials` prompt the `env`
		// strategy raises for an unstored credential, and before this flag a
		// declined prompt threw `chatgpt_credentials_missing` out of
		// `resolveCredentials` — which runs BEFORE `ensureSession`. A connection
		// with a live, valid session was therefore failed in ~0.5s without ever
		// opening a browser (owner's second ChatGPT account, prod, 2026-08-27).
		// With this set, an unanswered prompt yields no credentials and
		// `ensureChatGptSession` reuses the existing session — exactly what this
		// connector's manifest promises: "scheduled runs reuse current session
		// evidence and do not prompt for credentials". A STORED credential is
		// unaffected: it arrives via the child env and never prompts at all.
		authOptional: true,
		normalizeTerminalError: normalizeChatGptTerminalError,
		browser: {
			profileName: "chatgpt",
		},
		async ensureSession({
			assist,
			capture,
			checkpoint,
			completeAssistance,
			context,
			credentials,
			onCredentialSubmit,
			page,
			progress,
			sendInteraction,
		}) {
			await ensureChatGptSession({
				assist,
				capture,
				checkpoint,
				completeAssistance,
				context,
				credentials,
				onCredentialSubmit,
				page,
				progress,
				sendInteraction,
			});
		},
		collect: collectChatGpt,
		retryablePattern: CHATGPT_RETRYABLE_ERROR_PATTERN,
	});
}
